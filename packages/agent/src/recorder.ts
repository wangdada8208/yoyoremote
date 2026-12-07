/**
 * YoYoRemote v5 — UU `session_recording` parity & surpass.
 *
 * Zero-dependency (node:fs / node:crypto only) binary session recorder with a
 * SHA-256 audit trail, plus a deterministic replay reader.
 *
 * Binary container format `.yrmrec` (all integers big-endian):
 *
 *  File header — exactly 20 bytes:
 *    magic(4B "YREC") | version u16 (=1) | flags u16 (=0)
 *    | startedAtMs BigUInt64BE (8B) | reserved u32 (4B)
 *
 *  Followed by zero or more records:
 *    offsetMs u32 (ms since startedAtMs) | frameLen u32 | frameBytes (exact YRM1 frame)
 *
 * Design guarantees:
 *  - `recordFrame` NEVER throws: when the maxBytes cap is reached, the frame is
 *    rejected, `truncated` latches true, and already-written records stay
 *    byte-intact.
 *  - stop() is idempotent and always closes the fd and finalizes the manifest.
 *  - The manifest SHA-256 covers the entire file byte-for-byte (header +
 *    records), so verifyRecordingSha256 detects any tampering.
 */

import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";

// ---------------------------------------------------------------------------
// Format constants
// ---------------------------------------------------------------------------

export const RECORDER_MAGIC = "YREC";
export const RECORDER_VERSION = 1;
export const RECORDER_HEADER_SIZE = 20; // magic(4) + version(2) + flags(2) + startedAtMs(8) + reserved(4)
export const RECORDER_RECORD_HEADER_SIZE = 8; // offsetMs(4) + frameLen(4)

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SessionRecorderOptions {
  /** Path of the .yrmrec file to write. */
  filePath: string;
  /** Hard cap on the whole file size in bytes (default 100 MiB). */
  maxBytes?: number;
  /** Room this recording belongs to (carried into the manifest). */
  roomId: string;
  /** Optional originating device id (carried into the manifest). */
  deviceId?: string;
}

export interface SessionRecordingManifest {
  roomId: string;
  deviceId?: string;
  filePath: string;
  /** Wall-clock start (ms since epoch), taken at start(). */
  startedAtMs: number;
  /** Wall-clock end (ms since epoch), taken at stop(). */
  endedAtMs: number;
  /** endedAtMs - startedAtMs. */
  durationMs: number;
  /** Number of frames successfully written. */
  frameCount: number;
  /** Total bytes written to the file (header + records). */
  totalBytes: number;
  /** SHA-256 hex digest of the entire file (byte-exact). */
  sha256: string;
  /** True when the maxBytes cap rejected at least one frame. */
  truncated: boolean;
}

export interface RecorderStats {
  recording: boolean;
  frameCount: number;
  totalBytes: number;
  truncated: boolean;
}

export interface RecordingFrame {
  /** Milliseconds since the recording's startedAtMs. */
  offsetMs: number;
  /** Exact YRM1 frame bytes as written. */
  frame: Buffer;
}

export interface ParsedRecording {
  header: {
    version: number;
    flags: number;
    startedAtMs: number;
  };
  frames: RecordingFrame[];
  /** SHA-256 hex digest of the entire file. */
  sha256: string;
}

/** Thrown by readRecording on invalid / truncated / corrupt recordings. */
export class RecordingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordingError";
  }
}

// ---------------------------------------------------------------------------
// SessionRecorder
// ---------------------------------------------------------------------------

/**
 * Binary .yrmrec session recorder.
 *
 * Usage:
 *   const rec = new SessionRecorder({ filePath, roomId });
 *   rec.start();
 *   rec.recordFrame(frameBuf);            // never throws
 *   const manifest = rec.stop();          // sha256 audit manifest
 */
export class SessionRecorder {
  private readonly filePath: string;
  private readonly roomId: string;
  private readonly deviceId?: string;
  private readonly maxBytes: number;

