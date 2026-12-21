/**
 * YoYoRemote v9 — Real Multi-Vendor GPU Hardware Video Encoder Pipeline.
 *
 * Surpasses UU Remote 4.50's Windows-D3D11-only pipeline (evidence:
 * `.re/evidence/v9/02-hw-codecs-hdr.md`) by covering, through one
 * probe-gated ffmpeg surface, every major HW encoder family plus a
 * tile-diff last-rung fallback:
 *
 *   vendor        ffmpeg encoders
 *   ------------  -----------------------------------------------------
 *   nvenc         h264_nvenc / hevc_nvenc / av1_nvenc
 *   vaapi         h264_vaapi / hevc_vaapi / av1_vaapi
 *   qsv           h264_qsv / hevc_qsv / av1_qsv
 *   amf           h264_amf / hevc_amf              (no AV1 in catalog)
 *   videotoolbox  h264_videotoolbox / hevc_videotoolbox (no AV1)
 *   software      libx264 / libx265 / libsvtav1
 *   tile          VIDEO_TILE_DIFF dirty-rect fallback (no ffmpeg encoder)
 *
 * Design invariants (from the v9 evidence spec, gaps G1/G2/G7/G9/G10):
 *  1. **Probe submits real frames.** `probeHwEncoders` actually encodes a
 *     synthetic 1-frame lavfi source per (encoder x chroma x bit-depth)
 *     combo and only advertises combos that produced bytes. A listed-but-
 *     broken HW encoder (missing driver, missing /dev/dri device, no
 *     CUDA…) is therefore NEVER falsely advertised in `media.hw.report`.
 *  2. **Zero B-frames on the latency path** (`-bf 0` everywhere, NVENC
 *     `-tune ull` + preset `p1`, x264/x265 `-tune zerolatency`, QSV
 *     `async_depth=1`, AMF `ultralowlatency`, VT `-realtime 1`…), CBR with
 *     `maxrate = bufsize = target bitrate` (1 s VBV), `GOP = fps` (one
 *     1-second group by default), scene-cut IDR disabled.
 *     Exception, verified against real ffmpeg: libsvtav1 rejects CBR /
 *     `-maxrate` in random-access mode, so it runs capped-VBR
 *     (`-b:v` + `-bufsize`, no `-maxrate`).
 *  3. **Pixel formats are surface formats:** 4:2:0/8 → `nv12`,
 *     4:2:0/10 → `p010le`, 4:4:4/8 → `yuv444p`, 4:4:4/10 → `yuv444p10le`
 *     for HW encoders; software encoders use their planar equivalents
 *     (`yuv420p`, `yuv420p10le`, …). H.264 HW entries are catalogued as
 *     4:2:0/8-only (the `h264_requires_420_8bit` gate observed in UU's
 *     detector) — `buildFfmpegArgs` will still render args for other
 *     combos, but the probe is what decides whether they may be offered.
 *  4. **HDR10 is explicit:** BT.2020 primaries + SMPTE ST 2084 (PQ)
 *     transfer + bt2020nc matrix are tagged on the stream, and the
 *     mastering-display / content-light SEI is emitted through the
 *     channel each encoder actually accepts — libx265
 *     `-x265-params master-display=…:max-cll=…:max-fall=…` (this ffmpeg
 *     build has no generic `-master_display` CLI option), VAAPI HEVC
 *     `-sei hdr`. HLG uses `arib-std-b67`.
 *  5. **`MultiCodecHwPipeline`** is the stateful live path:
 *     `switchPipeline` (media.pipeline.switch), `applyHdrConfig`
 *     (media.hdr.config), `forceKeyframe()` (PLI/FIR), and
 *     `setBitrateKbps()` (hot rate reconfigure) all take effect on the
 *     next emitted YRP frame (VIDEO_H264=4 / VIDEO_H265=9 /
 *     VIDEO_AV1=10 / VIDEO_TILE_DIFF=2) with measured `encodeMs`.
 *     Payloads come from an injected encoder hook, from a synchronous
 *     real-ffmpeg encode (`useFfmpegSync`, one-shot), or from the
 *     deterministic Annex-B/OBU synthetic fallback shared with the
 *     v3 `h264.ts` fallback discipline.
 */

import { spawnSync } from "node:child_process";
import {
  FrameType,
  encodeAv1Frame,
  encodeH264Frame,
  encodeH265Frame,
  encodeMediaFrame,
  encodeTileDiff,
} from "@yoyoremote/protocol";
import {
  isMediaHwReportMsg,
  type MediaHdrConfigMsg,
  type MediaHwCodecEntry,
  type MediaHwReportMsg,
  type MediaPipelineSwitchMsg,
  type V9BitDepth,
  type V9Chroma,
  type V9ColorPrimaries,
  type V9EncoderVendor,
  type V9HdrTransfer,
  type V9PipelineCodec,
} from "@yoyoremote/protocol";
import { buildAnnexBU } from "./h264.ts";

// ---------------------------------------------------------------------------
// Catalog: vendor x codec matrix
// ---------------------------------------------------------------------------

export type HwVendor = V9EncoderVendor;
export type HwCodec = V9PipelineCodec;
export type HwChroma = V9Chroma;
export type HwBitDepth = V9BitDepth;

export interface HwEncoderEntry {
  vendor: HwVendor;
  codec: HwCodec;
  /** ffmpeg `-c:v` name; null only for the tile-diff fallback. */
  ffmpegEncoder: string | null;
  /** ffmpeg pixel formats this entry is catalogued for (probe-verified subset is what probeHwEncoders advertises). */
  pixelFormats: string[];
  chromas: HwChroma[];
  bitDepths: HwBitDepth[];
  maxWidth: number;
  maxHeight: number;
  maxFps: number;
  hwAccelerated: boolean;
  /** 10-bit BT.2020/PQ HDR10 path exists for this entry. */
  supportsHdr10: boolean;
  /** Platforms where this encoder family plausibly exists (advisory only; the probe is ground truth). */
  platforms: string[];
}

const ALL_PLATFORMS = ["win32", "linux", "darwin"];

function entry(e: HwEncoderEntry): HwEncoderEntry {
  return e;
}

