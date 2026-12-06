import {
  Accessory,
  CameraController,
  Categories,
  Characteristic,
  H264Level,
  H264Profile,
  HAPStorage,
  MDNSAdvertiser,
  Service,
  SRTPCryptoSuites,
  StreamRequestTypes,
  uuid,
  type CameraStreamingDelegate,
  type HAPPincode,
  type MacAddress,
  type PrepareStreamCallback,
  type PrepareStreamRequest,
  type SnapshotRequest,
  type SnapshotRequestCallback,
  type StreamingRequest,
  type StreamRequestCallback,
  type StreamSessionIdentifier,
} from "@homebridge/hap-nodejs";
import { spawn, type ChildProcess } from "node:child_process";
import { setPriority, tmpdir } from "node:os";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  overlayLabel,
  overlayPosition,
  overlaySettings,
  renderOverlay,
  type OverlayConfig,
  type OverlaySettings,
} from "./overlay.js";
import type { PrinterType } from "./printers.js";

export type CameraConfig = {
  enabled?: boolean;
  /** Frames per second sent to Apple Home. The U1 only produces about 4. */
  fps?: number;
  /** Widest picture offered to Apple Home, in pixels. */
  maxWidth?: number;
  /** Optional stream (MJPEG or RTSP) that replaces automatic discovery. */
  streamUrl?: string;
  /** Live video on or off. Off keeps the still picture and never starts ffmpeg for a stream. */
  video?: boolean;
  /** A live stream is closed after this many minutes (0 means no limit). */
  maxMinutes?: number;
  /** Print progress written over the picture. */
  overlay?: OverlayConfig;
};

export type CameraEntry = {
  id: string;
  name: string;
  type: PrinterType;
  url: string;
  apiKey?: string;
  manufacturer?: string;
  model?: string;
  camera: CameraConfig;
};

export type CameraLog = {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
};

/** Hides passwords in anything that is logged or shown in an error (rtsp://user:pass@host). */
export function redact(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
}

