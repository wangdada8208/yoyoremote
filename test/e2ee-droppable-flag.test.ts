/**
 * Tests for explicit `FrameFlags.DROPPABLE` bit (1 << 4) on E2EE_WRAPPED headers:
 *  1. Protocol: `FrameFlags.DROPPABLE` round-trip in `encodeMediaFrame` / `decodeHeader`
 *     without changing the 32-byte YRM1 header layout.
 *  2. Agent: `wrapOutboundYrmFrame` and `wrapYrmFrame` set `DROPPABLE` only on
 *     non-keyframe video frames (`VIDEO_RGBA`, `VIDEO_TILE_DIFF`, `VIDEO_JPEG`,
 *     `VIDEO_H264`, `VIDEO_H265`, `VIDEO_AV1`), never on keyframes or reliable frames.
 *  3. Controller: `apps/controller/decoder.js` mirrors `FrameFlags.DROPPABLE` and
 *     applies the same rule in `E2eeSession.prototype.wrap`.
 *  4. Server Hub: `onBinaryFrame` routes droppable `E2EE_WRAPPED` frames through
 *     `v14-relay-engine.ts` (256 KiB soft drop, 1 MiB hard drop + 15-frame close 1013
 *     eviction, and `fanoutLegacy` `BACKPRESSURE_BYTES` drop on engine-invalid frames),
 *     while non-droppable and legacy `E2EE_WRAPPED` frames deliver reliably.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import vm from "node:vm";
import WebSocket from "ws";

import {
  CursorFormat,
  decodeHeader,
  decodeMediaFrame,
  encodeCursorShapeFrame,
  encodeFileChunkPayload,
  encodeMediaFeedbackFrame,
  encodeMediaFrame,
  encodeTunnelChunkPayload,
  FILE_CHUNK_FLAG_LAST,
  FRAME_MAGIC,
  FrameFlags,
  FrameType,
  HEADER_SIZE,
  MediaFeedbackKind,
  roomIdHash,
  transferIdHash,
  tunnelIdHash,
} from "@yoyoremote/protocol";
import {
  E2eeSession as AgentE2eeSession,
  wrapOutboundYrmFrame,
  unwrapInboundYrmFrame,
} from "../packages/agent/src/e2ee.ts";
import { Store } from "../packages/server/src/store.ts";
import { Auth } from "../packages/server/src/auth.ts";
import { RoomManager } from "../packages/server/src/rooms.ts";
import { Hub } from "../packages/server/src/hub.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

type BrowserE2eeSession = {
  ready: boolean;
  publicKeyBase64: string | null;
  init(): Promise<{ pubKey: string; sessionId: string } | null>;
  onAck(ack: { pubKey: string; sessionId?: string }): Promise<boolean>;
  wrap(innerFrame: Uint8Array, meta?: Record<string, unknown>): Promise<Uint8Array | null>;
  unwrap(payload: Uint8Array): Promise<Uint8Array | null>;
};

type BrowserDecoderModule = {
  E2eeSession: new () => BrowserE2eeSession;
  FrameType: Record<string, number>;
  FrameFlags: Record<string, number>;
  decodeHeader(buf: Uint8Array | ArrayBuffer): Record<string, unknown> | null;
};

function loadBrowserDecoder(): BrowserDecoderModule {
  const code = readFileSync(resolve(ROOT, "apps/controller/decoder.js"), "utf8");
  const sandbox: Record<string, unknown> = {
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    Uint8Array,
    Uint8ClampedArray,
    DataView,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    Date,
    console,
    performance,
    Math,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "apps/controller/decoder.js" });
  return sandbox.YoYoDecoder as BrowserDecoderModule;
}

const YoYoDecoder = loadBrowserDecoder();

async function establishPair(roomId = "room-e2ee-droppable") {
  const browser = new YoYoDecoder.E2eeSession();
  const hello = await browser.init();
  assert.ok(hello && hello.pubKey, "browser E2eeSession.init() must return SPKI pubKey");
  const agent = AgentE2eeSession.fromHello(roomId, hello.sessionId, hello.pubKey);
  const ok = await browser.onAck({ pubKey: agent.publicKeyBase64, sessionId: hello.sessionId });
  assert.equal(ok, true, "browser E2eeSession.onAck() must succeed");
  return { agent, browser, roomId };
}

function makeVideoFrame(type: number, roomId: string, seq: number, keyframe: boolean): Buffer {
  const payload = type === FrameType.VIDEO_RGBA ? Buffer.alloc(2 * 2 * 4, 0x2a) : Buffer.from([0x00, 0x00, 0x00, 0x01, keyframe ? 0x65 : 0x41, seq & 0xff]);
  return encodeMediaFrame({
    type,
    payload,
    seq,
    timestampMs: 1000 + seq * 16,
    roomId,
    width: 2,
    height: 2,
    keyframe,
    lowLatency: true,
  });
}

function makeReliableFrames(roomId: string): Array<{ name: string; buf: Buffer }> {
  return [
    {
      name: "AUDIO_OPUS",
      buf: encodeMediaFrame({
        type: FrameType.AUDIO_OPUS,
        payload: Buffer.from([0xf8, 0xff, 0xfe, 0x01]),
        seq: 101,
        timestampMs: 2001,
        roomId,
        width: 2,
        height: 48000,
      }),
    },
    {
      name: "FILE_CHUNK",
      buf: encodeMediaFrame({
        type: FrameType.FILE_CHUNK,
        payload: encodeFileChunkPayload({
          offset: 0,
          flags: FILE_CHUNK_FLAG_LAST,
          data: Buffer.from("chunk-data", "utf8"),
        }),
        seq: 102,
        timestampMs: 2002,
        roomId,
        width: transferIdHash("tx-droppable"),
        height: 65536,
      }),
    },
    {
      name: "TUNNEL_DATA",
      buf: encodeMediaFrame({
        type: FrameType.TUNNEL_DATA,
        payload: encodeTunnelChunkPayload({
          seq: 1,
          flags: 0,
          data: Buffer.from("tunnel-bytes", "utf8"),
        }),
        seq: 103,
        timestampMs: 2003,
        roomId,
        width: tunnelIdHash("tun-droppable"),
        height: 0,
      }),
    },
    {
      name: "CURSOR_SHAPE",
      buf: encodeCursorShapeFrame({
        roomId,
        seq: 104,
        timestampMs: 2004,
        cursorW: 16,
        cursorH: 16,
        shapeId: 7,
        hotX: 1,
        hotY: 1,
        format: CursorFormat.SYSTEM,
        systemCursorId: 1,
      }),
    },
    {
      name: "MEDIA_FEEDBACK",
      buf: encodeMediaFeedbackFrame({
        roomId,
        seq: 105,
        timestampMs: 2005,
        kind: MediaFeedbackKind.NACK,
        seqs: [1, 2],
      }),
    },
    {
      name: "AUDIO_MIC_OPUS",
      buf: encodeMediaFrame({
        type: FrameType.AUDIO_MIC_OPUS,
        payload: Buffer.from([0xf8, 0x01, 0x02]),
        seq: 106,
        timestampMs: 2006,
        roomId,
        width: 1,
        height: 48000,
      }),
    },
  ];
}

const ALL_VIDEO_TYPES: Array<{ name: string; type: number }> = [
  { name: "VIDEO_RGBA", type: FrameType.VIDEO_RGBA },
  { name: "VIDEO_TILE_DIFF", type: FrameType.VIDEO_TILE_DIFF },
  { name: "VIDEO_JPEG", type: FrameType.VIDEO_JPEG },
  { name: "VIDEO_H264", type: FrameType.VIDEO_H264 },
  { name: "VIDEO_H265", type: FrameType.VIDEO_H265 },
  { name: "VIDEO_AV1", type: FrameType.VIDEO_AV1 },
];

// ---------------------------------------------------------------------------
// 1. Protocol FrameFlags.DROPPABLE round-trip
// ---------------------------------------------------------------------------

describe("1. Protocol FrameFlags.DROPPABLE round-trip", () => {
  it("defines FrameFlags.DROPPABLE = 1 << 4 in both protocol and controller decoder", () => {
    assert.equal(FrameFlags.DROPPABLE, 1 << 4);
    assert.equal(YoYoDecoder.FrameFlags.DROPPABLE, 1 << 4);
    // Distinct from existing bits 0..3
    const existingMask =
      FrameFlags.KEYFRAME | FrameFlags.LOW_LATENCY | FrameFlags.COMPRESSED | FrameFlags.ENCRYPTED;
    assert.equal(FrameFlags.DROPPABLE & existingMask, 0);
  });

  it("encodeMediaFrame and decodeHeader round-trip FrameFlags.DROPPABLE without changing 32-byte YRM1 layout", () => {
    const payload = Buffer.from([1, 2, 3, 4, 5]);
    const roomId = "room-proto-drop";

    const droppableFrame = encodeMediaFrame({
      type: FrameType.E2EE_WRAPPED,
      payload,
      seq: 77,
      timestampMs: 123456,
      roomId,
      width: 1920,
      height: 1080,
      keyframe: false,
      lowLatency: true,
      compressed: true,
      encrypted: true,
      droppable: true,
    });

    assert.equal(HEADER_SIZE, 32);
    assert.equal(droppableFrame.length, HEADER_SIZE + payload.length);
    assert.equal(droppableFrame.readUInt32BE(0), FRAME_MAGIC);

    const hdr = decodeHeader(droppableFrame);
    assert.ok(hdr);
    assert.equal(hdr.type, FrameType.E2EE_WRAPPED);
    assert.equal(hdr.seq, 77);
    assert.equal(hdr.roomId, roomIdHash(roomId));
    assert.equal(hdr.payloadOffset, 32);
    assert.equal(hdr.payloadLen, payload.length);
    assert.equal((hdr.flags & FrameFlags.KEYFRAME) !== 0, false);
    assert.equal((hdr.flags & FrameFlags.LOW_LATENCY) !== 0, true);
    assert.equal((hdr.flags & FrameFlags.COMPRESSED) !== 0, true);
    assert.equal((hdr.flags & FrameFlags.ENCRYPTED) !== 0, true);
    assert.equal((hdr.flags & FrameFlags.DROPPABLE) !== 0, true);

    // Omitted droppable leaves bit 4 unset
    const nonDroppableFrame = encodeMediaFrame({
      type: FrameType.E2EE_WRAPPED,
      payload,
      seq: 78,
      timestampMs: 123457,
      roomId,
      width: 1920,
      height: 1080,
      keyframe: true,
      encrypted: true,
    });
    const hdr2 = decodeHeader(nonDroppableFrame);
    assert.ok(hdr2);
    assert.equal((hdr2.flags & FrameFlags.KEYFRAME) !== 0, true);
    assert.equal((hdr2.flags & FrameFlags.ENCRYPTED) !== 0, true);
    assert.equal((hdr2.flags & FrameFlags.DROPPABLE) !== 0, false);
  });
});

// ---------------------------------------------------------------------------
// 2. Agent E2EE wrapping rules
// ---------------------------------------------------------------------------

describe("2. Agent wrapOutboundYrmFrame and wrapYrmFrame DROPPABLE rules", () => {
  it("sets FrameFlags.DROPPABLE on non-keyframe video frames and clears it on keyframes", async () => {
    const { agent, roomId } = await establishPair("room-agent-video-drop");
    let seq = 1;
    for (const { name, type } of ALL_VIDEO_TYPES) {
      const deltaInner = makeVideoFrame(type, roomId, seq++, false);
      const wrappedDelta = wrapOutboundYrmFrame(deltaInner, agent);
      const outerDelta = decodeHeader(wrappedDelta);
      assert.ok(outerDelta, `${name} delta outer header`);
      assert.equal(outerDelta.type, FrameType.E2EE_WRAPPED);
      assert.equal((outerDelta.flags & FrameFlags.ENCRYPTED) !== 0, true, `${name} delta ENCRYPTED`);
      assert.equal((outerDelta.flags & FrameFlags.KEYFRAME) !== 0, false, `${name} delta KEYFRAME`);
      assert.equal((outerDelta.flags & FrameFlags.DROPPABLE) !== 0, true, `${name} delta DROPPABLE must be set`);

      // Round-trip unwrap preserves inner frame type and payload
      const unwrappedDelta = unwrapInboundYrmFrame(wrappedDelta, agent);
      assert.ok(unwrappedDelta);
      assert.equal(unwrappedDelta.type, type);

      const kfInner = makeVideoFrame(type, roomId, seq++, true);
      const wrappedKf = wrapOutboundYrmFrame(kfInner, agent);
      const outerKf = decodeHeader(wrappedKf);
      assert.ok(outerKf, `${name} keyframe outer header`);
      assert.equal(outerKf.type, FrameType.E2EE_WRAPPED);
      assert.equal((outerKf.flags & FrameFlags.ENCRYPTED) !== 0, true, `${name} keyframe ENCRYPTED`);
      assert.equal((outerKf.flags & FrameFlags.KEYFRAME) !== 0, true, `${name} keyframe KEYFRAME must be set`);
      assert.equal((outerKf.flags & FrameFlags.DROPPABLE) !== 0, false, `${name} keyframe DROPPABLE must be unset`);
    }
  });

  it("clears FrameFlags.DROPPABLE on all reliable non-video frames", async () => {
    const { agent, roomId } = await establishPair("room-agent-reliable");
    for (const { name, buf } of makeReliableFrames(roomId)) {
      const wrapped = wrapOutboundYrmFrame(buf, agent);
      const outer = decodeHeader(wrapped);
      assert.ok(outer, `${name} outer header`);
      assert.equal(outer.type, FrameType.E2EE_WRAPPED);
      assert.equal((outer.flags & FrameFlags.ENCRYPTED) !== 0, true);
      assert.equal((outer.flags & FrameFlags.DROPPABLE) !== 0, false, `${name} must NOT set DROPPABLE`);
    }
  });

  it("wrapYrmFrame infers DROPPABLE when omitted and never sets DROPPABLE on keyframes", async () => {
    const { agent, roomId } = await establishPair("room-agent-direct-wrap");
    const deltaInner = makeVideoFrame(FrameType.VIDEO_H264, roomId, 1, false);
    const audioInner = makeReliableFrames(roomId)[0]!.buf;

    // Omitted droppable -> inferred from innerFrame
    const wDelta = agent.wrapYrmFrame(deltaInner, { seq: 1, timestampMs: 100, width: 2, height: 2, keyframe: false });
    assert.equal((decodeHeader(wDelta)!.flags & FrameFlags.DROPPABLE) !== 0, true);

    const wAudio = agent.wrapYrmFrame(audioInner, { seq: 2, timestampMs: 101, width: 2, height: 48000, keyframe: false });
    assert.equal((decodeHeader(wAudio)!.flags & FrameFlags.DROPPABLE) !== 0, false);

    // Explicit droppable: true combined with keyframe: true -> DROPPABLE forced off
    const wKf = agent.wrapYrmFrame(deltaInner, {
      seq: 3,
      timestampMs: 102,
      width: 2,
      height: 2,
      keyframe: true,
      droppable: true,
    });
    const kfHdr = decodeHeader(wKf)!;
    assert.equal((kfHdr.flags & FrameFlags.KEYFRAME) !== 0, true);
    assert.equal((kfHdr.flags & FrameFlags.DROPPABLE) !== 0, false);
  });
});

// ---------------------------------------------------------------------------
// 3. Controller E2eeSession.prototype.wrap rules
// ---------------------------------------------------------------------------

describe("3. Controller E2eeSession.prototype.wrap DROPPABLE rules", () => {
  it("sets DROPPABLE on non-keyframe video frames and clears it on keyframes and reliable frames", async () => {
    const { browser, agent, roomId } = await establishPair("room-ctrl-drop");
    let seq = 1;
    for (const { name, type } of ALL_VIDEO_TYPES) {
      const deltaInner = makeVideoFrame(type, roomId, seq++, false);
      const wrappedDelta = await browser.wrap(deltaInner);
      assert.ok(wrappedDelta, `${name} browser wrapped delta`);
      const outerDelta = decodeHeader(wrappedDelta)!;
      assert.equal(outerDelta.type, FrameType.E2EE_WRAPPED);
      assert.equal((outerDelta.flags & FrameFlags.DROPPABLE) !== 0, true, `controller ${name} delta must set DROPPABLE`);
      // Agent can unwrap controller-wrapped frame
      const inner = unwrapInboundYrmFrame(Buffer.from(wrappedDelta), agent);
      assert.ok(inner && inner.type === type);

      const kfInner = makeVideoFrame(type, roomId, seq++, true);
      const wrappedKf = await browser.wrap(kfInner);
      assert.ok(wrappedKf, `${name} browser wrapped keyframe`);
      const outerKf = decodeHeader(wrappedKf)!;
      assert.equal((outerKf.flags & FrameFlags.KEYFRAME) !== 0, true);
      assert.equal((outerKf.flags & FrameFlags.DROPPABLE) !== 0, false, `controller ${name} keyframe must NOT set DROPPABLE`);
    }

    for (const { name, buf } of makeReliableFrames(roomId)) {
      const wrapped = await browser.wrap(buf);
      assert.ok(wrapped, `${name} browser wrapped`);
      const outer = decodeHeader(wrapped)!;
      assert.equal((outer.flags & FrameFlags.DROPPABLE) !== 0, false, `controller ${name} must NOT set DROPPABLE`);
    }

    // Explicit keyframe: true overrides droppable: true
    const deltaInner = makeVideoFrame(FrameType.VIDEO_H264, roomId, seq++, false);
    const wrappedOverride = await browser.wrap(deltaInner, { keyframe: true, droppable: true });
    assert.ok(wrappedOverride);
    const overrideHdr = decodeHeader(wrappedOverride)!;
    assert.equal((overrideHdr.flags & FrameFlags.KEYFRAME) !== 0, true);
    assert.equal((overrideHdr.flags & FrameFlags.DROPPABLE) !== 0, false);
  });
});

// ---------------------------------------------------------------------------
// 4. Hub onBinaryFrame backpressure & eviction for droppable vs non-droppable E2EE
// ---------------------------------------------------------------------------

describe("4. Hub onBinaryFrame E2EE_WRAPPED backpressure and reliable delivery", () => {
  function setupHubFixture() {
    const server = http.createServer();
    const store = new Store({ YOYO_DATA_DIR: "memory" });
    const auth = new Auth(store);
    const rooms = new RoomManager();
    const hub = new Hub(server, store, auth, rooms);

    const room = rooms.create("dev-e2ee-bp", "Dev E2EE BP", "alice", "hd");
    const agentWs = {
      readyState: WebSocket.OPEN,
      OPEN: WebSocket.OPEN,
      __role: "agent",
      __device: { id: "dev-e2ee-bp" },
      send: () => {},
      close: () => {},
    } as unknown as WebSocket;
    rooms.attachAgent(room, agentWs);

    let viewerBuffered = 0;
    let viewerClosedCode: number | null = null;
    const viewerReceived: Buffer[] = [];
    const viewerWs = {
      get readyState() {
        return viewerClosedCode === null ? WebSocket.OPEN : WebSocket.CLOSED;
      },
      OPEN: WebSocket.OPEN,
      get bufferedAmount() {
        return viewerBuffered;
      },
      send: (data: Buffer | Uint8Array) => {
        viewerReceived.push(Buffer.from(data));
      },
      close: (code?: number) => {
        viewerClosedCode = code ?? 1000;
      },
    } as unknown as WebSocket;

    const member = rooms.addController(room, viewerWs, "alice");
    (hub as unknown as { registerRelayViewer: (r: typeof room, m: typeof member) => void }).registerRelayViewer(room, member);

    const sendFromAgent = (frame: Buffer) => {
      (hub as unknown as { onBinaryFrame: (ws: WebSocket, buf: Buffer) => void }).onBinaryFrame(agentWs, frame);
    };

    const cleanup = () => {
      (hub as unknown as { destroy?: () => void }).destroy?.();
      server.close();
    };

    return {
      hub,
      room,
      sendFromAgent,
      viewerReceived,
      setBuffered: (bytes: number) => {
        viewerBuffered = bytes;
      },
      getClosedCode: () => viewerClosedCode,
      cleanup,
    };
  }

  it("routes droppable E2EE_WRAPPED through relayEngine: delivers <256 KiB, drops >=256 KiB, evicts with 1013 after 15 frames >=1 MiB", async () => {
    const fx = setupHubFixture();
    try {
      const { agent } = await establishPair(fx.room.id);
      let seq = 1;
      const makeDroppableE2ee = () =>
        wrapOutboundYrmFrame(makeVideoFrame(FrameType.VIDEO_H264, fx.room.id, seq++, false), agent);

      // 1. Healthy (< 256 KiB softWater) -> delivered via relayEngine
      fx.setBuffered(64 * 1024);
      fx.sendFromAgent(makeDroppableE2ee());
      assert.equal(fx.viewerReceived.length, 1, "droppable E2EE below softWater must be delivered");
      assert.equal(fx.hub.relayEngine.getStats().framesIn, 1, "droppable E2EE must enter relayEngine");
      assert.equal(fx.hub.relayEngine.getStats().delivered, 1);

      // 2. Soft watermark (>= 256 KiB, < 1 MiB) -> dropped without eviction
      fx.setBuffered(300 * 1024);
      for (let i = 0; i < 5; i++) {
        fx.sendFromAgent(makeDroppableE2ee());
      }
      assert.equal(fx.viewerReceived.length, 1, "droppable E2EE >= softWater must be dropped");
      assert.equal(fx.hub.relayEngine.getStats().dropped, 5);
      assert.equal(fx.getClosedCode(), null, "soft-watermark drops must not evict viewer");

      // 3. Hard watermark (>= 1 MiB): 14 frames dropped without eviction, 15th evicts with 1013
      fx.setBuffered(1500 * 1024);
      for (let i = 1; i <= 14; i++) {
        fx.sendFromAgent(makeDroppableE2ee());
        assert.equal(fx.getClosedCode(), null, `frame ${i}/15 over hardWater must not evict yet`);
      }
      fx.sendFromAgent(makeDroppableE2ee());
      assert.equal(fx.getClosedCode(), 1013, "15th consecutive over-hard droppable E2EE frame must evict with close 1013");
      assert.equal(fx.hub.relayEngine.getStats().evicted, 1);
    } finally {
      fx.cleanup();
    }
  });

  it("delivers non-droppable E2EE_WRAPPED (keyframes, reliable frames, and legacy agent frames) even under heavy congestion", async () => {
    const fx = setupHubFixture();
    try {
      const { agent } = await establishPair(fx.room.id);

      // Set buffer well above softWater (256 KiB), hardWater (1 MiB), and legacy BACKPRESSURE_BYTES (1 MiB)
      fx.setBuffered(4 * 1024 * 1024);

      const framesInBefore = fx.hub.relayEngine.getStats().framesIn;

      // 1. Encrypted keyframe (KEYFRAME set, DROPPABLE unset)
      const wrappedKf = wrapOutboundYrmFrame(makeVideoFrame(FrameType.VIDEO_H264, fx.room.id, 1, true), agent);
      fx.sendFromAgent(wrappedKf);

      // 2. All reliable frames (AUDIO_OPUS, FILE_CHUNK, TUNNEL_DATA, CURSOR_SHAPE, MEDIA_FEEDBACK)
      const reliable = makeReliableFrames(fx.room.id).filter((f) => f.name !== "AUDIO_MIC_OPUS");
      for (const { buf } of reliable) {
        fx.sendFromAgent(wrapOutboundYrmFrame(buf, agent));
      }

      // 3. Legacy agent E2EE_WRAPPED frame (video delta with DROPPABLE bit unset)
      const legacyE2ee = encodeMediaFrame({
        type: FrameType.E2EE_WRAPPED,
        payload: Buffer.from([1, 0, 12, ...new Array(12).fill(0), 0, 16, ...new Array(16).fill(0), 0xde, 0xad]),
        seq: 200,
        timestampMs: 9000,
        roomId: fx.room.id,
        width: 1280,
        height: 720,
        keyframe: false,
        encrypted: true,
        droppable: false,
      });
      fx.sendFromAgent(legacyE2ee);

      // 4. Defensive: E2EE_WRAPPED with both KEYFRAME and DROPPABLE set must still neverDrop
      const keyframeWithDroppable = encodeMediaFrame({
        type: FrameType.E2EE_WRAPPED,
        payload: Buffer.from([1, 0, 12, ...new Array(12).fill(0), 0, 16, ...new Array(16).fill(0), 0xbe, 0xef]),
        seq: 201,
        timestampMs: 9001,
        roomId: fx.room.id,
        width: 1280,
        height: 720,
        keyframe: true,
        encrypted: true,
        droppable: true,
      });
      fx.sendFromAgent(keyframeWithDroppable);

      const expectedDelivered = 1 + reliable.length + 1 + 1;
      assert.equal(fx.viewerReceived.length, expectedDelivered, "all non-droppable and legacy E2EE frames must deliver reliably");
      assert.equal(fx.hub.relayEngine.getStats().framesIn, framesInBefore, "non-droppable E2EE frames must bypass relayEngine");
      assert.equal(fx.getClosedCode(), null, "non-droppable E2EE frames must never evict the viewer");
    } finally {
      fx.cleanup();
    }
  });

  it("allows fanoutLegacy BACKPRESSURE_BYTES drop when relayEngine rejects a malformed droppable E2EE_WRAPPED frame", async () => {
    const fx = setupHubFixture();
    try {
      const { agent } = await establishPair(fx.room.id);
      const validDroppable = wrapOutboundYrmFrame(
        makeVideoFrame(FrameType.VIDEO_H264, fx.room.id, 1, false),
        agent,
      );
      // Append trailing bytes so decodeHeader/validateYrm1Frame pass, but relayEngine exact-length check returns invalid: true
      const trailingDroppable = Buffer.concat([validDroppable, Buffer.from([0xaa, 0xbb])]);

      // Below BACKPRESSURE_BYTES -> fanoutLegacy delivers
      fx.setBuffered(0);
      fx.sendFromAgent(trailingDroppable);
      assert.equal(fx.viewerReceived.length, 1);
      assert.equal(fx.hub.relayEngine.getStats().invalid, 1);

      // Above BACKPRESSURE_BYTES (2 MiB) -> fanoutLegacy drops because neverDrop is false
      const droppedBefore = fx.hub.getStats().droppedFrames;
      fx.setBuffered(3 * 1024 * 1024);
      fx.sendFromAgent(trailingDroppable);
      assert.equal(fx.viewerReceived.length, 1, "malformed droppable E2EE must be dropped by fanoutLegacy above BACKPRESSURE_BYTES");
      assert.ok(fx.hub.getStats().droppedFrames > droppedBefore, "hub droppedFrames must increment on fanoutLegacy backpressure drop");
      assert.equal(fx.hub.relayEngine.getStats().invalid, 2);
    } finally {
      fx.cleanup();
    }
  });
});
