/**
 * v3 protocol contract conformance checks (FROZEN YRP v3 wire contract).
 * 100% backward compatible with v1+v2: PROTOCOL_VERSION stays 1, YRM1
 * 32-byte big-endian header byte-identical.
 *
 * Run via npm test (glob: test/*.test.ts).
 *
 * Points:
 *  - FrameType.TUNNEL_DATA === 8, TUNNEL_FLAG_FIN === 1 << 0
 *  - tunnelIdHash is FNV-1a (same algorithm as roomIdHash / transferIdHash)
 *  - TUNNEL_DATA payload round-trip ([u32 seq][u8 flags][data]) + edge cases
 *  - decodeTunnelFrame rejects wrong frame type and corrupt payloads
 *  - AUDIO_OPUS / VIDEO_H264 encode/decode helpers round-trip
 *  - corrupt/truncated media frames -> null
 *  - v3 message type guards (flat v:1 messages) + direction whitelists
 *  - all 13 new types accepted by isV2Message / V2_MESSAGE_TYPES
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as P from "@yoyoremote/protocol";

// ---------------------------------------------------------------------------
// Constants (frozen values)
// ---------------------------------------------------------------------------

test("v3 constants: TUNNEL_DATA === 8, TUNNEL_FLAG_FIN === 1 << 0, version stays 1", () => {
  assert.equal(P.PROTOCOL_VERSION, 1);
  assert.equal(P.FrameType.TUNNEL_DATA, 8);
  assert.equal(P.TUNNEL_FLAG_FIN, 1);
  assert.equal(P.TUNNEL_FLAG_FIN, 1 << 0);
  // existing frame types unchanged
  assert.equal(P.FrameType.E2EE_WRAPPED, 7);
});

test("tunnelIdHash is FNV-1a and matches roomIdHash / transferIdHash", () => {
  // Known FNV-1a 32-bit values for the algorithm under test:
  assert.equal(P.roomIdHash(""), 0x811c9dc5);
  assert.equal(P.tunnelIdHash("a"), 0xe40c292c);
  assert.equal(P.tunnelIdHash("foobar"), 0xbf9cf968);
  assert.equal(P.tunnelIdHash("tunnel-42"), P.roomIdHash("tunnel-42"));
  assert.equal(P.tunnelIdHash("tunnel-42"), P.transferIdHash("tunnel-42"));
  assert.equal(P.tunnelIdHash("x"), P.roomIdHash("x"));
  // hash fits in u32
  assert.ok(P.tunnelIdHash("some-very-long-tunnel-identifier-string") >= 0);
  assert.ok(P.tunnelIdHash("some-very-long-tunnel-identifier-string") <= 0xffffffff);
});

// ---------------------------------------------------------------------------
// TUNNEL_DATA binary media plane
// ---------------------------------------------------------------------------

function encodeTunnelFrame(
  tunnelId: string,
  seq: number,
  flags: number,
  data: Uint8Array,
  seqNo = 0,
  timestampMs = 0,
): Buffer {
  const payload = P.encodeTunnelChunkPayload({ seq, flags, data });
  return P.encodeMediaFrame({
    type: P.FrameType.TUNNEL_DATA,
    payload,
    seq: seqNo,
    timestampMs,
    roomId: "room-t",
    width: P.tunnelIdHash(tunnelId),
    height: 0,
  });
}

test("encodeTunnelChunkPayload layout: [u32 seq][u8 flags][data]", () => {
  const payload = P.encodeTunnelChunkPayload({
    seq: 0x01020304,
    flags: P.TUNNEL_FLAG_FIN,
    data: Buffer.from([0xaa, 0xbb]),
  });
  assert.equal(payload.length, 5 + 2);
  assert.equal(payload.readUInt32BE(0), 0x01020304);
  assert.equal(payload.readUInt8(4), 1); // TUNNEL_FLAG_FIN === bit0
  assert.deepEqual([...payload.subarray(5)], [0xaa, 0xbb]);
});

test("encodeTunnelChunkPayload rejects out-of-range seq", () => {
  assert.throws(() => P.encodeTunnelChunkPayload({ seq: -1, flags: 0, data: new Uint8Array() }));
  assert.throws(() => P.encodeTunnelChunkPayload({ seq: 2 ** 32, flags: 0, data: new Uint8Array() }));
  assert.throws(() => P.encodeTunnelChunkPayload({ seq: 1.5, flags: 0, data: new Uint8Array() }));
  // boundary: u32 max is allowed
  assert.doesNotThrow(() => P.encodeTunnelChunkPayload({ seq: 0xffffffff, flags: 0, data: new Uint8Array() }));
});

test("TUNNEL_DATA frame round-trip: tunnelIdHash + chunk payload", () => {
  const frame = encodeTunnelFrame("tunnel-42", 7, 0, Buffer.from("hello tunnel"), 3, 1234);
  // header checks
  const hdr = P.decodeHeader(new Uint8Array(frame));
  assert.ok(hdr);
  assert.equal(hdr.type, P.FrameType.TUNNEL_DATA);
  assert.equal(hdr.width, P.tunnelIdHash("tunnel-42"));
  assert.equal(hdr.height, 0);
  assert.equal(hdr.seq, 3);
  assert.equal(hdr.timestampMs, 1234);

  const decoded = P.decodeMediaFrame(new Uint8Array(frame));
  assert.ok(decoded);
  const tunnel = P.decodeTunnelFrame(decoded);
  assert.ok(tunnel);
  assert.equal(tunnel.tunnelIdHash, P.tunnelIdHash("tunnel-42"));
  assert.equal(tunnel.chunk.seq, 7);
  assert.equal(tunnel.chunk.flags, 0);
  assert.deepEqual([...tunnel.chunk.data], [...Buffer.from("hello tunnel")]);
});

test("TUNNEL_DATA round-trip with FIN flag and empty data", () => {
  const payload = P.encodeTunnelChunkPayload({ seq: 4294967295, flags: P.TUNNEL_FLAG_FIN, data: new Uint8Array() });
  const frame = P.encodeMediaFrame({
    type: P.FrameType.TUNNEL_DATA,
    payload,
    seq: 1,
    timestampMs: 0,
    roomId: "r",
    width: P.tunnelIdHash("eof"),
    height: 0,
  });
  const decoded = P.decodeMediaFrame(new Uint8Array(frame));
  assert.ok(decoded);
  const tunnel = P.decodeTunnelFrame(decoded);
  assert.ok(tunnel);
  assert.equal(tunnel.tunnelIdHash, P.tunnelIdHash("eof"));
  assert.equal(tunnel.chunk.seq, 4294967295);
  assert.equal(tunnel.chunk.flags & P.TUNNEL_FLAG_FIN, P.TUNNEL_FLAG_FIN);
  assert.equal(tunnel.chunk.data.length, 0);
});

test("decodeTunnelChunkPayload edge cases: truncated / empty", () => {
  assert.equal(P.decodeTunnelChunkPayload(new Uint8Array()), null);
  assert.equal(P.decodeTunnelChunkPayload(new Uint8Array([0, 0, 0])), null);
  assert.equal(P.decodeTunnelChunkPayload(new Uint8Array([0, 0, 0, 0])), null); // < 5 bytes
  const ok = P.decodeTunnelChunkPayload(Buffer.from([0, 0, 0, 1, 0])); // 5 bytes, empty data
  assert.ok(ok);
  assert.equal(ok!.seq, 1);
  assert.equal(ok!.flags, 0);
  assert.equal(ok!.data.length, 0);
});

test("decodeTunnelFrame rejects wrong frame type and truncated payload", () => {
  // non-TUNNEL_DATA frame
  const jpeg = P.decodeMediaFrame(
    new Uint8Array(
      P.encodeMediaFrame({ type: P.FrameType.VIDEO_JPEG, payload: Buffer.from([1]), seq: 0, timestampMs: 0, roomId: "r", width: 1, height: 1 }),
    ),
  );
  assert.ok(jpeg);
  assert.equal(P.decodeTunnelFrame(jpeg), null);

  // TUNNEL_DATA with payload < 5 bytes -> header ok, payload malformed
  const short = P.decodeMediaFrame(
    new Uint8Array(
      P.encodeMediaFrame({ type: P.FrameType.TUNNEL_DATA, payload: Buffer.from([1, 2, 3]), seq: 0, timestampMs: 0, roomId: "r", width: 9, height: 0 }),
    ),
  );
  assert.ok(short);
  assert.equal(P.decodeTunnelFrame(short), null);

  // truncated frame (bad magic) -> decodeMediaFrame already null
  assert.equal(P.decodeMediaFrame(new Uint8Array([1, 2, 3])), null);
});

// ---------------------------------------------------------------------------
// AUDIO_OPUS + VIDEO_H264 helpers
// ---------------------------------------------------------------------------

test("encodeAudioOpusFrame/decodeAudioOpusFrame round-trip", () => {
  const opus = Buffer.from([0xf8, 0xff, 0xfe, 0x01, 0x02, 0x03]);
  const buf = P.encodeAudioOpusFrame({
    seq: 11,
    timestampMs: 5678,
    roomId: "room-a",
    channels: 2,
    sampleRateHz: 48000,
    opusPacket: opus,
  });
  const frame = P.decodeMediaFrame(new Uint8Array(buf));
  assert.ok(frame);
  assert.equal(frame.type, P.FrameType.AUDIO_OPUS);
  assert.equal(frame.width, 2); // channels
  assert.equal(frame.height, 48000); // sampleRateHz
  assert.equal(frame.seq, 11);
  assert.equal(frame.timestampMs, 5678);

  const audio = P.decodeAudioOpusFrame(frame);
  assert.ok(audio);
  assert.equal(audio.channels, 2);
  assert.equal(audio.sampleRateHz, 48000);
  assert.deepEqual([...audio.opusPacket], [...opus]);
});

test("decodeAudioOpusFrame rejects non-OPUS frame", () => {
  const buf = P.decodeMediaFrame(
    new Uint8Array(
      P.encodeMediaFrame({ type: P.FrameType.VIDEO_RGBA, payload: Buffer.alloc(4), seq: 0, timestampMs: 0, roomId: "r", width: 1, height: 1 }),
    ),
  );
  assert.ok(buf);
  assert.equal(P.decodeAudioOpusFrame(buf), null);
});

test("encodeH264Frame/decodeMediaFrame round-trip with keyframe + low-latency flags", () => {
  const nal = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]); // Annex-B keyframe AU
  const buf = P.encodeH264Frame({
    seq: 5,
    timestampMs: 90,
    roomId: "room-h",
    width: 1920,
    height: 1080,
    nalUnit: nal,
    keyframe: true,
    lowLatency: true,
  });
  const hdr = P.decodeHeader(new Uint8Array(buf));
  assert.ok(hdr);
  assert.equal(hdr.type, P.FrameType.VIDEO_H264);
  assert.equal(hdr.width, 1920);
  assert.equal(hdr.height, 1080);
  assert.equal(hdr.flags & P.FrameFlags.KEYFRAME, P.FrameFlags.KEYFRAME);
  assert.equal(hdr.flags & P.FrameFlags.LOW_LATENCY, P.FrameFlags.LOW_LATENCY);
  assert.equal(hdr.payloadLen, nal.length);

  // delta frame: no keyframe/low-latency flags
  const delta = P.encodeH264Frame({
    seq: 6,
    timestampMs: 123,
    roomId: "room-h",
    width: 1920,
    height: 1080,
    nalUnit: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41]),
  });
  const dhdr = P.decodeHeader(new Uint8Array(delta));
  assert.ok(dhdr);
  assert.equal(dhdr.flags & (P.FrameFlags.KEYFRAME | P.FrameFlags.LOW_LATENCY), 0);
});

// ---------------------------------------------------------------------------
// v3 message types (flat v:1 JSON) + direction whitelists
// ---------------------------------------------------------------------------

const V3_NEW_TYPES = [
  "capabilities.report",
  "codec.select",
  "tunnel.open",
  "tunnel.opened",
  "tunnel.close",
  "tunnel.error",
  "audio.config",
  "keymap.sync",
  "qos.report",
];

test("v3 new message types are in V2_MESSAGE_TYPES / V3_MESSAGE_TYPES", () => {
  for (const t of V3_NEW_TYPES) {
    assert.ok((P.V2_MESSAGE_TYPES as readonly string[]).includes(t), `V2_MESSAGE_TYPES missing ${t}`);
    assert.ok((P.V3_MESSAGE_TYPES as readonly string[]).includes(t), `V3_MESSAGE_TYPES missing ${t}`);
  }
  // backward compatibility: v2 types still present
  for (const t of ["rtc.offer", "media.feedback", "gamepad.state", "input.shortcut"]) {
    assert.ok((P.V2_MESSAGE_TYPES as readonly string[]).includes(t), `V2_MESSAGE_TYPES dropped ${t}`);
  }
  // no duplicates
  assert.equal(new Set(P.V2_MESSAGE_TYPES).size, P.V2_MESSAGE_TYPES.length);
});

test("isV2Message accepts all v3 types and rejects unknown types", () => {
  const msgs = [
    { type: "capabilities.report", roomId: "r1", platform: "win", codecs: ["tile", "jpeg"], maxFps: 60, abilities: { input: true } },
    { type: "codec.select", roomId: "r1", codec: "h264", customFps: 30 },
    { type: "tunnel.open", roomId: "r1", tunnelId: "t1", targetHost: "127.0.0.1", targetPort: 8080 },
    { type: "tunnel.opened", roomId: "r1", tunnelId: "t1", targetHost: "127.0.0.1", targetPort: 8080 },
    { type: "tunnel.close", roomId: "r1", tunnelId: "t1" },
    { type: "tunnel.error", roomId: "r1", tunnelId: "t1", code: "ECONNREFUSED", message: "refused" },
    { type: "audio.config", roomId: "r1", enabled: true, sampleRateHz: 48000, channels: 2 },
    { type: "keymap.sync", roomId: "r1", profile: { id: "p1", name: "default", bindings: [{ key: "KeyA", action: "tap" }], updatedAt: 1 } },
    { type: "qos.report", roomId: "r1", rttMs: 10, jitterMs: 2, lossRate: 0, encodeMs: 5, decodeMs: 3, fps: 60, bitrateKbps: 8000, delayReason: "healthy" },
  ];
  for (const m of msgs) {
    assert.equal(P.isV2Message(m), true, `isV2Message rejected ${m.type}`);
  }
  assert.equal(P.isV2Message({ type: "bogus.message" }), false);
  assert.equal(P.isV2Message(null), false);
  assert.equal(P.isV2Message("string"), false);
});

test("direction whitelists: v3 messages relay in correct directions only", () => {
  // agent -> server: capabilities.report, tunnel.opened, tunnel.close,
  // tunnel.error, audio.config, keymap.sync, qos.report
  assert.equal(P.isAgentV2Message({ type: "capabilities.report" }), true);
  assert.equal(P.isAgentV2Message({ type: "tunnel.opened" }), true);
  assert.equal(P.isAgentV2Message({ type: "tunnel.close" }), true);
  assert.equal(P.isAgentV2Message({ type: "tunnel.error" }), true);
  assert.equal(P.isAgentV2Message({ type: "audio.config" }), true);
  assert.equal(P.isAgentV2Message({ type: "keymap.sync" }), true);
  assert.equal(P.isAgentV2Message({ type: "qos.report" }), true);
  // not controller->server-only types
  assert.equal(P.isAgentV2Message({ type: "codec.select" }), false);
  assert.equal(P.isAgentV2Message({ type: "tunnel.open" }), false);

  // server -> agent: codec.select, tunnel.open, tunnel.close, audio.config, keymap.sync
  assert.equal(P.isServerToAgentV2Message({ type: "codec.select" }), true);
  assert.equal(P.isServerToAgentV2Message({ type: "tunnel.open" }), true);
  assert.equal(P.isServerToAgentV2Message({ type: "tunnel.close" }), true);
  assert.equal(P.isServerToAgentV2Message({ type: "audio.config" }), true);
  assert.equal(P.isServerToAgentV2Message({ type: "keymap.sync" }), true);
  // not agent->server-only types
  assert.equal(P.isServerToAgentV2Message({ type: "capabilities.report" }), false);
  assert.equal(P.isServerToAgentV2Message({ type: "qos.report" }), false);
  assert.equal(P.isServerToAgentV2Message({ type: "tunnel.opened" }), false);
  assert.equal(P.isServerToAgentV2Message({ type: "tunnel.error" }), false);

  // server -> controller: capabilities.report, tunnel.opened, tunnel.close,
  // tunnel.error, audio.config, keymap.sync, qos.report
  assert.equal(P.isServerToControllerV2Message({ type: "capabilities.report" }), true);
  assert.equal(P.isServerToControllerV2Message({ type: "tunnel.opened" }), true);
  assert.equal(P.isServerToControllerV2Message({ type: "tunnel.close" }), true);
  assert.equal(P.isServerToControllerV2Message({ type: "tunnel.error" }), true);
  assert.equal(P.isServerToControllerV2Message({ type: "audio.config" }), true);
  assert.equal(P.isServerToControllerV2Message({ type: "keymap.sync" }), true);
  assert.equal(P.isServerToControllerV2Message({ type: "qos.report" }), true);
  // not controller->server-only types
  assert.equal(P.isServerToControllerV2Message({ type: "codec.select" }), false);
  assert.equal(P.isServerToControllerV2Message({ type: "tunnel.open" }), false);

  // controller -> server: codec.select, tunnel.open, tunnel.close, audio.config, keymap.sync
  assert.equal(P.isControllerV2Message({ type: "codec.select" }), true);
  assert.equal(P.isControllerV2Message({ type: "tunnel.open" }), true);
  assert.equal(P.isControllerV2Message({ type: "tunnel.close" }), true);
  assert.equal(P.isControllerV2Message({ type: "audio.config" }), true);
  assert.equal(P.isControllerV2Message({ type: "keymap.sync" }), true);
  // not agent->server-only types
  assert.equal(P.isControllerV2Message({ type: "capabilities.report" }), false);
  assert.equal(P.isControllerV2Message({ type: "qos.report" }), false);
  assert.equal(P.isControllerV2Message({ type: "tunnel.opened" }), false);
  assert.equal(P.isControllerV2Message({ type: "tunnel.error" }), false);
});

test("v3 flat message envelopes round-trip as v:1 JSON", () => {
  const msgs: P.V2Message[] = [
    { type: "capabilities.report", roomId: "r1", platform: "linux", codecs: ["tile"], maxFps: 30, abilities: {} },
    { type: "codec.select", roomId: "r1", codec: "jpeg", chroma: "4:4:4" },
    { type: "tunnel.open", roomId: "r1", tunnelId: "t9", targetHost: "localhost", targetPort: 5432 },
    { type: "tunnel.opened", roomId: "r1", tunnelId: "t9", targetHost: "localhost", targetPort: 5432 },
    { type: "tunnel.close", roomId: "r1", tunnelId: "t9", reason: "done" },
    { type: "tunnel.error", roomId: "r1", tunnelId: "t9", code: "EHOSTUNREACH", message: "no route" },
    { type: "audio.config", roomId: "r1", enabled: false },
    { type: "keymap.sync", roomId: "r1", profile: { id: "k1", name: "gaming", bindings: [{ key: "Space", action: "hold" }, { key: "KeyW", action: "gamepad", padBit: 0 }], updatedAt: 42 } },
    { type: "qos.report", roomId: "r1", rttMs: 200, jitterMs: 30, lossRate: 0.05, encodeMs: 40, decodeMs: 10, fps: 24, bitrateKbps: 2000, delayReason: "high_rtt" },
  ];
  for (const m of msgs) {
    const wire = { v: 1 as const, ...m };
    const parsed = JSON.parse(JSON.stringify(wire));
    assert.equal(parsed.v, 1);
    assert.equal(P.isV2Message(parsed), true, `wire round-trip failed for ${m.type}`);
  }
});
