import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import http from "node:http";
import { WebSocket } from "ws";

import {
  encodeMediaFrame,
  FrameType,
  roomIdHash,
} from "../packages/protocol/src/index.ts";
import { QosEngine } from "../packages/agent/src/qos.ts";
import { XorFecEngine } from "../packages/agent/src/v8-codec-fec.ts";
import { InterleavedFecCodec } from "../packages/agent/src/v9-weaknet-harness.ts";
import { GccRateController } from "../packages/agent/src/v11-chroma444-abr.ts";
import { createRelayEngine } from "../packages/server/src/v14-relay-engine.ts";
import { Store } from "../packages/server/src/store.ts";
import { Auth } from "../packages/server/src/auth.ts";
import { RoomRegistry } from "../packages/server/src/rooms.ts";
import { Hub } from "../packages/server/src/hub.ts";

function loadYoYoDecoder() {
  const code = readFileSync("apps/controller/decoder.js", "utf8");
  const sandbox: Record<string, unknown> = {
    console,
    Date,
    Math,
    Map,
    Set,
    Uint8Array,
    Uint8ClampedArray,
    Int32Array,
    Uint32Array,
    DataView,
    ArrayBuffer,
    TextDecoder,
    TextEncoder,
    ImageData: class MockImageData {
      data: Uint8ClampedArray;
      width: number;
      height: number;
      constructor(data: Uint8ClampedArray, width: number, height: number) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    },
    performance,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "apps/controller/decoder.js" });
  return sandbox.YoYoDecoder as any;
}
const YoYoDecoder = loadYoYoDecoder();

function makeMockCanvas() {
  return {
    width: 0,
    height: 0,
    getContext: () => ({
      putImageData: () => {},
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    }),
  };
}

function makeRgbaWireFrame(seq: number, roomId: string, fillByte: number): Buffer {
  // 2x2 RGBA = 16 bytes
  const payload = Buffer.alloc(16, fillByte & 0xff);
  return encodeMediaFrame({
    type: FrameType.VIDEO_RGBA,
    payload,
    seq,
    timestampMs: 1000 + seq * 33,
    roomId,
    width: 2,
    height: 2,
    keyframe: seq === 1,
    lowLatency: true,
  });
}

