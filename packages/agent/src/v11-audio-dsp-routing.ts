/**
 * YoYoRemote v11 — Audio DSP pipeline, NetEq-style jitter buffer & routing.
 *
 * Clean-room implementation of the v11 spec in
 * `.re/evidence/v11/04-audio-dsp-routing.md` §4 (architecture mirrors the
 * evidenced shape: virtual render+capture endpoints, APM on the mic path
 * only, Opus+FEC, NetEq jitter buffer; all numeric values are YoYoRemote
 * design decisions, not recovered UU constants).
 *
 * Contents:
 *   1. `AudioDspPipeline` — REAL Float32 PCM DSP on 20 ms / 48 kHz frames
 *      (960 samples per channel): 80 Hz biquad HPF (DC + desk-rumble
 *      removal), NLMS adaptive echo canceller (AEC) fed by a far-end
 *      reference buffer, adaptive noise gate / spectral-floor suppressor
 *      (ANS), AGC2 (auto gain toward a configurable −24 dBFS target plus a
 *      −1 dBFS peak limiter), and energy/ZCR voice-activity detection with
 *      DTX (silence suppression + periodic comfort-noise keepalives).
 *   2. `NetEqJitterController` — adaptive jitter buffer: 20–40 ms target
 *      delay, `fast_accelerate` shrink on overrun, `expand` + PLC
 *      concealment on underrun, smart flush after long silence gaps, and a
 *      clock-drift ppm estimator (written vs played samples).
 *   3. `AudioRoutingManager` — host-mute privacy audio ("被控端静音")
 *      virtual-sink capture-substitution state machine with guaranteed
 *      unmute-on-disconnect, default-device hot-switch with 3-attempt
 *      retry resilience, endpoint volume/mute, a per-app/per-channel
 *      mixer (desktop master + mic + per-app volume/mute/pan/channel —
 *      surpassing UU Remote, which exposes endpoint-level control only),
 *      and Opus profile presets (`desktop_music` vs `voice_chat`).
 *
 * Opus profiles: `desktop_music` = 96 kbps stereo, FEC on, DTX off, 20 ms;
 * `voice_chat` = 32 kbps mono, FEC on, DTX on, 20 ms.
 *
 * Pure TypeScript, no imports: every stage is individually enable/disable
 * able so tests (and the agent) can isolate HPF / AEC / ANS / AGC / VAD-DTX.
 */

// ===========================================================================
// Constants & helpers
// ===========================================================================

export const V11_AUDIO_SAMPLE_RATE_HZ = 48000;
/** Samples per channel in one 20 ms frame at 48 kHz. */
export const V11_AUDIO_FRAME_SAMPLES = 960;

export const V11_AUDIO = {
  sampleRateHz: 48000,
  frameMs: 20,
  frameSamples: 960,
  channelsDesktop: 2,
  channelsVoice: 1,
  bitsPerSample: 16,
  opus: {
    desktopBitrateKbps: 96,
    voiceBitrateKbps: 32,
    voiceBitrateMinKbps: 16,
    complexity: 5,
    application: "voip",
    fec: true,
    packetLossRatePercent: 5,
    dtx: true,
    cbr: false,
    maxPlaybackRateHz: 48000,
    adaptivePtime: true,
  },
  jitterBuffer: {
    minDelayMs: 20,
    targetDelayMs: 40,
    maxPackets: 50,
    fastAccelerate: true,
    smartFlushOnSilenceMs: 200,
  },
  apm: {
    aec3: true,
    noiseSuppressionLevel: "high",
    agc2: {
      targetLevelDbfs: -24,
      compressionGainDb: 9,
      limiter: true,
      minMicLevel: 0,
      startupMinVolume: 0,
    },
    highPassFilter: true,
    transientSuppressor: true,
  },
} as const;

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** dB (20·log10 amplitude ratio) → linear amplitude. */
export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

/** Linear amplitude → dBFS (full scale = 1.0). 0/negative → −Infinity-safe floor. */
export function linearToDb(linear: number): number {
  if (!(linear > 0)) return -Infinity;
  return 20 * Math.log10(linear);
}

/** RMS amplitude of a sample buffer. */
export function frameRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    sum += s * s;
  }
  return Math.sqrt(sum / samples.length);
}

/** Peak absolute sample, or 0 for an empty buffer. */
export function framePeak(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]!);
    if (a > peak) peak = a;
  }
  return peak;
}

/** RMS level of a frame in dBFS. */

/** Deterministic PRNG (mulberry32) — comfort noise must be reproducible in tests. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ===========================================================================
// Shared types (evidence §4.1)
// ===========================================================================

export type AudioEndpointRole = "console" | "multimedia" | "communications";
export type AudioFlow = "render" | "capture";

export interface AudioDeviceInfo {
  /** Stable endpoint id (IMMDevice-style). */
  id: string;
  flow: AudioFlow;
  friendlyName: string;
  /** True for the YoYoRemote virtual speakers / virtual microphone. */
  isVirtual: boolean;
  isDefaultForRole: Record<AudioEndpointRole, boolean>;
  /** Probed "48khz 16bit" capability. */
  supports48k16: boolean;
  volumeControl: boolean;
  minVolume: number;
  maxVolume: number;
}

export interface AudioRoutingState {
  /** Virtual render endpoint (host silence while privacy audio is on). */
  desktopCaptureDeviceId: string;
  micCaptureDeviceId: string;
  playoutDeviceId: string;
  /** True = controller voice appears as the host microphone. */
  playoutToVirtualMic: boolean;
  speakerVolume: number;
  speakerMuted: boolean;
  micVolume: number;
  micMuted: boolean;
  stereoPlayout: boolean;
  stereoRecording: boolean;
}

export interface ApmStats {
  erlDb: number;
  erleDb: number;
  echoPathDelayMs: number;
  clockDriftMs: number;
  renderUnderruns: number;
  renderOverruns: number;
  captureSaturation: boolean;
  appliedInputVolume: number;
  recommendedInputVolume: number;
  estimatedSpeechLevelDb: number;
  estimatedNoiseLevelDb: number;
  headroomDb: number;
}

export interface JitterStats {
  targetDelayMs: number;
  minimumDelayMs: number;
  emittedCount: number;
  flushes: number;
  concealmentEvents: number;
  currentPacketLossRate: number;
  avgJitterMs: number;
  playedSamples: number;
  writtenSamples: number;
}

/** Host-agent <-> controller signalling ("audio-routing" channel messages). */
export type AudioRoutingMessage =
  | { t: "devices"; devices: AudioDeviceInfo[] }
  | { t: "default-changed"; flow: AudioFlow; role: AudioEndpointRole; deviceId: string }
  | { t: "set-routing"; routing: Partial<AudioRoutingState> }
  | { t: "set-volume"; kind: "speaker" | "mic"; muted: boolean; volume?: number }
  | { t: "apm-config"; apm: typeof V11_AUDIO.apm }
  | { t: "opus-config"; opus: OpusPreset }
  | { t: "stats"; apm: ApmStats; jitter: JitterStats };

// ===========================================================================
// Opus profile presets
// ===========================================================================

export type OpusProfileName = "desktop_music" | "voice_chat";

export interface OpusPreset {
  name: OpusProfileName;
  bitrateKbps: number;
  channels: number;
  application: string;
  fec: boolean;
  dtx: boolean;
  cbr: boolean;
  frameMs: number;
  complexity: number;
  packetLossRatePercent: number;
  maxPlaybackRateHz: number;
}

/** `desktop_music`: 96 kbps stereo, FEC on, DTX off. `voice_chat`: 32 kbps mono, FEC on, DTX on. Both 20 ms. */
export const OPUS_PRESETS: Record<OpusProfileName, OpusPreset> = {
  desktop_music: {
    name: "desktop_music",
    bitrateKbps: 96,
    channels: 2,
    application: "audio",
    fec: true,
    dtx: false,
    cbr: false,
    frameMs: 20,
    complexity: 5,
    packetLossRatePercent: 5,
    maxPlaybackRateHz: 48000,
  },
  voice_chat: {
    name: "voice_chat",
    bitrateKbps: 32,
    channels: 1,
    application: "voip",
    fec: true,
    dtx: true,
    cbr: false,
    frameMs: 20,
    complexity: 5,
    packetLossRatePercent: 5,
    maxPlaybackRateHz: 48000,
  },
};

export function getOpusPreset(name: OpusProfileName): OpusPreset {
  const preset = OPUS_PRESETS[name];
  if (!preset) throw new RangeError(`unknown Opus profile: ${String(name)}`);
  return { ...preset };
}

// ===========================================================================
// 1. AudioDspPipeline — HPF → AEC (NLMS) → VAD analysis → ANS → AGC2 → DTX
// ===========================================================================

export interface AudioDspPipelineOptions {
  sampleRateHz?: number;
  channels?: number;
  /** 80 Hz second-order Butterworth high-pass. Default true. */
  hpfEnabled?: boolean;
  hpfCutoffHz?: number;
  /** Adaptive NLMS echo canceller. Default true. */
  aecEnabled?: boolean;
  /** NLMS filter length in taps (covers ~5.3 ms echo tail at 256 taps). */
  aecTaps?: number;
  /** NLMS normalised step size, 0..2 (stable region). Default 0.7. */
  aecStepSize?: number;
  /** Adaptive noise gate / spectral-floor suppressor. Default true. */
  ansEnabled?: boolean;
  /** Gain applied to at/below noise-floor frames (linear). Default 0.08 ≈ −22 dB. */
  ansSuppressionGain?: number;
  /** AGC2 + peak limiter. Default true. */
  agcEnabled?: boolean;
  /** AGC2 target RMS level. Default −24 dBFS. */
  agcTargetLevelDbfs?: number;
  /** Maximum AGC boost. Default +24 dB. */
  agcMaxGainDb?: number;
  /** Maximum AGC cut. Default −18 dB. */
  agcMaxAttenuationDb?: number;
  /** Peak-limiter ceiling. Default −1 dBFS. */
  limiterCeilingDbfs?: number;
  /** Voice-activity detection. Default true. */
  vadEnabled?: boolean;
  /** Absolute VAD RMS threshold (linear, 0..1). Default 0.0035 ≈ −49 dBFS. */
  vadRmsThreshold?: number;
  /** Hangover after last speech frame before VAD releases, ms. Default 180. */
  vadHangoverMs?: number;
  /** DTX silence suppression (requires VAD). Default true. */
  dtxEnabled?: boolean;
  /** Send one comfort-noise keepalive every N suppressed frames. Default 25 (500 ms). */
  dtxKeepaliveFrames?: number;
  /** Comfort-noise RNG seed (deterministic tests). */
  seed?: number;
}

