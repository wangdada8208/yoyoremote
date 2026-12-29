/**
 * YoYoRemote v5 — File transfer pause/resume + symlink-escape sandbox hardening.
 *
 * Covers:
 *  1. Upload chunk 1 -> pause() -> writeChunk rejected -> resume() exact offset
 *     -> chunk 2 -> complete() -> SHA-256 matches the original full content
 *  2. Download chunk 1 -> pause() -> readChunk returns null -> resume() exact
 *     offset -> download finishes byte-exactly
 *  3. getTransferStatus() / listTransfers() report accurate offset/paused/percent
 *  4. Symlink escape (real symlink to an outside dir) rejected with PERMISSION_DENIED
 *
 * Run: node --test test/v5-file-pause-resume.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, readdirSync, existsSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { CHUNK_SIZE, FileTransferManager } from "../packages/agent/src/files.ts";

const sha256 = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** Deterministic pseudo-random payload, big enough to span several chunks. */
function payloadBytes(n: number): Buffer {
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i++) buf[i] = (i * 31 + 7) & 0xff;
  return buf;
}

function sub(root: string, rel: string): string {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  return p;
}

/**
 * On NFS a deleted-but-still-open file becomes a `.nfsXXXX` silly-rename
 * entry, which makes a plain rmSync fail with ENOTEMPTY/EBUSY. Unlink the
 * leftovers best-effort (ignoring the entries a live fd still holds) so a
 * lingering transfer fd never breaks cleanup.
 */
function rmTree(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* fall through to best-effort cleanup */
  }
  let entries: string[];
  try {
    entries = readdirSync(target);
  } catch {
    return; // already gone
  }
  for (const name of entries) {
    try {
      rmSync(join(target, name), { recursive: true, force: true });
    } catch {
      /* held open by a still-live fd; the OS reclaims it on close */
    }
  }
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

async function withTempDir<T>(fn: (root: string) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "v5-file-pause-"));
  try {
    return await fn(root);
  } finally {
    rmTree(root);
  }
}

// ---------------------------------------------------------------------------
// 1. Upload: pause mid-transfer, resume at the exact offset, verify SHA-256
// ---------------------------------------------------------------------------

test("upload: pause after chunk 1 rejects writes, resume returns exact offset, SHA-256 matches", async () => {
  await withTempDir(async (root) => {
    const mgr = new FileTransferManager(root);
    const relPath = "uploads/paused-upload.bin";
    const full = payloadBytes(CHUNK_SIZE * 2 + 1234);
    const totalSize = full.length;

    mgr.offer({ transferId: "up-1", path: relPath, size: totalSize, sha256: sha256(full), direction: "upload" });
    assert.equal(mgr.accept("up-1").ok, true);

    // Chunk 1
    const chunk1 = full.subarray(0, CHUNK_SIZE);
    assert.equal(mgr.writeChunk("up-1", 0, chunk1).ok, true);

    const statusMid = mgr.getTransferStatus("up-1");
    assert.ok(statusMid, "status must exist mid-transfer");
    assert.equal(statusMid.offset, CHUNK_SIZE);
    assert.equal(statusMid.paused, false);
    assert.equal(statusMid.percent, Math.round((CHUNK_SIZE / totalSize) * 1000) / 10);

    // Pause: every further write must be rejected with "transfer paused"
    const paused = mgr.pause("up-1");
    assert.equal(paused.ok, true);
    assert.equal(paused.state, "paused");
    assert.equal(paused.offset, CHUNK_SIZE, "pause reports the last committed offset");

    const rejected = mgr.writeChunk("up-1", CHUNK_SIZE, full.subarray(CHUNK_SIZE, CHUNK_SIZE + 10));
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, "transfer paused");
    assert.equal(mgr.getTransferStatus("up-1")?.offset, CHUNK_SIZE, "rejected write must not move the offset");

    // Resume: exact byte offset so the sender continues without re-transmitting
    const resumed = mgr.resume("up-1");
    assert.equal(resumed.ok, true);
    assert.equal(resumed.offset, CHUNK_SIZE, "resume must return the exact committed offset");
    assert.equal(mgr.getTransferStatus("up-1")?.paused, false);

    // Chunk 2 (from the resumed offset) + tail
    const rest = full.subarray(CHUNK_SIZE);
    assert.equal(mgr.writeChunk("up-1", resumed.offset, rest).ok, true);
    assert.equal(mgr.getTransferStatus("up-1")?.offset, totalSize);

    const done = await mgr.complete("up-1");
    assert.equal(done.ok, true, done.error);
    assert.equal(done.sha256, sha256(full));

    const onDisk = readFileSync(join(root, relPath));
    assert.equal(onDisk.length, totalSize);
    assert.equal(sha256(onDisk), sha256(full), "assembled file must hash to the original content");
  });
});