describe("1. Controller FrameDecoder: sequence tracking, loss telemetry, NACK/PLI, and FEC recovery", () => {
  test("tracks sequence gaps, reports non-zero rolling lossRate/lostPackets/totalPackets, and emits throttled NACK", () => {
    const nacks: number[][] = [];
    const plis: Array<{ gap: number; seq: number }> = [];
    const decoder = new YoYoDecoder.FrameDecoder({
      nackMinIntervalMs: 50,
      pliMinIntervalMs: 600,
      maxRecoveryWindow: 16,
      onNackNeeded: (seqs: number[]) => nacks.push(seqs),
      onPliNeeded: (info: { gap: number; seq: number }) => plis.push(info),
    });

    const roomId = "room-ctrl-loss";
    // Send seqs 1, 2, (drop 3, 4), 5, 6
    decoder.feed(makeRgbaWireFrame(1, roomId, 11));
    decoder.feed(makeRgbaWireFrame(2, roomId, 22));
    decoder.feed(makeRgbaWireFrame(5, roomId, 55));
    decoder.feed(makeRgbaWireFrame(6, roomId, 66));

    assert.equal(nacks.length, 1, "should emit one throttled NACK batch for missing seqs");
    assert.deepEqual(Array.from(nacks[0]!), [3, 4]);
    assert.equal(plis.length, 0, "small gap within recovery window should not trigger PLI");

    const stats = decoder.consumeLossStats();
    assert.equal(stats.receivedPackets, 4);
    assert.equal(stats.lostPackets, 2);
    assert.equal(stats.totalPackets, 6);
    assert.ok(Math.abs(stats.lossRate - 2 / 6) < 1e-6, `expected lossRate ~0.333, got ${stats.lossRate}`);

    // Clean next interval reports 0 loss
    decoder.feed(makeRgbaWireFrame(7, roomId, 77));
    decoder.feed(makeRgbaWireFrame(8, roomId, 88));
    const clean = decoder.consumeLossStats();
    assert.equal(clean.lostPackets, 0);
    assert.equal(clean.receivedPackets, 2);
    assert.equal(clean.totalPackets, 2);
    assert.equal(clean.lossRate, 0);
  });

  test("emits throttled PLI when sequence gap exceeds recovery window", () => {
    const plis: Array<{ gap: number; seq: number }> = [];
    const decoder = new YoYoDecoder.FrameDecoder({
      maxRecoveryWindow: 8,
      pliMinIntervalMs: 600,
      onPliNeeded: (info: { gap: number; seq: number }) => plis.push(info),
    });

    const roomId = "room-ctrl-pli";
    decoder.feed(makeRgbaWireFrame(1, roomId, 1));
    // Jump by 20 (> maxRecoveryWindow=8) -> PLI
    decoder.feed(makeRgbaWireFrame(22, roomId, 22));
    // Immediate second big jump within 600ms -> throttled
    decoder.feed(makeRgbaWireFrame(50, roomId, 50));

    assert.equal(plis.length, 1, "PLI must be throttled by pliMinIntervalMs");
    assert.equal(plis[0]!.gap, 20);
    assert.equal(plis[0]!.seq, 22);
  });

  test("reconstructs a dropped frame from flat XorFecEngine FEC_REPAIR and reinjects into _decodeVideo", () => {
    const decodedSeqs: number[] = [];
    const decoder = new YoYoDecoder.FrameDecoder({
      canvas: makeMockCanvas(),
      onDecoded: (frame: { seq: number }) => decodedSeqs.push(frame.seq),
    });

    const roomId = "room-ctrl-fec-flat";
    const fec = new XorFecEngine({ groupSize: 4 });
    const frames = [1, 2, 3, 4].map((s) => makeRgbaWireFrame(s, roomId, s * 10));
    const repair = fec.encodeGroup(frames.map((buf, i) => ({ seq: i + 1, data: buf })));
    assert.ok(repair, "repair should be produced");
    const repairWire = fec.encodeRepairFrame(repair!, { seq: 99, timestampMs: 2000, roomId });

    // Deliver frames 1, 2, 4 (drop frame 3)
    decoder.feed(frames[0]!);
    decoder.feed(frames[1]!);
    decoder.feed(frames[3]!);
    assert.deepEqual(decodedSeqs, [1, 2, 4]);

    // Wire onMediaFeedback -> recoverFromFecRepair (same as app.js)
    decoder.onMediaFeedback = (fb: unknown) => {
      decoder.recoverFromFecRepair(fb);
    };
    decoder.feed(repairWire);

    assert.equal(decoder.fecRecovered, 1, "one missing frame must be recovered via FEC");
    assert.deepEqual(decodedSeqs, [1, 2, 4, 3], "recovered frame 3 must be reinjected into _decodeVideo");
    assert.equal(decoder.frames, 4);
  });

  test("reconstructs a dropped frame from unified InterleavedFecCodec FEC_REPAIR (stride > 1)", () => {
    const decodedSeqs: number[] = [];
    const decoder = new YoYoDecoder.FrameDecoder({
      canvas: makeMockCanvas(),
      onDecoded: (frame: { seq: number }) => decodedSeqs.push(frame.seq),
    });
    decoder.onMediaFeedback = (fb: unknown) => {
      decoder.recoverFromFecRepair(fb);
    };

    const roomId = "room-ctrl-fec-interleaved";
    const sharedXor = new XorFecEngine({ groupSize: 4 });
    const codec = new InterleavedFecCodec({ interleaveDepth: 2, groupSize: 4, engine: sharedXor });

    // Generate 8 consecutive frames (seq 1..8); interleaveDepth=2 creates
    // subgroup 1: [1, 3, 5, 7] and subgroup 0: [2, 4, 6, 8].
    const wireFrames: Buffer[] = [];
    const repairWireFrames: Buffer[] = [];
    for (let seq = 1; seq <= 8; seq++) {
      const wire = makeRgbaWireFrame(seq, roomId, seq * 7);
      wireFrames.push(wire);
      const repairs = codec.encodePackets([{ seq, data: wire }]);
      for (const rec of repairs) {
        const frame = sharedXor.encodeRepairFrame(
          {
            baseSeq: rec.baseSeq,
            groupSize: rec.groupSize,
            repairIdx: rec.repair.repairIdx,
            parity: rec.repair.parity,
            lengths: rec.repair.lengths,
            maxLen: rec.repair.maxLen,
          },
          { seq: 1000 + seq, timestampMs: 3000 + seq, roomId, extra: codec.interleaveDepth },
        );
        repairWireFrames.push(frame);
      }
    }

    assert.equal(repairWireFrames.length, 2, "unified codec emits exactly one repair per subgroup (no duplicates)");

    // Drop seq 5 (from subgroup [1, 3, 5, 7])
    for (let i = 0; i < wireFrames.length; i++) {
      if (i + 1 === 5) continue;
      decoder.feed(wireFrames[i]!);
    }
    assert.ok(!decodedSeqs.includes(5));

    // Deliver the interleaved FEC_REPAIR frames
    for (const rf of repairWireFrames) decoder.feed(rf);

    assert.equal(decoder.fecRecovered, 1, "interleaved FEC must recover dropped seq 5");
    assert.ok(decodedSeqs.includes(5), "recovered seq 5 must be decoded");
    assert.equal(decoder.frames, 8);
  });

  test("preserves E2EE wire-payload safety during FEC recovery", async () => {
    const decodedSeqs: number[] = [];
    const unwrappedPayloads: number[] = [];
    const fakeE2ee = {
      ready: true,
      async unwrap(payload: Uint8Array) {
        // Simple XOR-0x5A mock cipher for deterministic test
        const plain = new Uint8Array(payload.length);
        for (let i = 0; i < payload.length; i++) plain[i] = payload[i]! ^ 0x5a;
        unwrappedPayloads.push(plain.length);
        return plain;
      },
    };
    const wrapMock = (inner: Buffer, seq: number, roomId: string): Buffer => {
      const enc = Buffer.alloc(inner.length);
      for (let i = 0; i < inner.length; i++) enc[i] = inner[i]! ^ 0x5a;
      return encodeMediaFrame({
        type: FrameType.E2EE_WRAPPED,
        payload: enc,
        seq,
        timestampMs: 5000 + seq,
        roomId,
        width: 2,
        height: 2,
        keyframe: seq === 1,
        lowLatency: true,
      });
    };

    const decoder = new YoYoDecoder.FrameDecoder({
      canvas: makeMockCanvas(),
      e2ee: fakeE2ee,
      onDecoded: (frame: { seq: number }) => decodedSeqs.push(frame.seq),
    });
    decoder.onMediaFeedback = (fb: unknown) => {
      decoder.recoverFromFecRepair(fb);
    };

    const roomId = "room-e2ee-fec";
    const fec = new XorFecEngine({ groupSize: 3 });
    const wrapped = [1, 2, 3].map((s) => wrapMock(makeRgbaWireFrame(s, roomId, s * 15), s, roomId));
    const repair = fec.encodeGroup(wrapped.map((buf, i) => ({ seq: i + 1, data: buf })));
    const repairWire = fec.encodeRepairFrame(repair!, { seq: 50, timestampMs: 6000, roomId });

    // Deliver wrapped frames 1 and 3 (drop 2)
    decoder.feed(wrapped[0]!);
    decoder.feed(wrapped[2]!);
    decoder.feed(repairWire);

    // Let async unwrap promises settle
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(decoder.fecRecovered, 1);
    assert.ok(decodedSeqs.includes(2), "recovered E2EE_WRAPPED frame 2 must be unwrapped and decoded");
    assert.equal(unwrappedPayloads.length, 3);
  });

  test("controller app.js wires loss telemetry, NACK/PLI, and FEC recovery", () => {
    const src = readFileSync("apps/controller/app.js", "utf8");
    assert.ok(src.includes("lossRate: lossStats.lossRate"), "app.js must send dynamic lossRate from decoder in media.feedback");
    assert.ok(src.includes("lostPackets: lossStats.lostPackets"), "app.js must send lostPackets in media.feedback");
    assert.ok(src.includes("totalPackets: lossStats.totalPackets"), "app.js must send totalPackets in media.feedback");
    assert.ok(src.includes("consumeLossStats"), "app.js must read rolling loss stats from decoder");
    assert.ok(src.includes('type: "media.nack"'), "app.js must emit media.nack");
    assert.ok(src.includes('type: "media.pli"'), "app.js must emit media.pli");
    assert.ok(src.includes("recoverFromFecRepair"), "app.js must invoke recoverFromFecRepair in onMediaFeedback");
  });
});

