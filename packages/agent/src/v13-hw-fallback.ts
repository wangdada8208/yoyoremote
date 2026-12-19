/**
 * YoYoRemote v13 — safe-by-default hardware encoder selection + runtime watchdog.
 *
 * Two halves:
 *
 *  1. `EncoderSelector` probes candidate encoders in a fixed priority order
 *     (nvenc -> qsv -> vaapi -> amf -> videotoolbox -> vulkan -> software
 *     libx264/libx265/libsvtav1) by ACTUALLY running a tiny ffmpeg test
 *     encode through an injectable runner (2 s timeout by default). The
 *     first candidate whose probe exits 0, produces bytes, and contains a
 *     keyframe wins. Successful *hardware* probes are cached per GPU
 *     fingerprint via the v11 `GpuProbeCache`, whose refusal logic means a
 *     software-only result is never cached as a hardware capability (the
 *     next start re-probes). Probe failures are classified (missing driver,
 *     NVENC session limit, missing VAAPI device, unknown encoder, timeout,
 *     no keyframe, ...) so telemetry can say *why* we fell back.
 *
 *  2. `EncoderWatchdog` (alias `Watchdog`) watches the live encoder: if the
 *     process exits non-zero, no access unit arrives for `stallMs`, or AUs
 *     arrive but never a keyframe within `keyframeTimeoutMs`, it emits
 *     `encoder.fallback` and advances to the next candidate with
 *     exponential backoff, bounded by a max-restarts-per-window budget.
 *     When the budget (or the candidate chain) is exhausted it emits
 *     `encoder.exhausted` and stops — it never restart-loops forever.
 *
 * Quirk integration is read-only against the v11 `GpuQuirkEngine`
 * (v11-chroma444-abr.ts): `disable_h265_codec` downgrades an h265 request
 * to h264, `force_software_encoder` restricts the chain to software,
 * `disable_nvenc_encoder` / `disable_amf_encoder` / `disable_qsv_encoder`
 * drop those vendors, and `disable_dxva` drops the vulkan accel path.
 *
 * The selection produces a `LiveVideoStreamOptions` object (v10
 * `LiveVideoStreamEncoder` / alias `LiveVideoStreamEncoderOptions`) so the
 * wiring wave can hand it straight to the live encoder, and a report in
 * the v11 `media.quirks.report` wire shape.
 *
 * Everything time- or process-related is injectable (`runner`, `now`,
 * `sleep`) so unit tests simulate missing drivers, session limits, device
 * loss, mid-stream crashes and keyframe-less output with fake runners and
 * fake clocks — no GPU, no ffmpeg, no waiting.
 */

import { spawnSync } from "node:child_process";
import {
  GpuProbeCache,
  computeGpuFingerprint,
  type DeviceFacts,
  type GpuProbeEntry,
  type QuirksSnapshot,
} from "./v11-chroma444-abr.ts";
import {
  ffmpegEncoderForLive,
  type LiveCodec,
  type LiveVendor,
  type LiveVideoStreamOptions,
} from "./v10-live-codec-stream.ts";

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

export type HwCandidateVendor = LiveVendor; // nvenc|qsv|vaapi|amf|videotoolbox|vulkan|software

/** Hardware vendors in v13 probe priority order (software is appended last). */
export const HW_VENDOR_PRIORITY: readonly HwCandidateVendor[] = [
  "nvenc",
  "qsv",
  "vaapi",
  "amf",
  "videotoolbox",
  "vulkan",
];

export interface EncoderCandidate {
  vendor: HwCandidateVendor;
  codec: LiveCodec;
  /** ffmpeg `-c:v` name, e.g. `h264_nvenc`, `libx264`. */
  ffmpegEncoder: string;
  software: boolean;
  /** Position in the probe order (0 = most preferred). */
  priority: number;
}

/** ffmpeg `-c:v` name for a (vendor, codec) pair, via the v10 live mapping. */
export function encoderNameFor(vendor: HwCandidateVendor, codec: LiveCodec): string {
  return ffmpegEncoderForLive(codec, vendor);
}

/**
 * The full ordered candidate chain for a codec: every hardware vendor in
 * `HW_VENDOR_PRIORITY` order, then the software encoder for the codec
 * (`libx264` / `libx265` / `libsvtav1`) as the always-last rung.
 */
export function buildCandidateList(
  codec: LiveCodec,
  vendorPriority: readonly HwCandidateVendor[] = HW_VENDOR_PRIORITY,
): EncoderCandidate[] {
  const out: EncoderCandidate[] = [];
  let p = 0;
  for (const vendor of vendorPriority) {
    if (vendor === "software") continue;
    out.push({ vendor, codec, ffmpegEncoder: encoderNameFor(vendor, codec), software: false, priority: p++ });
  }
  out.push({ vendor: "software", codec, ffmpegEncoder: encoderNameFor("software", codec), software: true, priority: p++ });
  return out;
}

// ---------------------------------------------------------------------------
// Probe failure classification
// ---------------------------------------------------------------------------

export type ProbeFailureKind =
  | "missing-driver"
  | "session-limit"
  | "device-missing"
  | "encoder-missing"
  | "ffmpeg-missing"
  | "timeout"
  | "no-keyframe"
  | "empty-output"
  | "nonzero-exit"
  | "unknown";

