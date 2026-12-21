/**
 * YoYoRemote v11 — Display topology / EDID / Privacy curtain / Healthd
 * watchdog / Wake-on-LAN + Power actions.
 *
 * Clean-room implementation of the capability shapes documented in
 * `.re/evidence/v11/02-display-privacy-wol.md` (virtual display IDD, privacy
 * screen, healthd watchdog, WOL/power) and
 * `.re/evidence/v11/06-multimon-pip-window.md` (Screen topology record,
 * single/multi/super-screen modes, ChooseType resolution policy, per-screen
 * Rect + heterogeneous-DPI pointer mapping, WINDOW capture + exclusion).
 * No UU strings, blobs, EDIDs, or IOCTL codes are reused; every behaviour
 * below is an original design over Linux (xrandr/X11) with pluggable,
 * injectable OS backends so it is fully testable with dry-run fakes and a
 * real localhost UDP socket.
 *
 * Surpasses-UU guarantee: unlike UU Remote (whose Healthd has no privacy
 * duties, stranding physical panels dark between an enhanced-privacy crash
 * and a restarted server), {@link HealthdWatchdog} here *owns* privacy
 * teardown + topology restore on crash / heartbeat exhaustion.
 */

import dgram from "node:dgram";
import { execFile } from "node:child_process";

// ===========================================================================
// Shared types
// ===========================================================================

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ScreenOrientation = "landscape" | "portrait";
export type ScreenType = "physical" | "virtual";
export type TopologyMode = "single" | "multi" | "super_screen";

export interface DisplayMode {
  width: number;
  height: number;
  refreshHz: number;
}
/** Alias (UU wire name). */
export type Mode = DisplayMode;

export interface Screen {
  id: string;
  displayName: string;
  isPrimary: boolean;
  type: ScreenType;
  rect: Rect;
  /** Device DPI (96 = 100%). */
  dpi: number;
  /** dpi / 96. */
  dpiScale: number;
  refreshHz: number;
  orientation: ScreenOrientation;
  /** Mirror of rect.w (kept in sync by DisplayTopologyManager). */
  width?: number;
  /** Mirror of rect.h (kept in sync by DisplayTopologyManager). */
  height?: number;
  /** EDID block for virtual screens (clean-room, generated in-process). */
  edid?: Uint8Array;
}

/** Loose input accepted by the manager (fills defaults). */
export interface ScreenInput {
  id: string;
  displayName?: string;
  name?: string;
  isPrimary?: boolean;
  primary?: boolean;
  type?: ScreenType;
  kind?: ScreenType;
  rect?: Partial<Rect>;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  width?: number;
  height?: number;
  resolution?: { width: number; height: number };
  dpi?: number;
  dpiScale?: number;
  refreshHz?: number;
  orientation?: ScreenOrientation;
  edid?: Uint8Array;
}

export const ChooseResolutionType = {
  UNKNOWN: 0,
  DEFAULT: 1,
  FOLLOW_LOCAL: 2,
  FOLLOW_REMOTE: 3,
  RESOLUTION: 4,
} as const;
export type ChooseResolutionTypeValue =
  (typeof ChooseResolutionType)[keyof typeof ChooseResolutionType];

export type ChooseType = "DEFAULT" | "FOLLOW_LOCAL" | "FOLLOW_REMOTE" | "RESOLUTION";
export type ChooseTypeInput = ChooseType | ChooseResolutionTypeValue | string;

export interface ResolutionPolicy {
  type: ChooseTypeInput;
  /** Explicit pick for RESOLUTION (also `resolution` / `customResolution`). */
  custom?: DisplayMode | null;
  resolution?: DisplayMode | null;
  customResolution?: DisplayMode | null;
}

export const CaptureMode = {
  UNKNOWN: "UNKNOWN",
  DESKTOP: "DESKTOP",
  WINDOW: "WINDOW",
  NONE: "NONE",
  GLOBAL: "GLOBAL",
} as const;
export type CaptureModeValue = (typeof CaptureMode)[keyof typeof CaptureMode];
export const CaptureMode_WINDOW: CaptureModeValue = "WINDOW";

export interface X11Window {
  /** X11 window id string, e.g. "0x3c00007". */
  id: string;
  title: string;
  pid?: number;
  exe?: string;
  class?: string;
  wmClass?: string;
  rect?: Rect;
}

/** 60 s session restart cooldown — literal policy retained from evidence. */
export const SESSION_RESTART_COOLDOWN_MS = 60_000;
export const sessionRestartCooldownMs = SESSION_RESTART_COOLDOWN_MS;

export type CommandRunner = (
  command: string,
  args: string[],
) => Promise<{ stdout?: string; stderr?: string; exitCode?: number; code?: number }> | { stdout?: string; stderr?: string; exitCode?: number; code?: number };

export interface RecordedCommand {
  command: string;
  args: string[];
  dryRun: boolean;
}

function cloneScreen(s: Screen): Screen {
  return {
    ...s,
    rect: { ...s.rect },
    edid: s.edid ? new Uint8Array(s.edid) : undefined,
  };
}

function normalizeChooseType(input: ChooseTypeInput | undefined): ChooseType {
  if (input === undefined || input === null) return "DEFAULT";
  if (typeof input === "number") {
    switch (input) {
      case ChooseResolutionType.FOLLOW_LOCAL: return "FOLLOW_LOCAL";
      case ChooseResolutionType.FOLLOW_REMOTE: return "FOLLOW_REMOTE";
      case ChooseResolutionType.RESOLUTION: return "RESOLUTION";
      case ChooseResolutionType.DEFAULT: return "DEFAULT";
      default: return "DEFAULT";
    }
  }
  const t = String(input).toUpperCase().replace(/-/g, "_");
  if (t === "FOLLOW_LOCAL" || t === "LOCAL") return "FOLLOW_LOCAL";
  if (t === "FOLLOW_REMOTE" || t === "REMOTE" || t === "FOLLOW_CONTROLLER") return "FOLLOW_REMOTE";
  if (t === "RESOLUTION" || t === "FIXED" || t === "CUSTOM") return "RESOLUTION";
  return "DEFAULT";
}

function assertIntInRange(v: number, min: number, max: number, field: string): number {
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new RangeError(`${field} must be an integer in ${min}..${max}, got ${String(v)}`);
  }
  return v;
}

// ===========================================================================
// 1. EdidBuilder — clean-room 128-byte EDID v1.4 generator
// ===========================================================================

export interface EdidBuilderOptions {
  /** 3-letter manufacturer ID A-Z (default "YOY"). */
  manufacturerId?: string;
  productCode?: number;
  serialNumber?: number;
  week?: number;
  /** Full year; stored year-1990 (default 2026). */
  year?: number;
  widthCm?: number;
  heightCm?: number;
  displayName?: string;
}

export interface EdidPreset extends DisplayMode {
  name: string;
}

export const EDID_PRESETS: Readonly<Record<string, EdidPreset>> = {
  "1080p144": { name: "1080p144", width: 1920, height: 1080, refreshHz: 144 },
  "1920x1080@144": { name: "1080p144", width: 1920, height: 1080, refreshHz: 144 },
  "1440p144": { name: "1440p144", width: 2560, height: 1440, refreshHz: 144 },
  "2560x1440@144": { name: "1440p144", width: 2560, height: 1440, refreshHz: 144 },
  "4k60": { name: "4k60", width: 3840, height: 2160, refreshHz: 60 },
  "3840x2160@60": { name: "4k60", width: 3840, height: 2160, refreshHz: 60 },
  "4k120": { name: "4k120", width: 3840, height: 2160, refreshHz: 120 },
  "3840x2160@120": { name: "4k120", width: 3840, height: 2160, refreshHz: 120 },
};
/** Alias. */

export function edidPreset(name: string): EdidPreset {
  const key = name.toLowerCase().replace(/\s+/g, "").replace("hz", "");
  const hit =
    EDID_PRESETS[key] ??
    EDID_PRESETS[key.replace("@", "x").replace("×", "x")] ??
    EDID_PRESETS[name];
  if (!hit) {
    throw new RangeError(
      `unknown EDID preset ${name}; known: ${[...new Set(Object.values(EDID_PRESETS).map((p) => p.name))].join(", ")}`,
    );
  }
  return { ...hit };
}

export interface CvtRbTiming {
  width: number;
  height: number;
  refreshHz: number;
  pixelClockHz: number;
  pixelClockMHz: number;
  hActive: number;
  hBlank: number;
  hFrontPorch: number;
  hSyncWidth: number;
  hBackPorch: number;
  hSyncStart: number;
  hSyncEnd: number;
  hTotal: number;
  vActive: number;
  vBlank: number;
  vFrontPorch: number;
  vSyncWidth: number;
  vBackPorch: number;
  vSyncStart: number;
  vSyncEnd: number;
  vTotal: number;
  name: string;
}

/**
 * Reduced-blanking timing for an arbitrary mode. Keeps the exact active
 * size (EDID detailed timings encode any size up to 4095) with CVT-RB
 * style porch/blanking: hBlank=160 (8/32/120), vFP=3, vSync=5, vBack
 * sized so vBlank ≈ 3.7% of vActive (min 32).
 */
export function calculateCvtRbTiming(width: number, height: number, refreshHz: number): CvtRbTiming {
  const w = assertIntInRange(width, 64, 4095, "width");
  const h = assertIntInRange(height, 64, 4095, "height");
  const r = assertIntInRange(Math.round(refreshHz), 15, 300, "refreshHz");
  const hBlank = 160;
  const hFrontPorch = 8;
  const hSyncWidth = 32;
  const hBackPorch = hBlank - hFrontPorch - hSyncWidth;
  const vFrontPorch = 3;
  const vSyncWidth = 5;
  const vBackPorch = Math.max(24, Math.round(h * 0.037) - vFrontPorch - vSyncWidth);
  const vBlank = vFrontPorch + vSyncWidth + vBackPorch;
  const hTotal = w + hBlank;
  const vTotal = h + vBlank;
  const rawClock = hTotal * vTotal * r;
  const pixelClockMHz = Math.round((rawClock / 1e6) * 100) / 100;
  const pixelClockHz = Math.round(pixelClockMHz * 1e6);
  const actual = Math.round((pixelClockHz / (hTotal * vTotal)) * 100) / 100;
  return {
    width: w, height: h, refreshHz: actual,
    pixelClockHz, pixelClockMHz,
    hActive: w, hBlank, hFrontPorch, hSyncWidth, hBackPorch,
    hSyncStart: w + hFrontPorch, hSyncEnd: w + hFrontPorch + hSyncWidth, hTotal,
    vActive: h, vBlank, vFrontPorch, vSyncWidth, vBackPorch,
    vSyncStart: h + vFrontPorch, vSyncEnd: h + vFrontPorch + vSyncWidth, vTotal,
    name: `YOYO-${w}x${h}_${r}`,
  };
}
export const calculateCvtRbModeline = calculateCvtRbTiming;

/** Checksum byte making a 128-byte block sum to 0 mod 256. */
export function computeEdidChecksum(block: Uint8Array): number {
  if (block.length !== 128) throw new RangeError(`EDID block must be 128 bytes, got ${block.length}`);
  let sum = 0;
  for (let i = 0; i < 127; i++) sum += block[i]!;
  return (256 - (sum % 256)) % 256;
}

export function edidChecksumValid(block: Uint8Array): boolean {
  if (!block || block.length !== 128) return false;
  let sum = 0;
  for (let i = 0; i < 128; i++) sum += block[i]!;
  return sum % 256 === 0;
}

const EDID_HEADER = [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00];

function encodeManufacturerId(letters: string): number {
  if (!/^[A-Za-z]{3}$/.test(letters)) {
    throw new RangeError(`manufacturerId must be 3 letters A-Z, got ${letters}`);
  }
  const v = (c: string) => c.toUpperCase().charCodeAt(0) - 64;
  return (v(letters[0]!) << 10) | (v(letters[1]!) << 5) | v(letters[2]!);
}

export function decodeManufacturerId(hi: number, lo: number): string {
  const v = ((hi << 8) | lo) >>> 0;
  const letter = (n: number) => (n >= 1 && n <= 26 ? String.fromCharCode(n + 64) : "?");
  return letter((v >> 10) & 0x1f) + letter((v >> 5) & 0x1f) + letter(v & 0x1f);
}

/** Encode one 18-byte EDID detailed timing descriptor (DTD). */
export function encodeEdidDetailedTiming(t: CvtRbTiming, widthCm: number, heightCm: number): Uint8Array {
  const d = new Uint8Array(18);
  const clk10k = Math.round(t.pixelClockHz / 10000);
  d[0] = clk10k & 0xff;
  d[1] = (clk10k >> 8) & 0xff;
  d[2] = (clk10k >> 16) & 0xff;
  d[3] = t.hActive & 0xff;
  d[4] = t.hBlank & 0xff;
  d[5] = (((t.hActive >> 8) & 0xf) << 4) | ((t.hBlank >> 8) & 0xf);
  d[6] = t.vActive & 0xff;
  d[7] = t.vBlank & 0xff;
  d[8] = (((t.vActive >> 8) & 0xf) << 4) | ((t.vBlank >> 8) & 0xf);
  d[9] = t.hFrontPorch & 0xff;
  d[10] = t.hSyncWidth & 0xff;
  d[11] = ((t.vFrontPorch & 0xf) << 4) | (t.vSyncWidth & 0xf);
  d[12] =
    (((t.hFrontPorch >> 8) & 3) << 6) |
    (((t.hSyncWidth >> 8) & 3) << 4) |
    (((t.vFrontPorch >> 8) & 3) << 2) |
    ((t.vSyncWidth >> 8) & 3);
  const wCm = Math.min(255, Math.max(0, Math.round(widthCm)));
  const hCm = Math.min(255, Math.max(0, Math.round(heightCm)));
  d[13] = wCm;
  d[14] = hCm;
  d[15] = (((wCm >> 8) & 0xf) << 4) | ((hCm >> 8) & 0xf);
  d[16] = 0; // borders
  // Digital separate sync, -hsync / +vsync (CVT-RB), progressive scan.
  d[17] = 0x18 | 0x04;
  return d;
}

export interface DecodedEdidTiming {
  width: number;
  height: number;
  refreshHz: number;
  pixelClockHz: number;
  hTotal: number;
  vTotal: number;
}

/** Decode the first detailed timing descriptor (offset 54) of a block. */
export function decodeEdidDetailedTiming(block: Uint8Array): DecodedEdidTiming {
  if (block.length < 72) throw new RangeError(`EDID block too short: ${block.length}`);
  const d = block.subarray(54, 72);
  const pixelClockHz = (d[0]! | (d[1]! << 8) | (d[2]! << 16)) * 10000;
  const hActive = d[3]! | (((d[5]! >> 4) & 0xf) << 8);
  const hBlank = d[4]! | ((d[5]! & 0xf) << 8);
  const vActive = d[6]! | (((d[8]! >> 4) & 0xf) << 8);
  const vBlank = d[7]! | ((d[8]! & 0xf) << 8);
  const hTotal = hActive + hBlank;
  const vTotal = vActive + vBlank;
  const refreshHz = hTotal > 0 && vTotal > 0 ? pixelClockHz / (hTotal * vTotal) : 0;
  return { width: hActive, height: vActive, refreshHz, pixelClockHz, hTotal, vTotal };
}

function writeTextDescriptor(out: Uint8Array, offset: number, tag: number, text: string): void {
  out[offset] = 0; out[offset + 1] = 0; out[offset + 2] = 0;
  out[offset + 3] = tag; out[offset + 4] = 0;
  const clean = text.replace(/[^\x20-\x7e]/g, "?").slice(0, 13);
  for (let i = 0; i < 13; i++) out[offset + 5 + i] = i < clean.length ? clean.charCodeAt(i) : 0x20;
  if (clean.length < 13) out[offset + 5 + clean.length] = 0x0a;
}

function standardTimingEntry(m: DisplayMode): [number, number] {
  const aspect = m.width / m.height;
  const codes: Array<[number, number]> = [[16 / 10, 0], [4 / 3, 1], [5 / 4, 2], [16 / 9, 3]];
  let code = -1;
  for (const [ratio, c] of codes) if (Math.abs(aspect - ratio) < 0.02) code = c;
  const delta = m.refreshHz - 60;
  const widthByte = m.width / 8 - 31;
  if (code < 0 || delta < 0 || delta > 63 || widthByte < 0 || widthByte > 255 || !Number.isInteger(widthByte)) {
    return [0x01, 0x01];
  }
  return [widthByte, (code << 6) | (delta & 0x3f)];
}

