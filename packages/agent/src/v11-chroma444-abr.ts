/**
 * YoYoRemote v11 — 4:4:4 / 10-bit HDR colour pipeline, GPU quirk engine,
 * GoogCC-style congestion control, and 5-stage QoS telemetry.
 *
 * Clean-room implementation of the UU Remote 4.50 behaviours evidenced in
 * `.re/evidence/v11/01-444-hdr-quirks.md` (negotiation tuple, pixel
 * surfaces, HDR meta struct, ConfigUtils matcher, shipped quirk rules,
 * probe-cache refusal) and `.re/evidence/v11/07-perf-gcc-hud.md`
 * (TrendlineEstimator + LinkPressureDetector + loss band + UnifiedAimd,
 * SetBitRate tiers / 8.1 Mbps factory start, 350-frame dropper,
 * 600 ms keyframe floor, 5-stage QoS reductions). Numeric controller
 * constants that are code immediates in UU are YoYo starting tunes and
 * are labelled as such; shapes and named gates are parity.
 *
 * Invariants mirrored from the evidence:
 *  1. `h264_requires_420_8bit`: HW H.264 is pruned to (420, 8-bit) at
 *     probe/negotiation time; the only 4:4:4 H.264 path is software
 *     (`libx264`+`yuv444p`/`high444`, or `libx264rgb`).
 *  2. 4:4:4 needs a real 444 surface end-to-end (AYUV/Y410/I444);
 *     silent chroma downconversion is an error, never a fallback.
 *  3. Quirk matcher: a rule fires iff `enable` and every present matcher
 *     field matches (regex search on string lists, inclusive year
 *     range); invalid regexes are skipped, not fatal.
 *  4. SW-only probe results are never written to the HW capability
 *     cache, so the next start re-probes (UU refusal string kept).
 *  5. Random (non-congestion) loss never cuts the rate alone
 *     (`BweRandomLossNoBackoff`); forced IDRs are floored at 600 ms.
 *  6. The pacer delays, the frame dropper drops: admission is capped
 *     at 350 queued frames and keyframes/RTX are never dropped.
 */

import { spawnSync } from "node:child_process";

// ---------------------------------------------------------------------------
// 1. Colour pipeline negotiation (UU-parity tuple)
// ---------------------------------------------------------------------------

export type V11Codec = "h264" | "h265" | "av1";
export type V11ChromaSampling = "420" | "444";
export type V11BitDepthMinus8 = 0 | 2;
export type V11ColorEncodingName = "bt601" | "bt709" | "bt2020";
export type V11PixelFormat = "NV12" | "P010" | "Y410" | "AYUV" | "I444";
export type V11NegotiationMode = "hardware" | "software";

/** Exact UU HDR-meta struct fields (evidence §1.4). Coordinates are xy chromaticities. */
export interface V11HdrMeta {
  red: [number, number];
  green: [number, number];
  blue: [number, number];
  whitePoint: [number, number];
  /** nits */
  luminanceMin: number;
  /** nits */
  luminanceMax: number;
  /** MaxFALL, nits */
  maxFullFrameLuminance: number;
  bitsPerColor: 8 | 10;
}

/** BT.2020 primaries, D65 white; 1000-nit PQ mastering default. */
export const DEFAULT_HDR_META: V11HdrMeta = {
  red: [0.708, 0.292],
  green: [0.17, 0.797],
  blue: [0.131, 0.046],
  whitePoint: [0.3127, 0.329],
  luminanceMin: 0.005,
  luminanceMax: 1000,
  maxFullFrameLuminance: 400,
  bitsPerColor: 10,
};

/**
 * The negotiated colour pipeline tuple. First eight fields are the
 * UU-parity axes (codec, chroma_sampling, bit_depth_minus8, hdr,
 * color_encoding, full_range, pixel_format, hdr_meta); the rest are
 * derived conveniences (absolute bit depth, encoder, surface mapping).
 */
export interface NegotiatedColorPipeline {
  codec: V11Codec;
  chromaSampling: V11ChromaSampling;
  bitDepthMinus8: V11BitDepthMinus8;
  hdr: boolean;
  colorEncoding: V11ColorEncodingName;
  fullRange: boolean;
  pixelFormat: V11PixelFormat;
  hdrMeta?: V11HdrMeta;
  /** Absolute bit depth, derived: bitDepthMinus8 + 8. */
  bitDepth: 8 | 10;
  mode: V11NegotiationMode;
  vendor: string;
  /** ffmpeg `-c:v` encoder name for this tuple. */
  ffmpegEncoder: string;
  /** ffmpeg `-pix_fmt` for this tuple. */
  ffmpegPixFmt: string;
}

/** What a caller (session want / peer caps) asks for; everything optional except what negotiation defaults. */
export interface ColorPipelineWant {
  codec?: V11Codec | string;
  chromaSampling?: V11ChromaSampling | 420 | 444 | string;
  bitDepthMinus8?: V11BitDepthMinus8 | number;
  bitDepth?: 8 | 10 | number;
  hdr?: boolean;
  colorEncoding?: V11ColorEncodingName | string;
  fullRange?: boolean;
  pixelFormat?: V11PixelFormat | string;
  hdrMeta?: V11HdrMeta;
  mode?: V11NegotiationMode | string;
  vendor?: string;
  /** Explicit ffmpeg encoder override, e.g. "libx264rgb". */
  encoder?: string;
  /** PQ/HLG signalling choice when hdr is on (default pq). */
  transfer?: "pq" | "hlg" | string;
  /** A cached probe row already proved this exact tuple (UU prune override). */
  probedOk?: boolean;
}

export type NegotiateResult =
  | { ok: true; negotiated: NegotiatedColorPipeline; warnings: string[] }
  | { ok: false; reason: string; errors: string[]; negotiated?: undefined };

export interface ColorPipelineNegotiatorOptions {
  mode?: V11NegotiationMode;
  vendor?: string;
  /** When set, only this chroma is offered for HW H.264 (default factory: "420"). */
}

export function normalizeChromaSampling(raw: unknown): V11ChromaSampling {
  if (raw === 420 || raw === "420" || raw === "4:2:0" || raw === "42") return "420";
  if (raw === 444 || raw === "444" || raw === "4:4:4" || raw === "44") return "444";
  throw new Error(
    `unsupported chroma_sampling ${JSON.stringify(raw)} (expected "420"|"444"; ` +
      `4:2:2 is parse vocabulary only, no encoder support is evidenced)`,
  );
}

export function normalizeBitDepthMinus8(want: ColorPipelineWant): V11BitDepthMinus8 {
  if (want.bitDepthMinus8 !== undefined) {
    if (want.bitDepthMinus8 === 0 || want.bitDepthMinus8 === 2) return want.bitDepthMinus8;
    throw new Error(`unsupported bit_depth_minus8 ${want.bitDepthMinus8} (expected 0|2)`);
  }
  if (want.bitDepth !== undefined) {
    if (want.bitDepth === 8) return 0;
    if (want.bitDepth === 10) return 2;
    throw new Error(`unsupported bitDepth ${want.bitDepth} (expected 8|10)`);
  }
  return 0;
}

/**
 * DXGI/surface pixel format for a (chroma, depth) pair.
 * (420,8)->NV12, (420,10)->P010, (444,8)->AYUV (HW) / I444 (SW planar),
 * (444,10)->Y410 (HW) / I444 (SW planar).
 */
export function pixelFormatForSurface(
  chromaSampling: V11ChromaSampling,
  bitDepthMinus8: V11BitDepthMinus8,
  mode: V11NegotiationMode = "hardware",
): V11PixelFormat {
  if (chromaSampling === "444") {
    if (mode === "software") return "I444";
    return bitDepthMinus8 === 2 ? "Y410" : "AYUV";
  }
  return bitDepthMinus8 === 2 ? "P010" : "NV12";
}

const SURFACE_COMPAT: Record<string, V11PixelFormat[]> = {
  "420/0": ["NV12"],
  "420/2": ["P010"],
  "444/0": ["AYUV", "I444"],
  "444/2": ["Y410", "I444"],
};

const SOFTWARE_ENCODERS: Record<V11Codec, string> = {
  h264: "libx264",
  h265: "libx265",
  av1: "libsvtav1",
};

const HW_ENCODERS: Record<string, Record<V11Codec, string>> = {
  nvenc: { h264: "h264_nvenc", h265: "hevc_nvenc", av1: "av1_nvenc" },
  qsv: { h264: "h264_qsv", h265: "hevc_qsv", av1: "av1_qsv" },
  amf: { h264: "h264_amf", h265: "hevc_amf", av1: "" },
  vaapi: { h264: "h264_vaapi", h265: "hevc_vaapi", av1: "av1_vaapi" },
  videotoolbox: { h264: "h264_videotoolbox", h265: "hevc_videotoolbox", av1: "" },
  vulkan: { h264: "h264_vulkan", h265: "hevc_vulkan", av1: "av1_vulkan" },
};

export function ffmpegEncoderFor(codec: V11Codec, vendor: string): string {
  if (vendor === "software") return SOFTWARE_ENCODERS[codec];
  const enc = HW_ENCODERS[vendor]?.[codec];
  if (!enc) {
    throw new Error(
      `no encoder for codec "${codec}" on vendor "${vendor}" ` +
        `(amf/videotoolbox have no AV1 encode; use nvenc|qsv|vaapi|software)`,
    );
  }
  return enc;
}

/** ffmpeg `-pix_fmt` for a negotiated tuple (surface formats differ per vendor family). */
export function ffmpegPixFmtFor(neg: NegotiatedColorPipeline): string {
  if (neg.ffmpegEncoder === "libx264rgb") return "gbrp";
  const depth10 = neg.bitDepthMinus8 === 2;
  if (neg.chromaSampling === "444") return depth10 ? "yuv444p10le" : "yuv444p";
  if (depth10) {
    // Task-parity 10-bit HDR path is yuv420p10le; HW NVENC/VAAPI/Vulkan surfaces are p010le.
    return (neg.vendor === "nvenc" || neg.vendor === "vaapi" || neg.vendor === "vulkan") && neg.mode === "hardware"
      ? "p010le"
      : "yuv420p10le";
  }
  return neg.mode === "hardware" && neg.vendor !== "software" ? "nv12" : "yuv420p";
}

/** x265 `master-display=` payload from an HDR meta struct (xy and luminance in 1e-4 units). */
export function masteringDisplayString(meta: V11HdrMeta): string {
  const xy = (p: [number, number]) => `(${Math.round(p[0] * 10000)},${Math.round(p[1] * 10000)})`;
  const lMin = meta.luminanceMin > 0 ? Math.round(meta.luminanceMin * 10000) : 50;
  const lMax = Math.round(meta.luminanceMax * 10000);
  return `G${xy(meta.green)}B${xy(meta.blue)}R${xy(meta.red)}WP${xy(meta.whitePoint)}L(${lMin},${lMax})`;
}

function validateHdrMeta(meta: V11HdrMeta): string[] {
  const errors: string[] = [];
  for (const k of ["red", "green", "blue", "whitePoint"] as const) {
    const v = meta[k];
    if (!Array.isArray(v) || v.length !== 2 || !v.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) {
      errors.push(`hdr_meta.${k} must be [x,y] chromaticities in [0,1]`);
    }
  }
  if (!Number.isFinite(meta.luminanceMin) || meta.luminanceMin < 0) {
    errors.push("hdr_meta.luminanceMin must be a finite number >= 0");
  }
  if (!Number.isFinite(meta.luminanceMax) || meta.luminanceMax <= 0) {
    errors.push("hdr_meta.luminanceMax must be a finite number > 0");
  }
  if (Number.isFinite(meta.luminanceMin) && Number.isFinite(meta.luminanceMax) && meta.luminanceMax < meta.luminanceMin) {
    errors.push("hdr_meta.luminanceMax must be >= luminanceMin");
  }
  if (!Number.isFinite(meta.maxFullFrameLuminance) || meta.maxFullFrameLuminance < 0) {
    errors.push("hdr_meta.maxFullFrameLuminance must be a finite number >= 0");
  }
  if (meta.bitsPerColor !== 8 && meta.bitsPerColor !== 10) {
    errors.push("hdr_meta.bitsPerColor must be 8|10");
  }
  return errors;
}

export class ColorPipelineNegotiator {
  readonly mode: V11NegotiationMode;
  readonly vendor: string;

  constructor(opts: ColorPipelineNegotiatorOptions = {}) {
    this.mode = opts.mode ?? "hardware";
    this.vendor = opts.vendor ?? (this.mode === "software" ? "software" : "nvenc");
  }

