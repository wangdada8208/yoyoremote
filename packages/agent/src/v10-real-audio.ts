/**
 * YoYoRemote v10 — REAL Bidirectional Opus Audio Pipeline.
 *
 * Encodes real 48 kHz stereo s16le PCM into REAL Opus packets wrapped in
 * `FrameType.AUDIO_OPUS (5)` YRP frames and decodes inbound
 * `FrameType.AUDIO_MIC_OPUS (13)` frames back to PCM with real energy
 * VAD, mixer gain, and system-loopback ducking.
 *
 * Codec backends (auto-selected, seamless):
 *   1. `native-libopus` — `packages/native-core/opus.ts`, the compiled
 *      Node-API addon that dlopen()s the system `libopus.so.0`
 *      (zero process overhead, sub-ms per 20 ms frame). This is the
 *      backend used whenever the addon + system libopus are present
 *      (the normal v10 build) — see `test/v10-native-opus.test.ts`.
 *   2. `ffmpeg-libopus` — universal fallback: spawns
 *      `ffmpeg -f s16le -ar 48000 -ac 2 -i pipe:0 -c:a libopus
 *       -application lowdelay -frame_duration 20 -f ogg pipe:1`
 *      per frame and extracts the raw Opus packet with a clean Ogg
 *      page parser (skipping the `OpusHead`/`OpusTags` header packets).
 *      Decoding rebuilds a minimal valid Ogg stream (synthesized
 *      preskip-0 `OpusHead` + `OpusTags` + one page per packet, with
 *      correct Ogg CRC32) and runs `ffmpeg -f ogg -i pipe:0 -f s16le`.
 *
 * Why per-frame ffmpeg spawns in the fallback? It keeps this engine
 * fully synchronous (the same shape the rest of the agent's media
 * path uses) and — crucially — stateless per packet: libopus packets
 * are self-contained, so no decoder state is lost across spawns with
 * the synthesized preskip-0 header. The native backend is the
 * persistent, zero-spawn path; ffmpeg is the portable safety net.
 *
 * Packet-size note (honest ffmpeg behaviour): an isolated 20 ms PCM
 * frame handed to a fresh ffmpeg/libopus encoder yields the real
 * audio packet *plus* a short look-ahead flush packet, because
 * libopus `lowdelay` still buffers one frame of look-ahead before
 * emitting. This engine always emits exactly the first (real) packet
 * per input frame — verified against native libopus — and discards
 * the flush tail. Native libopus emits exactly one packet per frame.
 *
 * Mixer semantics mirror `v8-audio-edid-hw.ts` `BidirectionalAudioMixer`
 * (EWMA energy VAD + hangover, per-direction gain/mute, ducking of the
 * system path while the remote mic speaks), applied here to *real*
 * decoded PCM instead of synthetic PCM-shaped payloads.
 *
 * All encode/decode entry points are synchronous. `close()` is
 * idempotent; using a closed engine throws.
 */

import { spawnSync } from "node:child_process";
import {
  FrameType,
  decodeMediaFrame,
  decodeMicOpusFrame,
  encodeMediaFrame,
  type DecodedMediaFrame,
} from "@yoyoremote/protocol";
import {
  NativeOpusDecoder,
  NativeOpusEncoder,
  getNativeOpusVersion,
  isNativeOpusAvailable,
} from "../../native-core/opus.ts";

// ===========================================================================
// Constants & small helpers
// ===========================================================================

export const V10_AUDIO_SAMPLE_RATE = 48000;
export const V10_AUDIO_CHANNELS = 2;
/** Samples per channel in one 20 ms frame at 48 kHz. */
export const V10_AUDIO_FRAME_SAMPLES = 960;
/** Raw s16le bytes of one 20 ms stereo frame: 960 * 2ch * 2B = 3,840. */
export const V10_AUDIO_FRAME_BYTES = V10_AUDIO_FRAME_SAMPLES * V10_AUDIO_CHANNELS * 2;

export type RealOpusBackend = "native-libopus" | "ffmpeg-libopus";

function clampNumber(value: number, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`${field} must be a finite number, got ${String(value)}`);
  }
  return Math.min(max, Math.max(min, value));
}

/** RMS energy of s16 PCM normalized to 0..1 full scale. */
export function computeRmsEnergy(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]! / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / samples.length);
}

/** Decode s16le bytes to samples (a trailing odd byte, if any, is ignored). */
export function pcmBytesToInt16(bytes: Uint8Array): Int16Array {
  const n = Math.floor(bytes.length / 2);
  const out = new Int16Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

/** Encode s16 samples to little-endian bytes. */
export function int16ToPcmBytes(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i]!, true);
  return out;
}

/**
 * Coerce any accepted PCM input (Buffer / Uint8Array / Int16Array) to a
 * fresh s16le Buffer. Int16Array inputs respect their byteOffset.
 * (`Buffer.from(uint8.buffer, …)` semantics are avoided on purpose:
 * subarray views must not leak bytes outside the view.)
 */
