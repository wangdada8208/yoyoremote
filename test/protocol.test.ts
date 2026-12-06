import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FRAME_MAGIC,
  HEADER_SIZE,
  FrameType,
  FrameFlags,
  encodeVideoFrame,
  decodeHeader,
  roomIdHash,
  isQuality,
  isInputEvent,
  isRoomCommand,
  QUALITY_PRESETS,
  PROTOCOL_VERSION,
} from "@yoyoremote/protocol";

test("PROTOCOL_VERSION is 1", () => {
  assert.equal(PROTOCOL_VERSION, 1);
});

test("quality presets match UU 远程 档位", () => {
  assert.deepEqual(Object.keys(QUALITY_PRESETS), ["auto", "saver", "hd", "uhd", "master"]);
  assert.equal(QUALITY_PRESETS.auto.label, "自动");
  assert.equal(QUALITY_PRESETS.saver.label, "极致省流");
  assert.equal(QUALITY_PRESETS.hd.label, "高清");
  assert.equal(QUALITY_PRESETS.uhd.label, "超清");
  assert.equal(QUALITY_PRESETS.master.label, "原画");
  assert.ok(QUALITY_PRESETS.saver.fps < QUALITY_PRESETS.master.fps);
});

test("isQuality accepts only preset ids", () => {
  assert.ok(isQuality("saver"));
  assert.ok(isQuality("master"));
  assert.ok(!isQuality("ultra"));
  assert.ok(!isQuality(42));
  assert.ok(!isQuality(null));
});

test("isInputEvent validates event kinds", () => {
  assert.ok(isInputEvent({ kind: "mouse.move", x: 1, y: 2 }));
  assert.ok(isInputEvent({ kind: "mouse.down", button: 0, x: 0, y: 0 }));
  assert.ok(isInputEvent({ kind: "mouse.up", button: 2, x: 0, y: 0 }));
  assert.ok(isInputEvent({ kind: "mouse.wheel", deltaX: 0, deltaY: -120, x: 0, y: 0 }));
  assert.ok(
    isInputEvent({ kind: "key.down", code: "KeyA", key: "a", modifiers: { ctrl: false, shift: false, alt: false, meta: false } }),
  );
  assert.ok(
    isInputEvent({ kind: "key.up", code: "KeyA", key: "a", modifiers: { ctrl: false, shift: false, alt: false, meta: false } }),
  );
  assert.ok(!isInputEvent({ kind: "mouse.drag", x: 0, y: 0 }));
  assert.ok(!isInputEvent("mouse.move"));
  assert.ok(!isInputEvent(null));
});

test("video frame encode/decode round-trip", () => {
  const rgba = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = i % 251;
  const frame = encodeVideoFrame({
    seq: 42,
    timestampMs: 1_700_000_000_123,
    roomId: "sess-abc",
    width: 8,
    height: 8,
    rgba,
    keyframe: true,
    lowLatency: false,
  });
  assert.equal(frame.length, HEADER_SIZE + 8 * 8 * 4);
  assert.equal(frame.readUInt32BE(0), FRAME_MAGIC);

  const header = decodeHeader(frame);
  assert.ok(header);
  assert.equal(header.seq, 42);
  assert.equal(header.width, 8);
  assert.equal(header.height, 8);
  assert.equal(header.type, FrameType.VIDEO_RGBA);
  assert.equal(header.flags & FrameFlags.KEYFRAME, FrameFlags.KEYFRAME);
  assert.equal(header.roomId, roomIdHash("sess-abc"));
  assert.equal(header.payloadOffset, HEADER_SIZE);

  const payload = frame.subarray(header.payloadOffset, header.payloadOffset + header.payloadLen);
  assert.deepEqual(Buffer.from(payload), Buffer.from(rgba));
});

test("encodeVideoFrame rejects mismatched payload length", () => {
  assert.throws(() =>
    encodeVideoFrame({
      seq: 1,
      timestampMs: 0,
      roomId: "s",
      width: 4,
      height: 4,
      rgba: new Uint8Array(10), // wrong: needs 64
    }),
  );
});

test("decodeHeader rejects bad magic and truncated frames", () => {
  const good = encodeVideoFrame({
    seq: 1,
    timestampMs: 0,
    roomId: "s",
    width: 2,
    height: 2,
    rgba: new Uint8Array(16),
  });
  const badMagic = Buffer.from(good);
  badMagic.writeUInt32BE(0xdeadbeef, 0);
  assert.equal(decodeHeader(badMagic), null);
  assert.equal(decodeHeader(good.subarray(0, HEADER_SIZE - 1)), null);
  assert.equal(decodeHeader(good.subarray(0, HEADER_SIZE + 2)), null);
});

test("roomIdHash is stable and 32-bit", () => {
  const h1 = roomIdHash("session-xyz");
  const h2 = roomIdHash("session-xyz");
  assert.equal(h1, h2);
  assert.ok(h1 >= 0 && h1 <= 0xffffffff);
  assert.notEqual(h1, roomIdHash("session-abc"));
});

test("isRoomCommand validates toolbar commands", () => {
  assert.ok(isRoomCommand({ kind: "view_only", on: true }));
  assert.ok(isRoomCommand({ kind: "mute", on: false }));
  assert.ok(isRoomCommand({ kind: "mic", on: true }));
  assert.ok(isRoomCommand({ kind: "privacy_screen", on: true }));
  assert.ok(isRoomCommand({ kind: "lock" }));
  assert.ok(isRoomCommand({ kind: "power", action: "shutdown" }));
  assert.ok(isRoomCommand({ kind: "power", action: "shutdown", afterMinutes: 30 }));
  assert.ok(isRoomCommand({ kind: "channel", index: 2 }));

  assert.ok(!isRoomCommand({ kind: "view_only" })); // missing on
  assert.ok(!isRoomCommand({ kind: "mute", on: "yes" })); // wrong type
  assert.ok(!isRoomCommand({ kind: "power", action: "explode" }));
  assert.ok(!isRoomCommand({ kind: "power", action: "shutdown", afterMinutes: 0 }));
  assert.ok(!isRoomCommand({ kind: "channel", index: -1 }));
  assert.ok(!isRoomCommand({ kind: "channel", index: 1.5 }));
  assert.ok(!isRoomCommand({ kind: "nope" }));
  assert.ok(!isRoomCommand(null));
  assert.ok(!isRoomCommand(42));
});