  /**
   * Validate a want against the UU hard gates without building a tuple.
   * Returns error tokens; the HW-H.264 prune token is exactly
   * `h264_requires_420_8bit` (detector string, evidence §1.1).
   */
  validate(want: ColorPipelineWant): string[] {
    const errors: string[] = [];
    let chroma: V11ChromaSampling;
    let depthMinus8: V11BitDepthMinus8;
    try {
      chroma = normalizeChromaSampling(want.chromaSampling ?? "420");
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      return errors;
    }
    try {
      depthMinus8 = normalizeBitDepthMinus8(want);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      return errors;
    }
    const codec = (want.codec ?? "h264") as V11Codec;
    if (codec !== "h264" && codec !== "h265" && codec !== "av1") {
      errors.push(`unsupported codec ${JSON.stringify(want.codec)} (expected h264|h265|av1)`);
      return errors;
    }
    const mode = (want.mode ?? this.mode) as V11NegotiationMode;
    const vendor = want.vendor ?? (mode === "software" ? "software" : this.vendor);
    const software444H264 =
      codec === "h264" && mode === "software" && chroma === "444" && depthMinus8 === 0 &&
      (want.encoder === undefined || want.encoder === "libx264" || want.encoder === "libx264rgb");
    if (codec === "h264" && !(chroma === "420" && depthMinus8 === 0) && !software444H264 && !want.probedOk) {
      errors.push("h264_requires_420_8bit");
    }
    if (
      codec === "h264" && mode === "software" && chroma === "444" && depthMinus8 === 2 && !want.probedOk &&
      !errors.includes("h264_requires_420_8bit")
    ) {
      // libx264 high444 10-bit exists but is not the evidenced SW True-Color path (8-bit).
      errors.push("h264_requires_420_8bit");
    }
    if (want.pixelFormat !== undefined) {
      const pf = String(want.pixelFormat).toUpperCase() as V11PixelFormat;
      const compat = SURFACE_COMPAT[`${chromaSamplingKey(chroma)}/${depthMinus8}`] ?? [];
      if (!compat.includes(pf)) {
        errors.push(
          `pixel_format_mismatch: surface ${pf} cannot carry chroma ${chroma} bit_depth_minus8 ${depthMinus8}`,
        );
      }
    }
    if (want.hdrMeta) errors.push(...validateHdrMeta(want.hdrMeta));
    if (codec === "av1" && chroma === "444" && vendor === "software") {
      errors.push("av1_444_unsupported_by_svt (software AV1 4:4:4 has no evidenced encoder; use h265 or HW AV1)");
    }
    return errors;
  }

  /** Negotiate a want into a full UU-parity tuple, or refuse with the prune reason. */
  negotiate(want: ColorPipelineWant = {}): NegotiateResult {
    const errors = this.validate(want);
    if (errors.length > 0) {
      return { ok: false, reason: errors[0], errors };
    }
    const warnings: string[] = [];
    const codec = (want.codec ?? "h264") as V11Codec;
    const chromaSampling = normalizeChromaSampling(want.chromaSampling ?? "420");
    const bitDepthMinus8 = normalizeBitDepthMinus8(want);
    const mode = (want.mode ?? this.mode) as V11NegotiationMode;
    const vendor = want.vendor ?? (mode === "software" ? "software" : this.vendor);
    const hdr = want.hdr ?? false;

    let colorEncoding = (want.colorEncoding ?? (hdr || bitDepthMinus8 === 2 ? "bt2020" : "bt709")) as V11ColorEncodingName;
    if (colorEncoding !== "bt601" && colorEncoding !== "bt709" && colorEncoding !== "bt2020") {
      return { ok: false, reason: `unsupported color_encoding ${JSON.stringify(want.colorEncoding)}`, errors: [`unsupported color_encoding ${JSON.stringify(want.colorEncoding)}`] };
    }
    if (hdr && colorEncoding !== "bt2020") {
      warnings.push(`hdr forces bt2020 primaries (was ${colorEncoding})`);
      colorEncoding = "bt2020";
    }
    const fullRange = want.fullRange ?? false;
    if (hdr && fullRange) {
      warnings.push("hdr with full range: BT.2020/PQ on the wire is normally limited range");
    }

    let hdrMeta = want.hdrMeta;
    if (hdr && !hdrMeta) {
      hdrMeta = { ...DEFAULT_HDR_META, bitsPerColor: bitDepthMinus8 === 2 ? 10 : 8 };
      warnings.push("hdr without hdr_meta: filled BT.2020/PQ default mastering metadata");
    }
    if (hdrMeta && hdrMeta.bitsPerColor - 8 !== bitDepthMinus8) {
      return {
        ok: false,
        reason: `hdr_meta.bits_per_color_mismatch: meta ${hdrMeta.bitsPerColor}-bit vs bit_depth_minus8 ${bitDepthMinus8}`,
        errors: [`hdr_meta.bitsPerColor ${hdrMeta.bitsPerColor} does not match bit_depth_minus8 ${bitDepthMinus8}`],
      };
    }

    const pixelFormat = (want.pixelFormat
      ? String(want.pixelFormat).toUpperCase()
      : pixelFormatForSurface(chromaSampling, bitDepthMinus8, mode)) as V11PixelFormat;

    let ffmpegEncoder: string;
    try {
      ffmpegEncoder = want.encoder ?? ffmpegEncoderFor(codec, vendor);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, reason: msg, errors: [msg] };
    }

    const negotiated: NegotiatedColorPipeline = {
      codec,
      chromaSampling,
      bitDepthMinus8,
      hdr,
      colorEncoding,
      fullRange,
      pixelFormat,
      hdrMeta,
      bitDepth: bitDepthMinus8 === 2 ? 10 : 8,
      mode,
      vendor,
      ffmpegEncoder,
      ffmpegPixFmt: "",
    };
    negotiated.ffmpegPixFmt = ffmpegPixFmtFor(negotiated);
    return { ok: true, negotiated, warnings };
  }

  /** Dual-negotiate: intersect local and remote wants (UU dual-negotiate shape), then negotiate. */
  dualNegotiate(local: ColorPipelineWant, remote: ColorPipelineWant): NegotiateResult {
    const codec = (local.codec ?? "h264") as V11Codec;
    if (remote.codec !== undefined && remote.codec !== codec) {
      return { ok: false, reason: `codec_mismatch: local ${codec} vs remote ${remote.codec}`, errors: [`codec_mismatch`] };
    }
    const chromaOf = (w: ColorPipelineWant) => (w.chromaSampling === undefined ? "420" : normalizeChromaSampling(w.chromaSampling));
    const chromaSampling: V11ChromaSampling = chromaOf(local) === "444" && chromaOf(remote) === "444" ? "444" : "420";
    const depthOf = (w: ColorPipelineWant) => normalizeBitDepthMinus8(w);
    const bitDepthMinus8 = (Math.min(depthOf(local), depthOf(remote)) === 2 ? 2 : 0) as V11BitDepthMinus8;
    const hdr = (local.hdr ?? false) && (remote.hdr ?? false);
    const fullRange = (local.fullRange ?? false) && (remote.fullRange ?? false);
    return this.negotiate({
      ...local,
      codec,
      chromaSampling,
      bitDepthMinus8,
      hdr,
      fullRange,
      colorEncoding: hdr ? "bt2020" : (local.colorEncoding ?? remote.colorEncoding),
      pixelFormat: undefined,
      hdrMeta: local.hdrMeta ?? remote.hdrMeta,
    });
  }

  pixelFormatFor(chromaSampling: V11ChromaSampling, bitDepthMinus8: V11BitDepthMinus8, mode?: V11NegotiationMode): V11PixelFormat {
    return pixelFormatForSurface(chromaSampling, bitDepthMinus8, mode ?? this.mode);
  }

  buildChromaHdrFfmpegArgs(negotiated: NegotiatedColorPipeline, opts: BuildChromaHdrFfmpegArgsOptions = {}): string[] {
    return buildChromaHdrFfmpegArgs(negotiated, opts);
  }
}

// ---------------------------------------------------------------------------
// Agent session color negotiation helpers (HW binding, codec promotion, wire reply)
// ---------------------------------------------------------------------------

export interface HwSelectionLike {
  candidate: {
    vendor: string;
    software?: boolean;
  };
}

/**
 * Derive ColorPipelineNegotiator options from an active v13 hardware encoder
 * selection. Preserves software fallback when selection is absent or software.
 */
export function negotiatorOptionsFromHwSelection(
  hwSel: HwSelectionLike | null | undefined,
): ColorPipelineNegotiatorOptions {
  if (
    hwSel &&
    hwSel.candidate &&
    !hwSel.candidate.software &&
    typeof hwSel.candidate.vendor === "string" &&
    hwSel.candidate.vendor !== "" &&
    hwSel.candidate.vendor !== "software"
  ) {
    return { mode: "hardware", vendor: hwSel.candidate.vendor };
  }
  return { mode: "software", vendor: "software" };
}

function normalizeLiveColorCodec(raw: unknown): V11Codec | null {
  if (typeof raw !== "string") return null;
  const c = raw.trim().toLowerCase();
  if (c === "h264" || c === "avc") return "h264";
  if (c === "h265" || c === "hevc") return "h265";
  if (c === "av1") return "av1";
  return null;
}

export interface ResolveTargetColorCodecOptions {
  requestedCodec?: unknown;
  sessionCodec?: unknown;
  chromaSampling?: unknown;
  bitDepthMinus8?: unknown;
  hdr?: unknown;
  mode: V11NegotiationMode;
}

/**
 * Resolve a live codec (`h264` | `h265` | `av1`) for an inbound color config
 * request. Switches away from `tile` / incompatible codecs and promotes
 * `h264` -> `h265` before negotiation whenever 10-bit HDR or hardware 4:4:4
 * is requested (since HW H.264 is gated to 4:2:0 8-bit).
 */
export function resolveTargetColorCodec(opts: ResolveTargetColorCodecOptions): V11Codec {
  let codec: V11Codec =
    normalizeLiveColorCodec(opts.requestedCodec) ??
    normalizeLiveColorCodec(opts.sessionCodec) ??
    "h264";

  const wants10BitOrHdr = opts.hdr === true || opts.bitDepthMinus8 === 2;
  const wants444 =
    opts.chromaSampling === "444" ||
    opts.chromaSampling === "4:4:4" ||
    opts.chromaSampling === 444;

  if (codec === "h264" && (wants10BitOrHdr || (wants444 && opts.mode === "hardware"))) {
    codec = "h265";
  }
  return codec;
}

export interface NegotiateColorWithFallbackResult {
  negotiated: NegotiatedColorPipeline;
  fallbackUsed: boolean;
  rejectedReason?: string;
  warnings: string[];
}

/**
 * Negotiate a color pipeline want with automatic codec promotion and
 * guaranteed safe fallback so the agent always has an effective tuple to
 * apply and report back in its `media.color.config` reply.
 */
export function negotiateColorConfigWithFallback(
  negotiator: ColorPipelineNegotiator,
  want: ColorPipelineWant,
  opts: { sessionCodec?: unknown; currentNegotiated?: NegotiatedColorPipeline | null } = {},
): NegotiateColorWithFallbackResult {
  const targetCodec = resolveTargetColorCodec({
    requestedCodec: want.codec,
    sessionCodec: opts.sessionCodec,
    chromaSampling: want.chromaSampling,
    bitDepthMinus8: want.bitDepthMinus8,
    hdr: want.hdr,
    mode: negotiator.mode,
  });

  const primary = negotiator.negotiate({
    ...want,
    codec: targetCodec,
  });
  if (primary.ok) {
    return {
      negotiated: primary.negotiated,
      fallbackUsed: false,
      warnings: primary.warnings,
    };
  }

  // Fallback 1: retry without an explicit surface pixelFormat in case only
  // the requested surface format conflicted with the negotiated mode.
  if (want.pixelFormat !== undefined) {
    const retryNoPix = negotiator.negotiate({
      ...want,
      codec: targetCodec,
      pixelFormat: undefined,
    });
    if (retryNoPix.ok) {
      return {
        negotiated: retryNoPix.negotiated,
        fallbackUsed: true,
        rejectedReason: primary.reason,
        warnings: retryNoPix.warnings,
      };
    }
  }

  // Fallback 2: preserve current negotiated tuple if compatible with current negotiator.
  if (opts.currentNegotiated) {
    const keepCurrent = negotiator.negotiate({
      codec: opts.currentNegotiated.codec,
      chromaSampling: opts.currentNegotiated.chromaSampling,
      bitDepthMinus8: opts.currentNegotiated.bitDepthMinus8,
      hdr: opts.currentNegotiated.hdr,
      colorEncoding: opts.currentNegotiated.colorEncoding,
      fullRange: opts.currentNegotiated.fullRange,
      hdrMeta: opts.currentNegotiated.hdrMeta,
    });
    if (keepCurrent.ok) {
      return {
        negotiated: keepCurrent.negotiated,
        fallbackUsed: true,
        rejectedReason: primary.reason,
        warnings: keepCurrent.warnings,
      };
    }
  }

  // Fallback 3: safe 4:2:0 8-bit SDR tuple on targetCodec, then h265, then h264.
  for (const fbCodec of [targetCodec, "h265" as V11Codec, "h264" as V11Codec]) {
    const safe = negotiator.negotiate({
      codec: fbCodec,
      chromaSampling: "420",
      bitDepthMinus8: 0,
      hdr: false,
      colorEncoding: "bt709",
      fullRange: false,
    });
    if (safe.ok) {
      return {
        negotiated: safe.negotiated,
        fallbackUsed: true,
        rejectedReason: primary.reason,
        warnings: safe.warnings,
      };
    }
  }

  // Ultimate guarantee: software H.264 4:2:0 8-bit SDR.
  const swFallback = new ColorPipelineNegotiator({ mode: "software", vendor: "software" }).negotiate({
    codec: "h264",
    chromaSampling: "420",
    bitDepthMinus8: 0,
    hdr: false,
    colorEncoding: "bt709",
    fullRange: false,
  });
  return {
    negotiated: (swFallback as { ok: true; negotiated: NegotiatedColorPipeline; warnings: string[] }).negotiated,
    fallbackUsed: true,
    rejectedReason: primary.reason,
    warnings: [],
  };
}

/**
 * Build a protocol-valid `V11MediaColorConfigMsg` reply for the wire
 * (converting `[x, y]` chromaticity pairs to `{ x, y }` objects expected by
 * `isV11MediaColorConfigMsg`).
 */