export interface DspFrameResult {
  /** Output samples to hand to the encoder (zeros when DTX-suppressed, comfort noise on keepalives). */
  frame: Float32Array;
  /** False when DTX suppressed this frame (encoder should skip it). */
  sent: boolean;
  /** VAD voice activity including hangover. */
  vadActive: boolean;
  /** Alias of vadActive. */
  speech: boolean;
  /** Alias of vadActive. */
  isSpeech: boolean;
  /** Raw (pre-hangover) speech decision for this frame. */
  rawSpeech: boolean;
  /** True when DTX suppressed this (silent) frame. */
  dtxSuppressed: boolean;
  /** True when this frame is a periodic DTX comfort-noise keepalive. */
  comfortNoise: boolean;
  inputRmsDbfs: number;
  outputRmsDbfs: number;
  /** AGC gain applied at frame end (including limiter reduction), dB. */
  gainDb: number;
  /** Limiter-only gain reduction applied to this frame, dB (≤ 0). */
  limiterGainReductionDb: number;
  /** Current ANS noise-floor estimate, dBFS. */
  noiseFloorDbfs: number;
  /** Cumulative echo-return-loss enhancement for this pipeline, dB. */
  erleDb: number;
  frameIndex: number;
}

export interface AudioDspStats extends ApmStats {
  framesProcessed: number;
  speechFrames: number;
  silenceFrames: number;
  dtxSuppressedFrames: number;
  comfortNoiseFrames: number;
  limiterHits: number;
  currentGainDb: number;
  noiseFloorDbfs: number;
  vadActive: boolean;
  saturationFrames: number;
}

interface HpfState {
  z1: number;
  z2: number;
}

/** RBJ 2nd-order high-pass biquad coefficients (normalised a0 = 1). */
function highPassBiquad(sampleRateHz: number, cutoffHz: number, q: number) {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRateHz;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 + cos) / 2) / a0,
    b1: (-(1 + cos)) / a0,
    b2: ((1 + cos) / 2) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

/**
 * Real Float32 PCM voice DSP operating on 20 ms 48 kHz frames
 * (960 samples per channel). Stage order mirrors WebRTC APM:
 * HPF → AEC → ANS → AGC2, with VAD driving DTX at the output.
 * Desktop/system audio must bypass this pipeline (mic path only).
 */
export class AudioDspPipeline {
  readonly sampleRateHz: number;
  readonly channels: number;

  private hpfEnabled: boolean;
  private readonly hpfCoef: ReturnType<typeof highPassBiquad>;
  private readonly hpfState: HpfState[];

  private aecEnabled: boolean;
  private readonly aecTaps: number;
  private readonly aecStepSize: number;
  /** NLMS adaptive filter h[k] = tap for delay k (chronological x-history). */
  private readonly aecFilter: Float32Array;
  private readonly aecHistory: Float32Array;
  private pendingFarEnd: Float32Array | null = null;
  private prevVadActive = false;
  private resGainPrev = 1;
  private cumMicPow = 0;
  private cumErrPow = 0;
  private cumFarPow = 0;
  private echoPathDelaySamples = 0;

  private ansEnabled: boolean;
  private readonly ansSuppressionGain: number;
  private noiseFloorRms = 0;
  private noiseFloorInit = false;
  private ansGainPrev = 1;

  private agcEnabled: boolean;
  private targetLevelDbfs: number;
  private readonly agcMaxGainDb: number;
  private readonly agcMaxAttenuationDb: number;
  private readonly limiterCeilingDbfs: number;
  private readonly limiterCeiling: number;
  private agcGainDb = 0;
  private limiterGainDb = 0;
  private estimatedSpeechDb = -Infinity;
  private saturationFrames = 0;

  private vadEnabled: boolean;
  private readonly vadRmsThreshold: number;
  private readonly vadHangoverFrames: number;
  private hangoverLeft = 0;
  private vadActiveNow = false;

  private dtxEnabled: boolean;
  private readonly dtxKeepaliveFrames: number;
  private silenceStreak = 0;
  private comfortState = 0;
  private readonly rng: () => number;

  private frameIndex = 0;
  private framesProcessed = 0;
  private speechFrames = 0;
  private silenceFrames = 0;
  private dtxSuppressedFrames = 0;
  private comfortNoiseFrames = 0;
  private limiterHits = 0;

  constructor(opts: AudioDspPipelineOptions = {}) {
    this.sampleRateHz = opts.sampleRateHz ?? V11_AUDIO_SAMPLE_RATE_HZ;
    this.channels = Math.max(1, Math.floor(opts.channels ?? 1));
    this.hpfEnabled = opts.hpfEnabled ?? true;
    this.hpfCoef = highPassBiquad(this.sampleRateHz, opts.hpfCutoffHz ?? 80, Math.SQRT1_2);
    this.hpfState = Array.from({ length: this.channels }, () => ({ z1: 0, z2: 0 }));

    this.aecEnabled = opts.aecEnabled ?? true;
    this.aecTaps = Math.max(8, Math.floor(opts.aecTaps ?? 256));
    this.aecStepSize = clamp(opts.aecStepSize ?? 0.7, 0.01, 1.9);
    this.aecFilter = new Float32Array(this.aecTaps);
    this.aecHistory = new Float32Array(this.aecTaps);

    this.ansEnabled = opts.ansEnabled ?? true;
    this.ansSuppressionGain = clamp(opts.ansSuppressionGain ?? 0.08, 0, 1);

    this.agcEnabled = opts.agcEnabled ?? true;
    this.targetLevelDbfs = opts.agcTargetLevelDbfs ?? -24;
    this.agcMaxGainDb = opts.agcMaxGainDb ?? 24;
    this.agcMaxAttenuationDb = opts.agcMaxAttenuationDb ?? 18;
    this.limiterCeilingDbfs = opts.limiterCeilingDbfs ?? -1;
    this.limiterCeiling = dbToLinear(this.limiterCeilingDbfs);

    this.vadEnabled = opts.vadEnabled ?? true;
    this.vadRmsThreshold = opts.vadRmsThreshold ?? 0.0035;
    this.vadHangoverFrames = Math.max(0, Math.round((opts.vadHangoverMs ?? 180) / 20));

    this.dtxEnabled = opts.dtxEnabled ?? true;
    this.dtxKeepaliveFrames = Math.max(1, Math.floor(opts.dtxKeepaliveFrames ?? 25));
    this.rng = mulberry32(opts.seed ?? 0x51ab);
  }

  // -- configuration ---------------------------------------------------------

  setAgcTargetLevelDbfs(dbfs: number): void {
    this.targetLevelDbfs = clamp(dbfs, -60, 0);
  }

  getAgcTargetLevelDbfs(): number {
    return this.targetLevelDbfs;
  }

  setDtxEnabled(enabled: boolean): void {
    this.dtxEnabled = Boolean(enabled);
  }

  setVadEnabled(enabled: boolean): void {
    this.vadEnabled = Boolean(enabled);
  }

  /** Enable/disable individual stages (used by tests and path routing). */
  setStageEnabled(stage: "hpf" | "aec" | "ans" | "agc" | "vad" | "dtx", enabled: boolean): void {
    switch (stage) {
      case "hpf": this.hpfEnabled = Boolean(enabled); break;
      case "aec": this.aecEnabled = Boolean(enabled); break;
      case "ans": this.ansEnabled = Boolean(enabled); break;
      case "agc": this.agcEnabled = Boolean(enabled); break;
      case "vad": this.vadEnabled = Boolean(enabled); break;
      case "dtx": this.dtxEnabled = Boolean(enabled); break;
    }
  }

  /**
   * Supply the far-end (render/platyout) reference frame consumed by the
   * next `processFrame` call — the AEC reverse stream. Aliases:
   * `analyzeReverseStream`, `processReverseStream`.
   */
  setFarEndReference(frame: Float32Array | null): void {
    this.pendingFarEnd = frame ? new Float32Array(frame) : null;
  }

  analyzeReverseStream(frame: Float32Array | null): void {
    this.setFarEndReference(frame);
  }

  processReverseStream(frame: Float32Array | null): void {
    this.setFarEndReference(frame);
  }

  reset(): void {
    for (const s of this.hpfState) { s.z1 = 0; s.z2 = 0; }
    this.aecFilter.fill(0);
    this.aecHistory.fill(0);
    this.pendingFarEnd = null;
    this.prevVadActive = false;
    this.resGainPrev = 1;
    this.cumMicPow = 0; this.cumErrPow = 0; this.cumFarPow = 0;
    this.echoPathDelaySamples = 0;
    this.noiseFloorRms = 0;
    this.noiseFloorInit = false;
    this.ansGainPrev = 1;
    this.agcGainDb = 0;
    this.limiterGainDb = 0;
    this.estimatedSpeechDb = -Infinity;
    this.saturationFrames = 0;
    this.hangoverLeft = 0;
    this.vadActiveNow = false;
    this.silenceStreak = 0;
    this.comfortState = 0;
    this.frameIndex = 0;
    this.framesProcessed = 0;
    this.speechFrames = 0;
    this.silenceFrames = 0;
    this.dtxSuppressedFrames = 0;
    this.comfortNoiseFrames = 0;
    this.limiterHits = 0;
  }

  // -- internals ---------------------------------------------------------------

  private downmixRms(work: Float32Array, samplesPerCh: number): number {
    let sum = 0;
    if (this.channels === 1) {
      for (let i = 0; i < work.length; i++) sum += work[i]! * work[i]!;
      return work.length ? Math.sqrt(sum / work.length) : 0;
    }
    for (let n = 0; n < samplesPerCh; n++) {
      let m = 0;
      for (let c = 0; c < this.channels; c++) m += work[n * this.channels + c]!;
      m /= this.channels;
      sum += m * m;
    }
    return samplesPerCh ? Math.sqrt(sum / samplesPerCh) : 0;
  }

  private makeComfortNoise(length: number): Float32Array {
    const out = new Float32Array(length);
    const targetRms = clamp(this.noiseFloorRms > 0 ? this.noiseFloorRms * 0.7 : 0.0014, 0.0008, 0.005);
    for (let i = 0; i < length; i++) {
      const white = this.rng() * 2 - 1;
      this.comfortState += 0.3 * (white - this.comfortState);
      out[i] = this.comfortState * targetRms * 2.4;
    }
    return out;
  }

  // -- main entry points -----------------------------------------------------

  /** Process one frame and return only the output samples (see `process` for flags/stats). */
  processFrame(frame: Float32Array, farEnd?: Float32Array | null): Float32Array {
    return this.process(frame, farEnd).frame;
  }

