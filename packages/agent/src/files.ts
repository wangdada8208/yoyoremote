/**
 * Sandboxed chunked file transfer (agent side).
 *
 * - `file.list.req`  -> list a directory (entries: name/size/isDir/mtime)
 * - `file.offer`     -> controller proposes a download or upload
 * - `file.accept`    -> streaming proceeds (FILE_CHUNK binary frames)
 * - `file.complete`  -> SHA-256 verified via streaming read on both directions
 * - `file.cancel`    -> abort + clean up (closes handles, removes .part files)
 *
 * All paths are sandboxed to `--file-root` (or cwd). Path-traversal attempts
 * ("..", absolute escapes) and symlink escapes (`evil -> /etc`) are rejected
 * with a `file.error` and PERMISSION_DENIED.
 *
 * Hardening guarantees:
 * - `offer()` validates size and enforces configurable max file size, total
 *   in-flight byte quota, and max concurrent transfers.
 * - `accept()` stages uploads into a per-transfer `.part` file instead of
 *   truncating the target in place, verifies write permissions on existing
 *   targets, and deletes the transfer record if opening fails.
 * - `writeChunk()` rejects negative offsets, writes past `t.size`, and
 *   untracked offset gaps beyond the committed write position.
 * - `complete()` verifies exact written byte coverage, hashes `.part` via
 *   `fs.createReadStream` (no `fs.readFileSync`), atomically renames `.part`
 *   to `t.absPath` only after SHA-256 matches, and unlinks only `.part` on
 *   mismatch or error.
 * - `pumpFileDownload()` streams downloads asynchronously with `fs/promises`
 *   reads, event-loop yielding, WebSocket `bufferedAmount` backpressure, and
 *   clean termination on pause, cancel, or session end.
 *
 * v5 adds a per-transfer pause/resume state machine (`pause`/`resume` plus
 * `getTransferStatus`/`listTransfers`) so a long upload or download can stall
 * and continue from the exact committed byte offset.
 */

import { createHash, randomBytes } from "node:crypto";
import { open as openHandle, readdir, rename, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  FILE_CHUNK_FLAG_LAST,
  FILE_CHUNK_FLAG_SHA256,
  FrameType,
  MAX_FILE_CHUNK_OFFSET,
  PROTOCOL_VERSION,
  encodeFileChunkPayload,
  encodeMediaFrame,
  transferIdHash,
} from "@yoyoremote/protocol";

export const CHUNK_SIZE = 64 * 1024; // 64 KiB per FILE_CHUNK payload
export const DEFAULT_MAX_FILE_SIZE = 4 * 1024 * 1024 * 1024; // 4 GiB
export const DEFAULT_MAX_IN_FLIGHT_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB
export const DEFAULT_MAX_CONCURRENT_TRANSFERS = 16;
export const DEFAULT_DOWNLOAD_HIGH_WATER_MARK = 1024 * 1024; // 1 MiB

export interface FileTransferLimits {
  /** Maximum declared size in bytes for any single transfer. */
  maxFileSize?: number;
  /** Maximum total declared bytes across all active transfers. */
  maxInFlightBytes?: number;
  /** Maximum number of concurrent active transfers. */
  maxConcurrentTransfers?: number;
}

export interface FileEntry {
  name: string;
  size: number;
  isDir: boolean;
  mtime: number;
}

/**
 * Wire-visible snapshot of a transfer (UU v5 `file_transfer_status`).
 * `offset` is the last committed byte offset, so a sender that paused can
 * resume byte-exactly without re-transmitting what already landed.
 */
export interface TransferStatus {
  transferId: string;
  path: string;
  direction: "upload" | "download";
  size: number;
  offset: number;
  paused: boolean;
  percent: number;
}

/** Progress percent of a transfer (1 decimal), clamped to 0..100. */
function percentOf(t: Transfer): number {
  const done = wireOffset(t);
  if (t.size > 0) return Math.min(100, Math.round((done / t.size) * 1000) / 10);
  return done > 0 ? 100 : 0;
}

/** Bytes committed for a transfer: the newest of written bytes or read position. */
function wireOffset(t: Transfer): number {
  return Math.max(t.received, t.offset, t.lastOffset);
}

