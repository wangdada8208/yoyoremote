/**
 * YoYoRemote v12 — Live audio capture source (PulseAudio/PipeWire loopback
 * → DSP → native libopus → YRM1 `AUDIO_OPUS (5)` wire frames).
 *
 * `LiveAudioCaptureSource` produces a continuous stream of 48 kHz stereo
 * 20 ms PCM frames (960 samples/channel, 3,840 bytes) from, in order:
 *
 *   1. `parec` (PulseAudio/PipeWire `parecrd` recorder) — real Linux
 *      loopback capture of the default sink's monitor source.
 *   2. `ffmpeg -f pulse` — the same PulseAudio/PipeWire input through
 *      ffmpeg's pulse demuxer.
 *   3. **Host-Mute Privacy Audio** — loads a virtual `module-null-sink`
 *      (`pactl load-module module-null-sink sink_name=…`), makes it the
 *      default sink so host applications play into a sink nobody can
 *      hear, captures its `.monitor` source, and **guarantees teardown**:
 *      `pactl unload-module <index>` (plus restoring the previous default
 *      sink) runs on `stop()`/`close()` even when capture startup fails
 *      halfway. This is the "被控端静音" (host-muted) privacy path from
 *      the v11 routing design, realised against a real PulseAudio daemon.
 *   4. Deterministic synthetic tone / silence fallback — when no audio
 *      daemon is reachable (headless containers, CI), capture degrades
 *      cleanly to a phase-continuous synthetic signal instead of failing,
 *      so the rest of the pipeline (DSP → Opus → wire) stays fully
 *      exercised end-to-end with real codecs.
 *
 * Every captured frame is piped through `AudioDspPipeline`
 * (`v11-audio-dsp-routing.ts`) and then `RealBidirectionalAudioEngine`
 * (`v10-real-audio.ts`, native `libopus` when available, ffmpeg-libopus
 * otherwise), emitting ready-to-send YRM1 `AUDIO_OPUS (5)` binary frames.
 *
 * Default DSP configuration follows the v11 guidance that *desktop/system*
 * audio bypasses the mic-path APM (that pipeline is for the microphone):
 * the loopback path runs the 80 Hz HPF only, with AEC/ANS/AGC/VAD/DTX
 * disabled so every captured frame is encoded exactly once. Callers can
 * pass `dspOptions` (e.g. `desktop_music` vs full mic APM) or a pre-built
 * pipeline to change that — DTX-suppressed frames then count as skipped
 * instead of being emitted.
 *
 * All `pactl` invocations go through an injectable `commandRunner` and all
 * capture processes through an injectable `spawnProcess`, which is how the
 * null-sink load/unload guarantee is unit-tested without a live daemon.
 */

import { spawn, spawnSync } from "node:child_process";
import type { Readable } from "node:stream";
import {
  AudioDspPipeline,
  type AudioDspPipelineOptions,
  type DspFrameResult,
} from "./v11-audio-dsp-routing.ts";
import {
  RealBidirectionalAudioEngine,
  computeRmsEnergy,
  pcmBytesToInt16,
  type EncodedOutboundFrame,
  type RealOpusBackend,
} from "./v10-real-audio.ts";
import {
  NativeWin32AudioLoopback,
  isWin32AudioLoopbackAvailable,
} from "../../native-core/win32.ts";
import {
  NativeMacOsAudioCapture,
  isMacOsAudioCaptureAvailable,
  probeMacOsCapabilities,
  type NativeMacOsCapabilities,
} from "../../native-core/macos.ts";

// ===========================================================================
// Constants & types
// ===========================================================================

export const V12_AUDIO_SAMPLE_RATE = 48000;
export const V12_AUDIO_CHANNELS = 2;
/** Samples per channel in one 20 ms frame at 48 kHz. */
export const V12_AUDIO_FRAME_SAMPLES = 960;
/** Raw s16le bytes of one 20 ms stereo frame: 960 × 2ch × 2B = 3,840. */
export const V12_AUDIO_FRAME_BYTES = V12_AUDIO_FRAME_SAMPLES * V12_AUDIO_CHANNELS * 2;

export type LiveCaptureBackend =
  | "wasapi-loopback"
  | "macos-sck"
  | "parec"
  | "ffmpeg-pulse"
  | "null-sink"
  | "synthetic-tone"
  | "synthetic-silence";

export type LiveCaptureMode =
  | "auto"
  | "wasapi-loopback"
  | "macos-sck"
  | "parec"
  | "ffmpeg-pulse"
  | "null-sink"
  | "synthetic";

/** Structural interface for native in-process audio capture handles (WASAPI / ScreenCaptureKit). */
export interface NativeAudioCaptureHandle {
  readonly sampleRate?: number;
  readonly channels?: number;
  readonly frameSamples?: number;
  readonly frameBytes?: number;
  readAudioFrame(): Buffer | null;
  close(): boolean | void;
}

export interface CommandRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Injectable synchronous command runner (defaults to `spawnSync`). */
export type CommandRunner = (
  file: string,
  args: string[],
  opts?: { timeoutMs?: number },
) => CommandRunResult;

/** Minimal structural type for a capture child process (`parec`/`ffmpeg`). */
export interface CaptureProcess {
  stdout: Readable | null;
  kill: (signal?: string) => boolean;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
}

export type SpawnCaptureProcess = (command: string, args: string[]) => CaptureProcess;

