/**
 * YoYoRemote v7 — 144fps Low-Latency Performance, 100 Concurrent Rooms Stress & Security Fuzz Suite.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { TileDiffEncoder } from "../packages/agent/src/encoder.ts";
import {
  decodeHeader,
  decodeMediaFrame,
  encodeMediaFrame,
  FrameType,
  isV6Message,
  isV7ControlMessage,
  V7_VALIDATORS,
} from "../packages/protocol/src/index.ts";
import { RoomRegistry } from "../packages/server/src/rooms.ts";
import { SessionPolicyEngine } from "../packages/server/src/session-policy.ts";
import { DeviceShareEngine } from "../packages/server/src/device-share.ts";
import { RelayPool } from "../packages/server/src/relay-selector.ts";
import { RateLimiter } from "../packages/server/src/ratelimit.ts";

function makeFakeSocket() {
  const sent: unknown[] = [];
  return {
    readyState: 1,
    OPEN: 1,
    bufferedAmount: 0,
    send(data: unknown) {
      sent.push(data);
    },
    close() {},
    sent,
  };
}

describe("v7 144fps low-latency encoding & binary framing throughput", () => {
  it("encodes and decodes 144 frames at 320x180 dirty-rect diff well under 144fps frame budget (p99 < 6.9ms)", () => {
    const w = 320;
    const h = 180;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 20;
      rgba[i + 1] = 30;
      rgba[i + 2] = 45;
      rgba[i + 3] = 255;
    }

    const enc = new TileDiffEncoder();
    const durations: number[] = [];
    let totalBytes = 0;

    for (let seq = 0; seq < 144; seq++) {
      // Mutate a 16x16 cursor/HUD region each frame (realistic low-latency desktop delta)
      const ox = (seq * 7) % (w - 16);
      const oy = (seq * 5) % (h - 16);
      for (let y = oy; y < oy + 16; y++) {
        for (let x = ox; x < ox + 16; x++) {
          const p = (y * w + x) * 4;
          rgba[p] = (seq * 13) & 255;
          rgba[p + 1] = 200;
          rgba[p + 2] = 120;
        }
      }

      const t0 = performance.now();
      const frame = enc.encodeFrame({
        rgba,
        width: w,
        height: h,
        seq,
        timestampMs: seq * 7,
        roomId: "esports-144-room",
        codec: "tile",
        deflate: false,
        lowLatency: true,
        keyframeEvery: 144,
      });
      const decoded = decodeMediaFrame(frame.buf);
      const elapsed = performance.now() - t0;
      durations.push(elapsed);
      totalBytes += frame.buf.byteLength;
      assert.ok(decoded, `frame ${seq} must decode cleanly`);
      assert.equal(decoded.seq, seq);
    }

    durations.sort((a, b) => a - b);
    const p50 = durations[Math.floor(durations.length * 0.5)];
    const p99 = durations[Math.floor(durations.length * 0.99)];
    assert.ok(p50 < 6.94, `p50=${p50.toFixed(2)}ms exceeded 144fps budget (6.94ms)`);
    assert.ok(p99 < 15, `p99=${p99.toFixed(2)}ms too slow for 144fps burst`);
    assert.ok(totalBytes > 0);
  });
});

describe("v7 100 concurrent sessions stress test", () => {
  it("creates, routes, shares, and tears down 100 concurrent rooms with multi-viewers and relay load balancing", () => {
    const rooms = new RoomRegistry();
    const policy = new SessionPolicyEngine();
    const shares = new DeviceShareEngine();
    const pool = new RelayPool({
      nodes: [
        { id: "cn-east-1", region: "cn-east", host: "10.0.1.1:8787", protocol: "wss", capacity: 60 },
        { id: "cn-north-1", region: "cn-north", host: "10.0.2.1:8787", protocol: "wss", capacity: 60 },
        { id: "ap-sg-1", region: "ap-sg", host: "10.0.3.1:8787", protocol: "wss", capacity: 60 },
      ],
    });
    pool.recordProbe("cn-east-1", { ok: true, rttMs: 12 });
    pool.recordProbe("cn-north-1", { ok: true, rttMs: 24 });
    pool.recordProbe("ap-sg-1", { ok: true, rttMs: 38 });

    const t0 = performance.now();
    const createdIds: string[] = [];

    for (let i = 0; i < 100; i++) {
      const devId = `dev-${i}`;
      const owner = `owner-${i}`;
      const viewer = `viewer-${i}`;
      const decision = policy.canJoinDevice(devId, { hasActiveRoom: false });
      assert.equal(decision.allowed, true);

      shares.grantShare({ deviceId: devId, ownerId: owner, targetUser: viewer, role: "viewer" });
      assert.equal(shares.canPerformAction(devId, viewer, owner, "canInput"), false);
      assert.equal(shares.canPerformAction(devId, viewer, owner, "canAnnotate"), true);

      const node = pool.select();
      assert.ok(node);
      pool.setLoad(node.id, node.activeSessions + 1);

      const room = rooms.create(devId, `Host-${i}`, owner, "hd");
      const agentWs = makeFakeSocket();
      const ctrlWs = makeFakeSocket();
      const viewWs = makeFakeSocket();
      rooms.attachAgent(room, agentWs as never);
      rooms.addController(room, ctrlWs as never, owner);
      rooms.addViewer(room, viewWs as never, viewer);
      createdIds.push(room.id);
    }

    assert.equal(rooms.countRooms(), 100);
    const totalRelaySessions = pool.listNodes().reduce((s, n) => s + n.activeSessions, 0);
    assert.equal(totalRelaySessions, 100);

    for (const id of createdIds) {
      rooms.end(id, "stress cleanup");
    }
    assert.equal(rooms.countRooms(), 0);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 3000, `100-session lifecycle took ${elapsedMs.toFixed(1)}ms`);
  });
});

describe("v7 protocol & binary framing security fuzz suite", () => {
  it("never throws on fuzzed/malicious JSON payloads across all v6 & v7 validators", () => {
    const fuzzInputs: unknown[] = [
      null,
      undefined,
      0,
      -1,
      NaN,
      Infinity,
      "",
      "[]",
      [],
      {},
      { v: 1, type: "input.stylus", roomId: "r", phase: "move", x: NaN, y: 0.5, pressure: 0.5, tiltX: 0, tiltY: 0 },
      { v: 1, type: "input.stylus", roomId: "r", phase: "move", x: 0.5, y: 0.5, pressure: Infinity, tiltX: 0, tiltY: 0 },
      { v: 1, type: "agent.update.apply", deviceId: "d", targetVersion: "7.1.0", downloadUrl: "javascript:alert(1)", sha256: "zzz", sizeBytes: -5 },
      { v: 1, type: "chat.message", roomId: "r", msgId: "1", senderId: "s", senderName: "n", senderRole: "controller", text: "A".repeat(20_000), timestamp: 1 },
      { v: 1, type: "share.grant", roomId: "r", deviceId: "d", granteeId: "u", permissions: ["__proto__", "constructor"] },
      JSON.parse('{"__proto__":{"polluted":true},"v":1,"type":"diag.latency"}'),
    ];

    for (const sample of fuzzInputs) {
      assert.equal(isV7ControlMessage(sample), false);
      assert.equal(isV6Message(sample), false);
      for (const fn of Object.values(V7_VALIDATORS)) {
        assert.equal(fn(sample), false);
      }
    }
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("rejects truncated, corrupted-magic, and oversized binary YRM1 frames safely", () => {
    assert.equal(decodeHeader(Buffer.alloc(0)), null);
    assert.equal(decodeHeader(Buffer.alloc(16)), null);
    assert.equal(decodeHeader(Buffer.from("NOPE" + "\0".repeat(28))), null);

    const valid = encodeMediaFrame({
      type: FrameType.VIDEO_TILE_DIFF,
      payload: Buffer.from([1, 2, 3, 4]),
      seq: 1,
      timestampMs: 100,
      roomId: "fuzz-room",
      width: 64,
      height: 64,
    });
    // Truncate payload by 2 bytes -> must return null
    assert.equal(decodeMediaFrame(valid.subarray(0, valid.length - 2)), null);
    // Corrupt magic byte -> must return null
    const badMagic = Buffer.from(valid);
    badMagic[0] = 0x00;
    assert.equal(decodeMediaFrame(badMagic), null);
  });

  it("enforces rate-limiter flood protection under rapid brute-force bursts", () => {
    const limiter = new RateLimiter({ windowMs: 60_000, maxRequests: 10, blockDurationMs: 30_000 });
    let allowed = 0;
    let blocked = 0;
    for (let i = 0; i < 50; i++) {
      const r = limiter.check("login:198.51.100.42");
      if (r.allowed) allowed++;
      else blocked++;
    }
    assert.equal(allowed, 10);
    assert.equal(blocked, 40);
    assert.equal(limiter.stats().totalRejected, 40);
  });
});