/** A printer, or the user's config, may only point ffmpeg at real network streams. */
function allowedUrl(value: string): boolean {
  try {
    return ["http:", "https:", "rtsp:", "rtsps:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** Where pictures come from: a video stream ffmpeg can read, or a JPEG that is polled. */
export type Source =
  | { kind: "stream"; url: string }
  | { kind: "snapshots"; imageUrl: string; keepaliveUrl?: string; headers: Record<string, string> };

const RESOLUTIONS: ReadonlyArray<readonly [number, number]> = [
  [320, 180],
  [320, 240],
  [640, 360],
  [640, 480],
  [1280, 720],
  [1920, 1080],
];
/** Used when `fps` is not set: a real video stream can do more than the U1's still pictures. */
const DEFAULT_STREAM_FPS = 15;
const DEFAULT_SNAPSHOT_FPS = 4;
const ADVERTISED_FPS = 30;
const DEFAULT_MAX_WIDTH = 1280;
const KEEPALIVE_MS = 30_000;
const IDLE_TIMEOUT_MS = 30_000;
const SNAPSHOT_TIMEOUT_MS = 15_000;
const SNAPSHOT_CACHE_MS = 8_000;
const STALL_MS = 15_000;
const DEFAULT_MAX_MINUTES = 30;
const DEFAULT_MAX_STREAMS = 2;
const NETWORK_TIMEOUT_US = "10000000";
const BREAKER_FAILURES = 3;
const BREAKER_WINDOW_MS = 60_000;
const BREAKER_PAUSE_MS = 30_000;
const PENDING_TIMEOUT_MS = 30_000;
const STDERR_KEEP = 4_000;
const PIN_PATTERN = /^\d{3}-\d{2}-\d{3}$/;

export function cameraSettings(config: CameraConfig): {
  /** The configured frame rate, or undefined to pick one that suits the source. */
  fps: number | undefined;
  maxWidth: number;
  video: boolean;
  maxMinutes: number;
} {
  const fps = Number(config.fps);
  const maxWidth = Number(config.maxWidth);
  const maxMinutes = Number(config.maxMinutes);
  return {
    video: config.video !== false,
    maxMinutes:
      Number.isFinite(maxMinutes) && maxMinutes >= 0 ? Math.round(maxMinutes) : DEFAULT_MAX_MINUTES,
    fps: Number.isFinite(fps) && fps >= 1 ? Math.min(Math.round(fps), 30) : undefined,
    maxWidth: Number.isFinite(maxWidth) && maxWidth >= 320 ? maxWidth : DEFAULT_MAX_WIDTH,
  };
}

/** Picks the picture source for a printer. Cheap to call; the result is cached by the caller. */
export async function resolveSource(entry: CameraEntry): Promise<Source> {
  const headers: Record<string, string> = entry.apiKey ? { "X-Api-Key": entry.apiKey } : {};
  if (entry.camera.streamUrl) {
    if (!allowedUrl(entry.camera.streamUrl))
      throw new Error("camera.streamUrl must start with http, https, rtsp or rtsps");
    return { kind: "stream", url: entry.camera.streamUrl };
  }
  const base = new URL(entry.url);
  if (entry.type === "creality")
    return { kind: "stream", url: `http://${base.hostname}:8080/?action=stream` };

  const prefix = base.pathname.replace(/\/$/, "");
  const http = new URL(base);
  http.protocol = base.protocol === "https:" ? "https:" : "http:";
  const ws = new URL(base);
  ws.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  ws.pathname = `${prefix}/websocket`;

  try {
    const listUrl = new URL(http);
    listUrl.pathname = `${prefix}/server/webcams/list`;
    const response = await fetch(listUrl, { headers, signal: AbortSignal.timeout(5000) });
    if (response.ok) {
      const body = (await response.json()) as { result?: { webcams?: Record<string, any>[] } };
      for (const cam of body.result?.webcams ?? []) {
        if (cam.enabled === false) continue;
        const service = String(cam.service ?? "");
        const stream = cam.stream_url ? new URL(String(cam.stream_url), http).href : "";
        const snapshot = cam.snapshot_url ? new URL(String(cam.snapshot_url), http).href : "";
        if (stream && allowedUrl(stream) && !/webrtc|iframe/i.test(service))
          return { kind: "stream", url: stream };
        if (snapshot && allowedUrl(snapshot))
          // The printer's API key goes only to the printer itself, never to another host.
          return {
            kind: "snapshots",
            imageUrl: snapshot,
            headers: new URL(snapshot).origin === http.origin ? headers : {},
          };
      }
    }
  } catch {
    // Fall through to the stock Snapmaker U1 camera.
  }
  // Stock Snapmaker U1 firmware lists no webcam. It renews /server/files/camera/monitor.jpg
  // only for about a minute after a camera.start_monitor request sent over the websocket.
  const image = new URL(http);
  image.pathname = `${prefix}/server/files/camera/monitor.jpg`;
  return { kind: "snapshots", imageUrl: image.href, keepaliveUrl: ws.href, headers };
}

/** Caps how many ffmpeg processes run at once, so a small gateway is never swamped. */
export class Limiter {
  private count = 0;
  constructor(readonly limit: number) {}
  acquire(): (() => void) | undefined {
    if (this.count >= this.limit) return undefined;
    this.count++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.count--;
      }
    };
  }
}

/** After a few failures in a row, refuse work for a while instead of retrying in a loop. */
export class Breaker {
  private failures: number[] = [];
  private pausedUntil = 0;
  get open(): boolean {
    return Date.now() < this.pausedUntil;
  }
  fail(): void {
    const now = Date.now();
    this.failures = this.failures.filter((at) => now - at < BREAKER_WINDOW_MS);
    this.failures.push(now);
    if (this.failures.length >= BREAKER_FAILURES) {
      this.pausedUntil = now + BREAKER_PAUSE_MS;
      this.failures = [];
    }
  }
  ok(): void {
    this.failures = [];
  }
}

/** Polls a JPEG as fast as the printer renews it and drops repeats. */
class SnapshotPump {
  private socket?: WebSocket;
  private keepalive?: ReturnType<typeof setInterval>;
  private reopen?: ReturnType<typeof setTimeout>;
  private stopped = false;
  /** When the printer last answered with a picture, even a repeat. */
  lastOk = Date.now();

  constructor(
    private readonly source: Extract<Source, { kind: "snapshots" }>,
    private readonly onFrame: (jpeg: Buffer) => void,
    /** Least time between two requests, so a fast printer is not hammered. */
    private readonly minIntervalMs = 150,
  ) {
    if (source.keepaliveUrl) this.openKeepalive(source.keepaliveUrl);
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.keepalive);
    clearTimeout(this.reopen);
    this.socket?.close();
    this.socket = undefined;
  }

  private openKeepalive(url: string): void {
    const send = (): void => {
      if (this.socket?.readyState === WebSocket.OPEN)
        this.socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "camera.start_monitor",
            params: { domain: "lan", interval: 1 },
            id: 1,
          }),
        );
    };
    try {
      const socket = new WebSocket(url);
      this.socket = socket;
      socket.addEventListener("open", send);
      socket.addEventListener("error", () => undefined);
      // The printer closes idle sockets: reconnect while someone is still watching.
      socket.addEventListener("close", () => {
        if (this.stopped || this.socket !== socket) return;
        this.reopen = setTimeout(() => this.openKeepalive(url), 5000);
      });
      clearInterval(this.keepalive);
      this.keepalive = setInterval(send, KEEPALIVE_MS);
    } catch {
      // The picture simply will not renew.
    }
  }

  private async loop(): Promise<void> {
    let last: Buffer | undefined;
    let failures = 0;
    while (!this.stopped) {
      const began = Date.now();
      try {
        // A new connection each time: the U1's nginx drops long-lived ones.
        const response = await fetch(this.source.imageUrl, {
          headers: { ...this.source.headers, Connection: "close" },
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`HTTP ${response.status}`);
        }
        const jpeg = Buffer.from(await response.arrayBuffer());
        failures = 0;
        this.lastOk = Date.now();
        if (jpeg.length > 0 && !(last && last.equals(jpeg))) {
          last = jpeg;
          this.onFrame(jpeg);
        }
        await sleep(this.minIntervalMs - (Date.now() - began));
      } catch {
        // Back off while the printer does not answer: 0.5 s, 1 s, 2 s ... up to 5 s.
        failures++;
        await sleep(Math.min(500 * 2 ** (failures - 1), 5000));
      }
    }
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

type Pending = {
  address: string;
  ipv6: boolean;
  keyAndSalt: Buffer;
  returnSocket: Socket;
  ssrc: number;
  targetPort: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Active = {
  process: ChildProcess;
  returnSocket: Socket;
  height: number;
  overlayFile?: string;
  pump?: SnapshotPump;
  release?: () => void;
  timeout?: ReturnType<typeof setTimeout>;
  limit?: ReturnType<typeof setTimeout>;
  watchdog?: ReturnType<typeof setInterval>;
};

function reserveUdpSocket(ipv6: boolean): Promise<{ port: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = createSocket(ipv6 ? "udp6" : "udp4");
    socket.once("error", reject);
    socket.bind(0, ipv6 ? "::" : "0.0.0.0", () => {
      socket.removeListener("error", reject);
      resolve({ port: socket.address().port, socket });
    });
  });
}

