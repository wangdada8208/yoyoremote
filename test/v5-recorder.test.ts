/**
 * v5 recorder contract tests — UU session_recording parity & surpass.
 *
 * Run via: node --test test/v5-recorder.test.ts  (or npm test)
 *
 * Points:
 *  - record real YRM1 frames via encodeMediaFrame, stop, readRecording,
 *    byte-exact match + offsetMs ordering + verifyRecordingSha256
 *  - tampered 1-byte file fails verifyRecordingSha256
 *  - maxBytes cap: truncated === true, written records stay byte-intact
 *  - invalid magic / truncated header rejected cleanly
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as P from "@yoyoremote/protocol";
import {
  SessionRecorder,
  readRecording,
  verifyRecordingSha256,
  RECORDER_HEADER_SIZE,
  RECORDER_MAGIC,
  RECORDER_VERSION,
} from "../packages/agent/src/recorder.ts";

const tmp = mkdtempSync(join(tmpdir(), "yrmrec-test-"));
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function makeFrame(seq: number, size = 4): Buffer {
  const w = size;
  const h = size;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (seq * 31 + i) & 0xff;
  return P.encodeMediaFrame({
    type: P.FrameType.VIDEO_RGBA,
    payload: rgba,
    seq,
    timestampMs: seq * 100,
    roomId: "test-room",
    width: w,
    height: h,
    keyframe: seq % 5 === 0,
  });
}

test("record -> stop -> readRecording: byte-exact frames, ordering, sha256", () => {
  const path = join(tmp, "rec1.yrmrec");
  const rec = new SessionRecorder({ filePath: path, roomId: "test-room", deviceId: "dev-1" });
  rec.start();

  const frames = [makeFrame(0), makeFrame(1, 8), makeFrame(2), makeFrame(3, 2), makeFrame(4)];
  const t0 = Date.now();
  for (let i = 0; i < frames.length; i++) {
    assert.equal(rec.recordFrame(frames[i], t0 + i * 17), true);
  }
  assert.equal(rec.stats.recording, true);
  assert.equal(rec.stats.frameCount, 5);
  assert.equal(rec.stats.truncated, false);

  const manifest = rec.stop();
  assert.equal(manifest.roomId, "test-room");
  assert.equal(manifest.deviceId, "dev-1");
  assert.equal(manifest.filePath, path);
  assert.equal(manifest.frameCount, 5);
  assert.equal(manifest.truncated, false);
  assert.ok(manifest.startedAtMs <= manifest.endedAtMs);
  assert.ok(manifest.durationMs >= 0);

  // expected byte layout: 20B header + 5 * (8B record header + frame)
  const expectedBytes = 20 + frames.reduce((n, f) => n + 8 + f.length, 0);
  assert.equal(manifest.totalBytes, expectedBytes);

  // header on disk
  const raw = readFileSync(path);
  assert.equal(raw.toString("ascii", 0, 4), RECORDER_MAGIC);
  assert.equal(raw.readUInt16BE(4), RECORDER_VERSION);
  assert.equal(raw.readUInt16BE(6), 0);

  // reader
  const parsed = readRecording(path);
  assert.equal(parsed.header.version, 1);
  assert.equal(parsed.frames.length, frames.length);
  let prevOffset = -1;
  const baseOffset = parsed.frames[0].offsetMs;
  for (let i = 0; i < frames.length; i++) {
    assert.deepEqual(parsed.frames[i].frame, frames[i], `frame ${i} byte-exact`);
    assert.ok(parsed.frames[i].offsetMs >= prevOffset, `offsetMs non-decreasing at ${i}`);
    assert.equal(parsed.frames[i].offsetMs - baseOffset, i * 17);
    prevOffset = parsed.frames[i].offsetMs;
  }
  assert.ok(/^[0-9a-f]{64}$/.test(parsed.sha256));
  assert.ok(verifyRecordingSha256(path, parsed.sha256));
  assert.ok(verifyRecordingSha256(path, manifest.sha256));
  assert.ok(verifyRecordingSha256(path, manifest.sha256.toUpperCase()));
});

test("tampered 1-byte recording fails verifyRecordingSha256", () => {
  const path = join(tmp, "tamper.yrmrec");
  const rec = new SessionRecorder({ filePath: path, roomId: "t" });
  rec.start();
  rec.recordFrame(makeFrame(0));
  const manifest = rec.stop();

  const raw = readFileSync(path);
  // flip one bit in the middle of the frame payload
  raw[Math.floor(raw.length / 2)] ^= 0x01;
  writeFileSync(path, raw);

  assert.equal(verifyRecordingSha256(path, manifest.sha256), false);

  // a rewritten header byte must also fail (whole-file hash)
  const raw2 = readFileSync(path);
  raw2.writeUInt8(0xff, 12);
  writeFileSync(path, raw2);
  assert.equal(verifyRecordingSha256(path, manifest.sha256), false);

  // missing file / wrong expected value
  assert.equal(verifyRecordingSha256(join(tmp, "nope.yrmrec"), manifest.sha256), false);
  assert.equal(verifyRecordingSha256(path, "0".repeat(64)), false);
});

test("maxBytes cap stops accepting frames cleanly, keeps written records intact", () => {
  const path = join(tmp, "cap.yrmrec");
  const frame = makeFrame(0, 16); // 16*16*4 = 1024B payload + 32B header = 1056B frame
  assert.equal(frame.length, 32 + 1024);

  // header(20) + one record(8+1056) = 1084; a second record would overflow
  const cap = 20 + 8 + frame.length; // exactly one record fits
  const rec = new SessionRecorder({ filePath: path, roomId: "t", maxBytes: cap });
  rec.start();

  assert.equal(rec.recordFrame(frame), true);
  assert.equal(rec.recordFrame(frame), false, "cap must reject");
  assert.equal(rec.recordFrame(frame), false, "cap stays latched");
  const manifest = rec.stop();
  assert.equal(manifest.truncated, true);
  assert.equal(manifest.frameCount, 1);
  assert.equal(manifest.totalBytes, cap);

  // file size must never exceed the cap
  const raw = readFileSync(path);
  assert.equal(raw.length, cap);

  // already-written record stays byte-intact and parseable
  const parsed = readRecording(path);
  assert.equal(parsed.frames.length, 1);
  assert.deepEqual(parsed.frames[0].frame, frame);

  // sha256 over the actual file must still verify (no corruption)
  assert.ok(verifyRecordingSha256(path, manifest.sha256));
});

test("invalid magic / truncated header rejected cleanly", () => {
  // wrong magic
  const bad = join(tmp, "bad-magic.yrmrec");
  writeFileSync(bad, Buffer.concat([Buffer.from("NOPE"), Buffer.alloc(16, 7)]));
  assert.throws(() => readRecording(bad), /YREC|magic/i);

  // truncated header (< 20 bytes)
  const short = join(tmp, "short-header.yrmrec");
  writeFileSync(short, Buffer.alloc(10));
  assert.throws(() => readRecording(short), /too small|header/i);
  writeFileSync(short, Buffer.alloc(19));
  assert.throws(() => readRecording(short), /too small|header/i);

  // header-only file with valid magic parses with zero frames
  const hdrOnly = join(tmp, "hdr-only.yrmrec");
  const h = Buffer.alloc(RECORDER_HEADER_SIZE);
  h.write(RECORDER_MAGIC, 0, 4, "ascii");
  h.writeUInt16BE(RECORDER_VERSION, 4);
  h.writeBigUInt64BE(BigInt(123456789), 8);
  writeFileSync(hdrOnly, h);
  const parsed = readRecording(hdrOnly);
  assert.equal(parsed.frames.length, 0);
  assert.equal(parsed.header.startedAtMs, 123456789);

  // truncated record body rejected cleanly
  const trunc = join(tmp, "trunc-body.yrmrec");
  writeFileSync(trunc, Buffer.concat([h, Buffer.from([0, 0, 0, 5]), Buffer.from([1, 2, 3])]));
  assert.throws(() => readRecording(trunc), /truncated/i);

  // missing file throws descriptive error
  assert.throws(() => readRecording(join(tmp, "missing.yrmrec")), /cannot read|ENOENT/i);
});

test("recordFrame after stop returns false and never throws", () => {
  const path = join(tmp, "stopped.yrmrec");
  const rec = new SessionRecorder({ filePath: path, roomId: "t" });
  rec.start();
  rec.recordFrame(makeFrame(0));
  rec.stop();
  assert.equal(rec.recordFrame(makeFrame(1)), false);
  // empty frame is rejected, never throws
  const rec2 = new SessionRecorder({ filePath: join(tmp, "empty.yrmrec"), roomId: "t" });
  rec2.start();
  assert.equal(rec2.recordFrame(new Uint8Array(0)), false);
  const m2 = rec2.stop();
  assert.equal(m2.truncated, true);
  assert.equal(m2.frameCount, 0);
});
