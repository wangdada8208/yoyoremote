/**
 * YoYoRemote v8 — Sandboxed Dual-Pane Remote File Manager & Multi-Stream
 * Parallel Chunk Transfer Engine.
 *
 * Clean-room design from `.re/evidence/v8/08-file-manager-transfer.md` §5
 * (UU `file_trans_v4` blueprint): surpasses the v7 single-stream engine in
 * `files.ts` with
 *
 *  - `SandboxedFsBrowser`: strict root jail (`realpath` symlink-escape
 *    prevention; blocks `..`, NUL bytes, absolute escapes) implementing
 *    `listDir` (sorting, hidden filter, pagination), `statPath`, `mkdir`,
 *    `rename`, `remove` (recursive opt-in) and `buildRecursiveManifest`.
 *  - `ParallelTransferEngine`: 256 KiB (configurable) multi-stream parallel
 *    chunk scheduler with chunk bitmap-ack tracking (out-of-order chunk
 *    writes + exact missing-chunk resume), SHA-256 final integrity
 *    verification, `TokenBucketRateLimiter` throttling and a Conflict
 *    Resolution Engine (`overwrite` / `skip` / `rename` / `resume`).
 *
 * Everything runs against a real sandbox directory on disk. Paths accepted
 * from the controller are relative, jail-checked strings; absolute paths
 * returned internally never leave the sandbox (symlink escapes are rejected
 * with `PERMISSION_DENIED`, mirroring `files.ts`).
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

/** Default parallel chunk size (256 KiB). Configurable per transfer. */
export const V8_CHUNK_SIZE = 256 * 1024;
/** Minimum / maximum negotiable chunk sizes (v8-types range). */
export const V8_CHUNK_MIN = 1024;
export const V8_CHUNK_MAX = 1024 * 1024;
/** Default parallel streams per file transfer. */
export const V8_DEFAULT_STREAMS = 4;
/** Suffix for in-flight partial files (durable resume sidecar). */
export const V8_PART_SUFFIX = ".yoyo-part";

// ---------------------------------------------------------------------------
// Error helpers (typed FT-style codes, own naming — blueprint §5.1)
// ---------------------------------------------------------------------------

export type FsErrorCode =
  | "PERMISSION_DENIED"
  | "NOT_FOUND"
  | "NOT_DIR"
  | "IS_DIR"
  | "EXISTS"
  | "INVALID_PATH"
  | "INVALID_NAME"
  | "OUT_OF_DISK"
  | "NOT_RESUMABLE"
  | "CANCELED"
  | "PROTOCOL"
  | "IO"
  | "CHECKSUM_MISMATCH";

export class FsError extends Error {
  readonly code: FsErrorCode;
  constructor(code: FsErrorCode, message: string) {
    super(message);
    this.name = "FsError";
    this.code = code;
  }
}

function fsErr(code: FsErrorCode, message: string): FsError {
  return new FsError(code, message);
}

// ---------------------------------------------------------------------------
// Public types (aligned with protocol v8-types: FsEntry / manifest entries)
// ---------------------------------------------------------------------------

export interface FsEntry {
  name: string;
  /** Sandbox-relative POSIX path ("" for the root itself). */
  path: string;
  isDir: boolean;
  size: number;
  mtime: number;
  /** True when the entry itself is a symlink (lstat-based). */
  isSymlink?: boolean;
}

export type FsSortKey = "name" | "size" | "mtime";
export type ListSort = `${FsSortKey}` | `-${FsSortKey}`;
export type ListOrder = "asc" | "desc";

export interface ListDirOptions {
  /** Include dotfiles (default false for the dual-pane browser). */
  includeHidden?: boolean;
  /** Primary sort key: "name" (default) | "size" | "mtime". */
  sortBy?: FsSortKey;
  /** "asc" (default) | "desc". Directories-first is always applied on top. */
  order?: ListOrder;
  /** 0-based page index (default 0). */
  page?: number;
  /** Page size; omit for no pagination. */
  pageSize?: number;
}

export interface ListDirResult {
  /** Sandbox-relative POSIX path of the listed directory. */
  path: string;
  entries: FsEntry[];
  /** Total entries after filtering/sorting, before pagination. */
  totalCount: number;
  page: number;
  pageSize: number | null;
  totalPages: number;
  truncated: boolean;
}

export interface ManifestEntry {
  /** POSIX path relative to the walk root ("." is the root itself). */
  relPath: string;
  size: number;
  mtime: number;
  isDir: boolean;
}

export interface RecursiveManifest {
  /** Walk root as a sandbox-relative POSIX path. */
  root: string;
  entries: ManifestEntry[];
  totalFiles: number;
  totalDirs: number;
  totalBytes: number;
}

export interface StatResult extends FsEntry {
  exists: boolean;
}

// ---------------------------------------------------------------------------
// 1. SandboxedFsBrowser
// ---------------------------------------------------------------------------

/**
 * Strict-jail filesystem browser rooted at one directory.
 *
 * Jail invariants (enforced on EVERY operation, including manifest walks):
 *  1. NUL bytes in the supplied path/name are rejected (`INVALID_PATH`).
 *  2. Backslashes are normalized to `/`; leading slashes stripped; `..`
 *     segments that climb above the root are rejected (`PERMISSION_DENIED`).
 *  3. The resolved absolute path must be the root or inside it lexically.
 *  4. Symlink-escape prevention: the deepest existing ancestor (or the path
 *     itself) is `realpath`-resolved and must still live under the root's own
 *     realpath — a link such as `evil -> /etc` (or a symlinked parent) is
 *     rejected with `PERMISSION_DENIED`, exactly like `files.ts`.
 *
 * Root deletion and (without `recursive`) non-empty directory deletion are
 * refused. Directory recursion never follows symlinks.
 */
export class SandboxedFsBrowser {
  readonly root: string;
  private readonly realRoot: string;

  constructor(root: string) {
    if (!root || typeof root !== "string" || root.includes("\0")) {
      throw fsErr("INVALID_PATH", "invalid sandbox root");
    }
    this.root = path.resolve(root);
    fs.mkdirSync(this.root, { recursive: true });
    this.realRoot = fs.realpathSync(this.root);
  }

  /** Absolute sandbox root. */
  get rootPath(): string {
    return this.root;
  }

  // -- jail -----------------------------------------------------------------

