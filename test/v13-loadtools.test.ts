/**
 * YoYoRemote v13 — unit tests for the load/netem/soak harness pure helpers.
 *
 * Covers ONLY pure functions (percentiles, regression, tc command builders,
 * arg parsing, E2E output parsing, soak verdicts). No network, no `tc`
 * execution, no spawned servers: the three scripts' runners are exercised
 * on Linux by the coordinator with the documented commands.
 *
 * Run: TMPDIR=/tmp node --test test/v13-loadtools.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  percentile,
  summarizeLatencies,
  linearRegression,
  encodeSyntheticFrame,
  decodeSyntheticFrame,
  parseLoadArgs,
  evaluateGates,
  LOAD_DEFAULTS,
} from "../scripts/v13-load-test.mjs";
import {
  NETEM_PROFILES,
  NETEM_PROFILE_NAMES,
  buildNetemParams,
  buildQdiscCommands,
  buildTeardownCommands,
  parseNetemArgs,
  parseE2eRun,
  expectedTransport,
  formatNetemMarkdown,
} from "../scripts/v13-netem-e2e.mjs";
import {
  parseSoakArgs,
  judgeSoakSamples,
  formatSoakCsv,
  summarizeSoak,
  SOAK_DEFAULTS,
} from "../scripts/v13-soak.mjs";

// ---------------------------------------------------------------------------
// percentile / summarizeLatencies
// ---------------------------------------------------------------------------

describe("percentile (linear interpolation)", () => {
  it("returns endpoints and median for a known sample", () => {
    const v = [10, 20, 30, 40];
    assert.equal(percentile(v, 0), 10);
    assert.equal(percentile(v, 100), 40);
    assert.equal(percentile(v, 50), 25);
    assert.equal(percentile([5], 99), 5);
  });
  it("returns null for empty input and throws out of range", () => {
    assert.equal(percentile([], 50), null);
    assert.throws(() => percentile([1], 101), /out of range/);
    assert.throws(() => percentile([1], -1), /out of range/);
  });
  it("does not mutate the input array", () => {
    const v = [30, 10, 20];
    percentile(v, 50);
    assert.deepEqual(v, [30, 10, 20]);
  });
});

describe("summarizeLatencies", () => {
  it("summarizes a known distribution", () => {
    const s = summarizeLatencies([1, 2, 3, 4, 100]);
    assert.equal(s.count, 5);
    assert.equal(s.min, 1);
    assert.equal(s.max, 100);
    assert.equal(s.mean, 22);
    assert.equal(s.p50, 3);
    // n=5: p95 rank = 0.95*4 = 3.8 -> 4 + 0.8*(100-4) = 80.8; p99 rank 3.96 -> 96.16
    assert.ok(Math.abs(s.p95 - 80.8) < 1e-9, `p95=${s.p95}`);
    assert.ok(Math.abs(s.p99 - 96.16) < 1e-9, `p99=${s.p99}`);
  });
  it("returns nulls for empty input", () => {
    const s = summarizeLatencies([]);
    assert.equal(s.count, 0);
    assert.equal(s.p50, null);
    assert.equal(s.p99, null);
  });
});

// ---------------------------------------------------------------------------
// linearRegression
// ---------------------------------------------------------------------------

describe("linearRegression", () => {
  it("recovers an exact line", () => {
    const xs = [0, 1, 2, 3, 4];
    const ys = xs.map((x) => 2 * x + 1);
    const r = linearRegression(xs, ys);
    assert.ok(Math.abs(r.slope - 2) < 1e-12);
    assert.ok(Math.abs(r.intercept - 1) < 1e-12);
    assert.ok(Math.abs(r.r2 - 1) < 1e-12);
    assert.equal(r.n, 5);
  });
  it("handles flat / degenerate series", () => {
    const flat = linearRegression([0, 1, 2], [7, 7, 7]);
    assert.equal(flat.slope, 0);
    assert.equal(flat.r2, 0);
    assert.deepEqual(linearRegression([], []), { slope: 0, intercept: 0, r2: 0, n: 0 });
    assert.equal(linearRegression([1], [5]).n, 1);
  });
  it("detects a negative slope", () => {
    const r = linearRegression([0, 1, 2, 3], [10, 8, 6, 4]);
    assert.ok(Math.abs(r.slope + 2) < 1e-12);
  });
});

// ---------------------------------------------------------------------------
// Synthetic YRM1 frames
// ---------------------------------------------------------------------------

describe("encodeSyntheticFrame / decodeSyntheticFrame", () => {
  it("round-trips timestamp and seq through a hub-valid YRM1 header", () => {
    const buf = encodeSyntheticFrame({ roomId: "room-abc", seq: 42, sendTsMs: 1730000000123, frameBytes: 1024, keyframe: true, agentIndex: 7 });
    const decoded = decodeSyntheticFrame(buf);
    assert.ok(decoded, "frame must decode");
    assert.equal(decoded.sendTsMs, 1730000000123);
    assert.equal(decoded.seq, 42);
    assert.equal(decoded.header.type, 4); // VIDEO_H264
    assert.equal(decoded.header.width, 1280);
    assert.equal(decoded.header.height, 720);
    assert.equal(decoded.header.flags & 1, 1); // KEYFRAME
    assert.ok(decoded.header.roomId >= 0);
  });
  it("rejects non-YRM1 / truncated / wrong-type buffers", () => {
    assert.equal(decodeSyntheticFrame(Buffer.alloc(3)), null);
    assert.equal(decodeSyntheticFrame(Buffer.from("not a yrm frame at all, padded........")), null);
    const buf = encodeSyntheticFrame({ roomId: "r", seq: 1, sendTsMs: 1000, frameBytes: 256 });
    assert.equal(decodeSyntheticFrame(buf.subarray(0, 20)), null);
  });
  it("enforces a payload big enough for the embedded stamps", () => {
    // frameBytes < 12 is clamped to 16 so stamps always fit.
    const buf = encodeSyntheticFrame({ roomId: "r", seq: 9, sendTsMs: 555, frameBytes: 1 });
    const decoded = decodeSyntheticFrame(buf);
    assert.equal(decoded?.sendTsMs, 555);
    assert.equal(decoded?.seq, 9);
  });
});

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

describe("parseLoadArgs", () => {
  it("defaults to the documented SLA run shape", () => {
    const o = parseLoadArgs([]);
    assert.equal(o.agents, 50);
    assert.equal(o.controllers, 200);
    assert.equal(o.fps, 30);
    assert.equal(o.p99Ms, 150);
    assert.equal(o.rssGrowthPct, 20);
  });
  it("parses overrides", () => {
    const o = parseLoadArgs(["--agents", "5", "--controllers", "20", "--ramp", "2.5", "--duration", "7", "--json", "--json-out", "/tmp/x.json", "--base-url", "http://127.0.0.1:9"]);
    assert.equal(o.agents, 5);
    assert.equal(o.controllers, 20);
    assert.equal(o.rampSec, 2.5);
    assert.equal(o.durationSec, 7);
    assert.equal(o.json, true);
    assert.equal(o.jsonOut, "/tmp/x.json");
    assert.equal(o.baseUrl, "http://127.0.0.1:9");
  });
  it("rejects unknown flags, missing values, and invalid ranges", () => {
    assert.throws(() => parseLoadArgs(["--bogus"]), /unknown argument/);
    assert.throws(() => parseLoadArgs(["--agents"]), /requires a value/);
    assert.throws(() => parseLoadArgs(["--agents", "0"]), />= 1/);
    assert.throws(() => parseLoadArgs(["--frame-bytes", "4"]), />= 16/);
    assert.throws(() => parseLoadArgs(["--fps", "abc"]), /expects a number/);
  });
});

// ---------------------------------------------------------------------------
// evaluateGates
// ---------------------------------------------------------------------------

function baseReport(overrides = {}) {
  return {
    latencyMs: { count: 100, min: 1, max: 40, mean: 5, p50: 3, p95: 20, p99: 60 },
    connectRate: 1,
    connected: { agents: 50, controllers: 200 },
    requested: { agents: 50, controllers: 200 },
    authFailures: 0,
    droppedFrames: 2,
    expectedFrames: 10000,
    droppedFrameRate: 0.0002,
    serverCrashes: 0,
    rssBaselineBytes: 100 * 1048576,
    rssEndBytes: 105 * 1048576,
    rssGrowthPct: 5,
    ...overrides,
  };
}

describe("evaluateGates", () => {
  it("passes a healthy report", () => {
    const gates = evaluateGates(baseReport(), { ...LOAD_DEFAULTS });
    assert.equal(gates.length, 5);
    assert.ok(gates.every((g: any) => g.pass), gates.filter((g: any) => !g.pass).map((g: any) => g.name).join(","));
  });
  it("fails when p99 breaches the SLA", () => {
    const gates = evaluateGates(baseReport({ latencyMs: { count: 10, min: 1, max: 900, mean: 100, p50: 50, p95: 400, p99: 800 } }), { ...LOAD_DEFAULTS });
    const g = gates.find((x: any) => x.name.includes("p99"));
    assert.equal(g.pass, false);
  });
  it("fails with no latency samples", () => {
    const gates = evaluateGates(baseReport({ latencyMs: { count: 0, min: null, max: null, mean: null, p50: null, p95: null, p99: null } }), { ...LOAD_DEFAULTS });
    assert.equal(gates.find((x: any) => x.name.includes("p99")).pass, false);
  });
  it("skips (passes) the RSS gate when no /proc sampling exists", () => {
    const gates = evaluateGates(baseReport({ rssBaselineBytes: null, rssEndBytes: null, rssGrowthPct: null }), { ...LOAD_DEFAULTS });
    const g = gates.find((x: any) => x.name.includes("RSS"));
    assert.equal(g.pass, true);
    assert.match(g.detail, /skipped/);
  });
  it("fails on crashes, bad connect rate, and high drop rate", () => {
    const gates = evaluateGates(baseReport({ serverCrashes: 1, connectRate: 0.5, droppedFrameRate: 0.5, droppedFrames: 5000 }), { ...LOAD_DEFAULTS });
    assert.equal(gates.find((x: any) => x.name.includes("crashes")).pass, false);
    assert.equal(gates.find((x: any) => x.name.includes("connect+auth")).pass, false);
    assert.equal(gates.find((x: any) => x.name.includes("drop rate")).pass, false);
  });
});

// ---------------------------------------------------------------------------
// Netem profiles & tc builders
// ---------------------------------------------------------------------------

describe("buildNetemParams", () => {
  it("renders the documented profiles", () => {
    assert.equal(buildNetemParams("lan"), "delay 1ms");
    assert.equal(buildNetemParams("4g"), "delay 40ms 10ms loss 0.5%");
    assert.equal(buildNetemParams("wifi"), "delay 80ms 30ms loss 2%");
    assert.equal(buildNetemParams("lossy10"), "delay 60ms loss 10%");
    assert.equal(buildNetemParams("3g"), "delay 150ms loss 1%");
    assert.equal(NETEM_PROFILE_NAMES.length, 5);
    assert.equal(NETEM_PROFILES["3g"].rateMbit, 2);
  });
  it("throws on unknown profiles", () => {
    assert.throws(() => buildNetemParams("dialup"), /unknown netem profile/);
  });
});

describe("buildQdiscCommands", () => {
  it("scope=all is a single root netem (with native rate for 3G)", () => {
    const cmds = buildQdiscCommands("3g", { scope: "all" });
    assert.equal(cmds.length, 1);
    assert.deepEqual(cmds[0].slice(0, 5), ["qdisc", "replace", "dev", "lo", "root"]);
    assert.ok(cmds[0].includes("netem"));
    assert.ok(cmds[0].includes("2mbit"), cmds[0].join(" "));
    const lan = buildQdiscCommands("lan", { scope: "all" });
    assert.ok(lan[0].includes("delay"), lan[0].join(" "));
  });
  it("scope=udp is HTB + netem child + u32 UDP filters, rate on the class", () => {
    const cmds = buildQdiscCommands("wifi", { scope: "udp" });
    assert.ok(cmds.some((c: any) => c.includes("htb")));
    assert.ok(cmds.some((c: any) => c.includes("netem")));
    assert.ok(cmds.some((c: any) => c.includes("filter")));
    assert.ok(cmds.some((c: any) => c.includes("1:2")), "impaired class referenced");
    const g3 = buildQdiscCommands("3g", { scope: "udp" });
    assert.ok(g3.some((c: any) => c.join(" ").includes("rate 2mbit")), "3G rate lands on the HTB class");
    // every command targets the requested device
    for (const c of cmds) assert.ok(c.includes("dev") && c[c.indexOf("dev") + 1] === "lo", c.join(" "));
  });
  it("honours a custom device and rejects bad scope/profile", () => {
    const cmds = buildQdiscCommands("lan", { device: "eth0", scope: "all" });
    assert.ok(cmds[0].includes("eth0"));
    assert.throws(() => buildQdiscCommands("lan", { scope: "tcp" }), /unknown scope/);
    assert.throws(() => buildQdiscCommands("nope"), /unknown netem profile/);
  });
  it("teardown is a root qdisc del", () => {
    assert.deepEqual(buildTeardownCommands("lo")[0], ["qdisc", "del", "dev", "lo", "root"]);
  });
});

describe("parseNetemArgs", () => {
  it("defaults to all profiles, udp scope, direct mode", () => {
    const o = parseNetemArgs([]);
    assert.deepEqual(o.profiles, [...NETEM_PROFILE_NAMES]);
    assert.equal(o.scope, "udp");
    assert.equal(o.relay, 0);
    assert.equal(o.strict, false);
  });
  it("parses lists, relay, and timeout", () => {
    const o = parseNetemArgs(["--profiles", "3g,lossy10", "--relay", "1", "--scope", "all", "--timeout-ms", "1234", "--strict", "--json-out", "/tmp/n.json"]);
    assert.deepEqual(o.profiles, ["3g", "lossy10"]);
    assert.equal(o.relay, 1);
    assert.equal(o.scope, "all");
    assert.equal(o.timeoutMs, 1234);
    assert.equal(o.jsonOut, "/tmp/n.json");
  });
  it("rejects unknown profiles/flags/values", () => {
    assert.throws(() => parseNetemArgs(["--profiles", "dialup"]), /unknown profile/);
    assert.throws(() => parseNetemArgs(["--bogus"]), /unknown argument/);
    assert.throws(() => parseNetemArgs(["--relay", "2"]), /0 or 1/);
    assert.throws(() => parseNetemArgs(["--scope", "tcp"]), /udp or all/);
    assert.throws(() => parseNetemArgs(["--profiles"]), /requires a value/);
  });
});

// ---------------------------------------------------------------------------
// parseE2eRun
// ---------------------------------------------------------------------------

const GOOD_STDOUT = `
  ✓ Check 3: real UDP WebRTC connected + both DataChannels open — handshake=812ms transport=p2p_direct
  ✓ Check 4a: real frames over UDP media channel decoded — pFrames=120 decoded=118 codec=h264 size=1280x720 transport=p2p_direct
{
  "handshakeMs": 812,
  "webrtcState": "connected",
  "activeTransport": "p2p_direct",
  "p2pFramesReceived": 120,
  "decodedVideoFrames": 118,
  "leakedChildren": []
}
[v11-real] 16 passed, 0 failed
`;

describe("parseE2eRun", () => {
  it("recognises a direct P2P run from metrics JSON", () => {
    const r = parseE2eRun({ stdout: GOOD_STDOUT, stderr: "", exitCode: 0, timedOut: false });
    assert.equal(r.outcome, "p2p_direct");
    assert.equal(r.reachedP2pDirect, true);
    assert.equal(r.p2pFramesReceived, 120);
    assert.equal(r.decodedVideoFrames, 118);
    assert.equal(r.handshakeMs, 812);
    assert.equal(r.webrtcState, "connected");
    assert.equal(r.passed, 16);
    assert.equal(r.failed, 0);
    assert.equal(r.executed, true);
  });
  it("classifies TURN and WS relay fallbacks", () => {
    const turn = parseE2eRun({ stdout: GOOD_STDOUT.replaceAll("p2p_direct", "turn_relay"), stderr: "", exitCode: 0 });
    assert.equal(turn.outcome, "turn_relay");
    assert.equal(turn.reachedP2pDirect, false);
    const ws = parseE2eRun({ stdout: GOOD_STDOUT.replaceAll("p2p_direct", "ws_relay"), stderr: "", exitCode: 1 });
    assert.equal(ws.outcome, "ws_relay");
  });
  it("falls back to check-line transport / handshake when JSON is absent", () => {
    const r = parseE2eRun({ stdout: "handshake=500ms transport=p2p_direct\n[v11-real] 3 passed, 5 failed\n", stderr: "", exitCode: 1 });
    assert.equal(r.handshakeMs, 500);
    assert.equal(r.activeTransport, "p2p_direct");
    assert.equal(r.executed, false); // no p2pFramesReceived number parsed
  });
  it("reports timeouts and fatals as not executed", () => {
    const r = parseE2eRun({ stdout: "[fatal] timeout waiting for frames\n", stderr: "", exitCode: null, timedOut: true });
    assert.equal(r.timedOut, true);
    assert.equal(r.executed, false);
    assert.match(r.fatal ?? "", /timeout waiting/);
    assert.equal(r.outcome, "unknown");
  });
  it("expectedTransport follows the relay flag", () => {
    assert.equal(expectedTransport(0), "p2p_direct");
    assert.equal(expectedTransport(1), "turn_relay");
  });
  it("formatNetemMarkdown renders one row per profile", () => {
    const md = formatNetemMarkdown([
      { profile: "lan", label: "LAN", scope: "udp", relay: 0, outcome: "p2p_direct", p2pFramesReceived: 10, decodedVideoFrames: 9, handshakeMs: 100, passed: 16, failed: 0 },
      { profile: "3g", label: "3G-like", scope: "udp", relay: 0, error: "tc failed", outcome: "setup_failed", p2pFramesReceived: null, decodedVideoFrames: null, handshakeMs: null, passed: null, failed: null },
    ]);
    const lines = md.split("\n");
    assert.equal(lines.length, 4);
    assert.match(lines[2], /\| lan \(LAN\) \| udp \| 0 \| p2p_direct \| 10 \| 9 \| 100 \| 16\/0 \|/);
    assert.match(lines[3], /ERROR: tc failed/);
    assert.match(lines[3], /n\/a/);
  });
});

// ---------------------------------------------------------------------------
// Soak verdicts
// ---------------------------------------------------------------------------

function rssSeries({ n = 19, startMiB = 100, slopeMiBPerMin = 0, sampleSec = 10, noise = (_i: number) => 0 }: { n?: number; startMiB?: number; slopeMiBPerMin?: number; sampleSec?: number; noise?: (i: number) => number }) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const tSec = i * sampleSec;
    const mib = startMiB + slopeMiBPerMin * (tSec / 60) + noise(i);
    out.push({ tSec, rssBytes: Math.round(mib * 1048576) });
  }
  return out;
}

describe("judgeSoakSamples", () => {
  it("calls a flat series ok", () => {
    const v = judgeSoakSamples(rssSeries({}));
    assert.equal(v.verdict, "ok");
    assert.ok(Math.abs(v.slopeBytesPerMin) < 1);
  });
  it("calls a textbook linear leak a leak", () => {
    // 10 MiB/min for ~3 min => +30 MiB on a 100 MiB baseline (30% growth, R²=1)
    const v = judgeSoakSamples(rssSeries({ slopeMiBPerMin: 10 }));
    assert.equal(v.verdict, "leak");
    assert.ok(Math.abs(v.slopeBytesPerMin - 10 * 1048576) < 4096, `slope=${v.slopeBytesPerMin}`);
    assert.ok(v.r2 > 0.999);
    assert.ok(v.growthPct > 5);
  });
  it("does not call a noisy-but-flat series a leak", () => {
    const v = judgeSoakSamples(rssSeries({ noise: (i: number) => (i % 2 === 0 ? 2 : -2) }));
    assert.notEqual(v.verdict, "leak");
  });
  it("reports insufficient-data for <3 usable samples and ignores nulls", () => {
    assert.equal(judgeSoakSamples([]).verdict, "insufficient-data");
    assert.equal(judgeSoakSamples([{ tSec: 0, rssBytes: null }, { tSec: 10, rssBytes: 1000 }]).verdict, "insufficient-data");
  });
  it("honours a custom slope threshold", () => {
    // 0.5 MiB/min over ~3 min on a 100 MiB baseline: slope below the default
    // 1 MiB/min gate but above a tightened 0.25 MiB/min gate; R²=1 while net
    // growth (1.5%) stays under the 5% growth gate, so verdict is "suspect".
    const series = rssSeries({ slopeMiBPerMin: 0.5 });
    assert.notEqual(judgeSoakSamples(series).verdict, "leak");
    const v = judgeSoakSamples(series, { slopeBytesPerMin: 0.25 * 1048576 });
    assert.equal(v.verdict, "suspect");
    assert.equal(v.slopeOk, true);
    assert.equal(v.growthOk, false);
    // With the growth gate also lowered, the same series is a leak.
    const v2 = judgeSoakSamples(series, { slopeBytesPerMin: 0.25 * 1048576, minGrowthPct: 1 });
    assert.equal(v2.verdict, "leak");
  });
});

describe("soak CSV + summary", () => {
  it("formats header + rows with nulls as empty fields", () => {
    const csv = formatSoakCsv([
      { tSec: 0, rssBytes: 1048576, fdCount: 12, cpuJiffies: 100, onlineAgents: 5, connectedControllers: 20, activeRooms: 5, relayBytesTotal: 0, relayFramesTotal: 0, relayDropped: 0 },
      { tSec: 10, rssBytes: null, fdCount: null, cpuJiffies: null, onlineAgents: null, connectedControllers: null, activeRooms: null, relayBytesTotal: null, relayFramesTotal: null, relayDropped: null },
    ]);
    const lines = csv.trim().split("\n");
    assert.match(lines[0], /^t_sec,rss_bytes,rss_mb,fd_count,/);
    assert.equal(lines.length, 3);
    assert.match(lines[1], /^0,1048576,1\.00,12,100,5,20,5,0,0,0$/);
    assert.match(lines[2], /^10,,,,,,,,,,$/);
    assert.ok(csv.endsWith("\n"));
  });
  it("summarizeSoak aggregates RSS/FD extremes", () => {
    const s = summarizeSoak(rssSeries({ slopeMiBPerMin: 10 }));
    assert.equal(s.sampleCount, 19);
    assert.equal(s.rssMaxBytes, s.rssEndBytes);
    assert.ok(s.rssP95Bytes >= s.rssBaselineBytes);
    assert.equal(s.fdMin, null); // series has no fdCount fields
  });
});

describe("parseSoakArgs", () => {
  it("defaults to the documented 30-minute soak", () => {
    const o = parseSoakArgs([]);
    assert.equal(o.minutes, 30);
    assert.equal(o.agents, 5);
    assert.equal(o.controllers, 20);
    assert.equal(o.sampleSec, 10);
    assert.equal(o.slopeBytesPerMin, SOAK_DEFAULTS.slopeBytesPerMin);
  });
  it("parses overrides including minutes=0 (until SIGINT)", () => {
    const o = parseSoakArgs(["--minutes", "0", "--agents", "2", "--csv-out", "/tmp/s.csv", "--json"]);
    assert.equal(o.minutes, 0);
    assert.equal(o.agents, 2);
    assert.equal(o.csvOut, "/tmp/s.csv");
    assert.equal(o.json, true);
  });
  it("rejects unknown flags and invalid ranges", () => {
    assert.throws(() => parseSoakArgs(["--bogus"]), /unknown argument/);
    assert.throws(() => parseSoakArgs(["--agents", "0"]), />= 1/);
    assert.throws(() => parseSoakArgs(["--minutes", "-1"]), />= 0/);
    assert.throws(() => parseSoakArgs(["--csv-out"]), /requires a value/);
  });
});