  /**
   * Process one 20 ms frame: HPF → AEC(NLMS) → VAD → ANS → AGC2/limiter → DTX.
   * `frame` is interleaved Float32 PCM, length = 960 × channels (any positive
   * multiple of `channels` is accepted; 960 is the 20 ms @ 48 kHz contract).
   * `farEnd` (optional) is the synchronous render reference for AEC; when
   * omitted, a reference queued via `setFarEndReference` is consumed.
   */
  process(frame: Float32Array, farEnd?: Float32Array | null): DspFrameResult {
    if (!frame || frame.length === 0 || frame.length % this.channels !== 0) {
      throw new RangeError(
        `AudioDspPipeline.process: frame length ${frame?.length} must be a positive multiple of channels (${this.channels})`,
      );
    }
    const samplesPerCh = frame.length / this.channels;
    const far = farEnd !== undefined ? farEnd : this.pendingFarEnd;
    this.pendingFarEnd = null;
    if (far && far.length !== frame.length) {
      throw new RangeError(
        `AudioDspPipeline.process: far-end length ${far.length} != frame length ${frame.length}`,
      );
    }

    const index = this.frameIndex++;
    this.framesProcessed++;

    // Working copy; non-finite samples are sanitised to 0 (dropout guard).
    const work = new Float32Array(frame.length);
    for (let i = 0; i < frame.length; i++) {
      const v = frame[i]!;
      work[i] = Number.isFinite(v) ? v : 0;
    }
    const inputRmsDbfs = linearToDb(this.downmixRms(work, samplesPerCh));
    if (framePeak(work) >= 0.999) this.saturationFrames++;

    // 1) HPF — 2nd-order Butterworth high-pass @ 80 Hz (removes DC/rumble).
    if (this.hpfEnabled) {
      const { b0, b1, b2, a1, a2 } = this.hpfCoef;
      for (let n = 0; n < samplesPerCh; n++) {
        for (let c = 0; c < this.channels; c++) {
          const i = n * this.channels + c;
          const st = this.hpfState[c]!;
          const x = work[i]!;
          const y = b0 * x + st.z1;
          st.z1 = b1 * x - a1 * y + st.z2;
          st.z2 = b2 * x - a2 * y;
          work[i] = y;
        }
      }
    }

    // 2) AEC — NLMS adaptive echo canceller + residual suppressor.
    let frameMicPow = 0;
    let frameErrPow = 0;
    let frameFarPow = 0;
    if (this.aecEnabled && far) {
      const taps = this.aecTaps;
      const hist = this.aecHistory;
      const filt = this.aecFilter;
      // Double-talk guard: adapt slower while (previous-frame) near-end speech is active.
      const mu = this.aecStepSize * (this.prevVadActive ? 0.35 : 1);
      let echoPow = 0;
      for (let n = 0; n < samplesPerCh; n++) {
        let farMono = 0;
        for (let c = 0; c < this.channels; c++) farMono += far[n * this.channels + c]!;
        farMono /= this.channels;
        hist.copyWithin(0, 1);
        hist[taps - 1] = farMono;

        let yhat = 0;
        let power = 0;
        for (let k = 0; k < taps; k++) {
          const x = hist[taps - 1 - k]!;
          yhat += filt[k]! * x;
          power += x * x;
        }
        let d = 0;
        for (let c = 0; c < this.channels; c++) d += work[n * this.channels + c]!;
        d /= this.channels;

        const e = d - yhat;
        frameMicPow += d * d;
        frameErrPow += e * e;
        frameFarPow += farMono * farMono;
        echoPow += yhat * yhat;

        if (power > 1e-9) {
          const step = mu / (power + 1e-6);
          const g = step * e;
          for (let k = 0; k < taps; k++) filt[k]! += g * hist[taps - 1 - k]!;
        }
        for (let c = 0; c < this.channels; c++) {
          work[n * this.channels + c]! -= yhat;
        }
      }
      // Track dominant echo-path tap delay (diagnostics).
      let best = 0;
      let bestVal = 0;
      for (let k = 0; k < taps; k++) {
        const a = Math.abs(filt[k]!);
        if (a > bestVal) { bestVal = a; best = k; }
      }
      this.echoPathDelaySamples = best;

      // Residual echo suppressor: when the estimated echo dominates the
      // residual error, attenuate further (smoothly, click-free).
      const echoRms = Math.sqrt(echoPow / samplesPerCh);
      const errRms = Math.sqrt(frameErrPow / samplesPerCh);
      let resTarget = 1;
      if (echoRms > 1.2 * errRms && echoRms > 1e-4) resTarget = 0.35;
      const resStart = this.resGainPrev;
      let postResPow = 0;
      for (let n = 0; n < samplesPerCh; n++) {
        const u = samplesPerCh > 1 ? n / (samplesPerCh - 1) : 1;
        const s = u * u * (3 - 2 * u); // smoothstep — zero clicking
        const g = resStart + (resTarget - resStart) * s;
        for (let c = 0; c < this.channels; c++) {
          const i = n * this.channels + c;
          work[i]! *= g;
          postResPow += work[i]! * work[i]!;
        }
      }
      this.resGainPrev = resTarget;
      this.cumMicPow += frameMicPow;
      this.cumErrPow += postResPow / this.channels;
      this.cumFarPow += frameFarPow;
      frameErrPow = postResPow / this.channels;
    }

    // 3) VAD — energy + zero-crossing rate, with hangover.
    const preAnsRms = this.downmixRms(work, samplesPerCh);
    let zcr = 0;
    if (samplesPerCh > 1) {
      let crossings = 0;
      let prevSign = 0;
      for (let n = 0; n < samplesPerCh; n++) {
        let m = 0;
        for (let c = 0; c < this.channels; c++) m += work[n * this.channels + c]!;
        const sign = m > 0 ? 1 : m < 0 ? -1 : prevSign;
        if (prevSign !== 0 && sign !== prevSign) crossings++;
        if (sign !== 0) prevSign = sign;
      }
      zcr = crossings / samplesPerCh;
    }
    const vadThreshold = Math.max(this.vadRmsThreshold, this.noiseFloorRms * 2.5);
    let rawSpeech = false;
    if (this.vadEnabled) {
      rawSpeech = preAnsRms >= vadThreshold && (zcr <= 0.32 || preAnsRms >= vadThreshold * 4);
    }
    if (rawSpeech) this.hangoverLeft = this.vadHangoverFrames;
    else if (this.hangoverLeft > 0) this.hangoverLeft--;
    const vadActive = this.vadEnabled ? rawSpeech || this.hangoverLeft > 0 : false;
    this.vadActiveNow = vadActive;
    if (rawSpeech) {
      this.speechFrames++;
      const db = linearToDb(preAnsRms);
      this.estimatedSpeechDb =
        this.estimatedSpeechDb === -Infinity ? db : 0.8 * this.estimatedSpeechDb + 0.2 * db;
    } else {
      this.silenceFrames++;
    }

    // 4) ANS — adaptive noise gate / spectral-floor suppressor.
    if (this.ansEnabled) {
      const rms = preAnsRms;
      if (!this.noiseFloorInit) {
        this.noiseFloorRms = rms * 0.25;
        this.noiseFloorInit = true;
      } else if (rms < this.noiseFloorRms) {
        this.noiseFloorRms = 0.7 * this.noiseFloorRms + 0.3 * rms;
      } else if (!rawSpeech) {
        const ratio = rms / Math.max(this.noiseFloorRms, 1e-7);
        if (ratio < 4) this.noiseFloorRms = 0.85 * this.noiseFloorRms + 0.15 * rms;
        else this.noiseFloorRms = 0.999 * this.noiseFloorRms + 0.001 * rms;
      } else {
        this.noiseFloorRms = 0.999 * this.noiseFloorRms + 0.001 * rms;
      }
      this.noiseFloorRms = clamp(this.noiseFloorRms, 1e-7, 0.5);

      const floor = Math.max(this.noiseFloorRms, 1e-7);
      const ratio = rms / floor;
      let target: number;
      if (rms <= 0 || ratio <= 1.2) {
        target = this.ansSuppressionGain;
      } else if (ratio >= 4) {
        target = 1;
      } else {
        const t = clamp(Math.log(ratio / 1.2) / Math.log(4 / 1.2), 0, 1);
        const s = t * t * (3 - 2 * t);
        target = this.ansSuppressionGain * Math.pow(1 / Math.max(this.ansSuppressionGain, 1e-6), s);
      }
      const start = this.ansGainPrev;
      for (let n = 0; n < samplesPerCh; n++) {
        const u = samplesPerCh > 1 ? n / (samplesPerCh - 1) : 1;
        const s = u * u * (3 - 2 * u);
        const g = start + (target - start) * s;
        for (let c = 0; c < this.channels; c++) work[n * this.channels + c]! *= g;
      }
      this.ansGainPrev = target;
    }

    // 5) AGC2 — smooth gain toward target + lookahead peak limiter + soft clip.
    let limiterReductionDb = 0;
    if (this.agcEnabled) {
      const rmsPreAgc = this.downmixRms(work, samplesPerCh);
      const rmsDb = linearToDb(rmsPreAgc);
      let desiredDb = clamp(
        this.targetLevelDbfs - rmsDb,
        -this.agcMaxAttenuationDb,
        this.agcMaxGainDb,
      );
      if (!Number.isFinite(desiredDb)) desiredDb = this.agcMaxGainDb;
      // Hold gain during detected silence so noise is not pumped up between bursts.
      const adapt = !this.vadEnabled || rawSpeech;
      if (adapt) {
        // Ramp at most +8 dB/frame upward (attack) or −16 dB/frame downward
        // (release) so gain changes never zipper/pump audibly.
        const step = clamp(desiredDb - this.agcGainDb, -16, 8);
        this.agcGainDb = clamp(this.agcGainDb + step, -this.agcMaxAttenuationDb, this.agcMaxGainDb);
      }

      // Lookahead limiter: measure post-gain peak over the block first.
      let peak = 0;
      const baseGain = dbToLinear(this.agcGainDb);
      for (let i = 0; i < work.length; i++) {
        const a = Math.abs(work[i]! * baseGain);
        if (a > peak) peak = a;
      }
      let neededDb = 0;
      if (peak > this.limiterCeiling && peak > 0) {
        neededDb = linearToDb(this.limiterCeiling / peak); // negative
        this.limiterHits++;
      }
      if (neededDb < this.limiterGainDb) {
        this.limiterGainDb = neededDb; // instant attack (block-lookahead)
      } else {
        this.limiterGainDb = Math.min(neededDb, this.limiterGainDb + 2); // smooth release
      }
      limiterReductionDb = this.limiterGainDb;
      const totalGain = baseGain * dbToLinear(this.limiterGainDb);
      const knee = this.limiterCeiling * 0.75;
      const head = Math.max(this.limiterCeiling - knee, 1e-9);
      for (let i = 0; i < work.length; i++) {
        let v = work[i]! * totalGain;
        const a = Math.abs(v);
        if (a > knee) {
          // Soft-clip above the knee; output magnitude stays < ceiling.
          const clipped = knee + head * Math.tanh((a - knee) / head);
          v = Math.sign(v) * clipped;
        }
        work[i] = v;
      }
    }

    // 6) DTX — suppress redundant silence; periodic comfort-noise keepalives.
    let sent = true;
    let dtxSuppressed = false;
    let comfort = false;
    let outFrame: Float32Array = work;
    if (this.dtxEnabled && this.vadEnabled && !vadActive) {
      this.silenceStreak++;
      if (this.silenceStreak % this.dtxKeepaliveFrames === 0) {
        outFrame = this.makeComfortNoise(work.length);
        comfort = true;
        this.comfortNoiseFrames++;
      } else {
        outFrame = new Float32Array(work.length);
        sent = false;
        dtxSuppressed = true;
        this.dtxSuppressedFrames++;
      }
    } else {
      this.silenceStreak = 0;
    }

    this.prevVadActive = vadActive;

    const outputRmsDbfs = dtxSuppressed ? -Infinity : linearToDb(this.downmixRms(outFrame, samplesPerCh));
    const erleDb = this.cumErrPow > 0 && this.cumMicPow > 0
      ? 10 * Math.log10(this.cumMicPow / this.cumErrPow)
      : 0;

    return {
      frame: outFrame,
      sent,
      vadActive,
      speech: vadActive,
      isSpeech: vadActive,
      rawSpeech,
      dtxSuppressed,
      comfortNoise: comfort,
      inputRmsDbfs,
      outputRmsDbfs,
      gainDb: this.agcEnabled ? this.agcGainDb + limiterReductionDb : 0,
      limiterGainReductionDb: limiterReductionDb,
      noiseFloorDbfs: linearToDb(this.noiseFloorRms),
      erleDb,
      frameIndex: index,
    };
  }

