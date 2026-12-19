/**
 * YoYoRemote v8 — Audio Mixer / EDID Display Profiles / Peripheral Broker.
 *
 * Clean-room agent-side engines implementing the v8 blueprint in
 * `.re/evidence/v8/06-drivers-audio-hw.md` §4.1 (bidirectional mic + mixer),
 * §4.2 (dynamic EDID/HDR display profile manager) and §4.4 (USB/printer
 * redirection protocol — greenfield, user-mode only in v8). No kernel
 * drivers, no third-party code: pure TypeScript over the frozen YRP wire
 * format (`packages/protocol/src/frame.ts` + `v8-types.ts`).
 *
 * 1. `BidirectionalAudioMixer` — receives `AUDIO_MIC_OPUS` (FrameType 13)
 *    frames from the controller (remote mic -> virtual capture pin for host
 *    apps) and `AUDIO_OPUS` (FrameType 5) host loopback (system audio ->
 *    controller); per-direction gain/mute, AEC flag, energy-based VAD gate
 *    with hangover smoothing, loopback ducking while the remote mic speaks,
 *    and per-stream packet queues with jitter/loss statistics. Packets carry
 *    s16le PCM bytes (the synthetic-codec convention already used by
 *    `audio.ts`) when no real Opus codec is injected, so gain/VAD math is
 *    directly observable end-to-end.
 *
 * 2. `EdidDisplayProfileManager` — named display profiles (1080p60,
 *    1440p120, 4k60, 4k120-hdr, ultrawide-3440x1440, custom W×H×Hz), a real
 *    128-byte VESA EDID 1.4 block generator (checksum byte makes the block
 *    sum 0 mod 256) with a CVT-RB detailed timing descriptor, a VESA CVT-RB
 *    modeline calculator, an optional CTA-861 extension block for HDR, and a
 *    safe apply/revert state machine (backend failure keeps the old profile).
 *
 * 3. `PeripheralRedirectBroker` — policy-gated USB/HID + printer broker:
 *    VID:PID (optionally serial-scoped) allowlist/denylist with secure
 *    default-deny, mass-storage blocked by default, claim/release lifecycle
 *    per session owner, and a PDF/raw print spool *metadata* queue with size
 *    caps and an audit event log.
 */

import { spawnSync } from "node:child_process";
import {
  FrameType,
  decodeAudioOpusFrame,
  decodeMediaFrame,
  decodeMicOpusFrame,
  encodeAudioOpusFrame,
  encodeMicOpusFrame as encodeWireMicOpusFrame,
  type AudioMicStateMsg,
  type AudioMixerSetMsg,
  type DecodedMediaFrame,
} from "@yoyoremote/protocol";
import { isOsExecEnabled } from "./platform-os.ts";

// ===========================================================================
// Shared helpers
// ===========================================================================

function clampNumber(value: number, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`${field} must be a finite number, got ${String(value)}`);
  }
  return Math.min(max, Math.max(min, value));
}

