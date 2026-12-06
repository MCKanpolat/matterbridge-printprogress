import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Breaker,
  Limiter,
  cameraSettings,
  ffmpegCandidates,
  pickFfmpeg,
  redact,
  resolvePin,
  resolveSource,
  validPin,
  type CameraEntry,
} from "./camera.js";

const entry = (overrides: Partial<CameraEntry> = {}): CameraEntry => ({
  id: "u1",
  name: "Printer",
  type: "moonraker",
  url: "http://192.168.1.50",
  camera: { enabled: true },
  ...overrides,
});

afterEach(() => vi.unstubAllGlobals());

describe("cameraSettings", () => {
  it("leaves fps to the source, and defaults to 1280 px, video on, a 30 minute limit", () => {
    expect(cameraSettings({})).toEqual({
      fps: undefined,
      maxWidth: 1280,
      video: true,
      maxMinutes: 30,
    });
  });
  it("accepts configured values and rejects nonsense", () => {
    expect(cameraSettings({ fps: 10, maxWidth: 640 })).toMatchObject({ fps: 10, maxWidth: 640 });
    expect(cameraSettings({ fps: 0, maxWidth: 10 })).toMatchObject({
      fps: undefined,
      maxWidth: 1280,
    });
    expect(cameraSettings({ fps: 99 }).fps).toBe(30);
  });
  it("turns video off only when asked, and 0 minutes means no limit", () => {
    expect(cameraSettings({ video: false }).video).toBe(false);
    expect(cameraSettings({ video: true }).video).toBe(true);
    expect(cameraSettings({ maxMinutes: 0 }).maxMinutes).toBe(0);
    expect(cameraSettings({ maxMinutes: -5 }).maxMinutes).toBe(30);
  });
});

describe("resolveSource", () => {
  const webcams = (list: unknown[]): void => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ result: { webcams: list } })),
    );
  };

  it("uses a configured stream first", async () => {
    const source = await resolveSource(entry({ camera: { streamUrl: "rtsp://cam/stream" } }));
    expect(source).toEqual({ kind: "stream", url: "rtsp://cam/stream" });
  });

  it("uses the Creality MJPEG port", async () => {
    const source = await resolveSource(entry({ type: "creality", url: "ws://192.168.1.51:9999" }));
    expect(source).toEqual({ kind: "stream", url: "http://192.168.1.51:8080/?action=stream" });
  });

  it("uses the stream of a webcam that Moonraker lists", async () => {
    webcams([{ service: "mjpegstreamer", stream_url: "/webcam/?action=stream" }]);
    expect(await resolveSource(entry())).toEqual({
      kind: "stream",
      url: "http://192.168.1.50/webcam/?action=stream",
    });
  });

  it("falls back to the snapshot of a webcam without a usable stream", async () => {
    webcams([{ service: "webrtc-camerastreamer", stream_url: "/w", snapshot_url: "/webcam/snap" }]);
    expect(await resolveSource(entry())).toMatchObject({
      kind: "snapshots",
      imageUrl: "http://192.168.1.50/webcam/snap",
    });
  });

  it("uses the stock Snapmaker U1 picture with a keepalive when no webcam is listed", async () => {
    webcams([]);
    expect(await resolveSource(entry())).toMatchObject({
      kind: "snapshots",
      imageUrl: "http://192.168.1.50/server/files/camera/monitor.jpg",
      keepaliveUrl: "ws://192.168.1.50/websocket",
    });
  });

  it("still finds the U1 picture when the webcam list cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await resolveSource(entry())).toMatchObject({ kind: "snapshots" });
  });
});

describe("Limiter", () => {
  it("refuses work past the limit and frees a slot once, however often it is released", () => {
    const limiter = new Limiter(2);
    const a = limiter.acquire();
    const b = limiter.acquire();
    expect(a && b).toBeTruthy();
    expect(limiter.acquire()).toBeUndefined();
    a?.();
    a?.();
    expect(limiter.acquire()).toBeDefined();
    expect(limiter.acquire()).toBeUndefined();
  });
});

describe("Breaker", () => {
  afterEach(() => vi.useRealTimers());

  it("opens after three failures in a minute, then closes after the pause", () => {
    vi.useFakeTimers();
    const breaker = new Breaker();
    breaker.fail();
    breaker.fail();
    expect(breaker.open).toBe(false);
    breaker.fail();
    expect(breaker.open).toBe(true);
    vi.advanceTimersByTime(30_001);
    expect(breaker.open).toBe(false);
  });

  it("forgets failures that are a minute old or followed by a success", () => {
    vi.useFakeTimers();
    const breaker = new Breaker();
    breaker.fail();
    breaker.fail();
    vi.advanceTimersByTime(61_000);
    breaker.fail();
    expect(breaker.open).toBe(false);
    breaker.fail();
    breaker.ok();
    breaker.fail();
    expect(breaker.open).toBe(false);
  });
});

