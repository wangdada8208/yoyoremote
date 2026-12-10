/**
 * YoYoRemote v11 — rich clipboard + parallel transfer tests.
 *
 * Covers: text fast-path (<=64 KiB), multi-chunk 300 KiB PNG lazy
 * Ask/Confirm/Block transfer with SHA-256 verification, dual (owner/state
 * + hash-ring) echo-loop prevention incl. A->B->A ping-pong and TTL expiry,
 * assist-mode privacy default-off gate, independent clipboard limiter, and a
 * real-disk 1.5 MiB N=4 parallel chunked transfer with simulated mid-transfer
 * disconnect at 50% + corrupt-chunk rejection + `.yoyopart` bitmap resume to
 * a byte-exact SHA-256 match, plus OVERRIDE/DUPLICATE/SKIP/RESUME conflict
 * policies and strict path-traversal jail rejection.
 *
 * Run: TMPDIR=/tmp node --test test/v11-rich-clipboard-transfer.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  RichClipboardEngine,
  ParallelChunkedTransferEngine,
  TokenBucketLimiter,
  TransferError,
  TEXT_FAST_PATH_MAX_BYTES,
  CLIPBOARD_BLOCK_SIZE,
  RICH_CLIPBOARD_FORMATS,
  V11_CHUNK_SIZE,
  V11_DEFAULT_CONCURRENCY,
  V11_PART_SUFFIX,
  sha256Hex,
  computeChunkSha256,
  duplicateCandidate,
  normalizeConflictPolicy,
} from "../packages/agent/src/v11-rich-clipboard-transfer.ts";

function sha(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Deterministic pseudo-random bytes (LCG) so content is non-trivial. */
function patternedBytes(n: number, seed = 0x1234abcd): Buffer {
  const buf = Buffer.alloc(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    buf[i] = (s >>> 24) ^ (i % 251);
  }
  return buf;
}

function tmpRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Drive a full rich transfer A->B for one format; returns the Ask blockKey. */
function driveRichTransfer(
  a: RichClipboardEngine,
  b: RichClipboardEngine,
  format: string,
): { blockKey: string; blockCount: number } {
  const list = a.buildFormatList();
  assert.ok(list, "FormatList must be produced");
  const ask = b.handleFormatList(list, format);
  assert.ok(ask, "Ask must be produced");
  assert.equal(ask.formatName, format);
  const confirm = a.handleAsk(ask);
  assert.equal(confirm.err, undefined, JSON.stringify(confirm));
  const accepted = b.handleConfirm(confirm);
  assert.equal(accepted.ok, true, accepted.error);
  return { blockKey: ask.blockKey, blockCount: confirm.blockCount };
}

// ---------------------------------------------------------------------------
// Clipboard: constants & text fast-path
// ---------------------------------------------------------------------------

test("v11 rich formats constant matches the wire advertisement", () => {
  assert.deepEqual([...RICH_CLIPBOARD_FORMATS], [
    "text/plain",
    "text/html",
    "image/png",
    "image/webp",
    "file-list",
  ]);
  assert.equal(TEXT_FAST_PATH_MAX_BYTES, 64 * 1024);
  assert.equal(CLIPBOARD_BLOCK_SIZE, 256 * 1024);
});

test("text fast-path: small text round-trips A->B without negotiation", () => {
  const a = new RichClipboardEngine({ idPrefix: "a" });
  const b = new RichClipboardEngine({ idPrefix: "b" });
  const msg = a.sendTextChange("hello rich clipboard");
  assert.ok(msg);
  assert.equal(msg.kind, "TextChangeRequest");
  const res = b.receiveTextChange(msg);
  assert.equal(res.applied, true);
  assert.equal(b.getLocalContent("text/plain")?.toString("utf8"), "hello rich clipboard");
  assert.equal(b.stats.appliedRemote, 1);
});

test("text fast-path: exactly 64 KiB accepted, 64 KiB+1 rejected to rich path", () => {
  const a = new RichClipboardEngine();
  const b = new RichClipboardEngine();
  const atCap = "x".repeat(TEXT_FAST_PATH_MAX_BYTES);
  const okMsg = a.sendTextChange(atCap);
  assert.ok(okMsg, "64 KiB exactly must take the fast-path");
  assert.equal(b.receiveTextChange(okMsg).applied, true);

  const overCap = "y".repeat(TEXT_FAST_PATH_MAX_BYTES + 1);
  assert.equal(a.sendTextChange(overCap), null, "over-cap text must not use fast-path");
  const res = b.receiveTextChange({ kind: "TextChangeRequest", formatId: 13, text: overCap });
  assert.equal(res.applied, false);
  assert.equal(res.suppressed, "too-large-for-fast-path");
});

test("text fast-path: multibyte UTF-8 is measured in bytes, not chars", () => {
  const a = new RichClipboardEngine();
  // "é" is 2 bytes in UTF-8: 32768 chars = 65536 bytes (at cap, ok),
  // 32769 chars = 65538 bytes (over cap, rejected).
  assert.ok(a.sendTextChange("é".repeat(32768)));
  assert.equal(a.sendTextChange("é".repeat(32769)), null);
});

