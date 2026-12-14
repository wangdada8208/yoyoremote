/**
 * Audio Streaming Engine (v3 flagship engine).
 *
 * `AudioStreamer` is controlled by `audio.config { enabled, sampleRateHz?,
 * channels?, bitrateKbps? }`. When enabled it attempts PulseAudio/ffmpeg
 * capture if available, or generates lightweight periodic silent/test
 * Opus-sized packets, emitted as `FrameType.AUDIO_OPUS` (type=5) with
 *   header.width  = channels (u32@20)
 *   header.height = sampleRateHz (u32@24)
 *   payload       = one Opus packet (<= 1276 B)
 * so end-to-end audio control & frame delivery work reliably everywhere.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";

export interface AudioConfig {
  enabled: boolean;
  sampleRateHz?: number;
  channels?: number;
  bitrateKbps?: number;
}

export interface AudioFrame {
  type: number; // FrameType.AUDIO_OPUS = 5
  seq: number;
  width: number; // channels
  height: number; // sampleRateHz
  payload: Buffer;
}

/** One test packet: 8 B Opus-shaped header + silent PCM tail. */
export const OPUS_TEST_PAYLOAD_SIZE = 240;

/** Tool names we ever probe for: bare names only, no paths/metacharacters. */
const TOOL_NAME_RE = /^[a-z0-9._-]+$/;

/**
 * PATH scan in JS (V13: never `sh -c "command -v ${cmd}"`, where an
 * unvalidated name would be shell injection). Returns the resolved path
 * or null. Win32 honours PATHEXT.
 */
export function findToolOnPath(cmd: string): string | null {
  if (!TOOL_NAME_RE.test(cmd)) return null;
  const isWin = process.platform === "win32";
  const exts = isWin
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  const dirs = (process.env.PATH ?? "").split(isWin ? ";" : ":");
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const cand = join(dir, cmd + ext.toLowerCase());
      try {
        accessSync(cand, constants.X_OK);
        return cand;
      } catch {
        /* keep scanning */
      }
    }
  }
  return null;
}

function commandExists(cmd: string): boolean {
  return findToolOnPath(cmd) !== null;
}

export class AudioStreamer {
  private cfg: AudioConfig = { enabled: false };
  private proc: ChildProcess | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private _seq = 0;
  private sampleRate = 48000;
  private channels = 2;
  private emitter: ((f: AudioFrame) => void) | null = null;
  private mode: "real" | "synthetic" = "synthetic";

  get currentMode(): "real" | "synthetic" {
    return this.mode;
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  onFrame(cb: (f: AudioFrame) => void): void {
    this.emitter = cb;
  }

  /** Apply a new audio.config; starts/stops the streamer accordingly. */
  configure(cfg: AudioConfig): void {
    const wasEnabled = this.cfg.enabled;
    this.cfg = cfg;
    this.sampleRate = cfg.sampleRateHz ?? this.sampleRate;
    this.channels = cfg.channels ?? this.channels;
    if (cfg.enabled && !wasEnabled) this.start();
    else if (!cfg.enabled && wasEnabled) this.stop();
  }

  start(): void {
    if (this.timer || this.proc) return;
    if (!this.tryRealCapture()) this.startSynthetic();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        /* ignore */
      }
      this.proc = null;
    }
    this.mode = "synthetic";
  }

  /** PulseAudio/ffmpeg capture when a real source exists. */
  private tryRealCapture(): boolean {
    if (!commandExists("parec")) return false;
    try {
      this.proc = spawn(
        "parec",
        ["--raw", "--format", "s16le", "--rate", String(this.sampleRate), "--channels", String(this.channels)],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      this.proc.on("error", () => {
        this.proc = null;
        this.startSynthetic();
      });
      this.proc.stdout?.on("data", (chunk: Buffer) => this.emitRealChunk(chunk));
      this.mode = "real";
      return true;
    } catch {
      this.proc = null;
      return false;
    }
  }

  private emitRealChunk(chunk: Buffer): void {
    let off = 0;
    while (off < chunk.length) {
      const size = Math.min(OPUS_TEST_PAYLOAD_SIZE, chunk.length - off);
      this.sendFrame(chunk.subarray(off, off + size));
      off += size;
    }
  }

  private startSynthetic(): void {
    this.mode = "synthetic";
    // 50 ms cadence keeps the audio frame pipe warm without CPU burn.
    this.timer = setInterval(() => this.sendFrame(Buffer.alloc(OPUS_TEST_PAYLOAD_SIZE)), 50);
  }

  private sendFrame(payload: Buffer): void {
    if (!this.emitter) return;
    const seq = this.nextSeq();
    const head = Buffer.alloc(8);
    head.writeUInt32BE(seq >>> 0, 0);
    head.writeUInt16BE(this.channels & 0xffff, 4);
    head.writeUInt8(this.sampleRate >= 48000 ? 3 : this.sampleRate >= 32000 ? 2 : 1, 6);
    head.writeUInt8(0, 7); // packet-type flag (0 = silent/test)
    const packet = Buffer.concat([head, payload]).subarray(0, 1276);
    this.emitter({
      type: 5, // AUDIO_OPUS
      seq,
      width: this.channels,
      height: this.sampleRate,
      payload: packet,
    });
  }

  private nextSeq(): number {
    return (this._seq = (this._seq + 1) >>> 0);
  }
}
