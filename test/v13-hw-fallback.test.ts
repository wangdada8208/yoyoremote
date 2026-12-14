/**
 * v13 HW encoder fallback — fake-runner tests only (no ffmpeg, no GPU).
 *
 * Simulates: nvenc missing driver, nvenc session-limit error, vaapi device
 * missing, mid-stream crash (watchdog), stall, and no-keyframe output.
 * Verifies probe ordering, quirk honouring, the never-cache-software-only
 * rule, exponential backoff with a max-restarts window, and the
 * media.quirks.report / LiveVideoStreamOptions shapes the wiring wave needs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EncoderSelector,
  EncoderWatchdog,
  Watchdog,
  NoUsableEncoderError,
  buildCandidateList,
  buildHwProbeArgs,
  classifyProbeFailure,
  exponentialBackoffMs,
  outputHasKeyframe,
  attachWatchdogToLiveEncoder,
  type EncoderCandidate,
  type HwProbeRunnerFn,
  type ProbeRunResult,
} from "../packages/agent/src/v13-hw-fallback.ts";
import {
  GpuQuirkEngine,
  type DeviceFacts,
  type QuirksSnapshot,
} from "../packages/agent/src/v11-chroma444-abr.ts";

// --- synthetic Annex-B / IVF payloads -------------------------------------

function annexB(nalType: number, codec: "h264" | "h265"): Buffer {
  if (codec === "h264") {
    return Buffer.from([0, 0, 0, 1, 0x67, 0x4d, 0, 0, 0, 1, 0x68, 0xee, 0, 0, 0, 1, 0x40 | nalType, 0x88, 0x84]);
  }
  return Buffer.from([0, 0, 0, 1, 0x40, 0x01, 0, 0, 0, 1, 0x42, 0x01, 0, 0, 0, 1, (nalType << 1) & 0xff, 0x01, 0xaf]);
}

function ivfWithSeqHeader(): Buffer {
  const header = Buffer.alloc(32);
  header.write("DKIF", 0, "ascii");
  const payload = Buffer.from([0x12, 0x00]); // OBU header: type 1 (seq header) is bits: (0x12>>3)&0xf == 2? build explicitly
  payload[0] = (1 << 3) | 0x2; // has_size + type=1 -> 0x0a
  const frameHeader = Buffer.alloc(12);
  frameHeader.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, frameHeader, payload]);
}

const KEY_H264 = annexB(5, "h264");
const NONKEY_H264 = annexB(1, "h264");

function okResult(candidate: EncoderCandidate): ProbeRunResult {
  const stdout = candidate.codec === "av1" ? ivfWithSeqHeader() : annexB(candidate.codec === "h265" ? 19 : 5, candidate.codec);
  return { status: 0, stdout, stderr: "" };
}

/** Runner that fails an allowlist of encoders with given stderr, succeeds others. */
function scriptedRunner(failures: Record<string, string>, calls: string[]): HwProbeRunnerFn {
  return (args, ctx) => {
    calls.push(ctx.candidate.ffmpegEncoder);
    const err = failures[ctx.candidate.ffmpegEncoder];
    if (err !== undefined) return { status: 1, stdout: Buffer.alloc(0), stderr: err };
    return okResult(ctx.candidate);
  };
}

const FACTS: DeviceFacts = { platform: "windows", graphicCard: "NVIDIA GeForce RTX 4070", role: "agent" };

// --- candidate list / probe args -------------------------------------------

test("candidate chain: nvenc,qsv,vaapi,amf,videotoolbox,vulkan,software", () => {
  const chain = buildCandidateList("h264");
  assert.deepEqual(
    chain.map((c) => c.vendor),
    ["nvenc", "qsv", "vaapi", "amf", "videotoolbox", "vulkan", "software"],
  );
  assert.equal(chain.at(-1)!.ffmpegEncoder, "libx264");
  assert.equal(chain.at(-1)!.software, true);
  assert.equal(buildCandidateList("h265").at(-1)!.ffmpegEncoder, "libx265");
  assert.equal(buildCandidateList("av1").at(-1)!.ffmpegEncoder, "libsvtav1");
  assert.equal(buildCandidateList("av1")[0].ffmpegEncoder, "av1_nvenc");
  assert.equal(buildCandidateList("h264").find((c) => c.vendor === "vulkan")!.ffmpegEncoder, "h264_vulkan");
});