  getStats(): AudioDspStats {
    const erleDb = this.cumErrPow > 0 && this.cumMicPow > 0
      ? 10 * Math.log10(this.cumMicPow / this.cumErrPow)
      : 0;
    const erlDb = this.cumMicPow > 0 && this.cumFarPow > 0
      ? 10 * Math.log10(this.cumFarPow / this.cumMicPow)
      : 0;
    const noiseDb = linearToDb(this.noiseFloorRms);
    return {
      erlDb,
      erleDb,
      echoPathDelayMs: this.echoPathDelaySamples / (this.sampleRateHz / 1000),
      clockDriftMs: 0,
      renderUnderruns: 0,
      renderOverruns: this.pendingFarEnd ? 0 : 0,
      captureSaturation: this.saturationFrames > 0,
      appliedInputVolume: dbToLinear(this.agcGainDb + this.limiterGainDb),
      recommendedInputVolume: dbToLinear(clamp(this.targetLevelDbfs - (this.estimatedSpeechDb === -Infinity ? this.targetLevelDbfs : this.estimatedSpeechDb), -this.agcMaxAttenuationDb, this.agcMaxGainDb)),
      estimatedSpeechLevelDb: this.estimatedSpeechDb === -Infinity ? -Infinity : this.estimatedSpeechDb,
      estimatedNoiseLevelDb: noiseDb,
      headroomDb: this.limiterCeilingDbfs - (this.estimatedSpeechDb === -Infinity ? this.limiterCeilingDbfs : this.estimatedSpeechDb),
      framesProcessed: this.framesProcessed,
      speechFrames: this.speechFrames,
      silenceFrames: this.silenceFrames,
      dtxSuppressedFrames: this.dtxSuppressedFrames,
      comfortNoiseFrames: this.comfortNoiseFrames,
      limiterHits: this.limiterHits,
      currentGainDb: this.agcGainDb + this.limiterGainDb,
      noiseFloorDbfs: noiseDb,
      vadActive: this.vadActiveNow,
      saturationFrames: this.saturationFrames,
    };
  }

  /** Current ANS noise-floor estimate (linear RMS). */
  getNoiseFloorRms(): number {
    return this.noiseFloorRms;
  }

  /** Current AGC gain including limiter state, dB. */
  getGainDb(): number {
    return this.agcGainDb + this.limiterGainDb;
  }
}

// ===========================================================================
// 2. NetEqJitterController — adaptive jitter buffer (20–40 ms target)
// ===========================================================================

export interface NetEqOptions {
  frameMs?: number;
  frameSamples?: number;
  /** Minimum delay floor, ms. Default 20 (= 1 frame). */
  minDelayMs?: number;
  /** Initial adaptive target, ms. Default 40 (2 frames). */
  targetDelayMs?: number;
  /** Adaptive target ceiling, ms. Default 40 (assignment range 20–40 ms). */
  maxTargetDelayMs?: number;
  /** Queue ceiling in packets. Default 50 (≈1 s at 20 ms). */
  maxPackets?: number;
  /** fast_accelerate shrink on overrun. Default true. */
  fastAccelerate?: boolean;
  /** Flush stale packets after a silence gap longer than this, ms. Default 200. */
  smartFlushOnSilenceMs?: number;
}

export interface NetEqPacket {
  frame: Float32Array;
  seq?: number;
  timestampMs?: number;
  silence?: boolean;
}

export type NetEqPullMode = "normal" | "fast_accelerate" | "expand" | "plc";

export interface NetEqPushResult {
  action: "buffered" | "flushed_oldest" | "dropped_duplicate" | "dropped_late";
  bufferedFrames: number;
  bufferedMs: number;
  targetDelayMs: number;
}

export interface NetEqPullResult {
  frame: Float32Array;
  mode: NetEqPullMode;
  /** True when the frame is PLC concealment (no real packet emitted). */
  concealed: boolean;
  plc: boolean;
  /** Playback-rate multiplier implied by the mode (1.05 accelerate, 0.97 expand, 1 normal). */
  playbackRate: number;
  bufferedFrames: number;
  bufferedMs: number;
  targetDelayMs: number;
  droppedFrames: number;
  seq: number | null;
}

export interface NetEqStats extends JitterStats {
  bufferedFrames: number;
  bufferedMs: number;
  targetFrames: number;
  fastAccelerateEvents: number;
  expandEvents: number;
  plcEvents: number;
  underruns: number;
  overruns: number;
  droppedFrames: number;
  latePackets: number;
  duplicatePackets: number;
  missingPackets: number;
  driftPpm: number;
  playbackRate: number;
}

interface QueuedFrame {
  seq: number | null;
  timestampMs: number | null;
  frame: Float32Array;
}

/**
 * NetEq-style adaptive jitter buffer.
 *
 * Playout clock is `pull()` (one 20 ms frame per call):
 *  - overrun (queue far above target): `fast_accelerate` drops stale
 *    frames back to target before emitting (playbackRate 1.05);
 *  - underrun risk (queue below target): `expand` mode — the queued frame
 *    is emitted at a slowed rate (0.97) to let the buffer refill;
 *  - empty queue: PLC concealment — a decayed repeat of the last played
 *    frame (concealmentEvents++), never a click of raw silence-after-tone.
 * Adaptive target stays inside [minDelayMs, maxTargetDelayMs] = [20, 40] ms
 * by default and tracks the measured inter-arrival jitter.
 */
export class NetEqJitterController {
  readonly frameMs: number;
  readonly frameSamples: number;
  readonly minDelayMs: number;
  readonly maxTargetDelayMs: number;
  readonly maxPackets: number;
  readonly fastAccelerateEnabled: boolean;
  readonly smartFlushOnSilenceMs: number;

  private queue: QueuedFrame[] = [];
  private targetDelayMsNow: number;
  private lastPlayedFrame: Float32Array | null = null;
  private concealStreak = 0;
  private expectedSeq: number | null = null;
  private readonly seenSeqs = new Set<number>();
  private nextAutoSeq = 0;
  private lastTimestampMs: number | null = null;
  private lastArrivalMs: number | null = null;
  private avgJitterMs = 0;
  private jitterInit = false;

  private emittedCount = 0;
  private flushes = 0;
  private concealmentEvents = 0;
  private fastAccelerateEvents = 0;
  private expandEvents = 0;
  private plcEvents = 0;
  private underruns = 0;
  private overruns = 0;
  private droppedFrames = 0;
  private latePackets = 0;
  private duplicatePackets = 0;
  private missingPackets = 0;
  private writtenSamples = 0;
  private playedSamples = 0;
  private driftPpmNow = 0;
  private driftInit = false;
  private playbackRateNow = 1;

  constructor(opts: NetEqOptions = {}) {
    this.frameMs = opts.frameMs ?? 20;
    this.frameSamples = opts.frameSamples ?? V11_AUDIO_FRAME_SAMPLES;
    this.minDelayMs = opts.minDelayMs ?? 20;
    this.targetDelayMsNow = clamp(opts.targetDelayMs ?? 40, this.minDelayMs, opts.maxTargetDelayMs ?? 40);
    this.maxTargetDelayMs = opts.maxTargetDelayMs ?? 40;
    this.maxPackets = Math.max(1, Math.floor(opts.maxPackets ?? 50));
    this.fastAccelerateEnabled = opts.fastAccelerate ?? true;
    this.smartFlushOnSilenceMs = opts.smartFlushOnSilenceMs ?? 200;
  }

  get targetDelayMs(): number {
    return this.targetDelayMsNow;
  }

  get targetFrames(): number {
    return Math.max(1, Math.round(this.targetDelayMsNow / this.frameMs));
  }

  get bufferedFrames(): number {
    return this.queue.length;
  }

  get bufferedMs(): number {
    return this.queue.length * this.frameMs;
  }

  private snapTargetMs(ms: number): number {
    const clamped = clamp(ms, this.minDelayMs, this.maxTargetDelayMs);
    const frames = Math.max(1, Math.round(clamped / this.frameMs));
    return Math.min(this.maxTargetDelayMs, Math.max(this.minDelayMs, frames * this.frameMs));
  }

  /** Re-derive the adaptive target from measured jitter (clamped to 20–40 ms). */
  updateTargetDelayFromJitter(): number {
    const desired = this.snapTargetMs(this.minDelayMs + this.avgJitterMs * 1.5);
    // Move at most one frame per update (hysteresis against jitter spikes).
    const cur = this.targetFrames;
    const want = Math.max(1, Math.round(desired / this.frameMs));
    const next = cur + clamp(want - cur, -1, 1);
    this.targetDelayMsNow = Math.min(
      this.maxTargetDelayMs,
      Math.max(this.minDelayMs, next * this.frameMs),
    );
    return this.targetDelayMsNow;
  }