/** Writes the label image where ffmpeg reads it; a rename keeps ffmpeg from seeing half a file. */
async function writeOverlay(
  file: string,
  label: string,
  settings: OverlaySettings,
  height: number,
): Promise<void> {
  await writeFile(`${file}.tmp`, renderOverlay(label, settings, height));
  await rename(`${file}.tmp`, file);
}

const removeFile = (file: string | undefined): void => {
  if (file) void unlink(file).catch(() => undefined);
};

export class Streaming implements CameraStreamingDelegate {
  controller?: CameraController;
  private readonly pending = new Map<StreamSessionIdentifier, Pending>();
  private readonly active = new Map<StreamSessionIdentifier, Active>();
  private source?: Promise<Source>;
  private readonly snapshots = new Map<string, { at: number; jpeg: Buffer }>();
  private readonly inflight = new Map<string, Promise<Buffer>>();
  private readonly breaker = new Breaker();
  /** Stills have their own slot, so a picture for the tile never blocks live video. */
  private readonly snapshotLimiter = new Limiter(1);
  private tempDir?: Promise<string>;
  private readonly overlay: OverlaySettings;
  private label = "";

  constructor(
    private readonly entry: CameraEntry,
    private readonly ffmpeg: string,
    private readonly log: CameraLog,
    private readonly limiter: Limiter = new Limiter(DEFAULT_MAX_STREAMS),
  ) {
    this.overlay = overlaySettings(entry.camera.overlay);
  }

  /** A private folder (mode 0700) holds the label images; names are random, never guessable. */
  private async tempFile(): Promise<string> {
    this.tempDir ??= mkdtemp(join(tmpdir(), "printprogress-"));
    return join(await this.tempDir, `${randomUUID()}.png`);
  }

  /** Called with every new printer reading; only does work when the label text changes. */
  setReading(reading: { progress: number; printing: boolean } | null): void {
    if (!this.overlay.enabled) return;
    const label = overlayLabel(reading, this.overlay);
    if (label === this.label) return;
    this.label = label;
    this.snapshots.clear();
    for (const [id, active] of this.active) {
      const file = active.overlayFile;
      if (!file) continue;
      void writeOverlay(file, label, this.overlay, active.height)
        .then(() => {
          // The stream may have ended while the file was being written: do not leave it behind.
          if (this.active.get(id) !== active) removeFile(file);
        })
        .catch(() => undefined);
    }
  }