/** The v9 vendor x codec matrix. Tile is the always-available last rung. */
export const HwEncoderCatalog: readonly HwEncoderEntry[] = [
  // --- NVIDIA NVENC ---
  entry({ vendor: "nvenc", codec: "h264", ffmpegEncoder: "h264_nvenc", pixelFormats: ["nv12"], chromas: [420], bitDepths: [8], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, supportsHdr10: false, platforms: ["win32", "linux"] }),
  entry({ vendor: "nvenc", codec: "h265", ffmpegEncoder: "hevc_nvenc", pixelFormats: ["nv12", "p010le", "yuv444p", "yuv444p10le"], chromas: [420, 444], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 120, hwAccelerated: true, supportsHdr10: true, platforms: ["win32", "linux"] }),
  entry({ vendor: "nvenc", codec: "av1", ffmpegEncoder: "av1_nvenc", pixelFormats: ["nv12", "p010le"], chromas: [420], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 120, hwAccelerated: true, supportsHdr10: true, platforms: ["win32", "linux"] }),
  // --- VAAPI (Linux) ---
  entry({ vendor: "vaapi", codec: "h264", ffmpegEncoder: "h264_vaapi", pixelFormats: ["nv12"], chromas: [420], bitDepths: [8], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, supportsHdr10: false, platforms: ["linux"] }),
  entry({ vendor: "vaapi", codec: "h265", ffmpegEncoder: "hevc_vaapi", pixelFormats: ["nv12", "p010le", "yuv444p", "yuv444p10le"], chromas: [420, 444], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 120, hwAccelerated: true, supportsHdr10: true, platforms: ["linux"] }),
  entry({ vendor: "vaapi", codec: "av1", ffmpegEncoder: "av1_vaapi", pixelFormats: ["nv12", "p010le"], chromas: [420], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 120, hwAccelerated: true, supportsHdr10: true, platforms: ["linux"] }),
  // --- Intel QSV / oneVPL ---
  entry({ vendor: "qsv", codec: "h264", ffmpegEncoder: "h264_qsv", pixelFormats: ["nv12"], chromas: [420], bitDepths: [8], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, supportsHdr10: false, platforms: ["win32", "linux"] }),
  entry({ vendor: "qsv", codec: "h265", ffmpegEncoder: "hevc_qsv", pixelFormats: ["nv12", "p010le", "yuv444p", "yuv444p10le"], chromas: [420, 444], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 120, hwAccelerated: true, supportsHdr10: true, platforms: ["win32", "linux"] }),
  entry({ vendor: "qsv", codec: "av1", ffmpegEncoder: "av1_qsv", pixelFormats: ["nv12", "p010le"], chromas: [420], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 120, hwAccelerated: true, supportsHdr10: true, platforms: ["win32", "linux"] }),
  // --- AMD AMF (no AV1 encode in this build of the catalog) ---
  entry({ vendor: "amf", codec: "h264", ffmpegEncoder: "h264_amf", pixelFormats: ["nv12"], chromas: [420], bitDepths: [8], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, supportsHdr10: false, platforms: ["win32", "linux"] }),
  entry({ vendor: "amf", codec: "h265", ffmpegEncoder: "hevc_amf", pixelFormats: ["nv12", "p010le", "yuv444p", "yuv444p10le"], chromas: [420, 444], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 120, hwAccelerated: true, supportsHdr10: true, platforms: ["win32", "linux"] }),
  // --- Apple VideoToolbox (macOS; no AV1 encode) ---
  entry({ vendor: "videotoolbox", codec: "h264", ffmpegEncoder: "h264_videotoolbox", pixelFormats: ["nv12"], chromas: [420], bitDepths: [8], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, supportsHdr10: false, platforms: ["darwin"] }),
  entry({ vendor: "videotoolbox", codec: "h265", ffmpegEncoder: "hevc_videotoolbox", pixelFormats: ["nv12", "p010le"], chromas: [420], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 120, hwAccelerated: true, supportsHdr10: true, platforms: ["darwin"] }),
  // --- Software (ffmpeg) ---
  entry({ vendor: "software", codec: "h264", ffmpegEncoder: "libx264", pixelFormats: ["yuv420p", "yuv420p10le", "yuv444p", "yuv444p10le", "nv12"], chromas: [420, 444], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 240, hwAccelerated: false, supportsHdr10: true, platforms: ALL_PLATFORMS }),
  entry({ vendor: "software", codec: "h265", ffmpegEncoder: "libx265", pixelFormats: ["yuv420p", "yuv420p10le", "yuv444p", "yuv444p10le"], chromas: [420, 444], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 240, hwAccelerated: false, supportsHdr10: true, platforms: ALL_PLATFORMS }),
  entry({ vendor: "software", codec: "av1", ffmpegEncoder: "libsvtav1", pixelFormats: ["yuv420p", "yuv420p10le"], chromas: [420], bitDepths: [8, 10], maxWidth: 7680, maxHeight: 4320, maxFps: 120, hwAccelerated: false, supportsHdr10: true, platforms: ALL_PLATFORMS }),
  // --- Tile-diff fallback rung (always available, no ffmpeg) ---
  entry({ vendor: "tile", codec: "tile", ffmpegEncoder: null, pixelFormats: ["rgba"], chromas: [420], bitDepths: [8], maxWidth: 7680, maxHeight: 4320, maxFps: 60, hwAccelerated: false, supportsHdr10: false, platforms: ALL_PLATFORMS }),
];

/** Alias matching the SCREAMING_SNAKE catalog convention used elsewhere. */
export const HW_ENCODER_CATALOG: readonly HwEncoderEntry[] = HwEncoderCatalog;

export const TILE_ENCODER_ENTRY: HwEncoderEntry =
  HwEncoderCatalog.find((e) => e.vendor === "tile")!;

/** Catalog lookup by (vendor, codec); undefined when the combo does not exist (e.g. amf/av1). */
export function getHwEncoderEntry(vendor: string, codec: string): HwEncoderEntry | undefined {
  const v = normalizeVendorLoose(vendor);
  const c = normalizeCodecLoose(codec);
  if (!v || !c) return undefined;
  return HwEncoderCatalog.find((e) => e.vendor === v && e.codec === c);
}

/** Catalog lookup by exact ffmpeg encoder name (`h264_nvenc`, `libx265`, …). */
export function getHwEncoderEntryByFfmpegName(name: string): HwEncoderEntry | undefined {
  return HwEncoderCatalog.find((e) => e.ffmpegEncoder === name);
}

// ---------------------------------------------------------------------------
// Name normalization
// ---------------------------------------------------------------------------

const VENDOR_ALIASES: Readonly<Record<string, HwVendor>> = {
  nvidia: "nvenc",
  nv: "nvenc",
  intel: "qsv",
  quicksync: "qsv",
  quick_sync: "qsv",
  amd: "amf",
  apple: "videotoolbox",
  vt: "videotoolbox",
  video_toolbox: "videotoolbox",
  x264: "software",
  x265: "software",
  svtav1: "software",
  sw: "software",
};

const VENDOR_SET: ReadonlySet<string> = new Set([
  "nvenc", "vaapi", "qsv", "amf", "videotoolbox", "software", "tile",
] as const);

function normalizeVendorLoose(raw: unknown): HwVendor | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (VENDOR_SET.has(s)) return s as HwVendor;
  return VENDOR_ALIASES[s] ?? null;
}

function normalizeCodecLoose(raw: unknown): HwCodec | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase().replace(".", "");
  switch (s) {
    case "h264": case "avc": case "h264avc": return "h264";
    case "h265": case "hevc": return "h265";
    case "av1": case "av-1": return "av1";
    case "tile": case "tile-diff": case "tilediff": return "tile";
    default: return null;
  }
}

function normalizeVendor(raw: unknown): HwVendor {
  const v = normalizeVendorLoose(raw);
  if (!v) throw new Error(`unknown HW encoder vendor "${String(raw)}" (expected nvenc|vaapi|qsv|amf|videotoolbox|software|tile)`);
  return v;
}

function normalizeCodec(raw: unknown): HwCodec {
  const c = normalizeCodecLoose(raw);
  if (!c) throw new Error(`unknown pipeline codec "${String(raw)}" (expected h264|h265|av1|tile)`);
  return c;
}

/** Parse an ffmpeg encoder name into (vendor, codec); null when unrecognized. */
export function parseFfmpegEncoderName(name: string): { vendor: HwVendor; codec: HwCodec } | null {
  const hit = getHwEncoderEntryByFfmpegName(name);
  if (hit) return { vendor: hit.vendor, codec: hit.codec };
  const suffixes: Array<[string, HwVendor]> = [
    ["_nvenc", "nvenc"], ["_vaapi", "vaapi"], ["_qsv", "qsv"],
    ["_amf", "amf"], ["_videotoolbox", "videotoolbox"],
  ];
  for (const [suffix, vendor] of suffixes) {
    if (name.endsWith(suffix)) {
      const prefix = name.slice(0, -suffix.length);
      const codec = normalizeCodecLoose(prefix);
      if (codec && codec !== "tile") return { vendor, codec };
    }
  }
  if (name === "libx264") return { vendor: "software", codec: "h264" };
  if (name === "libx265") return { vendor: "software", codec: "h265" };
  if (name === "libsvtav1") return { vendor: "software", codec: "av1" };
  return null;
}

/** Default vendor when none is specified: the platform's usual HW path. */
export function defaultVendorForPlatform(platform: string = process.platform): HwVendor {
  switch (platform) {
    case "darwin": return "videotoolbox";
    case "win32": return "nvenc";
    default: return "vaapi";
  }
}