export function buildV11MediaColorConfigReply(
  roomId: string,
  neg: NegotiatedColorPipeline,
): Record<string, unknown> {
  const hdrMeta = neg.hdrMeta
    ? {
        red: { x: neg.hdrMeta.red[0], y: neg.hdrMeta.red[1] },
        green: { x: neg.hdrMeta.green[0], y: neg.hdrMeta.green[1] },
        blue: { x: neg.hdrMeta.blue[0], y: neg.hdrMeta.blue[1] },
        whitePoint: { x: neg.hdrMeta.whitePoint[0], y: neg.hdrMeta.whitePoint[1] },
        luminanceMin: neg.hdrMeta.luminanceMin,
        luminanceMax: neg.hdrMeta.luminanceMax,
        maxFullFrameLuminance: neg.hdrMeta.maxFullFrameLuminance,
        bitsPerColor: neg.hdrMeta.bitsPerColor,
      }
    : undefined;
  return {
    v: 1,
    type: "media.color.config",
    roomId,
    chromaSampling: neg.chromaSampling,
    bitDepthMinus8: neg.bitDepthMinus8,
    hdr: neg.hdr,
    colorEncoding: neg.colorEncoding,
    fullRange: neg.fullRange,
    pixelFormat: neg.pixelFormat,
    codec: neg.codec,
    ...(hdrMeta ? { hdrMeta } : {}),
  };
}

function chromaSamplingKey(c: V11ChromaSampling): string {
  return c;
}

// ---------------------------------------------------------------------------
// buildChromaHdrFfmpegArgs — exact ffmpeg argv for a negotiated tuple
// ---------------------------------------------------------------------------

export interface BuildChromaHdrFfmpegArgsOptions {
  width?: number;
  height?: number;
  fps?: number;
  /** Target/VBV bitrate in bps (1 s VBV). Default 8,100,000 (factory start). */
  bitrateBps?: number;
  frames?: number;
  input?: "lavfi" | "rawvideo";
  inputPixFmt?: string;
  output?: string;
  /** "pq" (default when hdr) | "hlg" | explicit trc override. */
  transfer?: string;
  vaapiDevice?: string;
  gop?: number;
}

/**
 * Build the exact ffmpeg argv for a negotiated colour pipeline.
 *
 * Shape: input (lavfi testsrc2 or rawvideo rgba) -> `format=<pix>` ->
 * encoder (software: libx264/libx264rgb/libx265/libsvtav1 with
 * zerolatency settings, `-bf 0`, GOP = clamped fps; HW vendor encoders
 * by name) -> `-pix_fmt` (planar/surface fmt; skipped for vaapi whose
 * hwupload filter owns it) -> colour tagging
 * (`-color_primaries/-color_trc/-colorspace/-color_range`; HDR10 =
 * bt2020 + smpte2084 + bt2020nc) -> `-f h264|hevc|ivf` output.
 *
 * Profiles: software H.264 4:4:4 -> `high444`; software H.264 10-bit
 * -> `high10`; software HEVC 10-bit -> `main10`, 4:4:4/10 -> `main444-10`.
 * HDR mastering/Class SEI rides `-x265-params` on libx265.
 *
 * Throws `h264_requires_420_8bit` for HW H.264 non-(420,8) tuples so
 * un-probed 444/10-bit H.264 can never silently reach an encoder.
 */
export function buildChromaHdrFfmpegArgs(
  neg: NegotiatedColorPipeline,
  opts: BuildChromaHdrFfmpegArgsOptions = {},
): string[] {
  const width = opts.width ?? 1920;
  const height = opts.height ?? 1080;
  const fps = opts.fps ?? 60;
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new RangeError(`width/height must be positive, got ${width}x${height}`);
  }
  if (!Number.isFinite(fps) || fps <= 0) throw new RangeError(`fps must be positive, got ${fps}`);
  const bitrateBps = Math.round(opts.bitrateBps ?? 8_100_000);
  if (!Number.isFinite(bitrateBps) || bitrateBps <= 0) {
    throw new RangeError(`bitrateBps must be positive, got ${opts.bitrateBps}`);
  }
  const gop = opts.gop ?? Math.min(120, Math.max(30, Math.round(fps)));

  const software444H264 =
    neg.codec === "h264" && neg.mode === "software" && neg.chromaSampling === "444" && neg.bitDepthMinus8 === 0;
  if (neg.codec === "h264" && !(neg.chromaSampling === "420" && neg.bitDepthMinus8 === 0) && !software444H264) {
    throw new Error(
      "h264_requires_420_8bit: HW H.264 non-(420,8) tuples are pruned at probe time; " +
        "software 4:4:4 H.264 uses libx264/libx264rgb with yuv444p/high444",
    );
  }
  if (neg.codec === "av1" && neg.chromaSampling === "444" && neg.vendor === "software") {
    throw new Error("av1_444_unsupported_by_svt: software AV1 4:4:4 has no evidenced encoder; use h265 or HW AV1");
  }

  const enc = neg.ffmpegEncoder;
  const pixFmt = neg.ffmpegPixFmt || ffmpegPixFmtFor(neg);
  const args: string[] = ["-hide_banner", "-loglevel", "error"];

  if (neg.vendor === "vaapi") args.push("-vaapi_device", opts.vaapiDevice ?? "/dev/dri/renderD128");

  const input = opts.input ?? "lavfi";
  const inputPixFmt = opts.inputPixFmt ?? "rgba";
  if (input === "lavfi") {
    args.push("-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=${fps}`);
  } else {
    args.push("-f", "rawvideo", "-pix_fmt", inputPixFmt, "-s", `${width}x${height}`, "-r", String(fps), "-i", "pipe:0");
  }
  if (neg.vendor === "vaapi") {
    args.push("-vf", `format=${neg.mode === "hardware" ? pixFmt : pixFmt},hwupload`);
  } else if (!(input === "rawvideo" && inputPixFmt === pixFmt)) {
    args.push("-vf", `format=${pixFmt}`);
  }

  args.push("-an", "-c:v", enc);

  // Per-encoder latency block (software tunes are real-ffmpeg-verified;
  // HW names are the UU vendor families).
  const x265Params: string[] = [];
  switch (enc) {
    case "libx264":
      args.push("-preset", "ultrafast", "-tune", "zerolatency");
      break;
    case "libx264rgb":
      args.push("-preset", "ultrafast", "-tune", "zerolatency");
      break;
    case "libx265": {
      args.push("-preset", "ultrafast", "-tune", "zerolatency");
      x265Params.push("scenecut=0", "repeat-headers=1", "bframes=0");
      if (neg.hdr) {
        const meta = neg.hdrMeta ?? DEFAULT_HDR_META;
        x265Params.push(
          `master-display=${masteringDisplayString(meta)}`,
          `max-cll=${Math.round(meta.luminanceMax)}`,
          `max-fall=${Math.round(meta.maxFullFrameLuminance)}`,
        );
      }
      break;
    }
    case "libsvtav1":
      args.push("-preset", "10");
      break;
    case "h264_nvenc":
    case "hevc_nvenc":
    case "av1_nvenc":
      args.push("-preset", "p1", "-tune", "ull", "-rc", "cbr");
      break;
    case "h264_qsv":
    case "hevc_qsv":
    case "av1_qsv":
      args.push("-preset", "veryfast", "-async_depth", "1");
      break;
    case "h264_amf":
    case "hevc_amf":
      args.push("-quality", "speed", "-usage", "ultralowlatency", "-rc", "cbr");
      break;
    case "h264_vaapi":
    case "hevc_vaapi":
    case "av1_vaapi":
      args.push("-rc_mode", "CBR", "-async_depth", "1");
      if (neg.codec === "h265" && neg.hdr) args.push("-sei", "hdr");
      break;
    case "h264_videotoolbox":
    case "hevc_videotoolbox":
      args.push("-realtime", "1");
      break;
    default:
      break;
  }

  // Profile (software encoders only; HW drivers derive it from the surface).
  if (neg.vendor === "software") {
    if (neg.codec === "h264") {
      if (neg.chromaSampling === "444") args.push("-profile:v", "high444");
      else if (neg.bitDepthMinus8 === 2) args.push("-profile:v", "high10");
    } else if (neg.codec === "h265") {
      if (neg.chromaSampling === "444" && neg.bitDepthMinus8 === 2) args.push("-profile:v", "main444-10");
      else if (neg.chromaSampling === "444") args.push("-profile:v", "main444-8");
      else if (neg.bitDepthMinus8 === 2) args.push("-profile:v", "main10");
    }
  }

  args.push("-b:v", String(bitrateBps));
  // libsvtav1 rejects CBR/-maxrate in random-access mode: capped VBR.
  if (enc !== "libsvtav1") args.push("-maxrate", String(bitrateBps));
  args.push("-bufsize", String(bitrateBps));
  args.push("-bf", "0", "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0");

  if (x265Params.length > 0) args.push("-x265-params", x265Params.join(":"));

  if (neg.vendor !== "vaapi") args.push("-pix_fmt", pixFmt);

  // Colour tagging: primaries from the tuple; HDR10 = bt2020/smpte2084/bt2020nc.
  const primaries = neg.colorEncoding;
  let trc: string;
  if (opts.transfer !== undefined) {
    trc = opts.transfer === "hlg" ? "arib-std-b67" : opts.transfer === "pq" ? "smpte2084" : opts.transfer;
  } else if (neg.hdr) {
    trc = "smpte2084";
  } else if (primaries === "bt601") {
    trc = "bt601";
  } else {
    trc = "bt709";
  }
  const colorspace = primaries === "bt2020" ? "bt2020nc" : primaries;
  args.push(
    "-color_primaries", primaries,
    "-color_trc", trc,
    "-colorspace", colorspace,
    "-color_range", neg.fullRange ? "pc" : "tv",
  );

  if (opts.frames !== undefined) args.push("-frames:v", String(Math.round(opts.frames)));
  const outFmt = neg.codec === "h264" ? "h264" : neg.codec === "h265" ? "hevc" : "ivf";
  args.push("-f", outFmt, opts.output ?? "pipe:1");
  return args;
}

// ---------------------------------------------------------------------------
// 2. GPU quirk engine (UU ConfigUtils matcher + shipped rules + probe cache)
// ---------------------------------------------------------------------------

export type QuirkKey =
  | "disable_h265_codec"
  | "disable_nvenc_encoder"
  | "disable_amf_encoder"
  | "disable_qsv_encoder"
  | "disable_dxva"
  | "disable_nvdec_decoder"
  | "disable_amf_decoder"
  | "disable_onevpl_decoder"
  | "force_software_decoder"
  | "force_software_encoder"
  | "set_max_decoder_cap"
  | "nv_realtime_hags";

export const QUIRK_KEYS: readonly QuirkKey[] = [
  "disable_h265_codec",
  "disable_nvenc_encoder",
  "disable_amf_encoder",
  "disable_qsv_encoder",
  "disable_dxva",
  "disable_nvdec_decoder",
  "disable_amf_decoder",
  "disable_onevpl_decoder",
  "force_software_decoder",
  "force_software_encoder",
  "set_max_decoder_cap",
  "nv_realtime_hags",
];

/**
 * A generic limit-matcher rule (evidence §2.2). A rule fires iff
 * `enable` is not false and every present matcher field matches.
 * `drivers` is the task-alias of UU's `graphic_drivers`; `versions`
 * covers `streamer_versions`/`webrtc_versions`/`system_versions`
 * depending on the fact supplied. `driver_date_year` is an inclusive
 * [lower, upper] range (a bare number means an upper bound, matching
 * UU's `driver_date_year_upper` + implied lower bound).
 */
export interface QuirkRule {
  enable?: boolean;
  roles?: string[];
  platforms?: string[];
  graphic_cards?: string[];
  drivers?: string[];
  graphic_drivers?: string[];
  driver_date_year?: [number, number] | number | { lower?: number; upper?: number };
  driver_date_year_upper?: number;
  cpu_infos?: string[];
  brands?: string[];
  models?: string[];
  boards?: string[];
  board_platforms?: string[];
  hardwares?: string[];
  versions?: string[];
  streamer_versions?: string[];
  webrtc_versions?: string[];
  system_versions?: string[];
  /** Rule payload (e.g. nv_realtime_hags: "enabled"|"disabled"). */
  value?: unknown;
}

export type QuirkRulesConfig = Partial<Record<QuirkKey, QuirkRule[]>>;

/** Device facts probed on this endpoint (controller or agent side). */
export interface DeviceFacts {
  role?: string;
  platform?: string;
  /** GPU/card name string matched against `graphic_cards`. */
  graphicCard?: string;
  gpuName?: string;
  graphicDriver?: string;
  driver?: string;
  driverDateYear?: number;
  cpuInfo?: string;
  brand?: string;
  model?: string;
  board?: string;
  boardPlatform?: string;
  hardware?: string;
  streamerVersion?: string;
  webrtcVersion?: string;
  systemVersion?: string;
  version?: string;
  adapterId?: number;
  /** Adapter names for fingerprinting (GPU fingerprint `{} adapters`). */
  adapters?: string[];
  /** Whether Windows HAGS (hardware-accelerated GPU scheduling) is on. */
  hagsEnabled?: boolean;
}

export interface QuirksSnapshot {
  v: string;
  n: string;
  disable_h265_codec: boolean;
  disable_nvenc_encoder: boolean;
  disable_amf_encoder: boolean;
  disable_qsv_encoder: boolean;
  disable_dxva: boolean;
  disable_nvdec_decoder: boolean;
  disable_amf_decoder: boolean;
  disable_onevpl_decoder: boolean;
  force_software_decoder: boolean;
  force_software_encoder: boolean;
  set_max_decoder_cap: boolean;
  nv_realtime_hags: "not-set" | "enabled" | "disabled";
  /** Keys whose rules fired for these facts. */
  matched: QuirkKey[];
  gpuFingerprint: string;
}

