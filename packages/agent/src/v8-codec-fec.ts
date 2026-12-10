/**
 * YoYoRemote v8 — Next-Gen Multi-Codec Negotiation, Standalone CodecDetector,
 * NACK/RTX Ring Buffer, PLI/FIR Recovery & Headroom-Gated FEC Engine.
 *
 * Clean-room design informed by the observable architecture of UU Remote
 * 4.50's `streamer.dll` / `StreamerCodecDetector.exe`
 * (`.re/evidence/v8/03-streamer-core.md`), surpassing it on the session/media
 * plane that UU keeps monolithic and opaque:
 *
 *  - `CodecNegotiator` — jointly negotiates
 *    `(codec: av1|h265|h264|tile, chroma: 444|420, bitDepth: 10|8, hdr)`
 *    from host encoder caps x client (WebCodecs) decoder caps x the
 *    declarative `codec-policy.ts` GPU/driver/model rules. The v7 policy
 *    engine already computed `disableH265`, `forceSoftwareDecoder` and
 *    `maxDecoderCap` — v7 had no codec to apply them to (evidence gap G1/G10);
 *    here they prune/force/cap candidates deterministically with a reason
 *    trace for every rejection.
 *  - `CodecDetectorProbe` — standalone probe engine in the spirit of UU's
 *    `StreamerCodecDetector --batch <impl> <device_id> <adapter_id>`:
 *    emits structured `BATCH_DIAG,…` / `BATCH_ERROR,…` / `BATCH_DONE` lines
 *    per (impl x codec x chroma x bitdepth x size) combo. Supports a real
 *    `ffmpeg` probe (actually submits one synthetic frame per combo) and a
 *    deterministic injected runner for unit tests. A listed-but-broken
 *    encoder yields `result=fail` and is never negotiated (evidence gap G3).
 *  - `RtxPacketRing` — bounded ring buffer of recent encoded frames keyed by
 *    `seq` for instant NACK retransmission (RTX admission: per-packet retry
 *    cap + byte budget, expiry escalation), plus the PLI/FIR keyframe-request
 *    throttle (min-interval dedup so loss bursts cannot flood IDR frames).
 *  - `XorFecEngine` — group XOR parity FEC (recovers any single lost packet
 *    in a group of K source packets, carried on the wire as a
 *    `MEDIA_FEEDBACK` `FEC_REPAIR` frame) plus a headroom-suppression
 *    governor mirroring UU's observed FEC governor: FEC is spent only while
 *    the congestion estimate shows sustained safe headroom; under sustained
 *    overuse FEC is suppressed (`reason=sustained_overuse`) instead of
 *    adding overhead to a collapsing pipe.
 *  - `BitrateAbrV2` — GCC-inspired delay-gradient + loss-rate bitrate/FPS
 *    controller (300 kbps – 80,000 kbps, 5 – 144 fps) with hysteresis and
 *    smooth ramp-up, replacing v7's fps-first EWMA steps (evidence gap G5).
 *
 * Wire formats reused (frozen 32-byte YRM1 header, PROTOCOL_VERSION = 1):
 *  - codec frames: `VIDEO_H264` (4) / `VIDEO_H265` (9) / `VIDEO_AV1` (10) /
 *    `VIDEO_TILE_DIFF` (2) from `packages/protocol/src/frame.ts`;
 *  - feedback: `MEDIA_FEEDBACK` (12) with kind NACK=1 / PLI=2 / FIR=3 /
 *    FEC_REPAIR=4 (`MediaFeedbackKind`).
 */

import { spawnSync } from "node:child_process";
import {
  FrameType,
  MediaFeedbackKind,
  evaluateCodecPolicy,
  loadDefaultCodecPolicy,
  encodeMediaFrame,
  encodeMediaFeedbackFrame,
  encodeH264Frame,
  encodeH265Frame,
  encodeAv1Frame,
  decodeMediaFrame,
  decodeMediaFeedbackFrame,
  type CodecDecision,
  type CodecPolicyConfig,
  type HardwareProfile,
  type MediaCodecAnswerMsg,
  type MediaCodecOfferMsg,
  type MediaFecConfigMsg,
} from "@yoyoremote/protocol";

// ---------------------------------------------------------------------------
// Shared codec-negotiation types
// ---------------------------------------------------------------------------

/** v8 streaming codec ladder. `tile` = YoYoRemote zero-encode dirty-rect. */
export type V8Codec = "av1" | "h265" | "h264" | "tile";

/** Chroma sampling axis (UU negotiates 4:2:0 vs 4:4:4 end-to-end). */
export type ChromaSampling = "444" | "420";

/** Bit-depth axis (8-bit SDR vs 10-bit HDR-capable). */
export type BitDepth = 8 | 10;

/** One encoder capability entry as probed on the host (agent). */
export interface EncoderCaps {
  codec: V8Codec;
  /** True when backed by a hardware encoder (NVENC/QSV/AMF/VAAPI/VideoToolbox…). */
  hardware: boolean;
  chroma: ChromaSampling[];
  bitDepths: BitDepth[];
  /** Encoder supports HDR metadata (BT.2020/PQ) at 10-bit. */
  hdr?: boolean;
  maxWidth?: number;
  maxHeight?: number;
  maxFps?: number;
  /** Backend implementation label, e.g. "hevc_nvenc", "libx265", "libsvtav1". */
  impl?: string;
}

/** One decoder capability entry as probed on the client (WebCodecs `isConfigSupported`). */
export interface DecoderCaps {
  codec: V8Codec;
  /** Hardware-accelerated decode available. */
  hardware?: boolean;
  chroma: ChromaSampling[];
  bitDepths: BitDepth[];
  /** HDR display/decode support (10-bit + colorSpace). */
  hdr?: boolean;
  maxWidth?: number;
  maxHeight?: number;
  maxFps?: number;
  /** WebCodecs codec string, e.g. "avc1.640028", "hvc1.1.6.L123.B0". */
  profile?: string;
}

/** Inputs to one negotiation round. */
export interface CodecNegotiationInput {
  /** Host (agent) encoder capabilities. */
  hostEncoders: EncoderCaps[];
  /** Client (controller) decoder capabilities. */
  clientDecoders: DecoderCaps[];
  /**
   * Hardware profile of the constrained endpoint, evaluated against
   * `codec-policy.ts`. Typically the controller profile (UU's
   * `disable_h265_codec` rules are controller-scoped) with host facts
   * (logo cpuCores/headless/hasHwH264) folded in when known.
   */
  hardwareProfile: HardwareProfile;
  /** Optional policy override; defaults to the shipped `codec-policy.json`. */
  policy?: CodecPolicyConfig;
  /** Requested capture size/fps (capped by policy + endpoint maxima). */
  width?: number;
  height?: number;
  fps?: number;
  /** Source capture is HDR (enables 10-bit + `hdr:true` when both ends agree). */
  sourceHdr?: boolean;
  /** User/preference wants HDR10 output when possible. */
  preferHdr?: boolean;
  /** User/preference wants 10-bit even for SDR sources (banding avoidance). */
  prefer10Bit?: boolean;
  /** User/preference wants 4:4:4 (text-heavy desktops) when both ends agree. */
  prefer444?: boolean;
  /** Explicit codec preference (beats policy tile preference and scoring). */
  preferCodec?: V8Codec;
  /** Explicitly allow the tile-diff rung (default true — always negotiates). */
  allowTileFallback?: boolean;
  /** Honour the policy `prefer_tile_diff` decision as an override (default true). */
  honourPolicyTile?: boolean;
}

/** A single ranked negotiation candidate. */
export interface CodecCandidate {
  codec: V8Codec;
  chroma: ChromaSampling;
  bitDepth: BitDepth;
  hdr: boolean;
  encoderHardware: boolean;
  decoderHardware: boolean;
  encoderImpl?: string;
  decoderProfile?: string;
  width: number;
  height: number;
  fps: number;
  /** Ranking score (higher wins); surfaced for diagnostics/tests. */
  score: number;
  /** Why this candidate was shaped this way (policy rules, caps, requests). */
  reasons: string[];
}

/** The winning candidate plus the full decision trace. */
export interface NegotiatedCodec extends CodecCandidate {
  policy: CodecDecision;
  /** Every candidate rung that was considered and why it was skipped. */
  rejected: Array<{ codec: V8Codec | string; reason: string }>;
  /** All viable candidates in rank order (winner first). */
  ranked: CodecCandidate[];
}

/** Base codec quality scores (compression efficiency at equal quality). */
const CODEC_BASE_SCORE: Record<Exclude<V8Codec, "tile">, number> = {
  av1: 100,
  h265: 85,
  h264: 60,
};

/** Deterministic tie-break order when scores collide. */
const CODEC_TIE_ORDER: Record<V8Codec, number> = { av1: 0, h265: 1, h264: 2, tile: 3 };

/**
 * Best-known WebCodecs codec string for a (codec, chroma, depth) combo.
 * Anchored on the probe sweep documented in the v8 blueprint
 * (`avc1.640028` High@4.0, `hvc1.1.6.L123.B0`, `av01.0.08M.10.0.110.01` Main
 * 8-bit 4:2:0); 4:4:4/10-bit variants use the closest profile-tier strings
 * and are only ever offered when BOTH endpoints explicitly claim the combo.
 */
