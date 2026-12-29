/**
 * Regression tests for binary file transfer hardening:
 *  1. Bounded chunk offsets in decodeFileChunkPayload ([0, 0xffffffffffff])
 *  2. FileTransferManager.offer size, quota, concurrency, and duplicate limits
 *  3. Bounded chunk writes & sparse-file rejection in writeChunk
 *  4. Atomic .part staging, read-only target preservation, and mismatch preservation
 *  5. Streaming SHA-256 verification (fs.createReadStream, no fs.readFileSync)
 *  6. Async paced download streaming (pumpFileDownload) with backpressure,
 *     event-loop yielding, pause/resume, cancel, and session-end termination
 *  7. cancel() / cancelAll() cleanup and agent disconnect/stopSession wiring
 *
 * Run: node --test test/file-transfer-hardening.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  FILE_CHUNK_FLAG_LAST,
  FILE_CHUNK_FLAG_SHA256,
  MAX_FILE_CHUNK_OFFSET,
  decodeFileChunkFrame,
  decodeFileChunkPayload,
  decodeMediaFrame,
  encodeFileChunkPayload,
} from "../packages/protocol/src/frame.ts";
import {
  CHUNK_SIZE,
  FileTransferManager,
  pumpFileDownload,
} from "../packages/agent/src/files.ts";

const sha256 = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

function payloadBytes(n: number): Buffer {
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i++) buf[i] = (i * 37 + 13) & 0xff;
  return buf;
}

async function withTempDir<T>(fn: (root: string) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "file-hardening-"));
  try {
    return await fn(root);
  } finally {
    // Restore permissions on any read-only test files before removing.
    const restorePerms = (dir: string) => {
      try {
        chmodSync(dir, 0o755);
      } catch {
        /* ignore */
      }
      let entries: string[] = [];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        const p = join(dir, name);
        try {
          const st = statSync(p);
          chmodSync(p, st.isDirectory() ? 0o755 : 0o644);
          if (st.isDirectory()) restorePerms(p);
        } catch {
          /* ignore */
        }
      }
    };
    restorePerms(root);
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Bounded chunk offsets in decodeFileChunkPayload
// ---------------------------------------------------------------------------

test("decodeFileChunkPayload accepts offsets in [0, 0xffffffffffff] and rejects out-of-range / unsafe offsets", () => {
  // Valid boundary: 0 and MAX_FILE_CHUNK_OFFSET (0xffffffffffff)
  for (const validOffset of [0, 12345, 0x100000000, MAX_FILE_CHUNK_OFFSET]) {
    const encoded = encodeFileChunkPayload({
      offset: validOffset,
      flags: 0,
      data: Buffer.from("ok"),
    });
    const decoded = decodeFileChunkPayload(encoded);
    assert.ok(decoded, `offset ${validOffset} must decode`);
    assert.equal(decoded.offset, validOffset);
    assert.equal(Buffer.from(decoded.data).toString(), "ok");
  }

  // Construct raw wire payloads with offHi > 0xffff (exceeding 0xffffffffffff)
  const badPairs: Array<[number, number, string]> = [
    [0x00010000, 0x00000000, "0x1000000000000 (1 past u48 max)"],
    [0x00200000, 0x00000001, "exceeds Number.MAX_SAFE_INTEGER"],
    [0xffffffff, 0xffffffff, "u64 max"],
  ];
  for (const [offHi, offLo, label] of badPairs) {
    const raw = Buffer.alloc(14);
    raw.writeUInt32BE(offHi, 0);
    raw.writeUInt32BE(offLo, 4);
    raw.writeUInt16BE(0, 8);
    raw.write("abcd", 10);
    assert.equal(decodeFileChunkPayload(raw), null, `must reject ${label}`);
  }
});

// ---------------------------------------------------------------------------
// 2. FileTransferManager.offer validation and limits
// ---------------------------------------------------------------------------