/** UU's shipped `streamer-config.json`, verbatim values (evidence §2.1). */
export const UU_SHIPPED_QUIRK_RULES: QuirkRulesConfig = {
  disable_h265_codec: [
    {
      enable: true,
      roles: ["controller"],
      platforms: ["windows"],
      graphic_cards: [
        "GTX\\s*6",
        "GT\\s*6",
        "GTX\\s*7",
        "GT\\s*7",
        "GTX\\s*8",
        "GT\\s*8",
        "GTX\\s*9",
        "GT\\s*9",
        "NVIDIA\\s*QUADRO",
      ],
    },
  ],
  set_max_decoder_cap: [
    {
      enable: true,
      platforms: ["android"],
      brands: ["Lenovo"],
      models: ["TB371FC"],
    },
  ],
};

/**
 * Engine defaults: UU's shipped rules plus the hidden
 * `nv_realtime_hags` priority hint (Windows NVIDIA -> realtime;
 * applying it is best-effort and non-fatal without admin).
 */
export const DEFAULT_QUIRK_RULES: QuirkRulesConfig = {
  disable_h265_codec: UU_SHIPPED_QUIRK_RULES.disable_h265_codec,
  set_max_decoder_cap: UU_SHIPPED_QUIRK_RULES.set_max_decoder_cap,
  nv_realtime_hags: [
    {
      enable: true,
      platforms: ["windows"],
      graphic_cards: ["NVIDIA|GeForce|QUADRO"],
      value: "enabled",
    },
  ],
};

/** FNV-1a 64-bit fingerprint over adapter/driver identity; 16 lowercase hex chars. */
export function computeGpuFingerprint(facts: DeviceFacts): string {
  const parts = [
    facts.graphicCard ?? facts.gpuName ?? "",
    facts.graphicDriver ?? facts.driver ?? "",
    String(facts.adapterId ?? 0),
    ...(facts.adapters ?? []),
  ];
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const text = parts.join("|");
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i) & 0xff);
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/** UU telemetry form: `GPU fingerprint: {} adapters, hash={:016x}`. */
export function formatGpuFingerprint(facts: DeviceFacts): string {
  const n = facts.adapters?.length ?? 1;
  return `GPU fingerprint: ${n} adapters, hash=${computeGpuFingerprint(facts)}`;
}

const FACT_FOR_LIST: Record<string, (f: DeviceFacts) => string | undefined> = {
  roles: (f) => f.role,
  platforms: (f) => f.platform,
  graphic_cards: (f) => f.graphicCard ?? f.gpuName,
  drivers: (f) => f.graphicDriver ?? f.driver,
  graphic_drivers: (f) => f.graphicDriver ?? f.driver,
  cpu_infos: (f) => f.cpuInfo,
  brands: (f) => f.brand,
  models: (f) => f.model,
  boards: (f) => f.board,
  board_platforms: (f) => f.boardPlatform,
  hardwares: (f) => f.hardware,
  versions: (f) => f.streamerVersion ?? f.version,
  streamer_versions: (f) => f.streamerVersion ?? f.version,
  webrtc_versions: (f) => f.webrtcVersion,
  system_versions: (f) => f.systemVersion,
};

const LIST_FIELDS = Object.keys(FACT_FOR_LIST) as (keyof typeof FACT_FOR_LIST)[];

function cloneRules(rules: QuirkRulesConfig): QuirkRulesConfig {
  return JSON.parse(JSON.stringify(rules)) as QuirkRulesConfig;
}

export interface GpuProbeEntry {
  impl: string;
  codec: string;
  chromaSampling?: string;
  bitDepthMinus8?: number;
  ok: boolean;
  software?: boolean;
}

export interface GpuProbeCacheEntry {
  kind: "encoder" | "decoder";
  gpuFingerprint: string;
  adapterId: number;
  version: string;
  entries: GpuProbeEntry[];
  cachedAtMs: number;
}

export interface CacheProbeResult {
  cached: boolean;
  reason?: string;
  entry?: GpuProbeCacheEntry;
}

/**
 * Capability probe cache keyed by (gpu_fingerprint, adapter_id, version),
 * with UU's refusal intact: a probe with no hardware success (SW-only
 * fallback) is never cached, so the next start re-probes.
 */
export class GpuProbeCache {
  private readonly byKey = new Map<string, GpuProbeCacheEntry>();

  private key(kind: string, fingerprint: string, adapterId: number, version: string): string {
    return `${kind}:${fingerprint}:${adapterId}:${version}`;
  }

  cacheProbeResult(input: {
    kind: "encoder" | "decoder";
    gpuFingerprint: string;
    adapterId?: number;
    version?: string;
    entries: GpuProbeEntry[];
    nowMs?: number;
  }): CacheProbeResult {
    const adapterId = input.adapterId ?? 0;
    const version = input.version ?? "1";
    const hasHwSuccess = input.entries.some((e) => e.ok && !e.software);
    if (!hasHwSuccess) {
      const noun = input.kind === "encoder" ? "encoder" : "decoder";
      return {
        cached: false,
        reason: `${noun} probe produced only software fallback (no hardware success), skip writing cache to allow retry on next start`,
      };
    }
    const entry: GpuProbeCacheEntry = {
      kind: input.kind,
      gpuFingerprint: input.gpuFingerprint,
      adapterId,
      version,
      entries: input.entries.map((e) => ({ ...e })),
      cachedAtMs: input.nowMs ?? Date.now(),
    };
    this.byKey.set(this.key(entry.kind, entry.gpuFingerprint, entry.adapterId, entry.version), entry);
    return { cached: true, entry };
  }

  getCachedProbe(kind: "encoder" | "decoder", gpuFingerprint: string, adapterId = 0, version = "1"): GpuProbeCacheEntry | undefined {
    return this.byKey.get(this.key(kind, gpuFingerprint, adapterId, version));
  }

  invalidate(kind: "encoder" | "decoder", gpuFingerprint: string, adapterId = 0, version = "1"): boolean {
    return this.byKey.delete(this.key(kind, gpuFingerprint, adapterId, version));
  }

  clear(): void {
    this.byKey.clear();
  }

  get size(): number {
    return this.byKey.size;
  }

  toJson(): string {
    return JSON.stringify({ version: 1, entries: [...this.byKey.values()] });
  }

  loadJson(json: string): { loaded: number; skipped: number } {
    let parsed: { version?: unknown; entries?: unknown };
    try {
      parsed = JSON.parse(json) as { version?: unknown; entries?: unknown };
    } catch {
      return { loaded: 0, skipped: 0 };
    }
    if (!Array.isArray(parsed.entries)) return { loaded: 0, skipped: 0 };
    let loaded = 0;
    let skipped = 0;
    for (const raw of parsed.entries as GpuProbeCacheEntry[]) {
      if (
        raw && (raw.kind === "encoder" || raw.kind === "decoder") &&
        typeof raw.gpuFingerprint === "string" && Array.isArray(raw.entries)
      ) {
        const entry: GpuProbeCacheEntry = {
          kind: raw.kind,
          gpuFingerprint: raw.gpuFingerprint,
          adapterId: raw.adapterId ?? 0,
          version: raw.version ?? "1",
          entries: raw.entries,
          cachedAtMs: raw.cachedAtMs ?? 0,
        };
        this.byKey.set(this.key(entry.kind, entry.gpuFingerprint, entry.adapterId, entry.version), entry);
        loaded++;
      } else {
        skipped++;
      }
    }
    return { loaded, skipped };
  }
}

export class GpuQuirkEngine {
  private rules: QuirkRulesConfig;
  /** Regex/underflow problems skipped during matching (UU keeps these non-fatal). */
  readonly warnings: string[] = [];
  readonly probeCache = new GpuProbeCache();

  constructor(initialRules?: QuirkRulesConfig | string) {
    this.rules = cloneRules(DEFAULT_QUIRK_RULES);
    if (initialRules !== undefined) this.loadRules(initialRules);
  }

  /** Load/merge custom JSON rules (object or JSON text). Bad JSON is skipped with a warning, never fatal. */
  loadRules(rules: QuirkRulesConfig | string): { loaded: number; warnings: string[] } {
    let obj: unknown = rules;
    if (typeof rules === "string") {
      try {
        obj = JSON.parse(rules) as unknown;
      } catch (e) {
        const w = `setting json value parsed error: ${e instanceof Error ? e.message : String(e)}`;
        this.warnings.push(w);
        return { loaded: 0, warnings: [w] };
      }
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      const w = "config file open failed: rules root must be an object keyed by quirk name";
      this.warnings.push(w);
      return { loaded: 0, warnings: [w] };
    }
    let loaded = 0;
    const warnings: string[] = [];
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      if (!(QUIRK_KEYS as readonly string[]).includes(key)) {
        warnings.push(`${key}: unknown quirk key skipped`);
        continue;
      }
      const list = (Array.isArray(value) ? value : [value]) as QuirkRule[];
      const valid = list.filter((r) => r && typeof r === "object");
      loaded += valid.length;
      this.rules[key as QuirkKey] = [...(this.rules[key as QuirkKey] ?? []), ...valid];
    }
    this.warnings.push(...warnings);
    return { loaded, warnings };
  }

  addRules(key: QuirkKey, rules: QuirkRule[]): void {
    this.rules[key] = [...(this.rules[key] ?? []), ...rules];
  }

  getRules(key?: QuirkKey): QuirkRulesConfig {
    if (key) return { [key]: cloneRules({ [key]: this.rules[key] ?? [] } as QuirkRulesConfig)[key] };
    return cloneRules(this.rules);
  }

  /** True iff any rule for `key` fires under `facts`. */
  matchRule(key: QuirkKey, facts: DeviceFacts): boolean {
    return this.firstMatchingRule(key, facts) !== undefined;
  }

  firstMatchingRule(key: QuirkKey, facts: DeviceFacts): QuirkRule | undefined {
    for (const rule of this.rules[key] ?? []) {
      if (this.ruleMatches(key, rule, facts)) return rule;
    }
    return undefined;
  }

  private regexSearch(key: QuirkKey, field: string, pattern: string, value: string): boolean {
    try {
      return new RegExp(pattern, "i").test(value);
    } catch {
      this.warnings.push(`${key} key:${field}, invalid regex skipped: ${pattern}`);
      return false;
    }
  }

  private ruleMatches(key: QuirkKey, rule: QuirkRule, facts: DeviceFacts): boolean {
    if (rule.enable === false) return false;
    for (const field of LIST_FIELDS) {
      const patterns = (rule as Record<string, unknown>)[field] as string[] | undefined;
      if (patterns === undefined) continue;
      if (!Array.isArray(patterns) || patterns.length === 0) continue;
      const factValue = FACT_FOR_LIST[field](facts);
      if (factValue === undefined || factValue === "") return false;
      const hit = patterns.some((p) =>
        typeof p === "string" ? this.regexSearch(key, field, p, factValue) : false,
      );
      if (!hit) return false;
    }
    // driver_date_year range (inclusive), with UU's upper-bound alias.
    let lower: number | undefined;
    let upper: number | undefined;
    const dy = rule.driver_date_year;
    if (Array.isArray(dy)) {
      lower = dy[0];
      upper = dy[1];
    } else if (typeof dy === "number") {
      upper = dy;
    } else if (dy && typeof dy === "object") {
      lower = dy.lower;
      upper = dy.upper;
    }
    if (rule.driver_date_year_upper !== undefined) upper = rule.driver_date_year_upper;
    if (lower !== undefined && upper !== undefined && lower > upper) {
      this.warnings.push(`${key} key:driver_date_year, driver_date_year lower than upper`);
      return false;
    }
    if (lower !== undefined || upper !== undefined) {
      if (facts.driverDateYear === undefined) return false;
      if (lower !== undefined && facts.driverDateYear < lower) return false;
      if (upper !== undefined && facts.driverDateYear > upper) return false;
    }
    return true;
  }

  /** Evaluate every quirk key against device facts into the UU telemetry snapshot shape. */
  evaluate(facts: DeviceFacts): QuirksSnapshot {
    const fired = (key: QuirkKey) => this.matchRule(key, facts);
    const matched: QuirkKey[] = QUIRK_KEYS.filter((k) => fired(k));
    let hags: QuirksSnapshot["nv_realtime_hags"] = "not-set";
    const hagsRule = this.firstMatchingRule("nv_realtime_hags", facts);
    if (hagsRule) {
      hags = hagsRule.value === "disabled" ? "disabled" : "enabled";
    }
    return {
      v: facts.streamerVersion ?? facts.version ?? "",
      n: facts.gpuName ?? facts.graphicCard ?? "",
      disable_h265_codec: fired("disable_h265_codec"),
      disable_nvenc_encoder: fired("disable_nvenc_encoder"),
      disable_amf_encoder: fired("disable_amf_encoder"),
      disable_qsv_encoder: fired("disable_qsv_encoder"),
      disable_dxva: fired("disable_dxva"),
      disable_nvdec_decoder: fired("disable_nvdec_decoder"),
      disable_amf_decoder: fired("disable_amf_decoder"),
      disable_onevpl_decoder: fired("disable_onevpl_decoder"),
      force_software_decoder: fired("force_software_decoder"),
      force_software_encoder: fired("force_software_encoder"),
      set_max_decoder_cap: fired("set_max_decoder_cap"),
      nv_realtime_hags: hags,
      matched,
      gpuFingerprint: computeGpuFingerprint(facts),
    };
  }

  /** Alias matching the evidence-spec name. */
  applyQuirks(facts: DeviceFacts): QuirksSnapshot {
    return this.evaluate(facts);
  }

  /** Exact UU telemetry snapshot prefix (single format string, evidence §2.2). */
  serializeSnapshot(snapshot: QuirksSnapshot): string {
    const b = (v: boolean) => String(v);
    return (
      `v=${snapshot.v};n=${snapshot.n};` +
      `disable_h265_codec=${b(snapshot.disable_h265_codec)};` +
      `disable_nvenc_encoder=${b(snapshot.disable_nvenc_encoder)};` +
      `disable_amf_encoder=${b(snapshot.disable_amf_encoder)};` +
      `disable_qsv_encoder=${b(snapshot.disable_qsv_encoder)};` +
      `disable_dxva=${b(snapshot.disable_dxva)};` +
      `disable_nvdec_decoder=${b(snapshot.disable_nvdec_decoder)};` +
      `disable_amf_decoder=${b(snapshot.disable_amf_decoder)};` +
      `disable_onevpl_decoder=${b(snapshot.disable_onevpl_decoder)};` +
      `force_software_decoder=${b(snapshot.force_software_decoder)};` +
      `force_software_encoder=${b(snapshot.force_software_encoder)};`
    );
  }

  telemetrySnapshot(facts: DeviceFacts): string {
    const snap = this.evaluate(facts);
    return `${this.serializeSnapshot(snap)} ${formatGpuFingerprint(facts)}`;
  }

  /**
   * Resolve the `nv_realtime_hags` scheduling-priority hint:
   * enabled -> "realtime", disabled -> "high", not-set -> follow the
   * observed HAGS state. Never throws (UU logs and continues).
   */
  resolveHagsPriority(facts: DeviceFacts): "realtime" | "high" {
    const snap = this.evaluate(facts);
    if (snap.nv_realtime_hags === "enabled") return "realtime";
    if (snap.nv_realtime_hags === "disabled") return "high";
    return facts.hagsEnabled ? "realtime" : "high";
  }

  /** Best-effort priority application (D3DKMTSetProcessSchedulingPriorityClass analogue). Non-fatal by design. */
  tryApplyHagsPriority(
    facts: DeviceFacts,
    setter?: (priority: "realtime" | "high") => void,
  ): { applied: boolean; priority: "realtime" | "high"; error?: string } {
    const priority = this.resolveHagsPriority(facts);
    if (!setter) return { applied: false, priority, error: "no scheduling-priority setter available (skipping GPU process priority setup)" };
    try {
      setter(priority);
      return { applied: true, priority };
    } catch (e) {
      return {
        applied: false,
        priority,
        error: `Failed to set GPU process scheduling priority (status=${e instanceof Error ? e.message : String(e)}). Run as administrator or continue without it.`,
      };
    }
  }

  fingerprintFor(facts: DeviceFacts): string {
    return computeGpuFingerprint(facts);
  }

  cacheProbeResult(input: Parameters<GpuProbeCache["cacheProbeResult"]>[0]): CacheProbeResult {
    return this.probeCache.cacheProbeResult(input);
  }

  getCachedProbe(kind: "encoder" | "decoder", gpuFingerprint: string, adapterId = 0, version = "1"): GpuProbeCacheEntry | undefined {
    return this.probeCache.getCachedProbe(kind, gpuFingerprint, adapterId, version);
  }
}