export function webCodecsProfileFor(
  codec: Exclude<V8Codec, "tile">,
  chroma: ChromaSampling,
  bitDepth: BitDepth,
): string {
  switch (codec) {
    case "h264":
      if (chroma === "444") return bitDepth === 10 ? "avc1.640028" : "avc1.640028";
      return "avc1.640028";
    case "h265":
      if (chroma === "444") return "hvc1.4.10.L123.B0"; // Main444 tier
      return bitDepth === 10 ? "hvc1.2.4.L123.B0" : "hvc1.1.6.L123.B0"; // Main10 / Main
    case "av1":
      // AV1 WebCodecs profiles are 4:2:0 in practice (Main/High tier).
      return bitDepth === 10 ? "av01.0.10M.10.0.110.01" : "av01.0.08M.10.0.110.01";
  }
}

/** YRM1 `FrameType` carrying one access unit of `codec`. */
export function frameTypeForCodec(codec: V8Codec): number {
  switch (codec) {
    case "av1":
      return FrameType.VIDEO_AV1;
    case "h265":
      return FrameType.VIDEO_H265;
    case "h264":
      return FrameType.VIDEO_H264;
    case "tile":
      return FrameType.VIDEO_TILE_DIFF;
  }
}

/**
 * Encode one codec access unit as a YRM1 frame, dispatching on the negotiated
 * codec (VIDEO_H264 / VIDEO_H265 / VIDEO_AV1 / VIDEO_TILE_DIFF).
 */
export function encodeCodecFrame(
  codec: V8Codec,
  input: {
    seq: number;
    timestampMs: number;
    roomId: string;
    width: number;
    height: number;
    payload: Uint8Array;
    keyframe?: boolean;
    lowLatency?: boolean;
  },
): Buffer {
  switch (codec) {
    case "av1":
      return encodeAv1Frame({ ...input, obu: input.payload });
    case "h265":
      return encodeH265Frame({ ...input, nalUnit: input.payload });
    case "h264":
      return encodeH264Frame({ ...input, nalUnit: input.payload });
    case "tile":
      return encodeMediaFrame({
        type: FrameType.VIDEO_TILE_DIFF,
        payload: input.payload,
        seq: input.seq,
        timestampMs: input.timestampMs,
        roomId: input.roomId,
        width: input.width,
        height: input.height,
        keyframe: input.keyframe,
        lowLatency: input.lowLatency,
      });
  }
}

// ---------------------------------------------------------------------------
// CodecNegotiator
// ---------------------------------------------------------------------------

export class CodecNegotiator {
  private readonly policy: CodecPolicyConfig;

  constructor(opts?: { policy?: CodecPolicyConfig }) {
    this.policy = opts?.policy ?? loadDefaultCodecPolicy();
  }

  /** Evaluate the GPU/driver/model policy for one negotiation input. */
  evaluatePolicy(input: CodecNegotiationInput): CodecDecision {
    return evaluateCodecPolicy(input.hardwareProfile, input.policy ?? this.policy);
  }

  /**
   * Rank every viable (host encoder x client decoder) candidate.
   * Policy consumption is deterministic:
   *  - `disableH265`        → h265 candidates rejected outright;
   *  - `forceSoftwareDecoder` → `decoderHardware=false` on the winner
   *    (mirrors UU's `VideoDecoderSoftwareFallbackWrapper` behaviour);
   *  - `maxDecoderCap`      → negotiated width/height/fps capped to the ceiling;
   *  - `preferredCodec=tile` → tile rung wins (unless `preferCodec` overrides).
   */
  rankCandidates(input: CodecNegotiationInput): {
    candidates: CodecCandidate[];
    rejected: Array<{ codec: V8Codec | string; reason: string }>;
    policy: CodecDecision;
  } {
    const policy = this.evaluatePolicy(input);
    const rejected: Array<{ codec: V8Codec | string; reason: string }> = [];
    const candidates: CodecCandidate[] = [];

    const wantHdr = Boolean(input.preferHdr && input.sourceHdr);
    const want10 = wantHdr || Boolean(input.prefer10Bit);
    const want444 = Boolean(input.prefer444);
    const reqW = input.width ?? 1920;
    const reqH = input.height ?? 1080;
    const reqFps = input.fps ?? 60;
    const cap = policy.maxDecoderCap;
    const cappedW = cap ? Math.min(reqW, cap.maxWidth) : reqW;
    const cappedH = cap ? Math.min(reqH, cap.maxHeight) : reqH;
    const cappedFps = cap ? Math.min(reqFps, cap.maxFps) : reqFps;

    const tileAllowed = input.allowTileFallback !== false;
    const policyTileWins =
      tileAllowed &&
      input.honourPolicyTile !== false &&
      policy.preferredCodec === "tile";

    for (const enc of input.hostEncoders) {
      const codec = enc.codec;
      if (codec === "tile") continue; // tile rung synthesised below
      if (codec === "h265" && policy.disableH265) {
        rejected.push({
          codec,
          reason: `disabled by codec-policy (disableH265; matched: ${policy.matchedRules.join(",") || "gpu-blacklist"})`,
        });
        continue;
      }
      const dec = input.clientDecoders.find((d) => d.codec === codec);
      if (!dec) {
        rejected.push({ codec, reason: "no client decoder advertises this codec" });
        continue;
      }

      // --- chroma intersection (AV1 is 4:2:0-only in WebCodecs practice) ---
      const chromaCommon = enc.chroma.filter((c) => dec.chroma.includes(c));
      const legalChroma =
        codec === "av1" ? chromaCommon.filter((c) => c === "420") : chromaCommon;
      if (legalChroma.length === 0) {
        rejected.push({
          codec,
          reason: `no common chroma sampling (host ${enc.chroma.join("/")} x client ${dec.chroma.join("/")})`,
        });
        continue;
      }
      const chroma: ChromaSampling =
        want444 && legalChroma.includes("444")
          ? "444"
          : legalChroma.includes("420")
            ? "420"
            : legalChroma[0]!;

      // --- bit-depth intersection ---
      const depthCommon = enc.bitDepths.filter((d) => dec.bitDepths.includes(d));
      if (depthCommon.length === 0) {
        rejected.push({
          codec,
          reason: `no common bit depth (host ${enc.bitDepths.join("/")} x client ${dec.bitDepths.join("/")})`,
        });
        continue;
      }
      const bitDepth: BitDepth = want10 && depthCommon.includes(10)
        ? 10
        : depthCommon.includes(8)
          ? 8
          : depthCommon[0]!;

      const hdr = Boolean(wantHdr && bitDepth === 10 && enc.hdr === true && dec.hdr === true);

      // --- effective geometry: policy cap x endpoint maxima x request ---
      const width = Math.min(
        cappedW,
        enc.maxWidth ?? Number.POSITIVE_INFINITY,
        dec.maxWidth ?? Number.POSITIVE_INFINITY,
      );
      const height = Math.min(
        cappedH,
        enc.maxHeight ?? Number.POSITIVE_INFINITY,
        dec.maxHeight ?? Number.POSITIVE_INFINITY,
      );
      const fps = Math.min(
        cappedFps,
        enc.maxFps ?? Number.POSITIVE_INFINITY,
        dec.maxFps ?? Number.POSITIVE_INFINITY,
      );
      if (!Number.isFinite(width) || width < 16 || height < 16 || fps < 1) {
        rejected.push({ codec, reason: "no viable negotiated geometry/fps" });
        continue;
      }

      const decoderHardware = policy.forceSoftwareDecoder ? false : dec.hardware === true;

      // --- scoring: efficiency base + hardware + requested-feature bonuses ---
      let score = CODEC_BASE_SCORE[codec] + (enc.hardware ? 15 : -10);
      if (codec === "av1" && !enc.hardware) score -= 20; // SW AV1 encode latency
      if (decoderHardware) score += 5;
      if (chroma === "444" && want444) score += 8;
      if (bitDepth === 10 && want10) score += 6;
      if (hdr) score += 6;

      const reasons: string[] = [
        `codec ${codec} base ${CODEC_BASE_SCORE[codec]}`,
        enc.hardware ? `hardware encoder ${enc.impl ?? ""}`.trim() : "software encoder",
        `chroma ${chroma} (host x client intersection)`,
        `bitDepth ${bitDepth}${bitDepth === 10 && want10 ? " (requested)" : ""}`,
      ];
      if (hdr) reasons.push("HDR: source HDR + 10-bit + both ends HDR-capable");
      if (policy.forceSoftwareDecoder) {
        reasons.push("forceSoftwareDecoder policy: decoder pinned to software fallback");
      }
      if (cap) {
        reasons.push(
          `maxDecoderCap policy: ${width}x${height}@${fps} (requested ${reqW}x${reqH}@${reqFps})`,
        );
      }
      if (input.preferCodec === codec) {
        score += 10000;
        reasons.push("explicit preferCodec wins");
      }

      candidates.push({
        codec,
        chroma,
        bitDepth,
        hdr,
        encoderHardware: enc.hardware,
        decoderHardware,
        encoderImpl: enc.impl,
        decoderProfile: dec.profile ?? webCodecsProfileFor(codec, chroma, bitDepth),
        width,
        height,
        fps,
        score,
        reasons,
      });
    }

    // --- tile-diff rung (YoYoRemote surpass path, evidence §3 credit) ---
    if (tileAllowed) {
      const tileScore = policyTileWins ? 5000 : 5;
      candidates.push({
        codec: "tile",
        chroma: "444",
        bitDepth: 8,
        hdr: false,
        encoderHardware: false,
        decoderHardware: false,
        encoderImpl: "tile_diff_simd",
        decoderProfile: "canvas2d",
        width: cappedW,
        height: cappedH,
        fps: cappedFps,
        score: tileScore,
        reasons: policyTileWins
          ? [`policy prefer_tile_diff wins (matched: ${policy.matchedRules.join(",") || "prefer-tile"})`]
          : ["zero-encode dirty-rect fallback rung (lossless RGB, no codec dependency)"],
      });
    } else {
      rejected.push({ codec: "tile", reason: "tile fallback disabled by caller" });
    }

    candidates.sort(
      (a, b) => b.score - a.score || CODEC_TIE_ORDER[a.codec] - CODEC_TIE_ORDER[b.codec],
    );
    return { candidates, rejected, policy };
  }