test("FileTransferManager.offer rejects invalid sizes, oversized files, over-quota, and over-concurrency", async () => {
  await withTempDir((root) => {
    const mgr = new FileTransferManager(root, {
      maxFileSize: 1024,
      maxInFlightBytes: 1500,
      maxConcurrentTransfers: 2,
    });

    // Invalid sizes
    for (const badSize of [-1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 12.5]) {
      assert.throws(
        () => mgr.offer({ transferId: `bad-${badSize}`, path: "a.bin", size: badSize, direction: "upload" }),
        (err: any) => err.code === "INVALID_SIZE",
        `size ${badSize} must throw INVALID_SIZE`,
      );
    }

    // Oversized file
    assert.throws(
      () => mgr.offer({ transferId: "too-big", path: "big.bin", size: 1025, direction: "upload" }),
      (err: any) => err.code === "FILE_TOO_LARGE",
    );

    // First valid offer (1000 bytes)
    mgr.offer({ transferId: "t1", path: "t1.bin", size: 1000, direction: "upload" });
    assert.equal(mgr.inFlightBytes, 1000);

    // Duplicate transferId
    assert.throws(
      () => mgr.offer({ transferId: "t1", path: "t1-dup.bin", size: 10, direction: "upload" }),
      (err: any) => err.code === "TRANSFER_EXISTS",
    );

    // Over in-flight byte quota (1000 + 600 > 1500)
    assert.throws(
      () => mgr.offer({ transferId: "t2-quota", path: "t2.bin", size: 600, direction: "upload" }),
      (err: any) => err.code === "QUOTA_EXCEEDED",
    );

    // Second valid offer within quota (1000 + 500 === 1500)
    mgr.offer({ transferId: "t2", path: "t2.bin", size: 500, direction: "upload" });
    assert.equal(mgr.inFlightBytes, 1500);

    // Over concurrency limit (2 active already)
    assert.throws(
      () => mgr.offer({ transferId: "t3", path: "t3.bin", size: 0, direction: "upload" }),
      (err: any) => err.code === "TOO_MANY_TRANSFERS",
    );

    // Cancelling frees both slot and quota
    mgr.cancel("t1");
    assert.equal(mgr.inFlightBytes, 500);
    mgr.offer({ transferId: "t3", path: "t3.bin", size: 1000, direction: "upload" });
    assert.equal(mgr.listTransfers().length, 2);
    mgr.cancelAll();
    assert.equal(mgr.inFlightBytes, 0);
  });
});

// ---------------------------------------------------------------------------
// 3. Bounded chunk writes & sparse-file rejection
// ---------------------------------------------------------------------------

test("writeChunk rejects negative offsets, writes beyond t.size, and untracked gaps (no sparse files)", async () => {
  await withTempDir(async (root) => {
    const mgr = new FileTransferManager(root);
    const data = Buffer.from("ABCD");
    mgr.offer({
      transferId: "sparse-1",
      path: "uploads/sparse.bin",
      size: data.length,
      sha256: sha256(data),
      direction: "upload",
    });
    assert.equal(mgr.accept("sparse-1").ok, true);

    // Negative offset
    assert.equal(mgr.writeChunk("sparse-1", -1, data).ok, false);
    // 10 GiB offset (the original sparse-file amplification attack)
    const tenGiB = 10 * 1024 * 1024 * 1024;
    assert.equal(mgr.writeChunk("sparse-1", tenGiB, data).ok, false);
    // Exceeds declared size by 1 byte
    assert.equal(mgr.writeChunk("sparse-1", 0, Buffer.from("ABCDE")).ok, false);
    // Untracked gap within declared size (offset 2 when committed offset is 0)
    assert.equal(mgr.writeChunk("sparse-1", 2, Buffer.from("CD")).ok, false);

    // Final target does not exist and staging file is still 0 bytes
    assert.equal(existsSync(join(root, "uploads/sparse.bin")), false);
    const partFiles = readdirSync(join(root, "uploads")).filter((f) => f.endsWith(".part"));
    assert.equal(partFiles.length, 1);
    assert.equal(statSync(join(root, "uploads", partFiles[0]!)).size, 0);

    // Valid contiguous write + complete succeeds
    assert.equal(mgr.writeChunk("sparse-1", 0, data).ok, true);
    const done = await mgr.complete("sparse-1");
    assert.equal(done.ok, true, done.error);
    assert.equal(readFileSync(join(root, "uploads/sparse.bin")).toString(), "ABCD");
    assert.equal(readdirSync(join(root, "uploads")).filter((f) => f.endsWith(".part")).length, 0);
  });
});

