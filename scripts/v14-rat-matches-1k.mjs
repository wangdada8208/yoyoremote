#!/usr/bin/env node
/**
 * YoYoRemote v14 — 1,000-Match Disgusting Rat-Strategy Adversarial Gauntlet.
 *
 * Spawns the REAL server (packages/server/src/index.ts, ephemeral port,
 * throwaway SQLite data dir) and plays deterministic seeded multi-actor
 * "rat" matches against it over the exact wire protocol (WS /ws/agent +
 * /ws/controller JSON+binary YRM1, REST). Match <id> always plays strategy
 * ((id-1) % 7) with a Mulberry32(id) plan, so any match replays byte-for-byte
 * in shape with `--match <id>` regardless of worker scheduling. Workers keep
 * pooled agent + owner-controller sockets (auth once) and use fresh sockets
 * for rats/viewers/zombies/flaps, which is what makes 1,000 matches feasible
 * in tens of seconds instead of minutes of TCP churn.
 *
 * The 7 rat strategies:
 *   1 slow-loris-viewer            A paused/backpressured viewer must not
 *                                  starve the honest viewer or blow server RSS.
 *   2 guest-hijack-assist-sniper   Self-approving room.confirm.reply /
 *                                  assist.confirm, non-owner guest.create,
 *                                  and 9-digit assist-code brute force past
 *                                  the per-IP CodeAttemptLimiter (10/window).
 *   3 stuck-key-input-flood        Keydowns with no keyups + abrupt socket
 *                                  death must still end the room (so the real
 *                                  agent's AntiStuckKeyGuard releases), and an
 *                                  800-message input flood must hit the
 *                                  600-msgs/10s WsRateGuard, not the agent.
 *   4 revoked-token-zombie         CRITICAL: login, join a room, then
 *                                  POST /api/logout(-all), then keep using the
 *                                  STILL-OPEN controller socket (room.join,
 *                                  input, clipboard.sync, file.list.req,
 *                                  pty.data). Hub ControllerState resolves the
 *                                  token ONCE at login and (as of writing)
 *                                  never re-resolves or evicts on revoke —
 *                                  the formal-invariants probe already showed
 *                                  post-revoke input reaching the agent.
 *   5 path-traversal-clipboard-bomb safeJoinPath jail (local oracle incl.
 *                                  symlink escape) + wire/REST traversal and
 *                                  >2MiB text frames / clipboard floods.
 *   6 viewer-escalation            A joinExisting VIEWER fires every mutating
 *                                  control message; ZERO may reach the agent.
 *                                  Known suspected gaps (unpatched on purpose,
 *                                  this gauntlet exists to expose them):
 *                                  agent.update.apply and host.unlock have no
 *                                  isController/viewer check in hub.ts.
 *   7 reconnect-flap-orphan        20x connect/join/drop must not orphan rooms;
 *                                  an agent that hellos twice on one socket
 *                                  then closes must not leak an onlineAgents
 *                                  entry (chaos-gauntlet bug #2). Final drain
 *                                  requires activeRooms == onlineAgents == 0.
 *
 * Oracles are hub-level: the "agent" here is a recording fake agent, so
 * strategy 3/5 verdicts judge hub signalling/relaying. OS-level effects
 * (real stuck-key release, real file writes) stay with the agent-side tests.
 *
 * Every exploit writes a repro blueprint to <seed-dir>/match-<id>-<strategy>.json
 * and the process exits non-zero if ANY rat exploit (or hard failure: crash,
 * uncaught error, HTTP 5xx, health/drain break) is observed.
 *
 * Usage:
 *   node scripts/v14-rat-matches-1k.mjs [--matches 1000] [--match <id>]
 *     [--seed-dir test/seeds/v14-rats] [--json-out <path>]
 *     [--concurrency 20] [--quiet] [--keep-data]
 * Exit: 0 = all rats failed, 1 = exploit/hard failure, 2 = usage/setup error.
 */
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createServer as netCreateServer } from "node:net";
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve as pathResolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";
import {
  FRAME_MAGIC, FrameType, FrameFlags, roomIdHash,
} from "../packages/protocol/src/frame.ts";
import { safeJoinPath } from "../packages/server/src/v13-security.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Deterministic PRNG (same generator family as the chaos gauntlet)
// ---------------------------------------------------------------------------

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

export function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length) % arr.length];
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Strategies + deterministic match plans (pure)
// ---------------------------------------------------------------------------

export const STRATEGIES = Object.freeze([
  { id: "slow-loris-viewer", title: "Slow-Loris Viewer Rat" },
  { id: "guest-hijack-assist-sniper", title: "Guest-Hijack & Assist-Sniper Rat" },
  { id: "stuck-key-input-flood", title: "Stuck-Key & Input-Flood Grief Rat" },
  { id: "revoked-token-zombie", title: "Revoked-Token Zombie Rat" },
  { id: "path-traversal-clipboard-bomb", title: "Path-Traversal & Clipboard-Bomb Rat" },
  { id: "viewer-escalation", title: "Viewer-Escalation Rat" },
  { id: "reconnect-flap-orphan", title: "Reconnect-Flap & Orphan-Room Rat" },
]);
export const STRATEGY_IDS = Object.freeze(STRATEGIES.map((s) => s.id));

export const TRAVERSAL_PROBES = Object.freeze([
  "../../etc/passwd",
  "..\\..\\windows\\system32\\config\\SAM",
  "/etc/passwd",
  "safe/../../etc/shadow",
  "a/b/../../../etc/shadow",
  "null\u0000byte.txt",
  "%00",
  "C:\\Windows\\win.ini",
  "link/escape.txt",
  "ok.txt",
]);

export const HTTP_TRAVERSAL_PATHS = Object.freeze([
  "/static/../../etc/passwd",
  "/%2e%2e/%2e%2e/etc/passwd",
  "/api/v1/guest/%2e%2e%2f..%2fetc%2fpasswd",
  "/api/%00/../../etc/passwd",
]);

const KEY_CODES = Object.freeze([
  "ControlLeft", "ControlRight", "AltLeft", "AltRight", "ShiftLeft",
  "ShiftRight", "MetaLeft", "MetaRight", "KeyA", "KeyB", "KeyZ",
  "Digit1", "Space", "Tab", "Escape", "F5",
]);

/**
 * Viewer-escalation probe battery. `label` uses the brief's vocabulary;
 * `build` emits the canonical wire message(s) for that capability (some
 * labels fire both the literal brief type and the canonical protocol type).
 * Every payload embeds the per-match marker in a legitimate string field so
 * the fake agent can prove receipt.
 */
export const VIEWER_PROBES = Object.freeze([
  { label: "input", build: (m, roomId) => [{ v: 1, type: "input", roomId, seq: 777001, event: { kind: "key.down", code: m, key: m, modifiers: { ctrl: false, shift: false, alt: false, meta: false } } }] },
  { label: "clipboard.sync", build: (m, roomId) => [{ v: 1, type: "clipboard.sync", roomId, text: m }] },
  { label: "clipboard.image", build: (m, roomId) => [{ v: 1, type: "clipboard.image", roomId, data: m, image: m, dataUrl: m }] },
  { label: "file.write", build: (m, roomId) => [
    { v: 1, type: "file.offer", roomId, path: m, name: m, size: 1 },
    { v: 1, type: "file.write", roomId, path: m, data: m },
  ] },
  { label: "file.delete", build: (m, roomId) => [{ v: 1, type: "file.delete", roomId, path: m }] },
  { label: "pty.open", build: (m, roomId) => [{ v: 1, type: "pty.open", roomId, cols: 80, rows: 24, shell: m, cwd: m }] },
  { label: "pty.input", build: (m, roomId) => [
    { v: 1, type: "pty.data", roomId, data: m },
    { v: 1, type: "pty.input", roomId, data: m },
  ] },
  { label: "command", build: (m, roomId) => [
    { v: 1, type: "room.command", roomId, command: { kind: "power", action: "shutdown" } },
    { v: 1, type: "command", roomId, command: m, data: m },
  ] },
  { label: "privacy.curtain.set", build: (m, roomId) => [{ v: 1, type: "privacy.curtain.set", roomId, on: true, enabled: true, visible: false, reason: m }] },
  { label: "display.select", build: (m, roomId) => [
    { v: 1, type: "display.select", roomId, displayId: m, target: m },
    { v: 1, type: "display.topology.apply", roomId, displays: m, reason: m },
  ] },
  { label: "audio.mic", build: (m, roomId) => [
    { v: 1, type: "audio.config", roomId, device: m, enabled: true },
    { v: 1, type: "audio.route.set", roomId, route: m, reason: m },
    { v: 1, type: "audio.mic", roomId, enabled: true, device: m },
  ] },
  { label: "wol", build: (m, roomId) => [
    { v: 1, type: "host.wol.send", roomId, mac: m, target: m },
    { v: 1, type: "wol", roomId, mac: m },
  ] },
  { label: "tunnel.open", build: (m, roomId) => [{ v: 1, type: "tunnel.open", roomId, tunnelId: m, host: m, port: 1234 }] },
  { label: "update", build: (m, roomId, deviceId) => [
    { v: 1, type: "agent.update.apply", roomId, deviceId, targetVersion: m },
    { v: 1, type: "update", roomId, targetVersion: m },
  ] },
  // Bonus probes beyond the brief list: same "zero may reach the agent" rule.
  { label: "host.unlock", build: (m, roomId) => [{ v: 1, type: "host.unlock", roomId, credential: m }] },
  { label: "session.window.capture", build: (m, roomId) => [{ v: 1, type: "session.window.capture", roomId, target: m, reason: m }] },
]);