// ---------------------------------------------------------------------------
// 3. GoogCC-style congestion control
//    TrendlineEstimator (delay gradient) + LinkPressureDetector (300 ms
//    Pearson) + loss-band EWMA + UnifiedAimdRateControl, SetBitRate
//    tiers, frame-admission dropper, 600 ms keyframe floor.
// ---------------------------------------------------------------------------

export type DelayState = "underuse" | "normal" | "overuse";
export type LossState = "ok" | "burst" | "congestion";
export type BitrateTierName = "hd" | "general" | "fast" | "bluray";
export type KeyframeRequestReason = "pli" | "fir" | "nack-exhausted" | "decoder-restart" | "loss";

/** One receiver feedback batch (TWCC-style), evidence spec §4.1. */
export interface GccFeedbackSample {
  atMs: number;
  seqFirst?: number;
  seqLast?: number;
  sendTimesMs?: number[];
  recvTimesMs?: number[];
  /** Direct per-batch queueing-delay point; overrides send/recv derivation. */
  delayMs?: number;
  /** Acknowledged throughput proxy (bps) feeding the Pearson channel. */
  sentBps?: number;
  lostPackets: number;
  totalPackets: number;
  rttMs?: number | null;
}

export interface GccDecision {
  atMs: number;
  delayGradientMsPerSec: number | null;
  delayState: DelayState;
  lossState: LossState;
  linkPressure: number | null;
  bweBps: number;
  probeBps: number;
  pacingBps: number;
  targetBps: number;
  targetFps: number;
  burstAllowanceBps: number;
  keyframeDue: boolean;
}

/** UU SetBitRate quadruple + session fields (evidence §3.1), snake_case verbatim. */
export interface SetBitRateParams {
  quality: string;
  min_bps: number;
  max_bps: number;
  start_bps: number;
  max_probe_bps: number;
  adaptive_bitrate: boolean;
  fps: number;
  w: number;
  h: number;
  platform_type: string;
  tier: BitrateTierName;
  formatByteFactor: number;
}

export interface BitrateTierPreset {
  tier: BitrateTierName;
  startBps: number;
  minBps: number;
  maxBps: number;
  maxProbeBps: number;
  adaptiveBitrate: boolean;
}

/**
 * 1080p60 tier ladder (YoYo tunes; UU's per-tier bps are code
 * immediates [UNKNOWN]). Floors are start_bps so a session never opens
 * below a decodable floor; ceilings are max_bps per tier.
 */
export const BITRATE_TIERS: Record<BitrateTierName, BitrateTierPreset> = {
  hd: { tier: "hd", startBps: 8_000_000, minBps: 4_000_000, maxBps: 8_000_000, maxProbeBps: 12_000_000, adaptiveBitrate: false },
  general: { tier: "general", startBps: 16_000_000, minBps: 8_000_000, maxBps: 16_000_000, maxProbeBps: 24_000_000, adaptiveBitrate: false },
  fast: { tier: "fast", startBps: 25_000_000, minBps: 12_500_000, maxBps: 25_000_000, maxProbeBps: 37_500_000, adaptiveBitrate: true },
  bluray: { tier: "bluray", startBps: 40_000_000, minBps: 20_000_000, maxBps: 40_000_000, maxProbeBps: 60_000_000, adaptiveBitrate: true },
};


/** UU factory envelope: PcFactoryDefaultBitrates min:300,start:8100,max:8100 kbps. */
export const FACTORY_DEFAULT_BITRATES = { minBps: 300_000, startBps: 8_100_000, maxBps: 8_100_000 } as const;

/**
 * Byte-volume factor of a format vs 420/8 at equal fps.
 * 4:4:4 = 1.35x (task-parity scaling), 10-bit = 1.15x, combined multiplicative.
 */
export function formatByteFactor(chromaSampling?: V11ChromaSampling | string | number, bitDepthMinus8?: V11BitDepthMinus8 | number): number {
  let f = 1;
  if (chromaSampling === "444" || chromaSampling === 444) f *= 1.35;
  if (bitDepthMinus8 === 2) f *= 1.15;
  return f;
}

export function buildSetBitRate(
  tier: BitrateTierName = "general",
  opts: {
    fps?: number;
    w?: number;
    h?: number;
    platformType?: string;
    chromaSampling?: V11ChromaSampling | string;
    bitDepthMinus8?: V11BitDepthMinus8 | number;
    customBitrateBps?: number;
    maxBitrateLimitBps?: number;
  } = {},
): SetBitRateParams {
  const preset = BITRATE_TIERS[tier];
  if (!preset) throw new Error(`unknown bitrate tier "${tier}" (expected hd|general|fast|bluray)`);
  const factor = formatByteFactor(opts.chromaSampling, opts.bitDepthMinus8);
  const scale = (v: number) => Math.round(v * factor);
  let minBps = scale(preset.minBps);
  let startBps = opts.customBitrateBps !== undefined ? Math.round(opts.customBitrateBps) : scale(preset.startBps);
  let maxBps = scale(preset.maxBps);
  let maxProbeBps = scale(preset.maxProbeBps);
  if (opts.maxBitrateLimitBps !== undefined) {
    maxBps = Math.min(maxBps, Math.round(opts.maxBitrateLimitBps));
    maxProbeBps = Math.min(maxProbeBps, maxBps);
  }
  // WebRTC envelope ordering: min <= start <= max (clamp, never reject a tier into nothing).
  startBps = Math.max(minBps, Math.min(startBps, maxBps));
  if (minBps > maxBps) minBps = maxBps;
  if (maxProbeBps < maxBps) maxProbeBps = maxBps;
  return {
    quality: tier,
    min_bps: minBps,
    max_bps: maxBps,
    start_bps: startBps,
    max_probe_bps: maxProbeBps,
    adaptive_bitrate: preset.adaptiveBitrate,
    fps: opts.fps ?? 60,
    w: opts.w ?? 1920,
    h: opts.h ?? 1080,
    platform_type: opts.platformType ?? "unknown",
    tier,
    formatByteFactor: factor,
  };
}

/**
 * Least-squares delay-gradient trendline (stock GoogCC shape):
 * slope of queueing delay (ms) vs time over a trailing window.
 * Slope > +threshold sustained for `overuseSamples` consecutive
 * points is overuse; slope < -threshold is underuse.
 */
export class TrendlineEstimator {
  private samples: { tMs: number; delayMs: number }[] = [];
  private overuseStreak = 0;
  private lastSlope = 0;
  private lastState: DelayState = "normal";
  readonly windowMs: number;
  readonly thresholdMsPerSec: number;
  readonly overuseSamples: number;

  constructor(opts: { windowMs?: number; thresholdMsPerSec?: number; overuseSamples?: number } = {}) {
    this.windowMs = opts.windowMs ?? 600;
    this.thresholdMsPerSec = opts.thresholdMsPerSec ?? 7.5;
    this.overuseSamples = opts.overuseSamples ?? 2;
  }

  addSample(atMs: number, delayMs: number): { slopeMsPerSec: number; state: DelayState; overuseCount: number } {
    this.samples.push({ tMs: atMs, delayMs });
    const cutoff = atMs - this.windowMs;
    this.samples = this.samples.filter((s) => s.tMs >= cutoff);
    const slope = this.computeSlope();
    this.lastSlope = slope;
    if (slope > this.thresholdMsPerSec) {
      this.overuseStreak++;
    } else {
      this.overuseStreak = 0;
    }
    if (slope > this.thresholdMsPerSec && this.overuseStreak >= this.overuseSamples) {
      this.lastState = "overuse";
    } else if (slope < -this.thresholdMsPerSec) {
      this.lastState = "underuse";
    } else {
      this.lastState = "normal";
    }
    return { slopeMsPerSec: slope, state: this.lastState, overuseCount: this.overuseStreak };
  }

  /** Alias for addSample. */
  update(atMs: number, delayMs: number): { slopeMsPerSec: number; state: DelayState; overuseCount: number } {
    return this.addSample(atMs, delayMs);
  }

  private computeSlope(): number {
    const s = this.samples;
    if (s.length < 2) return 0;
    const n = s.length;
    let mt = 0;
    let md = 0;
    for (const p of s) {
      mt += p.tMs;
      md += p.delayMs;
    }
    mt /= n;
    md /= n;
    let num = 0;
    let den = 0;
    for (const p of s) {
      num += (p.tMs - mt) * (p.delayMs - md);
      den += (p.tMs - mt) * (p.tMs - mt);
    }
    if (den === 0) return 0;
    return (num / den) * 1000; // ms per ms -> ms per second
  }

  get slopeMsPerSec(): number {
    return this.lastSlope;
  }

  get gradientMsPerSec(): number {
    return this.lastSlope;
  }

  get state(): DelayState {
    return this.lastState;
  }

  get overuseCount(): number {
    return this.overuseStreak;
  }

  reset(): void {
    this.samples = [];
    this.overuseStreak = 0;
    this.lastSlope = 0;
    this.lastState = "normal";
  }
}

/**
 * 300 ms Pearson link-pressure channel: correlation between send
 * rate and queueing delay. Rising rate causing rising delay gives
 * r -> +1 even when the trendline slope itself is still small.
 */
export class LinkPressureDetector {
  private samples: { tMs: number; rateBps: number; delayMs: number }[] = [];
  readonly windowMs: number;
  readonly threshold: number;

  constructor(opts: { windowMs?: number; threshold?: number } = {}) {
    this.windowMs = opts.windowMs ?? 300;
    this.threshold = opts.threshold ?? 0.85;
  }

  addSample(atMs: number, rateBps: number, delayMs: number): number | null {
    this.samples.push({ tMs: atMs, rateBps, delayMs });
    const cutoff = atMs - this.windowMs;
    this.samples = this.samples.filter((s) => s.tMs >= cutoff);
    return this.pearson();
  }

  update(atMs: number, rateBps: number, delayMs: number): number | null {
    return this.addSample(atMs, rateBps, delayMs);
  }