describe("resolveSource safety", () => {
  const stubWebcams = (list: unknown[]): void => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ result: { webcams: list } })),
    );
  };

  it("rejects a configured stream that is not a network address", async () => {
    await expect(
      resolveSource(entry({ camera: { streamUrl: "file:///etc/passwd" } })),
    ).rejects.toThrow(/http, https, rtsp or rtsps/);
  });

  it("ignores stream and snapshot addresses a printer reports with other protocols", async () => {
    stubWebcams([
      { service: "mjpegstreamer", stream_url: "file:///etc/passwd", snapshot_url: "concat:x|y" },
    ]);
    expect(await resolveSource(entry())).toMatchObject({
      kind: "snapshots",
      imageUrl: "http://192.168.1.50/server/files/camera/monitor.jpg",
    });
  });

  it("sends the API key to the printer only, not to another host", async () => {
    stubWebcams([{ service: "x", snapshot_url: "http://other.example/snap.jpg" }]);
    const other = await resolveSource(entry({ apiKey: "secret" }));
    expect(other).toMatchObject({
      kind: "snapshots",
      imageUrl: "http://other.example/snap.jpg",
      headers: {},
    });
    stubWebcams([{ service: "x", snapshot_url: "/webcam/snap.jpg" }]);
    const same = await resolveSource(entry({ apiKey: "secret" }));
    expect(same).toMatchObject({ headers: { "X-Api-Key": "secret" } });
  });
});

describe("redact", () => {
  it("hides passwords in addresses and leaves other text alone", () => {
    expect(redact("rtsp://admin:hunter2@192.168.1.9/stream failed")).toBe(
      "rtsp://***@192.168.1.9/stream failed",
    );
    expect(redact("http://printer/webcam in use")).toBe("http://printer/webcam in use");
    expect(redact("-i rtsp://u:p@h/a -i http://x:y@z/b")).toBe(
      "-i rtsp://***@h/a -i http://***@z/b",
    );
  });
});

describe("setup code", () => {
  it("accepts good codes and refuses the ones HomeKit rejects", () => {
    expect(validPin("031-45-154")).toBe(true);
    for (const bad of [
      "111-11-111",
      "000-00-000",
      "123-45-678",
      "876-54-321",
      "12-345-678",
      "abc-de-fgh",
    ])
      expect(validPin(bad)).toBe(false);
  });

  it("uses a configured code, or makes one random code and keeps it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pp-test-"));
    expect(await resolvePin("031-45-154", dir)).toBe("031-45-154");
    await expect(resolvePin("111-11-111", dir)).rejects.toThrow(/homekitPin/);
    const first = await resolvePin(undefined, dir);
    expect(validPin(first)).toBe(true);
    expect(await resolvePin(undefined, dir)).toBe(first);
    expect((await readFile(join(dir, "pin.txt"), "utf8")).trim()).toBe(first);
    await writeFile(join(dir, "pin.txt"), "111-11-111\n");
    expect(validPin(await resolvePin(undefined, dir))).toBe(true);
  });
});

describe("module", () => {
  it("never loads the camera code unless a camera is switched on", async () => {
    const source = await readFile(join(import.meta.dirname, "module.ts"), "utf8");
    // Types are erased at build time; a value import would load the video libraries at startup.
    expect(source).not.toMatch(/^import (?!type)[^;]*from "\.\/camera\.js"/m);
    expect(source).toMatch(/await import\("\.\/camera\.js"\)/);
  });
});

describe("choosing ffmpeg", () => {
  const bundled = async (): Promise<string | undefined> =>
    "/plugin/node_modules/ffmpeg-for-homebridge/ffmpeg";
  const none = async (): Promise<string | undefined> => undefined;

  it("uses only the path from the setting when there is one", async () => {
    expect(await ffmpegCandidates("/opt/ffmpeg", bundled)).toEqual([
      { path: "/opt/ffmpeg", origin: "ffmpegPath setting" },
    ]);
  });

  it("tries the bundled build first, then the one on PATH", async () => {
    const list = await ffmpegCandidates(undefined, bundled);
    expect(list.map((c) => c.path)).toEqual([
      "/plugin/node_modules/ffmpeg-for-homebridge/ffmpeg",
      "ffmpeg",
    ]);
  });

  it("goes straight to PATH when nothing was bundled", async () => {
    expect((await ffmpegCandidates(undefined, none)).map((c) => c.path)).toEqual(["ffmpeg"]);
  });

  it("skips a candidate that does not run and takes the next", async () => {
    const list = await ffmpegCandidates(undefined, bundled);
    const picked = await pickFfmpeg(list, async (path) => path === "ffmpeg");
    expect(picked).toMatchObject({ path: "ffmpeg", origin: "found on PATH" });
  });

  it("gives nothing back when none runs", async () => {
    expect(
      await pickFfmpeg(await ffmpegCandidates(undefined, bundled), async () => false),
    ).toBeUndefined();
  });
});