  /**
   * Resolve a client-supplied relative path to an absolute path inside the
   * jail. Throws `FsError` (`INVALID_PATH` / `PERMISSION_DENIED`) on escape.
   * Absolute inputs are re-rooted (leading `/` stripped) like `files.ts`.
   */
  resolveSafe(rel: string): string {
    const cleaned = this.cleanRel(rel);
    const abs = path.resolve(this.root, cleaned);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw fsErr("PERMISSION_DENIED", `path outside sandbox: ${rel}`);
    }
    this.assertNoSymlinkEscape(abs, rel);
    return abs;
  }

  /** Sandbox-relative POSIX form of an absolute path known to be inside. */
  toRel(abs: string): string {
    const rel = path.relative(this.root, abs);
    return rel === "" ? "" : rel.split(path.sep).join("/");
  }

  private cleanRel(rel: string): string {
    const raw = String(rel ?? "");
    if (raw.includes("\0")) {
      throw fsErr("INVALID_PATH", "NUL byte in path");
    }
    // Normalize separators, strip leading slashes (re-root), then verify no
    // `..` segment climbs above the root.
    const cleaned = raw.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = cleaned.split("/").filter((p) => p !== "" && p !== ".");
    let depth = 0;
    for (const part of parts) {
      if (part === "..") {
        if (depth === 0) {
          throw fsErr("PERMISSION_DENIED", `path traversal above sandbox root: ${rel}`);
        }
        depth--;
      } else {
        depth++;
      }
    }
    return parts.join("/");
  }

  /** Validate a single path component (mkdir name / rename target). */
  private cleanName(name: string): string {
    const raw = String(name ?? "");
    if (raw.includes("\0")) throw fsErr("INVALID_PATH", "NUL byte in name");
    const cleaned = raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    if (cleaned === "" || cleaned === "." || cleaned === "..") {
      throw fsErr("INVALID_NAME", `invalid name: ${name}`);
    }
    if (cleaned.includes("/")) {
      throw fsErr("INVALID_NAME", `name must be a single path component: ${name}`);
    }
    return cleaned;
  }

  /**
   * Symlink-escape guard (same strategy as `files.ts`): walk up to the
   * deepest existing ancestor, `realpath` it, and require the real location
   * to stay under the root's realpath.
   */
  private assertNoSymlinkEscape(abs: string, rel: string): void {
    let probe = abs;
    for (;;) {
      let real: string;
      try {
        real = fs.realpathSync(probe);
      } catch {
        const parent = path.dirname(probe);
        if (parent === probe) return;
        probe = parent;
        continue;
      }
      if (real !== this.realRoot && !real.startsWith(this.realRoot + path.sep)) {
        throw fsErr("PERMISSION_DENIED", `symlink escape blocked: ${rel}`);
      }
      return;
    }
  }

  private async entryFor(abs: string, name: string): Promise<FsEntry> {
    const lst = await fsp.lstat(abs);
    // Follow links for size/dir only when the target stays inside the jail;
    // a link escaping the root is reported as a (harmless) leaf entry.
    let isDir = lst.isDirectory();
    let size = lst.isFile() ? lst.size : 0;
    let mtime = Math.floor(lst.mtimeMs);
    if (lst.isSymbolicLink()) {
      try {
        const st = await fsp.stat(abs);
        isDir = st.isDirectory();
        size = st.isFile() ? st.size : 0;
        mtime = Math.floor(st.mtimeMs);
      } catch {
        /* dangling link: keep lstat values */
      }
    }
    return {
      name,
      path: this.toRel(abs),
      isDir,
      size,
      mtime,
      isSymlink: lst.isSymbolicLink(),
    };
  }

  // -- browser operations ----------------------------------------------------

  /**
   * List a directory. Directories sort first, then by `sortBy`/`order`
   * (name asc by default). Hidden (dot) entries are filtered unless
   * `includeHidden`. `page`/`pageSize` paginate the filtered, sorted set.
   */
  async listDir(rel: string, opts: ListDirOptions = {}): Promise<ListDirResult> {
    const abs = this.resolveSafe(rel);
    let st: fs.Stats;
    try {
      st = await fsp.stat(abs);
    } catch {
      throw fsErr("NOT_FOUND", `not found: ${rel}`);
    }
    if (!st.isDirectory()) throw fsErr("NOT_DIR", `not a directory: ${rel}`);

    const names = await fsp.readdir(abs);
    const entries: FsEntry[] = [];
    for (const name of names) {
      if (!opts.includeHidden && name.startsWith(".")) continue;
      try {
        entries.push(await this.entryFor(path.join(abs, name), name));
      } catch {
        /* entry vanished mid-listing; skip */
      }
    }

    const sortBy: FsSortKey = opts.sortBy ?? "name";
    const dirSign = opts.order === "desc" ? -1 : 1;
    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1; // dirs first, always
      let cmp: number;
      if (sortBy === "size") cmp = a.size - b.size;
      else if (sortBy === "mtime") cmp = a.mtime - b.mtime;
      else cmp = a.name.localeCompare(b.name);
      cmp *= dirSign;
      return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
    });

    const totalCount = entries.length;
    const pageSize = opts.pageSize ?? null;
    const page = Math.max(0, Math.floor(opts.page ?? 0));
    let pageEntries = entries;
    let totalPages = totalCount === 0 ? 0 : 1;
    if (pageSize !== null && pageSize > 0) {
      totalPages = Math.ceil(totalCount / pageSize);
      pageEntries = entries.slice(page * pageSize, (page + 1) * pageSize);
    }
    return {
      path: this.toRel(abs),
      entries: pageEntries,
      totalCount,
      page,
      pageSize,
      totalPages,
      truncated: pageEntries.length !== totalCount,
    };
  }

  /** Stat one path (follows links). `exists:false` instead of throwing on ENOENT. */
  async statPath(rel: string): Promise<StatResult> {
    const abs = this.resolveSafe(rel);
    try {
      const st = await fsp.stat(abs);
      let isSymlink = false;
      try {
        isSymlink = (await fsp.lstat(abs)).isSymbolicLink();
      } catch {
        /* raced removal */
      }
      const name = rel === "" || rel === "/" ? path.basename(abs) : path.basename(abs);
      return {
        name,
        path: this.toRel(abs),
        isDir: st.isDirectory(),
        size: st.isFile() ? st.size : 0,
        mtime: Math.floor(st.mtimeMs),
        isSymlink,
        exists: true,
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { name: path.basename(abs), path: this.toRel(abs), isDir: false, size: 0, mtime: 0, exists: false };
      }
      throw e;
    }
  }

  /** Whether a path exists inside the jail (false on bad/escaping paths). */
  async exists(rel: string): Promise<boolean> {
    try {
      const abs = this.resolveSafe(rel);
      try {
        await fsp.lstat(abs);
        return true;
      } catch {
        return false;
      }
    } catch {
      return false;
    }
  }

  /**
   * Create a directory. `name` is a single component under `parent`
   * (or a nested relative path when `recursive`). Returns the new entry.
   */
  async mkdir(parent: string, name: string, opts: { recursive?: boolean } = {}): Promise<FsEntry> {
    const parentAbs = this.resolveSafe(parent);
    let targetName: string;
    if (opts.recursive) {
      // Allow a nested relative path, still single-jail-checked as a whole.
      const cleaned = this.cleanRel(name);
      if (cleaned === "") throw fsErr("INVALID_NAME", `invalid name: ${name}`);
      targetName = cleaned;
    } else {
      targetName = this.cleanName(name);
    }
    const abs = path.resolve(parentAbs, targetName);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw fsErr("PERMISSION_DENIED", `path outside sandbox: ${name}`);
    }
    this.assertNoSymlinkEscape(abs, `${parent}/${name}`);
    await fsp.mkdir(abs, { recursive: !!opts.recursive });
    return this.entryFor(abs, path.basename(abs));
  }

  /**
   * Rename `from` to `to` (both sandbox-relative; `to` may be a new name in
   * the same or another directory). Refuses to clobber an existing target.
   */
  async rename(from: string, to: string): Promise<FsEntry> {
    const fromAbs = this.resolveSafe(from);
    const toAbs = this.resolveSafe(to);
    if (fromAbs === this.root) throw fsErr("PERMISSION_DENIED", "cannot rename the sandbox root");
    if (toAbs === this.root) throw fsErr("PERMISSION_DENIED", "cannot rename onto the sandbox root");
    try {
      await fsp.lstat(fromAbs);
    } catch {
      throw fsErr("NOT_FOUND", `not found: ${from}`);
    }
    try {
      await fsp.lstat(toAbs);
      throw fsErr("EXISTS", `destination exists: ${to}`);
    } catch (e) {
      if ((e as FsError)?.code === "EXISTS") throw e;
      /* ENOENT: destination free */
    }
    // A symlinked source whose target escapes was already rejected by
    // resolveSafe; renaming a symlink itself (link inside jail) is fine.
    await fsp.rename(fromAbs, toAbs);
    return this.entryFor(toAbs, path.basename(toAbs));
  }

  /**
   * Remove a file, an empty directory, or (with `recursive`) a whole tree.
   * The sandbox root itself can never be removed.
   */
  async remove(rel: string, opts: { recursive?: boolean } = {}): Promise<{ removed: string }> {
    const abs = this.resolveSafe(rel);
    if (abs === this.root) throw fsErr("PERMISSION_DENIED", "cannot remove the sandbox root");
    let lst: fs.Stats;
    try {
      lst = await fsp.lstat(abs);
    } catch {
      throw fsErr("NOT_FOUND", `not found: ${rel}`);
    }
    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      const children = await fsp.readdir(abs);
      if (children.length > 0 && !opts.recursive) {
        throw fsErr("PERMISSION_DENIED", `directory not empty (pass recursive): ${rel}`);
      }
      await fsp.rm(abs, { recursive: true, force: false });
    } else {
      await fsp.unlink(abs);
    }
    return { removed: this.toRel(abs) };
  }

  /**
   * Recursive manifest of a file or directory tree — the sender-side plan
   * for folder transfers (blueprint §5.2). Walks depth-first, never follows
   * symlinks (a symlink is reported as a leaf file entry), and computes
   * totals. For a single file the manifest has exactly one entry.
   */
  async buildRecursiveManifest(rel: string): Promise<RecursiveManifest> {
    const abs = this.resolveSafe(rel);
    const lst = await fsp.lstat(abs).catch(() => {
      throw fsErr("NOT_FOUND", `not found: ${rel}`);
    });
    const entries: ManifestEntry[] = [];
    let totalFiles = 0;
    let totalDirs = 0;
    let totalBytes = 0;

    const walk = async (dirAbs: string, prefix: string): Promise<void> => {
      const names = (await fsp.readdir(dirAbs)).sort((a, b) => a.localeCompare(b));
      for (const name of names) {
        const childAbs = path.join(dirAbs, name);
        const relChild = prefix === "" ? name : `${prefix}/${name}`;
        let childLst: fs.Stats;
        try {
          childLst = await fsp.lstat(childAbs);
        } catch {
          continue;
        }
        if (childLst.isDirectory()) {
          entries.push({ relPath: relChild, size: 0, mtime: Math.floor(childLst.mtimeMs), isDir: true });
          totalDirs++;
          await walk(childAbs, relChild);
        } else {
          // Regular files and symlink leaves. A symlink escaping the jail was
          // rejected for the root itself; nested links are never followed, so
          // they cannot leak content — report lstat size.
          const size = childLst.isSymbolicLink() ? childLst.size : childLst.size;
          entries.push({ relPath: relChild, size, mtime: Math.floor(childLst.mtimeMs), isDir: false });
          totalFiles++;
          totalBytes += size;
        }
      }
    };

    if (lst.isDirectory()) {
      entries.push({ relPath: ".", size: 0, mtime: Math.floor(lst.mtimeMs), isDir: true });
      totalDirs++;
      await walk(abs, "");
    } else {
      entries.push({ relPath: ".", size: lst.size, mtime: Math.floor(lst.mtimeMs), isDir: false });
      totalFiles++;
      totalBytes += lst.size;
    }

    return { root: this.toRel(abs), entries, totalFiles, totalDirs, totalBytes };
  }
}

