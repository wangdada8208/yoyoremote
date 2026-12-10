/**
 * YoYoRemote v9 — RFC 5389 STUN + ICE gatherer + dual-DC P2P hot-failover tests.
 * Run: TMPDIR=/tmp node --test test/v9-webrtc-p2p.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import {
  STUN_MAGIC_COOKIE, encodeStunBindingRequest, encodeStunBindingResponse,
  decodeStunBindingResponse, decodeStunRequest, encodeStunAddressValue,
  decodeStunAddressValue, decodeStunAddressValue as decAddr, ipv6ToBytes, bytesToIpv6,
  StunUdpClient, IceCandidateGatherer, classifyNatType, enumerateHostInterfaces,
  formatIceCandidate, icePriority, candidateTypeOf, isLoopbackAddress,
  P2pSessionTransport, MEDIA_CHANNEL_CONFIG, CTRL_CHANNEL_CONFIG, buildOfferSdp,
  type ChannelLike, type NatObservation,
} from "../packages/agent/src/v9-webrtc-p2p.ts";
import { isRtcOfferMsg, isRtcAnswerMsg, isRtcCandidateMsg, isRtcStateMsg, isRtcStatsMsg, isRtcFailoverMsg } from "../packages/protocol/src/v9-types.ts";

const ROOM = "room-v9-webrtc";
const TXID = Buffer.from("000102030405060708090a0b", "hex");

// Minimal real STUN server on loopback (mirrors our v9 server contract).
function startStunServer(mappedIp = "203.0.113.7", mappedPort = 54321): Promise<{ port: number; close: () => void; hits: number }> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket("udp4");
    let hits = 0;
    sock.on("message", (msg, rinfo) => {
      hits++;
      try {
        const { transactionId } = decodeStunRequest(msg);
        const resp = encodeStunBindingResponse({ transactionId, mapped: { address: mappedIp, port: mappedPort, family: 4 }, software: "YoYoRemote-test" });
        sock.send(resp, rinfo.port, rinfo.address);
      } catch { /* ignore garbage */ }
    });
    sock.bind(0, "127.0.0.1", () => resolve({ port: (sock.address() as dgram.AddressInfo).port, close: () => sock.close(), get hits() { return hits; } }));
  });
}

function fakeChannel(label: string, opts: { ordered: boolean; maxRetransmits?: number }): ChannelLike & { sent: unknown[] } {
  return {
    label, readyState: "open", ordered: opts.ordered, maxRetransmits: opts.maxRetransmits,
    sent: [] as unknown[], onmessage: null, onopen: null, onclose: null,
    send(d: unknown) { (this as { sent: unknown[] }).sent.push(d); },
    close() { this.readyState = "closed"; },
  } as ChannelLike & { sent: unknown[] };
}

test("RFC5389 binding request header: type/length/cookie/12-byte txid", () => {
  const req = encodeStunBindingRequest(TXID);
  assert.equal(req.length, 20);
  assert.equal(req.readUInt16BE(0), 0x0001);
  assert.equal(req.readUInt16BE(2), 0);
  assert.equal(req.readUInt32BE(4), STUN_MAGIC_COOKIE);
  assert.ok(req.subarray(8, 20).equals(TXID));
  assert.throws(() => encodeStunBindingRequest(Buffer.alloc(3)), /12 bytes/);
});

test("XOR-MAPPED-ADDRESS IPv4 vector roundtrip (RFC 5389 §15 style)", () => {
  const v = encodeStunAddressValue({ address: "192.0.2.1", port: 3478, family: 4 }, TXID, true);
  // port ^ 0x2112 = 3478 ^ 0x2112; ip ^ cookie bytes
  assert.equal(v[1], 1);
  assert.equal(v.readUInt16BE(2), 3478 ^ 0x2112);
  assert.deepEqual([...v.subarray(4, 8)], [192 ^ 0x21, 0 ^ 0x12, 2 ^ 0xa4, 1 ^ 0x42]);
  const back = decodeStunAddressValue(v, TXID, true);
  assert.deepEqual(back, { address: "192.0.2.1", port: 3478, family: 4 });
  const plain = encodeStunAddressValue({ address: "192.0.2.1", port: 3478, family: 4 }, TXID, false);
  assert.deepEqual(decodeStunAddressValue(plain, TXID, false), back);
});

test("XOR-MAPPED-ADDRESS IPv6 vector roundtrip", () => {
  const txid = Buffer.from("b1492a2f897a4f5e3b4c2d1e", "hex");
  for (const ip of ["2001:db8::1", "::1", "fe80::1ff:fe23:4567:890a", "2001:4860:4860::8888"]) {
    assert.equal(bytesToIpv6(ipv6ToBytes(ip)).toLowerCase(), ip.toLowerCase(), ip);
    const v = encodeStunAddressValue({ address: ip, port: 53400, family: 6 }, txid, true);
    assert.equal(v.length, 20); assert.equal(v[1], 2);
    const back = decAddr(v, txid, true);
    assert.equal(back.port, 53400); assert.equal(back.family, 6);
    assert.equal(back.address.toLowerCase(), ip.toLowerCase());
  }
});

