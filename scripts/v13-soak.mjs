#!/usr/bin/env node
/**
 * YoYoRemote v13 — soak / leak test (server + synthetic agents + controllers).
 *
 * Spawns the REAL server (ephemeral port, throwaway data dir) plus 5 fake
 * agents and 20 fake controllers (protocol-level, same harness as
 * scripts/v13-load-test.mjs), streams YRM1 frames the whole time, and samples
 * server RSS / FD count / handle-ish gauges every 10 s. At the end it fits a
 * least-squares line to RSS-over-time: a statistically convincing positive
 * slope (monotonic leak) fails the run. Every sample is written to CSV.
 *
 * Run on the Linux VM / VPS:
 *   node scripts/v13-soak.mjs --minutes 30 --csv-out /tmp/v13-soak.csv \
 *     --json-out /tmp/v13-soak.json
 *   node scripts/v13-soak.mjs --minutes 2 --csv-out -      # quick smoke (see below)
 *
 * Leak gate (all must hold to pass):
 *   - RSS slope > threshold bytes/min (default 1 MiB/min) with R^2 >= 0.5
 *     and net RSS growth > 5% of baseline  =>  LEAK (fail)
 *   - server crashed at any point                          =>  fail
 *   - growth without a convincing fit is reported as a warning verdict
 *     ("suspect") but does NOT fail by itself (GC/JIT noise is real).
 *
 * Exit codes: 0 = no leak detected, 1 = leak / crash / fatal sample failure,
 * 2 = setup error. `--minutes 0` means: run until SIGINT (then verdict on
 * whatever was collected; needs >= 3 samples to judge).
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FakeAgent,
  FakeController,
  bootstrapAccount,
  fetchServerMetrics,
  linearRegression,
  percentile,
  readProcSample,
  sleep,
  spawnServer,
  waitForHealth,
} from "./v13-load-test.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOAK_USERNAME = "soakv13";
const SOAK_PASS = ["v13", "soak", "pass", "42"].join("-");

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested by test/v13-loadtools.test.ts)
// ---------------------------------------------------------------------------

export const SOAK_DEFAULTS = Object.freeze({
  minutes: 30,
  agents: 5,
  controllers: 20,
  fps: 30,
  frameBytes: 65536,
  sampleSec: 10,
  slopeBytesPerMin: 1048576, // 1 MiB/min
  minR2: 0.5,
  minGrowthPct: 5,
  csvOut: null,
  jsonOut: null,
  json: false,
  keepData: false,
});

const SOAK_ARG_SPECS = {
  "--minutes": ["minutes", "num"],
  "--agents": ["agents", "int"],
  "--controllers": ["controllers", "int"],
  "--fps": ["fps", "int"],
  "--frame-bytes": ["frameBytes", "int"],
  "--sample-sec": ["sampleSec", "num"],
  "--slope-bytes-per-min": ["slopeBytesPerMin", "num"],
  "--min-r2": ["minR2", "num"],
  "--min-growth-pct": ["minGrowthPct", "num"],
  "--csv-out": ["csvOut", "str"],
  "--json-out": ["jsonOut", "str"],
};

/** Parse soak CLI args. Throws on unknown flags / invalid values. */
export function parseSoakArgs(argv) {
  const opts = { ...SOAK_DEFAULTS, json: false, keepData: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") { opts.json = true; continue; }
    if (arg === "--keep-data") { opts.keepData = true; continue; }
    const spec = SOAK_ARG_SPECS[arg];
    if (!spec) throw new Error(`unknown argument: ${arg}`);
    const raw = argv[++i];
    if (raw === undefined) throw new Error(`${arg} requires a value`);
    if (spec[1] === "str") opts[spec[0]] = raw;
    else {
      const val = spec[1] === "int" ? Number.parseInt(raw, 10) : Number(raw);
      if (!Number.isFinite(val)) throw new Error(`${arg} expects a number, got: ${raw}`);
      opts[spec[0]] = val;
    }
  }
  if (opts.agents < 1) throw new Error("--agents must be >= 1");
  if (opts.controllers < 0) throw new Error("--controllers must be >= 0");
  if (opts.sampleSec < 1) throw new Error("--sample-sec must be >= 1");
  if (opts.minutes < 0) throw new Error("--minutes must be >= 0 (0 = run until SIGINT)");
  if (opts.slopeBytesPerMin < 0) throw new Error("--slope-bytes-per-min must be >= 0");
  return opts;
}