/** ffmpeg encoder name for a (vendor, codec) pair; throws when the combo is not in the catalog. */
export function ffmpegEncoderFor(vendor: string, codec: string): string {
  const e = getHwEncoderEntry(vendor, codec);
  if (!e || !e.ffmpegEncoder) {
    throw new Error(`no ffmpeg HW encoder for vendor=${vendor} codec=${codec} in HwEncoderCatalog`);
  }
  return e.ffmpegEncoder;
}

/** YRM1 FrameType carrying one access unit / temporal unit / tile payload of `codec`. */
export function frameTypeForHwCodec(codec: HwCodec): number {
  switch (codec) {
    case "av1": return FrameType.VIDEO_AV1;
    case "h265": return FrameType.VIDEO_H265;
    case "h264": return FrameType.VIDEO_H264;
    case "tile": return FrameType.VIDEO_TILE_DIFF;
  }
}

export const FRAME_TYPE_BY_HW_CODEC: Readonly<Record<HwCodec, number>> = {
  h264: FrameType.VIDEO_H264,
  h265: FrameType.VIDEO_H265,
  av1: FrameType.VIDEO_AV1,
  tile: FrameType.VIDEO_TILE_DIFF,
};

// ---------------------------------------------------------------------------
// Pixel formats & config resolution
// ---------------------------------------------------------------------------

/**
 * Surface pixel format for a (chroma, bit-depth) ask.
 * HW surfaces: 420/8 → nv12, 420/10 → p010le, 444/8 → yuv444p, 444/10 → yuv444p10le.
 * Software encoders take their planar equivalents (libsvtav1 additionally
 * only lists 420 formats; asking it for 444 yields yuv444p and the probe
 * will honestly reject that combo).
 */
export function pixFmtForHwEncoder(chroma: HwChroma, bitDepth: HwBitDepth, vendor?: string): string {
  const v = vendor ? normalizeVendorLoose(vendor) : null;
  if (v === "software") {
    if (chroma === 444) return bitDepth === 10 ? "yuv444p10le" : "yuv444p";
    return bitDepth === 10 ? "yuv420p10le" : "yuv420p";
  }
  if (chroma === 444) return bitDepth === 10 ? "yuv444p10le" : "yuv444p";
  return bitDepth === 10 ? "p010le" : "nv12";
}

export interface HwEncoderConfig {
  vendor?: string;
  encoderVendor?: string;
  codec?: string;
  /** ffmpeg encoder name override, e.g. "h264_nvenc" / "libx265" (vendor+codec are derived from it). */
  encoder?: string;
  ffmpegEncoder?: string | null;
  width?: number;
  height?: number;
  fps?: number;
  bitrateKbps?: number;
  /** VBV buffer in kbps; defaults to bitrateKbps (1 s VBV at target rate). */
  vbvKbps?: number;
  /** Explicit GOP in frames; defaults to fps * keyframeIntervalSec (GOP=fps at 1 s). */
  gop?: number;
  keyframeIntervalSec?: number;
  chroma?: number | string;
  bitDepth?: number;
  zeroLatency?: boolean;
  hdr?: boolean;
  transfer?: string;
  colorPrimaries?: string;
  primaries?: string;
  maxCll?: number;
  maxFall?: number;
  maxCLL?: number;
  maxFALL?: number;
  hdrConfig?: Partial<MediaHdrConfigMsg>;
  input?: "rawvideo" | "lavfi" | string;
  inputPixFmt?: string;
  frames?: number;
  vaapiDevice?: string;
  output?: string;
}

export interface ResolvedHwEncoderConfig {
  vendor: HwVendor;
  encoderVendor: HwVendor;
  codec: HwCodec;
  ffmpegEncoder: string | null;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  vbvKbps: number;
  gop: number;
  keyframeIntervalSec: number;
  chroma: HwChroma;
  bitDepth: HwBitDepth;
  zeroLatency: boolean;
  pixFmt: string;
  hdrEnabled: boolean;
  transfer: V9HdrTransfer;
  colorPrimaries: V9ColorPrimaries;
  maxCll: number | undefined;
  maxFall: number | undefined;
  input: string;
  inputPixFmt: string;
  frames: number | undefined;
  vaapiDevice: string;
  output: string;
  outputFormat: string | null;
}

function positiveInt(v: number | undefined, fallback: number, what: string): number {
  if (v === undefined) return fallback;
  if (!Number.isFinite(v) || v <= 0) throw new RangeError(`${what} must be a positive finite number, got ${v}`);
  return Math.round(v);
}

function parseChroma(raw: number | string | undefined): HwChroma {
  if (raw === undefined) return 420;
  if (raw === 420 || raw === 444) return raw;
  const s = String(raw).replace(/[^0-9]/g, "");
  if (s === "420" || s === "42") return 420;
  if (s === "444" || s === "44") return 444;
  throw new Error(`unsupported chroma "${String(raw)}" (expected 420 or 444)`);
}

function parseBitDepth(raw: number | undefined): HwBitDepth {
  if (raw === undefined) return 8;
  if (raw === 8 || raw === 10) return raw;
  throw new Error(`unsupported bitDepth ${raw} (expected 8 or 10)`);
}

function parseTransfer(raw: string | undefined): V9HdrTransfer {
  if (raw === undefined) return "sdr";
  const s = raw.toLowerCase();
  if (s === "pq_hdr10" || s === "pq" || s === "hdr10" || s === "smpte2084" || s === "st2084") return "pq_hdr10";
  if (s === "hlg" || s === "arib-std-b67") return "hlg";
  if (s === "sdr") return "sdr";
  throw new Error(`unsupported HDR transfer "${raw}" (expected sdr|pq_hdr10|hlg)`);
}

function parsePrimaries(raw: string | undefined): V9ColorPrimaries {
  if (raw === undefined) return "bt709";
  const s = raw.toLowerCase();
  if (s === "bt2020" || s === "bt-2020" || s === "2020") return "bt2020";
  if (s === "bt709" || s === "bt-709" || s === "709") return "bt709";
  throw new Error(`unsupported color primaries "${raw}" (expected bt709|bt2020)`);
}

