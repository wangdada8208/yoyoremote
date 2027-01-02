/**
 * YoYoRemote v10 — Real Persistent Multi-Codec Live Video Streaming Pipeline.
 *
 * Spawns ONE persistent `ffmpeg` child per codec generation:
 *
 *   ffmpeg -f rawvideo -pix_fmt rgba -s WxH -r FPS -i pipe:0
 *     -an -c:v <encoder> <zerolatency opts> -f h264|hevc|ivf pipe:1
 *
 * and continuously drains its stdout into clean, WebCodecs-ready access
 * units:
 *
 *   - H.264  (`libx264`, Annex-B): SPS(7)+PPS(8)+SEI+IDR(5) bundled into
 *     ONE keyframe AU; `slices=1` keeps one slice NAL per picture so an AU
 *     boundary is unambiguous (an IDR AU ends at the next slice NAL).
 *   - H.265  (`libx265`, Annex-B): VPS(32)+SPS(33)+PPS(34)+SEI+IDR(20)
 *     bundled into ONE keyframe AU.
 *   - AV1    (`libsvtav1`, IVF): the 32-byte IVF header is consumed once,
 *     each 12-byte frame header yields one temporal unit; keyframe AUs
 *     carry the Sequence Header OBU (type 1).
 *
 * Hardware vendor selection (`opts.vendor`: nvenc|vaapi|qsv|vulkan|amf|
 * videotoolbox|software) maps to `h264_nvenc`/`h264_vaapi`/`h264_qsv`/
 * `h264_vulkan`, `hevc_*`, `av1_*` with zero-delay presets. Software
 * defaults are always available where ffmpeg ships libx264/libx265/
 * libsvtav1; HW encoders are opt-in (they need a GPU/driver/device).
 *
 * Every emitted AU is wrapped in a YRM1 `encodeMediaFrame` buffer
 * (VIDEO_H264=4 / VIDEO_H265=9 / VIDEO_AV1=10) so the first AU of each
 * codec generation is a self-contained keyframe a Chromium 152
 * `WebCodecs VideoDecoder` can configure+decode from without missing
 * parameter sets, and `scripts/yrp-dissector.ts` `dissectFrame` sees
 * SPS/PPS/VPS/Sequence-Header on it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  FrameType,
  encodeMediaFrame,
} from "@yoyoremote/protocol";

export type LiveCodec = "h264" | "h265" | "av1";
/** v11 colour pipeline axes (additive; defaults preserve v10 behaviour). */
export type LiveChromaSampling = "420" | "444";
export type LiveBitDepthMinus8 = 0 | 2;
export type LiveVendor =
  | "software"
  | "nvenc"
  | "vaapi"
  | "qsv"
  | "vulkan"
  | "amf"
  | "videotoolbox";

/** One encoded access unit + its wire-ready YRM1 frame. */
export interface LiveEncodedFrame {
  codec: LiveCodec;
  /** Raw access unit: Annex-B (h264/h265) or OBU temporal unit (av1). */
  data: Buffer;
  /** YRM1 encodeMediaFrame(VIDEO_H264|VIDEO_H265|VIDEO_AV1) buffer. */
  frame: Buffer;
  keyframe: boolean;
  seq: number;
  payloadBytes: number;
}

export interface LiveVideoStreamOptions {
  codec?: LiveCodec;
  width?: number;
  height?: number;
  fps?: number;
  bitrateKbps?: number;
  vendor?: LiveVendor | string;
  /** Explicit ffmpeg `-c:v` override (wins over vendor mapping). */
  encoder?: string;
  roomId?: string;
  ffmpegPath?: string;
  /** GOP / keyframe interval in frames. Defaults to fps (1s). */
  gop?: number;
  /**
   * v11: chroma sampling. Default `"420"` (v10 behaviour). `"444"` on the
   * software H.264/H.265 encoders selects the 4:4:4 tuple
   * (`-pix_fmt yuv444p`, `-profile:v high444` for libx264 /
   * `main444-8` for libx265; see buildLiveFfmpegArgs).
   */
  chromaSampling?: LiveChromaSampling;
  /**
   * v11: bit depth minus 8 (`0` = 8-bit default, `2` = 10-bit). 10-bit
   * selects `yuv420p10le` (or `yuv444p10le` combined with 4:4:4) with the
   * matching high10/main10/main444-10 profile on software encoders.
   */
  bitDepthMinus8?: LiveBitDepthMinus8;
  /**
   * v11: HDR10 signalling. When true the encoder also emits the exact
   * `-color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc`
   * tags and implies a 10-bit pixel format. Default false.
   */
  hdr?: boolean;
  /** Optional VAAPI render node path (defaults to `/dev/dri/renderD128`). */
  vaapiDevice?: string;
  /** Optional spawn override for deterministic unit/concurrency tests. */
  spawnFn?: typeof spawn;
}

/** Alias matching the v11 task naming (same options object). */
export type LiveVideoStreamEncoderOptions = LiveVideoStreamOptions;

export type LiveFrameCallback = (f: LiveEncodedFrame) => void;

const DEFAULTS = { width: 640, height: 360, fps: 30, bitrateKbps: 2500 };

function normCodec(c: string): LiveCodec {
  const s = c.toLowerCase().replace(".", "").replace("-", "");
  if (s === "h264" || s === "avc") return "h264";
  if (s === "h265" || s === "hevc") return "h265";
  if (s === "av1") return "av1";
  throw new Error(`unsupported live codec "${c}" (expected h264|h265|av1)`);
}

function normVendor(v: string): LiveVendor {
  const s = v.toLowerCase();
  if (s === "software" || s === "sw" || s === "cpu") return "software";
  if (s === "nvenc" || s === "nvidia" || s === "nv") return "nvenc";
  if (s === "vaapi" || s === "va") return "vaapi";
  if (s === "qsv" || s === "intel" || s === "quicksync") return "qsv";
  if (s === "vulkan" || s === "vk") return "vulkan";
  if (s === "amf" || s === "amd") return "amf";
  if (s === "videotoolbox" || s === "vt" || s === "apple") return "videotoolbox";
  throw new Error(`unsupported encoder vendor "${v}"`);
}

/** ffmpeg `-c:v` name for a (codec, vendor) pair. */
export function ffmpegEncoderForLive(codec: LiveCodec, vendor: LiveVendor): string {
  if (vendor === "software") {
    return codec === "h264" ? "libx264" : codec === "h265" ? "libx265" : "libsvtav1";
  }
  const prefix = codec === "h264" ? "h264" : codec === "h265" ? "hevc" : "av1";
  return `${prefix}_${vendor}`;
}

/**
 * Determine whether a hardware `(codec, vendor, is444, is10)` tuple is
 * supported directly by FFmpeg's hardware encoder; unsupported tuples are
 * explicitly downgraded to software encoding (`libx264`/`libx265`/`libsvtav1`)
 * rather than spawning FFmpeg with invalid flags or silently stripping color.
 */
