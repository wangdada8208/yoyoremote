/**
 * YoYoRemote v13 cross-platform end-to-end smoke (Windows / macOS / Linux).
 *
 * Needs NO Chromium, Xvfb, ffmpeg or bash. Run with plain Node >= 22:
 *
 *   node scripts/v13-xplat-smoke.mjs
 *
 * Spawns the REAL server (`packages/server/src/index.ts`, free TCP port,
 * temp data dir, `YOYO_STUN_PORT=0` + `YOYO_TURN_PORT=0` ephemeral UDP)
 * and the REAL agent (`packages/agent/src/index.ts`, `--capture auto
 * --input auto`, so the native win32/macOS/X11 addon is used when built
 * and the synthetic backend otherwise), then acts as a headless
 * controller over Node's global WebSocket + fetch and verifies:
 *
 *   a. binary YRM1 video frames arrive (parsed with
 *      `packages/protocol/src/frame.ts`), codec/size/fps over a 5 s
 *      window, with the frame source reported
 *      (native-win32 | native-macos | native-x11 | synthetic);
 *   b. `input` mouse.move is acked/applied (`input.ack`);
 *   c. v11 round trips: `media.color.config` (agent log),
 *      `privacy.curtain.set` -> `privacy.curtain.state`,
 *      `session.window.list` -> `session.window.list.res`;
 *   d. `POST /api/v1/devices/:id/wol` validation (bad MAC 400, good MAC
 *      queued 200);
 *   e. `GET /api/health` v10/v11/v12 flags;
 *   f. clean shutdown with no orphan child processes (Windows:
 *      `taskkill /T`; POSIX: process-group signals).
 *
 * Prints a PASS/FAIL checklist plus one `METRICS <json>` line and exits
 * non-zero on any failure. Children are always spawned via
 * `process.execPath` and paths via `node:path`.
 *
 * Optional env overrides:
 *   YOYO_XPLAT_FRAME_MS   video measurement window in ms (default 5000)
 *   YOYO_XPLAT_DEADLINE_MS overall watchdog budget (default 75000)
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(ROOT, "packages", "server", "src", "index.ts");
const AGENT_ENTRY = join(ROOT, "packages", "agent", "src", "index.ts");
const NATIVE_BUILD_DIR = join(ROOT, "packages", "native-core", "build");

const FRAME_MS = clampNum(Number(process.env.YOYO_XPLAT_FRAME_MS ?? 5000), 2000, 15000, 5000);
const DEADLINE_MS = clampNum(Number(process.env.YOYO_XPLAT_DEADLINE_MS ?? 75000), 20000, 300000, 75000);
const VIDEO_FRAME_TYPES = new Set([1, 2, 3, 4, 9, 10]); // RGBA, TILE_DIFF, JPEG, H264, H265, AV1
const CODEC_BY_TYPE = { 1: "rgba", 2: "tile-diff", 3: "jpeg", 4: "h264", 9: "h265", 10: "av1" };
const REQUIRED_CHECKS = [
  "health.flags",
  "auth.register_login",
  "device.online",
  "room.join",
  "video.frames",
  "input.mouse_move",
  "v11.media.color.config",
  "v11.privacy.curtain",
  "v11.session.window.list",
  "wol.validation",
  "shutdown.clean",
];

const startedAt = Date.now();
const checks = [];
const metrics = {
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  durationMs: 0,
  frameWindowMs: FRAME_MS,
};
let finished = false;

function clampNum(v, lo, hi, fb) {
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fb;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function record(name, ok, detail = "") {
  if (!checks.some((c) => c.name === name)) checks.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}`);
}
function markMissingAsFail(reason) {
  for (const name of REQUIRED_CHECKS) {
    if (!checks.some((c) => c.name === name)) record(name, false, `skipped: ${reason}`);
  }
}
function printMetricsAndVerdict() {
  metrics.durationMs = Date.now() - startedAt;
  const passed = checks.filter((c) => c.ok).length;
  console.log(`METRICS ${JSON.stringify(metrics)}`);
  console.log(`CHECKLIST ${passed}/${checks.length} passed`);
  const allOk = checks.length >= REQUIRED_CHECKS.length && checks.every((c) => c.ok);
  console.log(allOk ? "XPLAT-SMOKE PASS" : "XPLAT-SMOKE FAIL");
  return allOk;
}

// ---------------------------------------------------------------------------
// YRM1 frame parsing: primary path is packages/protocol/src/frame.ts;
// a byte-identical manual 32-byte big-endian header parse is the fallback
// for Node builds where importing .ts from .mjs is unavailable.
// ---------------------------------------------------------------------------
let decodeMediaFrameFn = null;
try {
  const mod = await import("../packages/protocol/src/frame.ts");
  if (typeof mod.decodeMediaFrame === "function") {
    decodeMediaFrameFn = mod.decodeMediaFrame;
    metrics.frameParser = "protocol/frame.ts";
  }
} catch (e) {
  metrics.frameParser = `manual-header-fallback (${e instanceof Error ? e.message : String(e)})`;
}

function parseFrame(buf) {
  if (decodeMediaFrameFn) {
    try {
      const d = decodeMediaFrameFn(buf);
      if (d) {
        return {
          version: d.version, type: d.type, flags: d.flags, seq: d.seq,
          timestampMs: d.timestampMs, width: d.width, height: d.height,
          payloadLen: d.payloadLen ?? d.payload?.length ?? buf.length - 32,
        };
      }
    } catch { /* fall through to manual parse */ }
  }
  if (!buf || buf.length < 32) return null;
  if (!(buf[0] === 0x59 && buf[1] === 0x52 && buf[2] === 0x4d && buf[3] === 0x31)) return null; // "YRM1"
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    version: dv.getUint8(4),
    type: dv.getUint8(5),
    flags: dv.getUint16(6, false),
    seq: dv.getUint32(8, false),
    timestampMs: dv.getUint32(12, false),
    width: dv.getUint32(20, false),
    height: dv.getUint32(24, false),
    payloadLen: dv.getUint32(28, false),
  };
}

