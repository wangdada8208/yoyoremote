/**
 * Unit tests for LiveVideoStreamEncoder fast IDR cutover, latest-frame
 * buffering, overlapping teardown, libsvtav1 bitrate control, all 5 agent
 * keyframe triggers (PLI, FIR, GCC keyframeDue, e2ee.rekey, e2ee.hello),
 * 600 ms / RtxPacketRing throttling, and GCC ABR hysteresis + cooldown.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { resolve } from "node:path";
import {
  LiveVideoStreamEncoder,
  GccAbrHysteresisGate,
  dispatchActiveEncoderKeyframe,
  buildLiveFfmpegArgs,
  av1HasSequenceHeader,
  type LiveCodec,
  type LiveEncodedFrame,
} from "../packages/agent/src/v10-live-codec-stream.ts";
import { GccRateController } from "../packages/agent/src/v11-chroma444-abr.ts";
import { RtxPacketRing } from "../packages/agent/src/v8-codec-fec.ts";
import { dissectFrame } from "../scripts/yrp-dissector.ts";

const ROOT = resolve(import.meta.dirname, "..");
const AGENT_INDEX_PATH = resolve(ROOT, "packages/agent/src/index.ts");

interface MockProcRecord {
  id: number;
  args: string[];
  proc: EventEmitter & {
    pid: number;
    stdin: Writable;
    stdout: Readable;
    stderr: Readable;
    kill: (sig?: string) => boolean;
  };
  writes: Buffer[];
  stdinEnded: boolean;
  killed: boolean;
  exited: boolean;
}

function makeFakeSpawn(opts: {
  exitDelayMs?: number;
  events?: string[];
  autoEmitKeyframeOnFirstWrite?: (codec: LiveCodec) => Buffer | null;
} = {}) {
  const spawns: MockProcRecord[] = [];
  const events = opts.events ?? [];
  let nextPid = 5000;

  const spawnFn = ((_cmd: string, args: string[]) => {
    const id = spawns.length + 1;
    const proc = new EventEmitter() as MockProcRecord["proc"];
    proc.pid = nextPid++;
    const rec: MockProcRecord = {
      id,
      args: [...args],
      proc,
      writes: [],
      stdinEnded: false,
      killed: false,
      exited: false,
    };

    const fmtIdx = args.indexOf("-f");
    // Find output format (-f after pipe:0)
    const pipeInIdx = args.indexOf("pipe:0");
    let outFmt = "h264";
    for (let i = Math.max(0, pipeInIdx); i < args.length - 1; i++) {
      if (args[i] === "-f") {
        outFmt = args[i + 1]!;
        break;
      }
    }
    const codec: LiveCodec = outFmt === "hevc" ? "h265" : outFmt === "ivf" ? "av1" : "h264";
    void fmtIdx;

    proc.stdin = new Writable({
      write(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk);
        rec.writes.push(buf);
        events.push(`write:${id}`);
        if (rec.writes.length === 1 && opts.autoEmitKeyframeOnFirstWrite) {
          const payload = opts.autoEmitKeyframeOnFirstWrite(codec);
          if (payload) {
            queueMicrotask(() => {
              if (!rec.exited) proc.stdout.push(payload);
            });
          }
        }
        cb();
      },
    });
    proc.stdout = new Readable({ read() {} });
    proc.stderr = new Readable({ read() {} });

    const origEnd = proc.stdin.end.bind(proc.stdin);
    proc.stdin.end = ((...endArgs: unknown[]) => {
      if (!rec.stdinEnded) {
        rec.stdinEnded = true;
        events.push(`stdin_end:${id}`);
      }
      return (origEnd as (...a: unknown[]) => Writable)(...endArgs);
    }) as typeof proc.stdin.end;

    proc.stdin.on("finish", () => {
      if (opts.exitDelayMs !== undefined && opts.exitDelayMs >= 0) {
        const t = setTimeout(() => {
          if (!rec.exited) {
            rec.exited = true;
            events.push(`exit:${id}`);
            proc.emit("exit", 0);
          }
        }, opts.exitDelayMs);
        (t as unknown as { unref?: () => void }).unref?.();
      }
    });

    proc.kill = (sig?: string) => {
      rec.killed = true;
      events.push(`kill:${id}:${sig ?? ""}`);
      if (!rec.exited) {
        rec.exited = true;
        events.push(`exit:${id}`);
        proc.emit("exit", 0);
      }
      return true;
    };

    events.push(`spawn:${id}`);
    spawns.push(rec);
    return proc;
  }) as unknown as NonNullable<ConstructorParameters<typeof LiveVideoStreamEncoder>[0]>["spawnFn"];

  return { spawnFn, spawns, events };
}

/** Build valid synthetic bitstream chunks containing bundled parameter sets + keyframe + trailing P-frame. */
function syntheticKeyframeStream(codec: LiveCodec): Buffer {
  if (codec === "h264") {
    const sps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x67]), Buffer.alloc(8, 0x10)]);
    const pps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x68]), Buffer.alloc(4, 0x20)]);
    const idr = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x65]), Buffer.alloc(32, 0x41)]);
    const pSlice = Buffer.concat([Buffer.from([0, 0, 1, 0x41]), Buffer.alloc(16, 0x42)]);
    return Buffer.concat([sps, pps, idr, pSlice]);
  }
  if (codec === "h265") {
    const vps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x40, 0x01]), Buffer.alloc(6, 1)]);
    const sps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x42, 0x01]), Buffer.alloc(6, 2)]);
    const pps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x44, 0x01]), Buffer.alloc(4, 3)]);
    const idr = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x28, 0x01]), Buffer.alloc(24, 4)]);
    const pSlice = Buffer.concat([Buffer.from([0, 0, 1, 0x02, 0x01]), Buffer.alloc(12, 5)]);
    return Buffer.concat([vps, sps, pps, idr, pSlice]);
  }
  // AV1 IVF: 32-byte header + 12-byte frame header + TD OBU (0x12,0x00) + Sequence Header OBU (type 1: 0x0a,0x02,0xaa,0xbb)
  const header = Buffer.alloc(32);
  header.write("DKIF", 0, "ascii");
  const keyPayload = Buffer.from([0x12, 0x00, 0x0a, 0x02, 0xaa, 0xbb, 0x32, 0x02, 0x11, 0x22]);
  const fh = Buffer.alloc(12);
  fh.writeUInt32LE(keyPayload.length, 0);
  return Buffer.concat([header, fh, keyPayload]);
}