  pearson(): number | null {
    const s = this.samples;
    if (s.length < 3) return null;
    const n = s.length;
    let mr = 0;
    let md = 0;
    for (const p of s) {
      mr += p.rateBps;
      md += p.delayMs;
    }
    mr /= n;
    md /= n;
    let num = 0;
    let dr = 0;
    let dd = 0;
    for (const p of s) {
      num += (p.rateBps - mr) * (p.delayMs - md);
      dr += (p.rateBps - mr) * (p.rateBps - mr);
      dd += (p.delayMs - md) * (p.delayMs - md);
    }
    if (dr === 0 || dd === 0) return null;
    const r = num / Math.sqrt(dr * dd);
    return Math.max(-1, Math.min(1, r));
  }

  get correlation(): number | null {
    return this.pearson();
  }

  /** Pearson ratio alias (UU telemetry `lp_r_current`). */
  get ratio(): number | null {
    return this.pearson();
  }

  get isPressure(): boolean {
    const r = this.pearson();
    return r !== null && r > this.threshold;
  }

  reset(): void {
    this.samples = [];
  }
}

/**
 * Loss observation band with EWMA (`packet_loss_forget_factor`).
 * Bands: <2% ok, 2-10% burst, >10% congestion. Under
 * `BweRandomLossNoBackoff` random loss below the congestion band
 * never cuts the rate by itself — the controller holds on "burst".
 */
export class LossObservationBand {
  private ewma = 0;
  private seen = false;
  readonly forgetFactor: number;
  readonly randomLossNoBackoffPct: number;
  readonly burstMaxPct: number;

  constructor(opts: { forgetFactor?: number; randomLossNoBackoffPct?: number; burstMaxPct?: number } = {}) {
    this.forgetFactor = opts.forgetFactor ?? 0.95;
    this.randomLossNoBackoffPct = opts.randomLossNoBackoffPct ?? 2;
    this.burstMaxPct = opts.burstMaxPct ?? 10;
  }

  update(lossRatio01: number): { ewma: number; ewmaPct: number; state: LossState; randomLossImmune: boolean } {
    const ratio = Math.max(0, Math.min(1, Number.isFinite(lossRatio01) ? lossRatio01 : 0));
    this.ewma = this.seen ? this.forgetFactor * this.ewma + (1 - this.forgetFactor) * ratio : ratio;
    this.seen = true;
    const pct = this.ewma * 100;
    const state: LossState = pct < this.randomLossNoBackoffPct ? "ok" : pct <= this.burstMaxPct ? "burst" : "congestion";
    return { ewma: this.ewma, ewmaPct: pct, state, randomLossImmune: state !== "congestion" };
  }

  get ewmaPct(): number {
    return this.ewma * 100;
  }

  get ewmaRatio(): number {
    return this.ewma;
  }

  get state(): LossState {
    const pct = this.ewmaPct;
    return pct < this.randomLossNoBackoffPct ? "ok" : pct <= this.burstMaxPct ? "burst" : "congestion";
  }

  reset(): void {
    this.ewma = 0;
    this.seen = false;
  }
}

/** Bounded unified AIMD actuation (delay + loss fused in one controller). */
export class UnifiedAimdRateControl {
  bweBps: number;
  minBps: number;
  maxBps: number;
  readonly beta: number;
  readonly severeBeta: number;
  private lastAckedBps: number;

  constructor(opts: { startBps?: number; minBps?: number; maxBps?: number; beta?: number; severeBeta?: number } = {}) {
    this.minBps = opts.minBps ?? FACTORY_DEFAULT_BITRATES.minBps;
    this.maxBps = opts.maxBps ?? FACTORY_DEFAULT_BITRATES.maxBps;
    this.bweBps = this.clamp(opts.startBps ?? FACTORY_DEFAULT_BITRATES.startBps);
    this.lastAckedBps = this.bweBps;
    this.beta = opts.beta ?? 0.85;
    this.severeBeta = opts.severeBeta ?? 0.5;
  }

  private clamp(bps: number): number {
    return Math.max(this.minBps, Math.min(this.maxBps, Math.round(bps)));
  }

  setBounds(minBps: number, maxBps: number): void {
    this.minBps = minBps;
    this.maxBps = Math.max(minBps, maxBps);
    this.bweBps = this.clamp(this.bweBps);
  }

  setEstimate(bps: number): number {
    this.bweBps = this.clamp(bps);
    return this.bweBps;
  }

  noteAcked(bps: number): void {
    if (Number.isFinite(bps) && bps > 0) this.lastAckedBps = bps;
  }

  applyOveruse(severe = false): { bweBps: number; action: "decrease"; factor: number } {
    const factor = severe ? this.severeBeta : this.beta;
    // Bounded decrease: never below minBps, never below half the last acked rate.
    const floor = Math.max(this.minBps, Math.round(this.lastAckedBps * 0.5));
    this.bweBps = Math.max(Math.min(floor, this.bweBps), Math.round(this.bweBps * factor));
    if (this.bweBps < this.minBps) this.bweBps = this.minBps;
    return { bweBps: this.bweBps, action: "decrease", factor };
  }

  applyCongestionLoss(severe = false): { bweBps: number; action: "decrease"; factor: number } {
    return this.applyOveruse(severe);
  }

  applyUnderuse(multiplier = 1.3): { bweBps: number; action: "increase"; factor: number } {
    const factor = Math.min(1.5, Math.max(1, multiplier)); // bounded increase per interval
    this.bweBps = this.clamp(this.bweBps * factor);
    return { bweBps: this.bweBps, action: "increase", factor };
  }

  hold(): { bweBps: number; action: "hold"; factor: number } {
    return { bweBps: this.bweBps, action: "hold", factor: 1 };
  }
}

export interface GccControllerOptions {
  tier?: BitrateTierName;
  startBps?: number;
  minBps?: number;
  maxBps?: number;
  maxProbeBps?: number;
  chromaSampling?: V11ChromaSampling | string;
  bitDepthMinus8?: V11BitDepthMinus8 | number;
  pacingFactor?: number;
  trendlineWindowMs?: number;
  overuseThresholdMsPerSec?: number;
  lossForgetFactor?: number;
  randomLossNoBackoffPct?: number;
  minKeyframeIntervalMs?: number;
  maxQueueFrames?: number;
  minBitrateBps?: number;
  targetFps?: number;
  width?: number;
  height?: number;
  platformType?: string;
}

export interface FrameAdmissionResult {
  admitted: boolean;
  reason?: "queue_full" | "below_min_bitrate";
  queueDepthFrames: number;
}

interface QueuedFrame {
  seq?: number;
  keyframe: boolean;
  bytes: number;
  nowMs: number;
}

export class GccRateController {
  readonly trendline: TrendlineEstimator;
  readonly linkPressure: LinkPressureDetector;
  readonly lossBand: LossObservationBand;
  readonly aimd: UnifiedAimdRateControl;
  readonly pacingFactor: number;
  readonly minKeyframeIntervalMs: number;
  readonly maxQueueFrames: number;
  readonly minBitrateBps: number;
  readonly formatFactor: number;

  private setBitRateParams: SetBitRateParams;
  private lastDecision: GccDecision | null = null;
  private lastDelayMs = 0;
  private underuseStreak = 0;
  private overuseStreak = 0;
  private linkPressureStreak = 0;
  private baseFps: number;
  private lastKeyframeSentMs = Number.NEGATIVE_INFINITY;
  private pendingKeyframe = false;
  private pendingReason: KeyframeRequestReason | null = null;
  private lastKeyframeRequestReason: KeyframeRequestReason | null = null;
  private readonly queue: QueuedFrame[] = [];
  private droppedFrames = 0;
  private admittedFrames = 0;
  private keyframeRequestsSent = 0;
  private keyframeRequestsDeferred = 0;

  constructor(opts: GccControllerOptions = {}) {
    this.formatFactor = formatByteFactor(opts.chromaSampling, opts.bitDepthMinus8);
    this.pacingFactor = opts.pacingFactor ?? 1.1;
    this.minKeyframeIntervalMs = opts.minKeyframeIntervalMs ?? 600;
    this.maxQueueFrames = opts.maxQueueFrames ?? 350;
    this.minBitrateBps = opts.minBitrateBps ?? 30_000;
    this.baseFps = opts.targetFps ?? 60;

    if (opts.tier) {
      this.setBitRateParams = buildSetBitRate(opts.tier, {
        fps: this.baseFps,
        w: opts.width,
        h: opts.height,
        platformType: opts.platformType,
        chromaSampling: opts.chromaSampling,
        bitDepthMinus8: opts.bitDepthMinus8,
      });
      if (opts.startBps !== undefined) {
        this.setBitRateParams = {
          ...this.setBitRateParams,
          start_bps: Math.round(opts.startBps * this.formatFactor),
          min_bps: Math.min(this.setBitRateParams.min_bps, Math.round(opts.startBps * this.formatFactor)),
        };
      }
    } else {
      // No tier: factory 8.1 Mbps start envelope, scaled by the format factor
      // when a chroma/depth was configured (444 -> 10,935,000 bps start).
      const scale = (v: number) => Math.round(v * this.formatFactor);
      this.setBitRateParams = {
        quality: "general",
        min_bps: scale(FACTORY_DEFAULT_BITRATES.minBps),
        max_bps: scale(FACTORY_DEFAULT_BITRATES.maxBps),
        start_bps: scale(FACTORY_DEFAULT_BITRATES.startBps),
        max_probe_bps: scale(FACTORY_DEFAULT_BITRATES.maxBps),
        adaptive_bitrate: false,
        fps: this.baseFps,
        w: opts.width ?? 1920,
        h: opts.height ?? 1080,
        platform_type: opts.platformType ?? "unknown",
        tier: "general",
        formatByteFactor: this.formatFactor,
      };
      if (opts.startBps !== undefined) {
        this.setBitRateParams.start_bps = Math.round(opts.startBps);
        this.setBitRateParams.min_bps = Math.min(this.setBitRateParams.min_bps, this.setBitRateParams.start_bps);
      }
    }
    if (opts.minBps !== undefined) this.setBitRateParams.min_bps = Math.round(opts.minBps);
    if (opts.maxBps !== undefined) this.setBitRateParams.max_bps = Math.max(this.setBitRateParams.min_bps, Math.round(opts.maxBps));
    if (opts.maxProbeBps !== undefined) this.setBitRateParams.max_probe_bps = Math.round(opts.maxProbeBps);
    // Keep the envelope ordered after explicit overrides.
    this.setBitRateParams.start_bps = Math.max(
      this.setBitRateParams.min_bps,
      Math.min(this.setBitRateParams.start_bps, this.setBitRateParams.max_bps),
    );

    this.trendline = new TrendlineEstimator({
      windowMs: opts.trendlineWindowMs ?? 600,
      thresholdMsPerSec: opts.overuseThresholdMsPerSec ?? 7.5,
    });
    this.linkPressure = new LinkPressureDetector({ windowMs: 300, threshold: 0.85 });
    this.lossBand = new LossObservationBand({
      forgetFactor: opts.lossForgetFactor ?? 0.95,
      randomLossNoBackoffPct: opts.randomLossNoBackoffPct ?? 2,
    });
    this.aimd = new UnifiedAimdRateControl({
      startBps: this.setBitRateParams.start_bps,
      minBps: this.setBitRateParams.min_bps,
      maxBps: this.setBitRateParams.max_bps,
    });
  }

  /** Apply a SetBitRate tier (name) or UU-shaped params; re-bounds the AIMD estimate. */
  setBitRate(tierOrParams: BitrateTierName | Partial<SetBitRateParams>): SetBitRateParams {
    if (typeof tierOrParams === "string") {
      this.setBitRateParams = buildSetBitRate(tierOrParams, {
        fps: this.baseFps,
        chromaSampling: this.formatFactor > 1 ? "444" : undefined,
        bitDepthMinus8: this.formatFactor >= 1.35 * 1.15 ? 2 : 0,
      });
      // Re-apply the exact configured factor (tier build above only approximates it).
      const p = this.setBitRateParams;
      this.setBitRateParams = {
        ...p,
        min_bps: Math.round(p.min_bps / p.formatByteFactor * this.formatFactor),
        start_bps: Math.round(p.start_bps / p.formatByteFactor * this.formatFactor),
        max_bps: Math.round(p.max_bps / p.formatByteFactor * this.formatFactor),
        max_probe_bps: Math.round(p.max_probe_bps / p.formatByteFactor * this.formatFactor),
        formatByteFactor: this.formatFactor,
      };
    } else {
      this.setBitRateParams = { ...this.setBitRateParams, ...tierOrParams };
    }
    this.aimd.setBounds(this.setBitRateParams.min_bps, this.setBitRateParams.max_bps);
    this.aimd.setEstimate(Math.max(this.setBitRateParams.min_bps, Math.min(this.aimd.bweBps, this.setBitRateParams.max_bps)));
    if (this.setBitRateParams.fps) this.baseFps = this.setBitRateParams.fps;
    return this.setBitRateParams;
  }

  setTier(tier: BitrateTierName): SetBitRateParams {
    return this.setBitRate(tier);
  }

  getBitRate(): SetBitRateParams {
    return { ...this.setBitRateParams };
  }

  get bweBps(): number {
    return this.aimd.bweBps;
  }

  private delayPointFrom(sample: GccFeedbackSample): number {
    if (sample.delayMs !== undefined && Number.isFinite(sample.delayMs)) {
      this.lastDelayMs = sample.delayMs;
      return sample.delayMs;
    }
    const send = sample.sendTimesMs ?? [];
    const recv = sample.recvTimesMs ?? [];
    const n = Math.min(send.length, recv.length);
    if (n >= 2) {
      const cumulative = (recv[n - 1] - recv[0]) - (send[n - 1] - send[0]);
      this.lastDelayMs = cumulative;
      return cumulative;
    }
    if (sample.rttMs !== null && sample.rttMs !== undefined && Number.isFinite(sample.rttMs)) {
      this.lastDelayMs = sample.rttMs / 2;
      return this.lastDelayMs;
    }
    return this.lastDelayMs;
  }