// ---------------------------------------------------------------------------
// Child process management (portable tree kill)
// ---------------------------------------------------------------------------
const children = [];

function spawnChild(role, args, env) {
  const proc = spawn(process.execPath, args, {
    cwd: ROOT,
    detached: process.platform !== "win32", // POSIX: own process group for -pid kills
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const rec = { role, proc, pid: proc.pid ?? null, log: "", exit: null };
  const onData = (d) => {
    rec.log += d.toString();
    if (rec.log.length > 1_000_000) rec.log = rec.log.slice(-800_000);
  };
  proc.stdout?.on("data", onData);
  proc.stderr?.on("data", onData);
  proc.on("exit", (code, signal) => { rec.exit = { code, signal }; });
  proc.on("error", (err) => { rec.log += `\n[${role} spawn error] ${err.message}\n`; });
  children.push(rec);
  return rec;
}

async function waitExit(rec, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (rec.exit || rec.proc.exitCode !== null || rec.proc.signalCode !== null) return true;
    await sleep(40);
  }
  return !!(rec.exit || rec.proc.exitCode !== null || rec.proc.signalCode !== null);
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM"; // EPERM: exists but owned by someone else
  }
}

async function killTree(rec) {
  if (!rec) return true;
  if (rec.exit || rec.proc.exitCode !== null) return true;
  const pid = rec.pid;
  try {
    if (process.platform === "win32") {
      // Graceful tree terminate first, then force (/T /F) if it lingers.
      if (pid) spawnSync("taskkill", ["/PID", String(pid), "/T"], { stdio: "ignore", timeout: 8000 });
      else rec.proc.kill("SIGTERM");
      if (await waitExit(rec, 2500)) return true;
      if (pid) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 8000 });
      else rec.proc.kill("SIGKILL");
    } else {
      const signalGroup = (sig) => {
        try { if (pid) process.kill(-pid, sig); else rec.proc.kill(sig); }
        catch { try { rec.proc.kill(sig); } catch { /* already gone */ } }
      };
      signalGroup("SIGTERM");
      if (await waitExit(rec, 2500)) return true;
      signalGroup("SIGKILL");
    }
  } catch { /* best effort; verified by caller */ }
  return waitExit(rec, 3000);
}

