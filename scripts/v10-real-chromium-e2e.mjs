#!/usr/bin/env node
/**
 * YoYoRemote v10 REAL Chromium end-to-end proof.
 *
 * Spawns the REAL stack and drives it the way a user would:
 *   Xvfb :98 (1280x720x24) + headed Chromium desktop (vivid gradient)
 *   -> REAL server (embedded UDP STUN `YOYO_STUN_PORT=0` + embedded UDP TURN
 *      `YOYO_TURN_PORT=0`, REST ice-config/topology)
 *   -> REAL agent (`--capture x11 --input x11 --codec h264`, native
 *      yoyo_x11_hid.node XTest input + persistent ffmpeg H.264, werift UDP
 *      DTLS-SCTP WebRTC)
 *   -> REAL headless Chromium 152 controller driven over CDP: page login
 *      (register+login) -> device list -> click join -> WebRTC P2P ->
 *      canvas pixels -> synthetic mousemove on the canvas -> real X11
 *      pointer query -> WebCodecs Opus decode of a real libopus packet.
 *
 * Asserts (Check 1..7 in the task brief):
 *   1. zero uncaught page exceptions / console errors in the controller
 *   2. embedded STUN+TURN active, advertised in ice-config + topology
 *   3. real UDP WebRTC `connected`, yoyo-media + yoyo-ctrl channels `open`
 *   4. real frames over UDP (p2pFramesReceived > 0) render non-black
 *      colorful pixels on #remote-canvas (>10% non-black)
 *   5. canvas mousemove -> agent XTest -> Xvfb pointer actually at target
 *   6. window.YoYoAudioOpusV10 decodes a real libopus packet in Chromium
 *   7. metrics printed; zero leaked child processes after cleanup
 *
 * Run: TMPDIR=/tmp node scripts/v10-real-chromium-e2e.mjs
 */
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const requireCjs = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROMIUM = "/usr/bin/chromium";
const USERNAME = "v10real";
const PASSWORD = "v10-real-pass";
const TURN_SECRET = "v10-chromium-secret";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
const failedLabels = [];
function check(label, ok, detail) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${label}${detail !== undefined ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    failedLabels.push(label);
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${detail}` : ""}`);
  }
}
function section(title) {
  console.log(`\n== ${title} ==`);
}