test("decode response: txid verification, cookie, type, mapped+xor, software", () => {
  const resp = encodeStunBindingResponse({ transactionId: TXID, mapped: { address: "203.0.113.9", port: 12345, family: 4 }, software: "YoYoRemote" });
  const dec = decodeStunBindingResponse(resp, TXID);
  assert.deepEqual(dec.mapped, { address: "203.0.113.9", port: 12345, family: 4 });
  assert.deepEqual(dec.xorMappedAddress, dec.mapped);
  assert.equal(dec.software, "YoYoRemote");
  assert.throws(() => decodeStunBindingResponse(resp, Buffer.alloc(12, 9)), /transaction ID mismatch/);
  const bad = Buffer.from(resp); bad.writeUInt32BE(0xdeadbeef, 4);
  assert.throws(() => decodeStunBindingResponse(bad), /magic cookie/);
  const wrongType = Buffer.from(resp); wrongType.writeUInt16BE(0x0001, 0);
  assert.throws(() => decodeStunBindingResponse(wrongType), /Binding Success/);
  assert.throws(() => decodeStunBindingResponse(Buffer.alloc(10)), /too short/);
  // Response with only MAPPED (no XOR) still decodes.
  const onlyMapped = encodeStunBindingResponse({ transactionId: TXID, mapped: { address: "10.0.0.2", port: 9999, family: 4 }, includeXor: false });
  assert.equal(decodeStunBindingResponse(onlyMapped, TXID).mapped.address, "10.0.0.2");
});

test("real loopback UDP STUN roundtrip via StunUdpClient (discover srflx)", async () => {
  const srv = await startStunServer();
  try {
    const client = new StunUdpClient({ timeoutMs: 1500, retries: 0 });
    const r = await client.query("127.0.0.1", srv.port, { bindAddress: "127.0.0.1" });
    assert.equal(r.mapped.address, "203.0.113.7");
    assert.equal(r.mapped.port, 54321);
    assert.equal(r.software, "YoYoRemote-test");
    assert.ok(r.rttMs >= 0);
    assert.ok(srv.hits >= 1);
    const r2 = await client.discoverSrflx("127.0.0.1", srv.port);
    assert.equal(r2.mapped.port, 54321);
  } finally { srv.close(); }
});

test("StunUdpClient times out cleanly on dead server", async () => {
  const client = new StunUdpClient({ timeoutMs: 250, retries: 0 });
  await assert.rejects(client.query("127.0.0.1", 59999), /timed out/);
});

test("NAT classification: open / full / restricted / port-restricted / symmetric / unknown", () => {
  const obs = (mapped: string, alt?: boolean, altPort?: boolean, id = "s1:3478"): NatObservation => ({ serverId: id, mapped, alternateReachable: alt, alternatePortReachable: altPort });
  assert.equal(classifyNatType({ observations: [], hostAddress: "192.168.1.5" }), "unknown");
  assert.equal(classifyNatType({ observations: [obs("192.168.1.5:5000")], hostAddress: "192.168.1.5", hostPort: 5000 }), "open");
  assert.equal(classifyNatType({ observations: [obs("203.0.113.1:5000", true, true)] }), "full_cone");
  assert.equal(classifyNatType({ observations: [obs("203.0.113.1:5000", true, false)] }), "restricted_cone");
  assert.equal(classifyNatType({ observations: [obs("203.0.113.1:5000", false, false)] }), "port_restricted");
  assert.equal(classifyNatType({ observations: [obs("203.0.113.1:5000"), obs("203.0.113.2:6000", undefined, undefined, "s2:3478")] }), "symmetric");
});

test("IceCandidateGatherer: host+srflx SDP lines via injected STUN + real server", async () => {
  const srv = await startStunServer("198.51.100.23", 40000);
  try {
    const g = new IceCandidateGatherer({ stunServers: [{ host: "127.0.0.1", port: srv.port }] });
    const res = await g.gather({ interfaces: [{ name: "eth0", address: "192.168.1.10", family: "IPv4", internal: false }] });
    assert.ok(res.candidates.some((c) => c.type === "host" && c.address === "192.168.1.10"));
    assert.ok(res.srflxCandidates.some((c) => c.address === "198.51.100.23" && c.port === 40000 && c.relatedAddress === "192.168.1.10"));
    assert.ok(res.sdpLines.every((l) => l.startsWith("candidate:")));
    assert.ok(res.sdpLines.some((l) => /typ srflx/.test(l)));
    assert.equal(res.natType, "port_restricted"); // stable mapping, no alternate tests
    assert.ok(icePriority("host", 10) > icePriority("srflx", 10));
    assert.equal(candidateTypeOf("candidate:1 1 udp 100 1.2.3.4 5000 typ relay"), "relay");
    assert.ok(formatIceCandidate(res.srflxCandidates[0]).includes("raddr 192.168.1.10"));
  } finally { srv.close(); }
});