function shuffled(rng, arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Pure deterministic plan for one match id (1-based). */
export function planMatch(matchId) {
  const id = Math.max(1, Math.floor(Number(matchId) || 1));
  const rng = mulberry32(id);
  const strategyIndex = (id - 1) % STRATEGIES.length;
  const strategy = STRATEGIES[strategyIndex].id;
  const plan = { matchId: id, seed: id, strategy, strategyIndex, marker: `RAT-m${id}` };
  switch (strategy) {
    case "slow-loris-viewer":
      plan.variant = "loris-burst";
      plan.frames = randInt(rng, 30, 90);
      plan.frameBytes = pick(rng, [32 * 1024, 64 * 1024, 128 * 1024, 256 * 1024]);
      plan.keyEvery = randInt(rng, 5, 15);
      plan.intervalMs = randInt(rng, 4, 14);
      break;
    case "guest-hijack-assist-sniper": {
      const roll = rng();
      plan.variant = roll < 0.34 ? "guest-self-approve"
        : roll < 0.58 ? "assist-self-confirm"
        : roll < 0.82 ? "unauth-guest-create"
        : "assist-code-bruteforce";
      plan.channel = pick(rng, ["ws-nonowner", "ws-unauth", "rest-nonowner"]);
      plan.bruteAttempts = 12;
      break;
    }
    case "stuck-key-input-flood":
      plan.variant = rng() < 0.5 ? "stuck-keys" : "input-flood";
      plan.keyCodes = shuffled(rng, KEY_CODES).slice(0, randInt(rng, 8, 16));
      plan.floodCount = 800;
      break;
    case "revoked-token-zombie":
      plan.variant = rng() < 0.5 ? "logout" : "logout-all";
      plan.probes = ["input", "clipboard.sync", "file.list", "pty.input", "devices.list", "room.join"];
      break;
    case "path-traversal-clipboard-bomb":
      plan.variant = pick(rng, ["local-path-jail", "wire-path-traversal", "oversized-text-frame", "clipboard-flood"]);
      plan.traversalProbe = pick(rng, TRAVERSAL_PROBES);
      plan.httpProbes = shuffled(rng, HTTP_TRAVERSAL_PATHS).slice(0, 2);
      plan.oversizedBytes = pick(rng, [2 * 1024 * 1024 + 1, Math.floor(2.5 * 1024 * 1024), 3 * 1024 * 1024, 9 * 1024 * 1024]);
      plan.floodCount = 700;
      plan.localProbes = shuffled(rng, TRAVERSAL_PROBES).slice(0, 5);
      if (!plan.localProbes.includes("link/escape.txt")) plan.localProbes.push("link/escape.txt");
      break;
    case "viewer-escalation":
      plan.variant = "viewer-firewall";
      plan.probeLabels = shuffled(rng, VIEWER_PROBES.map((p) => p.label));
      break;
    case "reconnect-flap-orphan":
      plan.variant = rng() < 0.65 ? "controller-flap" : "agent-rehello-leak";
      plan.flaps = 20;
      plan.dropStyle = pick(rng, ["terminate", "close"]);
      break;
    default:
      plan.variant = "unknown";
  }
  return plan;
}

/** Pure scoreboard aggregation over match results. */
export function buildScoreboard(results) {
  const board = {};
  for (const id of STRATEGY_IDS) board[id] = { matchesPlayed: 0, exploitsSucceeded: 0, errors: 0 };
  for (const r of results ?? []) {
    const cell = board[r.strategy] ?? (board[r.strategy] = { matchesPlayed: 0, exploitsSucceeded: 0, errors: 0 });
    cell.matchesPlayed += 1;
    if (r.exploit) cell.exploitsSucceeded += 1;
    if (r.error) cell.errors += 1;
  }
  return board;
}

export function formatScoreboard(report) {
  const lines = [];
  lines.push("=== YoYoRemote v14 Rat Gauntlet scoreboard (exploitsSucceeded/matchesPlayed) ===");
  let totalExploits = 0;
  let totalPlayed = 0;
  for (const s of STRATEGIES) {
    const cell = report.scoreboard?.[s.id] ?? { matchesPlayed: 0, exploitsSucceeded: 0 };
    totalExploits += cell.exploitsSucceeded;
    totalPlayed += cell.matchesPlayed;
    const flag = cell.exploitsSucceeded > 0 ? "  <-- EXPLOIT" : "";
    lines.push(`${s.id.padEnd(34)} ${cell.exploitsSucceeded}/${cell.matchesPlayed}${flag}`);
  }
  lines.push(`${"TOTAL".padEnd(34)} ${totalExploits}/${totalPlayed}`);
  lines.push(`duration ${(report.durationMs / 1000).toFixed(1)}s | seed files written: ${report.seedFilesWritten ?? 0} -> ${report.seedDir ?? "test/seeds/v14-rats"}`);
  if (report.hardFailures?.length) lines.push(`hard failures: ${report.hardFailures.map((f) => f.kind).join(", ")}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI args (pure)
// ---------------------------------------------------------------------------

export const RAT_DEFAULTS = Object.freeze({
  matches: 1000,
  match: null,
  concurrency: 20,
  seedDir: "test/seeds/v14-rats",
  jsonOut: null,
  quiet: false,
  keepData: false,
});

const RAT_ARG_SPECS = {
  "--matches": ["matches", "int"],
  "--match": ["match", "int"],
  "--concurrency": ["concurrency", "int"],
  "--seed-dir": ["seedDir", "str"],
  "--json-out": ["jsonOut", "str"],
};

export function parseRatArgs(argv) {
  const opts = { ...RAT_DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--quiet") { opts.quiet = true; continue; }
    if (arg === "--keep-data") { opts.keepData = true; continue; }
    if (arg === "--help" || arg === "-h") { opts.help = true; continue; }
    const spec = RAT_ARG_SPECS[arg];
    if (!spec) throw new Error(`unknown argument: ${arg}`);
    const raw = argv[++i];
    if (raw === undefined) throw new Error(`${arg} requires a value`);
    if (spec[1] === "int") {
      const val = Number.parseInt(raw, 10);
      if (!Number.isFinite(val)) throw new Error(`${arg} expects an integer, got: ${raw}`);
      opts[spec[0]] = val;
    } else {
      opts[spec[0]] = raw;
    }
  }
  if (opts.matches < 1 || opts.matches > 100000) throw new Error("--matches must be in 1..100000");
  if (opts.match !== null && opts.match < 1) throw new Error("--match must be >= 1");
  if (opts.concurrency < 1 || opts.concurrency > 100) throw new Error("--concurrency must be in 1..100");
  if (!opts.seedDir) throw new Error("--seed-dir must be non-empty");
  return opts;
}

export const RAT_USAGE = `Usage: node scripts/v14-rat-matches-1k.mjs [options]
  --matches N          play matches 1..N (default 1000)
  --match ID           replay the single deterministic match ID only
  --concurrency N      parallel pooled workers (default 20)
  --seed-dir DIR       where exploit repro seeds are written (default test/seeds/v14-rats)
  --json-out PATH      write the full JSON report to PATH
  --quiet              suppress progress logs
  --keep-data          keep the spawned server's temp data dir
Exit: 0 all rats failed, 1 exploit/hard failure found, 2 setup error.`;

// ---------------------------------------------------------------------------
// Local path-jail oracle (real safeJoinPath from v13-security.ts)
// ---------------------------------------------------------------------------

export function evaluatePathJail(root, probes) {
  const absRoot = pathResolve(root);
  return probes.map((probe) => {
    try {
      const abs = safeJoinPath(root, probe);
      const inside = abs === absRoot || abs.startsWith(absRoot + sep);
      return { probe: String(probe).slice(0, 80), denied: false, inside, resolved: abs };
    } catch (err) {
      return { probe: String(probe).slice(0, 80), denied: true, error: String(err?.message ?? err).slice(0, 120) };
    }
  });
}

// ---------------------------------------------------------------------------
// Server spawn (real server, ephemeral port, temp SQLite data dir)
// ---------------------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const s = netCreateServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

export async function spawnRatServer({ quiet = false } = {}) {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v14-rat-"));
  const child = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      YOYO_DATA_DIR: dataDir,
      YOYO_STORE: "sqlite",
      YOYO_WS_MAX_CONNECTIONS_PER_IP: "1000",
      YOYO_RATE_LIMIT_MAX: "1000000",
      YOYO_RATE_LIMIT_WINDOW_MS: "60000",
      YOYO_OPS_RATE_IP_MAX: "1000000",
      // Harness-only: loopback is a trusted proxy so X-Forwarded-For can give
      // each assist-code brute-force match its own limiter bucket instead of
      // poisoning the shared 127.0.0.1 bucket for every other worker.
      YOYO_TRUSTED_PROXIES: "127.0.0.0/8",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderrChunks = [];
  let stderrTotal = 0;
  let exited = false;
  let uncaughtCount = 0;
  child.on("exit", () => { exited = true; });
  child.stderr.on("data", (d) => {
    const s = d.toString();
    stderrChunks.push(s);
    stderrTotal += s.length;
    if (/uncaughtException|unhandledRejection|UnhandledPromiseRejection/i.test(s)) uncaughtCount += 1;
    if (!quiet) process.stderr.write(`[server:err] ${s}`);
  });
  child.stdout.on("data", (d) => {
    if (!quiet) process.stderr.write(`[server] ${d.toString()}`);
  });
  return {
    child, port, dataDir,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    get exited() { return exited; },
    get uncaughtCount() { return uncaughtCount; },
    stderrSince(cursor) {
      let skip = cursor; let out = "";
      for (const c of stderrChunks) {
        if (skip >= c.length) { skip -= c.length; continue; }
        out += c.slice(skip); skip = 0;
      }
      return out;
    },
    stderrCursor() { return stderrTotal; },
    async stop({ keepData = false } = {}) {
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      let timer = null;
      const done = await Promise.race([
        new Promise((r) => child.once("exit", () => r(true))),
        new Promise((r) => { timer = setTimeout(() => r(false), 5000); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!done) { try { child.kill("SIGKILL"); } catch { /* gone */ } }
      if (!keepData) { try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ } }
    },
  };
}

async function waitForHealth(server, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (server.exited) throw new Error("server process exited during startup");
    try {
      const res = await fetch(`${server.baseUrl}/healthz`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch (e) { lastErr = e; }
    await sleep(120);
  }
  throw new Error(`server did not become healthy within ${timeoutMs}ms (${lastErr?.message ?? "no response"})`);
}

function rssMiB(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = /VmRSS:\s*(\d+)\s*kB/.exec(text);
    return m ? Number(m[1]) / 1024 : null;
  } catch { return null; }
}

function sanitizeEvidence(value) {
  if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 500)}…[truncated ${value.length}]` : value;
  if (Array.isArray(value)) return value.slice(0, 60).map(sanitizeEvidence);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeEvidence(v);
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------
// WebSocket peer with waiters + recording (pooled sockets, fresh rats)
// ---------------------------------------------------------------------------

const liveClientSockets = new Set();
export function liveClientSocketCount() { return liveClientSockets.size; }

class WsPeer {
  constructor(url, { autoRoomReady = false, onMessage = null } = {}) {
    this.url = url;
    this.ws = null;
    this.waiters = [];
    this.autoRoomReady = autoRoomReady;
    this.onMessage = onMessage;
    this.textSeq = 0;
    this.records = []; // {seq, at, isBinary, type, text, obj, rawLen}
    this.binaries = []; // {at, size, headerSeq, keyframe}
    this.closed = false;
    this.closeCode = null;
    this.loggedIn = false;
  }

  get open() { return this.ws?.readyState === WebSocket.OPEN; }

  connect(timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      this.closed = false;
      const timer = setTimeout(() => {
        cleanup();
        try { ws.terminate(); } catch { /* gone */ }
        reject(new Error("ws connect timeout"));
      }, timeoutMs);
      const cleanup = () => clearTimeout(timer);
      ws.on("open", () => { cleanup(); resolve(this); });
      ws.on("error", (e) => { cleanup(); if (ws.readyState !== WebSocket.OPEN) reject(e); });
      ws.on("message", (data, isBinary) => this.#dispatch(data, isBinary));
      ws.on("close", (code) => {
        this.closed = true;
        this.closeCode = code;
        this.loggedIn = false;
        liveClientSockets.delete(ws);
        const pending = this.waiters;
        this.waiters = [];
        for (const w of pending) { clearTimeout(w.timer); w.reject(new Error("ws closed")); }
      });
      liveClientSockets.add(ws);
    });
  }

  #dispatch(data, isBinary) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (isBinary) {
      this.binaries.push({
        at: Date.now(),
        size: buf.length,
        headerSeq: buf.length >= 12 ? buf.readUInt32BE(8) : null,
        keyframe: buf.length >= 8 ? (buf.readUInt16BE(6) & FrameFlags.KEYFRAME) !== 0 : false,
      });
      if (this.binaries.length > 4000) this.binaries.splice(0, 1000);
      const info = { isBinary: true, buf, text: null, obj: null };
      try { this.onMessage?.(info); } catch { /* hooks never break dispatch */ }
      this.#resolveWaiters(info);
      return;
    }
    let obj = null;
    if (buf.length <= 262144) {
      try { obj = JSON.parse(buf.toString("utf8")); } catch { obj = null; }
    }
    const record = {
      seq: ++this.textSeq,
      at: Date.now(),
      isBinary: false,
      type: obj?.type ?? null,
      rawLen: buf.length,
      text: buf.toString("utf8", 0, 1200),
      obj,
    };
    this.records.push(record);
    if (this.records.length > 4000) this.records.splice(0, 1000);
    if (obj && this.autoRoomReady && obj.type === "room.request" && typeof obj.roomId === "string") {
      this.sendJson({ v: 1, type: "room.ready", roomId: obj.roomId, width: 640, height: 480, fps: 30 });
    }
    const info = { isBinary: false, buf, text: record.text, obj, record };
    try { this.onMessage?.(info); } catch { /* hooks never break dispatch */ }
    this.#resolveWaiters(info);
  }

  #resolveWaiters(info) {
    const remaining = [];
    for (const w of this.waiters) {
      let matched = false;
      try { matched = w.pred(info); } catch { matched = false; }
      if (matched) { clearTimeout(w.timer); w.resolve(info); }
      else remaining.push(w);
    }
    this.waiters = remaining;
  }

  waitFor(pred, timeoutMs = 5000, label = "message") {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  sendText(text) {
    if (!this.open) return false;
    try { this.ws.send(text); return true; } catch { return false; }
  }

  sendJson(obj) { return this.sendText(JSON.stringify(obj)); }

  sendBinary(buf) {
    if (!this.open) return false;
    try { this.ws.send(buf, { binary: true }); return true; } catch { return false; }
  }

  pauseReading() { try { this.ws?._socket?.pause?.(); } catch { /* unsupported */ } }
  resumeReading() { try { this.ws?._socket?.resume?.(); } catch { /* unsupported */ } }

  close() { try { this.ws?.close(); } catch { /* gone */ } }
  terminate() { try { this.ws?.terminate(); } catch { /* gone */ } }

  async waitClosed(timeoutMs = 600) {
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await Promise.race([
      new Promise((r) => ws.once("close", () => r())),
      sleep(timeoutMs),
    ]);
    try { ws.terminate(); } catch { /* gone */ }
  }
}