test("probe args carry the encoder and vaapi/vulkan device plumbing", () => {
  const vaapi = buildCandidateList("h264").find((c) => c.vendor === "vaapi")!;
  const va = buildHwProbeArgs(vaapi, { vaapiDevice: "/dev/dri/renderD129" });
  assert.ok(va.includes("-vaapi_device") && va.includes("/dev/dri/renderD129"));
  assert.ok(va.join(" ").includes("hwupload"));
  assert.equal(va[va.indexOf("-c:v") + 1], "h264_vaapi");
  const nv = buildHwProbeArgs(buildCandidateList("h264")[0]);
  assert.equal(nv[nv.indexOf("-c:v") + 1], "h264_nvenc");
  assert.ok(nv.join(" ").includes("testsrc2"));
});

test("classifyProbeFailure: session-limit, vaapi device, nvenc driver, timeout", () => {
  assert.equal(classifyProbeFailure({ stderr: "NVENC session limit reached", status: 1 }), "session-limit");
  assert.equal(classifyProbeFailure({ stderr: "Failed to initialise VAAPI connection: /dev/dri/renderD0", status: 1 }), "device-missing");
  assert.equal(classifyProbeFailure({ stderr: "Cannot load nvcuda.dll / Failed to initialise NVENC", status: 1 }), "missing-driver");
  assert.equal(classifyProbeFailure({ stderr: "Unknown encoder 'h264_qsv'", status: 1 }), "encoder-missing");
  assert.equal(classifyProbeFailure({ timedOut: true }), "timeout");
  assert.equal(classifyProbeFailure({ status: 1, stderr: "boom" }), "nonzero-exit");
});

test("outputHasKeyframe: h264 IDR / h265 IDR / av1 seq-header / negatives", () => {
  assert.equal(outputHasKeyframe("h264", KEY_H264), true);
  assert.equal(outputHasKeyframe("h264", NONKEY_H264), false);
  assert.equal(outputHasKeyframe("h265", annexB(19, "h265")), true);
  assert.equal(outputHasKeyframe("h265", annexB(1, "h265")), false);
  assert.equal(outputHasKeyframe("av1", ivfWithSeqHeader()), true);
  assert.equal(outputHasKeyframe("h264", Buffer.alloc(0)), false);
});

// --- selection: ordering + simulated failures -------------------------------

test("nvenc missing driver -> falls through to qsv, failures classified", async () => {
  const calls: string[] = [];
  const events: string[] = [];
  const sel = new EncoderSelector({
    runner: scriptedRunner({ h264_nvenc: "Cannot load nvcuda.dll: driver not loaded" }, calls),
  });
  sel.onEvent((e) => events.push(e.type));
  const result = await sel.select("h264", { facts: FACTS });
  assert.equal(result.candidate.vendor, "qsv");
  assert.deepEqual(calls, ["h264_nvenc", "h264_qsv"]);
  assert.equal(result.probeResults[0].failureKind, "missing-driver");
  assert.equal(result.liveOptions.vendor, "qsv");
  assert.equal(result.liveOptions.encoder, "h264_qsv");
  assert.equal(result.liveOptions.codec, "h264");
  assert.ok(events.includes("encoder.probe_failed") && events.includes("encoder.selected"));
  // report is media.quirks.report-shaped
  assert.equal(result.report.type, "media.quirks.report");
  assert.equal(result.report.v, 1);
  assert.equal(result.report.encoder, "h264_qsv");
  assert.equal(result.report.vendor, "qsv");
});