export interface LiveAudioCaptureOptions {
  /** Capture strategy. Default `"auto"` (probe → real daemon → synthetic). */
  mode?: LiveCaptureMode;
  /** Real `parec` device (PulseAudio source name). Default: `<default-sink>.monitor`. */
  device?: string;
  /** PulseAudio sink device for `ffmpeg -f pulse`. */
  pulseDevice?: string;
  /**
   * Host-Mute Privacy Audio: load a virtual null-sink, route the default
   * sink into it, capture its monitor, and unload it on stop. Implies
   * `mode: "null-sink"` unless an explicit mode is given.
   */
  hostMutePrivacy?: boolean;
  /** Null-sink name (PulseAudio sink/source stem). Default `"yoyoremote-privacy"`. */
  sinkName?: string;
  /** Synthetic fallback signal. Defaults to `"silence"` in auto/native modes and `"tone"` in explicit `"synthetic"` mode. */
  toneKind?: "tone" | "silence";
  /** Synthetic tone frequency, Hz. Default 440. */
  frequencyHz?: number;
  /** Synthetic tone amplitude, 0..1 full scale. Default 0.5. */
  amplitude?: number;
  sampleRate?: number;
  channels?: number;
  roomId?: string;
  bitrateKbps?: number;
  /** Force an Opus backend on the internally-created engine. */
  backend?: RealOpusBackend;
  ffmpegPath?: string;
  /** Pre-built DSP pipeline (takes precedence over `dspOptions`/`disableDsp`). */
  pipeline?: AudioDspPipeline;
  /** DSP stage options. Merged over the loopback defaults (HPF only). */
  dspOptions?: AudioDspPipelineOptions;
  /** Pass captured PCM straight to the encoder (no DSP stage). */
  disableDsp?: boolean;
  /** Pre-built bidirectional audio engine (caller keeps ownership of it). */
  engine?: RealBidirectionalAudioEngine;
  /** Base timestamp (ms) for emitted wire frames. Default 0. */
  timestampMsBase?: number;
  /** Max wait for one real-backend frame before `readNextPcmFrame` gives up. */
  readTimeoutMs?: number;
  /** Poll interval (ms) when a native ring buffer has no full 20 ms frame yet. Default 5. */
  nativePollIntervalMs?: number;
  /** Override host platform for probing/testing (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Injectable Win32 WASAPI loopback opener (defaults to `new NativeWin32AudioLoopback()`). */
  openWin32Loopback?: () => NativeAudioCaptureHandle;
  /** Injectable Win32 WASAPI loopback availability check. */
  isWin32LoopbackAvailable?: () => boolean;
  /** Injectable macOS ScreenCaptureKit audio opener (defaults to `new NativeMacOsAudioCapture()`). */
  openMacOsAudio?: () => NativeAudioCaptureHandle;
  /** Injectable macOS ScreenCaptureKit audio availability check. */
  isMacOsAudioAvailable?: () => boolean;
  /** Injectable macOS capabilities probe (for Screen Recording permission state). */
  probeMacOsCapabilities?: () => Pick<
    NativeMacOsCapabilities,
    "screenCaptureGranted" | "screenCaptureKitAvailable" | "screenRecordingPermission"
  >;
  parecPath?: string;
  pactlPath?: string;
  commandRunner?: CommandRunner;
  spawnProcess?: SpawnCaptureProcess;
}

export interface CapturedAudioFrame {
  /** Ready-to-send YRM1 `AUDIO_OPUS (5)` binary frame. */
  wire: Buffer;
  /** The real Opus packet inside the wire frame payload. */
  opusPacket: Buffer;
  /** PCM handed to the encoder (post-DSP, post-DSP gain staging), s16le. */
  pcm: Buffer;
  seq: number;
  timestampMs: number;
  /** Capture index (0-based, counts every captured frame incl. DTX-skipped). */
  frameIndex: number;
  backend: LiveCaptureBackend;
  /** RMS energy of `pcm`, normalized 0..1. */
  rmsEnergy: number;
  /** Full DSP stage result, or null when DSP is disabled. */
  dsp: DspFrameResult | null;
}

export interface LiveAudioCaptureStats {
  backend: LiveCaptureBackend;
  framesCaptured: number;
  framesProcessed: number;
  framesEmitted: number;
  dtxSkipped: number;
  bytesCaptured: number;
  fallbackReason: string | null;
  nullSinkModuleIndex: number | null;
  nullSinkName: string | null;
  lastError: string | null;
  started: boolean;
  closed: boolean;
}

export interface LiveAudioBackendProbe {
  platform: NodeJS.Platform;
  win32LoopbackAvailable: boolean;
  macOsAudioAvailable: boolean;
  macOsScreenCaptureGranted: boolean;
  parecAvailable: boolean;
  ffmpegAvailable: boolean;
  pactlAvailable: boolean;
  pulseDaemonReachable: boolean;
  defaultSink: string | null;
  defaultSource: string | null;
  checkedAtMs: number;
}

// ===========================================================================
// Small helpers / pure command builders (exported for tests & diagnostics)
// ===========================================================================