function isHwColorTupleSupported(
  codec: LiveCodec,
  vendor: LiveVendor,
  is444: boolean,
  is10: boolean,
): boolean {
  if (vendor === "software") return true;
  if (codec === "h264") {
    // Hardware H.264 does not support 10-bit/HDR; only NVENC supports 8-bit 4:4:4.
    if (is10) return false;
    if (is444 && vendor !== "nvenc") return false;
    return true;
  }
  if (codec === "h265") {
    // NVENC supports 4:4:4 HEVC (rext) and 10-bit; other HW vendors support 4:2:0 (8-bit & 10-bit).
    if (is444 && vendor !== "nvenc") return false;
    return true;
  }
  // AV1: VideoToolbox has no AV1 encoder; HW AV1 encoders do not support 4:4:4.
  if (vendor === "videotoolbox") return false;
  if (is444) return false;
  return true;
}

/**
 * Exact ffmpeg argv for the persistent live encode of one codec generation.
 * Raw 8-bit RGBA in on pipe:0, muxed elementary stream out on pipe:1.
 *
 * Extension point for future native 10-bit OS desktop capture:
 * When the capture backend supplies 10-bit raw frames (e.g. `p010le` or
 * `rgba64le` / `gbrp10le`), replace the `-pix_fmt rgba` input flag with the
 * matching raw input format and keep the downstream surface/VUI flags intact.
 */
export function buildLiveFfmpegArgs(opts: {
  codec: LiveCodec;
  vendor: LiveVendor;
  encoder?: string;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  gop: number;
  chromaSampling?: LiveChromaSampling;
  bitDepthMinus8?: LiveBitDepthMinus8;
  hdr?: boolean;
  vaapiDevice?: string;
}): string[] {
  const { codec, width, height, fps, bitrateKbps, gop } = opts;
  const is444 = opts.chromaSampling === "444";
  const is10 = opts.bitDepthMinus8 === 2 || opts.hdr === true;
  const hdrTags: string[] = opts.hdr === true
    ? ["-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc"]
    : [];

  // Explicitly downgrade unsupported hardware color tuples to software encoding.
  let effectiveVendor: LiveVendor = opts.vendor;
  let enc = opts.encoder ?? ffmpegEncoderForLive(codec, effectiveVendor);
  const isSoftwareEnc = enc === "libx264" || enc === "libx265" || enc === "libsvtav1";
  if (!isSoftwareEnc && !isHwColorTupleSupported(codec, effectiveVendor, is444, is10)) {
    effectiveVendor = "software";
    enc = ffmpegEncoderForLive(codec, "software");
  }

  const outFmt = codec === "h264" ? "h264" : codec === "h265" ? "hevc" : "ivf";
  const args: string[] = ["-hide_banner", "-loglevel", "error"];

  // Hardware device init flags MUST precede the rawvideo input (`-i pipe:0`),
  // mirroring `buildHwProbeArgs` in `v13-hw-fallback.ts`.
  if (effectiveVendor === "vaapi") {
    args.push("-vaapi_device", opts.vaapiDevice ?? "/dev/dri/renderD128");
  } else if (effectiveVendor === "vulkan") {
    args.push("-init_hw_device", "vulkan=vk:0", "-filter_hw_device", "vk");
  }

  // Raw 8-bit RGBA input (10-bit capture extension point: swap `rgba` here).
  args.push(
    "-f", "rawvideo", "-pix_fmt", "rgba",
    "-s", `${width}x${height}`, "-r", String(fps),
    "-i", "pipe:0",
    "-an",
  );

  // VAAPI and Vulkan require explicit software->hardware surface upload.
  if (effectiveVendor === "vaapi" || effectiveVendor === "vulkan") {
    const surfaceFmt = is10 ? "p010" : "nv12";
    args.push("-vf", `format=${surfaceFmt},hwupload`);
  }

  args.push("-c:v", enc);

  if (enc === "libx264") {
    const profile = is444 ? "high444" : is10 ? "high10" : "baseline";
    const pixFmt = is444
      ? is10 ? "yuv444p10le" : "yuv444p"
      : is10 ? "yuv420p10le" : "yuv420p";
    args.push(
      "-preset", "ultrafast", "-tune", "zerolatency",
      "-profile:v", profile,
      "-g", String(gop), "-bf", "0",
      // repeat-headers: SPS/PPS precede every IDR AU (WebCodecs-ready).
      // slices=1: single slice NAL per picture -> unambiguous AU split.
      "-x264-params", "repeat-headers=1:scenecut=0:slices=1:open-gop=0",
      "-b:v", `${bitrateKbps}k`, "-pix_fmt", pixFmt,
      ...hdrTags,
      "-f", "h264", "pipe:1",
    );
  } else if (enc === "libx265") {
    const profile = is444
      ? is10 ? "main444-10" : "main444-8"
      : is10 ? "main10" : null;
    const pixFmt = is444
      ? is10 ? "yuv444p10le" : "yuv444p"
      : is10 ? "yuv420p10le" : "yuv420p";
    args.push(
      "-preset", "ultrafast", "-tune", "zerolatency",
      "-forced-idr", "1",
      ...(profile ? ["-profile:v", profile] : []),
      "-x265-params",
      `keyint=${gop}:min-keyint=${gop}:bframes=0:repeat-headers=1:scenecut=0`,
      "-b:v", `${bitrateKbps}k`, "-pix_fmt", pixFmt,
      ...hdrTags,
      "-f", "hevc", "pipe:1",
    );
  } else if (enc === "libsvtav1") {
    // Low-delay streaming (`pred-struct=1`, `lookahead=0`) with `-b:v` + VBV
    // `-bufsize` requires explicit CBR (`rc=2`) in SVT-AV1 2.3+ / FFmpeg 8+.
    // Omit `-maxrate` because SVT-AV1 1.7 rejects `max_bit_rate == target_bit_rate`.
    args.push(
      "-preset", "12",
      "-g", String(gop),
      "-svtav1-params", `rc=2:intra-period=${gop}:hierarchical-levels=0:lookahead=0:pred-struct=1`,
      "-b:v", `${bitrateKbps}k`, "-bufsize", `${bitrateKbps}k`,
      "-pix_fmt", is10 ? "yuv420p10le" : "yuv420p",
      ...hdrTags,
      "-f", "ivf", "pipe:1",
    );
  } else if (effectiveVendor === "nvenc") {
    const profile = is444
      ? codec === "h264" ? "high444p" : "rext"
      : is10 && codec === "h265" ? "main10" : null;
    const pixFmt = is444
      ? is10 ? "yuv444p16le" : "yuv444p"
      : is10 ? "p010le" : "yuv420p";
    args.push(
      "-preset", "p1", "-tune", "ull", "-rc", "cbr",
      ...(profile ? ["-profile:v", profile] : []),
      "-g", String(gop), "-bf", "0",
      "-b:v", `${bitrateKbps}k`, "-maxrate", `${bitrateKbps}k`, "-bufsize", `${bitrateKbps}k`,
      "-pix_fmt", pixFmt,
      ...hdrTags,
      "-f", outFmt, "pipe:1",
    );
  } else if (effectiveVendor === "vaapi") {
    const profile = is10 && codec === "h265" ? "main10" : null;
    args.push(
      "-rc_mode", "CBR", "-async_depth", "1",
      ...(profile ? ["-profile:v", profile] : []),
      "-g", String(gop), "-bf", "0",
      "-b:v", `${bitrateKbps}k`, "-maxrate", `${bitrateKbps}k`, "-bufsize", `${bitrateKbps}k`,
      ...hdrTags,
      "-f", outFmt, "pipe:1",
    );
  } else if (effectiveVendor === "vulkan") {
    const profile = is10 && codec === "h265" ? "main10" : null;
    args.push(
      "-preset", "veryfast",
      ...(profile ? ["-profile:v", profile] : []),
      "-g", String(gop), "-bf", "0",
      "-b:v", `${bitrateKbps}k`, "-maxrate", `${bitrateKbps}k`, "-bufsize", `${bitrateKbps}k`,
      ...hdrTags,
      "-f", outFmt, "pipe:1",
    );
  } else if (effectiveVendor === "qsv" || effectiveVendor === "amf" || effectiveVendor === "videotoolbox") {
    const profile = is10 && codec === "h265" ? "main10" : null;
    const pixFmt = is10 ? "p010le" : "yuv420p";
    args.push(
      ...(effectiveVendor === "amf"
        ? ["-quality", "speed", "-usage", "ultralowlatency", "-rc", "cbr"]
        : ["-preset", "veryfast"]),
      ...(profile ? ["-profile:v", profile] : []),
      "-g", String(gop), "-bf", "0",
      "-b:v", `${bitrateKbps}k`, "-maxrate", `${bitrateKbps}k`, "-bufsize", `${bitrateKbps}k`,
      "-pix_fmt", pixFmt,
      ...hdrTags,
      "-f", outFmt, "pipe:1",
    );
  } else {
    throw new Error(`no live ffmpeg args for encoder "${enc}"`);
  }
  return args;
}