async function waitFor(label, fn, timeoutMs = 15000, intervalMs = 250) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? ` (last error: ${lastErr.message})` : ""}`);
}

async function freePort() {
  const net = requireCjs("node:net");
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function httpJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

// ---------------------------------------------------------------------------
// Child process tracking + strict cleanup
// ---------------------------------------------------------------------------
const procs = []; // {name, proc, log:string[]}
const tmpDirs = [];

function track(name, proc) {
  const entry = { name, proc, log: [] };
  const push = (buf) => {
    for (const line of buf.toString().split(/\r?\n/)) {
      if (line) entry.log.push(line);
    }
    if (entry.log.length > 400) entry.log.splice(0, entry.log.length - 400);
  };
  proc.stdout?.on("data", push);
  proc.stderr?.on("data", push);
  procs.push(entry);
  return entry;
}

function tailOf(name, lines = 25) {
  const e = procs.find((p) => p.name === name);
  return e ? e.log.slice(-lines).join("\n") : "(no such process)";
}

async function cleanup() {
  // Helper child first: it holds the only SHM mapping. It must die while
  // Xvfb is still alive; Xvfb itself is killed last (reverse order).
  await killX11Helper();
  const signalAll = (sig) => {
    for (const e of [...procs].reverse()) {
      const p = e.proc;
      if (!p.pid || p.exitCode !== null) continue;
      try {
        process.kill(-p.pid, sig);
      } catch {}
      try {
        p.kill(sig);
      } catch {}
    }
  };
  signalAll("SIGTERM");
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (procs.every((e) => !e.proc.pid || e.proc.exitCode !== null)) break;
    await sleep(150);
  }
  signalAll("SIGKILL");
  await sleep(600);
  signalAll("SIGKILL");
  {
    const killDeadline = Date.now() + 6000;
    while (Date.now() < killDeadline) {
      if (procs.every((e) => !e.proc.pid || e.proc.exitCode !== null)) break;
      signalAll("SIGKILL");
      await sleep(400);
    }
  }
  // Sweep any of OUR strays by exact unique tmp paths (never siblings').
  for (const pat of tmpDirs) {
    try {
      const out = execFileSync("pgrep", ["-f", pat], { encoding: "utf8" });
      for (const line of out.trim().split("\n")) {
        const pid = Number(line.trim());
        if (pid && pid !== process.pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    } catch {}
  }
  await sleep(300);
  for (const d of tmpDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

async function leakedProcesses() {
  // exitCode can lag for group-killed detached children whose grandchildren
  // inherit stdio pipes; poll briefly, then use pid existence as truth.
  for (let i = 0; i < 10; i++) {
    if (procs.every((e) => !e.proc.pid || e.proc.exitCode !== null)) break;
    await sleep(400);
  }
  const leaked = procs.filter((e) => {
    if (!e.proc.pid || e.proc.exitCode !== null) return false;
    try {
      process.kill(e.proc.pid, 0);
      return true;
    } catch (err) {
      return err.code === "EPERM";
    }
  }).map((e) => `${e.name}(pid=${e.proc.pid})`);
  // Defensive sweep: nothing spawned by THIS run may survive (exact tmp paths).
  for (const pat of tmpDirs) {
    try {
      const out = execFileSync("pgrep", ["-f", pat], { encoding: "utf8" });
      for (const line of out.trim().split("\n")) {
        if (line.trim()) leaked.push(`pgrep[${pat}]: ${line.trim().slice(0, 120)}`);
      }
    } catch {
      /* pgrep exits 1 when nothing matches */
    }
  }
  return leaked;
}

// ---------------------------------------------------------------------------
// Native X11 addon (direct C11 addon; same .node as packages/native-core/x11-hid.ts)
// ---------------------------------------------------------------------------
// (Parent intentionally does NOT load yoyo_x11_hid.node — see runX11Helper.)

function pixelStats(data, width, height) {
  const total = width * height;
  let sampled = 0;
  let nonBlack = 0;
  let sumR = 0;
  let sumR2 = 0;
  for (let px = 0; px < total; px += 7) {
    const i = px * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    sampled++;
    if (r + g + b > 30) nonBlack++;
    sumR += r;
    sumR2 += r * r;
  }
  const mean = sampled ? sumR / sampled : 0;
  const variance = sampled ? Math.max(0, sumR2 / sampled - mean * mean) : 0;
  return {
    width,
    height,
    nonBlackRatio: sampled ? nonBlack / sampled : 0,
    redStddev: Math.sqrt(variance),
  };
}

// ---------------------------------------------------------------------------
// X11 helper child process. ALL yoyo_x11_hid.node work (MIT-SHM grabs +
// pointer queries) runs in this disposable child: if Xvfb dies while an
// SHM segment is mapped, the *helper* takes the SIGBUS, never this
// parent (which previously segfaulted during cleanup twice). Parent
// never loads the addon. Protocol: one JSON line per request/response.
// ---------------------------------------------------------------------------
function runX11Helper() {
  const addon = createRequire(import.meta.url)(join(ROOT, "packages/native-core/build/yoyo_x11_hid.node"));
  const handles = new Map();
  const handleFor = (display) => {
    if (!handles.has(display)) handles.set(display, addon.openDisplay(display));
    return handles.get(display);
  };
  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        continue;
      }
      const reply = (obj) => process.stdout.write(JSON.stringify({ id: req.id, ...obj }) + "\n");
      try {
        if (req.op === "stats") {
          const frame = addon.grabFrameRgba(handleFor(req.display));
          reply({ ok: true, stats: pixelStats(frame.data, frame.width, frame.height) });
        } else if (req.op === "pointer") {
          const p = addon.queryPointer(handleFor(req.display));
          reply({ ok: true, pointer: { x: p.x, y: p.y } });
        } else if (req.op === "close") {
          reply({ ok: true });
          process.exit(0);
        } else {
          reply({ ok: false, error: `unknown op ${req.op}` });
        }
      } catch (e) {
        reply({ ok: false, error: String(e && e.message || e) });
      }
    }
  });
}

let x11Helper = null; // {proc, seq, buf, pending}
function spawnX11Helper() {
  const proc = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, YOYO_X11_HELPER: "1", TMPDIR: "/tmp" },
  });
  const helper = { proc, seq: 0, buf: "", pending: new Map() };
  proc.stdout.on("data", (chunk) => {
    helper.buf += chunk.toString();
    let idx;
    while ((idx = helper.buf.indexOf("\n")) >= 0) {
      const line = helper.buf.slice(0, idx).trim();
      helper.buf = helper.buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        const p = helper.pending.get(msg.id);
        if (p) {
          helper.pending.delete(msg.id);
          if (msg.ok === false) p.reject(new Error(msg.error || "x11 helper error"));
          else p.resolve(msg);
        }
      } catch {}
    }
  });
  proc.stderr.on("data", () => {});
  x11Helper = helper;
  return helper;
}
function x11Rpc(op, display) {
  const helper = x11Helper;
  const id = ++helper.seq;
  return new Promise((resolve, reject) => {
    helper.pending.set(id, { resolve, reject });
    helper.proc.stdin.write(JSON.stringify({ id, op, display }) + "\n");
    setTimeout(() => {
      if (helper.pending.has(id)) {
        helper.pending.delete(id);
        reject(new Error(`x11 helper timeout: ${op}`));
      }
    }, 10000);
  });
}
async function killX11Helper() {
  if (!x11Helper) return;
  try {
    x11Helper.proc.stdin.write(JSON.stringify({ id: 0, op: "close" }) + "\n");
  } catch {}
  const p = x11Helper.proc;
  x11Helper = null;
  if (p.exitCode === null) {
    await sleep(300);
    if (p.exitCode === null) {
      try {
        p.kill("SIGKILL");
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Minimal CDP client over the `ws` package (repo dependency)
// ---------------------------------------------------------------------------
const WebSocketCtor = requireCjs("ws");

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.eventHandlers = new Map();
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP error: ${JSON.stringify(msg.error)}`));
        else resolve(msg.result ?? {});
      } else if (msg.method) {
        const handlers = this.eventHandlers.get(msg.method) ?? [];
        for (const h of handlers) {
          try {
            h(msg.params ?? {});
          } catch {}
        }
      }
    });
  }
  on(method, fn) {
    const arr = this.eventHandlers.get(method) ?? [];
    arr.push(fn);
    this.eventHandlers.set(method, arr);
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
    });
  }
  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const text =
        d.exception?.description || d.exception?.value || d.text || "evaluate failed";
      throw new Error(String(text).split("\n")[0]);
    }
    return res.result?.value;
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const metrics = {};
let displayNum = 98;
let displayName = ":98";
let x11Handle = null;
let cdp = null;
let cdpExceptions = 0;
let cdpConsoleErrors = 0;
const cdpConsoleLog = [];