function makeFrame(fill: number): Uint8Array {
  return new Uint8Array(16 * 16 * 4).fill(fill);
}

// ---------------------------------------------------------------------------
// 1. libsvtav1 bitrate control flags in buildLiveFfmpegArgs()
// ---------------------------------------------------------------------------
describe("1. buildLiveFfmpegArgs() libsvtav1 bitrate flags", () => {
  it("passes explicit rc=2 CBR, -b:v, and -bufsize for libsvtav1 instead of hardcoding -crf 40", () => {
    const args = buildLiveFfmpegArgs({
      codec: "av1",
      vendor: "software",
      width: 1280,
      height: 720,
      fps: 30,
      bitrateKbps: 3200,
      gop: 30,
    });
    assert.ok(args.includes("libsvtav1"));
    assert.equal(args.includes("-crf"), false, "libsvtav1 must not hardcode -crf 40");
    assert.equal(args.includes("-maxrate"), false, "libsvtav1 1.7 rejects -maxrate == -b:v");
    const paramsIdx = args.indexOf("-svtav1-params");
    assert.ok(
      paramsIdx >= 0 && args[paramsIdx + 1] === "rc=2:intra-period=30:hierarchical-levels=0:lookahead=0:pred-struct=1",
      `expected -svtav1-params with rc=2, got ${args.join(" ")}`,
    );
    const bvIdx = args.indexOf("-b:v");
    assert.ok(bvIdx >= 0 && args[bvIdx + 1] === "3200k", `expected -b:v 3200k, got ${args.join(" ")}`);
    const bufIdx = args.indexOf("-bufsize");
    assert.ok(bufIdx >= 0 && args[bufIdx + 1] === "3200k", `expected -bufsize 3200k, got ${args.join(" ")}`);
  });
});