export const SOAK_USAGE = `Usage: node scripts/v13-soak.mjs [options]
  --minutes N              soak length in minutes, 0 = until SIGINT (default 30)
  --agents N               synthetic agents (default 5)
  --controllers M          synthetic controllers (default 20)
  --fps N                  frames/sec per agent (default 30)
  --frame-bytes N          synthetic frame size (default 65536)
  --sample-sec N           sampling interval seconds (default 10)
  --slope-bytes-per-min N  leak slope threshold B/min (default 1048576 = 1 MiB/min)
  --min-r2 N               slope fit R^2 needed to call a leak (default 0.5)
  --min-growth-pct N       net RSS growth % needed to call a leak (default 5)
  --csv-out PATH           sample CSV path ("-" = stdout)
  --json-out PATH          write verdict JSON to PATH
  --json                   print verdict JSON only
  --keep-data              keep the spawned server data dir
Exit: 0 no leak, 1 leak/crash, 2 setup error.`;

/**
 * Judge a set of RSS samples [{tSec, rssBytes}] (sorted by time).
 * Verdicts: "ok" (no leak), "suspect" (growing but fit/growth inconclusive),
 * "leak" (slope + R^2 + net growth all over threshold), "insufficient-data".
 * Pure — unit-tested.
 */
export function judgeSoakSamples(samples, opts = {}) {
  const slopeThreshold = opts.slopeBytesPerMin ?? SOAK_DEFAULTS.slopeBytesPerMin;
  const minR2 = opts.minR2 ?? SOAK_DEFAULTS.minR2;
  const minGrowthPct = opts.minGrowthPct ?? SOAK_DEFAULTS.minGrowthPct;
  const usable = (samples ?? []).filter((s) => s.rssBytes !== null && s.rssBytes !== undefined);
  if (usable.length < 3) {
    return { verdict: "insufficient-data", n: usable.length, slopeBytesPerMin: null, r2: null, rssBaselineBytes: null, rssEndBytes: null, growthPct: null, thresholdBytesPerMin: slopeThreshold };
  }
  const t0 = usable[0].tSec;
  const xs = usable.map((s) => (s.tSec - t0) / 60); // minutes since first sample
  const ys = usable.map((s) => s.rssBytes);
  const { slope, r2 } = linearRegression(xs, ys);
  const baseline = ys[0];
  const end = ys[ys.length - 1];
  const growthPct = baseline > 0 ? ((end - baseline) / baseline) * 100 : null;
  const slopeOk = slope > slopeThreshold;
  const r2Ok = r2 >= minR2;
  const growthOk = growthPct !== null && growthPct > minGrowthPct;
  let verdict = "ok";
  if (slopeOk && r2Ok && growthOk) verdict = "leak";
  else if ((slopeOk && (r2Ok || growthOk)) || growthOk) verdict = "suspect";
  return {
    verdict,
    n: usable.length,
    slopeBytesPerMin: slope,
    r2,
    rssBaselineBytes: baseline,
    rssEndBytes: end,
    growthPct,
    thresholdBytesPerMin: slopeThreshold,
    slopeOk, r2Ok, growthOk,
  };
}

/** CSV header + rows for samples. Pure — unit-tested. */
export function formatSoakCsv(samples) {
  const head = "t_sec,rss_bytes,rss_mb,fd_count,cpu_jiffies,online_agents,connected_controllers,active_rooms,relay_bytes_total,relay_frames_total,relay_dropped";
  const lines = [head];
  for (const s of samples ?? []) {
    lines.push([
      s.tSec ?? "",
      s.rssBytes ?? "",
      s.rssBytes !== null && s.rssBytes !== undefined ? (s.rssBytes / 1048576).toFixed(2) : "",
      s.fdCount ?? "",
      s.cpuJiffies ?? "",
      s.onlineAgents ?? "",
      s.connectedControllers ?? "",
      s.activeRooms ?? "",
      s.relayBytesTotal ?? "",
      s.relayFramesTotal ?? "",
      s.relayDropped ?? "",
    ].join(","));
  }
  return lines.join("\n") + "\n";
}