  /**
   * Negotiate the single optimal profile, or `null` when no rung is viable
   * (only possible with `allowTileFallback:false` and no common codec).
   */
  negotiate(input: CodecNegotiationInput): NegotiatedCodec | null {
    const { candidates, rejected, policy } = this.rankCandidates(input);
    const winner = candidates[0];
    if (!winner) return null;
    return { ...winner, policy, rejected, ranked: candidates };
  }

  /** Build the `media.codec.offer` control message for a ranked ladder. */
  buildOffer(
    roomId: string,
    negotiated: NegotiatedCodec,
    opts?: { fec?: boolean },
  ): MediaCodecOfferMsg {
    const offer: MediaCodecOfferMsg = {
      v: 1,
      type: "media.codec.offer",
      roomId,
      codecs: negotiated.ranked.map((c) => ({
        codec: c.codec === "tile" ? "tile_diff" : c.codec,
        width: c.width,
        height: c.height,
        fps: c.fps,
        profile: c.decoderProfile,
      })),
      fec: opts?.fec ?? true,
    };
    if (negotiated.codec !== "tile") offer.prefer = negotiated.codec;
    return offer;
  }

  /** Build the `media.codec.answer` control message for the winning profile. */
  buildAnswer(roomId: string, negotiated: NegotiatedCodec): MediaCodecAnswerMsg {
    return {
      v: 1,
      type: "media.codec.answer",
      roomId,
      codec: negotiated.codec === "tile" ? "tile_diff" : negotiated.codec,
      width: negotiated.width,
      height: negotiated.height,
      fps: negotiated.fps,
      profile: negotiated.decoderProfile,
    };
  }
}

// ---------------------------------------------------------------------------
// CodecDetectorProbe (standalone BATCH_DIAG probe engine)
// ---------------------------------------------------------------------------

export type ProbeKind = "encoder" | "decoder";
export type ProbeCodec = "h264" | "h265" | "av1";
export type ProbeStage = "d3d11_init" | "init" | "codec_query" | "create" | "submit" | "drain";

/** One (impl x codec x chroma x depth x size) probe combination. */
export interface ProbeCombo {
  kind: ProbeKind;
  /** Implementation under test: nvenc|nvdec|qsv|onevpl|amf|dxva|mf|software|ffmpeg|… */
  impl: string;
  codec: ProbeCodec;
  chroma: ChromaSampling;
  bitDepth: BitDepth;
  width: number;
  height: number;
}

/** One probe outcome row (mirrors UU's `BATCH_DIAG` fields). */
export interface ProbeResultRow {
  kind: ProbeKind;
  impl: string;
  codec: string;
  chroma: ChromaSampling;
  bitDepth: BitDepth;
  width: number;
  height: number;
  stage: string;
  result: "ok" | "fail";
  error?: string;
  errorCategory?: string;
  message?: string;
  bytesOut?: number;
  durationMs?: number;
}

/** Structured report returned by one batch probe. */
export interface BatchDiagReport {
  impl: string;
  deviceId: string | number;
  adapterId: string | number;
  rows: ProbeResultRow[];
  /** Raw `BATCH_ERROR,…` lines (init-level failures outside any combo). */
  errors: string[];
  /** Formatted wire lines, terminated by `BATCH_DONE`. */
  lines: string[];
  done: boolean;
  passed: number;
  failed: number;
}

/** Injected deterministic probe runner (unit tests, fake drivers). */
export type ProbeRunner = (
  combo: ProbeCombo,
) => Promise<Partial<ProbeResultRow>> | Partial<ProbeResultRow>;

export interface CodecDetectorOptions {
  impl?: string;
  deviceId?: string | number;
  adapterId?: string | number;
  /** Explicit combo matrix; defaults to {@link CodecDetectorProbe.defaultCombos}. */
  combos?: ProbeCombo[];
  /** Injected runner; when omitted the real ffmpeg probe is used. */
  runner?: ProbeRunner;
  /** ffmpeg binary (default "ffmpeg" from PATH). */
  ffmpegPath?: string;
  /** Per-combo timeout in ms (default 3000). */
  timeoutMs?: number;
  /** Sizes for the default matrix (default 1280x720). */
  sizes?: Array<{ width: number; height: number }>;
}

/** ffmpeg encoder backend for an (impl, codec) pair; null when unmapped. */
export function ffmpegEncoderFor(impl: string, codec: ProbeCodec): string | null {
  const key = impl.toLowerCase();
  if (key === "nvenc") return codec === "h264" ? "h264_nvenc" : codec === "h265" ? "hevc_nvenc" : "av1_nvenc";
  if (key === "qsv" || key === "onevpl") return codec === "h264" ? "h264_qsv" : codec === "h265" ? "hevc_qsv" : "av1_qsv";
  if (key === "vaapi" || key === "dxva") return codec === "h264" ? "h264_vaapi" : codec === "h265" ? "hevc_vaapi" : "av1_vaapi";
  if (key === "amf") return codec === "h264" ? "h264_amf" : codec === "h265" ? "hevc_amf" : "av1_amf";
  // software / ffmpeg / openh264 … → pure-software encoders
  return codec === "h264" ? "libx264" : codec === "h265" ? "libx265" : "libsvtav1";
}

/** ffmpeg decoder backend for an (impl, codec) pair; null when unmapped. */
export function ffmpegDecoderFor(impl: string, codec: ProbeCodec): string | null {
  const key = impl.toLowerCase();
  if (key === "nvdec" || key === "cuvid") return codec === "h264" ? "h264_cuvid" : codec === "h265" ? "hevc_cuvid" : "av1_cuvid";
  if (key === "qsv" || key === "onevpl") return codec === "h264" ? "h264_qsv" : codec === "h265" ? "hevc_qsv" : "av1_qsv";
  if (key === "vaapi" || key === "dxva") return codec === "h264" ? "h264_vaapi" : codec === "h265" ? "hevc_vaapi" : "av1_vaapi";
  // software fallback decoder exists for every codec in native ffmpeg
  return codec === "h264" ? "h264" : codec === "h265" ? "hevc" : "av1";
}

/** ffmpeg pixel format for a (chroma, depth) combo. */
export function ffmpegPixFmt(chroma: ChromaSampling, bitDepth: BitDepth): string {
  if (chroma === "444") return bitDepth === 10 ? "yuv444p10le" : "yuv444p";
  return bitDepth === 10 ? "yuv420p10le" : "yuv420p";
}

/**
 * Standalone codec probe engine. Mirrors the *pattern* of UU's
 * `StreamerCodecDetector --batch` (spawned per adapter/impl so a crashing
 * driver combo cannot take the agent down) without copying its binary:
 * each combo is probed independently, failures are captured per-stage, and
 * the batch always terminates with `BATCH_DONE`.
 */
export class CodecDetectorProbe {
  private readonly opts: CodecDetectorOptions;

  constructor(opts: CodecDetectorOptions = {}) {
    this.opts = opts;
  }

  /** Default full matrix for one impl: encoders+decoders x codecs x chroma x depth x sizes. */
  static defaultCombos(
    impl: string,
    sizes: Array<{ width: number; height: number }> = [{ width: 1280, height: 720 }],
  ): ProbeCombo[] {
    const combos: ProbeCombo[] = [];
    for (const kind of ["encoder", "decoder"] as const) {
      for (const codec of ["h264", "h265", "av1"] as const) {
        for (const chroma of ["420", "444"] as const) {
          for (const bitDepth of [8, 10] as const) {
            for (const size of sizes) {
              combos.push({ kind, impl, codec, chroma, bitDepth, width: size.width, height: size.height });
            }
          }
        }
      }
    }
    return combos;
  }

