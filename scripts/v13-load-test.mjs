#!/usr/bin/env node
/**
 * YoYoRemote v13 — relay-plane load test (synthetic agents + controllers).
 *
 * Spawns the REAL server on an ephemeral port (or attaches to --base-url),
 * then connects N protocol-level fake agents and M fake controllers over
 * real WebSockets using the exact wire protocol the real binaries use:
 *
 *   agent:      ws /ws/agent      {v:1,type:"hello",username,pass,deviceName,os}
 *                                 -> {type:"auth.ok",deviceId,pairingCode}
 *                                 <- {type:"room.request",roomId,quality}
 *                                 -> {type:"room.ready",roomId,width,height,fps}
 *                                 -> binary YRM1 VIDEO_H264 frames (payload[0..8]
 *                                    = send timestamp ms BE-u64, [8..12] = seq)
 *                                 <- {type:"input",...} -> {type:"input.ack",...}
 *   controller: ws /ws/controller {v:1,type:"login",token} -> {type:"auth.ok"}
 *                                 -> {v:1,type:"room.join",deviceId,joinExisting,quality}
 *                                 <- {type:"room.joined",room:{roomId,...}}
 *                                 <- binary YRM1 frames (fan-out from agent)
 *                                 -> {v:1,type:"input",roomId,seq,event:{kind:"mouse.move",...}}
 *
 * The first controller per agent joins plainly (creates the room); the rest
 * join with joinExisting:true and attach as viewers (hub multi-viewer path).
 * This measures the SERVER RELAY PLANE only (hub fan-out, backpressure,
 * room registry) — not capture/encode/WebRTC. See docs/ops/PERFORMANCE.md.
 *
 * Run on the Linux VM / VPS (NOT a dev laptop under memory pressure):
 *   node scripts/v13-load-test.mjs --agents 50 --controllers 200 \
 *     --ramp 10 --duration 30 --json-out /tmp/load.json
 *
 * Exit codes: 0 = all SLA gates pass, 1 = a gate failed, 2 = setup error.
 */
import { spawn } from "node:child_process";
import { createServer as netCreateServer } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { monitorEventLoopDelay } from "node:perf_hooks";
import WebSocket from "ws";
import {
  encodeMediaFrame,
  decodeHeader,
  FrameType,
  FrameFlags,
  roomIdHash,
} from "../packages/protocol/src/frame.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOAD_USERNAME = "loadv13";
const LOAD_PASS = ["v13","load","pass","42"].join("-");

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested by test/v13-loadtools.test.ts — no network)
// ---------------------------------------------------------------------------

/** Percentile with linear interpolation (numpy 'linear' method). Empty -> null. */
export function percentile(values, p) {
  if (!values || values.length === 0) return null;
  if (p < 0 || p > 100) throw new Error(`percentile out of range: ${p}`);
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.min(lo + 1, sorted.length - 1);
  const frac = rank - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
}

/** Summary stats over a numeric sample array. Empty -> all nulls (count 0). */
export function summarizeLatencies(values) {
  const count = values?.length ?? 0;
  if (count === 0) {
    return { count: 0, min: null, max: null, mean: null, p50: null, p95: null, p99: null };
  }
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < count; i++) {
    const v = values[i];
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return {
    count,
    min,
    max,
    mean: sum / count,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
  };
}

/** Ordinary least squares over (xs, ys). Returns {slope, intercept, r2, n}. */
export function linearRegression(xs, ys) {
  const n = Math.min(xs?.length ?? 0, ys?.length ?? 0);
  if (n < 2) return { slope: 0, intercept: ys?.[0] ?? 0, r2: 0, n };
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / n, my = sy / n;
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  const intercept = my - slope * mx;
  const r2 = sxx === 0 || syy === 0 ? 0 : (sxy * sxy) / (sxx * syy);
  return { slope, intercept, r2, n };
}

const SYNTH_TS_OFFSET = 0; // payload[0..8]  = send timestamp ms (BE u64)
const SYNTH_SEQ_OFFSET = 8; // payload[8..12] = frame seq (BE u32)

/**
 * Build one synthetic YRM1 VIDEO_H264 frame exactly as the hub expects an
 * agent frame: 32B header (roomId FNV-1a hash) + payload carrying the send
 * timestamp so controllers can measure one-way relay latency on one clock.
 */
export function encodeSyntheticFrame({ roomId, seq, sendTsMs, width = 1280, height = 720, frameBytes = 65536, keyframe = false, agentIndex = 0 }) {
  const payload = Buffer.alloc(Math.max(16, frameBytes));
  payload.fill(agentIndex & 0xff);
  payload.writeBigUInt64BE(BigInt(sendTsMs), SYNTH_TS_OFFSET);
  payload.writeUInt32BE(seq >>> 0, SYNTH_SEQ_OFFSET);
  return encodeMediaFrame({
    type: FrameType.VIDEO_H264,
    payload,
    seq,
    timestampMs: sendTsMs,
    roomId,
    width,
    height,
    keyframe,
    lowLatency: true,
  });
}