type Transfer = {
  transferId: string;
  direction: "download" | "upload";
  /** absolute destination (upload) or source (download) path */
  absPath: string;
  /** Per-transfer staging file for uploads; null for downloads or before accept. */
  partPath: string | null;
  size: number;
  sha256?: string;
  fd: number | null;
  /** Lazily opened fs/promises FileHandle for async download reads. */
  readHandle: FileHandle | null;
  received: number;
  finished: boolean;
  /** UU v5: paused transfers reject writes and withhold reads. */
  paused: boolean;
  /**
   * Byte offset the next chunk should be written/read at. Tracks the newest
   * committed offset, so resuming never asks the sender to re-transmit a byte
   * that already landed.
   */
  offset: number;
  /** Offset the most recent readChunk() call asked for (download progress). */
  lastOffset: number;
};

/** Compute SHA-256 of a file using a read stream (bounded memory, non-blocking). */
export function sha256FileStream(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function safeUnlinkAsync(p: string | null): Promise<void> {
  if (!p) return;
  try {
    await unlink(p);
  } catch {
    /* best effort */
  }
}

function safeUnlinkSync(p: string | null): void {
  if (!p) return;
  try {
    fs.unlinkSync(p);
  } catch {
    /* best effort */
  }
}

function makePartPath(absPath: string, transferId: string): string {
  const safeId = transferId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "xfer";
  const nonce = randomBytes(6).toString("hex");
  return path.join(path.dirname(absPath), `.${path.basename(absPath)}.${safeId}.${nonce}.part`);
}

export class FileTransferManager {
  private root: string;
  private transfers = new Map<string, Transfer>();
  readonly maxFileSize: number;
  readonly maxInFlightBytes: number;
  readonly maxConcurrentTransfers: number;

  constructor(fileRoot?: string, limits?: FileTransferLimits) {
    this.root = path.resolve(fileRoot && fileRoot !== "memory" ? fileRoot : process.cwd());
    fs.mkdirSync(this.root, { recursive: true });
    const maxFile = limits?.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
    const maxInFlight = limits?.maxInFlightBytes ?? DEFAULT_MAX_IN_FLIGHT_BYTES;
    const maxConcurrent = limits?.maxConcurrentTransfers ?? DEFAULT_MAX_CONCURRENT_TRANSFERS;
    this.maxFileSize = Number.isSafeInteger(maxFile) && maxFile >= 0
      ? Math.min(maxFile, MAX_FILE_CHUNK_OFFSET)
      : DEFAULT_MAX_FILE_SIZE;
    this.maxInFlightBytes = Number.isSafeInteger(maxInFlight) && maxInFlight >= 0
      ? maxInFlight
      : DEFAULT_MAX_IN_FLIGHT_BYTES;
    this.maxConcurrentTransfers = Number.isSafeInteger(maxConcurrent) && maxConcurrent >= 1
      ? maxConcurrent
      : DEFAULT_MAX_CONCURRENT_TRANSFERS;
  }

  get rootPath(): string {
    return this.root;
  }

  /** Total declared bytes across all active transfers. */
  get inFlightBytes(): number {
    let total = 0;
    for (const t of this.transfers.values()) total += t.size;
    return total;
  }

  /** Resolve + guard a client-supplied path against the sandbox. Throws on escape. */
  resolveSafe(rel: string): string {
    const cleaned = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
    const abs = path.resolve(this.root, cleaned);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw Object.assign(new Error(`path outside sandbox: ${rel}`), { code: "PERMISSION_DENIED" });
    }
    this.assertNoSymlinkEscape(abs, rel);
    return abs;
  }

  /**
   * Symlink-escape guard: resolve the path with `realpathSync` and verify the
   * result still lives under `root`. A sandbox entry such as `evil -> /etc`
   * (or a symlinked parent directory) resolves to a realpath outside the
   * sandbox and is rejected with PERMISSION_DENIED. Paths that do not exist
   * yet fall back to their deepest existing ancestor, so writing new files is
   * unaffected.
   */
  private assertNoSymlinkEscape(abs: string, rel: string): void {
    let probe = abs;
    for (;;) {
      let real: string;
      try {
        real = fs.realpathSync(probe);
      } catch {
        const parent = path.dirname(probe);
        if (parent === probe) return; // nothing resolvable: leave it to fs
        probe = parent;
        continue;
      }
      if (real !== this.root && !real.startsWith(this.root + path.sep)) {
        throw Object.assign(new Error(`symlink escape blocked: ${rel}`), { code: "PERMISSION_DENIED" });
      }
      return;
    }
  }

  async listDir(rel: string): Promise<FileEntry[]> {
    const abs = this.resolveSafe(rel);
    const st = await stat(abs);
    if (!st.isDirectory()) throw Object.assign(new Error("not a directory"), { code: "NOT_SUPPORTED" });
    const names = await readdir(abs);
    const entries: FileEntry[] = [];
    for (const name of names) {
      try {
        const s = await stat(path.join(abs, name));
        entries.push({ name, size: s.size, isDir: s.isDirectory(), mtime: Math.floor(s.mtimeMs) });
      } catch {
        /* skip unreadable */
      }
    }
    entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
    return entries;
  }

  /** Controller proposes a transfer. direction=upload means agent WRITES the file. */
  offer(opts: { transferId: string; path: string; size: number; sha256?: string; direction: "download" | "upload" }): void {
    if (!opts.transferId || typeof opts.transferId !== "string") {
      throw Object.assign(new Error("invalid transferId"), { code: "INVALID_TRANSFER_ID" });
    }
    if (this.transfers.has(opts.transferId)) {
      throw Object.assign(new Error(`transfer already exists: ${opts.transferId}`), { code: "TRANSFER_EXISTS" });
    }
    if (!Number.isSafeInteger(opts.size) || opts.size < 0) {
      throw Object.assign(new Error(`invalid transfer size: ${opts.size}`), { code: "INVALID_SIZE" });
    }
    if (opts.size > this.maxFileSize || opts.size > MAX_FILE_CHUNK_OFFSET) {
      throw Object.assign(
        new Error(`transfer size ${opts.size} exceeds max file size ${this.maxFileSize}`),
        { code: "FILE_TOO_LARGE" },
      );
    }
    if (this.transfers.size >= this.maxConcurrentTransfers) {
      throw Object.assign(
        new Error(`concurrent transfer limit reached (${this.maxConcurrentTransfers})`),
        { code: "TOO_MANY_TRANSFERS" },
      );
    }
    if (this.inFlightBytes + opts.size > this.maxInFlightBytes) {
      throw Object.assign(
        new Error(`in-flight byte quota exceeded (${this.inFlightBytes + opts.size} > ${this.maxInFlightBytes})`),
        { code: "QUOTA_EXCEEDED" },
      );
    }
    const abs = this.resolveSafe(opts.path);
    this.transfers.set(opts.transferId, {
      transferId: opts.transferId,
      direction: opts.direction,
      absPath: abs,
      partPath: null,
      size: opts.size,
      sha256: opts.sha256,
      fd: null,
      readHandle: null,
      received: 0,
      finished: false,
      paused: false,
      offset: 0,
      lastOffset: 0,
    });
  }

  /**
   * file.accept: stage upload in a per-transfer `.part` file (without truncating
   * `t.absPath` in place) or open source file for download. Deletes the transfer
   * record if opening fails.
   */
  accept(transferId: string): { ok: boolean; code?: string; message?: string } {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, code: "NOT_SUPPORTED", message: "unknown transfer" };
    if (t.fd !== null) return { ok: false, code: "INVALID_STATE", message: "transfer already accepted" };
    let createdPart: string | null = null;
    try {
      if (t.direction === "upload") {
        // Verify existing target is writable and not a directory before staging.
        try {
          const st = fs.statSync(t.absPath);
          if (st.isDirectory()) {
            throw Object.assign(new Error("target path is a directory"), { code: "EISDIR" });
          }
          fs.accessSync(t.absPath, fs.constants.W_OK);
          if ((st.mode & 0o222) === 0) {
            throw Object.assign(new Error("target file is read-only"), { code: "EACCES" });
          }
        } catch (err: unknown) {
          const code = (err as { code?: string })?.code;
          if (code !== "ENOENT") throw err;
        }
        fs.mkdirSync(path.dirname(t.absPath), { recursive: true });
        const partPath = makePartPath(t.absPath, transferId);
        t.fd = openSync(partPath, "wx");
        createdPart = partPath;
        t.partPath = partPath;
      } else {
        t.fd = openSync(t.absPath, "r");
      }
      return { ok: true };
    } catch (e) {
      if (t.fd !== null) {
        try {
          fs.closeSync(t.fd);
        } catch {
          /* ignore */
        }
        t.fd = null;
      }
      safeUnlinkSync(createdPart);
      t.partPath = null;
      t.finished = true;
      this.transfers.delete(transferId);
      return { ok: false, code: "PERMISSION_DENIED", message: String(e) };
    }
  }

  /** Write one FILE_CHUNK payload (upload direction) with strict offset/size bounds. */
  writeChunk(transferId: string, offset: number, data: Buffer): { ok: boolean; error?: string } {
    const t = this.transfers.get(transferId);
    if (!t || t.finished || t.direction !== "upload" || t.fd === null) {
      return { ok: false, error: "transfer not accepted" };
    }
    if (t.paused) return { ok: false, error: "transfer paused" };
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return { ok: false, error: `invalid chunk offset: ${offset}` };
    }
    const end = offset + data.length;
    if (!Number.isSafeInteger(end) || end > t.size) {
      return { ok: false, error: `chunk exceeds declared transfer size (${end} > ${t.size})` };
    }
    if (offset > t.offset) {
      return { ok: false, error: `unexpected offset gap (expected <= ${t.offset}, got ${offset})` };
    }
    try {
      if (data.length > 0) {
        let written = 0;
        while (written < data.length) {
          const n = fs.writeSync(t.fd, data, written, data.length - written, offset + written);
          if (n <= 0) throw new Error("short write");
          written += n;
        }
      }
      if (end > t.offset) {
        t.offset = end;
      }
      t.received = t.offset;
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  /** Read a chunk for a download synchronously (preserved for v5 pause/resume compatibility). */
  readChunk(transferId: string, offset: number, length: number): { data: Buffer; done: boolean } | null {
    const t = this.transfers.get(transferId);
    if (!t || t.finished || t.fd === null) return null;
    if (t.paused) return null;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
      return null;
    }
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
    t.lastOffset = offset;
    try {
      while (read < length) {
        const n = fs.readSync(t.fd, buf, read, length - read, offset + read);
        if (n === 0) break;
        read += n;
      }
    } catch {
      return null;
    }
    if (read === 0) return { data: Buffer.alloc(0), done: true };
    t.offset = offset + read;
    return { data: buf.subarray(0, read), done: offset + read >= t.size };
  }

  /**
   * Read a chunk for a download asynchronously via `fs/promises` FileHandle
   * so large downloads never block the Node.js event loop.
   */
  async readChunkAsync(
    transferId: string,
    offset: number,
    length: number,
  ): Promise<{ data: Buffer; done: boolean } | null> {
    const t = this.transfers.get(transferId);
    if (!t || t.finished || t.direction !== "download" || t.fd === null) return null;
    if (t.paused) return null;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
      return null;
    }
    try {
      let handle = t.readHandle;
      if (!handle) {
        handle = await openHandle(t.absPath, "r");
        if (t.finished || this.transfers.get(transferId) !== t) {
          await handle.close().catch(() => {});
          return null;
        }
        t.readHandle = handle;
      }
      if (t.paused || t.finished) return null;
      const buf = Buffer.allocUnsafe(length);
      let read = 0;
      t.lastOffset = offset;
      while (read < length) {
        if (t.paused || t.finished) return null;
        const { bytesRead } = await handle.read(buf, read, length - read, offset + read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      if (t.paused || t.finished) return null;
      if (read === 0) return { data: Buffer.alloc(0), done: true };
      t.offset = offset + read;
      return { data: buf.subarray(0, read), done: offset + read >= t.size };
    } catch {
      return null;
    }
  }

  /**
   * file.complete: verify exact written byte coverage, compute SHA-256 via
   * `fs.createReadStream` over the `.part` file, atomically rename `.part` to
   * `t.absPath` on match, and unlink only `.part` on mismatch or error.
   */
  async complete(transferId: string): Promise<{ ok: boolean; sha256?: string; error?: string }> {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, error: "unknown transfer" };
    t.finished = true;
    this.transfers.delete(transferId);

    if (t.fd !== null) {
      try {
        fs.closeSync(t.fd);
      } catch {
        /* already closed */
      }
      t.fd = null;
    }
    if (t.readHandle !== null) {
      const handle = t.readHandle;
      t.readHandle = null;
      await handle.close().catch(() => {});
    }

    if (t.direction === "download") {
      try {
        const sha256 = await sha256FileStream(t.absPath);
        return { ok: true, sha256 };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    }

    const partPath = t.partPath;
    t.partPath = null;
    if (!partPath) {
      return { ok: false, error: "transfer not accepted" };
    }

    try {
      if (t.offset !== t.size) {
        await safeUnlinkAsync(partPath);
        return { ok: false, error: `incomplete upload (${t.offset} of ${t.size} bytes written)` };
      }
      const st = await stat(partPath);
      if (st.size !== t.size) {
        await safeUnlinkAsync(partPath);
        return { ok: false, error: `staged file size mismatch (${st.size} != ${t.size})` };
      }
      const sha256 = await sha256FileStream(partPath);
      if (t.sha256 && t.sha256.toLowerCase() !== sha256.toLowerCase()) {
        await safeUnlinkAsync(partPath);
        return { ok: false, error: `sha256 mismatch (expected ${t.sha256}, got ${sha256})` };
      }
      await rename(partPath, t.absPath);
      return { ok: true, sha256 };
    } catch (e) {
      await safeUnlinkAsync(partPath);
      return { ok: false, error: String(e) };
    }
  }

  /**
   * UU v5 `file_transfer_pause`: freeze a transfer at its last committed byte
   * offset. While paused `writeChunk` rejects with "transfer paused" and
   * `readChunk` returns null, so the peer stalls without losing position.
   */
  pause(transferId: string): { ok: boolean; offset: number; state?: string; error?: string } {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, offset: 0, error: "unknown transfer" };
    if (t.finished) return { ok: false, offset: wireOffset(t), state: "complete" };
    t.paused = true;
    return { ok: true, offset: wireOffset(t), state: "paused" };
  }

  /**
   * UU v5 `file_transfer_resume`: unfreeze a paused transfer and report the
   * exact committed byte offset so the sender can continue from there without
   * re-transmitting bytes that already landed.
   */
  resume(transferId: string): { ok: boolean; offset: number; state?: string; error?: string } {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, offset: 0, error: "unknown transfer" };
    if (t.finished) return { ok: false, offset: wireOffset(t), state: "complete" };
    t.paused = false;
    return { ok: true, offset: wireOffset(t), state: "active" };
  }

  /** Snapshot of one transfer, or null when the id is unknown. */
  getTransferStatus(transferId: string): TransferStatus | null {
    const t = this.transfers.get(transferId);
    if (!t) return null;
    return {
      transferId: t.transferId,
      path: t.absPath,
      direction: t.direction,
      size: t.size,
      offset: wireOffset(t),
      paused: t.paused,
      percent: percentOf(t),
    };
  }

  /** Status array for every live transfer (finished ones are dropped). */
  listTransfers(): TransferStatus[] {
    return [...this.transfers.values()].map((t) => ({
      transferId: t.transferId,
      path: t.absPath,
      direction: t.direction,
      size: t.size,
      offset: wireOffset(t),
      paused: t.paused,
      percent: percentOf(t),
    }));
  }

  /** Abort one transfer, close handles, and remove any upload `.part` file. */
  cancel(transferId: string): void {
    const t = this.transfers.get(transferId);
    if (!t) return;
    t.finished = true;
    this.transfers.delete(transferId);
    if (t.fd !== null) {
      try {
        fs.closeSync(t.fd);
      } catch {
        /* already closed */
      }
      t.fd = null;
    }
    if (t.readHandle !== null) {
      const handle = t.readHandle;
      t.readHandle = null;
      void handle.close().catch(() => {});
    }
    if (t.direction === "upload" && t.partPath) {
      safeUnlinkSync(t.partPath);
      t.partPath = null;
    }
  }

  /** Cancel every active transfer (closes all handles and removes upload `.part` files). */
  cancelAll(): void {
    for (const transferId of [...this.transfers.keys()]) {
      this.cancel(transferId);
    }
  }
}