test("upload: pausing and resuming across three chunks keeps the byte stream intact", async () => {
  await withTempDir(async (root) => {
    const mgr = new FileTransferManager(root);
    const full = payloadBytes(CHUNK_SIZE * 3 + 17);
    mgr.offer({ transferId: "up-2", path: "uploads/multi.bin", size: full.length, sha256: sha256(full), direction: "upload" });
    mgr.accept("up-2");

    let offset = 0;
    for (let i = 0; i < 3; i++) {
      const slice = full.subarray(offset, offset + CHUNK_SIZE);
      assert.equal(mgr.writeChunk("up-2", offset, slice).ok, true);
      offset += slice.length;
      // pause / reject / resume cycle between chunks
      mgr.pause("up-2");
      assert.equal(mgr.writeChunk("up-2", offset, Buffer.from([0xaa])).error, "transfer paused");
      const r = mgr.resume("up-2");
      assert.equal(r.offset, offset, `resume offset before chunk ${i + 2}`);
      assert.equal(r.offset, offset);
    }
    const tail = full.subarray(offset);
    assert.equal(mgr.writeChunk("up-2", offset, tail).ok, true);

    const done = await mgr.complete("up-2");
    assert.equal(done.ok, true, done.error);
    assert.equal(sha256(readFileSync(join(root, "uploads/multi.bin"))), sha256(full));
  });
});

// ---------------------------------------------------------------------------
// 2. Download: pause returns null from readChunk, resume at exact offset
// ---------------------------------------------------------------------------

test("download: pause makes readChunk return null, resume returns exact offset and finishes", () =>
  withTempDir((root) => {
    const mgr = new FileTransferManager(root);
    const relPath = "downloads/paused-download.bin";
    const full = payloadBytes(CHUNK_SIZE + 999);
    writeFileSync(sub(root, relPath), full);

    mgr.offer({ transferId: "dl-1", path: relPath, size: full.length, direction: "download" });
    assert.equal(mgr.accept("dl-1").ok, true);

    const first = mgr.readChunk("dl-1", 0, CHUNK_SIZE);
    assert.ok(first, "first chunk must be readable");
    assert.equal(first.done, false);
    assert.equal(first.data.length, CHUNK_SIZE);
    assert.equal(first.data.equals(full.subarray(0, CHUNK_SIZE)), true);

    // Pause: readChunk must return null while paused
    const paused = mgr.pause("dl-1");
    assert.equal(paused.ok, true);
    assert.equal(paused.offset, CHUNK_SIZE);
    assert.equal(mgr.readChunk("dl-1", CHUNK_SIZE, 512), null, "readChunk returns null while paused");

    const resumed = mgr.resume("dl-1");
    assert.equal(resumed.ok, true);
    assert.equal(resumed.offset, CHUNK_SIZE, "resume reports the exact byte position");

    // Finish the download from the resumed offset
    let offset = resumed.offset;
    let chunks: Buffer[] = [first.data];
    let done = false;
    while (!done) {
      const res = mgr.readChunk("dl-1", offset, CHUNK_SIZE);
      assert.ok(res, "download must not error after resume");
      chunks.push(res.data);
      offset += res.data.length;
      done = res.done;
      if (chunks.length > 100) throw new Error("download did not terminate");
    }
    assert.equal(offset, full.length);
    assert.equal(sha256(Buffer.concat(chunks)), sha256(full), "downloaded bytes must match the source file");
  }));