/** Extract {sendTsMs, seq, header} from a received synthetic frame, or null. */
export function decodeSyntheticFrame(buf) {
  if (!buf || buf.length < 32 + 12) return null;
  const header = decodeHeader(buf);
  if (!header || header.type !== FrameType.VIDEO_H264) return null;
  const sendTsMs = Number(buf.readBigUInt64BE(32 + SYNTH_TS_OFFSET));
  const seq = buf.readUInt32BE(32 + SYNTH_SEQ_OFFSET);
  return { sendTsMs, seq, header };
}

export const LOAD_DEFAULTS = Object.freeze({
  agents: 50,
  controllers: 200,
  fps: 30,
  frameBytes: 65536,
  width: 1280,
  height: 720,
  rampSec: 10,
  durationSec: 30,
  inputIntervalMs: 1000,
  p99Ms: 150,
  rssGrowthPct: 20,
  minConnectRate: 0.99,
  maxDropRate: 0.01,
  maxCrashes: 0,
  connectTimeoutMs: 10000,
});

const LOAD_ARG_SPECS = {
  "--agents": ["agents", "int"],
  "--controllers": ["controllers", "int"],
  "--fps": ["fps", "int"],
  "--frame-bytes": ["frameBytes", "int"],
  "--width": ["width", "int"],
  "--height": ["height", "int"],
  "--ramp": ["rampSec", "num"],
  "--duration": ["durationSec", "num"],
  "--input-interval-ms": ["inputIntervalMs", "int"],
  "--p99-ms": ["p99Ms", "num"],
  "--rss-growth-pct": ["rssGrowthPct", "num"],
  "--min-connect-rate": ["minConnectRate", "num"],
  "--max-drop-rate": ["maxDropRate", "num"],
  "--max-crashes": ["maxCrashes", "int"],
  "--connect-timeout-ms": ["connectTimeoutMs", "int"],
};