/** Normalize any HwEncoderConfig (or pipeline-switch-shaped object) into a fully-resolved config. */
export function resolveHwConfig(config: HwEncoderConfig = {}): ResolvedHwEncoderConfig {
  const encoderName = config.encoder ?? config.ffmpegEncoder;
  let parsed: { vendor: HwVendor; codec: HwCodec } | null = null;
  if (encoderName !== undefined && encoderName !== null) {
    parsed = parseFfmpegEncoderName(encoderName);
    if (!parsed) {
      throw new Error(`unknown ffmpeg encoder "${encoderName}" (not in HwEncoderCatalog; e.g. h264_nvenc, hevc_qsv, libx264)`);
    }
  }

  const rawVendor = config.vendor ?? config.encoderVendor;
  let vendor: HwVendor = rawVendor !== undefined
    ? normalizeVendor(rawVendor)
    : (parsed?.vendor ?? defaultVendorForPlatform());

  let codec: HwCodec;
  if (config.codec !== undefined) codec = normalizeCodec(config.codec);
  else if (parsed) codec = parsed.codec;
  else if (vendor === "tile") codec = "tile";
  else codec = "h264";

  if (codec === "tile") vendor = "tile";
  if (vendor === "tile" && codec !== "tile") {
    throw new Error(`vendor "tile" only pairs with codec "tile", got codec "${codec}"`);
  }

  const entry = getHwEncoderEntry(vendor, codec);
  if (!entry) {
    throw new Error(
      `no ${codec} encoder for vendor "${vendor}" in HwEncoderCatalog ` +
      `(amf/videotoolbox have no AV1 encode; use nvenc|vaapi|qsv|software for AV1)`,
    );
  }

  const width = positiveInt(config.width, 1280, "width");
  const height = positiveInt(config.height, 720, "height");
  const fps = positiveInt(config.fps, 30, "fps");
  const bitrateKbps = positiveInt(config.bitrateKbps, 4000, "bitrateKbps");
  const vbvKbps = positiveInt(config.vbvKbps, bitrateKbps, "vbvKbps");
  const keyframeIntervalSec = config.keyframeIntervalSec ?? 1;
  if (!Number.isFinite(keyframeIntervalSec) || keyframeIntervalSec <= 0) {
    throw new RangeError(`keyframeIntervalSec must be positive, got ${keyframeIntervalSec}`);
  }
  const gop = config.gop !== undefined
    ? positiveInt(config.gop, fps, "gop")
    : Math.max(1, Math.round(fps * keyframeIntervalSec));

  const chroma = parseChroma(config.chroma);
  const bitDepth = parseBitDepth(config.bitDepth);
  const zeroLatency = config.zeroLatency ?? true;

  // HDR: explicit fields win, then a media.hdr.config-shaped object.
  const hc = config.hdrConfig;
  const transfer: V9HdrTransfer = parseTransfer(config.transfer ?? hc?.transfer);
  const colorPrimaries: V9ColorPrimaries = parsePrimaries(
    config.colorPrimaries ?? config.primaries ?? hc?.colorPrimaries,
  );
  const hdrEnabled =
    config.hdr ?? hc?.enabled ?? (transfer !== "sdr");
  const maxCllRaw = config.maxCll ?? config.maxCLL ?? hc?.maxCll;
  const maxFallRaw = config.maxFall ?? config.maxFALL ?? hc?.maxFall;
  const isPq = hdrEnabled && transfer === "pq_hdr10";
  const maxCll = isPq ? (maxCllRaw ?? 1000) : maxCllRaw;
  const maxFall = isPq ? (maxFallRaw ?? 400) : maxFallRaw;

  const pixFmt = codec === "tile" ? "rgba" : pixFmtForHwEncoder(chroma, bitDepth, vendor);
  const outputFormat = codec === "h264" ? "h264" : codec === "h265" ? "hevc" : codec === "av1" ? "ivf" : null;

  const input = config.input ?? "rawvideo";
  if (input !== "rawvideo" && input !== "lavfi") {
    throw new Error(`unsupported ffmpeg input "${input}" (expected rawvideo|lavfi)`);
  }

  return {
    vendor,
    encoderVendor: vendor,
    codec,
    ffmpegEncoder: entry.ffmpegEncoder,
    width,
    height,
    fps,
    bitrateKbps,
    vbvKbps,
    gop,
    keyframeIntervalSec,
    chroma,
    bitDepth,
    zeroLatency,
    pixFmt,
    hdrEnabled,
    transfer,
    colorPrimaries: hdrEnabled && transfer !== "sdr" && config.colorPrimaries === undefined && config.primaries === undefined && hc?.colorPrimaries === undefined
      ? "bt2020"
      : colorPrimaries,
    maxCll,
    maxFall,
    input,
    inputPixFmt: config.inputPixFmt ?? "rgba",
    frames: config.frames !== undefined ? positiveInt(config.frames, 1, "frames") : undefined,
    vaapiDevice: config.vaapiDevice ?? "/dev/dri/renderD128",
    output: config.output ?? "pipe:1",
    outputFormat,
  };
}

// ---------------------------------------------------------------------------
// buildFfmpegArgs — exact ultra-low-latency argv per vendor x codec
// ---------------------------------------------------------------------------

const MASTERING_DISPLAY_GAMUT = "G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)";

function masteringDisplayString(maxCll: number): string {
  // L(min,max) in 0.0001 cd/m^2 units: 50 = 0.005 nits, maxCll nits in units.
  return `${MASTERING_DISPLAY_GAMUT}L(50,${Math.round(maxCll * 10000)})`;
}

/**
 * Generate the exact ffmpeg argv for an ultra-low-latency encode.
 *
 * Common shape (per vendor/private options appended by the vendor block):
 *   ffmpeg -hide_banner -loglevel error
 *     (-vaapi_device <dev> for vaapi)
 *     -f rawvideo -pix_fmt rgba -s WxH -r fps -i pipe:0     (or lavfi testsrc2)
 *     (-vf format=<pix>,hwupload for vaapi)
 *     -an -c:v <encoder> <vendor opts>
 *     -b:v <kbps>k -maxrate <kbps>k -bufsize <vbv>k -bf 0 -g <gop>
 *     -keyint_min <gop> -sc_threshold 0
 *     -pix_fmt <surface fmt> (not vaapi — the hwupload filter owns it)
 *     -color_primaries/-color_trc/-colorspace/-color_range (+ HDR10 SEI flags)
 *     (-frames:v N) -f <h264|hevc|ivf> pipe:1
 *
 * Throws for the tile rung (no ffmpeg encoder exists) and for catalog-absent
 * combos such as av1/amf.
 */
export function buildFfmpegArgs(config: HwEncoderConfig = {}): string[] {
  const r = resolveHwConfig(config);
  if (!r.ffmpegEncoder || r.codec === "tile") {
    throw new Error("tile pipeline has no ffmpeg encoder (use VIDEO_TILE_DIFF tile-diff frames)");
  }
  const enc = r.ffmpegEncoder;
  const args: string[] = ["-hide_banner", "-loglevel", "error"];

  if (r.vendor === "vaapi") args.push("-vaapi_device", r.vaapiDevice);

  // ---- input ----
  if (r.input === "lavfi") {
    args.push("-f", "lavfi", "-i", `testsrc2=size=${r.width}x${r.height}:rate=${r.fps}`);
  } else {
    args.push("-f", "rawvideo", "-pix_fmt", r.inputPixFmt, "-s", `${r.width}x${r.height}`, "-r", String(r.fps), "-i", "pipe:0");
  }
  if (r.vendor === "vaapi") args.push("-vf", `format=${r.pixFmt},hwupload`);

  args.push("-an", "-c:v", enc);

  // ---- per-vendor ultra-low-latency block ----
  const rl = r.zeroLatency;
  switch (r.vendor) {
    case "nvenc":
      // P1 (fastest) + ull tune + CBR: UU NVENC preset/RC surface, zero lookahead path.
      args.push("-preset", rl ? "p1" : "p3", "-tune", rl ? "ull" : "ll", "-rc", "cbr");
      break;
    case "vaapi":
      args.push("-rc_mode", "CBR", "-async_depth", "1");
      if (r.codec === "h265") args.push("-sei", "hdr"); // mastering-display/CLL SEI (HEVC VAAPI)
      break;
    case "qsv":
      args.push("-preset", "veryfast", "-async_depth", "1");
      // LowPower is off first-try for HEVC (UU retries with it disabled on rejection).
      if (r.codec === "h265") args.push("-low_power", "0");
      break;
    case "amf":
      args.push("-quality", "speed", "-usage", rl ? "ultralowlatency" : "transcoding", "-rc", "cbr");
      break;
    case "videotoolbox":
      if (rl) args.push("-realtime", "1");
      break;
    case "software":
      if (enc === "libx264") {
        args.push("-preset", rl ? "ultrafast" : "medium");
        if (rl) args.push("-tune", "zerolatency");
      } else if (enc === "libx265") {
        args.push("-preset", rl ? "ultrafast" : "medium");
        if (rl) args.push("-tune", "zerolatency");
        const params: string[] = ["scenecut=0", "repeat-headers=1"];
        if (rl) params.push("bframes=0");
        if (r.hdrEnabled && r.transfer === "pq_hdr10") {
          params.push(`master-display=${masteringDisplayString(r.maxCll ?? 1000)}`);
          params.push(`max-cll=${r.maxCll ?? 1000}`);
          params.push(`max-fall=${r.maxFall ?? 400}`);
        }
        args.push("-x265-params", params.join(":"));
      } else if (enc === "libsvtav1") {
        // SVT-AV1 rejects CBR/-maxrate in random-access mode (verified on
        // ffmpeg 7.x): capped VBR via -b:v + VBV bufsize, no lookahead stack.
        args.push("-preset", rl ? "10" : "6");
        args.push("-svtav1-params", `intra-period=${r.gop}:hierarchical-levels=0`);
      }
      break;
  }

  // ---- rate control / GOP / zero B-frames ----
  args.push("-b:v", `${r.bitrateKbps}k`);
  // libsvtav1: -maxrate would force the rejected CBR mode; bufsize still bounds VBV.
  if (enc !== "libsvtav1") args.push("-maxrate", `${r.bitrateKbps}k`);
  args.push("-bufsize", `${r.vbvKbps}k`);
  const bf = !rl && r.vendor === "software" ? 2 : 0;
  args.push("-bf", String(bf));
  args.push("-g", String(r.gop), "-keyint_min", String(r.gop), "-sc_threshold", "0");

  // ---- surface pixel format (vaapi format is owned by the hwupload filter) ----
  if (r.vendor !== "vaapi") args.push("-pix_fmt", r.pixFmt);

  // ---- color / HDR tagging ----
  const trc = r.transfer === "pq_hdr10" ? "smpte2084" : r.transfer === "hlg" ? "arib-std-b67" : "bt709";
  const colorspace = r.colorPrimaries === "bt2020" ? "bt2020nc" : "bt709";
  args.push(
    "-color_primaries", r.colorPrimaries,
    "-color_trc", trc,
    "-colorspace", colorspace,
    "-color_range", "tv",
  );
  // HDR10 SEI for non-x265 HEVC encoders rides in the emitted color metadata
  // (VUI / mastering-display SEI written by the driver encoder from the
  // codec-context color fields above); libx265 carries it via x265-params
  // and VAAPI HEVC via `-sei hdr` (both emitted in the vendor block).

  if (r.frames !== undefined) args.push("-frames:v", String(r.frames));
  args.push("-f", r.outputFormat!, r.output);
  return args;
}