// ---------------------------------------------------------------------------
// 4. Atomic .part staging, read-only preservation, and mismatch preservation
// ---------------------------------------------------------------------------

test("accept() stages in .part without truncating existing target; mismatch unlinks only .part", async () => {
  await withTempDir(async (root) => {
    const target = join(root, "important.txt");
    writeFileSync(target, "ORIGINAL_CONTENT");

    const mgr = new FileTransferManager(root);
    const newData = Buffer.from("REPLACEMENT_DATA");
    const wrongSha = "0".repeat(64);
    mgr.offer({
      transferId: "mismatch-1",
      path: "important.txt",
      size: newData.length,
      sha256: wrongSha,
      direction: "upload",
    });
    assert.equal(mgr.accept("mismatch-1").ok, true);

    // Existing target must remain untouched while upload is in progress
    assert.equal(readFileSync(target, "utf8"), "ORIGINAL_CONTENT");
    assert.equal(mgr.writeChunk("mismatch-1", 0, newData).ok, true);
    assert.equal(readFileSync(target, "utf8"), "ORIGINAL_CONTENT");

    // SHA-256 mismatch must fail, remove .part, and preserve ORIGINAL_CONTENT
    const res = await mgr.complete("mismatch-1");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /sha256 mismatch/i);
    assert.equal(readFileSync(target, "utf8"), "ORIGINAL_CONTENT");
    assert.equal(readdirSync(root).filter((f) => f.endsWith(".part")).length, 0);
  });
});

test("failed accept() on a read-only target removes transfer and preserves target even if complete() is called", async () => {
  await withTempDir(async (root) => {
    const roFile = join(root, "readonly.txt");
    writeFileSync(roFile, "DO_NOT_DELETE");
    chmodSync(roFile, 0o444);

    const mgr = new FileTransferManager(root);
    mgr.offer({
      transferId: "ro-1",
      path: "readonly.txt",
      size: 5,
      sha256: "0".repeat(64),
      direction: "upload",
    });

    const acc = mgr.accept("ro-1");
    assert.equal(acc.ok, false);
    assert.equal(acc.code, "PERMISSION_DENIED");
    assert.equal(mgr.getTransferStatus("ro-1"), null, "failed accept must drop transfer record");
    assert.equal(mgr.listTransfers().length, 0);

    // Calling complete() later must fail without touching or deleting the read-only file
    const done = await mgr.complete("ro-1");
    assert.equal(done.ok, false);
    assert.equal(existsSync(roFile), true, "read-only target must not be deleted");
    assert.equal(readFileSync(roFile, "utf8"), "DO_NOT_DELETE");
    assert.equal(readdirSync(root).filter((f) => f.endsWith(".part")).length, 0);
  });
});

test("incomplete upload fails on complete(), removes .part, and leaves existing target untouched", async () => {
  await withTempDir(async (root) => {
    const target = join(root, "keep.bin");
    writeFileSync(target, "KEEP_ME");

    const mgr = new FileTransferManager(root);
    mgr.offer({ transferId: "inc-1", path: "keep.bin", size: 100, direction: "upload" });
    assert.equal(mgr.accept("inc-1").ok, true);
    assert.equal(mgr.writeChunk("inc-1", 0, Buffer.alloc(40)).ok, true);

    const done = await mgr.complete("inc-1");
    assert.equal(done.ok, false);
    assert.match(done.error ?? "", /incomplete upload/i);
    assert.equal(readFileSync(target, "utf8"), "KEEP_ME");
    assert.equal(readdirSync(root).filter((f) => f.endsWith(".part")).length, 0);
  });
});

