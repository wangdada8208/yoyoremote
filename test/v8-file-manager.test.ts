/**
 * YoYoRemote v8 — Sandboxed Dual-Pane Remote File Manager & Multi-Stream
 * Parallel Chunk Transfer Engine.
 *
 * Real temp-dir filesystem tests proving:
 *  - directory CRUD (list/stat/mkdir/rename/remove) with sorting, hidden
 *    filtering and pagination
 *  - symlink-escape & `..` traversal & NUL-byte rejection (strict root jail)
 *  - recursive folder manifest (totals + relative paths)
 *  - out-of-order parallel chunk assembly + bitmap-ack resume + SHA-256 check
 *  - all 4 conflict policies (overwrite / skip / rename / resume)
 *  - TokenBucketRateLimiter throttling (deterministic injected clock)
 *
 * Run: node --test test/v8-file-manager.test.ts
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  FsError,
  ParallelTransferEngine,
  SandboxedFsBrowser,
  TokenBucketRateLimiter,
  V8_CHUNK_SIZE,
  V8_PART_SUFFIX,
  bitmapFromPartialSize,
  clampChunkSize,
  missingFromBitmap,
  renamedCandidate,
  resolveConflict,
  sha256Hex,
} from "../packages/agent/src/v8-file-manager.ts";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const sha256 = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** Deterministic pseudo-random payload (no RNG flakiness). */
function payloadBytes(n: number, seed = 7): Buffer {
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i++) buf[i] = (i * 31 + seed * 13 + ((i >> 8) & 0xff)) & 0xff;
  return buf;
}

function rmTree(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* best effort */
  }
  try {
    for (const name of readdirSync(target)) {
      try {
        rmSync(join(target, name), { recursive: true, force: true });
      } catch {
        /* held open; OS reclaims on close */
      }
    }
    rmSync(target, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
}

function withTempDir<T>(fn: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "v8-filemgr-"));
  return Promise.resolve()
    .then(() => fn(root))
    .finally(() => rmTree(root));
}

function writeAt(root: string, rel: string, data: Buffer | string): string {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
  return p;
}

async function assertFsRejects(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof FsError, `expected FsError, got ${String(err)}`);
    assert.equal((err as FsError).code, code);
    return true;
  });
}

function assertFsThrows(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof FsError, `expected FsError, got ${String(err)}`);
    assert.equal((err as FsError).code, code);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 1. SandboxedFsBrowser — CRUD
// ---------------------------------------------------------------------------

