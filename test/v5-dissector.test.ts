import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import {
  FRAME_MAGIC,
  HEADER_SIZE,
  FrameType,
  FrameFlags,
  encodeVideoFrame,
  encodeMediaFrame,
  encodeTileDiff,
  encodeH264Frame,
  encodeAudioOpusFrame,
  encodeFileChunkPayload,
  encodeE2eeWrappedPayload,
  encodeTunnelChunkPayload,

} from "@yoyoremote/protocol";
import { dissectFrame, formatDissection } from "../scripts/yrp-dissector.ts";

const ROOM_ID = "dissector-room";

function u16(v: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(v);
  return b;
}

function u8(v: number): Buffer {
  return Buffer.from([v]);
}

function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v);
  return b;
}

function rgba(width: number, height: number, fill = 0x7f): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  buf.fill(fill);
  return buf;
}

// ---------------------------------------------------------------------------
// 1. VIDEO_RGBA
// ---------------------------------------------------------------------------

test("VIDEO_RGBA: dissectFrame returns valid details", () => {
  const frame = encodeVideoFrame({ seq: 7, timestampMs: 1234, roomId: ROOM_ID, width: 4, height: 3, rgba: rgba(4, 3), keyframe: true, lowLatency: true });
  const d = dissectFrame(frame);
  assert.equal(d.valid, true);
  assert.equal(d.error, undefined);
  assert.equal(d.header!.type, FrameType.VIDEO_RGBA);
  assert.equal(d.header!.typeName, "VIDEO_RGBA");
  assert.equal(d.header!.version, 1);
  assert.equal(d.header!.seq, 7);
  assert.equal(d.header!.timestampMs, 1234);
  assert.equal(d.header!.width, 4);
  assert.equal(d.header!.height, 3);
  assert.equal(d.header!.payloadLen, 4 * 3 * 4);
  assert.equal(d.header!.totalBytes, frame.length);
  assert.deepEqual(d.header!.flagNames, ["KEYFRAME", "LOW_LATENCY"]);
  assert.deepEqual(d.details, { expectedRgbaBytes: 4 * 3 * 4, matchesDims: true });
});

// ---------------------------------------------------------------------------
// 2. VIDEO_TILE_DIFF
// ---------------------------------------------------------------------------

test("VIDEO_TILE_DIFF: dissectFrame parses tile count and tile headers", () => {
  // Manual tile payload: 2 tiles, one RAW (codec 0), one DEFLATE (codec 1).
  const tileBytes = 2 * 2 * 4;
  const tileRaw = new Uint8Array(tileBytes).fill(0xaa);
  const tileZ = deflateRawSync(tileRaw); // uniform data compresses => DEFLATE codec
  assert.ok(tileZ.length < tileBytes, "deflate fixture should shrink");
  const payload = Buffer.concat([
    u16(2),
    u16(0), u16(0), u16(2), u16(2), u8(0), u32(tileRaw.length), Buffer.from(tileRaw),
    u16(4), u16(4), u16(2), u16(2), u8(1), u32(tileZ.length), Buffer.from(tileZ),
  ]);
  const frame = encodeMediaFrame({
    type: FrameType.VIDEO_TILE_DIFF,
    payload,
    seq: 2,
    timestampMs: 20,
    roomId: ROOM_ID,
    width: 8,
    height: 8,
    compressed: true,
  });
  const d = dissectFrame(frame);
  assert.equal(d.valid, true);
  assert.equal(d.header!.typeName, "VIDEO_TILE_DIFF");
  assert.deepEqual(d.details, {
    tileCount: 2,
    rawTiles: 1,
    deflateTiles: 1,
    compressedBytes: tileZ.length,
    coveredPixels: 2 * 4,
  });
});

test("VIDEO_TILE_DIFF: truncated payload does not crash", () => {
  // Claim 3 tiles but only supply a partial 5-byte tile header.
  const payload = Buffer.concat([u16(3), Buffer.alloc(5)]);
  const frame = encodeMediaFrame({
    type: FrameType.VIDEO_TILE_DIFF,
    payload,
    seq: 1,
    timestampMs: 1,
    roomId: ROOM_ID,
    width: 8,
    height: 8,
  });
  const d = dissectFrame(frame);
  assert.equal(d.valid, true);
  assert.equal(d.details!.tileCount, 3);
  assert.equal((d.details!.rawTiles as number) + (d.details!.deflateTiles as number), 0);
});

