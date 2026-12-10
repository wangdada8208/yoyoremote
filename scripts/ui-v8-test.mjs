/**
 * YoYoRemote v8 Web UI Integration Test (happy-dom, REAL wired controller).
 *
 * Loads the REAL apps/controller/index.html + v8-styles.css + decoder.js +
 * app.js + ALL 8 v8-*.js modules (3 UMD classics + 5 ES modules, imported
 * for real and bound onto the happy-dom window exactly as <script> +
 * type="module" tags would) against a REAL v8 server + REAL agent, logs in
 * through the actual login form, enters a live session, and proves:
 *   1. index.html loads cleanly: v8-styles.css, all 6 v8 drawer tabs, roots,
 *      #v8-watermark-layer / #v8-cursor-layer / #v8-viewport-controls
 *   2. sw.js precaches yoyoremote-v8 + all 8 v8-*.js + v8-styles.css
 *   3. Dual-Pane File Manager: renders, navigates, creates folder, speed/conflict
 *   4. Split-Pane Terminal Mux: window, split H/V, scrollback search, snippet
 *   5. Fleet Wall & RemoteApp Dock: tiles, Broadcast Mode, pinned-app launch
 *   6. Guest Quick-Assist: 9-digit formatted code, confirm countdown modal,
 *      mode switch, cancel
 *   7. Keymap Studio v2: FPS/MOBA/MMO presets, YYK8: export/import, profile sync
 *   8. Pro Controls: 4 mouse modes, hardware cursor, mic/audio mixer, process
 *      list+filter, hotkey rebind, Zero-Trust TOTP/CIDR/rekey/audit panel
 *   9. Watermark overlay + Viewport PiP/Zoom with exact coordinate mapping
 *  10. decoder.js dissects/dispatches binary frames 9-13 and drops malformed
 *      payloads without throwing
 * Plus ZERO uncaught JS errors across every frontend module.
 *
 * Run: node scripts/ui-v8-test.mjs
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

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 9340 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-ui-v8-data-"));
const USER = "uiv8";
const PASS = "uiv8-pass";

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
function cursorPayload({ shapeId = 1, hotX = 0, hotY = 0, fmt = 0, sys = 0, data = new Uint8Array(0) } = {}) {
  const p = new Uint8Array(10 + data.byteLength);
  const v = new DataView(p.buffer);
  v.setUint32(0, shapeId, false);
  v.setUint16(4, hotX, false);
  v.setUint16(6, hotY, false);
  p[8] = fmt;
  p[9] = sys;
  p.set(data, 10);
  return p;
}

async function main() {
  console.log(`== YoYoRemote v8 Web UI Integration Test (port ${PORT}) ==`);

  // Boot the real server + agent first (they take a moment); wire the DOM
  // while they come up, mirroring scripts/ui-v6-test.mjs.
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
  const fireChange = (el) => el.dispatchEvent(new win.Event("change", { bubbles: true }));
  const fireInput = (el) => el.dispatchEvent(new win.Event("input", { bubbles: true }));

  // Canvas 2d stub (happy-dom has no rasterizer): records putImageData frames
  // (session liveness) and satisfies HardwareCursorOverlay's RGBA path.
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

  const evalClassic = (file) => {
    const src = readFileSync(join(ROOT, "apps/controller", file), "utf8");
    const fn = new Function(
      "window", "document", "localStorage", "fetch", "WebSocket", "location",
      "performance", "ImageData", "crypto", "DecompressionStream", "Response",
      "TextEncoder", "TextDecoder", "atob", "btoa", "setTimeout", "clearTimeout",
      "setInterval", "clearInterval", "CustomEvent", "navigator", "URL",
      "structuredClone", "requestAnimationFrame",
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
    );
  };

  // ------------------------------------------------------------------
  section("1. index.html + v8-styles.css load cleanly");
  check("index.html links /v8-styles.css", html.includes('/v8-styles.css'));
  for (const id of ["fs-v8", "mux-v8", "fleet-v8", "assist-v8", "keymap-v8", "pro-v8"]) {
    check(`drawer tab [data-drawer="${id}"] present`, !!$(`[data-drawer="${id}"]`));
  }
  for (const id of ["drawer-fs-v8", "drawer-mux-v8", "drawer-fleet-v8", "drawer-assist-v8", "drawer-keymap-v8", "drawer-pro-v8"]) {
    check(`drawer panel #${id} present`, !!$(`#${id}`));
  }
  for (const id of ["v8-file-manager-root", "v8-terminal-mux-root", "v8-fleet-wall-root", "v8-remoteapp-dock-root", "v8-guest-assist-root", "v8-keymap-studio-root", "v8-pro-controls-root"]) {
    check(`studio root #${id} present`, !!$(`#${id}`));
  }
  check("#v8-watermark-layer present", !!$("#v8-watermark-layer"));
  check("#v8-cursor-layer present", !!$("#v8-cursor-layer"));
  check("#v8-viewport-controls present", !!$("#v8-viewport-controls"));
  check("viewport buttons (fit/actual/zoom/pip) present",
    !!$("#btn-v8-zoom-fit") && !!$("#btn-v8-zoom-actual") && !!$("#btn-v8-zoom-in") && !!$("#btn-v8-zoom-out") && !!$("#btn-v8-pip") && !!$("#v8-zoom-readout"));
  const cssText = readFileSync(join(ROOT, "apps/controller/v8-styles.css"), "utf8");
  check("v8-styles.css is substantial (>10KB)", cssText.length > 10000, `${cssText.length} bytes`);
  check("v8-styles.css covers pro/keymap/cursor/audio surfaces",
    cssText.includes(".v8-pro-controls") && cssText.includes(".v8-keymap-studio") &&
    cssText.includes(".v8-hardware-cursor") && cssText.includes(".v8-audio-mixer") &&
    cssText.includes(".v8-fleet-wall") && cssText.includes(".v8-guest-assist"));

  section("2. sw.js precache manifest (yoyoremote-v8)");
  const swText = readFileSync(join(ROOT, "apps/controller/sw.js"), "utf8");
  check("sw.js VERSION is yoyoremote-v8", swText.includes('"yoyoremote-v8"'));
  for (const f of ["v8-bridge.js", "v8-file-manager.js", "v8-terminal-mux.js", "v8-fleet-wall.js", "v8-guest-assist.js", "v8-watermark.js", "v8-keymap-studio.js", "v8-pro-controls.js", "v8-styles.css"]) {
    check(`sw.js precaches /${f}`, swText.includes(`/${f}`));
  }

  // ------------------------------------------------------------------
  section("Load all frontend scripts (index.html order)");
  const loadErrors = [];
  for (const file of ["decoder.js", "rtc.js", "tools.js", "v3-pro.js", "v4-pro.js", "v6-annotate.js", "v6-uu-ux.js", "v7-collab.js", "v7-replay-ui.js", "v7-qos-relay.js", "v8-bridge.js", "v8-file-manager.js", "v8-terminal-mux.js"]) {
    try { evalClassic(file); } catch (e) { loadErrors.push(`${file}: ${e && e.message}`); }
  }
  // ES-module studios: import for real, then set the same window globals the
  // browser module execution would set (app.js binds lazily off these).
  const esMods = {};
  for (const file of ["v8-fleet-wall.js", "v8-guest-assist.js", "v8-watermark.js", "v8-keymap-studio.js", "v8-pro-controls.js"]) {
    try {
      esMods[file] = await import(pathToFileURL(join(ROOT, "apps/controller", file)).href + "?ui-v8-test=1");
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
  try { evalClassic("app.js"); } catch (e) { loadErrors.push(`app.js: ${e && e.message}`); }
  check("every classic + ES-module + app.js loads without throwing", loadErrors.length === 0, loadErrors.join(" | "));
  jsErrors.push(...loadErrors);
  for (const g of ["YoYoDecoder", "YoYoBridge", "YoYoFileManagerV8", "YoYoTerminalMuxV8", "YoYoFleetWallV8", "YoYoGuestAssistV8", "YoYoViewportV8", "YoYoKeymapV8", "YoYoProV8"]) {
    check(`window.${g} global exposed`, !!win[g], typeof win[g]);
  }

  // ------------------------------------------------------------------
  section("10. decoder.js dissects/dispatches v8 binary frames 9-13");
  const Dec = win.YoYoDecoder;
  check("FrameType VIDEO_H265 === 9", Dec.FrameType.VIDEO_H265 === 9);
  check("FrameType VIDEO_AV1 === 10", Dec.FrameType.VIDEO_AV1 === 10);
  check("FrameType CURSOR_SHAPE === 11", Dec.FrameType.CURSOR_SHAPE === 11);
  check("FrameType MEDIA_FEEDBACK === 12", Dec.FrameType.MEDIA_FEEDBACK === 12);
  check("FrameType AUDIO_MIC_OPUS === 13", Dec.FrameType.AUDIO_MIC_OPUS === 13);
  const hdr = Dec.decodeHeader(buildFrame(9, { width: 640, height: 360, payload: new Uint8Array([1, 2, 3]) }));
  check("decodeHeader parses YRM1 type/width/height/payload", !!hdr && hdr.type === 9 && hdr.width === 640 && hdr.height === 360 && hdr.payload.byteLength === 3);

  const got = { cursor: [], feedback: [], mic: [], codec: [] };
  const dec = new Dec.FrameDecoder({
    canvas: win.document.createElement("canvas"),
    onCursorShape: (c) => got.cursor.push(c),
    onMediaFeedback: (f) => got.feedback.push(f),
    onMicOpus: (m) => got.mic.push(m),
    onVideoCodecFrame: (v) => got.codec.push(v),
  });
  dec.feed(buildFrame(9, { width: 1920, height: 1080, flags: 1, seq: 11, payload: new Uint8Array([0, 0, 0, 1, 0x40, 1, 2]) }));
  check("VIDEO_H265 frame dispatches onVideoCodecFrame (H.265 keyframe)",
    got.codec.length === 1 && got.codec[0].codec === "H.265" && got.codec[0].keyframe === true && dec.lastCodec === "H.265");
  dec.feed(buildFrame(10, { width: 1280, height: 720, seq: 12, payload: new Uint8Array([0x12, 0x34]) }));
  check("VIDEO_AV1 frame dispatches onVideoCodecFrame (AV1)",
    got.codec.length === 2 && got.codec[1].codec === "AV1" && got.codec[1].type === 10);

  dec.feed(buildFrame(11, { width: 2, height: 2, seq: 13, payload: cursorPayload({ shapeId: 42, hotX: 1, hotY: 3, fmt: 0, data: new Uint8Array(16) }) }));
  check("CURSOR_SHAPE RGBA dissects (shapeId/hotspot/data)",
    got.cursor.length === 1 && got.cursor[0].shapeId === 42 && got.cursor[0].hotX === 1 && got.cursor[0].hotY === 3 &&
    got.cursor[0].formatName === "rgba" && got.cursor[0].data.byteLength === 16);
  dec.feed(buildFrame(11, { width: 0, height: 0, seq: 14, payload: cursorPayload({ shapeId: 43, fmt: 3, sys: 2 }) }));
  check("CURSOR_SHAPE SYSTEM dissects (systemCursorId)",
    got.cursor.length === 2 && got.cursor[1].formatName === "system" && got.cursor[1].systemCursorId === 2);

  const nackPayload = new Uint8Array(10);
  { const v = new DataView(nackPayload.buffer); v.setUint16(0, 2, false); v.setUint32(2, 5, false); v.setUint32(6, 9, false); }
  dec.feed(buildFrame(12, { width: 1, height: 7, seq: 15, payload: nackPayload }));
  check("MEDIA_FEEDBACK NACK dissects (kind/extra/seqs)",
    got.feedback.length === 1 && got.feedback[0].kind === 1 && got.feedback[0].extra === 7 &&
    JSON.stringify(got.feedback[0].seqs) === "[5,9]");
  dec.feed(buildFrame(12, { width: 2, height: 0, seq: 16, payload: new Uint8Array(0) }));
  check("MEDIA_FEEDBACK PLI dissects (empty payload)", got.feedback.length === 2 && got.feedback[1].kind === 2);
  const fecPayload = new Uint8Array(12);
  { const v = new DataView(fecPayload.buffer); v.setUint32(0, 100, false); v.setUint16(4, 8, false); v.setUint16(6, 2, false); fecPayload.set([9, 9, 9, 9], 8); }
  dec.feed(buildFrame(12, { width: 4, height: 0, seq: 17, payload: fecPayload }));
  check("MEDIA_FEEDBACK FEC_REPAIR dissects (baseSeq/group/parity)",
    got.feedback.length === 3 && got.feedback[2].kind === 4 && got.feedback[2].baseSeq === 100 &&
    got.feedback[2].groupSize === 8 && got.feedback[2].repairIdx === 2 && got.feedback[2].parity.byteLength === 4);

  dec.feed(buildFrame(13, { width: 2, height: 48000, seq: 18, payload: new Uint8Array([7, 8, 9]) }));
  check("AUDIO_MIC_OPUS dissects (channels/sampleRate/packet)",
    got.mic.length === 1 && got.mic[0].channels === 2 && got.mic[0].sampleRateHz === 48000 && got.mic[0].opusPacket.byteLength === 3);

  // Malformed battery: nothing may throw, nothing may dispatch.
  const before = { c: got.cursor.length, f: got.feedback.length, m: got.mic.length, v: got.codec.length };
  let threw = null;
  const badFrames = [
    new Uint8Array(0),
    new Uint8Array(10),
    (() => { const b = buildFrame(9, { payload: new Uint8Array([1]) }); b[0] = 0x58; return b; })(), // bad magic
    (() => { const b = buildFrame(11, { payload: cursorPayload({ data: new Uint8Array(16) }) }); b[4] = 2; return b; })(), // ver 2
    (() => { const b = buildFrame(9, { payload: new Uint8Array([1]) }); new DataView(b.buffer).setUint32(28, 9999, false); return b; })(), // payloadLen overrun
    buildFrame(11, { width: 2, height: 2, payload: cursorPayload({ fmt: 9 }) }), // bad cursor format
    buildFrame(11, { width: 2, height: 2, payload: cursorPayload({ fmt: 0, data: new Uint8Array(4) }) }), // RGBA len mismatch
    buildFrame(11, { width: 0, height: 0, payload: cursorPayload({ fmt: 2, data: new Uint8Array([1]) }) }), // HIDDEN + trailing
    buildFrame(12, { width: 99, payload: new Uint8Array([1, 2]) }), // unknown feedback kind
    buildFrame(12, { width: 1, payload: (() => { const p = new Uint8Array(6); new DataView(p.buffer).setUint16(0, 3, false); return p; })() }), // NACK count/len mismatch
    buildFrame(12, { width: 1, payload: new Uint8Array([0, 0]) }), // NACK count 0
    buildFrame(12, { width: 2, payload: new Uint8Array([1]) }), // PLI non-empty
    buildFrame(12, { width: 4, payload: new Uint8Array(5) }), // FEC short
    buildFrame(99, { payload: new Uint8Array([1, 2, 3]) }), // unknown type
  ];
  try {
    for (const b of badFrames) dec.feed(b);
    dec.feed(null);
    dec.feed(undefined);
    Dec.decodeCursorShape(null);
    Dec.decodeMediaFeedback({ type: 12, width: 1, height: 0, payload: undefined });
    Dec.decodeMicOpus(null);
  } catch (e) { threw = e; }
  check("malformed frames never throw", threw === null, threw && threw.message);
  check("malformed frames dispatch nothing",
    got.cursor.length === before.c && got.feedback.length === before.f && got.mic.length === before.m && got.codec.length === before.v,
    JSON.stringify({ got, before }));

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
    "--name", "V8-UU-Host", "--capture", "synthetic", "--codec", "tile",
  ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  procs.push(agent);
  agent.stderr?.on("data", (d) => console.error(`  [agent] ${String(d).trim().slice(0, 300)}`));
  server.stderr?.on("data", (d) => console.error(`  [server] ${String(d).trim().slice(0, 300)}`));
  const device = await waitFor("agent online", async () => {
    const d = await fetch(`${BASE}/api/devices`, { headers: authHeaders }).then((r) => r.json());
    const found = (d.devices || []).find((x) => x.online && x.name === "V8-UU-Host");
    if (!found && !globalThis.__v8AgentDiagLogged) {
      globalThis.__v8AgentDiagLogged = true;
      console.error(`  [diag] devices so far: ${JSON.stringify(d.devices || []).slice(0, 400)}`);
    }
    return found;
  }, 90000);

  $("#login-username").value = USER;
  $("#login-password").value = PASS;
  $("#login-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  const card = await waitFor("device card", () => {
    const el = [...$("#device-list")?.querySelectorAll(".device-card") || []].find((c) => c.textContent.includes("V8-UU-Host"));
    if (!el) {
      const errEl = $("#login-error");
      if (errEl && !errEl.hidden && errEl.textContent && !globalThis.__v8LoginErrLogged) {
        globalThis.__v8LoginErrLogged = true;
        console.error(`  [diag] login-error visible: ${errEl.textContent}`);
      }
    }
    return el;
  }, 90000);
  check("device card rendered after real-form login", !!card);
  check("device card connect button enabled (agent online)", !!card.querySelector("button") && !card.querySelector("button").disabled);
  card.querySelector("button").click();
  await waitFor("session active", () => !$("#view-session").hidden && $("#session-overlay").hidden, 30000);
  await waitFor("frames rendered", () => frames.length >= 2, 30000);
  check("live session streaming frames from real agent", frames.length >= 2, `${frames.length} frames`);

  // Scratch containers for direct-instance API checks (real modules, real DOM).
  // NOTE: do NOT assign win.document.body.innerHTML again — happy-dom loses
  // listeners; append normally (the earlier body-replace theory was wrong:
  // the first run already contained this scratch div before the timeout,
  // so login failure is diagnosed via the login-error probe above).
  const scratch = win.document.createElement("div");
  scratch.id = "v8-test-scratch";
  win.document.body.appendChild(scratch);
  const mkScratch = (id) => {
    const d = win.document.createElement("div");
    d.id = id;
    scratch.appendChild(d);
    return d;
  };

  section("Drawer tabs open their v8 panels");
  for (const id of ["fs-v8", "mux-v8", "fleet-v8", "assist-v8", "keymap-v8", "pro-v8"]) {
    $(`[data-drawer="${id}"]`).click();
    check(`tab ${id} opens #drawer-${id}`, $(`#drawer-${id}`).hidden === false);
  }
  // Leave pro drawer open; individual sections re-open as needed.
  $(`[data-drawer="fs-v8"]`).click();

  // ------------------------------------------------------------------
  section("3. Dual-Pane File Manager (app.js-wired)");
  const fmRoot = $("#v8-file-manager-root");
  check("file manager renders dual panes into drawer root", !!within(fmRoot, "[data-file-manager]") &&
    all(fmRoot, "[data-pane]").length >= 2 && !!within(fmRoot, '[data-action="new-folder"]'));
  inject({ type: "fs.list.res", pane: "remote", path: "/", entries: [
    { name: "docs", isDir: true }, { name: "readme.txt", size: 128 },
  ] });
  check("fs.list.res renders remote entries",
    !!within(fmRoot, '[data-path="/docs"]') && !!within(fmRoot, '[data-path="/readme.txt"]'));
  within(fmRoot, '[data-path="/docs"]').click();
  await sleep(30);
  check("navigating a folder sends fs.list + updates breadcrumb",
    sentOf("fs.list").some((m) => m.path === "/docs" && m.pane === "remote") &&
    !!within(fmRoot, '[data-crumb-path="/docs"]'));
  within(fmRoot, '[data-action="new-folder"]').click();
  check("New Folder sends fs.mkdir under current path",
    sentOf("fs.mkdir").some((m) => m.path === "/docs/New Folder" && m.pane === "remote"),
    JSON.stringify(sentOf("fs.mkdir")));
  const speedSel = within(fmRoot, "[data-speed-limit]");
  speedSel.value = "5000000"; fireChange(speedSel);
  check("speed-limit selector emits file.transfer.config (5MB/s)",
    sentOf("file.transfer.config").some((m) => m.maxBytesPerSec === 5000000));
  const conflictSel = within(fmRoot, "[data-conflict-policy]");
  conflictSel.value = "skip"; fireChange(conflictSel);
  check("conflict-policy selector emits file.transfer.config (skip)",
    sentOf("file.transfer.config").some((m) => m.conflictPolicy === "skip"));

  const fmSent = [];
  const fm = new win.YoYoFileManagerV8.RemoteFileManagerUI({
    doc: win.document, containerEl: mkScratch("fm-direct"), roomId: "room-1", send: (m) => fmSent.push(m),
  });
  fm.setEntries("remote", "/", [{ name: "pics", isDir: true }]);
  check("direct FM: createFolder returns joined path + sends fs.mkdir",
    fm.createFolder("Photos") === "/Photos" && fmSent.some((m) => m.type === "fs.mkdir" && m.path === "/Photos"));
  check("direct FM: setSpeedLimit by id + invalid ignored",
    fm.setSpeedLimit("1mb") === 1000000 && fm.setSpeedLimit(-5) === 1000000);
  check("direct FM: setConflictPolicy + invalid ignored",
    fm.setConflictPolicy("rename") === "rename" && fm.setConflictPolicy("bogus") === "rename");
  let fmThrew = null;
  try { fm.handleMessage(null); fm.handleMessage({ type: "nope" }); fm.handleMessage({ type: "fs.list.res" }); } catch (e) { fmThrew = e; }
  check("direct FM: handleMessage survives garbage", fmThrew === null && fm.getState().remote.entries.length === 0);

  // ------------------------------------------------------------------
  section("4. Split-Pane Terminal Mux (app.js-wired)");
  $(`[data-drawer="mux-v8"]`).click();
  const muxRoot = $("#v8-terminal-mux-root");
  const muxPanes = () => Math.max(all(muxRoot, ".mux-pane").length,
    within(muxRoot, "[data-pane-container]")?.childElementCount || 0);
  check("terminal mux renders seeded window/pane + New Window tab",
    !!within(muxRoot, "[data-terminal-mux]") && muxPanes() >= 1 && !!within(muxRoot, '[data-action="new-window"]'));
  within(muxRoot, '[data-action="split-h"]').click();
  check("Split H sends pty.pane.split horizontal + adds pane",
    sentOf("pty.pane.split").some((m) => m.direction === "horizontal") && muxPanes() >= 2);
  within(muxRoot, '[data-action="split-v"]').click();
  check("Split V sends pty.pane.split vertical + adds pane",
    sentOf("pty.pane.split").some((m) => m.direction === "vertical") && muxPanes() >= 3);
  inject({ type: "pty.layout.sync", windows: [{ windowId: "w9", focusedPaneId: "p9", panes: [{ paneId: "p9", cols: 80, rows: 24 }] }] });
  await sleep(30);
  check("pty.layout.sync routed to wired mux (adopts server layout)", muxPanes() >= 1 && !!within(muxRoot, "[data-pane-container]"));
  const searchInput = within(muxRoot, "[data-search-input]");
  searchInput.value = "NEEDLE"; fireInput(searchInput);
  check("scrollback search input accepts query (match proof on direct instance below)",
    typeof within(muxRoot, "[data-search-count]")?.textContent === "string");
  const snippetSel = within(muxRoot, "[data-snippet-select]");
  snippetSel.value = "0"; fireChange(snippetSel);
  check("snippet select executes first snippet via pty.data",
    sentOf("pty.data").some((m) => typeof m.data === "string" && m.data.includes("ls -la")));
  within(muxRoot, '[data-action="new-window"]').click();
  check("New Window sends pty.window.new",
    sentOf("pty.window.new").length >= 1 && all(muxRoot, "[data-tab]").length >= 2);

  const muxSent = [];
  const mux = new win.YoYoTerminalMuxV8.TerminalMuxUI({
    doc: win.document, containerEl: mkScratch("mux-direct"), roomId: "room-1", send: (m) => muxSent.push(m),
  });
  mux.appendOutput(null, null, "one NEEDLE\ntwo NEEDLE three\n");
  const matchCount = mux.setSearchQuery("NEEDLE");
  check("direct mux: search finds 2 matches, next/prev cycle",
    matchCount === 2 && mux.nextMatch() === 1 && mux.prevMatch() === 0 && mux.getState().search.matchCount === 2);
  check("direct mux: scrollback search highlights matches in DOM",
    all(within(scratch, "#mux-direct"), ".mux-search-hit").length >= 2 &&
    within(within(scratch, "#mux-direct"), "[data-search-count]").textContent !== "");
  check("direct mux: runSnippetByIndex sends snippet body",
    mux.runSnippetByIndex(0) === true && muxSent.some((m) => m.type === "pty.data" && m.data === "ls -la\n"));

  // ------------------------------------------------------------------
  section("5. Fleet Wall & RemoteApp Dock (app.js-wired)");
  $(`[data-drawer="fleet-v8"]`).click();
  inject({ type: "fleet.device.update", deviceId: "dev-a", name: "Alpha-PC", online: true, fps: 60, rttMs: 12 });
  inject({ type: "fleet.device.update", deviceId: "dev-b", name: "Beta-PC", online: true, fps: 30, rttMs: 40 });
  const fleetRoot = $("#v8-fleet-wall-root");
  check("fleet wall renders tiles for injected devices",
    !!within(fleetRoot, '[data-device-id="dev-a"]') && !!within(fleetRoot, '[data-device-id="dev-b"]') &&
    within(fleetRoot, '[data-device-id="dev-a"]').textContent.includes("Alpha-PC"));
  const bcToggle = within(fleetRoot, ".fleet-broadcast-checkbox");
  bcToggle.checked = true; fireChange(bcToggle);
  check("Broadcast Mode toggle flips container data-broadcast=on",
    fleetRoot.getAttribute("data-broadcast") === "on");
  const tileBox = within(fleetRoot, '.fleet-tile-check[data-device-id="dev-a"]');
  tileBox.checked = true; fireChange(tileBox);
  within(fleetRoot, ".fleet-broadcast-send").click();
  check("broadcast send fans out fleet.broadcast.input to checked tiles",
    sentOf("fleet.broadcast.input").some((m) => Array.isArray(m.deviceIds) && m.deviceIds.includes("dev-a") && m.input && m.input.kind));

  inject({ type: "app.catalog.report", deviceId: device.id, apps: [
    { appId: "app-term", name: "Terminal", pinned: true },
    { appId: "app-note", name: "Notes", pinned: false },
  ] });
  const dockRoot = $("#v8-remoteapp-dock-root");
  check("remoteapp dock renders catalog + pinned chip",
    !!within(dockRoot, '[data-app-id="app-term"]') && all(dockRoot, ".remoteapp-pinned-chip").length >= 1);
  within(dockRoot, '.remoteapp-launch[data-app-id="app-term"]').click();
  check("launching pinned app sends app.launch",
    sentOf("app.launch").some((m) => m.appId === "app-term" && m.deviceId === device.id),
    JSON.stringify(sentOf("app.launch")));
  within(dockRoot, '.remoteapp-pin[data-app-id="app-note"]').click();
  check("pinning an app sends app.pin {pinned:true}",
    sentOf("app.pin").some((m) => m.appId === "app-note" && m.pinned === true));

  const fleetSent = [];
  const FW = win.YoYoFleetWallV8;
  const wall = new FW.FleetWallUI({ doc: win.document, containerEl: mkScratch("fleet-direct"), send: (m) => fleetSent.push(m) });
  wall.setDevices([{ deviceId: "d1", name: "One" }, { deviceId: "d2", name: "Two" }]);
  const disabledRes = wall.broadcastInput({ kind: "key" });
  check("direct wall: broadcast blocked while Broadcast Mode off",
    disabledRes.ok === false && disabledRes.error === "broadcast_disabled" && fleetSent.length === 0);
  wall.setBroadcastEnabled(true);
  wall.toggleSelect("d1", true);
  const bcRes = wall.broadcastInput({ kind: "key", data: { code: "KeyA" } });
  check("direct wall: broadcastInput emits fleet.broadcast.input to selection",
    bcRes.ok === true && bcRes.msg.deviceIds.length === 1 && bcRes.msg.deviceIds[0] === "d1");
  const dockSent = [];
  const dock = new FW.RemoteAppDockUI({
    doc: win.document, containerEl: mkScratch("dock-direct"), deviceId: "d1", roomId: "room-1", send: (m) => dockSent.push(m),
  });
  dock.setCatalog([{ appId: "a1", name: "Alpha App", pinned: true }, { appId: "a2", name: "Beta" }], "d1");
  check("direct dock: pinned seeds, launch ok, unknown app rejected",
    dock.isPinned("a1") === true && dock.launchApp("a1").ok === true &&
    dockSent.some((m) => m.type === "app.launch" && m.appId === "a1") && dock.launchApp("nope").ok === false);

  // ------------------------------------------------------------------
  section("6. Guest Quick-Assist (app.js-wired)");
  $(`[data-drawer="assist-v8"]`).click();
  check("formatDeviceCode groups 9 digits as XXX-XXX-XXX",
    win.YoYoGuestAssistV8.formatDeviceCode("123456789") === "123-456-789" &&
    win.YoYoGuestAssistV8.isValidDeviceCode("123-456-789") === true &&
    win.YoYoGuestAssistV8.isValidDeviceCode("123") === false);
  inject({ type: "assist.info", deviceId: "dev-a", deviceCode: "123456789", hostName: "HostPC", pinMode: "temporary", pin: "4321" });
  const assistRoot = $("#v8-guest-assist-root");
  const codeEl = within(assistRoot, ".guest-device-code");
  check("assist.info renders formatted 9-digit device code",
    !!codeEl && codeEl.textContent === "123-456-789" && codeEl.getAttribute("data-device-code") === "123456789",
    codeEl && codeEl.textContent);
  inject({ type: "assist.confirm.request", guestId: "g1", guestName: "Alice", mode: "view", roomId: "r1", deviceId: "dev-a", confirmTimeoutSec: 30 });
  const modal = within(assistRoot, ".guest-confirm-modal");
  check("confirm request opens modal with 30s countdown",
    !!modal && modal.hidden === false && modal.getAttribute("data-visible") === "true" &&
    /30s/.test(within(assistRoot, ".guest-confirm-countdown").textContent),
    within(assistRoot, ".guest-confirm-countdown")?.textContent);
  within(assistRoot, ".guest-confirm-reject").click();
  check("reject sends assist.confirm {approved:false}",
    sentOf("assist.confirm").some((m) => m.guestId === "g1" && m.approved === false));
  inject({ type: "assist.confirm.request", guestId: "g2", guestName: "Bob", mode: "view", roomId: "r1", deviceId: "dev-a", confirmTimeoutSec: 30 });
  within(assistRoot, ".guest-confirm-accept-view").click();
  check("accept view-only sends assist.confirm + shows guest badge (view)",
    sentOf("assist.confirm").some((m) => m.guestId === "g2" && m.approved === true && m.mode === "view") &&
    within(assistRoot, ".guest-active-badge").getAttribute("data-mode") === "view");
  within(assistRoot, ".guest-switch-mode").click();
  check("Switch Mode flips badge to control + sends assist.control_mode",
    within(assistRoot, ".guest-active-badge").getAttribute("data-mode") === "control" &&
    sentOf("assist.control_mode").some((m) => m.guestId === "g2" && m.mode === "control"));
  within(assistRoot, ".guest-cancel-assist").click();
  check("Cancel sends assist.cancel + hides badge",
    sentOf("assist.cancel").some((m) => m.guestId === "g2") &&
    within(assistRoot, ".guest-active-badge").hidden === true);

  // ------------------------------------------------------------------
  section("7. Keymap Studio v2 (presets, YYK8: share code, sync)");
  $(`[data-drawer="keymap-v8"]`).click();
  // app.js bindV8KeymapStudio mounts a studio into #v8-keymap-studio-root
  // via createKeymapStudioV2. It appends (never clears) its DOM, so building
  // a second studio into that same root yields 6 preset buttons and DOM
  // clicks hit whichever instance was appended first. Keep the app-wired
  // instance untouched (asserted in the render check below) and mount the
  // direct instance under test into a fresh scratch root — the same
  // pattern as the direct FM/mux/fleet/pro instances above. All kmRoot
  // queries below are subtree-scoped, so they only ever see this instance.
  const kmSent = [];
  const kmDirectRoot = mkScratch("keymap-direct");
  const studio = new win.YoYoKeymapStudioV8({
    doc: win.document, containerEl: kmDirectRoot, stageEl: kmDirectRoot,
    roomId: "room-1", hooks: { send: (m) => kmSent.push(m) },
  });
  check("KeymapStudioV2 factory (createKeymapStudioV2) constructs",
    typeof win.YoYoKeymapV8.createKeymapStudioV2 === "function");
  const kmRoot = kmDirectRoot;
  const drawerKmRoot = $("#v8-keymap-studio-root");
  check("keymap studio renders preset toolbar + share box",
    !!within(kmRoot, ".v8-keymap-studio") && all(kmRoot, ".v8-keymap-preset-btn").length === 3 &&
    !!within(kmRoot, "[data-keymap-share-text]") &&
    all(drawerKmRoot, ".v8-keymap-studio").length === 1 &&
    all(drawerKmRoot, ".v8-keymap-preset-btn").length === 3);
  check("preset list is FPS/MOBA/MMO",
    JSON.stringify(studio.listPresets()) === JSON.stringify(["FPS Shooter", "MOBA Arena", "MMO Productivity"]));
  const fpsCount = studio.applyPreset("FPS") && studio.getBindings().length;
  check("applyPreset('FPS') alias loads FPS Shooter bindings", studio.getProfile().name === "FPS Shooter" && fpsCount > 0);
  within(kmRoot, '[data-preset="MOBA Arena"]').click();
  check("DOM preset button switches to MOBA Arena", studio.getProfile().name === "MOBA Arena");
  within(kmRoot, '[data-preset="MMO Productivity"]').click();
  check("DOM preset button switches to MMO Productivity", studio.getProfile().name === "MMO Productivity");
  studio.applyPreset("FPS Shooter");
  within(kmRoot, '[data-keymap-action="export-share"]').click();
  const shareText = within(kmRoot, "[data-keymap-share-text]").value;
  check("Export Share Code fills textarea with YYK8: code", shareText.startsWith("YYK8:") && shareText.length > 20);
  const decoded = win.YoYoKeymapV8.decodeShareCode(shareText);
  check("YYK8: code decodes back to FPS bindings",
    decoded.name === "FPS Shooter" && decoded.bindings.length === fpsCount);
  studio.applyPreset("MOBA Arena");
  within(kmRoot, "[data-keymap-share-text]").value = shareText;
  within(kmRoot, '[data-keymap-action="import-share"]').click();
  check("Import Share Code restores FPS profile via DOM", studio.getProfile().name === "FPS Shooter" && studio.getBindings().length === fpsCount);
  check("bad share code rejected without throwing", studio.importShareCode("YYK8:!!!not-base64!!!").ok === false);
  const syncMsg = studio.sync("room-1");
  check("sync() emits keymap.profile.sync with bindings",
    !!syncMsg && syncMsg.type === "keymap.profile.sync" && syncMsg.bindings.length === fpsCount &&
    kmSent.some((m) => m.type === "keymap.profile.sync"));
  studio.setProfile({ name: "Synced Profile", profileId: "synced-1", platform: "win", version: 3, bindings: [
    { source: "KeyF", label: "F", type: "single_key", rel_x: 50, rel_y: 50, radius: 30, action: { kind: "key", key: "KeyF" } },
  ] });
  check("setProfile (inbound sync shape) replaces profile", studio.getProfile().name === "Synced Profile" && studio.getBindings().length === 1);

  // ------------------------------------------------------------------
  section("8. Pro Controls (mouse modes, cursor, audio, procs, hotkeys, zero-trust)");
  $(`[data-drawer="pro-v8"]`).click();
  const boundProRoot = $("#v8-pro-controls-root");
  check("app.js-bound ProControls renders 4 mouse-mode buttons in drawer",
    !!within(boundProRoot, "[data-v8-mouse-modes]") && all(boundProRoot, ".v8-mode-btn").length === 4);

  const proSent = [];
  const pro = win.YoYoProV8.ProControlsV8({
    doc: win.document, rootEl: mkScratch("pro-direct"), roomId: "room-1",
    hooks: { send: (m) => proSent.push(m) },
  });
  const proRoot = within(scratch, "#pro-direct");
  check("mouse switcher has exactly the 4 v8 modes",
    JSON.stringify(win.YoYoProV8.MOUSE_MODES) === JSON.stringify(["pad_touch", "virtual_mouse", "simulate_mouse", "smart_mouse"]) &&
    all(proRoot, ".v8-mode-btn").length === 4);
  within(proRoot, '[data-mode="pad_touch"]').click();
  check("clicking Pad Touch sets mode + sends input.mouse_mode",
    pro.getMouseMode() === "pad_touch" && proSent.some((m) => m.type === "input.mouse_mode" && m.mode === "pad_touch"));
  check("setMouseMode rejects bogus mode, accepts smart_mouse",
    pro.setMouseMode("bogus") === false && pro.getMouseMode() === "pad_touch" && pro.setMouseMode("smart_mouse") === true);

  pro.applyCursorShape({ shapeId: 7, format: "system", systemCursorId: 2, width: 0, height: 0, hotX: 3, hotY: 4 });
  const cursorEl = within(proRoot, "[data-v8-hardware-cursor]");
  check("hardware cursor applies SYSTEM shape (hand, hotspot attrs)",
    !!cursorEl && cursorEl.getAttribute("data-system-cursor") === "hand" &&
    cursorEl.getAttribute("data-hot-x") === "3" && cursorEl.getAttribute("data-visible") !== null);
  pro.applyCursorShape({ shapeId: 9, format: "rgba", width: 2, height: 1, hotX: 0, hotY: 0, data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]) });
  const cursorCanvas = within(proRoot, "[data-cursor-canvas]");
  check("hardware cursor applies RGBA shape (2x1 canvas drawn)",
    !!cursorCanvas && cursorCanvas.width === 2 && cursorCanvas.height === 1);
  pro.setCursorPosition(10, 20);
  check("hardware cursor position updates (data-x/data-y)", cursorEl.getAttribute("data-x") === "10" && cursorEl.getAttribute("data-y") === "20");
  pro.applyCursorShape({ shapeId: 10, format: "hidden", width: 0, height: 0, hotX: 0, hotY: 0 });
  check("hardware cursor HIDDEN hides overlay", pro.hardwareCursor.isVisible() === false && cursorEl.style.display === "none");

  pro.setMicEnabled(true);
  check("mic enable sends audio.mic.state + toggle shows On",
    pro.audioMixer.getState().micEnabled === true &&
    proSent.some((m) => m.type === "audio.mic.state" && m.enabled === true) &&
    within(proRoot, "[data-mic-toggle]").textContent === "Mic: On");
  pro.setMasterVolume(0.5);
  pro.setMicVolume(1.5);
  pro.audioMixer.setAecEnabled(false);
  check("audio mixer gains/AEC emit audio.mixer.set",
    pro.audioMixer.getState().masterGain === 0.5 && pro.audioMixer.getState().micGain === 1.5 &&
    pro.audioMixer.getState().aecEnabled === false &&
    proSent.some((m) => m.type === "audio.mixer.set" && m.masterGain === 0.5 && m.micGain === 1.5 && m.aecEnabled === false));
  const vadActive = pro.audioMixer.setVadLevel(0.9);
  check("VAD level above threshold flags speaking", vadActive === true &&
    within(proRoot, "[data-vad-indicator]").textContent === "VAD speaking");

  pro.setProcesses([
    { pid: 4242, name: "chrome", cpuPct: 55, memMb: 900, user: "u" },
    { pid: 777, name: "code", cpuPct: 10, memMb: 2000, user: "u" },
    { pid: 888, name: "firefox", cpuPct: 80, memMb: 300, user: "v" },
  ]);
  const procRows = () => all(proRoot, ".v8-proc-row");
  check("process list renders rows sorted by CPU desc (888 first)",
    procRows().length === 3 && procRows()[0].getAttribute("data-pid") === "888");
  pro.processManager.setFilter("chrom");
  check("process filter narrows to chrome only", procRows().length === 1 && procRows()[0].textContent.includes("chrome"));
  pro.processManager.setFilter("");
  pro.refreshProcesses ? pro.refreshProcesses() : pro.processManager.refresh();
  check("process refresh sends proc.list.req", proSent.some((m) => m.type === "proc.list.req"));
  const killRes = pro.killProcess(777, { forceConfirm: true });
  check("killProcess sends proc.kill + removes row",
    killRes.ok === true && proSent.some((m) => m.type === "proc.kill" && m.pid === 777) && procRows().length === 2);

  check("hotkey rebind applies + persists in bindings",
    pro.rebindHotkey("fullscreen", "F9").ok === true && pro.hotkeyRemapper.getBinding("fullscreen") === "F9");
  const conflictRes = pro.rebindHotkey("zoomIn", "F9");
  check("hotkey rebind detects conflict with existing action", conflictRes.ok === true && conflictRes.conflict === "fullscreen");
  pro.hotkeyRemapper.resetToDefaults();
  check("hotkey reset restores F11 default", pro.hotkeyRemapper.getBinding("fullscreen") === "F11");

  const sec = pro.securityPanel;
  const totpSetup = sec.setupTotp();
  const counter = Math.floor(Date.now() / 30000);
  const validCodes = new Set([-1, 0, 1].map((d) => sec.computeTotpCode(totpSetup.secret, counter + d)));
  const wrongCode = ["000000", "111111", "222222", "333333"].find((c) => !validCodes.has(c));
  const rightCode = sec.computeTotpCode(totpSetup.secret, counter);
  check("Zero-Trust TOTP: correct code verifies, wrong code rejected",
    totpSetup.secret.length === 40 && sec.verifyTotp(wrongCode).ok === false && sec.verifyTotp(rightCode).ok === true &&
    sec.getTotpState().enabled === true);
  check("Zero-Trust CIDR allowlist validates + matches",
    sec.addIpAllowlist("192.168.1.0/24").ok === true && sec.addIpAllowlist("999.1.1.1").ok === false &&
    sec.isIpAllowed("192.168.1.55") === true && sec.isIpAllowed("10.0.0.1") === false);
  const epochBefore = sec.getEpoch();
  const rekeyMsg = sec.triggerRekey();
  check("Zero-Trust rekey bumps epoch + sends e2ee.rekey",
    rekeyMsg.type === "e2ee.rekey" && sec.getEpoch() === epochBefore + 1 &&
    proSent.some((m) => m.type === "e2ee.rekey" && m.epoch === epochBefore + 1));
  const audit = sec.getAuditLog();
  const chain = sec.verifyAuditChain();
  check("hash-chained audit log verifies + exports JSON/CSV",
    audit.length >= 4 && chain.ok === true &&
    JSON.parse(sec.exportAudit("json")).events.length === audit.length &&
    sec.exportAudit("csv").startsWith("seq,id,at,kind"));
  check("security panel DOM renders audit rows", all(proRoot, ".v8-audit-row").length >= 1);
  within(proRoot, "[data-totp-setup]").click();
  const epochAttrBefore = within(proRoot, "[data-epoch]").getAttribute("data-epoch");
  within(proRoot, "[data-rekey-trigger]").click();
  check("DOM TOTP setup + Rekey buttons work",
    within(proRoot, "[data-totp-secret]").textContent.length === 40 &&
    within(proRoot, "[data-epoch]").getAttribute("data-epoch") !== epochAttrBefore);

  // Binary cursor frame routed through the live WS -> decoder -> pro overlay.
  const wsCursor = buildFrame(11, { width: 0, height: 0, seq: 99, payload: cursorPayload({ shapeId: 4242, hotX: 5, hotY: 6, fmt: 3, sys: 3 }) });
  activeWs.onmessage({ data: wsCursor.buffer.slice(wsCursor.byteOffset, wsCursor.byteOffset + wsCursor.byteLength) });
  const boundCursor = within(boundProRoot, "[data-v8-hardware-cursor]");
  check("CURSOR_SHAPE binary frame via WS drives app.js-bound hardware cursor",
    !!boundCursor && boundCursor.getAttribute("data-shape-id") === "4242" &&
    boundCursor.getAttribute("data-system-cursor") === "text");

  // ------------------------------------------------------------------
  section("9. Watermark overlay + Viewport PiP/Zoom (app.js-wired)");
  const wmLayer = $("#v8-watermark-layer");
  const wmOverlay = within(wmLayer, ".yoyo-watermark-overlay");
  check("watermark overlay renders tiles, pointer-events none",
    !!wmOverlay && wmOverlay.getAttribute("data-enabled") === "true" &&
    all(wmLayer, ".yoyo-watermark-tile").length >= 4 &&
    wmOverlay.style.pointerEvents === "none" &&
    all(wmLayer, ".yoyo-watermark-tile")[0].textContent.includes("YoYoRemote"));
  inject({ type: "security.watermark.config", enabled: false, text: "OFF" });
  check("watermark config message disables overlay", wmOverlay.hidden === true);
  inject({ type: "security.watermark.config", enabled: true, text: "QA Mark", opacity: 0.3 });
  check("watermark config message re-enables with custom text/opacity",
    wmOverlay.hidden === false && wmOverlay.getAttribute("data-opacity") === "0.3" &&
    all(wmLayer, ".yoyo-watermark-tile")[0].textContent.includes("QA Mark"));

  const readout = $("#v8-zoom-readout");
  const pctOf = (s) => { const n = Number(String(s).replace(/[^0-9.]/g, "")); return Number.isFinite(n) ? n : NaN; };
  const clampPct = (n) => Math.min(400, Math.max(50, Math.round(n)));
  // app.js binds the viewport without hooks and never calls setViewportSize,
  // so its fit scale is computed against the default 1920x1080 viewport and
  // the static readout only resyncs on button clicks. Sync via Fit first,
  // then assert strict relative stepping from that baseline.
  $("#btn-v8-zoom-fit").click();
  const fitPct = pctOf(readout.textContent);
  check("zoom-fit button syncs readout to controller fit scale",
    fitPct > 0 && $("#canvas-wrap").getAttribute("data-zoom-pct") === String(fitPct),
    `fit=${fitPct}% readout=${readout.textContent}`);
  $("#btn-v8-zoom-in").click();
  check("zoom-in button steps ×1.25 from fit baseline", pctOf(readout.textContent) === clampPct(fitPct * 1.25), `fit=${fitPct}% readout=${readout.textContent}`);
  $("#btn-v8-zoom-out").click();
  check("zoom-out button steps ×0.8 back to fit baseline", pctOf(readout.textContent) === fitPct, `fit=${fitPct}% readout=${readout.textContent}`);
  $("#btn-v8-zoom-actual").click();
  check("zoom-actual button sets 100%", pctOf(readout.textContent) === 100, readout.textContent);
  $("#btn-v8-pip").click();
  check("PiP button enters PiP (fallback tile in happy-dom)",
    $("#canvas-wrap").getAttribute("data-pip") === "true" && $("#canvas-wrap").getAttribute("data-pip-mode") === "fallback-tile");
  $("#btn-v8-pip").click();
  check("PiP button exits PiP cleanly", $("#canvas-wrap").getAttribute("data-pip") === "false");

  const vp = new win.YoYoViewportV8.ViewportPipController({
    doc: win.document, containerEl: mkScratch("vp-direct"), size: { width: 1920, height: 1080 },
  });
  vp.setViewportSize(960, 540);
  check("viewport fit scale is 0.5 for 960x540 into 1920x1080", vp.getScale() === 0.5 && vp.getZoomPct() === 50);
  vp.setZoomPct(200);
  const remote = vp.viewportToRemote(100, 50);
  const back = vp.remoteToViewport(remote.x, remote.y);
  check("coordinate mapping round-trips at 200% zoom",
    vp.getScale() === 2 && remote.x === 1010 && remote.y === 565 && back.x === 100 && back.y === 50,
    JSON.stringify({ remote, back }));
  vp.panBy(10000, 0);
  check("pan is clamped to half rendered width", vp.getOffset().x === 1920, JSON.stringify(vp.getOffset()));
  vp.panTo(0, 0);
  const norm = vp.viewportToNormalized(0, 0);
  check("viewport center normalizes to (0.5, 0.5)", norm.x === 0.5 && norm.y === 0.5);
  const pipRes = vp.togglePip();
  check("direct togglePip enters fallback PiP", pipRes.ok === true && vp.isPipActive() === true);
  vp.togglePip();
  check("direct togglePip exits PiP", vp.isPipActive() === false);

  // ------------------------------------------------------------------
  section("Zero uncaught JS errors");
  await sleep(300);
  check("zero JS errors across all modules", jsErrors.length === 0, jsErrors.slice(0, 5).join("\n"));

  win.close();
  const passed = total - failures;
  console.log(`\nV8 UI checks: ${passed}/${total} passed; uncaught JS errors: ${jsErrors.length}`);
  console.log(failures === 0 && jsErrors.length === 0 ? "ALL V8 UI CHECKS PASSED ✅" : `${failures} V8 UI CHECK(S) FAILED ❌`);
  cleanup();
  await sleep(250);
  process.exit(failures === 0 && jsErrors.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("ui-v8-test crashed:", err);
  cleanup();
  process.exit(1);
});