export function toPcmBuffer(pcm: Buffer | Uint8Array | Int16Array): Buffer {
  if (Buffer.isBuffer(pcm)) return Buffer.from(pcm);
  if (pcm instanceof Int16Array) {
    return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  }
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
}

// ===========================================================================
// Ogg page parser + page builder (ffmpeg-libopus fallback transport)
// ===========================================================================

/** Ogg CRC32 table (polynomial 0x04c11db7, init 0) — Ogg pages carry a CRC. */
const OGG_CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let r = n << 24;
    for (let bit = 0; bit < 8; bit++) {
      r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) : r << 1;
    }
    table[n] = r >>> 0;
  }
  return table;
})();

function oggCrc32(buf: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ buf[i]!) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

/**
 * Split an Ogg stream into its logical packets. A packet spans as many
 * 255-byte segments as needed and ends at the first shorter segment.
 * Throws on a truncated/garbage stream (no `OggS` sync where expected) —
 * callers treat that as a codec failure, never as silent corruption.
 *
 * Exported for tests / reuse by the capture side.
 */
export function parseOggPackets(ogg: Uint8Array): Buffer[] {
  const packets: Buffer[] = [];
  let off = 0;
  while (off < ogg.length) {
    if (
      off + 27 > ogg.length ||
      ogg[off] !== 0x4f /* O */ ||
      ogg[off + 1] !== 0x67 /* g */ ||
      ogg[off + 2] !== 0x67 /* g */ ||
      ogg[off + 3] !== 0x53 /* S */
    ) {
      throw new Error(`invalid Ogg stream: missing OggS sync at offset ${off}`);
    }
    const nseg = ogg[off + 26]!;
    if (off + 27 + nseg > ogg.length) {
      throw new Error("invalid Ogg stream: truncated segment table");
    }
    let body = off + 27 + nseg;
    let parts: Uint8Array[] = [];
    for (let i = 0; i < nseg; i++) {
      const segLen = ogg[off + 27 + i]!;
      if (body + segLen > ogg.length) {
        throw new Error("invalid Ogg stream: truncated page body");
      }
      parts.push(ogg.subarray(body, body + segLen));
      body += segLen;
      if (segLen < 255) {
        packets.push(Buffer.concat(parts));
        parts = [];
      }
    }
    if (parts.length > 0) packets.push(Buffer.concat(parts));
    off = body;
  }
  return packets;
}

/** Build one Ogg page holding `packets`, with a correct CRC32. */
export function buildOggPage(
  seq: number,
  granule: number,
  packets: readonly Uint8Array[],
  opts: { bos?: boolean } = {},
): Buffer {
  const segs: number[] = [];
  for (const p of packets) {
    let len = p.length;
    while (len >= 255) {
      segs.push(255);
      len -= 255;
    }
    segs.push(len);
  }
  const body = Buffer.concat(packets.map((p) => Buffer.from(p)));
  const headerLen = 27 + segs.length;
  const page = Buffer.alloc(headerLen + body.length);
  page.write("OggS", 0, "ascii");
  page[4] = 0; // version
  page[5] = opts.bos ? 0x02 : 0x00; // header type: BOS on the first page
  page.writeBigInt64LE(BigInt(granule), 6);
  page.writeUInt32LE(0x796f796f, 14); // "yoyo" stream serial
  page.writeUInt32LE(seq >>> 0, 18);
  // bytes 22..25 (CRC) are computed over the finished page with CRC=0
  page[26] = segs.length;
  Buffer.from(segs).copy(page, 27);
  body.copy(page, headerLen);
  page.writeUInt32LE(oggCrc32(page), 22);
  return page;
}

/**
 * Synthesize an `OpusHead` packet (RFC 7845 §3): version 1, given channel
 * count, *preskip 0*, 48 kHz input rate, gain 0, mapping 0 (identical
 * channels). Preskip 0 is the key detail: ffmpeg's own muxer writes
 * preskip=120, which makes a lone-packet decode trim 120 samples and
 * (worse) start the decoder cold; a synthesized preskip-0 header lets
 * every ffmpeg decode emit the full 960 samples of that one packet.
 */
export function buildOpusHead(channels: number): Buffer {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "ascii");
  head[8] = 1; // version
  head[9] = channels & 0xff;
  head.writeUInt16LE(0, 10); // pre-skip (samples) — 0: emit the whole packet
  head.writeUInt32LE(V10_AUDIO_SAMPLE_RATE, 12); // input sample rate
  head.writeInt16LE(0, 16); // output gain (Q7.8)
  head[18] = 0; // channel mapping family: 0 = identical L/R
  return head;
}

/** Synthesize a minimal `OpusTags` packet (empty vendor, no comments). */
export function buildOpusTags(): Buffer {
  const tags = Buffer.alloc(8 + 4 + 4);
  tags.write("OpusTags", 0, "ascii");
  tags.writeUInt32LE(0, 8); // vendor length
  tags.writeUInt32LE(0, 12); // user comment count
  return tags;
}

/**
 * Wrap raw Opus packets in a minimal valid Ogg Opus stream suitable for
 * ffmpeg decode: BOS `OpusHead` page, `OpusTags` page, then one page per
 * audio packet with granule positions advancing by `samplesPerFrame`.
 */