test("zero-byte upload stages and commits atomically with empty SHA-256", async () => {
  await withTempDir(async (root) => {
    const mgr = new FileTransferManager(root);
    const emptySha = sha256(Buffer.alloc(0));
    mgr.offer({ transferId: "empty-1", path: "empty.bin", size: 0, sha256: emptySha, direction: "upload" });
    assert.equal(mgr.accept("empty-1").ok, true);
    const done = await mgr.complete("empty-1");
    assert.equal(done.ok, true, done.error);
    assert.equal(done.sha256, emptySha);
    assert.equal(statSync(join(root, "empty.bin")).size, 0);
  });
});

// ---------------------------------------------------------------------------
// 5. Streaming SHA-256 verification (no fs.readFileSync in files.ts)
// ---------------------------------------------------------------------------

test("packages/agent/src/files.ts uses fs.createReadStream and never calls fs.readFileSync", () => {
  const src = readFileSync(join(process.cwd(), "packages/agent/src/files.ts"), "utf8");
  assert.match(src, /createReadStream/, "files.ts must hash via fs.createReadStream");
  assert.equal(/readFileSync\s*\(/.test(src), false, "files.ts must not call readFileSync");
});

// ---------------------------------------------------------------------------
// 6. Async paced download streaming with backpressure, pause, cancel, stopSession
// ---------------------------------------------------------------------------

test("pumpFileDownload respects bufferedAmount backpressure, yields event loop, and completes with valid SHA-256", async () => {
  await withTempDir(async (root) => {
    const fileData = payloadBytes(CHUNK_SIZE * 4 + 321);
    const rel = "dl/large.bin";
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), fileData);

    const mgr = new FileTransferManager(root);
    mgr.offer({ transferId: "dl-bp", path: rel, size: fileData.length, direction: "download" });
    assert.equal(mgr.accept("dl-bp").ok, true);

    let bufferedAmount = 0;
    const highWaterMark = CHUNK_SIZE;
    let backpressureWaits = 0;
    let timerTicksDuringDownload = 0;
    const frames: Buffer[] = [];
    const controls: Record<string, unknown>[] = [];

    const tickTimer = setInterval(() => {
      timerTicksDuringDownload++;
      // Simulate network draining socket buffer
      bufferedAmount = Math.max(0, bufferedAmount - CHUNK_SIZE);
    }, 5);

    try {
      const outcome = await pumpFileDownload({
        files: mgr,
        roomId: "room-1",
        transferId: "dl-bp",
        startOffset: 0,
        chunkSize: CHUNK_SIZE,
        highWaterMark,
        pollIntervalMs: 5,
        getBufferedAmount: () => {
          if (bufferedAmount > highWaterMark) backpressureWaits++;
          return bufferedAmount;
        },
        isActive: () => true,
        sendFrame: (frame) => {
          bufferedAmount += frame.length;
          frames.push(frame);
        },
        sendControl: (msg) => {
          controls.push(msg);
        },
      });

      assert.equal(outcome, "completed");
      assert.ok(backpressureWaits > 0, "pump must pause when bufferedAmount exceeds highWaterMark");
      assert.ok(timerTicksDuringDownload > 0, "event loop must stay responsive during download");
      assert.equal(frames.length, 5);
      assert.equal(controls.length, 1);
      assert.equal(controls[0]!.type, "file.complete");
      assert.equal(controls[0]!.sha256, sha256(fileData));

      // Reassemble binary frames and verify byte-exact payload + final SHA-256 flag
      const assembled: Buffer[] = [];
      for (let i = 0; i < frames.length; i++) {
        const media = decodeMediaFrame(frames[i]!);
        assert.ok(media);
        const parsed = decodeFileChunkFrame(media);
        assert.ok(parsed);
        assembled.push(Buffer.from(parsed.chunk.data));
        if (i === frames.length - 1) {
          assert.ok((parsed.chunk.flags & FILE_CHUNK_FLAG_LAST) !== 0);
          assert.ok((parsed.chunk.flags & FILE_CHUNK_FLAG_SHA256) !== 0);
          assert.equal(Buffer.from(parsed.chunk.sha256!).toString("hex"), sha256(fileData));
        }
      }
      assert.equal(sha256(Buffer.concat(assembled)), sha256(fileData));
      assert.equal(mgr.getTransferStatus("dl-bp"), null, "completed download must be removed");
    } finally {
      clearInterval(tickTimer);
    }
  });
});