// ---------------------------------------------------------------------------
// 2. LiveVideoStreamEncoder.forceKeyframe() fast overlapping cutover & keyframe AUs
// ---------------------------------------------------------------------------
describe("2. LiveVideoStreamEncoder.forceKeyframe() & overlapping cutover", () => {
  for (const codec of ["h264", "h265", "av1"] as const) {
    it(`spawns replacement before retiring old child and emits bundled keyframe AU (${codec})`, async () => {
      const events: string[] = [];
      // Old child deliberately hangs on stdin.end() (exitDelayMs: -1) to prove
      // forceKeyframe() does NOT block for 1500 ms waiting for drain.
      const { spawnFn, spawns } = makeFakeSpawn({
        exitDelayMs: -1,
        events,
        autoEmitKeyframeOnFirstWrite: (c) => syntheticKeyframeStream(c),
      });

      const frames: LiveEncodedFrame[] = [];
      const enc = new LiveVideoStreamEncoder({
        codec,
        width: 16,
        height: 16,
        fps: 30,
        bitrateKbps: 2500,
        spawnFn,
      });
      enc.onFrame((f) => frames.push(f));

      enc.pushRgbaFrame(makeFrame(0x11));
      assert.equal(spawns.length, 1);

      const t0 = performance.now();
      await enc.forceKeyframe("pli");
      const elapsedMs = performance.now() - t0;

      assert.ok(elapsedMs < 250, `forceKeyframe(${codec}) took ${elapsedMs.toFixed(1)}ms (must not wait 1500ms)`);
      assert.equal(spawns.length, 2, "replacement child must be spawned");
      assert.equal(enc.stats.keyframeRequests, 1);
      assert.equal(enc.stats.lastKeyframeReason, "pli");

      // Ordering proof: spawn:2 MUST happen BEFORE stdin_end:1
      const spawn2Idx = events.indexOf("spawn:2");
      const end1Idx = events.indexOf("stdin_end:1");
      assert.ok(spawn2Idx >= 0 && end1Idx >= 0, `expected spawn:2 and stdin_end:1 in ${events.join(",")}`);
      assert.ok(spawn2Idx < end1Idx, `replacement must spawn before retiring old child: ${events.join(",")}`);

      // Push a frame on the new generation; also inject stale stdout on child 1
      // to verify generation fencing drops superseded output.
      const preCount = frames.length;
      spawns[0]!.proc.stdout.push(syntheticKeyframeStream(codec));
      assert.equal(frames.length, preCount, "late stdout from old child must be fenced off");

      enc.pushRgbaFrame(makeFrame(0x22));
      await new Promise((r) => setTimeout(r, 15));

      const newFrames = frames.slice(preCount);
      assert.ok(newFrames.length >= 1, `expected keyframe AU on ${codec} after forceKeyframe`);
      const kf = newFrames[0]!;
      assert.equal(kf.keyframe, true, `first post-cutover ${codec} AU must be keyframe`);

      const d = dissectFrame(kf.frame);
      assert.equal(d.valid, true, `dissectFrame(${codec}) invalid: ${d.error}`);
      if (codec === "h264") {
        const det = d.details as { hasSps: boolean; hasPps: boolean; hasIdr: boolean };
        assert.deepEqual([det.hasSps, det.hasPps, det.hasIdr], [true, true, true]);
      } else if (codec === "h265") {
        const det = d.details as { hasVps: boolean; hasSps: boolean; hasPps: boolean; hasIdr: boolean };
        assert.deepEqual([det.hasVps, det.hasSps, det.hasPps, det.hasIdr], [true, true, true, true]);
      } else {
        assert.equal(av1HasSequenceHeader(kf.data), true);
        const det = d.details as { hasSequenceHeader: boolean };
        assert.equal(det.hasSequenceHeader, true);
      }

      await enc.stop();
      // Both active and retiring children must be terminated (zero orphans).
      assert.equal(spawns[0]!.exited, true, "retiring child 1 must be reaped on stop()");
      assert.equal(spawns[1]!.exited, true, "active child 2 must be reaped on stop()");
    });
  }

  it("reconfigure({ bitrateKbps }) uses fast overlapping cutover with updated bitrate flags and fences late old stdout", async () => {
    const events: string[] = [];
    const { spawnFn, spawns } = makeFakeSpawn({ exitDelayMs: -1, events });
    const frames: LiveEncodedFrame[] = [];
    const enc = new LiveVideoStreamEncoder({
      codec: "av1",
      width: 16,
      height: 16,
      fps: 30,
      bitrateKbps: 2500,
      spawnFn,
    });
    enc.onFrame((f) => frames.push(f));
    enc.pushRgbaFrame(makeFrame(0x01));
    assert.equal(spawns.length, 1);

    const t0 = performance.now();
    await enc.reconfigure({ bitrateKbps: 1500 });
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 250, `bitrate reconfigure took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(spawns.length, 2);
    assert.ok(events.indexOf("spawn:2") < events.indexOf("stdin_end:1"));
    const bvIdx = spawns[1]!.args.indexOf("-b:v");
    assert.equal(spawns[1]!.args[bvIdx + 1], "1500k");

    // Late stdout from the superseded child retired by fast reconfigure() must be fenced off.
    const preCount = frames.length;
    spawns[0]!.proc.stdout.push(syntheticKeyframeStream("av1"));
    assert.equal(frames.length, preCount, "late stdout from old child after fast reconfigure() must be ignored");

    await enc.stop();
    assert.equal(spawns[0]!.exited, true);
    assert.equal(spawns[1]!.exited, true);
  });
});

// ---------------------------------------------------------------------------
// 3. Latest-frame buffering in pushRgbaFrame() during cutovers
// ---------------------------------------------------------------------------
describe("3. Latest-frame buffering during cutovers", () => {
  it("buffers the most recent RGBA frame during forceKeyframe() and delivers it to the new child", async () => {
    const { spawnFn, spawns } = makeFakeSpawn({ exitDelayMs: 5 });
    const enc = new LiveVideoStreamEncoder({
      codec: "h264",
      width: 16,
      height: 16,
      fps: 30,
      spawnFn,
    });

    assert.equal(enc.pushRgbaFrame(makeFrame(0x10)), true);
    assert.equal(spawns[0]!.writes.length, 1);

    // Trigger cutover and push 3 frames synchronously before the microtask completes.
    const kfPromise = enc.forceKeyframe("pli");
    assert.equal(enc.pushRgbaFrame(makeFrame(0x20)), false);
    assert.equal(enc.pushRgbaFrame(makeFrame(0x30)), false);
    assert.equal(enc.pushRgbaFrame(makeFrame(0x42)), false);

    await kfPromise;
    assert.equal(spawns.length, 2);
    // Exactly the LATEST frame (0x42) must be immediately written to child 2.
    assert.equal(spawns[1]!.writes.length, 1, "buffered latest frame must be flushed to new child");
    assert.equal(spawns[1]!.writes[0]![0], 0x42, "new child must receive the most recent buffered frame");

    await enc.stop();
  });

  it("buffers the most recent RGBA frame during cross-codec switchCodec() drain", async () => {
    const { spawnFn, spawns } = makeFakeSpawn({ exitDelayMs: 30 });
    const enc = new LiveVideoStreamEncoder({
      codec: "h264",
      width: 16,
      height: 16,
      fps: 30,
      spawnFn,
    });

    assert.equal(enc.pushRgbaFrame(makeFrame(0x01)), true);
    const switchPromise = enc.switchCodec("h265");
    assert.equal(enc.pushRgbaFrame(makeFrame(0xaa)), false);
    assert.equal(enc.pushRgbaFrame(makeFrame(0xbb)), false);

    await switchPromise;
    assert.equal(spawns.length, 2);
    assert.equal(spawns[1]!.writes.length, 1, "buffered latest frame must be delivered after switchCodec");
    assert.equal(spawns[1]!.writes[0]![0], 0xbb);

    await enc.stop();
  });

  it("flushes buffered RGBA frame on no-op reconfigure() instead of dropping or leaking it", async () => {
    const { spawnFn, spawns } = makeFakeSpawn({ exitDelayMs: 5 });
    const enc = new LiveVideoStreamEncoder({
      codec: "h264",
      width: 16,
      height: 16,
      fps: 30,
      bitrateKbps: 2500,
      spawnFn,
    });

    assert.equal(enc.pushRgbaFrame(makeFrame(0x10)), true);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]!.writes.length, 1);

    // Trigger a no-op reconfigure with unchanged params and push a frame while pending.
    const noopPromise = enc.reconfigure({ bitrateKbps: 2500 });
    assert.equal(enc.pushRgbaFrame(makeFrame(0x77)), false);

    await noopPromise;
    assert.equal(spawns.length, 1, "no-op reconfigure must not respawn ffmpeg");
    assert.equal(spawns[0]!.writes.length, 2, "buffered frame must be flushed to existing child");
    assert.equal(spawns[0]!.writes[1]![0], 0x77);

    await enc.stop();
  });
});

// ---------------------------------------------------------------------------
// 4. All 5 agent keyframe triggers + 600 ms GCC / RtxPacketRing throttling
// ---------------------------------------------------------------------------
describe("4. All 5 agent keyframe triggers and throttling", () => {
  it("dispatchActiveEncoderKeyframe routes all 5 triggers to liveEncoder when active, else tileEncoder", async () => {
    const reasons = ["pli", "fir", "gcc", "e2ee.rekey", "e2ee.hello"] as const;
    const liveCalls: string[] = [];
    let tileCalls = 0;

    const liveEncoder = {
      forceKeyframe(reason = "pli") {
        liveCalls.push(reason);
        return Promise.resolve();
      },
    };
    const tileEncoder = {
      forceKeyframe() {
        tileCalls++;
      },
    };

    for (const r of reasons) {
      assert.equal(dispatchActiveEncoderKeyframe({ liveEncoder, tileEncoder }, r), "live");
    }
    assert.deepEqual(liveCalls, [...reasons]);
    assert.equal(tileCalls, 0);

    for (const r of reasons) {
      assert.equal(dispatchActiveEncoderKeyframe({ liveEncoder: null, tileEncoder }, r), "tile");
    }
    assert.equal(tileCalls, reasons.length);
  });

  it("packages/agent/src/index.ts wires all 5 triggers through requestActiveEncoderKeyframe and decouples v10LiveEncoderKey", () => {
    const src = readFileSync(AGENT_INDEX_PATH, "utf8");

    // 1. handleV8Pli
    const pliIdx = src.indexOf("function handleV8Pli(");
    assert.ok(pliIdx !== -1);
    const pliBlock = src.slice(pliIdx, pliIdx + 900);
    assert.ok(pliBlock.includes('v11.gcc.requestKeyframe(now, "pli")'), "handleV8Pli must enforce GCC 600ms floor");
    assert.ok(pliBlock.includes('rtxRing.requestKeyframe("pli")'), "handleV8Pli must enforce RtxPacketRing throttle");
    assert.ok(pliBlock.includes('requestActiveEncoderKeyframe("pli")'), "handleV8Pli must route through shared helper");

    // 2. Binary FIR
    const firIdx = src.indexOf("MediaFeedbackKind.FIR");
    assert.ok(firIdx !== -1);
    const firBlock = src.slice(firIdx, firIdx + 900);
    assert.ok(firBlock.includes('v11.gcc.requestKeyframe(now, "fir")'), "FIR must enforce GCC 600ms floor");
    assert.ok(firBlock.includes('rtxRing.requestKeyframe("fir")'), "FIR must enforce RtxPacketRing throttle");
    assert.ok(firBlock.includes('requestActiveEncoderKeyframe("fir")'), "FIR must route through shared helper");

    // 3. GCC keyframeDue
    const gccIdx = src.indexOf("function v11ApplyGccDecision(");
    assert.ok(gccIdx !== -1);
    const gccBlock = src.slice(gccIdx, gccIdx + 2000);
    assert.ok(gccBlock.includes('requestActiveEncoderKeyframe("gcc")'), "GCC keyframeDue must route through shared helper");
    assert.ok(gccBlock.includes("eng.abrGate.evaluate("), "v11ApplyGccDecision must use GccAbrHysteresisGate");

    // 4. e2ee.rekey
    const rekeyIdx = src.indexOf("function handleV8E2eeRekey(");
    assert.ok(rekeyIdx !== -1);
    const rekeyBlock = src.slice(rekeyIdx, rekeyIdx + 1800);
    assert.ok(rekeyBlock.includes('requestActiveEncoderKeyframe("e2ee.rekey")'), "e2ee.rekey must route through shared helper");

    // 5. e2ee.hello
    const helloIdx = src.indexOf('case "e2ee.hello":');
    assert.ok(helloIdx !== -1);
    const helloBlock = src.slice(helloIdx, helloIdx + 900);
    assert.ok(helloBlock.includes('requestActiveEncoderKeyframe("e2ee.hello")'), "e2ee.hello must route through shared helper");

    // 6. v10LiveEncoderKey decoupled from effectiveBitrateKbps
    const keyLineMatch = src.match(/const key = `\$\{session\.id\}\|\$\{liveCodec\}[^`]+`;/);
    assert.ok(keyLineMatch, "v10LiveEncoderKey template must exist");
    assert.equal(
      keyLineMatch[0].includes("effectiveBitrateKbps"),
      false,
      `v10LiveEncoderKey must not include effectiveBitrateKbps: ${keyLineMatch[0]}`,
    );
  });

  it("GCC 600 ms floor and RtxPacketRing throttle prevent respawn storms on burst PLI/FIR", async () => {
    const { spawnFn, spawns } = makeFakeSpawn({ exitDelayMs: 5 });
    const enc = new LiveVideoStreamEncoder({ codec: "h264", width: 16, height: 16, fps: 30, spawnFn });
    enc.pushRgbaFrame(makeFrame(0x01));
    assert.equal(spawns.length, 1);

    const gcc = new GccRateController();
    const rtx = new RtxPacketRing();
    const tileEncoder = { forceKeyframe() {} };

    const handlePli = (nowMs: number): boolean => {
      if (!gcc.requestKeyframe(nowMs, "pli")) return false;
      const dec = rtx.requestKeyframe("pli", nowMs, { minPliIntervalMs: 500, minFirIntervalMs: 250 });
      if (!dec.send) return false;
      dispatchActiveEncoderKeyframe({ liveEncoder: enc, tileEncoder }, "pli");
      rtx.noteKeyframeSent();
      gcc.markKeyframeSent(nowMs);
      return true;
    };

    // Burst of 10 PLIs within 500 ms -> only the first spawns a replacement child.
    let accepted = 0;
    for (let i = 0; i < 10; i++) {
      if (handlePli(1000 + i * 50)) accepted++;
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(accepted, 1, "burst PLIs within 600ms must be throttled to 1");
    assert.equal(spawns.length, 2, "only 1 replacement ffmpeg spawned during 500ms burst");

    // After 600 ms floor elapses, next PLI is accepted.
    assert.equal(handlePli(1700), true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(spawns.length, 3);

    await enc.stop();
  });
});

// ---------------------------------------------------------------------------
// 5. GCC ABR hysteresis & cooldown over 30-second feedback sequence
// ---------------------------------------------------------------------------
describe("5. GCC ABR hysteresis & cooldown", () => {
  it("absorbs <20% deadband shifts, applies upward hysteresis, enforces >=4000ms cooldown, and bypasses on >30% severe cuts", () => {
    const gate = new GccAbrHysteresisGate();

    // Seed at 2500 kbps
    const d0 = gate.evaluate(2500, 1000, 2500);
    assert.equal(d0.reconfigure, false);
    assert.equal(d0.reason, "seed");

    // +15% shift is within 20% deadband -> ignored
    const d1 = gate.evaluate(2875, 2000);
    assert.equal(d1.reconfigure, false);
    assert.equal(d1.reason, "deadband");

    // First +25% tick -> held by upward hysteresis (needs 2 consecutive ticks)
    const d2 = gate.evaluate(3125, 3000);
    assert.equal(d2.reconfigure, false);
    assert.equal(d2.reason, "hysteresis");

    // Second +25% tick -> reconfigures!
    const d3 = gate.evaluate(3125, 4000);
    assert.equal(d3.reconfigure, true);
    assert.equal(d3.reason, "threshold");
    assert.equal(gate.appliedBitrateKbps, 3125);

    // Immediate +30% shift 1000ms later -> held by hysteresis then cooldown (<4000ms)
    const d4 = gate.evaluate(4063, 5000);
    assert.equal(d4.reconfigure, false);
    assert.equal(d4.reason, "hysteresis");
    const d5 = gate.evaluate(4063, 6000);
    assert.equal(d5.reconfigure, false);
    assert.equal(d5.reason, "cooldown");

    // Once 4000ms cooldown elapses (t=8000 >= 4000+4000) -> reconfigures!
    const d6 = gate.evaluate(4063, 8000);
    assert.equal(d6.reconfigure, true);
    assert.equal(d6.reason, "threshold");
    assert.equal(gate.appliedBitrateKbps, 4063);

    // Severe congestion cut >30% (4063 -> 2400 = -40.9%) only 1000ms later -> BYPASSES cooldown!
    const d7 = gate.evaluate(2400, 9000);
    assert.equal(d7.reconfigure, true);
    assert.equal(d7.reason, "severe_cut");
    assert.equal(gate.appliedBitrateKbps, 2400);
  });

  it("30-second 1 Hz GccRateController.onFeedback() underuse + mild overuse sequence triggers <=1 reconfigure per cooldown window", () => {
    const gcc = new GccRateController();
    const gate = new GccAbrHysteresisGate({ deadbandRatio: 0.20, cooldownMs: 4000 });
    const startKbps = Math.round(gcc.getBitRate().start_bps / 1000);
    gate.syncBitrate(startKbps, 0);

    const reconfigureTimes: number[] = [];
    let delayMs = 20;

    // 30 seconds at 1 Hz: alternating underuse ramps (+30%) and mild overuse ticks.
    for (let sec = 1; sec <= 30; sec++) {
      const atMs = sec * 1000;
      const inOverusePhase = (sec >= 12 && sec <= 15) || (sec >= 24 && sec <= 26);
      // Decreasing delay drives underuse; gently rising delay drives mild overuse.
      delayMs = inOverusePhase ? delayMs + 8 : Math.max(5, delayMs - 2);
      const decision = gcc.onFeedback({
        atMs,
        delayMs,
        sentBps: gcc.bweBps,
        lostPackets: 0,
        totalPackets: 100,
      });
      const targetKbps = Math.max(200, Math.round(decision.targetBps / 1000));
      const res = gate.evaluate(targetKbps, atMs);
      if (res.reconfigure && res.reason !== "severe_cut") {
        reconfigureTimes.push(atMs);
      }
    }

    // Verify no two non-severe reconfigurations occurred within the 4000ms cooldown.
    for (let i = 1; i < reconfigureTimes.length; i++) {
      const gap = reconfigureTimes[i]! - reconfigureTimes[i - 1]!;
      assert.ok(
        gap >= 4000,
        `reconfigure gap ${gap}ms violated 4000ms cooldown (times=${JSON.stringify(reconfigureTimes)})`,
      );
    }
    assert.ok(
      reconfigureTimes.length <= Math.floor(30000 / 4000),
      `too many reconfigurations in 30s: ${reconfigureTimes.length}`,
    );
  });
});

// ---------------------------------------------------------------------------
// 6. Drain/flush continuity on stop() and cross-codec switchCodec()
// ---------------------------------------------------------------------------
describe("6. Drain and flush continuity on stop() and switchCodec()", () => {
  it("stop() emits stdout frames flushed after stdin.end() instead of dropping them", async () => {
    const spawns: MockProcRecord[] = [];
    const spawnFn = ((_cmd: string, args: string[]) => {
      const proc = new EventEmitter() as MockProcRecord["proc"];
      proc.pid = 7000 + spawns.length;
      proc.stdin = new Writable({ write(_c, _e, cb) { cb(); } });
      proc.stdout = new Readable({ read() {} });
      proc.stderr = new Readable({ read() {} });
      proc.kill = () => { proc.emit("exit", 0); return true; };
      proc.stdin.on("finish", () => {
        // Simulate ffmpeg flushing buffered frames to stdout ONLY after stdin EOF.
        setTimeout(() => {
          proc.stdout.push(syntheticKeyframeStream("h264"));
          proc.stdout.push(null);
          proc.emit("exit", 0);
          proc.emit("close", 0);
        }, 10);
      });
      spawns.push({ id: spawns.length + 1, args: [...args], proc, writes: [], stdinEnded: false, killed: false, exited: false });
      return proc;
    }) as unknown as NonNullable<ConstructorParameters<typeof LiveVideoStreamEncoder>[0]>["spawnFn"];

    const frames: LiveEncodedFrame[] = [];
    const enc = new LiveVideoStreamEncoder({ codec: "h264", width: 16, height: 16, fps: 30, spawnFn });
    enc.onFrame((f) => frames.push(f));
    enc.pushRgbaFrame(makeFrame(0x55));
    assert.equal(frames.length, 0, "no frames emitted before stop()");

    await enc.stop();
    assert.ok(frames.length >= 2, `expected flushed H.264 AUs on stop(), got ${frames.length}`);
    assert.equal(frames[0]!.keyframe, true);
    assert.equal(frames[0]!.codec, "h264");
  });

  it("cross-codec switchCodec() emits old-codec stdout frames flushed during drainAndStopChild()", async () => {
    const spawns: MockProcRecord[] = [];
    const spawnFn = ((_cmd: string, args: string[]) => {
      const id = spawns.length + 1;
      const proc = new EventEmitter() as MockProcRecord["proc"];
      proc.pid = 7100 + id;
      proc.stdin = new Writable({ write(_c, _e, cb) { cb(); } });
      proc.stdout = new Readable({ read() {} });
      proc.stderr = new Readable({ read() {} });
      proc.kill = () => { proc.emit("exit", 0); return true; };
      proc.stdin.on("finish", () => {
        setTimeout(() => {
          if (id === 1) {
            proc.stdout.push(syntheticKeyframeStream("h264"));
          }
          proc.stdout.push(null);
          proc.emit("exit", 0);
          proc.emit("close", 0);
        }, 10);
      });
      spawns.push({ id, args: [...args], proc, writes: [], stdinEnded: false, killed: false, exited: false });
      return proc;
    }) as unknown as NonNullable<ConstructorParameters<typeof LiveVideoStreamEncoder>[0]>["spawnFn"];

    const frames: LiveEncodedFrame[] = [];
    const enc = new LiveVideoStreamEncoder({ codec: "h264", width: 16, height: 16, fps: 30, spawnFn });
    enc.onFrame((f) => frames.push(f));
    enc.pushRgbaFrame(makeFrame(0x33));
    assert.equal(frames.length, 0);

    await enc.switchCodec("h265");
    const h264Frames = frames.filter((f) => f.codec === "h264");
    assert.ok(h264Frames.length >= 2, `expected flushed H.264 AUs during switchCodec(), got ${h264Frames.length}`);
    assert.equal(h264Frames[0]!.keyframe, true);

    await enc.stop();
  });

  it("real ffmpeg: stop() flushes buffered frames and forceKeyframe/reconfigure emit keyframes (H.264/H.265/AV1)", { timeout: 60000 }, async (t) => {
    let hasFfmpeg = false;
    try {
      const v = execSync("ffmpeg -hide_banner -version", { encoding: "utf8", timeout: 3000 });
      hasFfmpeg = /ffmpeg version/.test(v);
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) {
      t.skip("ffmpeg unavailable");
      return;
    }

    const W = 320;
    const H = 180;
    const rgba = new Uint8Array(W * H * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = (i >> 2) & 0xff;
      rgba[i + 1] = 100;
      rgba[i + 2] = 180;
      rgba[i + 3] = 255;
    }

    for (const codec of ["h264", "h265", "av1"] as const) {
      const frames: LiveEncodedFrame[] = [];
      const enc = new LiveVideoStreamEncoder({ codec, width: W, height: H, fps: 30, bitrateKbps: 1800 });
      enc.onFrame((f) => frames.push(f));
      try {
        for (let i = 0; i < 6; i++) enc.pushRgbaFrame(rgba);
        await enc.forceKeyframe("pli");
        for (let i = 0; i < 6; i++) enc.pushRgbaFrame(rgba);
        await enc.reconfigure({ bitrateKbps: 1200 });
        for (let i = 0; i < 6; i++) enc.pushRgbaFrame(rgba);
      } finally {
        await enc.stop();
      }
      assert.ok(frames.length >= 1, `${codec}: expected flushed frames on stop(), got 0 (lastError=${enc.lastError})`);
      assert.ok(frames.some((f) => f.keyframe), `${codec}: expected at least one keyframe AU`);
      assert.equal(enc.pid, null, `${codec}: ffmpeg child reaped after stop()`);
    }
  });
});

