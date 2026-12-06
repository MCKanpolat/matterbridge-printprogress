import { crc32, deflateSync } from "node:zlib";

/**
 * Draws the print progress as a small PNG that ffmpeg lays over the picture.
 * It uses a built-in digit font on purpose: ffmpeg's drawtext needs FreeType and a font file,
 * and many builds (Homebrew's default, small gateways) have neither. `overlay` is always there.
 */
export type OverlayConfig = {
  enabled?: boolean;
  position?: "top-right" | "top-left" | "bottom-right" | "bottom-left";
  /** Digit height in pixels on a 720 px tall picture. Scales with the picture. */
  fontSize?: number;
  /** Text colour, like #ffffff. */
  color?: string;
  /** Box behind the text, like #000000. */
  background?: string;
  /** Box opacity from 0 (none) to 1. */
  backgroundOpacity?: number;
  /** Show the label also when no print is running. */
  showWhenIdle?: boolean;
};

export type OverlaySettings = Required<OverlayConfig>;

const GLYPHS: Record<string, string[]> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "%": ["11001", "11010", "00010", "00100", "01000", "01011", "10011"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};
const POSITIONS = ["top-right", "top-left", "bottom-right", "bottom-left"] as const;

const HEX = /^#?([0-9a-f]{6})$/i;
const rgb = (value: unknown, fallback: [number, number, number]): [number, number, number] => {
  const match = typeof value === "string" ? HEX.exec(value.trim()) : null;
  if (!match?.[1]) return fallback;
  const n = parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

export function overlaySettings(config: OverlayConfig | undefined): OverlaySettings {
  const size = Number(config?.fontSize);
  const opacity = Number(config?.backgroundOpacity);
  return {
    enabled: config?.enabled === true,
    position: POSITIONS.find((p) => p === config?.position) ?? "top-right",
    fontSize: Number.isFinite(size) && size >= 7 ? Math.min(Math.round(size), 200) : 36,
    color: HEX.test(String(config?.color ?? "")) ? String(config?.color) : "#ffffff",
    background: HEX.test(String(config?.background ?? "")) ? String(config?.background) : "#000000",
    backgroundOpacity: Number.isFinite(opacity) && opacity >= 0 && opacity <= 1 ? opacity : 0.45,
    showWhenIdle: config?.showWhenIdle === true,
  };
}

/** The label for a reading: "47%" while printing, nothing otherwise (unless asked). */
export function overlayLabel(
  reading: { progress: number; printing: boolean } | null | undefined,
  settings: OverlaySettings,
): string {
  if (!reading) return "";
  if (!reading.printing && !settings.showWhenIdle) return "";
  return `${Math.max(0, Math.min(100, Math.round(reading.progress)))}%`;
}

function png(width: number, height: number, rgba: Buffer): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++)
    rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Room for "100%". The picture keeps one size, so ffmpeg never has to rebuild its filters. */
const CANVAS_CHARS = 4;

/**
 * Renders `text` (digits, %, . and spaces) for a picture `pictureHeight` pixels tall.
 * The image always has the same size; only the box and text inside it change.
 * Empty text gives a fully transparent image, so nothing shows.
 */
export function renderOverlay(
  text: string,
  settings: OverlaySettings,
  pictureHeight: number,
): Buffer {
  const chars = [...text].filter((c) => GLYPHS[c]).slice(0, CANVAS_CHARS);
  const scale = Math.max(1, Math.round((settings.fontSize / 7) * (pictureHeight / 720)));
  const pad = scale * 3;
  const cell = 6 * scale;
  const width = pad * 2 + CANVAS_CHARS * cell - scale;
  const height = pad * 2 + 7 * scale;
  const pixels = Buffer.alloc(width * height * 4);
  if (!chars.length) return png(width, height, pixels);
  const [br, bg, bb] = rgb(settings.background, [0, 0, 0]);
  const [fr, fg, fb] = rgb(settings.color, [255, 255, 255]);
  const alpha = Math.round(settings.backgroundOpacity * 255);
  // The box hugs the text and sits against the corner the label is placed in.
  const boxWidth = pad * 2 + chars.length * cell - scale;
  const boxLeft = settings.position.endsWith("right") ? width - boxWidth : 0;
  for (let y = 0; y < height; y++)
    for (let x = boxLeft; x < boxLeft + boxWidth; x++)
      pixels.set([br, bg, bb, alpha], (y * width + x) * 4);
  chars.forEach((char, index) => {
    GLYPHS[char]?.forEach((row, y) => {
      [...row].forEach((bit, x) => {
        if (bit !== "1") return;
        for (let dy = 0; dy < scale; dy++)
          for (let dx = 0; dx < scale; dx++) {
            const px = boxLeft + pad + (index * 6 + x) * scale + dx;
            const py = pad + y * scale + dy;
            pixels.set([fr, fg, fb, 255], (py * width + px) * 4);
          }
      });
    });
  });
  return png(width, height, pixels);
}

/** The ffmpeg `overlay` position for a corner, with a margin that scales with the picture. */
export function overlayPosition(position: OverlaySettings["position"]): string {
  const margin = "H/40";
  const x = position.endsWith("right") ? `W-w-${margin}` : margin;
  const y = position.startsWith("bottom") ? `H-h-${margin}` : margin;
  return `x=${x}:y=${y}`;
}