test("enumerateHostInterfaces filters loopback/internal (injected + live)", () => {
  const out = enumerateHostInterfaces({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true } as never], eth0: [{ address: "192.168.0.8", family: "IPv4", internal: false, mac: "aa" } as never, { address: "127.0.0.1", family: "IPv4", internal: false } as never] });
  assert.deepEqual(out.map((i) => i.address), ["192.168.0.8"]);
  assert.ok(Array.isArray(enumerateHostInterfaces()));
  assert.equal(isLoopbackAddress("192.168.1.1"), false);
});

test("dual-DataChannel routing: media unordered/maxRT0 vs ctrl ordered, config constants", () => {
  assert.deepEqual(MEDIA_CHANNEL_CONFIG, { label: "yoyo-media", ordered: false, maxRetransmits: 0 });
  assert.deepEqual(CTRL_CHANNEL_CONFIG, { label: "yoyo-ctrl", ordered: true });
  const signals: unknown[] = []; const got: string[] = [];
  const t = new P2pSessionTransport({ roomId: ROOM, sendSignal: (m) => signals.push(m), channelFactory: fakeChannel, onMessage: (ch, d) => got.push(`${ch}:${String(d)}`) });
  const pair = t.createPair();
  assert.equal(pair.media.label, "yoyo-media"); assert.equal(pair.ctrl.label, "yoyo-ctrl");
  t.attachPrimary(pair);
  t.sendMedia("frame-1"); t.sendCtrl('{"seq":1}');
  assert.deepEqual((pair.media as unknown as { sent: unknown[] }).sent, ["frame-1"]);
  assert.deepEqual((pair.ctrl as unknown as { sent: unknown[] }).sent, ['{"seq":1}']);
  pair.media.onmessage?.({ data: "in-media" }); pair.ctrl.onmessage?.({ data: "in-ctrl" });
  assert.deepEqual(got, ["media:in-media", "ctrl:in-ctrl"]);
});

test("protocol-valid offer/answer/candidate/state/stats/failover emission", () => {
  const signals: Record<string, unknown>[] = [];
  const t = new P2pSessionTransport({ roomId: ROOM, sendSignal: (m) => signals.push(m as Record<string, unknown>) });
  t.beginGathering();
  const sdp = buildOfferSdp(["candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host"]);
  const offer = t.createOffer(sdp);
  const ans = t.createAnswer(sdp);
  const cand = t.addCandidate("candidate:2 1 udp 1686052607 203.0.113.5 40000 typ srflx raddr 192.168.1.10 rport 54321");
  const eoc = t.endOfCandidates();
  t.setState("checking"); t.setState("connected", { selectedPair: { localType: "host", remoteType: "srflx", protocol: "udp", rttMs: 12 } });
  const stats = t.reportStats({ rttMs: 14, jitterMs: 2, lossPct: 0.5, bitrateKbps: 4000, bytesSent: 1000, bytesReceived: 2000, packetsLost: 1, candidateType: "srflx" });
  assert.ok(isRtcOfferMsg(offer)); assert.ok(isRtcAnswerMsg(ans)); assert.ok(isRtcCandidateMsg(cand)); assert.ok(isRtcCandidateMsg(eoc));
  assert.ok(isRtcStateMsg(signals.find((s) => s.type === "rtc.state" && s.state === "connected")));
  assert.ok(isRtcStatsMsg(stats));
  assert.equal(offer.mediaUnordered, true);
});

test("make-before-break hot failover <50ms, zero loss, dedupe, standby_ready event", () => {
  const signals: Record<string, unknown>[] = []; const got: unknown[] = [];
  const t = new P2pSessionTransport({ roomId: ROOM, sendSignal: (m) => signals.push(m as Record<string, unknown>), channelFactory: fakeChannel, onMessage: (_c, d) => got.push(d) });
  const primary = t.createPair(); const standby = t.createPair();
  t.attachPrimary(primary);
  assert.equal(t.prewarmStandby(standby), true);
  t.sendCtrl('{"seq":1,"op":"key"}');
  // Dual-deliver same seq on both planes during possible-state window.
  primary.ctrl.onmessage?.({ data: '{"seq":2,"op":"click"}' });
  standby.ctrl.onmessage?.({ data: '{"seq":2,"op":"click"}' }); // dup dropped
  const t0 = performance.now();
  const fo = t.failover("loss_spike");
  const elapsed = performance.now() - t0;
  assert.ok(fo && isRtcFailoverMsg(fo));
  assert.ok(elapsed < 50, `flip took ${elapsed}ms`);
  assert.ok(fo!.switchoverMs < 50);
  assert.equal(fo!.makeBeforeBreak, true); assert.equal(fo!.fromPath, "p2p_stun"); assert.equal(fo!.toPath, "turn_relay");
  assert.equal(t.activePlane, "standby"); assert.equal(t.state, "relay_fallback");
  // Post-flip send goes to standby only; primary got nothing after flip.
  t.sendMedia("after-flip");
  assert.deepEqual((standby.media as unknown as { sent: unknown[] }).sent, ["after-flip"]);
  assert.deepEqual((primary.media as unknown as { sent: unknown[] }).sent, []);
  assert.equal(got.filter((g) => g === '{"seq":2,"op":"click"}').length, 1);
});