// ---------------------------------------------------------------------------
// probeHwEncoders — real 1-frame synthetic verification
// ---------------------------------------------------------------------------

export interface HwProbeRunResult {
  status?: number | null;
  stdout?: Uint8Array | string;
  stderr?: string;
  error?: string;
}

/**
 * Injected probe runner (tests / alternative ffmpeg locations).
 * Receives the full ffmpeg argv; resolves to {status, stdout} or a boolean.
 */
export type HwProbeRunner = (args: string[]) => HwProbeRunResult | boolean | Promise<HwProbeRunResult | boolean>;

export interface HwProbeOptions {
  roomId?: string;
  vendors?: string[];
  platform?: string;
  width?: number;
  height?: number;
  fps?: number;
  bitrateKbps?: number;
  timeoutMs?: number;
  ffmpegPath?: string;
  /** Include the always-available tile rung in the report (default true). */
  includeTile?: boolean;
  checkedAt?: number;
}

type RunnerFn = (args: string[]) => Promise<{ ok: boolean; bytes: number; stderr: string }>;

function byteLengthOf(v: Uint8Array | string | undefined): number {
  if (v === undefined) return 0;
  return typeof v === "string" ? Buffer.byteLength(v) : v.byteLength;
}

function defaultProbeRunner(ffmpegPath: string, timeoutMs: number): RunnerFn {
  return async (args) => {
    try {
      const r = spawnSync(ffmpegPath, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
      const stdout = (r.stdout as Buffer | null) ?? Buffer.alloc(0);
      const stderr = r.stderr ? String(r.stderr) : "";
      if (r.error) return { ok: false, bytes: 0, stderr: String(r.error.message ?? r.error) };
      return { ok: r.status === 0 && stdout.length > 8, bytes: stdout.length, stderr };
    } catch (e) {
      return { ok: false, bytes: 0, stderr: e instanceof Error ? e.message : String(e) };
    }
  };
}

function normalizeProbeArgs(
  a?: HwProbeRunner | HwProbeOptions | string | { run: HwProbeRunner },
  b?: HwProbeRunner | HwProbeOptions | string,
): { runner: HwProbeRunner | undefined; opts: HwProbeOptions } {
  let runner: HwProbeRunner | undefined;
  let opts: HwProbeOptions = {};
  const absorb = (x: unknown): void => {
    if (typeof x === "function") runner = x as HwProbeRunner;
    else if (typeof x === "string") opts = { ...opts, roomId: x };
    else if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      if (typeof o.run === "function") runner = o.run as HwProbeRunner;
      else opts = { ...opts, ...(x as HwProbeOptions) };
    }
  };
  absorb(a);
  absorb(b);
  return { runner, opts };
}

/** (chroma, bit-depth) probe combos for a catalog entry, primary 420/8 first. */
function probeCombosFor(e: HwEncoderEntry): Array<{ chroma: HwChroma; bitDepth: HwBitDepth }> {
  const combos: Array<{ chroma: HwChroma; bitDepth: HwBitDepth }> = [];
  for (const chroma of e.chromas) {
    for (const bitDepth of e.bitDepths) combos.push({ chroma, bitDepth });
  }
  combos.sort((x, y) => (x.chroma === 420 && x.bitDepth === 8 ? -1 : y.chroma === 420 && y.bitDepth === 8 ? 1 : 0));
  return combos;
}

/**
 * Probe every catalog encoder with a real synthetic 1-frame ffmpeg encode
 * (lavfi `testsrc2`, `-frames:v 1`, captured encoded bytes on stdout).
 * Only combos that actually produced >8 bytes with exit status 0 are
 * advertised; an entry is listed only when its (420, 8) combo passed, and
 * its `pixelFormats` is exactly the probe-passed subset. The tile rung is
 * appended unverified-by-ffmpeg (it needs none) unless filtered out.
 *
 * The returned report is validated with `isMediaHwReportMsg` before
 * being handed back — an invalid report throws instead of escaping.
 */
export async function probeHwEncoders(
  runnerOrOpts?: HwProbeRunner | HwProbeOptions | string | { run: HwProbeRunner },
  maybeOpts?: HwProbeRunner | HwProbeOptions | string,
): Promise<MediaHwReportMsg> {
  const { runner, opts } = normalizeProbeArgs(runnerOrOpts, maybeOpts);
  const timeoutMs = opts.timeoutMs ?? 8000;
  const ffmpegPath = opts.ffmpegPath ?? "ffmpeg";
  const run: RunnerFn = runner
    ? async (args) => {
        try {
          const res = await runner(args);
          if (typeof res === "boolean") return { ok: res, bytes: res ? 64 : 0, stderr: "" };
          const bytes = byteLengthOf(res.stdout);
          const status = res.status ?? (bytes > 8 ? 0 : 1);
          return { ok: status === 0 && bytes > 8, bytes, stderr: res.stderr ?? res.error ?? "" };
        } catch (e) {
          return { ok: false, bytes: 0, stderr: e instanceof Error ? e.message : String(e) };
        }
      }
    : defaultProbeRunner(ffmpegPath, timeoutMs);

  const width = opts.width ?? 256;
  const height = opts.height ?? 144;
  const fps = opts.fps ?? 30;
  const bitrateKbps = opts.bitrateKbps ?? 1000;

  let vendorFilter: Set<string> | null = null;
  if (opts.vendors && opts.vendors.length > 0) {
    vendorFilter = new Set(opts.vendors.map((v) => {
      const n = normalizeVendorLoose(v);
      return n ?? v.toLowerCase();
    }));
  }

  const encoders: MediaHwCodecEntry[] = [];
  for (const e of HwEncoderCatalog) {
    if (e.vendor === "tile" || !e.ffmpegEncoder) continue;
    if (vendorFilter && !vendorFilter.has(e.vendor)) continue;

    const verifiedFormats: string[] = [];
    let primaryPassed = false;
    for (const combo of probeCombosFor(e)) {
      const args = buildFfmpegArgs({
        vendor: e.vendor,
        codec: e.codec,
        width,
        height,
        fps,
        bitrateKbps,
        chroma: combo.chroma,
        bitDepth: combo.bitDepth,
        input: "lavfi",
        frames: 1,
      });
      const res = await run(args);
      if (res.ok) {
        verifiedFormats.push(pixFmtForHwEncoder(combo.chroma, combo.bitDepth, e.vendor));
        if (combo.chroma === 420 && combo.bitDepth === 8) primaryPassed = true;
      }
    }
    if (!primaryPassed || verifiedFormats.length === 0) continue; // never falsely advertise
    encoders.push({
      vendor: e.vendor,
      codec: e.codec,
      pixelFormats: [...new Set(verifiedFormats)],
      maxWidth: e.maxWidth,
      maxHeight: e.maxHeight,
      maxFps: e.maxFps,
      hwAccelerated: e.hwAccelerated,
      verified: true,
    });
  }

  const includeTile = opts.includeTile ?? true;
  const tileWanted = !vendorFilter || vendorFilter.has("tile");
  if (includeTile && tileWanted) {
    encoders.push({
      vendor: TILE_ENCODER_ENTRY.vendor,
      codec: TILE_ENCODER_ENTRY.codec,
      pixelFormats: [...TILE_ENCODER_ENTRY.pixelFormats],
      maxWidth: TILE_ENCODER_ENTRY.maxWidth,
      maxHeight: TILE_ENCODER_ENTRY.maxHeight,
      maxFps: TILE_ENCODER_ENTRY.maxFps,
      hwAccelerated: false,
      verified: true,
    });
  }

  const report: MediaHwReportMsg = {
    v: 1,
    type: "media.hw.report",
    roomId: opts.roomId ?? "default",
    platform: opts.platform ?? process.platform,
    encoders,
    // Decoder probing is a separate surface (decode-side); this probe never
    // advertises a decoder it did not actually decode with.
    decoders: [],
    checkedAt: opts.checkedAt ?? Date.now(),
  };
  if (!isMediaHwReportMsg(report)) {
    throw new Error("probeHwEncoders produced a media.hw.report that fails isMediaHwReportMsg — refusing to emit it");
  }
  return report;
}