  /** Feed one receiver feedback batch; returns the fused GCC decision. Pure (no I/O). */
  onFeedback(sample: GccFeedbackSample): GccDecision {
    const atMs = sample.atMs;
    const delayMs = this.delayPointFrom(sample);
    const trend = this.trendline.addSample(atMs, delayMs);
    const sentBps = sample.sentBps !== undefined && Number.isFinite(sample.sentBps) ? sample.sentBps : this.aimd.bweBps;
    const lp = this.linkPressure.addSample(atMs, sentBps, delayMs);
    if (lp !== null && lp > 0.85 && trend.slopeMsPerSec > 0) {
      this.linkPressureStreak++;
    } else {
      this.linkPressureStreak = 0;
    }

    const lossRatio = sample.totalPackets > 0 ? Math.max(0, Math.min(1, sample.lostPackets / sample.totalPackets)) : 0;
    const loss = this.lossBand.update(lossRatio);
    const lossPct = loss.ewmaPct;

    const severe = trend.slopeMsPerSec > 45 || lossPct > 15;
    const delayOveruse = trend.state === "overuse" || this.linkPressureStreak >= 3;
    const lossCongestion = loss.state === "congestion";

    if (severe && (delayOveruse || lossCongestion || trend.slopeMsPerSec > 45)) {
      this.aimd.applyOveruse(true);
      this.overuseStreak++;
      this.underuseStreak = 0;
    } else if (delayOveruse) {
      this.aimd.applyOveruse(false);
      this.overuseStreak++;
      this.underuseStreak = 0;
    } else if (lossCongestion) {
      this.aimd.applyCongestionLoss(lossPct > 15);
      this.overuseStreak++;
      this.underuseStreak = 0;
    } else if (trend.state === "underuse" && loss.state === "ok") {
      this.overuseStreak = 0;
      this.underuseStreak++;
      if (this.underuseStreak >= 3) {
        this.aimd.applyUnderuse(1.3);
        this.underuseStreak = 0;
      }
    } else {
      // Normal trendline, or random/burst loss under the congestion
      // band: BweRandomLossNoBackoff — hold, never cut on loss alone.
      this.aimd.hold();
      if (trend.state !== "overuse") this.overuseStreak = 0;
      this.underuseStreak = 0;
    }

    const bweBps = this.aimd.bweBps;
    const underusing = trend.state === "underuse" && loss.state === "ok";
    const probeBps = underusing ? Math.min(this.setBitRateParams.max_probe_bps, Math.round(bweBps * 1.3)) : bweBps;
    const pacingBps = Math.round(bweBps * this.pacingFactor);
    const burstAllowanceBps = loss.state === "ok" ? Math.round(bweBps * 0.25) : 0;
    const targetFps = delayOveruse && loss.state === "ok" && this.overuseStreak >= 6
      ? Math.max(15, Math.round(this.baseFps / 4))
      : delayOveruse && loss.state === "ok" && this.overuseStreak >= 3
        ? Math.max(30, Math.round(this.baseFps / 2))
        : this.baseFps;

    let keyframeDue = false;
    if (this.pendingKeyframe && this.canSendKeyframe(atMs, this.pendingReason ?? "pli")) {
      keyframeDue = true;
      this.pendingKeyframe = false;
      this.lastKeyframeSentMs = atMs;
      this.keyframeRequestsSent++;
    }

    const decision: GccDecision = {
      atMs,
      delayGradientMsPerSec: trend.slopeMsPerSec,
      delayState: trend.state,
      lossState: loss.state,
      linkPressure: lp,
      bweBps,
      probeBps,
      pacingBps,
      targetBps: bweBps,
      targetFps,
      burstAllowanceBps,
      keyframeDue,
    };
    this.lastDecision = decision;
    return decision;
  }

  snapshot(): GccDecision | null {
    return this.lastDecision ? { ...this.lastDecision } : null;
  }

  /** Rich state for HUD/debug; snapshot() stays the spec-shaped decision. */
  state(): {
    decision: GccDecision | null;
    setBitRate: SetBitRateParams;
    queueDepthFrames: number;
    droppedFrames: number;
    admittedFrames: number;
    keyframeRequestsSent: number;
    keyframeRequestsDeferred: number;
    lastKeyframeSentMs: number | null;
  } {
    return {
      decision: this.snapshot(),
      setBitRate: this.getBitRate(),
      queueDepthFrames: this.queue.length,
      droppedFrames: this.droppedFrames,
      admittedFrames: this.admittedFrames,
      keyframeRequestsSent: this.keyframeRequestsSent,
      keyframeRequestsDeferred: this.keyframeRequestsDeferred,
      lastKeyframeSentMs: Number.isFinite(this.lastKeyframeSentMs) ? this.lastKeyframeSentMs : null,
    };
  }

  // ---- frame admission (the dropper; the pacer itself never drops) ----

  /** Pure admission check for a would-be queued frame. Keyframes are never dropped. */
  wouldAdmit(frame: { keyframe?: boolean }): FrameAdmissionResult {
    const keyframe = frame.keyframe ?? false;
    if (!keyframe && this.queue.length >= this.maxQueueFrames) {
      return { admitted: false, reason: "queue_full", queueDepthFrames: this.queue.length };
    }
    if (!keyframe && this.aimd.bweBps < this.minBitrateBps) {
      return { admitted: false, reason: "below_min_bitrate", queueDepthFrames: this.queue.length };
    }
    return { admitted: true, queueDepthFrames: this.queue.length };
  }

  admitFrame(frame: { keyframe?: boolean }): FrameAdmissionResult {
    return this.wouldAdmit(frame);
  }

  enqueueFrame(frame: { seq?: number; keyframe?: boolean; bytes?: number; nowMs?: number }): FrameAdmissionResult {
    const check = this.wouldAdmit(frame);
    if (!check.admitted) {
      this.droppedFrames++;
      return check;
    }
    this.queue.push({ seq: frame.seq, keyframe: frame.keyframe ?? false, bytes: frame.bytes ?? 0, nowMs: frame.nowMs ?? 0 });
    this.admittedFrames++;
    return { admitted: true, queueDepthFrames: this.queue.length };
  }

  dequeueFrame(): QueuedFrame | undefined {
    return this.queue.shift();
  }

  /** Record a sent frame: drains the pacer queue head and stamps keyframes. */
  onFrameSent(f: { seq: number; sendMs: number; bytes: number; keyframe: boolean }): void {
    const idx = this.queue.findIndex((q) => q.seq === f.seq);
    if (idx >= 0) this.queue.splice(idx, 1);
    else if (this.queue.length > 0) this.queue.shift();
    if (f.keyframe) this.markKeyframeSent(f.sendMs);
    this.aimd.noteAcked(this.aimd.bweBps);
  }

  get queueDepthFrames(): number {
    return this.queue.length;
  }

  get droppedFrameCount(): number {
    return this.droppedFrames;
  }

  // ---- keyframe (PLI/FIR/IDR) actuator with the 600 ms floor ----

  private floorFor(reason?: KeyframeRequestReason | null): number {
    // Decoder-restart/first-frame recovery gets the tighter 250 ms floor.
    return reason === "decoder-restart" ? Math.min(this.minKeyframeIntervalMs, 250) : this.minKeyframeIntervalMs;
  }

  /** True iff a forced IDR may be sent at `nowMs` under the rate-limit floor. */
  canSendKeyframe(nowMs: number, reason?: KeyframeRequestReason | null): boolean {
    if (!Number.isFinite(this.lastKeyframeSentMs)) return true;
    return nowMs - this.lastKeyframeSentMs >= this.floorFor(reason ?? this.pendingReason);
  }

  markKeyframeSent(nowMs: number): void {
    this.lastKeyframeSentMs = nowMs;
    this.pendingKeyframe = false;
  }

  /**
   * Request a keyframe (PLI/FIR/NACK-exhaustion/decoder-restart).
   * Accepted requests surface as `keyframeDue` on the next feedback
   * decision (or immediately if recorded via onFrameSent keyframes);
   * rate-limited requests are deferred, never dropped silently.
   */
  onKeyFrameRequest(
    reason: KeyframeRequestReason,
    nowMs?: number,
  ): { accepted: boolean; reason: string; retryAtMs?: number; keyframeDue: boolean } {
    const at = nowMs ?? this.lastDecision?.atMs ?? 0;
    this.lastKeyframeRequestReason = reason;
    if (this.canSendKeyframe(at, reason)) {
      this.pendingKeyframe = true;
      this.pendingReason = reason;
      return { accepted: true, reason: "keyframe_due", keyframeDue: true };
    }
    this.keyframeRequestsDeferred++;
    return {
      accepted: false,
      reason: "keyframe_rate_limited",
      retryAtMs: this.lastKeyframeSentMs + this.floorFor(reason),
      keyframeDue: false,
    };
  }

  /** Immediately try to emit a due keyframe at `nowMs`; returns true iff one is due now. */
  requestKeyframe(nowMs: number, reason: KeyframeRequestReason = "pli"): boolean {
    const r = this.onKeyFrameRequest(reason, nowMs);
    if (!r.accepted) return false;
    this.pendingKeyframe = false;
    this.lastKeyframeSentMs = nowMs;
    this.keyframeRequestsSent++;
    return true;
  }

  get lastKeyframeRequest(): KeyframeRequestReason | null {
    return this.lastKeyframeRequestReason;
  }

  reset(): void {
    this.trendline.reset();
    this.linkPressure.reset();
    this.lossBand.reset();
    this.aimd.setEstimate(this.setBitRateParams.start_bps);
    this.lastDecision = null;
    this.lastDelayMs = 0;
    this.underuseStreak = 0;
    this.overuseStreak = 0;
    this.linkPressureStreak = 0;
    this.lastKeyframeSentMs = Number.NEGATIVE_INFINITY;
    this.pendingKeyframe = false;
    this.pendingReason = null;
    this.queue.length = 0;
    this.droppedFrames = 0;
    this.admittedFrames = 0;
    this.keyframeRequestsSent = 0;
    this.keyframeRequestsDeferred = 0;
  }
}

// ---------------------------------------------------------------------------
// 4. Five-stage QoS tracker (capture/encode/pacer/network/decode/render)
// ---------------------------------------------------------------------------

export type QosStageKey =
  | "captureMs"
  | "encodeMs"
  | "pacerMs"
  | "networkMs"
  | "assemblyMs"
  | "decodeMs"
  | "renderMs"
  | "glassToGlassMs";

export const QOS_STAGE_KEYS: readonly QosStageKey[] = [
  "captureMs",
  "encodeMs",
  "pacerMs",
  "networkMs",
  "assemblyMs",
  "decodeMs",
  "renderMs",
  "glassToGlassMs",
];

/** Per-frame timing sample. Durations in ms; any subset may be present. */
export interface FrameTimingSample {
  seq?: number;
  atMs?: number;
  captureMs?: number;
  encodeMs?: number;
  pacerMs?: number;
  networkMs?: number;
  assemblyMs?: number;
  decodeMs?: number;
  renderMs?: number;
  glassToGlassMs?: number;
  /** Per-channel event stamps feeding the 4-way FPS split. */
  captureAtMs?: number;
  encodeAtMs?: number;
  recvAtMs?: number;
  renderAtMs?: number;
}

export interface StageStats {
  avg: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
  count: number;
}