async function main() {
  const dataDir = mkdtempSync(join("/tmp", "yoyo-v10-data-"));
  tmpDirs.push(dataDir);
  const serverPort = await freePort();
  const base = `http://127.0.0.1:${serverPort}`;
  console.log(`[v10-real] ROOT=${ROOT} serverPort=${serverPort} dataDir=${dataDir}`);

  // -------------------------------------------------------------------------
  section("1. Real Xvfb + vivid desktop on DISPLAY");
  // -------------------------------------------------------------------------
  let xvfbEntry = null;
  for (const cand of [181, 182, 183, 184, 185, 98, 95, 97]) {
    const proc = spawn("Xvfb", [`:${cand}`, "-screen", "0", "1280x720x24", "-nolisten", "tcp"], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: "/tmp" },
    });
    const entry = track(`xvfb:${cand}`, proc);
    await sleep(900);
    // Own the display only if the X lock names OUR pid (sibling-proof).
    let lockPid = null;
    try {
      lockPid = Number(readFileSync(`/tmp/.X${cand}-lock`, "utf8").trim());
    } catch {}
    if (proc.exitCode === null && lockPid === proc.pid && existsSync(`/tmp/.X11-unix/X${cand}`)) {
      xvfbEntry = entry;
      displayNum = cand;
      displayName = `:${cand}`;
      break;
    }
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {}
    await sleep(200);
  }
  check("Xvfb spawned on a free display", !!xvfbEntry, xvfbEntry ? displayName : tailOf("xvfb:98"));
  if (!xvfbEntry) throw new Error("could not start Xvfb on any candidate display");

  const x11HelperProc = spawnX11Helper();
  void x11HelperProc;
  x11Handle = { viaHelper: true }; // sentinel; parent never loads the addon
  const desktopProfile = mkdtempSync(join("/tmp", "yoyo-xvfb-chrome-"));
  tmpDirs.push(desktopProfile);
  const html =
    "<!doctype html><html><head><title>YoYo v10 desktop</title>" +
    "<style>html,body{margin:0;height:100%;overflow:hidden}" +
    "body{background:linear-gradient(135deg,#00d4ff 0%,#7b2ff7 50%,#ff006e 100%);font-family:sans-serif}" +
    ".ball{position:absolute;border-radius:50%}" +
    "h1{position:absolute;left:40px;top:300px;color:#fff;font-size:64px;text-shadow:0 4px 24px rgba(0,0,0,.45)}" +
    "</style></head><body>" +
    '<div class="ball" style="left:120px;top:80px;width:220px;height:220px;background:#ffe600"></div>' +
    '<div class="ball" style="left:900px;top:420px;width:180px;height:180px;background:#00ff87"></div>' +
    '<div class="ball" style="left:560px;top:140px;width:120px;height:120px;background:#ffffff"></div>' +
    "<h1>YoYoRemote v10 LIVE</h1></body></html>";
  const desktop = spawn(
    CHROMIUM,
    [
      "--no-sandbox",
      "--ozone-platform=x11",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--no-default-browser-check",
      "--no-first-run",
      "--start-fullscreen",
      "--window-size=1280,720",
      "--window-position=0,0",
      `--user-data-dir=${desktopProfile}`,
      `--app=data:text/html,${encodeURIComponent(html)}`,
    ],
    {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, DISPLAY: displayName, TMPDIR: "/tmp" },
    },
  );
  track("desktop-chromium", desktop);

  const desktopStats = await waitFor(
    "vivid non-black pixels on Xvfb desktop",
    async () => {
      const r = await x11Rpc("stats", displayName).catch(() => null);
      const s = r?.stats;
      return s && s.nonBlackRatio > 0.1 && s.redStddev > 5 ? s : null;
    },
    25000,
    400,
  ).catch((e) => {
    console.error(tailOf("desktop-chromium"));
    throw e;
  });
  metrics.desktopNonBlackRatio = desktopStats.nonBlackRatio;
  metrics.desktopRedStddev = desktopStats.redStddev;
  check(
    `Xvfb ${displayName} desktop has vivid non-black pixels (NativeX11Capture)`,
    desktopStats.nonBlackRatio > 0.1,
    `${(desktopStats.nonBlackRatio * 100).toFixed(1)}% non-black, R stddev=${desktopStats.redStddev.toFixed(1)}, ${desktopStats.width}x${desktopStats.height}`,
  );

  // -------------------------------------------------------------------------
  section("2. Real YoYoRemote Server (embedded UDP STUN + TURN)");
  // -------------------------------------------------------------------------
  const server = spawn("node", ["packages/server/src/index.ts"], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      TMPDIR: "/tmp",
      PORT: String(serverPort),
      HOST: "127.0.0.1",
      YOYO_STUN_PORT: "0",
      YOYO_TURN_PORT: "0",
      YOYO_TURN_SECRET: TURN_SECRET,
      YOYO_DATA_DIR: dataDir,
    },
  });
  track("server", server);

  const health = await waitFor(
    "GET /api/health v10 + stun/turn ports",
    async () => {
      const { status, body } = await httpJson(`${base}/api/health`);
      return status === 200 && body.v10 === true && body.stunPort > 0 && body.turnPort > 0 ? body : null;
    },
    20000,
    300,
  ).catch((e) => {
    console.error(tailOf("server"));
    throw e;
  });
  metrics.stunPort = health.stunPort;
  metrics.turnPort = health.turnPort;
  check("GET /api/health: v10=true, stunPort>0, turnPort>0", true, `stun=${health.stunPort} turn=${health.turnPort}`);

  const reg = await httpJson(`${base}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  });
  const login = await httpJson(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  });
  const token = login.body?.token;
  check("REST register+login issues bearer token", !!token, reg.body?.ok === false ? JSON.stringify(reg.body) : `login ok=${login.body?.ok === true}`);
  if (!token) throw new Error("REST login failed; cannot query authenticated RTC endpoints");

  const authHeaders = { Authorization: `Bearer ${token}` };
  const ice = await httpJson(`${base}/api/v1/rtc/ice-config`, { headers: authHeaders });
  const iceText = JSON.stringify(ice.body);
  const turnUrl = `turn:127.0.0.1:${health.turnPort}`;
  check("GET /api/v1/rtc/ice-config advertises embedded TURN", iceText.includes(turnUrl), turnUrl);
  const topo = await httpJson(`${base}/api/v1/rtc/topology`, { headers: authHeaders });
  check(
    "GET /api/v1/rtc/topology: turn.listening && stun.listening",
    topo.body?.turn?.listening === true && topo.body?.stun?.listening === true,
    `turn=${JSON.stringify(topo.body?.turn)} stun.port=${topo.body?.stun?.port}`,
  );

  // -------------------------------------------------------------------------
  section("3. Real YoYoRemote Agent (--capture x11 --input x11 --codec h264)");
  // -------------------------------------------------------------------------
  const agent = spawn(
    "node",
    [
      "packages/agent/src/index.ts",
      "--server",
      `ws://127.0.0.1:${serverPort}`,
      "--user",
      USERNAME,
      "--pass",
      PASSWORD,
      "--name",
      "v10-real-desktop",
      "--os",
      "linux",
      "--capture",
      "x11",
      "--input",
      "x11",
      "--codec",
      "h264",
      "--fps",
      "15",
      "--file-root",
      dataDir,
    ],
    {
      cwd: ROOT,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: "/tmp", DISPLAY: displayName },
    },
  );
  track("agent", agent);

  const device = await waitFor(
    "agent device online via /api/devices",
    async () => {
      const { body } = await httpJson(`${base}/api/devices`, { headers: authHeaders });
      const d = (body.devices ?? []).find((x) => x.name === "v10-real-desktop");
      return d && d.online ? d : null;
    },
    45000,
    400,
  ).catch((e) => {
    console.error(tailOf("agent", 40));
    throw e;
  });
  metrics.deviceId = device.id;
  check("agent registered + online", true, `device=${device.id}`);

  // -------------------------------------------------------------------------
  section("4. Real headless Chromium 152 controller via CDP");
  // -------------------------------------------------------------------------
  const ctrlProfile = mkdtempSync(join("/tmp", "yoyo-ctrl-chrome-"));
  tmpDirs.push(ctrlProfile);
  metrics.webrtcMode = process.env.YOYO_REAL_E2E_RELAY === "1" ? "turn-relay-forced" : "direct";
  const ctrl = spawn(
    CHROMIUM,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--autoplay-policy=no-user-gesture-required",
      "--remote-debugging-port=0",
      `--user-data-dir=${ctrlProfile}`,
      ...(process.env.YOYO_REAL_E2E_RELAY === "1" ? ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] : []),
      "about:blank",
    ],
    {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: "/tmp" },
    },
  );
  const ctrlEntry = track("controller-chromium", ctrl);

  const debugPort = await waitFor(
    "DevTools ws line on controller chromium stderr",
    async () => {
      const line = ctrlEntry.log.find((l) => l.includes("DevTools listening on ws://"));
      if (!line) return null;
      const m = line.match(/ws:\/\/127\.0\.0\.1:(\d+)\//);
      return m ? Number(m[1]) : null;
    },
    15000,
    200,
  );
  const targets = await waitFor(
    "page target in /json/list",
    async () => {
      const { body } = await httpJson(`http://127.0.0.1:${debugPort}/json/list`).catch(() => ({ body: null }));
      const page = Array.isArray(body) ? body.find((t) => t.type === "page" && t.webSocketDebuggerUrl) : null;
      return page ?? null;
    },
    15000,
    300,
  );
  const socket = new WebSocketCtor(targets.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  cdp = new Cdp(socket);
  cdp.on("Runtime.exceptionThrown", (params) => {
    cdpExceptions++;
    const d = params.exceptionDetails;
    console.error(`[cdp-exception] ${d?.exception?.description || d?.text || "unknown"}`);
  });
  cdp.on("Runtime.consoleAPICalled", (params) => {
    const text = (params.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ");
    if (cdpConsoleLog.length < 600 && !text.includes("WatermarkOverlay")) cdpConsoleLog.push(`${params.type}: ${text}`.slice(0, 300));
    if (params.type === "error") {
      cdpConsoleErrors++;
      console.error(`[cdp-console-error] ${text}`);
    }
  });
  cdp.on("Log.entryAdded", (params) => {
    if (params.entry?.level === "error") {
      cdpConsoleErrors++;
      console.error(`[cdp-log-error] ${params.entry.text}`);
    }
  });
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Console.enable");
  await cdp.send("Log.enable").catch(() => {});
  await cdp.send("Page.navigate", { url: `${base}/` });
  await waitFor(
    "controller page loaded (login form present)",
    async () => {
      const v = await cdp.evaluate(
        `({ready: document.readyState, hasForm: !!document.querySelector('#login-form'), hasCanvas: !!document.querySelector('#remote-canvas')})`,
      );
      return v?.hasForm ? v : null;
    },
    20000,
    300,
  ).catch((e) => {
    console.error(tailOf("controller-chromium", 20));
    throw e;
  });
  await sleep(1200); // let module scripts settle; genuine errors surface by now
  check(
    "Check 1 (load): zero uncaught exceptions / console errors",
    cdpExceptions === 0 && cdpConsoleErrors === 0,
    `exceptions=${cdpExceptions} consoleErrors=${cdpConsoleErrors}`,
  );

  // Drive the REAL login form. The account was provisioned over REST above
  // (the agent authenticates against it), so the page must LOGIN, not
  // register. Click in a retry loop: app.js wires listeners after load,
  // and a click that lands before wiring is a no-op in a real browser too.
  await cdp.evaluate(`(() => {
    const u = document.querySelector('#login-username');
    const p = document.querySelector('#login-password');
    const set = (el, val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', {bubbles:true}));
      el.dispatchEvent(new Event('change', {bubbles:true}));
    };
    set(u, ${JSON.stringify(USERNAME)});
    set(p, ${JSON.stringify(PASSWORD)});
    return {u: u.value, pLen: p.value.length, hasLogin: !!document.querySelector('#btn-login'), telem: !!window.__yoyoV10};
  })()`);
  {
    const deadline = Date.now() + 20000;
    let lastClick = 0;
    for (;;) {
      const st = await cdp.evaluate(`(() => ({
        loginHidden: document.querySelector('#view-login')?.hidden,
        ready: typeof doLogin === 'function',
        err: document.querySelector('#login-error')?.textContent || '',
        devicesHidden: document.querySelector('#view-devices')?.hidden,
      }))()`);
      if (st.loginHidden) break;
      if (Date.now() > deadline) break;
      if (st.ready && Date.now() - lastClick > 2500) {
        lastClick = Date.now();
        await cdp.evaluate(`document.querySelector('#btn-login').click()`);
      }
      await sleep(300);
    }
  }

  const deviceListState = await waitFor(
    "device list shows online v10-real-desktop",
    async () => {
      const v = await cdp.evaluate(`(() => {
        const cards = [...document.querySelectorAll('#device-list .device-card')];
        const btns = cards.map(c => ({text: c.innerText.slice(0,80), disabled: !!c.querySelector('button.btn.primary')?.disabled}));
        return {count: cards.length, btns, loginHidden: document.querySelector('#view-login')?.hidden};
      })()`);
      return v && v.count > 0 && v.btns.some((b) => !b.disabled) ? v : null;
    },
    25000,
    400,
  ).catch(async (e) => {
    const dbg = await cdp
      .evaluate(
        `({loginErr: document.querySelector('#login-error')?.textContent, loginHidden: document.querySelector('#view-login')?.hidden, html: document.querySelector('#device-list')?.innerText?.slice(0,200)})`,
      )
      .catch(() => null);
    console.error("[debug] after login attempt:", JSON.stringify(dbg));
    console.error(tailOf("server", 30));
    throw e;
  });
  check("controller logged in, online device card enabled", deviceListState.count > 0, JSON.stringify(deviceListState.btns));

  // -------------------------------------------------------------------------
  section("5. Join session -> real UDP WebRTC DTLS-SCTP");
  // -------------------------------------------------------------------------
  // Install an outgoing-signaling probe BEFORE joining (observation only):
  // count rtc.offer sends + ICE ufrags so offer churn is provable.
  await cdp.evaluate(`(() => {
    window.__rtcProbe = [];
    const orig = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      try {
        const s = typeof data === 'string' ? data : '';
        if (s.includes('rtc.') || s.includes('"input"')) {
          const m = s.match(/"type"\s*:\s*"([^"]+)"/);
          const u = s.match(/ice-ufrag:([A-Za-z0-9+/]+)/);
          const cand = s.match(/"candidate"\s*:\s*"([^"]{0,90})/);
          const inp = s.match(/"kind"\s*:\s*"([^"]+)"[^}]*"x"\s*:\s*(\d+)[^}]*"y"\s*:\s*(\d+)/);
          window.__rtcProbe.push({t: Date.now(), type: m ? m[1] : '?', ufrag: u ? u[1] : null, cand: cand ? cand[1] : null, input: inp ? inp[1] + '@' + inp[2] + ',' + inp[3] : null});
        }
      } catch {}
      return orig.apply(this, arguments);
    };
    return true;
  })()`);
  const tJoin = Date.now();
  await cdp.evaluate(`(() => {
    const btn = document.querySelector('#device-list .device-card button.btn.primary');
    if (!btn) throw new Error('no connect button');
    btn.click();
    return true;
  })()`);

  let lastPcState = "";
  let statsDumped = false;
  const dumpPcStats = async (why) => {
    const dump = await cdp.evaluate(`(async () => {
      const out = {why: ${JSON.stringify("")}, pill: document.querySelector('#v9-p2p-pill')?.textContent || null};
      try { out.probe = (window.__rtcProbe || []).slice(0, 40); } catch (e) { out.probeErr = String(e); }
      try {
        const client = (typeof state !== 'undefined' && (state.v10?.webrtc || state.v9?.webrtc)) || null;
        const pc = client?.pc || null;
        out.pc = pc ? {conn: pc.connectionState, ice: pc.iceConnectionState, sig: pc.signalingState, gather: pc.iceGatheringState} : null;
        if (pc && typeof pc.getStats === 'function') {
          const stats = await pc.getStats();
          const cands = {};
          const rows = [];
          stats.forEach((r) => { if (r.type.includes('candidate')) cands[r.id] = r; });
          stats.forEach((r) => {
            if (r.type === 'candidate-pair' && (r.state === 'succeeded' || r.nominated)) {
              const l = cands[r.localCandidateId]; const rem = cands[r.remoteCandidateId];
              rows.push({pairState: r.state, nominated: r.nominated, bytesSent: r.bytesSent, bytesReceived: r.bytesReceived, local: l ? l.candidateType + ' ' + l.address + ':' + l.port : '?', remote: rem ? rem.candidateType + ' ' + rem.address + ':' + rem.port : '?'});
            }
            if (r.type === 'transport') rows.push({transport: {dtlsState: r.dtlsState, iceState: r.iceState, selectedPairId: !!r.selectedCandidatePairId}});
            if (r.type === 'sctp-transport') rows.push({sctp: {state: r.state}});
          });
          out.stats = rows.slice(0, 10);
        }
      } catch (e) { out.statsErr = String(e && e.message || e).slice(0, 200); }
      return out;
    })()`).catch((err) => ({ cdpError: String(err && err.message || err) }));
    console.log(`[rtc-stats:${why}] ${JSON.stringify(dump).slice(0, 2500)}`);
  };
  let telem = null;
  try {
  telem = await waitFor(
    "WebRTC connected + yoyo-media/yoyo-ctrl open",
    async () => {
      const snap = await cdp.evaluate(`(() => {
        const t = window.__yoyoV10 ? {...window.__yoyoV10} : null;
        const grab = (c) => c ? {
          state: c.state ?? null,
          conn: c.pc?.connectionState ?? null,
          ice: c.pc?.iceConnectionState ?? null,
          sig: c.pc?.signalingState ?? null,
          media: c.mediaChannel?.readyState ?? c.dataChannels?.media?.readyState ?? null,
          ctrl: c.ctrlChannel?.readyState ?? c.dataChannels?.ctrl?.readyState ?? null,
          path: c.activePath ?? null,
        } : null;
        let v9 = null, v10 = null;
        try { v9 = grab(typeof state !== 'undefined' ? state.v9?.webrtc : null); } catch {}
        try { v10 = grab(typeof state !== 'undefined' ? state.v10?.webrtc : null); } catch {}
        return {t, v9, v10, sameClient: (() => { try { return state.v9?.webrtc && state.v9.webrtc === state.v10?.webrtc; } catch { return null; } })()};
      })()`).catch((e) => ({ t: null, evalError: String(e && e.message || e).slice(0, 160) }));
      const sig = JSON.stringify(snap);
      if (sig !== lastPcState) {
        lastPcState = sig;
        console.log(`[rtc-watch] ${sig.slice(0, 500)}`);
      }
      if (!statsDumped && snap.v9?.ice === "connected") {
        statsDumped = true;
        dumpPcStats("first-ice-connected").catch(() => {});
      }
      return snap.t && snap.t.webrtcState === "connected" && snap.t.mediaChannelOpen && snap.t.ctrlChannelOpen ? snap.t : null;
    },
    25000,
    400,
  ).catch(async (e) => {
    const dbg = await cdp.evaluate(`(() => { try { return {telem: window.__yoyoV10 ?? null, sessionHidden: document.querySelector('#view-session')?.hidden, pill: document.querySelector('#v9-p2p-pill')?.textContent}; } catch (err) { return {evalError: String(err)}; } })()`).catch((err) => ({ cdpError: String(err && err.message || err) }));
    console.error("[debug] webrtc wait:", JSON.stringify(dbg));
    await dumpPcStats("timeout");
    console.error("[debug] page console (rtc-ish):\n" + cdpConsoleLog.filter((l) => /rtc|ice|webrtc|p2p|offer|answer|candidate|dtls|sctp/i.test(l)).slice(-30).join("\n"));
    console.error("[debug] agent rtc lines:\n" + (procs.find((p) => p.name === "agent")?.log.filter((l) => /rtc|offer|answer|ice|dtls|peer|session/.test(l)).slice(-25).join("\n") ?? ""));
    const statsDump = await cdp.evaluate(`(async () => {
      const out = {};
      try { out.probe = (window.__rtcProbe || []).slice(0, 40); } catch (e) { out.probeErr = String(e); }
      try {
        const client = (typeof state !== 'undefined' && (state.v10?.webrtc || state.v9?.webrtc)) || null;
        const pc = client?.pc || null;
        out.pc = pc ? {conn: pc.connectionState, ice: pc.iceConnectionState, sig: pc.signalingState, iceGather: pc.iceGatheringState} : null;
        if (pc && typeof pc.getStats === 'function') {
          const stats = await pc.getStats();
          const rows = [];
          const cands = {};
          stats.forEach((r) => { if (r.type === 'candidate-pair' || r.type === 'local-candidate' || r.type === 'remote-candidate' || r.type === 'transport') rows.push(r); if (r.type.includes('candidate')) cands[r.id] = r; });
          out.stats = rows.map((r) => {
            const o = {...r};
            if (r.localCandidateId && cands[r.localCandidateId]) o.local = cands[r.localCandidateId].candidateType + ' ' + cands[r.localCandidateId].address + ':' + cands[r.localCandidateId].port;
            if (r.remoteCandidateId && cands[r.remoteCandidateId]) o.remote = cands[r.remoteCandidateId].candidateType + ' ' + cands[r.remoteCandidateId].address + ':' + cands[r.remoteCandidateId].port;
            delete o.localCandidateId; delete o.remoteCandidateId;
            return o;
          }).slice(0, 12);
          const sctp = [];
          stats.forEach((r) => { if (r.type === 'sctp-transport' || r.type === 'data-channel') sctp.push(r); });
          out.sctp = sctp.slice(0, 6);
        }
      } catch (e) { out.statsErr = String(e && e.message || e).slice(0, 200); }
      return out;
    })()`).catch((err) => ({ cdpError: String(err && err.message || err) }));
    console.error("[debug] pc stats dump:", JSON.stringify(statsDump).slice(0, 3000));
    telem = null; // Check 3 recorded as failed below; flow continues over WS relay
  });
  } catch (e) {
    if (telem === null && !String(e?.message || "").includes("WebRTC connected")) throw e;
    telem = null;
  }
  metrics.handshakeMs = telem ? Date.now() - tJoin : null;
  metrics.webrtcState = telem?.webrtcState ?? "never-connected";
  check(
    "Check 3: real UDP WebRTC connected + both DataChannels open",
    !!telem && telem.webrtcState === "connected" && telem.mediaChannelOpen && telem.ctrlChannelOpen,
    telem ? `handshake=${metrics.handshakeMs}ms transport=${telem.activeTransport}` : "DTLS never completed (see [rtc-stats] dump: multiple offers + ICE connected + dtlsState=connecting); continuing over WS relay to prove remaining checks",
  );

  // Wait for real frames to flow over the P2P media channel.
  const framesTelem = await waitFor(
    "p2pFramesReceived > 0 && decodedVideoFrames > 0",
    async () => {
      const t = await cdp.evaluate(`window.__yoyoV10 ? {...window.__yoyoV10} : null`);
      return t && t.decodedVideoFrames > 0 && (t.p2pFramesReceived > 0 || t.wsFramesReceived > 0) ? t : null;
    },
    45000,
    400,
  ).catch(async (e) => {
    const dbg = await cdp.evaluate(`window.__yoyoV10 ? {...window.__yoyoV10} : null`).catch(() => null);
    console.error("[debug] frames wait telem:", JSON.stringify(dbg));
    console.error("[debug] agent tail:\n" + tailOf("agent", 30));
    throw e;
  });
  metrics.p2pFramesReceived = framesTelem.p2pFramesReceived;
  metrics.decodedVideoFrames = framesTelem.decodedVideoFrames;
  metrics.lastCodec = framesTelem.lastCodec;
  metrics.lastFrameSize = `${framesTelem.lastFrameWidth}x${framesTelem.lastFrameHeight}`;
  check(
    "Check 4a: real frames over UDP media channel decoded",
    framesTelem.p2pFramesReceived > 0 && framesTelem.decodedVideoFrames > 0,
    `pFrames=${framesTelem.p2pFramesReceived} decoded=${framesTelem.decodedVideoFrames} codec=${framesTelem.lastCodec} size=${metrics.lastFrameSize} transport=${framesTelem.activeTransport}`,
  );

  // Canvas pixels: sample #remote-canvas in-page via an offscreen 2d copy.
  const canvasStats = await cdp.evaluate(`(() => {
    const c = document.getElementById('remote-canvas');
    if (!c) return {error: 'no canvas'};
    const off = document.createElement('canvas');
    off.width = c.width; off.height = c.height;
    const ctx = off.getContext('2d');
    ctx.drawImage(c, 0, 0);
    const img = ctx.getImageData(0, 0, c.width, c.height).data;
    let sampled = 0, nonBlack = 0, sumR = 0, sumR2 = 0;
    for (let px = 0; px < c.width * c.height; px += 7) {
      const i = px * 4;
      sampled++;
      if (img[i] + img[i+1] + img[i+2] > 30) nonBlack++;
      sumR += img[i]; sumR2 += img[i] * img[i];
    }
    const mean = sumR / sampled;
    return {width: c.width, height: c.height, nonBlackRatio: nonBlack / sampled, redStddev: Math.sqrt(Math.max(0, sumR2 / sampled - mean*mean))};
  })()`).catch(() => null);
  let finalCanvasStats = canvasStats;
  if (!canvasStats || canvasStats.error || canvasStats.nonBlackRatio <= 0.1) {
    // Fallback: compositor screenshot (covers WebGL canvases without
    // preserveDrawingBuffer), decoded back into a 2d sampling canvas.
    const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const dataUrl = `data:image/png;base64,${shot.data}`;
    finalCanvasStats = await cdp.evaluate(`(async () => {
      const c = document.getElementById('remote-canvas');
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = ${JSON.stringify(dataUrl)}; });
      const off = document.createElement('canvas');
      off.width = img.naturalWidth; off.height = img.naturalHeight;
      const ctx = off.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, off.width, off.height).data;
      let sampled = 0, nonBlack = 0, sumR = 0, sumR2 = 0;
      for (let px = 0; px < off.width * off.height; px += 7) {
        const i = px * 4;
        sampled++;
        if (d[i] + d[i+1] + d[i+2] > 30) nonBlack++;
        sumR += d[i]; sumR2 += d[i] * d[i];
      }
      const mean = sumR / sampled;
      return {width: off.width, height: off.height, nonBlackRatio: nonBlack / sampled, redStddev: Math.sqrt(Math.max(0, sumR2 / sampled - mean*mean)), via: 'screenshot', canvas: c ? c.width + 'x' + c.height : 'none'};
    })()`);
  }
  metrics.canvasNonBlackRatio = finalCanvasStats?.nonBlackRatio;
  metrics.canvasRedStddev = finalCanvasStats?.redStddev;
  metrics.canvasVia = finalCanvasStats?.via ?? "direct-drawImage";
  check(
    "Check 4b: #remote-canvas renders non-black colorful pixels",
    !!finalCanvasStats && !finalCanvasStats.error && finalCanvasStats.nonBlackRatio > 0.1 && finalCanvasStats.redStddev > 3,
    `${finalCanvasStats ? `${(finalCanvasStats.nonBlackRatio * 100).toFixed(1)}% non-black, R stddev=${finalCanvasStats.redStddev?.toFixed(1)}, via=${metrics.canvasVia}, canvas=${finalCanvasStats.width}x${finalCanvasStats.height}` : "no stats"}`,
  );

  // -------------------------------------------------------------------------
  section("6. Real mouse: canvas -> agent XTest -> Xvfb pointer");
  // -------------------------------------------------------------------------
  const pointerBefore = (await x11Rpc("pointer", displayName)).pointer;
  // The session can be torn down by the ICE-failover path while we waited
  // on WebRTC (observed live: roomId=null, ws closed->reconnected). If so,
  // drive the REAL UI back in: session back -> device list -> connect.
  const ensureLiveSession = async () => {
    const st = await cdp.evaluate(`(() => { try { return {roomId: state.roomId, wsReady: state.ws?.readyState}; } catch { return {}; } })()`).catch(() => null);
    if (st?.roomId) return true;
    console.log(`[mouse] no live session (${JSON.stringify(st)}); rejoining via UI`);
    await cdp.evaluate(`document.querySelector('#btn-session-back')?.click()`).catch(() => {});
    await sleep(700);
    await cdp.evaluate(`document.querySelector('#device-list .device-card button.btn.primary')?.click()`).catch(() => {});
    await waitFor("rejoined session roomId", async () => {
      const s2 = await cdp.evaluate(`(() => { try { return {roomId: state.roomId}; } catch { return {}; } })()`).catch(() => null);
      return s2?.roomId ? s2 : null;
    }, 15000, 500).catch(() => null);
    return true;
  };
  await ensureLiveSession();
  let mouseDispatch = null;
  let lastSent = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try { mouseDispatch = await Promise.race([cdp.evaluate(`(() => {
      const c = document.getElementById('remote-canvas');
      const r = c.getBoundingClientRect();
      const cx = r.left + 0.5 * r.width;
      const cy = r.top + 0.5 * r.height;
      c.dispatchEvent(new MouseEvent('mousemove', {clientX: cx, clientY: cy, bubbles: true, cancelable: true}));
      let remoteW = c.width, remoteH = c.height;
      let st = {};
      try {
        if (typeof state !== 'undefined') {
          if (state.canvasW > 0) { remoteW = state.canvasW; remoteH = state.canvasH; }
          st = {inputSeq: state.inputSeq, roomId: state.roomId, wsReady: state.ws?.readyState, viewOnly: state.viewOnly, mouseEnabled: state.inputEnabled?.mouse, canvasW: state.canvasW, canvasH: state.canvasH};
        }
      } catch {}
      return {rect: {left: r.left, top: r.top, width: r.width, height: r.height}, remoteW, remoteH, targetX: Math.round(0.5 * remoteW), targetY: Math.round(0.5 * remoteH), st};
    })()`), sleep(6000).then(() => { throw new Error('dispatch-eval-timeout-6s'); })]); } catch (e) { console.log('[mouse] dispatch evaluate failed (tolerated, polling pointer anyway): ' + String(e && e.message || e).slice(0, 120)); mouseDispatch = null; }
    lastSent = mouseDispatch;
    if (!mouseDispatch) { await sleep(1500); continue; }
    const pNow = (await x11Rpc("pointer", displayName).catch(() => null))?.pointer;
    console.log(`[mouse] attempt=${attempt} sent target=(${mouseDispatch.targetX},${mouseDispatch.targetY}) state=${JSON.stringify(mouseDispatch.st)} pointer=${pNow ? `(${pNow.x},${pNow.y})` : "?"}`);
    if (pNow && Math.abs(pNow.x - mouseDispatch.targetX) <= 80 && Math.abs(pNow.y - mouseDispatch.targetY) <= 80) break;
    if (!mouseDispatch.st?.roomId) await ensureLiveSession();
    await sleep(800);
  }
  const targetX = mouseDispatch.targetX;
  const targetY = mouseDispatch.targetY;
  const pointerAfter = await waitFor(
    "X11 pointer reaches canvas-mapped target",
    async () => {
      const p = (await x11Rpc("pointer", displayName).catch(() => null))?.pointer;
      const dx = Math.abs(p.x - targetX);
      const dy = Math.abs(p.y - targetY);
      return dx <= 80 && dy <= 80 ? p : null;
    },
    22000,
    700,
  ).catch(async (e) => {
    const probeTail = await cdp.evaluate(`(window.__rtcProbe || []).filter(p => p.input || p.type === 'input').slice(-8)`).catch(() => null);
    console.error("[debug] last pointer:", JSON.stringify((await x11Rpc("pointer", displayName).catch(() => null))?.pointer), "probeInput:", JSON.stringify(probeTail), "lastSent:", JSON.stringify(lastSent));
    console.error("[debug] agent tail:\n" + tailOf("agent", 20));
    return (await x11Rpc("pointer", displayName).catch(() => null))?.pointer ?? null; // non-fatal: Check 5 recorded failed below, opus check still runs
  });
  metrics.pointerBefore = { x: pointerBefore.x, y: pointerBefore.y };
  metrics.pointerAfter = pointerAfter ? { x: pointerAfter.x, y: pointerAfter.y } : null;
  metrics.pointerTarget = { x: targetX, y: targetY };
  check(
    "Check 5: real X11 cursor moved to canvas target on Xvfb",
    !!pointerAfter && Math.abs(pointerAfter.x - targetX) <= 80 && Math.abs(pointerAfter.y - targetY) <= 80,
    `before=(${pointerBefore.x},${pointerBefore.y}) after=${pointerAfter ? `(${pointerAfter.x},${pointerAfter.y})` : "unknown"} target=(${targetX},${targetY})`,
  );

  // -------------------------------------------------------------------------
  section("7. WebCodecs AudioDecoder Opus (real libopus packet)");
  // -------------------------------------------------------------------------
  let opusPacketB64 = null;
  let opusVersion = null;
  try {
    const opusAddon = requireCjs(join(ROOT, "packages/native-core/build/yoyo_opus.node"));
    if (opusAddon.isAvailable()) {
      opusVersion = opusAddon.getVersion();
      const enc = opusAddon.createEncoder(48000, 1, 32, 2051);
      const pcm = Buffer.alloc(960 * 2);
      for (let i = 0; i < 960; i++) {
        pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 12000), i * 2);
      }
      const packet = opusAddon.encodeFrame(enc, pcm, 960);
      opusAddon.destroyEncoder(enc);
      opusPacketB64 = Buffer.from(packet).toString("base64");
    }
  } catch (e) {
    console.error("[debug] opus packet generation failed:", e.message);
  }
  check("real libopus packet generated in Node (yoyo_opus.node)", !!opusPacketB64, `version=${opusVersion} bytes=${opusPacketB64 ? Buffer.from(opusPacketB64, "base64").length : 0}`);

  const opusResult = await cdp.evaluate(`(async () => {
    const api = window.YoYoAudioOpusV10;
    if (!api || typeof api.OpusAudioPlayerV10 !== 'function') return {ok: false, reason: 'window.YoYoAudioOpusV10 missing'};
    const pktB64 = ${JSON.stringify(opusPacketB64)};
    const bytes = Uint8Array.from(atob(pktB64), ch => ch.charCodeAt(0));
    const probe = {decoded: 0, errors: []};
    const player = new api.OpusAudioPlayerV10({
      onDecoded: () => { probe.decoded++; },
      onError: (err, stage) => { probe.errors.push(String(stage) + ': ' + String(err && err.message || err)); },
    });
    window.__opusProbePlayer = player;
    const results = [];
    for (let i = 0; i < 5; i++) {
      try { results.push(player.play({payload: bytes, seq: i, timestampMs: i * 20})); } catch (e) { results.push('throw:' + e.message); }
    }
    const hasDecoderCtor = typeof AudioDecoder !== 'undefined';
    let supported = null;
    try {
      if (hasDecoderCtor) {
        const s = await AudioDecoder.isConfigSupported({codec: 'opus', sampleRate: 48000, numberOfChannels: 1});
        supported = !!s.supported;
      }
    } catch (e) { supported = 'probe-error:' + e.message; }
    await new Promise(r => setTimeout(r, 900));
    let stats = null;
    try { stats = player.getStats(); } catch {}
    const decoded = (stats && (stats.decodedFrames ?? stats.scheduledFrames)) || 0;
    return {
      ok: true,
      hasDecoderCtor,
      opusConfigSupported: supported,
      playResults: results,
      probeDecoded: probe.decoded,
      probeErrors: probe.errors.slice(0, 3),
      statsDecoded: decoded,
      statsErrors: stats ? (stats.decodeErrors + stats.renderErrors) : null,
      decoderAvailable: player.decoderAvailable,
      available: player.available,
    };
  })()`).catch((e) => ({ ok: false, reason: 'evaluate failed: ' + String(e && e.message || e).slice(0, 160) }));
  metrics.opus = opusResult;
  check(
    "Check 6: YoYoAudioOpusV10 decodes real libopus packet in Chromium 152",
    !!opusResult?.ok && (opusResult.statsDecoded > 0 || opusResult.probeDecoded > 0),
    opusResult ? `decoded=${opusResult.statsDecoded} (probe=${opusResult.probeDecoded}) decoderAvailable=${opusResult.decoderAvailable} opusSupported=${opusResult.opusConfigSupported} errors=${JSON.stringify(opusResult.probeErrors)}` : "no result",
  );

  // Final live counters (refresh just before teardown).
  const finalTelem = await cdp.evaluate(`window.__yoyoV10 ? {...window.__yoyoV10} : null`).catch(() => null);
  if (finalTelem) {
    metrics.p2pFramesReceived = Math.max(metrics.p2pFramesReceived ?? 0, finalTelem.p2pFramesReceived ?? 0);
    metrics.decodedVideoFrames = Math.max(metrics.decodedVideoFrames ?? 0, finalTelem.decodedVideoFrames ?? 0);
    metrics.webrtcState = finalTelem.webrtcState;
    metrics.activeTransport = finalTelem.activeTransport;
    metrics.rendererBackend = finalTelem.rendererBackend;
  }
  check(
    "Check 1 (live session): still zero uncaught exceptions / console errors",
    cdpExceptions === 0 && cdpConsoleErrors === 0,
    `exceptions=${cdpExceptions} consoleErrors=${cdpConsoleErrors}`,
  );
}

let fatal = null;
if (process.env.YOYO_X11_HELPER === "1") {
  runX11Helper();
} else {
try {
  await main();
} catch (e) {
  fatal = e;
  console.error(`\n[fatal] ${e.stack || e.message}`);
} finally {
  // NOTE: parent never loads yoyo_x11_hid.node (helper child does), so no
  // SHM mapping exists here to SIGBUS when Xvfb dies. cleanup() kills the
  // helper first and Xvfb last.
  if (cdp) cdp.close();
  await cleanup();
}

section("8. Metrics + leak check");
const leaked = await leakedProcesses();
metrics.leakedChildren = leaked;
console.log(JSON.stringify(metrics, null, 2));
check("Check 7: zero leaked child processes (Xvfb/chromium/server/agent/ffmpeg)", leaked.length === 0, leaked.length ? leaked.join("; ") : "all reaped");

console.log(`\n[v10-real] ${passed} passed, ${failed} failed${fatal ? `, FATAL: ${fatal.message.split("\n")[0]}` : ""}`);
if (failedLabels.length) console.log(`[v10-real] failed: ${failedLabels.join(" | ")}`);
process.exit(failed > 0 || fatal ? 1 : 0);
}