test("nvenc session-limit error -> classified session-limit, next candidate used", async () => {
  const calls: string[] = [];
  const sel = new EncoderSelector({
    runner: scriptedRunner({ h264_nvenc: "NVENC Error: too many sessions (session limit)", h264_qsv: "Unknown encoder 'h264_qsv'" }, calls),
  });
  const result = await sel.select("h264", { facts: FACTS });
  assert.equal(result.candidate.vendor, "vaapi");
  assert.equal(result.probeResults[0].failureKind, "session-limit");
  assert.equal(result.probeResults[1].failureKind, "encoder-missing");
});

test("vaapi device missing (and all HW fails) -> software libx264 last rung", async () => {
  const calls: string[] = [];
  const failures: Record<string, string> = {
    h264_nvenc: "no NVENC capable devices found",
    h264_qsv: "MFX_ERR_DEVICE_FAILED",
    h264_vaapi: "Failed to initialise VAAPI connection: /dev/dri/renderD128",
    h264_amf: "AMF not available",
    h264_videotoolbox: "VideoToolbox not supported on this platform",
    h264_vulkan: "vulkan: no device found",
  };
  const sel = new EncoderSelector({ runner: scriptedRunner(failures, calls) });
  const result = await sel.select("h264", { facts: FACTS });
  assert.equal(result.candidate.vendor, "software");
  assert.equal(result.candidate.ffmpegEncoder, "libx264");
  assert.equal(calls.length, 7);
  assert.equal(result.probeResults.find((r) => r.candidate.vendor === "vaapi")!.failureKind, "device-missing");
});

test("no-keyframe probe output is rejected and falls back", async () => {
  const calls: string[] = [];
  const runner: HwProbeRunnerFn = (_args, ctx) => {
    calls.push(ctx.candidate.ffmpegEncoder);
    if (ctx.candidate.vendor === "nvenc") return { status: 0, stdout: NONKEY_H264, stderr: "" };
    return okResult(ctx.candidate);
  };
  const sel = new EncoderSelector({ runner });
  const result = await sel.select("h264", { facts: FACTS });
  assert.equal(result.candidate.vendor, "qsv");
  assert.equal(result.probeResults[0].failureKind, "no-keyframe");
});

test("probe timeout: hanging runner is raced out at timeoutMs and falls back", async () => {
  const runner: HwProbeRunnerFn = (_args, ctx) => {
    if (ctx.candidate.vendor === "nvenc") return new Promise(() => {}); // never settles
    return okResult(ctx.candidate);
  };
  const sel = new EncoderSelector({ runner, timeoutMs: 40 });
  const result = await sel.select("h264", { facts: FACTS });
  assert.equal(result.candidate.vendor, "qsv");
  assert.equal(result.probeResults[0].failureKind, "timeout");
});

test("all candidates fail (incl. software) -> NoUsableEncoderError with probeResults", async () => {
  const runner: HwProbeRunnerFn = () => ({ status: 1, stdout: Buffer.alloc(0), stderr: "nope" });
  const sel = new EncoderSelector({ runner });
  await assert.rejects(sel.select("h264", { facts: FACTS }), (e: unknown) => {
    assert.ok(e instanceof NoUsableEncoderError);
    assert.equal((e as NoUsableEncoderError).probeResults.length, 7);
    return true;
  });
});

// --- quirks honouring ---------------------------------------------------------

function snapshotWith(over: Partial<QuirksSnapshot>): QuirksSnapshot {
  const engine = new GpuQuirkEngine();
  return { ...engine.evaluate(FACTS), ...over };
}

test("quirk force_software_encoder: only software is probed", async () => {
  const calls: string[] = [];
  const sel = new EncoderSelector({ runner: scriptedRunner({}, calls) });
  const result = await sel.select("h264", { facts: FACTS, snapshot: snapshotWith({ force_software_encoder: true }) });
  assert.deepEqual(calls, ["libx264"]);
  assert.equal(result.candidate.software, true);
  assert.equal(result.report.action, "force_software");
  assert.deepEqual(result.quirkNotes, ["force_software_encoder: hardware candidates skipped"]);
});

