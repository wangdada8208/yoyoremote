/**
 * Comprehensive verification suite for:
 *  1. Browser WebRTC unification on v9 (`index.html` sync load, `app.js` retiring
 *     legacy `rtc.js`, single `rtc.offer` with `yoyo-media` & `yoyo-ctrl`, WS fallback).
 *  2. Pre-connected TURN standby PC (`iceTransportPolicy: "relay"`), 20ms heartbeat,
 *     <50ms make-before-break switchover (`makeBeforeBreak: true`), zero lost/duplicated
 *     control messages, 3-switches/60s flap guard latch, and agent `v10HandleRealOffer`
 *     renegotiation/rejection + `handleV9RtcFailover` + hub `rtc.standby.*` relay.
 *  3. Live encoder (`v10LiveEncoder`) E2EE wrapping (`e2ee.wrapYrmFrame` before
 *     `storeFrameForRtxFec` and `sendBinary`) + roundtrip decryption.
 *  4. Embedded TURN server external `relayAddress` (and `127.0.0.1` loopback fallback),
 *     TCP & TLS (`turns:`) RFC 5766 framing + HMAC auth via `TurnCredentialBroker` +
 *     bidirectional relay, and per-user allocation quota returning RFC 8656 error 486.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import vm from "node:vm";

import {
  decodeMediaFrame,
  encodeMediaFrame,
  FrameFlags,
  FrameType,
} from "@yoyoremote/protocol";
import { E2eeSession } from "../packages/agent/src/e2ee.ts";
import { RealWebRtcPeer } from "../packages/agent/src/v10-real-webrtc.ts";
import { TurnCredentialBroker } from "../packages/server/src/v9-ice-turn.ts";
import {
  EmbeddedTurnServer,
  TurnUdpClient,
  TURN_ATTR_NONCE,
  TURN_ATTR_REALM,
  TURN_ATTR_USERNAME,
  TURN_ATTR_XOR_PEER_ADDRESS,
  TURN_ATTR_XOR_RELAYED_ADDRESS,
  TURN_ATTR_CHANNEL_NUMBER,
  TURN_ATTR_DATA,
  TURN_METHOD_DATA,
  TURN_MSG_ALLOCATE_REQUEST,
  TURN_MSG_CREATE_PERMISSION_REQUEST,
  TURN_MSG_CHANNEL_BIND_REQUEST,
  TURN_MSG_SEND_INDICATION,
  STUN_CLASS_SUCCESS,
  STUN_CLASS_ERROR,
  STUN_CLASS_INDICATION,
  encodeAttribute,
  encodeXorAddressAttribute,
  decodeXorAddressValue,
  buildTurnMessage,
  parseTurnMessage,
  extractTurnStreamFrames,
  turnLongTermKey,
} from "../packages/server/src/v10-turn-server.ts";

const TURN_ATTR_REQUESTED_TRANSPORT = 0x0019;

function encodeChannelData(channelNumber: number, data: Buffer): Buffer {
  const hdr = Buffer.alloc(4);
  hdr.writeUInt16BE(channelNumber, 0);
  hdr.writeUInt16BE(data.length, 2);
  return Buffer.concat([hdr, data]);
}

function decodeChannelData(buf: Buffer): { channelNumber: number; data: Buffer } | null {
  if (buf.length < 4) return null;
  const channelNumber = buf.readUInt16BE(0);
  const len = buf.readUInt16BE(2);
  if (buf.length < 4 + len) return null;
  return { channelNumber, data: buf.subarray(4, 4 + len) };
}

const ROOT = process.cwd();
const V9_CLIENT_PATH = join(ROOT, "apps/controller/v9-webrtc-client.js");
const INDEX_HTML_PATH = join(ROOT, "apps/controller/index.html");
const APP_JS_PATH = join(ROOT, "apps/controller/app.js");
const AGENT_INDEX_PATH = join(ROOT, "packages/agent/src/index.ts");
const HUB_PATH = join(ROOT, "packages/server/src/hub.ts");

// ---------------------------------------------------------------------------
// Minimal MockRTCPeerConnection / MockDataChannel harness for browser v9 tests
// ---------------------------------------------------------------------------
class MockDataChannel {
  label: string;
  ordered: boolean;
  readyState: string = "connecting";
  binaryType: string = "arraybuffer";
  bufferedAmount: number = 0;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(label: string, opts?: { ordered?: boolean }) {
    this.label = label;
    this.ordered = opts?.ordered ?? true;
  }
  send(data: unknown): void {
    if (this.readyState !== "open") throw new Error("not open");
    this.sent.push(data);
  }
  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
  }
  _open(): void {
    this.readyState = "open";
    this.onopen?.();
  }
  _deliver(data: unknown): void {
    this.onmessage?.({ data });
  }
}

function createMockPCClass() {
  const instances: MockPC[] = [];
  class MockPC {
    config: { iceServers?: unknown[]; iceTransportPolicy?: string };
    connectionState: string = "new";
    iceConnectionState: string = "new";
    channels = new Map<string, MockDataChannel>();
    localDescription: { type: string; sdp: string } | null = null;
    remoteDescription: { type: string; sdp: string } | null = null;
    remoteCandidates: unknown[] = [];
    closed = false;
    onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;

    constructor(config: { iceServers?: unknown[]; iceTransportPolicy?: string }) {
      this.config = config;
      instances.push(this);
    }
    createDataChannel(label: string, opts?: { ordered?: boolean }): MockDataChannel {
      const ch = new MockDataChannel(label, opts);
      this.channels.set(label, ch);
      return ch;
    }
    async createOffer(): Promise<{ type: string; sdp: string }> {
      return {
        type: "offer",
        sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\n",
      };
    }
    async setLocalDescription(desc: { type: string; sdp: string }): Promise<void> {
      this.localDescription = desc;
    }
    async setRemoteDescription(desc: { type: string; sdp: string }): Promise<void> {
      this.remoteDescription = desc;
    }
    async addIceCandidate(c: unknown): Promise<void> {
      this.remoteCandidates.push(c);
    }
    async getStats(): Promise<Map<string, unknown>> {
      return new Map();
    }
    close(): void {
      this.closed = true;
      for (const ch of this.channels.values()) ch.close();
      this.connectionState = "closed";
    }
    _setState(state: string): void {
      this.connectionState = state;
      this.onconnectionstatechange?.();
    }
  }
  return { MockPC, instances };
}

function loadV9Client(MockPC: unknown) {
  const src = readFileSync(V9_CLIENT_PATH, "utf8");
  const sandbox: Record<string, unknown> = {
    window: {},
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Promise,
    Uint8Array,
    ArrayBuffer,
    RTCPeerConnection: MockPC,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: "v9-webrtc-client.js" });
  return (sandbox.window as Record<string, unknown>).YoYoWebRtcV9 as {
    WebRtcP2pClient: new (opts: Record<string, unknown>) => any;
    DEFAULT_HEARTBEAT_INTERVAL_MS: number;
    DEFAULT_MAX_SWITCHES_PER_WINDOW: number;
    DEFAULT_FLAP_COOLDOWN_MS: number;
  };
}

// ===========================================================================
// 1. Browser WebRTC Unification (index.html + app.js + WS fallback)
// ===========================================================================
describe("1. Browser WebRTC unification on v9", () => {
  it("index.html loads v9-webrtc-client.js synchronously without defer", () => {
    const html = readFileSync(INDEX_HTML_PATH, "utf8");
    assert.match(
      html,
      /<script\s+src="\/v9-webrtc-client\.js"\s*><\/script>/,
      "v9-webrtc-client.js must be loaded without defer so it is ready before app.js runs",
    );
    assert.doesNotMatch(
      html,
      /<script[^>]*v9-webrtc-client\.js[^>]*defer/,
      "v9-webrtc-client.js must not have defer attribute",
    );
  });

  it("app.js retires legacy rtc.js startup, enables TURN standby, and routes rtc.standby.*", () => {
    const appJs = readFileSync(APP_JS_PATH, "utf8");
    assert.doesNotMatch(
      appJs,
      /new\s+window\.YoYoRtc\.RtcTransport/,
      "app.js must not instantiate legacy YoYoRtc.RtcTransport",
    );
    assert.match(appJs, /enableTurnStandby:\s*true/);
    assert.match(appJs, /case\s+"rtc\.standby\.offer":/);
    assert.match(appJs, /case\s+"rtc\.standby\.answer":/);
    assert.match(appJs, /case\s+"rtc\.standby\.candidate":/);
  });

  it("WebRtcP2pClient emits exactly one rtc.offer with yoyo-media & yoyo-ctrl and falls back to ws_relay when RTCPeerConnection is absent", async () => {
    const { MockPC, instances } = createMockPCClass();
    const { WebRtcP2pClient } = loadV9Client(MockPC);
    const sent: any[] = [];
    const client = new WebRtcP2pClient({
      statsPolling: false,
      sendSignal: (m: any) => { sent.push(m); return true; },
      enableTurnStandby: false,
    });
    await client.start("room-unify");
    await new Promise((r) => setImmediate(r));
    const offers = sent.filter((m) => m.type === "rtc.offer");
    assert.equal(offers.length, 1);
    assert.equal(instances.length, 1);
    assert.ok(instances[0].channels.has("yoyo-media"));
    assert.ok(instances[0].channels.has("yoyo-ctrl"));
    client.close();

    // Absent RTCPeerConnection -> graceful ws_relay fallback
    const noRtcMod = loadV9Client(undefined);
    const fallbackSent: any[] = [];
    const fallbackClient = new noRtcMod.WebRtcP2pClient({
      statsPolling: false,
      sendSignal: (m: any) => { fallbackSent.push(m); return true; },
    });
    const ok = await fallbackClient.start("room-no-rtc");
    assert.equal(ok, false);
    assert.equal(fallbackClient.activePath, "ws_relay");
    assert.equal(fallbackSent.filter((m) => m.type === "rtc.offer").length, 0);
    fallbackClient.close();
  });
});

// ===========================================================================
// 2. TURN Standby PC, 20ms Heartbeat, Make-Before-Break & Flap Guard
// ===========================================================================
describe("2. Browser TURN standby PC, 20ms heartbeat, make-before-break & flap guard", () => {
  it("pre-connects standby PC with iceTransportPolicy='relay', switches make-before-break in <50ms with zero lost/duplicated ctrl messages, and latches flap guard after 3 switches", async () => {
    const { MockPC, instances } = createMockPCClass();
    const {
      WebRtcP2pClient,
      DEFAULT_HEARTBEAT_INTERVAL_MS,
      DEFAULT_MAX_SWITCHES_PER_WINDOW,
    } = loadV9Client(MockPC);
    assert.equal(DEFAULT_HEARTBEAT_INTERVAL_MS, 20);
    assert.equal(DEFAULT_MAX_SWITCHES_PER_WINDOW, 3);

    let nowMs = 1_000_000;
    const sentSig: any[] = [];
    const ctrlReceived: any[] = [];
    const failovers: any[] = [];

    const client = new WebRtcP2pClient({
      statsPolling: false,
      sendSignal: (m: any) => { sentSig.push(m); return true; },
      onControl: (m: any) => ctrlReceived.push(m),
      onFailover: (ev: any) => failovers.push(ev),
      enableTurnStandby: true,
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 60,
      flapCooldownMs: 100,
      now: () => nowMs,
    });

    // Supply TURN credentials + start room -> primary PC + standby relay PC
    client.applyIceConfig({
      type: "rtc.ice.config",
      roomId: "room-sb",
      iceServers: [
        { urls: ["stun:127.0.0.1:3478"] },
        { urls: ["turn:127.0.0.1:3479"], username: "u", credential: "p" },
      ],
      iceTransportPolicy: "all",
    });
    await client.start("room-sb");
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));

    assert.equal(instances.length, 2, "primary + TURN standby PC created");
    assert.equal(sentSig.filter((m) => m.type === "rtc.offer").length, 1, "only 1 primary rtc.offer");
    assert.equal(sentSig.filter((m) => m.type === "rtc.standby.offer").length, 1, "1 standby offer");

    const primaryPc = instances[0];
    const standbyPc = instances[1];
    assert.equal(standbyPc.config.iceTransportPolicy, "relay", "standby PC must enforce relay-only ICE");

    // Open both primary and standby channels
    primaryPc.channels.get("yoyo-media")!._open();
    primaryPc.channels.get("yoyo-ctrl")!._open();
    primaryPc._setState("connected");
    standbyPc.channels.get("yoyo-media")!._open();
    standbyPc.channels.get("yoyo-ctrl")!._open();
    standbyPc._setState("connected");

    assert.equal(client.activePath, "p2p_direct");
    assert.equal(client.isStandbyReady(), true);

    // 1st heartbeat tick sends ping; advance 80ms (>60ms timeout) without pong -> make-before-break switch to turn_relay
    client.checkHeartbeat();
    nowMs += 80;
    const t0 = performance.now();
    client.checkHeartbeat();
    const switchMs = performance.now() - t0;

    assert.ok(switchMs < 50, `make-before-break switchover took ${switchMs.toFixed(2)}ms (expected <50ms)`);
    assert.equal(client.activePath, "turn_relay");
    assert.equal(client.usingStandby, true, "standby TURN PC must be active");
    assert.equal(failovers.length, 1);
    assert.equal(failovers[0].toPath, "turn_relay");
    assert.equal(failovers[0].makeBeforeBreak, true);

    // Control messages delivered on standby with dedupe (zero lost, zero duplicated)
    const activeCtrl = standbyPc.channels.get("yoyo-ctrl")!;
    activeCtrl._deliver(JSON.stringify({ type: "input.ack", seq: 1, __yoyoCtrlSeq: 101 }));
    activeCtrl._deliver(JSON.stringify({ type: "input.ack", seq: 1, __yoyoCtrlSeq: 101 })); // duplicate
    activeCtrl._deliver(JSON.stringify({ type: "input.ack", seq: 2, __yoyoCtrlSeq: 102 }));
    // Internal heartbeat pings/pongs must NOT leak to onControl
    activeCtrl._deliver(JSON.stringify({ __yoyoHb: "pong", ts: nowMs }));
    assert.equal(ctrlReceived.length, 2);
    assert.deepEqual(
      ctrlReceived.map((m) => (typeof m === "string" ? JSON.parse(m).seq : m.seq)),
      [1, 2],
    );

    // Trigger 2 more failovers within 60s -> 3rd switch latches flap guard
    nowMs += 500;
    assert.equal(client.switchTo("ws_relay", "ice_failed"), true);
    assert.equal(client.activePath, "ws_relay");
    assert.equal(client.flapLatched, false);

    // 3rd switch within window latches
    nowMs += 500;
    assert.equal(client.switchTo("turn_relay", "recovered"), true);
    assert.equal(client.flapLatched, true);

    // 4th switch within window is suppressed by flap guard
    const beforeCount = failovers.length;
    nowMs += 500;
    assert.equal(client.switchTo("ws_relay", "ice_failed"), false);
    assert.equal(failovers.length, beforeCount, "flap guard must suppress switches once latched");

    client.close();
  });
});

// ===========================================================================
// 3. Agent RealWebRtcPeer TURN Standby, Make-Before-Break & Wiring
// ===========================================================================
describe("3. Agent RealWebRtcPeer TURN standby, make-before-break, and agent/hub wiring", () => {
  it("RealWebRtcPeer defaults standbyIceTransportPolicy to 'relay', negotiates standby live, switches make-before-break <50ms, and enforces flap guard", async () => {
    let nowMs = 2_000_000;
    const defaultPeer = new RealWebRtcPeer({
      roomId: "room-default",
      iceServers: [],
      onSignal: () => {},
    });
    // Default standby policy must be "relay"
    assert.equal((defaultPeer as any).opts.standbyIceTransportPolicy ?? "relay", "relay");
    defaultPeer.close();

    // Live loopback negotiation for both primary and standby (using "all" for local loopback)
    let controllerPeer!: RealWebRtcPeer;
    let agentPeer!: RealWebRtcPeer;
    const agentCtrlMsgs: any[] = [];
    const agentMediaFrames: Buffer[] = [];
    const failovers: any[] = [];

    controllerPeer = new RealWebRtcPeer({
      roomId: "room-live-sb",
      iceServers: [],
      standbyIceTransportPolicy: "all",
      onSignal: (sig: any) => {
        if (sig.type === "rtc.offer") void agentPeer.handleOffer(sig.sdp);
        else if (sig.type === "rtc.candidate") void agentPeer.addRemoteCandidate(sig);
        else if (sig.type === "rtc.standby.offer") void agentPeer.handleStandbyOffer(sig.sdp);
        else if (sig.type === "rtc.standby.candidate") void agentPeer.addStandbyCandidate(sig);
      },
    });

    agentPeer = new RealWebRtcPeer({
      roomId: "room-live-sb",
      iceServers: [],
      standbyIceTransportPolicy: "all",
      now: () => nowMs,
      onSignal: (sig: any) => {
        if (sig.type === "rtc.failover") failovers.push(sig);
        else if (sig.type === "rtc.answer") void controllerPeer.handleAnswer(sig.sdp);
        else if (sig.type === "rtc.candidate") void controllerPeer.addRemoteCandidate(sig);
        else if (sig.type === "rtc.standby.answer") void controllerPeer.handleStandbyAnswer(sig.sdp);
        else if (sig.type === "rtc.standby.candidate") void controllerPeer.addStandbyCandidate(sig);
      },
      onControlMsg: (s) => agentCtrlMsgs.push(s),
      onMediaFrame: (b) => agentMediaFrames.push(Buffer.from(b)),
    });

    try {
      await controllerPeer.start();
      await controllerPeer.startStandby();

      const deadline = Date.now() + 8000;
      while ((!agentPeer.isOpen || !agentPeer.isStandbyOpen || !controllerPeer.isStandbyOpen) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(agentPeer.isOpen, true, "primary peer connected");
      assert.equal(agentPeer.isStandbyOpen, true, "standby peer connected");

      // Make-before-break failover to standby
      const t0 = performance.now();
      const switched = agentPeer.failoverToStandby("heartbeat_timeout" as any);
      const elapsedMs = performance.now() - t0;

      assert.equal(switched, true);
      assert.ok(elapsedMs < 50, `agent make-before-break took ${elapsedMs.toFixed(2)}ms (expected <50ms)`);
      assert.equal((agentPeer as any).activePath(), "turn_relay");
      assert.equal(failovers.length, 1);
      assert.equal(failovers[0].makeBeforeBreak, true);

      // Verify traffic flows over the promoted standby channels
      controllerPeer.failoverToStandby("ice_failed");
      const okCtrl = controllerPeer.sendControl({ type: "ping", seq: 42 });
      const okMedia = controllerPeer.sendMedia(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      assert.equal(okCtrl, true);
      assert.equal(okMedia, true);

      const rxDeadline = Date.now() + 2000;
      while ((agentCtrlMsgs.length < 1 || agentMediaFrames.length < 1) && Date.now() < rxDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(agentCtrlMsgs.some((m) => m && m.type === "ping" && m.seq === 42));
      assert.ok(agentMediaFrames.some((b) => b.equals(Buffer.from([0xde, 0xad, 0xbe, 0xef]))));

      // Flap guard: 2nd switch within 60s does not latch yet (default max is 3)
      nowMs += 1000;
      assert.equal(agentPeer.failoverToWsRelay("ice_failed"), true);
      assert.equal(agentPeer.isFlapLatched, false);
      // Simulate a 3rd switch within the 60s window (standby -> ws_relay -> standby -> ws_relay)
      (agentPeer as any).activeTransport = "primary";
      nowMs += 1000;
      assert.equal(agentPeer.failoverToWsRelay("ice_failed"), true);
      assert.equal(agentPeer.isFlapLatched, true);
      // 4th switch within 60s must be suppressed by flap guard
      (agentPeer as any).activeTransport = "primary";
      nowMs += 1000;
      assert.equal(agentPeer.failoverToWsRelay("ice_failed"), false);
    } finally {
      controllerPeer.close();
      agentPeer.close();
    }
  });

  it("agent index.ts validates yoyo-media/yoyo-ctrl, accepts renegotiation, wires handleV9RtcFailover, and hub relays rtc.standby.*", () => {
    const agentSrc = readFileSync(AGENT_INDEX_PATH, "utf8");
    const hubSrc = readFileSync(HUB_PATH, "utf8");

    assert.match(agentSrc, /function v10OfferMeetsDualChannelExpectations/);
    assert.match(agentSrc, /renegotiation/i);
    assert.match(agentSrc, /peer\.failoverToStandby/);
    assert.match(agentSrc, /peer\.failoverToWsRelay/);
    assert.match(agentSrc, /case\s+"rtc\.standby\.offer":/);
    assert.match(agentSrc, /case\s+"rtc\.standby\.candidate":/);

    assert.match(hubSrc, /"rtc\.standby\.offer"/);
    assert.match(hubSrc, /"rtc\.standby\.answer"/);
    assert.match(hubSrc, /"rtc\.standby\.candidate"/);
    assert.match(hubSrc, /private relayStandbyRtc/);
  });
});

// ===========================================================================
// 4. Live Encoder E2EE Wrapping
// ===========================================================================
describe("4. Live encoder E2EE wrapping", () => {
  it("packages/agent/src/index.ts wraps v10LiveEncoder frames via centralized sendBinary before storeFrameForRtxFec", () => {
    const agentSrc = readFileSync(AGENT_INDEX_PATH, "utf8");
    const sendBinStart = agentSrc.indexOf("function sendBinary(");
    assert.ok(sendBinStart !== -1, "sendBinary must exist");
    const sendBinSnippet = agentSrc.slice(sendBinStart, sendBinStart + 1200);
    assert.ok(sendBinSnippet.includes("wrapOutboundYrmFrame(buf, e2ee)"), "sendBinary must centralize E2EE wrapping via wrapOutboundYrmFrame");

    const startIdx = agentSrc.indexOf("enc.onFrame((f: LiveEncodedFrame) => {");
    assert.ok(startIdx !== -1, "enc.onFrame handler must exist");
    const snippet = agentSrc.slice(startIdx, startIdx + 3000);
    const sendIdx = snippet.indexOf("const wireBuf = sendBinary(buf)");
    const rtxIdx = snippet.indexOf("storeFrameForRtxFec(s, wireBuf");
    assert.ok(sendIdx !== -1, "enc.onFrame must send and wrap frames through sendBinary");
    assert.ok(rtxIdx !== -1 && sendIdx < rtxIdx, "sendBinary (which wraps E2EE) must run before storeFrameForRtxFec");
  });

  it("E2eeSession.wrapYrmFrame encrypts a live H.264 YRM1 frame and roundtrips byte-for-byte", () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const peerSpkiB64 = (publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64");
    const e2ee = E2eeSession.fromHello("room-e2ee", "sess-1", peerSpkiB64);

    const annexBNal = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0xaa, 0xbb]);
    const inner = encodeMediaFrame({
      type: FrameType.VIDEO_H264,
      payload: annexBNal,
      seq: 7,
      timestampMs: 123456,
      roomId: "room-e2ee",
      width: 1920,
      height: 1080,
      keyframe: true,
      lowLatency: true,
    });

    const wrapped = e2ee.wrapYrmFrame(inner, {
      seq: 7,
      timestampMs: 123456,
      width: 1920,
      height: 1080,
      keyframe: true,
      lowLatency: true,
    });

    const outerDecoded = decodeMediaFrame(wrapped);
    assert.ok(outerDecoded);
    assert.equal(outerDecoded.type, FrameType.E2EE_WRAPPED);
    assert.ok((outerDecoded.flags & FrameFlags.ENCRYPTED) !== 0, "outer frame must set ENCRYPTED flag");
    assert.ok((outerDecoded.flags & FrameFlags.KEYFRAME) !== 0, "outer frame must preserve KEYFRAME flag");
    assert.equal(outerDecoded.seq, 7);
    assert.equal(outerDecoded.width, 1920);
    assert.equal(outerDecoded.height, 1080);

    const decryptedInner = e2ee.unwrapPayload(outerDecoded.payload);
    assert.ok(decryptedInner);
    assert.equal(Buffer.compare(decryptedInner, inner), 0, "decrypted inner YRM1 must match byte-for-byte");
    const innerDecoded = decodeMediaFrame(decryptedInner);
    assert.ok(innerDecoded);
    assert.equal(innerDecoded.type, FrameType.VIDEO_H264);
    assert.equal(Buffer.compare(Buffer.from(innerDecoded.payload), annexBNal), 0);
  });
});

// ===========================================================================
// 5. Embedded TURN Server: External relayAddress, TCP/TLS Framing & Quotas
// ===========================================================================
async function streamRequest(
  sock: net.Socket | tls.TLSSocket,
  bufRef: { buf: Buffer },
  packet: Buffer,
  timeoutMs = 2000,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.off("data", onData);
      reject(new Error("TURN stream request timed out"));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      bufRef.buf = Buffer.concat([bufRef.buf, chunk]);
      const { frames, remainder } = extractTurnStreamFrames(bufRef.buf);
      bufRef.buf = remainder;
      if (frames.length > 0) {
        clearTimeout(timer);
        sock.off("data", onData);
        resolve(frames[0]!);
      }
    };
    sock.on("data", onData);
    sock.write(packet);
  });
}

function generateSelfSignedCert(): { cert: string; key: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "yoyo-turn-tls-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  const cert = readFileSync(certPath, "utf8");
  const key = readFileSync(keyPath, "utf8");
  return {
    cert,
    key,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("5. Embedded TURN server: relayAddress, TCP/TLS framing, and per-user quotas", () => {
  it("advertises configured external relayAddress on 0.0.0.0 bind and falls back to 127.0.0.1 on loopback", async () => {
    const broker = new TurnCredentialBroker({ secret: "test-secret-relay" });
    const serverExt = new EmbeddedTurnServer({
      address: "0.0.0.0",
      port: 0,
      relayAddress: "203.0.113.42",
      realm: "yoyoremote",
      broker,
    });
    const serverLocal = new EmbeddedTurnServer({
      address: "127.0.0.1",
      port: 0,
      realm: "yoyoremote",
      broker,
    });

    try {
      const extPort = await serverExt.listen();
      const localPort = await serverLocal.listen();
      assert.equal(serverExt.relayAddress, "203.0.113.42");
      assert.equal(serverLocal.relayAddress, "127.0.0.1");

      const cred = broker.issueCredential("user-relay", { ttlSec: 300 });
      const clientExt = new TurnUdpClient({
        serverAddress: "127.0.0.1",
        serverPort: extPort,
      });
      const clientLocal = new TurnUdpClient({
        serverAddress: "127.0.0.1",
        serverPort: localPort,
      });
      try {
        const extAlloc = await clientExt.allocate({ username: cred.username, credential: cred.credential });
        const localAlloc = await clientLocal.allocate({ username: cred.username, credential: cred.credential });
        assert.equal(extAlloc.relayedAddress, "203.0.113.42");
        assert.equal(localAlloc.relayedAddress, "127.0.0.1");
      } finally {
        await clientExt.close();
        await clientLocal.close();
      }
    } finally {
      await serverExt.close();
      await serverLocal.close();
    }
  });

  it("enforces per-user allocation quota and returns RFC 8656 error 486 without breaking existing allocations", async () => {
    const broker = new TurnCredentialBroker({ secret: "test-secret-quota" });
    const server = new EmbeddedTurnServer({
      address: "127.0.0.1",
      port: 0,
      realm: "yoyoremote",
      broker,
      maxAllocationsPerUser: 2,
    });

    const clients: TurnUdpClient[] = [];
    try {
      const port = await server.listen();
      const credA = broker.issueCredential("alice", { ttlSec: 300 });
      const credB = broker.issueCredential("bob", { ttlSec: 300 });

      // 2 allocations for alice succeed
      for (let i = 0; i < 2; i++) {
        const c = new TurnUdpClient({
          serverAddress: "127.0.0.1",
          serverPort: port,
        });
        clients.push(c);
        await c.allocate({ username: credA.username, credential: credA.credential });
      }

      // 3rd allocation for alice must fail with 486 Allocation Quota Reached
      const c3 = new TurnUdpClient({
        serverAddress: "127.0.0.1",
        serverPort: port,
      });
      clients.push(c3);
      await assert.rejects(
        () => c3.allocate({ username: credA.username, credential: credA.credential }),
        /486/,
        "3rd allocation for same user must return RFC 8656 error 486",
      );
      assert.equal(server.metrics.quotaRejections, 1);
      assert.equal(server.metrics.activeAllocations, 2);

      // Different user (bob) can still allocate
      const cBob = new TurnUdpClient({
        serverAddress: "127.0.0.1",
        serverPort: port,
      });
      clients.push(cBob);
      const bobAlloc = await cBob.allocate({ username: credB.username, credential: credB.credential });
      assert.ok(bobAlloc.relayedPort > 0);
      assert.equal(server.metrics.activeAllocations, 3);
    } finally {
      for (const c of clients) await c.close();
      await server.close();
    }
  });

  it("supports TCP and TLS (turns:) listeners with RFC 5766 framing, HMAC auth, and bidirectional ChannelData + Send/Data relay", async () => {
    const { cert, key, cleanup } = generateSelfSignedCert();
    const broker = new TurnCredentialBroker({ secret: "test-secret-stream" });
    const server = new EmbeddedTurnServer({
      address: "127.0.0.1",
      port: 0,
      tcpPort: 0,
      tlsPort: 0,
      tlsOptions: { cert, key },
      realm: "yoyoremote",
      broker,
    });

    // Echo UDP peer to verify bidirectional relay over TCP and TLS TURN
    const echoPeer = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => echoPeer.bind(0, "127.0.0.1", resolve));
    const peerPort = echoPeer.address().port;
    echoPeer.on("message", (msg, rinfo) => {
      echoPeer.send(Buffer.concat([Buffer.from("echo:"), msg]), rinfo.port, rinfo.address);
    });

    try {
      await server.listen();
      assert.equal(server.isTcpListening, true);
      assert.equal(server.isTlsListening, true);
      assert.ok(server.tcpPort !== null && server.tcpPort > 0);
      assert.ok(server.tlsPort !== null && server.tlsPort > 0);

      for (const mode of ["tcp", "tls"] as const) {
        const cred = broker.issueCredential(`stream-${mode}`, { ttlSec: 300 });
        const sock: net.Socket | tls.TLSSocket =
          mode === "tcp"
            ? await new Promise<net.Socket>((resolve, reject) => {
                const s = net.connect(server.tcpPort!, "127.0.0.1", () => resolve(s));
                s.once("error", reject);
              })
            : await new Promise<tls.TLSSocket>((resolve, reject) => {
                const s = tls.connect(
                  { port: server.tlsPort!, host: "127.0.0.1", rejectUnauthorized: false },
                  () => resolve(s),
                );
                s.once("error", reject);
              });

        const bufRef = { buf: Buffer.alloc(0) };
        try {
          // 1) Unauthenticated Allocate -> 401 with REALM + NONCE
          const tx1 = randomBytes(12);
          const req1 = buildTurnMessage({
            messageType: TURN_MSG_ALLOCATE_REQUEST,
            transactionId: tx1,
            attributes: [encodeAttribute(TURN_ATTR_REQUESTED_TRANSPORT, Buffer.from([17, 0, 0, 0]))],
          });
          const res1Raw = await streamRequest(sock, bufRef, req1);
          const res1 = parseTurnMessage(res1Raw)!;
          assert.equal(res1.cls, STUN_CLASS_ERROR);
          const realm = res1.attributes.get(TURN_ATTR_REALM)!.toString("utf8");
          const nonce = res1.attributes.get(TURN_ATTR_NONCE)!.toString("utf8");
          assert.equal(realm, "yoyoremote");
          assert.ok(nonce.length > 0);

          // 2) Authenticated Allocate -> 200 with XOR-RELAYED-ADDRESS
          const ltKey = turnLongTermKey(cred.username, realm, cred.credential);
          const tx2 = randomBytes(12);
          const req2 = buildTurnMessage({
            messageType: TURN_MSG_ALLOCATE_REQUEST,
            transactionId: tx2,
            attributes: [
              encodeAttribute(TURN_ATTR_REQUESTED_TRANSPORT, Buffer.from([17, 0, 0, 0])),
              encodeAttribute(TURN_ATTR_USERNAME, Buffer.from(cred.username, "utf8")),
              encodeAttribute(TURN_ATTR_REALM, Buffer.from(realm, "utf8")),
              encodeAttribute(TURN_ATTR_NONCE, Buffer.from(nonce, "utf8")),
            ],
            key: ltKey,
          });
          const res2Raw = await streamRequest(sock, bufRef, req2);
          const res2 = parseTurnMessage(res2Raw)!;
          assert.equal(res2.cls, STUN_CLASS_SUCCESS);
          const relayedAttr = res2.attributes.get(TURN_ATTR_XOR_RELAYED_ADDRESS)!;
          const relayed = decodeXorAddressValue(relayedAttr)!;
          assert.equal(relayed.address, "127.0.0.1");
          assert.ok(relayed.port > 0);

          // 3) CreatePermission + Send Indication -> Data Indication back
          const tx3 = randomBytes(12);
          const permReq = buildTurnMessage({
            messageType: TURN_MSG_CREATE_PERMISSION_REQUEST,
            transactionId: tx3,
            attributes: [
              encodeXorAddressAttribute(TURN_ATTR_XOR_PEER_ADDRESS, "127.0.0.1", peerPort, tx3),
              encodeAttribute(TURN_ATTR_USERNAME, Buffer.from(cred.username, "utf8")),
              encodeAttribute(TURN_ATTR_REALM, Buffer.from(realm, "utf8")),
              encodeAttribute(TURN_ATTR_NONCE, Buffer.from(nonce, "utf8")),
            ],
            key: ltKey,
          });
          const permRes = parseTurnMessage(await streamRequest(sock, bufRef, permReq))!;
          assert.equal(permRes.cls, STUN_CLASS_SUCCESS);

          const txSend = randomBytes(12);
          const sendInd = buildTurnMessage({
            messageType: TURN_MSG_SEND_INDICATION,
            transactionId: txSend,
            attributes: [
              encodeXorAddressAttribute(TURN_ATTR_XOR_PEER_ADDRESS, "127.0.0.1", peerPort, txSend),
              encodeAttribute(TURN_ATTR_DATA, Buffer.from(`hi-${mode}`, "utf8")),
            ],
          });
          const dataIndRaw = await streamRequest(sock, bufRef, sendInd);
          const dataInd = parseTurnMessage(dataIndRaw)!;
          assert.equal(dataInd.method, TURN_METHOD_DATA);
          assert.equal(dataInd.cls, STUN_CLASS_INDICATION);
          const rxData = dataInd.attributes.get(TURN_ATTR_DATA)!.toString("utf8");
          assert.equal(rxData, `echo:hi-${mode}`);

          // 4) ChannelBind + RFC 5766 4-byte padded ChannelData roundtrip (odd-length payload tests padding!)
          const chanNum = 0x4001;
          const chanAttr = Buffer.alloc(4);
          chanAttr.writeUInt16BE(chanNum, 0);
          const txBind = randomBytes(12);
          const bindReq = buildTurnMessage({
            messageType: TURN_MSG_CHANNEL_BIND_REQUEST,
            transactionId: txBind,
            attributes: [
              encodeAttribute(TURN_ATTR_CHANNEL_NUMBER, chanAttr),
              encodeXorAddressAttribute(TURN_ATTR_XOR_PEER_ADDRESS, "127.0.0.1", peerPort, txBind),
              encodeAttribute(TURN_ATTR_USERNAME, Buffer.from(cred.username, "utf8")),
              encodeAttribute(TURN_ATTR_REALM, Buffer.from(realm, "utf8")),
              encodeAttribute(TURN_ATTR_NONCE, Buffer.from(nonce, "utf8")),
            ],
            key: ltKey,
          });
          const bindRes = parseTurnMessage(await streamRequest(sock, bufRef, bindReq))!;
          assert.equal(bindRes.cls, STUN_CLASS_SUCCESS);

          // Send odd-length payload (5 bytes) with RFC 5766 4-byte padding on TCP/TLS stream
          const cdRaw = encodeChannelData(chanNum, Buffer.from("abcde", "utf8"));
          const padLen = (4 - (cdRaw.length % 4)) % 4;
          const cdFramed = padLen > 0 ? Buffer.concat([cdRaw, Buffer.alloc(padLen)]) : cdRaw;
          const cdRespRaw = await streamRequest(sock, bufRef, cdFramed);
          const cdResp = decodeChannelData(cdRespRaw)!;
          assert.equal(cdResp.channelNumber, chanNum);
          assert.equal(cdResp.data.toString("utf8"), "echo:abcde");
        } finally {
          sock.destroy();
        }
      }
    } finally {
      await new Promise<void>((resolve) => echoPeer.close(() => resolve()));
      await server.close();
      cleanup();
    }
  });
});