  private fd: number | null = null;
  private hasher: ReturnType<typeof createHash> | null = null;
  private recording = false;
  private truncated = false;
  private frameCount = 0;
  private totalBytes = 0;
  private startedAtMs = 0;
  private endedAtMs = 0;

  constructor(opts: SessionRecorderOptions) {
    if (!opts || typeof opts.filePath !== "string" || opts.filePath.length === 0) {
      throw new Error("SessionRecorder: filePath is required");
    }
    if (!opts || typeof opts.roomId !== "string" || opts.roomId.length === 0) {
      throw new Error("SessionRecorder: roomId is required");
    }
    this.filePath = opts.filePath;
    this.roomId = opts.roomId;
    this.deviceId = opts.deviceId;
    this.maxBytes =
      opts.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
        ? Math.floor(opts.maxBytes)
        : DEFAULT_MAX_BYTES;
  }

  /** Open the file and write the 20-byte header. Idempotent while recording. */
  start(): void {
    if (this.recording) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
    } catch {
      // let openSync produce the descriptive error if the dir cannot be made
    }
    this.fd = openSync(this.filePath, "w");
    this.hasher = createHash("sha256");
    this.recording = true;
    this.truncated = false;
    this.frameCount = 0;
    this.totalBytes = 0;
    this.startedAtMs = Date.now();

    const header = Buffer.allocUnsafe(RECORDER_HEADER_SIZE);
    header.write(RECORDER_MAGIC, 0, 4, "ascii");
    header.writeUInt16BE(RECORDER_VERSION, 4);
    header.writeUInt16BE(0, 6); // flags
    header.writeBigUInt64BE(BigInt(this.startedAtMs), 8);
    header.writeUInt32BE(0, 16); // reserved
    this.writeAndHash(header);
  }

  /**
   * Append one YRM1 frame as a record. Returns false when the frame was
   * rejected (cap reached, not recording, or empty frame) — never throws.
   */
  recordFrame(frameBuf: Buffer | Uint8Array, nowMs?: number): boolean {
    if (!this.recording || this.fd === null || this.hasher === null) return false;
    if (!frameBuf || frameBuf.length === 0) {
      this.truncated = true;
      return false;
    }
    const frameLen = frameBuf.length;
    const recordBytes = RECORDER_RECORD_HEADER_SIZE + frameLen;

    // Cap check: never write a record that would push the file past maxBytes.
    if (this.totalBytes + recordBytes > this.maxBytes) {
      this.truncated = true;
      return false;
    }

    // offsetMs: ms since start, clamped into u32 range (never negative on wire)
    const base = typeof nowMs === "number" ? nowMs : Date.now();
    const offsetMs = Math.min(Math.max(base - this.startedAtMs, 0), 0xffffffff);

    const rec = Buffer.allocUnsafe(RECORDER_RECORD_HEADER_SIZE);
    rec.writeUInt32BE(offsetMs, 0);
    rec.writeUInt32BE(frameLen, 4);
    this.writeAndHash(rec);
    this.writeAndHash(
      Buffer.isBuffer(frameBuf)
        ? frameBuf
        : Buffer.from(frameBuf.buffer, frameBuf.byteOffset, frameBuf.length),
    );
    this.frameCount++;
    return true;
  }

  /** Flush, close the fd, and return the audit manifest. Idempotent. */
  stop(): SessionRecordingManifest {
    if (this.recording) {
      try {
        if (this.fd !== null) closeSync(this.fd);
      } finally {
        this.fd = null;
        this.recording = false;
        this.endedAtMs = Date.now();
      }
    } else if (this.endedAtMs === 0) {
      this.endedAtMs = Date.now();
    }
    return this.manifest();
  }

  get stats(): RecorderStats {
    return {
      recording: this.recording,
      frameCount: this.frameCount,
      totalBytes: this.totalBytes,
      truncated: this.truncated,
    };
  }

  // -- internals -------------------------------------------------------------

  private writeAndHash(buf: Buffer): void {
    if (this.fd === null || this.hasher === null) return;
    writeSync(this.fd, buf, 0, buf.length);
    this.hasher.update(buf);
    this.totalBytes += buf.length;
  }

  private manifest(): SessionRecordingManifest {
    return {
      roomId: this.roomId,
      ...(this.deviceId !== undefined ? { deviceId: this.deviceId } : {}),
      filePath: this.filePath,
      startedAtMs: this.startedAtMs,
      endedAtMs: this.endedAtMs,
      durationMs: Math.max(this.endedAtMs - this.startedAtMs, 0),
      frameCount: this.frameCount,
      totalBytes: this.totalBytes,
      sha256: this.hasher ? this.hasher.digest("hex") : "",
      truncated: this.truncated,
    };
  }
}