export function summarizeSoak(samples, opts = {}) {
  const verdict = judgeSoakSamples(samples, opts);
  const rssValues = (samples ?? []).map((s) => s.rssBytes).filter((v) => v !== null && v !== undefined);
  const fdValues = (samples ?? []).map((s) => s.fdCount).filter((v) => v !== null && v !== undefined);
  return {
    ...verdict,
    sampleCount: samples?.length ?? 0,
    rssMinBytes: rssValues.length ? Math.min(...rssValues) : null,
    rssMaxBytes: rssValues.length ? Math.max(...rssValues) : null,
    rssP95Bytes: rssValues.length ? percentile(rssValues, 95) : null,
    fdMin: fdValues.length ? Math.min(...fdValues) : null,
    fdMax: fdValues.length ? Math.max(...fdValues) : null,
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export async function runSoak(opts, { log = (...a) => console.error(...a) } = {}) {
  const startedAt = Date.now();
  const sampleIntervalMs = Math.max(250, Math.round(opts.sampleSec * 1000));
  let server = null;
  let crashed = false;
  let stopped = false;
  const samples = [];
  let framesSentTotal = 0;

  server = await spawnServer({ quiet: false });
  const pid = server.child.pid;
  server.child.on("exit", () => { crashed = true; });
  try {
    await waitForHealth(server.baseUrl, { timeoutMs: 20000, isChildAlive: () => server.child.exitCode === null });
  } catch (e) {
    throw Object.assign(new Error(`spawned server never became healthy: ${e.message}`), { setupExitCode: 2, serverLogTail: server.logTail.join("") });
  }

  const token = await bootstrapAccount(server.baseUrl, SOAK_USERNAME, SOAK_PASS);
  const agents = [];
  const controllers = [];

  const onSig = () => { stopped = true; };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  try {
    // Connect agents.
    for (let i = 0; i < opts.agents; i++) {
      const agent = new FakeAgent({
        wsBase: server.wsBase, username: SOAK_USERNAME, pass: SOAK_PASS, index: i,
        fps: opts.fps, frameBytes: opts.frameBytes,
      });
      agents.push(agent);
      try { await agent.connect(); }
      catch (e) { log(`[soak] agent ${i} connect failed: ${e.message}`); }
    }
    // Connect controllers (first per agent creates room, rest joinExisting).
    const perAgent = Array.from({ length: opts.agents }, () => []);
    for (let c = 0; c < opts.controllers; c++) perAgent[c % opts.agents].push(c);
    for (let c = 0; c < opts.controllers; c++) {
      const ctrl = new FakeController({ wsBase: server.wsBase, index: c, token });
      controllers.push(ctrl);
      try { await ctrl.connect(); }
      catch (e) { log(`[soak] controller ${c} connect failed: ${e.message}`); }
    }
    for (let a = 0; a < opts.agents; a++) {
      const agent = agents[a];
      const group = perAgent[a];
      if (!agent.deviceId || group.length === 0) continue;
      const [primaryIdx, ...viewerIdxs] = group;
      const primary = controllers[primaryIdx];
      if (primary?.authed) {
        try { await primary.joinWithRetry(agent.deviceId, { joinExisting: false, attempts: 5 }); }
        catch (e) { log(`[soak] primary ${primaryIdx} join failed: ${e.message}`); }
      }
      for (const vi of viewerIdxs) {
        const viewer = controllers[vi];
        if (!viewer?.authed) continue;
        try { await viewer.joinWithRetry(agent.deviceId, { joinExisting: true, attempts: 5 }); }
        catch (e) { log(`[soak] viewer ${vi} join failed: ${e.message}`); }
      }
    }

    const deadlineMs = opts.minutes > 0 ? opts.minutes * 60 * 1000 : Infinity;
    log(`[soak] ${opts.agents} agents + ${opts.controllers} controllers connected; sampling every ${opts.sampleSec}s for ${opts.minutes > 0 ? `${opts.minutes} min` : "until SIGINT"}`);

    while (!stopped && Date.now() - startedAt < deadlineMs) {
      const proc = readProcSample(pid);
      let metrics = null;
      try { metrics = await fetchServerMetrics(server.baseUrl); } catch {}
      samples.push({
        tSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
        rssBytes: proc?.rssBytes ?? null,
        fdCount: proc?.fdCount ?? null,
        cpuJiffies: proc?.cpuJiffies ?? null,
        onlineAgents: metrics?.onlineAgents ?? null,
        connectedControllers: metrics?.connectedControllers ?? null,
        activeRooms: metrics?.activeRooms ?? null,
        relayBytesTotal: metrics?.relay?.totalBytes ?? null,
        relayFramesTotal: metrics?.relay?.totalFrames ?? null,
        relayDropped: metrics?.relay?.droppedFrames ?? null,
      });
      const last = samples[samples.length - 1];
      if (samples.length % 6 === 1 || opts.sampleSec >= 10) {
        log(`[soak] t=${last.tSec}s rss=${last.rssBytes !== null ? (last.rssBytes / 1048576).toFixed(1) + "MiB" : "n/a"} fds=${last.fdCount ?? "n/a"} agents=${last.onlineAgents ?? "?"} controllers=${last.connectedControllers ?? "?"} rooms=${last.activeRooms ?? "?"}${crashed ? " SERVER CRASHED" : ""}`);
      }
      if (crashed) break;
      const remaining = deadlineMs - (Date.now() - startedAt);
      await sleep(Math.min(sampleIntervalMs, Math.max(0, remaining === Infinity ? sampleIntervalMs : remaining)));
      if (opts.minutes > 0 && Date.now() - startedAt >= deadlineMs) break;
    }
  } finally {
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
    for (const c of controllers) { try { c.close(); } catch {} }
    for (const a of agents) { framesSentTotal += a.framesSent; try { a.close(); } catch {} }
  }

  const summary = summarizeSoak(samples, opts);
  const report = {
    tool: "v13-soak",
    startedAt: new Date(startedAt).toISOString(),
    stoppedBySignal: stopped,
    serverCrashed: crashed,
    config: { minutes: opts.minutes, agents: opts.agents, controllers: opts.controllers, fps: opts.fps, frameBytes: opts.frameBytes, sampleSec: opts.sampleSec },
    framesSent: framesSentTotal,
    samples: samples.length,
    ...summary,
    pass: crashed ? false : summary.verdict === "ok" || summary.verdict === "suspect",
    leakDetected: summary.verdict === "leak",
  };
  return { report, samples, server };
}

async function main() {
  let opts;
  try { opts = parseSoakArgs(process.argv.slice(2)); }
  catch (e) { console.error(`${e.message}\n\n${SOAK_USAGE}`); process.exit(2); }

  let server = null;
  try {
    const { report, samples, server: srv } = await runSoak(opts);
    server = srv;
    const csv = formatSoakCsv(samples);
    if (opts.csvOut === "-") process.stdout.write(csv);
    else if (opts.csvOut) writeFileSync(opts.csvOut, csv);
    if (opts.jsonOut) writeFileSync(opts.jsonOut, JSON.stringify(report, null, 2) + "\n");
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`\n=== v13 soak verdict: ${report.verdict.toUpperCase()} ===`);
      console.log(`samples=${report.samples} rss ${report.rssBaselineBytes !== null ? (report.rssBaselineBytes / 1048576).toFixed(1) + "MiB" : "n/a"} -> ${report.rssEndBytes !== null ? (report.rssEndBytes / 1048576).toFixed(1) + "MiB" : "n/a"} (growth ${report.growthPct === null ? "n/a" : report.growthPct.toFixed(1) + "%"})`);
      console.log(`slope=${report.slopeBytesPerMin === null ? "n/a" : (report.slopeBytesPerMin / 1048576).toFixed(3) + " MiB/min"} R²=${report.r2 === null ? "n/a" : report.r2.toFixed(3)} threshold=${(report.thresholdBytesPerMin / 1048576).toFixed(2)} MiB/min`);
      console.log(`fds ${report.fdMin ?? "n/a"}..${report.fdMax ?? "n/a"}  framesSent=${report.framesSent}  crashed=${report.serverCrashed}`);
      if (opts.csvOut && opts.csvOut !== "-") console.log(`CSV written to ${opts.csvOut}`);
      if (opts.jsonOut) console.log(`JSON written to ${opts.jsonOut}`);
    }
    try { await server?.stop({ keepData: opts.keepData }); } catch {}
    const insufficient = report.verdict === "insufficient-data";
    process.exit(report.pass && !insufficient ? 0 : 1);
  } catch (e) {
    console.error(`[soak] fatal: ${e.stack || e.message}`);
    if (e.serverLogTail) console.error(`--- server log tail ---\n${e.serverLogTail}`);
    try { await server?.stop({ keepData: opts.keepData }); } catch {}
    process.exit(e.setupExitCode === 2 ? 2 : 1);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await main();
}