test("quirk disable_nvenc_encoder: nvenc skipped entirely", async () => {
  const calls: string[] = [];
  const sel = new EncoderSelector({ runner: scriptedRunner({}, calls) });
  const result = await sel.select("h264", { facts: FACTS, snapshot: snapshotWith({ disable_nvenc_encoder: true, matched: ["disable_nvenc_encoder"] }) });
  assert.equal(calls[0], "h264_qsv");
  assert.equal(result.candidate.vendor, "qsv");
  assert.equal(result.report.quirkId, "disable_nvenc_encoder");
  assert.equal(result.report.action, "disable_codec");
  assert.deepEqual(result.report.quirks, [{ id: "disable_nvenc_encoder", action: "disable_codec" }]);
});

test("quirk disable_h265_codec: h265 request downgrades to h264 chain", async () => {
  const calls: string[] = [];
  const sel = new EncoderSelector({ runner: scriptedRunner({}, calls) });
  const result = await sel.select("h265", { facts: FACTS, snapshot: snapshotWith({ disable_h265_codec: true, matched: ["disable_h265_codec"] }) });
  assert.equal(result.codec, "h264");
  assert.equal(result.requestedCodec, "h265");
  assert.equal(result.candidate.ffmpegEncoder, "h264_nvenc");
  assert.ok(result.quirkNotes.some((n) => n.includes("disable_h265_codec")));
});

test("quirk engine integration: GpuQuirkEngine.evaluate() drives filtering", async () => {
  // Old NVIDIA GTX 6xx machine: shipped rule fires disable_h265_codec.
  const engine = new GpuQuirkEngine();
  const facts: DeviceFacts = { role: "controller", platform: "windows", graphicCard: "NVIDIA GeForce GTX 680" };
  const snap = engine.evaluate(facts);
  assert.equal(snap.disable_h265_codec, true);
  const calls: string[] = [];
  const sel = new EncoderSelector({ runner: scriptedRunner({}, calls), quirkEngine: engine, deviceFacts: facts });
  const result = await sel.select("h265");
  assert.equal(result.codec, "h264");
  assert.equal(result.gpuFingerprint, snap.gpuFingerprint);
});

// --- caching ------------------------------------------------------------------

test("hardware success is cached per fingerprint: second select does not re-probe", async () => {
  const calls: string[] = [];
  const sel = new EncoderSelector({ runner: scriptedRunner({ h264_nvenc: "driver missing" }, calls) });
  const first = await sel.select("h264", { facts: FACTS });
  assert.equal(first.fromCache, false);
  const callsAfterFirst = calls.length;
  const second = await sel.select("h264", { facts: FACTS });
  assert.equal(second.fromCache, true);
  assert.equal(second.candidate.vendor, "qsv");
  assert.equal(calls.length, callsAfterFirst);
});

test("software-only selection is NEVER cached: next start re-probes", async () => {
  const calls: string[] = [];
  const failures: Record<string, string> = {};
  for (const c of buildCandidateList("h264")) if (!c.software) failures[c.ffmpegEncoder] = "hw unavailable";
  const sel = new EncoderSelector({ runner: scriptedRunner(failures, calls) });
  const first = await sel.select("h264", { facts: FACTS });
  assert.equal(first.candidate.software, true);
  const afterFirst = calls.length;
  const second = await sel.select("h264", { facts: FACTS });
  assert.equal(second.fromCache, false);
  assert.equal(calls.length, afterFirst + 7); // full re-probe
  // and the shared cache holds nothing for this fingerprint
  assert.equal(sel.probeCache.getCachedProbe("encoder", first.gpuFingerprint, 0, "v13:h264"), undefined);
});

