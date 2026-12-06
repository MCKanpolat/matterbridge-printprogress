import {
  contactSensor,
  dimmableLight,
  MatterbridgeDynamicPlatform,
  MatterbridgeEndpoint,
  type BasePlatformConfig,
  type PlatformMatterbridge,
} from "matterbridge";
import type { AnsiLogger, LogLevel } from "matterbridge/logger";
import {
  BooleanState,
  BridgedDeviceBasicInformation,
  LevelControl,
  OnOff,
} from "matterbridge/matter/clusters";
import { join } from "node:path";
import type { CameraConfig, CameraEntry, CameraPublisher } from "./camera.js";
import { createReader, type PrinterType, type Reader, type Reading } from "./printers.js";

export type PrinterConfig = {
  id: string;
  name: string;
  type?: PrinterType;
  url: string;
  apiKey?: string;
  manufacturer?: string;
  model?: string;
  camera?: CameraConfig;
};

export type PrintProgressConfig = BasePlatformConfig & {
  printers: PrinterConfig[];
  pollingInterval?: number;
  idlePollingInterval?: number;
  ffmpegPath?: string;
  maxStreams?: number;
  homekitPin?: string;
  debug?: boolean;
};

type Printer = {
  config: PrinterConfig;
  read: Reader;
  light: MatterbridgeEndpoint;
  sensor: MatterbridgeEndpoint;
  done: MatterbridgeEndpoint;
  wasPrinting: boolean;
  finishedOpen: boolean;
  last?: Reading | null;
  timer?: ReturnType<typeof setTimeout>;
  task?: Promise<void>;
};

const MAX_LEVEL = 254;
const toLevel = (progress: number): number =>
  Math.max(1, Math.min(MAX_LEVEL, Math.round((progress / 100) * MAX_LEVEL)));

export default function initializePlugin(
  matterbridge: PlatformMatterbridge,
  log: AnsiLogger,
  config: PrintProgressConfig,
): PrintProgressPlatform {
  return new PrintProgressPlatform(matterbridge, log, config);
}

export class PrintProgressPlatform extends MatterbridgeDynamicPlatform {
  private readonly printers: Printer[] = [];
  private busyMs = 5000;
  private idleMs = 15000;
  private stopped = false;
  private cameras?: CameraPublisher;
  private cameraStart?: Promise<void>;

  constructor(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: PrintProgressConfig) {
    super(matterbridge, log, config);
    if (
      typeof this.verifyMatterbridgeVersion !== "function" ||
      !this.verifyMatterbridgeVersion("3.10.0")
    )
      throw new Error("This plugin requires Matterbridge >= 3.10.0");
  }

  override async onStart(reason?: string): Promise<void> {
    await this.ready;
    await this.clearSelect();
    this.log.info(`Print Progress starting (${reason ?? "startup"})`);
    const config = this.config as PrintProgressConfig;
    for (const entry of config.printers ?? []) {
      if (!entry?.id || !entry.name || !entry.url) {
        this.log.error("Skipping printer without id, name and url");
        continue;
      }
      this.printers.push(await this.register(entry, entry.type ?? "moonraker"));
    }
    // Poll quickly while printing (progress moves slowly) and rarely while idle.
    const seconds = (value: unknown, fallback: number): number =>
      Number.isFinite(Number(value)) && Number(value) >= 1 ? Number(value) : fallback;
    this.busyMs = seconds(config.pollingInterval, 5) * 1000;
    this.idleMs = Math.max(this.busyMs, seconds(config.idlePollingInterval, 15) * 1000);
    for (const printer of this.printers) this.schedule(printer, 0);
    this.cameraStart = this.startCameras(config);
    await this.cameraStart;
  }