export function wrapOpusPacketsInOgg(
  packets: readonly Uint8Array[],
  opts: { channels?: number; samplesPerFrame?: number } = {},
): Buffer {
  const channels = opts.channels ?? V10_AUDIO_CHANNELS;
  const samplesPerFrame = opts.samplesPerFrame ?? V10_AUDIO_FRAME_SAMPLES;
  const pages: Buffer[] = [
    buildOggPage(0, 0, [buildOpusHead(channels)], { bos: true }),
    buildOggPage(1, 0, [buildOpusTags()]),
  ];
  let granule = 0;
  packets.forEach((packet, i) => {
    granule += samplesPerFrame;
    pages.push(buildOggPage(2 + i, granule, [packet]));
  });
  return Buffer.concat(pages);
}

// ===========================================================================
// ffmpeg-libopus fallback codec (synchronous, per-frame spawnSync)
// ===========================================================================

export interface FfmpegOpusOptions {
  sampleRate?: number;
  channels?: number;
  bitrateKbps?: number;
  ffmpegPath?: string;
}

/** True when an `ffmpeg` binary is runnable (cached after first probe). */
let ffmpegProbeCache: boolean | null = null;
export function isFfmpegAvailable(ffmpegPath = "ffmpeg"): boolean {
  if (ffmpegPath === "ffmpeg" && ffmpegProbeCache !== null) return ffmpegProbeCache;
  let ok = false;
  try {
    ok = spawnSync(ffmpegPath, ["-hide_banner", "-version"], { stdio: "ignore", timeout: 5000 }).status === 0;
  } catch {
    ok = false;
  }
  if (ffmpegPath === "ffmpeg") ffmpegProbeCache = ok;
  return ok;
}

