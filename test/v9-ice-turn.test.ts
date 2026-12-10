/**
 * YoYoRemote v9 — Built-in STUN + TURN broker + ICE topology router tests.
 *
 * Covers:
 *  - Real loopback UDP (node:dgram) STUN roundtrip: XOR-MAPPED-ADDRESS
 *    decodes to the client's actual source address/port.
 *  - STUN edge cases: bad cookie / truncated / non-Binding / unknown
 *    comprehension-required attribute (420), metrics, clean close.
 *  - TURN ephemeral credentials: generation, verification,
 *    expiry, tamper rejection, rotation grace, room scoping, TTL clamp,
 *    protocol-valid rtc.turn.credentials / rtc.ice.config messages.
 *  - NAT matrix policy selection (symmetric × symmetric -> relay,
 *    symmetric × cone -> all, forced relay -> relay).
 *  - IceTopologyRouter: peer registration, probe feed into RelayPool,
 *    signaling relay of offer/answer/candidate/state/failover with
 *    protocol validation, failover decisions and switch counters.
 *
 * Run: TMPDIR=/tmp node --test test/v9-ice-turn.test.ts
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { createHmac } from "node:crypto";
import {
  EmbeddedStunServer,
  TurnCredentialBroker,
  IceTopologyRouter,
  selectIceTransportPolicy,
  parseStunMessage,
  decodeXorMappedAddress,
  turnCredentialForUsername,
  parseTurnUsername,
  STUN_MAGIC_COOKIE,
  stunMessageType,
  STUN_METHOD_BINDING,
  STUN_CLASS_REQUEST,
  STUN_CLASS_SUCCESS,
  STUN_CLASS_INDICATION,
  STUN_ATTR_XOR_MAPPED_ADDRESS,
  STUN_ATTR_MAPPED_ADDRESS,
  STUN_ATTR_SOFTWARE,
  STUN_ATTR_USERNAME,
  STUN_ATTR_ERROR_CODE,
  STUN_ATTR_UNKNOWN_ATTRIBUTES,
} from "../packages/server/src/v9-ice-turn.ts";
import { RelayPool } from "../packages/server/src/relay-selector.ts";
import * as P from "../packages/protocol/src/index.ts";

const ROOM = "room-v9-ice-1";
const SECRET = "test-shared-secret-do-not-use-in-prod";

// ---------------------------------------------------------------------------
// Helpers: build raw STUN datagrams the way a real client would
// ---------------------------------------------------------------------------

function buildBindingRequest(opts: { transactionId?: Buffer; extraAttrs?: Array<[number, Buffer]> } = {}): Buffer {
  const tid = opts.transactionId ?? Buffer.from("0123456789ab");
  const parts: Buffer[] = [];
  for (const [type, value] of opts.extraAttrs ?? []) {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(type, 0);
    head.writeUInt16BE(value.length, 2);
    const pad = (4 - (value.length % 4)) % 4;
    parts.push(Buffer.concat([head, value, Buffer.alloc(pad)]));
  }
  const body = Buffer.concat(parts);
  const msg = Buffer.alloc(20 + body.length);
  msg.writeUInt16BE(stunMessageType(STUN_METHOD_BINDING, STUN_CLASS_REQUEST), 0);
  msg.writeUInt16BE(body.length, 2);
  msg.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  tid.copy(msg, 8);
  body.copy(msg, 20);
  return msg;
}

function parseResponse(buf: Buffer) {
  const parsed = parseStunMessage(buf);
  assert.ok(parsed, "response must be a valid STUN message");
  return parsed!;
}

function sendAndWait(
  client: dgram.Socket,
  payload: Buffer,
  port: number,
  timeoutMs = 2000,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("STUN response timeout")), timeoutMs);
    const onMsg = (msg: Buffer) => {
      clearTimeout(timer);
      client.off("message", onMsg);
      resolve(msg);
    };
    client.on("message", onMsg);
    client.send(payload, port, "127.0.0.1", (err) => {
      if (err) {
        clearTimeout(timer);
        client.off("message", onMsg);
        reject(err);
      }
    });
  });
}

async function sendExpectNoReply(
  client: dgram.Socket,
  payload: Buffer,
  port: number,
  waitMs = 250,
): Promise<boolean> {
  return new Promise((resolve) => {
    let got = false;
    const onMsg = () => {
      got = true;
    };
    client.on("message", onMsg);
    client.send(payload, port, "127.0.0.1", () => {
      setTimeout(() => {
        client.off("message", onMsg);
        resolve(!got);
      }, waitMs);
    });
  });
}

// ---------------------------------------------------------------------------
// EmbeddedStunServer — live UDP roundtrip
// ---------------------------------------------------------------------------

describe("EmbeddedStunServer (live UDP)", () => {
  let server: EmbeddedStunServer;
  let port: number;
  let client: dgram.Socket;

  before(async () => {
    server = new EmbeddedStunServer({ port: 0 });
    port = await server.listen();
    assert.ok(port > 0, "ephemeral port assigned");
    client = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => client.bind(0, "127.0.0.1", resolve));
  });

  after(async () => {
    client.close();
    await server.close();
  });

  it("answers a Binding Request with XOR-MAPPED-ADDRESS matching the client's source port", async () => {
    const clientInfo = client.address();
    assert.equal(typeof clientInfo, "object");
    const clientPort = (clientInfo as { port: number }).port;

    const request = buildBindingRequest();
    const response = await sendAndWait(client, request, port);
    const parsed = parseResponse(response);

    assert.equal(parsed.cls, STUN_CLASS_SUCCESS);
    assert.equal(parsed.method, STUN_METHOD_BINDING);
    assert.ok(parsed.transactionId.equals(request.subarray(8, 20)), "transaction id echoed");

    const xor = parsed.attributes.get(STUN_ATTR_XOR_MAPPED_ADDRESS);
    assert.ok(xor, "XOR-MAPPED-ADDRESS present");
    const decoded = decodeXorMappedAddress(xor!, parsed.transactionId);
    assert.ok(decoded);
    assert.equal(decoded!.port, clientPort, `XOR port ${decoded!.port} must equal client port ${clientPort}`);
    assert.equal(decoded!.address, "127.0.0.1");

    const mapped = parsed.attributes.get(STUN_ATTR_MAPPED_ADDRESS);
    assert.ok(mapped, "MAPPED-ADDRESS present");
    assert.equal(mapped![1], 0x01);
    assert.equal(mapped!.readUInt16BE(2), clientPort);
    assert.equal(`${mapped![4]}.${mapped![5]}.${mapped![6]}.${mapped![7]}`, "127.0.0.1");

    const software = parsed.attributes.get(STUN_ATTR_SOFTWARE);
    assert.ok(software, "SOFTWARE present");
    assert.ok(software!.toString("utf8").includes("YoYo"), "SOFTWARE advertises YoYoRemote");

    const m = server.getMetrics();
    assert.ok(m.requests >= 1);
    assert.ok(m.responses >= 1);
  });

  it("echoes USERNAME when the request carries one", async () => {
    const request = buildBindingRequest({
      extraAttrs: [[STUN_ATTR_USERNAME, Buffer.from("alice", "utf8")]],
    });
    const response = await sendAndWait(client, request, port);
    const parsed = parseResponse(response);
    const echoed = parsed.attributes.get(STUN_ATTR_USERNAME);
    assert.ok(echoed);
    assert.equal(echoed!.toString("utf8"), "alice");
  });

  it("drops datagrams with a bad magic cookie (no reply, counted)", async () => {
    const bad = buildBindingRequest();
    bad.writeUInt32BE(0xdeadbeef, 4);
    const before = server.getMetrics().droppedMalformed;
    const silent = await sendExpectNoReply(client, bad, port);
    assert.equal(silent, true);
    assert.ok(server.getMetrics().droppedMalformed > before);
  });

  it("drops truncated / non-STUN garbage silently", async () => {
    const before = server.getMetrics().droppedMalformed;
    assert.equal(await sendExpectNoReply(client, Buffer.from("hello"), port), true);
    assert.equal(await sendExpectNoReply(client, Buffer.alloc(19), port), true);
    assert.ok(server.getMetrics().droppedMalformed >= before + 2);
  });

  it("drops non-Binding methods and Binding Indications", async () => {
    const indica = Buffer.alloc(20);
    indica.writeUInt16BE(stunMessageType(STUN_METHOD_BINDING, STUN_CLASS_INDICATION), 0);
    indica.writeUInt16BE(0, 2);
    indica.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
    Buffer.from("0123456789ab").copy(indica, 8);
    const before = server.getMetrics().droppedUnknownMethod;
    assert.equal(await sendExpectNoReply(client, indica, port), true);
    assert.ok(server.getMetrics().droppedUnknownMethod > before);
  });

  it("answers 420 Unknown Attribute for unknown comprehension-required attributes", async () => {
    const request = buildBindingRequest({
      extraAttrs: [[0x7777, Buffer.from([1, 2, 3, 4])]],
    });
    const response = await sendAndWait(client, request, port);
    const parsed = parseResponse(response);
    assert.equal(parsed.cls, 0b11, "error response class");
    const err = parsed.attributes.get(STUN_ATTR_ERROR_CODE);
    assert.ok(err);
    assert.equal(err![2] * 100 + err![3], 420);
    const unk = parsed.attributes.get(STUN_ATTR_UNKNOWN_ATTRIBUTES);
    assert.ok(unk);
    assert.equal(unk!.readUInt16BE(0), 0x7777);
  });

  it("still answers known ICE attributes (PRIORITY / USE-CANDIDATE / ICE-CONTROLLED) with success", async () => {
    const prio = Buffer.alloc(4);
    prio.writeUInt32BE(1862270975, 0);
    const request = buildBindingRequest({
      extraAttrs: [
        [0x0024, prio], // PRIORITY (RFC 8445)
        [0x0025, Buffer.alloc(0)], // USE-CANDIDATE
        [0x802a, Buffer.alloc(8)], // ICE-CONTROLLED
        [0x8029, Buffer.alloc(8)], // ICE-CONTROLLING
      ],
    });
    const response = await sendAndWait(client, request, port);
    const parsed = parseResponse(response);
    assert.equal(parsed.cls, STUN_CLASS_SUCCESS);
  });
});

describe("EmbeddedStunServer (lifecycle)", () => {
  it("close() is idempotent and listen() after close() rebinds", async () => {
    const s = new EmbeddedStunServer({ port: 0 });
    const p1 = await s.listen();
    assert.ok(p1 > 0);
    assert.equal(s.isListening, true);
    await s.close();
    assert.equal(s.isListening, false);
    await s.close(); // second close must not throw
    const p2 = await s.listen();
    assert.ok(p2 > 0);
    await s.close();
  });

  it("drops oversized datagrams", async () => {
    const s = new EmbeddedStunServer({ port: 0, maxRequestBytes: 64 });
    const port = await s.listen();
    const c = dgram.createSocket("udp4");
    await new Promise<void>((r) => c.bind(0, "127.0.0.1", r));
    try {
      // Valid header but body pushes the datagram past 64 bytes.
      const big = buildBindingRequest({
        extraAttrs: [[STUN_ATTR_SOFTWARE, Buffer.alloc(80, 0x61)]],
      });
      assert.ok(big.length > 64);
      assert.equal(await sendExpectNoReply(c, big, port), true);
      assert.ok(s.getMetrics().droppedOversized >= 1);
    } finally {
      c.close();
      await s.close();
    }
  });

  it("parseStunMessage rejects TURN ChannelData and DTLS-looking bytes", () => {
    // ChannelNumber 0x4000..0x7FFF has top bits 01 — must not parse as STUN.
    const channelData = Buffer.alloc(4);
    channelData.writeUInt16BE(0x4001, 0);
    channelData.writeUInt16BE(4, 2);
    assert.equal(parseStunMessage(channelData), null);
    // Valid binding request with consistent length parses fine.
    const ok = parseStunMessage(buildBindingRequest());
    assert.ok(ok);
    assert.deepEqual([...ok!.transactionId], [...Buffer.from("0123456789ab")]);
    // Length claiming more than the datagram holds is rejected.
    const lying = buildBindingRequest();
    lying.writeUInt16BE(40, 2);
    assert.equal(parseStunMessage(lying), null);
  });
});

// ---------------------------------------------------------------------------
// TurnCredentialBroker
// ---------------------------------------------------------------------------

describe("TurnCredentialBroker", () => {
  const broker = new TurnCredentialBroker({
    secret: SECRET,
    region: "ap-northeast-2",
    turnUrls: ["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"],
    stunUrls: ["stun:stun.example.com:3478"],
  });
  const NOW_MS = 1_700_000_000_000;
  const NOW_SEC = Math.floor(NOW_MS / 1000);

  it("generates coturn-compatible HMAC-SHA1 credentials", () => {
    const issued = broker.issueCredential("user-42", { ttlSec: 3600, nowMs: NOW_MS });
    assert.equal(issued.username, `${NOW_SEC + 3600}:user-42`);
    const expected = createHmac("sha1", SECRET).update(issued.username, "utf8").digest("base64");
    assert.equal(issued.credential, expected);
    assert.equal(issued.credential, turnCredentialForUsername(SECRET, issued.username));
    assert.equal(issued.expiresAtSec, NOW_SEC + 3600);
    assert.equal(issued.expiresAt, (NOW_SEC + 3600) * 1000);
    const parsed = parseTurnUsername(issued.username);
    assert.equal(parsed!.userId, "user-42");
    assert.equal(parsed!.expiresAtSec, NOW_SEC + 3600);
  });

  it("verifies fresh credentials and rejects expired ones", () => {
    const issued = broker.issueCredential("user-42", { ttlSec: 60, nowMs: NOW_MS });
    assert.equal(broker.verifyCredential(issued.username, issued.credential, NOW_SEC), true);
    assert.equal(broker.verifyCredential(issued.username, issued.credential, NOW_SEC + 59), true);
    // At/after expiry the credential is dead.
    assert.equal(broker.verifyCredential(issued.username, issued.credential, NOW_SEC + 60), false);
    assert.equal(broker.verifyCredential(issued.username, issued.credential, NOW_SEC + 3600), false);
    assert.equal(broker.isUnexpired(issued.username, NOW_SEC + 59), true);
    assert.equal(broker.isUnexpired(issued.username, NOW_SEC + 60), false);
  });

  it("rejects tampered credentials and usernames", () => {
    const issued = broker.issueCredential("user-42", { ttlSec: 3600, nowMs: NOW_MS });
    // Tampered credential (flip last char).
    const tampered =
      issued.credential.slice(0, -1) + (issued.credential.endsWith("A") ? "B" : "A");
    assert.equal(broker.verifyCredential(issued.username, tampered, NOW_SEC), false);
    // Tampered username (different user) with the original credential.
    const forgedUser = issued.username.replace("user-42", "attacker");
    assert.equal(broker.verifyCredential(forgedUser, issued.credential, NOW_SEC), false);
    // Wrong-length credential must not throw (timingSafeEqual guard).
    assert.equal(broker.verifyCredential(issued.username, "short", NOW_SEC), false);
    assert.equal(broker.verifyCredential(issued.username, "", NOW_SEC), false);
    // Malformed usernames.
    assert.equal(broker.verifyCredential("not-a-turn-user", issued.credential, NOW_SEC), false);
    assert.equal(broker.verifyCredential("abc:user-42", issued.credential, NOW_SEC), false);
    assert.equal(broker.verifyCredential(":user-42", issued.credential, NOW_SEC), false);
    assert.equal(broker.verifyCredential(`${NOW_SEC + 3600}:`, issued.credential, NOW_SEC), false);
    assert.equal(parseTurnUsername("1700000000:"), null);
    assert.equal(parseTurnUsername(""), null);
  });

  it("rejects credentials minted under a different secret", () => {
    const other = new TurnCredentialBroker({ secret: "different-secret" });
    const issued = broker.issueCredential("user-42", { ttlSec: 3600, nowMs: NOW_MS });
    assert.equal(other.verifyCredential(issued.username, issued.credential, NOW_SEC), false);
    assert.equal(broker.verifyCredential(issued.username, issued.credential, NOW_SEC), true);
  });

  it("supports previous-secret grace during rotation", () => {
    const oldBroker = new TurnCredentialBroker({ secret: SECRET });
    const oldIssued = oldBroker.issueCredential("user-42", { ttlSec: 3600, nowMs: NOW_MS });
    const rotated = new TurnCredentialBroker({ secret: "new-secret", previousSecret: SECRET });
    assert.equal(rotated.verifyCredential(oldIssued.username, oldIssued.credential, NOW_SEC), true);
    // New credentials use the new secret and fail against the old broker.
    const fresh = rotated.issueCredential("user-42", { ttlSec: 3600, nowMs: NOW_MS });
    assert.equal(oldBroker.verifyCredential(fresh.username, fresh.credential, NOW_SEC), false);
    assert.equal(rotated.verifyCredential(fresh.username, fresh.credential, NOW_SEC), true);
  });

  it("room-scopes credentials when a roomHash is embedded", () => {
    const issued = broker.issueCredential("user-42", { ttlSec: 3600, roomId: ROOM, nowMs: NOW_MS });
    assert.ok(issued.roomHash);
    assert.ok(issued.username.endsWith(`:${issued.roomHash}`));
    assert.equal(broker.verifyCredential(issued.username, issued.credential, NOW_SEC, { roomId: ROOM }), true);
    assert.equal(broker.verifyCredential(issued.username, issued.credential, NOW_SEC, { roomId: "other-room" }), false);
    // Room-scoped credential must not verify for a room-less check that demands a room.
    const plain = broker.issueCredential("user-42", { ttlSec: 3600, nowMs: NOW_MS });
    assert.equal(broker.verifyCredential(plain.username, plain.credential, NOW_SEC, { roomId: ROOM }), false);
  });

  it("clamps TTL into 1..604800 and sanitizes ':' in userIds", () => {
    assert.equal(broker.issueCredential("u", { ttlSec: 10_000_000, nowMs: NOW_MS }).ttlSec, 604800);
    assert.equal(broker.issueCredential("u", { ttlSec: 0, nowMs: NOW_MS }).ttlSec, broker.issueCredential("u", { nowMs: NOW_MS }).ttlSec);
    const colonUser = broker.issueCredential("a:b", { ttlSec: 60, nowMs: NOW_MS });
    assert.equal(colonUser.userId, "a_b");
    assert.equal(parseTurnUsername(colonUser.username)!.userId, "a_b");
    assert.throws(() => broker.issueCredential(""), /userId/);
    assert.throws(() => new TurnCredentialBroker({ secret: "" }), /secret/);
  });

  it("emits protocol-valid rtc.turn.credentials and rtc.ice.config messages", () => {
    const credMsg = broker.toTurnCredentialsMsg("user-42", { ttlSec: 3600, nowMs: NOW_MS });
    assert.ok(P.isRtcTurnCredentialsMsg(credMsg), JSON.stringify(credMsg));
    assert.ok(P.isV9ControlMessage(credMsg));
    assert.equal(credMsg.region, "ap-northeast-2");
    assert.ok(credMsg.urls.some((u) => u.startsWith("turn:")));
    assert.ok(credMsg.urls.some((u) => u.startsWith("turns:")));
    // The embedded username/credential verify against the broker.
    assert.equal(
      broker.verifyCredential(credMsg.username, credMsg.credential, NOW_SEC),
      true,
    );

    const iceMsg = broker.toIceConfigMsg({
      userId: "user-42",
      natType: "symmetric",
      iceTransportPolicy: "relay",
      ttlSec: 3600,
      nowMs: NOW_MS,
    });
    assert.ok(P.isRtcIceConfigMsg(iceMsg), JSON.stringify(iceMsg));
    assert.ok(P.isV9ControlMessage(iceMsg));
    assert.equal(iceMsg.iceTransportPolicy, "relay");
    assert.equal(iceMsg.natType, "symmetric");
    assert.equal(iceMsg.issuedAt, NOW_MS);
    const turnServer = iceMsg.iceServers.find((s) => s.username);
    assert.ok(turnServer, "TURN entry carries ephemeral credentials");
    assert.equal(
      broker.verifyCredential(turnServer!.username!, turnServer!.credential!, NOW_SEC),
      true,
    );
    const stunServer = iceMsg.iceServers.find((s) => s.urls.some((u) => u.startsWith("stun:")));
    assert.ok(stunServer, "STUN entry present without credentials");
    assert.equal(stunServer!.username, undefined);
  });
});

// ---------------------------------------------------------------------------
// NAT matrix policy
// ---------------------------------------------------------------------------

describe("selectIceTransportPolicy (NAT matrix)", () => {
  const cases: Array<{
    local: P.V9NatType;
    remote: P.V9NatType;
    forced?: boolean;
    expect: "all" | "relay";
  }> = [
    { local: "symmetric", remote: "symmetric", expect: "relay" },
    { local: "symmetric", remote: "full_cone", expect: "all" },
    { local: "full_cone", remote: "symmetric", expect: "all" },
    { local: "symmetric", remote: "restricted_cone", expect: "all" },
    { local: "symmetric", remote: "port_restricted", expect: "all" },
    { local: "full_cone", remote: "port_restricted", expect: "all" },
    { local: "open", remote: "open", expect: "all" },
    { local: "unknown", remote: "unknown", expect: "all" },
    { local: "unknown", remote: "symmetric", expect: "all" },
    { local: "port_restricted", remote: "port_restricted", expect: "all" },
    { local: "full_cone", remote: "full_cone", forced: true, expect: "relay" },
    { local: "open", remote: "open", forced: true, expect: "relay" },
  ];

  for (const c of cases) {
    it(`${c.local} × ${c.remote}${c.forced ? " (forced)" : ""} -> ${c.expect}`, () => {
      const policy = selectIceTransportPolicy({
        localNatType: c.local,
        remoteNatType: c.remote,
        forcedRelay: c.forced ?? false,
      });
      assert.equal(policy.iceTransportPolicy, c.expect);
      assert.equal(policy.mustRelay, c.expect === "relay");
    });
  }
});

// ---------------------------------------------------------------------------
// IceTopologyRouter
// ---------------------------------------------------------------------------

describe("IceTopologyRouter", () => {
  it("tracks peers and derives policy per room (symmetric×symmetric -> relay)", () => {
    const router = new IceTopologyRouter();
    let policy = router.registerPeer(ROOM, { peerId: "host-1", natType: "symmetric" });
    assert.equal(policy.iceTransportPolicy, "all"); // remote unknown yet
    policy = router.registerPeer(ROOM, { peerId: "ctrl-1", natType: "symmetric" });
    assert.equal(policy.iceTransportPolicy, "relay");
    assert.equal(router.policyFor(ROOM).iceTransportPolicy, "relay");
    // Updating the remote peer's NAT flips the policy back.
    policy = router.registerPeer(ROOM, { peerId: "ctrl-1", natType: "full_cone" });
    assert.equal(policy.iceTransportPolicy, "all");
    const room = router.getRoom(ROOM)!;
    assert.equal(room.localPeerId, "host-1");
    assert.equal(room.remotePeerId, "ctrl-1");
    // Forced relay overrides everything.
    assert.equal(router.setForcedRelay(ROOM, true).iceTransportPolicy, "relay");
    assert.equal(router.setForcedRelay(ROOM, false).iceTransportPolicy, "all");
  });

  it("relays offer/answer/candidate and tracks signaling state", () => {
    const router = new IceTopologyRouter();
    const seen: string[] = [];
    router.onCallbacks({
      offer: () => seen.push("offer"),
      answer: () => seen.push("answer"),
      candidate: () => seen.push("candidate"),
    });

    const offer = {
      v: 1, type: "rtc.offer", roomId: ROOM,
      sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n", transportPref: "webrtc_dc", mediaUnordered: true,
    };
    assert.ok(router.relayOffer(offer));
    assert.equal(router.getRoom(ROOM)!.state, "gathering");

    const answer = {
      v: 1, type: "rtc.answer", roomId: ROOM,
      sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n", acceptedTransport: "webrtc_dc",
    };
    assert.ok(router.relayAnswer(answer));
    assert.equal(router.getRoom(ROOM)!.state, "checking");

    const candidate = {
      v: 1, type: "rtc.candidate", roomId: ROOM,
      candidate: "candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host",
      sdpMid: "data", sdpMLineIndex: 1, candidateType: "host",
    };
    assert.ok(router.relayCandidate(candidate));
    // End-of-candidates ("") is also relayed.
    assert.ok(router.relayCandidate({ ...candidate, candidate: "" }));
    assert.deepEqual(seen, ["offer", "answer", "candidate", "candidate"]);

    // Invalid messages are NOT forwarded.
    assert.equal(router.relayOffer({ v: 1, type: "rtc.offer", roomId: ROOM, sdp: "", transportPref: "bogus", mediaUnordered: true }), null);
    assert.equal(router.relayCandidate({ v: 2, type: "rtc.candidate", roomId: ROOM, candidate: "", sdpMid: "0", sdpMLineIndex: 0 }), null);
    assert.equal(router.relayAnswer(null), null);
    assert.deepEqual(seen, ["offer", "answer", "candidate", "candidate"]);
  });

  it("relays state/stats/failover, builds valid messages, counts switches", () => {
    const router = new IceTopologyRouter();
    const seen: string[] = [];
    router.onCallbacks({
      state: () => seen.push("state"),
      stats: () => seen.push("stats"),
      failover: () => seen.push("failover"),
    });

    const stateMsg = router.buildStateMsg(ROOM, "connected", "p2p_stun", {
      localType: "host", remoteType: "srflx", protocol: "udp", rttMs: 12.5,
    });
    assert.ok(P.isRtcStateMsg(stateMsg));
    assert.ok(router.relayState(stateMsg));
    assert.equal(router.getRoom(ROOM)!.state, "connected");
    assert.equal(router.getRoom(ROOM)!.activePath, "p2p_stun");
    assert.equal(router.getRoom(ROOM)!.selectedPair!.rttMs, 12.5);

    const stats = {
      v: 1, type: "rtc.stats", roomId: ROOM, rttMs: 18, jitterMs: 2.5, lossPct: 0.4,
      bitrateKbps: 4500, bytesSent: 1000, bytesReceived: 2000, packetsLost: 1,
      candidateType: "relay", activePath: "turn_relay", timestamp: 1_700_000_001_000,
    };
    assert.ok(router.relayStats(stats));
    assert.equal(router.getRoom(ROOM)!.activePath, "turn_relay");

    const failover = router.buildFailoverMsg({
      roomId: ROOM,
      fromPath: "p2p_stun",
      toPath: "turn_relay",
      reason: "loss_spike",
      switchoverMs: 12,
      makeBeforeBreak: true,
    });
    assert.ok(P.isRtcFailoverMsg(failover));
    assert.ok(P.isV9ControlMessage(failover));
    assert.ok(router.relayFailover(failover));
    assert.equal(router.getRoom(ROOM)!.activePath, "turn_relay");
    assert.ok(router.switchCounters.success_switched_cnt >= 1);
    assert.deepEqual(seen, ["state", "stats", "failover"]);

    // Invalid failover (bad enum) is rejected and not forwarded.
    assert.equal(
      router.relayFailover({ ...failover, reason: "exploded" }),
      null,
    );
    assert.deepEqual(seen, ["state", "stats", "failover"]);
  });

  it("feeds live RTT/loss probes into RelayPool and decides failover", () => {
    const pool = new RelayPool({
      nodes: [
        { id: "relay-a", region: "local", host: "a.example:3478", protocol: "ws" },
        { id: "relay-b", region: "local", host: "b.example:3478", protocol: "ws" },
      ],
    });
    const router = new IceTopologyRouter({ relayPool: pool, probeNodeId: "relay-a" });
    router.registerPeer(ROOM, { peerId: "host-1", natType: "full_cone" });
    router.registerPeer(ROOM, { peerId: "ctrl-1", natType: "full_cone" });

    // Healthy probe: recorded (EWMA seed), no failover.
    const healthy = router.recordProbe(ROOM, { rttMs: 20, lossPct: 0.5, nowMs: 1_700_000_000_000 });
    assert.equal(healthy.shouldFailover, false);
    assert.equal(healthy.ok, true);
    const nodeA = () => pool.listNodes().find((n) => n.id === "relay-a")!;
    assert.equal(nodeA().rttMs, 20);
    assert.equal(nodeA().healthy, true);

    // Loss spike over threshold -> failover decision toward ws_relay.
    router.buildStateMsg(ROOM, "connected", "p2p_stun");
    const lossy = router.recordProbe(ROOM, { rttMs: 40, lossPct: 25, nowMs: 1_700_000_001_000 });
    assert.equal(lossy.shouldFailover, true);
    assert.equal(lossy.reason, "loss_spike");
    assert.equal(lossy.toPath, "ws_relay");
    assert.ok(router.switchCounters.attempted_auto_switch_cnt >= 1);

    // Total loss (100%) trips the pool circuit for that node.
    const dead = router.recordProbe(ROOM, { rttMs: 0, lossPct: 100, nowMs: 1_700_000_002_000 });
    assert.equal(dead.ok, false);

    // Stats relay also feeds the pool (relay-b via explicit nodeId override).
    const stats = {
      v: 1, type: "rtc.stats", roomId: ROOM, rttMs: 33, jitterMs: 1, lossPct: 0,
      bitrateKbps: 8000, bytesSent: 1, bytesReceived: 2, packetsLost: 0,
      candidateType: "srflx", activePath: "p2p_stun", timestamp: 1_700_000_003_000,
    };
    assert.ok(router.relayStats(stats));
    assert.equal(pool.listNodes().find((n) => n.id === "relay-a")!.rttMs > 0, true);
  });

  it("unknown rooms default to P2P policy and removeRoom cleans up", () => {
    const router = new IceTopologyRouter();
    assert.equal(router.policyFor("nope").iceTransportPolicy, "all");
    assert.equal(router.getRoom("nope"), undefined);
    router.setNatTypes(ROOM, "symmetric", "symmetric");
    assert.equal(router.policyFor(ROOM).iceTransportPolicy, "relay");
    assert.equal(router.roomCount(), 1);
    assert.equal(router.removeRoom(ROOM), true);
    assert.equal(router.policyFor(ROOM).iceTransportPolicy, "all");
    assert.equal(router.roomCount(), 0);
  });

  it("end-to-end: broker + router produce a relay ICE config for symmetric pairs", () => {
    const broker = new TurnCredentialBroker({ secret: SECRET, region: "local" });
    const router = new IceTopologyRouter();
    router.registerPeer(ROOM, { peerId: "host-1", natType: "symmetric" });
    const policy = router.registerPeer(ROOM, { peerId: "ctrl-1", natType: "symmetric" });
    assert.equal(policy.iceTransportPolicy, "relay");

    const iceCfg = broker.toIceConfigMsg({
      userId: "ctrl-1",
      natType: "symmetric",
      iceTransportPolicy: policy.iceTransportPolicy,
      roomId: ROOM,
    });
    assert.ok(P.isRtcIceConfigMsg(iceCfg));
    assert.equal(iceCfg.iceTransportPolicy, "relay");
    // Credentials are room-scoped: they verify for ROOM but not elsewhere.
    const turnEntry = iceCfg.iceServers.find((s) => s.username)!;
    const nowSec = Math.floor(Date.now() / 1000);
    assert.equal(
      broker.verifyCredential(turnEntry.username!, turnEntry.credential!, nowSec, { roomId: ROOM }),
      true,
    );
    assert.equal(
      broker.verifyCredential(turnEntry.username!, turnEntry.credential!, nowSec, { roomId: "elsewhere" }),
      false,
    );
  });
});
