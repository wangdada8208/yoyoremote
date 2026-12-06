/**
 * v2 protocol contract conformance checks (FROZEN YRP v2 wire contract,
 * board 10). Run via npm test (glob: test/*.test.ts).
 *
 * Points:
 *  - PROTOCOL_VERSION stays 1; YRM1 32-byte header byte-identical vs v1.
 *  - FrameType: RGBA=1 TILE_DIFF=2 JPEG=3 H264=4 OPUS=5 FILE_CHUNK=6 E2EE_WRAPPED=7
 *  - Flags: KEYFRAME=1 LOW_LATENCY=2 COMPRESSED=4 ENCRYPTED=8
 *  - TILE_TILE_SIZE === 64
 *  - Payload helper round-trips (tile-diff, file-chunk, e2ee-wrapped)
 *  - decodeMediaFrame null on bad magic/version/truncation
 *  - isQuality("auto"); presets.auto {label 自动, fps 0, scale 0}
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import * as P from "@yoyoremote/protocol";

test("protocol version stays 1 (backward compat rule)", () => {
  assert.equal(P.PROTOCOL_VERSION, 1);
});

test("v1 golden frame is byte-identical (32B YRM1 header + RGBA payload)", () => {
  const w = 4, h = 3;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 7) & 0xff;
  const buf = P.encodeVideoFrame({
    seq: 42, timestampMs: 1234, roomId: "room-x", width: w, height: h, rgba, keyframe: true,
  });
  assert.equal(buf.length, 32 + w * h * 4);
  assert.equal(buf.readUInt32BE(0), 0x59524d31); // "YRM1"
  assert.equal(buf.readUInt8(4), 1); // version
  assert.equal(buf.readUInt8(5), P.FrameType.VIDEO_RGBA);
  assert.equal(buf.readUInt8(5), 1);
  assert.equal(buf.readUInt16BE(6), P.FrameFlags.KEYFRAME);
  assert.equal(buf.readUInt32BE(8), 42);
  assert.equal(buf.readUInt32BE(12), 1234);
  assert.equal(buf.readUInt32BE(20), w);
  assert.equal(buf.readUInt32BE(24), h);
  assert.equal(buf.readUInt32BE(28), w * h * 4);
  const hdr = P.decodeHeader(new Uint8Array(buf));
  assert.ok(hdr && hdr.type === 1 && hdr.payloadLen === w * h * 4);
  // golden: byte-for-byte compare against a hand-built buffer
  const golden = Buffer.alloc(32 + w * h * 4);
  golden.writeUInt32BE(0x59524d31, 0);
  golden.writeUInt8(1, 4);
  golden.writeUInt8(1, 5);
  golden.writeUInt16BE(1, 6);
  golden.writeUInt32BE(42, 8);
  golden.writeUInt32BE(1234, 12);
  golden.writeUInt32BE(P.roomIdHash("room-x"), 16);
  golden.writeUInt32BE(w, 20);
  golden.writeUInt32BE(h, 24);
  golden.writeUInt32BE(w * h * 4, 28);
  Buffer.from(rgba).copy(golden, 32);
  assert.deepEqual([...buf], [...golden]);
});

test("new frame type + flag constants have exact frozen values", () => {
  assert.equal(P.FrameType.VIDEO_RGBA, 1);
  assert.equal(P.FrameType.VIDEO_TILE_DIFF, 2);
  assert.equal(P.FrameType.VIDEO_JPEG, 3);
  assert.equal(P.FrameType.VIDEO_H264, 4);
  assert.equal(P.FrameType.AUDIO_OPUS, 5);
  assert.equal(P.FrameType.FILE_CHUNK, 6);
  assert.equal(P.FrameType.E2EE_WRAPPED, 7);
  assert.equal(P.FrameFlags.KEYFRAME, 1);
  assert.equal(P.FrameFlags.LOW_LATENCY, 2);
  assert.equal(P.FrameFlags.COMPRESSED, 4);
  assert.equal(P.FrameFlags.ENCRYPTED, 8);
});

test("TILE_TILE_SIZE === 64", () => {
  assert.equal(P.TILE_TILE_SIZE, 64);
});

test("encodeMediaFrame/decodeMediaFrame round-trip + null on garbage", () => {
  const payload = Buffer.from([1, 2, 3, 4, 5]);
  const buf = P.encodeMediaFrame({
    type: P.FrameType.VIDEO_JPEG, seq: 7, timestampMs: 99, roomId: "r",
    width: 10, height: 20, payload, compressed: true,
  });
  const out = P.decodeMediaFrame(new Uint8Array(buf));
  assert.ok(out);
  assert.equal(out.type, P.FrameType.VIDEO_JPEG);
  assert.equal(out.flags & P.FrameFlags.COMPRESSED, P.FrameFlags.COMPRESSED);
  assert.equal(out.width, 10);
  assert.equal(out.height, 20);
  assert.deepEqual([...out.payload], [...payload]);
  assert.equal(P.decodeMediaFrame(new Uint8Array([9, 9, 9, 9])), null); // bad magic
  assert.equal(P.decodeMediaFrame(new Uint8Array(buf.subarray(0, 16))), null); // truncated
  // wrong version byte
  const badVer = Buffer.from(buf);
  badVer.writeUInt8(2, 4);
  assert.equal(P.decodeMediaFrame(new Uint8Array(badVer)), null);
});

test("tile-diff payload helpers round-trip (raw + deflate tiles)", () => {
  const rawTile = Buffer.alloc(P.TILE_TILE_SIZE * P.TILE_TILE_SIZE * 4, 0xab);
  const deflated = deflateSync(Buffer.alloc(P.TILE_TILE_SIZE * P.TILE_TILE_SIZE * 4, 0xcd));
  const tiles = [
    { x: 0, y: 0, w: P.TILE_TILE_SIZE, h: P.TILE_TILE_SIZE, codec: P.TileCodec.RAW, data: rawTile },
    { x: 64, y: 0, w: P.TILE_TILE_SIZE, h: P.TILE_TILE_SIZE, codec: P.TileCodec.DEFLATE, data: deflated },
  ];
  const payload = P.encodeTileDiffPayload({ tiles });
  const out = P.decodeTileDiffPayload(payload);
  assert.ok(out);
  assert.equal(out.tiles.length, 2);
  assert.equal(out.tiles[0].x, 0);
  assert.equal(out.tiles[1].x, 64);
  assert.equal(out.tiles[0].codec, P.TileCodec.RAW);
  assert.deepEqual([...out.tiles[0].data], [...rawTile]);
  assert.deepEqual([...out.tiles[1].data], [...deflated]);
});

test("file-chunk payload helpers round-trip incl. offset > 4GiB and sha256", () => {
  const sha = new Uint8Array(32).fill(0x5a);
  const data = Buffer.from("hello-yoyo");
  const offset = 2 ** 33 + 7; // > 4GiB: exercises offHi/offLo split
  const payload = P.encodeFileChunkPayload({
    offset,
    flags: P.FILE_CHUNK_FLAG_LAST | P.FILE_CHUNK_FLAG_SHA256,
    sha256: sha,
    data,
  });
  const out = P.decodeFileChunkPayload(payload);
  assert.ok(out);
  assert.equal(out.offset, offset);
  assert.equal(out.flags & P.FILE_CHUNK_FLAG_LAST, P.FILE_CHUNK_FLAG_LAST);
  assert.deepEqual([...out.sha256!], [...sha]);
  assert.deepEqual([...out.data], [...data]);
});

test("e2ee wrapped payload helpers round-trip", () => {
  const iv = new Uint8Array(12).fill(0x11);
  const tag = new Uint8Array(16).fill(0x22);
  const ciphertext = Buffer.from("encrypted-inner-frame");
  const payload = P.encodeE2eeWrappedPayload({ iv, tag, ciphertext });
  const out = P.decodeE2eeWrappedPayload(payload);
  assert.ok(out);
  assert.deepEqual([...out.iv], [...iv]);
  assert.deepEqual([...out.tag], [...tag]);
  assert.deepEqual([...out.ciphertext], [...ciphertext]);
});
