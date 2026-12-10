/**
 * YoYoRemote v9 Web UI Integration Test (happy-dom, REAL wired controller).
 *
 * Loads the REAL apps/controller/index.html + v9-styles.css + decoder.js +
 * app.js + all v9-*.js modules (3 UMD classics) against a REAL v9 server +
 * REAL agent, logs in through the actual login form, enters a live session,
 * and proves:
 *   1. sw.js precaches yoyoremote-v9 + /v9-styles.css + all 3 v9-*.js
 *   2. index.html mounts drawer tab p2p-v9, #drawer-p2p-v9,
 *      #v9-media-p2p-root, and #v9-p2p-pill
 *   3. Live app.js binds state.v9.hud / state.v9.webcodecs /
 *      state.v9.webrtc cleanly (roomIds synced, P2P started for the room)
 *   4. Inbound rtc.state / rtc.stats / media.hw.report / media.g2g.sample /
 *      host.service.status / host.driver.status / host.permissions.report
 *      update the HUD & #v9-p2p-pill live
 *   5. Clicking Force Relay / Codec Switch / HDR Toggle emits
 *      protocol-valid v9 WS messages (isV9ControlMessage)
 *   6. WebCodecsPipeline decodes H.264/H.265/AV1 frames & triggers PLI on
 *      decode error with zero VideoFrame leaks
 *   7. WebRtcP2pClient executes <50ms make-before-break failover with dual
 *      DataChannels (yoyo-media unordered + yoyo-ctrl ordered)
 *   8. ZERO uncaught JS errors across ALL modules
 *
 * Run: TMPDIR=/tmp node scripts/ui-v9-test.mjs
 */
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { webcrypto } from "node:crypto";
import { Window, VirtualConsole } from "happy-dom";
import WebSocketNode from "ws";
import { isV9ControlMessage } from "../packages/protocol/src/index.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 9440 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-ui-v9-data-"));
const USER = "uiv9";
const PASS = "ui-v9-pass";

let failures = 0;
let total = 0;
function check(name, cond, extra) {
  total++;
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}
function section(title) {
  console.log(`\n== ${title} ==`);
}
async function waitFor(name, fn, ms = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(80);
  }
  throw new Error(`timeout: ${name}`);
}

const procs = [];
function cleanup() {
  for (const p of procs) {
    try { p.kill("SIGTERM"); } catch {}
  }
  setTimeout(() => {
    try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  }, 150);
}

// --- YRM1 frame builder (32-byte big-endian header, mirrors decoder.js) ---
function buildFrame(type, { width = 0, height = 0, flags = 0, seq = 1, payload = new Uint8Array(0) } = {}) {
  const buf = new Uint8Array(32 + payload.byteLength);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 0x59524d31, false); // "YRM1"
  v.setUint8(4, 1);
  v.setUint8(5, type);
  v.setUint16(6, flags, false);
  v.setUint32(8, seq, false);
  v.setUint32(12, 0, false);
  v.setUint32(16, 0, false);
  v.setUint32(20, width >>> 0, false);
  v.setUint32(24, height >>> 0, false);
  v.setUint32(28, payload.byteLength, false);
  buf.set(payload, 32);
  return buf;
}
function annexB(nalTypes, fill = 0x88) {
  const parts = [];
  for (const t of nalTypes) {
    parts.push(0, 0, 0, 1, t >= 19 && t <= 21 ? t << 1 : t, fill, fill);
  }
  return new Uint8Array(parts);
}
const av1KeyPayload = () => new Uint8Array([0x0a, 0x02, 0x00, 0x00]); // seqhdr OBU