test("invalidateCache drops a cached hardware selection", async () => {
  const sel = new EncoderSelector({ runner: scriptedRunner({}, []) });
  const first = await sel.select("h264", { facts: FACTS });
  assert.equal(sel.invalidateCache(first.gpuFingerprint, "h264"), true);
  const second = await sel.select("h264", { facts: FACTS });
  assert.equal(second.fromCache, false);
});

// --- watchdog -------------------------------------------------------------------

function chain(): EncoderCandidate[] {
  return buildCandidateList("h264");
}

test("watchdog: healthy stream (AUs + keyframes) stays ok", () => {
  const wd = new EncoderWatchdog({ candidates: chain(), stallMs: 1000, now: () => 0 });
  wd.attach(chain()[0], 0);
  wd.recordAccessUnit(true, 100);
  wd.recordAccessUnit(false, 500);
  assert.equal(wd.check(900).action, "ok");
  assert.equal(wd.check(1200).action, "ok"); // last AU at 500, stall is 1000
});

test("watchdog: stall-no-au -> fallback to next candidate with backoff, event emitted", () => {
  const events: string[] = [];
  const wd = new EncoderWatchdog({ candidates: chain(), stallMs: 1000, baseBackoffMs: 250, now: () => 0 });
  wd.onEvent((e) => events.push(e.type));
  wd.attach(chain()[0], 0);
  const decision = wd.check(1500); // no AU ever
  assert.equal(decision.action, "fallback");
  assert.equal(decision.reason, "stall-no-au");
  assert.equal(decision.nextCandidate!.vendor, "qsv");
  assert.equal(decision.backoffMs, 250);
  assert.equal(wd.currentCandidate!.vendor, "qsv");
  assert.deepEqual(events, ["encoder.fallback"]);
  const report = wd.toQuirksReport("abc123");
  assert.equal(report!.type, "media.quirks.report");
  assert.equal(report!.encoder, "h264_qsv");
  assert.equal(report!.quirkId, "encoder-fallback:stall-no-au");
});

test("watchdog: AUs but never a keyframe -> no-keyframe fallback", () => {
  const wd = new Watchdog({ candidates: chain(), stallMs: 5000, keyframeTimeoutMs: 1000, now: () => 0 });
  wd.attach(chain()[0], 0);
  wd.recordAccessUnit(false, 100);
  wd.recordAccessUnit(false, 800);
  const decision = wd.check(1200);
  assert.equal(decision.action, "fallback");
  assert.equal(decision.reason, "no-keyframe");
});

test("watchdog: mid-stream crash (nonzero exit) -> fallback; clean exit also handled", () => {
  const wd = new EncoderWatchdog({ candidates: chain(), now: () => 0 });
  wd.attach(chain()[0], 0);
  const crash = wd.recordExit(1, 5000);
  assert.equal(crash.action, "fallback");
  assert.equal(crash.reason, "process-exit-nonzero");
  assert.equal(crash.nextCandidate!.vendor, "qsv");
  const wd2 = new EncoderWatchdog({ candidates: chain(), now: () => 0 });
  wd2.attach(chain()[0], 0);
  assert.equal(wd2.recordExit(0, 100).reason, "process-exit");
});

test("watchdog: exponential backoff 250/500/1000... capped, max-restarts window exhausts", () => {
  assert.deepEqual([0, 1, 2, 3, 9].map((a) => exponentialBackoffMs(a, 250, 1000)), [250, 500, 1000, 1000, 1000]);
  const wd = new EncoderWatchdog({
    candidates: chain(), maxRestarts: 3, windowMs: 60000, baseBackoffMs: 250, now: () => 0,
  });
  wd.attach(chain()[0], 0);
  const d1 = wd.recordExit(1, 0);
  const d2 = wd.recordExit(1, 1000);
  const d3 = wd.recordExit(1, 2000);
  assert.deepEqual([d1.backoffMs, d2.backoffMs, d3.backoffMs], [250, 500, 1000]);
  assert.equal(d3.nextCandidate!.vendor, "amf");
  // 4th crash inside the window: budget exhausted, no restart loop.
  const d4 = wd.recordExit(1, 3000);
  assert.equal(d4.action, "exhausted");
  assert.equal(wd.fallbackHistory.length, 3);
});

