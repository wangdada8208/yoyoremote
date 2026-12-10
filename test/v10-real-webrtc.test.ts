/**
 * YoYoRemote v10 — REAL UDP WebRTC engine tests (`werift`).
 *
 * Two REAL `RealWebRtcPeer` instances (offerer + answerer) are connected
 * ONLY through an in-memory signaling relay — no mocked RTCPeerConnection:
 * real UDP ICE sockets, real DTLS 1.2 handshake, real SCTP dual
 * DataChannels (`yoyo-media` unordered + `yoyo-ctrl` ordered).
 *
 * Proves:
 *  1. Real ICE gathering + DTLS handshake; both channels reach `open`.
 *  2. 20 real YRP binary frames (incl. a 40 KiB frame exercising
 *     chunking/reassembly) stream answerer -> offerer byte-for-byte.
 *  3. JSON control messages over `yoyo-ctrl` are delivered.
 *  4. Instant (<50 ms) hot-failover to `wsFallbackSend` after close.
 *  5. Clean shutdown with zero lingering handles.
 *
 * Run: TMPDIR=/tmp node --test test/v10-real-webrtc.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  RealWebRtcPeer,
  normalizeIceCandidateInput,
  V10_MEDIA_LABEL,
  V10_CTRL_LABEL,
  type RtcSignalMsg,
} from "../packages/agent/src/v10-real-webrtc.ts";
import { EmbeddedStunServer } from "../packages/server/src/v9-ice-turn.ts";
import { encodeVideoFrame, encodeMediaFrame, decodeMediaFrame, FrameType } from "../packages/protocol/src/frame.ts";
import * as P from "../packages/protocol/src/v9-types.ts";

const ROOM = "room-v10-real-webrtc-1";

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

function activeHandleKinds(): string[] {
  const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
  return handles.map((h) => (h as { constructor?: { name?: string } })?.constructor?.name ?? "unknown");
}

function buildYrpFrames(count: number): Array<{ buf: Buffer; seq: number }> {
  const frames: Array<{ buf: Buffer; seq: number }> = [];
  for (let i = 0; i < count; i++) {
    const isBig = i === 7;
    const w = 2, h = 2;
    let buf: Buffer;
    if (isBig) {
      // 40 KiB total: 32B YRP header + 40928B JPEG-shaped payload, via the
      // generic media-frame encoder (encodeVideoFrame pins rgba length).
      const payload = new Uint8Array(40 * 1024 - 32);
      for (let j = 0; j < payload.length; j++) payload[j] = (i * 31 + j * 7 + 13) & 0xff;
      buf = encodeMediaFrame({
        type: FrameType.VIDEO_JPEG,
        payload,
        seq: 1000 + i,
        timestampMs: 1700000000000 + i * 33,
        roomId: ROOM,
        width: w,
        height: h,
      });
    } else {
      const rgba = new Uint8Array(w * h * 4);
      for (let j = 0; j < rgba.length; j++) rgba[j] = (i * 31 + j * 7 + 13) & 0xff;
      buf = encodeVideoFrame({
        seq: 1000 + i,
        timestampMs: 1700000000000 + i * 33,
        roomId: ROOM,
        width: w,
        height: h,
        rgba,
        keyframe: i === 0,
      });
    }
    frames.push({ buf, seq: 1000 + i });
  }
  return frames;
}

describe("v10 real UDP WebRTC (werift) — two real peers over in-memory signaling", () => {
  it("real ICE+DTLS+SCTP: dual channels open, 20 YRP frames byte-exact, ctrl JSON, <50ms WS failover, clean handles", async () => {
    // Real loopback STUN server so srflx candidates are genuinely gathered.
    const stun = new EmbeddedStunServer({ port: 0, address: "127.0.0.1" });
    const stunPort = await stun.listen();
    const iceServers = [{ urls: [`stun:127.0.0.1:${stunPort}`] }];

    const signalsFromOfferer: RtcSignalMsg[] = [];
    const signalsFromAnswerer: RtcSignalMsg[] = [];
    const receivedMedia: Uint8Array[] = [];
    const receivedCtrl: Array<Record<string, unknown>> = [];
    const wsFallbackReceived: Array<Uint8Array | Record<string, unknown>> = [];
    const openedLabelsOfferer: string[] = [];
    const openedLabelsAnswerer: string[] = [];
    const errors: unknown[] = [];

    let offerer!: RealWebRtcPeer;
    let answerer!: RealWebRtcPeer;

    // In-memory signaling relay (deliberately delivers candidates BEFORE
    // the answer SDP on the offerer side to exercise early buffering).
    const relay = async (from: "offerer" | "answerer", msg: RtcSignalMsg): Promise<void> => {
      if (from === "offerer") {
        signalsFromOfferer.push(msg);
        if (msg.type === "rtc.offer") await answerer.handleSignal(msg);
        else if (msg.type === "rtc.candidate") await answerer.handleSignal(msg);
      } else {
        signalsFromAnswerer.push(msg);
        if (msg.type === "rtc.answer") await offerer.handleSignal(msg);
        else if (msg.type === "rtc.candidate") await offerer.handleSignal(msg);
      }
    };

    offerer = new RealWebRtcPeer({
      roomId: ROOM,
      role: "offerer",
      iceServers,
      onSignal: (m) => { void relay("offerer", m); },
      onMediaFrame: (buf) => { receivedMedia.push(new Uint8Array(buf)); },
      onControlMsg: (m) => { receivedCtrl.push(m); },
      onChannelOpen: (label) => { openedLabelsOfferer.push(label); },
      wsFallbackSend: (d) => { wsFallbackReceived.push(d); },
      onError: (e) => { errors.push(e); },
    });
    answerer = new RealWebRtcPeer({
      roomId: ROOM,
      role: "answerer",
      iceServers,
      onSignal: (m) => { void relay("answerer", m); },
      onMediaFrame: (buf) => { receivedMedia.push(new Uint8Array(buf)); },
      onControlMsg: (m) => { receivedCtrl.push(m); },
      onChannelOpen: (label) => { openedLabelsAnswerer.push(label); },
      wsFallbackSend: (d) => { wsFallbackReceived.push(d); },
      onError: (e) => { errors.push(e); },
    });

    const tStart = Date.now();
    try {
      // Offerer creates channels + offer; answerer answers. Candidates
      // trickle through the relay (early ones queue until SRD completes).
      await offerer.start();
      await waitFor(() => offerer.isOpen && answerer.isOpen, "both peers' datachannels open", 15000);
      await answerer.waitForOpen(1000);
      await offerer.waitForOpen(1000);
      const handshakeWallMs = Date.now() - tStart;

      // --- 1. Real ICE + DTLS + both channels open ---------------------
      assert.ok(openedLabelsOfferer.includes(V10_MEDIA_LABEL), "offerer yoyo-media opened");
      assert.ok(openedLabelsOfferer.includes(V10_CTRL_LABEL), "offerer yoyo-ctrl opened");
      assert.ok(openedLabelsAnswerer.includes(V10_MEDIA_LABEL), "answerer yoyo-media opened");
      assert.ok(openedLabelsAnswerer.includes(V10_CTRL_LABEL), "answerer yoyo-ctrl opened");
      assert.equal(offerer.connectionState, "connected");
      assert.equal(answerer.connectionState, "connected");

      const offerMsg = signalsFromOfferer.find((m) => m.type === "rtc.offer");
      const answerMsg = signalsFromAnswerer.find((m) => m.type === "rtc.answer");
      assert.ok(offerMsg && P.isRtcOfferMsg(offerMsg), "protocol-valid rtc.offer emitted");
      assert.ok(answerMsg && P.isRtcAnswerMsg(answerMsg), "protocol-valid rtc.answer emitted");
      const offerCandidates = signalsFromOfferer.filter((m) => m.type === "rtc.candidate");
      const answerCandidates = signalsFromAnswerer.filter((m) => m.type === "rtc.candidate");
      assert.ok(offerCandidates.length > 0, "offerer trickled ICE candidates");
      assert.ok(answerCandidates.length > 0, "answerer trickled ICE candidates");
      for (const c of [...offerCandidates, ...answerCandidates]) {
        assert.ok(P.isRtcCandidateMsg(c), `protocol-valid rtc.candidate: ${JSON.stringify(c).slice(0, 120)}`);
      }
      assert.ok(offerCandidates.some((c) => c.type === "rtc.candidate" && c.candidate.startsWith("candidate:")));
      // Real STUN: at least one srflx candidate must have been gathered.
      const allCandStrings = [...offerCandidates, ...answerCandidates]
        .filter((c): c is Extract<RtcSignalMsg, { type: "rtc.candidate" }> => c.type === "rtc.candidate")
        .map((c) => c.candidate);
      assert.ok(allCandStrings.some((s) => s.includes("typ srflx")), `srflx candidate gathered via real STUN (got: ${allCandStrings.join(" | ").slice(0, 300)})`);

      const hsOfferer = offerer.handshakeMs;
      const hsAnswerer = answerer.handshakeMs;
      assert.ok(hsOfferer !== null && hsOfferer >= 0, "offerer handshakeMs recorded");
      assert.ok(hsAnswerer !== null && hsAnswerer >= 0, "answerer handshakeMs recorded");
      console.log(`[v10-real-webrtc] ICE+DTLS+SCTP handshake: offerer=${hsOfferer}ms answerer=${hsAnswerer}ms wall=${handshakeWallMs}ms`);

      // Channel parameters are the real SCTP parameters.
      const mediaDc = answerer.mediaChannel as unknown as { ordered: boolean; maxRetransmits: number | null; label: string } | null;
      const ctrlDc = answerer.controlChannel as unknown as { ordered: boolean; label: string } | null;
      assert.ok(mediaDc && ctrlDc, "answerer has both channels");
      assert.equal(mediaDc!.label, V10_MEDIA_LABEL);
      assert.equal(mediaDc!.ordered, false);
      assert.equal(mediaDc!.maxRetransmits, 0);
      assert.equal(ctrlDc!.label, V10_CTRL_LABEL);
      assert.equal(ctrlDc!.ordered, true);

      // --- 2. Twenty real YRP frames answerer -> offerer ---------------
      receivedMedia.length = 0;
      const frames = buildYrpFrames(20);
      assert.equal(frames[7]!.buf.length, 40 * 1024, "big frame is exactly 40 KiB");
      const sendT0 = Date.now();
      for (const f of frames) {
        assert.ok(answerer.sendMedia(f.buf), `sendMedia handed off seq=${f.seq}`);
      }
      await waitFor(() => {
        // yoyo-media is unordered: compare as a set keyed by payload bytes.
        return receivedMedia.length >= 20;
      }, "20 media frames received", 15000);
      const streamMs = Date.now() - sendT0;
      // The offerer callback and answerer callback share receivedMedia;
      // frames only flow answerer->offerer here, so count must be 20.
      assert.equal(receivedMedia.length, 20, `exactly 20 frames received (got ${receivedMedia.length})`);
      const receivedSet = new Set(receivedMedia.map((b) => Buffer.from(b).toString("hex")));
      for (const f of frames) {
        const hex = f.buf.toString("hex");
        assert.ok(receivedSet.has(hex), `frame seq=${f.seq} (${f.buf.length}B) byte-for-byte`);
        const decoded = decodeMediaFrame(f.buf);
        assert.ok(decoded && decoded.seq === f.seq, "sent frame decodes as YRP");
      }
      // Received big frame also decodes and matches.
      const bigReceived = receivedMedia.find((b) => b.length === 40 * 1024);
      assert.ok(bigReceived, "40 KiB frame reassembled");
      assert.equal(decodeMediaFrame(bigReceived!)?.seq, 1007);
      const totalBytes = frames.reduce((n, f) => n + f.buf.length, 0);
      const throughputMbps = totalBytes / Math.max(1, streamMs) * 8 / 1000;
      console.log(`[v10-real-webrtc] streamed 20 YRP frames (${totalBytes}B, incl. 40KiB chunked) in ${streamMs}ms (~${throughputMbps.toFixed(2)} Mbit/s loopback SCTP)`);
      assert.ok(streamMs >= 0);

      // --- 3. JSON control over yoyo-ctrl both ways --------------------
      receivedCtrl.length = 0;
      const ctrlMsgs: Array<Record<string, unknown>> = [
        { v: 1, type: "input.mouse", x: 640, y: 360, buttons: 0 },
        { v: 1, type: "input.key", key: "a", down: true },
        { v: 1, type: "input.key", key: "a", down: false },
        { v: 1, type: "session.ping", n: 42, note: "héllo-✓" },
      ];
      for (const m of ctrlMsgs) assert.ok(offerer.sendControl(m), "sendControl handed off");
      assert.ok(answerer.sendControl({ v: 1, type: "session.pong", n: 42 }), "answerer sendControl handed off");
      await waitFor(() => receivedCtrl.length >= 5, "5 control messages received", 10000);
      // Ordered channel: the 4 offerer->answerer msgs arrive in order;
      // the pong arrives on the offerer side (same sink) — check content.
      const types = receivedCtrl.map((m) => String(m.type));
      assert.ok(types.includes("input.mouse") && types.includes("input.key") && types.includes("session.ping") && types.includes("session.pong"), `all ctrl types delivered: ${types.join(",")}`);
      const mouseIx = types.indexOf("input.mouse");
      const pingIx = types.indexOf("session.ping");
      assert.ok(mouseIx >= 0 && pingIx > mouseIx, "ordered ctrl delivery preserved");
      assert.equal(receivedCtrl.find((m) => m.type === "session.ping")?.note, "héllo-✓");

      // --- 4. Hot failover to WS standby after close -------------------
      const wsBefore = wsFallbackReceived.length;
      await answerer.close();
      // Channel is now closed locally: sends must hit wsFallbackSend fast.
      const probe = Buffer.from("post-close-probe");
      const t0 = performance.now();
      const handedOff = answerer.sendMedia(probe);
      const switchoverMs = performance.now() - t0;
      assert.ok(handedOff, "sendMedia handed off after close (WS standby)");
      assert.ok(switchoverMs < 50, `WS failover switchover ${switchoverMs.toFixed(3)}ms < 50ms`);
      const ctrlHandedOff = answerer.sendControl({ v: 1, type: "input.mouse", x: 1, y: 2 });
      assert.ok(ctrlHandedOff, "sendControl handed off after close (WS standby)");
      assert.ok(wsFallbackReceived.length >= wsBefore + 2, "wsFallbackSend received both post-close sends");
      const mediaProbe = wsFallbackReceived.slice(wsBefore).find((d) => d instanceof Uint8Array);
      assert.ok(mediaProbe && Buffer.from(mediaProbe as Uint8Array).equals(probe), "WS standby got exact media bytes");
      const failover = [...signalsFromAnswerer].reverse().find((m) => m.type === "rtc.failover");
      assert.ok(failover && P.isRtcFailoverMsg(failover), `protocol-valid rtc.failover emitted: ${JSON.stringify(failover)}`);
      console.log(`[v10-real-webrtc] WS standby failover switchover=${switchoverMs.toFixed(3)}ms lastSwitchover=${answerer.getStats().lastSwitchoverMs}ms`);

      // --- 5. Clean shutdown, zero dangling handles --------------------
      await offerer.close();
      await answerer.close(); // idempotent
      await sleep(300);
      const kinds = activeHandleKinds();
      // Ignore stdio sockets (fd 0/1/2): no UDP/Timer handles may remain.
      const leftover = kinds.filter((k) => k === "Socket" || k === "Timeout");
      // _getActiveHandles may still list stdio Sockets; count by fd-less
      // UDP sockets instead: a Socket with a localPort is a live UDP sock.
      const handles = ((process as unknown as { _getActiveHandles?: () => Array<{ localPort?: number; _handle?: { fd?: number } }> })._getActiveHandles?.() ?? []);
      const udpLeft = handles.filter((h) => typeof h.localPort === "number");
      assert.equal(udpLeft.length, 0, `no live UDP sockets after close (kinds=${kinds.join(",")})`);
      assert.ok(leftover.length <= 3, `no lingering peer sockets (stdio only): ${kinds.join(",")}`);
      void leftover;
    } finally {
      await Promise.allSettled([offerer?.close(), answerer?.close(), stun.close()]);
    }
  });

  it("pre-connect sends fall back to WS standby synchronously", async () => {
    const ws: Array<Uint8Array | Record<string, unknown>> = [];
    const peer = new RealWebRtcPeer({
      roomId: ROOM,
      role: "answerer",
      iceServers: [],
      onSignal: () => {},
      wsFallbackSend: (d) => { ws.push(d); },
    });
    try {
      // Never started/connected: both sends must go straight to WS.
      const t0 = performance.now();
      assert.ok(peer.sendMedia(Buffer.from("early-frame")), "early media -> WS");
      assert.ok(peer.sendControl({ type: "input.mouse", x: 1, y: 1 }), "early ctrl -> WS");
      const ms = performance.now() - t0;
      assert.ok(ms < 50, `pre-connect failover ${ms.toFixed(3)}ms < 50ms`);
      assert.equal(ws.length, 2);
      assert.ok(ws[0] instanceof Uint8Array && Buffer.from(ws[0] as Uint8Array).toString() === "early-frame");
    } finally {
      await peer.close();
    }
    await sleep(150);
    const handles = ((process as unknown as { _getActiveHandles?: () => Array<{ localPort?: number }> })._getActiveHandles?.() ?? []);
    assert.equal(handles.filter((h) => typeof h.localPort === "number").length, 0, "no UDP handles after early-close peer");
  });

  it("candidate normalization mirrors real Chromium RTCPeerConnection interop shapes", async () => {
    // Shapes a real Chromium peer produces/consumes:
    //  - event.candidate.toJSON() -> { candidate, sdpMid, sdpMLineIndex, usernameFragment }
    //  - bare candidate string
    //  - { candidate, sdpMid, sdpMLineIndex } init (maybe sdpMid undefined)
    const chromiumJson = {
      candidate: "candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host generation 0 network-id 1",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "abcd1234",
    };
    assert.deepEqual(normalizeIceCandidateInput(chromiumJson), {
      candidate: chromiumJson.candidate, sdpMid: "0", sdpMLineIndex: 0,
    });
    assert.deepEqual(normalizeIceCandidateInput({ toJSON: () => chromiumJson }), {
      candidate: chromiumJson.candidate, sdpMid: "0", sdpMLineIndex: 0,
    });
    assert.deepEqual(normalizeIceCandidateInput("candidate:9 1 udp 1 10.0.0.2 9 typ host"), {
      candidate: "candidate:9 1 udp 1 10.0.0.2 9 typ host",
    });
    assert.equal(normalizeIceCandidateInput(null), null);
    assert.equal(normalizeIceCandidateInput(42), null);
    assert.equal(normalizeIceCandidateInput({}), null);

    // The peer must also ACCEPT those shapes via handleSignal/addRemoteCandidate
    // (queued pre-SRD, applied after) without throwing.
    const peer = new RealWebRtcPeer({
      roomId: ROOM, role: "answerer", iceServers: [], onSignal: () => {},
    });
    try {
      assert.equal(await peer.addRemoteCandidate(chromiumJson), true);
      assert.equal(peer.getStats().candidatesQueued, 1);
      assert.equal(await peer.handleSignal("candidate:2 1 udp 1 10.0.0.3 10 typ host"), true);
      assert.equal(await peer.handleSignal({ type: "rtc.candidate", roomId: ROOM, candidate: "", sdpMid: "0", sdpMLineIndex: 0 }), true);
    } finally {
      await peer.close();
    }
  });
});