function requireIntInRange(value: number, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${field} must be an integer in ${min}..${max}, got ${String(value)}`);
  }
  return value;
}

// ===========================================================================
// 1. BidirectionalAudioMixer
// ===========================================================================

export type AudioStreamKind = "mic" | "system";

export interface MixerSettings {
  /** Master (system/loopback) gain, clamped 0..2. */
  masterGain: number;
  /** Microphone gain, clamped 0..2. */
  micGain: number;
  systemMute: boolean;
  micMute: boolean;
  /** Acoustic echo cancellation enabled (host-side DSP flag). */
  aecEnabled: boolean;
  /** VAD energy threshold, normalized 0..1 (RMS full-scale fraction). */
  vadThreshold: number;
  /** How long VAD stays active after speech energy drops (ms). */
  vadHangoverMs: number;
  /** When true, non-speech system packets are silenced before forwarding. */
  vadGateEnabled: boolean;
  /** Duck the system path while the remote mic is speaking. */
  duckingEnabled: boolean;
  /** Gain multiplier applied to the system path while ducking (0..1). */
  duckingGain: number;
  /** Microphone capture enabled on this endpoint. */
  micEnabled: boolean;
}

export interface BidirectionalAudioMixerOptions extends Partial<MixerSettings> {
  /** Expected packet cadence used for jitter estimation (ms). */
  frameDurationMs?: number;
  /** Max queued packets per stream before oldest-drop (default 120). */
  maxQueuePackets?: number;
  /** Default room id for encoded frames (default "yoyoremote-room"). */
  roomId?: string;
  /** Clock source (ms); inject a fake in tests for deterministic VAD. */
  now?: () => number;
}

export interface PcmPacketMeta {
  seq?: number;
  timestampMs?: number;
  channels?: number;
  sampleRateHz?: number;
  roomId?: string;
}

export interface AudioPacketRecord {
  stream: AudioStreamKind;
  seq: number;
  timestampMs: number;
  channels: number;
  sampleRateHz: number;
  /** Post-gain (and post-gate) PCM samples delivered to the next stage. */
  pcm: Int16Array;
  /** s16le encoding of `pcm`. */
  payload: Uint8Array;
  /** Raw RMS energy of the input PCM, normalized 0..1. */
  energy: number;
  /** EWMA-smoothed energy used by the VAD. */
  smoothedEnergy: number;
  /** VAD decision for this packet (includes hangover). */
  vadActive: boolean;
  /** Alias of vadActive kept for UI-style consumers. */
  speaking: boolean;
  /** True when the VAD gate silenced this packet. */
  gated: boolean;
  /** Number of samples clipped by gain staging. */
  clippedSamples: number;
  /** Gain actually applied (0 when muted). */
  effectiveGain: number;
  /** True when AEC was engaged for this mic packet. */
  aecApplied: boolean;
  /** Inter-arrival jitter sample for this packet (ms), 0 for the first. */
  jitterMs: number;
}

export interface AudioStreamStats {
  stream: AudioStreamKind;
  packetsReceived: number;
  packetsQueued: number;
  packetsDequeued: number;
  /** Packets dropped because the queue overflowed. */
  droppedOverflow: number;
  /** Packets silenced by the VAD gate. */
  gatedPackets: number;
  /** Sequence gaps inferred from seq jumps. */
  missingSeqs: number;
  clippedSamples: number;
  aecPackets: number;
  bytesReceived: number;
  queueDepth: number;
  /** EWMA mean inter-arrival jitter (ms). */
  meanJitterMs: number;
  maxJitterMs: number;
  lastJitterMs: number;
  lastSeq: number;
  lastEnergy: number;
  speaking: boolean;
}

export interface MixerStateSnapshot extends MixerSettings {
  effectiveMasterGain: number;
  effectiveMicGain: number;
  /** Current ducking multiplier (1 when not ducking). */
  duckingFactor: number;
  micSpeaking: boolean;
  systemSpeaking: boolean;
  micEnergy: number;
  systemEnergy: number;
  queueDepths: { mic: number; system: number };
}

const DEFAULT_MIXER_FRAME_MS = 20;
const DEFAULT_MAX_QUEUE = 120;

/** RMS energy of s16 PCM normalized to 0..1 full scale. */
export function computePcmEnergy(samples: Int16Array): number {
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

interface VadState {
  smoothedEnergy: number;
  lastSpeechAtMs: number; // packet-timestamp domain; -Infinity until speech
  speaking: boolean;
  energy: number;
}

interface StreamRuntime {
  queue: AudioPacketRecord[];
  stats: AudioStreamStats;
  vad: VadState;
  nextSeq: number;
  lastArrivalMs: number | null;
  expectedSeq: number | null;
}

function newStreamRuntime(stream: AudioStreamKind): StreamRuntime {
  return {
    queue: [],
    stats: {
      stream,
      packetsReceived: 0,
      packetsQueued: 0,
      packetsDequeued: 0,
      droppedOverflow: 0,
      gatedPackets: 0,
      missingSeqs: 0,
      clippedSamples: 0,
      aecPackets: 0,
      bytesReceived: 0,
      queueDepth: 0,
      meanJitterMs: 0,
      maxJitterMs: 0,
      lastJitterMs: 0,
      lastSeq: 0,
      lastEnergy: 0,
      speaking: false,
    },
    vad: { smoothedEnergy: 0, lastSpeechAtMs: -Infinity, speaking: false, energy: 0 },
    nextSeq: 1,
    lastArrivalMs: null,
    expectedSeq: null,
  };
}

export class BidirectionalAudioMixer {
  private settings_: MixerSettings;
  private readonly frameDurationMs: number;
  private readonly maxQueuePackets: number;
  private readonly roomId: string;
  private readonly nowFn: () => number;
  private readonly mic = newStreamRuntime("mic");
  private readonly system = newStreamRuntime("system");

  constructor(opts: BidirectionalAudioMixerOptions = {}) {
    this.settings_ = {
      masterGain: opts.masterGain !== undefined ? clampNumber(opts.masterGain, 0, 2, "masterGain") : 1,
      micGain: opts.micGain !== undefined ? clampNumber(opts.micGain, 0, 2, "micGain") : 1,
      systemMute: opts.systemMute ?? false,
      micMute: opts.micMute ?? false,
      aecEnabled: opts.aecEnabled ?? false,
      vadThreshold: opts.vadThreshold !== undefined ? clampNumber(opts.vadThreshold, 0, 1, "vadThreshold") : 0.02,
      vadHangoverMs:
        opts.vadHangoverMs !== undefined ? clampNumber(opts.vadHangoverMs, 0, 5000, "vadHangoverMs") : 300,
      vadGateEnabled: opts.vadGateEnabled ?? true,
      duckingEnabled: opts.duckingEnabled ?? true,
      duckingGain: opts.duckingGain !== undefined ? clampNumber(opts.duckingGain, 0, 1, "duckingGain") : 0.25,
      micEnabled: opts.micEnabled ?? true,
    };
    this.frameDurationMs =
      opts.frameDurationMs !== undefined ? clampNumber(opts.frameDurationMs, 1, 1000, "frameDurationMs") : DEFAULT_MIXER_FRAME_MS;
    this.maxQueuePackets = requireIntInRange(opts.maxQueuePackets ?? DEFAULT_MAX_QUEUE, 1, 100000, "maxQueuePackets");
    this.roomId = opts.roomId ?? "yoyoremote-room";
    this.nowFn = opts.now ?? (() => Date.now());
  }

  // -- settings --------------------------------------------------------

  get settings(): MixerSettings {
    return { ...this.settings_ };
  }

  /** Apply a partial mixer update (gains clamped to 0..2); returns snapshot. */
  setMixer(partial: Partial<MixerSettings>): MixerStateSnapshot {
    const s = this.settings_;
    if (partial.masterGain !== undefined) s.masterGain = clampNumber(partial.masterGain, 0, 2, "masterGain");
    if (partial.micGain !== undefined) s.micGain = clampNumber(partial.micGain, 0, 2, "micGain");
    if (partial.systemMute !== undefined) s.systemMute = Boolean(partial.systemMute);
    if (partial.micMute !== undefined) s.micMute = Boolean(partial.micMute);
    if (partial.aecEnabled !== undefined) s.aecEnabled = Boolean(partial.aecEnabled);
    if (partial.vadThreshold !== undefined) s.vadThreshold = clampNumber(partial.vadThreshold, 0, 1, "vadThreshold");
    if (partial.vadHangoverMs !== undefined) s.vadHangoverMs = clampNumber(partial.vadHangoverMs, 0, 5000, "vadHangoverMs");
    if (partial.vadGateEnabled !== undefined) s.vadGateEnabled = Boolean(partial.vadGateEnabled);
    if (partial.duckingEnabled !== undefined) s.duckingEnabled = Boolean(partial.duckingEnabled);
    if (partial.duckingGain !== undefined) s.duckingGain = clampNumber(partial.duckingGain, 0, 1, "duckingGain");
    if (partial.micEnabled !== undefined) s.micEnabled = Boolean(partial.micEnabled);
    return this.getState();
  }

  setMasterGain(value: number): MixerStateSnapshot {
    this.settings_.masterGain = clampNumber(value, 0, 2, "masterGain");
    return this.getState();
  }

  setMicGain(value: number): MixerStateSnapshot {
    this.settings_.micGain = clampNumber(value, 0, 2, "micGain");
    return this.getState();
  }

  setSystemMute(muted: boolean): MixerStateSnapshot {
    this.settings_.systemMute = Boolean(muted);
    return this.getState();
  }

  setMicMute(muted: boolean): MixerStateSnapshot {
    this.settings_.micMute = Boolean(muted);
    return this.getState();
  }

  setAecEnabled(enabled: boolean): MixerStateSnapshot {
    this.settings_.aecEnabled = Boolean(enabled);
    return this.getState();
  }

  setVadThreshold(value: number): MixerStateSnapshot {
    this.settings_.vadThreshold = clampNumber(value, 0, 1, "vadThreshold");
    return this.getState();
  }

  setVadHangoverMs(value: number): MixerStateSnapshot {
    this.settings_.vadHangoverMs = clampNumber(value, 0, 5000, "vadHangoverMs");
    return this.getState();
  }

  setVadGateEnabled(enabled: boolean): MixerStateSnapshot {
    this.settings_.vadGateEnabled = Boolean(enabled);
    return this.getState();
  }

  setDuckingEnabled(enabled: boolean): MixerStateSnapshot {
    this.settings_.duckingEnabled = Boolean(enabled);
    return this.getState();
  }

  setDuckingGain(value: number): MixerStateSnapshot {
    this.settings_.duckingGain = clampNumber(value, 0, 1, "duckingGain");
    return this.getState();
  }

  /** Apply a v8 `audio.mixer.set` control message (structural subset). */
  applyMixerSetMessage(msg: Pick<AudioMixerSetMsg, "masterGain" | "micGain" | "systemMute" | "micMute" | "aecEnabled" | "vadThreshold">): MixerStateSnapshot {
    return this.setMixer({
      masterGain: msg.masterGain,
      micGain: msg.micGain,
      systemMute: msg.systemMute,
      micMute: msg.micMute,
      aecEnabled: msg.aecEnabled,
      vadThreshold: msg.vadThreshold,
    });
  }

  /** Apply a v8 `audio.mic.state` control message. */
  applyMicStateMessage(msg: Pick<AudioMicStateMsg, "enabled" | "muted">): MixerStateSnapshot {
    const partial: Partial<MixerSettings> = {};
    if (msg.enabled !== undefined) partial.micEnabled = Boolean(msg.enabled);
    if (msg.muted !== undefined) partial.micMute = Boolean(msg.muted);
    return this.setMixer(partial);
  }

  /** Current settings rendered back as a v8 `audio.mixer.set` message. */
  toMixerSetMessage(roomId: string = this.roomId): AudioMixerSetMsg {
    const s = this.settings_;
    return {
      v: 1,
      type: "audio.mixer.set",
      roomId,
      masterGain: s.masterGain,
      micGain: s.micGain,
      systemMute: s.systemMute,
      micMute: s.micMute,
      aecEnabled: s.aecEnabled,
      vadThreshold: s.vadThreshold,
    };
  }

  /** Current mic state rendered back as a v8 `audio.mic.state` message. */
  toMicStateMessage(roomId: string = this.roomId): AudioMicStateMsg {
    const s = this.settings_;
    return { v: 1, type: "audio.mic.state", roomId, enabled: s.micEnabled, muted: s.micMute };
  }

  // -- derived gains / speaking -----------------------------------------

  /** Multiplier the loopback path applies right now (ducking-aware). */
  getDuckingFactor(): number {
    if (!this.settings_.duckingEnabled) return 1;
    return this.runtime("mic").vad.speaking ? this.settings_.duckingGain : 1;
  }

  getEffectiveMasterGain(): number {
    const s = this.settings_;
    return s.systemMute ? 0 : s.masterGain * this.getDuckingFactor();
  }

  getEffectiveMicGain(): number {
    return this.settings_.micMute ? 0 : this.settings_.micGain;
  }

  isSpeaking(stream: AudioStreamKind): boolean {
    return this.runtime(stream).vad.speaking;
  }

  isMicSpeaking(): boolean {
    return this.mic.vad.speaking;
  }

  isSystemSpeaking(): boolean {
    return this.system.vad.speaking;
  }

  getState(): MixerStateSnapshot {
    const s = this.settings_;
    return {
      ...s,
      effectiveMasterGain: this.getEffectiveMasterGain(),
      effectiveMicGain: this.getEffectiveMicGain(),
      duckingFactor: this.getDuckingFactor(),
      micSpeaking: this.mic.vad.speaking,
      systemSpeaking: this.system.vad.speaking,
      micEnergy: this.mic.vad.energy,
      systemEnergy: this.system.vad.energy,
      queueDepths: { mic: this.mic.queue.length, system: this.system.queue.length },
    };
  }

  /** Alias for getState(). */
  snapshot(): MixerStateSnapshot {
    return this.getState();
  }

  // -- packet ingestion ---------------------------------------------------

  /**
   * Feed one controller mic packet. Accepts raw YRM1 frame bytes (FrameType
   * AUDIO_MIC_OPUS = 13) or an already-decoded frame object. Returns the
   * processed record (post-gain PCM queued for the virtual capture pin), or
   * null when the input is not a valid mic Opus frame.
   */
  processMicOpusFrame(input: Uint8Array | DecodedMediaFrame): AudioPacketRecord | null {
    const frame = this.asDecoded(input);
    if (!frame) return null;
    const mic = decodeMicOpusFrame(frame);
    if (!mic) return null;
    return this.ingestPcm("mic", pcmBytesToInt16(mic.opusPacket), {
      seq: frame.seq,
      timestampMs: frame.timestampMs,
      channels: mic.channels,
      sampleRateHz: mic.sampleRateHz,
    });
  }

  /** Alias for processMicOpusFrame. */
  handleMicOpusFrame(input: Uint8Array | DecodedMediaFrame): AudioPacketRecord | null {
    return this.processMicOpusFrame(input);
  }

  /** Alias for processMicOpusFrame. */
  ingestMicFrame(input: Uint8Array | DecodedMediaFrame): AudioPacketRecord | null {
    return this.processMicOpusFrame(input);
  }

  /**
   * Feed one host-loopback packet (FrameType AUDIO_OPUS = 5, system audio
   * bound for the controller). Same contract as processMicOpusFrame.
   */
  processSystemOpusFrame(input: Uint8Array | DecodedMediaFrame): AudioPacketRecord | null {
    const frame = this.asDecoded(input);
    if (!frame) return null;
    const sys = decodeAudioOpusFrame(frame);
    if (!sys) return null;
    return this.ingestPcm("system", pcmBytesToInt16(sys.opusPacket), {
      seq: frame.seq,
      timestampMs: frame.timestampMs,
      channels: sys.channels,
      sampleRateHz: sys.sampleRateHz,
    });
  }

  /** Alias for processSystemOpusFrame. */
  handleSystemOpusFrame(input: Uint8Array | DecodedMediaFrame): AudioPacketRecord | null {
    return this.processSystemOpusFrame(input);
  }

  /** Push raw mic PCM samples (s16) into the mixer; returns the record. */
  pushMicPcm(samples: Int16Array | Uint8Array, meta: PcmPacketMeta = {}): AudioPacketRecord {
    return this.ingestPcm("mic", this.asSamples(samples), meta);
  }

  /** Push raw host-loopback PCM samples (s16) into the mixer. */
  pushSystemPcm(samples: Int16Array | Uint8Array, meta: PcmPacketMeta = {}): AudioPacketRecord {
    return this.ingestPcm("system", this.asSamples(samples), meta);
  }

  /**
   * Process + enqueue mic PCM, then wrap it as an AUDIO_MIC_OPUS (13) wire
   * frame (controller-side simulation / loopback tests).
   */
  encodeMicPacket(samples: Int16Array | Uint8Array, meta: PcmPacketMeta = {}): { frame: Buffer; packet: AudioPacketRecord } {
    const packet = this.pushMicPcm(samples, meta);
    const frame = encodeWireMicOpusFrame({
      seq: packet.seq,
      timestampMs: packet.timestampMs,
      roomId: meta.roomId ?? this.roomId,
      channels: packet.channels,
      sampleRateHz: packet.sampleRateHz,
      opusPacket: packet.payload,
    });
    return { frame, packet };
  }

  /**
   * Process + enqueue loopback PCM, then wrap it as an AUDIO_OPUS (5) wire
   * frame ready to forward to the controller.
   */
  encodeSystemPacket(samples: Int16Array | Uint8Array, meta: PcmPacketMeta = {}): { frame: Buffer; packet: AudioPacketRecord } {
    const packet = this.pushSystemPcm(samples, meta);
    const frame = encodeAudioOpusFrame({
      seq: packet.seq,
      timestampMs: packet.timestampMs,
      roomId: meta.roomId ?? this.roomId,
      channels: packet.channels,
      sampleRateHz: packet.sampleRateHz,
      opusPacket: packet.payload,
    });
    return { frame, packet };
  }

  // -- queues -------------------------------------------------------------

  popMicPacket(): AudioPacketRecord | null {
    return this.pop("mic");
  }

  popSystemPacket(): AudioPacketRecord | null {
    return this.pop("system");
  }

  peekMicPacket(): AudioPacketRecord | null {
    return this.mic.queue[0] ?? null;
  }

  peekSystemPacket(): AudioPacketRecord | null {
    return this.system.queue[0] ?? null;
  }

  drainMicPackets(): AudioPacketRecord[] {
    return this.drain("mic");
  }

  drainSystemPackets(): AudioPacketRecord[] {
    return this.drain("system");
  }

  queueDepths(): { mic: number; system: number } {
    return { mic: this.mic.queue.length, system: this.system.queue.length };
  }

  // -- stats --------------------------------------------------------------

  getStreamStats(stream: AudioStreamKind): AudioStreamStats {
    const rt = this.runtime(stream);
    return { ...rt.stats, queueDepth: rt.queue.length, speaking: rt.vad.speaking };
  }

  getMicStats(): AudioStreamStats {
    return this.getStreamStats("mic");
  }

  getSystemStats(): AudioStreamStats {
    return this.getStreamStats("system");
  }

  /** Jitter/loss stats for one stream, or both streams when omitted. */
  getJitterStats(stream?: AudioStreamKind): AudioStreamStats | { mic: AudioStreamStats; system: AudioStreamStats } {
    if (stream) return this.getStreamStats(stream);
    return { mic: this.getMicStats(), system: this.getSystemStats() };
  }

  getStats(): { mic: AudioStreamStats; system: AudioStreamStats } {
    return { mic: this.getMicStats(), system: this.getSystemStats() };
  }

  /** Zero the counters but keep queued packets and VAD state. */
  resetStats(): void {
    for (const stream of ["mic", "system"] as const) {
      const rt = this.runtime(stream);
      const fresh = newStreamRuntime(stream);
      rt.stats = { ...fresh.stats, queueDepth: rt.queue.length, speaking: rt.vad.speaking };
      rt.lastArrivalMs = null;
      rt.expectedSeq = null;
    }
  }

  /** Clear both queues and reset VAD/jitter state (settings are kept). */
  reset(): void {
    for (const stream of ["mic", "system"] as const) {
      const rt = this.runtime(stream);
      rt.queue = [];
      const fresh = newStreamRuntime(stream);
      rt.stats = fresh.stats;
      rt.vad = fresh.vad;
      rt.nextSeq = 1;
      rt.lastArrivalMs = null;
      rt.expectedSeq = null;
    }
  }

  clearQueues(): void {
    this.mic.queue = [];
    this.system.queue = [];
  }

  // -- internals ----------------------------------------------------------

  private runtime(stream: AudioStreamKind): StreamRuntime {
    return stream === "mic" ? this.mic : this.system;
  }

  private asDecoded(input: Uint8Array | DecodedMediaFrame): DecodedMediaFrame | null {
    return input instanceof Uint8Array ? decodeMediaFrame(input) : input;
  }

  private asSamples(samples: Int16Array | Uint8Array): Int16Array {
    return samples instanceof Int16Array ? samples : pcmBytesToInt16(samples);
  }

  private pop(stream: AudioStreamKind): AudioPacketRecord | null {
    const rt = this.runtime(stream);
    const rec = rt.queue.shift() ?? null;
    if (rec) rt.stats.packetsDequeued++;
    return rec;
  }

  private drain(stream: AudioStreamKind): AudioPacketRecord[] {
    const rt = this.runtime(stream);
    const out = rt.queue.splice(0, rt.queue.length);
    rt.stats.packetsDequeued += out.length;
    return out;
  }

  private ingestPcm(stream: AudioStreamKind, samples: Int16Array, meta: PcmPacketMeta): AudioPacketRecord {
    const rt = this.runtime(stream);
    const s = this.settings_;
    const seq = meta.seq !== undefined ? meta.seq >>> 0 : rt.nextSeq;
    rt.nextSeq = (seq + 1) >>> 0;
    const timestampMs = meta.timestampMs !== undefined ? meta.timestampMs : this.nowFn();
    const channels = meta.channels ?? 1;
    const sampleRateHz = meta.sampleRateHz ?? 48000;
    const payloadBytes = samples.length * 2;

    // Jitter + loss accounting (seq gaps, inter-arrival deviation).
    let jitterMs = 0;
    if (rt.lastArrivalMs !== null) {
      const delta = timestampMs - rt.lastArrivalMs;
      jitterMs = Math.abs(delta - this.frameDurationMs);
      rt.stats.meanJitterMs += 0.2 * (jitterMs - rt.stats.meanJitterMs);
      rt.stats.maxJitterMs = Math.max(rt.stats.maxJitterMs, jitterMs);
      rt.stats.lastJitterMs = jitterMs;
    }
    rt.lastArrivalMs = timestampMs;
    if (rt.expectedSeq !== null && seq > rt.expectedSeq) {
      rt.stats.missingSeqs += seq - rt.expectedSeq;
    }
    rt.expectedSeq = seq + 1;

    // Energy-based VAD with EWMA smoothing + hangover.
    const energy = computePcmEnergy(samples);
    rt.vad.energy = energy;
    rt.stats.lastEnergy = energy;
    rt.vad.smoothedEnergy += 0.5 * (energy - rt.vad.smoothedEnergy);
    if (rt.vad.smoothedEnergy > s.vadThreshold) {
      rt.vad.lastSpeechAtMs = timestampMs;
    }
    const speaking =
      rt.vad.smoothedEnergy > s.vadThreshold || timestampMs - rt.vad.lastSpeechAtMs <= s.vadHangoverMs;
    rt.vad.speaking = speaking;

    // Gain staging: mic path never ducks; system path ducks while mic speaks.
    const effectiveGain = stream === "mic" ? this.getEffectiveMicGain() : this.getEffectiveMasterGain();
    const gated = stream === "system" && s.vadGateEnabled && !speaking;

    let clipped = 0;
    const out = new Int16Array(samples.length);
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

    const aecApplied = stream === "mic" && s.aecEnabled && this.system.vad.speaking;

    const record: AudioPacketRecord = {
      stream,
      seq,
      timestampMs,
      channels,
      sampleRateHz,
      pcm: out,
      payload: int16ToPcmBytes(out),
      energy,
      smoothedEnergy: rt.vad.smoothedEnergy,
      vadActive: speaking,
      speaking,
      gated,
      clippedSamples: clipped,
      effectiveGain,
      aecApplied,
      jitterMs,
    };

    rt.stats.packetsReceived++;
    rt.stats.bytesReceived += payloadBytes;
    rt.stats.clippedSamples += clipped;
    rt.stats.lastSeq = seq;
    if (gated) rt.stats.gatedPackets++;
    if (aecApplied) rt.stats.aecPackets++;

    rt.queue.push(record);
    if (rt.queue.length > this.maxQueuePackets) {
      rt.queue.shift();
      rt.stats.droppedOverflow++;
    } else {
      rt.stats.packetsQueued++;
    }
    return record;
  }
}

// ===========================================================================
// 2. EdidDisplayProfileManager
// ===========================================================================

export type DisplayColorSpace = "srgb" | "bt709" | "bt2020";

export interface DisplayProfile {
  id: string;
  name: string;
  width: number;
  height: number;
  refreshHz: number;
  /** Mirror of refreshHz (v6 naming), kept in sync by createDisplayProfile. */
  fps: number;
  hdr: boolean;
  colorSpace: DisplayColorSpace;
  scale: number;
}

export interface DisplayProfileSpec {
  id?: string;
  name?: string;
  width: number;
  height: number;
  refreshHz?: number;
  fps?: number;
  hdr?: boolean;
  colorSpace?: DisplayColorSpace;
  scale?: number;
}

export const DISPLAY_MIN_WIDTH = 640;
export const DISPLAY_MAX_WIDTH = 7680;
export const DISPLAY_MIN_HEIGHT = 480;
export const DISPLAY_MAX_HEIGHT = 4320;
export const DISPLAY_MIN_REFRESH = 15;
export const DISPLAY_MAX_REFRESH = 240;

export const STANDARD_DISPLAY_PROFILES: Readonly<Record<string, DisplayProfile>> = {
  "1080p60": { id: "1080p60", name: "1080p60", width: 1920, height: 1080, refreshHz: 60, fps: 60, hdr: false, colorSpace: "bt709", scale: 1 },
  "1440p120": { id: "1440p120", name: "1440p120", width: 2560, height: 1440, refreshHz: 120, fps: 120, hdr: false, colorSpace: "bt709", scale: 1 },
  "4k60": { id: "4k60", name: "4k60", width: 3840, height: 2160, refreshHz: 60, fps: 60, hdr: false, colorSpace: "bt709", scale: 1 },
  "4k120-hdr": { id: "4k120-hdr", name: "4k120-hdr", width: 3840, height: 2160, refreshHz: 120, fps: 120, hdr: true, colorSpace: "bt2020", scale: 1 },
  "ultrawide-3440x1440": { id: "ultrawide-3440x1440", name: "ultrawide-3440x1440", width: 3440, height: 1440, refreshHz: 60, fps: 60, hdr: false, colorSpace: "bt709", scale: 1 },
  custom: { id: "custom", name: "Custom 1920x1080@60", width: 1920, height: 1080, refreshHz: 60, fps: 60, hdr: false, colorSpace: "bt709", scale: 1 },
};

/** Alias kept for consumers of the v6 preset naming. */

/**
 * Validate + normalize a profile spec. Widths must be multiples of 8 and
 * heights even (CVT-RB quantization); ranges: 640..7680 × 480..4320,
 * 15..240 Hz.
 */
export function createDisplayProfile(spec: DisplayProfileSpec): DisplayProfile {
  const width = requireIntInRange(spec.width, DISPLAY_MIN_WIDTH, DISPLAY_MAX_WIDTH, "width");
  const height = requireIntInRange(spec.height, DISPLAY_MIN_HEIGHT, DISPLAY_MAX_HEIGHT, "height");
  const refreshHz = requireIntInRange(spec.refreshHz ?? spec.fps ?? 60, DISPLAY_MIN_REFRESH, DISPLAY_MAX_REFRESH, "refreshHz");
  if (width % 8 !== 0) throw new RangeError(`width must be a multiple of 8 for CVT-RB modelines, got ${width}`);
  if (height % 2 !== 0) throw new RangeError(`height must be even, got ${height}`);
  const colorSpace: DisplayColorSpace = spec.colorSpace ?? (spec.hdr ? "bt2020" : "bt709");
  if (colorSpace !== "srgb" && colorSpace !== "bt709" && colorSpace !== "bt2020") {
    throw new RangeError(`unknown colorSpace: ${String(spec.colorSpace)}`);
  }
  const scale = spec.scale !== undefined ? clampNumber(spec.scale, 0.25, 4, "scale") : 1;
  const id = (spec.id ?? `custom-${width}x${height}@${refreshHz}`).trim().toLowerCase().replace(/[^a-z0-9._@-]+/g, "-");
  if (id.length === 0) throw new RangeError("profile id must not be empty");
  const name = spec.name ?? id;
  return { id, name, width, height, refreshHz, fps: refreshHz, hdr: Boolean(spec.hdr), colorSpace, scale };
}

/** Parse "3440x1440@144" (refresh optional, defaults to 60). */
export function parseModeString(mode: string): { width: number; height: number; refreshHz: number } {
  const m = /^\s*(\d+)\s*x\s*(\d+)\s*(?:@\s*(\d+(?:\.\d+)?)\s*)?$/.exec(mode);
  if (!m) throw new RangeError(`invalid mode string: ${mode}`);
  const width = Number(m[1]);
  const height = Number(m[2]);
  const refreshHz = Math.round(m[3] !== undefined ? Number(m[3]) : 60);
  requireIntInRange(width, DISPLAY_MIN_WIDTH, DISPLAY_MAX_WIDTH, "width");
  requireIntInRange(height, DISPLAY_MIN_HEIGHT, DISPLAY_MAX_HEIGHT, "height");
  requireIntInRange(refreshHz, DISPLAY_MIN_REFRESH, DISPLAY_MAX_REFRESH, "refreshHz");
  return { width, height, refreshHz };
}

export function formatModeString(profile: Pick<DisplayProfile, "width" | "height" | "refreshHz">): string {
  return `${profile.width}x${profile.height}@${profile.refreshHz}`;
}

// ---------------------------------------------------------------------------
// CVT-RB modeline calculator (VESA Coordinated Video Timings, reduced
// blanking). RB1 porch values: hBlank=160 (hFP=8, hSync=32, hBack=120),
// vFP=3, vSync=5, vBack chosen so vBlank ≈ height*0.037 (min 32).
// ---------------------------------------------------------------------------

export interface CvtRbModeline {
  name: string;
  width: number;
  height: number;
  requestedRefreshHz: number;
  /** Actual refresh implied by pixelClock/total (Hz, 2dp). */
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
  hsyncPolarity: "-" | "+";
  vsyncPolarity: "-" | "+";
}

export function calculateCvtRbModeline(width: number, height: number, refreshHz: number): CvtRbModeline {
  const w = requireIntInRange(width, DISPLAY_MIN_WIDTH, DISPLAY_MAX_WIDTH, "width");
  const h = requireIntInRange(height, DISPLAY_MIN_HEIGHT, DISPLAY_MAX_HEIGHT, "height");
  const r = requireIntInRange(refreshHz, DISPLAY_MIN_REFRESH, DISPLAY_MAX_REFRESH, "refreshHz");
  // CVT quantizes active width to a multiple of 8.
  const hActive = Math.floor(w / 8) * 8;
  const hBlank = 160;
  const hFrontPorch = 8;
  const hSyncWidth = 32;
  const hBackPorch = hBlank - hFrontPorch - hSyncWidth;
  const hTotal = hActive + hBlank;
  const vFrontPorch = 3;
  const vSyncWidth = 5;
  const vBackPorch = Math.max(24, Math.round(h * 0.037) - vFrontPorch - vSyncWidth);
  const vBlank = vFrontPorch + vSyncWidth + vBackPorch;
  const vTotal = h + vBlank;
  const pixelClockHzRaw = hTotal * vTotal * r;
  // cvt-style pixel clock precision: 0.01 MHz.
  const pixelClockMHz = Math.round((pixelClockHzRaw / 1e6) * 100) / 100;
  const pixelClockHz = Math.round(pixelClockMHz * 1e6);
  const actualRefresh = Math.round((pixelClockHz / (hTotal * vTotal)) * 100) / 100;
  return {
    name: `${w}x${h}_${r}.00`,
    width: w,
    height: h,
    requestedRefreshHz: r,
    refreshHz: actualRefresh,
    pixelClockHz,
    pixelClockMHz,
    hActive,
    hBlank,
    hFrontPorch,
    hSyncWidth,
    hBackPorch,
    hSyncStart: hActive + hFrontPorch,
    hSyncEnd: hActive + hFrontPorch + hSyncWidth,
    hTotal,
    vActive: h,
    vBlank,
    vFrontPorch,
    vSyncWidth,
    vBackPorch,
    vSyncStart: h + vFrontPorch,
    vSyncEnd: h + vFrontPorch + vSyncWidth,
    vTotal,
    // CVT-RB flags: -hsync +vsync.
    hsyncPolarity: "-",
    vsyncPolarity: "+",
  };
}

/** Alias. */
/** Alias. */

/** xrandr/xorg-style modeline line for a CvtRbModeline. */
export function formatCvtModeline(m: CvtRbModeline): string {
  return `Modeline "${m.name}" ${m.pixelClockMHz.toFixed(2)} ${m.hActive} ${m.hSyncStart} ${m.hSyncEnd} ${m.hTotal} ${m.vActive} ${m.vSyncStart} ${m.vSyncEnd} ${m.vTotal} ${m.hsyncPolarity}hsync ${m.vsyncPolarity}vsync`;
}

// ---------------------------------------------------------------------------
// EDID 1.4 generator (single 128-byte base block) + CTA-861 extension
// ---------------------------------------------------------------------------

export interface EdidGenerateOptions {
  /** 3-letter manufacturer ID (A-Z), default "YOY". */
  manufacturerId?: string;
  productCode?: number;
  serialNumber?: number;
  week?: number;
  /** Full year; stored as year-1990 (default 2026). */
  year?: number;
  /** Append a CTA-861 block (HDR static metadata when profile.hdr). */
  includeExtension?: boolean;
}

const EDID_HEADER = [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00];

function encodeManufacturerId(letters: string): number {
  if (!/^[A-Za-z]{3}$/.test(letters)) throw new RangeError(`manufacturerId must be 3 letters A-Z, got ${letters}`);
  const v = (c: string) => c.toUpperCase().charCodeAt(0) - 64; // 'A' -> 1
  return (v(letters[0]!) << 10) | (v(letters[1]!) << 5) | v(letters[2]!);
}

function decodeManufacturerId(hi: number, lo: number): string {
  const v = ((hi << 8) | lo) >>> 0;
  const letter = (n: number) => (n >= 1 && n <= 26 ? String.fromCharCode(n + 64) : "?");
  return letter((v >> 10) & 0x1f) + letter((v >> 5) & 0x1f) + letter(v & 0x1f);
}

/** Checksum byte making the 128-byte block sum to 0 mod 256. */
export function computeEdidChecksum(block: Uint8Array): number {
  if (block.length !== 128) throw new RangeError(`EDID block must be 128 bytes, got ${block.length}`);
  let sum = 0;
  for (let i = 0; i < 127; i++) sum += block[i]!;
  return (256 - (sum % 256)) % 256;
}

export function edidChecksumValid(block: Uint8Array): boolean {
  if (block.length !== 128) return false;
  let sum = 0;
  for (let i = 0; i < 128; i++) sum += block[i]!;
  return sum % 256 === 0;
}

interface Chromaticity { rx: number; ry: number; gx: number; gy: number; bx: number; by: number; wx: number; wy: number }

const BT709_CHROMA: Chromaticity = { rx: 0.64, ry: 0.33, gx: 0.3, gy: 0.6, bx: 0.15, by: 0.06, wx: 0.3127, wy: 0.329 };
const BT2020_CHROMA: Chromaticity = { rx: 0.708, ry: 0.292, gx: 0.17, gy: 0.797, bx: 0.131, by: 0.046, wx: 0.3127, wy: 0.329 };

function writeChromaticity(out: Uint8Array, offset: number, c: Chromaticity): void {
  const enc = (v: number) => Math.min(1023, Math.max(0, Math.round(v * 1024)));
  const vals = [enc(c.rx), enc(c.ry), enc(c.gx), enc(c.gy), enc(c.bx), enc(c.by), enc(c.wx), enc(c.wy)];
  out[offset] = (((vals[0]! >> 8) & 3) << 6) | (((vals[1]! >> 8) & 3) << 4) | (((vals[2]! >> 8) & 3) << 2) | ((vals[3]! >> 8) & 3);
  out[offset + 1] = (((vals[4]! >> 8) & 3) << 6) | (((vals[5]! >> 8) & 3) << 4) | (((vals[6]! >> 8) & 3) << 2) | ((vals[7]! >> 8) & 3);
  for (let i = 0; i < 8; i++) out[offset + 2 + i] = vals[i]! & 0xff;
}

/** Encode one 18-byte EDID detailed timing descriptor from a CVT-RB modeline. */
export function encodeEdidDetailedTiming(m: CvtRbModeline, widthCm: number, heightCm: number): Uint8Array {
  const d = new Uint8Array(18);
  const pixclk10k = Math.round(m.pixelClockHz / 10000);
  d[0] = pixclk10k & 0xff;
  d[1] = (pixclk10k >> 8) & 0xff;
  d[2] = (pixclk10k >> 16) & 0xff;
  d[3] = m.hActive & 0xff;
  d[4] = m.hBlank & 0xff;
  d[5] = (((m.hActive >> 8) & 0xf) << 4) | ((m.hBlank >> 8) & 0xf);
  d[6] = m.vActive & 0xff;
  d[7] = m.vBlank & 0xff;
  d[8] = (((m.vActive >> 8) & 0xf) << 4) | ((m.vBlank >> 8) & 0xf);
  d[9] = m.hFrontPorch & 0xff;
  d[10] = m.hSyncWidth & 0xff;
  d[11] = (((m.vFrontPorch & 0xf) << 4) | (m.vSyncWidth & 0xf)) & 0xff;
  d[12] =
    (((m.hFrontPorch >> 8) & 3) << 6) |
    (((m.hSyncWidth >> 8) & 3) << 4) |
    (((m.vFrontPorch >> 8) & 3) << 2) |
    ((m.vSyncWidth >> 8) & 3);
  const wCm = Math.min(255, Math.max(0, Math.round(widthCm)));
  const hCm = Math.min(255, Math.max(0, Math.round(heightCm)));
  d[13] = wCm & 0xff;
  d[14] = hCm & 0xff;
  d[15] = (((wCm >> 8) & 0xf) << 4) | ((hCm >> 8) & 0xf);
  d[16] = 0; // borders
  // Digital separate sync (type 3), -hsync/+vsync per CVT-RB, progressive.
  d[17] = 0x18 | (m.vsyncPolarity === "+" ? 0x04 : 0) | (m.hsyncPolarity === "+" ? 0x02 : 0);
  return d;
}

function physicalSizeCm(profile: DisplayProfile): { widthCm: number; heightCm: number } {
  // Synthetic panel: assume a 96-dpi-class surface scaled by profile scale.
  const widthCm = Math.round(((profile.width * 2.54) / 96) * profile.scale);
  const heightCm = Math.round(((profile.height * 2.54) / 96) * profile.scale);
  return { widthCm: Math.min(255, Math.max(1, widthCm)), heightCm: Math.min(255, Math.max(1, heightCm)) };
}

function standardTimingEntry(profile: DisplayProfile): [number, number] {
  const aspect = profile.width / profile.height;
  const codes: Array<[number, number]> = [
    [16 / 10, 0],
    [4 / 3, 1],
    [5 / 4, 2],
    [16 / 9, 3],
  ];
  let aspectCode = -1;
  for (const [ratio, code] of codes) {
    if (Math.abs(aspect - ratio) < 0.02) aspectCode = code;
  }
  const refreshDelta = profile.refreshHz - 60;
  if (aspectCode < 0 || refreshDelta < 0 || refreshDelta > 63) return [0x01, 0x01];
  const widthByte = profile.width / 8 - 31;
  if (widthByte < 0 || widthByte > 255) return [0x01, 0x01];
  return [widthByte, (aspectCode << 6) | (refreshDelta & 0x3f)];
}

function writeMonitorName(out: Uint8Array, offset: number, name: string): void {
  const text = `YoYo ${name}`.replace(/[^\x20-\x7e]/g, "?").slice(0, 13);
  out[offset] = 0;
  out[offset + 1] = 0;
  out[offset + 2] = 0;
  out[offset + 3] = 0xfc;
  out[offset + 4] = 0;
  for (let i = 0; i < 13; i++) {
    out[offset + 5 + i] = i < text.length ? text.charCodeAt(i) : 0x20;
  }
  if (text.length < 13) out[offset + 5 + text.length] = 0x0a;
}

function writeRangeLimits(out: Uint8Array, offset: number, m: CvtRbModeline): void {
  const hFreqKhz = (m.hTotal * m.refreshHz) / 1000;
  const vMin = 30;
  const vMax = Math.min(255, Math.max(120, Math.round(m.refreshHz) + 10));
  const hMin = Math.min(255, Math.max(10, Math.floor(hFreqKhz * 0.9)));
  const hMax = Math.min(255, Math.max(hMin, Math.ceil(hFreqKhz * 1.1)));
  const pixclkMax10Mhz = Math.min(255, Math.max(1, Math.round(m.pixelClockHz / 10_000_000)));
  out[offset] = 0;
  out[offset + 1] = 0;
  out[offset + 2] = 0;
  out[offset + 3] = 0xfd;
  out[offset + 4] = 0;
  out[offset + 5] = vMin;
  out[offset + 6] = vMax;
  out[offset + 7] = hMin;
  out[offset + 8] = hMax;
  out[offset + 9] = pixclkMax10Mhz;
  // remaining bytes stay 0 (reserved / no GTF secondary curve)
}

/**
 * Generate a valid 128-byte EDID 1.4 base block for a profile (or 256 bytes
 * with a CTA-861 extension when `includeExtension` is set). The checksum
 * byte (127) makes the whole block sum to 0 mod 256.
 */
export function generateEdid(profileOrSpec: DisplayProfile | DisplayProfileSpec, opts: EdidGenerateOptions = {}): Uint8Array {
  const profile = "fps" in profileOrSpec && "colorSpace" in profileOrSpec
    ? createDisplayProfile(profileOrSpec as DisplayProfile)
    : createDisplayProfile(profileOrSpec as DisplayProfileSpec);
  const m = calculateCvtRbModeline(profile.width, profile.height, profile.refreshHz);
  const { widthCm, heightCm } = physicalSizeCm(profile);
  const out = new Uint8Array(128);
  out.set(EDID_HEADER, 0);
  const man = encodeManufacturerId(opts.manufacturerId ?? "YOY");
  out[8] = (man >> 8) & 0xff;
  out[9] = man & 0xff;
  const product = (opts.productCode ?? 1) & 0xffff;
  out[10] = product & 0xff;
  out[11] = (product >> 8) & 0xff;
  const serial = (opts.serialNumber ?? 0) >>> 0;
  out[12] = serial & 0xff;
  out[13] = (serial >> 8) & 0xff;
  out[14] = (serial >> 16) & 0xff;
  out[15] = (serial >> 24) & 0xff;
  out[16] = opts.week ?? 1;
  out[17] = (opts.year ?? 2026) - 1990;
  out[18] = 1; // version 1.4
  out[19] = 4;
  // Digital input, HDMI interface; color depth 8-bit (SDR) or 10-bit (HDR).
  out[20] = 0x80 | (profile.hdr ? 0x20 : 0x10) | 0x02;
  out[21] = widthCm;
  out[22] = heightCm;
  out[23] = 0; // h blanking time (2 ms units) — unknown
  out[24] = 0; // v blanking time (2 ms units) — unknown
  out[25] = 0x06; // features: sRGB default + preferred timing mode = DTD1
  writeChromaticity(out, 26, profile.colorSpace === "bt2020" || profile.hdr ? BT2020_CHROMA : BT709_CHROMA);
  out[36] = 0x21; // established timings I: 640x480@60 + 800x600@60
  out[37] = 0x00; // established timings II
  const [st0, st1] = standardTimingEntry(profile);
  out[38] = st0;
  out[39] = st1;
  for (let i = 40; i < 54; i++) out[i] = 0x01; // remaining standard timings unused
  out.set(encodeEdidDetailedTiming(m, widthCm, heightCm), 54);
  writeMonitorName(out, 72, profile.id);
  writeRangeLimits(out, 90, m);
  // 4th descriptor: dummy (tag 0x10) filler.
  out[108 + 3] = 0x10;
  out[126] = opts.includeExtension ? 1 : 0;
  out[127] = computeEdidChecksum(out);
  if (!opts.includeExtension) return out;
  const ext = generateCtaExtension(profile);
  const both = new Uint8Array(256);
  both.set(out, 0);
  both.set(ext, 128);
  return both;
}

/** Alias for generateEdid. */

/**
 * Generate a 128-byte CTA-861 extension block (checksum-valid). HDR profiles
 * carry an HDR Static Metadata data block (tag 0x07); SDR profiles get a
 * header-only block. Luminance codes use 0.1 cd/m² units (1000 nits = 10000).
 */
export function generateCtaExtension(profileOrSpec: DisplayProfile | DisplayProfileSpec): Uint8Array {
  const profile = createDisplayProfile(profileOrSpec as DisplayProfileSpec);
  const out = new Uint8Array(128);
  out[0] = 0x02; // CTA tag
  out[1] = 0x03; // revision 3
  out[3] = 0x00; // features: no underscan default, basic audio, YCbCr off
  if (profile.hdr) {
    out[2] = 4 + 8; // DTD offset: header + one data block
    out[4] = 0x07; // HDR Static Metadata tag
    out[5] = 6; // length
    out[6] = 0x07; // EOTF: SDR gamma | HDR gamma | PQ (ST 2084)
    out[7] = 1; // static metadata type 1
    const maxLumCode = Math.min(0xffff, Math.round(1000 * 10));
    out[8] = maxLumCode & 0xff;
    out[9] = (maxLumCode >> 8) & 0xff;
    const maxFrameAvgCode = Math.min(0xffff, Math.round(400 * 10));
    out[10] = maxFrameAvgCode & 0xff;
    out[11] = (maxFrameAvgCode >> 8) & 0xff;
  } else {
    out[2] = 4; // no data blocks
  }
  out[127] = computeEdidChecksum(out);
  return out;
}

export interface EdidValidation {
  valid: boolean;
  errors: string[];
  length: number;
  checksumOk: boolean;
  headerOk: boolean;
  version: { major: number; minor: number } | null;
  manufacturerId: string | null;
  productCode: number | null;
  serialNumber: number | null;
  year: number | null;
  extensionCount: number | null;
  isDigital: boolean;
  detailedTiming: { width: number; height: number; pixelClockHz: number; refreshHz: number } | null;
}

/** Structural validation + light parse of a 128-byte EDID block. */
export function validateEdid(block: Uint8Array): EdidValidation {
  const errors: string[] = [];
  const result: EdidValidation = {
    valid: false,
    errors,
    length: block.length,
    checksumOk: false,
    headerOk: false,
    version: null,
    manufacturerId: null,
    productCode: null,
    serialNumber: null,
    year: null,
    extensionCount: null,
    isDigital: false,
    detailedTiming: null,
  };
  if (block.length !== 128) {
    errors.push(`EDID block must be 128 bytes, got ${block.length}`);
    return result;
  }
  result.headerOk = EDID_HEADER.every((b, i) => block[i] === b);
  if (!result.headerOk) errors.push("bad EDID header");
  result.checksumOk = edidChecksumValid(block);
  if (!result.checksumOk) errors.push("checksum mismatch (block sum mod 256 != 0)");
  result.version = { major: block[18]!, minor: block[19]! };
  if (block[18] !== 1 || block[19] !== 4) errors.push(`unsupported EDID version ${block[18]}.${block[19]} (expected 1.4)`);
  result.manufacturerId = decodeManufacturerId(block[8]!, block[9]!);
  result.productCode = block[10]! | (block[11]! << 8);
  result.serialNumber = (block[12]! | (block[13]! << 8) | (block[14]! << 16) | (block[15]! << 24)) >>> 0;
  result.year = block[17]! + 1990;
  result.extensionCount = block[126]!;
  result.isDigital = (block[20]! & 0x80) !== 0;
  // Parse detailed timing descriptor 1 (bytes 54..71).
  const pixclk10k = block[54]! | (block[55]! << 8) | (block[56]! << 16);
  if (pixclk10k > 0) {
    const hActive = block[57]! | (((block[59]! >> 4) & 0xf) << 8);
    const hBlank = block[58]! | ((block[59]! & 0xf) << 8);
    const vActive = block[60]! | (((block[62]! >> 4) & 0xf) << 8);
    const vBlank = block[61]! | ((block[62]! & 0xf) << 8);
    const hTotal = hActive + hBlank;
    const vTotal = vActive + vBlank;
    const pixelClockHz = pixclk10k * 10000;
    result.detailedTiming = {
      width: hActive,
      height: vActive,
      pixelClockHz,
      refreshHz: hTotal * vTotal > 0 ? Math.round((pixelClockHz / (hTotal * vTotal)) * 100) / 100 : 0,
    };
  } else {
    errors.push("detailed timing descriptor has zero pixel clock");
  }
  result.valid = errors.length === 0;
  return result;
}

/** Alias for validateEdid. */

// ---------------------------------------------------------------------------
// EdidDisplayProfileManager — safe apply/revert state machine
// ---------------------------------------------------------------------------

export type EdidManagerStatus = "idle" | "applying" | "active" | "failed" | "reverting";
export type EdidBackend = "synthetic" | "xrandr" | "win32" | "darwin";

/**
 * Select the EDID display profile backend for the current host.
 * Returns `"synthetic"` when live OS execution is disabled (`!isOsExecEnabled()`),
 * and otherwise maps the platform to `"xrandr"` (Linux), `"win32"` (Windows),
 * or `"darwin"` (macOS).
 */
export function selectEdidBackend(opts: { osExecEnabled?: boolean; platform?: NodeJS.Platform } = {}): EdidBackend {
  const enabled = opts.osExecEnabled ?? isOsExecEnabled();
  if (!enabled) return "synthetic";
  const plat = opts.platform ?? process.platform;
  if (plat === "win32") return "win32";
  if (plat === "darwin") return "darwin";
  return "xrandr";
}

export interface EdidCommandRunner {
  (cmd: string, args: string[]): { ok: boolean; stdout?: string };
}

export interface EdidProfileTransition {
  action: "apply" | "revert" | "reset";
  fromId: string;
  toId: string;
  at: number;
  ok: boolean;
  error?: string;
}

export interface ApplyProfileResult {
  ok: boolean;
  status: EdidManagerStatus;
  profile: DisplayProfile | null;
  previousProfileId: string | null;
  edid: Uint8Array | null;
  modeline: CvtRbModeline | null;
  commands: Array<{ cmd: string; args: string[] }>;
  error?: string;
}

export interface EdidDisplayProfileManagerOptions {
  initialProfileId?: string;
  backend?: EdidBackend;
  commandRunner?: EdidCommandRunner;
  outputName?: string;
  powershellPath?: string;
  macosHelperPath?: string;
  now?: () => number;
}

const MAX_EDID_HISTORY = 100;

function defaultCommandRunner(cmd: string, args: string[]): { ok: boolean; stdout: string } {
  // Synthetic backend never invokes the runner; OS backends execute argv-only
  // commands without shell interpolation.
  try {
    const r = spawnSync(cmd, args, { shell: false, encoding: "utf8", timeout: 5000 });
    return { ok: r.status === 0, stdout: String(r.stdout ?? "") };
  } catch {
    return { ok: false, stdout: "" };
  }
}

export class EdidDisplayProfileManager {
  private readonly profiles = new Map<string, DisplayProfile>();
  private readonly backend: EdidBackend;
  private readonly run: EdidCommandRunner;
  private readonly outputName: string;
  private readonly powershellPath: string;
  private readonly macosHelperPath: string;
  private readonly nowFn: () => number;
  private readonly initialId: string;
  private current_: DisplayProfile;
  private previous_: DisplayProfile | null = null;
  private status_: EdidManagerStatus = "idle";
  private history_: EdidProfileTransition[] = [];

  constructor(opts: EdidDisplayProfileManagerOptions = {}) {
    for (const p of Object.values(STANDARD_DISPLAY_PROFILES)) {
      this.profiles.set(p.id, { ...p });
    }
    this.backend = opts.backend ?? "synthetic";
    this.run = opts.commandRunner ?? defaultCommandRunner;
    this.outputName = opts.outputName ?? "VIRTUAL1";
    this.powershellPath = opts.powershellPath ?? "powershell.exe";
    this.macosHelperPath = opts.macosHelperPath ?? "displayplacer";
    this.nowFn = opts.now ?? (() => Date.now());
    this.initialId = opts.initialProfileId ?? "1080p60";
    const initial = this.profiles.get(this.initialId);
    if (!initial) throw new RangeError(`unknown initial profile: ${this.initialId}`);
    this.current_ = { ...initial };
  }

  // -- registry -----------------------------------------------------------

  registerProfile(spec: DisplayProfileSpec): DisplayProfile {
    const profile = createDisplayProfile(spec);
    this.profiles.set(profile.id, profile);
    return { ...profile };
  }

  /** Alias for registerProfile. */
  defineCustomProfile(spec: DisplayProfileSpec): DisplayProfile {
    return this.registerProfile(spec);
  }

  /** Convenience: register + return a custom W×H×Hz profile. */
  createCustomProfile(width: number, height: number, refreshHz: number, extra: Partial<DisplayProfileSpec> = {}): DisplayProfile {
    return this.registerProfile({ ...extra, width, height, refreshHz });
  }

  getProfile(id: string): DisplayProfile | undefined {
    const p = this.profiles.get(id);
    return p ? { ...p } : undefined;
  }

  hasProfile(id: string): boolean {
    return this.profiles.has(id);
  }

  listProfiles(): DisplayProfile[] {
    return [...this.profiles.values()].map((p) => ({ ...p }));
  }

  // -- generation -----------------------------------------------------------

  private resolve(idOrSpec: string | DisplayProfileSpec): DisplayProfile {
    if (typeof idOrSpec === "string") {
      const p = this.profiles.get(idOrSpec);
      if (!p) throw new RangeError(`unknown display profile: ${idOrSpec}`);
      return { ...p };
    }
    return createDisplayProfile(idOrSpec);
  }

  getEdid(idOrSpec?: string | DisplayProfileSpec): Uint8Array {
    return generateEdid(idOrSpec !== undefined ? this.resolve(idOrSpec) : this.current_);
  }

  getModeline(idOrSpec?: string | DisplayProfileSpec): CvtRbModeline {
    const p = idOrSpec !== undefined ? this.resolve(idOrSpec) : this.current_;
    return calculateCvtRbModeline(p.width, p.height, p.refreshHz);
  }

  getCtaExtension(idOrSpec?: string | DisplayProfileSpec): Uint8Array {
    const p = idOrSpec !== undefined ? this.resolve(idOrSpec) : this.current_;
    return generateCtaExtension(p);
  }

  /** xrandr command sequence that would materialize a profile (Linux X11). */
  buildXrandrCommands(profile: DisplayProfile): Array<{ cmd: string; args: string[] }> {
    const m = calculateCvtRbModeline(profile.width, profile.height, profile.refreshHz);
    const modeName = m.name;
    return [
      { cmd: "xrandr", args: ["--newmode", modeName, String(m.pixelClockMHz.toFixed(2)), String(m.hActive), String(m.hSyncStart), String(m.hSyncEnd), String(m.hTotal), String(m.vActive), String(m.vSyncStart), String(m.vSyncEnd), String(m.vTotal), `${m.hsyncPolarity}hsync`, `${m.vsyncPolarity}vsync`] },
      { cmd: "xrandr", args: ["--addmode", this.outputName, modeName] },
      { cmd: "xrandr", args: ["--output", this.outputName, "--mode", modeName, "--rate", String(profile.refreshHz)] },
    ];
  }

  /** Windows mode-switch command sequence via ChangeDisplaySettingsEx (PowerShell). */
  buildWin32Commands(profile: DisplayProfile): Array<{ cmd: string; args: string[] }> {
    calculateCvtRbModeline(profile.width, profile.height, profile.refreshHz);
    const fields = 0x80000 | 0x100000 | 0x400000; // DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY
    const defs =
      "using System;using System.Runtime.InteropServices;" +
      "[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Ansi)]public struct DEVMODE{" +
      "[MarshalAs(UnmanagedType.ByValArray,SizeConst=32)]public byte[] dmDeviceName;public short dmSpecVersion;public short dmDriverVersion;public short dmSize;public short dmDriverExtra;public int dmFields;" +
      "public int dmPositionX;public int dmPositionY;public int dmDisplayOrientation;public int dmDisplayFixedOutput;public short dmColor;public short dmDuplex;public short dmYResolution;public short dmTTOption;public short dmCollate;" +
      "[MarshalAs(UnmanagedType.ByValArray,SizeConst=32)]public byte[] dmFormName;public short dmLogPixels;public int dmBitsPerPel;public int dmPelsWidth;public int dmPelsHeight;" +
      "public int dmDisplayFlags;public int dmDisplayFrequency;public int dmICMMethod;public int dmICMIntent;public int dmMediaType;public int dmDitherType;public int dmReserved1;public int dmReserved2;public int dmPanningWidth;public int dmPanningHeight;}" +
      "public class Disp{[DllImport(\"user32.dll\",CharSet=CharSet.Ansi)]public static extern int ChangeDisplaySettingsEx(string lpszDeviceName,ref DEVMODE lpDevMode,IntPtr hwnd,int dwFlags,IntPtr lParam);}";
    const script =
      `Add-Type -TypeDefinition "${defs}";` +
      `$dm=New-Object DEVMODE;$dm.dmDeviceName=New-Object byte[] 32;$dm.dmFormName=New-Object byte[] 32;` +
      `$dm.dmSize=[Runtime.InteropServices.Marshal]::SizeOf($dm);$dm.dmFields=${fields};` +
      `$dm.dmPelsWidth=${Math.round(profile.width)};$dm.dmPelsHeight=${Math.round(profile.height)};$dm.dmDisplayFrequency=${Math.round(profile.refreshHz)};` +
      `$dm.dmBitsPerPel=32;$rc=[Disp]::ChangeDisplaySettingsEx($null,[ref]$dm,[IntPtr]::Zero,9,[IntPtr]::Zero);if($rc -ne 0){exit $rc}`;
    return [
      { cmd: this.powershellPath, args: ["-NoProfile", "-NonInteractive", "-Command", script] },
    ];
  }

  /** macOS mode-switch command sequence via displayplacer or CoreGraphics helper. */
  buildDarwinCommands(profile: DisplayProfile): Array<{ cmd: string; args: string[] }> {
    calculateCvtRbModeline(profile.width, profile.height, profile.refreshHz);
    const w = Math.round(profile.width);
    const h = Math.round(profile.height);
    const hz = Math.round(profile.refreshHz);
    if (this.macosHelperPath === "displayplacer" || this.macosHelperPath.endsWith("/displayplacer")) {
      return [
        { cmd: this.macosHelperPath, args: [`id:1 res:${w}x${h} hz:${hz} scaling:on`] },
      ];
    }
    return [
      { cmd: this.macosHelperPath, args: ["--set-mode", `${w}x${h}@${hz}`] },
    ];
  }

  /** Backend-specific command sequence for the configured EdidBackend. */
  buildBackendCommands(profile: DisplayProfile): Array<{ cmd: string; args: string[] }> {
    if (this.backend === "xrandr") return this.buildXrandrCommands(profile);
    if (this.backend === "win32") return this.buildWin32Commands(profile);
    if (this.backend === "darwin") return this.buildDarwinCommands(profile);
    return [];
  }

  // -- apply / revert ---------------------------------------------------------

  /**
   * Apply a profile by id or spec. On success the previous profile is kept
   * for `revertProfile()`. On backend failure the current profile is left
   * untouched, status becomes "failed", and a rollback command (best effort)
   * restores the previous mode on the xrandr backend.
   */
  applyProfile(idOrSpec: string | DisplayProfileSpec): ApplyProfileResult {
    let profile: DisplayProfile;
    try {
      profile = this.resolve(idOrSpec);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.status_ = "failed";
      this.pushHistory({ action: "apply", fromId: this.current_.id, toId: typeof idOrSpec === "string" ? idOrSpec : "(custom)", at: this.nowFn(), ok: false, error });
      return { ok: false, status: this.status_, profile: null, previousProfileId: this.previous_?.id ?? null, edid: null, modeline: null, commands: [], error };
    }
    return this.applyResolved(profile, this.backend === "synthetic" ? "active" : "applying", "apply");
  }

  /** Swap current <-> previous (revert of a revert re-applies). */
  revertProfile(): ApplyProfileResult {
    if (!this.previous_) {
      return { ok: false, status: this.status_, profile: { ...this.current_ }, previousProfileId: null, edid: null, modeline: null, commands: [], error: "no-previous-profile" };
    }
    const target = this.previous_;
    this.status_ = "reverting";
    const result = this.applyResolved(target, "reverting", "revert");
    return result;
  }

  private applyResolved(profile: DisplayProfile, _during: EdidManagerStatus, action: "apply" | "revert"): ApplyProfileResult {
    const from = this.current_;
    const edid = generateEdid(profile);
    const validation = validateEdid(edid);
    const modeline = calculateCvtRbModeline(profile.width, profile.height, profile.refreshHz);
    if (!validation.valid) {
      const error = `generated EDID failed validation: ${validation.errors.join("; ")}`;
      this.status_ = "failed";
      this.pushHistory({ action, fromId: from.id, toId: profile.id, at: this.nowFn(), ok: false, error });
      return { ok: false, status: this.status_, profile: { ...profile }, previousProfileId: this.previous_?.id ?? null, edid, modeline, commands: [], error };
    }

    const commands = this.buildBackendCommands(profile);
    for (const c of commands) {
      const r = this.run(c.cmd, c.args);
      if (!r.ok) {
        const error = `backend command failed: ${c.cmd} ${c.args.join(" ")}`;
        // Best-effort rollback to the previous mode; current stays untouched.
        for (const rb of this.buildBackendCommands(from)) {
          try {
            this.run(rb.cmd, rb.args);
          } catch {
            /* best effort */
          }
        }
        this.status_ = "failed";
        this.pushHistory({ action, fromId: from.id, toId: profile.id, at: this.nowFn(), ok: false, error });
        return { ok: false, status: this.status_, profile: { ...profile }, previousProfileId: this.previous_?.id ?? null, edid, modeline, commands, error };
      }
    }

    this.previous_ = { ...from };
    this.current_ = { ...profile };
    this.status_ = "active";
    this.pushHistory({ action, fromId: from.id, toId: profile.id, at: this.nowFn(), ok: true });
    return { ok: true, status: this.status_, profile: { ...profile }, previousProfileId: from.id, edid, modeline, commands };
  }

  private pushHistory(t: EdidProfileTransition): void {
    this.history_.push(t);
    if (this.history_.length > MAX_EDID_HISTORY) this.history_.splice(0, this.history_.length - MAX_EDID_HISTORY);
  }

  // -- state ------------------------------------------------------------------

  getState(): { status: EdidManagerStatus; current: DisplayProfile; currentId: string; previous: DisplayProfile | null; previousId: string | null; backend: EdidBackend } {
    return {
      status: this.status_,
      current: { ...this.current_ },
      currentId: this.current_.id,
      previous: this.previous_ ? { ...this.previous_ } : null,
      previousId: this.previous_?.id ?? null,
      backend: this.backend,
    };
  }

  getCurrentProfile(): DisplayProfile {
    return { ...this.current_ };
  }

  getPreviousProfile(): DisplayProfile | null {
    return this.previous_ ? { ...this.previous_ } : null;
  }

  getHistory(): EdidProfileTransition[] {
    return this.history_.map((t) => ({ ...t }));
  }

  reset(): void {
    const initial = this.profiles.get(this.initialId)!;
    this.current_ = { ...initial };
    this.previous_ = null;
    this.status_ = "idle";
    this.history_ = [];
  }
}

// ===========================================================================
// 3. PeripheralRedirectBroker
// ===========================================================================

export type BrokerDefaultPolicy = "allow" | "deny";

export interface RedirectDeviceInfo {
  vid: number | string;
  pid: number | string;
  serial?: string;
  name?: string;
  /** Free-form class label, e.g. "hid", "printer", "mass-storage". */
  class?: string;
  /** USB bDeviceClass code (0x08 = mass storage). */
  classCode?: number;
  deviceClass?: string | number;
  bus?: string;
}

export type DeviceRegistryState = "available" | "claimed" | "blocked";

export interface RegisteredDevice {
  key: string;
  vid: string;
  pid: string;
  serial: string | null;
  name: string;
  class: string;
  classCode: number | null;
  bus: string;
  state: DeviceRegistryState;
  owner: string | null;
  discoveredAt: number;
  claimedAt: number | null;
  /** Last policy decision snapshot. */
  allowed: boolean;
  policyReason: string;
}

export interface DevicePolicyDecision {
  allowed: boolean;
  reason: string;
  deviceKey: string;
  vid: string;
  pid: string;
}

export interface ClaimResult {
  ok: boolean;
  key: string;
  owner: string | null;
  alreadyClaimed?: boolean;
  error?: string;
  reason?: string;
  device?: RegisteredDevice;
}

export interface BrokerPolicySnapshot {
  defaultPolicy: BrokerDefaultPolicy;
  allowlist: string[];
  denylist: string[];
  blockMassStorage: boolean;
}

export type PrintJobFormat = "pdf" | "raw";
export type PrintJobStatus = "queued" | "printing" | "completed" | "failed" | "cancelled";

export interface PrintJob {
  jobId: string;
  title: string;
  format: PrintJobFormat;
  sizeBytes: number;
  copies: number;
  owner: string | null;
  printerName: string | null;
  printerKey: string | null;
  status: PrintJobStatus;
  submittedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  error: string | null;
}

export interface PrintJobSpec {
  jobId?: string;
  title?: string;
  format?: string;
  sizeBytes?: number;
  data?: Uint8Array;
  copies?: number;
  owner?: string;
  printerName?: string;
  printerVid?: number | string;
  printerPid?: number | string;
}

export interface PrintJobResult {
  ok: boolean;
  job?: PrintJob;
  error?: string;
}

export interface PrintQueueStats {
  queued: number;
  printing: number;
  completed: number;
  failed: number;
  cancelled: number;
  queuedBytes: number;
  totalJobs: number;
}

export type BrokerAuditType =
  | "device.discovered"
  | "device.claimed"
  | "device.released"
  | "device.claim-denied"
  | "device.release-denied"
  | "print.queued"
  | "print.printing"
  | "print.completed"
  | "print.failed"
  | "print.cancelled"
  | "print.rejected"
  | "policy.changed";

export interface BrokerAuditEvent {
  seq: number;
  type: BrokerAuditType;
  at: number;
  deviceKey?: string;
  owner?: string;
  jobId?: string;
  detail: string;
}

export interface PeripheralRedirectBrokerOptions {
  allowlist?: Array<{ vid: number | string; pid: number | string; serial?: string } | string>;
  denylist?: Array<{ vid: number | string; pid: number | string; serial?: string } | string>;
  defaultPolicy?: BrokerDefaultPolicy;
  /** Block USB mass-storage class unless explicitly allowlisted (default true). */
  blockMassStorage?: boolean;
  /** Per-job byte cap for the spool (default 64 MiB). */
  maxPrintJobBytes?: number;
  /** Max queued+printing jobs (default 100). */
  maxQueuedJobs?: number;
  now?: () => number;
  onEvent?: (event: BrokerAuditEvent) => void;
}

/** Normalize a VID/PID (number or hex string, optional 0x prefix) to 4-char lowercase hex. Bare digit strings are hex, per USB convention ("046d:c52b"). */
export function normalizeVidPid(value: number | string): string {
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string") {
    const t = value.trim().toLowerCase().replace(/^0x/, "");
    if (!/^[0-9a-f]+$/.test(t)) throw new RangeError(`VID/PID is not valid hex: ${value}`);
    n = Number.parseInt(t, 16);
  } else {
    throw new RangeError(`VID/PID must be a number or hex string, got ${typeof value}`);
  }
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
    throw new RangeError(`VID/PID out of range 0..0xffff: ${String(value)}`);
  }
  return n.toString(16).padStart(4, "0");
}

/** Parse a "vid:pid" pair (hex, optional serial after a second colon). */
export function parseVidPidPair(pair: string): { vid: string; pid: string; serial?: string } {
  const parts = pair.split(":");
  if (parts.length < 2 || parts.length > 3) throw new RangeError(`invalid VID:PID pair: ${pair}`);
  return { vid: normalizeVidPid(parts[0]!), pid: normalizeVidPid(parts[1]!), ...(parts[2] ? { serial: parts[2] } : {}) };
}

/** Stable registry key for a device: vid:pid[:serial]. */
export function deviceKeyFor(device: RedirectDeviceInfo): string {
  const base = `${normalizeVidPid(device.vid)}:${normalizeVidPid(device.pid)}`;
  return device.serial ? `${base}:${device.serial}` : base;
}

/** True for USB mass-storage class devices (any spelling of the class). */
export function isMassStorageDevice(device: RedirectDeviceInfo): boolean {
  const code = device.classCode ?? (typeof device.deviceClass === "number" ? device.deviceClass : undefined);
  if (code === 0x08) return true;
  const label = `${device.class ?? ""} ${typeof device.deviceClass === "string" ? device.deviceClass : ""}`.toLowerCase();
  return label.includes("mass-storage") || label.includes("mass_storage") || label.includes("mass storage");
}

type PolicyEntry = { vid: string; pid: string; serial?: string };

function policyEntryKey(entry: PolicyEntry): string {
  return entry.serial ? `${entry.vid}:${entry.pid}:${entry.serial}` : `${entry.vid}:${entry.pid}`;
}

function normalizePolicyEntry(input: { vid: number | string; pid: number | string; serial?: string } | string): PolicyEntry {
  if (typeof input === "string") return parseVidPidPair(input);
  return {
    vid: normalizeVidPid(input.vid),
    pid: normalizeVidPid(input.pid),
    ...(input.serial ? { serial: String(input.serial) } : {}),
  };
}

export class PeripheralRedirectBroker {
  private readonly allowEntries = new Map<string, PolicyEntry>();
  private readonly denyEntries = new Map<string, PolicyEntry>();
  private defaultPolicy: BrokerDefaultPolicy;
  private blockMassStorage: boolean;
  private readonly maxPrintJobBytes: number;
  private readonly maxQueuedJobs: number;
  private readonly nowFn: () => number;
  private readonly devices = new Map<string, RegisteredDevice>();
  private readonly jobs = new Map<string, PrintJob>();
  private readonly jobOrder: string[] = [];
  private auditLog: BrokerAuditEvent[] = [];
  private readonly listeners = new Set<(event: BrokerAuditEvent) => void>();
  private auditSeq = 0;
  private jobSeq = 0;

  constructor(opts: PeripheralRedirectBrokerOptions = {}) {
    this.defaultPolicy = opts.defaultPolicy ?? "deny";
    if (this.defaultPolicy !== "allow" && this.defaultPolicy !== "deny") {
      throw new RangeError(`defaultPolicy must be "allow" or "deny", got ${String(opts.defaultPolicy)}`);
    }
    this.blockMassStorage = opts.blockMassStorage ?? true;
    this.maxPrintJobBytes = requireIntInRange(opts.maxPrintJobBytes ?? 64 * 1024 * 1024, 1, Number.MAX_SAFE_INTEGER, "maxPrintJobBytes");
    this.maxQueuedJobs = requireIntInRange(opts.maxQueuedJobs ?? 100, 1, 100000, "maxQueuedJobs");
    this.nowFn = opts.now ?? (() => Date.now());
    for (const e of opts.allowlist ?? []) {
      const entry = normalizePolicyEntry(e);
      this.allowEntries.set(policyEntryKey(entry), entry);
    }
    for (const e of opts.denylist ?? []) {
      const entry = normalizePolicyEntry(e);
      this.denyEntries.set(policyEntryKey(entry), entry);
    }
    if (opts.onEvent) this.listeners.add(opts.onEvent);
  }

  // -- audit ------------------------------------------------------------------

  subscribe(fn: (event: BrokerAuditEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(type: BrokerAuditType, detail: string, extra: Partial<BrokerAuditEvent> = {}): void {
    const event: BrokerAuditEvent = { seq: ++this.auditSeq, type, at: this.nowFn(), detail, ...extra };
    this.auditLog.push(event);
    for (const fn of this.listeners) {
      try {
        fn({ ...event });
      } catch {
        /* listeners must not break the broker */
      }
    }
  }

  getAuditLog(): BrokerAuditEvent[] {
    return this.auditLog.map((e) => ({ ...e }));
  }

  clearAuditLog(): void {
    this.auditLog = [];
  }

  // -- policy -------------------------------------------------------------------

  private resolveEntryArgs(
    a: { vid: number | string; pid: number | string; serial?: string } | number | string,
    b?: number | string,
    c?: string,
  ): PolicyEntry {
    if (typeof a === "object") return normalizePolicyEntry(a);
    if (typeof a === "string" && b === undefined && a.includes(":")) return parseVidPidPair(a);
    return normalizePolicyEntry({ vid: a, pid: b!, ...(c ? { serial: c } : {}) });
  }

  allowDevice(a: { vid: number | string; pid: number | string; serial?: string } | number | string, b?: number | string, c?: string): BrokerPolicySnapshot {
    const entry = this.resolveEntryArgs(a, b, c);
    this.allowEntries.set(policyEntryKey(entry), entry);
    this.emit("policy.changed", `allow ${policyEntryKey(entry)}`);
    return this.getPolicy();
  }

  denyDevice(a: { vid: number | string; pid: number | string; serial?: string } | number | string, b?: number | string, c?: string): BrokerPolicySnapshot {
    const entry = this.resolveEntryArgs(a, b, c);
    this.denyEntries.set(policyEntryKey(entry), entry);
    this.emit("policy.changed", `deny ${policyEntryKey(entry)}`);
    return this.getPolicy();
  }

  removeAllowEntry(a: { vid: number | string; pid: number | string; serial?: string } | number | string, b?: number | string, c?: string): boolean {
    const entry = this.resolveEntryArgs(a, b, c);
    const existed = this.allowEntries.delete(policyEntryKey(entry));
    if (existed) this.emit("policy.changed", `unallow ${policyEntryKey(entry)}`);
    return existed;
  }

  removeDenyEntry(a: { vid: number | string; pid: number | string; serial?: string } | number | string, b?: number | string, c?: string): boolean {
    const entry = this.resolveEntryArgs(a, b, c);
    const existed = this.denyEntries.delete(policyEntryKey(entry));
    if (existed) this.emit("policy.changed", `undeny ${policyEntryKey(entry)}`);
    return existed;
  }

  setDefaultPolicy(policy: BrokerDefaultPolicy): BrokerPolicySnapshot {
    if (policy !== "allow" && policy !== "deny") throw new RangeError(`defaultPolicy must be "allow" or "deny", got ${String(policy)}`);
    this.defaultPolicy = policy;
    this.emit("policy.changed", `default-policy ${policy}`);
    return this.getPolicy();
  }

  setBlockMassStorage(block: boolean): BrokerPolicySnapshot {
    this.blockMassStorage = Boolean(block);
    this.emit("policy.changed", `block-mass-storage ${this.blockMassStorage}`);
    return this.getPolicy();
  }

  getPolicy(): BrokerPolicySnapshot {
    return {
      defaultPolicy: this.defaultPolicy,
      allowlist: [...this.allowEntries.keys()].sort(),
      denylist: [...this.denyEntries.keys()].sort(),
      blockMassStorage: this.blockMassStorage,
    };
  }

  private matches(entries: Map<string, PolicyEntry>, vid: string, pid: string, serial?: string | null): boolean {
    const base = `${vid}:${pid}`;
    if (entries.has(base)) return true;
    if (serial && entries.has(`${base}:${serial}`)) return true;
    return false;
  }

  private isExplicitlyAllowed(vid: string, pid: string, serial?: string | null): boolean {
    return this.matches(this.allowEntries, vid, pid, serial);
  }

  /**
   * Evaluate the redirect policy for a device. Precedence:
   * denylist > explicit allowlist > mass-storage block > default policy.
   */
  evaluatePolicy(device: RedirectDeviceInfo): DevicePolicyDecision {
    const vid = normalizeVidPid(device.vid);
    const pid = normalizeVidPid(device.pid);
    const key = deviceKeyFor(device);
    const serial = device.serial ?? null;
    if (this.matches(this.denyEntries, vid, pid, serial)) {
      return { allowed: false, reason: "denied:denylist", deviceKey: key, vid, pid };
    }
    if (this.isExplicitlyAllowed(vid, pid, serial)) {
      return { allowed: true, reason: "allowed:allowlist", deviceKey: key, vid, pid };
    }
    if (this.blockMassStorage && isMassStorageDevice(device)) {
      return { allowed: false, reason: "denied:mass-storage-blocked", deviceKey: key, vid, pid };
    }
    if (this.defaultPolicy === "allow") {
      return { allowed: true, reason: "allowed:default-allow", deviceKey: key, vid, pid };
    }
    return { allowed: false, reason: "denied:default-deny", deviceKey: key, vid, pid };
  }

  /** Boolean convenience wrapper over evaluatePolicy. */
  isAllowed(device: RedirectDeviceInfo): boolean {
    return this.evaluatePolicy(device).allowed;
  }

  /** Alias for evaluatePolicy (full decision). */
  checkDevice(device: RedirectDeviceInfo): DevicePolicyDecision {
    return this.evaluatePolicy(device);
  }

  // -- device registry + claim lifecycle ---------------------------------------

  registerDevice(device: RedirectDeviceInfo): RegisteredDevice {
    const decision = this.evaluatePolicy(device);
    const key = decision.deviceKey;
    const existing = this.devices.get(key);
    const now = this.nowFn();
    const registered: RegisteredDevice = {
      key,
      vid: decision.vid,
      pid: decision.pid,
      serial: device.serial ?? null,
      name: device.name ?? `${decision.vid}:${decision.pid}`,
      class: device.class ?? (typeof device.deviceClass === "string" ? device.deviceClass : "usb"),
      classCode: device.classCode ?? (typeof device.deviceClass === "number" ? device.deviceClass : null),
      bus: device.bus ?? "usb",
      state: existing?.state === "claimed" ? "claimed" : decision.allowed ? "available" : "blocked",
      owner: existing?.owner ?? null,
      discoveredAt: existing?.discoveredAt ?? now,
      claimedAt: existing?.claimedAt ?? null,
      allowed: decision.allowed,
      policyReason: decision.reason,
    };
    this.devices.set(key, registered);
    if (!existing) {
      this.emit("device.discovered", `discovered ${key} (${decision.reason})`, { deviceKey: key });
    }
    return { ...registered };
  }

  discoverDevices(devices: RedirectDeviceInfo[]): RegisteredDevice[] {
    return devices.map((d) => this.registerDevice(d));
  }

  private resolveKey(keyOrDevice: string | RedirectDeviceInfo): string {
    if (typeof keyOrDevice === "string") return keyOrDevice;
    return deviceKeyFor(keyOrDevice);
  }

  getDevice(keyOrDevice: string | RedirectDeviceInfo): RegisteredDevice | undefined {
    const d = this.devices.get(this.resolveKey(keyOrDevice));
    return d ? { ...d } : undefined;
  }

  listDevices(): RegisteredDevice[] {
    return [...this.devices.values()].map((d) => ({ ...d }));
  }

  listClaimed(owner?: string): RegisteredDevice[] {
    return [...this.devices.values()]
      .filter((d) => d.state === "claimed" && (owner === undefined || d.owner === owner))
      .map((d) => ({ ...d }));
  }

  /**
   * Claim a device for a session owner. Unknown string keys fail; device
   * objects are registered on the fly. Policy is re-evaluated at claim time.
   * Re-claiming by the same owner is idempotent.
   */
  claimDevice(keyOrDevice: string | RedirectDeviceInfo, owner: string): ClaimResult {
    const key = this.resolveKey(keyOrDevice);
    if (!owner || typeof owner !== "string") {
      this.emit("device.claim-denied", `claim ${key}: owner-required`, { deviceKey: key });
      return { ok: false, key, owner: null, error: "owner-required" };
    }
    let device = this.devices.get(key);
    if (!device && typeof keyOrDevice !== "string") {
      device = this.devices.get(this.registerDevice(keyOrDevice).key);
    }
    if (!device) {
      this.emit("device.claim-denied", `claim ${key}: unknown-device`, { deviceKey: key, owner });
      return { ok: false, key, owner, error: "unknown-device" };
    }
    const decision = this.evaluatePolicy({ vid: device.vid, pid: device.pid, ...(device.serial ? { serial: device.serial } : {}), class: device.class, ...(device.classCode !== null ? { classCode: device.classCode } : {}) });
    device.allowed = decision.allowed;
    device.policyReason = decision.reason;
    if (!decision.allowed) {
      if (device.state !== "claimed") device.state = "blocked";
      this.emit("device.claim-denied", `claim ${key}: ${decision.reason}`, { deviceKey: key, owner });
      return { ok: false, key, owner, error: "policy-denied", reason: decision.reason, device: { ...device } };
    }
    if (device.state === "claimed") {
      if (device.owner === owner) {
        return { ok: true, key, owner, alreadyClaimed: true, reason: decision.reason, device: { ...device } };
      }
      this.emit("device.claim-denied", `claim ${key}: already-claimed by ${device.owner}`, { deviceKey: key, owner });
      return { ok: false, key, owner: device.owner, error: "already-claimed", device: { ...device } };
    }
    device.state = "claimed";
    device.owner = owner;
    device.claimedAt = this.nowFn();
    this.emit("device.claimed", `claimed ${key} by ${owner}`, { deviceKey: key, owner });
    return { ok: true, key, owner, reason: decision.reason, device: { ...device } };
  }

  /** Release a claim. Non-owner release requires { force: true }. */
  releaseDevice(keyOrDevice: string | RedirectDeviceInfo, owner?: string, opts: { force?: boolean } = {}): ClaimResult {
    const key = this.resolveKey(keyOrDevice);
    const device = this.devices.get(key);
    if (!device) {
      this.emit("device.release-denied", `release ${key}: unknown-device`, { deviceKey: key, owner });
      return { ok: false, key, owner: owner ?? null, error: "unknown-device" };
    }
    if (device.state !== "claimed") {
      return { ok: false, key, owner: device.owner, error: "not-claimed", device: { ...device } };
    }
    if (!opts.force && owner !== undefined && device.owner !== owner) {
      this.emit("device.release-denied", `release ${key}: not-owner (held by ${device.owner})`, { deviceKey: key, owner });
      return { ok: false, key, owner: device.owner, error: "not-owner", device: { ...device } };
    }
    const previousOwner = device.owner;
    device.state = device.allowed ? "available" : "blocked";
    device.owner = null;
    device.claimedAt = null;
    this.emit("device.released", `released ${key} (was ${previousOwner})`, { deviceKey: key, owner: previousOwner ?? undefined });
    return { ok: true, key, owner: previousOwner, device: { ...device } };
  }

  releaseAllByOwner(owner: string): number {
    let count = 0;
    for (const d of [...this.devices.values()]) {
      if (d.state === "claimed" && d.owner === owner) {
        if (this.releaseDevice(d.key, owner).ok) count++;
      }
    }
    return count;
  }

  releaseAll(): number {
    let count = 0;
    for (const d of [...this.devices.values()]) {
      if (d.state === "claimed" && this.releaseDevice(d.key, undefined, { force: true }).ok) count++;
    }
    return count;
  }

  // -- print spool (metadata only; page bytes never enter the broker) -----------

  submitPrintJob(spec: PrintJobSpec): PrintJobResult {
    const format = (spec.format ?? "pdf").toLowerCase();
    if (format !== "pdf" && format !== "raw") {
      this.emit("print.rejected", `job rejected: unsupported-format ${format}`, {});
      return { ok: false, error: "unsupported-format" };
    }
    const sizeBytes = spec.sizeBytes ?? spec.data?.byteLength;
    if (sizeBytes === undefined || !Number.isInteger(sizeBytes) || sizeBytes < 0) {
      this.emit("print.rejected", "job rejected: size-required/invalid", {});
      return { ok: false, error: "size-required" };
    }
    if (sizeBytes > this.maxPrintJobBytes) {
      this.emit("print.rejected", `job rejected: job-too-large (${sizeBytes} > ${this.maxPrintJobBytes})`, {});
      return { ok: false, error: "job-too-large" };
    }
    const copies = spec.copies ?? 1;
    if (!Number.isInteger(copies) || copies < 1 || copies > 99) {
      this.emit("print.rejected", `job rejected: invalid copies ${String(copies)}`, {});
      return { ok: false, error: "invalid-copies" };
    }
    const stats = this.getPrintStats();
    if (stats.queued + stats.printing >= this.maxQueuedJobs) {
      this.emit("print.rejected", "job rejected: queue-full", {});
      return { ok: false, error: "queue-full" };
    }
    const jobId = spec.jobId ?? `job-${++this.jobSeq}`;
    if (this.jobs.has(jobId)) {
      this.emit("print.rejected", `job rejected: duplicate-job-id ${jobId}`, { jobId });
      return { ok: false, error: "duplicate-job-id" };
    }
    const printerKey =
      spec.printerVid !== undefined && spec.printerPid !== undefined
        ? `${normalizeVidPid(spec.printerVid)}:${normalizeVidPid(spec.printerPid)}`
        : null;
    const job: PrintJob = {
      jobId,
      title: spec.title ?? jobId,
      format: format as PrintJobFormat,
      sizeBytes,
      copies,
      owner: spec.owner ?? null,
      printerName: spec.printerName ?? null,
      printerKey,
      status: "queued",
      submittedAt: this.nowFn(),
      startedAt: null,
      completedAt: null,
      error: null,
    };
    this.jobs.set(jobId, job);
    this.jobOrder.push(jobId);
    this.emit("print.queued", `queued ${jobId} ${job.format} ${sizeBytes}B x${copies}`, {
      jobId,
      ...(job.owner ? { owner: job.owner } : {}),
    });
    return { ok: true, job: { ...job } };
  }

  /** Oldest queued job -> printing -> completed (immediate simulated spool). */
  processNextPrintJob(): PrintJob | null {
    for (const id of this.jobOrder) {
      const job = this.jobs.get(id)!;
      if (job.status !== "queued") continue;
      job.status = "printing";
      job.startedAt = this.nowFn();
      this.emit("print.printing", `printing ${id}`, { jobId: id, ...(job.owner ? { owner: job.owner } : {}) });
      job.status = "completed";
      job.completedAt = this.nowFn();
      this.emit("print.completed", `completed ${id}`, { jobId: id, ...(job.owner ? { owner: job.owner } : {}) });
      return { ...job };
    }
    return null;
  }

  completePrintJob(jobId: string): PrintJob | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (job.status !== "queued" && job.status !== "printing") return { ...job };
    if (job.status === "queued") job.startedAt = this.nowFn();
    job.status = "completed";
    job.completedAt = this.nowFn();
    this.emit("print.completed", `completed ${jobId}`, { jobId, ...(job.owner ? { owner: job.owner } : {}) });
    return { ...job };
  }

  failPrintJob(jobId: string, error: string): PrintJob | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (job.status !== "queued" && job.status !== "printing") return { ...job };
    job.status = "failed";
    job.error = error;
    job.completedAt = this.nowFn();
    this.emit("print.failed", `failed ${jobId}: ${error}`, { jobId, ...(job.owner ? { owner: job.owner } : {}) });
    return { ...job };
  }

  cancelPrintJob(jobId: string): PrintJob | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (job.status !== "queued" && job.status !== "printing") return { ...job };
    job.status = "cancelled";
    job.completedAt = this.nowFn();
    this.emit("print.cancelled", `cancelled ${jobId}`, { jobId, ...(job.owner ? { owner: job.owner } : {}) });
    return { ...job };
  }

  getPrintJob(jobId: string): PrintJob | undefined {
    const job = this.jobs.get(jobId);
    return job ? { ...job } : undefined;
  }

  listPrintJobs(status?: PrintJobStatus): PrintJob[] {
    return this.jobOrder
      .map((id) => this.jobs.get(id)!)
      .filter((j) => status === undefined || j.status === status)
      .map((j) => ({ ...j }));
  }

  getPrintStats(): PrintQueueStats {
    const stats: PrintQueueStats = { queued: 0, printing: 0, completed: 0, failed: 0, cancelled: 0, queuedBytes: 0, totalJobs: this.jobs.size };
    for (const job of this.jobs.values()) {
      stats[job.status]++;
      if (job.status === "queued" || job.status === "printing") stats.queuedBytes += job.sizeBytes;
    }
    return stats;
  }

  // -- state ----------------------------------------------------------------------

  getState(): { devices: RegisteredDevice[]; policy: BrokerPolicySnapshot; printStats: PrintQueueStats; auditCount: number } {
    return {
      devices: this.listDevices(),
      policy: this.getPolicy(),
      printStats: this.getPrintStats(),
      auditCount: this.auditLog.length,
    };
  }

  /** Clear devices, jobs and audit log; policy entries are kept. */
  reset(): void {
    this.devices.clear();
    this.jobs.clear();
    this.jobOrder.length = 0;
    this.auditLog = [];
    this.auditSeq = 0;
    this.jobSeq = 0;
  }
}