// ---------------------------------------------------------------------------
// Annex-B access-unit splitters (streaming, hold-back safe)
// ---------------------------------------------------------------------------

interface NalSpan { start: number; header: number; end: number }

function typeOf(codec: "h264" | "h265", headerByte: number): number {
  return codec === "h264" ? headerByte & 0x1f : (headerByte >> 1) & 0x3f;
}

function isSliceNal(codec: "h264" | "h265", t: number): boolean {
  return codec === "h264" ? t === 1 || t === 5 : t >= 0 && t <= 21;
}
function isKeySliceNal(codec: "h264" | "h265", t: number): boolean {
  return codec === "h264" ? t === 5 : t === 19 || t === 20 || t === 21;
}
function isParamNal(codec: "h264" | "h265", t: number): boolean {
  return codec === "h264" ? t === 7 || t === 8 : t === 32 || t === 33 || t === 34;
}

/**
 * Split a concatenated Annex-B byte stream into NAL spans. Handles both
 * 3-byte (`00 00 01`) and 4-byte (`00 00 00 01`) start codes; a 4-byte
 * start code's leading zero belongs to the previous NAL's trailing zeros
 * and is trimmed (mirrors the yrp-dissector rule).
 */
function annexBSpans(buf: Buffer, startFrom = 0): NalSpan[] {
  const spans: NalSpan[] = [];
  const startCode3 = AnnexBStartCode3;
  let i = startFrom;
  while (i + 3 <= buf.length) {
    const sc = buf.indexOf(startCode3, i);
    if (sc < 0) break;
    const scEnd = sc + 3;
    if (scEnd >= buf.length) break;
    const nextSc = buf.indexOf(startCode3, scEnd);
    let end = buf.length;
    if (nextSc >= 0) {
      end = nextSc > scEnd && buf[nextSc - 1] === 0 ? nextSc - 1 : nextSc;
    }
    if (end > scEnd) spans.push({ start: scEnd, header: scEnd, end });
    if (nextSc < 0) break;
    i = nextSc;
  }
  return spans;
}

const AnnexBStartCode3 = Buffer.from([0, 0, 1]);

/** Parse OBU types of an AV1 temporal unit; reports Sequence Header presence. */
export function av1ObuTypes(payload: Buffer): number[] {
  const types: number[] = [];
  let off = 0;
  while (off < payload.length) {
    const hb = payload[off++]!;
    const t = (hb >> 3) & 0x0f;
    const ext = (hb >> 2) & 1;
    const hasSize = (hb >> 1) & 1;
    if (ext) { if (off >= payload.length) break; off++; }
    let size = -1;
    if (hasSize) {
      size = 0; let shift = 0; let done = false;
      while (off < payload.length) {
        const b = payload[off++]!;
        if (shift < 56) size += (b & 0x7f) * 2 ** shift;
        shift += 7;
        if ((b & 0x80) === 0) { done = true; break; }
        if (shift > 63) break;
      }
      if (!done) break;
    }
    types.push(t);
    if (size < 0) break;
    off += size;
    if (off > payload.length) break;
  }
  return types;
}

/** True when an AV1 temporal unit carries a Sequence Header OBU (keyframe). */
export function av1HasSequenceHeader(payload: Buffer): boolean {
  return av1ObuTypes(payload).includes(1);
}

// ---------------------------------------------------------------------------
// LiveVideoStreamEncoder
// ---------------------------------------------------------------------------

export class LiveVideoStreamEncoder {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  /** Mutable via switchCodec()/reconfigure() (respawns ffmpeg). */
  bitrateKbps: number;
  readonly roomId: string;
  /** v11 colour tuple actually in effect (defaults: 420 / 8-bit / no HDR). */
  chromaSampling: LiveChromaSampling;
  bitDepthMinus8: LiveBitDepthMinus8;
  hdr: boolean;

  private codec: LiveCodec;
  private vendor: LiveVendor;
  private encoderOverride?: string;
  private readonly gop: number;
  private readonly ffmpegPath: string;
  private readonly vaapiDevice?: string;
  private readonly spawnFn: typeof spawn;

  private proc: ChildProcess | null = null;
  private splitter: AnnexBFrameSplitter | HevcAnnexBFrameSplitter | IvfAv1FrameSplitter | null = null;
  /** Monotonic generation id; fences off stdout from superseded overlapping children. */
  private generation = 0;
  /** Most recent RGBA frame buffered while a cutover/switch is in progress. */
  private bufferedFrame: Buffer | null = null;
  /** Old ffmpeg children retiring asynchronously after fast overlapping cutovers. */
  private retiringProcs = new Set<{ proc: ChildProcess; done: Promise<void>; forceKill: () => void }>();
  /**
   * Access-unit listeners. Additive (v13): the primary frame callback and
   * the HW-fallback watchdog both observe every AU — registering the
   * watchdog must never replace the sender callback.
   */
  private onFrameCbs = new Set<LiveFrameCallback>();
  private seq = 0;
  private framesPushed = 0;
  private framesEmitted = 0;
  private keyframesEmitted = 0;
  private keyframeRequests = 0;
  private lastKeyframeReason: string | null = null;
  private stopped = false;
  private switching = false;
  private pendingSwitches = 0;
  private switchChain: Promise<void> = Promise.resolve();
  private stopPromise: Promise<void> | null = null;
  lastError: string | null = null;