function runFfmpeg(args: string[], input: Buffer, ffmpegPath: string, what: string): Buffer {
  const result = spawnSync(ffmpegPath, args, {
    input,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
  });
  if (result.error) {
    throw new Error(`ffmpeg ${what} failed to spawn (${ffmpegPath}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = result.stderr ? Buffer.from(result.stderr).toString("utf8").trim() : "";
    throw new Error(`ffmpeg ${what} exited ${result.status}${stderr ? `: ${stderr.slice(-500)}` : ""}`);
  }
  return Buffer.from(result.stdout);
}

/**
 * Encode one 20 ms s16le PCM frame with `ffmpeg -c:a libopus` and return
 * the first (real) raw Opus packet. The Ogg framing (headers, page
 * headers, CRCs) is stripped by {@link parseOggPackets}.
 */
export function ffmpegEncodeFrame(
  pcm: Buffer,
  opts: { sampleRate?: number; channels?: number; bitrateKbps?: number; ffmpegPath?: string } = {},
): Buffer {
  const sampleRate = opts.sampleRate ?? V10_AUDIO_SAMPLE_RATE;
  const channels = opts.channels ?? V10_AUDIO_CHANNELS;
  const bitrateKbps = opts.bitrateKbps ?? 32;
  const ogg = runFfmpeg(
    [
      "-v", "error",
      "-f", "s16le", "-ar", String(sampleRate), "-ac", String(channels),
      "-i", "pipe:0",
      "-c:a", "libopus", "-b:a", `${bitrateKbps}k`,
      "-application", "lowdelay", "-frame_duration", "20",
      "-f", "ogg", "pipe:1",
    ],
    pcm,
    opts.ffmpegPath ?? "ffmpeg",
    "encode",
  );
  const packets = parseOggPackets(ogg).filter(
    (p) => !p.subarray(0, 8).toString("ascii").startsWith("Opus"),
  );
  const first = packets[0];
  if (!first || first.length === 0) {
    throw new Error("ffmpeg encode produced no Opus audio packet");
  }
  return Buffer.from(first);
}

/**
 * Decode one raw Opus packet with ffmpeg: rebuild a minimal Ogg stream
 * around it, then `ffmpeg -f ogg -i pipe:0 -f s16le`. Returns exactly
 * one 20 ms frame of s16le PCM (zero-padded/truncated defensively —
 * with the preskip-0 header ffmpeg emits the full frame).
 */
export function ffmpegDecodePacket(
  packet: Uint8Array,
  opts: { sampleRate?: number; channels?: number; ffmpegPath?: string; frameSamples?: number } = {},
): Buffer {
  const channels = opts.channels ?? V10_AUDIO_CHANNELS;
  const frameSamples = opts.frameSamples ?? V10_AUDIO_FRAME_SAMPLES;
  const ogg = wrapOpusPacketsInOgg([packet], { channels, samplesPerFrame: frameSamples });
  const pcm = runFfmpeg(
    [
      "-v", "error",
      "-f", "ogg", "-i", "pipe:0",
      "-f", "s16le", "-ar", String(opts.sampleRate ?? V10_AUDIO_SAMPLE_RATE),
      "-ac", String(channels), "pipe:1",
    ],
    ogg,
    opts.ffmpegPath ?? "ffmpeg",
    "decode",
  );
  const expected = frameSamples * channels * 2;
  if (pcm.length === expected) return pcm;
  const out = Buffer.alloc(expected);
  pcm.copy(out, 0, 0, Math.min(pcm.length, expected));
  return out;
}

// ===========================================================================
// RealOpusCodec — native libopus first, ffmpeg-libopus fallback
// ===========================================================================

export interface RealOpusCodecOptions {
  sampleRate?: number;
  channels?: number;
  bitrateKbps?: number;
  /**
   * Force a backend. `"ffmpeg-libopus"` is what tests use to prove the
   * fallback; `"native-libopus"` throws if the addon is unavailable.
   * Default: native when available, else ffmpeg.
   */
  backend?: RealOpusBackend;
  ffmpegPath?: string;
}

/**
 * Stateful real Opus encoder+decoder pair for one (rate, channels)
 * configuration. The native backend holds persistent libopus handles;
 * the ffmpeg backend is stateless per frame (see module header).
 *
 * `encodeFrame(pcmBuffer)` → raw Opus packet.
 * `decodeFrame(packet | null, frameSamples)` → s16le PCM Buffer
 * (`null` = packet-loss concealment on native; on ffmpeg a silent
 * frame, since a fresh ffmpeg process has no decoder state).
 */
export class RealOpusCodec {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitrateKbps: number;
  readonly backend: RealOpusBackend;
  /** Real libopus version when the native backend is active, else null. */
  readonly nativeVersion: string | null;
  private readonly encoder: NativeOpusEncoder | null;
  private readonly decoder: NativeOpusDecoder | null;
  private readonly ffmpegPath: string;
  private closed = false;
  framesEncoded = 0;
  framesDecoded = 0;
  bytesEncoded = 0;

  constructor(opts: RealOpusCodecOptions = {}) {
    this.sampleRate = opts.sampleRate ?? V10_AUDIO_SAMPLE_RATE;
    this.channels = opts.channels ?? V10_AUDIO_CHANNELS;
    this.bitrateKbps = opts.bitrateKbps ?? 32;
    this.ffmpegPath = opts.ffmpegPath ?? "ffmpeg";

    const wantNative = opts.backend === undefined || opts.backend === "native-libopus";
    let nativeOk = false;
    if (wantNative) {
      try {
        nativeOk = isNativeOpusAvailable({ build: false });
      } catch {
        nativeOk = false;
      }
    }
    if (opts.backend === "native-libopus" && !nativeOk) {
      throw new Error(
        "RealOpusCodec: backend 'native-libopus' requested but the native addon / system libopus.so.0 is unavailable",
      );
    }
    if (nativeOk) {
      this.backend = "native-libopus";
      this.encoder = new NativeOpusEncoder({
        sampleRate: this.sampleRate,
        channels: this.channels,
        bitrateKbps: this.bitrateKbps,
      });
      this.decoder = new NativeOpusDecoder({
        sampleRate: this.sampleRate,
        channels: this.channels,
      });
      try {
        this.nativeVersion = getNativeOpusVersion({ build: false });
      } catch {
        this.nativeVersion = null;
      }
    } else {
      if (!isFfmpegAvailable(this.ffmpegPath)) {
        throw new Error(
          `RealOpusCodec: no Opus backend available (native libopus unavailable and ffmpeg '${this.ffmpegPath}' not runnable)`,
        );
      }
      this.backend = "ffmpeg-libopus";
      this.encoder = null;
      this.decoder = null;
      this.nativeVersion = null;
    }
  }

  /** Encode one PCM frame (s16le) into a raw Opus packet. */
  encodeFrame(pcm: Buffer | Uint8Array | Int16Array): Buffer {
    if (this.closed) throw new Error("RealOpusCodec is closed");
    const buf = toPcmBuffer(pcm);
    const expected = this.frameBytes();
    if (buf.length !== expected) {
      throw new Error(
        `RealOpusCodec.encodeFrame: expected ${expected} PCM bytes (20 ms, ${this.channels}ch @ ${this.sampleRate} Hz), got ${buf.length}`,
      );
    }
    const packet = this.encoder
      ? this.encoder.encodeFrame(buf, buf.length / 2 / this.channels)
      : ffmpegEncodeFrame(buf, {
          sampleRate: this.sampleRate,
          channels: this.channels,
          bitrateKbps: this.bitrateKbps,
          ffmpegPath: this.ffmpegPath,
        });
    this.framesEncoded++;
    this.bytesEncoded += packet.length;
    return Buffer.from(packet);
  }

  /** Decode one Opus packet to s16le PCM. `null` packet = PLC (native) / silence (ffmpeg). */
  decodeFrame(packet: Buffer | Uint8Array | null, frameSamples?: number): Buffer {
    if (this.closed) throw new Error("RealOpusCodec is closed");
    const samples = frameSamples ?? V10_AUDIO_FRAME_SAMPLES;
    let pcm: Buffer;
    if (this.decoder) {
      pcm = this.decoder.decodeFrame(packet === null ? null : Buffer.from(packet), samples);
    } else if (packet === null || packet.length === 0) {
      pcm = Buffer.alloc(samples * this.channels * 2);
    } else {
      pcm = ffmpegDecodePacket(Buffer.from(packet), {
        sampleRate: this.sampleRate,
        channels: this.channels,
        ffmpegPath: this.ffmpegPath,
        frameSamples: samples,
      });
    }
    this.framesDecoded++;
    return Buffer.from(pcm);
  }

  /** Packet-loss concealment: synthesize one frame from decoder state. */
  plc(frameSamples = V10_AUDIO_FRAME_SAMPLES): Buffer {
    return this.decodeFrame(null, frameSamples);
  }

  frameSamples(): number {
    return Math.round((this.sampleRate * 20) / 1000);
  }

  frameBytes(): number {
    return this.frameSamples() * this.channels * 2;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.encoder?.destroy();
    this.decoder?.destroy();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

// ===========================================================================
// RealBidirectionalAudioEngine — outbound AUDIO_OPUS + inbound AUDIO_MIC_OPUS
// ===========================================================================

export interface RealBidirectionalAudioOptions {
  /** Room id written into outbound YRP headers. Default "yoyoremote-room". */
  roomId?: string;
  sampleRate?: number;
  channels?: number;
  bitrateKbps?: number;
  /** Force a codec backend (default: auto — native when present, else ffmpeg). */
  backend?: RealOpusBackend;
  ffmpegPath?: string;
  /** Microphone gain applied to inbound decoded PCM, clamped 0..2 (default 1). */
  micGain?: number;
  /** Mute the inbound mic path (decoded PCM is silenced). Default false. */
  micMute?: boolean;
  /** System (outbound) gain applied *before* encode, clamped 0..2 (default 1). */
  systemGain?: number;
  systemMute?: boolean;
  /** VAD RMS threshold, normalized 0..1 (default 0.02). */
  vadThreshold?: number;
  /** How long VAD stays active after speech energy drops, ms (default 300). */
  vadHangoverMs?: number;
  /**
   * When true (default), inbound packets whose VAD is inactive are
   * silenced (gate). Set false to always pass post-gain PCM through.
   */
  vadGateEnabled?: boolean;
  /** Duck the outbound/system path while the remote mic speaks (default true). */
  duckingEnabled?: boolean;
  /** Gain multiplier for the system path while ducking, 0..1 (default 0.25). */
  duckingGain?: number;
  /** Clock source (ms); inject a fake in tests for deterministic VAD. */
  now?: () => number;
}

export interface EncodedOutboundFrame {
  /** Wire-ready YRM1 frame: `encodeMediaFrame({ type: FrameType.AUDIO_OPUS, … })`. */
  wire: Buffer;
  /** The real Opus packet inside the frame payload. */
  opusPacket: Buffer;
  seq: number;
  timestampMs: number;
  /** PCM handed to the encoder (post gain/duck), s16le. */
  pcm: Buffer;
  packetBytes: number;
  encodeUs: number;
}

export interface DecodedInboundFrame {
  stream: "mic";
  seq: number;
  timestampMs: number;
  channels: number;
  sampleRateHz: number;
  /** Post-gain (and post-gate) decoded PCM samples delivered to the next stage. */
  pcm: Int16Array;
  /** s16le encoding of `pcm`. */
  payload: Buffer;
  /** Raw RMS energy of the decoded PCM, normalized 0..1 (pre-gain). */
  energy: number;
  /** EWMA-smoothed energy used by the VAD. */
  smoothedEnergy: number;
  vadActive: boolean;
  /** Alias of vadActive kept for UI-style consumers. */
  speaking: boolean;
  /** True when the VAD gate silenced this packet. */
  gated: boolean;
  /** Number of samples clipped by gain staging. */
  clippedSamples: number;
  /** Gain actually applied (0 when muted). */
  effectiveGain: number;
  /** True when this packet was produced by PLC (null/garbage input). */
  plc: boolean;
  decodeUs: number;
}

export interface RealAudioStats {
  backend: RealOpusBackend;
  nativeVersion: string | null;
  framesEncoded: number;
  framesDecoded: number;
  /** Mean Opus packet size over outbound frames (bytes). */
  avgPacketBytes: number;
  /** Total outbound Opus bytes. */
  bytesEncoded: number;
  /** Mean encode time per outbound frame (microseconds). */
  avgEncodeUs: number;
  avgDecodeUs: number;
  vadActive: boolean;
  /** Last inbound RMS energy (normalized 0..1). */
  lastEnergy: number;
  smoothedEnergy: number;
  /** Current system-path ducking multiplier (1 when not ducking). */
  duckingFactor: number;
  micSpeaking: boolean;
  gatedPackets: number;
  mutedPackets: number;
  plcPackets: number;
  clippedSamples: number;
  channels: number;
  sampleRate: number;
}

interface VadState {
  smoothedEnergy: number;
  lastSpeechAtMs: number; // frame-timestamp domain; -Infinity until speech
  speaking: boolean;
  energy: number;
}

/**
 * Bidirectional engine: system/loopback PCM in → `AUDIO_OPUS` frames out;
 * `AUDIO_MIC_OPUS` frames in → gained/VAD-gated PCM out. The two
 * directions share one {@link RealOpusCodec} (encoder + decoder handles).
 * Ducking couples them: while inbound mic VAD is active, outbound PCM is
 * scaled by `duckingGain` before encoding.
 */
export class RealBidirectionalAudioEngine {
  readonly codec: RealOpusCodec;
  readonly roomId: string;
  readonly sampleRate: number;
  readonly channels: number;
  private micGain: number;
  private micMute: boolean;
  private systemGain: number;
  private systemMute: boolean;
  private vadThreshold: number;
  private vadHangoverMs: number;
  private vadGateEnabled: boolean;
  private duckingEnabled: boolean;
  private duckingGain: number;
  private readonly nowFn: () => number;
  private seqOut = 0;
  private encodeUsTotal = 0;
  private decodeUsTotal = 0;
  private packetBytesAvg = 0;
  private gatedPackets = 0;
  private mutedPackets = 0;
  private plcPackets = 0;
  private clippedSamplesTotal = 0;
  private vad: VadState = { smoothedEnergy: 0, lastSpeechAtMs: -Infinity, speaking: false, energy: 0 };
  private closed = false;

  constructor(opts: RealBidirectionalAudioOptions = {}) {
    this.roomId = opts.roomId ?? "yoyoremote-room";
    this.sampleRate = opts.sampleRate ?? V10_AUDIO_SAMPLE_RATE;
    this.channels = opts.channels ?? V10_AUDIO_CHANNELS;
    this.codec = new RealOpusCodec({
      sampleRate: this.sampleRate,
      channels: this.channels,
      bitrateKbps: opts.bitrateKbps,
      backend: opts.backend,
      ffmpegPath: opts.ffmpegPath,
    });
    this.micGain = opts.micGain !== undefined ? clampNumber(opts.micGain, 0, 2, "micGain") : 1;
    this.micMute = opts.micMute ?? false;
    this.systemGain =
      opts.systemGain !== undefined ? clampNumber(opts.systemGain, 0, 2, "systemGain") : 1;
    this.systemMute = opts.systemMute ?? false;
    this.vadThreshold =
      opts.vadThreshold !== undefined ? clampNumber(opts.vadThreshold, 0, 1, "vadThreshold") : 0.02;
    this.vadHangoverMs =
      opts.vadHangoverMs !== undefined ? clampNumber(opts.vadHangoverMs, 0, 5000, "vadHangoverMs") : 300;
    this.vadGateEnabled = opts.vadGateEnabled ?? true;
    this.duckingEnabled = opts.duckingEnabled ?? true;
    this.duckingGain =
      opts.duckingGain !== undefined ? clampNumber(opts.duckingGain, 0, 1, "duckingGain") : 0.25;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  // -- settings -------------------------------------------------------------

  setMicGain(value: number): void {
    this.micGain = clampNumber(value, 0, 2, "micGain");
  }

  setMicMute(muted: boolean): void {
    this.micMute = Boolean(muted);
  }

  setSystemGain(value: number): void {
    this.systemGain = clampNumber(value, 0, 2, "systemGain");
  }

  setSystemMute(muted: boolean): void {
    this.systemMute = Boolean(muted);
  }

  setVadThreshold(value: number): void {
    this.vadThreshold = clampNumber(value, 0, 1, "vadThreshold");
  }

  setVadHangoverMs(value: number): void {
    this.vadHangoverMs = clampNumber(value, 0, 5000, "vadHangoverMs");
  }

  setVadGateEnabled(enabled: boolean): void {
    this.vadGateEnabled = Boolean(enabled);
  }

  setDuckingEnabled(enabled: boolean): void {
    this.duckingEnabled = Boolean(enabled);
  }

  setDuckingGain(value: number): void {
    this.duckingGain = clampNumber(value, 0, 1, "duckingGain");
  }

  /** Effective inbound mic gain right now (0 when muted). */
  getEffectiveMicGain(): number {
    return this.micMute ? 0 : this.micGain;
  }

  /** Multiplier the outbound/system path applies right now (ducking-aware). */
  getDuckingFactor(): number {
    if (!this.duckingEnabled) return 1;
    return this.vad.speaking ? this.duckingGain : 1;
  }

  /** Effective outbound gain right now (mute + system gain + ducking). */
  getEffectiveSystemGain(): number {
    return (this.systemMute ? 0 : this.systemGain) * this.getDuckingFactor();
  }

  isMicSpeaking(): boolean {
    return this.vad.speaking;
  }

  get backend(): RealOpusBackend {
    return this.codec.backend;
  }

  // -- outbound: PCM → AUDIO_OPUS frame --------------------------------------

  /**
   * Encode one 20 ms PCM frame into a wire-ready `AUDIO_OPUS` (5) YRP
   * frame. System gain/mute and mic-driven ducking are applied to the
   * PCM *before* encoding, so what goes on the wire is what was heard
   * (gain-staged) at the mixer.
   */
  encodeOutboundPcm(
    pcm: Buffer | Uint8Array | Int16Array,
    opts: { seq?: number; timestampMs?: number } = {},
  ): EncodedOutboundFrame {
    this.assertOpen();
    const samples = pcmBytesToInt16(toPcmBuffer(pcm));
    const expectedSamples = this.codec.frameSamples() * this.channels;
    if (samples.length !== expectedSamples) {
      throw new Error(
        `encodeOutboundPcm: expected ${expectedSamples} samples (20 ms stereo), got ${samples.length}`,
      );
    }
    const gain = this.getEffectiveSystemGain();
    const staged = new Int16Array(samples.length);
    let clipped = 0;
    for (let i = 0; i < samples.length; i++) {
      const scaled = Math.round(samples[i]! * gain);
      if (scaled > 32767) {
        staged[i] = 32767;
        clipped++;
      } else if (scaled < -32768) {
        staged[i] = -32768;
        clipped++;
      } else {
        staged[i] = scaled;
      }
    }
    this.clippedSamplesTotal += clipped;

    const stagedBytes = Buffer.from(int16ToPcmBytes(staged));
    const t0 = performance.now();
    const packet = this.codec.encodeFrame(stagedBytes);
    const encodeUs = (performance.now() - t0) * 1000;
    this.encodeUsTotal += encodeUs;

    const n = this.codec.framesEncoded;
    this.packetBytesAvg += (packet.length - this.packetBytesAvg) / n;

    const seq = opts.seq !== undefined ? opts.seq >>> 0 : ++this.seqOut;
    if (opts.seq !== undefined) this.seqOut = Math.max(this.seqOut, seq);
    const timestampMs = opts.timestampMs !== undefined ? opts.timestampMs : this.nowFn();
    const wire = encodeMediaFrame({
      type: FrameType.AUDIO_OPUS,
      payload: packet,
      seq,
      timestampMs,
      roomId: this.roomId,
      width: this.channels,
      height: this.sampleRate,
      lowLatency: true,
    });
    return { wire, opusPacket: packet, seq, timestampMs, pcm: stagedBytes, packetBytes: packet.length, encodeUs };
  }

  // -- inbound: AUDIO_MIC_OPUS frame → PCM -----------------------------------

  /**
   * Accept a wire `AUDIO_MIC_OPUS` (13) frame (Buffer/Uint8Array) or an
   * already-decoded frame object, decode its real Opus packet to PCM,
   * then apply VAD (EWMA energy + hangover), mic gain/mute, and the VAD
   * gate. Returns null for wrong-type/garbage input; a garbage Opus
   * *payload* falls back to PLC (native) / silence (ffmpeg) instead of
   * throwing, so one corrupt packet never kills the mic path.
   */
  processInboundMicFrame(
    input: Uint8Array | DecodedMediaFrame,
  ): DecodedInboundFrame | null {
    this.assertOpen();
    const frame: DecodedMediaFrame | null =
      input instanceof Uint8Array ? decodeMediaFrame(input) : input;
    if (!frame || frame.type !== FrameType.AUDIO_MIC_OPUS) return null;
    const mic = decodeMicOpusFrame(frame);
    if (!mic || mic.sampleRateHz !== this.sampleRate) return null;

    const frameSamples = this.codec.frameSamples();
    const t0 = performance.now();
    let rawPcm: Buffer;
    let plc = false;
    try {
      const packetChannels = mic.channels;
      // The engine decodes at its configured channel count; a mono mic
      // packet into a stereo decoder is handled by libopus/ffmpeg by
      // upmixing only when packetChannels matches — for mismatched
      // counts we still attempt the decode and let the codec reject it
      // into the PLC path below (honest failure, no silent garbling).
      if (packetChannels !== this.channels && this.codec.backend === "ffmpeg-libopus") {
        rawPcm = ffmpegDecodePacket(Buffer.from(mic.opusPacket), {
          sampleRate: this.sampleRate,
          channels: packetChannels,
          frameSamples,
        });
        rawPcm = upmixToChannels(rawPcm, packetChannels, this.channels);
      } else {
        rawPcm = this.codec.decodeFrame(Buffer.from(mic.opusPacket), frameSamples);
      }
    } catch {
      plc = true;
      rawPcm = this.codec.plc(frameSamples);
    }
    const decodeUs = (performance.now() - t0) * 1000;
    this.decodeUsTotal += decodeUs;
    if (plc) this.plcPackets++;

    return this.finishInbound(rawPcm, {
      seq: frame.seq,
      timestampMs: frame.timestampMs,
      channels: this.channels,
      sampleRateHz: this.sampleRate,
      plc,
      decodeUs,
    });
  }

  /**
   * Decode a raw Opus packet directly (no YRP framing) through the same
   * VAD/gain/gate path as {@link processInboundMicFrame}. Useful for
   * callers that already unwrapped the frame (and for tests).
   */
  decodeInboundPacket(
    packet: Buffer | Uint8Array | null,
    opts: { seq?: number; timestampMs?: number } = {},
  ): DecodedInboundFrame {
    this.assertOpen();
    const frameSamples = this.codec.frameSamples();
    const t0 = performance.now();
    const rawPcm = this.codec.decodeFrame(packet === null ? null : Buffer.from(packet), frameSamples);
    const decodeUs = (performance.now() - t0) * 1000;
    this.decodeUsTotal += decodeUs;
    const plc = packet === null || packet.length === 0;
    if (plc) this.plcPackets++;
    return this.finishInbound(rawPcm, {
      seq: opts.seq ?? 0,
      timestampMs: opts.timestampMs ?? this.nowFn(),
      channels: this.channels,
      sampleRateHz: this.sampleRate,
      plc,
      decodeUs,
    });
  }

  private finishInbound(
    rawPcm: Buffer,
    meta: { seq: number; timestampMs: number; channels: number; sampleRateHz: number; plc: boolean; decodeUs: number },
  ): DecodedInboundFrame {
    const samples = pcmBytesToInt16(rawPcm);

    // Energy VAD with EWMA smoothing + hangover (mirrors the v8 mixer).
    const energy = computeRmsEnergy(samples);
    this.vad.energy = energy;
    this.vad.smoothedEnergy += 0.5 * (energy - this.vad.smoothedEnergy);
    const ts = meta.timestampMs;
    if (this.vad.smoothedEnergy > this.vadThreshold) {
      this.vad.lastSpeechAtMs = ts;
    }
    const speaking =
      this.vad.smoothedEnergy > this.vadThreshold || ts - this.vad.lastSpeechAtMs <= this.vadHangoverMs;
    this.vad.speaking = speaking;

    const effectiveGain = this.getEffectiveMicGain();
    const gated = this.vadGateEnabled && !speaking;
    if (gated) this.gatedPackets++;
    if (this.micMute) this.mutedPackets++;

    const out = new Int16Array(samples.length);
    let clipped = 0;
    for (let i = 0; i < samples.length; i++) {
      if (gated) {
        out[i] = 0;
        continue;
      }
      const scaled = Math.round(samples[i]! * effectiveGain);
      if (scaled > 32767) {
        out[i] = 32767;
        clipped++;
      } else if (scaled < -32768) {
        out[i] = -32768;
        clipped++;
      } else {
        out[i] = scaled;
      }
    }
    this.clippedSamplesTotal += clipped;

    return {
      stream: "mic",
      seq: meta.seq,
      timestampMs: ts,
      channels: meta.channels,
      sampleRateHz: meta.sampleRateHz,
      pcm: out,
      payload: Buffer.from(int16ToPcmBytes(out)),
      energy,
      smoothedEnergy: this.vad.smoothedEnergy,
      vadActive: speaking,
      speaking,
      gated,
      clippedSamples: clipped,
      effectiveGain,
      plc: meta.plc,
      decodeUs: meta.decodeUs,
    };
  }

  // -- stats / lifecycle ------------------------------------------------------

  getStats(): RealAudioStats {
    const encoded = this.codec.framesEncoded;
    const decoded = this.codec.framesDecoded;
    return {
      backend: this.codec.backend,
      nativeVersion: this.codec.nativeVersion,
      framesEncoded: encoded,
      framesDecoded: decoded,
      avgPacketBytes: encoded > 0 ? this.packetBytesAvg : 0,
      bytesEncoded: this.codec.bytesEncoded,
      avgEncodeUs: encoded > 0 ? this.encodeUsTotal / encoded : 0,
      avgDecodeUs: decoded > 0 ? this.decodeUsTotal / decoded : 0,
      vadActive: this.vad.speaking,
      lastEnergy: this.vad.energy,
      smoothedEnergy: this.vad.smoothedEnergy,
      duckingFactor: this.getDuckingFactor(),
      micSpeaking: this.vad.speaking,
      gatedPackets: this.gatedPackets,
      mutedPackets: this.mutedPackets,
      plcPackets: this.plcPackets,
      clippedSamples: this.clippedSamplesTotal,
      channels: this.channels,
      sampleRate: this.sampleRate,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.codec.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("RealBidirectionalAudioEngine is closed");
  }
}

/** Duplicate mono (or fold down) s16le PCM to `targetChannels`. */
function upmixToChannels(pcm: Buffer, fromChannels: number, targetChannels: number): Buffer {
  if (fromChannels === targetChannels) return pcm;
  const samples = pcmBytesToInt16(pcm);
  const frames = fromChannels > 0 ? samples.length / fromChannels : 0;
  const out = new Int16Array(frames * targetChannels);
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < targetChannels; c++) {
      out[f * targetChannels + c] = samples[f * fromChannels + Math.min(c, fromChannels - 1)]!;
    }
  }
  return Buffer.from(int16ToPcmBytes(out));
}

/** Convenience: is the native libopus backend usable in this process? */
export function isRealOpusNativeAvailable(): boolean {
  try {
    return isNativeOpusAvailable({ build: false });
  } catch {
    return false;
  }
}

export default RealBidirectionalAudioEngine;