test("download: status/listTransfers track read progress and pause state", () =>
  withTempDir((root) => {
    const mgr = new FileTransferManager(root);
    const size = CHUNK_SIZE * 2;
    writeFileSync(sub(root, "downloads/dl2.bin"), payloadBytes(size));

    mgr.offer({ transferId: "dl-2", path: "downloads/dl2.bin", size, direction: "download" });
    mgr.accept("dl-2");

    mgr.readChunk("dl-2", 0, CHUNK_SIZE);
    const mid = mgr.getTransferStatus("dl-2");
    assert.ok(mid);
    assert.equal(mid.transferId, "dl-2");
    assert.equal(mid.direction, "download");
    assert.equal(mid.size, size);
    assert.equal(mid.offset, CHUNK_SIZE);
    assert.equal(mid.paused, false);
    assert.equal(mid.percent, 50);

    mgr.pause("dl-2");
    const paused = mgr.getTransferStatus("dl-2");
    assert.equal(paused?.paused, true);
    assert.equal(paused?.percent, 50);
    mgr.resume("dl-2");
    assert.equal(mgr.getTransferStatus("dl-2")?.paused, false);
  }));

// ---------------------------------------------------------------------------
// 3. Status reporting
// ---------------------------------------------------------------------------

test("getTransferStatus / listTransfers report every active transfer accurately", async () => {
  await withTempDir(async (root) => {
    const mgr = new FileTransferManager(root);
    const sizeA = CHUNK_SIZE + 10;
    const sizeB = CHUNK_SIZE * 2;

    mgr.offer({ transferId: "a", path: "uploads/a.bin", size: sizeA, direction: "upload" });
    mgr.offer({ transferId: "b", path: "uploads/b.bin", size: sizeB, direction: "upload" });
    mgr.accept("a");
    mgr.accept("b");

    assert.equal(mgr.listTransfers().length, 2, "both transfers must be listed while active");
    assert.equal(mgr.getTransferStatus("missing"), null, "unknown ids report null");

    mgr.writeChunk("a", 0, Buffer.alloc(CHUNK_SIZE));
    mgr.writeChunk("b", 0, Buffer.alloc(CHUNK_SIZE));
    mgr.pause("b");

    const a = mgr.getTransferStatus("a")!;
    const b = mgr.getTransferStatus("b")!;
    assert.equal(a.offset, CHUNK_SIZE);
    assert.equal(a.paused, false);
    assert.equal(b.offset, CHUNK_SIZE);
    assert.equal(b.paused, true);
    assert.equal(b.percent, Math.round((CHUNK_SIZE / sizeB) * 1000) / 10);
    assert.ok(a.path.endsWith("a.bin") && b.path.endsWith("b.bin"));
    assert.equal(a.direction, "upload");
    assert.equal(b.direction, "upload");

    // zero-size offer: percent stays 0 until bytes land
    mgr.offer({ transferId: "c", path: "uploads/c.bin", size: 0, direction: "upload" });
    const c = mgr.getTransferStatus("c")!;
    assert.equal(c.percent, 0);
    assert.equal(c.offset, 0);

    mgr.writeChunk("a", CHUNK_SIZE, Buffer.alloc(10));
    await mgr.complete("a");
    assert.equal(mgr.getTransferStatus("a"), null, "completed transfers are dropped");
    assert.equal(mgr.listTransfers().length, 2, "b and c remain");
  });
});

test("pause/resume reject unknown transfer ids without throwing", async () => {
  await withTempDir((root) => {
    const mgr = new FileTransferManager(root);
    assert.equal(mgr.pause("nope").ok, false);
    assert.equal(mgr.resume("nope").ok, false);
    assert.equal(mgr.listTransfers().length, 0);
  });
});