  /** Cameras are optional and separate from Matter: a failure here never stops the sensors. */
  private async startCameras(config: PrintProgressConfig): Promise<void> {
    const entries: CameraEntry[] = (config.printers ?? [])
      .filter((entry) => entry?.id && entry.name && entry.url && entry.camera?.enabled)
      .map((entry) => ({ ...entry, type: entry.type ?? "moonraker", camera: entry.camera ?? {} }));
    if (!entries.length) return;
    try {
      // Loaded only now, so a broken or missing video library can never stop the Matter devices.
      const { CameraPublisher } = await import("./camera.js");
      this.cameras = new CameraPublisher(
        join(this.matterbridge.homeDirectory, "matterbridge-printprogress", "homekit"),
        config.ffmpegPath || undefined,
        config.homekitPin,
        this.log,
        config.maxStreams,
      );
      await this.cameras.start(entries);
    } catch (error) {
      this.log.error(
        `Cameras failed to start: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private schedule(printer: Printer, delay: number): void {
    if (this.stopped) return;
    printer.timer = setTimeout(() => {
      printer.task = this.refresh(printer)
        .catch(() => undefined)
        .finally(() => {
          printer.task = undefined;
          this.schedule(printer, printer.last?.printing ? this.busyMs : this.idleMs);
        });
    }, delay);
  }

  override async onConfigure(): Promise<void> {
    await super.onConfigure();
    await Promise.all(this.printers.map((printer) => this.refresh(printer)));
  }
  override async onChangeLoggerLevel(_logLevel: LogLevel): Promise<void> {}
  override async onShutdown(reason?: string): Promise<void> {
    this.stopped = true;
    for (const printer of this.printers) {
      clearTimeout(printer.timer);
      printer.read.close?.();
    }
    await Promise.all(this.printers.map((printer) => printer.task));
    // Let a camera start that is still running finish, so it can be stopped properly.
    await this.cameraStart?.catch(() => undefined);
    await this.cameras?.stop().catch(() => undefined);
    this.printers.length = 0;
    await super.onShutdown(reason);
    if (this.config.unregisterOnShutdown) await this.unregisterAllDevices();
  }

  private async register(entry: PrinterConfig, type: PrinterType): Promise<Printer> {
    const manufacturer = entry.manufacturer || "PrintProgress";
    const model = entry.model || "Print Progress";
    const progressName = `${entry.name} Print Progress`;
    const statusName = `${entry.name} Print Status`;
    const finishedName = `${entry.name} Print Finished`;

    // The progress light is read-only: any command is undone on the next refresh.
    const restore = (): void => void setTimeout(() => void this.refresh(printer), 300);
    const light = new MatterbridgeEndpoint(dimmableLight, { id: `${entry.id}-progress` })
      .createDefaultBridgedDeviceBasicInformationClusterServer(
        progressName,
        `${entry.id}-progress`,
        this.matterbridge.aggregatorVendorId,
        manufacturer,
        model,
        10000,
        "1.0.0",
      )
      .createDefaultOnOffClusterServer(false)
      .createDefaultLevelControlClusterServer(1, 1, MAX_LEVEL)
      .addRequiredClusters()
      .addCommandHandler("on", restore)
      .addCommandHandler("off", restore)
      .addCommandHandler("toggle", restore)
      .addCommandHandler("moveToLevel", restore)
      .addCommandHandler("moveToLevelWithOnOff", restore);

    // Matter BooleanState: true means contact (closed).
    const contact = (suffix: string, label: string): MatterbridgeEndpoint =>
      new MatterbridgeEndpoint(contactSensor, { id: `${entry.id}-${suffix}` })
        .createDefaultBridgedDeviceBasicInformationClusterServer(
          label,
          `${entry.id}-${suffix}`,
          this.matterbridge.aggregatorVendorId,
          manufacturer,
          model,
          10000,
          "1.0.0",
        )
        .createDefaultBooleanStateClusterServer(true)
        .addRequiredClusters();
    // Print Status: open while printing.
    const sensor = contact("status", statusName);
    // Print Finished: opens only when a print completes successfully.
    const done = contact("finished", finishedName);

    const printer: Printer = {
      config: entry,
      read: createReader(type, entry.url, entry.apiKey),
      light,
      sensor,
      done,
      wasPrinting: false,
      finishedOpen: false,
    };
    for (const [endpoint, label] of [
      [light, progressName],
      [sensor, statusName],
      [done, finishedName],
    ] as const) {
      const id = endpoint.id ?? label;
      this.setSelectDevice(id, label);
      if (this.validateDevice([label, id])) await this.registerDevice(endpoint);
    }
    return printer;
  }

  private async refresh(printer: Printer): Promise<void> {
    if (this.stopped) return;
    let reading: Reading | null = null;
    try {
      reading = await printer.read();
    } catch (error) {
      if (printer.last !== null)
        this.log.warn(
          `${printer.config.name}: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    if (this.stopped) return;
    if (
      reading &&
      (printer.last?.progress !== reading.progress || printer.last?.printing !== reading.printing)
    )
      this.log.info(
        `${printer.config.name}: ${reading.progress}%${reading.printing ? " (printing)" : ""}`,
      );
    if (reading) {
      // Open "finished" only on a real printing -> completed transition seen while
      // running, so restarting the plugin never fires a stale completion.
      if (reading.printing) {
        printer.wasPrinting = true;
        printer.finishedOpen = false;
      } else {
        if (printer.wasPrinting && reading.finished) {
          printer.finishedOpen = true;
          this.log.info(`${printer.config.name}: print finished`);
        }
        printer.wasPrinting = false;
      }
    }
    printer.last = reading;
    this.cameras?.update(printer.config.id, reading);
    await this.apply(printer, reading);
  }

  private async apply(printer: Printer, reading: Reading | null): Promise<void> {
    const online = reading !== null;
    for (const endpoint of [printer.light, printer.sensor, printer.done]) {
      if (endpoint.getAttribute(BridgedDeviceBasicInformation, "reachable") !== online)
        await endpoint.setAttribute(BridgedDeviceBasicInformation, "reachable", online, this.log);
    }
    if (!reading) return;
    // On while printing, even at 0%, so a running print never looks like an idle printer.
    const on = reading.printing || reading.progress > 0;
    if (printer.light.getAttribute(OnOff, "onOff") !== on)
      await printer.light.setAttribute(OnOff, "onOff", on, this.log);
    const level = toLevel(reading.progress);
    if (printer.light.getAttribute(LevelControl, "currentLevel") !== level)
      await printer.light.setAttribute(LevelControl, "currentLevel", level, this.log);
    const contact = !reading.printing;
    if (printer.sensor.getAttribute(BooleanState, "stateValue") !== contact)
      await printer.sensor.setAttribute(BooleanState, "stateValue", contact, this.log);
    const doneContact = !printer.finishedOpen;
    if (printer.done.getAttribute(BooleanState, "stateValue") !== doneContact)
      await printer.done.setAttribute(BooleanState, "stateValue", doneContact, this.log);
  }
}