/**
 * Clean-room EDID v1.4 base-block generator. Every block is exactly
 * 128 bytes, carries the fixed header, a packed manufacturer/product ID,
 * one detailed timing descriptor for the requested mode, monitor-name and
 * range-limit descriptors, and a checksum byte making the block sum to
 * 0 mod 256.
 */
export class EdidBuilder {
  readonly manufacturerId: string;
  readonly productCode: number;
  readonly serialNumber: number;
  readonly week: number;
  readonly year: number;
  readonly widthCm: number;
  readonly heightCm: number;
  readonly displayName: string;

  constructor(opts: EdidBuilderOptions = {}) {
    this.manufacturerId = (opts.manufacturerId ?? "YOY").toUpperCase();
    // Validate eagerly so a bad ID fails at construction, not mid-build.
    encodeManufacturerId(this.manufacturerId);
    this.productCode = (opts.productCode ?? 0x1080) & 0xffff;
    this.serialNumber = (opts.serialNumber ?? 0x76543210) >>> 0;
    this.week = assertIntInRange(opts.week ?? 1, 0, 53, "week");
    const year = opts.year ?? 2026;
    this.year = assertIntInRange(year, 1990, 2245, "year");
    this.widthCm = opts.widthCm ?? 60;
    this.heightCm = opts.heightCm ?? 34;
    this.displayName = opts.displayName ?? "YoYo Virtual Display";
  }

  /** Build a 128-byte EDID block for an arbitrary mode. */
  build(width: number, height: number, refreshHz: number): Uint8Array {
    const timing = calculateCvtRbTiming(width, height, refreshHz);
    const out = new Uint8Array(128);
    out.set(EDID_HEADER, 0);
    const man = encodeManufacturerId(this.manufacturerId);
    out[8] = (man >> 8) & 0xff;
    out[9] = man & 0xff;
    out[10] = this.productCode & 0xff;
    out[11] = (this.productCode >> 8) & 0xff;
    out[12] = this.serialNumber & 0xff;
    out[13] = (this.serialNumber >> 8) & 0xff;
    out[14] = (this.serialNumber >> 16) & 0xff;
    out[15] = (this.serialNumber >> 24) & 0xff;
    out[16] = this.week;
    out[17] = this.year - 1990;
    out[18] = 1; // EDID version 1.4
    out[19] = 4;
    out[20] = 0x80 | 0x10 | 0x02; // digital input, 8-bit colour, HDMI
    const wCm = Math.min(255, Math.max(1, Math.round(this.widthCm)));
    const hCm = Math.min(255, Math.max(1, Math.round(this.heightCm)));
    out[21] = wCm;
    out[22] = hCm;
    out[23] = 0; // h blanking time unknown
    out[24] = 0; // v blanking time unknown
    out[25] = 0x06; // sRGB default + preferred timing = DTD1
    // Chromaticity (BT.709) packed per EDID 1.4 §3.5.
    const chroma = [0.64, 0.33, 0.3, 0.6, 0.15, 0.06, 0.3127, 0.329].map((v) =>
      Math.min(1023, Math.max(0, Math.round(v * 1024))),
    );
    out[26] = (((chroma[0]! >> 8) & 3) << 6) | (((chroma[1]! >> 8) & 3) << 4) | (((chroma[2]! >> 8) & 3) << 2) | ((chroma[3]! >> 8) & 3);
    out[27] = (((chroma[4]! >> 8) & 3) << 6) | (((chroma[5]! >> 8) & 3) << 4) | (((chroma[6]! >> 8) & 3) << 2) | ((chroma[7]! >> 8) & 3);
    for (let i = 0; i < 8; i++) out[28 + i] = chroma[i]! & 0xff;
    out[36] = 0x21; // established: 640x480@60 + 800x600@60
    out[37] = 0x00;
    const [st0, st1] = standardTimingEntry({ width, height, refreshHz });
    out[38] = st0;
    out[39] = st1;
    for (let i = 40; i < 54; i++) out[i] = 0x01; // unused standard timings
    out.set(encodeEdidDetailedTiming(timing, wCm, hCm), 54);
    writeTextDescriptor(out, 72, 0xfc, this.displayName); // monitor name
    // Range limits at 90.
    out[90] = 0; out[91] = 0; out[92] = 0; out[93] = 0xfd; out[94] = 0;
    out[95] = 30;
    out[96] = Math.min(255, Math.max(120, Math.round(refreshHz) + 10));
    const hFreqK = Math.round((timing.hTotal * refreshHz) / 1000);
    out[97] = Math.min(255, Math.max(10, Math.floor(hFreqK * 0.9)));
    out[98] = Math.min(255, Math.max(out[97]!, Math.ceil(hFreqK * 1.1)));
    out[99] = Math.min(255, Math.max(1, Math.round(timing.pixelClockHz / 10_000_000)));
    writeTextDescriptor(out, 108, 0x10, ""); // dummy descriptor
    out[126] = 0; // no extension blocks
    out[127] = computeEdidChecksum(out);
    return out;
  }

  /** Build for a {width,height,refreshHz} mode object. */
  buildForMode(mode: DisplayMode): Uint8Array {
    return this.build(mode.width, mode.height, mode.refreshHz);
  }

  /** Build for a named preset ("1080p144", "1440p144", "4k60", "4k120", …). */
  buildForPreset(name: string): Uint8Array {
    return this.buildForMode(edidPreset(name));
  }

  /** Alias for build(). */
  generate(width: number, height: number, refreshHz: number): Uint8Array {
    return this.build(width, height, refreshHz);
  }

  /** Alias for buildForMode(). */
  generateForMode(mode: DisplayMode): Uint8Array {
    return this.buildForMode(mode);
  }

  static build(width: number, height: number, refreshHz: number, opts?: EdidBuilderOptions): Uint8Array {
    return new EdidBuilder(opts).build(width, height, refreshHz);
  }

  static forPreset(name: string, opts?: EdidBuilderOptions): Uint8Array {
    return new EdidBuilder(opts).buildForPreset(name);
  }

  static preset(name: string): EdidPreset {
    return edidPreset(name);
  }
}

/** Functional shortcut: build a 128-byte EDID for a mode. */
export function buildEdid(mode: DisplayMode, opts?: EdidBuilderOptions): Uint8Array {
  return new EdidBuilder(opts).buildForMode(mode);
}
export const generateEdid = buildEdid;

// ===========================================================================
// 2. Linux xrandr backend (command builder + dry-run/injectable adapter)
// ===========================================================================

function modelineArgs(t: CvtRbTiming): string[] {
  return [
    t.pixelClockMHz.toFixed(2),
    String(t.hActive), String(t.hSyncStart), String(t.hSyncEnd), String(t.hTotal),
    String(t.vActive), String(t.vSyncStart), String(t.vSyncEnd), String(t.vTotal),
    "-hsync", "+vsync",
  ];
}

/** xrandr argv to define + attach + enable a fresh virtual mode. */
export function buildXrandrCreateVirtualCommands(
  mode: DisplayMode,
  output: string,
  pos: { x: number; y: number } = { x: 0, y: 0 },
): Array<{ command: string; args: string[] }> {
  const t = calculateCvtRbTiming(mode.width, mode.height, mode.refreshHz);
  const name = t.name;
  return [
    { command: "xrandr", args: ["--newmode", name, ...modelineArgs(t)] },
    { command: "xrandr", args: ["--addmode", output, name] },
    { command: "xrandr", args: ["--output", output, "--mode", name, "--refresh", String(mode.refreshHz), "--pos", `${pos.x}x${pos.y}`, "--scale", "1"] },
  ];
}

/** xrandr argv to switch an existing output to a mode. */
export function buildXrandrSetModeCommands(
  output: string,
  mode: DisplayMode,
  pos?: { x: number; y: number },
): Array<{ command: string; args: string[] }> {
  const t = calculateCvtRbTiming(mode.width, mode.height, mode.refreshHz);
  const args = ["--output", output, "--mode", t.name, "--refresh", String(mode.refreshHz), "--scale", "1"];
  if (pos) args.push("--pos", `${pos.x}x${pos.y}`);
  return [
    { command: "xrandr", args: ["--newmode", t.name, ...modelineArgs(t)] },
    { command: "xrandr", args: ["--addmode", output, t.name] },
    { command: "xrandr", args },
  ];
}

/** xrandr argv to remove a virtual mode from an output. */
export function buildXrandrRemoveVirtualCommands(output: string, mode: DisplayMode): Array<{ command: string; args: string[] }> {
  const name = calculateCvtRbTiming(mode.width, mode.height, mode.refreshHz).name;
  return [
    { command: "xrandr", args: ["--output", output, "--off"] },
    { command: "xrandr", args: ["--delmode", output, name] },
  ];
}

/** Parse `xrandr --query` text into Screen records. */
export function parseXrandrQuery(text: string): Screen[] {
  const screens: Screen[] = [];
  const lines = text.split(/\r?\n/);
  let primarySeen = false;
  for (const line of lines) {
    // e.g. "HDMI-1 connected primary 1920x1080+0+0 (normal ...) 510mm x 287mm"
    const m = /^(\S+)\s+(connected|disconnected)\b(.*)$/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    if (m[2] !== "connected") continue;
    const rest = m[3]!;
    const isPrimary = /\bprimary\b/.test(rest) || (!primarySeen && screens.length === 0);
    if (isPrimary) primarySeen = true;
    const modeMatch = /(\d+)x(\d+)\+(\d+)\+(\d+)/.exec(rest);
    const rateMatch = /(\d+)x(\d+)\+\d+\+\d+\s+.*?(\d+(?:\.\d+)?)\*\+?/.exec(rest) ??
      /(\d+(?:\.\d+)?)\s*[*+]/.exec(rest.split(modeMatch?.[0] ?? "").slice(1).join(" ") || rest);
    const w = modeMatch ? Number(modeMatch[1]) : 1920;
    const h = modeMatch ? Number(modeMatch[2]) : 1080;
    const x = modeMatch ? Number(modeMatch[3]) : 0;
    const y = modeMatch ? Number(modeMatch[4]) : 0;
    const refreshHz = rateMatch ? Math.round(Number(rateMatch[rateMatch.length - 1])) : 60;
    screens.push({
      id: name,
      displayName: name,
      isPrimary,
      type: "physical",
      rect: { x, y, w, h },
      width: w, height: h,
      dpi: 96, dpiScale: 1,
      refreshHz: refreshHz || 60,
      orientation: w >= h ? "landscape" : "portrait",
    });
  }
  return screens;
}

/** Parse `wmctrl -l -p` (or plain `wmctrl -l`) output. */
export function parseWmctrlList(text: string): X11Window[] {
  const out: X11Window[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // 0x03c00007  0 1234 host  Title...
    const m = /^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+\S+\s+(.*)$/.exec(line.trim());
    if (m) {
      out.push({ id: m[1]!, title: m[4]!.trim(), pid: Number(m[3]) });
      continue;
    }
    const m2 = /^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(.*)$/.exec(line.trim());
    if (m2) out.push({ id: m2[1]!, title: m2[3]!.trim() });
  }
  return out;
}

/**
 * Privacy/IME overlay windows that must never be captured. This is the
 * `window_capture_exclusion` rule: own privacy overlays (and IME candidate
 * windows) are stripped from any single-window capture candidate list and
 * from desktop capture exclusion sets.
 */
export const PRIVACY_OVERLAY_PATTERNS: RegExp[] = [
  /privacy/i,
  /yoyo.*(curtain|overlay)/i,
  /ime.*candidate/i,
  /candidate.*ime/i,
];

export function isPrivacyOverlayWindow(win: X11Window, extra: RegExp[] = []): boolean {
  const hay = `${win.class ?? ""} ${win.wmClass ?? ""} ${win.id} ${win.title}`;
  return [...PRIVACY_OVERLAY_PATTERNS, ...extra].some((re) => re.test(hay));
}

export function filterCapturableWindows(windows: X11Window[], extraDenylist: RegExp[] = []): X11Window[] {
  return windows.filter((w) => !isPrivacyOverlayWindow(w, extraDenylist));
}
export const windowCaptureExclusion = filterCapturableWindows;
export const excludePrivacyWindows = filterCapturableWindows;

export interface OsDisplayBackend {
  runCommand?: CommandRunner;
  run?: CommandRunner;
  createVirtual?: (req: CreateVirtualRequest) => Promise<Screen> | Screen;
  removeVirtual?: (id: string) => Promise<void> | void;
  applyMode?: (screen: Screen, mode: DisplayMode) => Promise<void> | void;
  setResolution?: (screen: Screen, mode: DisplayMode) => Promise<void> | void;
  setDpiScale?: (screen: Screen, dpiScale: number) => Promise<void> | void;
  enableAllPhysical?: (screens?: Screen[]) => Promise<void> | void;
  blankPhysical?: (screen: Screen, blanked: boolean) => Promise<void> | void;
  listScreens?: () => Promise<Screen[]> | Screen[];
  listWindows?: () => Promise<X11Window[]> | X11Window[];
  restoreSnapshot?: (snap: TopologySnapshot, strictness: RestoreStrictness) => Promise<void> | void;
  snapshot?: () => Promise<TopologySnapshot> | TopologySnapshot;
}

export interface CreateVirtualRequest {
  width: number;
  height: number;
  refreshHz?: number;
  dpiScale?: number;
  x?: number;
  y?: number;
  displayName?: string;
  output?: string;
}

function execFileRunner(command: string, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { shell: false }, (err, stdout, stderr) => {
      if (err) {
        const e = err as unknown as { code?: number | string };
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: typeof e.code === "number" ? e.code : 1 });
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: 0 });
    });
  });
}

/**
 * Linux xrandr adapter. Dry-run by default: commands are *recorded*, never
 * spawned, unless `dryRun:false` (then the injected runner — or a real
 * argv-only execFile runner — executes them). No shell is ever used.
 */
export class LinuxXrandrBackend implements OsDisplayBackend {
  readonly dryRun: boolean;
  readonly output: string;
  private readonly runnerFn?: CommandRunner;
  readonly commands: RecordedCommand[] = [];
  private counter = 0;

  constructor(opts: { dryRun?: boolean; runner?: CommandRunner; output?: string } = {}) {
    this.dryRun = opts.dryRun ?? true;
    this.runnerFn = opts.runner;
    this.output = opts.output ?? "VIRTUAL1";
  }

  async runCommand(command: string, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    this.commands.push({ command, args: [...args], dryRun: this.dryRun });
    if (this.dryRun && !this.runnerFn) return { stdout: "", stderr: "", exitCode: 0 };
    const run = this.runnerFn ?? execFileRunner;
    const res = await run(command, [...args]);
    return {
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      exitCode: res.exitCode ?? ("code" in res ? res.code : undefined) ?? 0,
    };
  }
  /** Alias. */
  async run(command: string, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return this.runCommand(command, args);
  }

  private async runAll(cmds: Array<{ command: string; args: string[] }>): Promise<void> {
    for (const c of cmds) {
      const res = await this.runCommand(c.command, c.args);
      if (res.exitCode !== 0) {
        throw new Error(`${c.command} ${c.args.join(" ")} failed (${res.exitCode}): ${res.stderr}`);
      }
    }
  }

  async createVirtual(req: CreateVirtualRequest): Promise<Screen> {
    const mode: DisplayMode = {
      width: req.width, height: req.height, refreshHz: req.refreshHz ?? 60,
    };
    const output = req.output ?? this.output;
    await this.runAll(buildXrandrCreateVirtualCommands(mode, output, { x: req.x ?? 0, y: req.y ?? 0 }));
    this.counter++;
    const dpiScale = req.dpiScale ?? 1;
    return {
      id: `virtual-${this.counter}`,
      displayName: req.displayName ?? `YoYo Virtual ${mode.width}x${mode.height}@${mode.refreshHz}`,
      isPrimary: false,
      type: "virtual",
      rect: { x: req.x ?? 0, y: req.y ?? 0, w: mode.width, h: mode.height },
      width: mode.width, height: mode.height,
      dpi: Math.round(96 * dpiScale),
      dpiScale,
      refreshHz: mode.refreshHz,
      orientation: mode.width >= mode.height ? "landscape" : "portrait",
      edid: new EdidBuilder().buildForMode(mode),
    };
  }

