/**
 * Sandboxed chunked file transfer (agent side).
 *
 * - `file.list.req`  -> list a directory (entries: name/size/isDir/mtime)
 * - `file.offer`     -> controller proposes a download or upload
 * - `file.accept`    -> streaming proceeds (FILE_CHUNK binary frames)
 * - `file.complete`  -> SHA-256 verified on both directions
 * - `file.cancel`    -> abort + clean up
 *
 * All paths are sandboxed to `--file-root` (or cwd). Path-traversal attempts
 * ("..", absolute escapes) are rejected with a `file.error` and PERMISSION_DENIED.
 */

import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import * as fs from "node:fs";
import * as path from "node:path";

export const CHUNK_SIZE = 64 * 1024; // 64 KiB per FILE_CHUNK payload

export interface FileEntry {
  name: string;
  size: number;
  isDir: boolean;
  mtime: number;
}

interface Transfer {
  transferId: string;
  direction: "download" | "upload";
  /** absolute destination (upload) or source (download) path */
  absPath: string;
  size: number;
  sha256?: string;
  fd: number | null;
  received: number;
  hasher: import("node:crypto").Hash | null;
  finished: boolean;
}

export class FileTransferManager {
  private root: string;
  private transfers = new Map<string, Transfer>();

  constructor(fileRoot?: string) {
    this.root = path.resolve(fileRoot && fileRoot !== "memory" ? fileRoot : process.cwd());
    fs.mkdirSync(this.root, { recursive: true });
  }

  get rootPath(): string {
    return this.root;
  }

  /** Resolve + guard a client-supplied path against the sandbox. Throws on escape. */
  resolveSafe(rel: string): string {
    const cleaned = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
    const abs = path.resolve(this.root, cleaned);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw Object.assign(new Error(`path outside sandbox: ${rel}`), { code: "PERMISSION_DENIED" });
    }
    return abs;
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
    const abs = this.resolveSafe(opts.path);
    this.transfers.set(opts.transferId, {
      transferId: opts.transferId,
      direction: opts.direction,
      absPath: abs,
      size: opts.size,
      sha256: opts.sha256,
      fd: null,
      received: 0,
      hasher: null,
      finished: false,
    });
  }

  /** file.accept: open for writing (upload) or reading (download). */
  accept(transferId: string): { ok: boolean; code?: string; message?: string } {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, code: "NOT_SUPPORTED", message: "unknown transfer" };
    try {
      if (t.direction === "upload") {
        fs.mkdirSync(path.dirname(t.absPath), { recursive: true });
        t.fd = openSync(t.absPath, "w");
        t.hasher = createHash("sha256");
      } else {
        t.fd = openSync(t.absPath, "r");
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, code: "PERMISSION_DENIED", message: String(e) };
    }
  }

  /** Write one FILE_CHUNK payload (upload direction). */
  writeChunk(transferId: string, offset: number, data: Buffer): { ok: boolean; error?: string } {
    const t = this.transfers.get(transferId);
    if (!t || t.fd === null) return { ok: false, error: "transfer not accepted" };
    try {
      fs.writeSync(t.fd, data, 0, data.length, offset);
      t.received += data.length;
      t.hasher?.update(data);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  /** Read a chunk for a download. Returns null at EOF. */
  readChunk(transferId: string, offset: number, length: number): { data: Buffer; done: boolean } | null {
    const t = this.transfers.get(transferId);
    if (!t || t.fd === null) return null;
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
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
    return { data: buf.subarray(0, read), done: offset + read >= t.size };
  }

  /** file.complete: verify SHA-256 (upload) and finalize. */
  complete(transferId: string): { ok: boolean; sha256?: string; error?: string } {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, error: "unknown transfer" };
    try {
      if (t.fd !== null) {
        fs.closeSync(t.fd);
        t.fd = null;
      }
      const sha256 = t.hasher ? t.hasher.digest("hex") : createHash("sha256").update(fs.readFileSync(t.absPath)).digest("hex");
      t.finished = true;
      if (t.sha256 && t.sha256.toLowerCase() !== sha256.toLowerCase()) {
        fs.unlinkSync(t.absPath);
        return { ok: false, error: `sha256 mismatch (expected ${t.sha256}, got ${sha256})` };
      }
      return { ok: true, sha256 };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  cancel(transferId: string): void {
    const t = this.transfers.get(transferId);
    if (!t) return;
    try {
      if (t.fd !== null) fs.closeSync(t.fd);
    } catch {
      /* already closed */
    }
    this.transfers.delete(transferId);
  }
}

function openSync(p: string, flag: string): number {
  return fs.openSync(p, flag);
}