async function killAllChildren() {
  // Agent first so the server does not linger on a dead agent socket.
  const ordered = [...children].sort((a, b) => (a.role === "agent" ? -1 : 1));
  for (const rec of ordered) await killTree(rec);
}

function portAccepting(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.setTimeout(600, () => done(false));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
async function api(base, path, opts = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 5000);
  try {
    const res = await fetch(`${base}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: ctl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(predicate, timeoutMs, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = predicate();
      if (last) return last;
    } catch { /* keep polling */ }
    await sleep(intervalMs);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Headless controller over Node's global WebSocket (ws package fallback).
// ---------------------------------------------------------------------------
class Controller {
  constructor() {
    this.ws = null;
    this.msgs = [];
    this.waiters = [];
    this.videoFrames = [];
    this.binaryTotal = 0;
    this.malformedBinary = 0;
    this.impl = "global";
  }

  async connect(url) {
    let WSImpl = globalThis.WebSocket;
    this.impl = WSImpl ? "global" : "ws-package";
    if (!WSImpl) {
      const mod = await import("ws");
      WSImpl = mod.WebSocket ?? mod.default;
    }
    if (!WSImpl) throw new Error("no WebSocket implementation available (need Node >= 22 global WebSocket)");
    const ws = new WSImpl(url);
    this.ws = ws;
    const isGlobal = this.impl === "global";
    if (isGlobal && "binaryType" in ws) {
      try { ws.binaryType = "arraybuffer"; } catch { /* older global WS */ }
    }
    const handleData = (data, isBinaryHint) => {
      const isBinary =
        isBinaryHint === true ||
        data instanceof ArrayBuffer ||
        (typeof Blob !== "undefined" && data instanceof Blob) ||
        ArrayBuffer.isView(data);
      if (isBinary) {
        this.binaryTotal++;
        const toBuf = async () => {
          if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
          if (typeof Blob !== "undefined" && data instanceof Blob) return Buffer.from(await data.arrayBuffer());
          return Buffer.from(data); // Buffer / Uint8Array from the ws package
        };
        toBuf().then((buf) => this.onBinary(buf)).catch(() => { this.malformedBinary++; });
        return;
      }
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }
      this.onJson(msg);
    };
    await new Promise((resolve, reject) => {
      let settled = false;
      const onOpen = () => { if (!settled) { settled = true; resolve(); } };
      const onErr = (e) => { if (!settled) { settled = true; reject(e instanceof Error ? e : new Error(String(e))); } };
      if (isGlobal) {
        ws.addEventListener("open", onOpen);
        ws.addEventListener("error", onErr);
        ws.addEventListener("message", (ev) => handleData(ev.data, undefined));
      } else {
        ws.on("open", onOpen);
        ws.on("error", onErr);
        ws.on("message", (data, isBinary) => handleData(data, isBinary));
      }
    });
  }

  onBinary(buf) {
    const frame = parseFrame(buf);
    if (!frame) { this.malformedBinary++; return; }
    if (VIDEO_FRAME_TYPES.has(frame.type)) {
      if (this.videoFrames.length < 20000) this.videoFrames.push({ at: Date.now(), ...frame });
    }
  }

  onJson(msg) {
    for (let i = 0; i < this.waiters.length; i++) {
      let hit = false;
      try { hit = this.waiters[i].pred(msg); } catch { hit = false; }
      if (hit) {
        const w = this.waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(msg);
        return;
      }
    }
    this.msgs.push(msg);
    if (this.msgs.length > 4000) this.msgs.splice(0, 1000);
  }

  send(obj) {
    if (!this.ws) throw new Error("controller socket not open");
    this.ws.send(JSON.stringify(obj));
  }

  waitMsg(pred, timeoutMs = 10000, label = "ws message") {
    const idx = this.msgs.findIndex((m) => { try { return pred(m); } catch { return false; } });
    if (idx >= 0) return Promise.resolve(this.msgs.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pos = this.waiters.findIndex((w) => w.timer === timer);
        if (pos >= 0) this.waiters.splice(pos, 1);
        reject(new Error(`timeout waiting for ${label}; buffered=[${this.msgs.map((m) => m.type).join(",")}]`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, timer });
    });
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }
}

// ---------------------------------------------------------------------------
// Frame-source inference from the agent log + platform + built addons.
// The agent's createCapture() logs "[capture] native <kind> capture
// unavailable (...); falling back" whenever the native addon path fails,
// so the absence of that warning (with the addon built) means native won.
// ---------------------------------------------------------------------------
function inferFrameSource(agentLog, agentDisplay) {
  const addon = (name) => existsSync(join(NATIVE_BUILD_DIR, name));
  const failed = (needle) => agentLog.includes(`[capture] ${needle} capture unavailable`);
  if (process.platform === "win32") {
    if (failed("native Win32")) return { source: "synthetic", detail: "native Win32 capture unavailable in agent log; fell back to synthetic" };
    return addon("yoyo_win32.node")
      ? { source: "native-win32", detail: "no native-Win32 fallback warning; yoyo_win32.node built" }
      : { source: "synthetic", detail: "yoyo_win32.node not built; agent fell back to synthetic" };
  }
  if (process.platform === "darwin") {
    if (failed("native macOS")) return { source: "synthetic", detail: "native macOS capture unavailable in agent log; fell back to synthetic" };
    return addon("yoyo_macos.node")
      ? { source: "native-macos", detail: "no native-macOS fallback warning; yoyo_macos.node built" }
      : { source: "synthetic", detail: "yoyo_macos.node not built; agent fell back to synthetic" };
  }
  if (process.platform === "linux") {
    if (failed("native X11 (ffmpeg)")) return { source: "synthetic", detail: "native X11 and ffmpeg-x11grab both unavailable in agent log; synthetic" };
    if (failed("native X11")) return { source: "native-x11", detail: "yoyo_x11_hid addon unavailable/failed; ffmpeg x11grab fallback is carrying frames" };
    if (agentDisplay && addon("yoyo_x11_hid.node")) return { source: "native-x11", detail: "DISPLAY set, no fallback warning, yoyo_x11_hid.node built" };
    return { source: "synthetic", detail: "no DISPLAY (or addon not built); agent selected synthetic capture" };
  }
  return { source: "synthetic", detail: `unsupported platform ${process.platform}; synthetic` };
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------
const tmpRoot = mkdtempSync(join(tmpdir(), "yoyo-v13-xplat-"));
const dataDir = join(tmpRoot, "data");
const sandboxDir = join(tmpRoot, "files");
mkdirSync(dataDir, { recursive: true });
mkdirSync(sandboxDir, { recursive: true });

let serverRec = null;
let agentRec = null;
let port = 0;
let base = "";
let controller = null;
let fatal = null;

async function spawnServerWithHealth() {
  let lastHealth = null;
  for (let attempt = 1; attempt <= 3 && !lastHealth; attempt++) {
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    metrics.port = port;
    metrics.serverAttempts = attempt;
    serverRec = spawnChild("server", [SERVER_ENTRY], {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      YOYO_DATA_DIR: dataDir,
      YOYO_STUN_PORT: "0",
      YOYO_STUN_BIND: "127.0.0.1",
      YOYO_STUN_HOST: "127.0.0.1",
      YOYO_TURN_PORT: "0",
      YOYO_TURN_BIND: "127.0.0.1",
      YOYO_TURN_HOST: "127.0.0.1",
      YOYO_TURN_SECRET: randomBytes(24).toString("hex"),
    });
    // Async poll (fetch) until healthy or the child dies.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !lastHealth) {
      if (serverRec.exit) break;
      try {
        const r = await api(base, "/api/health", { timeoutMs: 2000 });
        if (r.status === 200 && r.json?.ok === true) lastHealth = r.json;
      } catch { /* not up yet */ }
      if (!lastHealth) await sleep(150);
    }
    if (!lastHealth) await killTree(serverRec);
  }
  if (!lastHealth) {
    throw new Error(`server never became healthy\n--- server log tail ---\n${(serverRec?.log ?? "").slice(-3000)}`);
  }
  // Best-effort: give the ephemeral UDP STUN/TURN binds a moment to report a
  // real port in /api/health (reported in metrics, not gated on).
  const portDeadline = Date.now() + 3000;
  while (Date.now() < portDeadline && !(lastHealth.stunPort > 0 && lastHealth.turnPort > 0)) {
    try {
      const r = await api(base, "/api/health", { timeoutMs: 2000 });
      if (r.json?.ok === true) lastHealth = r.json;
    } catch { /* keep last good */ }
    if (!(lastHealth.stunPort > 0 && lastHealth.turnPort > 0)) await sleep(150);
  }
  return lastHealth;
}

async function main() {
  console.log(`== YoYoRemote v13 xplat smoke (platform=${process.platform} arch=${process.arch} node=${process.version} frameWindowMs=${FRAME_MS}) ==`);

  if (Number(process.versions.node.split(".")[0]) < 22) {
    record("health.flags", false, `Node >= 22 required, got ${process.version}`);
    throw new Error("Node >= 22 required");
  }

  // (e) health flags — checked first; the server must be up for everything else.
  let health = null;
  try {
    health = await spawnServerWithHealth();
  } catch (e) {
    record("health.flags", false, String(e instanceof Error ? e.message : e).split("\n")[0]);
    throw e;
  }
  metrics.health = {
    v10: health.v10 === true, v11: health.v11 === true, v12: health.v12 === true,
    stunPort: health.stunPort ?? null, turnPort: health.turnPort ?? null,
  };
  record(
    "health.flags",
    health.ok === true && health.v10 === true && health.v11 === true && health.v12 === true,
    `ok=${health.ok} v10=${health.v10} v11=${health.v11} v12=${health.v12} stunPort=${health.stunPort} turnPort=${health.turnPort}`,
  );

  // register + login
  const username = `xplat${Date.now().toString(36)}`;
  const password = randomBytes(16).toString("hex");
  let token = "";
  try {
    const reg = await api(base, "/api/register", { method: "POST", body: { username, password } });
    metrics.registerStatus = reg.status;
    const login = await api(base, "/api/login", { method: "POST", body: { username, password } });
    metrics.loginStatus = login.status;
    token = login.json?.token ?? "";
    record("auth.register_login", reg.json?.ok === true && Boolean(token), `register=${reg.status} login=${login.status} token=${token ? "issued" : "missing"}`);
    if (!token) throw new Error(`login failed: ${login.text.slice(0, 200)}`);
  } catch (e) {
    if (!checks.some((c) => c.name === "auth.register_login")) record("auth.register_login", false, String(e instanceof Error ? e.message : e));
    throw e;
  }

  // spawn the real agent: --capture auto --input auto (native addon when
  // built, synthetic fallback otherwise — the source is reported below).
  const agentEnv = { ...process.env, YOYO_V9_HW_PROBE_FAST: "1" };
  delete agentEnv.YOYO_CAPTURE;
  delete agentEnv.YOYO_INPUT;
  delete agentEnv.YOYO_INPUT_MODE;
  const agentDisplay = agentEnv.DISPLAY || "";
  agentRec = spawnChild("agent", [
    AGENT_ENTRY,
    "--server", `ws://127.0.0.1:${port}`,
    "--user", username,
    "--pass", password,
    "--name", "v13-xplat-host",
    "--capture", "auto",
    "--input", "auto",
    "--file-root", sandboxDir,
  ], agentEnv);
  metrics.agentPid = agentRec.pid;
  metrics.agentDisplay = process.platform === "linux" ? (agentDisplay || "") : "(n/a)";
  metrics.wsImpl = null; // filled by controller connect below

  // wait for the agent device to come online
  let deviceId = "";
  const deviceDeadline = Date.now() + 30000;
  while (Date.now() < deviceDeadline && !deviceId) {
    if (agentRec.exit) break;
    try {
      const r = await api(base, "/api/devices", { token });
      const online = (r.json?.devices ?? []).find((d) => d.online && d.name === "v13-xplat-host") ?? (r.json?.devices ?? []).find((d) => d.online);
      if (online) deviceId = online.id;
    } catch { /* keep polling */ }
    if (!deviceId) await sleep(250);
  }
  metrics.deviceId = deviceId || null;
  record("device.online", Boolean(deviceId), deviceId ? `deviceId=${deviceId}` : `agent never came online; agent exit=${JSON.stringify(agentRec.exit)}`);
  if (!deviceId) throw new Error(`agent never came online\n--- agent log tail ---\n${agentRec.log.slice(-3000)}`);

  // Explicitly allow remote control (policy PATCH is best-effort; default allows).
  try {
    const p = await api(base, `/api/devices/${deviceId}/policy`, {
      method: "PATCH", token, body: { allowRemoteControl: true, allowTakeover: true },
    });
    metrics.policyPatchStatus = p.status;
  } catch { metrics.policyPatchStatus = null; }

  // headless controller: login over WS, join the room
  controller = new Controller();
  let roomId = "";
  try {
    await controller.connect(`ws://127.0.0.1:${port}/ws/controller`);
    metrics.wsImpl = controller.impl;
    controller.send({ v: 1, type: "login", token });
    await controller.waitMsg((m) => m.type === "auth.ok", 10000, "auth.ok");
    controller.videoFrames.length = 0;
    controller.malformedBinary = 0;
    controller.send({ v: 1, type: "room.join", deviceId, quality: "hd" });
    const joined = await controller.waitMsg((m) => m.type === "room.joined", 15000, "room.joined");
    roomId = joined.room?.roomId ?? joined.roomId ?? "";
    metrics.roomId = roomId || null;
    record("room.join", Boolean(roomId), roomId ? `roomId=${roomId}` : `room.joined without roomId: ${JSON.stringify(joined).slice(0, 200)}`);
    if (!roomId) throw new Error("room join failed; cannot continue room flows");
  } catch (e) {
    if (!checks.some((c) => c.name === "room.join")) record("room.join", false, String(e instanceof Error ? e.message : e));
    throw e;
  }

  // (a) video frames over the measurement window
  try {
    controller.videoFrames.length = 0;
    controller.malformedBinary = 0;
    const t0 = Date.now();
    await sleep(FRAME_MS);
    const elapsedMs = Date.now() - t0;
    const frames = controller.videoFrames.filter((f) => f.at >= t0);
    const first = frames[0];
    const codecs = [...new Set(frames.map((f) => CODEC_BY_TYPE[f.type] ?? `type${f.type}`))];
    const fps = frames.length / (elapsedMs / 1000);
    const source = inferFrameSource(agentRec.log, agentDisplay);
    const sizesConsistent = frames.every((f) => f.width === first?.width && f.height === first?.height);
    metrics.video = {
      frames: frames.length,
      fps: Math.round(fps * 100) / 100,
      windowMs: elapsedMs,
      codecs,
      width: first?.width ?? null,
      height: first?.height ?? null,
      sizesConsistent,
      keyframes: frames.filter((f) => (f.flags & 1) === 1).length,
      malformedBinary: controller.malformedBinary,
      frameSource: source.source,
      frameSourceDetail: source.detail,
    };
    const ok =
      frames.length >= 10 &&
      first && first.width > 0 && first.height > 0 &&
      frames.every((f) => f.payloadLen > 0) &&
      controller.malformedBinary === 0 &&
      fps >= 2;
    record(
      "video.frames",
      ok,
      `codec=${codecs.join(",") || "none"} size=${first ? `${first.width}x${first.height}` : "?"}` +
      ` frames=${frames.length} fps=${fps.toFixed(2)} windowSec=${(elapsedMs / 1000).toFixed(1)} source=${source.source} (${source.detail})`,
    );
  } catch (e) {
    record("video.frames", false, String(e instanceof Error ? e.message : e));
  }

  // (b) input mouse.move -> input.ack applied
  try {
    const seq = 987001;
    controller.send({ v: 1, type: "input", roomId, seq, event: { kind: "mouse.move", x: 320, y: 240 } });
    const ack = await controller.waitMsg((m) => m.type === "input.ack" && m.seq === seq && m.roomId === roomId, 10000, "input.ack");
    metrics.input = { seq, applied: ack.applied === true, rttMs: ack.rttMs ?? null };
    record("input.mouse_move", ack.applied === true, `seq=${seq} applied=${ack.applied}${ack.rttMs !== undefined ? ` rttMs=${ack.rttMs}` : ""}`);
  } catch (e) {
    metrics.input = { error: String(e instanceof Error ? e.message : e) };
    record("input.mouse_move", false, String(e instanceof Error ? e.message : e));
  }

  // (c1) v11 media.color.config -> agent negotiates (visible in agent log)
  try {
    const offset = agentRec.log.length;
    controller.send({
      v: 1, type: "media.color.config", roomId,
      chromaSampling: "420", bitDepthMinus8: 0, hdr: false,
      colorEncoding: "bt709", fullRange: true, pixelFormat: "NV12", codec: "h264",
    });
    const line = await waitFor(() => {
      const seg = agentRec.log.slice(offset);
      if (seg.includes("[v11-color] negotiate rejected")) return "REJECTED";
      const m = seg.match(/\[v11-color\] .*pix=/);
      return m ? m[0] : null;
    }, 10000, 100);
    metrics.v11ColorLog = line;
    record("v11.media.color.config", Boolean(line) && line !== "REJECTED", line ? String(line) : "no [v11-color] negotiation line in agent log within 10s");
  } catch (e) {
    record("v11.media.color.config", false, String(e instanceof Error ? e.message : e));
  }

  // (c2) v11 privacy curtain set -> state reply (normal, then restore off)
  try {
    controller.send({ v: 1, type: "privacy.curtain.set", roomId, mode: "normal" });
    const on = await controller.waitMsg(
      (m) => m.type === "privacy.curtain.state" && m.mode === "normal",
      10000, "privacy.curtain.state(normal)",
    );
    controller.send({ v: 1, type: "privacy.curtain.set", roomId, mode: "off" });
    const off = await controller.waitMsg(
      (m) => m.type === "privacy.curtain.state" && m.mode === "off",
      10000, "privacy.curtain.state(off)",
    );
    metrics.privacy = { normal: { mode: on.mode, active: on.active ?? null }, off: { mode: off.mode, active: off.active ?? null } };
    record(
      "v11.privacy.curtain",
      on.mode === "normal" && on.active === true && off.mode === "off",
      `normal(active=${on.active}) -> off(active=${off.active})`,
    );
  } catch (e) {
    metrics.privacy = { error: String(e instanceof Error ? e.message : e) };
    record("v11.privacy.curtain", false, String(e instanceof Error ? e.message : e));
  }

  // (c3) v11 session.window.list -> session.window.list.res
  try {
    const requestId = `xplat-${Date.now().toString(36)}`;
    controller.send({ v: 1, type: "session.window.list", roomId, requestId });
    const res = await controller.waitMsg(
      (m) => m.type === "session.window.list.res" && m.requestId === requestId,
      10000, "session.window.list.res",
    );
    const windows = Array.isArray(res.windows) ? res.windows : null;
    metrics.windowList = { requestId, count: windows?.length ?? null, ids: (windows ?? []).slice(0, 5).map((w) => String(w?.id ?? "")) };
    record("v11.session.window.list", Boolean(windows) && windows.length >= 1, `requestId=${requestId} windows=${windows?.length ?? "none"}`);
  } catch (e) {
    metrics.windowList = { error: String(e instanceof Error ? e.message : e) };
    record("v11.session.window.list", false, String(e instanceof Error ? e.message : e));
  }

  // (d) WoL validation: bad MAC rejected, good MAC queued
  try {
    const bad = await api(base, `/api/v1/devices/${deviceId}/wol`, { method: "POST", token, body: { mac: "not-a-mac" } });
    const good = await api(base, `/api/v1/devices/${deviceId}/wol`, { method: "POST", token, body: { mac: "00:11:22:33:44:55" } });
    metrics.wol = { invalidStatus: bad.status, validStatus: good.status, queued: good.json?.queued ?? null };
    record(
      "wol.validation",
      bad.status === 400 && good.status === 200 && good.json?.queued === true,
      `invalidMac=${bad.status} (expect 400) validMac=${good.status} queued=${good.json?.queued} (expect 200/true)`,
    );
  } catch (e) {
    record("wol.validation", false, String(e instanceof Error ? e.message : e));
  }
}

