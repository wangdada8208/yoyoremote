/**
 * Tests for:
 *  1. RealWebRtcPeer.getMediaBufferedAmount() (primary, TURN standby, ws_relay).
 *  2. SCTP high-water / low-water backpressure shedding & bufferedAmountLowThreshold:
 *     - Drops non-keyframe video frames (cleartext + E2EE_WRAPPED) and FEC_REPAIR frames
 *       when bufferedAmount > highWater until <= lowWater.
 *     - Preserves keyframes, AUDIO_OPUS, AUDIO_MIC_OPUS, CURSOR_SHAPE, and yoyo-ctrl.
 *     - Never falls back to wsFallbackSend or fails over to ws_relay on normal shedding.
 *  3. P2P ABR buffer reporting: v10Peer.getMediaBufferedAmount() -> AbrController.feed()
 *     and packages/agent/src/index.ts wiring verification.
 *  4. Partial-reliability `yoyo-keyframe` DataChannel (ordered: false, maxRetransmits: 2)
 *     on primary and TURN standby connections: negotiation, routing of FrameFlags.KEYFRAME
 *     and FEC_REPAIR, and clean fallback to yoyo-media for older peers without yoyo-keyframe.
 *  5. Tighter 400ms chunk reassembly TTL and bounded assembly maps in both
 *     RealWebRtcPeer.reassemble() and controller WebRtcP2pClient._reassemble().
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  RealWebRtcPeer,
  V10_MEDIA_LABEL,
  V10_CTRL_LABEL,
  V10_KEYFRAME_LABEL,
  V10_KEYFRAME_MAX_RETRANSMITS,
  V10_ASSEMBLY_TTL_MS,
  V10_MAX_ASSEMBLIES,
  V10_MEDIA_DIRECT_MAX,
  V10_REASSEMBLY_HEADER_LEN,
  type RtcSignalMsg,
} from "../packages/agent/src/v10-real-webrtc.ts";
import { AbrController } from "../packages/agent/src/abr.ts";
import {
  encodeMediaFrame,
  encodeMediaFeedbackFrame,
  encodeCursorShapeFrame,
  encodeMicOpusFrame,
  decodeMediaFrame,
  FrameFlags,
  FrameType,
  MediaFeedbackKind,
  CursorFormat,
} from "../packages/protocol/src/frame.ts";

const here = dirname(fileURLToPath(import.meta.url));
const ROOM = "room-sctp-backpressure-test";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(pred: () => boolean, what: string, timeoutMs = 15000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for: ${what}`);
}

function makeDeltaVideoFrame(seq: number, payloadLen = 128): Buffer {
  const payload = new Uint8Array(payloadLen).fill(seq & 0xff);
  return encodeMediaFrame({
    type: FrameType.VIDEO_H264,
    payload,
    seq,
    timestampMs: 1000 + seq * 16,
    roomId: ROOM,
    width: 1920,
    height: 1080,
    keyframe: false,
  });
}

function makeKeyframeVideoFrame(seq: number, payloadLen = 128): Buffer {
  const payload = new Uint8Array(payloadLen).fill((seq + 7) & 0xff);
  return encodeMediaFrame({
    type: FrameType.VIDEO_H264,
    payload,
    seq,
    timestampMs: 1000 + seq * 16,
    roomId: ROOM,
    width: 1920,
    height: 1080,
    keyframe: true,
  });
}

function makeFecRepairFrame(seq: number, parityLen = 128): Buffer {
  return encodeMediaFeedbackFrame({
    kind: MediaFeedbackKind.FEC_REPAIR,
    seq,
    timestampMs: 1000 + seq * 16,
    roomId: ROOM,
    baseSeq: seq,
    groupSize: 4,
    repairIdx: 0,
    parity: new Uint8Array(parityLen).fill(0xab),
  });
}

function makeAudioFrame(seq: number): Buffer {
  return encodeMediaFrame({
    type: FrameType.AUDIO_OPUS,
    payload: new Uint8Array(40).fill(0x55),
    seq,
    timestampMs: 1000 + seq * 20,
    roomId: ROOM,
    width: 2,
    height: 48000,
  });
}

function makeMicAudioFrame(seq: number): Buffer {
  return encodeMicOpusFrame({
    seq,
    timestampMs: 1000 + seq * 20,
    roomId: ROOM,
    channels: 1,
    sampleRateHz: 48000,
    opusPacket: new Uint8Array(32).fill(0x66),
  });
}

function makeCursorFrame(seq: number): Buffer {
  return encodeCursorShapeFrame({
    seq,
    timestampMs: 1000 + seq * 16,
    roomId: ROOM,
    cursorW: 16,
    cursorH: 16,
    shapeId: seq,
    hotX: 0,
    hotY: 0,
    format: CursorFormat.SYSTEM,
    systemCursorId: 1,
  });
}

function makeE2eeDroppableFrame(seq: number): Buffer {
  return encodeMediaFrame({
    type: FrameType.E2EE_WRAPPED,
    payload: new Uint8Array(96).fill(0x33),
    seq,
    timestampMs: 1000 + seq * 16,
    roomId: ROOM,
    width: 1920,
    height: 1080,
    encrypted: true,
    droppable: true,
    keyframe: false,
  });
}

function makeE2eeKeyframe(seq: number): Buffer {
  return encodeMediaFrame({
    type: FrameType.E2EE_WRAPPED,
    payload: new Uint8Array(96).fill(0x44),
    seq,
    timestampMs: 1000 + seq * 16,
    roomId: ROOM,
    width: 1920,
    height: 1080,
    encrypted: true,
    keyframe: true,
    droppable: false,
  });
}

function makeMockDc(label: string) {
  const dc = {
    label,
    readyState: "open",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null as null | (() => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    onmessage: null as null | ((ev: { data: unknown }) => void),
    onerror: null as null | ((ev: unknown) => void),
    sent: [] as unknown[],
    send(d: unknown) {
      dc.sent.push(d);
    },
    close() {
      dc.readyState = "closed";
      dc.onclose?.();
    },
  };
  return dc;
}

function buildYcChunk(total: number, idx: number, seq: number, payload: Uint8Array): Uint8Array {
  const wire = new Uint8Array(V10_REASSEMBLY_HEADER_LEN + payload.length);
  wire[0] = 0x59; // "Y"
  wire[1] = 0x43; // "C"
  wire[2] = (total >> 16) & 0xff;
  wire[3] = (total >> 8) & 0xff;
  wire[4] = total & 0xff;
  wire[5] = (idx >> 8) & 0xff;
  wire[6] = idx & 0xff;
  wire[7] = seq & 0xff;
  wire.set(payload, V10_REASSEMBLY_HEADER_LEN);
  return wire;
}

function loadControllerClientApi(mockPC?: unknown) {
  const source = readFileSync(join(here, "..", "apps", "controller", "v9-webrtc-client.js"), "utf8");
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  if (mockPC) sandbox.RTCPeerConnection = mockPC;
  sandbox.window = sandbox;
  const mod = { exports: {} as Record<string, unknown> };
  sandbox.module = mod;
  sandbox.exports = mod.exports;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "v9-webrtc-client.js" });
  return mod.exports as any;
}

describe("SCTP backpressure, getMediaBufferedAmount, and hysteresis shedding", () => {
  it("exposes active media DataChannel bufferedAmount on primary, standby, and ws_relay", async () => {
    const peer = new RealWebRtcPeer({
      roomId: ROOM,
      role: "answerer",
      mediaHighWaterBytes: 64 * 1024,
      mediaLowWaterBytes: 16 * 1024,
    });
    const mediaDc = makeMockDc(V10_MEDIA_LABEL);
    const ctrlDc = makeMockDc(V10_CTRL_LABEL);
    const kfDc = makeMockDc(V10_KEYFRAME_LABEL);
    const standbyMediaDc = makeMockDc(V10_MEDIA_LABEL);
    const standbyCtrlDc = makeMockDc(V10_CTRL_LABEL);
    const standbyKfDc = makeMockDc(V10_KEYFRAME_LABEL);

    (peer as any).attachChannel(mediaDc);
    (peer as any).attachChannel(ctrlDc);
    (peer as any).attachChannel(kfDc);
    (peer as any).attachStandbyChannel(standbyMediaDc);
    (peer as any).attachStandbyChannel(standbyCtrlDc);
    (peer as any).attachStandbyChannel(standbyKfDc);

    // bufferedAmountLowThreshold configured on media and keyframe channels.
    assert.equal(mediaDc.bufferedAmountLowThreshold, 16 * 1024);
    assert.equal(kfDc.bufferedAmountLowThreshold, 16 * 1024);
    assert.equal(standbyMediaDc.bufferedAmountLowThreshold, 16 * 1024);
    assert.equal(standbyKfDc.bufferedAmountLowThreshold, 16 * 1024);

    // Primary active: reports primary media + keyframe bufferedAmount.
    mediaDc.bufferedAmount = 120_000;
    kfDc.bufferedAmount = 8_000;
    standbyMediaDc.bufferedAmount = 999_999;
    assert.equal(peer.getMediaBufferedAmount(), 128_000);

    // Failover to TURN standby: reports standby media + keyframe bufferedAmount.
    assert.equal(peer.failoverToStandby("ice_failed", { force: true }), true);
    standbyMediaDc.bufferedAmount = 300_000;
    standbyKfDc.bufferedAmount = 12_000;
    assert.equal(peer.getMediaBufferedAmount(), 312_000);

    // Failover to ws_relay: reports 0.
    assert.equal(peer.failoverToWsRelay("ice_failed", { force: true }), true);
    assert.equal(peer.getMediaBufferedAmount(), 0);

    await peer.close();
  });

  it("sheds droppable non-keyframe video and FEC_REPAIR above high-water, preserves audio/cursor/keyframes/ctrl, and resumes below low-water without WS failover", async () => {
    const wsFallbacks: unknown[] = [];
    const signals: RtcSignalMsg[] = [];
    const peer = new RealWebRtcPeer({
      roomId: ROOM,
      role: "answerer",
      mediaHighWaterBytes: 100_000,
      mediaLowWaterBytes: 25_000,
      wsFallbackSend: (d) => { wsFallbacks.push(d); },
      onSignal: (m) => { signals.push(m); },
    });

    const mediaDc = makeMockDc(V10_MEDIA_LABEL);
    const ctrlDc = makeMockDc(V10_CTRL_LABEL);
    const kfDc = makeMockDc(V10_KEYFRAME_LABEL);
    (peer as any).attachChannel(mediaDc);
    (peer as any).attachChannel(ctrlDc);
    (peer as any).attachChannel(kfDc);

    // Below high-water: delta video & FEC_REPAIR are sent.
    mediaDc.bufferedAmount = 50_000;
    assert.equal(peer.sendMedia(makeDeltaVideoFrame(1)), true);
    assert.equal(peer.sendMedia(makeFecRepairFrame(2)), true);
    assert.equal(mediaDc.sent.length, 1);
    assert.equal(kfDc.sent.length, 1); // FEC_REPAIR routed to yoyo-keyframe!
    assert.equal(peer.isMediaBackpressured, false);

    // Exceed high-water: enter backpressure shedding.
    mediaDc.bufferedAmount = 150_000;
    assert.equal(peer.sendMedia(makeDeltaVideoFrame(3)), false, "delta video shed");
    assert.equal(peer.sendMedia(makeE2eeDroppableFrame(4)), false, "E2EE droppable delta shed");
    assert.equal(peer.sendMedia(makeFecRepairFrame(5)), false, "FEC_REPAIR shed under backpressure");
    assert.equal(peer.isMediaBackpressured, true);
    assert.equal(peer.getStats().mediaFramesShed, 3);

    // Preserved traffic MUST still send while backpressured:
    assert.equal(peer.sendMedia(makeKeyframeVideoFrame(6)), true, "keyframe preserved");
    assert.equal(peer.sendMedia(makeE2eeKeyframe(7)), true, "E2EE keyframe preserved");
    assert.equal(peer.sendMedia(makeAudioFrame(8)), true, "AUDIO_OPUS preserved");
    assert.equal(peer.sendMedia(makeMicAudioFrame(9)), true, "AUDIO_MIC_OPUS preserved");
    assert.equal(peer.sendMedia(makeCursorFrame(10)), true, "CURSOR_SHAPE preserved");
    assert.equal(peer.sendControl({ v: 1, type: "input.key", key: "Enter" }), true, "yoyo-ctrl preserved");

    // Keyframes routed to yoyo-keyframe, audio/cursor to yoyo-media, ctrl to yoyo-ctrl.
    assert.equal(kfDc.sent.length, 3); // 1 earlier FEC + 2 keyframes
    assert.equal(mediaDc.sent.length, 4); // 1 earlier delta + audio + mic + cursor
    assert.equal(ctrlDc.sent.length, 1);

    // No WS fallback and no failover to ws_relay!
    assert.equal(wsFallbacks.length, 0);
    assert.equal(peer.currentTransport, "primary");
    assert.equal(signals.filter((s) => s.type === "rtc.failover").length, 0);

    // Hysteresis: between low-water and high-water stays backpressured.
    mediaDc.bufferedAmount = 60_000;
    assert.equal(peer.sendMedia(makeDeltaVideoFrame(11)), false, "still shed between low and high water");
    assert.equal(peer.getStats().mediaFramesShed, 4);

    // Drops below low-water: resumes sending delta frames.
    mediaDc.bufferedAmount = 20_000;
    assert.equal(peer.sendMedia(makeDeltaVideoFrame(12)), true, "resumed below low-water");
    assert.equal(peer.isMediaBackpressured, false);
    assert.equal(mediaDc.sent.length, 5);

    // Also test onbufferedamountlow callback clearing backpressure.
    mediaDc.bufferedAmount = 150_000;
    assert.equal(peer.sendMedia(makeDeltaVideoFrame(13)), false);
    assert.equal(peer.isMediaBackpressured, true);
    mediaDc.bufferedAmount = 10_000;
    mediaDc.onbufferedamountlow?.();
    assert.equal(peer.isMediaBackpressured, false);

    await peer.close();
  });
});

describe("P2P ABR buffer reporting", () => {
  it("feeds RealWebRtcPeer.getMediaBufferedAmount() to AbrController and degrades on sustained SCTP congestion", async () => {
    const peer = new RealWebRtcPeer({ roomId: ROOM, role: "answerer" });
    const mediaDc = makeMockDc(V10_MEDIA_LABEL);
    const ctrlDc = makeMockDc(V10_CTRL_LABEL);
    (peer as any).attachChannel(mediaDc);
    (peer as any).attachChannel(ctrlDc);

    const abr = new AbrController();
    const initialFps = abr.current.fps;

    // Simulate SCTP queue growing past AbrController's 4 MiB congestion threshold.
    mediaDc.bufferedAmount = 5 * 1024 * 1024;
    assert.equal(peer.getMediaBufferedAmount(), 5 * 1024 * 1024);

    // 2 bad samples trigger degradation even when rtt/decode/loss are healthy.
    const c1 = abr.feed({ rttMs: 20, decodeMs: 5, lossRate: 0 }, peer.getMediaBufferedAmount());
    const c2 = abr.feed({ rttMs: 20, decodeMs: 5, lossRate: 0 }, peer.getMediaBufferedAmount());
    assert.equal(c1, false);
    assert.equal(c2, true, "ABR degraded on second congested P2P bufferedAmount sample");
    assert.ok(abr.current.fps < initialFps, `FPS reduced from ${initialFps} to ${abr.current.fps}`);

    await peer.close();
  });

  it("packages/agent/src/index.ts wires v10Peer.getMediaBufferedAmount() to abr.feed() and prevents shed frames spilling to ws", () => {
    const indexSrc = readFileSync(join(here, "..", "packages", "agent", "src", "index.ts"), "utf8");
    assert.ok(
      indexSrc.includes("v10Peer && v10PeerMediaOpen(v10Peer)") &&
      indexSrc.includes("v10Peer.getMediaBufferedAmount()"),
      "index.ts passes v10Peer.getMediaBufferedAmount() when v10PeerMediaOpen(v10Peer) is true",
    );
    assert.ok(
      indexSrc.includes("ws?.bufferedAmount ?? 0"),
      "index.ts preserves ws?.bufferedAmount ?? 0 fallback for WS relay",
    );
    assert.ok(
      indexSrc.includes("mediaFramesShed"),
      "sendBinary() respects mediaFramesShed so shed frames do not spill onto WS",
    );
  });
});

describe("Partial-reliability yoyo-keyframe DataChannel (real werift E2E + fallback)", () => {
  it("opens yoyo-keyframe on primary and TURN standby connections, routes keyframes and FEC_REPAIR over it, and falls back to yoyo-media when absent", async () => {
    const receivedOfferer: Uint8Array[] = [];
    const openedOfferer: string[] = [];
    const openedAnswerer: string[] = [];

    let offerer!: RealWebRtcPeer;
    let answerer!: RealWebRtcPeer;

    const relay = async (from: "offerer" | "answerer", msg: RtcSignalMsg) => {
      const target = from === "offerer" ? answerer : offerer;
      if (
        msg.type === "rtc.offer"
        || msg.type === "rtc.answer"
        || msg.type === "rtc.candidate"
        || msg.type === "rtc.standby.offer"
        || msg.type === "rtc.standby.answer"
        || msg.type === "rtc.standby.candidate"
      ) {
        await target.handleSignal(msg);
      }
    };

    offerer = new RealWebRtcPeer({
      roomId: ROOM,
      role: "offerer",
      standbyIceTransportPolicy: "all",
      onSignal: (m) => { void relay("offerer", m); },
      onMediaFrame: (buf) => { receivedOfferer.push(new Uint8Array(buf)); },
      onChannelOpen: (label) => { openedOfferer.push(label); },
    });
    answerer = new RealWebRtcPeer({
      roomId: ROOM,
      role: "answerer",
      standbyIceTransportPolicy: "all",
      onSignal: (m) => { void relay("answerer", m); },
      onChannelOpen: (label) => { openedAnswerer.push(label); },
    });

    try {
      // 1. Primary connection opens yoyo-media, yoyo-ctrl, AND yoyo-keyframe.
      await offerer.start();
      await waitFor(
        () => offerer.isOpen && answerer.isOpen && offerer.isKeyframeChannelOpen && answerer.isKeyframeChannelOpen,
        "primary channels incl. yoyo-keyframe open",
        15000,
      );

      assert.ok(openedOfferer.includes(V10_KEYFRAME_LABEL));
      assert.ok(openedAnswerer.includes(V10_KEYFRAME_LABEL));

      const kfDc = answerer.keyframeChannel as unknown as { label: string; ordered: boolean; maxRetransmits: number | null };
      assert.ok(kfDc, "answerer has yoyo-keyframe channel");
      assert.equal(kfDc.label, V10_KEYFRAME_LABEL);
      assert.equal(kfDc.ordered, false);
      assert.equal(kfDc.maxRetransmits, V10_KEYFRAME_MAX_RETRANSMITS);

      // Send a large (40 KiB) keyframe, a FEC_REPAIR frame, and a delta frame.
      const bigKf = makeKeyframeVideoFrame(101, 40 * 1024);
      const fec = makeFecRepairFrame(102, 20 * 1024);
      const delta = makeDeltaVideoFrame(103, 1024);

      assert.equal(answerer.sendMedia(bigKf), true);
      assert.equal(answerer.sendMedia(fec), true);
      assert.equal(answerer.sendMedia(delta), true);
      assert.equal(answerer.getStats().keyframeChannelFramesSent, 2, "keyframe + FEC_REPAIR routed to yoyo-keyframe");

      await waitFor(() => receivedOfferer.length >= 3, "3 frames received over primary", 10000);
      const seqs = receivedOfferer.map((b) => decodeMediaFrame(b)?.seq).sort((a, b) => (a ?? 0) - (b ?? 0));
      assert.deepEqual(seqs, [101, 102, 103]);

      // 2. TURN standby connection also negotiates yoyo-keyframe.
      await offerer.startStandby();
      await waitFor(
        () =>
          offerer.isStandbyOpen
          && answerer.isStandbyOpen
          && offerer.standbyKeyframeChannel?.readyState === "open"
          && answerer.standbyKeyframeChannel?.readyState === "open",
        "standby channels incl. yoyo-keyframe open",
        15000,
      );

      const skfDc = answerer.standbyKeyframeChannel as unknown as { label: string; ordered: boolean; maxRetransmits: number | null };
      assert.equal(skfDc.label, V10_KEYFRAME_LABEL);
      assert.equal(skfDc.ordered, false);
      assert.equal(skfDc.maxRetransmits, V10_KEYFRAME_MAX_RETRANSMITS);

      // Failover to standby and verify keyframe routes over standby yoyo-keyframe.
      receivedOfferer.length = 0;
      assert.equal(answerer.failoverToStandby("ice_failed", { force: true }), true);
      assert.equal(offerer.failoverToStandby("ice_failed", { force: true }), true);
      const standbyKf = makeKeyframeVideoFrame(201, 20 * 1024);
      assert.equal(answerer.sendMedia(standbyKf), true);
      assert.equal(answerer.getStats().keyframeChannelFramesSent, 3);
      await waitFor(() => receivedOfferer.length >= 1, "standby keyframe received", 10000);
      assert.equal(decodeMediaFrame(receivedOfferer[0]!)?.seq, 201);
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  it("falls back cleanly to yoyo-media when peer does not open yoyo-keyframe", async () => {
    const peer = new RealWebRtcPeer({ roomId: ROOM, role: "answerer" });
    const mediaDc = makeMockDc(V10_MEDIA_LABEL);
    const ctrlDc = makeMockDc(V10_CTRL_LABEL);
    // Older peer: only yoyo-media and yoyo-ctrl attached, NO yoyo-keyframe.
    (peer as any).attachChannel(mediaDc);
    (peer as any).attachChannel(ctrlDc);

    assert.equal(peer.isOpen, true, "handshake succeeds without yoyo-keyframe");
    assert.equal(peer.isKeyframeChannelOpen, false);

    assert.equal(peer.sendMedia(makeKeyframeVideoFrame(1)), true);
    assert.equal(peer.sendMedia(makeFecRepairFrame(2)), true);
    assert.equal(mediaDc.sent.length, 2, "keyframe and FEC_REPAIR fell back to yoyo-media");
    assert.equal(peer.getStats().keyframeChannelFramesSent, 0);

    await peer.close();
  });
});

describe("400ms chunk reassembly TTL and bounded assembly maps (agent + controller)", () => {
  it("RealWebRtcPeer expires incomplete assemblies at 400ms and bounds map size to 32", async () => {
    assert.equal(V10_ASSEMBLY_TTL_MS, 400);
    assert.equal(V10_MAX_ASSEMBLIES, 32);

    let now = 10_000;
    const received: Uint8Array[] = [];
    const peer = new RealWebRtcPeer({
      roomId: ROOM,
      role: "answerer",
      now: () => now,
      onMediaFrame: (buf) => { received.push(buf); },
    });

    const total = V10_MEDIA_DIRECT_MAX + 100; // requires 2 chunks
    const chunkPayloadMax = 16 * 1024 - V10_REASSEMBLY_HEADER_LEN;
    const part0 = new Uint8Array(chunkPayloadMax).fill(1);
    const part1 = new Uint8Array(total - chunkPayloadMax).fill(2);

    // Deliver chunk 0 of seq=1 at t=10000.
    (peer as any).handleChannelMessage(V10_MEDIA_LABEL, buildYcChunk(total, 0, 1, part0), "primary");
    assert.equal((peer as any).mediaAssembly.size, 1);

    // Advance 399ms: still alive; chunk 1 completes reassembly.
    now += 399;
    (peer as any).handleChannelMessage(V10_MEDIA_LABEL, buildYcChunk(total, 1, 1, part1), "primary");
    assert.equal(received.length, 1);
    assert.equal(received[0]!.length, total);
    assert.equal((peer as any).mediaAssembly.size, 0);

    // Deliver chunk 0 of seq=2 at t=10399, then advance 400ms: expired!
    (peer as any).handleChannelMessage(V10_MEDIA_LABEL, buildYcChunk(total, 0, 2, part0), "primary");
    assert.equal((peer as any).mediaAssembly.size, 1);
    now += 400;
    (peer as any).handleChannelMessage(V10_MEDIA_LABEL, buildYcChunk(total, 1, 2, part1), "primary");
    // Chunk 0 expired before chunk 1 arrived, so frame does NOT reassemble.
    assert.equal(received.length, 1);
    assert.equal((peer as any).mediaAssembly.size, 1); // only the new incomplete entry for chunk 1

    // Sustained chunk loss: 100 distinct incomplete frames stay bounded <= 32.
    for (let s = 10; s < 110; s++) {
      now += 1;
      (peer as any).handleChannelMessage(V10_MEDIA_LABEL, buildYcChunk(total, 0, s & 0xff, part0), "primary");
    }
    assert.ok((peer as any).mediaAssembly.size <= V10_MAX_ASSEMBLIES, `size=${(peer as any).mediaAssembly.size} <= ${V10_MAX_ASSEMBLIES}`);

    await peer.close();
  });

  it("WebRtcP2pClient negotiates yoyo-keyframe (primary + standby), reassembles over yoyo-keyframe, and enforces 400ms TTL + 32 cap", async () => {
    const createdPcs: any[] = [];
    class MockPC {
      config: any;
      channels: any[] = [];
      localDescription: any = null;
      remoteDescription: any = null;
      connectionState = "new";
      iceConnectionState = "new";
      constructor(config: any) { this.config = config; createdPcs.push(this); }
      createDataChannel(label: string, opts: any) {
        const ch = makeMockDc(label);
        (ch as any).opts = opts;
        this.channels.push(ch);
        return ch;
      }
      async createOffer() { return { type: "offer", sdp: "mock-sdp" }; }
      async setLocalDescription(d: any) { this.localDescription = d; }
      async setRemoteDescription(d: any) { this.remoteDescription = d; }
      async addIceCandidate() {}
      close() { this.connectionState = "closed"; }
    }

    const api = loadControllerClientApi(MockPC);
    assert.equal(api.KEYFRAME_CHANNEL, "yoyo-keyframe");
    assert.equal(api.ASSEMBLY_TTL_MS, 400);
    assert.equal(api.MAX_ASSEMBLIES, 32);

    let now = 50_000;
    const mediaReceived: Array<{ data: Uint8Array; label: string }> = [];
    const client = new api.WebRtcP2pClient({
      roomId: ROOM,
      now: () => now,
      statsPolling: false,
      heartbeatEnabled: false,
      onMedia: (data: Uint8Array, label: string) => { mediaReceived.push({ data, label }); },
    });

    client.start(ROOM);
    client.startStandby(ROOM);
    assert.equal(createdPcs.length, 2);

    const primaryKf = createdPcs[0].channels.find((c: any) => c.label === "yoyo-keyframe");
    const standbyKf = createdPcs[1].channels.find((c: any) => c.label === "yoyo-keyframe");
    assert.ok(primaryKf, "primary PC created yoyo-keyframe");
    assert.equal(primaryKf.opts.ordered, false);
    assert.equal(primaryKf.opts.maxRetransmits, 2);
    assert.ok(standbyKf, "standby PC created yoyo-keyframe");
    assert.equal(standbyKf.opts.ordered, false);
    assert.equal(standbyKf.opts.maxRetransmits, 2);

    // Reassembly over yoyo-keyframe succeeds within 400ms.
    const total = api.MEDIA_DIRECT_MAX + 100;
    const chunkPayloadMax = api.CHUNK_PAYLOAD_MAX;
    const p0 = new Uint8Array(chunkPayloadMax).fill(9);
    const p1 = new Uint8Array(total - chunkPayloadMax).fill(8);
    primaryKf.onmessage({ data: buildYcChunk(total, 0, 5, p0) });
    assert.equal(client._keyframeAssembly.size, 1);
    now += 350;
    primaryKf.onmessage({ data: buildYcChunk(total, 1, 5, p1) });
    assert.equal(mediaReceived.length, 1);
    assert.equal(mediaReceived[0]!.label, "yoyo-keyframe");
    assert.equal(mediaReceived[0]!.data.length, total);

    // Expiration at 400ms on yoyo-keyframe.
    primaryKf.onmessage({ data: buildYcChunk(total, 0, 6, p0) });
    now += 400;
    primaryKf.onmessage({ data: buildYcChunk(total, 1, 6, p1) });
    assert.equal(mediaReceived.length, 1, "expired chunk did not reassemble");

    // Bound under sustained chunk loss.
    for (let s = 20; s < 100; s++) {
      now += 1;
      primaryKf.onmessage({ data: buildYcChunk(total, 0, s & 0xff, p0) });
    }
    assert.ok(client._keyframeAssembly.size <= 32, `controller store bounded: ${client._keyframeAssembly.size}`);

    client.destroy();
  });
});