  private getSource(): Promise<Source> {
    // Forget failures so a printer that was offline at startup is found later.
    this.source ??= resolveSource(this.entry).catch((error) => {
      this.source = undefined;
      throw error;
    });
    return this.source;
  }

  handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback): void {
    void this.takeSnapshot(request.width, request.height).then(
      (jpeg) => callback(undefined, jpeg),
      (error) => callback(error instanceof Error ? error : new Error(String(error))),
    );
  }

  private takeSnapshot(width: number, height: number): Promise<Buffer> {
    // The tile asks often: reuse a recent picture and share one request between callers.
    const key = `${width}x${height}`;
    const cached = this.snapshots.get(key);
    if (cached && Date.now() - cached.at < SNAPSHOT_CACHE_MS) return Promise.resolve(cached.jpeg);
    const running = this.inflight.get(key);
    if (running) return running;
    const task = this.makeSnapshot(width, height, key).finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  private async makeSnapshot(width: number, height: number, key: string): Promise<Buffer> {
    if (this.breaker.open) throw new Error("Camera paused after repeated failures");
    const release = this.snapshotLimiter.acquire();
    if (!release) {
      // Another still is already being made: an older picture beats an error.
      const old = [...this.snapshots.values()].find((s) => Date.now() - s.at < 60_000);
      if (old) return old.jpeg;
      throw new Error("Too many camera jobs running");
    }
    try {
      const jpeg = await this.renderSnapshot(width, height);
      this.breaker.ok();
      this.snapshots.set(key, { at: Date.now(), jpeg });
      return jpeg;
    } catch (error) {
      this.breaker.fail();
      throw error;
    } finally {
      release();
    }
  }

  private async renderSnapshot(width: number, height: number): Promise<Buffer> {
    const source = await this.getSource();
    const scale = `scale=${width}:${height}:force_original_aspect_ratio=decrease`;
    const args = ["-hide_banner", "-loglevel", "error"];
    let input: Buffer | undefined;
    if (source.kind === "stream") {
      args.push(...networkTimeout(source.url), "-i", source.url);
    } else {
      input = await this.freshFrame(source);
      args.push("-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0");
    }
    let overlayFile: string | undefined;
    if (this.overlay.enabled && this.label) {
      overlayFile = await this.tempFile();
      try {
        await writeOverlay(overlayFile, this.label, this.overlay, height);
        args.push(
          "-i",
          overlayFile,
          "-filter_complex",
          `[0:v]${scale}[v];[v][1:v]overlay=${overlayPosition(this.overlay.position)}[o]`,
          "-map",
          "[o]",
        );
      } catch {
        removeFile(overlayFile);
        overlayFile = undefined;
      }
    }
    if (!overlayFile) args.push("-vf", scale);
    args.push("-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1");
    try {
      return await runFfmpeg(this.ffmpeg, args, input, SNAPSHOT_TIMEOUT_MS);
    } finally {
      removeFile(overlayFile);
    }
  }

  /** Wakes the camera and waits for a new picture, so a tile never shows an old one. */
  private freshFrame(source: Extract<Source, { kind: "snapshots" }>): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let frames = 0;
      let latest: Buffer | undefined;
      const finish = (error?: Error): void => {
        clearTimeout(timer);
        pump.stop();
        if (error || !latest) reject(error ?? new Error("No picture from printer"));
        else resolve(latest);
      };
      const pump: SnapshotPump = new SnapshotPump(source, (jpeg) => {
        latest = jpeg;
        // Without a keepalive the first picture is as fresh as it gets; the U1 needs the second.
        if (++frames >= (source.keepaliveUrl ? 2 : 1)) finish();
      });
      const timer = setTimeout(() => finish(), 6000);
    });
  }

  async prepareStream(
    request: PrepareStreamRequest,
    callback: PrepareStreamCallback,
  ): Promise<void> {
    try {
      if (!cameraSettings(this.entry.camera).video) throw new Error("Live video is turned off");
      if (this.breaker.open) throw new Error("Camera paused after repeated failures");
      this.stop(request.sessionID);
      const ipv6 = request.addressVersion === "ipv6";
      const { port, socket } = await reserveUdpSocket(ipv6);
      const ssrc = CameraController.generateSynchronisationSource();
      // If HomeKit never follows up with START, free the socket.
      const timer = setTimeout(() => this.stop(request.sessionID), PENDING_TIMEOUT_MS);
      this.pending.set(request.sessionID, {
        address: request.targetAddress,
        ipv6,
        keyAndSalt: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
        returnSocket: socket,
        ssrc,
        targetPort: request.video.port,
        timer,
      });
      callback(undefined, {
        video: { port, ssrc, srtp_key: request.video.srtp_key, srtp_salt: request.video.srtp_salt },
      });
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback): void {
    if (request.type === StreamRequestTypes.START) {
      void this.start(request, callback);
      return;
    }
    if (request.type === StreamRequestTypes.STOP) this.stop(request.sessionID);
    callback();
  }

  stopAll(): void {
    for (const id of new Set([...this.pending.keys(), ...this.active.keys()])) this.stop(id);
    const dir = this.tempDir;
    this.tempDir = undefined;
    if (dir) void dir.then((d) => rm(d, { recursive: true, force: true })).catch(() => undefined);
  }

  private async start(
    request: Extract<StreamingRequest, { type: StreamRequestTypes.START }>,
    callback: StreamRequestCallback,
  ): Promise<void> {
    const id = request.sessionID;
    const session = this.pending.get(id);
    if (!session) return callback(new Error(`No prepared session ${id}`));
    const video = request.video;
    let overlayFile: string | undefined;
    try {
      // Everything that waits comes first. Once the session is claimed below, nothing awaits,
      // so a STOP can never slip in and leave a process nobody tracks.
      const source = await this.getSource();
      if (this.overlay.enabled) {
        overlayFile = await this.tempFile();
        await writeOverlay(overlayFile, this.label, this.overlay, video.height);
      }
      if (this.pending.get(id) !== session) throw new Error("Stream was stopped before it began");
      this.pending.delete(id);
      clearTimeout(session.timer);
      const release = this.limiter.acquire();
      if (!release) {
        session.returnSocket.close();
        throw new Error("Too many camera streams running");
      }
      const active: Active = {
        process: undefined as unknown as ChildProcess,
        returnSocket: session.returnSocket,
        height: video.height,
        overlayFile,
        release,
      };
      this.active.set(id, active);
      this.spawnStream(id, active, session, source, request, callback);
    } catch (error) {
      removeFile(overlayFile);
      if (this.pending.get(id) === session) this.breaker.fail();
      this.stop(id);
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private spawnStream(
    id: StreamSessionIdentifier,
    active: Active,
    session: Pending,
    source: Source,
    request: Extract<StreamingRequest, { type: StreamRequestTypes.START }>,
    callback: StreamRequestCallback,
  ): void {
    const video = request.video;
    const { fps, maxMinutes } = cameraSettings(this.entry.camera);
    const wanted = fps ?? (source.kind === "stream" ? DEFAULT_STREAM_FPS : DEFAULT_SNAPSHOT_FPS);
    const outFps = Math.max(1, Math.min(wanted, video.fps));
    const profile = ["baseline", "main", "high"][video.profile] ?? "main";
    const level = ["3.1", "3.2", "4.0"][video.level] ?? "3.1";
    const packet = Math.max(188, Math.min(video.mtu || 1316, 1316));
    const target = session.ipv6 ? `[${session.address}]` : session.address;
    const bitrate = Math.min(video.max_bit_rate, 1500);
    const picture =
      `fps=${outFps},scale=${video.width}:${video.height}:force_original_aspect_ratio=decrease,` +
      `pad=${video.width}:${video.height}:(ow-iw)/2:(oh-ih)/2`;
    const args = ["-hide_banner", "-loglevel", "error"];
    if (source.kind === "stream") {
      args.push(...networkTimeout(source.url), "-i", source.url);
    } else {
      // Pictures arrive when the printer makes them: stamp them with the clock.
      // Start on the first picture: the printer may only make about one per second.
      args.push(
        "-fflags",
        "nobuffer",
        "-probesize",
        "200000",
        "-analyzeduration",
        "0",
        "-use_wallclock_as_timestamps",
        "1",
        "-f",
        "image2pipe",
        "-c:v",
        "mjpeg",
        "-i",
        "pipe:0",
      );
    }
    if (active.overlayFile) {
      // -re makes ffmpeg re-read the label image in real time, so a new percentage shows up.
      args.push(
        "-re",
        "-f",
        "image2",
        "-loop",
        "1",
        "-framerate",
        "2",
        "-i",
        active.overlayFile,
        "-filter_complex",
        `[0:v]${picture}[v];[v][1:v]overlay=${overlayPosition(this.overlay.position)}:shortest=1[o]`,
        "-map",
        "[o]",
      );
    } else {
      args.push("-map", "0:v:0", "-vf", picture);
    }
    args.push(
      "-an",
      "-sn",
      "-dn",
      "-codec:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-preset",
      "ultrafast",
      "-tune",
      "zerolatency",
      "-profile:v",
      profile,
      "-level:v",
      level,
      "-b:v",
      `${bitrate}k`,
      "-bufsize",
      `${bitrate * 2}k`,
      "-payload_type",
      String(video.pt),
      "-ssrc",
      String(session.ssrc),
      "-f",
      "rtp",
      "-srtp_out_suite",
      "AES_CM_128_HMAC_SHA1_80",
      "-srtp_out_params",
      session.keyAndSalt.toString("base64"),
      `srtp://${target}:${session.targetPort}?rtcpport=${session.targetPort}&pkt_size=${packet}`,
    );
    this.log.debug(
      `${this.entry.name}: ffmpeg ${redact(args.join(" ")).replace(/-srtp_out_params \S+/, "-srtp_out_params ***")}`,
    );
    const child = spawn(this.ffmpeg, args, {
      stdio: [source.kind === "snapshots" ? "pipe" : "ignore", "ignore", "pipe"],
    });
    active.process = child;
    // Never let video encoding crowd out Matterbridge itself.
    try {
      if (child.pid) setPriority(child.pid, 10);
    } catch {
      // Not allowed on this system: carry on at normal priority.
    }
    const finish = (reason: string, failure: boolean): void => {
      if (this.active.get(id) !== active) return;
      if (failure) {
        this.log.warn(`${this.entry.name}: camera stream stopped (${reason})`);
        this.breaker.fail();
      } else {
        this.log.info(`${this.entry.name}: camera stream stopped (${reason})`);
      }
      this.controller?.forceStopStreamingSession(id);
      this.stop(id);
    };
    if (maxMinutes > 0)
      active.limit = setTimeout(
        () => finish(`closed after ${maxMinutes} min`, false),
        maxMinutes * 60_000,
      );
    if (source.kind === "snapshots") {
      child.stdin?.on("error", () => undefined);
      active.pump = new SnapshotPump(
        source,
        (jpeg) => {
          // Never queue pictures: a slow encoder should skip, not fall behind.
          if (child.stdin && child.stdin.writableLength < 1_000_000) child.stdin.write(jpeg);
        },
        Math.max(100, Math.floor(500 / outFps)),
      );
      // A printer that stops answering must not leave ffmpeg waiting for ever.
      active.watchdog = setInterval(() => {
        if (active.pump && Date.now() - active.pump.lastOk > STALL_MS)
          finish("printer stopped answering", true);
      }, 5000);
    }
    let stderr = "";
    let answered = false;
    child.stderr?.on("data", (chunk: Buffer) => {
      // Keep only the tail: a broken stream can print an error for every picture.
      stderr = (stderr + chunk.toString()).slice(-STDERR_KEEP);
    });
    const idle = (): void => {
      clearTimeout(active.timeout);
      active.timeout = setTimeout(() => finish("idle", false), IDLE_TIMEOUT_MS);
    };
    idle();
    session.returnSocket.on("message", idle);
    session.returnSocket.on("error", () => this.stop(id));
    child.once("spawn", () => {
      if (!answered) callback();
      answered = true;
    });
    child.once("error", (error) => {
      if (!answered) callback(error);
      answered = true;
      this.breaker.fail();
      this.stop(id);
    });
    child.once("exit", (code) => {
      if (code && !answered)
        callback(new Error(`ffmpeg failed (${code}): ${redact(stderr.trim())}`));
      answered = true;
      // Exited on its own (not killed by us): tell HomeKit so the Home app stops spinning.
      if (this.active.get(id) === active)
        finish(
          code ? `ffmpeg exited (${code}): ${redact(stderr.trim())}` : "ffmpeg ended",
          code !== 0,
        );
    });
    this.log.info(
      `${this.entry.name}: camera stream ${video.width}x${video.height} @ ${outFps} fps`,
    );
  }

  private stop(id: StreamSessionIdentifier): void {
    const pending = this.pending.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      pending.returnSocket.close();
      this.pending.delete(id);
    }
    const active = this.active.get(id);
    if (!active) return;
    this.active.delete(id);
    clearTimeout(active.timeout);
    clearTimeout(active.limit);
    clearInterval(active.watchdog);
    active.pump?.stop();
    active.release?.();
    active.returnSocket.close();
    removeFile(active.overlayFile);
    if (active.process && active.process.exitCode === null) active.process.kill("SIGKILL");
  }
}

/** Makes ffmpeg give up on a network source that goes silent instead of hanging. */
function networkTimeout(url: string): string[] {
  if (/^rtsps?:/i.test(url)) return ["-timeout", NETWORK_TIMEOUT_US];
  if (/^https?:/i.test(url)) return ["-rw_timeout", NETWORK_TIMEOUT_US];
  return [];
}

function runFfmpeg(
  ffmpeg: string,
  args: string[],
  input: Buffer | undefined,
  timeoutMs: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Snapshot timed out"));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on(
      "data",
      (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-STDERR_KEEP)),
    );
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else reject(new Error(`Snapshot failed (${code}): ${redact(stderr.trim()) || "no image"}`));
    });
    if (input && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    }
  });
}