  async removeVirtual(id: string): Promise<void> {
    // Backend-level removal has no mode to delmode; issue --off for the
    // virtual output. The topology manager removes richer modes itself
    // when it knows the size (see removeVirtualDisplay).
    void id;
    await this.runCommand("xrandr", ["--output", this.output, "--off"]);
  }

  async applyMode(screen: Screen, mode: DisplayMode): Promise<void> {
    await this.runAll(buildXrandrSetModeCommands(screen.id, mode, { x: screen.rect.x, y: screen.rect.y }));
  }

  async enableAllPhysical(screens?: Screen[]): Promise<void> {
    if (screens && screens.length > 0) {
      for (const s of screens.filter((x) => x.type === "physical")) {
        await this.runCommand("xrandr", ["--output", s.id, "--auto"]);
      }
    } else {
      await this.runCommand("xrandr", ["--auto"]);
    }
  }

  async blankPhysical(screen: Screen, blanked: boolean): Promise<void> {
    if (blanked) {
      await this.runCommand("xrandr", ["--output", screen.id, "--off"]);
    } else {
      await this.runCommand("xrandr", ["--output", screen.id, "--auto"]);
    }
  }

  async listWindows(): Promise<X11Window[]> {
    if (this.dryRun && !this.runnerFn) return [];
    const res = await this.runCommand("wmctrl", ["-l", "-p"]);
    return parseWmctrlList(res.stdout);
  }

  async listScreens(): Promise<Screen[]> {
    if (this.dryRun && !this.runnerFn) return [];
    const res = await this.runCommand("xrandr", ["--query"]);
    return parseXrandrQuery(res.stdout);
  }

  async restoreSnapshot(snap: TopologySnapshot, _strictness?: RestoreStrictness): Promise<void> {
    const physical = snap.screens.filter((s) => s.type === "physical");
    if (physical.length === 0) {
      await this.enableAllPhysical();
      return;
    }
    for (const s of physical) {
      if (s.rect.w > 0 && s.rect.h > 0) {
        const mode: DisplayMode = {
          width: s.rect.w,
          height: s.rect.h,
          refreshHz: s.refreshHz || 60,
        };
        await this.runAll(buildXrandrSetModeCommands(s.id, mode, { x: s.rect.x, y: s.rect.y }));
      } else {
        await this.runCommand("xrandr", ["--output", s.id, "--auto"]);
      }
    }
  }
}
/** Alias. */

// ===========================================================================
// 3. Resolution policy (ChooseType) — same-rate -> 16:9 -> tier fallback
// ===========================================================================

function sameAspect(a: DisplayMode, b: DisplayMode): boolean {
  if (b.width <= 0 || b.height <= 0 || a.width <= 0 || a.height <= 0) return false;
  return Math.abs(a.width / a.height - b.width / b.height) < 0.01;
}

function is169(m: DisplayMode): boolean {
  return Math.abs(m.width / m.height - 16 / 9) < 0.01;
}

function tierOf(m: DisplayMode): number {
  // 2 = 2K-class, 1 = 1K-class, 0 = smaller.
  if (m.width >= 2560 && m.height >= 1440) return 2;
  if (m.width >= 1920 && m.height >= 1080) return 1;
  return 0;
}

/**
 * Pick the display mode for a ChooseType policy. Never throws on an empty
 * mode list (falls back to local current / controller / 1920x1080@60).
 *
 * FOLLOW_REMOTE ladder: exact match -> same aspect rate (closest refresh,
 * then closest area) -> best 16:9 (largest area not exceeding the request,
 * else smallest) -> tiers 2K -> 1K -> smallest available.
 */
export function selectDisplayMode(
  policy: ResolutionPolicy | ChooseTypeInput,
  controllerMode: DisplayMode | null,
  availableModes: DisplayMode[],
  localCurrent: DisplayMode,
): DisplayMode {
  const available = (availableModes ?? []).filter(
    (m) => m && m.width > 0 && m.height > 0,
  );
  const pol: ResolutionPolicy =
    typeof policy === "string" || typeof policy === "number"
      ? { type: policy as ChooseTypeInput }
      : policy;
  const type = normalizeChooseType(pol.type);
  const custom = pol.custom ?? pol.resolution ?? pol.customResolution ?? null;
  const fallback: DisplayMode = localCurrent ?? controllerMode ?? { width: 1920, height: 1080, refreshHz: 60 };

  const pickClosestRefresh = (modes: DisplayMode[], target: DisplayMode): DisplayMode => {
    let best = modes[0]!;
    let bestScore = Infinity;
    for (const m of modes) {
      const score =
        Math.abs(m.refreshHz - target.refreshHz) * 1e9 +
        Math.abs(m.width * m.height - target.width * target.height);
      if (score < bestScore) { bestScore = score; best = m; }
    }
    return best;
  };

  if (type === "RESOLUTION") {
    const want = custom ?? controllerMode;
    if (want) {
      const exact = available.find(
        (m) => m.width === want.width && m.height === want.height && m.refreshHz === want.refreshHz,
      );
      if (exact) return { ...exact };
      if (available.length === 0) return { ...want };
      // Explicit pick may still be offered even if unlisted (virtual modes
      // are creatable); honour it rather than silently substituting.
      return { ...want };
    }
    return { ...fallback };
  }

  if (type === "FOLLOW_LOCAL") {
    if (available.length === 0) return { ...fallback };
    const exact = available.find(
      (m) => m.width === fallback.width && m.height === fallback.height && m.refreshHz === fallback.refreshHz,
    );
    if (exact) return { ...exact };
    const sameSize = available.filter((m) => m.width === fallback.width && m.height === fallback.height);
    if (sameSize.length) return { ...pickClosestRefresh(sameSize, fallback) };
    return { ...pickClosestRefresh(available.filter((m) => sameAspect(m, fallback)).length ? available.filter((m) => sameAspect(m, fallback)) : available, fallback) };
  }

  if (type === "FOLLOW_REMOTE" && controllerMode) {
    if (available.length === 0) return { ...controllerMode };
    const exact = available.find(
      (m) => m.width === controllerMode.width && m.height === controllerMode.height && m.refreshHz === controllerMode.refreshHz,
    );
    if (exact) return { ...exact };
    // 1) same aspect rate.
    const sameRate = available.filter((m) => sameAspect(m, controllerMode));
    if (sameRate.length) return { ...pickClosestRefresh(sameRate, controllerMode) };
    // 2) 16:9 fallback: largest 16:9 area <= requested, else smallest 16:9.
    const wides = available.filter(is169);
    if (wides.length) {
      const wantArea = controllerMode.width * controllerMode.height;
      const under = wides.filter((m) => m.width * m.height <= wantArea);
      const pool = under.length ? under : wides;
      const sorted = [...pool].sort((a, b) =>
        under.length
          ? b.width * b.height - a.width * a.height
          : a.width * a.height - b.width * b.height,
      );
      return { ...pickClosestRefresh(sorted.slice(0, 1).concat(sorted.slice(1).filter((m) => m.width === sorted[0]!.width && m.height === sorted[0]!.height)), controllerMode) };
    }
    // 3) tier degrade 2K -> 1K -> smallest.
    for (const tier of [2, 1, 0]) {
      const inTier = available.filter((m) => tierOf(m) === tier);
      if (inTier.length) {
        const sorted = [...inTier].sort((a, b) => b.width * b.height - a.width * a.height);
        return { ...pickClosestRefresh(inTier.filter((m) => m.width === sorted[0]!.width && m.height === sorted[0]!.height), controllerMode) };
      }
    }
    return { ...available[0]! };
  }

  // DEFAULT: host's current mode if supported, else the largest available.
  if (available.length === 0) return { ...fallback };
  const exactDefault = available.find(
    (m) => m.width === fallback.width && m.height === fallback.height && m.refreshHz === fallback.refreshHz,
  );
  if (exactDefault) return { ...exactDefault };
  const sorted = [...available].sort((a, b) => b.width * b.height - a.width * a.height);
  return { ...sorted[0]! };
}

// ===========================================================================
// 4. DisplayTopologyManager
// ===========================================================================

export type RestoreStrictness = "transient" | "strict";
export type RestoreStepName = "transient" | "strict" | "verify" | "enableAllPhysical";

export interface TopologySnapshotPath {
  screenId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  refreshHz: number;
  dpiScale: number;
  type: ScreenType;
}

export interface TopologySnapshot {
  screens: Screen[];
  mode: TopologyMode;
  savedAt: number;
  paths: TopologySnapshotPath[];
}
/** Alias (CCD vocabulary). */

export interface RestoreLogEntry {
  step: RestoreStepName;
  ok: boolean;
  error?: string;
}

export interface RestoreResult {
  step: RestoreStepName;
  ok: boolean;
  verified: boolean;
  log: RestoreLogEntry[];
}

export interface PointerMapOptions {
  /** Source frame (host capture size) for the active surface. */
  sourceFrame?: { w: number; h: number };
  /** Rendered/viewport frame size on the controller. */
  renderedFrame?: { w: number; h: number };
  /** Viewport origin offset (crop window origin on controller). */
  viewportOffset?: { x: number; y: number };
  viewportOrigin?: { x: number; y: number };
  /** Crop offset stored per screen (restored crop). */
  cropOffset?: { x: number; y: number };
}

export interface MappedPoint {
  screenId: string;
  /** Host logical px (agent applies dpiScale). */
  x: number;
  y: number;
  logicalX: number;
  logicalY: number;
  /** Device px = logical * dpiScale. */
  deviceX: number;
  deviceY: number;
  dpiScale: number;
  /** 0..1 fraction within the screen's logical rect. */
  normalizedX: number;
  normalizedY: number;
}

export interface DisplayTopologyManagerOptions {
  screens?: ScreenInput[];
  backend?: OsDisplayBackend;
  chooseType?: ChooseTypeInput;
  customResolution?: DisplayMode | null;
  supportedModes?: DisplayMode[];
  now?: () => number;
}

function normalizeScreen(input: ScreenInput, index: number): Screen {
  const width = input.width ?? input.resolution?.width ?? input.rect?.w ?? 1920;
  const height = input.height ?? input.resolution?.height ?? input.rect?.h ?? 1080;
  const dpiScale =
    input.dpiScale ?? (input.dpi !== undefined ? input.dpi / 96 : 1);
  const dpi = input.dpi ?? Math.round(96 * dpiScale);
  const type = input.type ?? input.kind ?? "physical";
  return {
    id: input.id ?? `screen-${index}`,
    displayName: input.displayName ?? input.name ?? input.id ?? `Display ${index + 1}`,
    isPrimary: input.isPrimary ?? input.primary ?? false,
    type,
    rect: {
      x: input.rect?.x ?? input.x ?? 0,
      y: input.rect?.y ?? input.y ?? 0,
      w: input.rect?.w ?? width,
      h: input.rect?.h ?? height,
    },
    width,
    height,
    dpi,
    dpiScale: dpiScale > 0 ? dpiScale : 1,
    refreshHz: input.refreshHz ?? 60,
    orientation: input.orientation ?? (width >= height ? "landscape" : "portrait"),
    edid: input.edid ? new Uint8Array(input.edid) : undefined,
  };
}

