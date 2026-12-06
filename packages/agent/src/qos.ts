/**
 * QoS Root-Cause Diagnostics Engine (v3 flagship, UU delay_reason equivalent).
 *
 * Tracks rolling encodeMs, rttMs, decodeMs, lossRate, fps, bytesSent and
 * classifies `delayReason`:
 *   "healthy" | "high_rtt" | "encoder_slow" | "decoder_slow" | "packet_loss" | "relay_congested"
 *
 * Emits `qos.report` periodically (every 2s) during active sessions so the
 * controller can surface the root cause instead of a single opaque number.
 */

export type DelayReason =
  | "healthy"
  | "high_rtt"
  | "encoder_slow"
  | "decoder_slow"
  | "packet_loss"
  | "relay_congested";

export interface QosSample {
  encodeMs?: number;
  rttMs?: number;
  decodeMs?: number;
  lossRate?: number;
  fps?: number;
  bytesSent?: number;
}

export interface QosReport {
  delayReason: DelayReason;
  encodeMs: number;
  rttMs: number;
  decodeMs: number;
  lossRate: number;
  fps: number;
  bytesSent: number;
  uptimeMs: number;
  /** EWMA-smoothed values actually used for classification */
  smoothed: { encodeMs: number; rttMs: number; decodeMs: number; lossRate: number };
}

const WINDOW = 20; // rolling window of samples
const EMA_ALPHA = 0.3;

export class QosEngine {
  private encodeWindow: number[] = [];
  private rttWindow: number[] = [];
  private decodeWindow: number[] = [];
  private lossWindow: number[] = [];
  private fpsWindow: number[] = [];
  private bytesSent = 0;
  private startedAt = Date.now();
  private lastEmitAt = 0;
  private lastReason: DelayReason = "healthy";

  /** Feed one sample (from media.feedback or internal timers). */
  feed(sample: QosSample): void {
    if (typeof sample.encodeMs === "number") push(this.encodeWindow, sample.encodeMs);
    if (typeof sample.rttMs === "number") push(this.rttWindow, sample.rttMs);
    if (typeof sample.decodeMs === "number") push(this.decodeWindow, sample.decodeMs);
    if (typeof sample.lossRate === "number") push(this.lossWindow, sample.lossRate);
    if (typeof sample.fps === "number") push(this.fpsWindow, sample.fps);
    if (typeof sample.bytesSent === "number") this.bytesSent += sample.bytesSent;
  }

  /** Mark bytes written to the socket (for bytesSent tracking). */
  recordBytes(n: number): void {
    this.bytesSent += n;
  }

  reset(): void {
    this.encodeWindow = [];
    this.rttWindow = [];
    this.decodeWindow = [];
    this.lossWindow = [];
    this.fpsWindow = [];
    this.bytesSent = 0;
    this.startedAt = Date.now();
    this.lastReason = "healthy";
  }

  /** Should we emit a report this tick? (2s cadence.) */
  shouldEmit(now = Date.now()): boolean {
    if (now - this.lastEmitAt < 2000) return false;
    this.lastEmitAt = now;
    return true;
  }

  /** Classify + build a report. */
  report(now = Date.now()): QosReport {
    const encodeMs = ewma(this.encodeWindow);
    const rttMs = ewma(this.rttWindow);
    const decodeMs = ewma(this.decodeWindow);
    const lossRate = ewma(this.lossWindow);
    const fps = avg(this.fpsWindow);
    const reason = classify(encodeMs, rttMs, decodeMs, lossRate);
    this.lastReason = reason;
    return {
      delayReason: reason,
      encodeMs,
      rttMs,
      decodeMs,
      lossRate,
      fps,
      bytesSent: this.bytesSent,
      uptimeMs: now - this.startedAt,
      smoothed: { encodeMs, rttMs, decodeMs, lossRate },
    };
  }

  get lastDelayReason(): DelayReason {
    return this.lastReason;
  }
}

function classify(encodeMs: number, rttMs: number, decodeMs: number, lossRate: number): DelayReason {
  // Order matters: most actionable root cause first.
  if (lossRate > 0.05) return "packet_loss";
  if (rttMs > 250) return "high_rtt";
  if (encodeMs > 33) return "encoder_slow"; // > 1 frame budget at 30fps
  if (decodeMs > 40) return "decoder_slow";
  if (rttMs > 120) return "relay_congested";
  return "healthy";
}

function push(arr: number[], v: number): void {
  arr.push(v);
  if (arr.length > WINDOW) arr.shift();
}

function avg(arr: number[]): number {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function ewma(arr: number[]): number {
  if (!arr.length) return 0;
  let v = arr[0];
  for (let i = 1; i < arr.length; i++) v = v * (1 - EMA_ALPHA) + arr[i] * EMA_ALPHA;
  return v;
}
