/**
 * v9 WebRTC P2P client tests (apps/controller/v9-webrtc-client.js).
 *
 * Loads the zero-build UMD script in a Node vm context (classic <script>
 * semantics: no imports/exports syntax in the source) with a realistic
 * mock RTCPeerConnection / RTCDataChannel, and proves:
 *  - dual DataChannels: yoyo-media {ordered:false,maxRetransmits:0} vs
 *    yoyo-ctrl {ordered:true}
 *  - server rtc.ice.config / rtc.turn.credentials applied to the PC config
 *  - early ICE candidates buffered until remoteDescription is set
 *  - getStats() extraction + active-path classification
 *    (host/host -> p2p_direct, srflx -> p2p_stun, relay -> turn_relay)
 *  - <50ms make-before-break failover P2P <-> WS relay with flap-guard
 *    cooldown, loss-spike trigger, and queued control flush (never dropped)
 *  - graceful WS-only fallback when RTCPeerConnection is unavailable
 *
 * Run: TMPDIR=/tmp node --test test/v9-webrtc-client.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "apps", "controller", "v9-webrtc-client.js"), "utf8");

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

class MockDataChannel {
  label: string;
  opts: any;
  readyState = "connecting";
  binaryType = "";
  sent: any[] = [];
  onopen: any = null;
  onclose: any = null;
  onmessage: any = null;
  constructor(label: string, opts: any = {}) {
    this.label = label;
    this.opts = opts;
  }
  send(data: any) {
    if (this.readyState === "closed") throw new Error("channel closed");
    this.sent.push(data);
  }
  close() {
    this.readyState = "closed";
    if (this.onclose) this.onclose();
  }
  simulateOpen() {
    this.readyState = "open";
    if (this.onopen) this.onopen();
  }
  simulateMessage(data: any) {
    if (this.onmessage) this.onmessage({ data });
  }
}

class MockPC {
  static instances: MockPC[] = [];
  config: any;
  channels: MockDataChannel[] = [];
  addedIceCandidates: any[] = [];
  remoteDescription: any = null;
  localDescription: any = null;
  connectionState = "new";
  iceConnectionState = "new";
  restartCount = 0;
  closed = false;
  _stats: Map<string, any> = new Map();
  onicecandidate: any = null;
  onconnectionstatechange: any = null;
  oniceconnectionstatechange: any = null;
  ondatachannel: any = null;
  constructor(config: any) {
    this.config = config;
    MockPC.instances.push(this);
  }
  createDataChannel(label: string, opts: any = {}) {
    const ch = new MockDataChannel(label, opts);
    this.channels.push(ch);
    return ch;
  }
  async createOffer() { return { type: "offer", sdp: "mock-offer-sdp" }; }
  async createAnswer() { return { type: "answer", sdp: "mock-answer-sdp" }; }
  async setLocalDescription(d: any) { this.localDescription = d; }
  async setRemoteDescription(d: any) { this.remoteDescription = d; }
  async addIceCandidate(c: any) {
    // Real browsers reject this before a remote description exists; the
    // mock enforces it so buffering bugs cannot hide.
    if (!this.remoteDescription) throw new Error("InvalidStateError: no remote description");
    this.addedIceCandidates.push(c);
  }
  async getStats() { return this._stats; }
  restartIce() { this.restartCount += 1; }
  close() { this.closed = true; this.connectionState = "closed"; }
  simulateCandidate(candidateStr: string) {
    if (this.onicecandidate) this.onicecandidate({ candidate: { candidate: candidateStr, sdpMid: "0", sdpMLineIndex: 0 } });
  }
  simulateDataChannel(label: string, opts: any = {}) {
    const ch = new MockDataChannel(label, opts);
    if (this.ondatachannel) this.ondatachannel({ channel: ch });
    return ch;
  }
  setConnectionState(s: string) {
    this.connectionState = s;
    this.iceConnectionState = s === "connected" ? "connected" : s;
    if (this.onconnectionstatechange) this.onconnectionstatechange();
  }
  setIceState(s: string) {
    this.iceConnectionState = s;
    if (this.oniceconnectionstatechange) this.oniceconnectionstatechange();
  }
}

class MockWS {
  readyState = 1;
  sent: string[] = [];
  send(data: any) { this.sent.push(typeof data === "string" ? data : String(data)); }
}

function makeStatsReport(opts: {
  localType?: string; remoteType?: string;
  rttSec?: number; jitterSec?: number;
  packetsLost?: number; packetsReceived?: number;
  bytesSent?: number; bytesReceived?: number;
  availableOutgoingBitrate?: number;
} = {}) {
  const localType = opts.localType ?? "host";
  const remoteType = opts.remoteType ?? "host";
  const report = new Map<string, any>();
  report.set("local1", {
    id: "local1", type: "local-candidate", candidateType: localType, protocol: "udp",
    candidate: `candidate:1 1 udp 2122260223 192.168.1.2 50000 typ ${localType}`,
  });
  report.set("remote1", {
    id: "remote1", type: "remote-candidate", candidateType: remoteType, protocol: "udp",
    candidate: `candidate:2 1 udp 2122260223 203.0.113.7 60000 typ ${remoteType}`,
  });
  report.set("pair1", {
    id: "pair1", type: "candidate-pair", state: "succeeded", selected: true, nominated: true,
    localCandidateId: "local1", remoteCandidateId: "remote1", protocol: "udp",
    currentRoundTripTime: opts.rttSec ?? 0.02,
    packetsLost: opts.packetsLost ?? 5,
    packetsReceived: opts.packetsReceived ?? 95,
    bytesSent: opts.bytesSent ?? 100000,
    bytesReceived: opts.bytesReceived ?? 200000,
    availableOutgoingBitrate: opts.availableOutgoingBitrate ?? 8000000,
  });
  report.set("remote-inbound1", {
    id: "remote-inbound1", type: "remote-inbound-rtp", jitter: opts.jitterSec ?? 0.003,
  });
  return report;
}

// ---------------------------------------------------------------------------
// Loading (classic-script vm semantics, fresh per environment)
// ---------------------------------------------------------------------------

function loadApi(mockPC?: any, withCjs = true) {
  const sandbox: any = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
  if (mockPC) sandbox.RTCPeerConnection = mockPC;
  sandbox.window = sandbox;
  if (withCjs) {
    sandbox.module = { exports: {} };
    sandbox.exports = sandbox.module.exports;
  }
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "v9-webrtc-client.js" });
  return { api: withCjs ? sandbox.module.exports : sandbox.window.YoYoWebRtcV9, sandbox };
}

async function tick(times = 4) {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

function makeClient(api: any, extra: any = {}) {
  const signals: any[] = [];
  const wsRelaySent: any[] = [];
  const mediaSeen: any[] = [];
  const controlSeen: any[] = [];
  const failovers: any[] = [];
  const statsSeen: any[] = [];
  const ws = new MockWS();
  let now = 1_000_000;
  const client = new api.WebRtcP2pClient({
    roomId: "room-1",
    statsPolling: false,
    getSocket: () => ws,
    sendSignal: (m: any) => { signals.push(m); return true; },
    wsRelaySend: (data: any, plane: string) => { wsRelaySent.push({ data, plane }); return true; },
    onMedia: (d: any, label: string) => mediaSeen.push({ data: d, label }),
    onControl: (d: any, label: string) => controlSeen.push({ data: d, label }),
    onFailover: (m: any) => failovers.push(m),
    onStats: (s: any) => statsSeen.push(s),
    now: () => now,
    flapCooldownMs: 1000,
    ...extra,
  });
  return {
    client, signals, wsRelaySent, mediaSeen, controlSeen, failovers, statsSeen, ws,
    advanceNow: (ms: number) => { now += ms; },
    nowValue: () => now,
  };
}

async function establishP2p(client: any, pc: MockPC, statsOpts: any = {}) {
  await tick();
  pc.setConnectionState("connected");
  (client.mediaChannel as MockDataChannel)?.simulateOpen();
  (client.ctrlChannel as MockDataChannel)?.simulateOpen();
  if (statsOpts) pc._stats = makeStatsReport(statsOpts);
  await client.pollStats();
}

// ---------------------------------------------------------------------------
// UMD surface
// ---------------------------------------------------------------------------

test("UMD: classic-script vm exposes window.YoYoWebRtcV9 (no module system)", () => {
  const { sandbox } = loadApi(MockPC, false);
  const api = sandbox.window.YoYoWebRtcV9;
  assert.ok(api, "window.YoYoWebRtcV9 exists");
  assert.equal(typeof api.WebRtcP2pClient, "function");
  assert.equal(api.MEDIA_CHANNEL, "yoyo-media");
  assert.equal(api.CTRL_CHANNEL, "yoyo-ctrl");
  assert.equal(typeof api.classifyActivePath, "function");
});

test("UMD: Node vm exposes module.exports with zero syntax errors", () => {
  const { api, sandbox } = loadApi(MockPC, true);
  assert.equal(typeof api.WebRtcP2pClient, "function");
  assert.equal(sandbox.window.YoYoWebRtcV9.WebRtcP2pClient, api.WebRtcP2pClient);
});

// ---------------------------------------------------------------------------
// Dual channels + server ICE/TURN config
// ---------------------------------------------------------------------------

test("creates dual DataChannels: yoyo-media unordered/unreliable, yoyo-ctrl ordered", async () => {
  MockPC.instances = [];
  const { api } = loadApi(MockPC);
  const { client, signals } = makeClient(api);

  assert.equal(client.handleSignal({
    v: 1, type: "rtc.ice.config",
    iceServers: [{ urls: ["stun:stun.yoyo.example:3478"] }],
    iceTransportPolicy: "all", natType: "unknown", ttlSec: 3600, issuedAt: 1,
  }), true);
  assert.equal(client.handleSignal({
    v: 1, type: "rtc.turn.credentials",
    username: "3600:user-1:roomhash", credential: "hmac-cred",
    urls: ["turn:turn.yoyo.example:3478"], ttlSec: 3600, expiresAt: 9999999999, region: "kr",
  }), true);

  client.start("room-1");
  await tick();
  assert.equal(MockPC.instances.length, 1);
  const pc = MockPC.instances[0];

  // PC config carries server STUN + ephemeral TURN + policy.
  assert.equal(pc.config.iceTransportPolicy, "all");
  assert.ok(pc.config.iceServers.some((s: any) => s.urls.includes("stun:stun.yoyo.example:3478")));
  const turn = pc.config.iceServers.find((s: any) => s.urls.some((u: string) => u.startsWith("turn:")));
  assert.ok(turn, "TURN server present");
  assert.equal(turn.username, "3600:user-1:roomhash");
  assert.equal(turn.credential, "hmac-cred");

  // Three channels, with the exact reliability shapes (media, ctrl, keyframe).
  assert.equal(pc.channels.length, 3);
  const [media, ctrl, keyframe] = pc.channels;
  assert.equal(media.label, "yoyo-media");
  assert.equal(media.opts.ordered, false);
  assert.equal(media.opts.maxRetransmits, 0);
  assert.equal(ctrl.label, "yoyo-ctrl");
  assert.equal(ctrl.opts.ordered, true);
  assert.equal(keyframe.label, "yoyo-keyframe");
  assert.equal(keyframe.opts.ordered, false);
  assert.equal(keyframe.opts.maxRetransmits, 2);
  assert.equal(client.mediaChannel, media);
  assert.equal(client.ctrlChannel, ctrl);
  assert.equal(client.keyframeChannel, keyframe);

  // Offer went out on signaling with v9 fields.
  const offer = signals.find((s) => s.type === "rtc.offer");
  assert.ok(offer, "rtc.offer emitted");
  assert.equal(offer.sdp, "mock-offer-sdp");
  assert.equal(offer.transportPref, "webrtc_dc");
  assert.equal(offer.mediaUnordered, true);
  assert.equal(offer.roomId, "room-1");

  // Local trickle candidate is signaled as rtc.candidate.
  pc.simulateCandidate("candidate:9 1 udp 2122260223 10.0.0.2 9 typ host");
  const cand = signals.find((s) => s.type === "rtc.candidate");
  assert.ok(cand);
  assert.equal(cand.sdpMLineIndex, 0);
  assert.equal(cand.candidateType, "host");
});

test("applying TURN credentials twice does not duplicate the TURN entry; relay policy honored", () => {
  const { api } = loadApi(MockPC);
  const { client } = makeClient(api);
  client.applyIceConfig({ iceServers: [{ urls: ["stun:s.example:3478"] }], iceTransportPolicy: "relay" });
  client.applyTurnCredentials({ username: "u", credential: "c", urls: ["turn:t.example:3478"] });
  const cfg = client.applyTurnCredentials({ username: "u2", credential: "c2", urls: ["turns:t.example:443"] });
  const turnEntries = cfg.iceServers.filter((s: any) => s.urls.some((u: string) => u.startsWith("turn")));
  assert.equal(turnEntries.length, 1);
  assert.equal(turnEntries[0].username, "u2");
  assert.equal(cfg.iceTransportPolicy, "relay");
  assert.equal(cfg.bundlePolicy, "max-bundle");
});

// ---------------------------------------------------------------------------
// Early-candidate buffering
// ---------------------------------------------------------------------------

test("early rtc.candidate buffered until remoteDescription set, then flushed in order", async () => {
  MockPC.instances = [];
  const { api } = loadApi(MockPC);
  const { client } = makeClient(api);
  client.start("room-1");
  await tick();
  const pc = MockPC.instances[0];

  // Candidates arrive before the answer (remote description not yet set).
  client.handleSignal({ v: 1, type: "rtc.candidate", roomId: "room-1", candidate: "candidate:early1 typ host", sdpMid: "0", sdpMLineIndex: 0 });
  client.handleSignal({ v: 1, type: "rtc.ice", roomId: "room-1", candidate: "candidate:early2 typ srflx", sdpMid: "0", sdpMLineIndex: 0 });
  assert.equal(client.getPendingCandidateCount(), 2);
  assert.equal(pc.addedIceCandidates.length, 0, "nothing added before remote description");

  client.handleSignal({ v: 1, type: "rtc.answer", roomId: "room-1", sdp: "remote-answer-sdp", acceptedTransport: "webrtc_dc" });
  await tick();
  assert.equal(client.getPendingCandidateCount(), 0);
  assert.deepEqual(
    pc.addedIceCandidates.map((c: any) => c.candidate),
    ["candidate:early1 typ host", "candidate:early2 typ srflx"],
  );

  // Post-answer candidates go straight through.
  client.handleSignal({ v: 1, type: "rtc.candidate", roomId: "room-1", candidate: "candidate:late typ host", sdpMid: "0", sdpMLineIndex: 0 });
  await tick(2);
  assert.equal(pc.addedIceCandidates.length, 3);
});

test("candidates arriving before any PC exists survive into the answerer flow", async () => {
  MockPC.instances = [];
  const { api } = loadApi(MockPC);
  const { client, signals } = makeClient(api);
  client.handleSignal({ v: 1, type: "rtc.candidate", roomId: "room-1", candidate: "candidate:pre typ host", sdpMid: "0", sdpMLineIndex: 0 });
  assert.equal(client.getPendingCandidateCount(), 1);

  client.handleSignal({ v: 1, type: "rtc.offer", roomId: "room-1", sdp: "remote-offer", transportPref: "webrtc_dc", mediaUnordered: true });
  await tick(6);
  const pc = MockPC.instances[0];
  assert.ok(pc, "PC created as answerer");
  assert.deepEqual(pc.addedIceCandidates.map((c: any) => c.candidate), ["candidate:pre typ host"]);
  const answer = signals.find((s) => s.type === "rtc.answer");
  assert.ok(answer);
  assert.equal(answer.acceptedTransport, "webrtc_dc");

  // Incoming data channels are wired by label and routed to the right hook.
  const media = pc.simulateDataChannel("yoyo-media");
  const ctrl = pc.simulateDataChannel("yoyo-ctrl");
  assert.equal(client.mediaChannel, media);
  assert.equal(client.ctrlChannel, ctrl);
});

// ---------------------------------------------------------------------------
// getStats() classification
// ---------------------------------------------------------------------------

const classificationCases: Array<{ name: string; local: string; remote: string; path: string }> = [
  { name: "host/host is a direct LAN pair", local: "host", remote: "host", path: "p2p_direct" },
  { name: "host/srflx is STUN-assisted", local: "host", remote: "srflx", path: "p2p_stun" },
  { name: "srflx/relay is TURN relay", local: "srflx", remote: "relay", path: "turn_relay" },
  { name: "relay/local is TURN relay", local: "relay", remote: "host", path: "turn_relay" },
];

for (const c of classificationCases) {
  test(`getStats classification: ${c.name} -> ${c.path}`, async () => {
    MockPC.instances = [];
    const { api } = loadApi(MockPC);
    // High loss threshold: this test isolates classification, not failover.
    const { client, signals, statsSeen } = makeClient(api, { lossThresholdPct: 95 });
    client.start("room-1");
    await tick();
    const pc = MockPC.instances[0];
    pc.setConnectionState("connected");
    pc._stats = makeStatsReport({
      localType: c.local, remoteType: c.remote,
      rttSec: 0.02, jitterSec: 0.003, packetsLost: 5, packetsReceived: 95,
      bytesSent: 100000, bytesReceived: 200000, availableOutgoingBitrate: 8000000,
    });

    const stats = await client.pollStats();
    assert.ok(stats);
    assert.equal(stats.type, "rtc.stats");
    assert.equal(stats.rttMs, 20);
    assert.equal(stats.jitterMs, 3);
    assert.equal(stats.packetsLost, 5);
    assert.equal(stats.lossPct, 5);
    assert.equal(stats.bytesSent, 100000);
    assert.equal(stats.bytesReceived, 200000);
    assert.equal(stats.bitrateKbps, 8000);
    assert.equal(stats.candidateType, c.local);
    assert.equal(stats.activePath, c.path);
    assert.equal(client.activePath, c.path);
    assert.equal(stats.timestamp >= 0, true);

    assert.ok(signals.some((s) => s.type === "rtc.stats"), "rtc.stats emitted on signaling");
    assert.equal(statsSeen.length, 1);
    const state = [...signals].reverse().find((s) => s.type === "rtc.state");
    assert.ok(state, "rtc.state emitted");
    assert.equal(state.activePath, c.path);
    assert.deepEqual(state.selectedPair.localType, c.local);
    assert.deepEqual(state.selectedPair.remoteType, c.remote);
  });
}

test("classifyActivePath helper matches the v9 active-path table", () => {
  const { api } = loadApi(MockPC);
  assert.equal(api.classifyActivePath("host", "host"), "p2p_direct");
  assert.equal(api.classifyActivePath("host", "srflx"), "p2p_stun");
  assert.equal(api.classifyActivePath("srflx", "srflx"), "p2p_stun");
  assert.equal(api.classifyActivePath("relay", "relay"), "turn_relay");
  assert.equal(api.parseCandidateType("candidate:1 1 udp 1 10.0.0.1 9 typ relay"), "relay");
});

// ---------------------------------------------------------------------------
// Media/control plane routing
// ---------------------------------------------------------------------------

test("sendMedia goes to yoyo-media, sendControl (JSON) goes to yoyo-ctrl", async () => {
  MockPC.instances = [];
  const { api } = loadApi(MockPC);
  const { client, mediaSeen, controlSeen } = makeClient(api);
  await establishP2p(client, MockPC.instances[0] ?? (client.start("room-1"), MockPC.instances[0]), null);

  const frame = new Uint8Array([1, 2, 3, 4]);
  assert.equal(client.sendMedia(frame), true);
  assert.equal(client.sendControl({ kind: "key.down", code: "KeyA" }), true);

  const pc = MockPC.instances[0];
  const media = pc.channels[0];
  const ctrl = pc.channels[1];
  assert.equal(media.sent.length, 1);
  assert.equal(ctrl.sent.length, 1);
  assert.equal(JSON.parse(ctrl.sent[0]).code, "KeyA");

  // Inbound routing by plane.
  media.simulateMessage(frame);
  ctrl.simulateMessage('{"kind":"clipboard"}');
  assert.equal(mediaSeen.length, 1);
  assert.equal(mediaSeen[0].label, "yoyo-media");
  assert.equal(controlSeen.length, 1);
  assert.equal(controlSeen[0].label, "yoyo-ctrl");
});

// ---------------------------------------------------------------------------
// Make-before-break failover + flap guard
// ---------------------------------------------------------------------------

test("ICE disconnect flips P2P -> WS relay in <50ms, make-before-break, queued control flushed not dropped", async () => {
  MockPC.instances = [];
  const { api } = loadApi(MockPC);
  const { client, failovers, wsRelaySent, signals } = makeClient(api);
  // Real-clock client for the switchover measurement realism check is the
  // injected-now one below; the fake clock keeps the flap test exact.
  await establishP2p(client, (client.start("room-1"), MockPC.instances[0]), { packetsLost: 1, packetsReceived: 99 });
  const pc = MockPC.instances[0];
  assert.equal(client.activePath, "p2p_direct");
  assert.equal(client.wsStandbyWarm, true, "WS standby warm before failover (make-before-break precondition)");

  // Control message lands while the DC is dying: channel closed, client
  // still nominally on P2P -> must be queued, not dropped.
  (client.ctrlChannel as MockDataChannel).close();
  assert.equal(client.sendControl({ kind: "mouse.down", seq: 42 }), false, "queued, not handed off");
  assert.equal(client.pendingControlQueue.length, 1);

  pc.setIceState("disconnected");

  assert.equal(client.activePath, "ws_relay");
  assert.equal(failovers.length, 1);
  const f = failovers[0];
  assert.equal(f.type, "rtc.failover");
  assert.equal(f.fromPath, "p2p_direct");
  assert.equal(f.toPath, "ws_relay");
  assert.equal(f.reason, "ice_failed");
  assert.equal(f.makeBeforeBreak, true);
  assert.ok(f.switchoverMs < 50, `switchover ${f.switchoverMs}ms < 50ms budget`);
  assert.ok(signals.some((s) => s.type === "rtc.failover"), "rtc.failover emitted on signaling");
  assert.ok(pc.restartCount >= 1, "slow-path restartIce attempted");

  // The in-flight control message was flushed onto WS, intact.
  assert.equal(client.pendingControlQueue.length, 0);
  assert.equal(wsRelaySent.length, 1);
  assert.deepEqual(wsRelaySent[0].data, { kind: "mouse.down", seq: 42 });
  assert.equal(wsRelaySent[0].plane, "ctrl");

  // Subsequent control goes straight to WS relay.
  assert.equal(client.sendControl({ kind: "key.up" }), true);
  assert.equal(wsRelaySent.length, 2);
});

test("real-clock failover switchover is also <50ms", async () => {
  MockPC.instances = [];
  const { api } = loadApi(MockPC);
  const signals: any[] = [];
  const client = new api.WebRtcP2pClient({
    roomId: "room-1", statsPolling: false,
    getSocket: () => new MockWS(),
    sendSignal: (m: any) => { signals.push(m); return true; },
    wsRelaySend: () => true,
  });
  await establishP2p(client, (client.start("room-1"), MockPC.instances[0]), { packetsLost: 0, packetsReceived: 100 });
  const pc = MockPC.instances[0];
  const t0 = Date.now();
  pc.setIceState("failed");
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 50, `wall-clock flip ${elapsed}ms < 50ms`);
  const f = signals.find((s) => s.type === "rtc.failover");
  assert.ok(f.switchoverMs < 50);
});

test("flap guard: immediate switch-back blocked during cooldown, allowed after", async () => {
  MockPC.instances = [];
  const { api } = loadApi(MockPC);
  const { client, failovers, advanceNow } = makeClient(api);
  await establishP2p(client, (client.start("room-1"), MockPC.instances[0]), { packetsLost: 1, packetsReceived: 99 });
  const pc = MockPC.instances[0];

  pc.setIceState("disconnected"); // failover #1 -> ws_relay
  assert.equal(client.activePath, "ws_relay");
  assert.equal(failovers.length, 1);

  // PC looks connected again instantly: switch-back must be flap-guarded.
  pc.connectionState = "connected";
  assert.equal(client.failoverToP2p("standby_ready"), false, "blocked by flap guard");
  assert.equal(client.activePath, "ws_relay");
  assert.equal(client.blockedSwitchCount, 1);
  assert.equal(failovers.length, 1, "no failover event for a blocked switch");

  advanceNow(1001); // past the 1000ms cooldown
  assert.equal(client.failoverToP2p("standby_ready"), true);
  assert.equal(client.activePath, "p2p_direct");
  assert.equal(failovers.length, 2);
  assert.equal(failovers[1].fromPath, "ws_relay");
  assert.equal(failovers[1].toPath, "p2p_direct");
  assert.equal(failovers[1].makeBeforeBreak, true);
});

test("loss spike in getStats triggers auto failover with reason loss_spike", async () => {
  MockPC.instances = [];
  const { api } = loadApi(MockPC);
  const { client, failovers } = makeClient(api); // default 15% threshold
  await establishP2p(client, (client.start("room-1"), MockPC.instances[0]), { packetsLost: 2, packetsReceived: 98 });
  const pc = MockPC.instances[0];
  assert.equal(client.activePath, "p2p_direct");
  assert.equal(failovers.length, 0, "healthy stats do not fail over");

  pc._stats = makeStatsReport({ packetsLost: 40, packetsReceived: 60 });
  const stats = await client.pollStats();
  assert.equal(stats.lossPct, 40);
  assert.equal(client.activePath, "ws_relay");
  assert.equal(failovers.length, 1);
  assert.equal(failovers[0].reason, "loss_spike");
  assert.equal(failovers[0].toPath, "ws_relay");
});

test("manual switchTo(ws_relay) emits rtc.failover with reason manual", async () => {
  MockPC.instances = [];
  const { api } = loadApi(MockPC);
  const { client, failovers } = makeClient(api);
  await establishP2p(client, (client.start("room-1"), MockPC.instances[0]), { packetsLost: 0, packetsReceived: 100 });
  assert.equal(client.switchTo("ws_relay", "manual"), true);
  assert.equal(client.activePath, "ws_relay");
  assert.equal(failovers[0].reason, "manual");
  assert.equal(failovers[0].makeBeforeBreak, true);
});

// ---------------------------------------------------------------------------
// WS-only fallback when RTCPeerConnection is unavailable
// ---------------------------------------------------------------------------

test("graceful WS-only fallback when RTCPeerConnection is unavailable", async () => {
  // No RTCPeerConnection in the sandbox global at all.
  const { api } = loadApi(undefined);
  const { client, signals, wsRelaySent } = makeClient(api);
  assert.equal(client.supported, false);

  const started = client.start("room-1");
  assert.equal(started, false);
  assert.equal(client.activePath, "ws_relay");
  assert.equal(client.pc, null);
  const state = signals.find((s) => s.type === "rtc.state");
  assert.ok(state, "relay_fallback state emitted");
  assert.equal(state.state, "relay_fallback");
  assert.equal(state.activePath, "ws_relay");

  // Control still flows over the WS relay; nothing throws.
  assert.equal(client.sendControl({ kind: "key.down", code: "Enter" }), true);
  assert.equal(wsRelaySent.length, 1);
  assert.equal(client.sendMedia(new Uint8Array([9, 9])), true);

  // Incoming SDP/ICE is swallowed quietly in WS-only mode.
  assert.equal(client.handleSignal({ v: 1, type: "rtc.offer", roomId: "room-1", sdp: "x" }), true);
  assert.equal(client.handleSignal({ v: 1, type: "rtc.candidate", roomId: "room-1", candidate: "candidate:1 typ host", sdpMid: "0", sdpMLineIndex: 0 }), true);
  assert.equal(await client.pollStats(), null);
  client.close();
  assert.equal(client.activePath, "ws_relay");
});