  /** Push one decoded frame (960 samples). See `pushPacket` for seq/timestamp tracking. */
  push(frame: Float32Array, nowMs?: number): NetEqPushResult {
    return this.pushPacket({ frame }, nowMs);
  }

  pushPacket(packet: NetEqPacket, nowMs?: number): NetEqPushResult {
    const frame = packet.frame;
    if (!frame || frame.length === 0) throw new RangeError("NetEq.push: empty frame");

    // Sequence bookkeeping: duplicates and late (already-played) packets drop.
    let seq = packet.seq ?? null;
    if (seq !== null) {
      if (this.seenSeqs.has(seq)) {
        this.duplicatePackets++;
        return { action: "dropped_duplicate", bufferedFrames: this.queue.length, bufferedMs: this.bufferedMs, targetDelayMs: this.targetDelayMsNow };
      }
      if (this.expectedSeq !== null && seq < this.expectedSeq) {
        this.latePackets++;
        return { action: "dropped_late", bufferedFrames: this.queue.length, bufferedMs: this.bufferedMs, targetDelayMs: this.targetDelayMsNow };
      }
      if (this.expectedSeq !== null && seq > this.expectedSeq) {
        this.missingPackets += seq - this.expectedSeq;
      }
      this.seenSeqs.add(seq);
      if (this.seenSeqs.size > 10000) this.seenSeqs.clear();
      this.expectedSeq = seq + 1;
    } else {
      seq = this.nextAutoSeq++;
      this.expectedSeq = seq + 1;
    }

    // Smart flush: a long timestamp gap means stale pre-gap audio must go.
    if (
      packet.timestampMs !== undefined &&
      this.lastTimestampMs !== null &&
      packet.timestampMs - this.lastTimestampMs > this.smartFlushOnSilenceMs &&
      this.queue.length > 0
    ) {
      this.queue.length = 0;
      this.flushes++;
    }

    // Inter-arrival jitter EMA → adaptive target (timestamps tracked even
    // when arrival times are not supplied, so smart-flush always works).
    if (packet.timestampMs !== undefined) {
      if (nowMs !== undefined && this.lastTimestampMs !== null && this.lastArrivalMs !== null) {
        const expectedInterval = packet.timestampMs - this.lastTimestampMs;
        const actualInterval = nowMs - this.lastArrivalMs;
        const jitter = Math.abs(actualInterval - expectedInterval);
        if (!this.jitterInit) {
          this.avgJitterMs = jitter;
          this.jitterInit = true;
        } else {
          this.avgJitterMs = 0.9 * this.avgJitterMs + 0.1 * jitter;
        }
        if (this.avgJitterMs > 5) this.updateTargetDelayFromJitter();
      }
      this.lastTimestampMs = packet.timestampMs;
      if (nowMs !== undefined) this.lastArrivalMs = nowMs;
    }

    let action: NetEqPushResult["action"] = "buffered";
    if (this.queue.length >= this.maxPackets) {
      this.queue.shift(); // drop oldest — overrun flush
      this.droppedFrames++;
      this.overruns++;
      this.flushes++;
      action = "flushed_oldest";
    }
    this.queue.push({ seq, timestampMs: packet.timestampMs ?? null, frame: new Float32Array(frame) });
    this.writtenSamples += frame.length;
    return { action, bufferedFrames: this.queue.length, bufferedMs: this.bufferedMs, targetDelayMs: this.targetDelayMsNow };
  }

  /**
   * Report clock-domain sample counts for drift estimation: `writtenDelta`
   * samples arrived from the capture clock while `playedDelta` samples were
   * consumed by the playout clock over the same interval. Positive ppm
   * means the playout clock is running fast relative to capture.
   */
  updateDriftEstimate(writtenDelta: number, playedDelta: number): number {
    if (!(writtenDelta > 0) || !(playedDelta >= 0)) {
      throw new RangeError("NetEq.updateDriftEstimate: writtenDelta must be > 0 and playedDelta >= 0");
    }
    this.writtenSamples += writtenDelta;
    this.playedSamples += playedDelta;
    const ppm = ((playedDelta - writtenDelta) / writtenDelta) * 1e6;
    this.driftPpmNow = this.driftInit ? 0.7 * this.driftPpmNow + 0.3 * ppm : ppm;
    this.driftInit = true;
    return this.driftPpmNow;
  }

  /** Set cumulative clock totals directly (played vs written sample counters). */
  reportClockSamples(writtenTotal: number, playedTotal: number): number {
    this.writtenSamples = Math.max(0, Math.floor(writtenTotal));
    this.playedSamples = Math.max(0, Math.floor(playedTotal));
    this.driftPpmNow = this.writtenSamples > 0
      ? ((this.playedSamples - this.writtenSamples) / this.writtenSamples) * 1e6
      : 0;
    this.driftInit = true;
    return this.driftPpmNow;
  }

  private makePlcFrame(): Float32Array {
    const out = new Float32Array(this.frameSamples);
    if (this.lastPlayedFrame) {
      const decay = Math.pow(0.8, Math.min(this.concealStreak, 12));
      const src = this.lastPlayedFrame;
      for (let i = 0; i < out.length; i++) {
        out[i] = (src[i % src.length] ?? 0) * decay;
      }
    }
    return out;
  }

  /** Pull one 20 ms playout frame (fast_accelerate / expand / PLC as needed). */
  pull(): NetEqPullResult {
    this.playedSamples += this.frameSamples;
    const targetFrames = this.targetFrames;

    if (this.queue.length === 0) {
      this.underruns++;
      this.concealmentEvents++;
      this.plcEvents++;
      this.concealStreak++;
      this.playbackRateNow = 1;
      const frame = this.makePlcFrame();
      this.lastPlayedFrame = new Float32Array(frame);
      return {
        frame, mode: "plc", concealed: true, plc: true, playbackRate: 1,
        bufferedFrames: 0, bufferedMs: 0, targetDelayMs: this.targetDelayMsNow,
        droppedFrames: 0, seq: null,
      };
    }

    let mode: NetEqPullMode = "normal";
    let rate = 1;
    let dropped = 0;
    if (this.fastAccelerateEnabled && this.queue.length > targetFrames + 2) {
      dropped = this.queue.length - targetFrames;
      this.queue.splice(0, dropped);
      this.droppedFrames += dropped;
      this.fastAccelerateEvents++;
      this.overruns++;
      mode = "fast_accelerate";
      rate = 1.05;
    } else if (this.queue.length < targetFrames) {
      // Expand: slow playout slightly so the buffer refills toward target.
      this.expandEvents++;
      mode = "expand";
      rate = 0.97;
    }
    this.playbackRateNow = rate;
    this.concealStreak = 0;

    const entry = this.queue.shift()!;
    this.emittedCount++;
    this.lastPlayedFrame = new Float32Array(entry.frame);
    // Normalise playout to exactly frameSamples (pad/truncate defensively).
    let frame = entry.frame;
    if (frame.length !== this.frameSamples) {
      const sized = new Float32Array(this.frameSamples);
      sized.set(frame.subarray(0, this.frameSamples));
      frame = sized;
    }
    return {
      frame, mode, concealed: false, plc: false, playbackRate: rate,
      bufferedFrames: this.queue.length, bufferedMs: this.bufferedMs,
      targetDelayMs: this.targetDelayMsNow, droppedFrames: dropped, seq: entry.seq,
    };
  }

  /** Alias of `pull()` (NetEq GetAudio shape). */
  getAudio(): NetEqPullResult {
    return this.pull();
  }

  stats(): NetEqStats {
    const lossDenom = this.emittedCount + this.missingPackets + this.concealmentEvents;
    return {
      targetDelayMs: this.targetDelayMsNow,
      minimumDelayMs: this.minDelayMs,
      emittedCount: this.emittedCount,
      flushes: this.flushes,
      concealmentEvents: this.concealmentEvents,
      currentPacketLossRate: lossDenom > 0 ? this.missingPackets / lossDenom : 0,
      avgJitterMs: this.avgJitterMs,
      playedSamples: this.playedSamples,
      writtenSamples: this.writtenSamples,
      bufferedFrames: this.queue.length,
      bufferedMs: this.bufferedMs,
      targetFrames: this.targetFrames,
      fastAccelerateEvents: this.fastAccelerateEvents,
      expandEvents: this.expandEvents,
      plcEvents: this.plcEvents,
      underruns: this.underruns,
      overruns: this.overruns,
      droppedFrames: this.droppedFrames,
      latePackets: this.latePackets,
      duplicatePackets: this.duplicatePackets,
      missingPackets: this.missingPackets,
      driftPpm: this.driftPpmNow,
      playbackRate: this.playbackRateNow,
    };
  }

  reset(): void {
    this.queue.length = 0;
    this.lastPlayedFrame = null;
    this.concealStreak = 0;
    this.expectedSeq = null;
    this.seenSeqs.clear();
    this.nextAutoSeq = 0;
    this.lastTimestampMs = null;
    this.lastArrivalMs = null;
    this.avgJitterMs = 0;
    this.jitterInit = false;
    this.emittedCount = 0;
    this.flushes = 0;
    this.concealmentEvents = 0;
    this.fastAccelerateEvents = 0;
    this.expandEvents = 0;
    this.plcEvents = 0;
    this.underruns = 0;
    this.overruns = 0;
    this.droppedFrames = 0;
    this.latePackets = 0;
    this.duplicatePackets = 0;
    this.missingPackets = 0;
    this.writtenSamples = 0;
    this.playedSamples = 0;
    this.driftPpmNow = 0;
    this.driftInit = false;
    this.playbackRateNow = 1;
  }
}

// ===========================================================================
// 3. AudioRoutingManager — host-mute privacy audio, hot-switch, per-app mixer
// ===========================================================================

/**
 * Host-side endpoint backend (WASAPI/ADM adapter in production; a fake in
 * tests). All methods are synchronous and may throw / return false to
 * signal failure — the manager retries device switches (3 attempts) and
 * never lets a backend throw escape `handleDisconnect()`.
 */
export interface AudioBackendRecoveryMetadata {
  nullSinkName: string | null;
  nullSinkModuleIndex: number | null;
}

export interface AudioRecoverySnapshot {
  hostMuteSnapshot: HostMuteSnapshot | null;
  nullSinkName: string | null;
  nullSinkModuleIndex: number | null;
}