test("pumpFileDownload stops cleanly on pause, resumes from exact offset, and stops on cancel / session end", async () => {
  await withTempDir(async (root) => {
    const fileData = payloadBytes(CHUNK_SIZE * 4 + 77);
    writeFileSync(join(root, "stream.bin"), fileData);

    const mgr = new FileTransferManager(root);
    mgr.offer({ transferId: "dl-pr", path: "stream.bin", size: fileData.length, direction: "download" });
    assert.equal(mgr.accept("dl-pr").ok, true);

    const receivedChunks: Buffer[] = [];
    const controls: Record<string, unknown>[] = [];

    // Pause immediately after the first chunk is sent
    const firstOutcome = await pumpFileDownload({
      files: mgr,
      roomId: "room-1",
      transferId: "dl-pr",
      startOffset: 0,
      chunkSize: CHUNK_SIZE,
      getBufferedAmount: () => 0,
      isActive: () => true,
      sendFrame: (frame) => {
        const parsed = decodeFileChunkFrame(decodeMediaFrame(frame)!)!;
        receivedChunks.push(Buffer.from(parsed.chunk.data));
        if (receivedChunks.length === 1) {
          mgr.pause("dl-pr");
        }
      },
      sendControl: (msg) => controls.push(msg),
    });

    assert.equal(firstOutcome, "paused");
    assert.equal(receivedChunks.length, 1);
    assert.equal(controls.length, 0, "pausing must not emit file.error or file.complete");

    // Resume from committed offset and finish
    const resumed = mgr.resume("dl-pr");
    assert.equal(resumed.ok, true);
    assert.equal(resumed.offset, CHUNK_SIZE);

    const secondOutcome = await pumpFileDownload({
      files: mgr,
      roomId: "room-1",
      transferId: "dl-pr",
      startOffset: resumed.offset,
      chunkSize: CHUNK_SIZE,
      getBufferedAmount: () => 0,
      isActive: () => true,
      sendFrame: (frame) => {
        const parsed = decodeFileChunkFrame(decodeMediaFrame(frame)!)!;
        receivedChunks.push(Buffer.from(parsed.chunk.data));
      },
      sendControl: (msg) => controls.push(msg),
    });

    assert.equal(secondOutcome, "completed");
    assert.equal(controls.length, 1);
    assert.equal(controls[0]!.type, "file.complete");
    assert.equal(controls[0]!.sha256, sha256(fileData));
    assert.equal(sha256(Buffer.concat(receivedChunks)), sha256(fileData));

    // Cancel mid-download stops cleanly without error
    mgr.offer({ transferId: "dl-cancel", path: "stream.bin", size: fileData.length, direction: "download" });
    assert.equal(mgr.accept("dl-cancel").ok, true);
    const cancelControls: Record<string, unknown>[] = [];
    const cancelOutcome = await pumpFileDownload({
      files: mgr,
      roomId: "room-1",
      transferId: "dl-cancel",
      startOffset: 0,
      chunkSize: CHUNK_SIZE,
      getBufferedAmount: () => 0,
      isActive: () => true,
      sendFrame: () => {
        mgr.cancel("dl-cancel");
      },
      sendControl: (msg) => cancelControls.push(msg),
    });
    assert.equal(cancelOutcome, "cancelled");
    assert.equal(cancelControls.length, 0);

    // Session end (isActive -> false) stops cleanly without error
    mgr.offer({ transferId: "dl-end", path: "stream.bin", size: fileData.length, direction: "download" });
    assert.equal(mgr.accept("dl-end").ok, true);
    let active = true;
    const endControls: Record<string, unknown>[] = [];
    const endOutcome = await pumpFileDownload({
      files: mgr,
      roomId: "room-1",
      transferId: "dl-end",
      startOffset: 0,
      chunkSize: CHUNK_SIZE,
      getBufferedAmount: () => 0,
      isActive: () => active,
      sendFrame: () => {
        active = false;
      },
      sendControl: (msg) => endControls.push(msg),
    });
    assert.equal(endOutcome, "inactive");
    assert.equal(endControls.length, 0);
    mgr.cancelAll();
  });
});