  constructor(opts: LiveVideoStreamOptions = {}) {
    this.codec = opts.codec ? normCodec(opts.codec) : "h264";
    this.vendor = opts.vendor ? normVendor(String(opts.vendor)) : "software";
    this.encoderOverride = opts.encoder;
    this.width = opts.width ?? DEFAULTS.width;
    this.height = opts.height ?? DEFAULTS.height;
    this.fps = opts.fps ?? DEFAULTS.fps;
    this.bitrateKbps = opts.bitrateKbps ?? DEFAULTS.bitrateKbps;
    this.roomId = opts.roomId ?? "v10-live-codec-room";
    this.gop = opts.gop ?? this.fps;
    this.ffmpegPath = opts.ffmpegPath ?? "ffmpeg";
    this.vaapiDevice = opts.vaapiDevice;
    this.spawnFn = opts.spawnFn ?? spawn;
    this.chromaSampling = opts.chromaSampling === "444" ? "444" : "420";
    this.bitDepthMinus8 = opts.bitDepthMinus8 === 2 ? 2 : 0;
    this.hdr = opts.hdr === true;
  }

  get currentCodec(): LiveCodec { return this.codec; }
  get currentVendor(): LiveVendor { return this.vendor; }
  get pid(): number | null { return this.proc?.pid ?? null; }
  get running(): boolean { return this.proc !== null && !this.stopped; }
  get stats() {
    return {
      codec: this.codec,
      vendor: this.vendor,
      encoder: this.encoderOverride ?? ffmpegEncoderForLive(this.codec, this.vendor),
      width: this.width, height: this.height, fps: this.fps,
      bitrateKbps: this.bitrateKbps,
      chromaSampling: this.chromaSampling,
      bitDepthMinus8: this.bitDepthMinus8,
      hdr: this.hdr,
      framesPushed: this.framesPushed,
      framesEmitted: this.framesEmitted,
      keyframesEmitted: this.keyframesEmitted,
      keyframeRequests: this.keyframeRequests,
      lastKeyframeReason: this.lastKeyframeReason,
      pid: this.pid,
      running: this.running,
      lastError: this.lastError,
    };
  }

  /**
   * Register an access-unit callback. Additive: multiple listeners are
   * supported (frame sender + v13 watchdog). Returns `this`.
   */
  onFrame(cb: LiveFrameCallback): this {
    this.onFrameCbs.add(cb);
    return this;
  }

  /** Remove a previously registered access-unit callback. */
  offFrame(cb: LiveFrameCallback): this {
    this.onFrameCbs.delete(cb);
    return this;
  }

  private emitFrame(out: LiveEncodedFrame): void {
    for (const cb of [...this.onFrameCbs]) {
      try {
        cb(out);
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
      }
    }
  }

  /** Lazily spawn the persistent ffmpeg child for the current codec. */
  private ensureProc(): boolean {
    if (this.proc && !this.stopped) return true;
    this.stopped = false;
    this.stopPromise = null;
    const gen = ++this.generation;
    const codec = this.codec;
    const splitter = codec === "h264"
      ? new AnnexBFrameSplitter("h264")
      : codec === "h265"
        ? new HevcAnnexBFrameSplitter()
        : new IvfAv1FrameSplitter();
    this.splitter = splitter;
    const args = buildLiveFfmpegArgs({
      codec, vendor: this.vendor, encoder: this.encoderOverride,
      width: this.width, height: this.height, fps: this.fps,
      bitrateKbps: this.bitrateKbps, gop: this.gop,
      chromaSampling: this.chromaSampling,
      bitDepthMinus8: this.bitDepthMinus8,
      hdr: this.hdr,
      vaapiDevice: this.vaapiDevice,
    });
    try {
      this.proc = this.spawnFn(this.ffmpegPath, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.proc = null;
      return false;
    }
    const proc = this.proc;
    proc.stdin?.on("error", (e: Error) => { this.lastError = e.message; });
    proc.stderr?.on("data", (d: Buffer) => {
      const s = d.toString().trim();
      if (s) this.lastError = s.slice(-500);
    });
    proc.stdout?.on("data", (d: Buffer) => {
      // Ignore late stdout from superseded generations during overlapping cutover.
      // Do NOT require `this.proc === proc` here: `drainAndStopChild()` and `stop()`
      // detach `this.proc = null` before calling `proc.stdin.end()` while the active
      // generation is still legitimately draining its final encoded frames.
      if (gen !== this.generation) return;
      this.onStdoutFor(splitter, codec, d);
    });
    proc.on("error", (e: Error) => { this.lastError = e.message; if (this.proc === proc) this.proc = null; });
    proc.on("exit", () => { if (this.proc === proc) this.proc = null; });
    return true;
  }

  private onStdoutFor(
    splitter: AnnexBFrameSplitter | HevcAnnexBFrameSplitter | IvfAv1FrameSplitter,
    codec: LiveCodec,
    chunk: Buffer,
  ): void {
    const ready = splitter.push(chunk);
    for (const unit of ready) this.emitFor(codec, unit.data, unit.keyframe);
  }

  private emitFor(codec: LiveCodec, data: Buffer, keyframe: boolean): void {
    if (data.length === 0) return;
    const type = codec === "h264" ? FrameType.VIDEO_H264
      : codec === "h265" ? FrameType.VIDEO_H265 : FrameType.VIDEO_AV1;
    const frame = encodeMediaFrame({
      type, payload: data,
      seq: this.seq, timestampMs: Math.round((this.seq * 1000) / this.fps),
      roomId: this.roomId, width: this.width, height: this.height,
      keyframe, lowLatency: true,
    });
    const out: LiveEncodedFrame = {
      codec, data, frame, keyframe,
      seq: this.seq, payloadBytes: data.length,
    };
    this.seq++;
    this.framesEmitted++;
    if (keyframe) this.keyframesEmitted++;
    this.emitFrame(out);
  }

  /** Write a single already-validated RGBA buffer directly to the active child stdin. */
  private writeFrameToProc(frameBuf: Buffer): boolean {
    if (!this.proc?.stdin) return false;
    this.framesPushed++;
    try {
      this.proc.stdin.write(frameBuf);
      return true;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      return false;
    }
  }

  /** Flush the latest buffered RGBA frame (if any) into the newly spawned child. */
  private flushBufferedFrame(): void {
    if (!this.bufferedFrame || this.stopped || !this.proc?.stdin) return;
    const frameBuf = this.bufferedFrame;
    this.bufferedFrame = null;
    this.writeFrameToProc(frameBuf);
  }

  /**
   * Push one raw RGBA8888 frame (width*height*4 bytes). Spawns ffmpeg on
   * first use. Encoded access units arrive asynchronously via onFrame().
   * While a cutover/switch is in progress, the most recent RGBA frame is
   * buffered and immediately delivered to the replacement child once spawned.
   */
  pushRgbaFrame(rgba: Uint8Array): boolean {
    if (rgba.length !== this.width * this.height * 4) {
      throw new Error(
        `pushRgbaFrame: expected ${this.width * this.height * 4} bytes ` +
        `(${this.width}x${this.height} RGBA), got ${rgba.length}`);
    }
    // Buffer the most recent RGBA frame while a switch/cutover is queued or
    // running so active scenes are not dropped and stale children are never
    // respawned during a drain.
    if (this.switching || this.pendingSwitches > 0) {
      this.bufferedFrame = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
      return false;
    }
    if (this.stopped) {
      this.stopped = false;
      this.stopPromise = null;
    }
    if (!this.ensureProc() || !this.proc?.stdin) return false;
    return this.writeFrameToProc(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength));
  }