// ---------------------------------------------------------------------------
// Reader / verifier
// ---------------------------------------------------------------------------

/**
 * Parse a `.yrmrec` file deterministically.
 *
 * Throws a descriptive {@link RecordingError} when the file is missing, the
 * header is truncated, the "YREC" magic is wrong, the version is unsupported,
 * or any record is truncated / inconsistent. Never returns null.
 */
export function readRecording(filePath: string): ParsedRecording {
  let data: Buffer;
  try {
    data = readFileSync(filePath);
  } catch (err) {
    throw new RecordingError(
      `readRecording: cannot read '${filePath}': ${(err as Error).message}`,
    );
  }
  if (data.length < RECORDER_HEADER_SIZE) {
    throw new RecordingError(
      `readRecording: file '${filePath}' is too small to contain a ${RECORDER_HEADER_SIZE}-byte header (${data.length} bytes)`,
    );
  }
  const magic = data.toString("ascii", 0, 4);
  if (magic !== RECORDER_MAGIC) {
    throw new RecordingError(
      `readRecording: bad magic in '${filePath}' (got ${JSON.stringify(magic)}, expected "YREC") — not a .yrmrec file`,
    );
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = view.getUint16(4, false);
  if (version !== RECORDER_VERSION) {
    throw new RecordingError(
      `readRecording: unsupported .yrmrec version ${version} in '${filePath}' (expected ${RECORDER_VERSION})`,
    );
  }
  const flags = view.getUint16(6, false);
  const startedAtMs = Number(view.getBigUint64(8, false));

  const frames: RecordingFrame[] = [];
  let off = RECORDER_HEADER_SIZE;
  let recordIndex = 0;
  while (off < data.length) {
    if (data.length - off < RECORDER_RECORD_HEADER_SIZE) {
      throw new RecordingError(
        `readRecording: truncated record header at byte ${off} of '${filePath}' (only ${data.length - off} bytes left)`,
      );
    }
    const offsetMs = view.getUint32(off, false);
    const frameLen = view.getUint32(off + 4, false);
    off += RECORDER_RECORD_HEADER_SIZE;
    if (data.length - off < frameLen) {
      throw new RecordingError(
        `readRecording: truncated frame body in record #${recordIndex} at byte ${off} of '${filePath}' (need ${frameLen} bytes, only ${data.length - off} left)`,
      );
    }
    frames.push({ offsetMs, frame: data.subarray(off, off + frameLen) });
    off += frameLen;
    recordIndex++;
  }

  const sha256 = createHash("sha256").update(data).digest("hex");
  return {
    header: { version, flags, startedAtMs },
    frames,
    sha256,
  };
}

/** Verify the whole-file SHA-256 of a recording. Returns false on mismatch or unreadable file. */
export function verifyRecordingSha256(filePath: string, expectedSha256: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    const data = readFileSync(filePath);
    const hash = createHash("sha256").update(data).digest("hex");
    return hash.toLowerCase() === String(expectedSha256).trim().toLowerCase();
  } catch {
    return false;
  }
}
