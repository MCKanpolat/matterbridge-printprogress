import { crc32, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { overlayLabel, overlayPosition, overlaySettings, renderOverlay } from "./overlay.js";

const on = overlaySettings({ enabled: true });

/** Width and height are stored big-endian in the PNG header. */
const size = (png: Buffer): [number, number] => [png.readUInt32BE(16), png.readUInt32BE(20)];

describe("overlaySettings", () => {
  it("is off by default and has sensible defaults", () => {
    expect(overlaySettings(undefined)).toMatchObject({
      enabled: false,
      position: "top-right",
      fontSize: 36,
      color: "#ffffff",
      background: "#000000",
      showWhenIdle: false,
    });
  });
  it("keeps valid values and replaces bad ones", () => {
    const s = overlaySettings({
      enabled: true,
      position: "bottom-left",
      fontSize: 60,
      color: "#ff0000",
      backgroundOpacity: 0,
    });
    expect(s).toMatchObject({
      position: "bottom-left",
      fontSize: 60,
      color: "#ff0000",
      backgroundOpacity: 0,
    });
    const bad = overlaySettings({
      enabled: true,
      position: "middle" as never,
      fontSize: 2,
      color: "red",
      backgroundOpacity: 5,
    });
    expect(bad).toMatchObject({
      position: "top-right",
      fontSize: 36,
      color: "#ffffff",
      backgroundOpacity: 0.45,
    });
  });
});

describe("overlayLabel", () => {
  it("shows the percentage only while printing, unless asked", () => {
    expect(overlayLabel({ progress: 47, printing: true }, on)).toBe("47%");
    expect(overlayLabel({ progress: 100, printing: false }, on)).toBe("");
    expect(overlayLabel(null, on)).toBe("");
    expect(
      overlayLabel(
        { progress: 100, printing: false },
        overlaySettings({ enabled: true, showWhenIdle: true }),
      ),
    ).toBe("100%");
  });
  it("keeps the number between 0 and 100", () => {
    expect(overlayLabel({ progress: 140, printing: true }, on)).toBe("100%");
    expect(overlayLabel({ progress: -3, printing: true }, on)).toBe("0%");
  });
});

describe("renderOverlay", () => {
  it("makes a valid PNG: every chunk checksum matches and the pixels decompress to the right size", () => {
    const png = renderOverlay("47%", on, 720);
    let offset = 8;
    let idat = Buffer.alloc(0);
    while (offset < png.length) {
      const length = png.readUInt32BE(offset);
      const body = png.subarray(offset + 4, offset + 8 + length);
      expect(png.readUInt32BE(offset + 8 + length)).toBe(crc32(body) >>> 0);
      if (body.subarray(0, 4).toString() === "IDAT") idat = Buffer.concat([idat, body.subarray(4)]);
      offset += 12 + length;
    }
    expect(offset).toBe(png.length);
    const [w, h] = size(png);
    expect(inflateSync(idat).length).toBe((w * 4 + 1) * h);
  });
  it("makes a PNG", () => {
    const png = renderOverlay("47%", on, 720);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
  it("always has the same size, so ffmpeg never has to rebuild its filters", () => {
    const sizes = ["", "5%", "47%", "100%"].map((t) => size(renderOverlay(t, on, 720)).join("x"));
    expect(new Set(sizes).size).toBe(1);
  });
  it("grows with the picture and the font size", () => {
    const [w720] = size(renderOverlay("47%", on, 720));
    const [w1080] = size(renderOverlay("47%", on, 1080));
    const [wBig] = size(
      renderOverlay("47%", overlaySettings({ enabled: true, fontSize: 72 }), 720),
    );
    expect(w1080).toBeGreaterThan(w720);
    expect(wBig).toBeGreaterThan(w720);
  });
  it("ignores characters it has no glyph for", () => {
    expect(renderOverlay("a4b7", on, 720).equals(renderOverlay("47", on, 720))).toBe(true);
  });
});

describe("overlayPosition", () => {
  it("places the label in each corner with a margin", () => {
    expect(overlayPosition("top-right")).toBe("x=W-w-H/40:y=H/40");
    expect(overlayPosition("top-left")).toBe("x=H/40:y=H/40");
    expect(overlayPosition("bottom-right")).toBe("x=W-w-H/40:y=H-h-H/40");
    expect(overlayPosition("bottom-left")).toBe("x=H/40:y=H-h-H/40");
  });
});