// ---------------------------------------------------------------------------
// WebCodecs + RTCPeerConnection fakes (happy-dom has neither). The pipeline
// and the P2P client cannot be exercised at all without faithful stand-ins:
// synchronous decoder output (real browsers are async, callbacks identical),
// strict no-remote-description candidate rejection, close() accounting for
// leak checks.
// ---------------------------------------------------------------------------
class MockVideoFrame {
  constructor(timestamp = 0) {
    this.width = 640; this.height = 360;
    this.displayWidth = 640; this.displayHeight = 360;
    this.codedWidth = 640; this.codedHeight = 360;
    this.timestamp = timestamp; this.duration = 16667;
    this.format = "NV12";
    this.colorSpace = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false };
    this.closed = false; this.closeCalls = 0;
  }
  close() { this.closeCalls++; this.closed = true; }
}
class MockEncodedVideoChunk {
  constructor(init) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = init.data instanceof Uint8Array ? init.data : new Uint8Array(init.data);
    this.byteLength = this.data.byteLength;
  }
}
const ALL_CODEC_STRINGS = ["av01.0.08M.08", "av01.0.08M.10", "hvc1.1.6.L120.90", "hvc1.2.4.L123.B0", "avc1.640032", "avc1.42E01E", "avc1.F40032"];
class MockVideoDecoder {
  static instances = [];
  static supportedSet = new Set(ALL_CODEC_STRINGS);
  static checkedConfigs = [];
  static failNextDecode = null;
  static failNextConfigure = null;
  static resetStatics() {
    MockVideoDecoder.instances = [];
    MockVideoDecoder.supportedSet = new Set(ALL_CODEC_STRINGS);
    MockVideoDecoder.checkedConfigs = [];
    MockVideoDecoder.failNextDecode = null;
    MockVideoDecoder.failNextConfigure = null;
  }
  static async isConfigSupported(config) {
    MockVideoDecoder.checkedConfigs.push({ ...config });
    const ok = MockVideoDecoder.supportedSet.has(config.codec);
    return { supported: ok, config: ok ? { ...config, hardwareAcceleration: config.hardwareAcceleration ?? "prefer-hardware" } : null };
  }
  constructor(init) {
    this.outputCb = init.output; this.errorCb = init.error;
    this.configs = []; this.chunks = []; this.frames = [];
    this.closed = false; this.resetCalls = 0; this.flushCalls = 0;
    this.state = "unconfigured";
    MockVideoDecoder.instances.push(this);
  }
  configure(config) {
    if (MockVideoDecoder.failNextConfigure) {
      const e = MockVideoDecoder.failNextConfigure; MockVideoDecoder.failNextConfigure = null; throw e;
    }
    this.configs.push({ ...config }); this.state = "configured";
  }
  decode(chunk) {
    if (MockVideoDecoder.failNextDecode) {
      const e = MockVideoDecoder.failNextDecode; MockVideoDecoder.failNextDecode = null; throw e;
    }
    if (this.state === "closed") throw new Error("decode after close");
    this.chunks.push(chunk);
    const frame = new MockVideoFrame(chunk.timestamp);
    this.frames.push(frame);
    this.outputCb(frame);
  }
  reset() { this.resetCalls++; this.state = "configured"; }
  async flush() { this.flushCalls++; }
  close() { this.closed = true; this.state = "closed"; }
  emitError(msg = "hw decoder fault") { this.errorCb(new Error(msg)); }
}
class MockDataChannel {
  constructor(label, opts = {}) {
    this.label = label; this.opts = opts;
    this.readyState = "connecting"; this.binaryType = "";
    this.sent = []; this.onopen = null; this.onclose = null; this.onmessage = null;
  }
  send(data) {
    if (this.readyState === "closed") throw new Error("channel closed");
    this.sent.push(data);
  }
  close() { this.readyState = "closed"; if (this.onclose) this.onclose(); }
  simulateOpen() { this.readyState = "open"; if (this.onopen) this.onopen(); }
  simulateMessage(data) { if (this.onmessage) this.onmessage({ data }); }
}
class MockPC {
  static instances = [];
  constructor(config) {
    this.config = config;
    this.channels = []; this.addedIceCandidates = [];
    this.remoteDescription = null; this.localDescription = null;
    this.connectionState = "new"; this.iceConnectionState = "new";
    this.restartCount = 0; this.closed = false;
    this._stats = new Map();
    this.onicecandidate = null; this.onconnectionstatechange = null;
    this.oniceconnectionstatechange = null; this.ondatachannel = null;
    MockPC.instances.push(this);
  }
  createDataChannel(label, opts = {}) {
    const ch = new MockDataChannel(label, opts);
    this.channels.push(ch);
    return ch;
  }
  async createOffer() { return { type: "offer", sdp: "mock-offer-sdp" }; }
  async createAnswer() { return { type: "answer", sdp: "mock-answer-sdp" }; }
  async setLocalDescription(d) { this.localDescription = d; }
  async setRemoteDescription(d) { this.remoteDescription = d; }
  async addIceCandidate(c) {
    if (!this.remoteDescription) throw new Error("InvalidStateError: no remote description");
    this.addedIceCandidates.push(c);
  }
  async getStats() { return this._stats; }
  restartIce() { this.restartCount++; }
  close() { this.closed = true; this.connectionState = "closed"; }
  simulateCandidate(s) {
    if (this.onicecandidate) this.onicecandidate({ candidate: { candidate: s, sdpMid: "0", sdpMLineIndex: 0 } });
  }
  setConnectionState(s) {
    this.connectionState = s;
    this.iceConnectionState = s === "connected" ? "connected" : s;
    if (this.onconnectionstatechange) this.onconnectionstatechange();
  }
  setIceState(s) {
    this.iceConnectionState = s;
    if (this.oniceconnectionstatechange) this.oniceconnectionstatechange();
  }
}
function makeStatsReport(opts = {}) {
  const localType = opts.localType ?? "host";
  const remoteType = opts.remoteType ?? "host";
  const report = new Map();
  report.set("local1", { id: "local1", type: "local-candidate", candidateType: localType, protocol: "udp", candidate: `candidate:1 1 udp 2122260223 192.168.1.2 50000 typ ${localType}` });
  report.set("remote1", { id: "remote1", type: "remote-candidate", candidateType: remoteType, protocol: "udp", candidate: `candidate:2 1 udp 2122260223 203.0.113.7 60000 typ ${remoteType}` });
  report.set("pair1", {
    id: "pair1", type: "candidate-pair", state: "succeeded", selected: true, nominated: true,
    localCandidateId: "local1", remoteCandidateId: "remote1", protocol: "udp",
    currentRoundTripTime: opts.rttSec ?? 0.02,
    packetsLost: opts.packetsLost ?? 1, packetsReceived: opts.packetsReceived ?? 99,
    bytesSent: 100000, bytesReceived: 200000, availableOutgoingBitrate: 8000000,
  });
  report.set("remote-inbound1", { id: "remote-inbound1", type: "remote-inbound-rtp", jitter: 0.003 });
  return report;
}
function totalCloseCalls(dec) {
  return dec.frames.reduce((n, f) => n + f.closeCalls, 0);
}