// ---------------------------------------------------------------------------
// 3. VIDEO_JPEG
// ---------------------------------------------------------------------------

test("VIDEO_JPEG: dissectFrame checks SOI/EOI markers", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0x03, 0xff, 0xd9]);
  const frame = encodeMediaFrame({ type: FrameType.VIDEO_JPEG, payload: jpeg, seq: 3, timestampMs: 30, roomId: ROOM_ID, width: 64, height: 32 });
  const d = dissectFrame(frame);
  assert.equal(d.valid, true);
  assert.equal(d.header!.typeName, "VIDEO_JPEG");
  assert.deepEqual(d.details, { hasSoiMarker: true, hasEoiMarker: true, jpegBytes: jpeg.length });
});

test("VIDEO_JPEG: missing markers reported false", () => {
  const junk = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  const frame = encodeMediaFrame({ type: FrameType.VIDEO_JPEG, payload: junk, seq: 5, timestampMs: 100, roomId: ROOM_ID, width: 1, height: 1 });
  const d = dissectFrame(frame);
  assert.deepEqual(d.details, { hasSoiMarker: false, hasEoiMarker: false, jpegBytes: 4 });
});

// ---------------------------------------------------------------------------
// 4. VIDEO_H264
// ---------------------------------------------------------------------------

test("VIDEO_H264: dissectFrame splits Annex-B NAL units", () => {
  // Access unit with SPS + PPS + IDR, mixing 4-byte and 3-byte start codes.
  const au = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e]), // 0x67 & 0x1f = 7 SPS
    Buffer.from([0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80]), // 0x68 & 0x1f = 8 PPS
    Buffer.from([0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00]), // 0x65 & 0x1f = 5 IDR
  ]);
  const frame = encodeH264Frame({ seq: 11, timestampMs: 555, roomId: ROOM_ID, width: 1280, height: 720, nalUnit: au, keyframe: true });
  const d = dissectFrame(frame);
  assert.equal(d.valid, true);
  assert.equal(d.header!.typeName, "VIDEO_H264");
  assert.equal(d.details!.nalCount, 3);
  assert.deepEqual(d.details!.nalTypes, ["SPS", "PPS", "IDR"]);
  assert.equal(d.details!.hasSps, true);
  assert.equal(d.details!.hasPps, true);
  assert.equal(d.details!.hasIdr, true);
});

// ---------------------------------------------------------------------------
// 5. AUDIO_OPUS
// ---------------------------------------------------------------------------

test("AUDIO_OPUS: dissectFrame reads channels/sampleRate from header", () => {
  const opusPacket = Buffer.from([0xf8, 0xff, 0xfe, 0x01, 0x02]);
  const frame = encodeAudioOpusFrame({ seq: 21, timestampMs: 700, roomId: ROOM_ID, channels: 2, sampleRateHz: 48000, opusPacket });
  const d = dissectFrame(frame);
  assert.equal(d.valid, true);
  assert.equal(d.header!.typeName, "AUDIO_OPUS");
  assert.deepEqual(d.details, { channels: 2, sampleRateHz: 48000, opusBytes: opusPacket.length });
});

// ---------------------------------------------------------------------------
// 6. FILE_CHUNK
// ---------------------------------------------------------------------------

test("FILE_CHUNK: dissectFrame parses transferId, flags, sha256, offset", () => {
  const sha256 = Buffer.alloc(32, 0xab);
  const data = Buffer.alloc(100, 0x11);
  const payload = encodeFileChunkPayload({ offset: 0x1_0000_0000 + 4096, flags: 0b11, sha256, data });
  const transferIdHash = 0xdeadbeef;
  const buf = encodeMediaFrame({
    type: FrameType.FILE_CHUNK,
    payload,
    seq: 6,
    timestampMs: 900,
    roomId: ROOM_ID,
    width: transferIdHash, // transferIdHash
    height: 100, // chunkSizeMax
  });
  const d = dissectFrame(buf);
  assert.equal(d.valid, true);
  assert.equal(d.header!.typeName, "FILE_CHUNK");
  assert.deepEqual(d.details, {
    transferIdHashHex: "0xdeadbeef",
    offset: 0x1_0000_0000 + 4096,
    flags: 0b11,
    last: true,
    hasSha256: true,
    dataBytes: 100,
  });
});