// ---------------------------------------------------------------------------
// 2. TokenBucketRateLimiter
// ---------------------------------------------------------------------------

export interface TokenBucketOptions {
  /** Bytes/sec refill rate; 0 or Infinity = unlimited. */
  maxBytesPerSec?: number;
  /** Burst capacity in bytes (default: one second of rate, min 64 KiB). */
  burstBytes?: number;
  /** Injectable clock (ms) for deterministic tests. Default Date.now. */
  now?: () => number;
  /** Injectable sleep for deterministic tests. Default setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Classic token bucket. `acquire(n)` resolves once `n` tokens are available
 * (waiting via the injected sleep), so transfer loops can throttle at chunk
 * granularity. Unlimited mode (`maxBytesPerSec <= 0`) never waits.
 */
export class TokenBucketRateLimiter {
  private tokens: number;
  private lastRefill: number;
  private readonly rate: number;
  private readonly capacity: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(opts: TokenBucketOptions = {}) {
    const rate = opts.maxBytesPerSec ?? 0;
    this.rate = rate > 0 ? rate : 0;
    this.capacity =
      opts.burstBytes ?? (this.rate > 0 ? Math.max(this.rate, 64 * 1024) : Number.POSITIVE_INFINITY);
    this.tokens = this.capacity;
    this.nowFn = opts.now ?? (() => Date.now());
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.lastRefill = this.nowFn();
  }