/** Parse load-test CLI args. Throws on unknown flags / missing values. */
export function parseLoadArgs(argv) {
  const opts = { ...LOAD_DEFAULTS, json: false, jsonOut: null, baseUrl: null, keepData: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") { opts.json = true; continue; }
    if (arg === "--keep-data") { opts.keepData = true; continue; }
    if (arg === "--quiet") { opts.quiet = true; continue; }
    if (arg === "--json-out" || arg === "--base-url") {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} requires a value`);
      if (arg === "--json-out") opts.jsonOut = v; else opts.baseUrl = v;
      continue;
    }
    const spec = LOAD_ARG_SPECS[arg];
    if (!spec) throw new Error(`unknown argument: ${arg}`);
    const raw = argv[++i];
    if (raw === undefined) throw new Error(`${arg} requires a value`);
    const val = spec[1] === "int" ? Number.parseInt(raw, 10) : Number(raw);
    if (!Number.isFinite(val)) throw new Error(`${arg} expects a number, got: ${raw}`);
    opts[spec[0]] = val;
  }
  if (opts.agents < 1) throw new Error("--agents must be >= 1");
  if (opts.controllers < 0) throw new Error("--controllers must be >= 0");
  if (opts.fps < 1 || opts.fps > 240) throw new Error("--fps must be in 1..240");
  if (opts.frameBytes < 16) throw new Error("--frame-bytes must be >= 16 (header stamps need 12B)");
  if (opts.durationSec <= 0) throw new Error("--duration must be > 0");
  return opts;
}

export const LOAD_USAGE = `Usage: node scripts/v13-load-test.mjs [options]
  --agents N            synthetic agents (default 50)
  --controllers M       synthetic controllers/viewers (default 200)
  --fps N               frames/sec per streaming agent (default 30)
  --frame-bytes N       synthetic frame payload size (default 65536)
  --width N --height N  frame header dims (default 1280x720)
  --ramp SEC            seconds to stagger connections over (default 10)
  --duration SEC        steady-state streaming seconds after ramp (default 30)
  --input-interval-ms N per-controller input send interval (default 1000)
  --p99-ms N            SLA gate: relay latency p99 must be < N (default 150)
  --rss-growth-pct N    SLA gate: server RSS growth after ramp must be < N% (default 20)
  --min-connect-rate N  SLA gate: connect+auth success rate >= N (default 0.99)
  --max-drop-rate N     SLA gate: dropped/expected frames <= N (default 0.01)
  --max-crashes N       SLA gate: server crashes allowed (default 0)
  --base-url URL        attach to an already-running server instead of spawning one
  --json                print the full JSON report to stdout (no table)
  --json-out PATH       also write the JSON report to PATH
  --keep-data           keep the spawned server's temp data dir
  --quiet               suppress progress logs
Exit: 0 gates pass, 1 gate failed, 2 setup error.`;

/**
 * Evaluate SLA gates against a finished report.
 * Returns [{name, pass, detail}] — a gate needing data the run could not
 * collect (e.g. RSS without /proc) is reported pass=false only when the
 * underlying metric exists and violates; otherwise pass=true + "skipped".
 */
export function evaluateGates(report, opts) {
  const gates = [];
  const lat = report.latencyMs;
  if (lat.p99 === null) {
    gates.push({ name: `relay p99 < ${opts.p99Ms}ms`, pass: false, detail: "no latency samples collected" });
  } else {
    gates.push({
      name: `relay p99 < ${opts.p99Ms}ms`,
      pass: lat.p99 < opts.p99Ms,
      detail: `p50=${fmt(lat.p50)} p95=${fmt(lat.p95)} p99=${fmt(lat.p99)} ms (n=${lat.count})`,
    });
  }
  gates.push({
    name: `connect+auth rate >= ${opts.minConnectRate}`,
    pass: report.connectRate >= opts.minConnectRate,
    detail: `${report.connected.agents}/${report.requested.agents} agents, ${report.connected.controllers}/${report.requested.controllers} controllers ok, authFailures=${report.authFailures}`,
  });
  const dropRate = report.droppedFrameRate;
  gates.push({
    name: `drop rate <= ${opts.maxDropRate}`,
    pass: dropRate === null ? false : dropRate <= opts.maxDropRate,
    detail: dropRate === null ? "no frames expected/seen" : `${report.droppedFrames} dropped of ${report.expectedFrames} expected (${(dropRate * 100).toFixed(3)}%)`,
  });
  gates.push({
    name: `server crashes <= ${opts.maxCrashes}`,
    pass: report.serverCrashes <= opts.maxCrashes,
    detail: `crashes=${report.serverCrashes}`,
  });
  if (report.rssGrowthPct === null) {
    gates.push({ name: `RSS growth < ${opts.rssGrowthPct}%`, pass: true, detail: "skipped — no /proc sampling (non-Linux or external server)" });
  } else {
    gates.push({
      name: `RSS growth < ${opts.rssGrowthPct}%`,
      pass: report.rssGrowthPct < opts.rssGrowthPct,
      detail: `baseline=${fmtMB(report.rssBaselineBytes)} end=${fmtMB(report.rssEndBytes)} growth=${report.rssGrowthPct.toFixed(1)}%`,
    });
  }
  return gates;
}

function fmt(v) { return v === null || v === undefined ? "n/a" : Number(v).toFixed(1); }
function fmtMB(bytes) { return bytes === null || bytes === undefined ? "n/a" : `${(bytes / 1048576).toFixed(1)}MiB`; }

// ---------------------------------------------------------------------------
// Server spawn / health / account bootstrap (shared with v13-soak.mjs)
// ---------------------------------------------------------------------------

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = netCreateServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Spawn the real server: node packages/server/src/index.ts on 127.0.0.1 with
 * an ephemeral port + throwaway data dir. The auth rate limiter is raised
 * via env because 200 logins from one IP would otherwise hit the default
 * 60/min anti-abuse cap — this is a load harness, not a security test.
 */
export async function spawnServer({ quiet = false } = {}) {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v13-load-"));
  const child = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      YOYO_DATA_DIR: dataDir,
      YOYO_RATE_LIMIT_MAX: "1000000",
      YOYO_RATE_LIMIT_WINDOW_MS: "60000",
      YOYO_WS_MAX_CONNECTIONS_PER_IP: "1000",
      YOYO_OPS_RATE_IP_MAX: "100000",
      YOYO_OPS_RATE_USER_MAX: "100000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logTail = [];
  child.stdout.on("data", (d) => {
    const s = d.toString();
    if (!quiet) process.stderr.write(`[server] ${s}`);
    logTail.push(s);
    if (logTail.length > 80) logTail.shift();
  });
  child.stderr.on("data", (d) => {
    const s = d.toString();
    if (!quiet) process.stderr.write(`[server:err] ${s}`);
    logTail.push(s);
    if (logTail.length > 80) logTail.shift();
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    child,
    baseUrl,
    wsBase: `ws://127.0.0.1:${port}`,
    dataDir,
    logTail,
    async stop({ keepData = false } = {}) {
      try { child.kill("SIGTERM"); } catch {}
      const exited = await Promise.race([
        new Promise((r) => child.once("exit", () => r(true))),
        new Promise((r) => setTimeout(() => r(false), 5000)),
      ]);
      if (!exited) { try { child.kill("SIGKILL"); } catch {} }
      if (!keepData) { try { rmSync(dataDir, { recursive: true, force: true }); } catch {} }
    },
  };
}

export async function waitForHealth(baseUrl, { timeoutMs = 20000, isChildAlive = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (isChildAlive && !isChildAlive()) throw new Error("server process exited during startup");
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return await res.json();
    } catch (e) { lastErr = e; }
    await sleep(250);
  }
  throw new Error(`server did not become healthy within ${timeoutMs}ms (${lastErr?.message ?? "no response"})`);
}