  /**
   * Force an immediate keyframe-first generation cutover (PLI, FIR, GCC
   * keyframeDue, E2EE hello/rekey) without waiting for a 1500 ms drain
   * timeout. Spawns the replacement ffmpeg child before retiring the old
   * child asynchronously so output continuity is preserved.
   */
  forceKeyframe(reason = "pli"): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.keyframeRequests++;
    this.lastKeyframeReason = reason;
    this.pendingSwitches++;
    const run = this.switchChain
      .then(() => this.performFastCutover())
      .finally(() => {
        this.pendingSwitches = Math.max(0, this.pendingSwitches - 1);
      });
    this.switchChain = run.catch(() => {});
    return run;
  }

  /**
   * Fast overlapping cutover: spawns the replacement ffmpeg child BEFORE
   * draining/terminating the previous child, feeds any buffered RGBA frame
   * immediately, and retires the old child asynchronously without blocking
   * the event loop or waiting 1500 ms.
   */
  private performFastCutover(updates?: {
    bitrateKbps?: number;
    chromaSampling?: LiveChromaSampling;
    bitDepthMinus8?: LiveBitDepthMinus8;
    hdr?: boolean;
  }): void {
    if (this.stopped) return;
    this.switching = true;
    const oldProc = this.proc;
    try {
      if (updates) {
        if (updates.bitrateKbps !== undefined) this.bitrateKbps = updates.bitrateKbps;
        if (updates.chromaSampling !== undefined) this.chromaSampling = updates.chromaSampling;
        if (updates.bitDepthMinus8 !== undefined) this.bitDepthMinus8 = updates.bitDepthMinus8;
        if (updates.hdr !== undefined) this.hdr = updates.hdr;
      }
      // Fence off oldProc stdout and detach it before spawning replacement.
      this.generation++;
      this.proc = null;
      this.splitter = null;
      this.stopped = false;
      this.stopPromise = null;
      // Spawn replacement child FIRST so continuity is preserved.
      this.ensureProc();
      // Immediately feed the most recent buffered frame (if any) to the new child.
      this.flushBufferedFrame();
    } finally {
      this.switching = false;
      // Retire old child asynchronously in the background (never leaks or blocks).
      if (oldProc) {
        this.retireChildInBackground(oldProc, 250);
      }
    }
  }

  /**
   * Retire a superseded ffmpeg child asynchronously: close stdin, wait up to
   * `timeoutMs` for graceful exit, then SIGKILL. Tracked in `retiringProcs`
   * so `stop()` never leaves orphaned processes.
   */
  private retireChildInBackground(proc: ChildProcess, timeoutMs = 250): void {
    let doneFlag = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });

    const entry = {
      proc,
      done,
      forceKill: () => {
        if (doneFlag) return;
        try { proc.kill("SIGKILL"); } catch { /* ignore */ }
        finish();
      },
    };

    const finish = () => {
      if (doneFlag) return;
      doneFlag = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      this.retiringProcs.delete(entry);
      resolveDone();
    };

    this.retiringProcs.add(entry);
    proc.once("exit", finish);
    proc.once("error", finish);
    try { proc.stdin?.end(); } catch { /* ignore */ }
    timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      finish();
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * Hot-switch codec: serialized so overlapping switchCodec calls run in
   * order and concurrent pushRgbaFrame calls cannot respawn a child while
   * draining. Drains the old generation (emitting its final AUs under the
   * old codec), commits the next codec/vendor/encoder/colour tuple, then
   * spawns the new generation so its first AU is a fresh bundled keyframe.
   */
  switchCodec(
    codec: LiveCodec | string,
    opts: {
      vendor?: LiveVendor | string;
      encoder?: string;
      /** v11 colour axes; omitted axes keep the current values. */
      chromaSampling?: LiveChromaSampling;
      bitDepthMinus8?: LiveBitDepthMinus8;
      hdr?: boolean;
      bitrateKbps?: number;
    } = {},
  ): Promise<void> {
    this.pendingSwitches++;
    const run = this.switchChain
      .then(() => this.performSwitchCodec(codec, opts))
      .finally(() => {
        this.pendingSwitches = Math.max(0, this.pendingSwitches - 1);
      });
    this.switchChain = run.catch(() => {});
    return run;
  }

  private async performSwitchCodec(
    codec: LiveCodec | string,
    opts: {
      vendor?: LiveVendor | string;
      encoder?: string;
      chromaSampling?: LiveChromaSampling;
      bitDepthMinus8?: LiveBitDepthMinus8;
      hdr?: boolean;
      bitrateKbps?: number;
    },
  ): Promise<void> {
    if (this.stopped) return;
    const next = normCodec(codec);
    const nextVendor = opts.vendor ? normVendor(String(opts.vendor)) : this.vendor;
    const nextEncoder = opts.encoder !== undefined ? opts.encoder : this.encoderOverride;
    const nextChroma = opts.chromaSampling ?? this.chromaSampling;
    const nextDepth = opts.bitDepthMinus8 ?? this.bitDepthMinus8;
    const nextHdr = opts.hdr ?? this.hdr;
    const nextBitrate = opts.bitrateKbps ?? this.bitrateKbps;
    if (next === this.codec && nextVendor === this.vendor && nextEncoder === this.encoderOverride &&
        nextChroma === this.chromaSampling && nextDepth === this.bitDepthMinus8 &&
        nextHdr === this.hdr && nextBitrate === this.bitrateKbps && this.proc) {
      if (this.pendingSwitches <= 1) this.flushBufferedFrame();
      return;
    }
    // Same codec/vendor/encoder (e.g. GCC bitrate or colour reconfigure): use
    // fast overlapping cutover so the replacement child spawns before the old
    // child drains/terminates, avoiding a 1500 ms stall.
    if (next === this.codec && nextVendor === this.vendor && nextEncoder === this.encoderOverride) {
      this.performFastCutover({
        bitrateKbps: nextBitrate,
        chromaSampling: nextChroma,
        bitDepthMinus8: nextDepth,
        hdr: nextHdr,
      });
      return;
    }
    this.switching = true;
    try {
      // Capture the old generation's splitter so its tail AU still emits
      // under the OLD codec, not the new one.
      const oldCodec = this.codec;
      const oldSplitter = this.splitter;
      await this.drainAndStopChild();
      if (this.stopped) return;
      // Flush old tail under oldCodec before committing the new generation.
      {
        const tail = oldSplitter?.flush();
        if (tail) {
          this.emitFor(oldCodec, tail.data, tail.keyframe);
        }
      }
      // Commit the full next tuple BEFORE ensureProc() runs.
      this.codec = next;
      this.vendor = nextVendor;
      this.encoderOverride = nextEncoder;
      this.chromaSampling = nextChroma;
      this.bitDepthMinus8 = nextDepth;
      this.hdr = nextHdr;
      this.bitrateKbps = nextBitrate;
      this.stopped = false;
      this.stopPromise = null;
      this.ensureProc();
      this.flushBufferedFrame();
    } finally {
      this.switching = false;
    }
  }

  /**
   * v11: reconfigure the live tuple (codec/vendor/encoder and/or the
   * 4:4:4 / 10-bit / HDR colour axes / bitrate) in place. No-op when the
   * requested tuple already matches a running generation; otherwise the
   * old generation drains and a fresh keyframe-first generation starts.
   * Omitted fields keep their current values.
   */
  async reconfigure(opts: {
    codec?: LiveCodec | string;
    vendor?: LiveVendor | string;
    encoder?: string;
    chromaSampling?: LiveChromaSampling;
    bitDepthMinus8?: LiveBitDepthMinus8;
    hdr?: boolean;
    bitrateKbps?: number;
  } = {}): Promise<void> {
    await this.switchCodec(opts.codec ?? this.codec, {
      vendor: opts.vendor,
      encoder: opts.encoder,
      chromaSampling: opts.chromaSampling,
      bitDepthMinus8: opts.bitDepthMinus8,
      hdr: opts.hdr,
      bitrateKbps: opts.bitrateKbps,
    });
  }

  /** Flush remaining buffered access unit, if any (call before stop). */
  flush(): void {
    if (!this.splitter) return;
    const rest = this.splitter.flush();
    if (rest) this.emitFor(this.codec, rest.data, rest.keyframe);
  }

  private drainAndStopChild(): Promise<void> {
    const proc = this.proc;
    if (!proc) return Promise.resolve();
    this.proc = null;
    return new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
        resolve();
      };
      const onExit = () => {
        if (done) return;
        if (!proc.stdout || proc.stdout.readableEnded || proc.stdout.destroyed) {
          finish();
          return;
        }
        // Node can emit 'exit' before stdout delivers the final flushed pipe bytes.
        // Wait briefly for stdout 'end'/'close' (with a short fallback for mocks).
        drainTimer = setTimeout(finish, 50);
        (drainTimer as unknown as { unref?: () => void }).unref?.();
        proc.once("close", finish);
        proc.stdout.once("end", finish);
        proc.stdout.once("close", finish);
      };
      proc.once("exit", onExit);
      proc.once("error", finish);
      try { proc.stdin?.end(); } catch { /* ignore */ }
      timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch { /* ignore */ }
        finish();
      }, 1500);
    });
  }

  /** Clean stop: end stdin, flush final AUs, terminate active & retiring children. Idempotent. */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    this.bufferedFrame = null;
    const proc = this.proc;
    this.proc = null;

    // Terminate any background-retiring children (already superseded via
    // performFastCutover) so zero processes leak.
    const retiring = [...this.retiringProcs];
    for (const r of retiring) r.forceKill();
    const waitRetiring = retiring.length > 0
      ? Promise.allSettled(retiring.map((r) => r.done)).then(() => {})
      : Promise.resolve();

    if (!proc) {
      this.flush();
      this.generation++;
      this.stopPromise = waitRetiring;
      return this.stopPromise;
    }
    const stopActive = new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
        // Flush any tail AU held back in the splitter, then advance generation
        // to fence off any stray post-stop data.
        this.flush();
        this.generation++;
        resolve();
      };
      const onExit = () => {
        if (done) return;
        if (!proc.stdout || proc.stdout.readableEnded || proc.stdout.destroyed) {
          finish();
          return;
        }
        // Node can emit 'exit' before stdout finishes reading flushed pipe bytes.
        // Wait briefly for stdout 'end'/'close' (with a short fallback for mocks).
        drainTimer = setTimeout(finish, 50);
        (drainTimer as unknown as { unref?: () => void }).unref?.();
        proc.once("close", finish);
        proc.stdout.once("end", finish);
        proc.stdout.once("close", finish);
      };
      proc.once("exit", onExit);
      proc.once("error", finish);
      try { proc.stdin?.end(); } catch { /* ignore */ }
      timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* ignore */ } finish(); }, 1500);
    });
    this.stopPromise = Promise.all([stopActive, waitRetiring]).then(() => {});
    return this.stopPromise;
  }
}