// ---------------------------------------------------------------------------
// Synthetic Annex-B / OBU fallback payloads (deterministic, wire-shaped)
// ---------------------------------------------------------------------------

const ANNEXB_START = Buffer.from([0x00, 0x00, 0x00, 0x01]);

/** RBSP emulation-prevention pass (same discipline as h264.ts fallback). */
function rbsp(nal: Uint8Array): Buffer {
  const out: number[] = [];
  let zeros = 0;
  for (const b of nal) {
    if (zeros >= 2 && b <= 3) out.push(0x03);
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

/** Half-resolution luma plane derived from an RGBA frame (frame-dependent). */
function lumaHalfRes(rgba: Uint8Array, width: number, height: number): Buffer {
  const sw = Math.max(1, width >> 1);
  const sh = Math.max(1, height >> 1);
  const luma = Buffer.alloc(sw * sh);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const i = (y * 2 * width + x * 2) * 4;
      const r = rgba[i] ?? 0;
      const g = rgba[i + 1] ?? 0;
      const b = rgba[i + 2] ?? 0;
      luma[y * sw + x] = (r * 77 + g * 150 + b * 29) >> 8;
    }
  }
  return luma;
}

function slicePayload(rgba: Uint8Array, width: number, height: number, frameIndex: number): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt16BE((width >> 1) & 0xffff, 0);
  header.writeUInt16BE((height >> 1) & 0xffff, 2);
  header.writeUInt32BE(frameIndex >>> 0, 4);
  return Buffer.concat([header, lumaHalfRes(rgba, width, height)]);
}

function syntheticH264(rgba: Uint8Array, w: number, h: number, idx: number, keyframe: boolean): Buffer {
  if (keyframe) return buildAnnexBU(rgba, w, h, idx); // SPS+PPS+IDR, shared with h264.ts
  const slice = Buffer.from([0x41, ...slicePayload(rgba, w, h, idx)]); // NAL type 1 (non-IDR)
  return Buffer.concat([ANNEXB_START, rbsp(slice)]);
}

function syntheticH265(rgba: Uint8Array, w: number, h: number, idx: number, keyframe: boolean): Buffer {
  const payload = slicePayload(rgba, w, h, idx);
  if (!keyframe) {
    const trail = Buffer.concat([Buffer.from([0x02, 0x01]), payload]); // TRAIL_R (type 1)
    return Buffer.concat([ANNEXB_START, rbsp(trail)]);
  }
  const vps = Buffer.from([0x40, 0x01, 0x0c, 0x01, 0xff, 0xff, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x5d, 0x95, 0x98, 0x09]);
  const sps = Buffer.concat([Buffer.from([0x42, 0x01]), Buffer.alloc(10), Buffer.from([(w >> 8) & 0xff, w & 0xff, (h >> 8) & 0xff, h & 0xff])]);
  const pps = Buffer.from([0x44, 0x01, 0xc0, 0x00, 0x00, 0x00, 0x00]);
  const idr = Buffer.concat([Buffer.from([0x26, 0x01]), payload]); // IDR_W_RADL (type 19)
  return Buffer.concat([
    ANNEXB_START, rbsp(vps),
    ANNEXB_START, rbsp(sps),
    ANNEXB_START, rbsp(pps),
    ANNEXB_START, rbsp(idr),
  ]);
}

function leb128(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    out.push(byte);
  } while (v > 0);
  return out;
}

function obu(type: number, payload: Buffer): Buffer {
  // forbidden=0, type(4 bits), extension=0, has_size=1, reserved=0
  const header = ((type & 0x0f) << 3) | 0x02;
  return Buffer.from([header, ...leb128(payload.length), ...payload]);
}

function syntheticAv1(rgba: Uint8Array, w: number, h: number, idx: number, keyframe: boolean): Buffer {
  const frameObu = obu(3, Buffer.concat([
    Buffer.from([keyframe ? 1 : 0, (w >> 8) & 0xff, w & 0xff, (h >> 8) & 0xff, h & 0xff]),
    slicePayload(rgba, w, h, idx),
  ]));
  if (!keyframe) return frameObu;
  const seqObu = obu(1, Buffer.from([0x00, ((Math.max(1, Math.log2(w)) & 0x0f) << 4) | 0x08, 0x1c, 0x02]));
  return Buffer.concat([seqObu, frameObu]);
}

/** Deterministic synthetic access unit / temporal unit for a codec (tile excluded — use encodeTileDiff). */
export function buildSyntheticAccessUnit(
  codec: HwCodec,
  rgba: Uint8Array,
  width: number,
  height: number,
  frameIndex: number,
  keyframe: boolean,
): Buffer {
  switch (codec) {
    case "h264": return syntheticH264(rgba, width, height, frameIndex, keyframe);
    case "h265": return syntheticH265(rgba, width, height, frameIndex, keyframe);
    case "av1": return syntheticAv1(rgba, width, height, frameIndex, keyframe);
    case "tile": throw new Error("tile codec has no Annex-B/OBU access unit (use encodeTileDiff)");
  }
}

// ---------------------------------------------------------------------------
// One-shot real ffmpeg encode (synchronous; used by probe-style paths/tests)
// ---------------------------------------------------------------------------