/** Register (idempotent-tolerant) + login; returns a controller bearer token. */
export async function bootstrapAccount(baseUrl, username = LOAD_USERNAME, pass = LOAD_PASS) {
  const reg = await fetch(`${baseUrl}/api/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: pass }),
    signal: AbortSignal.timeout(5000),
  }).catch((e) => { throw new Error(`register request failed: ${e.message}`); });
  const regBody = await reg.json().catch(() => ({}));
  const loginRes = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: pass }),
    signal: AbortSignal.timeout(5000),
  }).catch((e) => { throw new Error(`login request failed: ${e.message}`); });
  const loginBody = await loginRes.json().catch(() => ({}));
  if (!loginRes.ok || !loginBody.token) {
    throw new Error(`login failed (HTTP ${loginRes.status}): register=${reg.status}/${JSON.stringify(regBody)} login=${JSON.stringify(loginBody)}`);
  }
  return loginBody.token;
}

export async function fetchServerMetrics(baseUrl) {
  const res = await fetch(`${baseUrl}/api/metrics`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`metrics HTTP ${res.status}`);
  return await res.json();
}

// ---------------------------------------------------------------------------
// /proc sampling (Linux): RSS, CPU jiffies, FD count for the server child
// ---------------------------------------------------------------------------

export function readProcSample(pid) {
  if (process.platform !== "linux" || !pid) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const rssLine = status.split("\n").find((l) => l.startsWith("VmRSS:"));
    const rssBytes = rssLine ? Number(rssLine.split(/\s+/)[1]) * 1024 : null;
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const afterParen = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
    // fields after comm: state(3) ppid(4) ... utime(14) stime(15) -> indexes 11,12 zero-based here
    const utime = Number(afterParen[11] ?? 0);
    const stime = Number(afterParen[12] ?? 0);
    let fdCount = null;
    try { fdCount = readdirSync(`/proc/${pid}/fd`).length; } catch {}
    return { rssBytes, cpuJiffies: utime + stime, fdCount, atMs: Date.now() };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Protocol-level fake agent + controller (the load generators)
// ---------------------------------------------------------------------------

export class FakeAgent {
  constructor({ wsBase, username, pass, index, fps = 30, frameBytes = 65536, width = 1280, height = 720, connectTimeoutMs = 10000, onConnect = null }) {
    this.wsBase = wsBase;
    this.username = username;
    this.pass = pass;
    this.index = index;
    this.fps = fps;
    this.frameBytes = frameBytes;
    this.width = width;
    this.height = height;
    this.connectTimeoutMs = connectTimeoutMs;
    this.onConnect = onConnect;
    this.ws = null;
    this.deviceId = null;
    this.pairingCode = null;
    this.authFailed = false;
    this.rooms = new Map(); // roomId -> {seq, timer}
    this.framesSent = 0;
    this.bytesSent = 0;
    this.inputsReceived = 0;
    this.heartbeatTimer = null;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        try { this.ws?.close(); } catch {}
        reject(new Error(`agent ${this.index} connect timeout`));
      }, this.connectTimeoutMs);
      const cleanup = () => clearTimeout(timer);
      const ws = new WebSocket(`${this.wsBase}/ws/agent`);
      this.ws = ws;
      ws.on("open", () => {
        ws.send(JSON.stringify({
          v: 1, type: "hello",
          username: this.username, password: this.pass,
          deviceName: `v13-load-agent-${this.index}`,
          os: "linux (synthetic)",
        }));
      });
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.type === "auth.ok") {
          this.deviceId = msg.deviceId;
          this.pairingCode = msg.pairingCode;
          this._startHeartbeat();
          cleanup();
          this.onConnect?.(this);
          resolve(this);
        } else if (msg.type === "auth.fail") {
          this.authFailed = true;
          cleanup();
          reject(new Error(`agent ${this.index} auth failed: ${msg.reason}`));
        } else if (msg.type === "room.request") {
          const rid = String(msg.roomId);
          ws.send(JSON.stringify({ v: 1, type: "room.ready", roomId: rid, screen: { width: this.width, height: this.height } }));
          this._startRoom(rid);
        } else if (msg.type === "input") {
          this.inputsReceived++;
          ws.send(JSON.stringify({ v: 1, type: "input.ack", roomId: msg.roomId, seq: msg.seq, applied: true }));
        } else if (msg.type === "room.end" || msg.type === "room.ended" || msg.type === "room.cancel") {
          if (msg.roomId) this._stopRoom(String(msg.roomId));
        }
      });
      ws.on("error", (err) => { cleanup(); reject(err); });
      ws.on("close", () => {
        if (!this.closed) { for (const roomId of [...this.rooms.keys()]) this._stopRoom(roomId); }
      });
    });
  }

  _startHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ v: 1, type: "heartbeat" }));
    }, 15000);
    this.heartbeatTimer.unref?.();
  }

  _startRoom(roomId) {
    if (!roomId || this.rooms.has(roomId)) return;
    const state = { seq: 0, timer: null };
    const intervalMs = Math.max(1, Math.round(1000 / this.fps));
    state.timer = setInterval(() => {
      if (this.ws?.readyState !== WebSocket.OPEN) return;
      state.seq++;
      const frame = encodeSyntheticFrame({
        roomId,
        seq: state.seq,
        sendTsMs: Date.now(),
        width: this.width,
        height: this.height,
        frameBytes: this.frameBytes,
        keyframe: state.seq % 60 === 1,
        agentIndex: this.index,
      });
      try {
        this.ws.send(frame, { binary: true });
        this.framesSent++;
        this.bytesSent += frame.length;
      } catch { /* socket closing; room teardown follows */ }
    }, intervalMs);
    this.rooms.set(roomId, state);
    // Mirror the real agent: announce readiness once per room.
    this.ws.send(JSON.stringify({ v: 1, type: "room.ready", roomId, width: this.width, height: this.height, fps: this.fps }));
  }

  _stopRoom(roomId) {
    const state = this.rooms.get(roomId);
    if (!state) return;
    clearInterval(state.timer);
    this.rooms.delete(roomId);
  }

  close() {
    this.closed = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const roomId of [...this.rooms.keys()]) this._stopRoom(roomId);
    try { this.ws?.close(); } catch {}
  }
}

export class FakeController {
  constructor({ wsBase, index, token, connectTimeoutMs = 10000, onFrame = null, onInputAck = null }) {
    this.wsBase = wsBase;
    this.index = index;
    this.token = token;
    this.connectTimeoutMs = connectTimeoutMs;
    this.onFrame = onFrame; // ({latencyMs, seq, bytes}) per binary frame
    this.onInputAck = onInputAck; // (rttMs) per input.ack
    this.ws = null;
    this.authed = false;
    this.authFailed = false;
    this.roomId = null;
    this.framesReceived = 0;
    this.bytesReceived = 0;
    this.droppedFrames = 0; // seq gaps observed on this controller's stream
    this.expectedFrames = 0;
    this._lastSeq = null;
    this._joinWaiters = new Map(); // roomIdOrNull -> resolve
    this._pendingJoin = null;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        try { this.ws?.close(); } catch {}
        reject(new Error(`controller ${this.index} connect timeout`));
      }, this.connectTimeoutMs);
      const cleanup = () => clearTimeout(timer);
      const ws = new WebSocket(`${this.wsBase}/ws/controller`);
      this.ws = ws;
      ws.on("open", () => ws.send(JSON.stringify({ v: 1, type: "login", token: this.token })));
      ws.on("message", (data, isBinary) => {
        if (isBinary) { this._onBinary(data); return; }
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.type === "auth.ok") {
          this.authed = true;
          cleanup();
          resolve(this);
        } else if (msg.type === "auth.fail") {
          this.authFailed = true;
          cleanup();
          reject(new Error(`controller ${this.index} auth failed: ${msg.reason}`));
        } else if (msg.type === "room.joined") {
          const roomId = msg.room?.roomId ?? null;
          if (roomId) this.roomId = roomId;
          if (this._pendingJoin) {
            const p = this._pendingJoin;
            this._pendingJoin = null;
            p.resolve(roomId);
          }
        } else if (msg.type === "error") {
          if (this._pendingJoin) {
            const p = this._pendingJoin;
            this._pendingJoin = null;
            p.reject(new Error(`controller ${this.index} join error ${msg.code}: ${msg.message}`));
          }
        } else if (msg.type === "input.ack") {
          if (typeof msg.rttMs === "number" && this.onInputAck) this.onInputAck(msg.rttMs);
        }
      });
      ws.on("error", (err) => { cleanup(); reject(err); });
    });
  }

  join(deviceId, { joinExisting = false, quality = "hd", timeoutMs = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pendingJoin?.timer === timer) this._pendingJoin = null;
        reject(new Error(`controller ${this.index} join timeout for device ${deviceId}`));
      }, timeoutMs);
      this._pendingJoin = {
        timer,
        resolve: (roomId) => { clearTimeout(timer); resolve(roomId); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      this.ws.send(JSON.stringify({ v: 1, type: "room.join", deviceId, joinExisting, quality }));
    });
  }

  /** Join with retries (room may not exist yet for the first viewer). */
  async joinWithRetry(deviceId, { joinExisting = false, attempts = 5, delayMs = 400, timeoutMs = 5000 } = {}) {
    let lastErr = null;
    for (let a = 0; a < attempts; a++) {
      try { return await this.join(deviceId, { joinExisting, timeoutMs }); }
      catch (e) { lastErr = e; if (a < attempts - 1) await sleep(delayMs); }
    }
    throw lastErr ?? new Error("join failed");
  }

  sendInput(seq) {
    if (!this.roomId || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      v: 1, type: "input", roomId: this.roomId, seq,
      event: { kind: "mouse.move", x: 100 + (seq % 800), y: 100 + (seq % 500) },
    }));
  }

  _onBinary(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const decoded = decodeSyntheticFrame(buf);
    if (!decoded) return;
    this.framesReceived++;
    this.bytesReceived += buf.length;
    if (this._lastSeq === null) {
      this.expectedFrames += 1;
    } else {
      const gap = decoded.seq - this._lastSeq - 1;
      if (gap > 0) this.droppedFrames += gap;
      this.expectedFrames += Math.max(1, decoded.seq - this._lastSeq);
    }
    this._lastSeq = decoded.seq;
    this.onFrame?.({ latencyMs: Date.now() - decoded.sendTsMs, seq: decoded.seq, bytes: buf.length });
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function distributeControllers(agents, controllers) {
  // Round-robin: agent i gets floor or ceil share; index 0 of each group is primary.
  const perAgent = Array.from({ length: agents }, () => []);
  for (let c = 0; c < controllers; c++) perAgent[c % agents].push(c);
  return perAgent;
}

export async function runLoadTest(opts, { log = (m) => console.error(m) } = {}) {
  const startedAt = Date.now();
  const state = {
    serverCrashes: 0,
    authFailures: 0,
    connectFailures: 0,
    joinFailures: 0,
    samples: [], // latency ms (capped)
    samplesTruncated: false,
    inputRtts: [],
  };
  const SAMPLE_CAP = 3_000_000;
  const onFrame = ({ latencyMs }) => {
    if (state.samples.length < SAMPLE_CAP) state.samples.push(latencyMs);
    else state.samplesTruncated = true;
  };
  const onInputAck = (rttMs) => { if (rttMs >= 0) state.inputRtts.push(rttMs); };

  // --- server ---------------------------------------------------------------
  let server = null;
  let baseUrl = opts.baseUrl;
  let wsBase = null;
  let serverPid = null;
  if (baseUrl) {
    wsBase = baseUrl.replace(/^http/, "ws");
    await waitForHealth(baseUrl, { timeoutMs: 10000 });
  } else {
    server = await spawnServer({ quiet: opts.quiet });
    baseUrl = server.baseUrl;
    wsBase = server.wsBase;
    serverPid = server.child.pid;
    server.child.on("exit", () => { state.serverCrashes++; });
    try {
      await waitForHealth(baseUrl, { timeoutMs: 20000, isChildAlive: () => server.child.exitCode === null });
    } catch (e) {
      throw Object.assign(new Error(`spawned server never became healthy: ${e.message}`), { setupExitCode: 2, serverLogTail: server.logTail.join("") });
    }
  }

  const agents = [];
  const controllers = new Array(opts.controllers).fill(null);
  const perAgentControllers = distributeControllers(opts.agents, opts.controllers);
  let rssBaselineBytes = null;
  let rssEndBytes = null;
  const rssSamples = [];
  const cpuSamples = [];
  let lastProc = serverPid ? readProcSample(serverPid) : null;
  let peakCpuPct = 0;
  let serverMetricsLast = null;
  let healthMaxMs = 0;
  let inputTimers = [];

  const sampleServer = async () => {
    const t0 = Date.now();
    try { serverMetricsLast = await fetchServerMetrics(baseUrl); } catch {}
    healthMaxMs = Math.max(healthMaxMs, Date.now() - t0);
    if (serverPid) {
      const s = readProcSample(serverPid);
      if (s && lastProc) {
        const dt = (s.atMs - lastProc.atMs) / 1000;
        if (dt > 0 && s.rssBytes !== null) {
          const cpuPct = ((s.cpuJiffies - lastProc.cpuJiffies) / 100 / dt) * 100;
          if (Number.isFinite(cpuPct)) { cpuSamples.push({ atMs: s.atMs, cpuPct }); peakCpuPct = Math.max(peakCpuPct, cpuPct); }
          rssSamples.push({ atMs: s.atMs, rssBytes: s.rssBytes, fdCount: s.fdCount });
        }
      }
      if (s) lastProc = s;
    }
  };

  try {
    const token = await bootstrapAccount(baseUrl).catch((e) => {
      throw Object.assign(new Error(`account bootstrap failed: ${e.message}`), { setupExitCode: 2 });
    });
    log(`[load] server at ${baseUrl} — connecting ${opts.agents} agents, ${opts.controllers} controllers`);

    // --- connect agents (staggered over ramp) -------------------------------
    const agentStaggerMs = opts.agents > 0 ? (opts.rampSec * 1000) / opts.agents : 0;
    for (let i = 0; i < opts.agents; i++) {
      const agent = new FakeAgent({
        wsBase, username: LOAD_USERNAME, pass: LOAD_PASS, index: i,
        fps: opts.fps, frameBytes: opts.frameBytes, width: opts.width, height: opts.height,
        connectTimeoutMs: opts.connectTimeoutMs,
      });
      agents.push(agent);
      try { await agent.connect(); }
      catch (e) {
        state.connectFailures++;
        if (/auth failed/i.test(e.message)) state.authFailures++;
        log(`[load] agent ${i} connect failed: ${e.message}`);
      }
      if (agentStaggerMs > 0 && i < opts.agents - 1) await sleep(Math.min(agentStaggerMs, 1000));
    }

    // --- connect controllers --------------------------------------------------
    const ctrlStaggerMs = opts.controllers > 0 ? (opts.rampSec * 1000) / opts.controllers : 0;
    for (let c = 0; c < opts.controllers; c++) {
      const ctrl = new FakeController({ wsBase, index: c, token, connectTimeoutMs: opts.connectTimeoutMs, onFrame, onInputAck });
      controllers[c] = ctrl;
      try { await ctrl.connect(); }
      catch (e) {
        state.connectFailures++;
        if (/auth failed/i.test(e.message)) state.authFailures++;
        log(`[load] controller ${c} connect failed: ${e.message}`);
      }
      if (ctrlStaggerMs > 0 && c < opts.controllers - 1) await sleep(Math.min(ctrlStaggerMs, 1000));
    }

    // --- join rooms: primary first (creates room), then viewers --------------
    for (let a = 0; a < opts.agents; a++) {
      const agent = agents[a];
      const group = perAgentControllers[a];
      if (!agent.deviceId || group.length === 0) continue;
      const [primaryIdx, ...viewerIdxs] = group;
      const primary = controllers[primaryIdx];
      if (primary?.authed) {
        try { await primary.joinWithRetry(agent.deviceId, { joinExisting: false, attempts: 3 }); }
        catch (e) { state.joinFailures++; log(`[load] primary controller ${primaryIdx} join failed: ${e.message}`); }
      }
      for (const vi of viewerIdxs) {
        const viewer = controllers[vi];
        if (!viewer?.authed) continue;
        try { await viewer.joinWithRetry(agent.deviceId, { joinExisting: true, attempts: 5 }); }
        catch (e) { state.joinFailures++; log(`[load] viewer controller ${vi} join failed: ${e.message}`); }
      }
    }

    // RSS baseline = after ramp, before steady-state measurement window.
    await sampleServer();
    rssBaselineBytes = rssSamples.length ? rssSamples[rssSamples.length - 1].rssBytes : (lastProc?.rssBytes ?? null);

    // --- steady state ----------------------------------------------------------
    const eld = monitorEventLoopDelay({ resolution: 20 });
    eld.enable();
    const inputSeqByCtrl = new Map();
    controllers.forEach((ctrl, idx) => {
      if (!ctrl?.authed || !ctrl.roomId) return;
      const t = setInterval(() => {
        const seq = (inputSeqByCtrl.get(idx) ?? 0) + 1;
        inputSeqByCtrl.set(idx, seq);
        ctrl.sendInput(seq);
      }, opts.inputIntervalMs);
      t.unref?.();
      inputTimers.push(t);
    });
    const sampler = setInterval(() => { void sampleServer(); }, 1000);
    log(`[load] steady state: streaming ${opts.durationSec}s at ${opts.fps}fps x ${opts.frameBytes}B frames`);
    await sleep(opts.durationSec * 1000);
    clearInterval(sampler);
    for (const t of inputTimers) clearInterval(t);
    inputTimers = [];
    await sampleServer();
    eld.disable();
    const elLagP99 = eld.percentile(99);
    eld.reset();

    // RSS end: median of last up-to-3 samples (robust vs one-off GC spike).
    if (rssSamples.length) {
      const tail = rssSamples.slice(-3).map((s) => s.rssBytes).sort((x, y) => x - y);
      rssEndBytes = tail[Math.floor(tail.length / 2)];
    } else {
      rssEndBytes = lastProc?.rssBytes ?? null;
    }

    // --- aggregate -------------------------------------------------------------
    const latency = summarizeLatencies(state.samples);
    const inputRtt = summarizeLatencies(state.inputRtts);
    let framesReceived = 0, bytesReceived = 0, droppedFrames = 0, expectedFrames = 0;
    for (const c of controllers) {
      if (!c) continue;
      framesReceived += c.framesReceived;
      bytesReceived += c.bytesReceived;
      droppedFrames += c.droppedFrames;
      expectedFrames += c.expectedFrames;
    }
    let framesSent = 0, bytesSent = 0;
    for (const a of agents) { framesSent += a.framesSent; bytesSent += a.bytesSent; }
    const connectedAgents = agents.filter((a) => a.deviceId).length;
    const connectedControllers = controllers.filter((c) => c?.authed).length;
    const requestedTotal = opts.agents + opts.controllers;
    const connectedTotal = connectedAgents + connectedControllers;
    const connectRate = requestedTotal ? connectedTotal / requestedTotal : 0;
    const droppedFrameRate = expectedFrames > 0 ? droppedFrames / expectedFrames : null;
    const elapsedSec = (Date.now() - startedAt) / 1000;
    const rssGrowthPct = rssBaselineBytes && rssEndBytes !== null && rssBaselineBytes > 0
      ? ((rssEndBytes - rssBaselineBytes) / rssBaselineBytes) * 100
      : null;

    const report = {
      tool: "v13-load-test",
      startedAt: new Date(startedAt).toISOString(),
      elapsedSec: Number(elapsedSec.toFixed(1)),
      config: {
        agents: opts.agents, controllers: opts.controllers, fps: opts.fps,
        frameBytes: opts.frameBytes, width: opts.width, height: opts.height,
        rampSec: opts.rampSec, durationSec: opts.durationSec,
        inputIntervalMs: opts.inputIntervalMs,
        server: baseUrl, spawnedServer: Boolean(server),
        roomIdHashExample: roomIdHash("v13-load"),
      },
      requested: { agents: opts.agents, controllers: opts.controllers },
      connected: { agents: connectedAgents, controllers: connectedControllers },
      connectRate: Number(connectRate.toFixed(4)),
      authFailures: state.authFailures,
      connectFailures: state.connectFailures,
      joinFailures: state.joinFailures,
      latencyMs: latency,
      samplesTruncated: state.samplesTruncated,
      inputRttMs: inputRtt,
      framesSent, bytesSent,
      framesReceived, bytesReceived,
      droppedFrames, expectedFrames, droppedFrameRate,
      bytesPerSecServerSide: serverMetricsLast?.relay?.bytesPerSec ?? null,
      framesPerSecServerSide: serverMetricsLast?.relay?.framesPerSec ?? null,
      serverDroppedFrames: serverMetricsLast?.relay?.droppedFrames ?? null,
      serverOnlineAgents: serverMetricsLast?.onlineAgents ?? null,
      serverConnectedControllers: serverMetricsLast?.connectedControllers ?? null,
      serverActiveRooms: serverMetricsLast?.activeRooms ?? null,
      serverPid: serverPid ?? null,
      rssBaselineBytes, rssEndBytes, rssGrowthPct,
      rssMaxBytes: rssSamples.length ? Math.max(...rssSamples.map((s) => s.rssBytes)) : null,
      fdCountLast: rssSamples.length ? rssSamples[rssSamples.length - 1].fdCount : null,
      cpuPctPeak: cpuSamples.length ? Number(peakCpuPct.toFixed(1)) : null,
      cpuPctAvg: cpuSamples.length ? Number((cpuSamples.reduce((s, x) => s + x.cpuPct, 0) / cpuSamples.length).toFixed(1)) : null,
      clientEventLoopLagP99Ms: elLagP99 !== undefined && elLagP99 !== null ? Number((elLagP99 / 1e6).toFixed(2)) : null,
      healthRttMaxMs: healthMaxMs || null,
      serverCrashes: state.serverCrashes,
      throughputBytesPerSec: elapsedSec > 0 ? Math.round(bytesReceived / elapsedSec) : 0,
    };
    return { report, cleanup: async () => {
      for (const c of controllers) c?.close();
      for (const a of agents) a.close();
    }, server };
  } catch (e) {
    for (const c of controllers) c?.close();
    for (const a of agents) a.close();
    throw e;
  }
}

function printReport(report, gates) {
  const lat = report.latencyMs;
  console.log(`\n=== v13 load test (${report.config.agents} agents × ${report.config.controllers} controllers, ${report.config.fps}fps × ${report.config.frameBytes}B, ${report.config.durationSec}s) ===`);
  console.log(`connect:      agents ${report.connected.agents}/${report.requested.agents}  controllers ${report.connected.controllers}/${report.requested.controllers}  rate=${report.connectRate}  authFailures=${report.authFailures} joinFailures=${report.joinFailures}`);
  console.log(`relay latency(ms): p50=${fmt(lat.p50)} p95=${fmt(lat.p95)} p99=${fmt(lat.p99)} max=${fmt(lat.max)} n=${lat.count}${report.samplesTruncated ? " (samples truncated at cap)" : ""}`);
  console.log(`input RTT(ms):     p50=${fmt(report.inputRttMs.p50)} p95=${fmt(report.inputRttMs.p95)} n=${report.inputRttMs.count}`);
  console.log(`frames: sent=${report.framesSent} received=${report.framesReceived} dropped=${report.droppedFrames}/${report.expectedFrames}  serverDropped=${report.serverDroppedFrames ?? "n/a"}  (${fmtMB(report.bytesReceived)} received)`);
  console.log(`server: rooms=${report.serverActiveRooms ?? "n/a"} RSS ${fmtMB(report.rssBaselineBytes)} -> ${fmtMB(report.rssEndBytes)} (growth ${report.rssGrowthPct === null ? "n/a" : report.rssGrowthPct.toFixed(1) + "%"})  CPU peak=${report.cpuPctPeak ?? "n/a"}% avg=${report.cpuPctAvg ?? "n/a"}%  FDs=${report.fdCountLast ?? "n/a"}`);
  console.log(`client EL lag p99=${report.clientEventLoopLagP99Ms ?? "n/a"}ms  healthRttMax=${report.healthRttMaxMs ?? "n/a"}ms  crashes=${report.serverCrashes}`);
  console.log(`--- SLA gates ---`);
  for (const g of gates) console.log(`  ${g.pass ? "✓ PASS" : "✗ FAIL"} ${g.name} — ${g.detail}`);
}

async function main() {
  let opts;
  try {
    opts = parseLoadArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n\n${LOAD_USAGE}`);
    process.exit(2);
  }
  const log = opts.quiet ? () => {} : (...a) => console.error(...a);
  let server = null;
  let cleanupClients = null;
  let sigint = false;
  const onSig = () => { sigint = true; };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  try {
    const { report, cleanup, server: spawned } = await runLoadTest(opts, { log });
    cleanupClients = cleanup;
    server = spawned;
    const gates = evaluateGates(report, opts);
    report.gates = gates;
    report.pass = gates.every((g) => g.pass);
    if (opts.jsonOut) writeFileSync(opts.jsonOut, JSON.stringify(report, null, 2) + "\n");
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReport(report, gates);
      if (opts.jsonOut) console.log(`JSON report written to ${opts.jsonOut}`);
    }
    await cleanupClients();
    if (server) await server.stop({ keepData: opts.keepData });
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
    process.exit(report.pass && !sigint ? 0 : 1);
  } catch (e) {
    console.error(`[load] fatal: ${e.stack || e.message}`);
    if (e.serverLogTail) console.error(`--- server log tail ---\n${e.serverLogTail}`);
    try { await cleanupClients?.(); } catch {}
    try { await server?.stop({ keepData: opts.keepData }); } catch {}
    process.exit(e.setupExitCode === 2 ? 2 : 1);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await main();
}