describe("2. Agent QoS, GCC adaptation, and unified FEC", () => {
  test("QosEngine computes real interval sentBps, packetsLost, packetsReceived, and totalPackets", () => {
    const qos = new QosEngine();
    const t0 = 10_000;
    qos.reset(t0);

    // Send 125_000 bytes over 1000 ms => 1_000_000 bps (1 Mbps)
    qos.feed({ bytesSent: 50_000, rttMs: 35 });
    qos.recordBytes(75_000);
    qos.feed({ rttMs: 40, lossRate: 0.2, packetsLost: 4, packetsReceived: 16, totalPackets: 20 });

    const rep = qos.report(t0 + 1000);
    assert.equal(rep.sentBps, 1_000_000);
    assert.equal(rep.packetsLost, 4);
    assert.equal(rep.packetsReceived, 16);
    assert.equal(rep.totalPackets, 20);

    const interval = qos.consumeInterval(t0 + 1000);
    assert.equal(interval.sentBps, 1_000_000);
    assert.equal(interval.packetsLost, 4);
    assert.equal(interval.packetsReceived, 16);
    assert.equal(interval.totalPackets, 20);
    assert.ok(Math.abs(interval.lossRate - 0.2) < 1e-6);

    // Next interval starts clean from 0
    qos.feed({ bytesSent: 25_000, packetsLost: 0, packetsReceived: 20, totalPackets: 20 });
    const interval2 = qos.consumeInterval(t0 + 2000);
    assert.equal(interval2.sentBps, 200_000);
    assert.equal(interval2.packetsLost, 0);
    assert.equal(interval2.packetsReceived, 20);
    assert.equal(interval2.totalPackets, 20);
  });

  test("QosEngine -> GccRateController reduces targetBps and targetFps under congestion and enforces 600ms keyframe floor", () => {
    const qos = new QosEngine();
    const gcc = new GccRateController({ targetFps: 60 });
    const startBps = gcc.getBitRate().start_bps;
    let t = 50_000;
    qos.reset(t);

    // Feed sustained congestion: rising RTT + 20% packet loss
    let lastDecision = null;
    for (let i = 1; i <= 8; i++) {
      t += 500;
      qos.feed({
        bytesSent: 250_000,
        rttMs: 40 + i * 45,
        lossRate: 0.2,
        packetsLost: 4,
        packetsReceived: 16,
        totalPackets: 20,
      });
      const iv = qos.consumeInterval(t);
      lastDecision = gcc.onFeedback({
        atMs: t,
        sentBps: iv.sentBps,
        lostPackets: iv.packetsLost,
        totalPackets: iv.totalPackets,
        rttMs: iv.rttMs,
      });
    }

    assert.ok(lastDecision, "GCC must return a decision");
    assert.ok(lastDecision!.targetBps < startBps, `expected targetBps (${lastDecision!.targetBps}) < startBps (${startBps})`);

    // Keyframe 600 ms floor check: onKeyFrameRequest queues keyframeDue for next decision
    const req1 = gcc.onKeyFrameRequest("pli", t);
    assert.equal(req1.accepted, true);
    const kfDecision = gcc.onFeedback({ atMs: t + 10, sentBps: 1_000_000, lostPackets: 0, totalPackets: 20, rttMs: 40 });
    assert.equal(kfDecision.keyframeDue, true);
    // Second PLI within 600ms must be deferred
    assert.equal(gcc.requestKeyframe(t + 200, "pli"), false);
    // After 600ms floor elapses, PLI is allowed again
    assert.equal(gcc.requestKeyframe(t + 700, "pli"), true);
  });

  test("agent index.ts wires GCC decisions, real QoS interval stats, and unified FEC without duplicate streams", () => {
    const src = readFileSync("packages/agent/src/index.ts", "utf8");
    assert.ok(src.includes("qos.consumeInterval("), "v11SendQosStats must consume real interval stats");
    assert.ok(src.includes("eng.lastGccDecision = decision"), "v11SendQosStats must store returned GccDecision");
    assert.ok(src.includes("v11ApplyGccDecision(eng, decision)"), "v11SendQosStats must apply GccDecision");
    assert.ok(src.includes("engine: xorFec"), "v9FecCodec must share xorFec engine");
    assert.ok(
      !src.includes("v9FecCodec.encodePackets([{ seq, data: wireBuf }]);"),
      "captureAndSend must not discard v9FecCodec.encodePackets output",
    );
  });
});