  /** Format one row as a UU-style `BATCH_DIAG,…` line. */
  static formatBatchLine(row: ProbeResultRow): string {
    const clean = (s: string | undefined): string => (s ?? "").replace(/,/g, ";").replace(/\n/g, " ");
    const parts = [
      "BATCH_DIAG",
      `impl=${row.impl}`,
      `kind=${row.kind}`,
      `codec=${row.codec}`,
      `chroma=${row.chroma}`,
      `bitdepth=${row.bitDepth}`,
      `size=${row.width}x${row.height}`,
      `stage=${row.stage}`,
      `result=${row.result}`,
      `error=${clean(row.error)}`,
    ];
    if (row.errorCategory) parts.push(`error_category=${clean(row.errorCategory)}`);
    if (row.message) parts.push(`error_message=${clean(row.message)}`);
    return parts.join(",");
  }

  /** Parse `BATCH_DIAG` / `BATCH_ERROR` / `BATCH_DONE` output back into a report. */
  static parseBatchOutput(
    text: string,
    meta?: { impl?: string; deviceId?: string | number; adapterId?: string | number },
  ): BatchDiagReport {
    const rows: ProbeResultRow[] = [];
    const errors: string[] = [];
    let done = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line === "BATCH_DONE") {
        done = true;
        continue;
      }
      if (line.startsWith("BATCH_ERROR")) {
        errors.push(line);
        continue;
      }
      if (!line.startsWith("BATCH_DIAG")) continue;
      const fields = new Map<string, string>();
      for (const part of line.slice("BATCH_DIAG,".length).split(",")) {
        const eq = part.indexOf("=");
        if (eq > 0) fields.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
      }
      const sizeRaw = fields.get("size") ?? "0x0";
      const [wRaw, hRaw] = sizeRaw.split("x");
      const chromaRaw = fields.get("chroma") ?? fields.get("chroma_name") ?? "420";
      const depthRaw = fields.get("bitdepth") ?? fields.get("bit_depth") ?? "8";
      rows.push({
        kind: fields.get("kind") === "encoder" ? "encoder" : "decoder",
        impl: fields.get("impl") ?? fields.get("decoder_name") ?? "unknown",
        codec: fields.get("codec") ?? fields.get("codec_name") ?? "unknown",
        chroma: chromaRaw === "444" ? "444" : "420",
        bitDepth: Number(depthRaw) === 10 ? 10 : 8,
        width: Number(wRaw) || 0,
        height: Number(hRaw) || 0,
        stage: fields.get("stage") ?? "create",
        result: fields.get("result") === "fail" ? "fail" : "ok",
        error: fields.get("error") || undefined,
        errorCategory: fields.get("error_category") || undefined,
        message: fields.get("error_message") || undefined,
      });
    }
    return {
      impl: meta?.impl ?? rows[0]?.impl ?? "unknown",
      deviceId: meta?.deviceId ?? 0,
      adapterId: meta?.adapterId ?? 0,
      rows,
      errors,
      lines: text.split(/\r?\n/).filter((l) => l.trim().length > 0),
      done,
      passed: rows.filter((r) => r.result === "ok").length,
      failed: rows.filter((r) => r.result === "fail").length,
    };
  }

  /**
   * Real ffmpeg probe for one combo. Encoders actually submit one synthetic
   * frame (testsrc) and drain the null muxer; decoders are stage-checked
   * via `ffmpeg -h decoder=<name>` availability (a full synthetic decode
   * round-trip would need a pre-encoded fixture per combo). Never throws.
   */
  probeWithFfmpeg(combo: ProbeCombo): ProbeResultRow {
    const started = Date.now();
    const base: ProbeResultRow = {
      kind: combo.kind,
      impl: combo.impl,
      codec: combo.codec,
      chroma: combo.chroma,
      bitDepth: combo.bitDepth,
      width: combo.width,
      height: combo.height,
      stage: "create",
      result: "fail",
    };
    const ffmpegPath = this.opts.ffmpegPath ?? "ffmpeg";
    const timeoutMs = this.opts.timeoutMs ?? 3000;
    try {
      if (combo.kind === "encoder") {
        const enc = ffmpegEncoderFor(combo.impl, combo.codec);
        if (!enc) return { ...base, stage: "codec_query", error: "no_encoder_mapping", errorCategory: "unsupported_impl", message: `no ffmpeg encoder for impl=${combo.impl} codec=${combo.codec}` };
        const pixFmt = ffmpegPixFmt(combo.chroma, combo.bitDepth);
        const r = spawnSync(
          ffmpegPath,
          [
            "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", `testsrc=size=${combo.width}x${combo.height}:rate=1`,
            "-frames:v", "1", "-c:v", enc, "-pix_fmt", pixFmt,
            "-y", "-f", "null", "-",
          ],
          { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, encoding: "utf8" },
        );
        const durationMs = Date.now() - started;
        if (r.error) {
          return { ...base, stage: "init", error: "probe_unavailable", errorCategory: "spawn_failed", message: String(r.error.message ?? r.error), durationMs };
        }
        if (r.status === 0) {
          return { ...base, stage: "drain", result: "ok", durationMs, bytesOut: 1 };
        }
        const msg = (r.stderr ?? "").split("\n").find((l) => l.trim().length > 0)?.trim() ?? `ffmpeg exited ${r.status}`;
        return { ...base, stage: "submit", error: "encoder_failed", errorCategory: "create_or_submit", message: msg, durationMs };
      }
      // decoder: availability probe via `ffmpeg -h decoder=<name>`
      const dec = ffmpegDecoderFor(combo.impl, combo.codec);
      if (!dec) return { ...base, stage: "codec_query", error: "no_decoder_mapping", errorCategory: "unsupported_impl" };
      const r = spawnSync(ffmpegPath, ["-hide_banner", "-h", `decoder=${dec}`], {
        stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, encoding: "utf8",
      });
      const durationMs = Date.now() - started;
      if (r.error) {
        return { ...base, stage: "init", error: "probe_unavailable", errorCategory: "spawn_failed", message: String(r.error.message ?? r.error), durationMs };
      }
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      if (r.status === 0 && /Decoder|codec/i.test(out)) {
        return { ...base, stage: "codec_query", result: "ok", durationMs };
      }
      return { ...base, stage: "codec_query", error: "decoder_missing", errorCategory: "codec_query", message: `no ffmpeg decoder ${dec}`, durationMs };
    } catch (err) {
      return { ...base, stage: "init", error: "probe_exception", errorCategory: "spawn_failed", message: err instanceof Error ? err.message : String(err), durationMs: Date.now() - started };
    }
  }

  /** Probe a single combo with the configured runner (injected or ffmpeg). */
  async probeOne(combo: ProbeCombo): Promise<ProbeResultRow> {
    const started = Date.now();
    const defaults: ProbeResultRow = {
      kind: combo.kind,
      impl: combo.impl,
      codec: combo.codec,
      chroma: combo.chroma,
      bitDepth: combo.bitDepth,
      width: combo.width,
      height: combo.height,
      stage: "create",
      result: "fail",
    };
    if (!this.opts.runner) return this.probeWithFfmpeg(combo);
    const timeoutMs = this.opts.timeoutMs ?? 3000;
    try {
      const partial = await Promise.race([
        Promise.resolve(this.opts.runner(combo)),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error(`probe timeout after ${timeoutMs}ms`)), timeoutMs),
        ),
      ]);
      return {
        ...defaults,
        ...partial,
        kind: combo.kind,
        impl: partial.impl ?? combo.impl,
        codec: partial.codec ?? combo.codec,
        chroma: partial.chroma ?? combo.chroma,
        bitDepth: partial.bitDepth ?? combo.bitDepth,
        width: partial.width ?? combo.width,
        height: partial.height ?? combo.height,
        durationMs: partial.durationMs ?? Date.now() - started,
      };
    } catch (err) {
      const timedOut = err instanceof Error && /timeout/i.test(err.message);
      return {
        ...defaults,
        stage: timedOut ? "submit" : "create",
        error: timedOut ? "probe_timeout" : "probe_exception",
        errorCategory: timedOut ? "timeout" : "runner_failed",
        message: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started,
      };
    }
  }

  /**
   * Run one batch (UU: `StreamerCodecDetector --batch <impl> <device_id>
   * <adapter_id>`). One bad combo never aborts the batch; the report always
   * ends with `BATCH_DONE`.
   */
  async probeBatch(implOverride?: string): Promise<BatchDiagReport> {
    const impl = implOverride ?? this.opts.impl ?? "software";
    const deviceId = this.opts.deviceId ?? 0;
    const adapterId = this.opts.adapterId ?? 0;
    const combos =
      this.opts.combos ??
      CodecDetectorProbe.defaultCombos(impl, this.opts.sizes ?? [{ width: 1280, height: 720 }]);
    const rows: ProbeResultRow[] = [];
    for (const combo of combos) {
      rows.push(await this.probeOne({ ...combo, impl: combo.impl === "software" && implOverride ? impl : combo.impl }));
    }
    const lines = rows.map((r) => CodecDetectorProbe.formatBatchLine(r));
    lines.push("BATCH_DONE");
    return {
      impl,
      deviceId,
      adapterId,
      rows,
      errors: [],
      lines,
      done: true,
      passed: rows.filter((r) => r.result === "ok").length,
      failed: rows.filter((r) => r.result === "fail").length,
    };
  }

  /** Passing rows (optionally restricted to encoders or decoders). */
  static supportedRows(report: BatchDiagReport, kind?: ProbeKind): ProbeResultRow[] {
    return report.rows.filter(
      (r) => r.result === "ok" && (kind === undefined || r.kind === kind),
    );
  }
}