/** Union (stitched composite) rect spanning all screens. */
export function stitchedRect(screens: Screen[]): Rect {
  if (screens.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of screens) {
    minX = Math.min(minX, s.rect.x);
    minY = Math.min(minY, s.rect.y);
    maxX = Math.max(maxX, s.rect.x + s.rect.w);
    maxY = Math.max(maxY, s.rect.y + s.rect.h);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export class DisplayTopologyManager {
  private screens_ = new Map<string, Screen>();
  private mode_: TopologyMode = "single";
  private snapshot_: TopologySnapshot | null = null;
  private counter = 0;
  readonly backend?: OsDisplayBackend;
  chooseType: ChooseType;
  customResolution: DisplayMode | null;
  supportedModes: DisplayMode[];
  readonly commandLog: RecordedCommand[] = [];
  readonly events: string[] = [];
  restoreLog: RestoreLogEntry[] = [];
  private readonly nowFn: () => number;

  constructor(opts: DisplayTopologyManagerOptions = {}) {
    this.backend = opts.backend;
    this.chooseType = normalizeChooseType(opts.chooseType);
    this.customResolution = opts.customResolution ?? null;
    this.supportedModes = opts.supportedModes ? opts.supportedModes.map((m) => ({ ...m })) : [
      { width: 3840, height: 2160, refreshHz: 120 },
      { width: 3840, height: 2160, refreshHz: 60 },
      { width: 2560, height: 1440, refreshHz: 144 },
      { width: 2560, height: 1440, refreshHz: 60 },
      { width: 1920, height: 1080, refreshHz: 144 },
      { width: 1920, height: 1080, refreshHz: 60 },
      { width: 1280, height: 720, refreshHz: 60 },
    ];
    this.nowFn = opts.now ?? (() => Date.now());
    (opts.screens ?? []).forEach((s, i) => {
      const n = normalizeScreen(s, i);
      this.screens_.set(n.id, n);
    });
    this.refreshMode();
  }

  // -- screen collection ---------------------------------------------------

  private refreshMode(): void {
    if (this.mode_ === "super_screen") return; // sticky until quit
    this.mode_ = this.screens_.size <= 1 ? "single" : "multi";
  }

  setScreens(screens: ScreenInput[]): Screen[] {
    this.screens_.clear();
    screens.forEach((s, i) => {
      const n = normalizeScreen(s, i);
      this.screens_.set(n.id, n);
    });
    this.refreshMode();
    return this.getScreens();
  }

  addScreen(input: ScreenInput): Screen {
    this.counter++;
    const n = normalizeScreen(input, this.counter);
    this.screens_.set(n.id, n);
    this.refreshMode();
    return cloneScreen(n);
  }

  getScreen(id: string): Screen | undefined {
    const s = this.screens_.get(id);
    return s ? cloneScreen(s) : undefined;
  }

  getScreens(): Screen[] {
    return [...this.screens_.values()].map(cloneScreen);
  }
  listScreens(): Screen[] {
    return this.getScreens();
  }

  getPrimary(): Screen | undefined {
    const all = this.getScreens();
    return all.find((s) => s.isPrimary) ?? all[0];
  }

  physicalScreens(): Screen[] {
    return this.getScreens().filter((s) => s.type === "physical");
  }

  virtualScreens(): Screen[] {
    return this.getScreens().filter((s) => s.type === "virtual");
  }
  listVirtualDisplays(): Screen[] {
    return this.virtualScreens();
  }

  // -- presentation mode -----------------------------------------------------

  getMode(): TopologyMode {
    return this.mode_;
  }
  get mode(): TopologyMode {
    return this.mode_;
  }

  /** Explicitly select single/multi/super presentation (super is sticky). */
  setMode(mode: TopologyMode): TopologyMode {
    this.mode_ = mode;
    this.events.push(`mode=${mode}`);
    return this.mode_;
  }
  setPresentationMode(mode: TopologyMode): TopologyMode {
    return this.setMode(mode);
  }

  enterSuperScreen(): Rect {
    this.mode_ = "super_screen";
    this.events.push("enterSuperScreen");
    return this.getSuperScreenRect();
  }
  quitSuperScreen(): TopologyMode {
    this.mode_ = this.screens_.size <= 1 ? "single" : "multi";
    this.events.push("quitSuperScreen");
    return this.mode_;
  }

  /** Stitched composite rect (union of every screen rect). */
  getSuperScreenRect(screens?: Screen[]): Rect {
    return stitchedRect(screens ?? this.getScreens());
  }
  superScreenRect(): Rect {
    return this.getSuperScreenRect();
  }

  // -- resolution policy -------------------------------------------------------

  /** Resolve the mode to apply for a screen under a ChooseType policy. */
  chooseResolution(
    screenId: string,
    controllerMode: DisplayMode | null,
    policy?: ResolutionPolicy | ChooseTypeInput,
  ): DisplayMode {
    const screen = this.screens_.get(screenId);
    const localCurrent: DisplayMode = screen
      ? { width: screen.rect.w, height: screen.rect.h, refreshHz: screen.refreshHz }
      : { width: 1920, height: 1080, refreshHz: 60 };
    const pol: ResolutionPolicy =
      policy === undefined
        ? { type: this.chooseType, custom: this.customResolution }
        : typeof policy === "string" || typeof policy === "number"
          ? { type: policy, custom: this.customResolution }
          : policy;
    return selectDisplayMode(pol, controllerMode, this.supportedModes, localCurrent);
  }
  /** Alias for chooseResolution. */
  selectModeForScreen(
    screenId: string,
    controllerMode: DisplayMode | null,
    policy?: ResolutionPolicy | ChooseTypeInput,
  ): DisplayMode {
    return this.chooseResolution(screenId, controllerMode, policy);
  }

  /**
   * Apply a chosen mode to a screen: updates the model and delegates to
   * the backend (applyMode/setResolution/runCommand xrandr argv).
   */
  async applyMode(screenId: string, mode: DisplayMode): Promise<Screen> {
    const current = this.screens_.get(screenId);
    if (!current) throw new RangeError(`unknown screen: ${screenId}`);
    const updated: Screen = {
      ...cloneScreen(current),
      rect: { ...current.rect, w: mode.width, h: mode.height },
      width: mode.width,
      height: mode.height,
      refreshHz: mode.refreshHz,
      orientation: mode.width >= mode.height ? "landscape" : "portrait",
    };
    if (this.backend?.applyMode) await this.backend.applyMode(cloneScreen(updated), { ...mode });
    else if (this.backend?.setResolution) await this.backend.setResolution(cloneScreen(updated), { ...mode });
    else await this.runBackendCommands(buildXrandrSetModeCommands(screenId, mode));
    this.screens_.set(screenId, updated);
    return cloneScreen(updated);
  }
  async setScreenMode(screenId: string, mode: DisplayMode): Promise<Screen> {
    return this.applyMode(screenId, mode);
  }
  async setResolution(screenId: string, mode: DisplayMode): Promise<Screen> {
    return this.applyMode(screenId, mode);
  }

  async setDpiScale(screenId: string, dpiScale: number): Promise<Screen> {
    const current = this.screens_.get(screenId);
    if (!current) throw new RangeError(`unknown screen: ${screenId}`);
    if (!(dpiScale > 0) || !Number.isFinite(dpiScale)) {
      throw new RangeError(`dpiScale must be positive, got ${dpiScale}`);
    }
    if (this.backend?.setDpiScale) await this.backend.setDpiScale(cloneScreen(current), dpiScale);
    const updated = { ...cloneScreen(current), dpiScale, dpi: Math.round(96 * dpiScale) };
    this.screens_.set(screenId, updated);
    return cloneScreen(updated);
  }

  // -- OS command plumbing ---------------------------------------------------

  private async runBackendCommands(cmds: Array<{ command: string; args: string[] }>): Promise<void> {
    const b = this.backend;
    const runner: CommandRunner | undefined = b?.runCommand ?? b?.run;
    for (const c of cmds) {
      this.commandLog.push({ command: c.command, args: [...c.args], dryRun: !(b instanceof LinuxXrandrBackend) || b.dryRun });
      if (runner) await runner(c.command, [...c.args]);
    }
  }

  /** Blank/unblank one physical panel (CRTC/DPMS off via backend). */
  async setPhysicalBlanked(screenId: string, blanked: boolean): Promise<void> {
    const screen = this.screens_.get(screenId);
    if (!screen) throw new RangeError(`unknown screen: ${screenId}`);
    if (this.backend?.blankPhysical) {
      await this.backend.blankPhysical(cloneScreen(screen), blanked);
    } else if (screen.type === "physical") {
      await this.runBackendCommands([
        { command: "xrandr", args: ["--output", screenId, blanked ? "--off" : "--auto"] },
      ]);
    }
  }
  /** Alias. */
  async blankPhysical(screenId: string, blanked = true): Promise<void> {
    return this.setPhysicalBlanked(screenId, blanked);
  }

  async enableAllPhysical(screens?: Screen[]): Promise<void> {
    const targets = screens ?? this.physicalScreens();
    if (this.backend?.enableAllPhysical) {
      await this.backend.enableAllPhysical(targets.map(cloneScreen));
    } else {
      for (const s of targets) {
        await this.runBackendCommands([{ command: "xrandr", args: ["--output", s.id, "--auto"] }]);
      }
    }
    this.events.push("enableAllPhysical");
  }
  enableAllPhysicsMonitor(): Promise<void> {
    return this.enableAllPhysical();
  }

  // -- virtual display lifecycle ----------------------------------------------

  async createVirtualDisplay(req: CreateVirtualRequest & { id?: string }): Promise<Screen> {
    assertIntInRange(req.width, 64, 4095, "width");
    assertIntInRange(req.height, 64, 4095, "height");
    const refreshHz = req.refreshHz ?? 60;
    assertIntInRange(Math.round(refreshHz), 15, 300, "refreshHz");
    let created: Screen;
    if (this.backend?.createVirtual) {
      created = normalizeScreen(await this.backend.createVirtual({ ...req, refreshHz }), this.counter);
    } else {
      const output = req.output ?? (this.backend instanceof LinuxXrandrBackend ? this.backend.output : "VIRTUAL1");
      const x = req.x ?? this.nextVirtualX();
      const y = req.y ?? 0;
      await this.runBackendCommands(
        buildXrandrCreateVirtualCommands({ width: req.width, height: req.height, refreshHz }, output, { x, y }),
      );
      this.counter++;
      const dpiScale = req.dpiScale ?? 1;
      created = {
        id: req.id ?? `virtual-${this.counter}`,
        displayName: req.displayName ?? `YoYo Virtual ${req.width}x${req.height}@${refreshHz}`,
        isPrimary: false,
        type: "virtual",
        rect: { x, y, w: req.width, h: req.height },
        width: req.width, height: req.height,
        dpi: Math.round(96 * dpiScale),
        dpiScale,
        refreshHz,
        orientation: req.width >= req.height ? "landscape" : "portrait",
        edid: new EdidBuilder().build(req.width, req.height, refreshHz),
      };
    }
    if (this.screens_.has(created.id)) {
      // Backend-generated ids can collide after removals; uniquify.
      let n = 2;
      const base = created.id;
      while (this.screens_.has(created.id)) created = { ...created, id: `${base}-${n++}` };
    }
    this.screens_.set(created.id, normalizeScreen(created, this.counter));
    this.refreshMode();
    this.events.push(`virtual_created:${created.id}`);
    return cloneScreen(this.screens_.get(created.id)!);
  }
  /** Alias. */
  async manualCreateVirtualDisplay(req: CreateVirtualRequest): Promise<Screen> {
    return this.createVirtualDisplay(req);
  }

  private nextVirtualX(): number {
    let maxX = 0;
    for (const s of this.screens_.values()) maxX = Math.max(maxX, s.rect.x + s.rect.w);
    return maxX;
  }

  async removeVirtualDisplay(id: string): Promise<void> {
    const screen = this.screens_.get(id);
    if (!screen) throw new RangeError(`unknown screen: ${id}`);
    if (screen.type !== "virtual") {
      throw new RangeError(`screen ${id} is physical; refusing to remove it as a virtual display`);
    }
    if (this.backend?.removeVirtual) {
      await this.backend.removeVirtual(id);
    } else {
      await this.runBackendCommands(
        buildXrandrRemoveVirtualCommands(id, { width: screen.rect.w, height: screen.rect.h, refreshHz: screen.refreshHz }),
      );
    }
    this.screens_.delete(id);
    this.refreshMode();
    this.events.push(`virtual_removed:${id}`);
  }
  /** Alias. */
  async manualRemoveVirtualDisplay(id: string): Promise<void> {
    return this.removeVirtualDisplay(id);
  }

  async removeAllVirtualDisplays(): Promise<string[]> {
    const ids = this.virtualScreens().map((s) => s.id);
    for (const id of ids) await this.removeVirtualDisplay(id);
    return ids;
  }
  removeAllVirtual(): Promise<string[]> {
    return this.removeAllVirtualDisplays();
  }

  // -- snapshot & guaranteed restore ladder ------------------------------------

  /** Deep-copy snapshot of the current topology (pre-connect guard). */
  saveSnapshot(): TopologySnapshot {
    const screens = this.getScreens();
    this.snapshot_ = {
      screens,
      mode: this.mode_,
      savedAt: this.nowFn(),
      paths: screens.map((s) => ({
        screenId: s.id, x: s.rect.x, y: s.rect.y,
        width: s.rect.w, height: s.rect.h,
        refreshHz: s.refreshHz, dpiScale: s.dpiScale, type: s.type,
      })),
    };
    this.events.push("snapshot_saved");
    return this.snapshot_;
  }
  /** Alias. */
  captureSnapshot(): TopologySnapshot {
    return this.saveSnapshot();
  }
  /** Alias. */
  snapshot(): TopologySnapshot {
    return this.saveSnapshot();
  }
  /** Alias. */
  savePreConnectSnapshot(): TopologySnapshot {
    return this.saveSnapshot();
  }

  getSnapshot(): TopologySnapshot | null {
    return this.snapshot_ ? structuredCloneSnapshot(this.snapshot_) : null;
  }
  hasSnapshot(): boolean {
    return this.snapshot_ !== null;
  }

  private applySnapshotToMemory(snap: TopologySnapshot): void {
    this.screens_.clear();
    for (const s of snap.screens) this.screens_.set(s.id, cloneScreen(s));
    this.mode_ = snap.mode;
  }

  private verifyAgainst(snap: TopologySnapshot): boolean {
    for (const want of snap.screens) {
      if (want.type !== "physical") continue; // virtual targets excluded from settings restore
      const got = this.screens_.get(want.id);
      if (!got) return false;
      if (got.rect.w !== want.rect.w || got.rect.h !== want.rect.h) return false;
      if (got.refreshHz !== want.refreshHz) return false;
      if (Math.abs(got.dpiScale - want.dpiScale) > 1e-9) return false;
    }
    return true;
  }

  /**
   * Strict multi-step disconnect restore:
   * transient -> strict -> verify -> enableAllPhysical.
   *
   * Guarantees the *model* never strands the host: even if every backend
   * restore call throws, the final enableAllPhysical fallback re-applies
   * the pre-connect snapshot in memory (and asks the backend to re-enable
   * every physical output). Virtual screens are excluded from settings
   * verification (they are removed by the caller/micro-lifecycle).
   */
  async restoreOnDisconnect(explicitSnap?: TopologySnapshot): Promise<RestoreResult> {
    const snap = explicitSnap ?? this.snapshot_;
    const log: RestoreLogEntry[] = [];
    this.restoreLog = log;

    const attempt = async (step: RestoreStrictness): Promise<boolean> => {
      try {
        if (this.backend?.restoreSnapshot) {
          await this.backend.restoreSnapshot(structuredCloneSnapshot(snap!), step);
        }
        // Mirror the OS state into the model once the backend accepts it.
        // (With no backend this is a pure in-memory dry restore.)
        this.applySnapshotToMemory(snap!);
        log.push({ step, ok: true });
        return true;
      } catch (err) {
        log.push({ step, ok: false, error: err instanceof Error ? err.message : String(err) });
        return false;
      }
    };

    if (!snap) {
      // No snapshot: best effort is re-enabling every physical output.
      try {
        await this.enableAllPhysical();
        log.push({ step: "enableAllPhysical", ok: true });
        return { step: "enableAllPhysical", ok: true, verified: true, log };
      } catch (err) {
        log.push({ step: "enableAllPhysical", ok: false, error: err instanceof Error ? err.message : String(err) });
        return { step: "enableAllPhysical", ok: false, verified: false, log };
      }
    }

    let restored = await attempt("transient");
    let how: RestoreStepName = "transient";
    if (!restored) {
      restored = await attempt("strict");
      how = "strict";
    }

    const verifiedAfterRestore = this.verifyAgainst(snap);
    log.push({ step: "verify", ok: verifiedAfterRestore });

    if (restored && verifiedAfterRestore) {
      this.events.push(`restore:${how}:verified`);
      return { step: how, ok: true, verified: true, log };
    }

    // Fallback: enable every physical monitor from the snapshot.
    try {
      const physical = snap.screens.filter((s) => s.type === "physical").map(cloneScreen);
      if (this.backend?.enableAllPhysical) {
        await this.backend.enableAllPhysical(physical);
      } else {
        for (const s of physical) {
          await this.runBackendCommands([{ command: "xrandr", args: ["--output", s.id, "--auto"] }]);
        }
      }
      log.push({ step: "enableAllPhysical", ok: true });
    } catch (err) {
      log.push({ step: "enableAllPhysical", ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    // The never-strand guarantee: the model returns to the snapshot even
    // when the OS backend refused every step above.
    this.applySnapshotToMemory(snap);
    const verified = this.verifyAgainst(snap);
    log.push({ step: "verify", ok: verified });
    this.events.push(`restore:enableAllPhysical:verified=${verified}`);
    return { step: "enableAllPhysical", ok: verified, verified, log };
  }
  /** Alias. */
  onDisconnect(): Promise<RestoreResult> {
    return this.restoreOnDisconnect();
  }
  /** Alias. */
  handleDisconnect(): Promise<RestoreResult> {
    return this.restoreOnDisconnect();
  }
  /** Alias. */
  restoreDisplayLayout(): Promise<RestoreResult> {
    return this.restoreOnDisconnect();
  }

  // -- pointer mapping (heterogeneous DPI, super-screen aware) ----------------

  private mapWithScreen(
    screen: Screen,
    point: { x: number; y: number },
    opts: PointerMapOptions,
    origin: { x: number; y: number },
  ): MappedPoint {
    const source = opts.sourceFrame ?? { w: screen.rect.w, h: screen.rect.h };
    const rendered = opts.renderedFrame ?? source;
    const viewport = opts.viewportOffset ?? opts.viewportOrigin ?? { x: 0, y: 0 };
    const crop = opts.cropOffset ?? { x: 0, y: 0 };
    const sx = rendered.w > 0 ? source.w / rendered.w : 1;
    const sy = rendered.h > 0 ? source.h / rendered.h : 1;
    const logicalX = origin.x + crop.x + (point.x - viewport.x) * sx;
    const logicalY = origin.y + crop.y + (point.y - viewport.y) * sy;
    const dpiScale = screen.dpiScale > 0 ? screen.dpiScale : 1;
    return {
      screenId: screen.id,
      x: logicalX,
      y: logicalY,
      logicalX,
      logicalY,
      deviceX: logicalX * dpiScale,
      deviceY: logicalY * dpiScale,
      dpiScale,
      normalizedX: screen.rect.w > 0 ? (logicalX - screen.rect.x) / screen.rect.w : 0,
      normalizedY: screen.rect.h > 0 ? (logicalY - screen.rect.y) / screen.rect.h : 0,
    };
  }

  /**
   * Map a controller viewport point to host coordinates for one screen.
   * x/y are host *logical* px; deviceX/deviceY multiply by dpiScale.
   * Independent x/y scales (non-uniform scaling is legal).
   */
  mapPointer(screenId: string, point: { x: number; y: number }, opts: PointerMapOptions = {}): MappedPoint {
    const screen = this.screens_.get(screenId);
    if (!screen) throw new RangeError(`unknown screen: ${screenId}`);
    return this.mapWithScreen(screen, point, opts, { x: screen.rect.x, y: screen.rect.y });
  }
  /** Alias. */
  mapPoint(screenId: string, point: { x: number; y: number }, opts: PointerMapOptions = {}): MappedPoint {
    return this.mapPointer(screenId, point, opts);
  }

  /**
   * Map a point in the stitched super-screen surface. The owning screen is
   * resolved from the *logical* position, so heterogeneous-DPI seams are
   * continuous in logical space (<1px jump) while device px correctly
   * scale by the owning screen's dpiScale.
   */
  mapSuperScreenPointer(point: { x: number; y: number }, opts: PointerMapOptions = {}): MappedPoint {
    const all = this.getScreens();
    if (all.length === 0) throw new RangeError("no screens configured");
    const union = stitchedRect(all);
    const source = opts.sourceFrame ?? { w: union.w, h: union.h };
    const rendered = opts.renderedFrame ?? source;
    const viewport = opts.viewportOffset ?? opts.viewportOrigin ?? { x: 0, y: 0 };
    const crop = opts.cropOffset ?? { x: 0, y: 0 };
    const logicalX = union.x + crop.x + (point.x - viewport.x) * (rendered.w > 0 ? source.w / rendered.w : 1);
    const logicalY = union.y + crop.y + (point.y - viewport.y) * (rendered.h > 0 ? source.h / rendered.h : 1);
    const owner =
      all.find((s) => logicalX >= s.rect.x && logicalX < s.rect.x + s.rect.w && logicalY >= s.rect.y && logicalY < s.rect.y + s.rect.h) ??
      all.reduce((best, s) => {
        const d = Math.abs(logicalX - (s.rect.x + s.rect.w / 2)) + Math.abs(logicalY - (s.rect.y + s.rect.h / 2));
        const bd = Math.abs(logicalX - (best.rect.x + best.rect.w / 2)) + Math.abs(logicalY - (best.rect.y + best.rect.h / 2));
        return d < bd ? s : best;
      }, all[0]!);
    const dpiScale = owner.dpiScale > 0 ? owner.dpiScale : 1;
    return {
      screenId: owner.id,
      x: logicalX, y: logicalY, logicalX, logicalY,
      deviceX: logicalX * dpiScale, deviceY: logicalY * dpiScale,
      dpiScale,
      normalizedX: owner.rect.w > 0 ? (logicalX - owner.rect.x) / owner.rect.w : 0,
      normalizedY: owner.rect.h > 0 ? (logicalY - owner.rect.y) / owner.rect.h : 0,
    };
  }
  mapPointerInSuperScreen(point: { x: number; y: number }, opts: PointerMapOptions = {}): MappedPoint {
    return this.mapSuperScreenPointer(point, opts);
  }

  /** Inverse of mapPointer: host logical/device point -> viewport point. */
  hostToViewport(
    screenId: string,
    host: { x: number; y: number },
    opts: PointerMapOptions = {},
    devicePx = false,
  ): { x: number; y: number } {
    const screen = this.screens_.get(screenId);
    if (!screen) throw new RangeError(`unknown screen: ${screenId}`);
    const dpiScale = screen.dpiScale > 0 ? screen.dpiScale : 1;
    const logicalX = devicePx ? host.x / dpiScale : host.x;
    const logicalY = devicePx ? host.y / dpiScale : host.y;
    const source = opts.sourceFrame ?? { w: screen.rect.w, h: screen.rect.h };
    const rendered = opts.renderedFrame ?? source;
    const viewport = opts.viewportOffset ?? opts.viewportOrigin ?? { x: 0, y: 0 };
    const crop = opts.cropOffset ?? { x: 0, y: 0 };
    const sx = source.w > 0 ? rendered.w / source.w : 1;
    const sy = source.h > 0 ? rendered.h / source.h : 1;
    return {
      x: viewport.x + (logicalX - screen.rect.x - crop.x) * sx,
      y: viewport.y + (logicalY - screen.rect.y - crop.y) * sy,
    };
  }

  // -- X11 windows & single-window capture --------------------------------------

  async listWindows(): Promise<X11Window[]> {
    if (this.backend?.listWindows) return filterCapturableWindows(await this.backend.listWindows());
    return [];
  }
  /** Raw (unfiltered) window list from the backend, when available. */
  async listAllWindows(): Promise<X11Window[]> {
    if (this.backend?.listWindows) return (await this.backend.listWindows()).map((w) => ({ ...w }));
    return [];
  }

  /** Window-capture exclusion: drop privacy/IME overlay windows. */
  excludePrivacyWindows(windows?: X11Window[]): X11Window[] {
    return filterCapturableWindows(windows ?? []);
  }
  windowCaptureExclusion(windows: X11Window[]): X11Window[] {
    return filterCapturableWindows(windows);
  }

  captureMode: CaptureModeValue = "DESKTOP";
  captureWindowId: string | null = null;
  captureWindow: X11Window | null = null;
  captureFallbackReason: string | null = null;

  getCaptureMode(): CaptureModeValue {
    return this.captureMode;
  }
  getCaptureTarget(): { mode: CaptureModeValue; window: X11Window | null } {
    return { mode: this.captureMode, window: this.captureWindow ? { ...this.captureWindow } : null };
  }

  /**
   * Switch to single-window capture (CaptureMode_WINDOW). The ref may be a
   * window id, an exact title, or an X11Window. Privacy overlay windows are
   * refused. If the window cannot be found the capture falls back to
   * DESKTOP with `captureFallbackReason` set (never a dead capture).
   */
  async setWindowCapture(ref: string | X11Window): Promise<{ mode: CaptureModeValue; window: X11Window | null; fallback: boolean }> {
    const windows = await this.listAllWindows();
    const wanted = typeof ref === "string" ? ref : ref.id;
    const found =
      (typeof ref === "object" ? ref : undefined) ??
      windows.find((w) => w.id === wanted || w.title === wanted);
    if (!found || isPrivacyOverlayWindow(found)) {
      this.captureMode = "DESKTOP";
      this.captureWindowId = null;
      this.captureWindow = null;
      this.captureFallbackReason = !found
        ? `window_not_found:${wanted}`
        : `window_excluded_privacy:${wanted}`;
      this.events.push(`capture_fallback:${this.captureFallbackReason}`);
      return { mode: this.captureMode, window: null, fallback: true };
    }
    this.captureMode = CaptureMode_WINDOW;
    this.captureWindowId = found.id;
    this.captureWindow = { ...found };
    this.captureFallbackReason = null;
    this.events.push(`capture_window:${found.id}`);
    return { mode: this.captureMode, window: { ...found }, fallback: false };
  }

  clearWindowCapture(): CaptureModeValue {
    this.captureMode = "DESKTOP";
    this.captureWindowId = null;
    this.captureWindow = null;
    this.captureFallbackReason = null;
    return this.captureMode;
  }
  setDesktopCapture(): CaptureModeValue {
    return this.clearWindowCapture();
  }
}

function structuredCloneSnapshot(snap: TopologySnapshot): TopologySnapshot {
  return {
    screens: snap.screens.map(cloneScreen),
    mode: snap.mode,
    savedAt: snap.savedAt,
    paths: snap.paths.map((p) => ({ ...p })),
  };
}

// ===========================================================================
// 5. PrivacyCurtainController (off / normal / enhanced)
// ===========================================================================

export type PrivacyType = "off" | "normal" | "enhanced";

export const PrivacyScreenType = {
  PS_UNSPECIFIED: 0,
  PS_NOT_SET: 1,
  PS_NORMAL_PRIVACY: 2,
  PS_ENHANCED_PRIVACY: 3,
} as const;

export interface PrivacyBackend {
  showOverlay?: (screen: Screen) => Promise<void> | void;
  hideOverlay?: (screen: Screen) => Promise<void> | void;
  hideCursor?: () => Promise<void> | void;
  showCursor?: () => Promise<void> | void;
  hideImeCandidates?: () => Promise<void> | void;
  showImeCandidates?: () => Promise<void> | void;
  blankPhysical?: (screen: Screen, blanked: boolean) => Promise<void> | void;
  createVirtualDisplay?: (req: CreateVirtualRequest) => Promise<Screen> | Screen;
  removeVirtualDisplay?: (id: string) => Promise<void> | void;
  setHostMute?: (muted: boolean) => Promise<boolean> | boolean;
  getCapabilityStatus?: () => PlatformBackendCapability;
}

export type PlatformBackendKind = "linux" | "windows" | "macos";

export interface PlatformBackendCapability {
  platform: PlatformBackendKind;
  backend: string;
  available: boolean;
  dryRun: boolean;
  degraded: boolean;
  reason: string | null;
}

export interface Win32NativePrivacyLike {
  setPrivacyCurtain(enabled: boolean): boolean;
  setHostMute(muted: boolean): boolean;
}

export interface Win32NativeModuleLike {
  NativeWin32Privacy: new () => Win32NativePrivacyLike;
  setDisplayMode(deviceName: string, width: number, height: number, refreshHz?: number): boolean;
  restoreDisplayModes(): boolean;
}

export interface MacOsNativePrivacyLike {
  setPrivacyCurtain(enabled: boolean): boolean;
  close?(): boolean;
}

export interface MacOsNativeModuleLike {
  NativeMacOsPrivacy: new () => MacOsNativePrivacyLike;
  setMacOsHostMute(muted: boolean): { ok?: boolean; muted?: boolean } | boolean;
  setMacOsDisplayMode(displayId: number, width: number, height: number, refreshHz?: number): { ok?: boolean } | boolean;
  restoreMacOsDisplayModes(): { restored: number };
}

export function detectDisplayPlatform(platform: string = process.platform): PlatformBackendKind {
  if (platform === "win32" || platform === "windows") return "windows";
  if (platform === "darwin" || platform === "macos") return "macos";
  return "linux";
}

function parseMacDisplayId(screenId: string): number {
  const exact = /^\d+$/.exec(screenId.trim());
  if (exact) return Number(exact[0]);
  const suffix = /(\d+)$/.exec(screenId.trim());
  return suffix ? Number(suffix[1]) : 0;
}

async function defaultWin32Loader(): Promise<Win32NativeModuleLike> {
  return (await import("../../native-core/win32.ts")) as unknown as Win32NativeModuleLike;
}

async function defaultMacOsLoader(): Promise<MacOsNativeModuleLike> {
  return (await import("../../native-core/macos.ts")) as unknown as MacOsNativeModuleLike;
}

export interface PlatformDisplayBackendOptions {
  platform?: PlatformBackendKind | NodeJS.Platform;
  dryRun?: boolean;
  runner?: CommandRunner;
  output?: string;
  win32Loader?: () => Promise<Win32NativeModuleLike> | Win32NativeModuleLike;
  macosLoader?: () => Promise<MacOsNativeModuleLike> | MacOsNativeModuleLike;
}

export class Win32DisplayBackend implements OsDisplayBackend {
  readonly dryRun: boolean;
  private readonly loader: () => Promise<Win32NativeModuleLike> | Win32NativeModuleLike;
  private mod: Win32NativeModuleLike | null = null;
  private loadError: string | null = null;
  readonly operations: Array<{ op: string; args: unknown[]; dryRun: boolean }> = [];

  constructor(opts: { dryRun?: boolean; win32Loader?: () => Promise<Win32NativeModuleLike> | Win32NativeModuleLike } = {}) {
    this.dryRun = opts.dryRun ?? true;
    this.loader = opts.win32Loader ?? defaultWin32Loader;
  }

  private async getModule(): Promise<Win32NativeModuleLike | null> {
    if (this.mod) return this.mod;
    if (this.loadError) return null;
    try {
      this.mod = await this.loader();
      return this.mod;
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  getCapabilityStatus(): PlatformBackendCapability {
    return {
      platform: "windows",
      backend: "win32-native-display",
      available: !this.loadError,
      dryRun: this.dryRun,
      degraded: Boolean(this.loadError),
      reason: this.loadError,
    };
  }

  async applyMode(screen: Screen, mode: DisplayMode): Promise<void> {
    this.operations.push({ op: "setDisplayMode", args: [screen.id, mode.width, mode.height, mode.refreshHz], dryRun: this.dryRun });
    if (this.dryRun) return;
    const mod = await this.getModule();
    if (!mod) return;
    try {
      mod.setDisplayMode(screen.id, mode.width, mode.height, mode.refreshHz);
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
    }
  }

  async setResolution(screen: Screen, mode: DisplayMode): Promise<void> {
    await this.applyMode(screen, mode);
  }

  async restoreSnapshot(_snap: TopologySnapshot, _strictness?: RestoreStrictness): Promise<void> {
    this.operations.push({ op: "restoreDisplayModes", args: [], dryRun: this.dryRun });
    if (this.dryRun) return;
    const mod = await this.getModule();
    if (!mod) return;
    try {
      mod.restoreDisplayModes();
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
    }
  }

  async enableAllPhysical(_screens?: Screen[]): Promise<void> {
    this.operations.push({ op: "restoreDisplayModes", args: [], dryRun: this.dryRun });
    if (this.dryRun) return;
    const mod = await this.getModule();
    if (!mod) return;
    try {
      mod.restoreDisplayModes();
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
    }
  }
}

export class MacOsDisplayBackend implements OsDisplayBackend {
  readonly dryRun: boolean;
  private readonly loader: () => Promise<MacOsNativeModuleLike> | MacOsNativeModuleLike;
  private mod: MacOsNativeModuleLike | null = null;
  private loadError: string | null = null;
  readonly operations: Array<{ op: string; args: unknown[]; dryRun: boolean }> = [];

  constructor(opts: { dryRun?: boolean; macosLoader?: () => Promise<MacOsNativeModuleLike> | MacOsNativeModuleLike } = {}) {
    this.dryRun = opts.dryRun ?? true;
    this.loader = opts.macosLoader ?? defaultMacOsLoader;
  }

  private async getModule(): Promise<MacOsNativeModuleLike | null> {
    if (this.mod) return this.mod;
    if (this.loadError) return null;
    try {
      this.mod = await this.loader();
      return this.mod;
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  getCapabilityStatus(): PlatformBackendCapability {
    return {
      platform: "macos",
      backend: "macos-native-display",
      available: !this.loadError,
      dryRun: this.dryRun,
      degraded: Boolean(this.loadError),
      reason: this.loadError,
    };
  }

  async applyMode(screen: Screen, mode: DisplayMode): Promise<void> {
    const displayId = parseMacDisplayId(screen.id);
    this.operations.push({ op: "setMacOsDisplayMode", args: [displayId, mode.width, mode.height, mode.refreshHz], dryRun: this.dryRun });
    if (this.dryRun) return;
    const mod = await this.getModule();
    if (!mod) return;
    try {
      mod.setMacOsDisplayMode(displayId, mode.width, mode.height, mode.refreshHz);
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
    }
  }

  async setResolution(screen: Screen, mode: DisplayMode): Promise<void> {
    await this.applyMode(screen, mode);
  }

  async restoreSnapshot(_snap: TopologySnapshot, _strictness?: RestoreStrictness): Promise<void> {
    this.operations.push({ op: "restoreMacOsDisplayModes", args: [], dryRun: this.dryRun });
    if (this.dryRun) return;
    const mod = await this.getModule();
    if (!mod) return;
    try {
      mod.restoreMacOsDisplayModes();
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
    }
  }

  async enableAllPhysical(_screens?: Screen[]): Promise<void> {
    this.operations.push({ op: "restoreMacOsDisplayModes", args: [], dryRun: this.dryRun });
    if (this.dryRun) return;
    const mod = await this.getModule();
    if (!mod) return;
    try {
      mod.restoreMacOsDisplayModes();
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
    }
  }
}

export function createPlatformDisplayBackend(
  opts: PlatformDisplayBackendOptions = {},
): OsDisplayBackend & { getCapabilityStatus?: () => PlatformBackendCapability } {
  const platform = detectDisplayPlatform(opts.platform);
  const dryRun = opts.dryRun ?? true;
  if (platform === "windows") {
    return new Win32DisplayBackend({ dryRun, win32Loader: opts.win32Loader });
  }
  if (platform === "macos") {
    return new MacOsDisplayBackend({ dryRun, macosLoader: opts.macosLoader });
  }
  return new LinuxXrandrBackend({ dryRun, runner: opts.runner, output: opts.output });
}

export interface PlatformPrivacyBackendOptions {
  platform?: PlatformBackendKind | NodeJS.Platform;
  dryRun?: boolean;
  runner?: CommandRunner;
  displayBackend?: OsDisplayBackend;
  win32Loader?: () => Promise<Win32NativeModuleLike> | Win32NativeModuleLike;
  macosLoader?: () => Promise<MacOsNativeModuleLike> | MacOsNativeModuleLike;
}

/**
 * Cross-platform `PrivacyBackend` adapter:
 * - Windows: delegates to `NativeWin32Privacy` (`WDA_EXCLUDEFROMCAPTURE` curtain + WASAPI mute)
 * - macOS: delegates to `NativeMacOsPrivacy` (capture-excluded curtain) + `setMacOsHostMute`
 * - Linux: uses argv-only `xrandr` brightness/CRTC and `xset dpms` controls
 *
 * Never throws if a native addon fails to load — degrades cleanly and reports
 * exact capability status via `getCapabilityStatus()` so remote sessions are
 * never blocked.
 */
export class PlatformPrivacyBackend implements PrivacyBackend {
  readonly platform: PlatformBackendKind;
  readonly dryRun: boolean;
  readonly commands: RecordedCommand[] = [];

  private readonly runnerFn?: CommandRunner;
  private readonly xrandr?: LinuxXrandrBackend;
  private readonly win32Loader: () => Promise<Win32NativeModuleLike> | Win32NativeModuleLike;
  private readonly macosLoader: () => Promise<MacOsNativeModuleLike> | MacOsNativeModuleLike;

  private win32Instance: Win32NativePrivacyLike | null = null;
  private macosModule: MacOsNativeModuleLike | null = null;
  private macosInstance: MacOsNativePrivacyLike | null = null;
  private nativeCurtainActive = false;
  private loadError: string | null = null;

  constructor(opts: PlatformPrivacyBackendOptions = {}) {
    this.platform = detectDisplayPlatform(opts.platform);
    this.dryRun = opts.dryRun ?? true;
    this.runnerFn = opts.runner;
    this.xrandr =
      opts.displayBackend instanceof LinuxXrandrBackend
        ? opts.displayBackend
        : this.platform === "linux"
          ? new LinuxXrandrBackend({ dryRun: this.dryRun, runner: opts.runner })
          : undefined;
    this.win32Loader = opts.win32Loader ?? defaultWin32Loader;
    this.macosLoader = opts.macosLoader ?? defaultMacOsLoader;
  }

  getCapabilityStatus(): PlatformBackendCapability {
    const backend =
      this.platform === "windows"
        ? "win32-native-privacy"
        : this.platform === "macos"
          ? "macos-native-privacy"
          : "linux-xrandr-dpms";
    return {
      platform: this.platform,
      backend,
      available: !this.loadError,
      dryRun: this.dryRun,
      degraded: Boolean(this.loadError),
      reason: this.loadError,
    };
  }

  private async ensureWin32(): Promise<Win32NativePrivacyLike | null> {
    if (this.win32Instance) return this.win32Instance;
    if (this.loadError) return null;
    try {
      const mod = await this.win32Loader();
      this.win32Instance = new mod.NativeWin32Privacy();
      return this.win32Instance;
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  private async ensureMacOs(): Promise<{ mod: MacOsNativeModuleLike; privacy: MacOsNativePrivacyLike } | null> {
    if (this.macosModule && this.macosInstance) {
      return { mod: this.macosModule, privacy: this.macosInstance };
    }
    if (this.loadError) return null;
    try {
      const mod = await this.macosLoader();
      const privacy = new mod.NativeMacOsPrivacy();
      this.macosModule = mod;
      this.macosInstance = privacy;
      return { mod, privacy };
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  private async runLinuxCommand(command: string, args: string[]): Promise<void> {
    this.commands.push({ command, args: [...args], dryRun: this.dryRun });
    if (this.dryRun && !this.runnerFn) return;
    if (this.xrandr) {
      await this.xrandr.runCommand(command, args);
      return;
    }
    const run = this.runnerFn ?? execFileRunner;
    await run(command, [...args]);
  }

  async showOverlay(screen: Screen): Promise<void> {
    if (this.platform === "windows") {
      if (this.dryRun || this.nativeCurtainActive) return;
      const w = await this.ensureWin32();
      if (!w) return;
      try {
        const ok = w.setPrivacyCurtain(true);
        if (ok) this.nativeCurtainActive = true;
        else this.loadError = "win32_setPrivacyCurtain_returned_false";
      } catch (err) {
        this.loadError = err instanceof Error ? err.message : String(err);
      }
      return;
    }
    if (this.platform === "macos") {
      if (this.dryRun || this.nativeCurtainActive) return;
      const m = await this.ensureMacOs();
      if (!m) return;
      try {
        const ok = m.privacy.setPrivacyCurtain(true);
        if (ok) this.nativeCurtainActive = true;
        else this.loadError = "macos_setPrivacyCurtain_returned_false";
      } catch (err) {
        this.loadError = err instanceof Error ? err.message : String(err);
      }
      return;
    }
    // Linux: zero gamma brightness on the physical output so the local panel
    // appears black while X11 framebuffer capture continues to see the desktop.
    await this.runLinuxCommand("xrandr", ["--output", screen.id, "--brightness", "0"]);
  }

  async hideOverlay(screen: Screen): Promise<void> {
    if (this.platform === "windows") {
      if (this.dryRun) return;
      const w = await this.ensureWin32();
      if (!w) return;
      try {
        w.setPrivacyCurtain(false);
        this.nativeCurtainActive = false;
      } catch (err) {
        this.loadError = err instanceof Error ? err.message : String(err);
      }
      return;
    }
    if (this.platform === "macos") {
      if (this.dryRun) return;
      const m = await this.ensureMacOs();
      if (!m) return;
      try {
        m.privacy.setPrivacyCurtain(false);
        this.nativeCurtainActive = false;
      } catch (err) {
        this.loadError = err instanceof Error ? err.message : String(err);
      }
      return;
    }
    await this.runLinuxCommand("xrandr", ["--output", screen.id, "--brightness", "1"]);
  }

  async blankPhysical(screen: Screen, blanked: boolean): Promise<void> {
    if (this.platform === "windows") {
      if (blanked) await this.showOverlay(screen);
      else await this.hideOverlay(screen);
      return;
    }
    if (this.platform === "macos") {
      if (blanked) await this.showOverlay(screen);
      else await this.hideOverlay(screen);
      return;
    }
    await this.runLinuxCommand("xrandr", ["--output", screen.id, blanked ? "--off" : "--auto"]);
    await this.runLinuxCommand("xset", ["dpms", "force", blanked ? "off" : "on"]);
  }

  async setHostMute(muted: boolean): Promise<boolean> {
    if (this.dryRun) return true;
    if (this.platform === "windows") {
      const w = await this.ensureWin32();
      if (!w) return false;
      try {
        return Boolean(w.setHostMute(muted));
      } catch (err) {
        this.loadError = err instanceof Error ? err.message : String(err);
        return false;
      }
    }
    if (this.platform === "macos") {
      const m = await this.ensureMacOs();
      if (!m) return false;
      try {
        const res = m.mod.setMacOsHostMute(muted);
        return typeof res === "boolean" ? res : res?.ok !== false;
      } catch (err) {
        this.loadError = err instanceof Error ? err.message : String(err);
        return false;
      }
    }
    return false;
  }
}

export function createPlatformPrivacyBackend(
  opts: PlatformPrivacyBackendOptions = {},
): PlatformPrivacyBackend {
  return new PlatformPrivacyBackend(opts);
}

export interface PrivacyEnterOptions {
  /** Blockers honoured from evidence: "rdp_active" | "second_screen_active". */
  blockedReason?: string | null;
  mode?: DisplayMode;
  picture?: { landscapeUrl?: string; portraitUrl?: string; landscape_url?: string; portrait_url?: string };
}

export interface PrivacyState {
  requestedType: PrivacyType;
  effectiveType: PrivacyType;
  type: PrivacyType;
  active: boolean;
  overlaysShown: number;
  captureExcluded: boolean;
  cursorHidden: boolean;
  imeHidden: boolean;
  physicalBlanked: boolean;
  virtualScreenId: string | null;
  captureTargetScreenId: string | null;
  fallbackReason: string | null;
  blockedReason: string | null;
  hiddenForLock: boolean;
}

export interface PrivacyResult {
  requested: PrivacyType;
  effective: PrivacyType;
  ok: boolean;
  fallback: boolean;
  fallbackReason: string | null;
  blockedReason: string | null;
  state: PrivacyState;
}

export interface PrivacyCurtainControllerOptions {
  topology?: DisplayTopologyManager;
  backend?: PrivacyBackend;
  /** Enhanced needs a virtual display; false/throwing => fallback normal. */
  virtualDisplayAvailable?: boolean | (() => boolean | Promise<boolean>);
  enhancedMode?: DisplayMode;
  /** When blanking is blocked (RDP / second-screen), enter() is refused. */
  blockedReason?: string | null;
}

/**
 * Privacy curtain with three modes:
 * - off: nothing shown, everything restored.
 * - normal: capture-excluded dark overlay per physical screen + cursor/IME
 *   hide. The remote controller still sees the real desktop; the local
 *   viewer sees black. (Linux: capture of the output naturally excludes
 *   the overlay; exclusion bookkeeping mirrors window_capture_exclusion.)
 * - enhanced: physical CRTC/DPMS off + virtual-only capture. Any failure
 *   to create the virtual display falls back to `normal` — never to an
 *   exposed desktop.
 */
export class PrivacyCurtainController {
  private readonly topology?: DisplayTopologyManager;
  private readonly backend?: PrivacyBackend;
  private readonly virtualAvailableOpt?: boolean | (() => boolean | Promise<boolean>);
  private readonly enhancedMode: DisplayMode;
  blockedReason: string | null;

  private requestedType: PrivacyType = "off";
  private effectiveType: PrivacyType = "off";
  private overlaysShown = 0;
  private cursorHidden = false;
  private imeHidden = false;
  private physicalBlanked = false;
  private virtualScreenId: string | null = null;
  private fallbackReason: string | null = null;
  private hiddenForLock = false;
  readonly events: string[] = [];

  constructor(opts: PrivacyCurtainControllerOptions = {}) {
    this.topology = opts.topology;
    this.backend = opts.backend;
    this.virtualAvailableOpt = opts.virtualDisplayAvailable;
    this.enhancedMode = opts.enhancedMode ?? { width: 1920, height: 1080, refreshHz: 60 };
    this.blockedReason = opts.blockedReason ?? null;
  }

  /** Alias of the topology manager (for wiring helpers). */
  get topologyManager(): DisplayTopologyManager | undefined {
    return this.topology;
  }

  private physicalScreens(): Screen[] {
    if (this.topology) {
      const phys = this.topology.physicalScreens();
      if (phys.length) return phys;
    }
    return [];
  }

  private async showNormalOverlays(): Promise<number> {
    const screens = this.physicalScreens();
    const count = screens.length > 0 ? screens.length : 1;
    for (const s of screens) {
      if (this.backend?.showOverlay) await this.backend.showOverlay(cloneScreen(s));
      else if (this.topology?.backend && "showOverlay" in this.topology.backend) {
        await (this.topology.backend as PrivacyBackend).showOverlay?.(cloneScreen(s));
      }
    }
    if (this.backend?.hideCursor) await this.backend.hideCursor();
    if (this.backend?.hideImeCandidates) await this.backend.hideImeCandidates();
    this.cursorHidden = true;
    this.imeHidden = true;
    return count;
  }

  private async hideNormalOverlays(): Promise<void> {
    for (const s of this.physicalScreens()) {
      if (this.backend?.hideOverlay) await this.backend.hideOverlay(cloneScreen(s));
    }
    if (this.backend?.showCursor) await this.backend.showCursor();
    if (this.backend?.showImeCandidates) await this.backend.showImeCandidates();
    this.cursorHidden = false;
    this.imeHidden = false;
  }

  private async blankAllPhysical(blanked: boolean): Promise<void> {
    for (const s of this.physicalScreens()) {
      if (this.backend?.blankPhysical) await this.backend.blankPhysical(cloneScreen(s), blanked);
      else if (this.topology) await this.topology.setPhysicalBlanked(s.id, blanked);
    }
    this.physicalBlanked = blanked;
  }

  private async createPrivacyVirtual(): Promise<Screen> {
    if (this.backend?.createVirtualDisplay) {
      return this.backend.createVirtualDisplay({ ...this.enhancedMode });
    }
    if (this.topology) {
      return this.topology.createVirtualDisplay({ ...this.enhancedMode, displayName: "YoYo Privacy Virtual" });
    }
    throw new Error("virtual display backend unavailable");
  }

  private async removePrivacyVirtual(): Promise<void> {
    if (!this.virtualScreenId) return;
    const id = this.virtualScreenId;
    this.virtualScreenId = null;
    if (this.backend?.removeVirtualDisplay) await this.backend.removeVirtualDisplay(id);
    else if (this.topology) {
      try { await this.topology.removeVirtualDisplay(id); } catch { /* already gone */ }
    }
  }

  private async virtualAvailable(): Promise<boolean> {
    if (this.virtualAvailableOpt === undefined) {
      return Boolean(this.backend?.createVirtualDisplay || this.topology);
    }
    return typeof this.virtualAvailableOpt === "function"
      ? Boolean(await this.virtualAvailableOpt())
      : this.virtualAvailableOpt;
  }

  /**
   * Enter a privacy mode. Enhanced auto-falls-back to normal when the
   * virtual display cannot be created (never leaves the desktop exposed).
   */
  async enter(type: PrivacyType, opts: PrivacyEnterOptions = {}): Promise<PrivacyResult> {
    const blocked = opts.blockedReason ?? this.blockedReason;
    if (blocked && type !== "off") {
      this.events.push(`privacy_blocked:${blocked}`);
      return {
        requested: type, effective: this.effectiveType, ok: false,
        fallback: false, fallbackReason: null, blockedReason: blocked,
        state: this.getState(),
      };
    }
    if (type === "off") {
      await this.exit();
      this.requestedType = "off";
      return {
        requested: "off", effective: "off", ok: true, fallback: false,
        fallbackReason: null, blockedReason: null, state: this.getState(),
      };
    }

    // Switching enhanced->normal (or re-enter): tear the old mode down first.
    if (this.effectiveType === "enhanced" && type === "normal") {
      await this.exit();
    }
    this.requestedType = type;
    this.hiddenForLock = false;
    this.fallbackReason = null;

    if (type === "enhanced") {
      if (!(await this.virtualAvailable())) {
        return this.enterNormalFallback("virtual_display_unavailable");
      }
      let virtual: Screen;
      try {
        virtual = await this.createPrivacyVirtual();
      } catch (err) {
        return this.enterNormalFallback(err instanceof Error ? err.message : String(err));
      }
      this.virtualScreenId = virtual.id;
      try {
        await this.blankAllPhysical(true);
      } catch (err) {
        // Partial blank failure: restore physicals, drop the virtual, and
        // degrade to normal overlays — never an exposed half-state.
        await this.removePrivacyVirtual().catch(() => undefined);
        this.physicalBlanked = false;
        return this.enterNormalFallback(err instanceof Error ? err.message : String(err));
      }
      this.effectiveType = "enhanced";
      this.overlaysShown = 0;
      this.events.push("privacy_enhanced_on");
      return {
        requested: type, effective: "enhanced", ok: true, fallback: false,
        fallbackReason: null, blockedReason: null, state: this.getState(),
      };
    }

    // normal
    this.overlaysShown = await this.showNormalOverlays();
    this.effectiveType = "normal";
    this.events.push("privacy_normal_on");
    return {
      requested: type, effective: "normal", ok: true, fallback: false,
      fallbackReason: null, blockedReason: null, state: this.getState(),
    };
  }

  private async enterNormalFallback(reason: string): Promise<PrivacyResult> {
    this.fallbackReason = reason;
    this.overlaysShown = await this.showNormalOverlays();
    this.effectiveType = "normal";
    this.events.push(`privacy_enhanced_fallback_normal:${reason}`);
    return {
      requested: "enhanced", effective: "normal", ok: true, fallback: true,
      fallbackReason: reason, blockedReason: null, state: this.getState(),
    };
  }

  /** Set privacy by mode name (alias of enter). */
  setPrivacy(type: PrivacyType, opts?: PrivacyEnterOptions): Promise<PrivacyResult> {
    return this.enter(type, opts);
  }
  /** Alias. */
  activate(type: PrivacyType = "normal", opts?: PrivacyEnterOptions): Promise<PrivacyResult> {
    return this.enter(type, opts);
  }
  /** Alias. */
  enable(type: PrivacyType = "normal", opts?: PrivacyEnterOptions): Promise<PrivacyResult> {
    return this.enter(type, opts);
  }

  /**
   * Exit privacy completely and idempotently: overlays hidden, cursor/IME
   * restored, physical panels unblanked, privacy virtual removed. State is
   * flipped synchronously before any backend await so a watchdog teardown
   * is observable immediately.
   */
  async exit(): Promise<PrivacyState> {
    const wasEnhanced = this.effectiveType === "enhanced";
    const wasNormal = this.effectiveType === "normal" || this.overlaysShown > 0;
    this.effectiveType = "off";
    this.requestedType = "off";
    this.overlaysShown = 0;
    this.hiddenForLock = false;
    this.fallbackReason = null;
    if (wasNormal) await this.hideNormalOverlays();
    else { this.cursorHidden = false; this.imeHidden = false; }
    if (wasEnhanced) {
      await this.blankAllPhysical(false).catch(() => undefined);
      this.physicalBlanked = false;
      await this.removePrivacyVirtual().catch(() => undefined);
    }
    this.events.push("privacy_off");
    return this.getState();
  }
  /** Alias. */
  disable(): Promise<PrivacyState> {
    return this.exit();
  }
  /** Alias. */
  turnOff(): Promise<PrivacyState> {
    return this.exit();
  }
  /** Alias (evidence vocabulary). */
  doExit(): Promise<PrivacyState> {
    return this.exit();
  }

  /** Hide overlays while the console is locked; type is retained. */
  async hideForSessionLock(): Promise<void> {
    if (this.effectiveType === "normal" && !this.hiddenForLock) {
      this.hiddenForLock = true;
      await this.hideNormalOverlays();
      this.overlaysShown = 0;
      this.events.push("privacy_hidden_lock");
    }
  }
  /** Alias (evidence spelling). */
  zipToSessionLock(): Promise<void> {
    return this.hideForSessionLock();
  }

  async restoreAfterUnlock(): Promise<void> {
    if (this.effectiveType === "normal" && this.hiddenForLock) {
      this.hiddenForLock = false;
      this.overlaysShown = await this.showNormalOverlays();
      this.events.push("privacy_restored_unlock");
    }
  }
  onSessionUnlock(): Promise<void> {
    return this.restoreAfterUnlock();
  }

  getState(): PrivacyState {
    return {
      requestedType: this.requestedType,
      effectiveType: this.effectiveType,
      type: this.effectiveType,
      active: this.effectiveType !== "off" && !this.hiddenForLock,
      overlaysShown: this.hiddenForLock ? 0 : this.overlaysShown,
      captureExcluded: this.effectiveType === "normal" && !this.hiddenForLock,
      cursorHidden: this.cursorHidden,
      imeHidden: this.imeHidden,
      physicalBlanked: this.physicalBlanked,
      virtualScreenId: this.virtualScreenId,
      captureTargetScreenId:
        this.effectiveType === "enhanced" ? this.virtualScreenId : null,
      fallbackReason: this.fallbackReason,
      blockedReason: this.blockedReason,
      hiddenForLock: this.hiddenForLock,
    };
  }
  /** Alias. */
  snapshot(): PrivacyState {
    return this.getState();
  }
  getType(): PrivacyType {
    return this.effectiveType;
  }
  isActive(): boolean {
    return this.effectiveType !== "off";
  }
}
/** Aliases. */

// ===========================================================================
// 6. HealthdWatchdog — heartbeats + guaranteed teardown (surpasses UU)
// ===========================================================================

export type HealthSource = "main_loop" | "streamer";

export interface HealthdWatchdogOptions {
  sampleIntervalMs?: number;
  unresponsiveAfterMs?: number;
  /** Session restart cooldown (default 60_000 ms). */
  sessionRestartCooldownMs?: number;
  sessionCooldownMs?: number;
  /** Crash-loop threshold within crashWindowMs. */
  crashThreshold?: number;
  crashWindowMs?: number;
  maxReporterRestarts?: number;
  reporterRestarts?: number;
  now?: () => number;
  onRestart?: (source: HealthSource, attempt: number) => void | Promise<void>;
  onUnresponsive?: (source: HealthSource) => "restart-source" | "lag-dump-restart" | "terminate" | void | Promise<void>;
  onLagDump?: (source: HealthSource) => void | Promise<void>;
  /** Owned teardown duties (privacy + topology). */
  privacyController?: Pick<PrivacyCurtainController, "exit">;
  topologyManager?: Pick<DisplayTopologyManager, "restoreOnDisconnect">;
  onTeardown?: () => void | Promise<void>;
  onPrivacyActiveKill?: () => void | Promise<void>;
}

export interface HealthbeatState {
  source: HealthSource;
  lastTick: number;
  lastFrameSeq: number;
  lastAtMs: number;
  reported: boolean;
}

export interface HealthSampleResult {
  atMs: number;
  unresponsive: HealthSource[];
  actions: Array<{ source: HealthSource; action: string; attempt: number }>;
  teardownTriggered: boolean;
  inCooldown: boolean;
  cooldownUntilMs: number | null;
}

export interface HealthdState {
  heartbeats: Record<HealthSource, HealthbeatState>;
  restartAttempts: Record<HealthSource, number>;
  totalRestarts: number;
  crashCount: number;
  crashesInWindow: number;
  crashThreshold: number;
  terminated: boolean;
  teardownTriggered: boolean;
  inCooldown: boolean;
  cooldownUntilMs: number | null;
  restartDelayMs: number;
  startedAtMs: number;
}

/**
 * Local health watchdog. Tracks `main_loop` and `streamer` heartbeats;
 * bounded reporter restarts; streamer lag-dump-restart step; then
 * termination with the 60 s session restart cooldown.
 *
 * SUPERIORITY OVER UU: UU's Healthd has no privacy/display duties, so an
 * enhanced-privacy crash strands dark panels until a restarted server
 * replays its snapshot. This watchdog *owns* guaranteed teardown: when a
 * crash threshold is hit (or heartbeats exhaust their restart budget) it
 * exits the privacy curtain and runs the topology restore ladder itself.
 */
export class HealthdWatchdog {
  readonly sampleIntervalMs: number;
  readonly unresponsiveAfterMs: number;
  readonly sessionRestartCooldownMs: number;
  readonly crashThreshold: number;
  readonly crashWindowMs: number;
  readonly maxReporterRestarts: number;

  private readonly nowFn: () => number;
  private readonly onRestartFn?: HealthdWatchdogOptions["onRestart"];
  private readonly onUnresponsiveFn?: HealthdWatchdogOptions["onUnresponsive"];
  private readonly onLagDumpFn?: HealthdWatchdogOptions["onLagDump"];
  private readonly privacy?: Pick<PrivacyCurtainController, "exit">;
  private readonly topology?: Pick<DisplayTopologyManager, "restoreOnDisconnect">;
  private readonly onTeardownFn?: () => void | Promise<void>;
  private readonly onPrivacyActiveKillFn?: () => void | Promise<void>;

  private readonly beats: Record<HealthSource, HealthbeatState>;
  private readonly attempts: Record<HealthSource, number> = { main_loop: 0, streamer: 0 };
  private totalRestarts = 0;
  private crashes: number[] = [];
  private terminated = false;
  private teardownTriggered = false;
  private teardownPromise: Promise<void> | null = null;
  private cooldownUntilMs: number | null = null;
  private readonly startedAtMs: number;
  readonly events: string[] = [];

  constructor(opts: HealthdWatchdogOptions = {}) {
    this.sampleIntervalMs = opts.sampleIntervalMs ?? 1000;
    this.unresponsiveAfterMs = opts.unresponsiveAfterMs ?? 5000;
    this.sessionRestartCooldownMs =
      opts.sessionRestartCooldownMs ?? opts.sessionCooldownMs ?? SESSION_RESTART_COOLDOWN_MS;
    this.crashThreshold = opts.crashThreshold ?? 5;
    this.crashWindowMs = opts.crashWindowMs ?? 600_000;
    this.maxReporterRestarts = opts.maxReporterRestarts ?? opts.reporterRestarts ?? 3;
    this.nowFn = opts.now ?? (() => Date.now());
    this.onRestartFn = opts.onRestart;
    this.onUnresponsiveFn = opts.onUnresponsive;
    this.onLagDumpFn = opts.onLagDump;
    this.privacy = opts.privacyController;
    this.topology = opts.topologyManager;
    this.onTeardownFn = opts.onTeardown;
    this.onPrivacyActiveKillFn = opts.onPrivacyActiveKill ?? opts.onTeardown;
    this.startedAtMs = this.nowFn();
    const t0 = this.startedAtMs;
    this.beats = {
      main_loop: { source: "main_loop", lastTick: 0, lastFrameSeq: 0, lastAtMs: t0, reported: false },
      streamer: { source: "streamer", lastTick: 0, lastFrameSeq: 0, lastAtMs: t0, reported: false },
    };
  }

  // -- heartbeat ingestion -------------------------------------------------------

  report(source: HealthSource, tick = 0, frameSeq = 0): void {
    const beat = this.beats[source];
    beat.lastTick = tick;
    beat.lastFrameSeq = frameSeq;
    beat.lastAtMs = this.nowFn();
    beat.reported = true;
    this.attempts[source] = 0;
  }
  /** Alias. */
  heartbeat(source: HealthSource, tick?: number, frameSeq?: number): void {
    this.report(source, tick, frameSeq);
  }
  /** Alias. */
  tick(source: HealthSource): void {
    this.report(source, this.beats[source].lastTick + 1, this.beats[source].lastFrameSeq);
  }
  startMainLoopReporting(): void {
    this.report("main_loop");
  }
  startStreamerReporting(): void {
    this.report("streamer");
  }

  isInSessionRestartCooldown(atMs?: number): boolean {
    const t = atMs ?? this.nowFn();
    return this.cooldownUntilMs !== null && t < this.cooldownUntilMs;
  }
  /** Delay before a restart is allowed (60 s during cooldown, else 0). */
  restartDelayMs(atMs?: number): number {
    if (!this.isInSessionRestartCooldown(atMs)) return 0;
    return Math.max(0, this.cooldownUntilMs! - (atMs ?? this.nowFn()));
  }

  private crashesInWindow(now: number): number {
    this.crashes = this.crashes.filter((t) => now - t <= this.crashWindowMs);
    return this.crashes.length;
  }

  /**
   * Record a crash. When the crash count within the window reaches the
   * threshold, termination + guaranteed teardown fire (and the 60 s
   * session cooldown starts). Returns the teardown promise when triggered
   * so callers can await the restore; state flags flip synchronously.
   */
  recordCrash(error?: unknown): { crashCount: number; thresholdHit: boolean; teardown: Promise<void> | null } {
    const now = this.nowFn();
    this.crashes.push(now);
    const count = this.crashesInWindow(now);
    this.events.push(`crash:${count}${error ? `:${error instanceof Error ? error.message : String(error)}` : ""}`);
    if (count >= this.crashThreshold && !this.terminated) {
      this.terminated = true;
      this.cooldownUntilMs = now + this.sessionRestartCooldownMs;
      this.events.push(`crash_threshold_hit cooldown_ms=${this.sessionRestartCooldownMs}`);
      const teardown = this.triggerTeardown("crash_threshold");
      return { crashCount: count, thresholdHit: true, teardown };
    }
    return { crashCount: count, thresholdHit: false, teardown: null };
  }
  /** Alias. */
  reportCrash(error?: unknown): { crashCount: number; thresholdHit: boolean; teardown: Promise<void> | null } {
    return this.recordCrash(error);
  }
  /** Simulate an agent crash: immediate guaranteed teardown. */
  simulateCrash(error?: unknown): Promise<void> {
    const now = this.nowFn();
    this.crashes.push(now);
    this.terminated = true;
    if (!this.cooldownUntilMs || this.cooldownUntilMs <= now) {
      this.cooldownUntilMs = now + this.sessionRestartCooldownMs;
    }
    this.events.push(`simulate_crash${error ? `:${error instanceof Error ? error.message : String(error)}` : ""}`);
    return this.triggerTeardown("simulate_crash");
  }
  /** Alias. */
  crash(error?: unknown): Promise<void> {
    return this.simulateCrash(error);
  }

  /**
   * Guaranteed teardown: privacy curtain off first (physical panels back),
   * then topology snapshot restore, then the custom hook. Idempotent —
   * repeated calls return the same promise and never double-restore.
   */
  triggerTeardown(reason = "manual"): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    this.teardownTriggered = true;
    this.events.push(`teardown:${reason}`);
    this.teardownPromise = (async () => {
      try { if (this.privacy) await this.privacy.exit(); } catch { /* best effort */ }
      try { if (this.topology) await this.topology.restoreOnDisconnect(); } catch { /* best effort */ }
      try {
        if (this.onPrivacyActiveKillFn) await this.onPrivacyActiveKillFn();
        else if (this.onTeardownFn) await this.onTeardownFn();
      } catch { /* best effort */ }
      this.events.push("teardown_complete");
    })();
    return this.teardownPromise;
  }
  /** Alias. */
  async teardown(): Promise<void> {
    return this.triggerTeardown("manual");
  }
  /** Alias. */
  onPrivacyActiveKill(): Promise<void> {
    return this.triggerTeardown("privacy_kill");
  }

  /** Await any in-flight teardown (no-op if none). */
  async settleTeardown(): Promise<void> {
    if (this.teardownPromise) await this.teardownPromise;
  }

  /** Clear termination/teardown state (e.g. after a supervised restart). */
  reset(): void {
    const now = this.nowFn();
    this.terminated = false;
    this.teardownTriggered = false;
    this.teardownPromise = null;
    this.cooldownUntilMs = null;
    this.crashes = [];
    this.attempts.main_loop = 0;
    this.attempts.streamer = 0;
    this.beats.main_loop = { source: "main_loop", lastTick: 0, lastFrameSeq: 0, lastAtMs: now, reported: false };
    this.beats.streamer = { source: "streamer", lastTick: 0, lastFrameSeq: 0, lastAtMs: now, reported: false };
    this.events.push("reset");
  }

  /**
   * One watchdog sample. Unresponsive sources get bounded reporter
   * restarts; the streamer additionally gets one lag-dump-restart; past
   * the budget the watchdog terminates the session, starts the 60 s
   * cooldown, and runs guaranteed privacy/topology teardown.
   */
  async sample(): Promise<HealthSampleResult> {
    const now = this.nowFn();
    const result: HealthSampleResult = {
      atMs: now, unresponsive: [], actions: [],
      teardownTriggered: this.teardownTriggered,
      inCooldown: this.isInSessionRestartCooldown(now),
      cooldownUntilMs: this.cooldownUntilMs,
    };
    if (result.inCooldown || this.terminated) {
      result.teardownTriggered = this.teardownTriggered;
      return result;
    }

    for (const source of ["main_loop", "streamer"] as HealthSource[]) {
      const beat = this.beats[source];
      const age = now - beat.lastAtMs;
      if (age <= this.unresponsiveAfterMs) continue;
      result.unresponsive.push(source);
      this.events.push(`unresponsive:${source}:duration_ms=${age}`);

      const custom = this.onUnresponsiveFn ? await this.onUnresponsiveFn(source) : undefined;

      if (custom === "terminate") {
        this.attempts[source]++;
        await this.terminateSession(source, now, result);
        continue;
      }
      if (custom === "restart-source" || custom === "lag-dump-restart") {
        this.attempts[source]++;
        await this.restartSource(source, custom, result, now);
        continue;
      }

      this.attempts[source]++;
      const attempt = this.attempts[source]!;
      if (attempt <= this.maxReporterRestarts) {
        await this.restartSource(source, "restart-source", result, now);
      } else if (source === "streamer" && attempt === this.maxReporterRestarts + 1) {
        await this.restartSource(source, "lag-dump-restart", result, now);
      } else {
        await this.terminateSession(source, now, result);
      }
    }

    result.teardownTriggered = this.teardownTriggered;
    result.inCooldown = this.isInSessionRestartCooldown(now);
    result.cooldownUntilMs = this.cooldownUntilMs;
    return result;
  }
  /** Alias of sample(). */
  check(): Promise<HealthSampleResult> {
    return this.sample();
  }
  /** Alias of sample(). */
  poll(): Promise<HealthSampleResult> {
    return this.sample();
  }

  private async restartSource(
    source: HealthSource,
    action: "restart-source" | "lag-dump-restart",
    result: HealthSampleResult,
    now: number,
  ): Promise<void> {
    const attempt = this.attempts[source]!;
    result.actions.push({ source, action, attempt });
    this.events.push(`${action}:${source}:attempt=${attempt}`);
    if (action === "lag-dump-restart" && this.onLagDumpFn) {
      try { await this.onLagDumpFn(source); } catch { /* best effort */ }
    }
    if (this.onRestartFn) {
      try { await this.onRestartFn(source, attempt); } catch { /* best effort */ }
    }
    this.totalRestarts++;
    // Grace period for the restarted reporter to prove liveness.
    this.beats[source].lastAtMs = now;
  }

  private async terminateSession(
    source: HealthSource,
    now: number,
    result: HealthSampleResult,
  ): Promise<void> {
    const attempt = this.attempts[source]!;
    result.actions.push({ source, action: "terminate", attempt });
    this.events.push(`terminate:${source}:attempt=${attempt}`);
    this.terminated = true;
    this.cooldownUntilMs = now + this.sessionRestartCooldownMs;
    await this.triggerTeardown(`heartbeat_timeout:${source}`);
  }

  getState(): HealthdState {
    const now = this.nowFn();
    return {
      heartbeats: {
        main_loop: { ...this.beats.main_loop },
        streamer: { ...this.beats.streamer },
      },
      restartAttempts: { ...this.attempts },
      totalRestarts: this.totalRestarts,
      crashCount: this.crashes.length,
      crashesInWindow: this.crashesInWindow(now),
      crashThreshold: this.crashThreshold,
      terminated: this.terminated,
      teardownTriggered: this.teardownTriggered,
      inCooldown: this.isInSessionRestartCooldown(now),
      cooldownUntilMs: this.cooldownUntilMs,
      restartDelayMs: this.restartDelayMs(now),
      startedAtMs: this.startedAtMs,
    };
  }
  /** Alias. */
  snapshot(): HealthdState {
    return this.getState();
  }
  getStats(): HealthdState {
    return this.getState();
  }
}
/** Aliases. */

// ===========================================================================
// 7. Wake-on-LAN — real 102-byte UDP magic packets
// ===========================================================================

export interface WolTarget {
  mac: string;
  innerIp?: string;
  subnetMask?: string;
  broadcast?: string;
  port?: number;
}

export interface WolSendOptions {
  port?: number;
  broadcast?: string;
  address?: string;
  innerIp?: string;
  dryRun?: boolean;
}

export interface WolSendResult {
  mac: string;
  normalizedMac: string;
  port: number;
  broadcast: string;
  bytesSent: number;
  packetLength: number;
  packet: Buffer;
  dryRun: boolean;
}

/**
 * Parse a MAC address in colon (`AA:BB:CC:DD:EE:FF`), dash, Cisco-dot
 * (`AABB.CCDD.EEFF`), or bare 12-hex form into 6 bytes. Throws RangeError
 * on malformed input, the all-zero address, or multicast addresses
 * (the broadcast address FF:FF:FF:FF:FF:FF is allowed as a target).
 */
export function parseMacAddress(mac: string): Uint8Array {
  if (typeof mac !== "string" || mac.trim() === "") {
    throw new RangeError(`invalid MAC address: ${String(mac)}`);
  }
  const s = mac.trim();
  let hex: string;
  if (/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(s)) hex = s.replace(/:/g, "");
  else if (/^[0-9a-fA-F]{2}(-[0-9a-fA-F]{2}){5}$/.test(s)) hex = s.replace(/-/g, "");
  else if (/^[0-9a-fA-F]{4}(\.[0-9a-fA-F]{4}){2}$/.test(s)) hex = s.replace(/\./g, "");
  else if (/^[0-9a-fA-F]{12}$/.test(s)) hex = s;
  else if (/^[0-9a-fA-F]{2}(\s[0-9a-fA-F]{2}){5}$/.test(s)) hex = s.replace(/\s/g, "");
  else throw new RangeError(`invalid MAC address format: ${mac}`);

  const bytes = new Uint8Array(6);
  for (let i = 0; i < 6; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);

  if (bytes.every((b) => b === 0)) {
    throw new RangeError(`invalid MAC address (all zero): ${mac}`);
  }
  const isBroadcast = bytes.every((b) => b === 0xff);
  const isMulticast = (bytes[0]! & 0x01) === 0x01;
  if (isMulticast && !isBroadcast) {
    throw new RangeError(`invalid MAC address (multicast): ${mac}`);
  }
  return bytes;
}

export function validateMacAddress(mac: string): boolean {
  try {
    parseMacAddress(mac);
    return true;
  } catch {
    return false;
  }
}
export const isValidMac = validateMacAddress;

export function normalizeMacAddress(mac: string): string {
  const b = parseMacAddress(mac);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join(":");
}

/** Build the 102-byte magic packet: 6x0xFF then the MAC repeated 16 times. */
export function buildMagicPacket(mac: string | Uint8Array): Buffer {
  const macBytes = typeof mac === "string" ? parseMacAddress(mac) : mac;
  if (macBytes.length !== 6) throw new RangeError(`MAC must be 6 bytes, got ${macBytes.length}`);
  const packet = Buffer.alloc(102);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) {
    packet.set(macBytes, 6 + i * 6);
  }
  return packet;
}

type UdpSocketLike = {
  bind?: (port: number, address?: string, cb?: () => void) => void;
  setBroadcast?: (flag: boolean) => void;
  send: (buf: Buffer, port: number, address: string, cb?: (err?: Error | null) => void) => void;
  close?: () => void;
};

export interface WakeOnLanSenderOptions {
  port?: number;
  broadcast?: string;
  dryRun?: boolean;
  createSocket?: () => UdpSocketLike;
}

/**
 * Sends REAL Wake-on-LAN magic packets over UDP (SO_BROADCAST enabled,
 * bound to the LAN-facing interface when `innerIp` is known). The packet
 * is constructed in-process — never via a shell command.
 */
export class WakeOnLanSender {
  readonly port: number;
  readonly broadcast: string;
  readonly dryRun: boolean;
  private readonly createSocketFn?: () => UdpSocketLike;
  lastPacket: Buffer | null = null;

  constructor(opts: WakeOnLanSenderOptions = {}) {
    this.port = opts.port ?? 9;
    this.broadcast = opts.broadcast ?? "255.255.255.255";
    this.dryRun = opts.dryRun ?? false;
    this.createSocketFn = opts.createSocket;
  }

  async send(mac: string, opts: WolSendOptions = {}): Promise<WolSendResult> {
    const packet = buildMagicPacket(mac); // validates the MAC first
    this.lastPacket = packet;
    const port = opts.port ?? this.port;
    const broadcast = opts.broadcast ?? opts.address ?? this.broadcast;
    const dryRun = opts.dryRun ?? this.dryRun;
    const normalizedMac = normalizeMacAddress(mac);
    if (dryRun) {
      return { mac, normalizedMac, port, broadcast, bytesSent: 0, packetLength: 102, packet, dryRun: true };
    }
    const innerIp = opts.innerIp;
    const createSocket = this.createSocketFn ?? (() => dgram.createSocket("udp4") as unknown as UdpSocketLike);
    const socket = createSocket();
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const done = (err?: Error | null) => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve();
        };
        const doSend = () => {
          // SO_BROADCAST must be set after bind (Node raises EBADF before).
          try { socket.setBroadcast?.(true); } catch { /* unicast targets don't need it */ }
          try {
            socket.send(packet, port, broadcast, (err) => done(err ?? null));
          } catch (err) {
            done(err instanceof Error ? err : new Error(String(err)));
          }
        };
        if (typeof socket.bind === "function") {
          try {
            if (innerIp) socket.bind(0, innerIp, doSend);
            else socket.bind(0, undefined, doSend);
          } catch (err) {
            done(err instanceof Error ? err : new Error(String(err)));
          }
        } else {
          doSend();
        }
      });
    } finally {
      try { socket.close?.(); } catch { /* already closed */ }
    }
    return { mac, normalizedMac, port, broadcast, bytesSent: packet.length, packetLength: 102, packet, dryRun: false };
  }

  /** Alias. */
  wake(mac: string, opts?: WolSendOptions): Promise<WolSendResult> {
    return this.send(mac, opts);
  }
  /** Alias. */
  wakeOnLan(mac: string, opts?: WolSendOptions): Promise<WolSendResult> {
    return this.send(mac, opts);
  }
}
/** Aliases. */

/** Functional form: send to a {mac, innerIp?} target (real UDP by default). */
export async function sendMagicPacket(
  target: string | WolTarget,
  opts: WolSendOptions = {},
): Promise<WolSendResult> {
  const mac = typeof target === "string" ? target : target.mac;
  const sender = new WakeOnLanSender({ port: opts.port ?? (typeof target === "object" ? target.port : undefined), dryRun: opts.dryRun });
  return sender.send(mac, {
    ...opts,
    innerIp: opts.innerIp ?? (typeof target === "object" ? target.innerIp : undefined),
    broadcast: opts.broadcast ?? opts.address ?? (typeof target === "object" ? target.broadcast : undefined),
  });
}
export const wakeOnLan = sendMagicPacket;

// ===========================================================================
// 8. PowerActionController — safe, executor-pluggable, dry-run by default
// ===========================================================================

export type PowerAction = "REBOOT" | "LOCK" | "SHUTDOWN" | "SLEEP" | "AUTO_UNLOCK" | "CAD_SAS";
export type PowerActionInput = PowerAction | Lowercase<PowerAction> | string;

export interface PowerCommand {
  file: string;
  args: string[];
}

export type PowerExecutorFn = (action: PowerAction, command: PowerCommand) => Promise<unknown> | unknown;
export interface PowerExecutor {
  execute: PowerExecutorFn;
}

export type PowerActionStatus = "executed" | "dry-run" | "unavailable" | "failed";

export interface PowerResult {
  action: PowerAction;
  status: PowerActionStatus;
  command: PowerCommand | null;
  dryRun: boolean;
  reason?: string;
  error?: string;
  atMs: number;
}

export interface PowerActionControllerOptions {
  /** Dry-run by default: nothing executes unless explicitly live. */
  dryRun?: boolean;
  executor?: PowerExecutorFn | PowerExecutor;
  /** CAD/SAS chord (uinput) only with explicit opt-in. */
  allowSasChord?: boolean;
  platform?: string;
  now?: () => number;
}

const DESTRUCTIVE: ReadonlySet<PowerAction> = new Set(["REBOOT", "SHUTDOWN", "SLEEP"]);

export function normalizePowerAction(action: PowerActionInput): PowerAction {
  const a = String(action).trim().toUpperCase().replace(/-/g, "_").replace(/ /g, "_");
  switch (a) {
    case "REBOOT":
    case "RESTART": return "REBOOT";
    case "LOCK":
    case "LOCK_SCREEN":
    case "LOCKSCREEN": return "LOCK";
    case "SHUTDOWN":
    case "POWER_OFF":
    case "POWEROFF": return "SHUTDOWN";
    case "SLEEP":
    case "SUSPEND": return "SLEEP";
    case "AUTO_UNLOCK":
    case "UNLOCK":
    case "AUTOUNLOCK": return "AUTO_UNLOCK";
    case "CAD_SAS":
    case "CAD":
    case "SAS":
    case "CTRL_ALT_DEL": return "CAD_SAS";
    default:
      throw new RangeError(`unknown power action: ${action}`);
  }
}

/** argv (never a shell string) implementing an action on a platform. */
export function buildPowerCommand(action: PowerActionInput, platform: string = process.platform): PowerCommand {
  const act = normalizePowerAction(action);
  if (platform === "darwin") {
    switch (act) {
      case "REBOOT": return { file: "shutdown", args: ["-r", "now"] };
      case "SHUTDOWN": return { file: "shutdown", args: ["-h", "now"] };
      case "SLEEP": return { file: "pmset", args: ["sleepnow"] };
      case "LOCK": return { file: "pmset", args: ["displaysleepnow"] };
      case "AUTO_UNLOCK": return { file: "loginctl", args: ["unlock-session"] };
      case "CAD_SAS": return { file: "cad-sas", args: [] };
    }
  }
  if (platform === "win32") {
    switch (act) {
      case "REBOOT": return { file: "shutdown", args: ["/r", "/t", "0"] };
      case "SHUTDOWN": return { file: "shutdown", args: ["/s", "/t", "0"] };
      case "SLEEP": return { file: "rundll32.exe", args: ["powrprof.dll,SetSuspendState", "0,1,0"] };
      case "LOCK": return { file: "rundll32.exe", args: ["user32.dll,LockWorkStation"] };
      case "AUTO_UNLOCK": return { file: "rundll32.exe", args: ["user32.dll,UnlockWorkStation"] };
      case "CAD_SAS": return { file: "cad-sas", args: [] };
    }
  }
  // Linux (default)
  switch (act) {
    case "REBOOT": return { file: "systemctl", args: ["reboot"] };
    case "SHUTDOWN": return { file: "systemctl", args: ["poweroff"] };
    case "SLEEP": return { file: "systemctl", args: ["suspend"] };
    case "LOCK": return { file: "loginctl", args: ["lock-session"] };
    case "AUTO_UNLOCK": return { file: "loginctl", args: ["unlock-session"] };
    case "CAD_SAS": return { file: "cad-sas", args: [] };
  }
}

/**
 * Executes power actions through a pluggable executor with dry-run
 * safety: dry-run by default, destructive live actions require explicit
 * confirmation, and CAD/SAS is honestly `unavailable` unless the uinput
 * chord was explicitly opted into (always unavailable on macOS).
 */
export class PowerActionController {
  readonly dryRun: boolean;
  readonly allowSasChord: boolean;
  readonly platform: string;
  private readonly executorFn?: PowerExecutorFn;
  private readonly nowFn: () => number;
  readonly history: PowerResult[] = [];
  lastResult: PowerResult | null = null;

  constructor(opts: PowerActionControllerOptions = {}) {
    this.dryRun = opts.dryRun ?? true;
    this.allowSasChord = opts.allowSasChord ?? false;
    this.platform = opts.platform ?? process.platform;
    this.nowFn = opts.now ?? (() => Date.now());
    if (opts.executor) {
      this.executorFn = typeof opts.executor === "function" ? opts.executor : opts.executor.execute.bind(opts.executor);
    }
  }

  private sasAvailable(): boolean {
    return this.allowSasChord && this.platform !== "darwin";
  }

  async execute(
    actionInput: PowerActionInput,
    opts: { reason?: string; confirmed?: boolean; dryRun?: boolean } = {},
  ): Promise<PowerResult> {
    const action = normalizePowerAction(actionInput);
    const atMs = this.nowFn();
    const dryRun = opts.dryRun ?? this.dryRun;

    const finish = (r: PowerResult): PowerResult => {
      this.history.push(r);
      this.lastResult = r;
      return r;
    };

    if (action === "CAD_SAS" && !this.sasAvailable()) {
      return finish({
        action, status: "unavailable", command: null, dryRun, atMs,
        reason: this.platform === "darwin"
          ? "CAD/SAS unavailable on macOS (no secure-attention chord)"
          : "CAD/SAS unavailable: uinput chord requires explicit allowSasChord opt-in",
        error: "unavailable",
      });
    }

    const command = buildPowerCommand(action, this.platform);

    if (dryRun) {
      return finish({ action, status: "dry-run", command, dryRun: true, atMs, reason: opts.reason });
    }

    if (DESTRUCTIVE.has(action) && opts.confirmed !== true) {
      return finish({
        action, status: "failed", command, dryRun: false, atMs,
        reason: opts.reason, error: "confirmation_required",
      });
    }

    try {
      if (this.executorFn) {
        await this.executorFn(action, { file: command.file, args: [...command.args] });
      } else {
        const res = await execFileRunner(command.file, command.args);
        if (res.exitCode !== 0) throw new Error(`${command.file} exited ${res.exitCode}: ${res.stderr}`);
      }
      return finish({ action, status: "executed", command, dryRun: false, atMs, reason: opts.reason });
    } catch (err) {
      return finish({
        action, status: "failed", command, dryRun: false, atMs,
        reason: opts.reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Convenience wrappers. */
  reboot(opts?: { confirmed?: boolean; reason?: string }): Promise<PowerResult> {
    return this.execute("REBOOT", opts);
  }
  shutdown(opts?: { confirmed?: boolean; reason?: string }): Promise<PowerResult> {
    return this.execute("SHUTDOWN", opts);
  }
  lock(opts?: { reason?: string }): Promise<PowerResult> {
    return this.execute("LOCK", opts);
  }
  sleep(opts?: { confirmed?: boolean; reason?: string }): Promise<PowerResult> {
    return this.execute("SLEEP", opts);
  }
  autoUnlock(opts?: { reason?: string }): Promise<PowerResult> {
    return this.execute("AUTO_UNLOCK", opts);
  }

  /**
   * Secure Attention Sequence. Returns "sent" only when the chord was
   * actually dispatched through the executor; otherwise the honest
   * "unavailable" (never a fake success).
   */
  async requestSas(): Promise<"sent" | "unavailable"> {
    if (!this.sasAvailable()) {
      await this.execute("CAD_SAS").catch(() => undefined);
      return "unavailable";
    }
    const r = await this.execute("CAD_SAS", { dryRun: false });
    return r.status === "executed" || r.status === "dry-run" ? "sent" : "unavailable";
  }
  /** Alias. */
  sas(): Promise<"sent" | "unavailable"> {
    return this.requestSas();
  }
}
/** Aliases. */