export interface AudioRoutingBackend {
  listDevices?: () => AudioDeviceInfo[];
  getDefaultDeviceId?: (flow: AudioFlow, role: AudioEndpointRole) => string | null;
  setDefaultDeviceId?: (flow: AudioFlow, role: AudioEndpointRole, deviceId: string) => boolean;
  /** Endpoint volume/mute; volume is 0..1. */
  setChannelVolume?: (deviceId: string, volume01: number, muted: boolean) => boolean;
  /**
   * Driver-level capture substitution hook: route host render output into
   * the virtual sink (and controller voice into the virtual mic) while
   * `enabled` is true, so physical speakers stay silent.
   */
  setCaptureSubstitution?: (enabled: boolean, virtualRenderId: string, virtualCaptureId: string) => boolean;
  /** Optional read-only recovery metadata (e.g. Linux null-sink name & module index). */
  getRecoverySnapshot?: () => AudioBackendRecoveryMetadata;
}

export type HostMuteState = "off" | "engaging" | "muted" | "restoring" | "error";

export interface HostMuteTransition {
  from: HostMuteState;
  to: HostMuteState;
  atMs: number;
  reason: string;
}

export interface HostMuteSnapshot {
  renderDefaults: Partial<Record<AudioEndpointRole, string | null>>;
  captureDefaults: Partial<Record<AudioEndpointRole, string | null>>;
  physicalRenderId: string | null;
  speakerVolume: number;
  speakerMuted: boolean;
  micVolume: number;
  micMuted: boolean;
}

export interface SwitchResult {
  success: boolean;
  attempts: number;
  flow: AudioFlow;
  role: AudioEndpointRole;
  deviceId: string;
  error: string | null;
}

/** Per-app mixer channel — the per-app surface UU Remote lacks. */
export interface AppAudioChannel {
  appId: string;
  displayName?: string;
  /** 0..1 master gain for this app. */
  volume: number;
  muted: boolean;
  /** Stereo balance −1 (left) .. +1 (right). */
  pan: number;
  /** Optional per-channel gains overriding `volume` for that channel. */
  leftVolume?: number;
  rightVolume?: number;
}


export interface AudioRoutingManagerOptions {
  backend?: AudioRoutingBackend;
  devices?: AudioDeviceInfo[];
  /** Total attempts per device switch (default 3 — "3-retry resilience"). */
  maxSwitchAttempts?: number;
  virtualRenderDeviceId?: string;
  virtualCaptureDeviceId?: string;
  now?: () => number;
  onMessage?: (message: AudioRoutingMessage) => void;
  /** Register a disconnect signal; the callback runs `handleDisconnect()`. */
  onDisconnectRegister?: (handler: () => void) => void;
  opusProfile?: OpusProfileName;
}

export interface RoutingManagerStats {
  hostMuteState: HostMuteState;
  hostMuted: boolean;
  physicalSpeakersMuted: boolean;
  switchAttempts: number;
  switchSuccesses: number;
  switchFailures: number;
  disconnectCleanups: number;
  unsupportedVolumeChanges: number;
  clippedMixerSamples: number;
  lastError: string | null;
  transitions: number;
}

/** Factory for the two YoYoRemote virtual endpoints (tests / agent wiring). */
export function defaultVirtualAudioDevices(): AudioDeviceInfo[] {
  const base = { supports48k16: true, volumeControl: true, minVolume: 0, maxVolume: 255 };
  return [
    {
      ...base, id: "yoyoremote-virtual-speakers", flow: "render",
      friendlyName: "YoYoRemote Virtual Speakers", isVirtual: true,
      isDefaultForRole: { console: false, multimedia: false, communications: false },
    },
    {
      ...base, id: "yoyoremote-virtual-microphone", flow: "capture",
      friendlyName: "YoYoRemote Virtual Microphone Array (Front)", isVirtual: true,
      isDefaultForRole: { console: false, multimedia: false, communications: false },
    },
  ];
}

/**
 * Host audio routing state machine.
 *
 * Host-mute privacy audio ("被控端静音"): while engaged, the system default
 * render endpoint is substituted with the virtual sink (host apps render
 * into it and the agent captures digitally — physical speakers receive
 * nothing), the communications capture default becomes the virtual mic,
 * and the physical speaker endpoint is additionally muted as belt-and-
 * braces. The previous defaults + volumes are snapshotted first and
 * restored on disable — and *unconditionally* re-attempted (never
 * throwing) by `handleDisconnect()`, so a dropped session can never leave
 * the host muted.
 */
export class AudioRoutingManager {
  private readonly backend: AudioRoutingBackend | null;
  private readonly maxSwitchAttempts: number;
  private readonly nowFn: () => number;
  private readonly onMessage: ((m: AudioRoutingMessage) => void) | null;
  private readonly virtualRenderId: string;
  private readonly virtualCaptureId: string;

  private devices = new Map<string, AudioDeviceInfo>();
  private defaults = new Map<string, string | null>();
  private routing: AudioRoutingState;
  private opusProfileName: OpusProfileName;

  private hostMuteStateNow: HostMuteState = "off";
  private snapshot: HostMuteSnapshot | null = null;
  private physicalSpeakersMutedNow = false;
  private readonly transitions: HostMuteTransition[] = [];
  private lastError: string | null = null;

  private switchAttempts = 0;
  private switchSuccesses = 0;
  private switchFailures = 0;
  private disconnectCleanups = 0;
  private unsupportedVolumeChanges = 0;
  private clippedMixerSamples = 0;

  private appChannels = new Map<string, AppAudioChannel>();
  private desktopMasterVolume = 1;
  private desktopMasterMuted = false;

  constructor(opts: AudioRoutingManagerOptions = {}) {
    this.backend = opts.backend ?? null;
    this.maxSwitchAttempts = Math.max(1, Math.floor(opts.maxSwitchAttempts ?? 3));
    this.nowFn = opts.now ?? (() => Date.now());
    this.onMessage = opts.onMessage ?? null;
    this.opusProfileName = opts.opusProfile ?? "voice_chat";

    const initial = opts.devices ?? this.backend?.listDevices?.() ?? [];
    for (const d of initial) this.devices.set(d.id, { ...d, isDefaultForRole: { ...d.isDefaultForRole } });

    this.virtualRenderId =
      opts.virtualRenderDeviceId ??
      initial.find((d) => d.isVirtual && d.flow === "render")?.id ??
      "yoyoremote-virtual-speakers";
    this.virtualCaptureId =
      opts.virtualCaptureDeviceId ??
      initial.find((d) => d.isVirtual && d.flow === "capture")?.id ??
      "yoyoremote-virtual-microphone";

    // Seed default-device bookkeeping from the device list / backend.
    const roles: AudioEndpointRole[] = ["console", "multimedia", "communications"];
    for (const d of initial) {
      for (const role of roles) {
        if (d.isDefaultForRole[role]) this.defaults.set(`${d.flow}:${role}`, d.id);
      }
    }
    for (const flow of ["render", "capture"] as AudioFlow[]) {
      for (const role of roles) {
        const key = `${flow}:${role}`;
        if (!this.defaults.has(key)) {
          const fromBackend = this.backend?.getDefaultDeviceId?.(flow, role);
          this.defaults.set(key, fromBackend ?? null);
        }
      }
    }

    const firstRender = initial.find((d) => d.flow === "render");
    const firstCapture = initial.find((d) => d.flow === "capture");
    this.routing = {
      desktopCaptureDeviceId: this.virtualRenderId,
      micCaptureDeviceId: firstCapture?.id ?? this.virtualCaptureId,
      playoutDeviceId: firstRender?.id ?? this.virtualRenderId,
      playoutToVirtualMic: false,
      speakerVolume: 1,
      speakerMuted: false,
      micVolume: 1,
      micMuted: false,
      stereoPlayout: true,
      stereoRecording: false,
    };

    if (opts.onDisconnectRegister) {
      opts.onDisconnectRegister(() => {
        this.handleDisconnect();
      });
    }
  }

  // -- devices & defaults ------------------------------------------------------

  private defaultKey(flow: AudioFlow, role: AudioEndpointRole): string {
    return `${flow}:${role}`;
  }

  private getDefault(flow: AudioFlow, role: AudioEndpointRole): string | null {
    return this.defaults.get(this.defaultKey(flow, role)) ?? null;
  }

  private setDefaultLocal(flow: AudioFlow, role: AudioEndpointRole, deviceId: string | null): void {
    this.defaults.set(this.defaultKey(flow, role), deviceId);
    for (const d of this.devices.values()) {
      if (d.flow === flow) d.isDefaultForRole[role] = d.id === deviceId;
    }
  }

  registerDevices(devices: AudioDeviceInfo[]): void {
    this.devices.clear();
    for (const d of devices) this.devices.set(d.id, { ...d, isDefaultForRole: { ...d.isDefaultForRole } });
    const roles: AudioEndpointRole[] = ["console", "multimedia", "communications"];
    for (const d of devices) {
      for (const role of roles) {
        if (d.isDefaultForRole[role]) this.defaults.set(`${d.flow}:${role}`, d.id);
      }
    }
    this.emit({ t: "devices", devices: this.listDevices() });
  }

  setDevices(devices: AudioDeviceInfo[]): void {
    this.registerDevices(devices);
  }

  listDevices(): AudioDeviceInfo[] {
    return [...this.devices.values()].map((d) => ({ ...d, isDefaultForRole: { ...d.isDefaultForRole } }));
  }

  getDevice(id: string): AudioDeviceInfo | null {
    const d = this.devices.get(id);
    return d ? { ...d, isDefaultForRole: { ...d.isDefaultForRole } } : null;
  }

  getRoutingState(): AudioRoutingState {
    return { ...this.routing };
  }

  getState(): AudioRoutingState {
    return this.getRoutingState();
  }

  setRouting(partial: Partial<AudioRoutingState>): AudioRoutingState {
    this.routing = { ...this.routing, ...partial };
    this.emit({ t: "set-routing", routing: partial });
    return this.getRoutingState();
  }

  private emit(message: AudioRoutingMessage): void {
    try {
      this.onMessage?.(message);
    } catch {
      // A broken listener must never break routing.
    }
  }