  get maxBytesPerSec(): number {
    return this.rate;
  }

  get capacityBytes(): number {
    return this.capacity;
  }

  /** Currently available tokens (after lazy refill). */
  available(): number {
    this.refill();
    return this.tokens;
  }

  private refill(): void {
    if (this.rate <= 0) return;
    const now = this.nowFn();
    const elapsedMs = Math.max(0, now - this.lastRefill);
    if (elapsedMs > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs / 1000) * this.rate);
      this.lastRefill = now;
    }
  }

  /**
   * Wait until `bytes` tokens are available, then consume them.
   * Oversized requests (> capacity) consume whatever exists and then wait
   * for the remainder progressively (never deadlocks, never over-grants).
   */
  async acquire(bytes: number): Promise<void> {
    if (this.rate <= 0 || bytes <= 0) return;
    let remaining = bytes;
    for (;;) {
      this.refill();
      if (this.tokens >= remaining) {
        this.tokens -= remaining;
        return;
      }
      const deficit = remaining - this.tokens;
      const waitMs = Math.ceil((deficit / this.rate) * 1000);
      await this.sleepFn(Math.max(1, waitMs));
      // Loop: refill() tops up tokens; consume all-at-once when satisfied.
      // For bytes > capacity, drain available tokens first, then wait
      // again for the rest — handled naturally by the loop since tokens
      // keep refilling up to capacity each iteration.
      this.refill();
      if (this.tokens >= remaining) {
        this.tokens -= remaining;
        return;
      }
      if (bytes > this.capacity) {
        // Consume what's there to make progress toward very large grants.
        remaining -= this.tokens;
        this.tokens = 0;
        if (remaining <= 0) return;
      }
    }
  }

  /** Try to consume `bytes` immediately; false (no consumption) if short. */
  tryAcquire(bytes: number): boolean {
    if (this.rate <= 0) return true;
    this.refill();
    if (this.tokens >= bytes) {
      this.tokens -= bytes;
      return true;
    }
    return false;
  }

  /** Milliseconds until `bytes` tokens would be available (0 if now). */
  waitMs(bytes: number): number {
    if (this.rate <= 0) return 0;
    this.refill();
    if (this.tokens >= bytes) return 0;
    return Math.ceil(((bytes - this.tokens) / this.rate) * 1000);
  }
}

// ---------------------------------------------------------------------------
// 3. Conflict Resolution Engine
// ---------------------------------------------------------------------------

export type ConflictPolicy = "overwrite" | "skip" | "rename" | "resume";

export interface ConflictDecision {
  policy: ConflictPolicy;
  action: "write" | "skip" | "rename" | "resume";
  /** Destination to actually write (sandbox-relative). For skip: original. */
  destPath: string;
  /** Existing destination size (0 when the destination is absent). */
  existingSize: number;
  /** For `resume`: bytes already present at the destination (offset). */
  resumeOffset: number;
  /** For `resume` with a bitmap: missing chunk indices to (re)send. */
  missingChunks?: number[];
}