/**
 * Convert passing encoder rows of a probe report into negotiator-ready
 * `EncoderCaps`. A listed-but-failing encoder produces NO entry, so it can
 * never be negotiated (evidence §4.5 acceptance).
 */
export function encoderCapsFromProbe(
  report: BatchDiagReport,
  opts?: { hardware?: boolean },
): EncoderCaps[] {
  const byCodec = new Map<string, EncoderCaps>();
  for (const row of CodecDetectorProbe.supportedRows(report, "encoder")) {
    const codec = row.codec as V8Codec;
    if (codec !== "h264" && codec !== "h265" && codec !== "av1") continue;
    let caps = byCodec.get(codec);
    if (!caps) {
      caps = {
        codec,
        hardware: opts?.hardware ?? false,
        chroma: [],
        bitDepths: [],
        impl: ffmpegEncoderFor(row.impl, codec as ProbeCodec) ?? row.impl,
      };
      byCodec.set(codec, caps);
    }
    if (!caps.chroma.includes(row.chroma)) caps.chroma.push(row.chroma);
    if (!caps.bitDepths.includes(row.bitDepth)) caps.bitDepths.push(row.bitDepth);
    caps.maxWidth = Math.max(caps.maxWidth ?? 0, row.width);
    caps.maxHeight = Math.max(caps.maxHeight ?? 0, row.height);
  }
  return [...byCodec.values()];
}

// ---------------------------------------------------------------------------
// RtxPacketRing — NACK retransmission buffer + PLI/FIR throttle
// ---------------------------------------------------------------------------

export interface RtxRingOptions {
  /** Max frames retained (default 256 ≈ 2 s at 120 fps / 4 s at 60 fps). */
  capacity?: number;
  /** Byte budget for the whole ring; oldest frames evict first (default 64 MiB). */
  maxBytes?: number;
  /** Frames older than this are expired on access/prune (default 2000 ms). */
  maxAgeMs?: number;
  /** Max NACK retransmits per frame before escalation (default 3). */
  maxRetries?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface RtxNackResult {
  /** Frames found in the ring and cleared for retransmission (RTX). */
  retransmits: Array<{ seq: number; payload: Uint8Array }>;
  /** Seqs not present (evicted/never stored). */
  missed: number[];
  /** Seqs present but past `maxAgeMs` (dropped; escalate to PLI). */
  expired: number[];
  /** Seqs whose retry budget is exhausted (never_nack_more). */
  exhausted: number[];
  /** Seqs found but skipped because the byte budget ran out this round. */
  deferred: number[];
}

interface RtxEntry {
  payload: Uint8Array;
  isKeyframe: boolean;
  storedAtMs: number;
  nackCount: number;
}

export interface KeyframeRequestDecision {
  /** True when the caller should emit PLI/FIR (and force a keyframe). */
  send: boolean;
  kind: "pli" | "fir";
  /** UU-style counters after this decision. */
  pliCount: number;
  firCount: number;
  /** Unanswered keyframe requests so far (escalates caller behaviour). */
  unanswered: number;
  /** Milliseconds until the next request may be sent (0 when `send`). */
  retryInMs: number;
  reason: string;
}

/**
 * Bounded retransmission ring. Recent encoded frames are stored by `seq`;
 * a receiver NACK (`MEDIA_FEEDBACK` kind NACK) is answered instantly from
 * the ring instead of waiting for a fresh keyframe. PLI/FIR requests are
 * throttled (default ≥500 ms apart for PLI) so loss bursts cannot storm
 * IDR frames — the sender instead relies on RTX/FEC first.
 */
export class RtxPacketRing {
  private readonly capacity: number;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private readonly maxRetries: number;
  private readonly nowFn: () => number;
  private readonly ring = new Map<number, RtxEntry>();
  private totalBytes = 0;
  private hitCount = 0;
  private missCount = 0;
  private evictionCount = 0;
  private expiryCount = 0;
  private retransmitBytes = 0;

  // PLI/FIR throttle state (UU counters pliCount/firCount analogues).
  private lastPliAtMs: number | null = null;
  private lastFirAtMs: number | null = null;
  private pliTotal = 0;
  private firTotal = 0;
  private unansweredKeyframes = 0;