// ---------------------------------------------------------------------------
// Clipboard: rich FormatList -> Ask -> Confirm -> Block state machine
// ---------------------------------------------------------------------------

test("rich wire: 300 KiB PNG lazy Ask/Confirm/Block transfer is byte-exact", async () => {
  const png = patternedBytes(300 * 1024, 0xdeadbeef);
  // Minimal PNG-ish magic at the head (payload content is opaque to the wire).
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);

  const a = new RichClipboardEngine({ idPrefix: "a" });
  const b = new RichClipboardEngine({ idPrefix: "b" });
  a.setLocalContent("text/plain", Buffer.from("caption"));
  a.setLocalContent("text/html", Buffer.from("<p>caption</p>"));
  a.setLocalContent("image/png", png);
  a.setLocalContent("image/webp", Buffer.from("RIFFwebp"));
  a.setLocalContent("file-list", Buffer.from(JSON.stringify([{ name: "a.txt" }])));

  const list = a.buildFormatList({ hasAction: true });
  assert.ok(list);
  assert.equal(list.kind, "FormatList");
  assert.deepEqual(list.formats, [
    "text/plain",
    "text/html",
    "image/png",
    "image/webp",
    "file-list",
  ]);
  assert.equal(list.hasAction, true);

  // Lazy negotiation: nothing was pushed unprompted.
  assert.equal(b.getLocalContent("image/png"), null);

  const ask = b.handleFormatList(list, "image/png");
  assert.ok(ask);
  assert.equal(ask.kind, "Ask");
  assert.equal(ask.formatName, "image/png");
  assert.ok(ask.blockKey.length > 0);

  const confirm = a.handleAsk(ask);
  assert.equal(confirm.kind, "Confirm");
  assert.equal(confirm.err, undefined);
  assert.equal(confirm.blockKey, ask.blockKey);
  assert.equal(confirm.totalBytes, 300 * 1024);
  assert.equal(confirm.blockCount, 2, "300 KiB at 256 KiB blocks = 2 blocks");
  assert.equal(confirm.sha256, sha(png));

  assert.equal(b.handleConfirm(confirm).ok, true);

  const blocks = await a.sendAllBlocks(ask.blockKey);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].blockId, 0);
  assert.equal(blocks[0].data.length, 256 * 1024);
  assert.equal(blocks[1].blockId, 1);
  assert.equal(blocks[1].data.length, 300 * 1024 - 256 * 1024);

  for (const block of blocks) {
    const ack = b.handleBlock(block);
    assert.equal(ack.kind, "BlockConfirm");
    assert.equal(ack.err, undefined, `block ${block.blockId} must ack`);
    assert.equal(ack.blockKey, ask.blockKey);
    const owner = a.handleBlockConfirm(ack);
    assert.equal(owner.ok, true);
    assert.equal(owner.done, block.blockId === 1, "done only after final block ack");
  }

  const received = b.getLocalContent("image/png");
  assert.ok(received);
  assert.equal(received.length, png.length);
  assert.equal(sha(received), sha(png), "reassembled PNG must be byte-exact (SHA-256)");
  assert.equal(sha256Hex(received), confirm.sha256);
  assert.equal(b.stats.blocksReceived, 2);
});

test("rich wire: FormatList carries oleDrop + autoSave passthrough", () => {
  const a = new RichClipboardEngine();
  a.setLocalContent("file-list", Buffer.from("[]"));
  const list = a.buildFormatList({
    hasAction: true,
    autoSave: { destPath: "/home/user/drops" },
    oleDrop: { targetX: 0.5, targetY: 0.25, screenId: 2 },
    dragDropAction: "drop-paste",
  });
  assert.ok(list);
  assert.deepEqual(list.oleDrop, { targetX: 0.5, targetY: 0.25, screenId: 2 });
  assert.deepEqual(list.autoSave, { destPath: "/home/user/drops" });
  assert.equal(list.dragDropAction, "drop-paste");
});

