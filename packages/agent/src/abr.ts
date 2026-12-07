/**
 * Adaptive Bitrate & FPS controller.
 *
 * Drives the "auto" quality preset: every time the controller gets a
 * `media.feedback` sample (rttMs, decodeMs, lossRate) or sees the socket's
 * bufferedAmount, it nudges FPS / scale / keyframe cadence up or down within
 * the master preset bounds. Fixed presets (saver/hd/uhd/master) bypass this.
 */

export interface AbrSample {
  rttMs?: number;
  decodeMs?: number;
  lossRate?: number;
  fps?: number;
  targetFps?: number;
  targetBitrateKbps?: number;
}

export interface AbrState {
  fps: number;
  /** 0.25..1 downscale factor */
  scale: number;
  /** emit a full keyframe every N frames */
  keyframeEvery: number;
  /** use deflate compression for tile diffs */
  compress: boolean;
}

const MIN_FPS = 2;
const MAX_FPS = 24;
const MIN_SCALE = 0.25;
const MAX_SCALE = 1;

export class AbrController {
  private state: AbrState;
  private badSamples = 0;
  private goodSamples = 0;
  private lastChangeAt = 0;
  /** smoothed feedback */
  private ewmaRtt: number | null = null;
  private ewmaDecode: number | null = null;
  private ewmaLoss: number | null = null;

  constructor() {
    // start at uhd-ish baseline; converges within a few samples
    this.state = { fps: 12, scale: 1, keyframeEvery: 30, compress: true };
  }

  reset(fps = 12, scale = 1) {
    this.state = { fps, scale, keyframeEvery: 30, compress: true };
    this.badSamples = 0;
    this.goodSamples = 0;
    this.ewmaRtt = null;
    this.ewmaDecode = null;
    this.ewmaLoss = null;
  }

  get current(): AbrState {
    return { ...this.state };
  }

  /** Feed one feedback sample; returns true when state changed. */
  feed(sample: AbrSample, bufferedAmount = 0): boolean {
    if (typeof sample.rttMs === "number") {
      this.ewmaRtt = this.ewmaRtt === null ? sample.rttMs : this.ewmaRtt * 0.7 + sample.rttMs * 0.3;
    }
    if (typeof sample.decodeMs === "number") {
      this.ewmaDecode = this.ewmaDecode === null ? sample.decodeMs : this.ewmaDecode * 0.7 + sample.decodeMs * 0.3;
    }
    if (typeof sample.lossRate === "number") {
      this.ewmaLoss = this.ewmaLoss === null ? sample.lossRate : this.ewmaLoss * 0.7 + sample.lossRate * 0.3;
    }
    // hard client request wins
    if (typeof sample.targetFps === "number" && sample.targetFps >= MIN_FPS) {
      this.setFps(sample.targetFps);
      return true;
    }

    const rtt = this.ewmaRtt ?? 0;
    const decode = this.ewmaDecode ?? 0;
    const loss = this.ewmaLoss ?? 0;

    const congested =
      rtt > 250 || decode > 40 || loss > 0.05 || bufferedAmount > 4 * 1024 * 1024;
    const healthy =
      rtt < 120 && decode < 15 && loss < 0.01 && bufferedAmount < 512 * 1024;

    if (congested) {
      this.goodSamples = 0;
      this.badSamples++;
      if (this.badSamples >= 2) return this.degrade();
      return false;
    }
    if (healthy) {
      this.badSamples = 0;
      this.goodSamples++;
      if (this.goodSamples >= 5) return this.upgrade();
      return false;
    }
    return false;
  }

  private setFps(fps: number) {
    this.state.fps = Math.max(MIN_FPS, Math.min(MAX_FPS, Math.round(fps)));
  }

  private degrade(): boolean {
    const now = Date.now();
    if (now - this.lastChangeAt < 1500) return false; // cooldown
    this.lastChangeAt = now;
    this.badSamples = 0;
    const prevFps = this.state.fps;
    const prevScale = this.state.scale;
    if (this.state.fps > MIN_FPS + 2) {
      this.setFps(this.state.fps - Math.max(2, this.state.fps * 0.25));
    } else if (this.state.scale > MIN_SCALE) {
      this.state.scale = Math.max(MIN_SCALE, +(this.state.scale - 0.15).toFixed(2));
    }
    // keyframes are expensive under loss: force them more often
    if (this.state.keyframeEvery > 10) this.state.keyframeEvery = Math.max(10, this.state.keyframeEvery - 10);
    return this.state.fps !== prevFps || this.state.scale !== prevScale;
  }

  private upgrade(): boolean {
    const now = Date.now();
    if (now - this.lastChangeAt < 3000) return false;
    this.lastChangeAt = now;
    this.goodSamples = 0;
    const prevFps = this.state.fps;
    const prevScale = this.state.scale;
    if (this.state.fps < MAX_FPS) {
      this.setFps(this.state.fps + Math.max(1, this.state.fps * 0.2));
    } else if (this.state.scale < MAX_SCALE) {
      this.state.scale = Math.min(MAX_SCALE, +(this.state.scale + 0.1).toFixed(2));
    }
    if (this.state.keyframeEvery < 30) this.state.keyframeEvery = Math.min(30, this.state.keyframeEvery + 5);
    return this.state.fps !== prevFps || this.state.scale !== prevScale;
  }
}