  constructor(opts: RtxRingOptions = {}) {
    this.capacity = opts.capacity ?? 256;
    this.maxBytes = opts.maxBytes ?? 64 * 1024 * 1024;
    this.maxAgeMs = opts.maxAgeMs ?? 2000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  get size(): number {
    return this.ring.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get stats(): {
    stored: number;
    bytes: number;
    hits: number;
    misses: number;
    evictions: number;
    expired: number;
    retransmitBytes: number;
    pliCount: number;
    firCount: number;
    unansweredKeyframes: number;
  } {
    return {
      stored: this.ring.size,
      bytes: this.totalBytes,
      hits: this.hitCount,
      misses: this.missCount,
      evictions: this.evictionCount,
      expired: this.expiryCount,
      retransmitBytes: this.retransmitBytes,
      pliCount: this.pliTotal,
      firCount: this.firTotal,
      unansweredKeyframes: this.unansweredKeyframes,
    };
  }

  /**
   * Store one encoded frame by seq. Evicts oldest frames while over the
   * count/byte budget. Re-storing a seq refreshes its position and age.
   */
  store(
    seq: number,
    payload: Uint8Array,
    opts?: { isKeyframe?: boolean; nowMs?: number },
  ): boolean {
    const key = seq >>> 0;
    const copy = Uint8Array.from(payload);
    const prev = this.ring.get(key);
    if (prev) {
      this.totalBytes -= prev.payload.length;
      this.ring.delete(key);
    }
    this.ring.set(key, {
      payload: copy,
      isKeyframe: opts?.isKeyframe === true,
      storedAtMs: opts?.nowMs ?? this.nowFn(),
      nackCount: 0,
    });
    this.totalBytes += copy.length;
    this.evictOverflow();
    return true;
  }

  private evictOverflow(): void {
    while (this.ring.size > this.capacity || this.totalBytes > this.maxBytes) {
      const oldest = this.ring.keys().next();
      if (oldest.done) break;
      const entry = this.ring.get(oldest.value)!;
      this.totalBytes -= entry.payload.length;
      this.ring.delete(oldest.value);
      this.evictionCount++;
    }
  }

  /** True when `seq` is retained and not expired at `nowMs`. */
  has(seq: number, nowMs?: number): boolean {
    return this.peek(seq, nowMs) !== null;
  }

  /** Fetch a retained frame (a copy), or null on miss/expiry. */
  get(seq: number, nowMs?: number): Uint8Array | null {
    const entry = this.peek(seq, nowMs);
    if (!entry) {
      this.missCount++;
      return null;
    }
    this.hitCount++;
    return Uint8Array.from(entry.payload);
  }

  private peek(seq: number, nowMs?: number): RtxEntry | null {
    const key = seq >>> 0;
    const entry = this.ring.get(key);
    if (!entry) return null;
    const now = nowMs ?? this.nowFn();
    if (now - entry.storedAtMs > this.maxAgeMs) {
      this.totalBytes -= entry.payload.length;
      this.ring.delete(key);
      this.expiryCount++;
      return null;
    }
    return entry;
  }

  /** Forget a frame the receiver has confirmed (ACK-equivalent). */
  acknowledge(seq: number): boolean {
    const key = seq >>> 0;
    const entry = this.ring.get(key);
    if (!entry) return false;
    this.totalBytes -= entry.payload.length;
    this.ring.delete(key);
    return true;
  }

  /** Drop every frame older than `maxAgeMs`; returns how many were dropped. */
  prune(nowMs?: number): number {
    const now = nowMs ?? this.nowFn();
    let dropped = 0;
    for (const [seq, entry] of this.ring) {
      if (now - entry.storedAtMs > this.maxAgeMs) {
        this.totalBytes -= entry.payload.length;
        this.ring.delete(seq);
        this.expiryCount++;
        dropped++;
      }
    }
    return dropped;
  }

  /**
   * Answer a NACK list: retransmit hits (respecting per-frame retry cap and
   * an optional byte budget), classify the rest as missed/expired/exhausted
   * so the caller can escalate (PLI after repeated exhaustion/expire).
   */
  handleNack(
    seqs: number[],
    opts?: { nowMs?: number; budgetBytes?: number },
  ): RtxNackResult {
    const now = opts?.nowMs ?? this.nowFn();
    let budget = opts?.budgetBytes ?? Number.POSITIVE_INFINITY;
    const result: RtxNackResult = {
      retransmits: [],
      missed: [],
      expired: [],
      exhausted: [],
      deferred: [],
    };
    for (const rawSeq of seqs) {
      const seq = rawSeq >>> 0;
      const entry = this.ring.get(seq);
      if (!entry) {
        this.missCount++;
        result.missed.push(seq);
        continue;
      }
      if (now - entry.storedAtMs > this.maxAgeMs) {
        this.totalBytes -= entry.payload.length;
        this.ring.delete(seq);
        this.expiryCount++;
        result.expired.push(seq);
        continue;
      }
      if (entry.nackCount >= this.maxRetries) {
        result.exhausted.push(seq);
        continue;
      }
      if (entry.payload.length > budget) {
        result.deferred.push(seq);
        continue;
      }
      entry.nackCount++;
      budget -= entry.payload.length;
      this.retransmitBytes += entry.payload.length;
      this.hitCount++;
      result.retransmits.push({ seq, payload: Uint8Array.from(entry.payload) });
    }
    return result;
  }

  /**
   * PLI/FIR throttle gate. Returns `send:true` only when the minimum
   * interval since the last request of that kind has elapsed (PLI ≥500 ms,
   * FIR ≥250 ms by default — FIR is the stronger, rarer signal). Suppressed
   * requests return the remaining wait so callers can schedule a retry.
   */
  requestKeyframe(
    kind: "pli" | "fir",
    nowMs?: number,
    opts?: { minPliIntervalMs?: number; minFirIntervalMs?: number },
  ): KeyframeRequestDecision {
    const now = nowMs ?? this.nowFn();
    const minInterval =
      kind === "pli" ? (opts?.minPliIntervalMs ?? 500) : (opts?.minFirIntervalMs ?? 250);
    const last = kind === "pli" ? this.lastPliAtMs : this.lastFirAtMs;
    if (last !== null && now - last < minInterval) {
      return {
        send: false,
        kind,
        pliCount: this.pliTotal,
        firCount: this.firTotal,
        unanswered: this.unansweredKeyframes,
        retryInMs: minInterval - (now - last),
        reason: `throttled: ${kind.toUpperCase()} within ${minInterval}ms min-interval`,
      };
    }
    if (kind === "pli") {
      this.lastPliAtMs = now;
      this.pliTotal++;
    } else {
      this.lastFirAtMs = now;
      this.firTotal++;
    }
    this.unansweredKeyframes++;
    return {
      send: true,
      kind,
      pliCount: this.pliTotal,
      firCount: this.firTotal,
      unanswered: this.unansweredKeyframes,
      retryInMs: 0,
      reason: kind === "pli" ? "pli admitted (keyframe requested)" : "fir admitted (full intra requested)",
    };
  }

  /** Boolean convenience wrapper over {@link requestKeyframe}. */
  tryRequestPli(nowMs?: number): boolean {
    return this.requestKeyframe("pli", nowMs).send;
  }

  /** Boolean convenience wrapper over {@link requestKeyframe}. */
  tryRequestFir(nowMs?: number): boolean {
    return this.requestKeyframe("fir", nowMs).send;
  }

  /** Sender produced the requested keyframe; clear the unanswered counter. */
  noteKeyframeSent(): void {
    this.unansweredKeyframes = 0;
  }

  /** Reset PLI/FIR throttle state (session restart / renegotiation). */
  resetKeyframeThrottle(): void {
    this.lastPliAtMs = null;
    this.lastFirAtMs = null;
    this.unansweredKeyframes = 0;
  }
}

/** Build a NACK `MEDIA_FEEDBACK` frame for `seqs` (1..1024 entries). */
export function buildNackFrame(input: {
  seq: number;
  timestampMs: number;
  roomId: string;
  seqs: number[];
}): Buffer {
  return encodeMediaFeedbackFrame({
    seq: input.seq,
    timestampMs: input.timestampMs,
    roomId: input.roomId,
    kind: MediaFeedbackKind.NACK,
    seqs: input.seqs,
  });
}

/** Build a PLI `MEDIA_FEEDBACK` frame (extra = picture seq the loss was seen at). */
export function buildPliFrame(input: {
  seq: number;
  timestampMs: number;
  roomId: string;
  atSeq?: number;
}): Buffer {
  return encodeMediaFeedbackFrame({
    seq: input.seq,
    timestampMs: input.timestampMs,
    roomId: input.roomId,
    kind: MediaFeedbackKind.PLI,
    extra: input.atSeq ?? 0,
  });
}

/** Build a FIR `MEDIA_FEEDBACK` frame (extra = picture seq the loss was seen at). */
export function buildFirFrame(input: {
  seq: number;
  timestampMs: number;
  roomId: string;
  atSeq?: number;
}): Buffer {
  return encodeMediaFeedbackFrame({
    seq: input.seq,
    timestampMs: input.timestampMs,
    roomId: input.roomId,
    kind: MediaFeedbackKind.FIR,
    extra: input.atSeq ?? 0,
  });
}

// ---------------------------------------------------------------------------
// XorFecEngine — group XOR parity FEC + headroom-suppression governor
// ---------------------------------------------------------------------------

/** Default source packets per FEC group (K in K+1 XOR parity). */
export const DEFAULT_FEC_GROUP_SIZE = 10;

export interface FecGroupPacket {
  seq: number;
  data: Uint8Array;
}

/** One XOR repair packet protecting a consecutive group of source packets. */
export interface FecRepair {
  /** Seq of the first source packet in the group (`baseSeq`). */
  baseSeq: number;
  /** Number of source packets in the group (K). */
  groupSize: number;
  /** Repair index within the group (0 for the single XOR parity). */
  repairIdx: number;
  /** Pure parity bytes: XOR of all source packets zero-padded to `maxLen`. */
  parity: Uint8Array;
  /** Length of every source packet, in group order (for exact recovery). */
  lengths: number[];
  /** Max source packet length (= parity length). */
  maxLen: number;
}

export interface FecHeadroomSample {
  /** GCC-style estimated available bandwidth, kbps. */
  estimatedKbps?: number;
  /** Current send bitrate, kbps. */
  currentKbps?: number;
  /** Direct headroom ratio: (estimate-current)/estimate, 0..1+. */
  headroomRatio?: number;
  /** Recent loss rate 0..1 (high loss also counts as overuse). */
  lossRate?: number;
  nowMs?: number;
}

export interface FecGovernorState {
  enabled: boolean;
  suppressed: boolean;
  /** UU governor reason strings: safe_headroom | sustained_overuse | manual | reset. */
  reason: string;
  headroomRatio: number | null;
  suppressedGroups: number;
  repairsSent: number;
  recoveredPackets: number;
  unrecoverableGroups: number;
  transitions: Array<{ atMs: number; enabled: boolean; reason: string }>;
}

export interface XorFecOptions {
  /** Preferred group size K (groups are built from this many packets). */
  groupSize?: number;
  /** Suppress FEC when sustained headroom drops below this ratio (default 0.10). */
  suppressBelowRatio?: number;
  /** Re-enable FEC after sustained headroom rises above this ratio (default 0.20). */
  resumeAboveRatio?: number;
  /** Consecutive overuse samples before suppression (default 3). */
  overuseStreakNeeded?: number;
  /** Consecutive safe samples before re-enabling (default 3). */
  safeStreakNeeded?: number;
  now?: () => number;
}

/** XOR-accumulate `data` into `out` (zero-padding reads past `data.length`). */
function xorInto(out: Uint8Array, data: Uint8Array): void {
  for (let i = 0; i < data.length; i++) out[i] = out[i]! ^ data[i]!;
}

/** Pure XOR parity of a packet list, zero-padded to the max packet length. */
export function xorParity(packets: Uint8Array[]): Uint8Array {
  let maxLen = 0;
  for (const p of packets) maxLen = Math.max(maxLen, p.length);
  const parity = new Uint8Array(maxLen);
  for (const p of packets) xorInto(parity, p);
  return parity;
}

/**
 * Group XOR FEC engine with headroom-suppression governor.
 *
 * FEC wire format rides the existing `MEDIA_FEEDBACK` FEC_REPAIR frame:
 * `[u32 baseSeq][u16 groupSize][u16 repairIdx][blob]`, where the blob is
 * this engine's self-describing header `[u32 maxLen][u32 len0..lenK-1]`
 * followed by the pure parity bytes. The embedded length table lets the
 * receiver truncate the recovered packet to its exact original length even
 * though the XOR itself runs over zero-padded inputs.
 */
export class XorFecEngine {
  private readonly groupSizeDefault: number;
  private readonly suppressBelow: number;
  private readonly resumeAbove: number;
  private readonly overuseNeeded: number;
  private readonly safeNeeded: number;
  private readonly nowFn: () => number;

  private enabled = true;
  private reason = "safe_headroom";
  private headroomRatio: number | null = null;
  private overuseStreak = 0;
  private safeStreak = 0;
  private suppressedGroups = 0;
  private repairsSent = 0;
  private recoveredPackets = 0;
  private unrecoverableGroups = 0;
  private readonly transitions: Array<{ atMs: number; enabled: boolean; reason: string }> = [];

  constructor(opts: XorFecOptions = {}) {
    this.groupSizeDefault = opts.groupSize ?? DEFAULT_FEC_GROUP_SIZE;
    this.suppressBelow = opts.suppressBelowRatio ?? 0.1;
    this.resumeAbove = opts.resumeAboveRatio ?? 0.2;
    this.overuseNeeded = opts.overuseStreakNeeded ?? 3;
    this.safeNeeded = opts.safeStreakNeeded ?? 3;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  get governor(): FecGovernorState {
    return {
      enabled: this.enabled,
      suppressed: !this.enabled,
      reason: this.reason,
      headroomRatio: this.headroomRatio,
      suppressedGroups: this.suppressedGroups,
      repairsSent: this.repairsSent,
      recoveredPackets: this.recoveredPackets,
      unrecoverableGroups: this.unrecoverableGroups,
      transitions: [...this.transitions],
    };
  }

  get fecEnabled(): boolean {
    return this.enabled;
  }

  /** Preferred K for subsequent groups. */
  get groupSize(): number {
    return this.groupSizeDefault;
  }

  private setEnabled(enabled: boolean, reason: string, nowMs?: number): void {
    if (this.enabled === enabled && this.reason === reason) return;
    this.enabled = enabled;
    this.reason = reason;
    this.transitions.push({ atMs: nowMs ?? this.nowFn(), enabled, reason });
    if (this.transitions.length > 64) this.transitions.splice(0, this.transitions.length - 64);
  }

  /** Manual override (session end / operator toggle). Reason `manual`. */
  setEnabledManually(enabled: boolean, nowMs?: number): void {
    this.overuseStreak = 0;
    this.safeStreak = 0;
    this.setEnabled(enabled, "manual", nowMs);
  }

  /**
   * Feed one congestion/headroom sample into the suppression governor.
   * Sustained overuse (headroom below threshold, or heavy loss) suppresses
   * FEC; sustained safe headroom re-enables it. Single noisy samples never
   * flap the state (hysteresis via streaks + separate on/off thresholds).
   */
  updateHeadroom(sample: FecHeadroomSample): FecGovernorState {
    let ratio: number | null = null;
    if (typeof sample.headroomRatio === "number" && Number.isFinite(sample.headroomRatio)) {
      ratio = sample.headroomRatio;
    } else if (
      typeof sample.estimatedKbps === "number" &&
      typeof sample.currentKbps === "number" &&
      sample.estimatedKbps > 0
    ) {
      ratio = Math.max(0, (sample.estimatedKbps - sample.currentKbps) / sample.estimatedKbps);
    }
    if (ratio !== null) this.headroomRatio = ratio;

    const highLoss = typeof sample.lossRate === "number" && sample.lossRate > 0.08;
    const overuse = highLoss || (ratio !== null && ratio < this.suppressBelow);
    const safe = !highLoss && ratio !== null && ratio >= this.resumeAbove;

    if (overuse) {
      this.overuseStreak++;
      this.safeStreak = 0;
      if (this.overuseStreak >= this.overuseNeeded && this.enabled) {
        this.setEnabled(false, "sustained_overuse", sample.nowMs);
      }
    } else if (safe) {
      this.safeStreak++;
      this.overuseStreak = 0;
      if (this.safeStreak >= this.safeNeeded && !this.enabled) {
        this.setEnabled(true, "safe_headroom", sample.nowMs);
      }
    } else {
      // Neutral zone (between thresholds): hold state, break both streaks.
      this.overuseStreak = 0;
      this.safeStreak = 0;
    }
    return this.governor;
  }

  /** Convenience: set the headroom ratio directly (tests / simple loops). */
  setHeadroomRatio(ratio: number, nowMs?: number): FecGovernorState {
    return this.updateHeadroom({ headroomRatio: ratio, nowMs });
  }

  /**
   * Build the XOR repair packet for one group of source packets.
   * Returns `null` (and counts a suppressed group) while the governor has
   * FEC suppressed. Throws when seqs are not one consecutive run — repair
   * addressing (`baseSeq + offset`) depends on it.
   */
  encodeGroup(packets: FecGroupPacket[]): FecRepair | null {
    if (packets.length === 0) throw new Error("FEC group must contain at least one packet");
    const sorted = [...packets].sort((a, b) => a.seq - b.seq);
    const baseSeq = sorted[0]!.seq >>> 0;
    for (let i = 1; i < sorted.length; i++) {
      if ((sorted[i]!.seq >>> 0) !== ((baseSeq + i) >>> 0)) {
        throw new Error(`FEC group seqs must be consecutive from baseSeq ${baseSeq} (gap at index ${i})`);
      }
    }
    if (!this.enabled) {
      this.suppressedGroups++;
      return null;
    }
    const parity = xorParity(sorted.map((p) => p.data));
    this.repairsSent++;
    return {
      baseSeq,
      groupSize: sorted.length,
      repairIdx: 0,
      parity,
      lengths: sorted.map((p) => p.data.length),
      maxLen: parity.length,
    };
  }

  /**
   * Recover the single missing packet of a group, if exactly one is missing
   * and the repair arrived. `received` maps seq -> payload for the group
   * members that arrived. Returns the recovered payload at exact length.
   */
  recoverMissing(
    received: ReadonlyMap<number, Uint8Array>,
    repair: FecRepair,
  ): { seq: number; payload: Uint8Array } | null {
    const missing: number[] = [];
    for (let i = 0; i < repair.groupSize; i++) {
      const seq = (repair.baseSeq + i) >>> 0;
      if (!received.has(seq)) missing.push(i);
    }
    if (missing.length === 0) return null;
    if (missing.length > 1) {
      this.unrecoverableGroups++;
      return null;
    }
    if (repair.parity.length !== repair.maxLen || repair.lengths.length !== repair.groupSize) {
      this.unrecoverableGroups++;
      return null;
    }
    const missingIdx = missing[0]!;
    const recovered = Uint8Array.from(repair.parity);
    xorInto(recovered, new Uint8Array(0)); // no-op keep parity length explicit
    for (let i = 0; i < repair.groupSize; i++) {
      if (i === missingIdx) continue;
      const seq = (repair.baseSeq + i) >>> 0;
      const data = received.get(seq)!;
      xorInto(recovered, data);
    }
    const exactLen = repair.lengths[missingIdx]!;
    this.recoveredPackets++;
    return {
      seq: (repair.baseSeq + missingIdx) >>> 0,
      payload: recovered.slice(0, exactLen),
    };
  }

  /** Alias for {@link recoverMissing} (media-pipeline naming). */
  decodeGroup(
    received: ReadonlyMap<number, Uint8Array>,
    repair: FecRepair,
  ): { seq: number; payload: Uint8Array } | null {
    return this.recoverMissing(received, repair);
  }

  /** `media.fec.config` control message describing this engine's posture. */
  toFecConfigMsg(roomId: string, opts?: { groupSize?: number }): MediaFecConfigMsg {
    const k = opts?.groupSize ?? this.groupSizeDefault;
    return {
      v: 1,
      type: "media.fec.config",
      roomId,
      enabled: this.enabled,
      groupSize: k,
      repairRatio: k > 0 ? 1 / k : 0,
      parityBytes: undefined,
    };
  }

  /** Serialise a repair onto the wire as a `MEDIA_FEEDBACK` FEC_REPAIR frame. */
  encodeRepairFrame(
    repair: FecRepair,
    input: { seq: number; timestampMs: number; roomId: string },
  ): Buffer {
    const blob = Buffer.allocUnsafe(4 + repair.lengths.length * 4 + repair.parity.length);
    blob.writeUInt32BE(repair.maxLen >>> 0, 0);
    repair.lengths.forEach((len, i) => blob.writeUInt32BE(len >>> 0, 4 + i * 4));
    Buffer.from(repair.parity.buffer ?? repair.parity, repair.parity.byteOffset, repair.parity.length)
      .copy(blob, 4 + repair.lengths.length * 4);
    return encodeMediaFeedbackFrame({
      seq: input.seq,
      timestampMs: input.timestampMs,
      roomId: input.roomId,
      kind: MediaFeedbackKind.FEC_REPAIR,
      baseSeq: repair.baseSeq,
      groupSize: repair.groupSize,
      repairIdx: repair.repairIdx,
      parity: blob,
    });
  }

  /** Parse a FEC_REPAIR frame (Buffer or decoded frame) back into a repair. */
  decodeRepairFrame(frame: Buffer | Uint8Array): FecRepair | null {
    const decoded = decodeMediaFrame(frame);
    if (!decoded) return null;
    const fb = decodeMediaFeedbackFrame(decoded);
    if (!fb || fb.kind !== MediaFeedbackKind.FEC_REPAIR || !fb.parity) return null;
    const blob = fb.parity;
    if (blob.length < 4 + 4) return null;
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const maxLen = view.getUint32(0, false);
    const headerLen = 4 + fb.groupSize! * 4;
    if (blob.length < headerLen || maxLen === 0 || blob.length - headerLen !== maxLen) return null;
    const lengths: number[] = [];
    for (let i = 0; i < fb.groupSize!; i++) lengths.push(view.getUint32(4 + i * 4, false));
    return {
      baseSeq: fb.baseSeq!,
      groupSize: fb.groupSize!,
      repairIdx: fb.repairIdx!,
      parity: Uint8Array.from(blob.subarray(headerLen)),
      lengths,
      maxLen,
    };
  }
}

// ---------------------------------------------------------------------------
// BitrateAbrV2 — GCC-inspired delay-gradient + loss ABR controller
// ---------------------------------------------------------------------------

export const ABR_V2_MIN_KBPS = 300;
export const ABR_V2_MAX_KBPS = 80000;
export const ABR_V2_MIN_FPS = 5;
export const ABR_V2_MAX_FPS = 144;

export interface AbrV2Sample {
  /** Round-trip time, ms. */
  rttMs?: number;
  /** One-way delay estimate, ms (preferred for the gradient when present). */
  oneWayDelayMs?: number;
  /** Loss rate 0..1 for the last interval. */
  lossRate?: number;
  /** Decode/render time, ms (secondary congestion signal). */
  decodeMs?: number;
  nowMs?: number;
}

export interface AbrV2State {
  bitrateKbps: number;
  fps: number;
}

export interface AbrV2Options {
  minBitrateKbps?: number;
  maxBitrateKbps?: number;
  minFps?: number;
  maxFps?: number;
  initialBitrateKbps?: number;
  initialFps?: number;
  /** Gradient (ms of delay growth per second) above which the queue is building. */
  overuseGradientMsPerSec?: number;
  now?: () => number;
}

export interface AbrV2Diagnostics {
  ewmaRttMs: number | null;
  ewmaLossRate: number | null;
  /** Delay trendline gradient, ms/s (positive = queue building = overuse). */
  delayGradientMsPerSec: number | null;
  overuse: boolean;
  goodStreak: number;
  badStreak: number;
  adjustments: number;
}

/**
 * Sender-side ABR v2 (GCC-inspired, clean-room): a delay-gradient trendline
 * plus loss-rate input drives multiplicative bitrate changes, with fps
 * coupled to the bitrate tier. Hysteresis comes from streak requirements
 * (≥3 healthy samples to probe upward, ≥2 overloaded to step down, immediate
 * cut on severe loss/gradient) and per-step clamps for a smooth ramp.
 * Bounds: 300–80,000 kbps, 5–144 fps.
 */
export class BitrateAbrV2 {
  private readonly minKbps: number;
  private readonly maxKbps: number;
  private readonly minFps: number;
  private readonly maxFps: number;
  private readonly overuseGradient: number;
  private readonly nowFn: () => number;

  private bitrateKbps: number;
  private fps: number;
  private ewmaRtt: number | null = null;
  private ewmaLoss: number | null = null;
  private ewmaDecode: number | null = null;
  private prevDelayMs: number | null = null;
  private prevDelayAtMs: number | null = null;
  private lastGradient: number | null = null;
  private goodStreak = 0;
  private badStreak = 0;
  private adjustments = 0;
  private lastOveruse = false;

  constructor(opts: AbrV2Options = {}) {
    this.minKbps = opts.minBitrateKbps ?? ABR_V2_MIN_KBPS;
    this.maxKbps = opts.maxBitrateKbps ?? ABR_V2_MAX_KBPS;
    this.minFps = opts.minFps ?? ABR_V2_MIN_FPS;
    this.maxFps = opts.maxFps ?? ABR_V2_MAX_FPS;
    this.overuseGradient = opts.overuseGradientMsPerSec ?? 15;
    this.nowFn = opts.now ?? (() => Date.now());
    this.bitrateKbps = clamp(
      opts.initialBitrateKbps ?? 2500,
      this.minKbps,
      this.maxKbps,
    );
    this.fps = clamp(Math.round(opts.initialFps ?? 30), this.minFps, this.maxFps);
  }

  get current(): AbrV2State {
    return { bitrateKbps: this.bitrateKbps, fps: this.fps };
  }

  get diagnostics(): AbrV2Diagnostics {
    return {
      ewmaRttMs: this.ewmaRtt,
      ewmaLossRate: this.ewmaLoss,
      delayGradientMsPerSec: this.lastGradient,
      overuse: this.lastOveruse,
      goodStreak: this.goodStreak,
      badStreak: this.badStreak,
      adjustments: this.adjustments,
    };
  }

  reset(bitrateKbps?: number, fps?: number): AbrV2State {
    this.bitrateKbps = clamp(bitrateKbps ?? 2500, this.minKbps, this.maxKbps);
    this.fps = clamp(Math.round(fps ?? 30), this.minFps, this.maxFps);
    this.ewmaRtt = null;
    this.ewmaLoss = null;
    this.ewmaDecode = null;
    this.prevDelayMs = null;
    this.prevDelayAtMs = null;
    this.lastGradient = null;
    this.goodStreak = 0;
    this.badStreak = 0;
    this.lastOveruse = false;
    return this.current;
  }

  /**
   * Feed one feedback sample; returns the (possibly updated) state.
   * Bitrate-first actuation (v7 was fps-first); fps follows the bitrate
   * tier smoothly (≤ ±50% per adjustment) within 5–144 fps.
   */
  feed(sample: AbrV2Sample): AbrV2State {
    const now = sample.nowMs ?? this.nowFn();

    if (typeof sample.rttMs === "number" && Number.isFinite(sample.rttMs)) {
      this.ewmaRtt = this.ewmaRtt === null ? sample.rttMs : this.ewmaRtt * 0.7 + sample.rttMs * 0.3;
    }
    if (typeof sample.lossRate === "number" && Number.isFinite(sample.lossRate)) {
      const loss = clamp(sample.lossRate, 0, 1);
      this.ewmaLoss = this.ewmaLoss === null ? loss : this.ewmaLoss * 0.65 + loss * 0.35;
    }
    if (typeof sample.decodeMs === "number" && Number.isFinite(sample.decodeMs)) {
      this.ewmaDecode =
        this.ewmaDecode === null ? sample.decodeMs : this.ewmaDecode * 0.7 + sample.decodeMs * 0.3;
    }

    // Delay trendline: gradient of one-way delay (RTT/2 proxy when absent).
    const delay =
      typeof sample.oneWayDelayMs === "number"
        ? sample.oneWayDelayMs
        : typeof sample.rttMs === "number"
          ? sample.rttMs / 2
          : null;
    if (delay !== null && Number.isFinite(delay)) {
      if (this.prevDelayMs !== null && this.prevDelayAtMs !== null && now > this.prevDelayAtMs) {
        const dtSec = (now - this.prevDelayAtMs) / 1000;
        const gradient = (delay - this.prevDelayMs) / dtSec;
        this.lastGradient =
          this.lastGradient === null ? gradient : this.lastGradient * 0.6 + gradient * 0.4;
      }
      this.prevDelayMs = delay;
      this.prevDelayAtMs = now;
    }

    const loss = this.ewmaLoss ?? 0;
    const rtt = this.ewmaRtt ?? 0;
    const gradient = this.lastGradient ?? 0;
    const decodeHot = (this.ewmaDecode ?? 0) > 40;

    const severe = loss > 0.15 || gradient > this.overuseGradient * 3;
    const overloaded =
      severe ||
      loss > 0.05 ||
      gradient > this.overuseGradient ||
      rtt > 300 ||
      decodeHot;
    const healthy = !overloaded && loss < 0.02 && rtt < 200 && gradient <= 0;
    this.lastOveruse = overloaded;

    if (severe) {
      // Immediate multiplicative cut proportional to the injury.
      const cut = clamp(1 - loss * 1.5 - Math.max(0, gradient) / 1000, 0.5, 0.85);
      this.setBitrate(this.bitrateKbps * cut);
      this.goodStreak = 0;
      this.badStreak = 0;
    } else if (overloaded) {
      this.goodStreak = 0;
      this.badStreak++;
      if (this.badStreak >= 2) {
        this.setBitrate(this.bitrateKbps * 0.85);
        this.badStreak = 0;
      }
    } else if (healthy) {
      this.badStreak = 0;
      this.goodStreak++;
      if (this.goodStreak >= 3) {
        // Probe upward gently: +8% per confirmed-healthy window.
        this.setBitrate(this.bitrateKbps * 1.08);
        this.goodStreak = 0;
      }
    } else {
      this.goodStreak = 0;
      this.badStreak = 0;
    }

    return this.current;
  }

  private setBitrate(kbps: number): void {
    const next = Math.round(clamp(kbps, this.minKbps, this.maxKbps));
    if (next !== this.bitrateKbps) {
      this.bitrateKbps = next;
      this.adjustments++;
      this.syncFpsToBitrate();
    }
  }

  /** FPS follows the bitrate tier: `30 * sqrt(kbps/2500)`, clamped 5–144. */
  private syncFpsToBitrate(): void {
    const target = clamp(
      Math.round(30 * Math.sqrt(this.bitrateKbps / 2500)),
      this.minFps,
      this.maxFps,
    );
    // Smooth ramp: move at most ±50% (min ±1) toward the tier target.
    const maxStep = Math.max(1, Math.round(this.fps * 0.5));
    const stepped = clamp(target, this.fps - maxStep, this.fps + maxStep);
    this.fps = clamp(Math.round(stepped), this.minFps, this.maxFps);
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