// ---------------------------------------------------------------------------
// 7. E2EE_WRAPPED
// ---------------------------------------------------------------------------

test("E2EE_WRAPPED: dissectFrame parses cipherVersion/iv/tag/ct", () => {
  const iv = Buffer.alloc(12, 7);
  const tag = Buffer.alloc(16, 9);
  const ct = Buffer.alloc(50, 3);
  const payload = encodeE2eeWrappedPayload({ iv, tag, ciphertext: ct });
  const buf = encodeMediaFrame({
    type: FrameType.E2EE_WRAPPED,
    payload,
    seq: 31,
    timestampMs: 111,
    roomId: ROOM_ID,
    width: 640,
    height: 480,
    encrypted: true,
  });
  const d = dissectFrame(buf);
  assert.equal(d.valid, true);
  assert.equal(d.header!.typeName, "E2EE_WRAPPED");
  assert.equal((d.header!.flags & FrameFlags.ENCRYPTED) !== 0, true);
  assert.deepEqual(d.details, { cipherVersion: 1, ivLen: 12, tagLen: 16, ciphertextBytes: 50 });
});

// ---------------------------------------------------------------------------
// 8. TUNNEL_DATA
// ---------------------------------------------------------------------------

test("TUNNEL_DATA: dissectFrame parses tunnelId, seq, FIN", () => {
  const tunnelIdHash = 0xc0ffee01;
  const payload = encodeTunnelChunkPayload({ seq: 4242, flags: 1, data: Buffer.from("hello tunnel") });
  const buf = encodeMediaFrame({
    type: FrameType.TUNNEL_DATA,
    payload,
    seq: 8,
    timestampMs: 800,
    roomId: ROOM_ID,
    width: tunnelIdHash,
    height: 0,
  });
  const d = dissectFrame(buf);
  assert.equal(d.valid, true);
  assert.equal(d.header!.typeName, "TUNNEL_DATA");
  assert.deepEqual(d.details, { tunnelIdHashHex: "0xc0ffee01", seq: 4242, fin: true, dataBytes: 12 });
});

// ---------------------------------------------------------------------------
// formatDissection
// ---------------------------------------------------------------------------

test("formatDissection includes frame type name and key stats", () => {
  const rgbaFrame = encodeVideoFrame({ seq: 7, timestampMs: 1234, roomId: ROOM_ID, width: 4, height: 3, rgba: rgba(4, 3) });
  const text = formatDissection(dissectFrame(rgbaFrame));
  assert.match(text, /VIDEO_RGBA/);
  assert.match(text, /seq=7/);
  assert.match(text, /dims=4x3/);
  assert.match(text, /matchesDims: true/);

  const invalid = formatDissection({ valid: false, error: "bad magic" });
  assert.match(invalid, /INVALID FRAME: bad magic/);
});

// ---------------------------------------------------------------------------
// Garbage / truncated buffers must return { valid: false, error } without throwing.
// ---------------------------------------------------------------------------

test("garbage and truncated buffers return { valid: false, error } without throwing", () => {
  const good = encodeVideoFrame({ seq: 1, timestampMs: 1, roomId: ROOM_ID, width: 2, height: 2, rgba: rgba(2, 2) });
  const cases: Array<[string, Uint8Array]> = [
    ["empty", new Uint8Array(0)],
    ["too short", new Uint8Array(7)],
    ["garbage", new Uint8Array(200).fill(0x41)],
    ["truncated payload", good.subarray(0, good.length - 4)],
    ["bad version", (() => { const b = Uint8Array.from(good); b[4] = 9; return b; })()],
    ["bad magic", (() => { const b = Uint8Array.from(good); b[0] = 0xde; b[1] = 0xad; b[2] = 0xbe; b[3] = 0xef; return b; })()],
  ];

  for (const [name, buf] of cases) {
    let d;
    assert.doesNotThrow(() => { d = dissectFrame(buf); }, `dissectFrame threw for ${name}`);
    assert.equal(d!.valid, false, `expected invalid for ${name}`);
    assert.equal(typeof d!.error, "string");
    assert.ok(d!.error!.length > 0, `expected error message for ${name}`);
    assert.equal(d!.header, undefined, `must not expose a header for ${name}`);
  }
});