// ---------------------------------------------------------------------------
// Shutdown (f): close the controller, kill both child trees, prove no
// orphans (children exited, pids dead, listen port refusing connections).
// ---------------------------------------------------------------------------
async function shutdownAndVerify() {
  try { controller?.close(); } catch { /* ignore */ }
  await killAllChildren();
  const agentExited = !agentRec || !!agentRec.exit || agentRec.proc.exitCode !== null;
  const serverExited = !serverRec || !!serverRec.exit || serverRec.proc.exitCode !== null;
  const agentPidAlive = agentRec ? pidAlive(agentRec.pid) : false;
  const serverPidAlive = serverRec ? pidAlive(serverRec.pid) : false;
  const stillListening = port ? await portAccepting(port) : false;
  metrics.shutdown = {
    agentExited, serverExited, agentPidAlive, serverPidAlive,
    portStillListening: stillListening,
    agentExit: agentRec?.exit ?? null,
    serverExit: serverRec?.exit ?? null,
  };
  const ok = agentExited && serverExited && !agentPidAlive && !serverPidAlive && !stillListening;
  record(
    "shutdown.clean",
    ok,
    `agentExited=${agentExited} serverExited=${serverExited} agentPidAlive=${agentPidAlive} serverPidAlive=${serverPidAlive} port=${port} stillListening=${stillListening}`,
  );
  return ok;
}