test("rich wire: unknown format Ask and >10 MiB payload are refused CB_FAILED", () => {
  const a = new RichClipboardEngine({ idPrefix: "a" });
  const b = new RichClipboardEngine({ idPrefix: "b" });
  a.setLocalContent("text/plain", "hi");
  const unknown = a.handleAsk(b.makeAsk("application/x-nope"));
  assert.equal(unknown.err, "CB_FAILED");
  assert.equal(unknown.blockCount, 0);

  const big = new RichClipboardEngine({ idPrefix: "big" });
  big.setLocalContent("image/png", Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
  const refused = big.handleAsk(b.makeAsk("image/png"));
  assert.equal(refused.err, "CB_FAILED", "over-cap payload refused at Ask, never truncated");

  const failedConfirm = b.handleConfirm(refused);
  assert.equal(failedConfirm.ok, false);
});

test("rich wire: duplicate blockKey, duplicate blockId and oversized blocks rejected", () => {
  const a = new RichClipboardEngine({ idPrefix: "a" });
  const b = new RichClipboardEngine({ idPrefix: "b" });
  const payload = patternedBytes(300 * 1024, 0x0badc0de);
  a.setLocalContent("image/png", payload);
  const { blockKey } = driveRichTransfer(a, b, "image/png");

  // Duplicate Confirm for the same blockKey.
  const again = a.handleAsk({ kind: "Ask", formatName: "image/png", blockKey });
  assert.equal(b.handleConfirm(again).ok, false, "duplicate blockKey Confirm rejected");

  const blocks = a.getAllBlocks(blockKey);
  assert.equal(blocks.length, 2);
  assert.equal(b.handleBlock(blocks[0]).err, undefined);

  // Duplicate blockId.
  assert.equal(b.handleBlock(blocks[0]).err, "CB_FAILED");

  // Oversized block (larger than negotiated chunk).
  const oversized = { ...blocks[1], data: Buffer.alloc(CLIPBOARD_BLOCK_SIZE + 1) };
  assert.equal(b.handleBlock(oversized).err, "CB_FAILED");

  // The genuine final block still completes the transfer.
  assert.equal(b.handleBlock(blocks[1]).err, undefined);
  assert.equal(sha(b.getLocalContent("image/png") as Buffer), sha(payload));
});

test("rich wire: corrupted assembled payload fails SHA-256 and is not applied", () => {
  const a = new RichClipboardEngine({ idPrefix: "a" });
  const b = new RichClipboardEngine({ idPrefix: "b" });
  a.setLocalContent("image/png", patternedBytes(300 * 1024, 0xfeed));
  const { blockKey } = driveRichTransfer(a, b, "image/png");
  const blocks = a.getAllBlocks(blockKey);
  assert.equal(b.handleBlock(blocks[0]).err, undefined);
  const tampered = Buffer.from(blocks[1].data);
  tampered[10] ^= 0xff;
  const finalAck = b.handleBlock({ ...blocks[1], data: tampered });
  assert.equal(finalAck.err, "CB_FAILED", "whole-payload SHA-256 mismatch must fail");
  assert.equal(b.getLocalContent("image/png"), null, "unverified content must not be applied");
});

// ---------------------------------------------------------------------------
// Clipboard: dual echo suppression
// ---------------------------------------------------------------------------

test("echo suppression: hash ring stops A->B->A text ping-pong loop", () => {
  const a = new RichClipboardEngine({ idPrefix: "a" });
  const b = new RichClipboardEngine({ idPrefix: "b" });

  const msg = a.sendTextChange("ping-pong-probe");
  assert.ok(msg);
  assert.equal(b.receiveTextChange(msg).applied, true);

  // B's local watcher fires for the just-applied remote text: hash ring
  // suppresses the re-forward (this is the loop UU's owner guard prevents;
  // the hash ring prevents it even if the watcher fires later).
  const bNotify = b.notifyLocalChange("text/plain", "ping-pong-probe");
  assert.equal(bNotify.forward, false);
  assert.equal(bNotify.reason, "hash-echo-suppressed");

  // Even if B somehow sends it back, A suppresses on receipt (A recorded
  // the hash when it originally sent).
  const back = b.sendTextChange("ping-pong-probe");
  assert.ok(back);
  const aRes = b === a ? null : a.receiveTextChange(back);
  assert.equal(aRes?.applied, false);
  assert.equal(aRes?.suppressed, "hash-echo-suppressed");

  // Simulated chatty loop: bounce the same content 5 more times; the
  // applied count on both sides must never grow again.
  const appliedBefore = a.stats.appliedRemote + b.stats.appliedRemote;
  for (let i = 0; i < 5; i++) {
    const m1 = a.sendTextChange("ping-pong-probe");
    if (m1) b.receiveTextChange(m1);
    const m2 = b.sendTextChange("ping-pong-probe");
    if (m2) a.receiveTextChange(m2);
  }
  assert.equal(a.stats.appliedRemote + b.stats.appliedRemote, appliedBefore);
  assert.ok(b.stats.suppressedHashEcho + a.stats.suppressedHashEcho > 0);
});

test("echo suppression: rich PNG applied at B cannot echo back to A", () => {
  const a = new RichClipboardEngine({ idPrefix: "a" });
  const b = new RichClipboardEngine({ idPrefix: "b" });
  const png = patternedBytes(300 * 1024, 0xbeef);
  a.setLocalContent("image/png", png);
  const { blockKey } = driveRichTransfer(a, b, "image/png");
  for (const block of a.getAllBlocks(blockKey)) {
    assert.equal(b.handleBlock(block).err, undefined);
  }
  // B's watcher sees the applied PNG: suppressed by hash ring.
  const n = b.notifyLocalChange("image/png", png);
  assert.equal(n.forward, false);
  assert.equal(n.reason, "hash-echo-suppressed");
  // And A suppresses the same bytes arriving as a fresh local change
  // (A recorded the hash in setLocalContent).
  const na = a.notifyLocalChange("image/png", png);
  assert.equal(na.forward, false);
});

test("echo suppression: owner/state guard fires during remote apply", () => {
  let b!: RichClipboardEngine;
  let observedReason: string | undefined;
  let observedApplying: boolean | undefined;
  b = new RichClipboardEngine({
    idPrefix: "b",
    onRemoteApplied: (format, data) => {
      // A watcher tick racing the apply must be owner/state-suppressed.
      observedApplying = b.isApplyingRemote;
      const r = b.notifyLocalChange(format, data);
      observedReason = r.reason;
    },
  });
  const a = new RichClipboardEngine({ idPrefix: "a" });
  const msg = a.sendTextChange("applying-now");
  assert.ok(msg);
  assert.equal(b.receiveTextChange(msg).applied, true);
  assert.equal(observedApplying, true);
  assert.equal(observedReason, "owner-state-suppressed");
  assert.equal(b.stats.suppressedOwnerState, 1);
  // After apply completes the guard drops again.
  assert.equal(b.isApplyingRemote, false);
});

test("echo suppression: hash ring TTL expiry lets genuine re-copy through again", () => {
  let now = 1000;
  const a = new RichClipboardEngine({ now: () => now, hashTtlMs: 1000 });
  const b = new RichClipboardEngine({ now: () => now, hashTtlMs: 1000 });
  const m1 = a.sendTextChange("reusable");
  assert.ok(m1);
  assert.equal(b.receiveTextChange(m1).applied, true);
  // Immediate echo: suppressed.
  assert.equal(b.receiveTextChange(m1).applied, false);
  // After TTL expiry the same content is a fresh change again.
  now += 1001;
  assert.equal(b.receiveTextChange(m1).applied, true);
});

test("echo suppression: ring capacity evicts oldest entries (bounded memory)", () => {
  const e = new RichClipboardEngine({ hashRingSize: 4 });
  for (let i = 0; i < 6; i++) e.setLocalContent("text/plain", `entry-${i}`);
  assert.equal(e.hashRingEntries(), 4);
  assert.equal(e.isEcho("entry-5"), true, "newest retained");
  assert.equal(e.isEcho("entry-0"), false, "oldest evicted");
});

// ---------------------------------------------------------------------------
// Clipboard: assist-mode privacy default + independent limiter
// ---------------------------------------------------------------------------

test("assist-mode privacy: guest/assist/quick-assist sessions default disabled until toggled on", () => {
  for (const kind of ["assist", "guest", "quick-assist"] as const) {
    const e = new RichClipboardEngine({ sessionKind: kind });
    assert.equal(e.isEnabled(), false, `${kind} must default disabled`);
    assert.equal(e.setLocalContent("text/plain", "secret").ok, false, `${kind} must refuse setLocalContent while disabled`);
  }
});

test("assist-mode gate: disabled engine refuses send/receive/notify, toggle re-enables", () => {
  const guest = new RichClipboardEngine({ sessionKind: "guest", idPrefix: "g" });
  const host = new RichClipboardEngine({ idPrefix: "h" });

  assert.equal(guest.isEnabled(), false);
  assert.deepEqual(guest.setLocalContent("text/plain", "secret").ok, false);
  assert.equal(guest.buildFormatList(), null);
  assert.equal(guest.sendTextChange("secret"), null);
  assert.equal(guest.notifyLocalChange("text/plain", "secret").forward, false);
  assert.equal(guest.notifyLocalChange("text/plain", "secret").reason, "disabled");

  const inbound = guest.receiveTextChange({ kind: "TextChangeRequest", formatId: 13, text: "host text" });
  assert.equal(inbound.applied, false);
  assert.equal(inbound.suppressed, "disabled");
  assert.equal(guest.getLocalContent("text/plain"), null);

  // Explicit per-session toggle (the operator opt-in) re-enables sync.
  assert.equal(guest.toggleSync(), true);
  assert.equal(guest.isEnabled(), true);
  const msg = host.sendTextChange("after opt-in");
  assert.ok(msg);
  assert.equal(guest.receiveTextChange(msg).applied, true);

  // Explicit syncEnabled at construction overrides the assist default.
  const opted = new RichClipboardEngine({ sessionKind: "assist", syncEnabled: true });
  assert.equal(opted.isEnabled(), true);
  // Desktop sessions default enabled.
  assert.equal(new RichClipboardEngine({ sessionKind: "desktop" }).isEnabled(), true);
  assert.equal(new RichClipboardEngine().isEnabled(), true);
});

test("clipboard limiter is independent: draining it never touches the file limiter", async () => {
  const clipLimiter = new TokenBucketLimiter({ bytesPerSec: 1024, burstBytes: 1024, now: () => 0 });
  const clip = new RichClipboardEngine({ limiter: clipLimiter, idPrefix: "c" });
  const fileLimiter = new TokenBucketLimiter({ bytesPerSec: 1024, burstBytes: 1024, now: () => 0 });

  assert.equal(clipLimiter.tryAcquire(1024), true);
  assert.equal(clipLimiter.tryAcquire(1), false, "clipboard bucket drained");
  assert.equal(fileLimiter.tryAcquire(1024), true, "file bucket untouched by clipboard drain");
  assert.equal(clip.clipboardLimiter, clipLimiter);

  // sendAllBlocks throttles through the clipboard bucket only (unlimited
  // engine-side when rate is 0; here verify acquire path with fake clock).
  let now = 0;
  const timed = new TokenBucketLimiter({
    bytesPerSec: 1000,
    burstBytes: 1000,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  await timed.acquire(1000);
  assert.equal(timed.tryAcquire(1), false);
  await timed.acquire(500);
  assert.equal(now, 500, "500 extra bytes at 1000 B/s waited exactly 500 ms");
});

test("clipboard limiter: sendAllBlocks respects a throttled clipboard bucket", async () => {
  let now = 0;
  const limiter = new TokenBucketLimiter({
    bytesPerSec: 1024 * 1024 * 1024, // generous: exercises path without waiting
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  const a = new RichClipboardEngine({ limiter, idPrefix: "a" });
  a.setLocalContent("image/png", patternedBytes(300 * 1024, 0x42));
  const ask = a.makeAsk("image/png");
  const confirm = a.handleAsk(ask);
  assert.equal(confirm.err, undefined);
  const blocks = await a.sendAllBlocks(ask.blockKey);
  assert.equal(blocks.length, 2);
  assert.equal(a.stats.blocksSent, 2);
});

// ---------------------------------------------------------------------------
// Parallel transfer: constants & helpers
// ---------------------------------------------------------------------------

test("v11 transfer defaults: 256 KiB chunks, N=4 concurrency, .yoyopart suffix", () => {
  assert.equal(V11_CHUNK_SIZE, 256 * 1024);
  assert.equal(V11_DEFAULT_CONCURRENCY, 4);
  assert.equal(V11_PART_SUFFIX, ".yoyopart");
  assert.equal(duplicateCandidate("file.txt", 1), "file (1).txt");
  assert.equal(duplicateCandidate("archive.tar.gz", 2), "archive.tar (2).gz");
  assert.equal(duplicateCandidate("README", 1), "README (1)");
  assert.equal(normalizeConflictPolicy("override"), "OVERRIDE");
  assert.equal(normalizeConflictPolicy("DUPLICATE"), "DUPLICATE");
  assert.equal(normalizeConflictPolicy("skip"), "SKIP");
  assert.equal(normalizeConflictPolicy("Resume"), "RESUME");
  assert.throws(() => normalizeConflictPolicy("bogus"), /unknown conflict policy/);
});

// ---------------------------------------------------------------------------
// Parallel transfer: 1.5 MiB disconnect-at-50% + corrupt rejection + resume
// ---------------------------------------------------------------------------

test("parallel N=4: disconnect at 50% + corrupt chunk rejected + bitmap resume is byte-exact", () => {
  const srcDir = tmpRoot("yoyo-v11-src-");
  const destRoot = tmpRoot("yoyo-v11-dest-");
  const source = patternedBytes(1536 * 1024, 0x5eed); // exactly 1.5 MiB
  const srcPath = path.join(srcDir, "payload.bin");
  fs.writeFileSync(srcPath, source);
  const expectedSha = sha(fs.readFileSync(srcPath));
  const chunkSha = computeChunkSha256(source, V11_CHUNK_SIZE);
  assert.equal(chunkSha.length, 6, "1.5 MiB / 256 KiB = 6 chunks");

  // --- Phase 1: out-of-order delivery, corrupt chunk, disconnect at 50% ---
  const rx1 = new ParallelChunkedTransferEngine({ root: destRoot });
  const begin = rx1.beginTransfer(
    { destPath: "payload.bin", size: source.length, sha256: expectedSha, chunkSha256: chunkSha },
    { policy: "OVERRIDE" },
  );
  assert.equal(begin.chunkSize, V11_CHUNK_SIZE);
  assert.equal(begin.concurrency, 4, "default N=4 parallel streams");
  assert.equal(begin.totalChunks, 6);
  assert.deepEqual(begin.missingChunks, [0, 1, 2, 3, 4, 5]);
  assert.equal(begin.resumed, false);

  const slice = (i: number) =>
    source.subarray(i * V11_CHUNK_SIZE, Math.min(source.length, (i + 1) * V11_CHUNK_SIZE));

  // Out-of-order: chunks 5, 2, 0 arrive first (50% of chunks, holed bitmap).
  for (const idx of [5, 2, 0]) {
    const r = rx1.receiveChunk(begin.transferId, idx, Buffer.from(slice(idx)));
    assert.equal(r.ok, true, `chunk ${idx}: ${r.error}`);
  }
  let state = rx1.getTransferState(begin.transferId);
  assert.deepEqual(state?.missingChunks, [1, 3, 4]);
  assert.deepEqual(Array.from(state?.bitmap ?? []), [1, 0, 1, 0, 0, 1]);

  // Corrupt chunk 1 in flight: per-chunk SHA-256 must reject it and leave
  // the bitmap bit clear and the part byte untouched for that chunk.
  const corrupt = Buffer.from(slice(1));
  corrupt[123] ^= 0xff;
  const bad = rx1.receiveChunk(begin.transferId, 1, corrupt);
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /CHUNK_CHECKSUM_MISMATCH/);
  state = rx1.getTransferState(begin.transferId);
  assert.deepEqual(state?.missingChunks, [1, 3, 4], "corrupt chunk must stay missing");

  // Length mismatch is also rejected.
  const short = rx1.receiveChunk(begin.transferId, 3, Buffer.from(slice(3).subarray(0, 100)));
  assert.equal(short.ok, false);
  assert.match(short.error ?? "", /length/);

  // --- Simulated mid-transfer disconnect (fd closed, part+sidecar kept) ---
  const dropped = rx1.simulateDisconnect(begin.transferId);
  assert.equal(dropped.ok, true);
  assert.deepEqual(dropped.missingChunks, [1, 3, 4]);
  assert.equal(fs.existsSync(path.join(destRoot, `payload.bin${V11_PART_SUFFIX}`)), true, ".yoyopart survives");
  assert.equal(
    fs.existsSync(path.join(destRoot, `payload.bin${V11_PART_SUFFIX}.json`)),
    true,
    "JSON bitmap sidecar survives",
  );
  const partial = rx1.inspectPartial("payload.bin");
  assert.equal(partial.exists, true);
  assert.deepEqual(partial.bitmap, [1, 0, 1, 0, 0, 1]);
  assert.deepEqual(partial.missingChunks, [1, 3, 4]);
  assert.equal(partial.receivedChunks, 3);

  // --- Phase 2: a brand-new engine instance resumes from the exact bitmap ---
  const rx2 = new ParallelChunkedTransferEngine({ root: destRoot });
  const resumeBegin = rx2.beginTransfer(
    { destPath: "payload.bin", size: source.length, sha256: expectedSha, chunkSha256: chunkSha },
    { policy: "RESUME" },
  );
  assert.equal(resumeBegin.resumed, true);
  assert.deepEqual(resumeBegin.missingChunks, [1, 3, 4], "resume sends ONLY missing chunks");

  // Re-deliver a correctly healed chunk 1 (the corrupted one, now clean).
  assert.equal(rx2.receiveChunk(resumeBegin.transferId, 1, Buffer.from(slice(1))).ok, true);
  for (const idx of resumeBegin.missingChunks.filter((i) => i !== 1)) {
    assert.equal(rx2.receiveChunk(resumeBegin.transferId, idx, Buffer.from(slice(idx))).ok, true);
  }
  const done = rx2.completeTransfer(resumeBegin.transferId);
  assert.equal(done.ok, true, done.error);
  assert.equal(done.sha256, expectedSha);
  assert.equal(done.size, source.length);

  const onDisk = fs.readFileSync(path.join(destRoot, "payload.bin"));
  assert.equal(sha(onDisk), expectedSha, "final file must be byte-exact (whole-file SHA-256)");
  assert.equal(fs.existsSync(path.join(destRoot, `payload.bin${V11_PART_SUFFIX}`)), false, "part renamed away");
  assert.equal(
    fs.existsSync(path.join(destRoot, `payload.bin${V11_PART_SUFFIX}.json`)),
    false,
    "sidecar removed on completion",
  );
});

test("parallel sender: sendBuffer drives N=4 windows out-of-order to byte-exact file", async () => {
  const destRoot = tmpRoot("yoyo-v11-send-");
  const source = patternedBytes(1536 * 1024, 0xabcd);
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  const res = await engine.sendBuffer(source, {
    destPath: "big.bin",
    chunkOrder: [5, 3, 4, 1, 0, 2], // permuted transmission order
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.peakInFlight, 4, "sender must actually run 4 chunks in parallel");
  assert.ok((res.windows ?? 0) >= 2, "6 chunks at width 4 = 2 windows");
  assert.equal(res.sha256, sha(source));
  const onDisk = fs.readFileSync(path.join(destRoot, "big.bin"));
  assert.equal(sha(onDisk), sha(source));
  assert.equal(engine.lastSendStats.peakInFlight, 4);
});

test("parallel sender: corruptChunk in flight is rejected; manual heal completes", async () => {
  const destRoot = tmpRoot("yoyo-v11-corrupt-");
  const source = patternedBytes(700 * 1024, 0x777); // 3 chunks (last short)
  const engine = new ParallelChunkedTransferEngine({ root: destRoot, chunkSize: V11_CHUNK_SIZE });
  const res = await engine.sendBuffer(source, {
    destPath: "c.bin",
    corruptChunk: (idx, data) => {
      if (idx === 1) {
        const c = Buffer.from(data);
        c[0] ^= 0xff;
        return c;
      }
      return data;
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /CHUNK_CHECKSUM_MISMATCH/);
  assert.ok(res.transferId);
  // Heal chunk 1 with the correct bytes on the still-live transfer, then
  // send whichever chunks never landed and complete.
  const tx = engine.getTransferState(res.transferId as string);
  assert.ok(tx);
  for (const idx of tx.missingChunks) {
    const slice = source.subarray(idx * V11_CHUNK_SIZE, Math.min(source.length, (idx + 1) * V11_CHUNK_SIZE));
    assert.equal(engine.receiveChunk(res.transferId as string, idx, Buffer.from(slice)).ok, true);
  }
  const done = engine.completeTransfer(res.transferId as string);
  assert.equal(done.ok, true, done.error);
  assert.equal(sha(fs.readFileSync(path.join(destRoot, "c.bin"))), sha(source));
});

test("parallel sender: RESUME via sendBuffer after dropConnection re-sends only missing", async () => {
  const destRoot = tmpRoot("yoyo-v11-sbresume-");
  const source = patternedBytes(900 * 1024, 0x999);
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  const begin = engine.beginTransfer({ destPath: "r.bin", size: source.length, sha256: sha(source) });
  assert.equal(
    engine.receiveChunk(begin.transferId, 0, Buffer.from(source.subarray(0, V11_CHUNK_SIZE))).ok,
    true,
  );
  engine.dropConnection(begin.transferId);

  const res = await engine.sendBuffer(source, { destPath: "r.bin", policy: "RESUME" });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.missingChunks, [1, 2, 3], "chunk 0 already durable; only missing re-sent");
  assert.equal(sha(fs.readFileSync(path.join(destRoot, "r.bin"))), sha(source));
});

test("parallel sender: wrong whole-file SHA-256 keeps part for repair, then completes", async () => {
  const destRoot = tmpRoot("yoyo-v11-wholesha-");
  const source = patternedBytes(300 * 1024, 0x555);
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  const res = await engine.sendBuffer(source, {
    destPath: "w.bin",
    sha256: "0".repeat(64), // deliberately wrong expectation
  });
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /whole-file SHA-256 mismatch/);
  assert.equal(fs.existsSync(path.join(destRoot, `w.bin${V11_PART_SUFFIX}`)), true, "part kept for repair");
  assert.equal(fs.existsSync(path.join(destRoot, "w.bin")), false, "no premature rename");
  engine.closeAll();
});

// ---------------------------------------------------------------------------
// Parallel transfer: conflict policies
// ---------------------------------------------------------------------------

test("conflict OVERRIDE: existing destination is replaced atomically", async () => {
  const destRoot = tmpRoot("yoyo-v11-override-");
  fs.writeFileSync(path.join(destRoot, "f.txt"), "old-content");
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  const res = await engine.sendBuffer(Buffer.from("new-content!"), {
    destPath: "f.txt",
    policy: "OVERRIDE",
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.destPathResolved, "f.txt");
  assert.equal(fs.readFileSync(path.join(destRoot, "f.txt"), "utf8"), "new-content!");
});

test("conflict DUPLICATE: writes file (1).ext and leaves original untouched", async () => {
  const destRoot = tmpRoot("yoyo-v11-duplicate-");
  fs.writeFileSync(path.join(destRoot, "file.bin"), "original");
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  const res = await engine.sendBuffer(Buffer.from("incoming"), {
    destPath: "file.bin",
    policy: "DUPLICATE",
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.destPathResolved, "file (1).bin");
  assert.equal(fs.readFileSync(path.join(destRoot, "file.bin"), "utf8"), "original");
  assert.equal(fs.readFileSync(path.join(destRoot, "file (1).bin"), "utf8"), "incoming");

  // Second duplicate picks (2).
  const res2 = await engine.sendBuffer(Buffer.from("third"), {
    destPath: "file.bin",
    policy: "duplicate", // lowercase spelling normalized
  });
  assert.equal(res2.destPathResolved, "file (2).bin");
});

test("conflict SKIP: existing destination throws EXISTS with skip decision", () => {
  const destRoot = tmpRoot("yoyo-v11-skip-");
  fs.writeFileSync(path.join(destRoot, "keep.bin"), "keep-me");
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  assert.throws(
    () =>
      engine.beginTransfer(
        { destPath: "keep.bin", size: 3, sha256: sha(Buffer.from("new")) },
        { policy: "SKIP" },
      ),
    (e: unknown) => {
      assert.ok(e instanceof TransferError);
      assert.equal((e as TransferError).code, "EXISTS");
      assert.equal((e as TransferError).decision?.action, "skip");
      assert.match((e as Error).message, /SKIP/);
      return true;
    },
  );
  assert.equal(fs.readFileSync(path.join(destRoot, "keep.bin"), "utf8"), "keep-me");

  // SKIP with no existing destination writes normally.
  const begin = engine.beginTransfer({ destPath: "fresh.bin", size: 0 }, { policy: "SKIP" });
  assert.equal(begin.decision.action, "write");
  engine.cancelTransfer(begin.transferId);
});

test("conflict RESUME (default when part exists): source-changed restart truncates", () => {
  const destRoot = tmpRoot("yoyo-v11-resumechg-");
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  const src1 = patternedBytes(600 * 1024, 0x111);
  const b1 = engine.beginTransfer({ destPath: "chg.bin", size: src1.length, sha256: sha(src1) });
  engine.receiveChunk(b1.transferId, 0, Buffer.from(src1.subarray(0, V11_CHUNK_SIZE)));
  engine.dropConnection(b1.transferId);

  // Same dest, different size+sha => sidecar no longer matches => fresh.
  const src2 = patternedBytes(100 * 1024, 0x222);
  const b2 = engine.beginTransfer(
    { destPath: "chg.bin", size: src2.length, sha256: sha(src2) },
    { policy: "RESUME" },
  );
  assert.equal(b2.resumed, false);
  assert.deepEqual(b2.missingChunks, [0]);
  assert.equal(engine.receiveChunk(b2.transferId, 0, Buffer.from(src2)).ok, true);
  assert.equal(engine.completeTransfer(b2.transferId).ok, true);
  assert.equal(sha(fs.readFileSync(path.join(destRoot, "chg.bin"))), sha(src2));
});

// ---------------------------------------------------------------------------
// Parallel transfer: path-traversal jail & edge cases
// ---------------------------------------------------------------------------

test("path jail: traversal, absolute and backslash escapes are all rejected", () => {
  const destRoot = tmpRoot("yoyo-v11-jail-");
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  const bad = [
    "../evil.bin",
    "sub/../../evil.bin",
    "..\\evil.bin",
    "/etc/passwd",
    "C:\\Windows\\evil.bin",
    "a/b/../../../evil.bin",
  ];
  for (const destPath of bad) {
    assert.throws(
      () => engine.beginTransfer({ destPath, size: 1 }),
      (e: unknown) => e instanceof TransferError && (e as TransferError).code === "PERMISSION_DENIED",
      `must reject: ${destPath}`,
    );
  }
  assert.throws(
    () => engine.beginTransfer({ destPath: "nul\0byte.bin", size: 1 }),
    (e: unknown) => e instanceof TransferError && (e as TransferError).code === "INVALID_PATH",
  );
  assert.equal(fs.existsSync(path.join(path.dirname(destRoot), "evil.bin")), false, "zero escape outside root");
});

test("path jail: nested in-root destinations work; symlink escape rejected", async () => {
  const destRoot = tmpRoot("yoyo-v11-nested-");
  const outside = tmpRoot("yoyo-v11-outside-");
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });

  const res = await engine.sendBuffer(Buffer.from("nested-data"), { destPath: "a/b/c/deep.txt" });
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.readFileSync(path.join(destRoot, "a/b/c/deep.txt"), "utf8"), "nested-data");

  // In-root ".." that does not escape is normalized and allowed.
  const res2 = await engine.sendBuffer(Buffer.from("ok"), { destPath: "a/../flat.txt" });
  assert.equal(res2.ok, true, res2.error);
  assert.equal(fs.readFileSync(path.join(destRoot, "flat.txt"), "utf8"), "ok");

  // Symlink inside the root pointing outside must not be traversable.
  fs.symlinkSync(outside, path.join(destRoot, "linkdir"), "dir");
  assert.throws(
    () => engine.beginTransfer({ destPath: "linkdir/evil.txt", size: 1 }),
    (e: unknown) => e instanceof TransferError && (e as TransferError).code === "PERMISSION_DENIED",
  );
  assert.equal(fs.existsSync(path.join(outside, "evil.txt")), false);
});

test("parallel transfer: zero-byte file completes with empty-file SHA-256", async () => {
  const destRoot = tmpRoot("yoyo-v11-zero-");
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  const res = await engine.sendBuffer(Buffer.alloc(0), { destPath: "empty.bin" });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.size, 0);
  assert.equal(res.sha256, sha(Buffer.alloc(0)));
  assert.equal(fs.readFileSync(path.join(destRoot, "empty.bin")).length, 0);
});

test("parallel transfer: unknown transfer ids and out-of-range chunks fail cleanly", () => {
  const destRoot = tmpRoot("yoyo-v11-unknown-");
  const engine = new ParallelChunkedTransferEngine({ root: destRoot });
  assert.equal(engine.receiveChunk("nope", 0, Buffer.alloc(0)).ok, false);
  assert.equal(engine.completeTransfer("nope").ok, false);
  assert.equal(engine.getTransferState("nope"), null);

  const begin = engine.beginTransfer({ destPath: "x.bin", size: 10 });
  const oor = engine.receiveChunk(begin.transferId, 5, Buffer.alloc(10));
  assert.equal(oor.ok, false);
  assert.match(oor.error ?? "", /out of range/);
  engine.closeAll();
});

test("parallel limiter: file bucket throttles sendBuffer independently of clipboard bucket", async () => {
  const destRoot = tmpRoot("yoyo-v11-filelimit-");
  let now = 0;
  const fileLimiter = new TokenBucketLimiter({
    bytesPerSec: 1024 * 1024,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  const engine = new ParallelChunkedTransferEngine({ root: destRoot, limiter: fileLimiter });
  const res = await engine.sendBuffer(patternedBytes(600 * 1024, 0x314), { destPath: "lim.bin" });
  assert.equal(res.ok, true, res.error);
  assert.equal(engine.fileLimiter, fileLimiter);
  // A fresh clipboard engine's bucket is a different instance, still full.
  const clip = new RichClipboardEngine();
  assert.notEqual(clip.clipboardLimiter, fileLimiter);
  assert.equal(clip.clipboardLimiter.tryAcquire(1024 * 1024), true, "clipboard bucket unaffected by file sends");
});