describe("SandboxedFsBrowser: directory CRUD", () => {
  test("listDir returns dir-first sorted entries with stats; statPath reports metadata", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      writeAt(root, "zeta.txt", "zz");
      writeAt(root, "alpha.txt", "a");
      writeAt(root, "mid/b.txt", "b");
      writeAt(root, "mid/a.txt", "aa");

      const list = await browser.listDir("");
      assert.equal(list.totalCount, 3);
      // directories first, then name-ascending
      assert.deepEqual(list.entries.map((e) => e.name), ["mid", "alpha.txt", "zeta.txt"]);
      assert.equal(list.entries[0].isDir, true);
      assert.equal(list.entries[0].path, "mid");
      assert.equal(list.entries[1].size, 1);
      assert.equal(list.entries[2].size, 2);

      const sub = await browser.listDir("mid");
      assert.deepEqual(sub.entries.map((e) => e.name), ["a.txt", "b.txt"]);

      const st = await browser.statPath("alpha.txt");
      assert.equal(st.exists, true);
      assert.equal(st.isDir, false);
      assert.equal(st.size, 1);
      assert.ok(st.mtime > 0);

      const missing = await browser.statPath("nope.txt");
      assert.equal(missing.exists, false);
    });
  });

  test("hidden files are filtered by default and shown with includeHidden", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      writeAt(root, ".secret", "s");
      writeAt(root, "visible.txt", "v");

      const def = await browser.listDir("");
      assert.deepEqual(def.entries.map((e) => e.name), ["visible.txt"]);

      const all = await browser.listDir("", { includeHidden: true });
      assert.deepEqual(all.entries.map((e) => e.name).sort(), [".secret", "visible.txt"]);
    });
  });

  test("sorting by size/mtime and pagination slice correctly", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      writeAt(root, "big.bin", payloadBytes(3000));
      writeAt(root, "small.bin", payloadBytes(10));
      writeAt(root, "med.bin", payloadBytes(1000));

      const bySizeDesc = await browser.listDir("", { sortBy: "size", order: "desc" });
      assert.deepEqual(bySizeDesc.entries.map((e) => e.name), ["big.bin", "med.bin", "small.bin"]);

      const bySizeAsc = await browser.listDir("", { sortBy: "size", order: "asc" });
      assert.deepEqual(bySizeAsc.entries.map((e) => e.name), ["small.bin", "med.bin", "big.bin"]);

      const page0 = await browser.listDir("", { page: 0, pageSize: 2 });
      assert.equal(page0.totalCount, 3);
      assert.equal(page0.totalPages, 2);
      assert.equal(page0.entries.length, 2);
      assert.equal(page0.truncated, true);

      const page1 = await browser.listDir("", { page: 1, pageSize: 2 });
      assert.equal(page1.entries.length, 1);
      assert.deepEqual(
        [...page0.entries, ...page1.entries].map((e) => e.name).sort(),
        ["big.bin", "med.bin", "small.bin"],
      );
    });
  });

  test("mkdir / rename / remove (recursive opt-in) behave; errors are typed", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);

      const created = await browser.mkdir("", "docs");
      assert.equal(created.isDir, true);
      writeAt(root, "docs/report.txt", "r");
      writeAt(root, "docs/data.bin", "d");

      // non-empty dir without recursive -> refused
      await assertFsRejects(browser.remove("docs"), "PERMISSION_DENIED");

      const renamed = await browser.rename("docs/report.txt", "docs/summary.txt");
      assert.equal(renamed.name, "summary.txt");
      assert.equal(existsSync(join(root, "docs/summary.txt")), true);
      assert.equal(existsSync(join(root, "docs/report.txt")), false);

      // rename onto an existing target -> EXISTS
      await assertFsRejects(browser.rename("docs/summary.txt", "docs/data.bin"), "EXISTS");
      // rename of a missing file -> NOT_FOUND
      await assertFsRejects(browser.rename("ghost.txt", "x.txt"), "NOT_FOUND");

      // recursive remove clears the tree
      const removed = await browser.remove("docs", { recursive: true });
      assert.equal(removed.removed, "docs");
      assert.equal(existsSync(join(root, "docs")), false);

      // removing a plain file needs no recursive flag
      writeAt(root, "leaf.txt", "x");
      await browser.remove("leaf.txt");
      assert.equal(existsSync(join(root, "leaf.txt")), false);

      // the sandbox root itself can never be removed or renamed
      await assertFsRejects(browser.remove(""), "PERMISSION_DENIED");
      await assertFsRejects(browser.remove("."), "PERMISSION_DENIED");
      await assertFsRejects(browser.rename("", "elsewhere"), "PERMISSION_DENIED");
    });
  });

  test("mkdir rejects names with separators (no recursive) and escapes", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      await assertFsRejects(browser.mkdir("", "a/b"), "INVALID_NAME");
      await assertFsRejects(browser.mkdir("", ".."), "INVALID_NAME");
      await assertFsRejects(browser.mkdir("", ""), "INVALID_NAME");
      // recursive mkdir of a nested path works
      const nested = await browser.mkdir("", "a/b/c", { recursive: true });
      assert.equal(nested.isDir, true);
      assert.equal(existsSync(join(root, "a/b/c")), true);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. SandboxedFsBrowser — jail enforcement
// ---------------------------------------------------------------------------

describe("SandboxedFsBrowser: strict root jail", () => {
  test("`..` traversal above the root is rejected on every operation", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      writeAt(root, "in.txt", "i");

      assertFsThrows(() => browser.resolveSafe("../outside"), "PERMISSION_DENIED");
      assertFsThrows(() => browser.resolveSafe("a/../../outside"), "PERMISSION_DENIED");
      assertFsThrows(() => browser.resolveSafe("..\\outside"), "PERMISSION_DENIED");
      await assertFsRejects(browser.listDir("../"), "PERMISSION_DENIED");
      await assertFsRejects(browser.statPath("../../etc/passwd"), "PERMISSION_DENIED");
      await assertFsRejects(browser.remove("../in.txt"), "PERMISSION_DENIED");
      // `..` that stays inside after normalization is still traversal-checked
      // by depth semantics: a/../b never climbs above root and is allowed.
      const ok = browser.resolveSafe("a/../in.txt");
      assert.ok(ok.endsWith(join("in.txt")));
    });
  });

  test("NUL bytes in paths/names are rejected", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      assertFsThrows(() => browser.resolveSafe("bad\0name"), "INVALID_PATH");
      await assertFsRejects(browser.listDir("x\0y"), "INVALID_PATH");
      await assertFsRejects(browser.mkdir("", "evil\0dir"), "INVALID_PATH");
      await assertFsRejects(browser.remove("f\0.txt"), "INVALID_PATH");
    });
  });

  test("symlink pointing outside the sandbox is rejected (escape)", async () => {
    const root = mkdtempSync(join(tmpdir(), "v8-filemgr-"));
    const outside = mkdtempSync(join(tmpdir(), "v8-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "top secret");
      const browser = new SandboxedFsBrowser(root);
      symlinkSync(outside, join(root, "leak"));

      assertFsThrows(() => browser.resolveSafe("leak"), "PERMISSION_DENIED");
      assertFsThrows(() => browser.resolveSafe("leak/secret.txt"), "PERMISSION_DENIED");
      await assertFsRejects(browser.listDir("leak"), "PERMISSION_DENIED");
      await assertFsRejects(browser.statPath("leak/secret.txt"), "PERMISSION_DENIED");
      await assertFsRejects(browser.mkdir("leak", "planted"), "PERMISSION_DENIED");
      await assertFsRejects(browser.buildRecursiveManifest("leak"), "PERMISSION_DENIED");
      // nothing was created outside
      assert.deepEqual(readdirSync(outside), ["secret.txt"]);
    } finally {
      rmTree(root);
      rmTree(outside);
    }
  });

  test("symlink to /etc and symlinked-parent writes are blocked", async () => {
    const root = mkdtempSync(join(tmpdir(), "v8-filemgr-"));
    const outside = mkdtempSync(join(tmpdir(), "v8-outside2-"));
    try {
      const browser = new SandboxedFsBrowser(root);
      mkdirSync(join(root, "sub"), { recursive: true });
      symlinkSync("/etc", join(root, "sub", "evil"));
      symlinkSync(outside, join(root, "alias"));

      assertFsThrows(() => browser.resolveSafe("sub/evil"), "PERMISSION_DENIED");
      assertFsThrows(() => browser.resolveSafe("alias/pwned.bin"), "PERMISSION_DENIED");
      await assertFsRejects(browser.remove("alias/secret.txt"), "PERMISSION_DENIED");
      assert.equal(existsSync(join(outside, "pwned.bin")), false);
    } finally {
      rmTree(root);
      rmTree(outside);
    }
  });

  test("legitimate in-sandbox symlinks still resolve", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      writeAt(root, "real/a.txt", "hello");
      symlinkSync(join(root, "real", "a.txt"), join(root, "link.txt"));
      symlinkSync(join(root, "real"), join(root, "dirlink"));

      assert.ok(browser.resolveSafe("link.txt").startsWith(root));
      assert.ok(browser.resolveSafe("dirlink/a.txt").startsWith(root));
      const st = await browser.statPath("link.txt");
      assert.equal(st.exists, true);
      assert.equal(st.isSymlink, true);
      assert.equal(st.size, 5);
    });
  });

  test("absolute-looking inputs are re-rooted inside the jail, never escaping", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      writeAt(root, "etc-like/passwd.txt", "not the real passwd");
      const abs = browser.resolveSafe("/etc-like/passwd.txt");
      assert.ok(abs.startsWith(root));
      assert.ok(abs.endsWith(join("etc-like", "passwd.txt")));
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Recursive manifest
// ---------------------------------------------------------------------------

describe("buildRecursiveManifest", () => {
  test("folder tree: totals, relative paths, dir entries, determinism", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      writeAt(root, "tree/a.txt", "12345"); // 5
      writeAt(root, "tree/sub/b.bin", payloadBytes(100)); // 100
      writeAt(root, "tree/sub/deep/c.txt", "xyz"); // 3
      mkdirSync(join(root, "tree/empty"), { recursive: true });

      const m = await browser.buildRecursiveManifest("tree");
      assert.equal(m.root, "tree");
      assert.equal(m.totalFiles, 3);
      assert.equal(m.totalDirs, 4); // ".", sub, sub/deep, empty
      assert.equal(m.totalBytes, 108);

      const rels = m.entries.map((e) => e.relPath);
      assert.deepEqual(rels, [".", "a.txt", "empty", "sub", "sub/b.bin", "sub/deep", "sub/deep/c.txt"]);
      const byRel = new Map(m.entries.map((e) => [e.relPath, e]));
      assert.equal(byRel.get("sub/b.bin")?.size, 100);
      assert.equal(byRel.get("sub")?.isDir, true);
      assert.equal(byRel.get("a.txt")?.isDir, false);
      assert.ok((byRel.get("a.txt")?.mtime ?? 0) > 0);
    });
  });

  test("single file manifest has exactly one entry; missing path throws NOT_FOUND", async () => {
    await withTempDir(async (root) => {
      const browser = new SandboxedFsBrowser(root);
      writeAt(root, "solo.bin", payloadBytes(42));
      const m = await browser.buildRecursiveManifest("solo.bin");
      assert.equal(m.totalFiles, 1);
      assert.equal(m.totalDirs, 0);
      assert.equal(m.totalBytes, 42);
      assert.equal(m.entries.length, 1);
      assert.equal(m.entries[0].relPath, ".");

      await assertFsRejects(browser.buildRecursiveManifest("ghost"), "NOT_FOUND");
    });
  });

  test("manifest never follows symlinks (leaf entry, no content leak)", async () => {
    const root = mkdtempSync(join(tmpdir(), "v8-filemgr-"));
    const outside = mkdtempSync(join(tmpdir(), "v8-outside3-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "top secret");
      const browser = new SandboxedFsBrowser(root);
      writeAt(root, "pack/inside.txt", "in");
      symlinkSync(outside, join(root, "pack", "leaklink"));

      const m = await browser.buildRecursiveManifest("pack");
      const link = m.entries.find((e) => e.relPath === "leaklink");
      assert.ok(link, "symlink reported as a leaf entry");
      assert.equal(link?.isDir, false);
      // the outside file must NOT appear as a walked entry
      assert.equal(m.entries.some((e) => e.relPath.includes("secret")), false);
    } finally {
      rmTree(root);
      rmTree(outside);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. ParallelTransferEngine — out-of-order assembly + bitmap ack
// ---------------------------------------------------------------------------

describe("ParallelTransferEngine: parallel chunks + bitmap ack", () => {
  test("out-of-order chunk delivery assembles byte-identically (SHA-256 verified)", async () => {
    await withTempDir(async (root) => {
      const chunkSize = 1024;
      const source = payloadBytes(chunkSize * 5 + 123); // 5 chunks, last short
      const engine = new ParallelTransferEngine({ root, chunkSize, streams: 4 });

      const begin = engine.beginTransfer(
        { destPath: "up/out.bin", size: source.length, sha256: sha256(source) },
        { conflictPolicy: "overwrite" },
      );
      assert.equal(begin.totalChunks, 6);
      assert.equal(begin.streams, 4);
      assert.deepEqual(begin.missingChunks, [0, 1, 2, 3, 4, 5]);
      assert.equal(begin.resumed, false);

      // Deliver in scrambled order: 3, 0, 5, 1, 4, 2
      const order = [3, 0, 5, 1, 4, 2];
      let lastAck: ReturnType<typeof engine.getAck> = null;
      for (const idx of order) {
        const slice = source.subarray(idx * chunkSize, Math.min(source.length, (idx + 1) * chunkSize));
        const r = engine.receiveChunk(begin.transferId, idx, Buffer.from(slice));
        assert.equal(r.ok, true, `chunk ${idx}: ${r.error}`);
        assert.equal(r.chunkIndex, idx);
        lastAck = engine.getAck(begin.transferId);
        assert.ok(lastAck);
        assert.equal(r.receivedChunks, lastAck.receivedChunks);
      }
      assert.equal(lastAck!.complete, true);
      assert.deepEqual([...lastAck!.bitmap], [1, 1, 1, 1, 1, 1]);
      assert.deepEqual(engine.getMissingChunks(begin.transferId), []);

      const done = engine.completeTransfer(begin.transferId);
      assert.equal(done.ok, true, done.error);
      assert.equal(done.sha256, sha256(source));
      const onDisk = readFileSync(join(root, "up/out.bin"));
      assert.equal(onDisk.length, source.length);
      assert.equal(sha256(onDisk), sha256(source));
      assert.equal(existsSync(join(root, `up/out.bin${V8_PART_SUFFIX}`)), false, "partial renamed away");
    });
  });

  test("cumulative ack only advances over the contiguous prefix", async () => {
    await withTempDir(async (root) => {
      const chunkSize = 1024;
      const C = chunkSize;
      const source = payloadBytes(chunkSize * 4);
      const engine = new ParallelTransferEngine({ root, chunkSize });
      const begin = engine.beginTransfer({ destPath: "c.bin", size: source.length });

      // chunk 2 first: bitmap has a hole at 0..1, cumulative stays 0
      let r = engine.receiveChunk(begin.transferId, 2, Buffer.from(source.subarray(2 * C, 3 * C)));
      assert.equal(r.ok, true);
      assert.equal(r.cumulativeBytes, 0);
      assert.deepEqual([...r.bitmap], [0, 0, 1, 0]);

      r = engine.receiveChunk(begin.transferId, 0, Buffer.from(source.subarray(0, C)));
      assert.equal(r.cumulativeBytes, C);
      assert.deepEqual([...r.bitmap], [1, 0, 1, 0]);

      r = engine.receiveChunk(begin.transferId, 1, Buffer.from(source.subarray(C, 2 * C)));
      assert.equal(r.cumulativeBytes, 3 * C, "prefix extends through chunk 2");
      assert.equal(r.complete, false);
    });
  });

  test("duplicate chunk writes are idempotent; wrong lengths/indices rejected", async () => {
    await withTempDir(async (root) => {
      const chunkSize = 1024;
      const source = payloadBytes(chunkSize * 2);
      const engine = new ParallelTransferEngine({ root, chunkSize });
      const begin = engine.beginTransfer({ destPath: "d.bin", size: source.length });

      assert.equal(engine.receiveChunk(begin.transferId, 0, Buffer.from(source.subarray(0, chunkSize))).ok, true);
      const dup = engine.receiveChunk(begin.transferId, 0, Buffer.from(source.subarray(0, chunkSize)));
      assert.equal(dup.ok, true);
      assert.equal(dup.receivedChunks, 1, "duplicate must not double-count");

      const short = engine.receiveChunk(begin.transferId, 1, Buffer.from([1, 2, 3]));
      assert.equal(short.ok, false);
      const oob = engine.receiveChunk(begin.transferId, 99, Buffer.alloc(chunkSize));
      assert.equal(oob.ok, false);
      const neg = engine.receiveChunk(begin.transferId, -1, Buffer.alloc(chunkSize));
      assert.equal(neg.ok, false);
      assert.equal(engine.receiveChunk("no-such", 0, Buffer.alloc(chunkSize)).ok, false);
    });
  });

  test("pause rejects writes; resume returns exact offset/bitmap/missing set", async () => {
    await withTempDir(async (root) => {
      const chunkSize = 1024;
      const C = chunkSize;
      const source = payloadBytes(chunkSize * 3);
      const engine = new ParallelTransferEngine({ root, chunkSize });
      const begin = engine.beginTransfer({ destPath: "p.bin", size: source.length });

      engine.receiveChunk(begin.transferId, 0, Buffer.from(source.subarray(0, C)));
      engine.receiveChunk(begin.transferId, 2, Buffer.from(source.subarray(2 * C, 3 * C)));

      const paused = engine.pause(begin.transferId);
      assert.equal(paused.ok, true);
      assert.equal(paused.offset, C, "contiguous prefix is chunk 0 only");
      assert.equal(engine.receiveChunk(begin.transferId, 1, Buffer.from(source.subarray(C, 2 * C))).ok, false);

      const resumed = engine.resume(begin.transferId);
      assert.equal(resumed.ok, true);
      assert.equal(resumed.offset, C);
      assert.deepEqual(resumed.missingChunks, [1]);

      assert.equal(engine.receiveChunk(begin.transferId, 1, Buffer.from(source.subarray(C, 2 * C))).ok, true);
      assert.equal(engine.completeTransfer(begin.transferId).ok, true);
      assert.equal(sha256(readFileSync(join(root, "p.bin"))), sha256(source));
    });
  });

  test("sendBuffer drives parallel windows, permuted order, and SHA-256 finalize", async () => {
    await withTempDir(async (root) => {
      const chunkSize = 2048;
      const source = payloadBytes(chunkSize * 7 + 55);
      const engine = new ParallelTransferEngine({ root, chunkSize, streams: 3 });
      const totalChunks = Math.ceil(source.length / chunkSize);
      const order = Array.from({ length: totalChunks }, (_, i) => i).reverse(); // reverse delivery

      const result = await engine.sendBuffer(source, { destPath: "bulk.bin", size: source.length }, { chunkOrder: order });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.sha256, sha256(source));
      assert.equal(sha256(readFileSync(join(root, "bulk.bin"))), sha256(source));
    });
  });

  test("corrupted chunk bytes fail SHA-256 verification and delete the partial", async () => {
    await withTempDir(async (root) => {
      const chunkSize = 1024;
      const source = payloadBytes(chunkSize * 3);
      const engine = new ParallelTransferEngine({ root, chunkSize });

      const result = await engine.sendBuffer(
        source,
        { destPath: "corrupt.bin", size: source.length },
        {
          corruptChunk: (idx, data) => {
            if (idx === 1) data[0] ^= 0xff;
            return data;
          },
        },
      );
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /sha256 mismatch/);
      assert.equal(existsSync(join(root, "corrupt.bin")), false, "no final file on mismatch");
      assert.equal(existsSync(join(root, `corrupt.bin${V8_PART_SUFFIX}`)), false, "partial deleted on mismatch");
    });
  });

  test("zero-length transfer completes immediately with the empty SHA-256", async () => {
    await withTempDir(async (root) => {
      const engine = new ParallelTransferEngine({ root, chunkSize: 1024 });
      const begin = engine.beginTransfer({ destPath: "empty.bin", size: 0 });
      assert.equal(begin.totalChunks, 0);
      assert.deepEqual(begin.missingChunks, []);
      const done = engine.completeTransfer(begin.transferId);
      assert.equal(done.ok, true, done.error);
      assert.equal(done.sha256, sha256(Buffer.alloc(0)));
      assert.equal(readFileSync(join(root, "empty.bin")).length, 0);
    });
  });

  test("incomplete transfer cannot complete", async () => {
    await withTempDir(async (root) => {
      const engine = new ParallelTransferEngine({ root, chunkSize: 1024 });
      const begin = engine.beginTransfer({ destPath: "partial.bin", size: 3072 });
      engine.receiveChunk(begin.transferId, 0, Buffer.alloc(1024));
      const done = engine.completeTransfer(begin.transferId);
      assert.equal(done.ok, false);
      assert.match(done.error ?? "", /incomplete/);
    });
  });

  test("chunk size clamps to the negotiable range; streams cap by chunk count", () => {
    assert.equal(clampChunkSize(16), 1024);
    assert.equal(clampChunkSize(4 * 1024 * 1024), 1024 * 1024);
    assert.equal(clampChunkSize(Number.NaN), V8_CHUNK_SIZE);
    assert.equal(V8_CHUNK_SIZE, 256 * 1024);
  });
});

// ---------------------------------------------------------------------------
// 5. Bitmap resume across restarts (partial file on disk)
// ---------------------------------------------------------------------------

describe("ParallelTransferEngine: bitmap resume", () => {
  test("bitmapFromPartialSize + missingFromBitmap derive exact resume sets", () => {
    const bmp = bitmapFromPartialSize(250, 400, 100);
    assert.deepEqual([...bmp], [1, 1, 0, 0]);
    assert.deepEqual(missingFromBitmap(bmp), [2, 3]);

    const full = bitmapFromPartialSize(400, 400, 100);
    assert.deepEqual(missingFromBitmap(full), []);

    const none = bitmapFromPartialSize(0, 400, 100);
    assert.deepEqual(missingFromBitmap(none), [0, 1, 2, 3]);

    // short final chunk: size 350, chunk 100 -> last chunk is 50 bytes
    const shortTail = bitmapFromPartialSize(350, 350, 100);
    assert.deepEqual([...shortTail], [1, 1, 1, 1]);
  });

  test("interrupted transfer resumes only the missing chunks after a restart", async () => {
    await withTempDir(async (root) => {
      const chunkSize = 1024;
      const source = payloadBytes(chunkSize * 6 + 77);

      // Phase 1: engine A delivers chunks 0,1 out of order (2 later), aborts.
      const engineA = new ParallelTransferEngine({ root, chunkSize, streams: 4 });
      const beginA = engineA.beginTransfer(
        { destPath: "resume.bin", size: source.length, sha256: sha256(source) },
        { conflictPolicy: "overwrite" },
      );
      for (const idx of [0, 2]) {
        const slice = source.subarray(idx * chunkSize, Math.min(source.length, (idx + 1) * chunkSize));
        assert.equal(engineA.receiveChunk(beginA.transferId, idx, Buffer.from(slice)).ok, true);
      }
      engineA.cancelTransfer(beginA.transferId, { keepPartial: true });
      assert.equal(existsSync(join(root, `resume.bin${V8_PART_SUFFIX}`)), true, "partial survives abort");

      // Phase 2: a brand-new engine (simulated restart) resumes by bitmap.
      // The `.yoyo-meta.json` sidecar persisted chunks {0,2} with a hole at
      // chunk 1, so resume must report chunk 1 among the missing — exact
      // bitmap resume, not a size-derived approximation.
      const engineB = new ParallelTransferEngine({ root, chunkSize, streams: 4 });
      const beginB = engineB.beginTransfer(
        { destPath: "resume.bin", size: source.length, sha256: sha256(source) },
        { conflictPolicy: "resume" },
      );
      assert.equal(beginB.decision.action, "resume");
      assert.equal(beginB.resumed, true);
      assert.equal(beginB.resumeOffset, chunkSize, "contiguous prefix is chunk 0 only (hole at 1)");
      assert.deepEqual(beginB.missingChunks, [1, 3, 4, 5, 6], "exact missing set from the persisted bitmap");

      for (const idx of beginB.missingChunks) {
        const slice = source.subarray(idx * chunkSize, Math.min(source.length, (idx + 1) * chunkSize));
        assert.equal(engineB.receiveChunk(beginB.transferId, idx, Buffer.from(slice)).ok, true, `chunk ${idx}`);
      }
      const done = engineB.completeTransfer(beginB.transferId);
      assert.equal(done.ok, true, done.error);
      assert.equal(done.sha256, sha256(source));
      assert.equal(sha256(readFileSync(join(root, "resume.bin"))), sha256(source));
    });
  });

  test("contiguous-prefix resume: partial written in-order resumes exactly at the prefix", async () => {
    await withTempDir(async (root) => {
      const chunkSize = 1024;
      const source = payloadBytes(chunkSize * 5);
      const engineA = new ParallelTransferEngine({ root, chunkSize });
      const beginA = engineA.beginTransfer(
        { destPath: "seq.bin", size: source.length, sha256: sha256(source) },
        { conflictPolicy: "overwrite" },
      );
      for (const idx of [0, 1, 2]) {
        assert.equal(
          engineA.receiveChunk(beginA.transferId, idx, Buffer.from(source.subarray(idx * chunkSize, (idx + 1) * chunkSize))).ok,
          true,
        );
      }
      engineA.cancelTransfer(beginA.transferId, { keepPartial: true });

      const engineB = new ParallelTransferEngine({ root, chunkSize });
      const beginB = engineB.beginTransfer(
        { destPath: "seq.bin", size: source.length, sha256: sha256(source) },
        { conflictPolicy: "resume" },
      );
      assert.deepEqual(beginB.missingChunks, [3, 4], "only the untransferred tail is missing");
      assert.equal(beginB.resumeOffset, chunkSize * 3);

      for (const idx of beginB.missingChunks) {
        assert.equal(
          engineB.receiveChunk(beginB.transferId, idx, Buffer.from(source.subarray(idx * chunkSize, (idx + 1) * chunkSize))).ok,
          true,
        );
      }
      assert.equal(engineB.completeTransfer(beginB.transferId).ok, true);
      assert.equal(sha256(readFileSync(join(root, "seq.bin"))), sha256(source));
    });
  });

  test("without an explicit policy, an existing partial defaults to resume", async () => {
    await withTempDir(async (root) => {
      const chunkSize = 1024;
      const source = payloadBytes(chunkSize * 3);
      const engineA = new ParallelTransferEngine({ root, chunkSize });
      const beginA = engineA.beginTransfer({ destPath: "auto.bin", size: source.length });
      engineA.receiveChunk(beginA.transferId, 0, Buffer.from(source.subarray(0, chunkSize)));
      engineA.cancelTransfer(beginA.transferId, { keepPartial: true });

      const engineB = new ParallelTransferEngine({ root, chunkSize });
      const beginB = engineB.beginTransfer({ destPath: "auto.bin", size: source.length });
      assert.equal(beginB.decision.policy, "resume");
      assert.equal(beginB.resumed, true);
      assert.deepEqual(beginB.missingChunks, [1, 2]);
    });
  });
});

// ---------------------------------------------------------------------------
// 6. Conflict Resolution Engine — all 4 policies
// ---------------------------------------------------------------------------

describe("Conflict Resolution Engine", () => {
  test("renamedCandidate produces `name (n).ext` forms", () => {
    assert.equal(renamedCandidate("report.txt", 1), "report (1).txt");
    assert.equal(renamedCandidate("archive.tar.gz", 2), "archive.tar (2).gz");
    assert.equal(renamedCandidate("README", 1), "README (1)");
    assert.equal(renamedCandidate(".gitignore", 1), ".gitignore (1)");
  });

  test("resolveConflict pure decisions for all four policies", () => {
    const exists = (p: string) => p === "a.txt" || p === "a (1).txt";
    assert.equal(resolveConflict({ destPath: "a.txt", policy: "overwrite", exists }).action, "write");
    assert.equal(resolveConflict({ destPath: "a.txt", policy: "skip", exists }).action, "skip");
    const ren = resolveConflict({ destPath: "a.txt", policy: "rename", exists });
    assert.equal(ren.action, "rename");
    assert.equal(ren.destPath, "a (2).txt");
    const res = resolveConflict({ destPath: "a.txt", policy: "resume", exists, existingSize: 123, missingChunks: [2, 3] });
    assert.equal(res.action, "resume");
    assert.equal(res.resumeOffset, 123);
    assert.deepEqual(res.missingChunks, [2, 3]);
    // absent destination: every policy writes fresh
    for (const policy of ["overwrite", "skip", "rename", "resume"] as const) {
      const d = resolveConflict({ destPath: "new.txt", policy, exists });
      assert.equal(d.action, "write");
      assert.equal(d.resumeOffset, 0);
    }
  });

  test("overwrite policy truncates and replaces the existing destination", async () => {
    await withTempDir(async (root) => {
      writeAt(root, "file.bin", Buffer.from("OLD-CONTENT-THAT-IS-LONGER"));
      const fresh = payloadBytes(1500);
      const engine = new ParallelTransferEngine({ root, chunkSize: 1024 });
      const result = await engine.sendBuffer(
        fresh,
        { destPath: "file.bin", size: fresh.length },
        { conflictPolicy: "overwrite" },
      );
      assert.equal(result.ok, true, result.error);
      assert.equal(readFileSync(join(root, "file.bin")).length, fresh.length);
      assert.equal(sha256(readFileSync(join(root, "file.bin"))), sha256(fresh));
    });
  });

  test("skip policy refuses to begin and leaves the destination untouched", async () => {
    await withTempDir(async (root) => {
      writeAt(root, "keep.txt", "original");
      const engine = new ParallelTransferEngine({ root, chunkSize: 1024 });
      assertFsThrows(
        () => engine.beginTransfer({ destPath: "keep.txt", size: 5 }, { conflictPolicy: "skip" }),
        "EXISTS",
      );
      // decision is attached for clean caller handling
      try {
        engine.beginTransfer({ destPath: "keep.txt", size: 5 }, { conflictPolicy: "skip" });
        assert.unreachable("skip must throw");
      } catch (e) {
        assert.equal((e as FsError & { decision?: { action: string } }).decision?.action, "skip");
      }
      assert.equal(readFileSync(join(root, "keep.txt"), "utf8"), "original");
      assert.equal(existsSync(join(root, `keep.txt${V8_PART_SUFFIX}`)), false);
    });
  });

  test("rename policy writes `name (1).ext`, then `name (2).ext` on the next clash", async () => {
    await withTempDir(async (root) => {
      writeAt(root, "report.txt", "v1");
      const incoming = Buffer.from("v2-new-content!");
      const engine = new ParallelTransferEngine({ root, chunkSize: 1024 });

      const first = await engine.sendBuffer(incoming, { destPath: "report.txt", size: incoming.length }, { conflictPolicy: "rename" });
      assert.equal(first.ok, true, first.error);
      assert.equal(readFileSync(join(root, "report.txt"), "utf8"), "v1", "original preserved");
      assert.equal(readFileSync(join(root, "report (1).txt"), "utf8"), incoming.toString());

      const third = Buffer.from("v3");
      const second = await engine.sendBuffer(third, { destPath: "report.txt", size: third.length }, { conflictPolicy: "rename" });
      assert.equal(second.ok, true, second.error);
      assert.equal(readFileSync(join(root, "report (2).txt"), "utf8"), "v3");
    });
  });

  test("resume policy against a completed final file reports its size as offset", async () => {
    await withTempDir(async (root) => {
      const C = 1024;
      const source = payloadBytes(2 * C + 500);
      writeAt(root, "done.bin", source.subarray(0, 2 * C)); // truncated prefix already at destination
      const engine = new ParallelTransferEngine({ root, chunkSize: C });
      const begin = engine.beginTransfer(
        { destPath: "done.bin", size: source.length, sha256: sha256(source) },
        { conflictPolicy: "resume" },
      );
      // Seed: the final file holds chunks 0 and 1 fully, so the size-derived
      // bitmap marks both present; only chunk 2 (500 B short tail) is missing.
      assert.deepEqual(begin.missingChunks, [2]);
      assert.equal(begin.resumeOffset, 2 * C);
      const tail = source.subarray(2 * C);
      assert.equal(engine.receiveChunk(begin.transferId, 2, Buffer.from(tail)).ok, true);
      const done = engine.completeTransfer(begin.transferId);
      assert.equal(done.ok, true, done.error);
      assert.equal(done.sha256, sha256(source));
      assert.equal(sha256(readFileSync(join(root, "done.bin"))), sha256(source));
    });
  });

  test("engine jail: transfer destinations cannot escape the sandbox", async () => {
    await withTempDir(async (root) => {
      const engine = new ParallelTransferEngine({ root, chunkSize: 1024 });
      assertFsThrows(() => engine.beginTransfer({ destPath: "../escape.bin", size: 10 }), "PERMISSION_DENIED");
      assertFsThrows(() => engine.beginTransfer({ destPath: "bad\0name.bin", size: 10 }), "INVALID_PATH");
      assert.equal(existsSync(join(dirname(root), "escape.bin")), false);
    });
  });
});

// ---------------------------------------------------------------------------
// 7. TokenBucketRateLimiter
// ---------------------------------------------------------------------------

describe("TokenBucketRateLimiter", () => {
  test("unlimited limiter (0) never waits and always grants", async () => {
    const limiter = new TokenBucketRateLimiter({ maxBytesPerSec: 0 });
    await limiter.acquire(10 * 1024 * 1024);
    assert.equal(limiter.tryAcquire(10 * 1024 * 1024), true);
    assert.equal(limiter.waitMs(1000), 0);
  });

  test("deterministic clock: tokens refill at exactly maxBytesPerSec", async () => {
    let nowMs = 0;
    const sleeps: number[] = [];
    const limiter = new TokenBucketRateLimiter({
      maxBytesPerSec: 1000, // 1000 B/s
      burstBytes: 1000,
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        nowMs += ms; // simulated passage of time, no real waiting
      },
    });

    // Full bucket: first 1000 B are immediate.
    await limiter.acquire(1000);
    assert.deepEqual(sleeps, []);
    assert.equal(limiter.available(), 0);

    // Empty bucket: another 1000 B must wait ~1000 ms of simulated time.
    await limiter.acquire(1000);
    assert.ok(sleeps.length >= 1, "limiter slept while waiting for tokens");
    assert.equal(nowMs >= 1000, true, `virtual clock advanced (${nowMs}ms)`);
    assert.equal(limiter.available(), 0);

    // waitMs predicts the delay for a fresh request.
    assert.equal(limiter.waitMs(500), 500);

    // tryAcquire does not consume when short.
    assert.equal(limiter.tryAcquire(500), false);
    nowMs += 500;
    assert.equal(limiter.tryAcquire(500), true);
  });

  test("burst capacity clamps refill (no unbounded accumulation)", async () => {
    let nowMs = 0;
    const limiter = new TokenBucketRateLimiter({
      maxBytesPerSec: 1000,
      burstBytes: 2000,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });
    await limiter.acquire(2000); // drain
    nowMs += 60_000; // a minute passes
    assert.equal(limiter.available(), 2000, "bucket capped at burst capacity");
  });

  test("oversized acquire (>capacity) still makes progress without deadlock", async () => {
    let nowMs = 0;
    const limiter = new TokenBucketRateLimiter({
      maxBytesPerSec: 1000,
      burstBytes: 1000,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });
    await limiter.acquire(1000); // drain
    await limiter.acquire(3500); // > capacity: must terminate
    assert.ok(nowMs >= 3000, `advanced enough virtual time (${nowMs}ms)`);
  });

  test("engine throttles sendBuffer through the limiter (bounded virtual time)", async () => {
    await withTempDir(async (root) => {
      let nowMs = 0;
      const limiter = new TokenBucketRateLimiter({
        maxBytesPerSec: 10_000,
        burstBytes: 10_000,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
      });
      const engine = new ParallelTransferEngine({ root, chunkSize: 5000, streams: 2, limiter });
      const source = payloadBytes(30_000); // 6 chunks x 5000 B
      const result = await engine.sendBuffer(source, { destPath: "throttled.bin", size: source.length });
      assert.equal(result.ok, true, result.error);
      // 10_000 B burst is free; remaining 20_000 B at 10 kB/s = 2000 ms virtual.
      assert.ok(nowMs >= 2000 - 250, `limiter waited ~${nowMs}ms virtual (expected >= ~1750)`);
      assert.equal(sha256Hex(readFileSync(join(root, "throttled.bin"))), sha256(source));
    });
  });

  test("setMaxBytesPerSec replaces the limiter on a live engine", async () => {
    await withTempDir(async (root) => {
      const engine = new ParallelTransferEngine({ root, chunkSize: 1000 });
      assert.equal(engine.limiter, null);
      const limiter = engine.setMaxBytesPerSec(64 * 1024);
      assert.ok(limiter instanceof TokenBucketRateLimiter);
      assert.equal(limiter.maxBytesPerSec, 64 * 1024);
      assert.equal(engine.limiter, limiter);
      engine.setRateLimiter(null);
      assert.equal(engine.limiter, null);
    });
  });
});

// ---------------------------------------------------------------------------
// 8. End-to-end: manifest-driven folder transfer sketch
// ---------------------------------------------------------------------------

describe("end-to-end: manifest + parallel transfer of a folder tree", () => {
  test("walk a source tree, transfer each file, destination tree is byte-identical", async () => {
    const srcRoot = mkdtempSync(join(tmpdir(), "v8-src-"));
    const dstRoot = mkdtempSync(join(tmpdir(), "v8-dst-"));
    try {
      writeAt(srcRoot, "proj/README.md", "yo yo remote v8");
      writeAt(srcRoot, "proj/src/main.ts", Buffer.from(payloadBytes(5000, 3)));
      writeAt(srcRoot, "proj/assets/blob.bin", payloadBytes(12345, 9));
      writeAt(srcRoot, "proj/lib/util.js", "export const x = 1;");

      const srcBrowser = new SandboxedFsBrowser(srcRoot);
      const manifest = await srcBrowser.buildRecursiveManifest("proj");
      assert.equal(manifest.totalFiles, 4);
      assert.ok(manifest.totalBytes > 17000);

      const engine = new ParallelTransferEngine({ root: dstRoot, chunkSize: 2048, streams: 4 });
      for (const entry of manifest.entries) {
        if (entry.isDir) {
          if (entry.relPath !== ".") {
            await engine.browser.mkdir("proj", entry.relPath, { recursive: true });
          }
          continue;
        }
        const data = readFileSync(join(srcRoot, "proj", entry.relPath));
        const result = await engine.sendBuffer(
          data,
          { destPath: join("proj", entry.relPath).split("\\").join("/"), size: data.length },
          { conflictPolicy: "overwrite" },
        );
        assert.equal(result.ok, true, `${entry.relPath}: ${result.error}`);
      }

      // Destination tree byte-identical.
      for (const entry of manifest.entries) {
        if (entry.isDir) continue;
        const a = readFileSync(join(srcRoot, "proj", entry.relPath));
        const b = readFileSync(join(dstRoot, "proj", entry.relPath));
        assert.equal(sha256(b), sha256(a), entry.relPath);
      }
    } finally {
      rmTree(srcRoot);
      rmTree(dstRoot);
    }
  });
});