function cleanupTmp() {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
}

let watchdog = setTimeout(() => {
  if (finished) return;
  console.error(`XPLAT-SMOKE WATCHDOG: exceeding ${DEADLINE_MS}ms deadline; killing children`);
  markMissingAsFail("watchdog timeout");
  void killAllChildren().then(() => {
    cleanupTmp();
    printMetricsAndVerdict();
    process.exit(1);
  });
}, DEADLINE_MS);

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    void killAllChildren().then(() => {
      cleanupTmp();
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  });
}

try {
  await main();
} catch (e) {
  fatal = e;
  console.error(`XPLAT-SMOKE FATAL: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  await shutdownAndVerify().catch((e) => {
    record("shutdown.clean", false, `shutdown error: ${e instanceof Error ? e.message : String(e)}`);
  });
  clearTimeout(watchdog);
  markMissingAsFail(fatal ? String(fatal instanceof Error ? fatal.message : fatal).split("\n")[0] : "not reached");
  if (checks.some((c) => !c.ok)) {
    if (agentRec) console.log(`--- agent log tail ---\n${agentRec.log.slice(-3000)}`);
    if (serverRec) console.log(`--- server log tail ---\n${serverRec.log.slice(-2000)}`);
  }
  cleanupTmp();
  finished = true;
  const ok = printMetricsAndVerdict();
  process.exit(ok ? 0 : 1);
}