/** Nearest-rank percentile (0 for empty input). Exported for direct unit testing. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.max(0, Math.min(sorted.length - 1, rank - 1));
  return sorted[idx];
}

export function computeStageStats(values: readonly number[]): StageStats {
  if (values.length === 0) return { avg: 0, p50: 0, p90: 0, p99: 0, max: 0, count: 0 };
  let sum = 0;
  let max = values[0];
  for (const v of values) {
    sum += v;
    if (v > max) max = v;
  }
  return {
    avg: sum / values.length,
    p50: percentile(values, 50),
    p90: percentile(values, 90),
    p99: percentile(values, 99),
    max,
    count: values.length,
  };
}

export interface FiveStageQosSnapshot {
  stages: Record<QosStageKey, StageStats>;
  fps: {
    captureFps: number;
    encodeFps: number;
    recvFps: number;
    renderFps: number;
  };
  fec: {
    totalFecPacketsReceived: number;
    totalFecPacketsRecovered: number;
    totalPacketsLost: number;
    totalPacketsReceived: number;
    fecRecoveredPct: number;
    packetLossPct: number;
  };
  framesRecorded: number;
  droppedFrames: number;
}

export class FiveStageQosTracker {
  private readonly buffers = new Map<QosStageKey, number[]>();
  private readonly captureEvents: number[] = [];
  private readonly encodeEvents: number[] = [];
  private readonly recvEvents: number[] = [];
  private readonly renderEvents: number[] = [];
  private framesRecorded = 0;
  private droppedFrames = 0;
  private fecReceived = 0;
  private fecRecovered = 0;
  private packetsLost = 0;
  private packetsReceived = 0;
  readonly windowSize: number;
  readonly fpsWindowMs: number;

  constructor(opts: { windowSize?: number; fpsWindowMs?: number } = {}) {
    this.windowSize = opts.windowSize ?? 600;
    this.fpsWindowMs = opts.fpsWindowMs ?? 5000;
    for (const k of QOS_STAGE_KEYS) this.buffers.set(k, []);
  }

  private push(stage: QosStageKey, valueMs: number): void {
    if (!Number.isFinite(valueMs) || valueMs < 0) return;
    const buf = this.buffers.get(stage) as number[];
    buf.push(valueMs);
    if (buf.length > this.windowSize) buf.splice(0, buf.length - this.windowSize);
  }

  private noteEvent(list: number[], atMs: number): void {
    if (!Number.isFinite(atMs)) return;
    list.push(atMs);
    const cutoff = atMs - this.fpsWindowMs;
    let drop = 0;
    while (drop < list.length && list[drop] < cutoff) drop++;
    if (drop > 0) list.splice(0, drop);
  }

  noteCapture(atMs: number): void {
    this.noteEvent(this.captureEvents, atMs);
  }

  noteEncode(atMs: number): void {
    this.noteEvent(this.encodeEvents, atMs);
  }

  noteRecv(atMs: number): void {
    this.noteEvent(this.recvEvents, atMs);
  }

  noteRender(atMs: number): void {
    this.noteEvent(this.renderEvents, atMs);
  }

  private fpsOf(events: readonly number[]): number {
    if (events.length < 2) return 0;
    const spanSec = (events[events.length - 1] - events[0]) / 1000;
    if (spanSec <= 0) return 0;
    return (events.length - 1) / spanSec;
  }

  /** Record one frame's stage durations (+ optional event stamps for FPS). */
  record(sample: FrameTimingSample): void {
    this.framesRecorded++;
    const present: number[] = [];
    for (const stage of QOS_STAGE_KEYS) {
      if (stage === "glassToGlassMs") continue;
      const v = sample[stage];
      if (v !== undefined) {
        this.push(stage, v);
        present.push(v);
      }
    }
    if (sample.glassToGlassMs !== undefined) {
      this.push("glassToGlassMs", sample.glassToGlassMs);
    } else if (present.length > 0) {
      this.push("glassToGlassMs", present.reduce((a, b) => a + b, 0));
    }
    if (sample.captureAtMs !== undefined) this.noteCapture(sample.captureAtMs);
    if (sample.encodeAtMs !== undefined) this.noteEncode(sample.encodeAtMs);
    if (sample.recvAtMs !== undefined) this.noteRecv(sample.recvAtMs);
    if (sample.renderAtMs !== undefined) this.noteRender(sample.renderAtMs);
    if (sample.atMs !== undefined && sample.recvAtMs === undefined) this.noteRecv(sample.atMs);
  }

  /** Alias for record(). */
  recordFrame(sample: FrameTimingSample): void {
    this.record(sample);
  }

  /**
   * Record from UU-style per-frame stamps (start_capture / capture /
   * encode_start / encode_finish / pacer_exit / receive_start /
   * receive_finish / decode_start / decode_finish / render_start /
   * render_end). Durations are stamp diffs; negative diffs are skipped.
   */
  recordTimestamps(stamps: {
    seq?: number;
    startCaptureMs: number;
    capturedMs?: number;
    encodeStartMs?: number;
    encodeFinishMs: number;
    pacerExitMs?: number;
    recvStartMs?: number;
    recvFinishMs?: number;
    decodeStartMs?: number;
    decodeFinishMs?: number;
    renderStartMs?: number;
    renderEndMs: number;
  }): void {
    const diff = (a?: number, b?: number) =>
      a !== undefined && b !== undefined && b >= a ? b - a : undefined;
    const sample: FrameTimingSample = {
      seq: stamps.seq,
      captureAtMs: stamps.startCaptureMs,
      encodeAtMs: stamps.encodeStartMs ?? stamps.capturedMs,
      recvAtMs: stamps.recvStartMs,
      renderAtMs: stamps.renderStartMs ?? stamps.renderEndMs,
      captureMs: diff(stamps.startCaptureMs, stamps.capturedMs),
      encodeMs: diff(stamps.capturedMs ?? stamps.encodeStartMs, stamps.encodeFinishMs) ??
        diff(stamps.encodeStartMs, stamps.encodeFinishMs),
      pacerMs: diff(stamps.encodeFinishMs, stamps.pacerExitMs),
      networkMs: diff(stamps.pacerExitMs ?? stamps.encodeFinishMs, stamps.recvFinishMs) ??
        diff(stamps.recvStartMs, stamps.recvFinishMs),
      assemblyMs: diff(stamps.recvFinishMs, stamps.decodeStartMs),
      decodeMs: diff(stamps.decodeStartMs, stamps.decodeFinishMs),
      renderMs: diff(stamps.decodeFinishMs ?? stamps.renderStartMs, stamps.renderEndMs) ??
        diff(stamps.renderStartMs, stamps.renderEndMs),
      glassToGlassMs: diff(stamps.startCaptureMs, stamps.renderEndMs),
    };
    this.record(sample);
  }

  recordFec(counters: { received?: number; recovered?: number; lost?: number; packetsReceived?: number }): void {
    if (counters.received) this.fecReceived += counters.received;
    if (counters.recovered) this.fecRecovered += counters.recovered;
    if (counters.lost) this.packetsLost += counters.lost;
    if (counters.packetsReceived) this.packetsReceived += counters.packetsReceived;
  }

  noteFecRecovered(n = 1): void {
    this.fecRecovered += n;
  }

  noteFecReceived(n = 1): void {
    this.fecReceived += n;
  }

  notePacketLost(n = 1): void {
    this.packetsLost += n;
  }

  notePacketReceived(n = 1): void {
    this.packetsReceived += n;
  }

  noteDroppedFrame(): void {
    this.droppedFrames++;
  }

  snapshot(): FiveStageQosSnapshot {
    const stages = {} as Record<QosStageKey, StageStats>;
    for (const k of QOS_STAGE_KEYS) stages[k] = computeStageStats(this.buffers.get(k) ?? []);
    const fecRecoveredPct = this.packetsLost > 0 ? (this.fecRecovered / this.packetsLost) * 100 : 0;
    const packetLossPct = this.packetsReceived > 0 ? (this.packetsLost / this.packetsReceived) * 100 : 0;
    return {
      stages,
      fps: {
        captureFps: this.fpsOf(this.captureEvents),
        encodeFps: this.fpsOf(this.encodeEvents),
        recvFps: this.fpsOf(this.recvEvents),
        renderFps: this.fpsOf(this.renderEvents),
      },
      fec: {
        totalFecPacketsReceived: this.fecReceived,
        totalFecPacketsRecovered: this.fecRecovered,
        totalPacketsLost: this.packetsLost,
        totalPacketsReceived: this.packetsReceived,
        fecRecoveredPct,
        packetLossPct,
      },
      framesRecorded: this.framesRecorded,
      droppedFrames: this.droppedFrames,
    };
  }

  /**
   * Emit the `media.qos.stats` JSON snapshot (UU OnQosStats contract
   * shape + YRP v11 `V11MediaQosStatsMsg` wire compatibility): nested
   * per-stage avg/p50/p90/p99, 4-way FPS, FEC/loss counters, transport,
   * plus flat `frame_total_delay` e2e alias.
   */
  toQosStatsJson(
    opts: {
      timestampMs?: number;
      codec?: string;
      trackIndex?: number;
      transport?: "p2p_direct" | "p2p_stun" | "turn_relay" | "ws_relay" | "webrtc_dc" | "quic_dc";
      bitrateBps?: number;
      jitterMs?: number;
      rttMs?: number;
    } = {},
  ): Record<string, unknown> {
    const snap = this.snapshot();
    const e2e = snap.stages.glassToGlassMs;
    const toWireStage = (s: StageStats) => ({ avgMs: s.avg, p50Ms: s.p50, p90Ms: s.p90, p99Ms: s.p99 });
    const clampPct = (p: number) => Math.max(0, Math.min(100, Number.isFinite(p) ? p : 0));
    const flat: Record<string, number> = {};
    for (const k of QOS_STAGE_KEYS) {
      const s = snap.stages[k];
      flat[`streamer_frame_${k}_avg`] = s.avg;
      flat[`streamer_frame_${k}_p50`] = s.p50;
      flat[`streamer_frame_${k}_p90`] = s.p90;
      flat[`streamer_frame_${k}_p99`] = s.p99;
    }
    const out: Record<string, unknown> = {
      v: 1,
      type: "media.qos.stats",
      timestamp: opts.timestampMs ?? Date.now(),
      transport: opts.transport ?? "p2p_direct",
      codec: opts.codec ?? "unknown",
      video_track_index: opts.trackIndex ?? 0,
      stages: {
        ...snap.stages,
        capture: toWireStage(snap.stages.captureMs),
        encode: toWireStage(snap.stages.encodeMs),
        pacer: toWireStage(snap.stages.pacerMs),
        network: toWireStage(snap.stages.networkMs),
        decode: toWireStage(snap.stages.decodeMs),
        render: toWireStage(snap.stages.renderMs),
      },
      total: toWireStage(e2e),
      fps: {
        ...snap.fps,
        capture: snap.fps.captureFps,
        encode: snap.fps.encodeFps,
        recv: snap.fps.recvFps,
        render: snap.fps.renderFps,
      },
      captureFps: snap.fps.captureFps,
      encodeFps: snap.fps.encodeFps,
      recvFps: snap.fps.recvFps,
      renderFps: snap.fps.renderFps,
      frame_total_delay: { avg: e2e.avg, p50: e2e.p50, p90: e2e.p90, p99: e2e.p99, max: e2e.max },
      fec: {
        ...snap.fec,
        recovered: snap.fec.totalFecPacketsRecovered,
        lost: snap.fec.totalPacketsLost,
        recoveredPct: clampPct(snap.fec.fecRecoveredPct),
        lostPct: clampPct(snap.fec.packetLossPct),
      },
      lossPct: clampPct(snap.fec.packetLossPct),
      total_fec_packets_received: snap.fec.totalFecPacketsReceived,
      total_fec_packets_recovered: snap.fec.totalFecPacketsRecovered,
      total_packets_lost: snap.fec.totalPacketsLost,
      fec_recovered_pct: snap.fec.fecRecoveredPct,
      packet_loss_pct: snap.fec.packetLossPct,
      frames_recorded: snap.framesRecorded,
      frames_dropped: snap.droppedFrames,
      ...flat,
    };
    if (opts.bitrateBps !== undefined) out.bitrateBps = Math.round(opts.bitrateBps);
    if (opts.jitterMs !== undefined) out.jitterMs = opts.jitterMs;
    if (opts.rttMs !== undefined) out.rttMs = opts.rttMs;
    return out;
  }

  /** Alias for toQosStatsJson(). */
  toMediaQosStats(opts?: Parameters<FiveStageQosTracker["toQosStatsJson"]>[0]): Record<string, unknown> {
    return this.toQosStatsJson(opts);
  }

  reset(): void {
    for (const buf of this.buffers.values()) buf.length = 0;
    this.captureEvents.length = 0;
    this.encodeEvents.length = 0;
    this.recvEvents.length = 0;
    this.renderEvents.length = 0;
    this.framesRecorded = 0;
    this.droppedFrames = 0;
    this.fecReceived = 0;
    this.fecRecovered = 0;
    this.packetsLost = 0;
    this.packetsReceived = 0;
  }
}

// ---------------------------------------------------------------------------
// Facade + optional real-ffmpeg smoke helper
// ---------------------------------------------------------------------------

export interface Chroma444AbrComponents {
  negotiator: ColorPipelineNegotiator;
  quirks: GpuQuirkEngine;
  gcc: GccRateController;
  qos: FiveStageQosTracker;
}

/** One-object v11 ABR surface (evidence spec §4.2 Chroma444Abr shape). */
export class Chroma444Abr implements Chroma444AbrComponents {
  readonly negotiator: ColorPipelineNegotiator;
  readonly quirks: GpuQuirkEngine;
  readonly gcc: GccRateController;
  readonly qos: FiveStageQosTracker;

  constructor(opts: {
    negotiator?: ColorPipelineNegotiator;
    quirks?: GpuQuirkEngine;
    gcc?: GccRateController;
    qos?: FiveStageQosTracker;
  } = {}) {
    this.negotiator = opts.negotiator ?? new ColorPipelineNegotiator();
    this.quirks = opts.quirks ?? new GpuQuirkEngine();
    this.gcc = opts.gcc ?? new GccRateController();
    this.qos = opts.qos ?? new FiveStageQosTracker();
  }

  negotiate(want: ColorPipelineWant): NegotiateResult {
    return this.negotiator.negotiate(want);
  }

  buildChromaHdrFfmpegArgs(negotiated: NegotiatedColorPipeline, opts?: BuildChromaHdrFfmpegArgsOptions): string[] {
    return buildChromaHdrFfmpegArgs(negotiated, opts);
  }

  setBitRate(tier: BitrateTierName | Partial<SetBitRateParams>): SetBitRateParams {
    return this.gcc.setBitRate(tier);
  }
}

export interface FfmpegChromaEncodeOnceResult {
  ok: boolean;
  bytes: number;
  stderr: string;
  args: string[];
}

/** Run one real ffmpeg encode with built args (verification path; spawns only when called). */
export function encodeOnceWithChromaArgs(args: string[], timeoutMs = 30_000): FfmpegChromaEncodeOnceResult {
  const res = spawnSync("ffmpeg", args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const stdout = (res.stdout as Buffer | undefined) ?? Buffer.alloc(0);
  const stderrRaw = res.stderr as Buffer | string | undefined;
  const stderr = stderrRaw ? stderrRaw.toString() : res.error ? res.error.message : "";
  return { ok: res.status === 0 && stdout.length > 0, bytes: stdout.length, stderr, args };
}