// ---------------------------------------------------------------------------
// GCC ABR Hysteresis & Cooldown Gate + Shared Keyframe Dispatcher
// ---------------------------------------------------------------------------

export interface GccAbrHysteresisOptions {
  /** Minimum relative bitrate change (fraction, e.g. 0.20 = 20%) to reconfigure. */
  deadbandRatio?: number;
  /** Minimum cooldown window (ms) between non-severe reconfigurations. */
  cooldownMs?: number;
  /** Downward drop ratio (fraction, e.g. 0.30 = >30% cut) that bypasses cooldown. */
  severeCutRatio?: number;
  /** Consecutive ticks required above +deadband before ramping up. */
  rampUpTicks?: number;
}

export interface GccAbrGateDecision {
  reconfigure: boolean;
  reason: "seed" | "deadband" | "hysteresis" | "cooldown" | "severe_cut" | "threshold";
  prevBitrateKbps: number;
  targetBitrateKbps: number;
  relativeChange: number;
}

/**
 * Rate-limits GCC bitrate reconfigurations for LiveVideoStreamEncoder using:
 *   - >=20% relative deadband (absorbs small fluctuations),
 *   - upward hysteresis (requires 2 consecutive ticks above +20% before ramping),
 *   - >=4000 ms minimum cooldown window between non-severe reconfigurations,
 *   - immediate bypass for severe congestion cuts exceeding 30%.
 */
export class GccAbrHysteresisGate {
  readonly deadbandRatio: number;
  readonly cooldownMs: number;
  readonly severeCutRatio: number;
  readonly rampUpTicks: number;

  private lastAppliedKbps: number | null = null;
  private lastReconfigureAtMs = Number.NEGATIVE_INFINITY;
  private pendingDir: -1 | 0 | 1 = 0;
  private pendingStreak = 0;

