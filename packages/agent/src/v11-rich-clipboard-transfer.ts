/**
 * YoYoRemote v11 — Rich bidirectional clipboard (FormatList/Ask/Confirm/Block
 * wire state machine) + N=4 parallel multi-stream chunked file transfer.
 *
 * Clean-room design from `.re/evidence/v11/05-clipboard-parallel-transfer.md`
 * §5 (functional equivalents of the recovered UU `clipboard.proto` /
 * `rpc_file_transfer.proto` shapes; every constant here is a YoYoRemote
 * choice, not a UU measurement):
 *
 *  - `RichClipboardEngine`: owner advertises `FormatList`, peer lazily
 *    `Ask`s one format, owner `Confirm`s `{blockCount,totalBytes,sha256}`,
 *    then streams chunked `Block`s each acked by `BlockConfirm`. Small text
 *    uses the `TextChangeRequest` fast-path (<= 64 KiB UTF-8).
 *  - Dual echo-loop suppression (surpasses UU's owner/state-only guard):
 *    owner/state suppression while applying a remote update AND a SHA-256
 *    content-hash TTL ring buffer, so A->B->A ping-pong cannot loop.
 *  - Assist/guest privacy default: clipboard sync starts `disabled` in
 *    assist/guest/quick-assist sessions until explicitly toggled on.
 *  - Independent clipboard token-bucket limiter: a 10 MiB PNG paste never
 *    starves file transfers or video (separate bucket from the file one).
 *  - `ParallelChunkedTransferEngine`: N=4 parallel chunked transfer
 *    (256 KiB chunks), per-chunk SHA-256 verification, out-of-order assembly
 *    into a `.yoyopart` temp file + JSON bitmap resume sidecar (a mid-transfer
 *    disconnect resumes from the exact missing-chunk bitmap), atomic rename
 *    on final whole-file SHA-256 match, the four conflict policies
 *    OVERRIDE / DUPLICATE / SKIP / RESUME, a strict path-traversal jail and
 *    its own independent bandwidth limiter.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Constants & small helpers
// ---------------------------------------------------------------------------

/** Max UTF-8 byte length for the clipboard text fast-path (64 KiB). */
export const TEXT_FAST_PATH_MAX_BYTES = 64 * 1024;
/** Default clipboard block size (256 KiB; negotiated range 1 KiB..1 MiB). */
export const CLIPBOARD_BLOCK_SIZE = 256 * 1024;
export const CLIPBOARD_BLOCK_MIN = 1024;
export const CLIPBOARD_BLOCK_MAX = 1024 * 1024;
/** Hard cap for one rich-clipboard payload (10 MiB, retained from v5 agent). */
export const MAX_RICH_CLIPBOARD_BYTES = 10 * 1024 * 1024;
/** The rich-format set advertised in the v11 FormatList. */
export const RICH_CLIPBOARD_FORMATS = [
  "text/plain",
  "text/html",
  "image/png",
  "image/webp",
  "file-list",
] as const;

/** Default parallel-transfer chunk size (256 KiB). */
export const V11_CHUNK_SIZE = 256 * 1024;
export const V11_CHUNK_MIN = 1024;
export const V11_CHUNK_MAX = 1024 * 1024;
/** Default parallel streams per file transfer. */
export const V11_DEFAULT_CONCURRENCY = 4;
/** In-flight partial file suffix (durable resume target). */
export const V11_PART_SUFFIX = ".yoyopart";
/** JSON bitmap resume sidecar suffix (appended after the part suffix). */
export const V11_META_SUFFIX = ".yoyopart.json";