const FAILURE_PATTERNS: Array<{ kind: ProbeFailureKind; re: RegExp }> = [
  { kind: "session-limit", re: /session limit|too many (active )?sessions|nvenc.*session|EncodeSession/i },
  { kind: "device-missing", re: /vaapi.*(device|connection|initiali[sz])|failed to initialise vaapi|no usable.*dri|\/dev\/dri|renderD\d+.*(no such|not found|cannot)|vulkan.*(no device|device not found)|no vulkan/i },
  { kind: "encoder-missing", re: /unknown encoder|encoder .* not found|could not find.*encoder|no encoder/i },
  { kind: "missing-driver", re: /cannot load nvcuda|failed to initialise nvenc|no nvenc capable|nvenc.*not (supported|available)|cuda.*not (found|available)|libva.*error|vaInitialize failed|onevpl|mfx_err|qsv.*not (supported|available)|amf.*not (supported|available)|videotoolbox.*not (supported|available)|driver.*(missing|not loaded|version)/i },
];

/** Classify a failed probe from its captured stderr / exit status. */
export function classifyProbeFailure(input: {
  stderr?: string;
  error?: string;
  status?: number | null;
  timedOut?: boolean;
}): ProbeFailureKind {
  if (input.timedOut) return "timeout";
  const text = `${input.stderr ?? ""}\n${input.error ?? ""}`;
  if (/ENOENT|spawn ffmpeg|no such file or directory.*ffmpeg/i.test(text)) return "ffmpeg-missing";
  for (const { kind, re } of FAILURE_PATTERNS) {
    if (re.test(text)) return kind;
  }
  if (input.status !== null && input.status !== undefined && input.status !== 0) return "nonzero-exit";
  return "unknown";
}

/**
 * Does this encoded output contain a keyframe?
 *  - H.264 Annex-B: an IDR slice NAL (type 5).
 *  - H.265 Annex-B: an IDR_W_RADL / IDR_N_LP / CRA NAL (types 19/20/21).
 *  - AV1: an IVF frame carrying a Sequence Header OBU (type 1); for raw
 *    OBU streams, a sequence-header OBU header byte.
 */
export function outputHasKeyframe(codec: LiveCodec, data: Uint8Array): boolean {
  if (!data || data.length === 0) return false;
  if (codec === "av1") return av1HasSequenceHeader(data);
  let i = 0;
  while (i + 4 < data.length) {
    // find Annex-B start code (00 00 01 | 00 00 00 01)
    let headerAt = -1;
    let typeLen = 0;
    for (let j = i; j + 3 < data.length; j++) {
      if (data[j] === 0 && data[j + 1] === 0 && data[j + 2] === 1) { headerAt = j + 3; typeLen = 1; break; }
      if (data[j] === 0 && data[j + 1] === 0 && data[j + 2] === 0 && data[j + 3] === 1) { headerAt = j + 4; typeLen = 2; break; }
    }
    if (headerAt < 0 || headerAt >= data.length) return false;
    if (codec === "h264") {
      if ((data[headerAt] & 0x1f) === 5) return true;
    } else {
      if (headerAt + 1 < data.length) {
        const t = (data[headerAt] >> 1) & 0x3f;
        if (t === 19 || t === 20 || t === 21) return true;
      }
    }
    i = headerAt + typeLen;
  }
  return false;
}

function av1HasSequenceHeader(data: Uint8Array): boolean {
  // IVF: 32-byte header ("DKIF"), then 12-byte frame headers LE.
  if (data.length >= 32 && data[0] === 0x44 && data[1] === 0x4b && data[2] === 0x49 && data[3] === 0x46) {
    let off = 32;
    while (off + 12 <= data.length) {
      const frameLen = data[off] | (data[off + 1] << 8) | (data[off + 2] << 16) | (data[off + 3] << 24);
      const start = off + 12;
      if (start >= data.length) return false;
      // first OBU header byte: forbidden(1) type(4) extension(1) has_size(1) reserved(1)
      const obuType = (data[start] >> 3) & 0x0f;
      if (obuType === 1) return true;
      off = start + frameLen;
    }
    return false;
  }
  // Raw OBU stream heuristic: temporal-delimiter/scan for a seq-header OBU is
  // unreliable byte-wise, so accept a leading sequence header only.
  return data.length > 0 && ((data[0] >> 3) & 0x0f) === 1;
}

// ---------------------------------------------------------------------------
// Probe argv + runner
// ---------------------------------------------------------------------------

export interface HwProbeArgsOptions {
  width?: number;
  height?: number;
  fps?: number;
  frames?: number;
  bitrateKbps?: number;
  vaapiDevice?: string;
}