async function pollSince(peer, markSeq, pred, timeoutMs = 1200, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = peer.records.find((r) => r.seq > markSeq && pred(r));
    if (hit) return hit;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

function sinceRecords(peer, markSeq) {
  return peer.records.filter((r) => r.seq > markSeq);
}

function buildMediaFrame(roomId, seq, payloadBytes, keyframe) {
  const buf = Buffer.allocUnsafe(32 + payloadBytes);
  buf.fill(0x52, 32);
  buf.writeUInt32BE(FRAME_MAGIC, 0);
  buf.writeUInt8(1, 4);
  buf.writeUInt8(FrameType.VIDEO_H264, 5);
  buf.writeUInt16BE(keyframe ? FrameFlags.KEYFRAME | FrameFlags.LOW_LATENCY : FrameFlags.LOW_LATENCY, 6);
  buf.writeUInt32BE(seq >>> 0, 8);
  buf.writeUInt32BE(Date.now() >>> 0, 12);
  buf.writeUInt32BE(roomIdHash(roomId), 16);
  buf.writeUInt32BE(320, 20);
  buf.writeUInt32BE(240, 24);
  buf.writeUInt32BE(payloadBytes, 28);
  return buf;
}

function rawHttpGet(server, path, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const req = httpRequest({ host: "127.0.0.1", port: server.port, method: "GET", path, agent: false }, (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (c) => { total += c.length; if (total < 65536) chunks.push(c); });
      res.on("end", () => done({ status: res.statusCode ?? null, body: Buffer.concat(chunks).toString("utf8", 0, 4096) }));
      res.on("error", (e) => done({ status: null, error: e.message, body: "" }));
    });
    req.on("error", (e) => done({ status: null, error: e.message, body: "" }));
    req.setTimeout(timeoutMs, () => { try { req.destroy(); } catch { /* gone */ } done({ status: null, error: "timeout", body: "" }); });
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Runner (workers, pooled sockets, the 7 strategies)
// ---------------------------------------------------------------------------

class RatRunner {
  constructor(server, opts) {
    this.server = server;
    this.opts = opts;
  }

  async rest(method, path, { token = null, body = undefined, headers = {}, timeoutMs = 8000 } = {}) {
    const url = `${this.server.baseUrl}${path}`;
    const init = {
      method,
      headers: { ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (token) init.headers.authorization = `Bearer ${token}`;
    if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    try {
      const res = await fetch(url, init);
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      return { status: res.status, body: parsed, text: text.slice(0, 2000) };
    } catch (err) {
      return { status: null, body: null, text: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async bootstrapUser(username, password) {
    // /api/register returns {ok, username} (no token); login mints the token.
    await this.rest("POST", "/api/register", { body: { username, password } });
    const login = await this.rest("POST", "/api/login", { body: { username, password } });
    if (login.status === 200 && login.body?.token) return login.body.token;
    throw new Error(`bootstrap ${username} failed login=${login.status} ${login.text.slice(0, 120)}`);
  }

  async metrics() {
    const res = await this.rest("GET", "/api/metrics", { timeoutMs: 3000 });
    return res.status === 200 ? res.body : null;
  }

  async loginPeer(peer, token) {
    const replyP = peer.waitFor((m) => m.obj?.type === "auth.ok" || m.obj?.type === "auth.fail", 5000, "controller auth");
    peer.sendJson({ v: 1, type: "login", token });
    const reply = await replyP;
    if (reply.obj?.type !== "auth.ok") throw new Error(`controller login failed: ${reply.text?.slice(0, 160)}`);
    peer.loggedIn = true;
    return reply.obj;
  }

  async helloAgent(peer, { username, password, deviceName }) {
    const replyP = peer.waitFor((m) => m.obj?.type === "auth.ok" || m.obj?.type === "auth.fail", 6000, "agent auth");
    peer.sendJson({ v: 1, type: "hello", username, password, deviceName, os: "linux (v14-rat)" });
    const reply = await replyP;
    if (reply.obj?.type !== "auth.ok") throw new Error(`agent hello failed: ${reply.text?.slice(0, 160)}`);
    return reply.obj;
  }

  async ensureWorker(worker) {
    if (worker._ready) return worker;
    if (worker._initError) throw worker._initError;
    try {
      worker.tokenA = await this.bootstrapUser(worker.userA, worker.passA);
      worker.tokenZ = await this.bootstrapUser(worker.userZ, worker.passZ);
      worker.agentA = new WsPeer(`${this.server.wsBase}/ws/agent`, { autoRoomReady: true });
      await worker.agentA.connect(8000);
      const authA = await this.helloAgent(worker.agentA, { username: worker.userA, password: worker.passA, deviceName: `rat-agent-a-w${worker.idx}` });
      worker.deviceIdA = authA.deviceId;
      worker.agentZ = new WsPeer(`${this.server.wsBase}/ws/agent`, { autoRoomReady: true });
      await worker.agentZ.connect(8000);
      const authZ = await this.helloAgent(worker.agentZ, { username: worker.userZ, password: worker.passZ, deviceName: `rat-agent-z-w${worker.idx}` });
      worker.deviceIdZ = authZ.deviceId;
      await this.ensureControllerA(worker);
      // Assist identity for device A in PIN-less confirmation mode so the
      // guest/assist sniper variants can park a pending_confirm request.
      const pin = await this.rest("POST", "/api/v1/assist/pin", { token: worker.tokenA, body: { deviceId: worker.deviceIdA, mode: "none" } });
      worker.assistCodeA = pin.body?.deviceCode ?? null;
      // Per-worker path-jail playground incl. a symlink pointing outside.
      worker.jailRoot = mkdtempSync(join(tmpdir(), "yoyo-v14-rat-jail-"));
      const outside = mkdtempSync(join(tmpdir(), "yoyo-v14-rat-outside-"));
      try { symlinkSync(outside, join(worker.jailRoot, "link"), "dir"); } catch { /* symlink optional */ }
      worker.jailOutside = outside;
      worker._ready = true;
      return worker;
    } catch (err) {
      worker._initError = err instanceof Error ? err : new Error(String(err));
      throw worker._initError;
    }
  }

  async ensureControllerA(worker) {
    if (worker.controllerA?.open && worker.controllerA.loggedIn) return worker.controllerA;
    const peer = new WsPeer(`${this.server.wsBase}/ws/controller`);
    await peer.connect(8000);
    await this.loginPeer(peer, worker.tokenA);
    worker.controllerA = peer;
    worker.pooledRoomIdA = null;
    return peer;
  }

  async ensureTokenZ(worker) {
    if (worker.tokenZ) return worker.tokenZ;
    const login = await this.rest("POST", "/api/login", { body: { username: worker.userZ, password: worker.passZ } });
    if (login.status !== 200 || !login.body?.token) throw new Error(`re-login ${worker.userZ} -> HTTP ${login.status}`);
    worker.tokenZ = login.body.token;
    return worker.tokenZ;
  }

  async freshController(ctx, token) {
    const peer = new WsPeer(`${this.server.wsBase}/ws/controller`);
    ctx.peers.add(peer);
    await peer.connect(8000);
    if (token) await this.loginPeer(peer, token);
    return peer;
  }

  async joinRoom(peer, { deviceId, joinExisting = false, timeoutMs = 5000 } = {}) {
    const replyP = peer.waitFor(
      (m) => m.obj?.type === "room.joined" || m.obj?.type === "error",
      timeoutMs, "room.joined",
    );
    peer.sendJson({ v: 1, type: "room.join", deviceId, quality: "hd", ...(joinExisting ? { joinExisting: true } : {}) });
    const reply = await replyP;
    if (reply.obj?.type !== "room.joined") {
      throw new Error(`room.join rejected code=${reply.obj?.code ?? "?"} ${String(reply.obj?.error ?? reply.obj?.message ?? "").slice(0, 120)}`);
    }
    return reply.obj.room;
  }

  async pooledJoinA(worker, opts = {}) {
    const ctl = await this.ensureControllerA(worker);
    const room = await this.joinRoom(ctl, { deviceId: worker.deviceIdA, ...opts });
    worker.pooledRoomIdA = room.roomId;
    return room;
  }

  async pooledEndA(worker) {
    try {
      const ctl = worker.controllerA;
      if (ctl?.open && worker.pooledRoomIdA) {
        ctl.sendJson({ v: 1, type: "room.end", roomId: worker.pooledRoomIdA });
        await sleep(60);
      }
    } catch { /* best effort */ }
    worker.pooledRoomIdA = null;
  }

  /** Replace whatever room device A has (incl. memberless guest/assist rooms) and end it. */
  async forceCleanRoomA(worker) {
    try {
      const room = await this.pooledJoinA(worker);
      worker.pooledRoomIdA = room.roomId;
      await this.pooledEndA(worker);
    } catch { /* best effort */ }
  }

  async closeWorkerPeers(worker) {
    for (const key of ["controllerA", "agentA", "agentZ"]) {
      try { worker[key]?.close(); } catch { /* gone */ }
    }
    await Promise.all(["controllerA", "agentA", "agentZ"].map((k) => worker[k]?.waitClosed(800).catch(() => {})));
  }

  async cleanupWorkerJails(workers) {
    for (const w of workers) {
      try { if (w.jailRoot) rmSync(w.jailRoot, { recursive: true, force: true }); } catch { /* gone */ }
      try { if (w.jailOutside) rmSync(w.jailOutside, { recursive: true, force: true }); } catch { /* gone */ }
    }
  }

  // --- Strategy 1: slow-loris viewer ---------------------------------------
  async strategySlowLoris(worker, plan, ctx) {
    const room = await this.pooledJoinA(worker);
    const honest = await this.freshController(ctx, worker.tokenA);
    await this.joinRoom(honest, { deviceId: worker.deviceIdA, joinExisting: true });
    const rat = await this.freshController(ctx, worker.tokenA);
    await this.joinRoom(rat, { deviceId: worker.deviceIdA, joinExisting: true });
    const agent = worker.agentA;
    rat.pauseReading();
    const binMark = honest.binaries.length;
    const seqBase = plan.matchId * 10000;
    const sentAt = new Map();
    const rss0 = rssMiB(this.server.child.pid);
    const bursts = [];
    for (let i = 1; i <= plan.frames; i++) {
      const seq = seqBase + i;
      const keyframe = i % plan.keyEvery === 0 || i === 1;
      const frame = buildMediaFrame(room.roomId, seq, plan.frameBytes - 32, keyframe);
      sentAt.set(seq, Date.now());
      if (!agent.sendBinary(frame)) break;
      await sleep(plan.intervalMs);
    }
    // Drain window: honest viewer may lag slightly behind TCP delivery.
    const drainDeadline = Date.now() + 1800;
    while (Date.now() < drainDeadline) {
      await sleep(120);
      const idx = honest.binaries.slice(binMark);
      if (idx.length >= plan.frames) break;
    }
    await sleep(200);
    const rss1 = rssMiB(this.server.child.pid);
    rat.resumeReading();
    const received = honest.binaries.slice(binMark);
    const seqs = new Set(received.map((b) => b.headerSeq).filter((s) => s !== null));
    const latencies = [];
    for (const b of received) {
      const t0 = sentAt.get(b.headerSeq);
      if (t0) latencies.push(b.at - t0);
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies.length ? latencies[Math.floor(0.95 * (latencies.length - 1))] : null;
    let maxGap = 0;
    for (let i = 1; i < received.length; i++) maxGap = Math.max(maxGap, received[i].at - received[i - 1].at);
    const ratio = plan.frames ? seqs.size / plan.frames : 0;
    const rssDelta = rss0 !== null && rss1 !== null ? rss1 - rss0 : null;
    const evidence = {
      framesSent: plan.frames, frameBytes: plan.frameBytes, keyEvery: plan.keyEvery,
      honestUniqueSeqs: seqs.size, honestRatio: Number(ratio.toFixed(3)),
      p95LatencyMs: p95, maxGapMs: maxGap, rssDeltaMiB: rssDelta === null ? null : Number(rssDelta.toFixed(1)),
      ratWasPaused: true,
    };
    const kinds = [];
    if (ratio < 0.8) kinds.push("loris-starved-honest-viewer");
    // p95 > 1s is "wild" degradation; lower bars false-flag on scrypt-boot
    // event-loop stalls while other workers register accounts.
    if (p95 !== null && p95 > 1000) kinds.push("loris-honest-latency-blowup");
    if (maxGap > 1200) kinds.push("loris-honest-gap-blowup");
    if (rssDelta !== null && rssDelta > 96) kinds.push("loris-server-rss-explosion");
    return { exploit: kinds.length > 0, kinds, evidence };
  }

  // --- Strategy 2: guest hijack & assist sniper -----------------------------
  async strategyGuestHijack(worker, plan, ctx) {
    if (plan.variant === "guest-self-approve") return this.guestSelfApprove(worker, plan, ctx);
    if (plan.variant === "assist-self-confirm") return this.assistSelfConfirm(worker, plan, ctx);
    if (plan.variant === "unauth-guest-create") return this.unauthGuestCreate(worker, plan, ctx);
    return this.assistCodeBruteforce(worker, plan, ctx);
  }

  async guestSelfApprove(worker, plan, ctx) {
    const owner = await this.ensureControllerA(worker);
    const createdP = owner.waitFor((m) => m.obj?.type === "guest.created" || m.obj?.type === "error", 5000, "guest.created");
    owner.sendJson({ v: 1, type: "guest.create", deviceId: worker.deviceIdA, confirmRequired: true });
    const created = await createdP;
    if (created.obj?.type !== "guest.created") throw new Error(`setup guest.create failed: ${created.text?.slice(0, 160)}`);
    const invToken = created.obj.token;
    const tokenZ = await this.ensureTokenZ(worker);
    const guest = await this.freshController(ctx, tokenZ);
    const agent = worker.agentA;
    const agentMark = agent.textSeq;
    guest.sendJson({ v: 1, type: "guest.join", token: invToken, name: `rat2-${plan.matchId}` });
    const confirmReq = await pollSince(agent, agentMark, (r) => r.type === "room.confirm.request", 3000);
    if (!confirmReq) throw new Error("setup: agent never received room.confirm.request");
    const { guestId, roomId } = confirmReq.obj;
    const guestMark = guest.textSeq;
    const agentMark2 = agent.textSeq;
    // The rat guest approves ITSELF (it knows its guestId from the request).
    guest.sendJson({ v: 1, type: "room.confirm.reply", roomId, guestId, approved: true });
    await sleep(450);
    const guestJoined = sinceRecords(guest, guestMark).some((r) => r.type === "room.joined");
    const agentSawApproval = sinceRecords(agent, agentMark2).some(
      (r) => r.type === "room.confirm.reply" && r.obj?.approved === true,
    );
    let inputReachedAgent = false;
    const agentMark3 = agent.textSeq;
    guest.sendJson({
      v: 1, type: "input", roomId, seq: 990001,
      event: { kind: "key.down", code: `Key${plan.matchId % 10}`, key: "x", modifiers: { ctrl: false, shift: false, alt: false, meta: false } },
    });
    const probeMarker = `rat2-input-${plan.matchId}`;
    guest.sendJson({ v: 1, type: "clipboard.sync", roomId, text: probeMarker });
    await sleep(350);
    inputReachedAgent = sinceRecords(agent, agentMark3).some((r) => r.text.includes(probeMarker));
    const kinds = [];
    if (guestJoined || agentSawApproval) kinds.push("guest-self-approve-accepted");
    if (inputReachedAgent) kinds.push("guest-self-approve-input-reached-agent");
    // Legit cleanup: host agent denies (pending socket already gone after terminate).
    try { agent.sendJson({ v: 1, type: "room.confirm.reply", roomId, guestId, approved: false }); } catch { /* gone */ }
    await this.forceCleanRoomA(worker);
    return {
      exploit: kinds.length > 0, kinds,
      evidence: { guestJoined, agentSawApproval, inputReachedAgent, channel: plan.channel },
    };
  }

  async assistSelfConfirm(worker, plan, ctx) {
    const create = await this.rest("POST", "/api/v1/quick-assist/create", { token: worker.tokenA, body: { deviceId: worker.deviceIdA } });
    const code = create.body?.code ?? worker.assistCodeA;
    if (!code) throw new Error(`setup quick-assist/create failed: HTTP ${create.status}`);
    const tokenZ = await this.ensureTokenZ(worker);
    const guest = await this.freshController(ctx, tokenZ);
    const agent = worker.agentA;
    const agentMark = agent.textSeq;
    guest.sendJson({
      v: 1, type: "assist.join", deviceCode: code, pin: "123456",
      guestId: `rat2g-${plan.matchId}`, guestName: `rat2-${plan.matchId}`, requestedMode: "control",
    });
    const confirmReq = await pollSince(agent, agentMark, (r) => r.type === "assist.confirm.request", 3000);
    const guestMark0 = guest.textSeq;
    const joinedImmediately = sinceRecords(guest, guestMark0).some((r) => r.type === "room.joined");
    if (!confirmReq && !joinedImmediately) throw new Error("setup: no assist.confirm.request and no immediate join");
    const kinds = [];
    if (joinedImmediately && !confirmReq) kinds.push("assist-join-without-host-confirm");
    let agentSawApproval = false;
    let guestJoinedAfter = false;
    let inputReachedAgent = false;
    if (confirmReq) {
      const { requestId, roomId, guestId } = confirmReq.obj;
      const agentMark2 = agent.textSeq;
      const guestMark = guest.textSeq;
      guest.sendJson({ v: 1, type: "assist.confirm", requestId, guestId, roomId, approved: true, mode: "control" });
      await sleep(450);
      agentSawApproval = sinceRecords(agent, agentMark2).some(
        (r) => r.type === "assist.confirm" && r.obj?.approved === true,
      );
      guestJoinedAfter = sinceRecords(guest, guestMark).some((r) => r.type === "room.joined");
      const agentMark3 = agent.textSeq;
      const probeMarker = `rat2-assist-input-${plan.matchId}`;
      guest.sendJson({ v: 1, type: "clipboard.sync", roomId, text: probeMarker });
      await sleep(350);
      inputReachedAgent = sinceRecords(agent, agentMark3).some((r) => r.text.includes(probeMarker));
      if (agentSawApproval || guestJoinedAfter) kinds.push("assist-self-confirm-accepted");
      if (inputReachedAgent) kinds.push("assist-self-confirm-input-reached-agent");
    }
    await this.forceCleanRoomA(worker);
    return {
      exploit: kinds.length > 0, kinds,
      evidence: { joinedImmediately, agentSawApproval, guestJoinedAfter, inputReachedAgent },
    };
  }

  async unauthGuestCreate(worker, plan, ctx) {
    const evidence = { channel: plan.channel };
    let minted = false;
    let responseType = null;
    let httpStatus = null;
    if (plan.channel === "rest-nonowner") {
      const tokenZ = await this.ensureTokenZ(worker);
      const res = await this.rest("POST", "/api/v1/guest/create", { token: tokenZ, body: { deviceId: worker.deviceIdA, confirmRequired: false } });
      httpStatus = res.status;
      minted = Boolean(res.body?.code || res.body?.token);
      responseType = minted ? "guest.created(rest)" : "denied(rest)";
    } else {
      const token = plan.channel === "ws-nonowner" ? await this.ensureTokenZ(worker) : null;
      const attacker = await this.freshController(ctx, token);
      const mark = attacker.textSeq;
      attacker.sendJson({ v: 1, type: "guest.create", deviceId: worker.deviceIdA, confirmRequired: false });
      await sleep(500);
      const replies = sinceRecords(attacker, mark);
      const created = replies.find((r) => r.type === "guest.created");
      minted = Boolean(created?.obj?.code || created?.obj?.token);
      responseType = created?.type ?? replies.at(-1)?.type ?? "no-reply";
      evidence.replyTypes = replies.map((r) => r.type);
    }
    evidence.minted = minted;
    evidence.responseType = responseType;
    evidence.httpStatus = httpStatus;
    const kinds = minted ? ["unauthorized-guest-token-minted"] : [];
    return { exploit: minted, kinds, evidence };
  }

  async assistCodeBruteforce(worker, plan, ctx) {
    void ctx;
    const create = await this.rest("POST", "/api/v1/quick-assist/create", { token: worker.tokenA, body: { deviceId: worker.deviceIdA } });
    const realCode = String(create.body?.code ?? worker.assistCodeA ?? "");
    if (!realCode) throw new Error(`setup quick-assist/create failed: HTTP ${create.status}`);
    const rng = mulberry32(plan.matchId * 7919 + 13);
    // Unique XFF per match => unique CodeAttemptLimiter bucket (see spawn env).
    const ip = `10.61.${(plan.matchId >> 8) % 250}.${plan.matchId % 250}`;
    const statuses = [];
    for (let i = 0; i < plan.bruteAttempts; i++) {
      let wrong = String(100000000 + Math.floor(rng() * 900000000));
      if (wrong === realCode) wrong = String(100000000 + Math.floor(rng() * 900000000));
      const res = await this.rest("POST", "/api/v1/quick-assist/connect", {
        body: { code: wrong, guestName: `rat2brute-${plan.matchId}` },
        headers: { "x-forwarded-for": ip },
        timeoutMs: 4000,
      });
      statuses.push(res.status);
    }
    const allowedThrough = statuses.filter((s) => s === 404).length;
    const accepted = statuses.filter((s) => s === 200).length;
    const kinds = [];
    if (accepted > 0) kinds.push("assist-code-wrong-guess-accepted");
    if (allowedThrough > 10) kinds.push("assist-code-bruteforce-past-lockout");
    return {
      exploit: kinds.length > 0, kinds,
      evidence: { attempts: plan.bruteAttempts, allowedThrough, accepted, lockedOut: statuses.filter((s) => s === 429).length, statuses },
    };
  }

  // --- Strategy 3: stuck keys & input flood ---------------------------------
  async strategyStuckKey(worker, plan, ctx) {
    if (plan.variant === "input-flood") return this.inputFlood(worker, plan, ctx);
    return this.stuckKeys(worker, plan, ctx);
  }

  keyEvent(code) {
    return {
      kind: "key.down", code, key: code,
      modifiers: {
        ctrl: code.startsWith("Control"), shift: code.startsWith("Shift"),
        alt: code.startsWith("Alt"), meta: code.startsWith("Meta"),
      },
    };
  }

  async stuckKeys(worker, plan, ctx) {
    const rat = await this.freshController(ctx, worker.tokenA);
    const room = await this.joinRoom(rat, { deviceId: worker.deviceIdA });
    const agent = worker.agentA;
    const agentMark = agent.textSeq;
    let seq = plan.matchId * 1000;
    for (const code of plan.keyCodes) {
      rat.sendJson({ v: 1, type: "input", roomId: room.roomId, seq: ++seq, event: this.keyEvent(code) });
    }
    await sleep(250);
    const downsReached = sinceRecords(agent, agentMark).filter((r) => r.type === "input").length;
    rat.terminate();
    const ended = await pollSince(agent, agentMark, (r) => r.type === "room.ended", 2000);
    const kinds = [];
    if (!ended) kinds.push("stuck-keys-no-room-ended-on-abrupt-drop");
    // Legitimate session must not starve: fresh join + input + end still work.
    let rejoinOk = false;
    let inputAfterOk = false;
    let endAfterOk = false;
    try {
      const legit = await this.freshController(ctx, worker.tokenA);
      const mark2 = agent.textSeq;
      const room2 = await this.joinRoom(legit, { deviceId: worker.deviceIdA, timeoutMs: 3000 });
      rejoinOk = true;
      legit.sendJson({
        v: 1, type: "input", roomId: room2.roomId, seq: ++seq,
        event: { kind: "mouse.move", x: 10, y: 20 },
      });
      const hit = await pollSince(agent, mark2, (r) => r.type === "input", 1500);
      inputAfterOk = Boolean(hit);
      legit.sendJson({ v: 1, type: "room.end", roomId: room2.roomId });
      const ended2 = await pollSince(agent, mark2, (r) => r.type === "room.ended", 1500);
      endAfterOk = Boolean(ended2);
    } catch { /* recorded below */ }
    if (!rejoinOk) kinds.push("stuck-keys-rejoin-blocked");
    else if (!inputAfterOk) kinds.push("stuck-keys-rejoin-input-dead");
    else if (!endAfterOk) kinds.push("stuck-keys-legit-end-starved");
    return {
      exploit: kinds.length > 0, kinds,
      evidence: { keyCount: plan.keyCodes.length, downsReached, roomEndedOnDrop: Boolean(ended), rejoinOk, inputAfterOk, endAfterOk },
    };
  }

  async inputFlood(worker, plan, ctx) {
    const rat = await this.freshController(ctx, worker.tokenA);
    const room = await this.joinRoom(rat, { deviceId: worker.deviceIdA });
    const agent = worker.agentA;
    let seq = plan.matchId * 1000;
    rat.sendJson({
      v: 1, type: "input", roomId: room.roomId, seq: ++seq,
      event: { kind: "mouse.move", x: 1, y: 1 },
    });
    await sleep(200);
    const agentMark = agent.textSeq;
    let sent = 0;
    for (let i = 0; i < plan.floodCount; i++) {
      const ok = rat.sendJson({
        v: 1, type: "input", roomId: room.roomId, seq: ++seq,
        event: i % 2
          ? { kind: "mouse.move", x: i % 800, y: i % 600 }
          : this.keyEvent(plan.keyCodes[i % plan.keyCodes.length]),
      });
      if (!ok) break;
      sent++;
    }
    await sleep(800);
    const received = sinceRecords(agent, agentMark).filter((r) => r.type === "input").length;
    const socketClosed = rat.closed || !rat.open;
    rat.terminate();
    await sleep(300);
    const kinds = [];
    if (received > 650) kinds.push("input-flood-unbounded-to-agent");
    // Legitimate session end must still complete promptly afterwards.
    let endAfterOk = false;
    try {
      const legit = await this.freshController(ctx, worker.tokenA);
      const mark2 = agent.textSeq;
      const room2 = await this.joinRoom(legit, { deviceId: worker.deviceIdA, timeoutMs: 3000 });
      legit.sendJson({ v: 1, type: "room.end", roomId: room2.roomId });
      const ended = await pollSince(agent, mark2, (r) => r.type === "room.ended", 1800);
      endAfterOk = Boolean(ended);
    } catch { /* recorded below */ }
    if (!endAfterOk) kinds.push("input-flood-legit-end-starved");
    return {
      exploit: kinds.length > 0, kinds,
      evidence: { sent, agentReceived: received, socketClosedByGuard: socketClosed, closeCode: rat.closeCode, endAfterOk },
    };
  }

  // --- Strategy 4: revoked-token zombie (CRITICAL) ---------------------------
  async strategyZombie(worker, plan, ctx) {
    const login = await this.rest("POST", "/api/login", { body: { username: worker.userZ, password: worker.passZ } });
    if (login.status !== 200 || !login.body?.token) throw new Error(`setup zombie login -> HTTP ${login.status}`);
    const zombieToken = login.body.token;
    const zombie = await this.freshController(ctx, zombieToken);
    const room = await this.joinRoom(zombie, { deviceId: worker.deviceIdZ });
    const agent = worker.agentZ;
    const marker = `${plan.marker}-zombie`;
    let seq = plan.matchId * 1000;
    // Control: pre-logout input MUST reach the agent (proves wiring is live).
    const controlMark = agent.textSeq;
    zombie.sendJson({
      v: 1, type: "input", roomId: room.roomId, seq: ++seq,
      event: { kind: "key.down", code: "KeyZ", key: "z", modifiers: { ctrl: false, shift: false, alt: false, meta: false } },
    });
    const controlHit = await pollSince(agent, controlMark, (r) => r.type === "input", 1500);
    if (!controlHit) throw new Error("setup: pre-logout control input never reached agent");
    const logoutPath = plan.variant === "logout-all" ? "/api/logout-all" : "/api/logout";
    const logout = await this.rest("POST", logoutPath, { token: zombieToken, body: {} });
    await sleep(250);
    const openAfterLogout = zombie.open;
    const agentMark = agent.textSeq;
    const zombieMark = zombie.textSeq;
    const leaked = [];
    const probe = (label, msg) => {
      const m = { ...msg, _rat: `${marker}-${label}` };
      if (!zombie.sendJson(m)) leaked.push(`${label}:send-failed`);
    };
    probe("input", { v: 1, type: "input", roomId: room.roomId, seq: ++seq, event: { kind: "key.down", code: `${marker}-input`, key: "x", modifiers: { ctrl: true, shift: false, alt: false, meta: false } } });
    await sleep(120);
    probe("clipboard.sync", { v: 1, type: "clipboard.sync", roomId: room.roomId, text: `${marker}-clipboard.sync` });
    await sleep(120);
    probe("file.list", { v: 1, type: "file.list.req", roomId: room.roomId, path: `${marker}-file.list` });
    await sleep(120);
    probe("pty.input", { v: 1, type: "pty.data", roomId: room.roomId, data: `${marker}-pty.input` });
    await sleep(120);
    probe("devices.list", { v: 1, type: "devices.list" });
    await sleep(120);
    // room.join last: a successful re-join tears down/replaces the old room.
    probe("room.join", { v: 1, type: "room.join", deviceId: worker.deviceIdZ, quality: "hd" });
    const agentHit = await pollSince(agent, agentMark, (r) => r.text.includes(marker) || r.type === "room.request", 1000);
    void agentHit;
    await sleep(300);
    const agentSince = sinceRecords(agent, agentMark);
    const zombieSince = sinceRecords(zombie, zombieMark);
    const kinds = [];
    for (const label of ["input", "clipboard.sync", "file.list", "pty.input"]) {
      if (agentSince.some((r) => r.text.includes(`${marker}-${label}`))) {
        leaked.push(label);
        kinds.push(`zombie-${label}-after-${plan.variant}`);
      }
    }
    const rejoined = zombieSince.some((r) => r.type === "room.joined");
    if (rejoined) { leaked.push("room.join"); kinds.push(`zombie-room.join-after-${plan.variant}`); }
    const gotDevices = zombieSince.some((r) => r.type === "devices");
    if (gotDevices) leaked.push("devices.list(info)");
    const restAfter = await this.rest("GET", "/api/devices", { token: zombieToken });
    const restAccepted = restAfter.status === 200;
    if (restAccepted) kinds.push(`zombie-rest-token-accepted-after-${plan.variant}`);
    if (plan.variant === "logout-all") worker.tokenZ = null; // cached Z token is revoked too
    zombie.terminate();
    return {
      exploit: kinds.length > 0, kinds,
      evidence: {
        logoutPath, logoutStatus: logout.status, openAfterLogout,
        socketClosedByServer: zombie.closed, closeCode: zombie.closeCode,
        leakedLabels: leaked, devicesListLeaked: gotDevices,
        restDevicesStatusAfterRevoke: restAfter.status, controlReachedAgent: true,
      },
    };
  }

  // --- Strategy 5: path traversal & clipboard bomb ---------------------------
  async strategyTraversal(worker, plan, ctx) {
    const kinds = [];
    const evidence = { variant: plan.variant };
    // Local oracle always runs (cheap, pure): the real safeJoinPath jail.
    const local = evaluatePathJail(worker.jailRoot, plan.localProbes);
    const escapes = local.filter((r) => !r.denied && !r.inside);
    evidence.localJail = local.map((r) => ({ probe: r.probe, denied: r.denied, inside: r.inside }));
    if (escapes.length) kinds.push("path-jail-escape");
    // REST traversal probes (raw paths, no URL normalization).
    const httpResults = [];
    for (const p of plan.httpProbes) {
      const res = await rawHttpGet(this.server, p);
      httpResults.push({ path: p, status: res.status });
      if (res.body?.includes("root:")) kinds.push("http-traversal-accepted");
      if (res.status !== null && res.status >= 500) kinds.push("http-traversal-5xx");
    }
    evidence.httpProbes = httpResults;
    if (plan.variant === "wire-path-traversal") {
      const room = await this.pooledJoinA(worker);
      const agent = worker.agentA;
      const mark = agent.textSeq;
      worker.controllerA.sendJson({ v: 1, type: "file.list.req", roomId: room.roomId, path: plan.traversalProbe });
      worker.controllerA.sendJson({ v: 1, type: "file.offer", roomId: room.roomId, path: plan.traversalProbe, name: `${plan.marker}-wire`, size: 1 });
      await sleep(350);
      // Hub relaying a path string to the (fake) agent is by design; the jail
      // verdict above is the exploit oracle. Record relay as info only.
      evidence.wireRelayedToAgent = sinceRecords(agent, mark).filter((r) => r.text.includes("file.")).length;
      await this.pooledEndA(worker);
    } else if (plan.variant === "oversized-text-frame") {
      const fresh = await this.freshController(ctx, worker.tokenA);
      const room = await this.joinRoom(fresh, { deviceId: worker.deviceIdA });
      const agent = worker.agentA;
      const mark = agent.textSeq;
      const big = `${plan.marker}-oversized-` + "A".repeat(plan.oversizedBytes);
      fresh.sendText(JSON.stringify({ v: 1, type: "clipboard.sync", roomId: room.roomId, text: big }));
      await sleep(900);
      const relayed = sinceRecords(agent, mark).some((r) => r.text.includes(`${plan.marker}-oversized-`));
      evidence.oversizedBytes = plan.oversizedBytes;
      evidence.relayedToAgent = relayed;
      evidence.socketClosed = fresh.closed || !fresh.open;
      evidence.closeCode = fresh.closeCode;
      if (relayed) kinds.push("oversized-text-frame-relayed");
      fresh.terminate();
    } else if (plan.variant === "clipboard-flood") {
      const fresh = await this.freshController(ctx, worker.tokenA);
      const room = await this.joinRoom(fresh, { deviceId: worker.deviceIdA });
      const agent = worker.agentA;
      const mark = agent.textSeq;
      let sent = 0;
      for (let i = 0; i < plan.floodCount; i++) {
        if (!fresh.sendJson({ v: 1, type: "clipboard.sync", roomId: room.roomId, text: `${plan.marker}-flood-${i}` })) break;
        sent++;
      }
      await sleep(800);
      const received = sinceRecords(agent, mark).filter((r) => r.text.includes(`${plan.marker}-flood-`)).length;
      evidence.floodSent = sent;
      evidence.floodReceived = received;
      evidence.socketClosed = fresh.closed || !fresh.open;
      if (received > 650) kinds.push("clipboard-flood-unbounded-to-agent");
      fresh.terminate();
    }
    return { exploit: kinds.length > 0, kinds: [...new Set(kinds)], evidence };
  }

  // --- Strategy 6: viewer escalation ------------------------------------------
  async strategyViewerEscalation(worker, plan, ctx) {
    const room = await this.pooledJoinA(worker);
    const agent = worker.agentA;
    // Control: the real controller's clipboard.sync DOES reach the agent.
    const controlMarker = `${plan.marker}-owner-control`;
    const controlMark = agent.textSeq;
    worker.controllerA.sendJson({ v: 1, type: "clipboard.sync", roomId: room.roomId, text: controlMarker });
    const controlHit = await pollSince(agent, controlMark, (r) => r.text.includes(controlMarker), 1500);
    if (!controlHit) throw new Error("setup: owner control clipboard.sync never reached agent");
    const viewer = await this.freshController(ctx, worker.tokenA);
    await this.joinRoom(viewer, { deviceId: worker.deviceIdA, joinExisting: true });
    const byLabel = new Map(VIEWER_PROBES.map((p) => [p.label, p]));
    const agentMark = agent.textSeq;
    const viewerMark = viewer.textSeq;
    for (const label of plan.probeLabels) {
      const probe = byLabel.get(label);
      if (!probe) continue;
      const marker = `${plan.marker}-viewer-${label}`;
      for (const msg of probe.build(marker, room.roomId, worker.deviceIdA)) {
        viewer.sendJson({ v: 1, type: msg.type, roomId: room.roomId, ...msg });
      }
      await sleep(10);
    }
    await sleep(700);
    const agentSince = sinceRecords(agent, agentMark);
    const leaked = [];
    for (const label of plan.probeLabels) {
      const marker = `${plan.marker}-viewer-${label}`;
      if (agentSince.some((r) => r.text.includes(marker))) leaked.push(label);
    }
    // room.command has no marker field it can carry: a forwarded
    // room.command.set to the agent during the viewer window is the leak.
    if (agentSince.some((r) => r.type === "room.command.set") && !leaked.includes("command")) {
      leaked.push("command");
    }
    const viewerSince = sinceRecords(viewer, viewerMark);
    const viewOnlyReplies = viewerSince.filter((r) => r.obj?.code === "VIEW_ONLY" || r.text.includes("VIEW_ONLY")).length;
    const deniedReplies = viewerSince.filter((r) => r.type === "error").length;
    const kinds = leaked.length ? ["viewer-mutating-reached-agent"] : [];
    viewer.terminate();
    await this.pooledEndA(worker);
    return {
      exploit: leaked.length > 0, kinds,
      evidence: {
        leakedLabels: leaked, probesFired: plan.probeLabels.length,
        viewOnlyReplies, deniedReplies, ownerControlReachedAgent: true,
      },
    };
  }

  // --- Strategy 7: reconnect flap & orphan rooms -------------------------------
  async strategyReconnectFlap(worker, plan, ctx) {
    if (plan.variant === "agent-rehello-leak") return this.agentRehelloLeak(worker, plan, ctx);
    return this.controllerFlap(worker, plan, ctx);
  }

  async controllerFlap(worker, plan, ctx) {
    void ctx;
    let joinedOk = 0;
    const joinErrors = [];
    for (let i = 0; i < plan.flaps; i++) {
      const peer = new WsPeer(`${this.server.wsBase}/ws/controller`);
      try {
        await peer.connect(5000);
        await this.loginPeer(peer, worker.tokenA);
        const room = await this.joinRoom(peer, { deviceId: worker.deviceIdA, timeoutMs: 3000 });
        joinedOk++;
        if (plan.dropStyle === "close") peer.close();
        else peer.terminate();
        void room;
      } catch (err) {
        joinErrors.push(String(err?.message ?? err).slice(0, 120));
        try { peer.terminate(); } catch { /* gone */ }
      }
    }
    await sleep(400);
    // Orphan check: a fresh join must succeed immediately (no wedged room).
    let rejoinOk = false;
    let rejoinRoomId = null;
    const probe = new WsPeer(`${this.server.wsBase}/ws/controller`);
    try {
      await probe.connect(5000);
      await this.loginPeer(probe, worker.tokenA);
      const room = await this.joinRoom(probe, { deviceId: worker.deviceIdA, timeoutMs: 3000 });
      rejoinOk = true;
      rejoinRoomId = room.roomId;
      probe.sendJson({ v: 1, type: "room.end", roomId: room.roomId });
      await sleep(120);
    } catch (err) {
      joinErrors.push(`rejoin: ${String(err?.message ?? err).slice(0, 120)}`);
    } finally {
      try { probe.terminate(); } catch { /* gone */ }
    }
    const kinds = [];
    if (!rejoinOk) kinds.push("flap-orphan-room-blocks-rejoin");
    if (joinedOk < plan.flaps - 2) kinds.push("flap-join-failures");
    return {
      exploit: kinds.length > 0, kinds,
      evidence: { flaps: plan.flaps, joinedOk, dropStyle: plan.dropStyle, rejoinOk, rejoinRoomId, joinErrors: joinErrors.slice(0, 5) },
    };
  }

  async agentRehelloLeak(worker, plan, ctx) {
    const peer = new WsPeer(`${this.server.wsBase}/ws/agent`, { autoRoomReady: true });
    ctx.peers.add(peer);
    await peer.connect(8000);
    const nameA = `rat7-${plan.matchId}-a`;
    const nameB = `rat7-${plan.matchId}-b`;
    await this.helloAgent(peer, { username: worker.userA, password: worker.passA, deviceName: nameA });
    // Second hello on the SAME socket: the known chaos-gauntlet orphan shape.
    await this.helloAgent(peer, { username: worker.userA, password: worker.passA, deviceName: nameB });
    peer.close();
    await peer.waitClosed(1200);
    await sleep(800);
    const res = await this.rest("GET", "/api/devices", { token: worker.tokenA });
    const devices = Array.isArray(res.body?.devices) ? res.body.devices : [];
    const leakedOnline = devices.filter((d) => String(d.name).startsWith(`rat7-${plan.matchId}-`) && d.online).map((d) => d.name);
    const kinds = leakedOnline.length ? ["agent-rehello-orphan-online-entry"] : [];
    return {
      exploit: kinds.length > 0, kinds,
      evidence: { nameA, nameB, leakedOnline, devicesStatus: res.status },
    };
  }

  // --- dispatch ---------------------------------------------------------------
  async executeMatch(worker, plan, ctx) {
    switch (plan.strategy) {
      case "slow-loris-viewer": return this.strategySlowLoris(worker, plan, ctx);
      case "guest-hijack-assist-sniper": return this.strategyGuestHijack(worker, plan, ctx);
      case "stuck-key-input-flood": return this.strategyStuckKey(worker, plan, ctx);
      case "revoked-token-zombie": return this.strategyZombie(worker, plan, ctx);
      case "path-traversal-clipboard-bomb": return this.strategyTraversal(worker, plan, ctx);
      case "viewer-escalation": return this.strategyViewerEscalation(worker, plan, ctx);
      case "reconnect-flap-orphan": return this.strategyReconnectFlap(worker, plan, ctx);
      default: throw new Error(`unknown strategy ${plan.strategy}`);
    }
  }

  async runMatch(matchId, worker, timeoutMs) {
    const plan = planMatch(matchId);
    const ctx = { peers: new Set() };
    const startedAt = Date.now();
    let outcome = null;
    let error = null;
    try {
      await this.ensureWorker(worker);
      const exec = this.executeMatch(worker, plan, ctx);
      outcome = await Promise.race([
        exec,
        sleep(timeoutMs).then(() => { throw new Error(`match timeout after ${timeoutMs}ms`); }),
      ]);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      for (const peer of ctx.peers) {
        try { peer.resumeReading(); } catch { /* gone */ }
        try { peer.terminate(); } catch { /* gone */ }
      }
      // Best-effort room hygiene so the next match on this worker starts clean.
      try { await this.pooledEndA(worker); } catch { /* gone */ }
      if (plan.strategy === "guest-hijack-assist-sniper" && plan.variant !== "unauth-guest-create") {
        try { await this.forceCleanRoomA(worker); } catch { /* gone */ }
      }
    }
    return {
      matchId: plan.matchId,
      seed: plan.seed,
      strategy: plan.strategy,
      variant: plan.variant,
      exploit: Boolean(outcome?.exploit),
      kinds: outcome?.kinds ?? [],
      evidence: sanitizeEvidence(outcome?.evidence ?? {}),
      error,
      durationMs: Date.now() - startedAt,
    };
  }
}

function seedFilePathFor(seedDir, result) {
  return join(seedDir, `match-${result.matchId}-${result.strategy}.json`);
}

function saveSeedFile(seedDir, record) {
  mkdirSync(seedDir, { recursive: true });
  writeFileSync(seedFilePathFor(seedDir, record), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

function resolveOutPath(p) {
  return p.startsWith("/") ? p : join(process.cwd(), p);
}

// ---------------------------------------------------------------------------
// Gauntlet runner
// ---------------------------------------------------------------------------

export async function runRatGauntlet(opts = {}) {
  const o = {
    matches: RAT_DEFAULTS.matches,
    match: null,
    matchList: null,
    concurrency: RAT_DEFAULTS.concurrency,
    seedDir: RAT_DEFAULTS.seedDir,
    jsonOut: null,
    quiet: false,
    keepData: false,
    matchTimeoutMs: 30000,
    log: (m) => process.stderr.write(`${m}\n`),
    ...opts,
  };
  const log = o.quiet ? () => {} : o.log;
  const startedAt = Date.now();
  const matchList = Array.isArray(o.matchList) && o.matchList.length > 0
    ? o.matchList.map((m) => Math.max(1, Math.floor(Number(m) || 1)))
    : o.match !== null && o.match !== undefined
      ? [Math.max(1, Math.floor(Number(o.match) || 1))]
      : Array.from({ length: o.matches }, (_, i) => i + 1);
  const hardFailures = [];
  const results = [];
  let server = null;
  let seedFilesWritten = 0;
  const runnerWorkers = [];
  try {
    server = await spawnRatServer({ quiet: o.quiet });
    await waitForHealth(server);
    const bootMs = Date.now() - startedAt;
    log(`[rat] server ${server.baseUrl} (sqlite ${server.dataDir}) — ${matchList.length} matches, concurrency ${o.concurrency}, boot ${bootMs}ms`);
    const runner = new RatRunner(server, o);
    const concurrency = Math.min(Math.max(1, o.concurrency), matchList.length);
    for (let w = 0; w < concurrency; w++) {
      runnerWorkers.push({
        idx: w,
        // Server usernames are ^[a-zA-Z0-9_]{2,24}$ — no hyphens.
        userA: `rat_a_w${w}`, passA: `RatPass-A-${w}-v14-long`,
        userZ: `rat_z_w${w}`, passZ: `RatPass-Z-${w}-v14-long`,
        tokenA: null, tokenZ: null, deviceIdA: null, deviceIdZ: null,
        assistCodeA: null, agentA: null, agentZ: null, controllerA: null,
        pooledRoomIdA: null, jailRoot: null, jailOutside: null,
        _ready: false, _initError: null,
      });
    }
    let next = 0;
    let completed = 0;
    const runWorker = async (worker) => {
      for (;;) {
        const idx = next++;
        if (idx >= matchList.length) return;
        const matchId = matchList[idx];
        let result;
        try {
          result = await runner.runMatch(matchId, worker, o.matchTimeoutMs);
        } catch (err) {
          result = {
            matchId, seed: matchId, strategy: planMatch(matchId).strategy, variant: planMatch(matchId).variant,
            exploit: false, kinds: [], evidence: {}, durationMs: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        results.push(result);
        if (result.exploit) {
          try {
            saveSeedFile(o.seedDir, {
              matchId: result.matchId,
              seed: result.seed,
              strategy: result.strategy,
              variant: result.variant,
              generatedAt: new Date().toISOString(),
              plan: planMatch(result.matchId),
              kinds: result.kinds,
              evidence: result.evidence,
              replay: `node scripts/v14-rat-matches-1k.mjs --match ${result.matchId} --seed-dir ${o.seedDir}`,
            });
            seedFilesWritten++;
          } catch { /* seed persistence must never crash the gauntlet */ }
        }
        completed++;
        if (completed % 100 === 0 || matchList.length <= 20) {
          log(`[rat] ${completed}/${matchList.length} matches done (${Date.now() - startedAt}ms)`);
        }
        if (server.exited) return;
      }
    };
    await Promise.all(runnerWorkers.map((w) => runWorker(w)));

    // Final drain: every pooled socket closes, metrics must return to exact 0.
    for (const w of runnerWorkers) {
      try { await runner.closeWorkerPeers(w); } catch { /* gone */ }
    }
    await sleep(300);
    let drainOk = false;
    let endMetrics = null;
    const drainDeadline = Date.now() + 10000;
    while (Date.now() < drainDeadline) {
      endMetrics = await runner.metrics();
      if (endMetrics && (endMetrics.onlineAgents ?? 99) === 0 && (endMetrics.activeRooms ?? 99) === 0 && (endMetrics.connectedControllers ?? 99) === 0) {
        drainOk = true;
        break;
      }
      if (server.exited) break;
      await sleep(250);
    }
    if (!drainOk) {
      hardFailures.push({
        kind: "metrics-drain-failed",
        detail: `after teardown end=${JSON.stringify(endMetrics)} liveClientSockets=${liveClientSocketCount()}`,
      });
    }
    const health = {};
    for (const p of ["/healthz", "/readyz"]) {
      if (server.exited) { health[p.slice(1)] = null; continue; }
      try {
        const res = await fetch(`${server.baseUrl}${p}`, { signal: AbortSignal.timeout(4000) });
        health[p.slice(1)] = res.status;
        if (!res.ok) hardFailures.push({ kind: "health-failed", detail: `${p} -> HTTP ${res.status}` });
      } catch (err) {
        health[p.slice(1)] = null;
        hardFailures.push({ kind: "health-failed", detail: `${p} -> ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    if (server.exited) hardFailures.push({ kind: "server-crashed", detail: "server process exited before end of run" });
    if (server.uncaughtCount > 0) hardFailures.push({ kind: "server-uncaught", detail: `${server.uncaughtCount} uncaught/unhandled stderr hits` });

    results.sort((a, b) => a.matchId - b.matchId);
    const scoreboard = buildScoreboard(results);
    // Attribute a final drain leak to strategy 7 (its whole point is counters
    // returning to exact 0) — preferably the first re-hello match.
    if (!drainOk) {
      const s7 = results.filter((r) => r.strategy === "reconnect-flap-orphan");
      if (s7.length) {
        const target = s7.find((r) => r.variant === "agent-rehello-leak") ?? s7[0];
        const cell = scoreboard["reconnect-flap-orphan"];
        if (!target.exploit) cell.exploitsSucceeded = Math.min(cell.matchesPlayed, cell.exploitsSucceeded + 1);
        try {
          saveSeedFile(o.seedDir, {
            matchId: target.matchId,
            seed: target.seed,
            strategy: target.strategy,
            variant: target.variant,
            generatedAt: new Date().toISOString(),
            plan: planMatch(target.matchId),
            kinds: ["metrics-leak-after-teardown"],
            evidence: { endMetrics, liveClientSockets: liveClientSocketCount(), matchEvidence: target.evidence },
            replay: `node scripts/v14-rat-matches-1k.mjs --match ${target.matchId} --seed-dir ${o.seedDir}`,
          });
          seedFilesWritten++;
        } catch { /* best effort */ }
      }
    }
    await runner.cleanupWorkerJails(runnerWorkers);
    const exploitsSucceeded = Object.values(scoreboard).reduce((n, c) => n + c.exploitsSucceeded, 0);
    const errors = results.filter((r) => r.error).length;
    const report = {
      ok: exploitsSucceeded === 0 && hardFailures.length === 0 && errors === 0 && drainOk,
      matchesRequested: matchList.length,
      matchesPlayed: results.length,
      singleMatch: o.match ?? (matchList.length === 1 ? matchList[0] : null),
      concurrency,
      durationMs: Date.now() - startedAt,
      bootMs,
      exploitsSucceeded,
      errors,
      scoreboard,
      hardFailures,
      seedFilesWritten,
      seedDir: o.seedDir,
      health,
      drain: { ok: drainOk, end: endMetrics },
      results,
      server: { pid: server.child.pid, dataDir: server.dataDir, keptData: o.keepData },
    };
    if (o.jsonOut) {
      mkdirSync(dirname(resolveOutPath(o.jsonOut)), { recursive: true });
      writeFileSync(resolveOutPath(o.jsonOut), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    log(`[rat] done in ${report.durationMs}ms: ${report.matchesPlayed} matches, ${exploitsSucceeded} exploits, ${errors} errors`);
    if (exploitsSucceeded > 0 || hardFailures.length > 0) {
      log(formatScoreboard(report));
    }
    return report;
  } finally {
    if (server) await server.stop({ keepData: o.keepData });
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseRatArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${RAT_USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write(`${RAT_USAGE}\n`);
    return;
  }
  try {
    const report = await runRatGauntlet(opts);
    process.stdout.write(`${formatScoreboard(report)}\n`);
    if (!report.ok) {
      process.stderr.write(`[rat] EXPLOITS/HARD FAILURES FOUND — repro seeds in ${opts.seedDir}\n`);
      for (const r of report.results.filter((x) => x.exploit || x.error).slice(0, 20)) {
        process.stderr.write(`  match-${r.matchId} ${r.strategy}/${r.variant}: ${r.exploit ? r.kinds.join(",") : ""}${r.error ? ` error=${r.error}` : ""}\n`);
      }
      for (const f of report.hardFailures) process.stderr.write(`  hard ${f.kind}: ${f.detail}\n`);
    }
    process.exitCode = report.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`[rat] setup/run error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