describe("3. Server relay engine backpressure tuning & Hub event-driven viewer sync", () => {
  test("tuned defaults: 3-frame spike > 768 KiB does not evict, while permanently stalled viewer is evicted with 1013", () => {
    const engine = createRelayEngine();
    assert.equal(engine.softWater, 256 * 1024);
    assert.equal(engine.hardWater, 1024 * 1024);
    assert.equal(engine.evictAfterStreak, 15);

    const roomId = "room-tuned-bp";
    engine.registerRoom(roomId, roomIdHash(roomId));

    let buffered = 800 * 1024; // > 768 KiB, between soft (256 KiB) and hard (1 MiB)
    let closedCode: number | null = null;
    const received: Uint8Array[] = [];
    engine.addViewer(roomId, {
      id: "viewer-spike",
      send(b) {
        received.push(b);
      },
      getBufferedAmount: () => buffered,
      isOpen: () => closedCode === null,
      close(code) {
        closedCode = code;
      },
    });

    // 3 non-keyframe frames at 800 KiB: shed (dropped) without eviction
    for (let i = 1; i <= 3; i++) {
      const f = encodeMediaFrame({
        type: FrameType.VIDEO_RGBA,
        payload: Buffer.alloc(16, i),
        seq: i,
        timestampMs: i * 33,
        roomId,
        width: 2,
        height: 2,
        keyframe: false,
      });
      const r = engine.routeBinaryFrame(roomId, f);
      assert.equal(r.dropped, 1);
      assert.equal(r.evicted, 0);
    }
    assert.equal(closedCode, null, "3-frame spike above 768 KiB must NOT disconnect with 1013");

    // Keyframe at 800 KiB (below 1 MiB hardWater) IS delivered
    const kf = encodeMediaFrame({
      type: FrameType.VIDEO_RGBA,
      payload: Buffer.alloc(16, 99),
      seq: 4,
      timestampMs: 132,
      roomId,
      width: 2,
      height: 2,
      keyframe: true,
    });
    const kfRes = engine.routeBinaryFrame(roomId, kf);
    assert.equal(kfRes.delivered, 1);
    assert.equal(received.length, 1);

    // Even a brief 3-frame spike above 1 MiB hardWater does NOT evict immediately
    buffered = 1500 * 1024;
    for (let i = 5; i <= 7; i++) {
      const f = encodeMediaFrame({
        type: FrameType.VIDEO_RGBA,
        payload: Buffer.alloc(16, i),
        seq: i,
        timestampMs: i * 33,
        roomId,
        width: 2,
        height: 2,
        keyframe: false,
      });
      const r = engine.routeBinaryFrame(roomId, f);
      assert.equal(r.evicted, 0, "3 frames over hardWater must not evict before evictAfterStreak=15");
    }
    assert.equal(closedCode, null);

    // Permanently stalled viewer IS evicted after 15 consecutive over-hard frames total (12 more)
    for (let i = 8; i <= 19; i++) {
      const f = encodeMediaFrame({
        type: FrameType.VIDEO_RGBA,
        payload: Buffer.alloc(16, i),
        seq: i,
        timestampMs: i * 33,
        roomId,
        width: 2,
        height: 2,
        keyframe: false,
      });
      engine.routeBinaryFrame(roomId, f);
    }
    assert.equal(closedCode, 1013, "permanently stalled viewer must be evicted with close code 1013");
  });

  test("hub.ts removes per-frame syncRelayEngineViewers and propagates sock.send errors to routeBinaryFrame", () => {
    const src = readFileSync("packages/server/src/hub.ts", "utf8");
    assert.ok(!src.includes("this.syncRelayEngineViewers(room)"), "hub.ts must not call syncRelayEngineViewers on binary hot path");
    assert.ok(src.includes("private registerRelayViewer("), "hub.ts must register viewers on join events");
    assert.ok(src.includes("private unregisterRelayViewer("), "hub.ts must unregister viewers on leave/close events");

    // Functional test with a real Hub instance (no real network needed):
    const server = http.createServer();
    const store = new Store({ YOYO_DATA_DIR: "memory" });
    const auth = new Auth(store);
    const rooms = new RoomRegistry();
    const hub = new Hub(server, store, auth, rooms);
    try {
      const room = rooms.create("dev-1", "Dev 1", "alice", "hd");
      let healthySent = 0;
      const healthyWs = {
        readyState: WebSocket.OPEN,
        OPEN: WebSocket.OPEN,
        bufferedAmount: 0,
        send: () => {
          healthySent++;
        },
        close: () => {},
      } as unknown as WebSocket;
      const brokenWs = {
        readyState: WebSocket.OPEN,
        OPEN: WebSocket.OPEN,
        bufferedAmount: 0,
        send: () => {
          throw new Error("EPIPE: socket dead");
        },
        close: () => {},
      } as unknown as WebSocket;

      const m1 = rooms.addController(room, healthyWs, "alice");
      const m2 = rooms.addViewer(room, brokenWs, "bob");
      // Register via hub's event-driven helper (same path as room join)
      (hub as unknown as { registerRelayViewer: (r: typeof room, m: typeof m1) => void }).registerRelayViewer(room, m1);
      (hub as unknown as { registerRelayViewer: (r: typeof room, m: typeof m2) => void }).registerRelayViewer(room, m2);

      // Calling registerRelayViewer again for an existing viewer must be a no-op
      (hub as unknown as { registerRelayViewer: (r: typeof room, m: typeof m1) => void }).registerRelayViewer(room, m1);

      const frame = encodeMediaFrame({
        type: FrameType.VIDEO_RGBA,
        payload: Buffer.alloc(16, 42),
        seq: 1,
        timestampMs: 100,
        roomId: room.id,
        width: 2,
        height: 2,
        keyframe: false,
      });
      const res = hub.relayEngine.routeBinaryFrame(room.id, frame);
      assert.equal(res.delivered, 1, "healthy viewer must still receive the frame");
      assert.equal(res.dropped, 1, "throwing sock.send must propagate and count as dropped");
      assert.equal(healthySent, 1);

      // Unregister viewer on leave -> no longer receives frames
      (hub as unknown as { unregisterRelayViewer: (rid: string, vid: string) => void }).unregisterRelayViewer(room.id, m1.wsId);
      const res2 = hub.relayEngine.routeBinaryFrame(room.id, frame);
      assert.equal(res2.delivered, 0);
      assert.equal(res2.dropped, 1);

      // Unregister room on close
      (hub as unknown as { unregisterRelayRoom: (rid: string) => void }).unregisterRelayRoom(room.id);
      const res3 = hub.relayEngine.routeBinaryFrame(room.id, frame);
      assert.equal(res3.invalid, true, "unregistered room must not route frames");
    } finally {
      (hub as unknown as { destroy?: () => void }).destroy?.();
      server.close();
    }
  });
});