/** Tiny real test-encode argv for one candidate (lavfi testsrc2, few frames). */
export function buildHwProbeArgs(candidate: EncoderCandidate, opts: HwProbeArgsOptions = {}): string[] {
  const width = opts.width ?? 256;
  const height = opts.height ?? 144;
  const fps = opts.fps ?? 30;
  const frames = opts.frames ?? 3;
  const bitrateKbps = opts.bitrateKbps ?? 1000;
  const enc = candidate.ffmpegEncoder;
  const outFmt = candidate.codec === "av1" ? "ivf" : candidate.codec;
  const args: string[] = ["-hide_banner", "-loglevel", "error"];
  if (candidate.vendor === "vaapi") {
    args.push("-vaapi_device", opts.vaapiDevice ?? "/dev/dri/renderD128");
  } else if (candidate.vendor === "vulkan") {
    args.push("-init_hw_device", "vulkan=vk:0", "-filter_hw_device", "vk");
  }
  args.push("-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=${fps}`, "-frames:v", String(frames), "-an");
  if (candidate.vendor === "vaapi" || candidate.vendor === "vulkan") {
    args.push("-vf", "format=nv12,hwupload");
  }
  args.push("-c:v", enc);
  // Minimal latency/per-vendor shape mirroring the v10 live argv.
  if (enc.startsWith("libx264")) args.push("-preset", "ultrafast", "-tune", "zerolatency");
  else if (enc.startsWith("libx265")) args.push("-preset", "ultrafast", "-tune", "zerolatency");
  else if (enc === "libsvtav1") args.push("-preset", "12", "-crf", "40");
  else if (candidate.vendor === "nvenc") args.push("-preset", "p1", "-tune", "ull", "-rc", "cbr");
  else if (candidate.vendor === "vaapi") args.push("-rc_mode", "CBR", "-async_depth", "1");
  else if (candidate.vendor === "amf") args.push("-quality", "speed", "-usage", "ultralowlatency", "-rc", "cbr");
  else args.push("-preset", "veryfast");
  args.push("-b:v", `${bitrateKbps}k`, "-bf", "0", "-g", String(Math.max(1, Math.min(frames, fps))));
  if (candidate.vendor !== "vaapi" && candidate.vendor !== "vulkan") args.push("-pix_fmt", "yuv420p");
  args.push("-f", outFmt, "pipe:1");
  return args;
}

export interface ProbeRunResult {
  status?: number | null;
  stdout?: Uint8Array | string;
  stderr?: string;
  error?: string;
  timedOut?: boolean;
}

export interface ProbeContext {
  candidate: EncoderCandidate;
  timeoutMs: number;
  ffmpegPath: string;
}

/**
 * Injectable probe runner. Receives the full ffmpeg argv. May resolve to a
 * result object, a boolean (true = encode succeeded), or throw.
 */
export type HwProbeRunnerFn = (
  args: string[],
  ctx: ProbeContext,
) => Promise<ProbeRunResult | boolean> | ProbeRunResult | boolean;

function defaultProbeRunner(ffmpegPath: string, timeoutMs: number): HwProbeRunnerFn {
  return (args) => {
    try {
      const r = spawnSync(ffmpegPath, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
      const errMsg = r.error ? String((r.error as Error).message ?? r.error) : "";
      const timedOut = /ETIMEDOUT|timed out/i.test(errMsg) || (r.signal === "SIGTERM" && r.status === null);
      return {
        status: r.status,
        stdout: (r.stdout as Buffer | null) ?? undefined,
        stderr: r.stderr ? String(r.stderr) : "",
        error: errMsg || undefined,
        timedOut,
      };
    } catch (e) {
      return { status: null, stderr: "", error: e instanceof Error ? e.message : String(e) };
    }
  };
}

// ---------------------------------------------------------------------------
// Quirks (read-only honouring of the v11 snapshot)
// ---------------------------------------------------------------------------

export interface QuirkFilterResult {
  candidates: EncoderCandidate[];
  effectiveCodec: LiveCodec;
  notes: string[];
}

/**
 * Filter a candidate chain by a v11 quirks snapshot. Read-only: this never
 * mutates the engine, it only honours `disable_h265_codec`,
 * `force_software_encoder`, `disable_nvenc_encoder`,
 * `disable_amf_encoder`, `disable_qsv_encoder`, `disable_dxva`
 * (mapped onto the vulkan accel path).
 */
export function applyQuirksToCandidates(
  candidates: EncoderCandidate[],
  snapshot: QuirksSnapshot | undefined | null,
  requestedCodec: LiveCodec,
): QuirkFilterResult {
  const notes: string[] = [];
  let effectiveCodec = requestedCodec;
  if (!snapshot) return { candidates, effectiveCodec, notes };
  if (snapshot.disable_h265_codec && requestedCodec === "h265") {
    effectiveCodec = "h264";
    notes.push("disable_h265_codec: h265 request downgraded to h264");
    // Rebuild for h264; caller-supplied chain was for h265.
    const rebuilt = buildCandidateList("h264");
    return { candidates: filterVendors(rebuilt, snapshot, notes), effectiveCodec, notes };
  }
  return { candidates: filterVendors(candidates, snapshot, notes), effectiveCodec, notes };
}

function filterVendors(
  candidates: EncoderCandidate[],
  snapshot: QuirksSnapshot,
  notes: string[],
): EncoderCandidate[] {
  if (snapshot.force_software_encoder) {
    notes.push("force_software_encoder: hardware candidates skipped");
    return candidates.filter((c) => c.software);
  }
  const drop = new Set<string>();
  if (snapshot.disable_nvenc_encoder) { drop.add("nvenc"); notes.push("disable_nvenc_encoder"); }
  if (snapshot.disable_amf_encoder) { drop.add("amf"); notes.push("disable_amf_encoder"); }
  if (snapshot.disable_qsv_encoder) { drop.add("qsv"); notes.push("disable_qsv_encoder"); }
  if (snapshot.disable_dxva) { drop.add("vulkan"); notes.push("disable_dxva: vulkan accel path skipped"); }
  return candidates.filter((c) => !drop.has(c.vendor));
}

// ---------------------------------------------------------------------------
// Events + report (v11 media.quirks.report-compatible shape)
// ---------------------------------------------------------------------------

export type EncoderEvent =
  | { type: "encoder.probe_failed"; candidate: EncoderCandidate; failureKind: ProbeFailureKind; reason: string }
  | { type: "encoder.selected"; candidate: EncoderCandidate; fromCache: boolean }
  | {
      type: "encoder.fallback";
      from: EncoderCandidate;
      to: EncoderCandidate | null;
      reason: string;
      backoffMs: number;
      attempt: number;
    }
  | { type: "encoder.exhausted"; reason: string; candidate: EncoderCandidate | null };

export type EncoderEventListener = (event: EncoderEvent) => void;

/** Structural twin of protocol `V11MediaQuirksReportMsg` (v11 wire shape). */
export interface MediaQuirksReportShape {
  v: 1;
  type: "media.quirks.report";
  encoder: string;
  quirkId: string;
  action: "none" | "disable_codec" | "force_420" | "force_8bit" | "force_software" | "skip_probe";
  codec?: string;
  vendor?: string;
  details?: string;
  matched?: boolean;
  gpuFingerprint?: string;
  adapterId?: number;
  quirks?: Array<{ id: string; action: string; details?: string }>;
}

// ---------------------------------------------------------------------------
// Selector
// ---------------------------------------------------------------------------

export interface EncoderProbeResult {
  candidate: EncoderCandidate;
  ok: boolean;
  failureKind?: ProbeFailureKind;
  reason: string;
  bytes: number;
  latencyMs: number;
  stderr?: string;
}

export interface EncoderSelection {
  candidate: EncoderCandidate;
  /** Effective codec (may differ from requested after a quirk downgrade). */
  codec: LiveCodec;
  requestedCodec: LiveCodec;
  probeResults: EncoderProbeResult[];
  /** Full ordered chain that was considered (for the watchdog). */
  fallbackChain: EncoderCandidate[];
  fromCache: boolean;
  gpuFingerprint: string;
  quirks?: QuirksSnapshot;
  quirkNotes: string[];
  /** Drop-in options for `LiveVideoStreamEncoder`. */
  liveOptions: LiveVideoStreamOptions;
  report: MediaQuirksReportShape;
}

export class NoUsableEncoderError extends Error {
  readonly probeResults: EncoderProbeResult[];
  constructor(probeResults: EncoderProbeResult[]) {
    super(
      `no usable encoder: all ${probeResults.length} candidate(s) failed ` +
        `(${probeResults.map((r) => `${r.candidate.ffmpegEncoder}:${r.failureKind ?? "?"}`).join(", ")})`,
    );
    this.name = "NoUsableEncoderError";
    this.probeResults = probeResults;
  }
}

export interface EncoderSelectorOptions {
  runner?: HwProbeRunnerFn;
  /** v11 quirk engine (read-only use + its probe cache). Optional. */
  quirkEngine?: { evaluate(facts: DeviceFacts): QuirksSnapshot; probeCache: GpuProbeCache };
  deviceFacts?: DeviceFacts;
  facts?: DeviceFacts;
  /** Per-candidate probe timeout in ms (default 2000). */
  timeoutMs?: number;
  ffmpegPath?: string;
  width?: number;
  height?: number;
  fps?: number;
  frames?: number;
  vaapiDevice?: string;
  vendorPriority?: readonly HwCandidateVendor[];
  /** Software result is still returned; it is simply never cached (default true). */
  requireKeyframe?: boolean;
  now?: () => number;
}

export interface SelectOptions {
  snapshot?: QuirksSnapshot;
  facts?: DeviceFacts;
  forceProbe?: boolean;
  /** Extra live-encoder options carried through into `liveOptions`. */
  live?: Omit<LiveVideoStreamOptions, "codec" | "vendor" | "encoder">;
}

export class EncoderSelector {
  readonly probeCache: GpuProbeCache;
  private readonly runner: HwProbeRunnerFn;
  private readonly listeners: EncoderEventListener[] = [];
  private readonly opts: EncoderSelectorOptions;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(opts: EncoderSelectorOptions = {}) {
    this.opts = opts;
    this.timeoutMs = opts.timeoutMs ?? 2000;
    this.now = opts.now ?? (() => Date.now());
    this.probeCache = opts.quirkEngine?.probeCache ?? new GpuProbeCache();
    this.runner =
      opts.runner ?? defaultProbeRunner(opts.ffmpegPath ?? "ffmpeg", this.timeoutMs);
  }

  onEvent(listener: EncoderEventListener): () => void {
    this.listeners.push(listener);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  private emit(event: EncoderEvent): void {
    for (const fn of [...this.listeners]) {
      try { fn(event); } catch { /* listeners are telemetry only */ }
    }
  }

  /** Quirk-filtered candidate chain for a codec (no probing). */
  candidatesFor(
    codec: LiveCodec = "h264",
    snapshot?: QuirksSnapshot | null,
  ): QuirkFilterResult {
    const chain = buildCandidateList(codec, this.opts.vendorPriority);
    return applyQuirksToCandidates(chain, snapshot ?? null, codec);
  }

  private async runProbe(candidate: EncoderCandidate): Promise<EncoderProbeResult> {
    const args = buildHwProbeArgs(candidate, {
      width: this.opts.width,
      height: this.opts.height,
      fps: this.opts.fps,
      frames: this.opts.frames,
      vaapiDevice: this.opts.vaapiDevice,
    });
    const started = this.now();
    let raw: ProbeRunResult | boolean;
    try {
      raw = await raceTimeout(
        Promise.resolve(
          this.runner(args, {
            candidate,
            timeoutMs: this.timeoutMs,
            ffmpegPath: this.opts.ffmpegPath ?? "ffmpeg",
          }),
        ),
        this.timeoutMs,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const failureKind: ProbeFailureKind = /timeout/i.test(msg)
        ? "timeout"
        : classifyProbeFailure({ error: msg });
      return {
        candidate, ok: false, failureKind,
        reason: msg, bytes: 0, latencyMs: this.now() - started, stderr: msg,
      };
    }
    const latencyMs = this.now() - started;
    if (typeof raw === "boolean") {
      return raw
        ? { candidate, ok: true, reason: "probe ok (boolean runner)", bytes: 64, latencyMs }
        : { candidate, ok: false, failureKind: "unknown", reason: "runner reported false", bytes: 0, latencyMs };
    }
    const stdout: Uint8Array | undefined =
      typeof raw.stdout === "string" ? Buffer.from(raw.stdout) : raw.stdout;
    const bytes = stdout?.byteLength ?? 0;
    const stderr = raw.stderr ?? raw.error ?? "";
    if (raw.timedOut) {
      return { candidate, ok: false, failureKind: "timeout", reason: "probe timed out", bytes, latencyMs, stderr };
    }
    const status = raw.status ?? (bytes > 0 ? 0 : 1);
    if (status !== 0) {
      const failureKind = classifyProbeFailure({ stderr: raw.stderr, error: raw.error, status });
      return {
        candidate, ok: false, failureKind,
        reason: `ffmpeg exited ${status}: ${(stderr || raw.error || "").slice(0, 300)}`,
        bytes, latencyMs, stderr,
      };
    }
    if (bytes === 0) {
      return { candidate, ok: false, failureKind: "empty-output", reason: "probe produced no output bytes", bytes, latencyMs, stderr };
    }
    if ((this.opts.requireKeyframe ?? true) && stdout && !outputHasKeyframe(candidate.codec, stdout)) {
      return { candidate, ok: false, failureKind: "no-keyframe", reason: "probe output contains no keyframe", bytes, latencyMs, stderr };
    }
    return { candidate, ok: true, reason: "probe ok", bytes, latencyMs, stderr: stderr || undefined };
  }

  /**
   * Probe candidates in priority order and select the first that truly
   * encodes a keyframe. Hardware successes are cached per GPU fingerprint
   * (software-only selections are never cached — see `GpuProbeCache`).
   * Throws `NoUsableEncoderError` when every candidate (incl. software)
   * fails.
   */
  async select(codec: LiveCodec = "h264", opts: SelectOptions = {}): Promise<EncoderSelection> {
    const facts = opts.facts ?? this.opts.deviceFacts ?? this.opts.facts ?? {};
    const snapshot: QuirksSnapshot | undefined =
      opts.snapshot ?? this.opts.quirkEngine?.evaluate(facts);
    const { candidates, effectiveCodec, notes } = this.candidatesFor(codec, snapshot);
    const gpuFingerprint = snapshot?.gpuFingerprint ?? computeGpuFingerprint(facts);
    const adapterId = facts.adapterId ?? 0;
    const cacheVersion = `v13:${effectiveCodec}`;

    if (!opts.forceProbe) {
      const cached = this.probeCache.getCachedProbe("encoder", gpuFingerprint, adapterId, cacheVersion);
      const hit = cached?.entries.find((e) => e.ok && !e.software);
      const candidate = hit ? candidates.find((c) => c.ffmpegEncoder === hit.impl && !c.software) : undefined;
      if (candidate) {
        const probeResults: EncoderProbeResult[] = cached!.entries.map((e) => {
          const cand = candidates.find((c) => c.ffmpegEncoder === e.impl) ??
            { vendor: "software" as HwCandidateVendor, codec: effectiveCodec, ffmpegEncoder: e.impl, software: !!e.software, priority: 99 };
          return { candidate: cand, ok: e.ok, reason: "cached probe", bytes: 0, latencyMs: 0 };
        });
        return this.finish(candidate, { requestedCodec: codec, effectiveCodec, probeResults, candidates, fromCache: true, gpuFingerprint, snapshot, notes, live: opts.live });
      }
    }

    const probeResults: EncoderProbeResult[] = [];
    for (const candidate of candidates) {
      const result = await this.runProbe(candidate);
      probeResults.push(result);
      if (!result.ok) {
        this.emit({
          type: "encoder.probe_failed",
          candidate,
          failureKind: result.failureKind ?? "unknown",
          reason: result.reason,
        });
        continue;
      }
      // Cache via GpuProbeCache: it refuses software-only results, which is
      // exactly the v13 rule (never cache SW-only as a hardware capability).
      const entries: GpuProbeEntry[] = probeResults.map((r) => ({
        impl: r.candidate.ffmpegEncoder,
        codec: r.candidate.codec,
        ok: r.ok,
        software: r.candidate.software,
      }));
      this.probeCache.cacheProbeResult({
        kind: "encoder",
        gpuFingerprint,
        adapterId,
        version: cacheVersion,
        entries,
        nowMs: this.now(),
      });
      return this.finish(candidate, { requestedCodec: codec, effectiveCodec, probeResults, candidates, fromCache: false, gpuFingerprint, snapshot, notes, live: opts.live });
    }
    throw new NoUsableEncoderError(probeResults);
  }

  private finish(
    candidate: EncoderCandidate,
    ctx: {
      requestedCodec: LiveCodec;
      effectiveCodec: LiveCodec;
      probeResults: EncoderProbeResult[];
      candidates: EncoderCandidate[];
      fromCache: boolean;
      gpuFingerprint: string;
      snapshot?: QuirksSnapshot;
      notes: string[];
      live?: SelectOptions["live"];
    },
  ): EncoderSelection {
    const liveOptions: LiveVideoStreamOptions = {
      ...(ctx.live ?? {}),
      codec: ctx.effectiveCodec,
      vendor: candidate.vendor,
      encoder: candidate.ffmpegEncoder,
    };
    const selection: EncoderSelection = {
      candidate,
      codec: ctx.effectiveCodec,
      requestedCodec: ctx.requestedCodec,
      probeResults: ctx.probeResults,
      fallbackChain: ctx.candidates,
      fromCache: ctx.fromCache,
      gpuFingerprint: ctx.gpuFingerprint,
      quirks: ctx.snapshot,
      quirkNotes: ctx.notes,
      liveOptions,
      report: buildQuirksReport({
        candidate,
        codec: ctx.effectiveCodec,
        gpuFingerprint: ctx.gpuFingerprint,
        snapshot: ctx.snapshot,
        notes: ctx.notes,
        fromCache: ctx.fromCache,
      }),
    };
    this.emit({ type: "encoder.selected", candidate, fromCache: ctx.fromCache });
    return selection;
  }

  /** Drop any cached hardware selection for this fingerprint (post-crash). */
  invalidateCache(gpuFingerprint: string, codec: LiveCodec = "h264", adapterId = 0): boolean {
    return this.probeCache.invalidate("encoder", gpuFingerprint, adapterId, `v13:${codec}`);
  }

  /** Create a watchdog chained to this selection's fallback candidates. */
  watchdog(selection: EncoderSelection, opts: EncoderWatchdogOptions = {}): EncoderWatchdog {
    return new EncoderWatchdog({
      ...opts,
      candidates: opts.candidates ?? selection.fallbackChain,
    });
  }
}

async function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`probe timeout after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Build a `media.quirks.report`-shaped message for a selection. */
export function buildQuirksReport(input: {
  candidate: EncoderCandidate;
  codec: LiveCodec;
  gpuFingerprint?: string;
  adapterId?: number;
  snapshot?: QuirksSnapshot;
  notes?: string[];
  fromCache?: boolean;
}): MediaQuirksReportShape {
  const { candidate, snapshot } = input;
  const matched = snapshot?.matched ?? [];
  const quirks = matched.map((id) => ({
    id,
    action:
      id === "disable_h265_codec" || id === "disable_nvenc_encoder" ||
      id === "disable_amf_encoder" || id === "disable_qsv_encoder"
        ? "disable_codec"
        : id === "force_software_encoder" || id === "force_software_decoder"
          ? "force_software"
          : "none",
  }));
  const notes = input.notes ?? [];
  const action: MediaQuirksReportShape["action"] = candidate.software && snapshot?.force_software_encoder
    ? "force_software"
    : matched.length > 0
      ? "disable_codec"
      : "none";
  return {
    v: 1,
    type: "media.quirks.report",
    encoder: candidate.ffmpegEncoder,
    quirkId: matched.length > 0 ? matched.join(",") : "none",
    action,
    codec: input.codec,
    vendor: candidate.vendor,
    details:
      `v13 encoder selected: ${candidate.ffmpegEncoder} (${candidate.vendor}/${input.codec})` +
      (input.fromCache ? " [cached probe]" : " [probed]") +
      (notes.length ? `; ${notes.join("; ")}` : "") +
      (matched.length ? `; quirks matched: ${matched.join(", ")}` : "; no quirk rules matched this host"),
    matched: matched.length > 0,
    gpuFingerprint: input.gpuFingerprint,
    adapterId: input.adapterId ?? 0,
    quirks,
  };
}

// ---------------------------------------------------------------------------
// Runtime watchdog
// ---------------------------------------------------------------------------

export type WatchdogFailureReason =
  | "stall-no-au"
  | "no-keyframe"
  | "process-exit-nonzero"
  | "process-exit"
  | "output-invalid"
  | "manual";

export interface WatchdogSample {
  atMs?: number;
  framesEmitted?: number;
  keyframesEmitted?: number;
  running?: boolean;
  exitCode?: number | null;
}

export interface EncoderWatchdogOptions {
  /** No access unit for this long => stall (default 1500 ms). */
  stallMs?: number;
  /** Access units but no keyframe within this long => no-keyframe (default = stallMs). */
  keyframeTimeoutMs?: number;
  /** Max fallbacks inside `windowMs` before giving up (default 3). */
  maxRestarts?: number;
  windowMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Ordered fallback chain; the current candidate is located inside it. */
  candidates?: EncoderCandidate[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onEvent?: EncoderEventListener;
}

export interface WatchdogDecision {
  action: "ok" | "fallback" | "exhausted";
  reason?: WatchdogFailureReason;
  nextCandidate?: EncoderCandidate;
  backoffMs: number;
  /** Restarts already used inside the current window (including this one). */
  restartCount: number;
  /** 0-based fallback attempt index for backoff computation. */
  attempt: number;
}

/** `min(max, base * 2^attempt)` — attempt 0 is the first fallback. */
export function exponentialBackoffMs(attempt: number, baseMs = 250, maxMs = 5000): number {
  const a = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * 2 ** a);
}

export class EncoderWatchdog {
  private readonly stallMs: number;
  private readonly keyframeTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly windowMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private chain: EncoderCandidate[];
  private listeners: EncoderEventListener[];

  private current: EncoderCandidate | null = null;
  private startedAtMs = 0;
  private lastAuAtMs = 0;
  private seenAu = false;
  private seenKeyframe = false;
  private baselineFrames = 0;
  private seenFrames = 0;
  private baselineKeyframes = 0;
  private seenKeyframes = 0;
  private lastFramesEmitted = 0;
  private lastKeyframesEmitted = 0;
  private restartTimestamps: number[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private restarting = false;

  readonly fallbackHistory: Array<{
    from: EncoderCandidate;
    to: EncoderCandidate | null;
    reason: WatchdogFailureReason;
    backoffMs: number;
    attempt: number;
    atMs: number;
  }> = [];

  constructor(opts: EncoderWatchdogOptions = {}) {
    this.stallMs = opts.stallMs ?? 1500;
    this.keyframeTimeoutMs = opts.keyframeTimeoutMs ?? this.stallMs;
    this.maxRestarts = opts.maxRestarts ?? 3;
    this.windowMs = opts.windowMs ?? 60000;
    this.baseBackoffMs = opts.baseBackoffMs ?? 250;
    this.maxBackoffMs = opts.maxBackoffMs ?? 5000;
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.chain = opts.candidates ?? [];
    this.listeners = opts.onEvent ? [opts.onEvent] : [];
  }

  onEvent(listener: EncoderEventListener): () => void {
    this.listeners.push(listener);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  private emit(event: EncoderEvent): void {
    for (const fn of [...this.listeners]) {
      try { fn(event); } catch { /* telemetry only */ }
    }
  }

  get currentCandidate(): EncoderCandidate | null { return this.current; }
  get restartCount(): number { return this.restartTimestamps.length; }

  /**
   * (Re)arm the watchdog for a live candidate; clocks reset and frame
   * baselines anchor to the supplied cumulative counters so `check()` measures
   * only frames emitted by the active generation.
   */
  attach(
    candidate: EncoderCandidate,
    atMs?: number,
    baselines?: { framesEmitted?: number; keyframesEmitted?: number },
  ): void {
    this.current = candidate;
    const t = atMs ?? this.now();
    const baseFrames = baselines?.framesEmitted ?? 0;
    const baseKeyframes = baselines?.keyframesEmitted ?? 0;
    this.startedAtMs = t;
    this.lastAuAtMs = t;
    this.seenAu = false;
    this.seenKeyframe = false;
    this.baselineFrames = baseFrames;
    this.seenFrames = 0;
    this.baselineKeyframes = baseKeyframes;
    this.seenKeyframes = 0;
    this.lastFramesEmitted = baseFrames;
    this.lastKeyframesEmitted = baseKeyframes;
  }

  /** Feed one emitted access unit (from the live encoder's frame callback). */
  recordAccessUnit(keyframe: boolean, atMs?: number): void {
    const t = atMs ?? this.now();
    this.seenAu = true;
    this.lastAuAtMs = t;
    if (keyframe) this.seenKeyframe = true;
  }

  /** Feed a process exit. Non-zero (and any unexpected exit) triggers fallback. */
  recordExit(
    exitCode: number | null,
    atMs?: number,
    baselines?: { framesEmitted?: number; keyframesEmitted?: number },
  ): WatchdogDecision {
    return this.handleFailure(exitCode === 0 ? "process-exit" : "process-exit-nonzero", atMs, baselines);
  }

  /**
   * Evaluate health at `atMs` (optionally folding in a stats sample).
   * Returns a decision; on failure it advances the chain exactly like
   * `handleFailure` and emits `encoder.fallback` / `encoder.exhausted`.
   */
  check(atMs?: number, sample?: WatchdogSample): WatchdogDecision {
    const t = sample?.atMs ?? atMs ?? this.now();
    if (!this.current) return { action: "ok", backoffMs: 0, restartCount: this.restartTimestamps.length, attempt: 0 };
    if (sample) {
      if (sample.framesEmitted !== undefined) {
        this.lastFramesEmitted = sample.framesEmitted;
      }
      if (sample.keyframesEmitted !== undefined) {
        this.lastKeyframesEmitted = sample.keyframesEmitted;
      }
      if (sample.exitCode !== null && sample.exitCode !== undefined) {
        return this.recordExit(sample.exitCode, t, {
          framesEmitted: this.lastFramesEmitted,
          keyframesEmitted: this.lastKeyframesEmitted,
        });
      }
      if (sample.framesEmitted !== undefined) {
        const delta = sample.framesEmitted - this.baselineFrames;
        if (delta > this.seenFrames) {
          this.seenFrames = delta;
          this.seenAu = true;
          this.lastAuAtMs = t;
        }
      }
      if (sample.keyframesEmitted !== undefined) {
        const kDelta = sample.keyframesEmitted - this.baselineKeyframes;
        if (kDelta > this.seenKeyframes) {
          this.seenKeyframes = kDelta;
          this.seenKeyframe = true;
        }
      }
    }
    const currentBaselines = {
      framesEmitted: this.lastFramesEmitted,
      keyframesEmitted: this.lastKeyframesEmitted,
    };
    if (!this.seenAu && t - this.startedAtMs > this.stallMs) {
      return this.handleFailure("stall-no-au", t, currentBaselines);
    }
    if (this.seenAu && !this.seenKeyframe && t - this.startedAtMs > this.keyframeTimeoutMs) {
      return this.handleFailure("no-keyframe", t, currentBaselines);
    }
    if (this.seenAu && t - this.lastAuAtMs > this.stallMs) {
      return this.handleFailure("stall-no-au", t, currentBaselines);
    }
    return { action: "ok", backoffMs: 0, restartCount: this.restartTimestamps.length, attempt: this.restartTimestamps.length };
  }

  /**
   * Advance to the next candidate (if budget + chain allow), emitting
   * `encoder.fallback` with exponential backoff; otherwise emit
   * `encoder.exhausted`. After a fallback the watchdog is armed for the new
   * candidate (clocks reset, baselines anchored to cumulative counters) so
   * `restart()` only has to swap the process.
   */
  handleFailure(
    reason: WatchdogFailureReason,
    atMs?: number,
    baselines?: { framesEmitted?: number; keyframesEmitted?: number },
  ): WatchdogDecision {
    const t = atMs ?? this.now();
    const from = this.current;
    // Prune the restart window.
    this.restartTimestamps = this.restartTimestamps.filter((ts) => t - ts < this.windowMs);
    const attempt = this.restartTimestamps.length;
    const idx = from ? this.chain.findIndex((c) => c.ffmpegEncoder === from.ffmpegEncoder && c.vendor === from.vendor) : -1;
    const next = idx >= 0 ? this.chain[idx + 1] : this.chain[0];
    if (!next || attempt >= this.maxRestarts) {
      this.emit({ type: "encoder.exhausted", reason, candidate: from });
      return { action: "exhausted", reason, backoffMs: 0, restartCount: attempt, attempt };
    }
    const backoffMs = exponentialBackoffMs(attempt, this.baseBackoffMs, this.maxBackoffMs);
    this.restartTimestamps.push(t);
    this.fallbackHistory.push({ from: from as EncoderCandidate, to: next, reason, backoffMs, attempt, atMs: t });
    this.emit({ type: "encoder.fallback", from: from as EncoderCandidate, to: next, reason, backoffMs, attempt });
    this.attach(next, t, {
      framesEmitted: baselines?.framesEmitted ?? this.lastFramesEmitted,
      keyframesEmitted: baselines?.keyframesEmitted ?? this.lastKeyframesEmitted,
    });
    return { action: "fallback", reason, nextCandidate: next, backoffMs, restartCount: this.restartTimestamps.length, attempt };
  }

  /**
   * Perform a fallback decision: sleep the backoff, then invoke
   * `restartFn(nextCandidate)` (e.g. `encoder.switchCodec(...)`).
   * No-ops (without sleeping) unless the decision is a fallback.
   */
  async restart(
    decision: WatchdogDecision,
    restartFn: (next: EncoderCandidate) => Promise<void> | void,
  ): Promise<boolean> {
    if (decision.action !== "fallback" || !decision.nextCandidate) return false;
    if (decision.backoffMs > 0) await this.sleep(decision.backoffMs);
    await restartFn(decision.nextCandidate);
    return true;
  }

  /**
   * Poll a stats sampler on an interval (unref'd; never keeps the process
   * alive alone). On fallback the decision is handed to `onDecision`.
   */
  startPolling(
    getSample: () => WatchdogSample,
    onDecision?: (decision: WatchdogDecision) => Promise<void> | void,
    intervalMs = 250,
  ): void {
    this.stopPolling();
    this.timer = setInterval(() => {
      if (this.restarting) return;
      const decision = this.check(this.now(), getSample());
      if (decision.action !== "ok" && onDecision) {
        this.restarting = true;
        void Promise.resolve(onDecision(decision)).finally(() => { this.restarting = false; });
      }
    }, intervalMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  stopPolling(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  detach(): void {
    this.stopPolling();
    this.current = null;
  }

  /** `media.quirks.report`-shaped telemetry for the most recent fallback. */
  toQuirksReport(gpuFingerprint?: string): MediaQuirksReportShape | null {
    const last = this.fallbackHistory[this.fallbackHistory.length - 1];
    if (!last?.to) return null;
    return {
      v: 1,
      type: "media.quirks.report",
      encoder: last.to.ffmpegEncoder,
      quirkId: `encoder-fallback:${last.reason}`,
      action: last.to.software ? "force_software" : "disable_codec",
      codec: last.to.codec,
      vendor: last.to.vendor,
      details:
        `v13 watchdog fallback: ${last.from.ffmpegEncoder} -> ${last.to.ffmpegEncoder} ` +
        `(reason=${last.reason}, attempt=${last.attempt}, backoff=${last.backoffMs}ms)`,
      matched: true,
      gpuFingerprint,
      adapterId: 0,
      quirks: [{ id: `encoder-fallback:${last.reason}`, action: last.to.software ? "force_software" : "disable_codec" }],
    };
  }
}

/** Alias matching the v13 brief naming. */
export const Watchdog = EncoderWatchdog;

// ---------------------------------------------------------------------------
// Live-encoder wiring helper (structural; v10 LiveVideoStreamEncoder fits)
// ---------------------------------------------------------------------------

export interface LiveEncoderLike {
  stats: {
    framesEmitted?: number;
    keyframesEmitted?: number;
    running?: boolean;
    encoder?: string;
    codec?: string;
    lastError?: string | null;
  };
  onFrame(cb: (f: { keyframe: boolean }) => void): unknown;
  switchCodec(
    codec: string,
    opts?: { vendor?: string; encoder?: string },
  ): Promise<void>;
}

/**
 * Wire a watchdog to a live encoder: AUs feed `recordAccessUnit`, stats are
 * polled for stalls, and on fallback the encoder is hot-switched to the
 * next candidate via `switchCodec`. Returns a detach function.
 */
export function attachWatchdogToLiveEncoder(
  watchdog: EncoderWatchdog,
  encoder: LiveEncoderLike,
  candidate: EncoderCandidate,
  opts: { pollIntervalMs?: number; onFallback?: (d: WatchdogDecision) => Promise<void> | void } = {},
): () => void {
  watchdog.attach(candidate, undefined, {
    framesEmitted: encoder.stats.framesEmitted ?? 0,
    keyframesEmitted: encoder.stats.keyframesEmitted ?? 0,
  });
  encoder.onFrame((f) => watchdog.recordAccessUnit(f.keyframe === true));
  watchdog.startPolling(
    () => ({
      framesEmitted: encoder.stats.framesEmitted,
      keyframesEmitted: encoder.stats.keyframesEmitted,
      running: encoder.stats.running,
    }),
    async (decision) => {
      await watchdog.restart(decision, async (next) => {
        await encoder.switchCodec(next.codec, { vendor: next.vendor, encoder: next.ffmpegEncoder });
        // Re-anchor baselines after switchCodec finishes draining any tail AUs
        // from the previous generation so only new-generation frames count.
        watchdog.attach(next, undefined, {
          framesEmitted: encoder.stats.framesEmitted ?? 0,
          keyframesEmitted: encoder.stats.keyframesEmitted ?? 0,
        });
      });
      await opts.onFallback?.(decision);
    },
    opts.pollIntervalMs ?? 250,
  );
  return () => watchdog.detach();
}