export interface PumpFileDownloadOptions {
  files: FileTransferManager;
  roomId: string;
  transferId: string;
  startOffset: number;
  chunkSize?: number;
  highWaterMark?: number;
  pollIntervalMs?: number;
  getBufferedAmount: () => number;
  isActive: () => boolean;
  sendFrame: (frame: Buffer) => void;
  sendControl: (msg: Record<string, unknown>) => void;
  onFinished?: (transferId: string, tidHash: number) => void;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Async download pump using `fs/promises` reads, event-loop yielding between
 * chunks, WebSocket `bufferedAmount` backpressure, and clean termination on
 * pause, cancel, or session end.
 */
export async function pumpFileDownload(opts: PumpFileDownloadOptions): Promise<"completed" | "paused" | "cancelled" | "inactive" | "error"> {
  const {
    files,
    roomId,
    transferId,
    startOffset,
    chunkSize = CHUNK_SIZE,
    highWaterMark = DEFAULT_DOWNLOAD_HIGH_WATER_MARK,
    pollIntervalMs = 10,
    getBufferedAmount,
    isActive,
    sendFrame,
    sendControl,
    onFinished,
  } = opts;

  const tidHash = transferIdHash(transferId);
  let offset = Math.max(0, Number.isSafeInteger(startOffset) ? startOffset : 0);
  let seq = 0;
  const hasher = offset === 0 ? createHash("sha256") : null;

  for (;;) {
    if (!isActive()) return "inactive";
    const status = files.getTransferStatus(transferId);
    if (!status) return "cancelled";
    if (status.paused) return "paused";

    while (getBufferedAmount() > highWaterMark) {
      if (!isActive()) return "inactive";
      const st = files.getTransferStatus(transferId);
      if (!st) return "cancelled";
      if (st.paused) return "paused";
      await sleepMs(pollIntervalMs);
    }

    if (!isActive()) return "inactive";
    const res = await files.readChunkAsync(transferId, offset, chunkSize);
    if (!res) {
      if (!isActive()) return "inactive";
      const st = files.getTransferStatus(transferId);
      if (!st) return "cancelled";
      if (st.paused) return "paused";
      files.cancel(transferId);
      onFinished?.(transferId, tidHash);
      sendControl({
        v: PROTOCOL_VERSION,
        type: "file.error",
        roomId,
        transferId,
        code: "INTERNAL",
        message: "read error",
      });
      return "error";
    }

    if (!isActive()) return "inactive";
    const postStatus = files.getTransferStatus(transferId);
    if (!postStatus) return "cancelled";
    if (postStatus.paused) return "paused";

    if (hasher) hasher.update(res.data);

    let sha256: Uint8Array | undefined;
    let hex: string | undefined;
    if (res.done) {
      if (hasher) {
        const digest = hasher.digest();
        sha256 = digest;
        hex = digest.toString("hex");
      } else {
        try {
          hex = await sha256FileStream(postStatus.path);
          sha256 = Buffer.from(hex, "hex");
        } catch {
          /* best effort */
        }
      }
      if (!isActive()) return "inactive";
      if (!files.getTransferStatus(transferId)) return "cancelled";
    }

    const flags = res.done ? (sha256 ? FILE_CHUNK_FLAG_LAST | FILE_CHUNK_FLAG_SHA256 : FILE_CHUNK_FLAG_LAST) : 0;
    const payload = encodeFileChunkPayload({ offset, flags, sha256, data: res.data });
    const frame = encodeMediaFrame({
      type: FrameType.FILE_CHUNK,
      payload,
      seq: seq++,
      timestampMs: Date.now() % 0x100000000,
      roomId,
      width: tidHash,
      height: chunkSize,
    });
    sendFrame(frame);
    offset += res.data.length;

    if (res.done) {
      files.cancel(transferId);
      onFinished?.(transferId, tidHash);
      sendControl({
        v: PROTOCOL_VERSION,
        type: "file.complete",
        roomId,
        transferId,
        sha256: hex,
      });
      return "completed";
    }

    await yieldEventLoop();
  }
}

function openSync(p: string, flag: string): number {
  return fs.openSync(p, flag);
}
