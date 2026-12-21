/**
 * Bidirectional E2EE across all binary channels — comprehensive unit & integration tests.
 *
 * Covers:
 *   1. Agent outbound wrapping (`wrapOutboundYrmFrame`) for AUDIO_OPUS, FILE_CHUNK,
 *      TUNNEL_DATA, CURSOR_SHAPE, MEDIA_FEEDBACK, and video frames; no double-wrap;
 *      cleartext passthrough when E2EE is inactive; source wiring in `packages/agent/src/index.ts`.
 *   2. Agent inbound unwrapping (`unwrapInboundYrmFrame`) for TUNNEL_DATA, AUDIO_MIC_OPUS,
 *      MEDIA_FEEDBACK, and FILE_CHUNK; nested E2EE_WRAPPED rejection; null-session rejection;
 *      cleartext passthrough for non-E2EE sessions.
 *   3. Controller `E2eeSession.prototype.wrap` <-> Agent `E2eeSession.unwrapPayload`
 *      byte-for-byte interoperability, fresh 12-byte IVs, canonical wire format, and
 *      epoch rotation with 1-epoch `prevKey` grace decryption.
 *   4. Controller `FrameDecoder.feed` & `_reinjectRecoveredWireFrame` dispatching all
 *      decrypted non-video (`FILE_CHUNK`, `TUNNEL_DATA`, `AUDIO_OPUS`, `CURSOR_SHAPE`,
 *      `MEDIA_FEEDBACK`) and video (`VIDEO_H264`, `VIDEO_H265`, `VIDEO_AV1`, `VIDEO_RGBA`,
 *      `VIDEO_JPEG`) frames, rejecting nested `E2EE_WRAPPED`, and NOT feeding non-video
 *      `E2EE_WRAPPED` frames into `_trackVideoWireFrame` (zero false NACK/PLI).
 *   5. Relay hub (`packages/server/src/hub.ts`) forwarding `E2EE_WRAPPED` from authorized
 *      controllers to the room agent while dropping frames from unauthenticated sockets,
 *      non-members, and view-only room members/guests.
 *   6. Controller FIFO ordered async send queue (`sendBinaryOrdered` in `apps/controller/app.js`)
 *      preserving exact sequence order for multi-chunk `FILE_CHUNK` uploads and `TUNNEL_DATA`
 *      streams under variable-latency async Web Crypto wrapping.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import http from "node:http";
import vm from "node:vm";
import WebSocket from "ws";

import {
  E2eeSession as AgentE2eeSession,
  wrapOutboundYrmFrame,
  unwrapInboundYrmFrame,
} from "../packages/agent/src/e2ee.ts";
import {
  CursorFormat,
  decodeE2eeWrappedPayload,
  decodeFileChunkFrame,
  decodeMediaFeedbackFrame,
  decodeMediaFrame,
  decodeMicOpusFrame,
  decodeTunnelFrame,
  encodeCursorShapeFrame,
  encodeFileChunkPayload,
  encodeMediaFeedbackFrame,
  encodeMediaFrame,
  encodeTunnelChunkPayload,
  FILE_CHUNK_FLAG_LAST,
  FrameFlags,
  FrameType,
  MediaFeedbackKind,
  roomIdHash,
  transferIdHash,
  TUNNEL_FLAG_FIN,
  tunnelIdHash,
} from "@yoyoremote/protocol";
import { Store } from "../packages/server/src/store.ts";
import { Auth } from "../packages/server/src/auth.ts";
import { RoomManager } from "../packages/server/src/rooms.ts";
import { Hub } from "../packages/server/src/hub.ts";
import { RelayPool } from "../packages/server/src/relay-selector.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

async function waitFor(pred: () => boolean, timeoutMs = 2000, stepMs = 5): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.ok(pred(), `waitFor timed out after ${timeoutMs}ms`);
}

type BrowserE2eeSession = {
  ready: boolean;
  epoch: number;
  publicKeyBase64: string | null;
  init(): Promise<{ pubKey: string; sessionId: string } | null>;
  onAck(ack: { pubKey: string; sessionId?: string }): Promise<boolean>;
  rekey(epoch: number, saltHex: string, hkdfInfo?: string): Promise<{ epoch: number; confirmTagHex: string }>;
  wrap(innerFrame: Uint8Array, meta?: Record<string, unknown>): Promise<Uint8Array | null>;
  unwrap(payload: Uint8Array): Promise<Uint8Array | null>;
};

type BrowserDecoderInstance = {
  e2ee: BrowserE2eeSession | null;
  lastCodec: string;
  frames: number;
  _highestSeq: number;
  _missingSeqs: Map<number, unknown>;
  feed(buf: ArrayBuffer | Uint8Array): unknown;
  _reinjectRecoveredWireFrame(buf: Uint8Array): boolean;
};

type BrowserDecoderModule = {
  E2eeSession: new () => BrowserE2eeSession;
  FrameDecoder: new (opts?: Record<string, unknown>) => BrowserDecoderInstance;
  FrameType: Record<string, number>;
  FrameFlags: Record<string, number>;
  decodeHeader(buf: Uint8Array | ArrayBuffer): Record<string, unknown> | null;
  cryptoAvailable: boolean;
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

async function establishPair(roomId = "room-e2ee-all-channels") {
  const browser = new YoYoDecoder.E2eeSession();
  const hello = await browser.init();
  assert.ok(hello && hello.pubKey, "browser E2eeSession.init() must return SPKI pubKey");
  const agent = AgentE2eeSession.fromHello(roomId, hello.sessionId, hello.pubKey);
  const ok = await browser.onAck({ pubKey: agent.publicKeyBase64, sessionId: hello.sessionId });
  assert.equal(ok, true, "browser E2eeSession.onAck() must succeed");
  return { agent, browser, roomId };
}

function toArrayBuffer(buf: Uint8Array): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

// ---------------------------------------------------------------------------
// 1. Agent outbound wrapping & centralized sendBinary wiring
// ---------------------------------------------------------------------------

describe("1. Agent outbound E2EE wrapping (wrapOutboundYrmFrame & sendBinary)", () => {
  it("wraps AUDIO_OPUS, FILE_CHUNK, TUNNEL_DATA, CURSOR_SHAPE, MEDIA_FEEDBACK, and video frames", async () => {
    const { agent, browser, roomId } = await establishPair("room-agent-out");

    const frames: Array<{ name: string; inner: Buffer }> = [
      {
        name: "AUDIO_OPUS",
        inner: encodeMediaFrame({
          type: FrameType.AUDIO_OPUS,
          payload: Buffer.from([0xf8, 0xff, 0xfe, 0x01, 0x02, 0x03]),
          seq: 11,
          timestampMs: 1001,
          roomId,
          width: 2,
          height: 48000,
        }),
      },
      {
        name: "FILE_CHUNK",
        inner: encodeMediaFrame({
          type: FrameType.FILE_CHUNK,
          payload: encodeFileChunkPayload({
            offset: 0,
            flags: FILE_CHUNK_FLAG_LAST,
            data: Buffer.from("secret-file-payload", "utf8"),
          }),
          seq: 12,
          timestampMs: 1002,
          roomId,
          width: transferIdHash("tx-1"),
          height: 65536,
        }),
      },
      {
        name: "TUNNEL_DATA",
        inner: encodeMediaFrame({
          type: FrameType.TUNNEL_DATA,
          payload: encodeTunnelChunkPayload({
            seq: 1,
            flags: 0,
            data: Buffer.from("GET /secret HTTP/1.1\r\n\r\n", "utf8"),
          }),
          seq: 13,
          timestampMs: 1003,
          roomId,
          width: tunnelIdHash("tun-1"),
          height: 0,
        }),
      },
      {
        name: "CURSOR_SHAPE",
        inner: encodeCursorShapeFrame({
          roomId,
          seq: 14,
          timestampMs: 1004,
          cursorW: 16,
          cursorH: 16,
          shapeId: 42,
          hotX: 4,
          hotY: 5,
          format: CursorFormat.SYSTEM,
          systemCursorId: 2,
        }),
      },
      {
        name: "MEDIA_FEEDBACK",
        inner: encodeMediaFeedbackFrame({
          roomId,
          seq: 15,
          timestampMs: 1005,
          kind: MediaFeedbackKind.NACK,
          seqs: [1, 2],
        }),
      },
      {
        name: "VIDEO_H264",
        inner: encodeMediaFrame({
          type: FrameType.VIDEO_H264,
          payload: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0xaa, 0xbb]),
          seq: 16,
          timestampMs: 1006,
          roomId,
          width: 1920,
          height: 1080,
          keyframe: true,
          lowLatency: true,
        }),
      },
    ];

    for (const { name, inner } of frames) {
      const innerDecoded = decodeMediaFrame(inner)!;
      const wrapped = wrapOutboundYrmFrame(inner, agent);
      const outer = decodeMediaFrame(wrapped);
      assert.ok(outer, `${name}: outer frame must decode`);
      assert.equal(outer.type, FrameType.E2EE_WRAPPED, `${name}: must be wrapped as E2EE_WRAPPED`);
      assert.ok((outer.flags & FrameFlags.ENCRYPTED) !== 0, `${name}: ENCRYPTED flag must be set`);
      assert.equal(outer.seq, innerDecoded.seq, `${name}: outer seq preserved`);
      assert.equal(outer.timestampMs, innerDecoded.timestampMs, `${name}: outer timestamp preserved`);
      assert.equal(outer.roomId, roomIdHash(roomId), `${name}: outer roomId hash preserved`);
      assert.equal(outer.width, innerDecoded.width, `${name}: outer width preserved`);
      assert.equal(outer.height, innerDecoded.height, `${name}: outer height preserved`);

      // Must not double-wrap already-wrapped frames
      const wrappedAgain = wrapOutboundYrmFrame(wrapped, agent);
      assert.equal(wrappedAgain, wrapped, `${name}: already-wrapped frame must not be double-wrapped`);

      // Cleartext passthrough when e2ee is null
      assert.equal(wrapOutboundYrmFrame(inner, null), inner, `${name}: null e2ee must pass through`);

      // Browser must decrypt back to exact inner YRM1 bytes
      const plain = await browser.unwrap(outer.payload);
      assert.ok(plain, `${name}: browser must unwrap agent frame`);
      assert.deepEqual(Buffer.from(plain), inner, `${name}: decrypted bytes must match inner frame`);
    }
  });

  it("packages/agent/src/index.ts centralizes wrapping in sendBinary, keeps recorder on plaintext, and removes duplicate video wrapYrmFrame calls", () => {
    const src = readFileSync(resolve(ROOT, "packages/agent/src/index.ts"), "utf8");
    // Zero direct e2ee.wrapYrmFrame calls remaining in index.ts (all go through sendBinary -> wrapOutboundYrmFrame)
    assert.equal(src.includes("e2ee.wrapYrmFrame("), false, "duplicate per-video wrapYrmFrame calls must be removed");

    const sendBinIdx = src.indexOf("function sendBinary(buf: Buffer)");
    assert.ok(sendBinIdx !== -1, "sendBinary must exist");
    const sendBinBody = src.slice(sendBinIdx, sendBinIdx + 900);
    const recIdx = sendBinBody.indexOf("recorder.recordFrame(buf)");
    const wrapIdx = sendBinBody.indexOf("wrapOutboundYrmFrame(buf, e2ee)");
    assert.ok(recIdx !== -1, "sendBinary must keep recorder.recordFrame(buf)");
    assert.ok(wrapIdx !== -1, "sendBinary must call wrapOutboundYrmFrame(buf, e2ee)");
    assert.ok(recIdx < wrapIdx, "recorder.recordFrame must run on plaintext BEFORE wrapping");

    const handleBinIdx = src.indexOf("function handleBinary(buf: Buffer)");
    assert.ok(handleBinIdx !== -1, "handleBinary must exist");
    const handleBinBody = src.slice(handleBinIdx, handleBinIdx + 400);
    assert.ok(handleBinBody.includes("unwrapInboundYrmFrame(buf, e2ee)"), "handleBinary must unwrap inbound frames via unwrapInboundYrmFrame");
  });
});

// ---------------------------------------------------------------------------
// 2. Agent inbound unwrapping & controller wrap() <-> agent unwrapPayload()
// ---------------------------------------------------------------------------

describe("2. Controller E2eeSession.wrap <-> Agent unwrapInboundYrmFrame interoperability", () => {
  it("encrypts TUNNEL_DATA, AUDIO_MIC_OPUS, MEDIA_FEEDBACK, and FILE_CHUNK on controller and unwraps cleanly on agent", async () => {
    const { agent, browser, roomId } = await establishPair("room-ctrl-to-agent");

    const tunnelInner = encodeMediaFrame({
      type: FrameType.TUNNEL_DATA,
      payload: encodeTunnelChunkPayload({ seq: 7, flags: TUNNEL_FLAG_FIN, data: Buffer.from("tunnel-upload-bytes") }),
      seq: 101,
      timestampMs: 5001,
      roomId,
      width: tunnelIdHash("tun-9"),
      height: 0,
    });
    const micInner = encodeMediaFrame({
      type: FrameType.AUDIO_MIC_OPUS,
      payload: Buffer.from([0x78, 0x01, 0x02, 0x03, 0x04]),
      seq: 102,
      timestampMs: 5002,
      roomId,
      width: 1,
      height: 48000,
    });
    const fbInner = encodeMediaFeedbackFrame({
      roomId,
      seq: 103,
      timestampMs: 5003,
      kind: MediaFeedbackKind.NACK,
      seqs: [10, 11, 12],
    });
    const fileInner = encodeMediaFrame({
      type: FrameType.FILE_CHUNK,
      payload: encodeFileChunkPayload({
        offset: 4096,
        flags: FILE_CHUNK_FLAG_LAST,
        data: Buffer.from("uploaded-file-chunk-data"),
      }),
      seq: 104,
      timestampMs: 5004,
      roomId,
      width: transferIdHash("upload-42"),
      height: 65536,
    });

    for (const inner of [tunnelInner, micInner, fbInner, fileInner]) {
      const wrappedU8 = await browser.wrap(new Uint8Array(inner));
      assert.ok(wrappedU8, "browser.wrap() must return wrapped YRM1 frame");
      const wrappedBuf = Buffer.from(wrappedU8);

      // Verify wire header + payload structure matches protocol codec
      const outer = decodeMediaFrame(wrappedBuf);
      assert.ok(outer && outer.type === FrameType.E2EE_WRAPPED);
      assert.ok((outer.flags & FrameFlags.ENCRYPTED) !== 0);
      assert.equal(outer.roomId, roomIdHash(roomId));
      const parsedPayload = decodeE2eeWrappedPayload(outer.payload);
      assert.ok(parsedPayload, "payload must match encodeE2eeWrappedPayload wire format");
      assert.equal(parsedPayload.iv.length, 12);
      assert.equal(parsedPayload.tag.length, 16);

      // Unwrap via agent transport helper
      const unwrapped = unwrapInboundYrmFrame(wrappedBuf, agent);
      assert.ok(unwrapped, "agent must unwrap controller-encrypted frame");
      const expected = decodeMediaFrame(inner)!;
      assert.equal(unwrapped.type, expected.type);
      assert.equal(unwrapped.seq, expected.seq);
      assert.deepEqual(Buffer.from(unwrapped.payload), Buffer.from(expected.payload));

      // Verify type-specific decoders succeed on unwrapped inner frame
      if (unwrapped.type === FrameType.TUNNEL_DATA) {
        const t = decodeTunnelFrame(unwrapped);
        assert.ok(t && t.chunk.seq === 7 && (t.chunk.flags & TUNNEL_FLAG_FIN) !== 0);
        assert.equal(Buffer.from(t.chunk.data).toString("utf8"), "tunnel-upload-bytes");
      } else if (unwrapped.type === FrameType.AUDIO_MIC_OPUS) {
        const m = decodeMicOpusFrame(unwrapped);
        assert.ok(m && m.channels === 1 && m.sampleRateHz === 48000);
      } else if (unwrapped.type === FrameType.MEDIA_FEEDBACK) {
        const fb = decodeMediaFeedbackFrame(unwrapped);
        assert.ok(fb && fb.kind === MediaFeedbackKind.NACK);
      } else if (unwrapped.type === FrameType.FILE_CHUNK) {
        const fc = decodeFileChunkFrame(unwrapped);
        assert.ok(fc && fc.chunk.offset === 4096);
        assert.equal(Buffer.from(fc.chunk.data).toString("utf8"), "uploaded-file-chunk-data");
      }
    }

    // Fresh 12-byte random IV per frame even for identical plaintext
    const w1 = Buffer.from((await browser.wrap(new Uint8Array(fileInner)))!);
    const w2 = Buffer.from((await browser.wrap(new Uint8Array(fileInner)))!);
    const p1 = decodeE2eeWrappedPayload(decodeMediaFrame(w1)!.payload)!;
    const p2 = decodeE2eeWrappedPayload(decodeMediaFrame(w2)!.payload)!;
    assert.notDeepEqual(Buffer.from(p1.iv), Buffer.from(p2.iv), "each wrapped frame must use a fresh random IV");
    assert.notDeepEqual(Buffer.from(p1.ciphertext), Buffer.from(p2.ciphertext));
  });

  it("supports epoch rotation with 1-epoch prevKey grace decryption on agent for controller-wrapped frames", async () => {
    const { agent, browser, roomId } = await establishPair("room-ctrl-rekey");

    const innerE0 = encodeMediaFrame({
      type: FrameType.FILE_CHUNK,
      payload: encodeFileChunkPayload({ offset: 0, flags: 0, data: Buffer.from("epoch-0-chunk") }),
      seq: 1,
      timestampMs: 100,
      roomId,
      width: transferIdHash("tx-rekey"),
      height: 65536,
    });
    const wrappedE0 = Buffer.from((await browser.wrap(new Uint8Array(innerE0)))!);

    // Rotate agent and browser to epoch 1
    const salt1 = randomBytes(16).toString("hex");
    agent.rekey(1, salt1, "rekey-c2a");
    await browser.rekey(1, salt1, "rekey-c2a");

    // In-flight epoch-0 frame must still decrypt via agent prevKey
    const decryptedE0 = unwrapInboundYrmFrame(wrappedE0, agent);
    assert.ok(decryptedE0 && decryptedE0.type === FrameType.FILE_CHUNK);
    assert.equal(Buffer.from(decodeFileChunkFrame(decryptedE0)!.chunk.data).toString("utf8"), "epoch-0-chunk");

    // Epoch-1 frame wrapped by controller must decrypt via agent current key
    const innerE1 = encodeMediaFrame({
      type: FrameType.TUNNEL_DATA,
      payload: encodeTunnelChunkPayload({ seq: 2, flags: 0, data: Buffer.from("epoch-1-tunnel") }),
      seq: 2,
      timestampMs: 200,
      roomId,
      width: tunnelIdHash("tun-rekey"),
      height: 0,
    });
    const wrappedE1 = Buffer.from((await browser.wrap(new Uint8Array(innerE1)))!);
    const decryptedE1 = unwrapInboundYrmFrame(wrappedE1, agent);
    assert.ok(decryptedE1 && decryptedE1.type === FrameType.TUNNEL_DATA);
    assert.equal(Buffer.from(decodeTunnelFrame(decryptedE1)!.chunk.data).toString("utf8"), "epoch-1-tunnel");

    // After epoch 2 rotation, epoch-0 frame is evicted and rejected
    const salt2 = randomBytes(16).toString("hex");
    agent.rekey(2, salt2, "rekey-c2a");
    assert.equal(unwrapInboundYrmFrame(wrappedE0, agent), null, "epoch N-2 frame must be rejected");
  });

  it("rejects nested E2EE_WRAPPED frames and E2EE_WRAPPED without an active session, while allowing non-E2EE cleartext", async () => {
    const { agent, browser, roomId } = await establishPair("room-nested-agent");

    const inner = encodeMediaFrame({
      type: FrameType.FILE_CHUNK,
      payload: encodeFileChunkPayload({ offset: 0, flags: FILE_CHUNK_FLAG_LAST, data: Buffer.from("inner") }),
      seq: 1,
      timestampMs: 100,
      roomId,
      width: transferIdHash("tx-nested"),
      height: 65536,
    });
    const wrappedOnce = Buffer.from((await browser.wrap(new Uint8Array(inner)))!);
    const wrappedTwice = Buffer.from((await browser.wrap(new Uint8Array(wrappedOnce)))!);

    // Nested E2EE_WRAPPED must be rejected
    assert.equal(unwrapInboundYrmFrame(wrappedTwice, agent), null, "nested E2EE_WRAPPED must be rejected on agent");
    // Single E2EE_WRAPPED without active session must be rejected
    assert.equal(unwrapInboundYrmFrame(wrappedOnce, null), null, "E2EE_WRAPPED without session must be rejected");
    // Cleartext frame without active session must pass through
    const cleartext = unwrapInboundYrmFrame(inner, null);
    assert.ok(cleartext && cleartext.type === FrameType.FILE_CHUNK);
  });
});

// ---------------------------------------------------------------------------
// 3. Controller FrameDecoder.feed & _reinjectRecoveredWireFrame dispatch
// ---------------------------------------------------------------------------

describe("3. Controller FrameDecoder decrypted dispatch & non-video seq-gap isolation", () => {
  it("dispatches all decrypted non-video and video types without polluting video seq-gap tracking", async () => {
    const { agent, browser, roomId } = await establishPair("room-decoder-dispatch");

    const fileChunks: Array<{ offset: number; text: string }> = [];
    const tunnelChunks: Array<{ seq: number; text: string }> = [];
    const audioFrames: Array<{ seq: number; len: number }> = [];
    const cursorShapes: Array<{ shapeId: number; format: number }> = [];
    const feedbacks: Array<{ kind: number }> = [];
    const videoCodecFrames: Array<{ type: number; codec: string; seq: number }> = [];
    const legacyDecoded: Array<{ type: number; codec: string; seq: number }> = [];
    const nacks: number[][] = [];
    const plis: unknown[] = [];

    const decoder = new YoYoDecoder.FrameDecoder({
      e2ee: browser,
      onFileChunk: (c: { offset: number; data: Uint8Array }) => {
        fileChunks.push({ offset: c.offset, text: Buffer.from(c.data).toString("utf8") });
      },
      onTunnelChunk: (t: { seq: number; data: Uint8Array }) => {
        tunnelChunks.push({ seq: t.seq, text: Buffer.from(t.data).toString("utf8") });
      },
      onAudioOpus: (f: { seq: number; payload: Uint8Array }) => {
        audioFrames.push({ seq: f.seq, len: f.payload.byteLength });
      },
      onCursorShape: (c: { shapeId: number; format: number }) => {
        cursorShapes.push({ shapeId: c.shapeId, format: c.format });
      },
      onMediaFeedback: (fb: { kind: number }) => {
        feedbacks.push({ kind: fb.kind });
      },
      onVideoCodecFrame: (v: { type: number; codec: string; seq: number }) => {
        videoCodecFrames.push({ type: v.type, codec: v.codec, seq: v.seq });
        return true;
      },
      onDecoded: (f: { type: number; seq: number }, _ms: number, _bytes: number, codec: string) => {
        legacyDecoded.push({ type: f.type, codec, seq: f.seq });
      },
      onNackNeeded: (seqs: number[]) => {
        nacks.push(Array.from(seqs));
      },
      onPliNeeded: (info: unknown) => {
        plis.push(info);
      },
    });

    // Establish initial video seq = 1
    const v1 = wrapOutboundYrmFrame(
      encodeMediaFrame({
        type: FrameType.VIDEO_H264,
        payload: Buffer.from([0, 0, 0, 1, 0x65, 0x11]),
        seq: 1,
        timestampMs: 100,
        roomId,
        width: 1280,
        height: 720,
        keyframe: true,
      }),
      agent,
    );
    decoder.feed(toArrayBuffer(v1));
    await waitFor(() => videoCodecFrames.length === 1);
    assert.equal(decoder._highestSeq, 1);

    // Send decrypted non-video frames with HUGE disparate sequence numbers (500, 900, 1500, 2500, 3500)
    // These MUST dispatch to their callbacks AND MUST NOT advance _highestSeq or emit NACK/PLI!
    const nonVideoFrames = [
      encodeMediaFrame({
        type: FrameType.FILE_CHUNK,
        payload: encodeFileChunkPayload({ offset: 128, flags: FILE_CHUNK_FLAG_LAST, data: Buffer.from("dl-chunk") }),
        seq: 500,
        timestampMs: 200,
        roomId,
        width: transferIdHash("dl-1"),
        height: 65536,
      }),
      encodeMediaFrame({
        type: FrameType.TUNNEL_DATA,
        payload: encodeTunnelChunkPayload({ seq: 3, flags: 0, data: Buffer.from("tun-down") }),
        seq: 900,
        timestampMs: 201,
        roomId,
        width: tunnelIdHash("tun-1"),
        height: 0,
      }),
      encodeMediaFrame({
        type: FrameType.AUDIO_OPUS,
        payload: Buffer.from([0xf8, 0x10, 0x20, 0x30]),
        seq: 1500,
        timestampMs: 202,
        roomId,
        width: 2,
        height: 48000,
      }),
      encodeCursorShapeFrame({
        roomId,
        seq: 2500,
        timestampMs: 203,
        cursorW: 24,
        cursorH: 24,
        shapeId: 77,
        hotX: 1,
        hotY: 2,
        format: CursorFormat.SYSTEM,
        systemCursorId: 5,
      }),
      encodeMediaFeedbackFrame({
        roomId,
        seq: 3500,
        timestampMs: 204,
        kind: MediaFeedbackKind.PLI,
      }),
    ];

    for (const inner of nonVideoFrames) {
      decoder.feed(toArrayBuffer(wrapOutboundYrmFrame(inner, agent)));
    }

    await waitFor(
      () =>
        fileChunks.length === 1 &&
        tunnelChunks.length === 1 &&
        audioFrames.length === 1 &&
        cursorShapes.length === 1 &&
        feedbacks.length === 1,
    );

    assert.equal(fileChunks[0]!.offset, 128);
    assert.equal(fileChunks[0]!.text, "dl-chunk");
    assert.equal(tunnelChunks[0]!.seq, 3);
    assert.equal(tunnelChunks[0]!.text, "tun-down");
    assert.equal(audioFrames[0]!.seq, 1500);
    assert.equal(audioFrames[0]!.len, 4);
    assert.equal(cursorShapes[0]!.shapeId, 77);
    assert.equal(feedbacks[0]!.kind, MediaFeedbackKind.PLI);

    // Video sequence tracking must remain completely untouched by non-video E2EE frames!
    assert.equal(decoder._highestSeq, 1, "non-video E2EE frames must not advance video _highestSeq");
    assert.equal(decoder._missingSeqs.size, 0, "non-video E2EE frames must not create missing video seqs");
    assert.equal(nacks.length, 0, "non-video E2EE frames must not trigger NACK");
    assert.equal(plis.length, 0, "non-video E2EE frames must not trigger PLI");

    // Next video frames (H.265, AV1, and legacy JPEG) continue smoothly at seq 2, 3, 4
    const v2 = wrapOutboundYrmFrame(
      encodeMediaFrame({
        type: FrameType.VIDEO_H265,
        payload: Buffer.from([0, 0, 0, 1, 0x26, 0x01]),
        seq: 2,
        timestampMs: 210,
        roomId,
        width: 1280,
        height: 720,
        keyframe: true,
      }),
      agent,
    );
    const v3 = wrapOutboundYrmFrame(
      encodeMediaFrame({
        type: FrameType.VIDEO_AV1,
        payload: Buffer.from([0x12, 0x00, 0x0a]),
        seq: 3,
        timestampMs: 220,
        roomId,
        width: 1280,
        height: 720,
        keyframe: true,
      }),
      agent,
    );
    const v4 = wrapOutboundYrmFrame(
      encodeMediaFrame({
        type: FrameType.VIDEO_JPEG,
        payload: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        seq: 4,
        timestampMs: 230,
        roomId,
        width: 640,
        height: 360,
        keyframe: true,
      }),
      agent,
    );

    decoder.feed(toArrayBuffer(v2));
    decoder.feed(toArrayBuffer(v3));
    decoder.feed(toArrayBuffer(v4));
    await waitFor(() => videoCodecFrames.length === 3 && legacyDecoded.length >= 4);

    assert.equal(videoCodecFrames[1]!.codec, "H.265·E2EE");
    assert.equal(videoCodecFrames[2]!.codec, "AV1·E2EE");
    assert.equal(decoder._highestSeq, 4);
    assert.equal(nacks.length, 0);
    assert.equal(plis.length, 0);

    // Nested E2EE_WRAPPED must be rejected silently
    const innerFile = encodeMediaFrame({
      type: FrameType.FILE_CHUNK,
      payload: encodeFileChunkPayload({ offset: 999, flags: 0, data: Buffer.from("should-not-deliver") }),
      seq: 999,
      timestampMs: 300,
      roomId,
      width: transferIdHash("dl-nested"),
      height: 65536,
    });
    const once = agent.wrapYrmFrame(innerFile, { seq: 999, timestampMs: 300, width: 0, height: 0 });
    const twice = agent.wrapYrmFrame(once, { seq: 999, timestampMs: 300, width: 0, height: 0 });
    decoder.feed(toArrayBuffer(twice));
    // Flush microtasks by sending a valid control marker after nested frame
    const markerFile = wrapOutboundYrmFrame(
      encodeMediaFrame({
        type: FrameType.FILE_CHUNK,
        payload: encodeFileChunkPayload({ offset: 256, flags: 0, data: Buffer.from("after-nested") }),
        seq: 1000,
        timestampMs: 301,
        roomId,
        width: transferIdHash("dl-marker"),
        height: 65536,
      }),
      agent,
    );
    decoder.feed(toArrayBuffer(markerFile));
    await waitFor(() => fileChunks.length === 2);
    assert.equal(fileChunks[1]!.text, "after-nested", "nested E2EE_WRAPPED must be dropped without invoking onFileChunk");

    // _reinjectRecoveredWireFrame must also dispatch decrypted non-video and video frames
    const recAudio = wrapOutboundYrmFrame(
      encodeMediaFrame({
        type: FrameType.AUDIO_OPUS,
        payload: Buffer.from([0xf8, 0xaa, 0xbb]),
        seq: 1501,
        timestampMs: 400,
        roomId,
        width: 2,
        height: 48000,
      }),
      agent,
    );
    assert.equal(decoder._reinjectRecoveredWireFrame(new Uint8Array(recAudio)), true);
    await waitFor(() => audioFrames.length === 2);
    assert.equal(audioFrames[1]!.seq, 1501);
  });
});

// ---------------------------------------------------------------------------
// 4. Relay hub E2EE_WRAPPED allowlist + view-only rejection
// ---------------------------------------------------------------------------

describe("4. Relay hub controller->agent E2EE_WRAPPED allowlist & view-only rejection", () => {
  let server: http.Server | null = null;
  const openSockets: WebSocket[] = [];

  after(async () => {
    for (const s of openSockets) {
      try { s.close(); } catch {}
    }
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
  });

  it("forwards E2EE_WRAPPED from authorized controller to agent and drops from unauthenticated, non-member, and view-only sockets", async () => {
    const store = new Store();
    const auth = new Auth(store);
    const rooms = new RoomManager();
    const pool = new RelayPool({
      nodes: [{ id: "local-relay", region: "local", host: "127.0.0.1", protocol: "ws", capacity: 10 }],
    });
    server = http.createServer();
    const hub = new Hub(server, store, auth, rooms, pool);
    void hub;
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    assert.ok(port > 0);

    // Accounts: owner (controller), viewer (view-only room member), outsider (not in room)
    assert.ok(store.createAccount("owner1", "pass1").ok);
    assert.ok(store.createAccount("viewer1", "pass2").ok);
    assert.ok(store.createAccount("outsider1", "pass3").ok);
    const ownerToken = (auth.login("owner1", "pass1") as { ok: true; token: string }).token;
    const viewerToken = (auth.login("viewer1", "pass2") as { ok: true; token: string }).token;
    const outsiderToken = (auth.login("outsider1", "pass3") as { ok: true; token: string }).token;

    const connectWs = (path: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      openSockets.push(ws);
      return ws;
    };

    const agentWs = connectWs("/ws/agent");
    const ctrlWs = connectWs("/ws/controller");
    const viewerWs = connectWs("/ws/controller");
    const outsiderWs = connectWs("/ws/controller");
    const unauthWs = connectWs("/ws/controller");

    const agentJson: Array<Record<string, unknown>> = [];
    const agentBin: Buffer[] = [];
    const ctrlJson: Array<Record<string, unknown>> = [];
    const viewerJson: Array<Record<string, unknown>> = [];
    const outsiderJson: Array<Record<string, unknown>> = [];

    agentWs.on("message", (data, isBinary) => {
      if (isBinary) {
        agentBin.push(Buffer.from(data as Buffer));
      } else {
        try { agentJson.push(JSON.parse(data.toString())); } catch {}
      }
    });
    const wireJson = (ws: WebSocket, inbox: Array<Record<string, unknown>>) => {
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        try { inbox.push(JSON.parse(data.toString())); } catch {}
      });
    };
    wireJson(ctrlWs, ctrlJson);
    wireJson(viewerWs, viewerJson);
    wireJson(outsiderWs, outsiderJson);

    await Promise.all(
      [agentWs, ctrlWs, viewerWs, outsiderWs, unauthWs].map(
        (ws) => new Promise<void>((r) => ws.once("open", () => r())),
      ),
    );

    const sendJson = (ws: WebSocket, msg: Record<string, unknown>) => ws.send(JSON.stringify({ v: 1, ...msg }));

    // 1. Authenticate agent
    sendJson(agentWs, { type: "hello", username: "owner1", password: "pass1", deviceName: "HostA", os: "linux" });
    await waitFor(() => agentJson.some((m) => m.type === "auth.ok"));
    const deviceId = String(agentJson.find((m) => m.type === "auth.ok")!.deviceId);

    // 2. Authenticate controllers
    sendJson(ctrlWs, { type: "login", token: ownerToken });
    sendJson(viewerWs, { type: "login", token: viewerToken });
    sendJson(outsiderWs, { type: "login", token: outsiderToken });
    await waitFor(
      () =>
        ctrlJson.some((m) => m.type === "devices") &&
        viewerJson.some((m) => m.type === "auth.ok") &&
        outsiderJson.some((m) => m.type === "auth.ok"),
    );

    // 3. Owner joins room as controller
    sendJson(ctrlWs, { type: "room.join", deviceId, quality: "hd" });
    await waitFor(() => agentJson.some((m) => m.type === "room.request"));
    const roomId = String(agentJson.find((m) => m.type === "room.request")!.roomId);
    sendJson(agentWs, { type: "room.ready", roomId, width: 1280, height: 720, fps: 30 });
    await waitFor(() => ctrlJson.some((m) => m.type === "room.joined"));

    // 4. Create a view-only guest invite link so viewerWs joins the room with role="viewer"
    sendJson(ctrlWs, { type: "guest.create", roomId, ttlSec: 300, role: "viewer" });
    await waitFor(() => ctrlJson.some((m) => m.type === "guest.created"));
    const inviteToken = String(ctrlJson.find((m) => m.type === "guest.created")!.token);
    sendJson(viewerWs, { type: "guest.join", token: inviteToken, name: "ReadOnlyGuest" });
    await waitFor(() => viewerJson.some((m) => m.type === "room.joined"));

    // Helper to build a valid E2EE_WRAPPED frame for `roomId` with a distinct seq
    const { agent: agentE2ee, browser: ctrlE2ee } = await establishPair(roomId);
    const makeWrapped = async (seq: number, label: string) => {
      const inner = encodeMediaFrame({
        type: FrameType.FILE_CHUNK,
        payload: encodeFileChunkPayload({ offset: 0, flags: FILE_CHUNK_FLAG_LAST, data: Buffer.from(label) }),
        seq,
        timestampMs: 1000 + seq,
        roomId,
        width: transferIdHash(`tx-${seq}`),
        height: 65536,
      });
      return Buffer.from((await ctrlE2ee.wrap(new Uint8Array(inner)))!);
    };

    // 5. Send E2EE_WRAPPED from unauthenticated, outsider, and view-only guest — ALL must be dropped
    unauthWs.send(await makeWrapped(10, "from-unauth"), { binary: true });
    outsiderWs.send(await makeWrapped(11, "from-outsider"), { binary: true });
    viewerWs.send(await makeWrapped(12, "from-viewer"), { binary: true });

    // 6. Send E2EE_WRAPPED from authorized controller — MUST be forwarded to agent
    const allowedFrame = await makeWrapped(99, "from-authorized-controller");
    ctrlWs.send(allowedFrame, { binary: true });

    await waitFor(() => agentBin.length >= 1);
    // Send a second authorized frame to ensure prior dropped frames had plenty of event-loop turns
    const allowedFrame2 = await makeWrapped(100, "from-authorized-controller-2");
    ctrlWs.send(allowedFrame2, { binary: true });
    await waitFor(() => agentBin.length >= 2);

    assert.equal(agentBin.length, 2, "only authorized controller E2EE_WRAPPED frames must reach agent");
    const dec1 = unwrapInboundYrmFrame(agentBin[0]!, agentE2ee);
    const dec2 = unwrapInboundYrmFrame(agentBin[1]!, agentE2ee);
    assert.ok(dec1 && dec1.seq === 99);
    assert.ok(dec2 && dec2.seq === 100);
    assert.equal(Buffer.from(decodeFileChunkFrame(dec1)!.chunk.data).toString("utf8"), "from-authorized-controller");
    assert.equal(Buffer.from(decodeFileChunkFrame(dec2)!.chunk.data).toString("utf8"), "from-authorized-controller-2");
  });
});

// ---------------------------------------------------------------------------
// 5. Controller FIFO ordered async send queue (apps/controller/app.js)
// ---------------------------------------------------------------------------

describe("5. Controller ordered FIFO binary send queue under variable-latency async Web Crypto", () => {
  it("preserves exact chunk order for multi-chunk FILE_CHUNK uploads and TUNNEL_DATA streams", async () => {
    const appSrc = readFileSync(resolve(ROOT, "apps/controller/app.js"), "utf8");
    // Verify all outbound controller binary paths are wired through sendBinaryOrdered
    assert.ok(appSrc.includes("sendBinaryOrdered(frame)"), "FILE_CHUNK upload must route through sendBinaryOrdered");
    assert.ok(appSrc.includes("return sendBinaryOrdered(data)"), "sendV9Relay binary branch must route through sendBinaryOrdered");
    assert.ok(appSrc.includes("sendBinaryOrdered(u8, { preferWebRtc: true })"), "sendV10MicFrame must route through sendBinaryOrdered");

    // Extract transmitBinaryRaw, isUnwrappedYrm1Frame, and sendBinaryOrdered directly from app.js
    const startIdx = appSrc.indexOf("function transmitBinaryRaw(");
    const endIdx = appSrc.indexOf("function endSession()");
    assert.ok(startIdx !== -1 && endIdx > startIdx, "sendBinaryOrdered helpers must exist in app.js");
    const helperCode = appSrc.slice(startIdx, endIdx);

    const { agent, browser, roomId } = await establishPair("room-fifo-queue");
    const sentFrames: Buffer[] = [];
    let callIdx = 0;

    // Wrap real browser.wrap with inverted/jittery async latencies so out-of-order
    // completion WOULD happen without a FIFO promise queue!
    const jitteryE2ee = {
      ready: true,
      wrap: (u8: Uint8Array) => {
        const idx = callIdx++;
        // Earlier frames take LONGER (e.g. 24ms, 21ms, 18ms, ..., 0ms)
        const delayMs = Math.max(0, (24 - (idx % 9) * 3));
        return new Promise<Uint8Array | null>((resolveWrap) => {
          setTimeout(() => {
            browser.wrap(u8).then(resolveWrap);
          }, delayMs);
        });
      },
    };

    const stateObj: Record<string, unknown> = {
      roomId,
      e2ee: jitteryE2ee,
      _binarySendQueue: Promise.resolve(),
      _binarySendPending: 0,
      ws: {
        readyState: 1,
        send: (data: Uint8Array) => {
          sentFrames.push(Buffer.from(data));
        },
      },
      v9: null,
      v10: null,
    };

    const sandbox: Record<string, unknown> = {
      state: stateObj,
      WebSocket: { OPEN: 1 },
      Uint8Array,
      ArrayBuffer,
      DataView,
      Promise,
    };
    vm.runInNewContext(helperCode, sandbox, { filename: "apps/controller/app.js#sendBinaryOrdered" });
    const sendBinaryOrdered = sandbox.sendBinaryOrdered as (data: Uint8Array, opts?: { preferWebRtc?: boolean }) => boolean;

    const totalChunks = 25;
    for (let i = 0; i < totalChunks; i++) {
      const inner =
        i % 2 === 0
          ? encodeMediaFrame({
              type: FrameType.FILE_CHUNK,
              payload: encodeFileChunkPayload({
                offset: i * 1024,
                flags: i === totalChunks - 1 ? FILE_CHUNK_FLAG_LAST : 0,
                data: Buffer.from(`chunk-${i}`),
              }),
              seq: i,
              timestampMs: 1000 + i,
              roomId,
              width: transferIdHash("fifo-tx"),
              height: 1024,
            })
          : encodeMediaFrame({
              type: FrameType.TUNNEL_DATA,
              payload: encodeTunnelChunkPayload({
                seq: i,
                flags: 0,
                data: Buffer.from(`tunnel-${i}`),
              }),
              seq: i,
              timestampMs: 1000 + i,
              roomId,
              width: tunnelIdHash("fifo-tun"),
              height: 0,
            });
      assert.equal(sendBinaryOrdered(new Uint8Array(inner)), true);
    }

    await waitFor(() => sentFrames.length === totalChunks, 5000);

    // Every frame must be E2EE_WRAPPED, decrypt on the agent, and arrive in exact 0..24 order
    for (let i = 0; i < totalChunks; i++) {
      const outer = decodeMediaFrame(sentFrames[i]!);
      assert.ok(outer && outer.type === FrameType.E2EE_WRAPPED, `frame ${i} must be E2EE_WRAPPED`);
      assert.equal(outer.seq, i, `outer seq must preserve strict FIFO order at index ${i}`);

      const inner = unwrapInboundYrmFrame(sentFrames[i]!, agent);
      assert.ok(inner, `frame ${i} must decrypt on agent`);
      assert.equal(inner.seq, i, `inner seq must preserve strict FIFO order at index ${i}`);
      if (i % 2 === 0) {
        assert.equal(inner.type, FrameType.FILE_CHUNK);
        assert.equal(Buffer.from(decodeFileChunkFrame(inner)!.chunk.data).toString("utf8"), `chunk-${i}`);
      } else {
        assert.equal(inner.type, FrameType.TUNNEL_DATA);
        assert.equal(Buffer.from(decodeTunnelFrame(inner)!.chunk.data).toString("utf8"), `tunnel-${i}`);
      }
    }

    // Non-E2EE synchronous passthrough when e2ee is null
    stateObj.e2ee = null;
    const plainInner = encodeMediaFrame({
      type: FrameType.TUNNEL_DATA,
      payload: encodeTunnelChunkPayload({ seq: 99, flags: 0, data: Buffer.from("plain-sync") }),
      seq: 99,
      timestampMs: 2000,
      roomId,
      width: tunnelIdHash("plain-tun"),
      height: 0,
    });
    const beforeLen = sentFrames.length;
    assert.equal(sendBinaryOrdered(new Uint8Array(plainInner)), true);
    assert.equal(sentFrames.length, beforeLen + 1, "non-E2EE send must transmit synchronously");
    assert.equal(decodeMediaFrame(sentFrames[beforeLen]!)!.type, FrameType.TUNNEL_DATA);
  });
});