test("a paused transfer blocks writes but resumes cleanly at the committed offset", async () => {
  await withTempDir(async (root) => {
    const mgr = new FileTransferManager(root);
    const body = Buffer.concat([Buffer.from("HEAD"), Buffer.alloc(CHUNK_SIZE)]);
    mgr.offer({ transferId: "up-3", path: "uploads/paused3.bin", size: body.length, sha256: sha256(body), direction: "upload" });
    mgr.accept("up-3");

    assert.equal(mgr.writeChunk("up-3", 0, body.subarray(0, 4)).ok, true);
    mgr.pause("up-3");
    assert.equal(mgr.writeChunk("up-3", 4, body.subarray(4)).error, "transfer paused");
    const r = mgr.resume("up-3");
    assert.equal(r.offset, 4);
    assert.equal(mgr.writeChunk("up-3", r.offset, body.subarray(4)).ok, true);
    assert.equal((await mgr.complete("up-3")).ok, true);
    assert.equal(sha256(readFileSync(join(root, "uploads/paused3.bin"))), sha256(body));
  });
});

// ---------------------------------------------------------------------------
// 4. Symlink hardening
// ---------------------------------------------------------------------------

test("resolveSafe rejects a symlinked path pointing at /etc", () =>
  withTempDir((root) => {
    const mgr = new FileTransferManager(root);
    mkdirSync(join(root, "sub"), { recursive: true });
    symlinkSync("/etc", join(root, "sub", "evil"));

    // Resolving the symlink itself (or anything under it) must be refused
    assert.throws(() => mgr.resolveSafe("sub/evil"), (err: any) => err.code === "PERMISSION_DENIED");
    assert.throws(() => mgr.resolveSafe("sub/evil/passwd"), (err: any) => err.code === "PERMISSION_DENIED");
  }));

test("listDir rejects a symlinked subdirectory pointing outside the sandbox", async () => {
  const root = mkdtempSync(join(tmpdir(), "v5-file-pause-"));
  const outside = mkdtempSync(join(tmpdir(), "v5-outside-"));
  try {
    writeFileSync(join(outside, "secret.txt"), "top secret");
    const mgr = new FileTransferManager(root);
    symlinkSync(outside, join(root, "leak"));

    // resolveSafe refuses the link itself and anything reachable through it
    assert.throws(() => mgr.resolveSafe("leak"), (err: any) => err.code === "PERMISSION_DENIED");
    assert.throws(() => mgr.resolveSafe("leak/secret.txt"), (err: any) => err.code === "PERMISSION_DENIED");
    // listDir surfaces the same PERMISSION_DENIED instead of leaking entries
    await assert.rejects(() => mgr.listDir("leak"), (err: any) => err.code === "PERMISSION_DENIED");
  } finally {
    rmTree(root);
    rmTree(outside);
  }
});

test("offer/write path through a symlinked parent directory is rejected", () =>
  withTempDir((root) => {
    const outside = mkdtempSync(join(tmpdir(), "v5-outside2-"));
    try {
      const mgr = new FileTransferManager(root);
      symlinkSync(outside, join(root, "alias"));
      assert.throws(
        () => mgr.offer({ transferId: "esc", path: "alias/pwned.bin", size: 10, direction: "upload" }),
        (err: any) => err.code === "PERMISSION_DENIED",
      );
      assert.equal(existsSync(join(outside, "pwned.bin")), false, "no file may be written outside the sandbox");
    } finally {
      rmTree(outside);
    }
  }));

test("legitimate in-sandbox symlinks and plain paths still resolve", () =>
  withTempDir((root) => {
    const mgr = new FileTransferManager(root);
    mkdirSync(join(root, "real"), { recursive: true });
    writeFileSync(join(root, "real", "a.txt"), "hello");
    symlinkSync(join(root, "real", "a.txt"), join(root, "link.txt"));
    symlinkSync(join(root, "real"), join(root, "dirlink"));

    assert.ok(mgr.resolveSafe("real/a.txt").startsWith(root));
    assert.ok(mgr.resolveSafe("link.txt").startsWith(root));
    assert.ok(mgr.resolveSafe("dirlink").startsWith(root));
    assert.ok(readlinkSync(join(root, "link.txt")).endsWith("a.txt"));
    assert.ok(existsSync(mgr.resolveSafe("dirlink/a.txt")));
  }));