function defaultCommandRunner(
  file: string,
  args: string[],
  opts?: { timeoutMs?: number },
): CommandRunResult {
  try {
    const r = spawnSync(file, args, {
      encoding: "utf8",
      timeout: opts?.timeoutMs ?? 5000,
      maxBuffer: 1024 * 1024,
    });
    return {
      status: r.status,
      stdout: typeof r.stdout === "string" ? r.stdout : "",
      stderr: typeof r.stderr === "string" ? r.stderr : "",
    };
  } catch (err) {
    return { status: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}

function defaultSpawnProcess(command: string, args: string[]): CaptureProcess {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  child.stderr?.on("data", () => undefined); // drain so the child never blocks on a full pipe
  return child as unknown as CaptureProcess;
}

export function int16PcmToFloat32(pcm: Buffer | Uint8Array): Float32Array {
  const samples = pcmBytesToInt16(pcm);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = samples[i]! / 32768;
  return out;
}

export function float32ToInt16Pcm(frame: Float32Array): Buffer {
  const out = Buffer.alloc(frame.length * 2);
  for (let i = 0; i < frame.length; i++) {
    const v = Number.isFinite(frame[i]!) ? Math.max(-1, Math.min(1, frame[i]!)) : 0;
    let s = Math.round(v * 32767);
    if (s > 32767) s = 32767;
    if (s < -32768) s = -32768;
    out.writeInt16LE(s, i * 2);
  }
  return out;
}

/** One deterministic phase-continuous synthetic tone frame (s16le stereo). */
export function syntheticToneFrame(
  startSample: number,
  opts: { frequencyHz?: number; amplitude?: number; samplesPerChannel?: number; channels?: number } = {},
): Buffer {
  const freq = opts.frequencyHz ?? 440;
  const amp = Math.max(0, Math.min(1, opts.amplitude ?? 0.5)) * 32767;
  const samples = opts.samplesPerChannel ?? V12_AUDIO_FRAME_SAMPLES;
  const channels = opts.channels ?? V12_AUDIO_CHANNELS;
  const out = Buffer.alloc(samples * channels * 2);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(amp * Math.sin((2 * Math.PI * freq * (startSample + i)) / V12_AUDIO_SAMPLE_RATE));
    for (let c = 0; c < channels; c++) out.writeInt16LE(v, (i * channels + c) * 2);
  }
  return out;
}

export function syntheticSilenceFrame(
  samplesPerChannel = V12_AUDIO_FRAME_SAMPLES,
  channels = V12_AUDIO_CHANNELS,
): Buffer {
  return Buffer.alloc(samplesPerChannel * channels * 2);
}

/** `parec` argv for raw s16le loopback capture (pure; testable without a daemon). */
export function buildParecArgs(opts: { device?: string; sampleRate?: number; channels?: number } = {}): string[] {
  const args = [
    "--raw",
    "--format=s16le",
    `--rate=${opts.sampleRate ?? V12_AUDIO_SAMPLE_RATE}`,
    `--channels=${opts.channels ?? V12_AUDIO_CHANNELS}`,
    "--latency-msec=20",
  ];
  if (opts.device) args.push(`--device=${opts.device}`);
  return args;
}

/** `ffmpeg -f pulse` argv producing raw s16le on stdout (pure; testable). */
export function buildFfmpegPulseArgs(
  opts: { device?: string; sampleRate?: number; channels?: number } = {},
): string[] {
  return [
    "-v", "error",
    "-f", "pulse",
    "-i", opts.device ?? "default",
    "-f", "s16le",
    "-ac", String(opts.channels ?? V12_AUDIO_CHANNELS),
    "-ar", String(opts.sampleRate ?? V12_AUDIO_SAMPLE_RATE),
    "pipe:1",
  ];
}

/** `pactl load-module module-null-sink …` argv for Host-Mute Privacy Audio. */
export function buildNullSinkLoadArgs(sinkName = "yoyoremote-privacy"): string[] {
  return [
    "load-module",
    "module-null-sink",
    `sink_name=${sinkName}`,
    "sink_properties=device.description=YoYoRemote Privacy Audio",
  ];
}

/**
 * Probe which real capture backends this host can serve: are `parec` /
 * `ffmpeg` / `pactl` runnable and is a PulseAudio/PipeWire daemon actually
 * answering `pactl info`? Never throws; every field is a plain boolean/null.
 */
export function probeLiveAudioBackends(
  opts: {
    platform?: NodeJS.Platform;
    isWin32LoopbackAvailable?: () => boolean;
    isMacOsAudioAvailable?: () => boolean;
    probeMacOsCapabilities?: () => Pick<
      NativeMacOsCapabilities,
      "screenCaptureGranted" | "screenCaptureKitAvailable" | "screenRecordingPermission"
    >;
    parecPath?: string;
    ffmpegPath?: string;
    pactlPath?: string;
    commandRunner?: CommandRunner;
    timeoutMs?: number;
  } = {},
): LiveAudioBackendProbe {
  const platform = opts.platform ?? process.platform;
  const win32LoopbackAvailable =
    platform === "win32"
      ? (opts.isWin32LoopbackAvailable ? opts.isWin32LoopbackAvailable() : isWin32AudioLoopbackAvailable())
      : false;
  let macOsAudioAvailable = false;
  let macOsScreenCaptureGranted = false;
  if (platform === "darwin") {
    try {
      const caps = opts.probeMacOsCapabilities ? opts.probeMacOsCapabilities() : probeMacOsCapabilities();
      macOsScreenCaptureGranted = Boolean(caps.screenCaptureGranted);
    } catch {
      macOsScreenCaptureGranted = false;
    }
    try {
      macOsAudioAvailable = opts.isMacOsAudioAvailable ? opts.isMacOsAudioAvailable() : isMacOsAudioCaptureAvailable();
    } catch {
      macOsAudioAvailable = false;
    }
  }

  if (platform === "win32" || platform === "darwin") {
    return {
      platform,
      win32LoopbackAvailable,
      macOsAudioAvailable,
      macOsScreenCaptureGranted,
      parecAvailable: false,
      ffmpegAvailable: false,
      pactlAvailable: false,
      pulseDaemonReachable: false,
      defaultSink: null,
      defaultSource: null,
      checkedAtMs: Date.now(),
    };
  }

  const runner = opts.commandRunner ?? defaultCommandRunner;
  const timeout = opts.timeoutMs ?? 2500;
  const runnable = (file: string, args: string[]): boolean => {
    try {
      return runner(file, args, { timeoutMs: timeout }).status === 0;
    } catch {
      return false;
    }
  };
  const parecAvailable = runnable(opts.parecPath ?? "parec", ["--version"]);
  const ffmpegAvailable = runnable(opts.ffmpegPath ?? "ffmpeg", ["-hide_banner", "-version"]);
  const pactlAvailable = runnable(opts.pactlPath ?? "pactl", ["--version"]);

  let pulseDaemonReachable = false;
  let defaultSink: string | null = null;
  let defaultSource: string | null = null;
  if (pactlAvailable) {
    try {
      const info = runner(opts.pactlPath ?? "pactl", ["info"], { timeoutMs: timeout });
      if (info.status === 0) {
        pulseDaemonReachable = true;
        for (const line of info.stdout.split(/\r?\n/)) {
          if (line.startsWith("Default Sink:")) defaultSink = line.slice("Default Sink:".length).trim() || null;
          if (line.startsWith("Default Source:")) defaultSource = line.slice("Default Source:".length).trim() || null;
        }
      }
    } catch {
      pulseDaemonReachable = false;
    }
  }
  return {
    platform,
    win32LoopbackAvailable,
    macOsAudioAvailable,
    macOsScreenCaptureGranted,
    parecAvailable,
    ffmpegAvailable,
    pactlAvailable,
    pulseDaemonReachable,
    defaultSink,
    defaultSource,
    checkedAtMs: Date.now(),
  };
}

// ===========================================================================
// LiveAudioCaptureSource
// ===========================================================================

/**
 * Continuous 48 kHz stereo capture → `AudioDspPipeline` →
 * `RealBidirectionalAudioEngine` → YRM1 `AUDIO_OPUS (5)` wire frames.
 *
 * Lifecycle: construct → `await start()` (idempotent) → read frames via
 * `nextWireFrame()` (synthetic/sync) or `await readNextWireFrame()` (any
 * backend) → `await stop()` / `close()` (idempotent, always tears down a
 * loaded null-sink module).
 */
export class LiveAudioCaptureSource {
  readonly engine: RealBidirectionalAudioEngine;
  readonly pipeline: AudioDspPipeline | null;
  readonly sampleRate: number;
  readonly channels: number;
  readonly sinkName: string;

  private readonly opts: LiveAudioCaptureOptions;
  private readonly ownedEngine: boolean;
  private readonly runner: CommandRunner;
  private readonly spawnCapture: SpawnCaptureProcess;
  private readonly readTimeoutMs: number;
  private readonly nativePollIntervalMs: number;
  private readonly timestampMsBase: number;
  private readonly platform: NodeJS.Platform;

  private backend: LiveCaptureBackend = "synthetic-silence";
  private started = false;
  private closed = false;
  private child: CaptureProcess | null = null;
  private nativeHandle: NativeAudioCaptureHandle | null = null;

  private nullSinkModuleIndex: number | null = null;
  private previousDefaultSink: string | null = null;

  private syntheticSampleCursor = 0;
  private framesCaptured = 0;
  private framesProcessed = 0;
  private framesEmitted = 0;
  private dtxSkipped = 0;
  private bytesCaptured = 0;
  private fallbackReason: string | null = null;
  private lastError: string | null = null;

  // Real-backend byte accumulator (parec/ffmpeg stdout → fixed-size frames).
  private pendingChunks: Buffer[] = [];
  private pendingBytes = 0;
  private streamEnded = false;
  private waiters: Array<() => void> = [];

  constructor(opts: LiveAudioCaptureOptions = {}) {
    this.opts = opts;
    this.sampleRate = opts.sampleRate ?? V12_AUDIO_SAMPLE_RATE;
    this.channels = opts.channels ?? V12_AUDIO_CHANNELS;
    this.sinkName = opts.sinkName ?? "yoyoremote-privacy";
    this.readTimeoutMs = opts.readTimeoutMs ?? 5000;
    this.nativePollIntervalMs = Math.max(1, opts.nativePollIntervalMs ?? 5);
    this.timestampMsBase = opts.timestampMsBase ?? 0;
    this.platform = opts.platform ?? process.platform;
    this.runner = opts.commandRunner ?? defaultCommandRunner;
    this.spawnCapture = opts.spawnProcess ?? defaultSpawnProcess;
    const initialMode: LiveCaptureMode = opts.mode ?? (opts.hostMutePrivacy ? "null-sink" : "auto");
    const defaultToneKind: "tone" | "silence" =
      opts.toneKind ?? (initialMode === "synthetic" || initialMode === "null-sink" ? "tone" : "silence");
    this.backend = defaultToneKind === "silence" ? "synthetic-silence" : "synthetic-tone";

    if (opts.engine) {
      this.engine = opts.engine;
      this.ownedEngine = false;
    } else {
      this.engine = new RealBidirectionalAudioEngine({
        roomId: opts.roomId,
        sampleRate: this.sampleRate,
        channels: this.channels,
        bitrateKbps: opts.bitrateKbps,
        backend: opts.backend,
        ffmpegPath: opts.ffmpegPath,
      });
      this.ownedEngine = true;
    }

    if (opts.pipeline) {
      this.pipeline = opts.pipeline;
    } else if (opts.disableDsp) {
      this.pipeline = null;
    } else {
      // Loopback defaults: desktop/system audio bypasses mic APM (v11 §4),
      // so only the 80 Hz HPF runs and every frame is encoded exactly once.
      this.pipeline = new AudioDspPipeline({
        sampleRateHz: this.sampleRate,
        channels: this.channels,
        hpfEnabled: true,
        aecEnabled: false,
        ansEnabled: false,
        agcEnabled: false,
        vadEnabled: false,
        dtxEnabled: false,
        ...opts.dspOptions,
      });
    }
  }

  getBackend(): LiveCaptureBackend {
    return this.backend;
  }

  get isStarted(): boolean {
    return this.started;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  getOpusBackend(): RealOpusBackend {
    return this.engine.backend;
  }

  // -- startup ---------------------------------------------------------------

  async start(): Promise<this> {
    this.startSync();
    return this;
  }

  private startSync(): void {
    if (this.started || this.closed) return;
    const mode: LiveCaptureMode =
      this.opts.mode ?? (this.opts.hostMutePrivacy ? "null-sink" : "auto");
    const fallbackToneKind: "tone" | "silence" =
      this.opts.toneKind ?? (mode === "synthetic" || mode === "null-sink" ? "tone" : "silence");

    if (mode === "synthetic") {
      this.useSynthetic(null, fallbackToneKind);
    } else if (mode === "wasapi-loopback") {
      if (!this.startWasapiLoopback()) {
        this.useSynthetic(
          `wasapi-loopback unavailable (${this.lastError ?? "yoyo_win32.node unavailable"}); using deterministic synthetic ${fallbackToneKind}`,
          fallbackToneKind,
        );
      }
    } else if (mode === "macos-sck") {
      if (!this.startMacOsSck()) {
        this.useSynthetic(
          `macos-sck unavailable (${this.lastError ?? "yoyo_macos.node ScreenCaptureKit unavailable"}); using deterministic synthetic ${fallbackToneKind}`,
          fallbackToneKind,
        );
      }
    } else if (mode === "null-sink") {
      if (!this.startNullSink()) {
        this.useSynthetic(
          `null-sink unavailable (${this.lastError ?? "pactl load-module failed"}); using deterministic synthetic ${fallbackToneKind}`,
          fallbackToneKind,
        );
      }
    } else if (mode === "parec" || mode === "ffmpeg-pulse") {
      const ok =
        mode === "parec"
          ? this.startParec(this.opts.device)
          : this.startFfmpegPulse(this.opts.pulseDevice ?? this.opts.device);
      if (!ok) {
        this.useSynthetic(
          `${mode} unavailable (${this.lastError ?? "spawn failed"}); using deterministic synthetic ${fallbackToneKind}`,
          fallbackToneKind,
        );
      }
    } else if (this.platform === "win32") {
      // Windows auto: native WASAPI loopback first, silence fallback otherwise.
      if (!this.startWasapiLoopback()) {
        this.useSynthetic(
          `Windows WASAPI loopback unavailable (${this.lastError ?? "yoyo_win32.node not built or audio endpoint unavailable"}); using deterministic synthetic ${fallbackToneKind}`,
          fallbackToneKind,
        );
      }
    } else if (this.platform === "darwin") {
      // macOS auto: check Screen Recording permission & native ScreenCaptureKit audio.
      if (!this.startMacOsSck()) {
        this.useSynthetic(
          `macOS ScreenCaptureKit audio unavailable (${this.lastError ?? "yoyo_macos.node unavailable"}); using deterministic synthetic ${fallbackToneKind}`,
          fallbackToneKind,
        );
      }
    } else {
      // Linux / other auto: real PulseAudio/PipeWire daemon first, synthetic silence when headless.
      const probe = probeLiveAudioBackends({
        platform: this.platform,
        parecPath: this.opts.parecPath,
        ffmpegPath: this.opts.ffmpegPath,
        pactlPath: this.opts.pactlPath,
        commandRunner: this.runner,
      });
      let ok = false;
      if (probe.pulseDaemonReachable && probe.parecAvailable) {
        ok = this.startParec(this.opts.device ?? (probe.defaultSink ? `${probe.defaultSink}.monitor` : undefined));
      } else if (probe.pulseDaemonReachable && probe.ffmpegAvailable) {
        ok = this.startFfmpegPulse(
          this.opts.pulseDevice ?? (probe.defaultSink ? `${probe.defaultSink}.monitor` : undefined),
        );
      }
      if (!ok) {
        this.useSynthetic(
          `no reachable PulseAudio/PipeWire daemon (parec=${probe.parecAvailable} ffmpeg=${probe.ffmpegAvailable} ` +
            `pactl=${probe.pactlAvailable} daemon=${probe.pulseDaemonReachable}); using deterministic synthetic ${fallbackToneKind}`,
          fallbackToneKind,
        );
      }
    }
    this.started = true;
  }

  private useSynthetic(reason: string | null, toneKind: "tone" | "silence" = "silence"): void {
    this.backend = toneKind === "silence" ? "synthetic-silence" : "synthetic-tone";
    if (reason) this.fallbackReason = reason;
  }

  private startWasapiLoopback(): boolean {
    try {
      const available = this.opts.isWin32LoopbackAvailable
        ? this.opts.isWin32LoopbackAvailable()
        : this.opts.openWin32Loopback
          ? true
          : isWin32AudioLoopbackAvailable();
      if (!available) {
        this.lastError = "yoyo_win32.node WASAPI loopback addon not available";
        return false;
      }
      const handle = this.opts.openWin32Loopback
        ? this.opts.openWin32Loopback()
        : new NativeWin32AudioLoopback();
      this.nativeHandle = handle;
      this.streamEnded = false;
      this.backend = "wasapi-loopback";
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private startMacOsSck(): boolean {
    try {
      const caps = this.opts.probeMacOsCapabilities
        ? this.opts.probeMacOsCapabilities()
        : probeMacOsCapabilities();
      if (!caps.screenCaptureGranted) {
        this.lastError = `macOS Screen Recording permission ${caps.screenRecordingPermission ?? "denied"}`;
        return false;
      }
      const available = this.opts.isMacOsAudioAvailable
        ? this.opts.isMacOsAudioAvailable()
        : this.opts.openMacOsAudio
          ? true
          : isMacOsAudioCaptureAvailable();
      if (!available) {
        this.lastError = "yoyo_macos.node ScreenCaptureKit audio addon not available";
        return false;
      }
      const handle = this.opts.openMacOsAudio
        ? this.opts.openMacOsAudio()
        : new NativeMacOsAudioCapture();
      this.nativeHandle = handle;
      this.streamEnded = false;
      this.backend = "macos-sck";
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private startParec(device?: string): boolean {
    try {
      const child = this.spawnCapture(
        this.opts.parecPath ?? "parec",
        buildParecArgs({ device, sampleRate: this.sampleRate, channels: this.channels }),
      );
      this.attachChild(child);
      this.backend = "parec";
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private startFfmpegPulse(device?: string): boolean {
    try {
      const child = this.spawnCapture(
        this.opts.ffmpegPath ?? "ffmpeg",
        buildFfmpegPulseArgs({ device, sampleRate: this.sampleRate, channels: this.channels }),
      );
      this.attachChild(child);
      this.backend = "ffmpeg-pulse";
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  /**
   * Load the Host-Mute Privacy null-sink and capture its monitor.
   * Returns false (with `lastError` set) on any failure; a successfully
   * loaded module is always unloaded again before returning false, so a
   * failed start never leaks a virtual sink.
   */
  private startNullSink(): boolean {
    const pactl = this.opts.pactlPath ?? "pactl";
    try {
      const prev = this.runner(pactl, ["get-default-sink"], { timeoutMs: 2500 });
      this.previousDefaultSink =
        prev.status === 0 && prev.stdout.trim() ? prev.stdout.trim().split(/\s+/)[0]! : null;

      const load = this.runner(pactl, buildNullSinkLoadArgs(this.sinkName), { timeoutMs: 5000 });
      if (load.status !== 0) {
        this.lastError = `pactl load-module module-null-sink exited ${load.status}: ${load.stderr.trim().slice(-200)}`;
        return false;
      }
      const index = Number.parseInt(load.stdout.trim().split(/\s+/)[0] ?? "", 10);
      if (!Number.isInteger(index) || index < 0) {
        this.lastError = `pactl load-module returned unparseable module index "${load.stdout.trim()}"`;
        return false;
      }
      this.nullSinkModuleIndex = index;

      // Route host playback into the silent sink (best effort: capture of
      // the monitor source is what matters, routing is the privacy bonus).
      this.runner(pactl, ["set-default-sink", this.sinkName], { timeoutMs: 2500 });

      let child: CaptureProcess;
      try {
        child = this.spawnCapture(
          this.opts.parecPath ?? "parec",
          buildParecArgs({
            device: `${this.sinkName}.monitor`,
            sampleRate: this.sampleRate,
            channels: this.channels,
          }),
        );
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.unloadNullSinkModule(); // guaranteed teardown of the loaded module
        return false;
      }
      this.attachChild(child);
      this.backend = "null-sink";
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.unloadNullSinkModule();
      return false;
    }
  }

  /** Unload the null-sink module (if loaded) and restore the previous default sink. */
  private unloadNullSinkModule(): void {
    if (this.nullSinkModuleIndex === null) return;
    const pactl = this.opts.pactlPath ?? "pactl";
    const index = this.nullSinkModuleIndex;
    this.nullSinkModuleIndex = null; // clear first: teardown is exactly-once
    try {
      this.runner(pactl, ["unload-module", String(index)], { timeoutMs: 5000 });
    } catch {
      // best effort — stop() must never throw because of teardown
    }
    if (this.previousDefaultSink && this.previousDefaultSink !== this.sinkName) {
      try {
        this.runner(pactl, ["set-default-sink", this.previousDefaultSink], { timeoutMs: 2500 });
      } catch {
        // best effort
      }
    }
  }

  private attachChild(child: CaptureProcess): void {
    this.child = child;
    this.streamEnded = false;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      this.pendingChunks.push(buf);
      this.pendingBytes += buf.length;
      this.wakeWaiters();
    });
    child.on("error", (...args: unknown[]) => {
      const first = args[0];
      this.lastError = first instanceof Error ? first.message : String(first ?? "capture process error");
      this.streamEnded = true;
      this.wakeWaiters();
    });
    child.on("exit", () => {
      this.streamEnded = true;
      this.wakeWaiters();
    });
  }

  private wakeWaiters(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  // -- frame production ------------------------------------------------------

  /**
   * Next raw 20 ms s16le PCM frame from the synthetic source (synchronous).
   * Throws for real streaming backends — use `readNextPcmFrame()` there.
   */
  nextPcmFrame(): Buffer {
    this.assertUsable();
    if (this.backend !== "synthetic-tone" && this.backend !== "synthetic-silence") {
      throw new Error(
        `LiveAudioCaptureSource: synchronous nextPcmFrame() is only available on the synthetic backend (current: ${this.backend}); use readNextPcmFrame()`,
      );
    }
    const frame =
      this.backend === "synthetic-silence"
        ? syntheticSilenceFrame(V12_AUDIO_FRAME_SAMPLES, this.channels)
        : syntheticToneFrame(this.syntheticSampleCursor, {
            frequencyHz: this.opts.frequencyHz ?? 440,
            amplitude: this.opts.amplitude ?? 0.5,
            samplesPerChannel: V12_AUDIO_FRAME_SAMPLES,
            channels: this.channels,
          });
    this.syntheticSampleCursor += V12_AUDIO_FRAME_SAMPLES;
    this.framesCaptured++;
    this.bytesCaptured += frame.length;
    return frame;
  }

  /** Next raw PCM frame from any backend (async for real streaming backends). */
  async readNextPcmFrame(): Promise<Buffer | null> {
    this.assertUsable();
    if (!this.started) this.startSync();
    if (this.backend === "synthetic-tone" || this.backend === "synthetic-silence") {
      return this.nextPcmFrame();
    }
    if (this.backend === "wasapi-loopback" || this.backend === "macos-sck") {
      return this.readNativeAudioFrame(V12_AUDIO_FRAME_BYTES);
    }
    return this.readFrameBytes(V12_AUDIO_FRAME_BYTES);
  }

  private async readNativeAudioFrame(n: number): Promise<Buffer | null> {
    const deadline = Date.now() + this.readTimeoutMs;
    while (!this.closed && !this.streamEnded) {
      const handle = this.nativeHandle;
      if (!handle) return null;
      let chunk: Buffer | null = null;
      try {
        chunk = handle.readAudioFrame();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.streamEnded = true;
        return null;
      }
      if (chunk && chunk.length > 0) {
        if (this.pendingBytes === 0 && chunk.length === n) {
          this.framesCaptured++;
          this.bytesCaptured += n;
          return chunk;
        }
        this.pendingChunks.push(chunk);
        this.pendingBytes += chunk.length;
        if (this.pendingBytes >= n) {
          const out = Buffer.alloc(n);
          let written = 0;
          while (written < n) {
            const head = this.pendingChunks[0]!;
            const take = Math.min(head.length, n - written);
            head.copy(out, written, 0, take);
            written += take;
            this.pendingBytes -= take;
            if (take === head.length) this.pendingChunks.shift();
            else this.pendingChunks[0] = head.subarray(take) as Buffer;
          }
          this.framesCaptured++;
          this.bytesCaptured += n;
          return out;
        }
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.lastError = `timed out after ${this.readTimeoutMs} ms waiting for ${n} native capture bytes`;
        return null;
      }
      await Promise.race([
        new Promise<void>((resolve) => this.waiters.push(resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, Math.min(remaining, this.nativePollIntervalMs))),
      ]);
    }
    return null;
  }

  private async readFrameBytes(n: number): Promise<Buffer | null> {
    const deadline = Date.now() + this.readTimeoutMs;
    while (this.pendingBytes < n) {
      if (this.streamEnded) return null;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.lastError = `timed out after ${this.readTimeoutMs} ms waiting for ${n} capture bytes (have ${this.pendingBytes})`;
        return null;
      }
      await Promise.race([
        new Promise<void>((resolve) => this.waiters.push(resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, Math.min(remaining, 250))),
      ]);
    }
    const out = Buffer.alloc(n);
    let written = 0;
    while (written < n) {
      const head = this.pendingChunks[0]!;
      const take = Math.min(head.length, n - written);
      head.copy(out, written, 0, take);
      written += take;
      this.pendingBytes -= take;
      if (take === head.length) this.pendingChunks.shift();
      else this.pendingChunks[0] = head.subarray(take) as Buffer;
    }
    this.framesCaptured++;
    this.bytesCaptured += n;
    return out;
  }

  /**
   * Push one externally-obtained PCM frame through DSP → Opus → wire.
   * Returns null when the DSP stage DTX-suppressed the frame (counted in
   * `dtxSkipped`); the frame still counts as captured+processed.
   */
  processPcmFrame(pcm: Buffer | Uint8Array | Int16Array | Float32Array): CapturedAudioFrame | null {
    this.assertUsable();
    const floatFrame = this.toFloat32Frame(pcm);
    const frameIndex = this.framesCaptured > 0 ? this.framesProcessed : 0;
    this.framesProcessed++;

    let dspResult: DspFrameResult | null = null;
    let frameToEncode = floatFrame;
    if (this.pipeline) {
      dspResult = this.pipeline.process(floatFrame);
      if (!dspResult.sent) {
        this.dtxSkipped++;
        return null;
      }
      frameToEncode = dspResult.frame;
    }

    const pcm16 = float32ToInt16Pcm(frameToEncode);
    const encoded: EncodedOutboundFrame = this.engine.encodeOutboundPcm(pcm16, {
      timestampMs: this.timestampMsBase + frameIndex * 20,
    });
    this.framesEmitted++;
    return {
      wire: encoded.wire,
      opusPacket: encoded.opusPacket,
      pcm: encoded.pcm,
      seq: encoded.seq,
      timestampMs: encoded.timestampMs,
      frameIndex,
      backend: this.backend,
      rmsEnergy: computeRmsEnergy(pcmBytesToInt16(encoded.pcm)),
      dsp: dspResult,
    };
  }

  /** Feed one PCM frame obtained outside `readNext*` (counts as captured). */
  pushPcmFrame(pcm: Buffer | Uint8Array | Int16Array | Float32Array): CapturedAudioFrame | null {
    this.assertUsable();
    this.framesCaptured++;
    this.bytesCaptured += pcm.byteLength;
    return this.processPcmFrame(pcm);
  }

  /** Next wire frame synchronously (synthetic backend; see `nextPcmFrame`). */
  nextWireFrame(): CapturedAudioFrame | null {
    return this.processPcmFrame(this.nextPcmFrame());
  }

  /** Next wire frame from any backend. Null at end-of-stream / on DTX suppression. */
  async readNextWireFrame(): Promise<CapturedAudioFrame | null> {
    const pcm = await this.readNextPcmFrame();
    if (pcm === null) return null;
    return this.processPcmFrame(pcm);
  }

  /**
   * Collect up to `count` emitted wire frames, skipping DTX-suppressed
   * ones. Stops early at end-of-stream or after `maxReads` captures.
   */
  async collectWireFrames(
    count: number,
    opts: { maxReads?: number } = {},
  ): Promise<CapturedAudioFrame[]> {
    const maxReads = opts.maxReads ?? count * 10 + 100;
    const out: CapturedAudioFrame[] = [];
    let reads = 0;
    while (out.length < count && reads < maxReads) {
      const frame = await this.readNextWireFrame();
      reads++;
      if (frame === null) {
        if (this.streamEnded && this.backend !== "synthetic-tone" && this.backend !== "synthetic-silence") break;
        if (this.dtxSkipped > 0 && out.length === 0 && reads >= maxReads) break;
        continue;
      }
      out.push(frame);
    }
    return out;
  }

  private toFloat32Frame(pcm: Buffer | Uint8Array | Int16Array | Float32Array): Float32Array {
    if (pcm instanceof Float32Array) return new Float32Array(pcm);
    if (pcm instanceof Int16Array) {
      const out = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) out[i] = pcm[i]! / 32768;
      return out;
    }
    return int16PcmToFloat32(pcm as Uint8Array);
  }

  // -- teardown ----------------------------------------------------------------

  /** Stop capture: kill the child, unload any null-sink module, close an owned engine. Idempotent. */
  async stop(): Promise<void> {
    this.teardown();
  }

  /** Synchronous teardown (same guarantees as `stop()`). Idempotent. */
  close(): void {
    this.teardown();
  }

  [Symbol.dispose](): void {
    this.teardown();
  }

  private teardown(): void {
    if (this.nativeHandle) {
      const handle = this.nativeHandle;
      this.nativeHandle = null;
      try {
        handle.close();
      } catch {
        // native close is idempotent; never throw from teardown
      }
    }
    if (this.child) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // already gone
      }
      this.child = null;
    }
    this.streamEnded = true;
    this.wakeWaiters();
    // Guaranteed Host-Mute Privacy teardown: unload the virtual sink even
    // if stop() is called after a failed/partial start.
    this.unloadNullSinkModule();
    if (this.ownedEngine) {
      try {
        this.engine.close();
      } catch {
        // engine close is idempotent; never throw from teardown
      }
    }
    this.closed = true;
  }

  private assertUsable(): void {
    if (this.closed) throw new Error("LiveAudioCaptureSource is closed");
  }

  getStats(): LiveAudioCaptureStats {
    return {
      backend: this.backend,
      framesCaptured: this.framesCaptured,
      framesProcessed: this.framesProcessed,
      framesEmitted: this.framesEmitted,
      dtxSkipped: this.dtxSkipped,
      bytesCaptured: this.bytesCaptured,
      fallbackReason: this.fallbackReason,
      nullSinkModuleIndex: this.nullSinkModuleIndex,
      nullSinkName: this.nullSinkModuleIndex !== null ? this.sinkName : null,
      lastError: this.lastError,
      started: this.started,
      closed: this.closed,
    };
  }
}

export default LiveAudioCaptureSource;