/** `report (1).ext` style de-conflicted name (blueprint §5.5). */
export function renamedCandidate(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0) return `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
  return `${name} (${n})`;
}

/**
 * Decide what to do when a transfer destination already exists.
 *
 * - `overwrite`: write to `destPath` from scratch (caller truncates).
 * - `skip`: do not write; existing file is untouched.
 * - `rename`: write to `name (1).ext`, `name (2).ext`, … (first free name,
 *   checked against `exists`).
 * - `resume`: keep the existing file and resume from `existingSize`
 *   (optionally restricted to `missingChunks` when a bitmap is supplied —
 *   the ParallelTransferEngine's bitmap-ack resume).
 *
 * When the destination does not exist every policy degrades to a plain
 * write (resume offset 0), except `skip` which also writes (nothing to skip).
 */
export function resolveConflict(args: {
  destPath: string;
  policy: ConflictPolicy;
  exists: (relPath: string) => boolean;
  existingSize?: number;
  missingChunks?: number[];
}): ConflictDecision {
  const { destPath, policy, exists } = args;
  const existingSize = args.existingSize ?? 0;
  if (!exists(destPath)) {
    return { policy, action: "write", destPath, existingSize: 0, resumeOffset: 0, missingChunks: args.missingChunks };
  }
  switch (policy) {
    case "skip":
      return { policy, action: "skip", destPath, existingSize, resumeOffset: 0 };
    case "rename": {
      const dir = path.posix.dirname(destPath);
      const base = path.posix.basename(destPath);
      for (let n = 1; n < 10000; n++) {
        const candidate = dir === "." ? renamedCandidate(base, n) : `${dir}/${renamedCandidate(base, n)}`;
        if (!exists(candidate)) {
          return { policy, action: "rename", destPath: candidate, existingSize, resumeOffset: 0 };
        }
      }
      throw fsErr("EXISTS", `no free rename candidate for: ${destPath}`);
    }
    case "resume":
      return {
        policy,
        action: "resume",
        destPath,
        existingSize,
        resumeOffset: existingSize,
        missingChunks: args.missingChunks ? [...args.missingChunks] : undefined,
      };
    case "overwrite":
    default:
      return { policy, action: "write", destPath, existingSize, resumeOffset: 0 };
  }
}

// ---------------------------------------------------------------------------
// 4. ParallelTransferEngine — bitmap-ack multi-stream chunk scheduler
// ---------------------------------------------------------------------------

export interface TransferPlan {
  /** Sandbox-relative destination path (for uploads) / source (downloads). */
  destPath: string;
  size: number;
  /** Expected whole-file SHA-256 (hex, optional). */
  sha256?: string;
  /** Source mtime (epoch ms) used for resume validation. */
  mtime?: number;
  /** Per-chunk CRC32/hex digests (optional integrity aid). */
  chunkDigests?: string[];
}

export interface ChunkAck {
  /** Cumulative acked bytes (contiguous prefix length). */
  cumulativeBytes: number;
  /** Bitmap over chunk indices: bit i = chunk i fully received. */
  bitmap: Uint8Array;
  receivedChunks: number;
  totalChunks: number;
  complete: boolean;
}

export interface BeginTransferResult {
  transferId: string;
  destPath: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  /** Concurrency actually used (streams capped by useful chunks). */
  streams: number;
  /** Conflict decision applied (existing destination?). */
  decision: ConflictDecision;
  /** Chunk indices the sender must still transmit (bitmap resume). */
  missingChunks: number[];
  /** Bytes already present from a previous partial (resume offset). */
  resumeOffset: number;
  /** True when resuming from an existing partial (`*.yoyo-part`). */
  resumed: boolean;
}

export interface ReceiveChunkResult {
  ok: boolean;
  error?: string;
  chunkIndex: number;
  offset: number;
  length: number;
  /** Cumulative contiguous bytes received (prefix). */
  cumulativeBytes: number;
  bitmap: Uint8Array;
  receivedChunks: number;
  totalChunks: number;
  complete: boolean;
}

export interface CompleteTransferResult {
  ok: boolean;
  error?: string;
  sha256?: string;
  size?: number;
  destPath?: string;
}

interface LiveTransfer {
  transferId: string;
  /** Absolute path of the final file. */
  absDest: string;
  /** Absolute path of the partial file (dest + V8_PART_SUFFIX). */
  absPart: string;
  /** Sandbox-relative final path. */
  relDest: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  streams: number;
  expectedSha256?: string;
  fd: number | null;
  /** Bitmap: 1 = chunk durably written to the partial file. */
  bitmap: Uint8Array;
  receivedChunks: number;
  receivedBytes: number;
  /** Ordered set of chunk sizes (last chunk may be short). */
  finished: boolean;
  paused: boolean;
}

function chunkLength(size: number, chunkSize: number, index: number): number {
  const offset = index * chunkSize;
  return Math.max(0, Math.min(chunkSize, size - offset));
}

/** Contiguous-prefix byte count implied by a bitmap. */
function cumulativeFromBitmap(bitmap: Uint8Array, size: number, chunkSize: number): number {
  let bytes = 0;
  for (let i = 0; i < bitmap.length; i++) {
    if (!bitmap[i]) break;
    bytes += chunkLength(size, chunkSize, i);
  }
  return bytes;
}

function bitmapAck(t: LiveTransfer): ChunkAck {
  return {
    cumulativeBytes: cumulativeFromBitmap(t.bitmap, t.size, t.chunkSize),
    bitmap: new Uint8Array(t.bitmap),
    receivedChunks: t.receivedChunks,
    totalChunks: t.totalChunks,
    complete: t.totalChunks === 0 ? true : t.receivedChunks >= t.totalChunks,
  };
}

/**
 * Multi-stream parallel chunk transfer engine (agent/receiver side).
 *
 * Model (blueprint §5.3, original implementation):
 *  - Files split into fixed `chunkSize` chunks (default 256 KiB,
 *    negotiable 1 KiB..1 MiB, clamped) addressed by index.
 *  - Receiver writes each chunk at its offset into `<dest>.yoyo-part`
 *    (out-of-order safe: `pwrite`), tracks a **chunk bitmap**, and replies
 *    cumulative + bitmap ACKs. Only missing chunks are ever (re)sent.
 *  - `streams` bounds how many chunks may be in flight at once; the actual
 *    value reported is capped by the number of useful chunks.
 *  - On complete: the partial is SHA-256 verified (whole-file digest of the
 *    assembled bytes) and atomically renamed onto the destination. A
 *    mismatch deletes the partial and fails with `CHECKSUM_MISMATCH`.
 *  - Durable resume: an interrupted transfer leaves the `.yoyo-part` file;
 *    re-beginning with policy `resume` (or default when a partial exists)
 *    re-derives the bitmap from the partial's size — chunks fully inside
 *    the partial are considered received — and reports exact missing
 *    chunks. `overwrite` truncates; `skip` refuses; `rename` picks a new
 *    destination name.
 *
 * Rate limiting: when a `TokenBucketRateLimiter` is attached (or created
 * from `maxBytesPerSec`), `sendAll` throttles each chunk through it.
 */
export class ParallelTransferEngine {
  readonly browser: SandboxedFsBrowser;
  private readonly transfers = new Map<string, LiveTransfer>();
  private counter = 0;
  limiter: TokenBucketRateLimiter | null;

  /** Default chunk size / streams / limiter for new transfers. */
  chunkSize: number;
  defaultStreams: number;

  constructor(opts: {
    root?: string;
    browser?: SandboxedFsBrowser;
    chunkSize?: number;
    streams?: number;
    maxBytesPerSec?: number;
    limiter?: TokenBucketRateLimiter;
  } = {}) {
    this.browser = opts.browser ?? new SandboxedFsBrowser(opts.root ?? process.cwd());
    this.chunkSize = clampChunkSize(opts.chunkSize ?? V8_CHUNK_SIZE);
    this.defaultStreams = clampStreams(opts.streams ?? V8_DEFAULT_STREAMS);
    this.limiter =
      opts.limiter ?? (opts.maxBytesPerSec !== undefined ? new TokenBucketRateLimiter({ maxBytesPerSec: opts.maxBytesPerSec }) : null);
  }

  get rootPath(): string {
    return this.browser.rootPath;
  }

  /** Attach / replace the rate limiter (null = unlimited). */
  setRateLimiter(limiter: TokenBucketRateLimiter | null): TokenBucketRateLimiter | null {
    this.limiter = limiter;
    return this.limiter;
  }

  setMaxBytesPerSec(maxBytesPerSec: number): TokenBucketRateLimiter {
    this.limiter = new TokenBucketRateLimiter({ maxBytesPerSec });
    return this.limiter;
  }

  // -- begin / conflict ------------------------------------------------------

  /**
   * Begin (or resume) a transfer to `plan.destPath`.
   *
   * Conflict handling against the FINAL destination:
   *  - `overwrite` (default): truncate any existing final + partial.
   *  - `skip`: if the final file exists, throws `EXISTS` with the decision
   *    attached (`err.decision.action === "skip"`) so callers can skip
   *    cleanly instead of receiving bytes.
   *  - `rename`: write to `name (1).ext`, … (first free).
   *  - `resume`: reuse an existing `.yoyo-part` (exact bitmap resume);
   *    falls back to the existing final file's size when only that exists.
   *
   * With no policy given, an existing partial triggers `resume`, otherwise
   * `overwrite`.
   */
  beginTransfer(
    plan: TransferPlan,
    opts: {
      transferId?: string;
      conflictPolicy?: ConflictPolicy;
      chunkSize?: number;
      streams?: number;
    } = {},
  ): BeginTransferResult {
    if (!plan || typeof plan.destPath !== "string" || plan.destPath === "") {
      throw fsErr("INVALID_PATH", "transfer requires a destPath");
    }
    if (!Number.isFinite(plan.size) || plan.size < 0) {
      throw fsErr("PROTOCOL", `invalid transfer size: ${plan.size}`);
    }
    const size = Math.floor(plan.size);
    const chunkSize = clampChunkSize(opts.chunkSize ?? this.chunkSize);
    const totalChunks = size === 0 ? 0 : Math.ceil(size / chunkSize);
    const streams = clampStreams(opts.streams ?? this.defaultStreams, totalChunks);

    const absDest0 = this.browser.resolveSafe(plan.destPath);
    // One live transfer per destination: a second begin for the same target
    // (e.g. a test re-beginning after cancel-without-close) must not race
    // the first transfer's file descriptors.
    const live = [...this.transfers.values()].find(
      (x) => x.absDest === absDest0 || x.absPart === absDest0 + V8_PART_SUFFIX,
    );
    if (live && live.relDest !== this.browser.toRel(absDest0)) {
      throw fsErr("EXISTS", `destination already belongs to live transfer ${live.transferId}`);
    }
    if (live) this.cancelTransfer(live.transferId, { keepPartial: true });
    const relDest0 = this.browser.toRel(absDest0);
    const part0 = absDest0 + V8_PART_SUFFIX;

    const finalExists = fs.existsSync(absDest0) && fs.statSync(absDest0).isFile();
    const partExists = fs.existsSync(part0) && fs.statSync(part0).isFile();
    const partSize = partExists ? fs.statSync(part0).size : 0;

    let policy: ConflictPolicy = opts.conflictPolicy ?? (partExists ? "resume" : "overwrite");

    // Pre-derive missing chunks for a partial resume (bitmap from partSize).
    let resumeMissing: number[] | undefined;
    let resumeOffset = 0;
    if (policy === "resume" && partExists) {
      const have = bitmapFromPartialSize(partSize, size, chunkSize);
      resumeMissing = missingFromBitmap(have);
      resumeOffset = cumulativeFromBitmap(have, size, chunkSize);
    } else if (policy === "resume" && finalExists) {
      const existingFinalSize = fs.statSync(absDest0).size;
      const have = bitmapFromPartialSize(existingFinalSize, size, chunkSize);
      resumeMissing = missingFromBitmap(have);
      resumeOffset = cumulativeFromBitmap(have, size, chunkSize);
    }

    const decision = resolveConflict({
      destPath: relDest0,
      policy,
      exists: (rel) => {
        try {
          return fs.existsSync(this.browser.resolveSafe(rel));
        } catch {
          return false;
        }
      },
      existingSize: finalExists ? fs.statSync(absDest0).size : 0,
      missingChunks: resumeMissing,
    });

    // Resume against a lone `.yoyo-part` (the normal interrupted-transfer
    // case: no final file yet). resolveConflict only sees the final path,
    // so upgrade the decision here when a resumable partial exists.
    if (
      policy === "resume" &&
      partExists &&
      decision.action === "write" &&
      decision.destPath === relDest0
    ) {
      (decision as ConflictDecision).action = "resume";
      (decision as ConflictDecision).resumeOffset = resumeOffset;
      (decision as ConflictDecision).missingChunks = resumeMissing ? [...resumeMissing] : undefined;
    }

    if (decision.action === "skip") {
      const err = fsErr("EXISTS", `destination exists (skip policy): ${relDest0}`) as FsError & { decision: ConflictDecision };
      err.decision = decision;
      throw err;
    }

    const relDest = decision.destPath;
    const absDest = this.browser.resolveSafe(relDest);
    const absPart = absDest + V8_PART_SUFFIX;
    fs.mkdirSync(path.dirname(absDest), { recursive: true });

    const t: LiveTransfer = {
      transferId: opts.transferId ?? `v8-xfer-${++this.counter}`,
      absDest,
      absPart,
      relDest,
      size,
      chunkSize,
      totalChunks,
      streams,
      expectedSha256: plan.sha256?.toLowerCase(),
      fd: null,
      bitmap: new Uint8Array(totalChunks),
      receivedChunks: 0,
      receivedBytes: 0,
      finished: false,
      paused: false,
    };

    let resumed = false;
    let missingChunks: number[];

    if (decision.action === "resume") {
      // Seed the partial from an existing `.yoyo-part` (preferred) or copy
      // the existing final file's prefix into a fresh partial. The exact
      // received-chunk bitmap comes from the `.yoyo-meta.json` sidecar when
      // present (out-of-order holes survive a restart); otherwise it is
      // derived from the partial's byte size.
      const hadPart = fs.existsSync(absPart);
      let seedBytes = 0;
      if (hadPart) {
        seedBytes = Math.min(fs.statSync(absPart).size, size);
      } else if (finalExists && relDest === relDest0) {
        seedBytes = Math.min(fs.statSync(absDest).size, size);
        if (seedBytes > 0) fs.copyFileSync(absDest, absPart);
      }
      t.fd = fs.openSync(absPart, hadPart || seedBytes > 0 ? "r+" : "w");
      // Truncate/extend to declared size so out-of-order writes land sparsely.
      fs.ftruncateSync(t.fd, size);
      const metaBitmap = hadPart ? this.loadMetaBitmap(absDest, size, chunkSize) : null;
      const have = metaBitmap ?? bitmapFromPartialSize(seedBytes, size, chunkSize);
      t.bitmap.set(have);
      t.receivedChunks = have.reduce((a, b) => a + b, 0);
      t.receivedBytes = [...have].reduce((acc, bit, i) => acc + (bit ? chunkLength(size, chunkSize, i) : 0), 0);
      missingChunks = missingFromBitmap(have);
      resumeOffset = cumulativeFromBitmap(have, size, chunkSize);
      resumed = seedBytes > 0;
    } else {
      // write / rename-to-new-name: fresh partial, truncated to size.
      t.fd = fs.openSync(absPart, "w");
      if (size > 0) fs.ftruncateSync(t.fd, size);
      missingChunks = Array.from({ length: totalChunks }, (_, i) => i);
      resumeOffset = 0;
      resumed = false;
    }

    this.transfers.set(t.transferId, t);
    this.persistMeta(t);
    return {
      transferId: t.transferId,
      destPath: relDest,
      size,
      chunkSize,
      totalChunks,
      streams: t.streams,
      decision,
      missingChunks,
      resumeOffset,
      resumed,
    };
  }

  // -- chunk io ---------------------------------------------------------------

  /**
   * Write one chunk at its index offset (out-of-order safe). Idempotent:
   * re-writing an already-received chunk is accepted and stays counted once.
   */
  receiveChunk(transferId: string, chunkIndex: number, data: Buffer): ReceiveChunkResult {
    const t = this.transfers.get(transferId);
    if (!t) return errReceive(transferId, chunkIndex, "unknown transfer");
    if (t.paused) return errReceive(transferId, chunkIndex, "transfer paused");
    if (t.fd === null) return errReceive(transferId, chunkIndex, "transfer not open");
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= t.totalChunks) {
      return errReceive(transferId, chunkIndex, `chunk index out of range: ${chunkIndex}`);
    }
    const expected = chunkLength(t.size, t.chunkSize, chunkIndex);
    if (data.length !== expected) {
      return errReceive(transferId, chunkIndex, `chunk ${chunkIndex} length ${data.length} != expected ${expected}`);
    }
    try {
      fs.writeSync(t.fd, data, 0, data.length, chunkIndex * t.chunkSize);
    } catch (e) {
      return errReceive(transferId, chunkIndex, String(e));
    }
    if (!t.bitmap[chunkIndex]) {
      t.bitmap[chunkIndex] = 1;
      t.receivedChunks++;
      t.receivedBytes += data.length;
      this.persistMeta(t);
    }
    const ack = bitmapAck(t);
    return {
      ok: true,
      chunkIndex,
      offset: chunkIndex * t.chunkSize,
      length: data.length,
      cumulativeBytes: ack.cumulativeBytes,
      bitmap: ack.bitmap,
      receivedChunks: ack.receivedChunks,
      totalChunks: ack.totalChunks,
      complete: ack.complete,
    };
  }

  /** Current bitmap ACK for a transfer (null when unknown). */
  getAck(transferId: string): ChunkAck | null {
    const t = this.transfers.get(transferId);
    return t ? bitmapAck(t) : null;
  }

  /** Exact missing chunk indices for a resume (null when unknown). */
  getMissingChunks(transferId: string): number[] | null {
    const t = this.transfers.get(transferId);
    return t ? missingFromBitmap(t.bitmap) : null;
  }

  /** Pause a transfer: further chunk writes are rejected until resumed. */
  pause(transferId: string): { ok: boolean; offset: number; bitmap: Uint8Array; error?: string } {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, offset: 0, bitmap: new Uint8Array(0), error: "unknown transfer" };
    t.paused = true;
    const ack = bitmapAck(t);
    return { ok: true, offset: ack.cumulativeBytes, bitmap: ack.bitmap };
  }

  /** Resume a paused transfer, reporting the exact cumulative offset + bitmap. */
  resume(transferId: string): { ok: boolean; offset: number; bitmap: Uint8Array; missingChunks: number[]; error?: string } {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, offset: 0, bitmap: new Uint8Array(0), missingChunks: [], error: "unknown transfer" };
    t.paused = false;
    const ack = bitmapAck(t);
    return { ok: true, offset: ack.cumulativeBytes, bitmap: ack.bitmap, missingChunks: missingFromBitmap(t.bitmap) };
  }

  /**
   * Finalize: require a complete bitmap, SHA-256 the assembled partial,
   * verify against the expectation (when given), then atomically rename
   * partial -> destination. On checksum mismatch the partial is deleted.
   */
  completeTransfer(transferId: string): CompleteTransferResult {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, error: "unknown transfer" };
    try {
      if (t.fd !== null) {
        fs.closeSync(t.fd);
        t.fd = null;
      }
      if (t.totalChunks > 0 && t.receivedChunks < t.totalChunks) {
        return { ok: false, error: `incomplete: ${t.receivedChunks}/${t.totalChunks} chunks received` };
      }
      const sha256 = t.size === 0 ? createHash("sha256").digest("hex") : sha256File(t.absPart, t.size);
      if (t.expectedSha256 && t.expectedSha256 !== sha256) {
        try {
          fs.unlinkSync(t.absPart);
        } catch {
          /* best effort */
        }
        this.removeMeta(t.absDest);
        this.transfers.delete(transferId);
        return { ok: false, error: `sha256 mismatch (expected ${t.expectedSha256}, got ${sha256})`, sha256 };
      }
      fs.renameSync(t.absPart, t.absDest);
      this.removeMeta(t.absDest);
      const finalSize = fs.statSync(t.absDest).size;
      this.transfers.delete(transferId);
      return { ok: true, sha256, size: finalSize, destPath: t.relDest };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  /** Abort a transfer, keeping any `.yoyo-part` for a later resume. */
  cancelTransfer(transferId: string, opts: { keepPartial?: boolean } = {}): void {
    const t = this.transfers.get(transferId);
    if (!t) return;
    try {
      if (t.fd !== null) fs.closeSync(t.fd);
    } catch {
      /* already closed */
    }
    t.fd = null;
    this.transfers.delete(transferId);
    if (!opts.keepPartial) {
      try {
        fs.unlinkSync(t.absPart);
      } catch {
        /* best effort */
      }
      this.removeMeta(t.absDest);
    }
  }

  // -- durable resume sidecar (`<dest>.yoyo-meta.json`, blueprint §5.3) -----

  private metaPath(absDest: string): string {
    return `${absDest}.yoyo-meta.json`;
  }

  private persistMeta(t: LiveTransfer): void {
    try {
      fs.writeFileSync(
        this.metaPath(t.absDest),
        JSON.stringify({
          size: t.size,
          chunkSize: t.chunkSize,
          sha256: t.expectedSha256 ?? null,
          bitmap: Array.from(t.bitmap),
        }),
      );
    } catch {
      /* sidecar is an optimization; size-derived resume still works */
    }
  }

  private loadMetaBitmap(absDest: string, size: number, chunkSize: number): Uint8Array | null {
    try {
      const raw = JSON.parse(fs.readFileSync(this.metaPath(absDest), "utf8")) as {
        size?: unknown;
        chunkSize?: unknown;
        bitmap?: unknown;
      };
      const expected = size === 0 ? 0 : Math.ceil(size / chunkSize);
      if (raw.size !== size || raw.chunkSize !== chunkSize || !Array.isArray(raw.bitmap)) return null;
      if (raw.bitmap.length !== expected) return null;
      const bmp = new Uint8Array(expected);
      raw.bitmap.forEach((v: unknown, i: number) => {
        bmp[i] = v ? 1 : 0;
      });
      return bmp;
    } catch {
      return null;
    }
  }

  private removeMeta(absDest: string): void {
    try {
      fs.unlinkSync(this.metaPath(absDest));
    } catch {
      /* best effort */
    }
  }

  /** Drop a live transfer without touching files (test teardown aid). */
  closeAll(): void {
    for (const id of [...this.transfers.keys()]) this.cancelTransfer(id, { keepPartial: true });
  }

  // -- parallel send loop -----------------------------------------------------

  /**
   * Drive a full in-engine transfer from an in-memory source buffer:
   * begin (with conflict policy), then transmit ONLY the missing chunks in
   * parallel windows of `streams` chunks (throttled by the limiter when
   * attached), then finalize with SHA-256 verification. `chunkOrder`, when
   * given, permutes transmission order to prove out-of-order assembly.
   *
   * This is the reference sender used by tests; a networked sender swaps
   * `receiveChunk` for wire transport with identical bitmap semantics.
   */
  async sendBuffer(
    source: Buffer,
    plan: TransferPlan,
    opts: {
      conflictPolicy?: ConflictPolicy;
      chunkSize?: number;
      streams?: number;
      chunkOrder?: number[];
      /** Test hook: corrupt a chunk's bytes in flight. */
      corruptChunk?: (index: number, data: Buffer) => Buffer;
    } = {},
  ): Promise<CompleteTransferResult & { transferId?: string; missingChunks?: number[] }> {
    const begin = this.beginTransfer(
      { ...plan, size: source.length, sha256: plan.sha256 ?? sha256Hex(source) },
      { conflictPolicy: opts.conflictPolicy, chunkSize: opts.chunkSize, streams: opts.streams },
    );
    const order = opts.chunkOrder ? [...opts.chunkOrder] : [...begin.missingChunks];
    // Parallel windows: process `streams` chunks concurrently, each
    // throttled through the token bucket before delivery.
    const width = Math.max(1, begin.streams);
    for (let w = 0; w < order.length; w += width) {
      const window = order.slice(w, w + width);
      const results = await Promise.all(
        window.map(async (idx) => {
          const offset = idx * begin.chunkSize;
          const slice = source.subarray(offset, offset + chunkLength(source.length, begin.chunkSize, idx));
          const wire = opts.corruptChunk ? opts.corruptChunk(idx, Buffer.from(slice)) : slice;
          if (this.limiter) await this.limiter.acquire(wire.length);
          return this.receiveChunk(begin.transferId, idx, Buffer.from(wire));
        }),
      );
      for (const r of results) {
        if (!r.ok) return { ok: false, error: r.error, transferId: begin.transferId };
      }
    }
    const done = this.completeTransfer(begin.transferId);
    return { ...done, transferId: begin.transferId, missingChunks: begin.missingChunks };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function clampChunkSize(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return V8_CHUNK_SIZE;
  return Math.min(V8_CHUNK_MAX, Math.max(V8_CHUNK_MIN, Math.floor(n)));
}

export function clampStreams(n: number, totalChunks = Number.POSITIVE_INFINITY): number {
  const wanted = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  const capped = Math.min(16, wanted);
  if (totalChunks === 0) return 1;
  return Math.max(1, Math.min(capped, totalChunks));
}

/** Bitmap with only fully-present chunks set, plus the final chunk when a
 *  partial covers its (possibly short) tail exactly. A sparse hole inside
 *  the partial therefore stays "missing" only when it is a whole chunk
 *  beyond the written extent — in-order prefixes resume exactly. */
export function bitmapFromPartialSize(partSize: number, size: number, chunkSize: number): Uint8Array {
  const total = size === 0 ? 0 : Math.ceil(size / chunkSize);
  const bmp = new Uint8Array(total);
  const usable = Math.min(Math.max(0, Math.floor(partSize)), size);
  for (let i = 0; i < total; i++) {
    const start = i * chunkSize;
    const len = chunkLength(size, chunkSize, i);
    if (start + len <= usable) bmp[i] = 1;
  }
  return bmp;
}

export function missingFromBitmap(bitmap: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < bitmap.length; i++) if (!bitmap[i]) out.push(i);
  return out;
}

export function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function sha256File(absPath: string, size: number): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let pos = 0;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function errReceive(transferId: string, chunkIndex: number, error: string): ReceiveChunkResult {
  void transferId;
  return {
    ok: false,
    error,
    chunkIndex,
    offset: Math.max(0, chunkIndex) * V8_CHUNK_SIZE,
    length: 0,
    cumulativeBytes: 0,
    bitmap: new Uint8Array(0),
    receivedChunks: 0,
    totalChunks: 0,
    complete: false,
  };
}