export interface FfmpegEncodeOnceResult {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

/** Run one synchronous ffmpeg encode of a single RGBA frame with explicit argv. */
export function encodeFrameOnceWithFfmpeg(
  args: string[],
  rgba: Uint8Array,
  opts?: { ffmpegPath?: string; timeoutMs?: number },
): FfmpegEncodeOnceResult {
  const r = spawnSync(opts?.ffmpegPath ?? "ffmpeg", args, {
    input: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength),
    timeout: opts?.timeoutMs ?? 15000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: r.status,
    stdout: (r.stdout as Buffer | null) ?? Buffer.alloc(0),
    stderr: r.stderr ? String(r.stderr) : "",
  };
}

// ---------------------------------------------------------------------------
// MultiCodecHwPipeline — stateful live pipeline with hot switching
// ---------------------------------------------------------------------------

export interface HdrPipelineState {
  enabled: boolean;
  transfer: V9HdrTransfer;
  colorPrimaries: V9ColorPrimaries;
  maxCll: number | undefined;
  maxFall: number | undefined;
  tonemapFallback: boolean;
}

export type EncodedFrameSource = "ffmpeg" | "injected" | "synthetic" | "tile";

export interface EncodedHwFrame {
  /** Complete YRM1 wire frame (32-byte header + payload). */
  wire: Buffer;
  /** Access-unit / temporal-unit / tile payload bytes. */
  payload: Buffer;
  type: number;
  codec: HwCodec;
  vendor: HwVendor;
  ffmpegEncoder: string | null;
  pixFmt: string;
  seq: number;
  timestampMs: number;
  keyframe: boolean;
  /** Measured encode time for this frame (performance.now delta, ms). */
  encodeMs: number;
  width: number;
  height: number;
  bitrateKbps: number;
  source: EncodedFrameSource;
}

export interface HwEncodeRequest {
  args: string[];
  rgba: Uint8Array;
  width: number;
  height: number;
  keyframe: boolean;
  config: ResolvedHwEncoderConfig;
}

export interface MultiCodecHwPipelineOptions {
  roomId?: string;
  codec?: string;
  vendor?: string;
  encoderVendor?: string;
  encoder?: string;
  chroma?: number | string;
  bitDepth?: number;
  fps?: number;
  bitrateKbps?: number;
  vbvKbps?: number;
  keyframeIntervalSec?: number;
  zeroLatency?: boolean;
  width?: number;
  height?: number;
  hdr?: Partial<MediaHdrConfigMsg>;
  onFrame?: (frame: EncodedHwFrame) => void;
  /** Injected real encoder hook; returning null/undefined falls back to synthetic. */
  encodeFn?: (req: HwEncodeRequest) => Uint8Array | null | undefined;
  /** Synchronous one-shot real ffmpeg per frame (probe/test path; live deployments inject encodeFn). */
  useFfmpegSync?: boolean;
  ffmpegPath?: string;
  /** Monotonic clock for encodeMs measurement (injectable for deterministic tests). */
  now?: () => number;
  initial?: MediaPipelineSwitchMsg;
}

interface PipelineState extends HwEncoderConfig {
  hdrState: HdrPipelineState;
}

export class MultiCodecHwPipeline {
  readonly roomId: string;
  private state: PipelineState;
  private seq = 0;
  private frameIndex = 0;
  private sinceKeyframe = 0;
  private pendingKeyframe = true;
  private prevRgba: Buffer | null = null;
  private prevWidth = 0;
  private prevHeight = 0;
  private readonly onFrame: ((f: EncodedHwFrame) => void) | null;
  private readonly encodeFn: MultiCodecHwPipelineOptions["encodeFn"];
  private readonly useFfmpegSync: boolean;
  private readonly ffmpegPath: string;
  private readonly nowFn: () => number;
  private frames = 0;
  private keyframes = 0;
  private lastEncodeMs = 0;
  /** Why the last frame degraded to synthetic (null when the real path succeeded). */
  lastFallbackReason: string | null = null;

  constructor(opts: MultiCodecHwPipelineOptions = {}) {
    this.roomId = opts.roomId ?? opts.initial?.roomId ?? "default";
    this.onFrame = opts.onFrame ?? null;
    this.encodeFn = opts.encodeFn;
    this.useFfmpegSync = opts.useFfmpegSync ?? false;
    this.ffmpegPath = opts.ffmpegPath ?? "ffmpeg";
    this.nowFn = opts.now ?? (() => performance.now());

    const hdrState: HdrPipelineState = {
      enabled: opts.hdr?.enabled ?? false,
      transfer: opts.hdr?.transfer ?? "sdr",
      colorPrimaries: opts.hdr?.colorPrimaries ?? "bt709",
      maxCll: opts.hdr?.maxCll,
      maxFall: opts.hdr?.maxFall,
      tonemapFallback: opts.hdr?.tonemapFallback ?? true,
    };
    this.state = {
      vendor: opts.vendor ?? opts.encoderVendor,
      encoder: opts.encoder,
      codec: opts.codec,
      chroma: opts.chroma,
      bitDepth: opts.bitDepth,
      fps: opts.fps,
      bitrateKbps: opts.bitrateKbps,
      vbvKbps: opts.vbvKbps,
      keyframeIntervalSec: opts.keyframeIntervalSec,
      zeroLatency: opts.zeroLatency,
      width: opts.width,
      height: opts.height,
      hdrState,
    };
    if (opts.initial) this.switchPipeline(opts.initial);
    if (opts.hdr) this.applyHdrConfig({ v: 1, type: "media.hdr.config", roomId: this.roomId, ...opts.hdr } as MediaHdrConfigMsg);
  }

  /** Fully-resolved current encode config (encoder name, pix fmt, GOP, …). */
  getConfig(): ResolvedHwEncoderConfig {
    const s = this.state;
    return resolveHwConfig({
      vendor: s.vendor,
      encoder: s.encoder,
      codec: s.codec,
      chroma: s.chroma,
      bitDepth: s.bitDepth,
      fps: s.fps,
      bitrateKbps: s.bitrateKbps,
      vbvKbps: s.vbvKbps,
      keyframeIntervalSec: s.keyframeIntervalSec,
      zeroLatency: s.zeroLatency,
      width: s.width,
      height: s.height,
      hdr: s.hdrState.enabled,
      transfer: s.hdrState.transfer,
      colorPrimaries: s.hdrState.colorPrimaries,
      maxCll: s.hdrState.maxCll,
      maxFall: s.hdrState.maxFall,
    });
  }

  getHdrConfig(): HdrPipelineState {
    return { ...this.state.hdrState };
  }

  /**
   * Hot-switch codec/vendor/chroma/bit-depth/bitrate/fps from a
   * `media.pipeline.switch`. Takes effect on the next frame, which is
   * forced to be a keyframe (new SPS/PPS/VPS/sequence-header).
   */
  switchPipeline(msg: MediaPipelineSwitchMsg | Partial<MediaPipelineSwitchMsg> & Record<string, unknown>): ResolvedHwEncoderConfig {
    if (!msg || typeof msg !== "object") throw new TypeError("switchPipeline expects a media.pipeline.switch object");
    const m = msg as Record<string, unknown>;
    if (m.codec !== undefined) this.state.codec = String(m.codec);
    const vendor = (m.encoderVendor ?? m.vendor) as string | undefined;
    if (vendor !== undefined) this.state.vendor = vendor;
    if (m.encoder !== undefined) this.state.encoder = String(m.encoder);
    if (m.chroma !== undefined) this.state.chroma = m.chroma as number;
    if (m.bitDepth !== undefined) this.state.bitDepth = m.bitDepth as number;
    if (m.bitrateKbps !== undefined) this.state.bitrateKbps = m.bitrateKbps as number;
    if (m.fps !== undefined) this.state.fps = m.fps as number;
    if (m.keyframeIntervalSec !== undefined) this.state.keyframeIntervalSec = m.keyframeIntervalSec as number;
    if (m.zeroLatency !== undefined) this.state.zeroLatency = m.zeroLatency as boolean;
    // Validate the new combination now (throws on catalog-absent combos).
    const resolved = this.getConfig();
    this.pendingKeyframe = true;
    this.sinceKeyframe = 0;
    this.prevRgba = null; // first tile frame after a switch is a full frame
    return resolved;
  }