  constructor(opts: GccAbrHysteresisOptions = {}) {
    this.deadbandRatio = Math.max(0.20, opts.deadbandRatio ?? 0.20);
    this.cooldownMs = Math.max(4000, opts.cooldownMs ?? 4000);
    this.severeCutRatio = opts.severeCutRatio ?? 0.30;
    this.rampUpTicks = Math.max(1, opts.rampUpTicks ?? 2);
  }

  get appliedBitrateKbps(): number | null { return this.lastAppliedKbps; }
  get lastReconfigureMs(): number { return this.lastReconfigureAtMs; }

  /** Seed or sync the current encoder bitrate (e.g. on initial start or manual preset). */
  syncBitrate(bitrateKbps: number, atMs?: number): void {
    this.lastAppliedKbps = Math.max(200, Math.round(bitrateKbps));
    if (atMs !== undefined) this.lastReconfigureAtMs = atMs;
    this.pendingDir = 0;
    this.pendingStreak = 0;
  }

  reset(): void {
    this.lastAppliedKbps = null;
    this.lastReconfigureAtMs = Number.NEGATIVE_INFINITY;
    this.pendingDir = 0;
    this.pendingStreak = 0;
  }

  evaluate(targetBitrateKbps: number, nowMs: number, fallbackBaselineKbps?: number): GccAbrGateDecision {
    const target = Math.max(200, Math.round(targetBitrateKbps));
    if (this.lastAppliedKbps === null) {
      const base = Math.max(200, Math.round(fallbackBaselineKbps ?? target));
      this.lastAppliedKbps = base;
      const rel = base > 0 ? (target - base) / base : 0;
      if (Math.abs(rel) < this.deadbandRatio) {
        return { reconfigure: false, reason: "seed", prevBitrateKbps: base, targetBitrateKbps: target, relativeChange: rel };
      }
      // Initial target already diverges significantly from baseline; evaluate normally.
    }

    const prev = this.lastAppliedKbps;
    const rel = prev > 0 ? (target - prev) / prev : 0;
    const absRel = Math.abs(rel);

    // Severe congestion cut (>30% downward drop) bypasses cooldown and hysteresis.
    if (rel < -this.severeCutRatio) {
      this.lastAppliedKbps = target;
      this.lastReconfigureAtMs = nowMs;
      this.pendingDir = 0;
      this.pendingStreak = 0;
      return { reconfigure: true, reason: "severe_cut", prevBitrateKbps: prev, targetBitrateKbps: target, relativeChange: rel };
    }

    // Deadband: absorb changes smaller than deadbandRatio (default 20%).
    if (absRel < this.deadbandRatio) {
      this.pendingDir = 0;
      this.pendingStreak = 0;
      return { reconfigure: false, reason: "deadband", prevBitrateKbps: prev, targetBitrateKbps: target, relativeChange: rel };
    }

    // Hysteresis: track consecutive direction ticks above deadband.
    const dir: -1 | 1 = rel > 0 ? 1 : -1;
    if (this.pendingDir === dir) {
      this.pendingStreak++;
    } else {
      this.pendingDir = dir;
      this.pendingStreak = 1;
    }

    const requiredTicks = dir > 0 ? this.rampUpTicks : 1;
    if (this.pendingStreak < requiredTicks) {
      return { reconfigure: false, reason: "hysteresis", prevBitrateKbps: prev, targetBitrateKbps: target, relativeChange: rel };
    }

    // Cooldown window (default >=4000 ms) for non-severe transitions.
    if (nowMs - this.lastReconfigureAtMs < this.cooldownMs) {
      return { reconfigure: false, reason: "cooldown", prevBitrateKbps: prev, targetBitrateKbps: target, relativeChange: rel };
    }

    this.lastAppliedKbps = target;
    this.lastReconfigureAtMs = nowMs;
    this.pendingDir = 0;
    this.pendingStreak = 0;
    return { reconfigure: true, reason: "threshold", prevBitrateKbps: prev, targetBitrateKbps: target, relativeChange: rel };
  }
}

export interface ActiveEncoderKeyframeTarget {
  liveEncoder: Pick<LiveVideoStreamEncoder, "forceKeyframe"> | null;
  tileEncoder: { forceKeyframe(): void };
}

/**
 * Shared keyframe dispatcher: routes PLI, FIR, GCC keyframeDue, e2ee.rekey,
 * and e2ee.hello to `liveEncoder.forceKeyframe(reason)` when live encoding is
 * active, or `tileEncoder.forceKeyframe()` when tile encoding is active.
 */
export function dispatchActiveEncoderKeyframe(
  target: ActiveEncoderKeyframeTarget,
  reason: string,
): "live" | "tile" {
  if (target.liveEncoder) {
    void target.liveEncoder.forceKeyframe(reason).catch(() => {
      /* keyframe cutover is best-effort */
    });
    return "live";
  }
  target.tileEncoder.forceKeyframe();
  return "tile";
}

// ---------------------------------------------------------------------------
// AnnexBFrameSplitter (H.264)
// ---------------------------------------------------------------------------

export interface SplitUnit { data: Buffer; keyframe: boolean; nalTypes: number[] }

/**
 * Streaming H.264 Annex-B splitter. Buffers arbitrarily chunked stdout,
 * emits one access unit at a time. A new AU starts at a slice NAL that
 * follows a slice NAL (slices=1 guarantees one slice per picture) or at
 * parameter-set NALs (SPS/PPS) plus their following IDR. The last AU is
 * held back until the next AU begins or flush() — so a complete
 * SPS+PPS+IDR keyframe is NEVER split across WebCodecs decode calls.
 */
class AnnexBBaseSplitter {
  protected codec: "h264" | "h265";
  private chunks: Buffer[] = [];
  private totalLen = 0;
  private scanPos = 0;

  constructor(codec: "h264" | "h265") { this.codec = codec; }

  push(chunk: Buffer): SplitUnit[] {
    if (chunk.length === 0) return [];
    const startSearch = Math.max(0, this.scanPos);
    const hasStartCode = this.totalLen === 0
      ? chunk.indexOf(AnnexBStartCode3) >= 0
      : this.tailHasStartCode(chunk, startSearch);
    this.chunks.push(Buffer.from(chunk));
    this.totalLen += chunk.length;
    if (!hasStartCode) {
      this.scanPos = Math.max(0, this.totalLen - 4);
      return [];
    }
    return this.drain(false);
  }

  private tailHasStartCode(chunk: Buffer, startSearch: number): boolean {
    if (chunk.indexOf(AnnexBStartCode3) >= 0) return true;
    const maxTail = Math.min(3, Math.max(0, this.totalLen - startSearch));
    if (maxTail === 0) return false;
    const tail = Buffer.allocUnsafe(maxTail);
    let pos = maxTail;
    for (let i = this.chunks.length - 1; i >= 0 && pos > 0; i--) {
      const c = this.chunks[i]!;
      const take = Math.min(pos, c.length);
      if (take > 0) {
        pos -= take;
        c.copy(tail, pos, c.length - take, c.length);
      }
    }
    const tailLen = maxTail - pos;
    const headLen = Math.min(chunk.length, 3);
    if (tailLen + headLen < 3) return false;
    const bridge = Buffer.allocUnsafe(tailLen + headLen);
    tail.copy(bridge, 0, pos, maxTail);
    chunk.copy(bridge, tailLen, 0, headLen);
    return bridge.indexOf(AnnexBStartCode3) >= 0;
  }