test("failover without standby degrades and does not lie (no failover msg)", () => {
  const signals: Record<string, unknown>[] = [];
  const t = new P2pSessionTransport({ roomId: ROOM, sendSignal: (m) => signals.push(m as Record<string, unknown>), channelFactory: fakeChannel });
  t.attachPrimary(t.createPair());
  assert.equal(t.failover("ice_failed"), null);
  assert.equal(t.state, "degraded");
  assert.ok(!signals.some((s) => s.type === "rtc.failover"));
});

test("flap guard: max 3 switches/60s + cooldown blocks ping-pong; force path (ice_failed) still fails when standby ready", () => {
  let now = 1_000_000;
  const t = new P2pSessionTransport({ roomId: ROOM, sendSignal: () => {}, channelFactory: fakeChannel, now: () => now, maxSwitchesPerWindow: 3, flapWindowMs: 60_000, cooldownMs: 1000 });
  const p1 = t.createPair(); const s1 = t.createPair();
  t.attachPrimary(p1); t.prewarmStandby(s1);
  assert.ok(t.failover("manual")); // 1 success at t0
  // Flip back is not supported as primary re-attach counts as switch attempt via manual re-prewarm:
  // Re-attach primary then try immediate flips inside cooldown/window.
  t.attachPrimary(t.createPair()); t.prewarmStandby(t.createPair());
  assert.equal(t.failover("manual"), null, "cooldown blocks");
  now += 2000;
  assert.ok(t.failover("manual")); // 2
  t.attachPrimary(t.createPair()); t.prewarmStandby(t.createPair());
  now += 2000; assert.ok(t.failover("manual")); // 3
  t.attachPrimary(t.createPair()); t.prewarmStandby(t.createPair());
  now += 2000;
  assert.equal(t.failover("manual"), null, "window cap blocks 4th");
  assert.ok(t.blockedSwitchCnt >= 2);
  // ice_failed forced path bypasses flap guard (hard failure must flip).
  assert.ok(t.failover("ice_failed", { force: true }) ?? t.onIceFailed());
});

test("reportStats slow trigger: degraded then auto-flip on loss spike", () => {
  const signals: Record<string, unknown>[] = [];
  const t = new P2pSessionTransport({ roomId: ROOM, sendSignal: (m) => signals.push(m as Record<string, unknown>), channelFactory: fakeChannel, lossPctThreshold: 15, rttMsThreshold: 500 });
  t.attachPrimary(t.createPair());
  t.reportStats({ rttMs: 20, jitterMs: 1, lossPct: 30, bitrateKbps: 1000, bytesSent: 1, bytesReceived: 1, packetsLost: 5, candidateType: "host" });
  assert.equal(t.state, "degraded"); // no standby yet
  t.prewarmStandby(t.createPair());
  t.reportStats({ rttMs: 20, jitterMs: 1, lossPct: 30, bitrateKbps: 1000, bytesSent: 1, bytesReceived: 1, packetsLost: 5, candidateType: "host" });
  assert.ok(signals.some((s) => s.type === "rtc.failover" && s.reason === "loss_spike"));
  assert.equal(t.activePlane, "standby");
});

test("state machine walk: new->gathering->checking->connected->relay_fallback->disconnected", () => {
  const states: string[] = [];
  const t = new P2pSessionTransport({ roomId: ROOM, sendSignal: (m) => { const s = m as { type?: string; state?: string }; if (s.type === "rtc.state") states.push(s.state!); }, channelFactory: fakeChannel });
  assert.equal(t.state, "new");
  t.beginGathering(); t.setState("checking");
  t.attachPrimary(t.createPair());
  t.prewarmStandby(t.createPair()); const fo = t.manualSwitch();
  assert.ok(fo && isRtcFailoverMsg(fo)); assert.equal(fo!.reason, "manual");
  t.close();
  assert.deepEqual(states, ["gathering", "checking", "connected", "relay_fallback", "disconnected"]);
});