test("watchdog: restart() sleeps the backoff (fake sleep) then restarts next candidate", async () => {
  const sleeps: number[] = [];
  const wd = new EncoderWatchdog({
    candidates: chain(), stallMs: 100, now: () => 0,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  wd.attach(chain()[0], 0);
  const decision = wd.check(500);
  const restartedWith: string[] = [];
  const did = await wd.restart(decision, async (next) => { restartedWith.push(next.ffmpegEncoder); });
  assert.equal(did, true);
  assert.deepEqual(sleeps, [250]);
  assert.deepEqual(restartedWith, ["h264_qsv"]);
  // an "ok" decision never sleeps/restarts
  const noop = await wd.restart({ action: "ok", backoffMs: 0, restartCount: 0, attempt: 0 }, async () => { restartedWith.push("nope"); });
  assert.equal(noop, false);
  assert.deepEqual(sleeps, [250]);
});

test("watchdog: stats-sample check folds in frames/keyframes counters", () => {
  const wd = new EncoderWatchdog({ candidates: chain(), stallMs: 1000, keyframeTimeoutMs: 1000, now: () => 0 });
  wd.attach(chain()[0], 0);
  // encoder reports frames + keyframes via stats polling
  assert.equal(wd.check(100, { framesEmitted: 30, keyframesEmitted: 1 }).action, "ok");
  assert.equal(wd.check(500, { framesEmitted: 60, keyframesEmitted: 1 }).action, "ok");
  // counters freeze -> stall
  const d = wd.check(2000, { framesEmitted: 60, keyframesEmitted: 1 });
  assert.equal(d.action, "fallback");
  assert.equal(d.reason, "stall-no-au");
});

test("attachWatchdogToLiveEncoder: onFrame feeds AU, fallback hot-switches encoder", async () => {
  let frameCb: ((f: { keyframe: boolean }) => void) | null = null;
  const switches: Array<{ codec: string; opts?: { vendor?: string; encoder?: string } }> = [];
  const fakeLive = {
    stats: { framesEmitted: 10, keyframesEmitted: 1, running: true, encoder: "h264_nvenc", codec: "h264" },
    onFrame(cb: (f: { keyframe: boolean }) => void) { frameCb = cb; return this; },
    async switchCodec(codec: string, opts?: { vendor?: string; encoder?: string }) { switches.push({ codec, opts }); },
  };
  const wd = new EncoderWatchdog({ candidates: chain(), stallMs: 1000, sleep: async () => {}, now: () => 0 });
  const detach = attachWatchdogToLiveEncoder(wd, fakeLive, chain()[0], { pollIntervalMs: 10000 });
  assert.ok(frameCb);
  (frameCb as unknown as (f: { keyframe: boolean }) => void)({ keyframe: true });
  const decision = wd.check(100); // keyframe seen via onFrame -> ok
  assert.equal(decision.action, "ok");
  // simulate crash -> switch
  const crash = wd.recordExit(137, 200);
  await wd.restart(crash, async (next) => { await fakeLive.switchCodec(next.codec, { vendor: next.vendor, encoder: next.ffmpegEncoder }); });
  assert.deepEqual(switches, [{ codec: "h264", opts: { vendor: "qsv", encoder: "h264_qsv" } }]);
  detach();
});

test("selector.watchdog() chains from the selection's fallback candidates", async () => {
  const sel = new EncoderSelector({ runner: scriptedRunner({}, []) });
  const selection = await sel.select("h264", { facts: FACTS });
  const wd = sel.watchdog(selection, { stallMs: 100, now: () => 0 });
  wd.attach(selection.candidate, 0);
  const d = wd.check(500);
  assert.equal(d.nextCandidate!.vendor, "qsv");
});