  /**
   * Apply a `media.hdr.config`. Enabling PQ/HLG forces the 10-bit P010
   * path; disabling returns to 8-bit. Either way the next frame is a
   * keyframe (color config change rides in SPS/VUI + SEI).
   */
  applyHdrConfig(msg: MediaHdrConfigMsg | Partial<MediaHdrConfigMsg>): HdrPipelineState {
    const h = this.state.hdrState;
    if (msg.enabled !== undefined) h.enabled = msg.enabled;
    if (msg.transfer !== undefined) h.transfer = msg.transfer;
    if (msg.colorPrimaries !== undefined) h.colorPrimaries = msg.colorPrimaries;
    if (msg.maxCll !== undefined) h.maxCll = msg.maxCll;
    if (msg.maxFall !== undefined) h.maxFall = msg.maxFall;
    if (msg.tonemapFallback !== undefined) h.tonemapFallback = msg.tonemapFallback;
    if (h.enabled && h.transfer !== "sdr") {
      h.colorPrimaries = msg.colorPrimaries ?? (h.transfer === "pq_hdr10" ? "bt2020" : h.colorPrimaries);
      this.state.bitDepth = 10;
    } else if (!h.enabled) {
      this.state.bitDepth = 8;
    }
    this.getConfig(); // validate
    this.pendingKeyframe = true;
    this.sinceKeyframe = 0;
    return this.getHdrConfig();
  }

  /** PLI/FIR: force the next encoded frame to be an IDR/keyframe. */
  forceKeyframe(): void {
    this.pendingKeyframe = true;
  }

  /** Hot bitrate reconfigure (CBR target/max/VBV move together; no forced IDR). */
  setBitrateKbps(kbps: number): number {
    if (!Number.isFinite(kbps) || kbps <= 0) {
      throw new RangeError(`bitrateKbps must be a positive finite number, got ${kbps}`);
    }
    this.state.bitrateKbps = Math.round(kbps);
    if (this.state.vbvKbps !== undefined) this.state.vbvKbps = Math.round(kbps);
    return this.state.bitrateKbps;
  }

  /** Dispatch a v9 control message (media.pipeline.switch / media.hdr.config). Returns false for anything else. */
  handleControlMessage(msg: unknown): boolean {
    if (!msg || typeof msg !== "object") return false;
    const t = (msg as { type?: unknown }).type;
    if (t === "media.pipeline.switch") {
      this.switchPipeline(msg as MediaPipelineSwitchMsg);
      return true;
    }
    if (t === "media.hdr.config") {
      this.applyHdrConfig(msg as MediaHdrConfigMsg);
      return true;
    }
    return false;
  }

  getStats(): { frames: number; keyframes: number; lastEncodeMs: number; seq: number } {
    return { frames: this.frames, keyframes: this.keyframes, lastEncodeMs: this.lastEncodeMs, seq: this.seq };
  }

  /**
   * Encode one RGBA8888 frame into a YRP wire frame.
   * Keyframe when: first frame, `forceKeyframe()` was called, GOP expired,
   * or a pipeline/HDR switch landed since the previous frame.
   */
  encodeFrame(
    rgba: Uint8Array,
    width?: number,
    height?: number,
    timestampMs?: number,
  ): EncodedHwFrame {
    const cfg = this.getConfig();
    const w = width ?? cfg.width;
    const h = height ?? cfg.height;
    if (w <= 0 || h <= 0) throw new RangeError(`invalid frame size ${w}x${h}`);
    const expected = w * h * 4;
    if (rgba.length !== expected) {
      throw new Error(`rgba length ${rgba.length} != ${w}*${h}*4 = ${expected}`);
    }

    const isKeyframe =
      this.pendingKeyframe || this.frameIndex === 0 || this.sinceKeyframe >= cfg.gop;
    const seq = this.seq++;
    const ts = timestampMs ?? Date.now();
    const start = this.nowFn();

    let payload: Buffer;
    let source: EncodedFrameSource;

    if (cfg.codec === "tile") {
      const prev = this.prevRgba && this.prevWidth === w && this.prevHeight === h ? this.prevRgba : null;
      payload = encodeTileDiff(prev, rgba, w, h, { forceKeyframe: isKeyframe });
      source = "tile";
      this.lastFallbackReason = null;
    } else {
      payload = this.encodeCodecPayload(cfg, rgba, w, h, isKeyframe);
      source = this.lastFallbackReason === null && this.encodeFn ? "injected"
        : this.lastFallbackReason === null && this.useFfmpegSync ? "ffmpeg"
        : "synthetic";
    }

    const wire = this.wrapWireFrame(cfg, payload, seq, ts, w, h, isKeyframe);
    const encodeMs = Math.max(0, this.nowFn() - start);

    this.pendingKeyframe = false;
    // Count includes the keyframe itself, so the next keyframe lands exactly gop frames later.
    this.sinceKeyframe = isKeyframe ? 1 : this.sinceKeyframe + 1;
    this.frameIndex++;
    this.frames++;
    if (isKeyframe) this.keyframes++;
    this.lastEncodeMs = encodeMs;
    this.prevRgba = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    this.prevWidth = w;
    this.prevHeight = h;

    const frame: EncodedHwFrame = {
      wire,
      payload,
      type: frameTypeForHwCodec(cfg.codec),
      codec: cfg.codec,
      vendor: cfg.vendor,
      ffmpegEncoder: cfg.ffmpegEncoder,
      pixFmt: cfg.pixFmt,
      seq,
      timestampMs: ts,
      keyframe: isKeyframe,
      encodeMs,
      width: w,
      height: h,
      bitrateKbps: cfg.bitrateKbps,
      source,
    };
    this.onFrame?.(frame);
    return frame;
  }

  private encodeCodecPayload(
    cfg: ResolvedHwEncoderConfig,
    rgba: Uint8Array,
    w: number,
    h: number,
    keyframe: boolean,
  ): Buffer {
    // 1) Injected real encoder hook.
    if (this.encodeFn) {
      try {
        const args = cfg.codec === "tile" ? [] : buildFfmpegArgs({ ...cfg, width: w, height: h });
        const out = this.encodeFn({ args, rgba, width: w, height: h, keyframe, config: cfg });
        if (out && out.length > 0) {
          this.lastFallbackReason = null;
          return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
        }
        this.lastFallbackReason = "injected encoder returned no bytes; synthetic fallback";
      } catch (e) {
        this.lastFallbackReason = `injected encoder failed (${e instanceof Error ? e.message : String(e)}); synthetic fallback`;
      }
      return buildSyntheticAccessUnit(cfg.codec, rgba, w, h, this.frameIndex, keyframe);
    }

    // 2) Synchronous one-shot real ffmpeg.
    if (this.useFfmpegSync) {
      try {
        const args = buildFfmpegArgs({ ...cfg, width: w, height: h });
        const res = encodeFrameOnceWithFfmpeg(args, rgba, { ffmpegPath: this.ffmpegPath });
        if (res.status === 0 && res.stdout.length > 0) {
          this.lastFallbackReason = null;
          return res.stdout;
        }
        const detail = (res.stderr || "").trim().split("\n").slice(-2).join(" ").slice(0, 300);
        this.lastFallbackReason = `ffmpeg encode failed (status=${res.status}) ${detail}; synthetic fallback`;
      } catch (e) {
        this.lastFallbackReason = `ffmpeg unavailable (${e instanceof Error ? e.message : String(e)}); synthetic fallback`;
      }
      return buildSyntheticAccessUnit(cfg.codec, rgba, w, h, this.frameIndex, keyframe);
    }

    // 3) Deterministic synthetic Annex-B/OBU fallback.
    this.lastFallbackReason = "synthetic fallback (no live ffmpeg encoder attached)";
    return buildSyntheticAccessUnit(cfg.codec, rgba, w, h, this.frameIndex, keyframe);
  }

  private wrapWireFrame(
    cfg: ResolvedHwEncoderConfig,
    payload: Buffer,
    seq: number,
    timestampMs: number,
    w: number,
    h: number,
    keyframe: boolean,
  ): Buffer {
    const base = {
      seq,
      timestampMs,
      roomId: this.roomId,
      width: w,
      height: h,
      keyframe,
      lowLatency: cfg.zeroLatency,
    };
    switch (cfg.codec) {
      case "h264": return encodeH264Frame({ ...base, nalUnit: payload });
      case "h265": return encodeH265Frame({ ...base, nalUnit: payload });
      case "av1": return encodeAv1Frame({ ...base, obu: payload });
      case "tile": return encodeMediaFrame({ ...base, type: FrameType.VIDEO_TILE_DIFF, payload });
    }
  }
}