  private attemptStep(fn: () => boolean): { ok: boolean; attempts: number; error: string | null } {
    let error: string | null = null;
    for (let attempt = 1; attempt <= this.maxSwitchAttempts; attempt++) {
      try {
        if (fn()) return { ok: true, attempts: attempt, error: null };
        error = "backend returned false";
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    return { ok: false, attempts: this.maxSwitchAttempts, error };
  }

  /**
   * Switch a default endpoint device with retry resilience: up to
   * `maxSwitchAttempts` (default 3) backend attempts; internal state is
   * updated only on success, and the previous binding survives failure.
   */
  switchDefaultDevice(flow: AudioFlow, role: AudioEndpointRole, deviceId: string): SwitchResult {
    let attempts = 0;
    let error: string | null = null;
    let ok = false;
    for (let i = 1; i <= this.maxSwitchAttempts; i++) {
      attempts = i;
      this.switchAttempts++;
      try {
        const result = this.backend?.setDefaultDeviceId?.(flow, role, deviceId) ?? true;
        if (result) { ok = true; error = null; break; }
        error = "backend returned false";
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    if (ok) {
      this.switchSuccesses++;
      this.setDefaultLocal(flow, role, deviceId);
      if (flow === "render" && (role === "console" || role === "multimedia")) {
        this.routing.desktopCaptureDeviceId = deviceId === this.virtualRenderId
          ? deviceId
          : this.routing.desktopCaptureDeviceId;
      }
      this.emit({ t: "default-changed", flow, role, deviceId });
    } else {
      this.switchFailures++;
      this.lastError = `switchDefaultDevice ${flow}/${role} -> ${deviceId} failed after ${attempts} attempts: ${error}`;
    }
    return { success: ok, attempts, flow, role, deviceId, error };
  }

  /**
   * React to an OS default-device change. While host-mute privacy audio is
   * engaged, a physical device becoming default is reverted to the virtual
   * sink (privacy re-assertion); otherwise the binding follows the new
   * default with retry resilience. No-op when the bound device is unchanged.
   */
  handleDefaultChanged(flow: AudioFlow, role: AudioEndpointRole, deviceId: string): SwitchResult & { action: string } {
    const current = this.getDefault(flow, role);
    if (current === deviceId) {
      return { success: true, attempts: 0, flow, role, deviceId, error: null, action: "skipped_unchanged" };
    }
    if (
      (this.hostMuteStateNow === "muted" || this.hostMuteStateNow === "engaging") &&
      flow === "render" &&
      deviceId !== this.virtualRenderId
    ) {
      const res = this.switchDefaultDevice(flow, role, this.virtualRenderId);
      return { ...res, deviceId, action: res.success ? "reasserted_virtual" : "reassert_failed" };
    }
    const res = this.switchDefaultDevice(flow, role, deviceId);
    return { ...res, action: res.success ? "followed_default" : "follow_failed" };
  }

  onDefaultDeviceChanged(flow: AudioFlow, role: AudioEndpointRole, deviceId: string): SwitchResult & { action: string } {
    return this.handleDefaultChanged(flow, role, deviceId);
  }

  // -- endpoint volume / mute ----------------------------------------------------

  private applyEndpointVolume(deviceId: string | null, volume01: number, muted: boolean): boolean {
    if (!deviceId) return true;
    const device = this.devices.get(deviceId);
    if (device && !device.volumeControl) {
      this.unsupportedVolumeChanges++;
      return false;
    }
    if (!this.backend?.setChannelVolume) return true; // local-only mode
    try {
      return this.backend.setChannelVolume(deviceId, clamp(volume01, 0, 1), muted);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  setSpeakerVolume(volume01: number, muted?: boolean): boolean {
    this.routing.speakerVolume = clamp(volume01, 0, 1);
    if (muted !== undefined) this.routing.speakerMuted = muted;
    const ok = this.applyEndpointVolume(this.routing.playoutDeviceId, this.routing.speakerVolume, this.routing.speakerMuted);
    this.emit({ t: "set-volume", kind: "speaker", muted: this.routing.speakerMuted, volume: this.routing.speakerVolume });
    return ok;
  }

  setSpeakerMuted(muted: boolean): boolean {
    this.routing.speakerMuted = Boolean(muted);
    const ok = this.applyEndpointVolume(this.routing.playoutDeviceId, this.routing.speakerVolume, this.routing.speakerMuted);
    this.emit({ t: "set-volume", kind: "speaker", muted: this.routing.speakerMuted, volume: this.routing.speakerVolume });
    return ok;
  }

  setMicVolume(volume01: number, muted?: boolean): boolean {
    this.routing.micVolume = clamp(volume01, 0, 1);
    if (muted !== undefined) this.routing.micMuted = muted;
    const ok = this.applyEndpointVolume(this.routing.micCaptureDeviceId, this.routing.micVolume, this.routing.micMuted);
    this.emit({ t: "set-volume", kind: "mic", muted: this.routing.micMuted, volume: this.routing.micVolume });
    return ok;
  }

  setMicMuted(muted: boolean): boolean {
    this.routing.micMuted = Boolean(muted);
    const ok = this.applyEndpointVolume(this.routing.micCaptureDeviceId, this.routing.micVolume, this.routing.micMuted);
    this.emit({ t: "set-volume", kind: "mic", muted: this.routing.micMuted, volume: this.routing.micVolume });
    return ok;
  }

  // -- host-mute privacy audio ("被控端静音") --------------------------------------

  private transition(to: HostMuteState, reason: string): void {
    const from = this.hostMuteStateNow;
    this.hostMuteStateNow = to;
    this.transitions.push({ from, to, atMs: this.nowFn(), reason });
  }

  getHostMuteState(): HostMuteState {
    return this.hostMuteStateNow;
  }

  isHostMuted(): boolean {
    return this.hostMuteStateNow === "muted" || this.hostMuteStateNow === "engaging";
  }

  getTransitionLog(): HostMuteTransition[] {
    return this.transitions.map((t) => ({ ...t }));
  }

  getHostMuteSnapshot(): HostMuteSnapshot | null {
    return this.snapshot ? { ...this.snapshot, renderDefaults: { ...this.snapshot.renderDefaults }, captureDefaults: { ...this.snapshot.captureDefaults } } : null;
  }

  /**
   * Read-only recovery snapshot combining the active `HostMuteSnapshot` with
   * any backend-specific recovery metadata (such as Linux `nullSinkName` and
   * `nullSinkModuleIndex`). Returns `null` when no host-mute snapshot or
   * loaded null-sink module is active.
   */
  getRecoverySnapshot(): AudioRecoverySnapshot | null {
    const hostMuteSnapshot = this.getHostMuteSnapshot();
    const backendMeta = this.backend?.getRecoverySnapshot?.();
    const nullSinkName = backendMeta?.nullSinkName ?? null;
    const nullSinkModuleIndex = backendMeta?.nullSinkModuleIndex ?? null;
    if (!hostMuteSnapshot && nullSinkModuleIndex === null) {
      return null;
    }
    return {
      hostMuteSnapshot,
      nullSinkName,
      nullSinkModuleIndex,
    };
  }

  /**
   * Engage host-mute privacy audio: snapshot current defaults/volumes,
   * substitute the virtual sink as render default + virtual mic as
   * communications capture default, and mute the physical speaker.
   * Idempotent while already muted. On failure the snapshot is retained
   * in `error` state so `handleDisconnect()` can still guarantee cleanup.
   */
  enableHostMute(reason = "session-start"): HostMuteState {
    if (this.hostMuteStateNow === "muted") return this.hostMuteStateNow;
    this.transition("engaging", reason);

    const renderDefaults: HostMuteSnapshot["renderDefaults"] = {};
    const captureDefaults: HostMuteSnapshot["captureDefaults"] = {};
    for (const role of ["console", "multimedia", "communications"] as AudioEndpointRole[]) {
      renderDefaults[role] = this.getDefault("render", role);
      captureDefaults[role] = this.getDefault("capture", role);
    }
    const physicalRenderId =
      renderDefaults.console && renderDefaults.console !== this.virtualRenderId
        ? renderDefaults.console
        : renderDefaults.multimedia && renderDefaults.multimedia !== this.virtualRenderId
          ? renderDefaults.multimedia
          : this.routing.playoutDeviceId !== this.virtualRenderId
            ? this.routing.playoutDeviceId
            : null;
    this.snapshot = {
      renderDefaults,
      captureDefaults,
      physicalRenderId,
      speakerVolume: this.routing.speakerVolume,
      speakerMuted: this.routing.speakerMuted,
      micVolume: this.routing.micVolume,
      micMuted: this.routing.micMuted,
    };

    const failures: string[] = [];
    const step = (label: string, fn: () => boolean) => {
      const r = this.attemptStep(fn);
      this.switchAttempts += r.attempts;
      if (!r.ok) failures.push(`${label}: ${r.error}`);
      return r.ok;
    };

    if (this.backend?.setCaptureSubstitution) {
      step("capture-substitution", () =>
        this.backend!.setCaptureSubstitution!(true, this.virtualRenderId, this.virtualCaptureId));
    }
    step("render-console-default", () => this.switchDefaultDevice("render", "console", this.virtualRenderId).success);
    step("render-multimedia-default", () => this.switchDefaultDevice("render", "multimedia", this.virtualRenderId).success);
    step("capture-communications-default", () => this.switchDefaultDevice("capture", "communications", this.virtualCaptureId).success);
    if (physicalRenderId && physicalRenderId !== this.virtualRenderId) {
      const ok = step("physical-speaker-mute", () =>
        this.applyEndpointVolume(physicalRenderId, this.routing.speakerVolume, true));
      if (ok) this.physicalSpeakersMutedNow = true;
    }

    this.routing.desktopCaptureDeviceId = this.virtualRenderId;
    this.routing.playoutToVirtualMic = true;

    if (failures.length > 0) {
      this.lastError = `enableHostMute failed (${failures.join("; ")})`;
      this.transition("error", reason);
      throw new Error(this.lastError);
    }
    this.transition("muted", reason);
    return this.hostMuteStateNow;
  }

  private restoreFromSnapshot(): string[] {
    const errors: string[] = [];
    const snap = this.snapshot;
    if (!snap) return errors;
    const step = (label: string, fn: () => boolean) => {
      const r = this.attemptStep(fn);
      if (!r.ok) errors.push(`${label}: ${r.error}`);
    };
    if (this.backend?.setCaptureSubstitution) {
      step("capture-substitution-off", () =>
        this.backend!.setCaptureSubstitution!(false, this.virtualRenderId, this.virtualCaptureId));
    }
    for (const role of ["console", "multimedia"] as AudioEndpointRole[]) {
      const target = snap.renderDefaults[role];
      if (target) step(`render-${role}-restore`, () => this.switchDefaultDevice("render", role, target).success);
    }
    const capTarget = snap.captureDefaults.communications;
    if (capTarget) {
      step("capture-communications-restore", () => this.switchDefaultDevice("capture", "communications", capTarget).success);
    }
    // Unconditional piece: physical speaker unmute + volume restore.
    if (snap.physicalRenderId) {
      const ok = this.applyEndpointVolume(snap.physicalRenderId, snap.speakerVolume, false);
      if (!ok) errors.push("physical-speaker-unmute: backend refused/failed");
      else this.physicalSpeakersMutedNow = false;
      this.routing.speakerVolume = snap.speakerVolume;
      this.routing.speakerMuted = false;
    }
    this.routing.micVolume = snap.micVolume;
    this.routing.micMuted = snap.micMuted;
    this.routing.playoutToVirtualMic = false;
    if (snap.physicalRenderId) this.routing.playoutDeviceId = snap.physicalRenderId;
    return errors;
  }

  /**
   * Disengage host-mute privacy audio, restoring snapshotted defaults and
   * unmuting the physical speaker. Throws (retaining the snapshot for a
   * later retry/disconnect cleanup) if any restore step ultimately fails.
   */
  disableHostMute(reason = "session-end"): HostMuteState {
    if (this.hostMuteStateNow === "off" && !this.snapshot) return this.hostMuteStateNow;
    this.transition("restoring", reason);
    const errors = this.restoreFromSnapshot();
    if (errors.length > 0) {
      this.lastError = `disableHostMute incomplete (${errors.join("; ")})`;
      this.transition("error", reason);
      throw new Error(this.lastError);
    }
    this.snapshot = null;
    this.transition("off", reason);
    return this.hostMuteStateNow;
  }

  restoreHostMute(reason = "session-end"): HostMuteState {
    return this.disableHostMute(reason);
  }

  setHostMuted(muted: boolean): HostMuteState {
    return muted ? this.enableHostMute("setHostMuted") : this.disableHostMute("setHostMuted");
  }

  /**
   * Guaranteed unmute-on-disconnect: ALWAYS attempts to restore defaults,
   * drop capture substitution and unmute the physical speaker when a
   * host-mute snapshot exists — and never throws, whatever the backend
   * does. Idempotent; safe to call from transport-close handlers.
   */
  handleDisconnect(): { restored: boolean; errors: string[] } {
    this.disconnectCleanups++;
    if (!this.snapshot && this.hostMuteStateNow === "off") {
      return { restored: true, errors: [] };
    }
    const errors: string[] = [];
    try {
      errors.push(...this.restoreFromSnapshot());
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    // Last-ditch unconditional unmute attempt, straight at the backend.
    const physicalId = this.snapshot?.physicalRenderId ?? null;
    if (physicalId && this.backend?.setChannelVolume) {
      try {
        const ok = this.backend.setChannelVolume(physicalId, this.snapshot?.speakerVolume ?? 1, false);
        if (ok) {
          this.physicalSpeakersMutedNow = false;
        } else if (errors.length === 0) {
          errors.push("force-unmute: backend returned false");
        }
      } catch (err) {
        errors.push(`force-unmute: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.snapshot = null;
    this.physicalSpeakersMutedNow = false;
    this.transition("off", "disconnect");
    return { restored: errors.length === 0, errors };
  }

  onDisconnect(): { restored: boolean; errors: string[] } {
    return this.handleDisconnect();
  }

  teardown(): { restored: boolean; errors: string[] } {
    return this.handleDisconnect();
  }

  // -- per-app / per-channel mixer (surpasses UU Remote) --------------------------

  upsertAppChannel(appId: string, init: Partial<Omit<AppAudioChannel, "appId">> = {}): AppAudioChannel {
    const existing = this.appChannels.get(appId);
    const channel: AppAudioChannel = {
      appId,
      displayName: init.displayName ?? existing?.displayName,
      volume: clamp(init.volume ?? existing?.volume ?? 1, 0, 1),
      muted: init.muted ?? existing?.muted ?? false,
      pan: clamp(init.pan ?? existing?.pan ?? 0, -1, 1),
      leftVolume: init.leftVolume !== undefined ? clamp(init.leftVolume, 0, 1) : existing?.leftVolume,
      rightVolume: init.rightVolume !== undefined ? clamp(init.rightVolume, 0, 1) : existing?.rightVolume,
    };
    this.appChannels.set(appId, channel);
    return { ...channel };
  }

  addAppChannel(appId: string, init: Partial<Omit<AppAudioChannel, "appId">> = {}): AppAudioChannel {
    return this.upsertAppChannel(appId, init);
  }

  getAppChannel(appId: string): AppAudioChannel | null {
    const c = this.appChannels.get(appId);
    return c ? { ...c } : null;
  }

  listAppChannels(): AppAudioChannel[] {
    return [...this.appChannels.values()].map((c) => ({ ...c }));
  }

  removeAppChannel(appId: string): boolean {
    return this.appChannels.delete(appId);
  }

  setAppVolume(appId: string, volume01: number): AppAudioChannel {
    const c = this.upsertAppChannel(appId);
    c.volume = clamp(volume01, 0, 1);
    this.appChannels.set(appId, c);
    return { ...c };
  }

  setAppMuted(appId: string, muted: boolean): AppAudioChannel {
    const c = this.upsertAppChannel(appId);
    c.muted = Boolean(muted);
    this.appChannels.set(appId, c);
    return { ...c };
  }

  /** Per-channel gain override: `channel` is "left" | "right" for stereo app audio. */
  setAppChannelVolume(appId: string, channel: "left" | "right", volume01: number): AppAudioChannel {
    const c = this.upsertAppChannel(appId);
    if (channel === "left") c.leftVolume = clamp(volume01, 0, 1);
    else c.rightVolume = clamp(volume01, 0, 1);
    this.appChannels.set(appId, c);
    return { ...c };
  }

  setAppPan(appId: string, pan: number): AppAudioChannel {
    const c = this.upsertAppChannel(appId);
    c.pan = clamp(pan, -1, 1);
    this.appChannels.set(appId, c);
    return { ...c };
  }

  /** Desktop master gain feeding the mixer (distinct from endpoint speaker volume). */
  setDesktopMasterVolume(volume01: number, muted?: boolean): void {
    this.desktopMasterVolume = clamp(volume01, 0, 1);
    if (muted !== undefined) this.desktopMasterMuted = Boolean(muted);
  }

  setDesktopMasterMuted(muted: boolean): void {
    this.desktopMasterMuted = Boolean(muted);
  }

  getDesktopMaster(): { volume: number; muted: boolean } {
    return { volume: this.desktopMasterVolume, muted: this.desktopMasterMuted };
  }

  private appChannelGains(appId: string): { left: number; right: number } {
    const c = this.appChannels.get(appId);
    const master = this.desktopMasterMuted ? 0 : this.desktopMasterVolume;
    if (!c) return { left: master, right: master }; // unregistered apps pass at unity × master
    if (c.muted) return { left: 0, right: 0 };
    const leftBase = c.leftVolume ?? c.volume;
    const rightBase = c.rightVolume ?? c.volume;
    const panLeft = c.pan <= 0 ? 1 : 1 - c.pan;
    const panRight = c.pan >= 0 ? 1 : 1 + c.pan;
    return {
      left: master * leftBase * panLeft,
      right: master * rightBase * panRight,
    };
  }

  /** Scale one app's frame through the mixer (master × app × pan/channel). Returns a new frame. */
  applyAppGain(frame: Float32Array, appId: string, channels = 1): Float32Array {
    const gains = this.appChannelGains(appId);
    const out = new Float32Array(frame.length);
    if (channels <= 1) {
      for (let i = 0; i < frame.length; i++) out[i] = frame[i]! * gains.left;
      return out;
    }
    for (let n = 0; n < frame.length; n += channels) {
      out[n] = frame[n]! * gains.left;
      if (n + 1 < frame.length) out[n + 1] = frame[n + 1]! * gains.right;
      for (let c = 2; c < channels; c++) out[n + c] = frame[n + c]! * gains.left;
    }
    return out;
  }

  /**
   * Mix per-app frames into the desktop master bus. Unknown apps pass at
   * unity (× desktop master); registered muted apps contribute silence.
   * Sums exceeding ±1 are hard-clamped and counted in `clippedMixerSamples`.
   */
  mixFrames(
    inputs: ReadonlyMap<string, Float32Array> | Record<string, Float32Array>,
    channels = 1,
  ): Float32Array {
    const entries: Array<[string, Float32Array]> =
      inputs instanceof Map ? [...inputs.entries()] : Object.entries(inputs);
    let length = 0;
    for (const [, f] of entries) length = Math.max(length, f.length);
    if (length === 0) return new Float32Array(0);
    const out = new Float32Array(length);
    for (const [appId, frame] of entries) {
      const gains = this.appChannelGains(appId);
      if (channels <= 1) {
        for (let i = 0; i < frame.length; i++) out[i]! += frame[i]! * gains.left;
      } else {
        for (let n = 0; n < frame.length; n += channels) {
          out[n]! += frame[n]! * gains.left;
          if (n + 1 < frame.length) out[n + 1]! += frame[n + 1]! * gains.right;
          for (let c = 2; c < channels; c++) {
            if (n + c < frame.length) out[n + c]! += frame[n + c]! * gains.left;
          }
        }
      }
    }
    for (let i = 0; i < out.length; i++) {
      if (out[i]! > 1) { out[i] = 1; this.clippedMixerSamples++; }
      else if (out[i]! < -1) { out[i] = -1; this.clippedMixerSamples++; }
    }
    return out;
  }

  // -- Opus profiles ---------------------------------------------------------------

  setOpusProfile(name: OpusProfileName): OpusPreset {
    const preset = getOpusPreset(name); // validates
    this.opusProfileName = name;
    this.emit({ t: "opus-config", opus: preset });
    return preset;
  }

  getOpusProfile(): OpusPreset {
    return getOpusPreset(this.opusProfileName);
  }

  getOpusProfileName(): OpusProfileName {
    return this.opusProfileName;
  }

  // -- stats & signalling ------------------------------------------------------------

  buildStatsMessage(apm: ApmStats, jitter: JitterStats): AudioRoutingMessage {
    return { t: "stats", apm, jitter };
  }

  buildApmConfigMessage() {
    return { t: "apm-config" as const, apm: V11_AUDIO.apm };
  }

  getStats(): RoutingManagerStats {
    return {
      hostMuteState: this.hostMuteStateNow,
      hostMuted: this.isHostMuted(),
      physicalSpeakersMuted: this.physicalSpeakersMutedNow,
      switchAttempts: this.switchAttempts,
      switchSuccesses: this.switchSuccesses,
      switchFailures: this.switchFailures,
      disconnectCleanups: this.disconnectCleanups,
      unsupportedVolumeChanges: this.unsupportedVolumeChanges,
      clippedMixerSamples: this.clippedMixerSamples,
      lastError: this.lastError,
      transitions: this.transitions.length,
    };
  }
}