  private flatten(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) return this.chunks[0]!;
    const merged = Buffer.concat(this.chunks, this.totalLen);
    this.chunks = [merged];
    return merged;
  }

  flush(): SplitUnit | null {
    const units = this.drain(true);
    return units.length ? units[units.length - 1]! : null;
  }

  private drain(final: boolean): SplitUnit[] {
    const out: SplitUnit[] = [];
    if (this.totalLen < 5) return out;
    const buf = this.flatten();
    const spans = annexBSpans(buf);
    if (spans.length === 0) {
      if (final) {
        this.chunks = [];
        this.totalLen = 0;
        this.scanPos = 0;
      } else {
        this.scanPos = Math.max(0, buf.length - 4);
      }
      return out;
    }
    const types = spans.map((s) => typeOf(this.codec, buf[s.header]!));
    const bounds: number[] = [0];
    for (let i = 1; i < spans.length; i++) {
      const prev = types[i - 1]!;
      const cur = types[i]!;
      const prevIsSlice = isSliceNal(this.codec, prev);
      const prevIsParam = isParamNal(this.codec, prev);
      const curIsSlice = isSliceNal(this.codec, cur);
      const curIsParamOrPrefixSei =
        isParamNal(this.codec, cur) ||
        (this.codec === "h264" ? cur === 6 : cur === 39);
      if (curIsSlice && prevIsSlice) {
        bounds.push(i);
      } else if (curIsParamOrPrefixSei && (prevIsSlice || prev === 40)) {
        bounds.push(i);
      } else if (curIsSlice && prevIsParam) {
      } else if (curIsSlice && (this.codec === "h264" ? prev === 6 : prev === 39)) {
      }
    }
    const emitUpTo = final ? bounds.length : Math.max(0, bounds.length - 1);
    for (let b = 0; b < emitUpTo; b++) {
      const from = bounds[b]!;
      const to = b + 1 < bounds.length ? bounds[b + 1]! : spans.length;
      const startByte = this.startCodeStart(buf, spans[from]!.start);
      const endSpan = spans[to - 1]!;
      const data = Buffer.from(buf.subarray(startByte, endSpan.end));
      const auTypes = types.slice(from, to);
      const keyframe = auTypes.some((t) => isKeySliceNal(this.codec, t));
      out.push({ data, keyframe, nalTypes: auTypes });
    }
    if (final) {
      this.chunks = [];
      this.totalLen = 0;
      this.scanPos = 0;
    } else if (emitUpTo > 0) {
      const keepFrom = this.startCodeStart(buf, spans[bounds[emitUpTo]!]!.start);
      const rem = Buffer.from(buf.subarray(keepFrom));
      this.chunks = rem.length > 0 ? [rem] : [];
      this.totalLen = rem.length;
      this.scanPos = Math.max(0, rem.length - 4);
    } else {
      this.scanPos = Math.max(0, buf.length - 4);
    }
    return out;
  }

  private startCodeStart(buf: Buffer, header: number): number {
    let s = header;
    if (s >= 3 && buf[s - 1] === 1 && buf[s - 2] === 0 && buf[s - 3] === 0) {
      s -= 3;
      if (s >= 1 && buf[s - 1] === 0) s -= 1;
    }
    return s;
  }
}

export class AnnexBFrameSplitter extends AnnexBBaseSplitter {
  constructor(codec: "h264" | "h265" = "h264") { super(codec); }
}

/** H.265 Annex-B splitter: bundles VPS+SPS+PPS+SEI+IDR into one keyframe AU. */
export class HevcAnnexBFrameSplitter extends AnnexBBaseSplitter {
  constructor() { super("h265"); }
}

// ---------------------------------------------------------------------------
// IvfAv1FrameSplitter
// ---------------------------------------------------------------------------

const IVF_HEADER_LEN = 32;
const IVF_FRAME_HEADER_LEN = 12;

/**
 * Streaming IVF -> AV1 temporal-unit splitter. Consumes the 32-byte IVF
 * header once, then yields one SplitUnit per 12-byte frame header +
 * payload. Keyframe = carries a Sequence Header OBU.
 */
export class IvfAv1FrameSplitter {
  private buf: Buffer = Buffer.alloc(0);
  private headerSeen = false;

  push(chunk: Buffer): SplitUnit[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out: SplitUnit[] = [];
    if (!this.headerSeen) {
      if (this.buf.length < IVF_HEADER_LEN) return out;
      // IVF signature "DKIF"; trust-but-verify.
      if (this.buf.toString("ascii", 0, 4) !== "DKIF") {
        // Not IVF: treat whole stream as one raw temporal unit chunk.
        return out;
      }
      this.buf = this.buf.subarray(IVF_HEADER_LEN);
      this.headerSeen = true;
    }
    while (this.buf.length >= IVF_FRAME_HEADER_LEN) {
      const size = this.buf.readUInt32LE(0);
      if (this.buf.length < IVF_FRAME_HEADER_LEN + size) break;
      const payload = Buffer.from(this.buf.subarray(IVF_FRAME_HEADER_LEN, IVF_FRAME_HEADER_LEN + size));
      this.buf = this.buf.subarray(IVF_FRAME_HEADER_LEN + size);
      out.push({
        data: payload,
        keyframe: av1HasSequenceHeader(payload),
        nalTypes: av1ObuTypes(payload),
      });
    }
    return out;
  }

  flush(): SplitUnit | null {
    if (!this.headerSeen || this.buf.length < IVF_FRAME_HEADER_LEN) return null;
    const size = this.buf.readUInt32LE(0);
    if (this.buf.length < IVF_FRAME_HEADER_LEN + size) return null;
    const payload = Buffer.from(this.buf.subarray(IVF_FRAME_HEADER_LEN, IVF_FRAME_HEADER_LEN + size));
    this.buf = Buffer.alloc(0);
    return { data: payload, keyframe: av1HasSequenceHeader(payload), nalTypes: av1ObuTypes(payload) };
  }
}

// ---------------------------------------------------------------------------
// Standalone helpers (also used by tests / browser-side parsers)
// ---------------------------------------------------------------------------

/** Split a complete Annex-B buffer into access units (final-flush semantics). */
export function splitAnnexBAccessUnits(buf: Buffer, codec: "h264" | "h265"): SplitUnit[] {
  const s = codec === "h264" ? new AnnexBFrameSplitter("h264") : new HevcAnnexBFrameSplitter();
  const out = s.push(buf);
  const tail = s.flush();
  if (tail) out.push(tail);
  return out;
}

export { annexBSpans as _annexBSpansForTest };