// ---------------------------------------------------------------------------
// 7. Disconnect and cancel cleanup
// ---------------------------------------------------------------------------

test("cancel() and cancelAll() remove upload .part files while preserving existing targets", async () => {
  await withTempDir((root) => {
    const existing = join(root, "existing.txt");
    writeFileSync(existing, "SAFE");

    const mgr = new FileTransferManager(root);
    mgr.offer({ transferId: "u1", path: "existing.txt", size: 64, direction: "upload" });
    mgr.offer({ transferId: "u2", path: "newfile.bin", size: 64, direction: "upload" });
    assert.equal(mgr.accept("u1").ok, true);
    assert.equal(mgr.accept("u2").ok, true);
    assert.equal(mgr.writeChunk("u1", 0, Buffer.alloc(16)).ok, true);
    assert.equal(mgr.writeChunk("u2", 0, Buffer.alloc(16)).ok, true);
    assert.equal(readdirSync(root).filter((f) => f.endsWith(".part")).length, 2);

    // cancel() removes only u1's .part and preserves existing.txt
    mgr.cancel("u1");
    assert.equal(readdirSync(root).filter((f) => f.endsWith(".part")).length, 1);
    assert.equal(readFileSync(existing, "utf8"), "SAFE");

    // cancelAll() removes remaining .part and clears all active transfers
    mgr.cancelAll();
    assert.equal(readdirSync(root).filter((f) => f.endsWith(".part")).length, 0);
    assert.equal(mgr.listTransfers().length, 0);
    assert.equal(mgr.inFlightBytes, 0);
    assert.equal(readFileSync(existing, "utf8"), "SAFE");
  });
});

test("agent index.ts wires cancelAll/transferHashMap.clear in stopSession and ws close, and uses pumpFileDownload", () => {
  const src = readFileSync(join(process.cwd(), "packages/agent/src/index.ts"), "utf8");
  const wsCloseIdx = src.indexOf('ws.on("close"');
  assert.ok(wsCloseIdx > 0);
  const wsCloseSlice = src.slice(wsCloseIdx, wsCloseIdx + 1200);
  assert.match(wsCloseSlice, /files\.cancelAll\(\)/);
  assert.match(wsCloseSlice, /transferHashMap\.clear\(\)/);

  const stopIdx = src.indexOf("function stopSession(");
  assert.ok(stopIdx > 0);
  const stopSlice = src.slice(stopIdx, stopIdx + 4500);
  assert.match(stopSlice, /files\.cancelAll\(\)/);
  assert.match(stopSlice, /transferHashMap\.clear\(\)/);

  const dlIdx = src.indexOf("async function streamFileDownload(");
  assert.ok(dlIdx > 0);
  const dlSlice = src.slice(dlIdx, dlIdx + 1200);
  assert.match(dlSlice, /pumpFileDownload\(/);
  assert.match(dlSlice, /ws\?\.bufferedAmount/);
});