function identity(id: string): { setupId: string; username: MacAddress } {
  const digest = createHash("sha256").update(`printprogress:${id}`).digest();
  digest[0] = ((digest[0] ?? 0) & 0xfe) | 0x02;
  const username = [...digest.subarray(0, 6)]
    .map((byte) => byte.toString(16).padStart(2, "0").toUpperCase())
    .join(":") as MacAddress;
  return { setupId: digest.toString("hex").slice(12, 16).toUpperCase(), username };
}

/** HomeKit refuses setup codes that are all one digit, or 123-45-678 and 876-54-321. */
export function validPin(pin: string): boolean {
  return (
    PIN_PATTERN.test(pin) &&
    !/^(\d)\1+$/.test(pin.replace(/-/g, "")) &&
    !["123-45-678", "876-54-321"].includes(pin)
  );
}

/** A configured pin wins; otherwise one random pin is created once and kept next to the pairings. */
export async function resolvePin(
  configured: string | undefined,
  directory: string,
): Promise<string> {
  if (configured) {
    if (!validPin(configured))
      throw new Error(
        "homekitPin must look like 031-45-154 and not be an easy code like 111-11-111",
      );
    return configured;
  }
  const file = join(directory, "pin.txt");
  const saved = (await readFile(file, "utf8").catch(() => "")).trim();
  if (validPin(saved)) return saved;
  let pin = "";
  do {
    const digits = String(randomInt(0, 100_000_000)).padStart(8, "0");
    pin = `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
  } while (!validPin(pin));
  await writeFile(file, `${pin}\n`, { mode: 0o600 });
  return pin;
}

export async function ffmpegAvailable(ffmpeg: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, ["-version"], { stdio: "ignore" });
    // A path that points at a program which never answers must not hold up startup.
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(false);
    }, 5000);
    child.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

/**
 * Picks the first ffmpeg that runs. An explicit path is used alone. Otherwise the static build
 * that comes with the plugin (the optional ffmpeg-for-homebridge package) goes first, then an
 * ffmpeg found on PATH, so a gateway needs no extra install.
 */
export async function pickFfmpeg(
  candidates: Array<{ path: string; origin: string }>,
  works: (path: string) => Promise<boolean> = ffmpegAvailable,
): Promise<{ path: string; origin: string } | undefined> {
  for (const candidate of candidates) if (await works(candidate.path)) return candidate;
  return undefined;
}

export async function ffmpegCandidates(
  configured?: string,
  bundled: () => Promise<string | undefined> = bundledFfmpeg,
): Promise<Array<{ path: string; origin: string }>> {
  if (configured) return [{ path: configured, origin: "ffmpegPath setting" }];
  const list: Array<{ path: string; origin: string }> = [];
  const path = await bundled();
  if (path) list.push({ path, origin: "bundled with the plugin" });
  list.push({ path: "ffmpeg", origin: "found on PATH" });
  return list;
}

/** The binary of the optional ffmpeg-for-homebridge package, if it was installed and downloaded. */
async function bundledFfmpeg(): Promise<string | undefined> {
  try {
    // A variable name keeps the build from needing the package, which is optional.
    const name = "ffmpeg-for-homebridge";
    const module = (await import(name)) as { default?: unknown };
    return typeof module.default === "string" ? module.default : undefined;
  } catch {
    return undefined;
  }
}

/** hap-nodejs offers no public "is paired" check; look at its record and assume unpaired if unsure. */
function isPaired(accessory: Accessory): boolean {
  try {
    return (
      (
        accessory as unknown as { _accessoryInfo?: { paired(): boolean } }
      )._accessoryInfo?.paired() === true
    );
  } catch {
    return false;
  }
}

let storageConfigured: string | undefined;

/** Publishes each printer camera as its own HomeKit camera, pairable with its own setup code. */
export class CameraPublisher {
  private readonly published: Array<{ id: string; accessory: Accessory; streaming: Streaming }> =
    [];
  private readonly limiter: Limiter;
  private stopped = false;
  private ffmpeg = "ffmpeg";

  constructor(
    private readonly directory: string,
    private readonly ffmpegSetting: string | undefined,
    private readonly pin: string | undefined,
    private readonly log: CameraLog,
    maxStreams?: number,
  ) {
    const limit = Number(maxStreams);
    this.limiter = new Limiter(
      Number.isFinite(limit) && limit >= 1 ? Math.round(limit) : DEFAULT_MAX_STREAMS,
    );
  }

  async start(entries: CameraEntry[]): Promise<void> {
    if (!entries.length) return;
    const found = await pickFfmpeg(await ffmpegCandidates(this.ffmpegSetting));
    if (!found) {
      this.log.error(
        this.ffmpegSetting
          ? `ffmpeg does not run at "${this.ffmpegSetting}": cameras are disabled`
          : "ffmpeg not found (not bundled, not on PATH): cameras are disabled. Set ffmpegPath or install ffmpeg",
      );
      return;
    }
    this.ffmpeg = found.path;
    this.log.info(`Using ffmpeg ${found.origin}: ${found.path}`);
    if (this.stopped) return;
    // Pairing keys live here: keep the folder to this user.
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (storageConfigured && storageConfigured !== this.directory)
      throw new Error(`HomeKit storage is already at ${storageConfigured}`);
    // Setting the same path twice makes hap-nodejs throw, so only do it the first time.
    if (storageConfigured !== this.directory) {
      HAPStorage.setCustomStoragePath(this.directory);
      storageConfigured = this.directory;
    }
    const pin = await resolvePin(this.pin, this.directory);
    if (this.stopped) return;

    for (const entry of entries) {
      const { fps, maxWidth, video } = cameraSettings(entry.camera);
      const resolutions = RESOLUTIONS.filter(([width]) => width <= maxWidth).map(
        ([width, height]) => [width, height, fps ?? ADVERTISED_FPS] as [number, number, number],
      );
      if (!resolutions.length) resolutions.push([320, 180, fps ?? ADVERTISED_FPS]);
      const streaming = new Streaming(entry, this.ffmpeg, this.log, this.limiter);
      const controller = new CameraController({
        cameraStreamCount: 2,
        delegate: streaming,
        streamingOptions: {
          supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
          video: {
            codec: {
              profiles: [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
              levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
            },
            resolutions,
          },
        },
      });
      streaming.controller = controller;
      const name = `${entry.name} Camera`;
      const accessory = new Accessory(name, uuid.generate(`printprogress:camera:${entry.id}`));
      accessory.configureController(controller);
      accessory
        .getService(Service.AccessoryInformation)
        ?.setCharacteristic(Characteristic.Manufacturer, entry.manufacturer || "PrintProgress")
        .setCharacteristic(Characteristic.Model, entry.model || "Printer Camera")
        .setCharacteristic(Characteristic.SerialNumber, `${entry.id}-camera`.slice(0, 64));
      const { setupId, username } = identity(entry.id);
      await accessory.publish({
        username,
        pincode: pin as HAPPincode,
        category: Categories.IP_CAMERA,
        setupID: setupId,
        bind: "0.0.0.0",
        advertiser: MDNSAdvertiser.CIAO,
      });
      this.published.push({ id: entry.id, accessory, streaming });
      // Shutdown may have arrived while this camera was being published.
      if (this.stopped) {
        await this.stop();
        return;
      }
      this.log.info(
        `${name}: HomeKit camera published (up to ${maxWidth}px, ${fps ?? "automatic"} fps, video ${video ? "on" : "off"})`,
      );
      // Once paired the code is not needed: do not keep printing it.
      if (!isPaired(accessory))
        this.log.info(`${name}: add it in Apple Home with the setup code ${pin}`);
    }
  }

  /** Feeds a printer reading to its camera, for the progress label. */
  update(id: string, reading: { progress: number; printing: boolean } | null): void {
    this.published.find((camera) => camera.id === id)?.streaming.setReading(reading);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const cameras = this.published.splice(0);
    // Stop every stream first, so one failing unpublish cannot leave another running.
    for (const { streaming } of cameras) streaming.stopAll();
    for (const { accessory } of cameras) await accessory.unpublish().catch(() => undefined);
  }
}
