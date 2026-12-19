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
  packetsLost?: number;
  packetsReceived?: number;
  totalPackets?: number;
}

export interface QosIntervalSnapshot {
  sentBps: number;
  packetsLost: number;
  packetsReceived: number;
  totalPackets: number;
  rttMs: number;
  lossRate: number;
  elapsedMs: number;
}

export interface QosReport {
  delayReason: DelayReason;
  encodeMs: number;
  rttMs: number;
  decodeMs: number;
  lossRate: number;
  fps: number;
  bytesSent: number;
  sentBps: number;
  packetsLost: number;
  packetsReceived: number;
  totalPackets: number;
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
  private intervalBytesSent = 0;
  private intervalPacketsLost = 0;
  private intervalPacketsReceived = 0;
  private intervalTotalPackets = 0;
  private lastIntervalAt = Date.now();
  private lastSentBps = 0;
  private lastIntervalPacketsLost = 0;
  private lastIntervalPacketsReceived = 0;
  private lastIntervalTotalPackets = 0;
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
    if (typeof sample.bytesSent === "number" && Number.isFinite(sample.bytesSent) && sample.bytesSent > 0) {
      this.bytesSent += sample.bytesSent;
      this.intervalBytesSent += sample.bytesSent;
    }
    const hasExplicitCounts =
      (typeof sample.packetsLost === "number" && Number.isFinite(sample.packetsLost)) ||
      (typeof sample.packetsReceived === "number" && Number.isFinite(sample.packetsReceived)) ||
      (typeof sample.totalPackets === "number" && Number.isFinite(sample.totalPackets));
    if (hasExplicitCounts) {
      const lost = typeof sample.packetsLost === "number" && Number.isFinite(sample.packetsLost) && sample.packetsLost >= 0
        ? Math.round(sample.packetsLost)
        : 0;
      const total = typeof sample.totalPackets === "number" && Number.isFinite(sample.totalPackets) && sample.totalPackets >= 0
        ? Math.round(sample.totalPackets)
        : typeof sample.packetsReceived === "number" && Number.isFinite(sample.packetsReceived) && sample.packetsReceived >= 0
          ? Math.round(sample.packetsReceived) + lost
          : lost;
      const received = typeof sample.packetsReceived === "number" && Number.isFinite(sample.packetsReceived) && sample.packetsReceived >= 0
        ? Math.round(sample.packetsReceived)
        : Math.max(0, total - lost);
      this.intervalPacketsLost += lost;
      this.intervalPacketsReceived += received;
      this.intervalTotalPackets += Math.max(total, lost + received);
    } else if (typeof sample.lossRate === "number" && Number.isFinite(sample.lossRate) && sample.lossRate >= 0) {
      // Fallback for legacy controllers that only send lossRate + fps (500ms cadence).
      const estTotal = typeof sample.fps === "number" && Number.isFinite(sample.fps) && sample.fps > 0
        ? Math.max(1, Math.round(sample.fps * 0.5))
        : 10;
      const estLost = Math.min(estTotal, Math.round(estTotal * Math.min(1, sample.lossRate)));
      const estRecv = Math.max(0, estTotal - estLost);
      this.intervalPacketsLost += estLost;
      this.intervalPacketsReceived += estRecv;
      this.intervalTotalPackets += estTotal;
    }
  }

  /** Mark bytes written to the socket (for bytesSent tracking). */
  recordBytes(n: number): void {
    if (!Number.isFinite(n) || n <= 0) return;
    this.bytesSent += n;
    this.intervalBytesSent += n;
  }

  reset(now = Date.now()): void {
    this.encodeWindow = [];
    this.rttWindow = [];
    this.decodeWindow = [];
    this.lossWindow = [];
    this.fpsWindow = [];
    this.bytesSent = 0;
    this.intervalBytesSent = 0;
    this.intervalPacketsLost = 0;
    this.intervalPacketsReceived = 0;
    this.intervalTotalPackets = 0;
    this.lastIntervalAt = now;
    this.lastSentBps = 0;
    this.lastIntervalPacketsLost = 0;
    this.lastIntervalPacketsReceived = 0;
    this.lastIntervalTotalPackets = 0;
    this.startedAt = now;
    this.lastReason = "healthy";
  }

  /**
   * Compute interval sentBps and packet loss/received counts since the previous
   * consumeInterval() call (or reset()), then reset the interval accumulators.
   */
  consumeInterval(now = Date.now()): QosIntervalSnapshot {
    const elapsedMs = Math.max(1, now - this.lastIntervalAt);
    const sentBps = Math.round((this.intervalBytesSent * 8 * 1000) / elapsedMs);
    const packetsLost = this.intervalPacketsLost;
    const packetsReceived = this.intervalPacketsReceived;
    const totalPackets = Math.max(this.intervalTotalPackets, packetsLost + packetsReceived);
    const rttMs = ewma(this.rttWindow);
    const lossRate = totalPackets > 0 ? Math.min(1, Math.max(0, packetsLost / totalPackets)) : ewma(this.lossWindow);

    this.lastSentBps = sentBps;
    this.lastIntervalPacketsLost = packetsLost;
    this.lastIntervalPacketsReceived = packetsReceived;
    this.lastIntervalTotalPackets = totalPackets;
    this.intervalBytesSent = 0;
    this.intervalPacketsLost = 0;
    this.intervalPacketsReceived = 0;
    this.intervalTotalPackets = 0;
    this.lastIntervalAt = now;

    return {
      sentBps,
      packetsLost,
      packetsReceived,
      totalPackets,
      rttMs,
      lossRate,
      elapsedMs,
    };
  }

  /** Should we emit a report this tick? (2s cadence.) */
  shouldEmit(now = Date.now()): boolean {
    if (now - this.lastEmitAt < 2000) return false;
    this.lastEmitAt = now;
    return true;
  }

  /** Classify + build a report (non-destructive). */
  report(now = Date.now()): QosReport {
    const encodeMs = ewma(this.encodeWindow);
    const rttMs = ewma(this.rttWindow);
    const decodeMs = ewma(this.decodeWindow);
    const lossRate = ewma(this.lossWindow);
    const fps = avg(this.fpsWindow);
    const reason = classify(encodeMs, rttMs, decodeMs, lossRate);
    this.lastReason = reason;
    const elapsedMs = now - this.lastIntervalAt;
    const sentBps =
      elapsedMs >= 50 && this.intervalBytesSent > 0
        ? Math.round((this.intervalBytesSent * 8 * 1000) / elapsedMs)
        : this.lastSentBps;
    const hasCurrentCounts = this.intervalTotalPackets > 0 || this.intervalPacketsLost > 0 || this.intervalPacketsReceived > 0;
    const packetsLost = hasCurrentCounts ? this.intervalPacketsLost : this.lastIntervalPacketsLost;
    const packetsReceived = hasCurrentCounts ? this.intervalPacketsReceived : this.lastIntervalPacketsReceived;
    const totalPackets = hasCurrentCounts
      ? Math.max(this.intervalTotalPackets, packetsLost + packetsReceived)
      : this.lastIntervalTotalPackets;
    return {
      delayReason: reason,
      encodeMs,
      rttMs,
      decodeMs,
      lossRate,
      fps,
      bytesSent: this.bytesSent,
      sentBps,
      packetsLost,
      packetsReceived,
      totalPackets,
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
