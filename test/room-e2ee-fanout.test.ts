/**
 * Comprehensive unit and integration tests for room E2EE keys and hub relay fanout:
 *   1. Shared AES-256-GCM room media key wrapping (Node RoomE2eeManager <-> WebCrypto E2eeSession)
 *   2. Member departure forward-secret rotation with 1-epoch grace decryption
 *   3. Single-viewer pairwise backward compatibility
 *   4. Live RelayHub E2E:
 *      - Hub rtc.* signaling gated to active controller (rtc.offer, rtc.candidate, rtc.ice, rtc.standby.*)
 *      - Hub room.members forwarded to room.agent on join, role change, and departure
 *      - Hub viewer e2ee.hello exemption with memberId stamping and unicast e2ee.ack / e2ee.room_key routing
 *      - Multi-viewer single-stream E2EE_WRAPPED binary fanout (joinExisting & guest.join)
 *      - Read-only viewers remain blocked from input, file, tunnel, media.*, host.* messages
 *   5. Agent sendBinary P2P-only (1 member) vs hub WS fanout (2+ members) & controller role-gated WebRTC wiring
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import vm from "node:vm";
import WebSocket from "ws";

import {
  E2eeSession as AgentE2eeSession,
  RoomE2eeManager,
  wrapOutboundYrmFrame,
  unwrapInboundYrmFrame,
  type WrappedRoomKeyPayload,
} from "../packages/agent/src/e2ee.ts";
import {
  decodeMediaFrame,
  encodeMediaFrame,
  ErrorCodes,
  FrameFlags,
  FrameType,
} from "@yoyoremote/protocol";
import { Store } from "../packages/server/src/store.ts";
import { Auth } from "../packages/server/src/auth.ts";
import { RoomRegistry } from "../packages/server/src/rooms.ts";
import { RelayHub } from "../packages/server/src/hub.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

type BrowserE2eeSession = {
  ready: boolean;
  epoch: number;
  roomId: string;
  publicKeyBase64: string | null;
  peerPublicKeyBase64: string | null;
  init(): Promise<{ pubKey: string; sessionId: string } | null>;
  onAck(ack: {
    pubKey: string;
    sessionId?: string;
    roomId?: string;
    roomKeyEpoch?: number;
    wrappedRoomKey?: WrappedRoomKeyPayload;
  }): Promise<boolean>;
  applyRoomKeyUpdate(msg: {
    roomId?: string;
    roomKeyEpoch?: number;
    wrappedRoomKey?: WrappedRoomKeyPayload;
  }): Promise<boolean>;
  rekey(epoch: number, saltHex: string, hkdfInfo?: string): Promise<{ epoch: number; confirmTagHex: string }>;
  computeSasFingerprint(): Promise<{ code: string; hex: string } | null>;
  wrap(innerFrame: Uint8Array, meta?: Record<string, unknown>): Promise<Uint8Array | null>;
  unwrap(payload: Uint8Array): Promise<Uint8Array | null>;
};

function loadBrowserDecoder(): {
  E2eeSession: new () => BrowserE2eeSession;
  cryptoAvailable: boolean;
} {
  const code = readFileSync(resolve(ROOT, "apps/controller/decoder.js"), "utf8");
  const sandbox: Record<string, unknown> = {
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Promise,
    console,
    performance,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "apps/controller/decoder.js" });
  return sandbox.YoYoDecoder as {
    E2eeSession: new () => BrowserE2eeSession;
    cryptoAvailable: boolean;
  };
}

const YoYoDecoder = loadBrowserDecoder();

function makeVideoFrame(roomId: string, seq: number, text: string, keyframe = false): Buffer {
  return encodeMediaFrame({
    type: FrameType.VIDEO_JPEG,
    payload: Buffer.from(text, "utf8"),
    seq,
    timestampMs: 1_700_000_000_000 + seq * 16,
    roomId,
    width: 1280,
    height: 720,
    keyframe,
  });
}

// ---------------------------------------------------------------------------
// 1. Unit tests: RoomE2eeManager <-> WebCrypto E2eeSession
// ---------------------------------------------------------------------------

describe("RoomE2eeManager & WebCrypto E2eeSession (shared room media key + rotation)", () => {
  it("wraps one shared AES-256-GCM room media key per member KEK so all members decrypt a single E2EE_WRAPPED frame", async () => {
    const roomId = "room-shared-key-01";
    const manager = new RoomE2eeManager(roomId);

    const controller = new YoYoDecoder.E2eeSession();
    const viewer1 = new YoYoDecoder.E2eeSession();
    const viewer2 = new YoYoDecoder.E2eeSession();

    const [hCtrl, hV1, hV2] = await Promise.all([controller.init(), viewer1.init(), viewer2.init()]);
    assert.ok(hCtrl && hV1 && hV2);

    const ackCtrl = manager.handleHello("m_ctrl", hCtrl.sessionId, hCtrl.pubKey);
    const ackV1 = manager.handleHello("m_v1", hV1.sessionId, hV1.pubKey);
    const ackV2 = manager.handleHello("m_v2", hV2.sessionId, hV2.pubKey);

    // Distinct ciphertexts per member (unique pairwise KEKs + random IVs)
    assert.notEqual(ackCtrl.wrappedRoomKey.ciphertext, ackV1.wrappedRoomKey.ciphertext);
    assert.notEqual(ackV1.wrappedRoomKey.ciphertext, ackV2.wrappedRoomKey.ciphertext);

    // Cross-member wrapped key must be rejected (wrong KEK)
    const crossOk = await viewer2.onAck({
      roomId,
      pubKey: ackV2.pubKey,
      sessionId: ackV2.sessionId,
      roomKeyEpoch: ackV1.roomKeyEpoch,
      wrappedRoomKey: ackV1.wrappedRoomKey,
    });
    assert.equal(crossOk, false, "viewer2 must not unwrap viewer1's wrappedRoomKey");

    // Tampered roomId AAD must be rejected
    const badRoomOk = await viewer2.onAck({
      roomId: "wrong-room-id",
      pubKey: ackV2.pubKey,
      sessionId: ackV2.sessionId,
      roomKeyEpoch: ackV2.roomKeyEpoch,
      wrappedRoomKey: ackV2.wrappedRoomKey,
    });
    assert.equal(badRoomOk, false, "tampered roomId AAD must fail unwrap");

    // Valid per-member acks succeed
    assert.equal(
      await controller.onAck({
        roomId,
        pubKey: ackCtrl.pubKey,
        sessionId: ackCtrl.sessionId,
        roomKeyEpoch: ackCtrl.roomKeyEpoch,
        wrappedRoomKey: ackCtrl.wrappedRoomKey,
      }),
      true,
    );
    assert.equal(
      await viewer1.onAck({
        roomId,
        pubKey: ackV1.pubKey,
        sessionId: ackV1.sessionId,
        roomKeyEpoch: ackV1.roomKeyEpoch,
        wrappedRoomKey: ackV1.wrappedRoomKey,
      }),
      true,
    );
    assert.equal(
      await viewer2.onAck({
        roomId,
        pubKey: ackV2.pubKey,
        sessionId: ackV2.sessionId,
        roomKeyEpoch: ackV2.roomKeyEpoch,
        wrappedRoomKey: ackV2.wrappedRoomKey,
      }),
      true,
    );

    // SAS fingerprints still match pairwise per member
    assert.deepEqual({ ...(await controller.computeSasFingerprint()) }, ackCtrl.sas);
    assert.deepEqual({ ...(await viewer1.computeSasFingerprint()) }, ackV1.sas);
    assert.deepEqual({ ...(await viewer2.computeSasFingerprint()) }, ackV2.sas);

    // Encrypt ONCE on agent -> all 3 members decrypt the exact same frame
    const inner = makeVideoFrame(roomId, 1, "shared-room-epoch-0", true);
    const wrapped = wrapOutboundYrmFrame(inner, manager);
    const outer = decodeMediaFrame(wrapped);
    assert.ok(outer && outer.type === FrameType.E2EE_WRAPPED);
    assert.ok((outer.flags & FrameFlags.ENCRYPTED) !== 0);
    assert.ok((outer.flags & FrameFlags.KEYFRAME) !== 0);

    for (const [label, peer] of [
      ["controller", controller],
      ["viewer1", viewer1],
      ["viewer2", viewer2],
    ] as const) {
      const plain = await peer.unwrap(outer.payload);
      assert.ok(plain, `${label} must decrypt shared epoch-0 frame`);
      assert.deepEqual(Buffer.from(plain), inner);
    }

    // Controller -> Agent inbound binary frame also decrypts under shared room key
    const ctrlInner = encodeMediaFrame({
      type: FrameType.MEDIA_FEEDBACK,
      payload: Buffer.alloc(0),
      seq: 7,
      timestampMs: 500,
      roomId,
      width: 2,
      height: 0,
    });
    const ctrlWrapped = await controller.wrap(ctrlInner);
    assert.ok(ctrlWrapped);
    const decodedInbound = unwrapInboundYrmFrame(Buffer.from(ctrlWrapped), manager);
    assert.ok(decodedInbound && decodedInbound.type === FrameType.MEDIA_FEEDBACK && decodedInbound.seq === 7);
  });

  it("rotates room media key on member departure with forward secrecy and 1-epoch grace window", async () => {
    const roomId = "room-rotate-grace";
    const manager = new RoomE2eeManager(roomId);

    const controller = new YoYoDecoder.E2eeSession();
    const viewer1 = new YoYoDecoder.E2eeSession();
    const departingViewer = new YoYoDecoder.E2eeSession();

    const [hC, hV1, hV2] = await Promise.all([controller.init(), viewer1.init(), departingViewer.init()]);
    assert.ok(hC && hV1 && hV2);

    const aC = manager.handleHello("m_c", hC.sessionId, hC.pubKey);
    const aV1 = manager.handleHello("m_v1", hV1.sessionId, hV1.pubKey);
    const aV2 = manager.handleHello("m_v2", hV2.sessionId, hV2.pubKey);

    assert.equal(await controller.onAck({ roomId, ...aC }), true);
    assert.equal(await viewer1.onAck({ roomId, ...aV1 }), true);
    assert.equal(await departingViewer.onAck({ roomId, ...aV2 }), true);

    // Frame encrypted at epoch 0 before departure
    const innerE0 = makeVideoFrame(roomId, 10, "in-flight-epoch-0");
    const outerE0 = decodeMediaFrame(wrapOutboundYrmFrame(innerE0, manager))!;

    // Departing viewer leaves -> remove & rotate to epoch 1
    assert.equal(manager.removeMember("m_v2"), true);
    const updatesE1 = manager.rotateRoomKey();
    assert.equal(manager.epoch, 1);
    assert.deepEqual(
      updatesE1.map((u) => u.memberId).sort(),
      ["m_c", "m_v1"],
      "departed member must NOT receive rotated key",
    );

    const uC1 = updatesE1.find((u) => u.memberId === "m_c")!;
    const uV1 = updatesE1.find((u) => u.memberId === "m_v1")!;
    assert.equal(await controller.applyRoomKeyUpdate({ roomId, ...uC1 }), true);
    assert.equal(await viewer1.applyRoomKeyUpdate({ roomId, ...uV1 }), true);
    assert.equal(controller.epoch, 1);
    assert.equal(viewer1.epoch, 1);

    // Duplicate/stale room key update is safely ignored
    assert.equal(await controller.applyRoomKeyUpdate({ roomId, ...uC1 }), false);

    // Departing viewer cannot unwrap controller's update
    assert.equal(await departingViewer.applyRoomKeyUpdate({ roomId, ...uC1 }), false);

    // In-flight epoch-0 frame still decrypts via 1-epoch grace on controller & viewer1
    assert.deepEqual(Buffer.from((await controller.unwrap(outerE0.payload))!), innerE0);
    assert.deepEqual(Buffer.from((await viewer1.unwrap(outerE0.payload))!), innerE0);

    // Epoch-1 frame decrypts for controller & viewer1, FAILS for departed viewer
    const innerE1 = makeVideoFrame(roomId, 11, "post-departure-epoch-1", true);
    const outerE1 = decodeMediaFrame(wrapOutboundYrmFrame(innerE1, manager))!;
    assert.deepEqual(Buffer.from((await controller.unwrap(outerE1.payload))!), innerE1);
    assert.deepEqual(Buffer.from((await viewer1.unwrap(outerE1.payload))!), innerE1);
    assert.equal(
      await departingViewer.unwrap(outerE1.payload),
      null,
      "departed viewer must NOT decrypt epoch-1 frames",
    );

    // Viewer1 also leaves -> rotate to epoch 2 (evicts epoch-0 from prevKey grace)
    assert.equal(manager.removeMember("m_v1"), true);
    const updatesE2 = manager.rotateRoomKey();
    assert.equal(updatesE2.length, 1);
    assert.equal(updatesE2[0].memberId, "m_c");
    assert.equal(await controller.applyRoomKeyUpdate({ roomId, ...updatesE2[0] }), true);
    assert.equal(controller.epoch, 2);

    // Epoch-1 frame still decrypts via prevKey; epoch-0 frame (N-2) now rejected
    assert.deepEqual(Buffer.from((await controller.unwrap(outerE1.payload))!), innerE1);
    assert.equal(await controller.unwrap(outerE0.payload), null, "epoch N-2 must be rejected");
  });

  it("supports controller-initiated HKDF rekey in room-key mode and preserves legacy pairwise mode", async () => {
    const roomId = "room-rekey-compat";
    const manager = new RoomE2eeManager(roomId);
    const ctrl = new YoYoDecoder.E2eeSession();
    const viewer = new YoYoDecoder.E2eeSession();
    const [hC, hV] = await Promise.all([ctrl.init(), viewer.init()]);
    assert.ok(hC && hV);

    assert.equal(await ctrl.onAck({ roomId, ...manager.handleHello("m_c", hC.sessionId, hC.pubKey) }), true);
    assert.equal(await viewer.onAck({ roomId, ...manager.handleHello("m_v", hV.sessionId, hV.pubKey) }), true);

    const saltHex = randomBytes(16).toString("hex");
    const aRes = manager.rekey(1, saltHex, "yoyoremote-room-rekey");
    const cRes = await ctrl.rekey(1, saltHex, "yoyoremote-room-rekey");
    assert.equal(cRes.confirmTagHex, aRes.confirmTagHex, "HKDF confirmTagHex must match in room-key mode");

    // Viewer catches up via wrapped room key update
    const vUpdate = aRes.updates.find((u) => u.memberId === "m_v")!;
    assert.equal(await viewer.applyRoomKeyUpdate({ roomId, ...vUpdate }), true);

    const inner = makeVideoFrame(roomId, 99, "rekeyed-room-frame");
    const outer = decodeMediaFrame(wrapOutboundYrmFrame(inner, manager))!;
    assert.deepEqual(Buffer.from((await ctrl.unwrap(outer.payload))!), inner);
    assert.deepEqual(Buffer.from((await viewer.unwrap(outer.payload))!), inner);

    // Legacy single-viewer pairwise mode (no wrappedRoomKey in ack)
    const legacyBrowser = new YoYoDecoder.E2eeSession();
    const legacyHello = await legacyBrowser.init();
    assert.ok(legacyHello);
    const legacyAgent = AgentE2eeSession.fromHello("legacy-room", legacyHello.sessionId, legacyHello.pubKey);
    assert.equal(await legacyBrowser.onAck({ pubKey: legacyAgent.publicKeyBase64, sessionId: legacyHello.sessionId }), true);
    const legacyInner = makeVideoFrame("legacy-room", 1, "legacy-frame");
    const legacyOuter = decodeMediaFrame(wrapOutboundYrmFrame(legacyInner, legacyAgent))!;
    assert.deepEqual(Buffer.from((await legacyBrowser.unwrap(legacyOuter.payload))!), legacyInner);
  });
});

// ---------------------------------------------------------------------------
// 2. Integration tests: Live RelayHub multi-viewer E2EE + rtc.* gating + fanout
// ---------------------------------------------------------------------------

interface TrackedSocket {
  ws: WebSocket;
  jsonMessages: Array<Record<string, unknown>>;
  binaryMessages: Buffer[];
  waitJson(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  waitBinary(predicate?: (buf: Buffer) => boolean, timeoutMs?: number): Promise<Buffer>;
  sendJson(obj: Record<string, unknown>): void;
  close(): Promise<void>;
}

function connectWs(url: string): Promise<TrackedSocket> {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(url);
    const jsonMessages: Array<Record<string, unknown>> = [];
    const binaryMessages: Buffer[] = [];
    const jsonWaiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];
    const binWaiters: Array<{ pred: (b: Buffer) => boolean; resolve: (b: Buffer) => void }> = [];

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        binaryMessages.push(buf);
        for (let i = binWaiters.length - 1; i >= 0; i--) {
          if (binWaiters[i].pred(buf)) {
            const w = binWaiters.splice(i, 1)[0];
            w.resolve(buf);
          }
        }
        return;
      }
      const msg = JSON.parse(data.toString()) as Record<string, unknown>;
      jsonMessages.push(msg);
      for (let i = jsonWaiters.length - 1; i >= 0; i--) {
        if (jsonWaiters[i].pred(msg)) {
          const w = jsonWaiters.splice(i, 1)[0];
          w.resolve(msg);
        }
      }
    });

    ws.once("open", () => {
      resolvePromise({
        ws,
        jsonMessages,
        binaryMessages,
        waitJson(predicate, timeoutMs = 4000) {
          const existing = jsonMessages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error(`waitJson timed out (${jsonMessages.length} msgs seen: ${jsonMessages.map((m) => String(m.type)).join(",")})`)),
              timeoutMs,
            );
            jsonWaiters.push({
              pred: predicate,
              resolve: (m) => {
                clearTimeout(timer);
                res(m);
              },
            });
          });
        },
        waitBinary(predicate = () => true, timeoutMs = 4000) {
          const existing = binaryMessages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`waitBinary timed out (${binaryMessages.length} bufs seen)`)), timeoutMs);
            binWaiters.push({
              pred: predicate,
              resolve: (b) => {
                clearTimeout(timer);
                res(b);
              },
            });
          });
        },
        sendJson(obj) {
          ws.send(JSON.stringify(obj));
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.once("close", () => res());
            ws.close();
          });
        },
      });
    });
    ws.once("error", reject);
  });
}

describe("Live RelayHub multi-viewer E2EE, rtc.* gating, room.members forwarding, and binary fanout", () => {
  it("gates rtc.* to controller, routes viewer e2ee.hello/ack/room_key unicast, forwards room.members to agent, and fans out E2EE binary frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-room-e2ee-"));
    const store = new Store({ YOYO_DATA_DIR: dir });
    const auth = new Auth(store);
    const rooms = new RoomRegistry();
    const httpServer = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const hub = new RelayHub(httpServer, store, auth, rooms);

    await new Promise<void>((res) => httpServer.listen(0, "127.0.0.1", () => res()));
    const port = (httpServer.address() as { port: number }).port;
    const baseUrl = `ws://127.0.0.1:${port}`;

    // Register user & mint token
    store.createAccount("alice", "RoomE2eePass42!");
    const token = auth.issueToken("alice");

    const sockets: TrackedSocket[] = [];
    try {
      // 1. Connect agent
      const agent = await connectWs(`${baseUrl}/ws/agent`);
      sockets.push(agent);
      agent.sendJson({
        v: 1,
        type: "hello",
        username: "alice",
        password: "RoomE2eePass42!",
        deviceName: "HostBox",
        os: "linux",
      });
      const welcome = await agent.waitJson((m) => m.type === "auth.ok");
      const deviceId = String(welcome.deviceId);
      assert.ok(deviceId);

      // 2. Connect active controller and open room
      const ctrlSock = await connectWs(`${baseUrl}/ws/controller`);
      sockets.push(ctrlSock);
      ctrlSock.sendJson({ v: 1, type: "login", token });
      await ctrlSock.waitJson((m) => m.type === "auth.ok");

      ctrlSock.sendJson({ v: 1, type: "room.join", deviceId, quality: "hd" });
      const roomStart = await agent.waitJson((m) => m.type === "room.request");
      const roomId = String(roomStart.roomId);
      assert.ok(roomId);

      // Agent replies room.ready -> hub sends room.joined (with memberId & role) and forwards room.members to agent
      agent.sendJson({ v: 1, type: "room.ready", roomId, width: 1280, height: 720, fps: 30 });
      const ctrlJoined = await ctrlSock.waitJson((m) => m.type === "room.joined");
      assert.equal(ctrlJoined.role, "controller");
      const ctrlMemberId = String(ctrlJoined.memberId);
      assert.ok(ctrlMemberId);

      const agentMembers1 = await agent.waitJson(
        (m) => m.type === "room.members" && m.count === 1,
      );
      assert.equal((agentMembers1.members as Array<{ id: string }>).length, 1);

      // 3. Attach secondary viewer via joinExisting
      const viewer1Sock = await connectWs(`${baseUrl}/ws/controller`);
      sockets.push(viewer1Sock);
      viewer1Sock.sendJson({ v: 1, type: "login", token });
      await viewer1Sock.waitJson((m) => m.type === "auth.ok");
      viewer1Sock.sendJson({ v: 1, type: "room.join", deviceId, joinExisting: true });

      const v1Joined = await viewer1Sock.waitJson((m) => m.type === "room.joined");
      assert.equal(v1Joined.role, "viewer");
      const v1MemberId = String(v1Joined.memberId);
      assert.ok(v1MemberId && v1MemberId !== ctrlMemberId);

      // Agent receives room.members with count=2
      const agentMembers2 = await agent.waitJson(
        (m) => m.type === "room.members" && m.count === 2,
      );
      assert.equal((agentMembers2.members as Array<{ id: string }>).length, 2);

      // 4. Attach guest viewer via guest.join
      ctrlSock.sendJson({ v: 1, type: "guest.create", deviceId, confirmRequired: false });
      const guestCreated = await ctrlSock.waitJson((m) => m.type === "guest.created");
      const guestSock = await connectWs(`${baseUrl}/ws/controller`);
      sockets.push(guestSock);
      guestSock.sendJson({ v: 1, type: "guest.join", code: String(guestCreated.code), name: "GuestViewer" });

      const guestJoined = await guestSock.waitJson((m) => m.type === "room.joined");
      assert.equal(guestJoined.role, "viewer");
      const guestMemberId = String(guestJoined.memberId);
      assert.ok(guestMemberId);

      const agentMembers3 = await agent.waitJson(
        (m) => m.type === "room.members" && m.count === 3,
      );
      assert.equal((agentMembers3.members as Array<{ id: string }>).length, 3);

      // 5. Gate all rtc.* signaling to active controller
      const agentRtcCountBefore = agent.jsonMessages.filter((m) => String(m.type).startsWith("rtc.")).length;

      viewer1Sock.sendJson({ v: 1, type: "rtc.offer", roomId, sdp: "v=0\r\nviewer-offer", transportPref: "webrtc_dc", mediaUnordered: true });
      const errOffer = await viewer1Sock.waitJson(
        (m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED,
      );
      assert.ok(errOffer);

      viewer1Sock.jsonMessages.length = 0;
      viewer1Sock.sendJson({ v: 1, type: "rtc.ice", roomId, candidate: "candidate:1 1 UDP 1 1.2.3.4 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 });
      await viewer1Sock.waitJson((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED);

      viewer1Sock.jsonMessages.length = 0;
      viewer1Sock.sendJson({ v: 1, type: "rtc.standby.offer", roomId, sdp: "v=0\r\nviewer-standby" });
      await viewer1Sock.waitJson((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED);

      guestSock.sendJson({ v: 1, type: "rtc.candidate", roomId, candidate: "candidate:2 1 UDP 1 1.2.3.4 5001 typ host", sdpMid: "0", sdpMLineIndex: 0 });
      await guestSock.waitJson((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED);

      // Active controller's rtc.offer & rtc.ice & rtc.standby.offer DO reach agent
      ctrlSock.sendJson({ v: 1, type: "rtc.offer", roomId, sdp: "v=0\r\ncontroller-offer", transportPref: "webrtc_dc", mediaUnordered: true });
      const agentOffer = await agent.waitJson((m) => m.type === "rtc.offer");
      assert.equal(agentOffer.sdp, "v=0\r\ncontroller-offer");

      ctrlSock.sendJson({ v: 1, type: "rtc.ice", roomId, candidate: "candidate:ctrl", sdpMid: "0", sdpMLineIndex: 0 });
      const agentIce = await agent.waitJson((m) => m.type === "rtc.ice");
      assert.equal(agentIce.candidate, "candidate:ctrl");

      ctrlSock.sendJson({ v: 1, type: "rtc.standby.offer", roomId, sdp: "v=0\r\ncontroller-standby" });
      const agentStandby = await agent.waitJson((m) => m.type === "rtc.standby.offer");
      assert.equal(agentStandby.sdp, "v=0\r\ncontroller-standby");

      // Confirm ONLY controller's 3 rtc.* messages reached the agent (0 from viewers)
      const agentRtcAfter = agent.jsonMessages.filter((m) => String(m.type).startsWith("rtc."));
      assert.equal(agentRtcAfter.length - agentRtcCountBefore, 3);

      // 6. Verify read-only viewers remain blocked from input, file, tunnel, media.*, host.*
      viewer1Sock.jsonMessages.length = 0;
      viewer1Sock.sendJson({ v: 1, type: "input", roomId, seq: 1, event: { kind: "key", code: "KeyA", down: true } });
      viewer1Sock.sendJson({ v: 1, type: "file.offer", roomId, transferId: "t1", name: "a.txt", path: "/a.txt", direction: "upload", size: 10 });
      viewer1Sock.sendJson({ v: 1, type: "tunnel.open", roomId, tunnelId: "tun1", targetHost: "127.0.0.1", targetPort: 80 });
      viewer1Sock.sendJson({ v: 1, type: "media.codec.select", roomId, codec: "h264" });
      viewer1Sock.sendJson({ v: 1, type: "host.tray.action", deviceId, action: "restart" });
      await viewer1Sock.waitJson((m) => m.type === "error");
      // Also send binary FILE_CHUNK and TUNNEL_DATA from viewer — must be dropped
      const fakeFileChunk = encodeMediaFrame({
        type: FrameType.FILE_CHUNK,
        payload: Buffer.from("forbidden-upload"),
        seq: 1,
        timestampMs: 1,
        roomId,
        width: 1,
        height: 16,
      });
      const fakeTunnel = encodeMediaFrame({
        type: FrameType.TUNNEL_DATA,
        payload: Buffer.from("forbidden-tunnel"),
        seq: 2,
        timestampMs: 2,
        roomId,
        width: 1,
        height: 16,
      });
      viewer1Sock.ws.send(fakeFileChunk, { binary: true });
      viewer1Sock.ws.send(fakeTunnel, { binary: true });

      // 7. E2EE handshake for controller + viewer1 + guest through live hub
      const roomE2ee = new RoomE2eeManager(roomId);
      const ctrlE2ee = new YoYoDecoder.E2eeSession();
      const v1E2ee = new YoYoDecoder.E2eeSession();
      const guestE2ee = new YoYoDecoder.E2eeSession();

      const [hC, hV1, hG] = await Promise.all([ctrlE2ee.init(), v1E2ee.init(), guestE2ee.init()]);
      assert.ok(hC && hV1 && hG);

      ctrlSock.sendJson({ v: 1, type: "e2ee.hello", roomId, pubKey: hC.pubKey, sessionId: hC.sessionId });
      viewer1Sock.sendJson({ v: 1, type: "e2ee.hello", roomId, pubKey: hV1.pubKey, sessionId: hV1.sessionId });
      guestSock.sendJson({ v: 1, type: "e2ee.hello", roomId, pubKey: hG.pubKey, sessionId: hG.sessionId });

      // Agent receives all 3 e2ee.hello messages stamped with each sender's memberId
      const [helloC, helloV1, helloG] = await Promise.all([
        agent.waitJson((m) => m.type === "e2ee.hello" && m.memberId === ctrlMemberId),
        agent.waitJson((m) => m.type === "e2ee.hello" && m.memberId === v1MemberId),
        agent.waitJson((m) => m.type === "e2ee.hello" && m.memberId === guestMemberId),
      ]);

      // Agent replies with unicast e2ee.ack per member
      for (const h of [helloC, helloV1, helloG]) {
        const res = roomE2ee.handleHello(String(h.memberId), String(h.sessionId), String(h.pubKey));
        agent.sendJson({
          v: 1,
          type: "e2ee.ack",
          roomId,
          memberId: res.memberId,
          pubKey: res.pubKey,
          sessionId: res.sessionId,
          roomKeyEpoch: res.roomKeyEpoch,
          wrappedRoomKey: res.wrappedRoomKey,
        });
      }

      const [ackC, ackV1, ackG] = await Promise.all([
        ctrlSock.waitJson((m) => m.type === "e2ee.ack"),
        viewer1Sock.waitJson((m) => m.type === "e2ee.ack"),
        guestSock.waitJson((m) => m.type === "e2ee.ack"),
      ]);

      // Unicast verification: each socket received ONLY its own e2ee.ack
      assert.equal(ackC.memberId, ctrlMemberId);
      assert.equal(ackV1.memberId, v1MemberId);
      assert.equal(ackG.memberId, guestMemberId);
      assert.equal(ctrlSock.jsonMessages.filter((m) => m.type === "e2ee.ack").length, 1);
      assert.equal(viewer1Sock.jsonMessages.filter((m) => m.type === "e2ee.ack").length, 1);
      assert.equal(guestSock.jsonMessages.filter((m) => m.type === "e2ee.ack").length, 1);

      assert.equal(await ctrlE2ee.onAck(ackC as Parameters<BrowserE2eeSession["onAck"]>[0]), true);
      assert.equal(await v1E2ee.onAck(ackV1 as Parameters<BrowserE2eeSession["onAck"]>[0]), true);
      assert.equal(await guestE2ee.onAck(ackG as Parameters<BrowserE2eeSession["onAck"]>[0]), true);

      // 8. Single E2EE_WRAPPED binary frame sent by agent -> hub fans out to all 3 -> all 3 decrypt!
      const innerE0 = makeVideoFrame(roomId, 100, "live-multi-viewer-frame-0", true);
      const wireE0 = wrapOutboundYrmFrame(innerE0, roomE2ee);
      agent.ws.send(wireE0, { binary: true });

      const [binC0, binV10, binG0] = await Promise.all([
        ctrlSock.waitBinary((b) => decodeMediaFrame(b)?.seq === 100),
        viewer1Sock.waitBinary((b) => decodeMediaFrame(b)?.seq === 100),
        guestSock.waitBinary((b) => decodeMediaFrame(b)?.seq === 100),
      ]);

      for (const [label, bin, sess] of [
        ["controller", binC0, ctrlE2ee],
        ["viewer1", binV10, v1E2ee],
        ["guest", binG0, guestE2ee],
      ] as const) {
        const outer = decodeMediaFrame(bin);
        assert.ok(outer && outer.type === FrameType.E2EE_WRAPPED);
        const plain = await sess.unwrap(outer.payload);
        assert.ok(plain, `${label} must decrypt fanned-out E2EE frame`);
        assert.deepEqual(Buffer.from(plain), innerE0);
      }

      // 9. Guest disconnects -> hub forwards room.members (count=2) to agent -> agent rotates key & sends unicast e2ee.room_key
      await guestSock.close();
      await agent.waitJson(
        (m) =>
          m.type === "room.members" &&
          m.count === 2 &&
          !(m.members as Array<{ id: string }>).some((x) => x.id === guestMemberId),
      );
      roomE2ee.removeMember(guestMemberId);
      const updates = roomE2ee.rotateRoomKey();
      for (const u of updates) {
        agent.sendJson({
          v: 1,
          type: "e2ee.room_key",
          roomId,
          memberId: u.memberId,
          sessionId: u.sessionId,
          roomKeyEpoch: u.roomKeyEpoch,
          wrappedRoomKey: u.wrappedRoomKey,
        });
      }

      const [rkC, rkV1] = await Promise.all([
        ctrlSock.waitJson((m) => m.type === "e2ee.room_key"),
        viewer1Sock.waitJson((m) => m.type === "e2ee.room_key"),
      ]);
      assert.equal(rkC.memberId, ctrlMemberId);
      assert.equal(rkV1.memberId, v1MemberId);
      assert.equal(await ctrlE2ee.applyRoomKeyUpdate(rkC as Parameters<BrowserE2eeSession["applyRoomKeyUpdate"]>[0]), true);
      assert.equal(await v1E2ee.applyRoomKeyUpdate(rkV1 as Parameters<BrowserE2eeSession["applyRoomKeyUpdate"]>[0]), true);

      // Post-rotation frame decrypts for controller & viewer1, fails for departed guest
      const innerE1 = makeVideoFrame(roomId, 101, "live-post-rotation-frame-1", true);
      const wireE1 = wrapOutboundYrmFrame(innerE1, roomE2ee);
      agent.ws.send(wireE1, { binary: true });

      const [binC1, binV11] = await Promise.all([
        ctrlSock.waitBinary((b) => decodeMediaFrame(b)?.seq === 101),
        viewer1Sock.waitBinary((b) => decodeMediaFrame(b)?.seq === 101),
      ]);
      const outerE1 = decodeMediaFrame(binC1)!;
      assert.deepEqual(Buffer.from((await ctrlE2ee.unwrap(outerE1.payload))!), innerE1);
      assert.deepEqual(Buffer.from((await v1E2ee.unwrap(decodeMediaFrame(binV11)!.payload))!), innerE1);
      assert.equal(await guestE2ee.unwrap(outerE1.payload), null, "departed guest must fail to decrypt rotated frame");

      // Verify none of the blocked viewer commands ever reached the agent
      const forbiddenTypes = new Set(["input", "file.offer", "tunnel.open", "media.codec.select", "host.tray.action"]);
      assert.equal(
        agent.jsonMessages.filter((m) => forbiddenTypes.has(String(m.type))).length,
        0,
        "no blocked viewer messages may reach agent",
      );
      assert.equal(agent.binaryMessages.length, 0, "no blocked viewer binary frames may reach agent");
    } finally {
      await Promise.all(sockets.map((s) => s.close()));
      hub.wss.close();
      store.close();
      await new Promise<void>((res) => httpServer.close(() => res()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Agent sendBinary P2P-only vs Hub WS fanout & Controller role-gated WebRTC
// ---------------------------------------------------------------------------

describe("Agent P2P-vs-fanout dispatch and Controller role-gated WebRTC contracts", () => {
  it("gates agent sendBinary P2P-only offload on roomMemberCount <= 1 and handles room.members updates", () => {
    const agentSrc = readFileSync(resolve(ROOT, "packages/agent/src/index.ts"), "utf8");
    const sendBinIdx = agentSrc.indexOf("function sendBinary(");
    assert.ok(sendBinIdx !== -1);
    const sendBinBody = agentSrc.slice(sendBinIdx, sendBinIdx + 1600);
    assert.ok(
      sendBinBody.includes("const allowP2pOffload = roomMemberCount <= 1;"),
      "sendBinary must gate P2P-only offload on roomMemberCount <= 1",
    );
    assert.ok(
      sendBinBody.includes("if (allowP2pOffload &&"),
      "sendBinary must skip peer.sendMedia when 2+ members are in the room",
    );

    const membersIdx = agentSrc.indexOf('case "room.members":');
    assert.ok(membersIdx !== -1, "agent must handle room.members updates");
    const membersBody = agentSrc.slice(membersIdx, membersIdx + 2000);
    assert.ok(membersBody.includes("e2ee.rotateRoomKey()"), "agent must rotate room key on member departure");
    assert.ok(membersBody.includes("sendRoomKeyUpdates("), "agent must deliver wrapped key updates on rotation");
    assert.ok(membersBody.includes("roomMemberCount = nextCount"), "agent must update roomMemberCount");
  });

  it("gates controller WebRTC initiation on active controller role and handles e2ee.room_key updates", () => {
    const appSrc = readFileSync(resolve(ROOT, "apps/controller/app.js"), "utf8");
    assert.ok(appSrc.includes("function isActiveController()"), "app.js must define isActiveController()");
    assert.ok(appSrc.includes('state.memberRole !== "viewer"'), "isActiveController must exclude viewers");
    assert.ok(appSrc.includes('case "e2ee.room_key":'), "app.js must handle e2ee.room_key rotation messages");
    assert.ok(appSrc.includes("applyRoomKeyUpdate(msg)"), "app.js must apply wrapped room key updates");

    const startV9Idx = appSrc.indexOf("function startV9WebRtc()");
    assert.ok(startV9Idx !== -1);
    const startV9Body = appSrc.slice(startV9Idx, startV9Idx + 350);
    assert.ok(startV9Body.includes("isActiveController()"), "startV9WebRtc must check isActiveController()");

    const startP2pIdx = appSrc.indexOf("async function startP2pOnce(");
    assert.ok(startP2pIdx !== -1);
    const startP2pBody = appSrc.slice(startP2pIdx, startP2pIdx + 250);
    assert.ok(startP2pBody.includes("isActiveController()"), "startP2pOnce must check isActiveController()");
  });
});