async function main() {
  console.log(`== YoYoRemote v9 Web UI Integration Test (port ${PORT}) ==`);

  const server = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), YOYO_DATA_DIR: DATA_DIR },
    stdio: ["ignore", "ignore", "pipe"],
  });
  procs.push(server);

  const jsErrors = [];
  class VC extends VirtualConsole {
    exception(...a) { jsErrors.push(a.map(String).join(" ")); }
    error(...a) { jsErrors.push(a.map(String).join(" ")); }
  }
  const win = new Window({ url: `${BASE}/`, virtualConsole: new VC() });
  const html = readFileSync(join(ROOT, "apps/controller/index.html"), "utf8");
  win.document.body.innerHTML = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;
  const $ = (s) => win.document.querySelector(s);
  const all = (root, s) => [...root.querySelectorAll(s)];
  const within = (root, s) => (root ? root.querySelector(s) : null);

  // WebCodecs / WebRTC constructors the deferred v9 scripts look up on window.
  win.VideoDecoder = MockVideoDecoder;
  win.EncodedVideoChunk = MockEncodedVideoChunk;
  win.RTCPeerConnection = MockPC;

  // Canvas 2d stub (happy-dom has no rasterizer): records putImageData frames
  // (session liveness) for decoder.js/app.js tile rendering.
  const frames = [];
  const canvasProto = Object.getPrototypeOf(win.document.createElement("canvas"));
  canvasProto.getContext = function () {
    return {
      putImageData(img) { frames.push({ w: img.width, h: img.height }); },
      createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
      drawImage() {}, clearRect() {}, fillRect() {}, save() {}, restore() {},
      fillText() {}, beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, fill() {}, stroke() {},
      measureText() { return { width: 10 }; },
    };
  };
  win.ImageData = class {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
  };

  const sent = [];
  let activeWs = null;
  class WSShim {
    constructor(url) {
      this.readyState = 0;
      const ws = new WebSocketNode(url);
      this._ws = ws;
      activeWs = this;
      ws.on("open", () => { this.readyState = 1; this.onopen?.({}); });
      ws.on("message", (data, isBinary) => {
        const payload = isBinary ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.toString();
        this.onmessage?.({ data: payload });
      });
      ws.on("close", () => { this.readyState = 3; this.onclose?.({}); });
    }
    send(d) {
      if (typeof d === "string") { try { sent.push(JSON.parse(d)); } catch {} }
      if (this._ws.readyState === 1) this._ws.send(d);
    }
    close() { try { this._ws.close(); } catch {} }
  }
  WSShim.OPEN = 1;
  const sentOf = (type) => sent.filter((m) => m.type === type);
  const lastSent = (type) => { const a = sentOf(type); return a[a.length - 1]; };
  const inject = (msg) => activeWs.onmessage({ data: JSON.stringify(msg) });

  const evalClassic = (file, extraSrc = "") => {
    const src = readFileSync(join(ROOT, "apps/controller", file), "utf8") + extraSrc;
    const fn = new Function(
      "window", "document", "localStorage", "fetch", "WebSocket", "location",
      "performance", "ImageData", "crypto", "DecompressionStream", "Response",
      "TextEncoder", "TextDecoder", "atob", "btoa", "setTimeout", "clearTimeout",
      "setInterval", "clearInterval", "CustomEvent", "navigator", "URL",
      "structuredClone", "requestAnimationFrame",
      "VideoDecoder", "EncodedVideoChunk", "RTCPeerConnection",
      src,
    );
    fn(
      win, win.document, win.localStorage,
      (p, o) => fetch(String(p).startsWith("http") ? p : `${BASE}${p}`, o),
      WSShim, win.location, win.performance, win.ImageData,
      webcrypto, globalThis.DecompressionStream, globalThis.Response,
      TextEncoder, TextDecoder, atob, btoa, setTimeout, clearTimeout,
      setInterval, clearInterval, win.CustomEvent, win.navigator, URL,
      globalThis.structuredClone,
      (cb) => setTimeout(() => cb(Date.now()), 16),
      MockVideoDecoder, MockEncodedVideoChunk, MockPC,
    );
  };

  // ------------------------------------------------------------------
  section("1. sw.js precache manifest (yoyoremote-v9)");
  const swText = readFileSync(join(ROOT, "apps/controller/sw.js"), "utf8");
  check("sw.js VERSION is yoyoremote-v9", swText.includes('"yoyoremote-v9"'));
  for (const f of ["v9-styles.css", "v9-webcodecs.js", "v9-webrtc-client.js", "v9-media-p2p-ui.js"]) {
    check(`sw.js precaches /${f}`, swText.includes(`/${f}`));
  }

  section("2. index.html mounts the v9 drawer, HUD root and pill");
  check("index.html links /v9-styles.css", html.includes("/v9-styles.css"));
  check("drawer tab [data-drawer=\"p2p-v9\"] present", !!$('[data-drawer="p2p-v9"]'));
  check("drawer panel #drawer-p2p-v9 present", !!$("#drawer-p2p-v9"));
  check("HUD root #v9-media-p2p-root present", !!$("#v9-media-p2p-root"));
  check("#v9-p2p-pill present in session bar with WS Relay default",
    !!$("#v9-p2p-pill") && $("#v9-p2p-pill").textContent.includes("WS Relay"));
  for (const f of ["v9-webcodecs.js", "v9-webrtc-client.js", "v9-media-p2p-ui.js"]) {
    check(`index.html loads /${f}`, html.includes(`/${f}`));
  }
  const cssText = readFileSync(join(ROOT, "apps/controller/v9-styles.css"), "utf8");
  check("v9-styles.css is substantial (>4KB)", cssText.length > 4000, `${cssText.length} bytes`);
  check("v9-styles.css covers hud/badge/waterfall/pill surfaces",
    cssText.includes(".v9-media-p2p-hud") && cssText.includes(".v9-path-badge") &&
    cssText.includes(".v9-g2g-waterfall") && cssText.includes(".v9-pill.is-ok") &&
    cssText.includes("backdrop-filter"));

  // ------------------------------------------------------------------
  section("Load all frontend scripts (index.html order)");
  const loadErrors = [];
  for (const file of ["decoder.js", "rtc.js", "tools.js", "v3-pro.js", "v4-pro.js", "v6-annotate.js", "v6-uu-ux.js", "v7-collab.js", "v7-replay-ui.js", "v7-qos-relay.js", "v8-bridge.js", "v8-file-manager.js", "v8-terminal-mux.js", "v9-webcodecs.js", "v9-webrtc-client.js", "v9-media-p2p-ui.js"]) {
    try { evalClassic(file); } catch (e) { loadErrors.push(`${file}: ${e && e.message}`); }
  }
  const esMods = {};
  for (const file of ["v8-fleet-wall.js", "v8-guest-assist.js", "v8-watermark.js", "v8-keymap-studio.js", "v8-pro-controls.js"]) {
    try {
      esMods[file] = await import(pathToFileURL(join(ROOT, "apps/controller", file)).href + "?ui-v9-test=1");
    } catch (e) { loadErrors.push(`${file}: ${e && e.message}`); }
  }
  if (esMods["v8-fleet-wall.js"]) win.YoYoFleetWallV8 = esMods["v8-fleet-wall.js"].YoYoFleetWallV8;
  if (esMods["v8-guest-assist.js"]) win.YoYoGuestAssistV8 = esMods["v8-guest-assist.js"].YoYoGuestAssistV8;
  if (esMods["v8-watermark.js"]) win.YoYoViewportV8 = esMods["v8-watermark.js"].YoYoViewportV8;
  if (esMods["v8-keymap-studio.js"]) {
    win.YoYoKeymapStudioV8 = esMods["v8-keymap-studio.js"].KeymapStudioV2;
    win.YoYoKeymapV8 = esMods["v8-keymap-studio.js"].default;
  }
  if (esMods["v8-pro-controls.js"]) {
    win.YoYoProControlsV8 = esMods["v8-pro-controls.js"].ProControlsV8;
    win.YoYoProV8 = esMods["v8-pro-controls.js"].default;
  }
  // app.js keeps `state` in module scope; append a same-scope capture so the
  // test can assert the live state.v9 bindings app.js itself proves via the
  // DOM (HUD render, pill, roomId sync) without touching production code.
  try { evalClassic("app.js", "\n;window.__yoyoState = state;\n"); } catch (e) { loadErrors.push(`app.js: ${e && e.message}`); }
  check("every classic + ES-module + app.js loads without throwing", loadErrors.length === 0, loadErrors.join(" | "));
  jsErrors.push(...loadErrors);
  for (const g of ["YoYoDecoder", "YoYoWebCodecsV9", "YoYoWebRtcV9", "YoYoMediaP2pV9"]) {
    check(`window.${g} global exposed`, !!win[g], typeof win[g]);
  }
  check("YoYoWebCodecsV9.WebCodecsPipeline is a constructor", typeof win.YoYoWebCodecsV9?.WebCodecsPipeline === "function");
  check("YoYoWebRtcV9.WebRtcP2pClient is a constructor", typeof win.YoYoWebRtcV9?.WebRtcP2pClient === "function");
  check("YoYoMediaP2pV9.MediaP2pHudV9 is a constructor", typeof win.YoYoMediaP2pV9?.MediaP2pHudV9 === "function");

  const appState = () => win.__yoyoState;

  section("3. app.js binds state.v9.hud / webcodecs / webrtc cleanly");
  await waitFor("state.v9 fully bound", () => {
    const v9 = appState()?.v9;
    return v9 && v9.hud && v9.webcodecs && v9.webrtc ? v9 : null;
  }, 15000);
  const v9bound = appState().v9;
  check("state.v9.hud bound (MediaP2pHudV9 instance)", !!v9bound.hud && typeof v9bound.hud.handleMessage === "function");
  check("state.v9.webcodecs bound (pipeline w/ decode alias)",
    !!v9bound.webcodecs && typeof v9bound.webcodecs.decode === "function" && typeof v9bound.webcodecs.decodeFrame === "function");
  check("state.v9.webrtc bound (client w/ handleSignal)",
    !!v9bound.webrtc && typeof v9bound.webrtc.handleSignal === "function" && typeof v9bound.webrtc.start === "function");
  check("HUD rendered into #v9-media-p2p-root by app.js binding",
    !!within($("#v9-media-p2p-root"), "[data-media-p2p-hud]"));
  check("pill reflects bound ws_relay default after bind",
    $("#v9-p2p-pill").getAttribute("data-active-path") === "ws_relay" &&
    $("#v9-p2p-pill").textContent.includes("WS Relay"));
  // Pre-session (no WS room yet, client not started): the HUD badge must
  // deterministically default to the WS relay path.
  check("HUD badge defaults to WS Relay (pre-session)",
    within($("#v9-media-p2p-root"), "[data-path-badge]")?.getAttribute("data-active-path") === "ws_relay" &&
    within($("#v9-media-p2p-root"), "[data-path-badge]")?.textContent === "WS Relay",
    `badge=${within($("#v9-media-p2p-root"), "[data-path-badge]")?.textContent} path=${within($("#v9-media-p2p-root"), "[data-path-badge]")?.getAttribute("data-active-path")}`);

  // ------------------------------------------------------------------
  section("Login through the real form + live session (real server/agent)");
  await waitFor("server health", async () => (await fetch(`${BASE}/api/health`)).ok, 90000);
  await fetch(`${BASE}/api/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  const login = await fetch(`${BASE}/api/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }).then((r) => r.json());
  const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${login.token}` };
  const agent = spawn(process.execPath, [
    join(ROOT, "packages/agent/src/index.ts"),
    "--server", `ws://127.0.0.1:${PORT}`, "--user", USER, "--pass", PASS,
    "--name", "V9-UU-Host", "--capture", "synthetic", "--codec", "tile",
  ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  procs.push(agent);
  agent.stderr?.on("data", (d) => console.error(`  [agent] ${String(d).trim().slice(0, 300)}`));
  server.stderr?.on("data", (d) => console.error(`  [server] ${String(d).trim().slice(0, 300)}`));
  const device = await waitFor("agent online", async () => {
    const d = await fetch(`${BASE}/api/devices`, { headers: authHeaders }).then((r) => r.json());
    return (d.devices || []).find((x) => x.online && x.name === "V9-UU-Host");
  }, 90000);

  $("#login-username").value = USER;
  $("#login-password").value = PASS;
  $("#login-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  const card = await waitFor("device card", () => {
    const el = [...$("#device-list")?.querySelectorAll(".device-card") || []].find((c) => c.textContent.includes("V9-UU-Host"));
    if (!el) {
      const errEl = $("#login-error");
      if (errEl && !errEl.hidden && errEl.textContent && !globalThis.__v9LoginErrLogged) {
        globalThis.__v9LoginErrLogged = true;
        console.error(`  [diag] login-error visible: ${errEl.textContent}`);
      }
    }
    return el;
  }, 90000);
  check("device card rendered after real-form login", !!card);
  card.querySelector("button").click();
  await waitFor("session active", () => !$("#view-session").hidden && $("#session-overlay").hidden, 30000);
  await waitFor("frames rendered", () => frames.length >= 2, 30000);
  check("live session streaming frames from real agent", frames.length >= 2, `${frames.length} frames`);

  const roomId = appState()?.roomId;
  check("session roomId captured for v9 assertions", typeof roomId === "string" && roomId.length > 0, String(roomId));
  check("hud roomId synced to session room",
    appState().v9.hud.roomId === roomId && appState().v9.hud.getState().roomId === roomId);
  check("webrtc roomId synced + started for the room",
    appState().v9.webrtc.roomId === roomId && appState().v9._webrtcStartedRoom === roomId);
  check("app-bound webrtc created a peer connection on session start",
    !!appState().v9.webrtc.pc && MockPC.instances.includes(appState().v9.webrtc.pc));

  // Drawer + HUD render proof.
  $('[data-drawer="p2p-v9"]').click();
  check("p2p-v9 drawer tab opens #drawer-p2p-v9", $("#drawer-p2p-v9").hidden === false);
  const hudRoot = $("#v9-media-p2p-root");
  check("HUD renders all 4 sections (p2p/codec/g2g/host)",
    JSON.stringify(all(hudRoot, "[data-section]").map((s) => s.getAttribute("data-section"))) ===
    JSON.stringify(["p2p", "codec", "g2g", "host"]));
  // Live-server race note: the real agent answers our outbound
  // pipeline/hdr/failover messages (echoes) and the app-bound client's
  // 500ms stats poller re-derives path state from PC stats — either can
  // legitimately overwrite HUD state between awaits. Sections 4-5
  // therefore assert SYNCHRONOUSLY at dispatch/click time (before any WS
  // round-trip can interleave); the strict pre-session default is proven
  // above. Pause the poller for sections 4-5; section 7 drives
  // pollStats() and the ICE-state failover explicitly. Test-harness
  // control only — production wiring keeps the poller running.
  appState().v9.webrtc.stopStatsPolling();

  // ------------------------------------------------------------------
  section("4. Inbound v9 messages update HUD & #v9-p2p-pill live");
  inject({ v: 1, type: "rtc.state", roomId, state: "connected", activePath: "p2p_direct",
    selectedPair: { localType: "host", remoteType: "srflx", protocol: "udp", rttMs: 6.5 } });
  await sleep(30);
  check("rtc.state -> pill Direct P2P (data-active-path=p2p_direct)",
    $("#v9-p2p-pill").getAttribute("data-active-path") === "p2p_direct" &&
    $("#v9-p2p-pill").textContent.includes("Direct P2P"),
    `${$("#v9-p2p-pill").textContent} / ${$("#v9-p2p-pill").getAttribute("data-active-path")}`);
  check("rtc.state -> HUD badge Direct P2P + selected pair + connected",
    within(hudRoot, "[data-path-badge]")?.textContent === "Direct P2P" &&
    /host ↔ srflx/.test(hudRoot.textContent) && /connected/.test(hudRoot.textContent));

  inject({ v: 1, type: "rtc.stats", roomId, rttMs: 18, jitterMs: 2.5, lossPct: 0.4,
    bitrateKbps: 4500, bytesSent: 100, bytesReceived: 200, packetsLost: 3,
    candidateType: "relay", activePath: "turn_relay", timestamp: 1700000001000 });
  await sleep(30);
  check("rtc.stats -> pill TURN Relay",
    $("#v9-p2p-pill").getAttribute("data-active-path") === "turn_relay" &&
    $("#v9-p2p-pill").textContent.includes("TURN Relay"));
  check("rtc.stats -> HUD rtt/loss/bitrate readouts",
    /18 ms/.test(within(hudRoot, "[data-rtt]")?.textContent ?? "") &&
    /0\.4%/.test(within(hudRoot, "[data-loss]")?.textContent ?? "") &&
    /4500 kbps/.test(within(hudRoot, "[data-bitrate]")?.textContent ?? ""));

  inject({ v: 1, type: "media.hw.report", roomId, platform: "linux",
    encoders: [
      { vendor: "nvenc", codec: "h265", pixelFormats: ["nv12", "p010"], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, verified: true },
      { vendor: "vaapi", codec: "av1", pixelFormats: ["nv12"], maxWidth: 1920, maxHeight: 1080, maxFps: 60, hwAccelerated: true, verified: false },
    ],
    decoders: [
      { vendor: "nvdec", codec: "h264", pixelFormats: ["nv12"], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, verified: true },
    ],
    checkedAt: 1700000000000 });
  await sleep(30);
  const encCards = all(hudRoot, "[data-encoder-list] [data-kind='encoder']");
  check("media.hw.report -> 2 encoder cards (nvenc/h265 first, HW+Verified badges)",
    encCards.length === 2 && encCards[0].getAttribute("data-vendor") === "nvenc" &&
    encCards[0].getAttribute("data-codec") === "h265" &&
    !!within(encCards[0], "[data-hw-badge]") && !!within(encCards[0], "[data-verified-badge]"));
  check("media.hw.report -> decoder count 1",
    within(hudRoot, "[data-decoder-list]")?.getAttribute("data-decoder-count") === "1");

  inject({ v: 1, type: "media.g2g.sample", roomId, seq: 42,
    captureMs: 2, encodeMs: 3, packetizeMs: 0.5, networkMs: 1.5, dejitterMs: 0.5,
    decodeMs: 3, renderMs: 2, e2eeMs: 0.5, totalMs: 13, timestamp: 1700000001000 });
  await sleep(30);
  check("media.g2g.sample -> waterfall LAN tier, 13 ms total, 8 stages",
    within(hudRoot, "[data-g2g-waterfall]")?.getAttribute("data-tier") === "lan" &&
    within(hudRoot, "span[data-g2g-total]")?.textContent === "13 ms" &&
    all(hudRoot, "[data-g2g-waterfall] [data-stage]").length === 8);
  inject({ v: 1, type: "media.g2g.sample", roomId, seq: 43,
    captureMs: 10, encodeMs: 20, packetizeMs: 2, networkMs: 40, dejitterMs: 10,
    decodeMs: 15, renderMs: 10, e2eeMs: 3, totalMs: 110, timestamp: 1700000002000 });
  await sleep(30);
  check("media.g2g.sample over SLA -> waterfall tier over",
    within(hudRoot, "[data-g2g-waterfall]")?.getAttribute("data-tier") === "over");

  inject({ v: 1, type: "host.service.status", deviceId: device.id, installed: true, running: true,
    serviceManager: "systemd", autoStart: true, version: "9.0.0", uptimeSec: 90061 });
  await sleep(30);
  const svcCard = within(hudRoot, "[data-service-status]");
  check("host.service.status -> ok tone, Running/systemd/9.0.0/uptime",
    svcCard?.getAttribute("data-service-tone") === "ok" &&
    /Running/.test(svcCard.textContent) && /systemd/.test(svcCard.textContent) &&
    /9\.0\.0/.test(svcCard.textContent) && /1d 1h 1m uptime/.test(svcCard.textContent));

  inject({ v: 1, type: "host.driver.status", deviceId: device.id, platform: "darwin",
    captureBackend: "screencapturekit", inputBackend: "hidapi", audioBackend: "coreaudio", displayBackend: "metal",
    drivers: [
      { name: "yoyo-virtual-display", kind: "display", available: true, version: "1.2.3" },
      { name: "yoyo-mic", kind: "audio", available: false, detail: "permission denied" },
    ] });
  await sleep(30);
  const drvCard = within(hudRoot, "[data-driver-status]");
  check("host.driver.status -> backends named, 2 driver rows (avail/unavail)",
    /screencapturekit/.test(drvCard?.textContent ?? "") && /hidapi/.test(drvCard?.textContent ?? "") &&
    all(drvCard, "[data-driver]").length === 2 && /permission denied/.test(drvCard.textContent));

  inject({ v: 1, type: "host.permissions.report", deviceId: device.id, platform: "darwin",
    screenRecording: "granted", accessibility: "denied", microphone: "unknown", inputDevice: "not_required",
    remediation: ["Open System Settings > Privacy > Accessibility and enable YoYoRemote"] });
  await sleep(30);
  const permCard = within(hudRoot, "[data-permissions]");
  const permRows = all(permCard, "[data-permission]");
  const byKey = new Map(permRows.map((r) => [r.getAttribute("data-permission"), r]));
  check("host.permissions.report -> 4 pills (granted/denied/unknown/not_required)",
    permRows.length === 4 &&
    byKey.get("screenRecording")?.getAttribute("data-status") === "granted" &&
    byKey.get("accessibility")?.getAttribute("data-status") === "denied" &&
    byKey.get("microphone")?.getAttribute("data-status") === "unknown");
  check("host.permissions.report -> remediation tip rendered",
    all(hudRoot, "[data-remediation] li").length === 1 &&
    /Accessibility/.test(all(hudRoot, "[data-remediation] li")[0].textContent));

  // ------------------------------------------------------------------
  section("5. Force Relay / Codec Switch / HDR Toggle emit valid v9 WS messages");
  const hudSentBefore = sent.length;
  const failoversBefore = appState().v9.hud.getState().failoverCount;
  within(hudRoot, '[data-action="force-relay"]').click();
  // Synchronous assertions (no await): the HUD updates + emits inside the
  // click handler, before the live agent can echo anything back over WS.
  const fr = lastSent("rtc.failover");
  check("Force Relay click emits rtc.failover (valid, toPath=turn_relay, manual)",
    !!fr && isV9ControlMessage(fr) && fr.toPath === "turn_relay" && fr.reason === "manual" && fr.roomId === roomId &&
    sent.length === hudSentBefore + 1,
    JSON.stringify(fr));
  check("Force Relay flips HUD badge to TURN Relay + failover count",
    within(hudRoot, "[data-path-badge]")?.textContent === "TURN Relay" &&
    within(hudRoot, "[data-path-badge]")?.getAttribute("data-active-path") === "turn_relay" &&
    appState().v9.hud.getState().failoverCount === failoversBefore + 1 &&
    /Failovers: \d+/.test(within(hudRoot, "[data-failover-count]")?.textContent ?? ""));
  await sleep(30);

  const codecBtn = within(hudRoot, 'button[data-codec="h265"]');
  check("codec switcher renders H.265 button", !!codecBtn && /H\.265/.test(codecBtn.textContent));
  codecBtn.click();
  const sw = lastSent("media.pipeline.switch");
  check("Codec Switch click emits media.pipeline.switch (valid, codec=h265, zeroLatency)",
    !!sw && isV9ControlMessage(sw) && sw.codec === "h265" && sw.zeroLatency === true && sw.roomId === roomId &&
    appState().v9.hud.getState().codec === "h265",
    JSON.stringify(sw));
  await sleep(30);

  const hdrBefore = sent.length;
  within(hudRoot, "[data-hdr-toggle]").click();
  const hdrCfg = sent[hdrBefore];
  const hdrPipe = sent[hdrBefore + 1];
  check("HDR Toggle emits media.hdr.config (valid, enabled, pq_hdr10/bt2020)",
    sent.length === hdrBefore + 2 && !!hdrCfg && isV9ControlMessage(hdrCfg) &&
    hdrCfg.type === "media.hdr.config" && hdrCfg.enabled === true &&
    hdrCfg.transfer === "pq_hdr10" && hdrCfg.colorPrimaries === "bt2020",
    JSON.stringify(hdrCfg));
  check("HDR Toggle emits companion pipeline.switch (valid, bitDepth=10)",
    !!hdrPipe && isV9ControlMessage(hdrPipe) && hdrPipe.type === "media.pipeline.switch" && hdrPipe.bitDepth === 10 &&
    appState().v9.hud.getState().hdrEnabled === true && appState().v9.hud.getState().bitDepth === 10,
    JSON.stringify(hdrPipe));
  check("Retry P2P button present and emits valid rtc.failover to p2p_stun",
    (() => {
      const b = within(hudRoot, '[data-action="retry-p2p"]');
      if (!b) return false;
      const fromBefore = appState().v9.hud.getState().activePath;
      b.click();
      const m = lastSent("rtc.failover");
      return !!m && isV9ControlMessage(m) && m.toPath === "p2p_stun" && m.fromPath === fromBefore &&
        appState().v9.hud.getState().activePath === "p2p_stun";
    })());
  await sleep(30);

  // ------------------------------------------------------------------
  section("decoder.js -> app.js -> WebCodecsPipeline (binary H.265/AV1 legs)");
  const appPipe = appState().v9.webcodecs;
  const decodersBefore = MockVideoDecoder.instances.length;
  const h265Frame = buildFrame(9, { width: 640, height: 360, flags: 1, seq: 501, payload: annexB([19, 32]) });
  activeWs.onmessage({ data: h265Frame.buffer.slice(h265Frame.byteOffset, h265Frame.byteOffset + h265Frame.byteLength) });
  // Synchronous: routeVideoCodecFrameToV9 runs inside decoder.feed() on this
  // very call stack — assert before the live agent's pipeline-switch echo
  // (triggered by section 5) can reset _webcodecsCodec via handleControl.
  check("VIDEO_H265 binary frame via WS configures + feeds app-bound pipeline",
    MockVideoDecoder.instances.length > decodersBefore &&
    appPipe.getStats().codec === "h265" && appPipe.getStats().decodedFrames >= 1 &&
    appPipe.getStats().configured === true &&
    appState().v9._webcodecsCodec === "h265",
    JSON.stringify(appPipe.getStats()));
  const av1Frame = buildFrame(10, { width: 640, height: 360, flags: 1, seq: 502, payload: av1KeyPayload() });
  activeWs.onmessage({ data: av1Frame.buffer.slice(av1Frame.byteOffset, av1Frame.byteOffset + av1Frame.byteLength) });
  check("VIDEO_AV1 binary frame via WS reconfigures app-bound pipeline to av1",
    appPipe.getStats().codec === "av1" && appPipe.getStats().decodedFrames >= 2 &&
    appState().v9._webcodecsCodec === "av1",
    JSON.stringify(appPipe.getStats()));
  await sleep(50);

  // ------------------------------------------------------------------
  section("6. WebCodecsPipeline direct: H.264/H.265/AV1, PLI, leak-freedom");
  MockVideoDecoder.resetStatics();
  const WC = win.YoYoWebCodecsV9;
  let fakeNow = 1000;
  const pliCalls = [];
  const drawCalls = [];
  let throwNextDraw = false;
  const fakeCtx = {
    drawImageCalls: drawCalls,
    drawImage(...args) {
      if (throwNextDraw) { throwNextDraw = false; throw new Error("draw boom"); }
      drawCalls.push(args);
    },
  };
  const fakeCanvas = { width: 0, height: 0, style: {}, getContext() { return fakeCtx; } };
  const pipe = new WC.WebCodecsPipeline({
    canvas: fakeCanvas,
    VideoDecoder: MockVideoDecoder,
    EncodedVideoChunk: MockEncodedVideoChunk,
    now: () => fakeNow,
    onNeedKeyframe: (reason, info) => pliCalls.push({ reason, info }),
  });
  check("pipeline available with injected VideoDecoder", pipe.available === true);
  check("configure h264 returns true + applies prefer-hardware/latency opts",
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 }) === true &&
    MockVideoDecoder.instances[0].configs[0].codec === "avc1.640032" &&
    MockVideoDecoder.instances[0].configs[0].hardwareAcceleration === "prefer-hardware");

  const au = (type, seq, key, payload, extra = {}) => ({
    type, flags: key ? 1 : 0, seq, timestampMs: seq * 16, width: 640, height: 360, payload, ...extra,
  });
  check("H.264 keyframe + delta decode through pipeline",
    pipe.decode(au(4, 1, true, annexB([7, 8, 5]))) === true &&
    pipe.decode(au(4, 2, false, annexB([1]))) === true);
  const dec0 = MockVideoDecoder.instances[0];
  check("H.264 chunks classified key/delta, frames closed exactly once (zero leaks)",
    dec0.chunks[0].type === "key" && dec0.chunks[1].type === "delta" &&
    dec0.frames.length === 2 && totalCloseCalls(dec0) === 2 && dec0.frames.every((f) => f.closed));
  check("decoded frames rendered to canvas2d (drawImage x2, canvas sized)",
    drawCalls.length === 2 && fakeCanvas.width === 640 && fakeCanvas.height === 360);

  throwNextDraw = true;
  const framesBeforeThrow = dec0.frames.length;
  pipe.decode(au(4, 3, false, annexB([1])));
  check("frame still closed when drawImage throws (no leak on render error)",
    dec0.frames.length === framesBeforeThrow + 1 &&
    dec0.frames[dec0.frames.length - 1].closed === true &&
    dec0.frames[dec0.frames.length - 1].closeCalls === 1);

  check("configure h265 + keyframe decode",
    pipe.configure({ codec: "h265", codecString: "hvc1.2.4.L123.B0", width: 640, height: 360 }) === true &&
    pipe.decode(au(9, 4, true, annexB([19]))) === true &&
    pipe.getStats().codec === "h265");
  check("configure av1 + sequence-header decode",
    pipe.configure({ codec: "av1", codecString: "av01.0.08M.10", width: 640, height: 360 }) === true &&
    pipe.decode(au(10, 5, true, av1KeyPayload())) === true &&
    pipe.getStats().codec === "av1");
  check("all direct-pipeline frames closed exactly once across codec switches",
    totalCloseCalls(dec0) === dec0.frames.length && dec0.frames.every((f) => f.closeCalls === 1),
    `${totalCloseCalls(dec0)}/${dec0.frames.length}`);

  // Decode-error PLI: fail the next decoder.decode(), expect onNeedKeyframe.
  MockVideoDecoder.failNextDecode = new Error("hw decode exploded");
  pliCalls.length = 0;
  check("decode() throw -> dropped, decodeErrors=1, awaiting keyframe",
    pipe.decode(au(10, 6, false, new Uint8Array([0x32, 0x01, 0x00]))) === false &&
    pipe.getStats().decodeErrors === 1 && pipe.awaitingKeyframe === true);
  check("decode error triggers PLI (onNeedKeyframe reason=decode-error)",
    pliCalls.length === 1 && pliCalls[0].reason === "decode-error" &&
    /hw decode exploded/.test(String(pliCalls[0].info.error)),
    JSON.stringify(pliCalls));
  fakeNow += 600;
  check("keyframe after decode error heals the pipeline",
    pipe.decode(au(10, 7, true, av1KeyPayload())) === true && pipe.awaitingKeyframe === false);
  // Decoder error callback PLI.
  fakeNow += 600;
  pliCalls.length = 0;
  dec0.emitError("gpu context lost");
  check("decoder error callback triggers PLI (reason=decoder-error) + reset/reconfigure",
    pliCalls.length === 1 && pliCalls[0].reason === "decoder-error" &&
    dec0.resetCalls >= 1 && pipe.awaitingKeyframe === true);
  // HDR tonemap hints.
  const hints = pipe.setHdrConfig({ v: 1, type: "media.hdr.config", enabled: true, transfer: "pq_hdr10", colorPrimaries: "bt2020", tonemapFallback: true });
  check("setHdrConfig(pq_hdr10/bt2020) yields active tonemap hints + colorSpace",
    !!hints && pipe.getTonemapHints().active === true && !!pipe.getTonemapHints().colorSpace);
  pipe.destroy();
  check("destroy closes decoder; decode after destroy returns false without throwing",
    dec0.closed === true && pipe.decode(au(10, 8, true, av1KeyPayload())) === false);
  let destroyThrew = null;
  try { pipe.destroy(); } catch (e) { destroyThrew = e; }
  check("destroy is idempotent", destroyThrew === null);

  // ------------------------------------------------------------------
  section("7. WebRtcP2pClient: dual DataChannels + <50ms make-before-break failover");
  MockPC.instances = [];
  const WR = win.YoYoWebRtcV9;
  const signals = [];
  const relaySent = [];
  const failovers = [];
  const stateEvents = [];
  const wsStub = { readyState: 1, sent: [], send(d) { this.sent.push(typeof d === "string" ? d : String(d)); } };
  const client = new WR.WebRtcP2pClient({
    roomId: "room-v9-ui",
    statsPolling: false,
    RTCPeerConnection: MockPC,
    getSocket: () => wsStub,
    sendSignal: (m) => { signals.push(m); return true; },
    wsRelaySend: (data, plane) => { relaySent.push({ data, plane }); return true; },
    onFailover: (m) => failovers.push(m),
    onState: (m) => stateEvents.push(m),
  });
  check("client supported with injected RTCPeerConnection", client.supported === true);
  client.handleSignal({ v: 1, type: "rtc.ice.config", roomId: "room-v9-ui",
    iceServers: [{ urls: ["stun:stun.example.com:3478"] }], iceTransportPolicy: "all", natType: "full_cone", ttlSec: 3600, issuedAt: 1 });
  client.start("room-v9-ui");
  await sleep(0); await sleep(0);
  const pc = MockPC.instances[0];
  check("start() creates exactly one peer connection", !!pc && MockPC.instances.length === 1);
  check("dual DataChannels: yoyo-media {ordered:false,maxRetransmits:0} + yoyo-ctrl {ordered:true}",
    pc.channels.length === 2 &&
    pc.channels[0].label === "yoyo-media" && pc.channels[0].opts.ordered === false && pc.channels[0].opts.maxRetransmits === 0 &&
    pc.channels[1].label === "yoyo-ctrl" && pc.channels[1].opts.ordered === true &&
    client.mediaChannel === pc.channels[0] && client.ctrlChannel === pc.channels[1]);
  const offer = signals.find((s) => s.type === "rtc.offer");
  check("rtc.offer emitted on signaling with v9 shape", !!offer && offer.sdp === "mock-offer-sdp" && offer.roomId === "room-v9-ui");
  pc.simulateCandidate("candidate:9 1 udp 2122260223 10.0.0.2 9 typ host");
  check("local trickle candidate signaled as rtc.candidate",
    signals.some((s) => s.type === "rtc.candidate" && s.candidateType === "host"));

  pc.setConnectionState("connected");
  client.mediaChannel.simulateOpen();
  client.ctrlChannel.simulateOpen();
  pc._stats = makeStatsReport({ localType: "host", remoteType: "host" });
  const stats = await client.pollStats();
  check("pollStats classifies host/host as p2p_direct + emits rtc.stats/state",
    !!stats && stats.activePath === "p2p_direct" && client.activePath === "p2p_direct" &&
    signals.some((s) => s.type === "rtc.stats"));
  check("WS relay standby warm before failover (make-before-break precondition)",
    client.wsStandbyWarm === true);

  // Queue a control message while the ctrl channel is dying, then ICE-drop.
  client.ctrlChannel.close();
  const queuedOk = client.sendControl({ kind: "mouse.down", seq: 42 });
  check("control queued (not dropped) while P2P dying", queuedOk === false && client.pendingControlQueue.length === 1);
  const t0 = Date.now();
  pc.setIceState("disconnected");
  const flipMs = Date.now() - t0;
  check("ICE disconnect flips P2P -> WS relay in <50ms wall clock",
    flipMs < 50 && client.activePath === "ws_relay", `${flipMs}ms`);
  const fo = failovers[0];
  check("rtc.failover reports makeBeforeBreak + switchoverMs < 50",
    !!fo && fo.type === "rtc.failover" && fo.fromPath === "p2p_direct" && fo.toPath === "ws_relay" &&
    fo.makeBeforeBreak === true && fo.switchoverMs < 50 && signals.some((s) => s.type === "rtc.failover"),
    JSON.stringify(fo));
  check("queued control flushed onto WS relay intact after failover",
    client.pendingControlQueue.length === 0 && relaySent.length === 1 &&
    relaySent[0].plane === "ctrl" && relaySent[0].data && relaySent[0].data.seq === 42);
  check("slow-path restartIce attempted after failover", pc.restartCount >= 1);
  client.close();

  // App-bound client (live session): same dual-channel shape + <50ms flip,
  // and the pill must follow the failover through app.js onFailover.
  const appClient = appState().v9.webrtc;
  const appPc = appClient.pc;
  check("app-bound client has dual DataChannels yoyo-media + yoyo-ctrl",
    !!appPc && appPc.channels.length === 2 &&
    appPc.channels[0].label === "yoyo-media" && appPc.channels[0].opts.ordered === false && appPc.channels[0].opts.maxRetransmits === 0 &&
    appPc.channels[1].label === "yoyo-ctrl" && appPc.channels[1].opts.ordered === true);
  check("app-bound client media/ctrl channel refs wired",
    appClient.mediaChannel === appPc.channels[0] && appClient.ctrlChannel === appPc.channels[1]);
  appPc._stats = makeStatsReport({ localType: "host", remoteType: "host", packetsLost: 0, packetsReceived: 100 });
  await appClient.pollStats();
  appPc.setConnectionState("connected");
  const t1 = Date.now();
  appPc.setIceState("disconnected");
  const appFlipMs = Date.now() - t1;
  check("app-bound client make-before-break failover <50ms -> ws_relay",
    appFlipMs < 50 && appClient.activePath === "ws_relay", `${appFlipMs}ms`);
  check("#v9-p2p-pill follows app-bound failover to WS Relay",
    $("#v9-p2p-pill").getAttribute("data-active-path") === "ws_relay" &&
    $("#v9-p2p-pill").textContent.includes("WS Relay"));

  // ------------------------------------------------------------------
  section("Zero uncaught JS errors");
  await sleep(400);
  check("zero JS errors across all modules", jsErrors.length === 0, jsErrors.slice(0, 5).join("\n"));

  win.close();
  const passed = total - failures;
  console.log(`\nV9 UI checks: ${passed}/${total} passed; uncaught JS errors: ${jsErrors.length}`);
  console.log(failures === 0 && jsErrors.length === 0 ? "ALL V9 UI CHECKS PASSED ✅" : `${failures} V9 UI CHECK(S) FAILED ❌`);
  cleanup();
  await sleep(250);
  process.exit(failures === 0 && jsErrors.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("ui-v9-test crashed:", err);
  cleanup();
  process.exit(1);
});