export function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function clampInt(n: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function clampClipboardBlockSize(n?: number): number {
  return clampInt(n ?? CLIPBOARD_BLOCK_SIZE, CLIPBOARD_BLOCK_SIZE, CLIPBOARD_BLOCK_MIN, CLIPBOARD_BLOCK_MAX);
}

export function clampChunkSize(n?: number): number {
  return clampInt(n ?? V11_CHUNK_SIZE, V11_CHUNK_SIZE, V11_CHUNK_MIN, V11_CHUNK_MAX);
}

export function clampConcurrency(n?: number, totalChunks = Number.POSITIVE_INFINITY): number {
  const wanted = clampInt(n ?? V11_DEFAULT_CONCURRENCY, V11_DEFAULT_CONCURRENCY, 1, 16);
  if (totalChunks === 0) return 1;
  return Math.max(1, Math.min(wanted, totalChunks));
}

// ---------------------------------------------------------------------------
// Token-bucket rate limiter (one independent instance per traffic class)
// ---------------------------------------------------------------------------

export interface TokenBucketOptions {
  /** Refill rate in bytes/sec; 0 or omitted = unlimited. */
  bytesPerSec?: number;
  /** Burst capacity in bytes (default: one second of rate, min 64 KiB). */
  burstBytes?: number;
  /** Injectable clock (ms) for deterministic tests. */
  now?: () => number;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Classic token bucket. `acquire(n)` resolves once `n` tokens are available.
 * Clipboard and file traffic each own an instance, so neither can starve
 * the other.
 */
export class TokenBucketLimiter {
  private tokens: number;
  private lastRefill: number;
  private readonly rate: number;
  private readonly capacity: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(opts: TokenBucketOptions = {}) {
    const rate = opts.bytesPerSec ?? 0;
    this.rate = rate > 0 ? rate : 0;
    this.capacity =
      opts.burstBytes ?? (this.rate > 0 ? Math.max(this.rate, 64 * 1024) : Number.POSITIVE_INFINITY);
    this.tokens = this.capacity;
    this.nowFn = opts.now ?? (() => Date.now());
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.lastRefill = this.nowFn();
  }

  get bytesPerSec(): number {
    return this.rate;
  }

  get capacityBytes(): number {
    return this.capacity;
  }

  private refill(): void {
    if (this.rate <= 0) return;
    const now = this.nowFn();
    const elapsed = Math.max(0, now - this.lastRefill);
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + (elapsed / 1000) * this.rate);
      this.lastRefill = now;
    }
  }

  /** Currently available tokens (after lazy refill). */
  available(): number {
    this.refill();
    return this.tokens;
  }

  /** Wait until `bytes` tokens are available, then consume them. */
  async acquire(bytes: number): Promise<void> {
    if (this.rate <= 0 || bytes <= 0) return;
    let remaining = bytes;
    while (remaining > 0) {
      this.refill();
      if (this.tokens >= remaining) {
        this.tokens -= remaining;
        return;
      }
      if (remaining > this.capacity && this.tokens > 0) {
        // Oversized grant: drain what exists, then wait for the rest.
        remaining -= this.tokens;
        this.tokens = 0;
        continue;
      }
      const waitMs = Math.ceil(((remaining - this.tokens) / this.rate) * 1000);
      await this.sleepFn(Math.max(1, waitMs));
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
// Rich clipboard wire types
// ---------------------------------------------------------------------------

export interface ClipboardOleDrop {
  targetX: number;
  targetY: number;
  screenId: number;
}

export interface ClipboardAutoSave {
  destPath: string;
}

export interface ClipboardFormatListMessage {
  kind: "FormatList";
  formats: string[];
  hasAction?: boolean;
  autoSave?: ClipboardAutoSave;
  oleDrop?: ClipboardOleDrop;
  dragDropAction?: string;
}

export interface ClipboardAskMessage {
  kind: "Ask";
  formatName: string;
  blockKey: string;
}

export interface ClipboardConfirmMessage {
  kind: "Confirm";
  blockKey: string;
  blockCount: number;
  totalBytes: number;
  sha256: string;
  chunkSize?: number;
  err?: "CB_FAILED";
}

export interface ClipboardBlockMessage {
  kind: "Block";
  blockKey: string;
  blockId: number;
  data: Buffer;
}

export interface ClipboardBlockConfirmMessage {
  kind: "BlockConfirm";
  blockKey: string;
  blockId: number;
  err?: "CB_FAILED";
}

export interface TextChangeRequestMessage {
  kind: "TextChangeRequest";
  formatId: number;
  text: string;
}

export type RichClipboardMessage =
  | ClipboardFormatListMessage
  | ClipboardAskMessage
  | ClipboardConfirmMessage
  | ClipboardBlockMessage
  | ClipboardBlockConfirmMessage
  | TextChangeRequestMessage;

export type ClipboardSessionKind = "desktop" | "assist" | "guest" | "quick-assist";

export interface RichClipboardStats {
  suppressedDisabled: number;
  suppressedOwnerState: number;
  suppressedHashEcho: number;
  suppressedTooLargeFastPath: number;
  appliedRemote: number;
  sentTextFastPath: number;
  blocksSent: number;
  blocksReceived: number;
  blockErrors: number;
}

interface OutboundSession {
  formatName: string;
  data: Buffer;
  blockCount: number;
  acked: Set<number>;
  failed: boolean;
}

interface InboundSession {
  formatName: string;
  blockCount: number;
  totalBytes: number;
  sha256: string;
  chunkSize: number;
  chunks: Map<number, Buffer>;
  complete: boolean;
  failed: boolean;
}

export interface RichClipboardOptions {
  /** Session kind; assist/guest/quick-assist default sync to disabled. */
  sessionKind?: ClipboardSessionKind;
  /** Explicit enable override (wins over the session-kind default). */
  syncEnabled?: boolean;
  /** Clipboard block size (default 256 KiB, clamped 1 KiB..1 MiB). */
  chunkSize?: number;
  /** Independent clipboard traffic limiter (created from maxBytesPerSec if omitted). */
  limiter?: TokenBucketLimiter;
  clipboardBytesPerSec?: number;
  /** Per-payload cap refused at Ask time (default 10 MiB). */
  maxBytes?: number;
  /** SHA-256 echo ring TTL in ms (default 30 s). */
  hashTtlMs?: number;
  /** SHA-256 echo ring capacity (default 64 entries). */
  hashRingSize?: number;
  /** Injectable clock (ms) for deterministic TTL tests. */
  now?: () => number;
  /** Fired synchronously while a remote update is being applied. */
  onRemoteApplied?: (formatName: string, data: Buffer) => void;
  /** Prefix for generated block keys / engine identity in logs. */
  idPrefix?: string;
}

/**
 * Rich clipboard engine: one endpoint of the FormatList -> Ask -> Confirm ->
 * Block/BlockConfirm state machine, plus the <=64 KiB text fast-path, dual
 * (owner/state + SHA-256 ring) echo suppression, assist-mode privacy gate
 * and its own token-bucket limiter.
 */
export class RichClipboardEngine {
  readonly sessionKind: ClipboardSessionKind;
  /** Independent clipboard-traffic token bucket (never shared with files). */
  readonly clipboardLimiter: TokenBucketLimiter;
  readonly chunkSize: number;
  readonly maxBytes: number;

  private enabled: boolean;
  private readonly explicitSync: boolean | undefined;
  private readonly content = new Map<string, Buffer>();
  private readonly outbound = new Map<string, OutboundSession>();
  private readonly inbound = new Map<string, InboundSession>();
  private offeredFormats: string[] = [];
  private blockSeq = 0;
  private applyingRemote = false;
  private readonly nowFn: () => number;
  private readonly hashTtlMs: number;
  private readonly hashRingSize: number;
  private readonly hashRing: Array<{ sha256: string; expiresAt: number }> = [];
  private readonly onRemoteAppliedCb?: (formatName: string, data: Buffer) => void;
  private readonly idPrefix: string;
  private readonly counters: RichClipboardStats = {
    suppressedDisabled: 0,
    suppressedOwnerState: 0,
    suppressedHashEcho: 0,
    suppressedTooLargeFastPath: 0,
    appliedRemote: 0,
    sentTextFastPath: 0,
    blocksSent: 0,
    blocksReceived: 0,
    blockErrors: 0,
  };

  constructor(opts: RichClipboardOptions = {}) {
    this.sessionKind = opts.sessionKind ?? "desktop";
    this.explicitSync = opts.syncEnabled;
    // Assist-mode privacy default: guest/assist sessions start disabled
    // until the operator explicitly toggles sync on for this session.
    const assistLike =
      this.sessionKind === "assist" || this.sessionKind === "guest" || this.sessionKind === "quick-assist";
    this.enabled = opts.syncEnabled ?? !assistLike;
    this.chunkSize = clampClipboardBlockSize(opts.chunkSize);
    this.maxBytes = opts.maxBytes ?? MAX_RICH_CLIPBOARD_BYTES;
    this.clipboardLimiter =
      opts.limiter ??
      new TokenBucketLimiter({ bytesPerSec: opts.clipboardBytesPerSec ?? 0 });
    this.nowFn = opts.now ?? (() => Date.now());
    this.hashTtlMs = opts.hashTtlMs ?? 30_000;
    this.hashRingSize = Math.max(1, Math.floor(opts.hashRingSize ?? 64));
    this.onRemoteAppliedCb = opts.onRemoteApplied;
    this.idPrefix = opts.idPrefix ?? "cb";
  }

  get stats(): RichClipboardStats {
    return { ...this.counters };
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Explicit per-session clipboard-sync toggle (the assist-mode opt-in). */
  setEnabled(on: boolean): boolean {
    this.enabled = on;
    return this.enabled;
  }

  toggleSync(): boolean {
    return this.setEnabled(!this.enabled);
  }

  /** True while a remote clipboard update is being applied locally. */
  get isApplyingRemote(): boolean {
    return this.applyingRemote;
  }

  // -- SHA-256 echo ring (TTL + bounded FIFO) --------------------------------

  private purgeHashes(): void {
    const now = this.nowFn();
    for (let i = this.hashRing.length - 1; i >= 0; i--) {
      if (this.hashRing[i].expiresAt <= now) this.hashRing.splice(i, 1);
    }
  }

  /** Record a content hash in the echo ring (sent or applied content). */
  rememberContentHash(sha256: string): void {
    this.purgeHashes();
    const existing = this.hashRing.findIndex((e) => e.sha256 === sha256);
    if (existing >= 0) this.hashRing.splice(existing, 1);
    this.hashRing.push({ sha256, expiresAt: this.nowFn() + this.hashTtlMs });
    while (this.hashRing.length > this.hashRingSize) this.hashRing.shift();
  }

  /** True when `sha256` is a live (unexpired) ring entry. */
  isEchoHash(sha256: string): boolean {
    this.purgeHashes();
    return this.hashRing.some((e) => e.sha256 === sha256);
  }

  /** True when `data` hashes to a live ring entry (content we sent/applied). */
  isEcho(data: Buffer | Uint8Array | string): boolean {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    return this.isEchoHash(sha256Hex(bytes));
  }

  /** Number of live hash-ring entries (after expiry purge). */
  hashRingEntries(): number {
    this.purgeHashes();
    return this.hashRing.length;
  }

  // -- local content -----------------------------------------------------------

  /**
   * Store locally-originated clipboard content for a format. Records the
   * content hash so the peer echoing it back is suppressed. Fails closed
   * when sync is disabled (assist/guest default).
   */
  setLocalContent(
    formatName: string,
    data: Buffer | Uint8Array | string,
  ): { ok: boolean; sha256?: string; error?: string } {
    if (!this.enabled) {
      this.counters.suppressedDisabled++;
      return { ok: false, error: "clipboard sync disabled" };
    }
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const sha256 = sha256Hex(buf);
    this.content.set(formatName, buf);
    this.rememberContentHash(sha256);
    return { ok: true, sha256 };
  }

  getLocalContent(formatName: string): Buffer | null {
    return this.content.get(formatName) ?? null;
  }

  listLocalFormats(): string[] {
    return [...this.content.keys()];
  }

  /** Formats from the most recent FormatList this engine received. */
  getOfferedFormats(): string[] {
    return [...this.offeredFormats];
  }

  // -- owner side: FormatList -> Ask -> Confirm -> Blocks ----------------------

  /**
   * Build the FormatList advertisement for current local content
   * (null when disabled or nothing is on the clipboard).
   */
  buildFormatList(
    opts: {
      formats?: string[];
      hasAction?: boolean;
      autoSave?: ClipboardAutoSave;
      oleDrop?: ClipboardOleDrop;
      dragDropAction?: string;
    } = {},
  ): ClipboardFormatListMessage | null {
    if (!this.enabled) {
      this.counters.suppressedDisabled++;
      return null;
    }
    const formats = opts.formats ?? [...this.content.keys()];
    if (formats.length === 0) return null;
    const msg: ClipboardFormatListMessage = {
      kind: "FormatList",
      formats: [...formats],
      hasAction: opts.hasAction ?? false,
    };
    if (opts.autoSave) msg.autoSave = { destPath: opts.autoSave.destPath };
    if (opts.oleDrop) {
      msg.oleDrop = {
        targetX: opts.oleDrop.targetX,
        targetY: opts.oleDrop.targetY,
        screenId: opts.oleDrop.screenId,
      };
    }
    if (opts.dragDropAction) msg.dragDropAction = opts.dragDropAction;
    return msg;
  }

  /**
   * Owner side: answer an Ask. Unknown formats and payloads over the cap
   * are refused with CB_FAILED (never truncated silently).
   */
  handleAsk(ask: ClipboardAskMessage): ClipboardConfirmMessage {
    const fail = (): ClipboardConfirmMessage => ({
      kind: "Confirm",
      blockKey: ask.blockKey,
      blockCount: 0,
      totalBytes: 0,
      sha256: "",
      err: "CB_FAILED",
    });
    if (!this.enabled) {
      this.counters.suppressedDisabled++;
      return fail();
    }
    const data = this.content.get(ask.formatName);
    if (!data) return fail();
    if (data.length > this.maxBytes) return fail();
    const blockCount = data.length === 0 ? 0 : Math.ceil(data.length / this.chunkSize);
    this.outbound.set(ask.blockKey, {
      formatName: ask.formatName,
      data,
      blockCount,
      acked: new Set<number>(),
      failed: false,
    });
    return {
      kind: "Confirm",
      blockKey: ask.blockKey,
      blockCount,
      totalBytes: data.length,
      sha256: sha256Hex(data),
    };
  }

  /** One outbound block by id (null for unknown key / out-of-range id). */
  getBlock(blockKey: string, blockId: number): ClipboardBlockMessage | null {
    const s = this.outbound.get(blockKey);
    if (!s || s.failed) return null;
    if (!Number.isInteger(blockId) || blockId < 0 || blockId >= s.blockCount) return null;
    const start = blockId * this.chunkSize;
    const end = Math.min(s.data.length, start + this.chunkSize);
    return { kind: "Block", blockKey, blockId, data: Buffer.from(s.data.subarray(start, end)) };
  }

  /** All outbound blocks for a confirmed Ask, in blockId order. */
  getAllBlocks(blockKey: string): ClipboardBlockMessage[] {
    const s = this.outbound.get(blockKey);
    if (!s) return [];
    const out: ClipboardBlockMessage[] = [];
    for (let i = 0; i < s.blockCount; i++) {
      const b = this.getBlock(blockKey, i);
      if (b) out.push(b);
    }
    return out;
  }

  /**
   * All outbound blocks, throttled through this engine's independent
   * clipboard token bucket (file/video buckets are unaffected).
   */
  async sendAllBlocks(blockKey: string): Promise<ClipboardBlockMessage[]> {
    const blocks = this.getAllBlocks(blockKey);
    for (const b of blocks) {
      await this.clipboardLimiter.acquire(b.data.length);
      this.counters.blocksSent++;
    }
    return blocks;
  }

  /** Owner side: consume a BlockConfirm ack for an outbound block. */
  handleBlockConfirm(
    confirm: ClipboardBlockConfirmMessage,
  ): { ok: boolean; done: boolean; error?: string } {
    const s = this.outbound.get(confirm.blockKey);
    if (!s) return { ok: false, done: false, error: `unknown blockKey: ${confirm.blockKey}` };
    if (confirm.err === "CB_FAILED") {
      s.failed = true;
      this.counters.blockErrors++;
      return { ok: false, done: false, error: `block ${confirm.blockId} rejected by peer` };
    }
    s.acked.add(confirm.blockId);
    return { ok: true, done: s.acked.size >= s.blockCount };
  }

  // -- receiver side: FormatList -> Ask -> Confirm -> Blocks -------------------

  /**
   * Receiver side: consume a FormatList and lazily Ask for one format
   * (the preferred one when offered, else the first offered format).
   * Returns null when sync is disabled or nothing is offered.
   */
  handleFormatList(
    list: ClipboardFormatListMessage,
    preferredFormat?: string,
  ): ClipboardAskMessage | null {
    if (!this.enabled) {
      this.counters.suppressedDisabled++;
      return null;
    }
    this.offeredFormats = [...list.formats];
    if (list.formats.length === 0) return null;
    const formatName =
      preferredFormat && list.formats.includes(preferredFormat) ? preferredFormat : list.formats[0];
    const blockKey = `${this.idPrefix}-${++this.blockSeq}`;
    const ask = { kind: "Ask" as const, formatName, blockKey };
    this.noteAsk(ask);
    return ask;
  }

  /** Generate a fresh Ask for `formatName` (e.g. after a prior refusal). */
  makeAsk(formatName: string): ClipboardAskMessage {
    return { kind: "Ask", formatName, blockKey: `${this.idPrefix}-${++this.blockSeq}` };
  }

  /** Receiver side: consume the owner's Confirm and open an inbound session. */
  handleConfirm(
    confirm: ClipboardConfirmMessage,
  ): { ok: boolean; error?: string } {
    if (!this.enabled) {
      this.counters.suppressedDisabled++;
      return { ok: false, error: "clipboard sync disabled" };
    }
    if (confirm.err === "CB_FAILED") {
      this.counters.blockErrors++;
      return { ok: false, error: "owner refused format with CB_FAILED" };
    }
    if (this.inbound.has(confirm.blockKey)) {
      this.counters.blockErrors++;
      return { ok: false, error: `duplicate blockKey: ${confirm.blockKey}` };
    }
    if (!Number.isFinite(confirm.totalBytes) || confirm.totalBytes < 0 || confirm.totalBytes > this.maxBytes) {
      this.counters.blockErrors++;
      return { ok: false, error: `payload exceeds maxBytes (${this.maxBytes})` };
    }
    const formatName = this.pendingAskFormats.get(confirm.blockKey) ?? this.offeredFormats[0] ?? "application/octet-stream";
    if (
      formatName.startsWith("image/") &&
      formatName !== "image/png" &&
      formatName !== "image/jpeg" &&
      formatName !== "image/webp"
    ) {
      this.counters.blockErrors++;
      return { ok: false, error: `unsupported image mime: ${formatName}` };
    }
    const negotiatedChunkSize =
      typeof confirm.chunkSize === "number" && Number.isFinite(confirm.chunkSize) && confirm.chunkSize > 0
        ? clampClipboardBlockSize(confirm.chunkSize)
        : this.chunkSize;
    this.inbound.set(confirm.blockKey, {
      formatName,
      blockCount: confirm.blockCount,
      totalBytes: confirm.totalBytes,
      sha256: confirm.sha256.toLowerCase(),
      chunkSize: negotiatedChunkSize,
      chunks: new Map<number, Buffer>(),
      complete: false,
      failed: false,
    });
    return { ok: true };
  }

  private readonly pendingAskFormats = new Map<string, string>();

  /** Record which format a blockKey was Asked for (called by handleFormatList flow). */
  noteAsk(ask: ClipboardAskMessage): void {
    this.pendingAskFormats.set(ask.blockKey, ask.formatName);
  }

  /**
   * Receiver side: consume one Block. Validates blockKey/blockId/length,
   * rejects duplicates and oversized blocks, and on completion verifies
   * the whole-payload SHA-256 before applying (with owner/state + hash
   * suppression armed). Always returns the BlockConfirm to send back.
   */
  handleBlock(block: ClipboardBlockMessage): ClipboardBlockConfirmMessage {
    const ack = (err?: "CB_FAILED"): ClipboardBlockConfirmMessage => ({
      kind: "BlockConfirm",
      blockKey: block.blockKey,
      blockId: block.blockId,
      ...(err ? { err } : {}),
    });
    if (!this.enabled) {
      this.counters.suppressedDisabled++;
      this.counters.blockErrors++;
      return ack("CB_FAILED");
    }
    const s = this.inbound.get(block.blockKey);
    if (!s || s.failed || s.complete) {
      this.counters.blockErrors++;
      return ack("CB_FAILED");
    }
    if (!Number.isInteger(block.blockId) || block.blockId < 0 || block.blockId >= s.blockCount) {
      this.counters.blockErrors++;
      return ack("CB_FAILED");
    }
    const expectedLen =
      block.blockId < s.blockCount - 1
        ? s.chunkSize
        : s.totalBytes - block.blockId * s.chunkSize;
    if (block.data.length !== expectedLen) {
      // Covers both oversized (> negotiated) and short blocks.
      this.counters.blockErrors++;
      return ack("CB_FAILED");
    }
    if (s.chunks.has(block.blockId)) {
      this.counters.blockErrors++;
      return ack("CB_FAILED");
    }
    s.chunks.set(block.blockId, Buffer.from(block.data));
    this.counters.blocksReceived++;
    if (s.chunks.size >= s.blockCount) {
      const parts: Buffer[] = [];
      for (let i = 0; i < s.blockCount; i++) parts.push(s.chunks.get(i) as Buffer);
      const assembled = Buffer.concat(parts);
      if (assembled.length !== s.totalBytes || sha256Hex(assembled) !== s.sha256) {
        s.failed = true;
        this.counters.blockErrors++;
        return ack("CB_FAILED");
      }
      s.complete = true;
      this.applyRemoteContent(s.formatName, assembled);
    }
    return ack();
  }

  /** True when the inbound transfer for `blockKey` completed_sha-verified. */
  isInboundComplete(blockKey: string): boolean {
    return this.inbound.get(blockKey)?.complete ?? false;
  }

  /** Apply remote content under the owner/state suppression guard. */
  private applyRemoteContent(formatName: string, data: Buffer): void {
    this.applyingRemote = true;
    try {
      this.content.set(formatName, Buffer.from(data));
      this.rememberContentHash(sha256Hex(data));
      this.counters.appliedRemote++;
      if (this.onRemoteAppliedCb) this.onRemoteAppliedCb(formatName, Buffer.from(data));
    } finally {
      this.applyingRemote = false;
    }
  }

  // -- text fast-path ------------------------------------------------------------

  /**
   * Build a TextChangeRequest for small UTF-8 text (<= 64 KiB). Returns
   * null when disabled or over the fast-path cap (caller falls back to
   * the rich FormatList path). Records the hash so the peer's echo of
   * this text is suppressed on receipt.
   */
  sendTextChange(text: string, formatId = 13): TextChangeRequestMessage | null {
    if (!this.enabled) {
      this.counters.suppressedDisabled++;
      return null;
    }
    if (Buffer.byteLength(text, "utf8") > TEXT_FAST_PATH_MAX_BYTES) {
      this.counters.suppressedTooLargeFastPath++;
      return null;
    }
    const buf = Buffer.from(text, "utf8");
    this.content.set("text/plain", buf);
    this.rememberContentHash(sha256Hex(buf));
    this.counters.sentTextFastPath++;
    return { kind: "TextChangeRequest", formatId, text };
  }

  /**
   * Consume a peer TextChangeRequest. Suppressed (not applied) when sync
   * is disabled, over the fast-path cap, while applying a remote update
   * (owner/state guard), or when the content hash is already in the echo
   * ring — together these make A->B->A infinite ping-pong impossible.
   */
  receiveTextChange(req: TextChangeRequestMessage): {
    applied: boolean;
    suppressed?: string;
    sha256?: string;
  } {
    if (!this.enabled) {
      this.counters.suppressedDisabled++;
      return { applied: false, suppressed: "disabled" };
    }
    if (Buffer.byteLength(req.text, "utf8") > TEXT_FAST_PATH_MAX_BYTES) {
      this.counters.suppressedTooLargeFastPath++;
      return { applied: false, suppressed: "too-large-for-fast-path" };
    }
    if (this.applyingRemote) {
      this.counters.suppressedOwnerState++;
      return { applied: false, suppressed: "owner-state-suppressed" };
    }
    const buf = Buffer.from(req.text, "utf8");
    const sha256 = sha256Hex(buf);
    if (this.isEchoHash(sha256)) {
      this.counters.suppressedHashEcho++;
      return { applied: false, suppressed: "hash-echo-suppressed", sha256 };
    }
    this.applyRemoteContent("text/plain", buf);
    return { applied: true, sha256 };
  }

  // -- local watcher entry point ---------------------------------------------

  /**
   * The local clipboard watcher calls this for every observed change.
   * Dual suppression: while `applyingRemote` is set the change is a
   * self-echo of a remote apply (owner/state guard); when the SHA-256 is
   * already in the TTL ring the content is one we sent or applied
   * (hash guard). Only genuinely new local content forwards.
   */
  notifyLocalChange(
    formatName: string,
    data: Buffer | Uint8Array | string,
  ): { forward: boolean; reason?: string; sha256: string } {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const sha256 = sha256Hex(buf);
    if (!this.enabled) {
      this.counters.suppressedDisabled++;
      return { forward: false, reason: "disabled", sha256 };
    }
    if (this.applyingRemote) {
      this.counters.suppressedOwnerState++;
      return { forward: false, reason: "owner-state-suppressed", sha256 };
    }
    if (this.isEchoHash(sha256)) {
      this.counters.suppressedHashEcho++;
      return { forward: false, reason: "hash-echo-suppressed", sha256 };
    }
    this.content.set(formatName, buf);
    this.rememberContentHash(sha256);
    return { forward: true, sha256 };
  }
}

// ---------------------------------------------------------------------------
// Parallel chunked transfer engine
// ---------------------------------------------------------------------------

export type ConflictPolicy = "OVERRIDE" | "DUPLICATE" | "SKIP" | "RESUME";
export type ConflictAction = "write" | "skip" | "rename" | "resume";

export interface ConflictDecision {
  policy: ConflictPolicy;
  action: ConflictAction;
  /** Sandbox-relative destination actually written (original for skip). */
  destPath: string;
  existingSize: number;
  resumeOffset: number;
  missingChunks?: number[];
}

export type TransferErrorCode = "INVALID_PATH" | "PERMISSION_DENIED" | "EXISTS" | "PROTOCOL" | "CHECKSUM_MISMATCH" | "IO";

export class TransferError extends Error {
  readonly code: TransferErrorCode;
  decision?: ConflictDecision;
  constructor(code: TransferErrorCode, message: string) {
    super(message);
    this.name = "TransferError";
    this.code = code;
  }
}

function txErr(code: TransferErrorCode, message: string): TransferError {
  return new TransferError(code, message);
}

/** Normalize policy spellings (upper UU-style or lowercase) to the v11 union. */
export function normalizeConflictPolicy(input: string | undefined): ConflictPolicy | undefined {
  if (input === undefined) return undefined;
  const up = String(input).toUpperCase();
  if (up === "OVERRIDE" || up === "OVERWRITE") return "OVERRIDE";
  if (up === "DUPLICATE" || up === "RENAME") return "DUPLICATE";
  if (up === "SKIP") return "SKIP";
  if (up === "RESUME") return "RESUME";
  if (up === "UNSPECIFIED") return undefined;
  throw txErr("PROTOCOL", `unknown conflict policy: ${input}`);
}

/** `file (1).ext` style duplicate candidate (blueprint DUPLICATE policy). */
export function duplicateCandidate(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0) return `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
  return `${name} (${n})`;
}

/** Per-chunk SHA-256 hex digests for a source buffer at a given chunk size. */
export function computeChunkSha256(source: Buffer, chunkSize: number): string[] {
  const cs = clampChunkSize(chunkSize);
  const out: string[] = [];
  for (let off = 0; off < source.length; off += cs) {
    out.push(sha256Hex(source.subarray(off, Math.min(source.length, off + cs))));
  }
  return out;
}

export interface TransferPlan {
  /** Sandbox-relative destination path (strictly jailed). */
  destPath: string;
  size: number;
  /** Expected whole-file SHA-256 hex (verified before atomic rename). */
  sha256?: string;
  /** Expected per-chunk SHA-256 hex digests (verified per chunk). */
  chunkSha256?: string[];
  mtime?: number;
}

export interface BeginTransferResult {
  transferId: string;
  destPath: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  concurrency: number;
  decision: ConflictDecision;
  /** Exact chunk indices the sender must still transmit (bitmap resume). */
  missingChunks: number[];
  resumeOffset: number;
  resumed: boolean;
}

export interface ReceiveChunkResult {
  ok: boolean;
  error?: string;
  chunkIndex: number;
  offset: number;
  length: number;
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

export interface PartialInfo {
  exists: boolean;
  destPath: string;
  size: number;
  chunkSize: number;
  sha256: string | null;
  bitmap: number[];
  missingChunks: number[];
  receivedChunks: number;
  totalChunks: number;
}

interface LiveTransfer {
  transferId: string;
  absDest: string;
  absPart: string;
  relDest: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  concurrency: number;
  expectedSha256?: string;
  /** Expected (from plan/sidecar) or learned per-chunk hashes; null = unknown. */
  chunkSha256: Array<string | null>;
  fd: number | null;
  bitmap: Uint8Array;
  receivedChunks: number;
  receivedBytes: number;
}

function chunkLength(size: number, chunkSize: number, index: number): number {
  return Math.max(0, Math.min(chunkSize, size - index * chunkSize));
}

function missingFromBitmap(bitmap: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < bitmap.length; i++) if (!bitmap[i]) out.push(i);
  return out;
}

function cumulativeFromBitmap(bitmap: Uint8Array, size: number, chunkSize: number): number {
  let bytes = 0;
  for (let i = 0; i < bitmap.length; i++) {
    if (!bitmap[i]) break;
    bytes += chunkLength(size, chunkSize, i);
  }
  return bytes;
}

interface MetaSidecar {
  version: 1;
  destPath: string;
  size: number;
  chunkSize: number;
  sha256: string | null;
  chunkSha256: Array<string | null>;
  bitmap: number[];
}

export interface ParallelTransferOptions {
  /** Sandbox root directory (created if missing). */
  root: string;
  chunkSize?: number;
  concurrency?: number;
  /** Independent file-traffic limiter (created from maxBytesPerSec if omitted). */
  limiter?: TokenBucketLimiter;
  maxBytesPerSec?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * N=4 parallel multi-stream chunked transfer engine (receiver side).
 *
 * Chunks are addressed by index, verified by per-chunk SHA-256, and written
 * out-of-order at their offsets into `<dest>.yoyopart`. After every accepted
 * chunk a JSON sidecar (`<dest>.yoyopart.json`) durably records the bitmap,
 * so a mid-transfer disconnect (see `dropConnection`) resumes from the exact
 * missing-chunk list — even from a brand-new engine instance over the same
 * root. Completion verifies the whole-file SHA-256 and atomically renames
 * the part file onto the destination (same directory).
 */
export class ParallelChunkedTransferEngine {
  readonly root: string;
  /** Independent file-traffic token bucket (never shared with clipboard). */
  readonly fileLimiter: TokenBucketLimiter;
  chunkSize: number;
  defaultConcurrency: number;

  private readonly realRoot: string;
  private readonly transfers = new Map<string, LiveTransfer>();
  private counter = 0;
  /** Telemetry from the most recent sendBuffer run. */
  lastSendStats: { peakInFlight: number; windows: number; chunksSent: number } = {
    peakInFlight: 0,
    windows: 0,
    chunksSent: 0,
  };

  constructor(opts: ParallelTransferOptions) {
    if (!opts.root || typeof opts.root !== "string" || opts.root.includes("\0")) {
      throw txErr("INVALID_PATH", "transfer engine requires a root directory");
    }
    this.root = path.resolve(opts.root);
    fs.mkdirSync(this.root, { recursive: true });
    this.realRoot = fs.realpathSync(this.root);
    this.chunkSize = clampChunkSize(opts.chunkSize);
    this.defaultConcurrency = clampConcurrency(opts.concurrency);
    this.fileLimiter =
      opts.limiter ??
      new TokenBucketLimiter({
        bytesPerSec: opts.maxBytesPerSec ?? 0,
        now: opts.now,
        sleep: opts.sleep,
      });
  }

  // -- strict path jail ---------------------------------------------------------

  /**
   * Resolve a client-supplied destination to an absolute path inside the
   * root. Absolute paths, NUL bytes, `..` escapes and symlink escapes are
   * all rejected — zero escape outside the root directory.
   */
  resolveDest(rel: string): string {
    const cleaned = this.cleanDest(rel);
    const abs = path.resolve(this.root, cleaned);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw txErr("PERMISSION_DENIED", `path outside transfer root: ${rel}`);
    }
    this.assertNoSymlinkEscape(abs, rel);
    return abs;
  }

  private cleanDest(rel: string): string {
    const raw = String(rel ?? "");
    if (raw.includes("\0")) throw txErr("INVALID_PATH", "NUL byte in path");
    const norm = raw.replace(/\\/g, "/");
    if (norm.startsWith("/") || /^[A-Za-z]:\//.test(norm) || norm.startsWith("//")) {
      throw txErr("PERMISSION_DENIED", `absolute paths are not allowed: ${rel}`);
    }
    const parts = norm.split("/").filter((p) => p !== "" && p !== ".");
    let depth = 0;
    for (const part of parts) {
      if (part === "..") {
        if (depth === 0) {
          throw txErr("PERMISSION_DENIED", `path traversal outside transfer root: ${rel}`);
        }
        depth--;
      } else {
        depth++;
      }
    }
    const cleaned = parts.join("/");
    if (cleaned === "") throw txErr("INVALID_PATH", `destination must name a file: ${rel}`);
    return cleaned;
  }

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
        throw txErr("PERMISSION_DENIED", `symlink escape blocked: ${rel}`);
      }
      return;
    }
  }

  private toRel(abs: string): string {
    const rel = path.relative(this.root, abs);
    return rel.split(path.sep).join("/");
  }

  private metaPath(absDest: string): string {
    return `${absDest}${V11_META_SUFFIX}`;
  }

  private partPath(absDest: string): string {
    return `${absDest}${V11_PART_SUFFIX}`;
  }

  // -- sidecar --------------------------------------------------------------------

  private loadSidecar(absDest: string): MetaSidecar | null {
    try {
      const raw = JSON.parse(fs.readFileSync(this.metaPath(absDest), "utf8")) as MetaSidecar;
      if (raw.version !== 1 || !Array.isArray(raw.bitmap) || !Array.isArray(raw.chunkSha256)) return null;
      return raw;
    } catch {
      return null;
    }
  }

  private persistSidecar(t: LiveTransfer): void {
    const meta: MetaSidecar = {
      version: 1,
      destPath: t.relDest,
      size: t.size,
      chunkSize: t.chunkSize,
      sha256: t.expectedSha256 ?? null,
      chunkSha256: [...t.chunkSha256],
      bitmap: Array.from(t.bitmap),
    };
    fs.writeFileSync(this.metaPath(t.absDest), JSON.stringify(meta));
  }

  private removeSidecar(absDest: string): void {
    try {
      fs.unlinkSync(this.metaPath(absDest));
    } catch {
      /* best effort */
    }
  }

  /**
   * Inspect a leftover `.yoyopart` + sidecar on disk without opening a live
   * transfer (post-disconnect state, readable by any engine instance).
   */
  inspectPartial(destRel: string): PartialInfo {
    const absDest = this.resolveDest(destRel);
    const relDest = this.toRel(absDest);
    const part = this.partPath(absDest);
    const meta = this.loadSidecar(absDest);
    const partExists = fs.existsSync(part) && fs.statSync(part).isFile();
    if (!meta || !partExists) {
      return {
        exists: false,
        destPath: relDest,
        size: 0,
        chunkSize: this.chunkSize,
        sha256: meta?.sha256 ?? null,
        bitmap: [],
        missingChunks: [],
        receivedChunks: 0,
        totalChunks: 0,
      };
    }
    const bitmap = new Uint8Array(meta.bitmap.map((v) => (v ? 1 : 0)));
    const received = Array.from(bitmap).reduce((a, b) => a + b, 0);
    return {
      exists: true,
      destPath: relDest,
      size: meta.size,
      chunkSize: meta.chunkSize,
      sha256: meta.sha256,
      bitmap: Array.from(bitmap),
      missingChunks: missingFromBitmap(bitmap),
      receivedChunks: received,
      totalChunks: bitmap.length,
    };
  }

  // -- begin / conflict policies ----------------------------------------------------

  /**
   * Begin (or resume) a transfer.
   *
   *  - OVERRIDE: fresh part file; final file replaced atomically on complete.
   *  - DUPLICATE: first free `name (1).ext` destination.
   *  - SKIP: throws TransferError(EXISTS) with `decision.action==="skip"`
   *    when the final file exists.
   *  - RESUME: reuses `.yoyopart` + sidecar when size/chunkSize/sha256 still
   *    match (source changed => fresh restart); reports exact missing chunks.
   *
   * With no policy, an existing part triggers RESUME, otherwise OVERRIDE.
   */
  beginTransfer(
    plan: TransferPlan,
    opts: {
      transferId?: string;
      policy?: ConflictPolicy | string;
      chunkSize?: number;
      concurrency?: number;
    } = {},
  ): BeginTransferResult {
    if (!plan || typeof plan.destPath !== "string" || plan.destPath === "") {
      throw txErr("INVALID_PATH", "transfer requires a destPath");
    }
    if (!Number.isFinite(plan.size) || plan.size < 0) {
      throw txErr("PROTOCOL", `invalid transfer size: ${plan.size}`);
    }
    const size = Math.floor(plan.size);
    const chunkSize = clampChunkSize(opts.chunkSize ?? this.chunkSize);
    const totalChunks = size === 0 ? 0 : Math.ceil(size / chunkSize);
    const concurrency = clampConcurrency(opts.concurrency ?? this.defaultConcurrency, totalChunks);
    const expectedSha256 = plan.sha256?.toLowerCase();

    let absDest = this.resolveDest(plan.destPath);
    let relDest = this.toRel(absDest);

    // One live transfer per destination: re-beginning closes the prior fd
    // (keeping its part file) instead of racing two writers.
    const live = [...this.transfers.values()].find((x) => x.absDest === absDest);
    if (live) this.dropConnection(live.transferId);

    const finalExists = fs.existsSync(absDest) && fs.statSync(absDest).isFile();
    const finalSize0 = finalExists ? fs.statSync(absDest).size : 0;
    const partExists = fs.existsSync(this.partPath(absDest));
    const policy: ConflictPolicy =
      normalizeConflictPolicy(opts.policy) ?? (partExists ? "RESUME" : "OVERRIDE");

    if (policy === "SKIP" && finalExists) {
      const decision: ConflictDecision = {
        policy,
        action: "skip",
        destPath: relDest,
        existingSize: fs.statSync(absDest).size,
        resumeOffset: 0,
      };
      const err = txErr("EXISTS", `destination exists (SKIP policy): ${relDest}`);
      err.decision = decision;
      throw err;
    }

    let action: ConflictAction = "write";
    if (policy === "DUPLICATE") {
      const dir = path.posix.dirname(relDest);
      const base = path.posix.basename(relDest);
      for (let n = 1; n < 10000; n++) {
        const candidate = dir === "." ? duplicateCandidate(base, n) : `${dir}/${duplicateCandidate(base, n)}`;
        const candAbs = this.resolveDest(candidate);
        if (!fs.existsSync(candAbs) && !fs.existsSync(this.partPath(candAbs))) {
          absDest = candAbs;
          relDest = candidate;
          break;
        }
        if (n === 9999) throw txErr("EXISTS", `no free duplicate candidate for: ${plan.destPath}`);
      }
      action = "rename";
    }

    const absPart = this.partPath(absDest);
    const meta = fs.existsSync(absPart) ? this.loadSidecar(absDest) : null;
    const metaUsable =
      policy === "RESUME" &&
      meta !== null &&
      meta.size === size &&
      meta.chunkSize === chunkSize &&
      meta.bitmap.length === totalChunks &&
      (expectedSha256 === undefined || meta.sha256 === null || meta.sha256 === expectedSha256);

    const t: LiveTransfer = {
      transferId: opts.transferId ?? `v11-xfer-${++this.counter}`,
      absDest,
      absPart,
      relDest,
      size,
      chunkSize,
      totalChunks,
      concurrency,
      expectedSha256,
      chunkSha256: new Array<string | null>(totalChunks).fill(null),
      fd: null,
      bitmap: new Uint8Array(totalChunks),
      receivedChunks: 0,
      receivedBytes: 0,
    };
    // Expected per-chunk hashes: plan wins, sidecar fills the rest.
    if (plan.chunkSha256) {
      for (let i = 0; i < Math.min(totalChunks, plan.chunkSha256.length); i++) {
        const h = plan.chunkSha256[i];
        t.chunkSha256[i] = h ? h.toLowerCase() : null;
      }
    }
    if (metaUsable && meta) {
      for (let i = 0; i < totalChunks; i++) {
        if (t.chunkSha256[i] === null) t.chunkSha256[i] = meta.chunkSha256[i] ?? null;
      }
    }

    fs.mkdirSync(path.dirname(absDest), { recursive: true });

    let missingChunks: number[];
    let resumeOffset = 0;
    let resumed = false;
    if (metaUsable && meta) {
      t.fd = fs.openSync(absPart, "r+");
      fs.ftruncateSync(t.fd, size);
      meta.bitmap.forEach((v, i) => {
        t.bitmap[i] = v ? 1 : 0;
      });
      t.receivedChunks = Array.from(t.bitmap).reduce((a, b) => a + b, 0);
      t.receivedBytes = Array.from(t.bitmap).reduce(
        (acc, bit, i) => acc + (bit ? chunkLength(size, chunkSize, i) : 0),
        0,
      );
      missingChunks = missingFromBitmap(t.bitmap);
      resumeOffset = cumulativeFromBitmap(t.bitmap, size, chunkSize);
      resumed = t.receivedChunks > 0;
      action = "resume";
    } else {
      t.fd = fs.openSync(absPart, "w");
      if (size > 0) fs.ftruncateSync(t.fd, size);
      missingChunks = Array.from({ length: totalChunks }, (_, i) => i);
      resumeOffset = 0;
      resumed = false;
      if (policy === "RESUME") action = "resume";
    }

    this.transfers.set(t.transferId, t);
    this.persistSidecar(t);
    const decision: ConflictDecision = {
      policy,
      action,
      destPath: relDest,
      existingSize: policy === "DUPLICATE" ? 0 : finalSize0,
      resumeOffset,
      missingChunks: [...missingChunks],
    };
    return {
      transferId: t.transferId,
      destPath: relDest,
      size,
      chunkSize,
      totalChunks,
      concurrency,
      decision,
      missingChunks,
      resumeOffset,
      resumed,
    };
  }

  // -- chunks -------------------------------------------------------------------

  /**
   * Verify and write one chunk at its offset (out-of-order safe).
   * Per-chunk SHA-256 is checked BEFORE writing: a corrupt chunk is
   * rejected, its bitmap bit stays clear, and the part file is untouched
   * for that chunk. Re-sending an accepted chunk is idempotent.
   */
  receiveChunk(
    transferId: string,
    chunkIndex: number,
    data: Buffer,
    chunkSha256?: string,
  ): ReceiveChunkResult {
    const err = (error: string, offset = 0, bitmap: Uint8Array = new Uint8Array(0)): ReceiveChunkResult => ({
      ok: false,
      error,
      chunkIndex,
      offset,
      length: 0,
      bitmap,
      receivedChunks: 0,
      totalChunks: 0,
      complete: false,
    });
    const t = this.transfers.get(transferId);
    if (!t) return err(`unknown transfer: ${transferId}`);
    if (t.fd === null) return err("transfer not open (disconnected?)", chunkIndex * t.chunkSize, new Uint8Array(t.bitmap));
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= t.totalChunks) {
      return err(`chunk index out of range: ${chunkIndex}`, 0, new Uint8Array(t.bitmap));
    }
    const offset = chunkIndex * t.chunkSize;
    const expectedLen = chunkLength(t.size, t.chunkSize, chunkIndex);
    if (!Buffer.isBuffer(data) || data.length !== expectedLen) {
      return err(
        `chunk ${chunkIndex} length ${data?.length} != expected ${expectedLen}`,
        offset,
        new Uint8Array(t.bitmap),
      );
    }
    const actual = sha256Hex(data);
    const expected = (chunkSha256 ?? t.chunkSha256[chunkIndex] ?? "").toLowerCase() || null;
    if (expected !== null && expected !== actual) {
      return err(
        `CHUNK_CHECKSUM_MISMATCH chunk ${chunkIndex}: expected ${expected}, got ${actual}`,
        offset,
        new Uint8Array(t.bitmap),
      );
    }
    try {
      fs.writeSync(t.fd, data, 0, data.length, offset);
    } catch (e) {
      return err(String(e), offset, new Uint8Array(t.bitmap));
    }
    if (!t.bitmap[chunkIndex]) {
      t.bitmap[chunkIndex] = 1;
      t.receivedChunks++;
      t.receivedBytes += data.length;
    }
    if (t.chunkSha256[chunkIndex] === null) t.chunkSha256[chunkIndex] = actual;
    this.persistSidecar(t);
    return {
      ok: true,
      chunkIndex,
      offset,
      length: data.length,
      bitmap: new Uint8Array(t.bitmap),
      receivedChunks: t.receivedChunks,
      totalChunks: t.totalChunks,
      complete: t.totalChunks > 0 && t.receivedChunks >= t.totalChunks,
    };
  }

  /** Current bitmap state for a live transfer (null when unknown). */
  getTransferState(transferId: string): {
    bitmap: Uint8Array;
    missingChunks: number[];
    receivedChunks: number;
    totalChunks: number;
    complete: boolean;
  } | null {
    const t = this.transfers.get(transferId);
    if (!t) return null;
    return {
      bitmap: new Uint8Array(t.bitmap),
      missingChunks: missingFromBitmap(t.bitmap),
      receivedChunks: t.receivedChunks,
      totalChunks: t.totalChunks,
      complete: t.totalChunks === 0 ? true : t.receivedChunks >= t.totalChunks,
    };
  }

  /**
   * Simulated mid-transfer disconnect: close the fd, drop the live entry,
   * keep `.yoyopart` + sidecar untouched for an exact bitmap resume.
   */
  dropConnection(transferId: string): { ok: boolean; missingChunks: number[]; receivedChunks: number } {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, missingChunks: [], receivedChunks: 0 };
    try {
      if (t.fd !== null) fs.closeSync(t.fd);
    } catch {
      /* already closed */
    }
    t.fd = null;
    const missing = missingFromBitmap(t.bitmap);
    const received = t.receivedChunks;
    this.transfers.delete(transferId);
    return { ok: true, missingChunks: missing, receivedChunks: received };
  }

  /** Alias emphasizing the simulated-disconnect semantics for tests/callers. */
  simulateDisconnect(transferId: string): { ok: boolean; missingChunks: number[]; receivedChunks: number } {
    return this.dropConnection(transferId);
  }

  /**
   * Finalize: require a complete bitmap, verify the whole-file SHA-256 of
   * the assembled part, then atomically rename part -> dest (same dir) and
   * remove the sidecar. A whole-file mismatch keeps part+sidecar so the
   * bad chunk can be re-sent and completion retried.
   */
  completeTransfer(transferId: string): CompleteTransferResult {
    const t = this.transfers.get(transferId);
    if (!t) return { ok: false, error: `unknown transfer: ${transferId}` };
    if (t.totalChunks > 0 && t.receivedChunks < t.totalChunks) {
      return {
        ok: false,
        error: `incomplete: ${t.receivedChunks}/${t.totalChunks} chunks received`,
      };
    }
    try {
      if (t.fd !== null) {
        fs.closeSync(t.fd);
        t.fd = null;
      }
      const sha256 = t.size === 0 ? sha256Hex(Buffer.alloc(0)) : this.sha256File(t.absPart);
      if (t.expectedSha256 && t.expectedSha256 !== sha256) {
        // Keep the part for repair; reopen so chunks can be re-sent.
        t.fd = fs.openSync(t.absPart, "r+");
        return {
          ok: false,
          error: `whole-file SHA-256 mismatch (expected ${t.expectedSha256}, got ${sha256})`,
          sha256,
        };
      }
      fs.renameSync(t.absPart, t.absDest);
      this.removeSidecar(t.absDest);
      const finalSize = fs.statSync(t.absDest).size;
      this.transfers.delete(transferId);
      return { ok: true, sha256, size: finalSize, destPath: t.relDest };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  private sha256File(absPath: string): string {
    const hash = createHash("sha256");
    const fd = fs.openSync(absPath, "r");
    try {
      const buf = Buffer.allocUnsafe(256 * 1024);
      let pos = 0;
      for (;;) {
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

  /** Abort a transfer; deletes part+sidecar unless keepPartial is set. */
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
      this.removeSidecar(t.absDest);
    }
  }

  /** Drop every live transfer, keeping partials (test teardown aid). */
  closeAll(): void {
    for (const id of [...this.transfers.keys()]) this.dropConnection(id);
  }

  // -- parallel sender -----------------------------------------------------------

  /**
   * Drive a full transfer from an in-memory source: begin (conflict policy),
   * transmit ONLY the missing chunks in parallel windows of `concurrency`
   * streams (each throttled through the independent file limiter), verify
   * per-chunk SHA-256 on the receiving side, then finalize with whole-file
   * SHA-256 + atomic rename. `chunkOrder` permutes transmission order to
   * prove out-of-order assembly; `corruptChunk` is a test hook that mutates
   * bytes in flight (the receiver must reject them).
   */
  async sendBuffer(
    source: Buffer,
    opts: {
      destPath: string;
      sha256?: string;
      chunkSha256?: string[];
      policy?: ConflictPolicy | string;
      chunkSize?: number;
      concurrency?: number;
      chunkOrder?: number[];
      corruptChunk?: (index: number, data: Buffer) => Buffer;
    },
  ): Promise<
    CompleteTransferResult & {
      transferId?: string;
      missingChunks?: number[];
      destPathResolved?: string;
      peakInFlight: number;
      windows: number;
    }
  > {
    const chunkSize = clampChunkSize(opts.chunkSize ?? this.chunkSize);
    const chunkSha256 = opts.chunkSha256 ?? computeChunkSha256(source, chunkSize);
    const begin = this.beginTransfer(
      {
        destPath: opts.destPath,
        size: source.length,
        sha256: opts.sha256 ?? sha256Hex(source),
        chunkSha256,
      },
      { policy: opts.policy, chunkSize, concurrency: opts.concurrency },
    );
    const wanted = opts.chunkOrder ? [...opts.chunkOrder] : [...begin.missingChunks];
    const missingSet = new Set(begin.missingChunks);
    const order = wanted.filter((i) => missingSet.has(i));
    for (const i of begin.missingChunks) if (!order.includes(i)) order.push(i);

    const width = Math.max(1, begin.concurrency);
    let inFlight = 0;
    let peak = 0;
    let windows = 0;
    let sent = 0;
    for (let w = 0; w < order.length; w += width) {
      windows++;
      const windowIdx = order.slice(w, w + width);
      const results = await Promise.all(
        windowIdx.map(async (idx) => {
          inFlight++;
          if (inFlight > peak) peak = inFlight;
          try {
            const offset = idx * begin.chunkSize;
            const len = chunkLength(source.length, begin.chunkSize, idx);
            const slice = Buffer.from(source.subarray(offset, offset + len));
            const wire = opts.corruptChunk ? opts.corruptChunk(idx, Buffer.from(slice)) : slice;
            await this.fileLimiter.acquire(wire.length);
            const r = this.receiveChunk(begin.transferId, idx, wire, chunkSha256[idx]);
            if (r.ok) sent++;
            return r;
          } finally {
            inFlight--;
          }
        }),
      );
      for (const r of results) {
        if (!r.ok) {
          this.lastSendStats = { peakInFlight: peak, windows, chunksSent: sent };
          return {
            ok: false,
            error: r.error,
            transferId: begin.transferId,
            missingChunks: begin.missingChunks,
            destPathResolved: begin.destPath,
            peakInFlight: peak,
            windows,
          };
        }
      }
    }
    const done = this.completeTransfer(begin.transferId);
    this.lastSendStats = { peakInFlight: peak, windows, chunksSent: sent };
    return {
      ...done,
      transferId: begin.transferId,
      missingChunks: begin.missingChunks,
      destPathResolved: begin.destPath,
      peakInFlight: peak,
      windows,
    };
  }
}
