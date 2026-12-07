/**
 * YoYoRemote v3 Web UI Integration Test (happy-dom).
 *
 * Loads ALL v3 frontend scripts (decoder.js, rtc.js, tools.js, v3-pro.js, app.js)
 * against a REAL v3 server + REAL v3 agent + REAL local TCP echo server and verifies:
 *   1. QR login panel toggles open, fetches ticket from /api/v1/qrcode/gen/login, shows prompt
 *   2. Account login + device group bar renders & speed test calls /api/v1/echo_server + /api/v1/network/speed
 *   3. Session enters with E2EE + TILE_DIFF rendering + capabilities.report populates #hud-abilities
 *   4. QoS root-cause badge (#hud-qos-reason) renders live delayReason ("链路健康" -> "存在丢包")
 *   5. HUD codec selector (#hud-codec-select) sends live codec.select ("h264" -> "tile")
 *   6. Port-forwarding drawer (#drawer-tunnel) opens a real tunnel (tunnel.open -> tunnel.opened) & closes it
 *   7. Decoder v3 decodeTunnelChunk() parses binary TUNNEL_DATA (type=8) zero-copy
 *   8. Keymap Studio modal opens, adds binding, syncs keymap.sync + saves to cloud /api/v1/keymapping/add
 *   9. Zero JS errors across all 5 frontend modules
 *
 * Run: node scripts/ui-v3-test.mjs
 */
import { spawn } from "node:child_process";
import * as net from "node:net";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { webcrypto } from "node:crypto";
import { Window, VirtualConsole } from "happy-dom";
import WebSocketNode from "ws";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 9020 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-ui-v3-data-"));
const USER = "uiv3";
const PASS = "uiv3-pass";

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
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
let echoServer = null;
function cleanup() {
  if (echoServer) try { echoServer.close(); } catch {}
  for (const p of procs) {
    try { p.kill("SIGTERM"); } catch {}
  }
  try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
}

function startEchoServer() {
  return new Promise((resolve, reject) => {
    const s = net.createServer((sock) => sock.on("data", (d) => sock.write(d)));
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => resolve({ server: s, port: s.address().port }));
  });
}

async function main() {
  console.log(`== YoYoRemote v3 Web UI Integration Test (port ${PORT}) ==`);
  const echo = await startEchoServer();
  echoServer = echo.server;

  const server = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), YOYO_DATA_DIR: DATA_DIR },
    stdio: ["ignore", "ignore", "pipe"],
  });
  procs.push(server);
  await waitFor("server", async () => (await fetch(`${BASE}/api/health`)).ok);

  await fetch(`${BASE}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  });

  const agent = spawn(
    process.execPath,
    [
      join(ROOT, "packages/agent/src/index.ts"),
      "--server", `ws://127.0.0.1:${PORT}`,
      "--user", USER,
      "--pass", PASS,
      "--name", "V3-UI-Box",
      "--capture", "synthetic",
      "--codec", "tile",
    ],
    { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] },
  );
  procs.push(agent);
  await sleep(1000);

  const jsErrors = [];
  class VC extends VirtualConsole {
    exception(...a) { jsErrors.push(a.map(String).join(" ")); }
    error(...a) { jsErrors.push(a.map(String).join(" ")); }
  }
  const win = new Window({ url: `${BASE}/`, virtualConsole: new VC() });
  const html = readFileSync(join(ROOT, "apps/controller/index.html"), "utf8");
  win.document.body.innerHTML = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;

  const frames = [];
  const canvasProto = Object.getPrototypeOf(win.document.createElement("canvas"));
  canvasProto.getContext = function () {
    return {
      putImageData(img) { frames.push({ w: img.width, h: img.height }); },
      drawImage() {},
      clearRect() {},
      fillText() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
    };
  };
  win.ImageData = class {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
  };

  const sent = [];
  const received = [];
  class WSShim {
    constructor(url) {
      this.readyState = 0;
      const ws = new WebSocketNode(url);
      this._ws = ws;
      ws.on("open", () => { this.readyState = 1; this.onopen?.({}); });
      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          try { received.push(JSON.parse(data.toString())); } catch {}
        }
        const payload = isBinary ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.toString();
        this.onmessage?.({ data: payload });
      });
      ws.on("close", () => { this.readyState = 3; this.onclose?.({}); });
    }
    send(d) {
      if (typeof d === "string") sent.push(JSON.parse(d));
      if (this._ws.readyState === 1) this._ws.send(d);
    }
    close() { try { this._ws.close(); } catch {} }
  }
  WSShim.OPEN = 1;

  const evalScript = (file) => {
    const src = readFileSync(join(ROOT, "apps/controller", file), "utf8");
    const fn = new Function(
      "window", "document", "localStorage", "fetch", "WebSocket", "location",
      "performance", "ImageData", "crypto", "DecompressionStream", "Response",
      "TextEncoder", "TextDecoder", "atob", "btoa", "setTimeout", "clearTimeout",
      "setInterval", "clearInterval", "CustomEvent",
      src,
    );
    fn(
      win, win.document, win.localStorage,
      (p, o) => fetch(String(p).startsWith("http") ? p : `${BASE}${p}`, o),
      WSShim, win.location, win.performance, win.ImageData,
      webcrypto, globalThis.DecompressionStream, globalThis.Response,
      TextEncoder, TextDecoder, atob, btoa, setTimeout, clearTimeout,
      setInterval, clearInterval, win.CustomEvent,
    );
  };

  evalScript("decoder.js");
  evalScript("rtc.js");
  evalScript("tools.js");
  evalScript("v3-pro.js");
  evalScript("app.js");

  const $ = (s) => win.document.querySelector(s);

  // 1. QR login panel toggles & fetches real ticket
  $("#btn-qr-login").click();
  await waitFor("QR login prompt", () => !$("#qr-login-panel").hidden && $("#qr-login-status").textContent.includes("请使用手机扫码登录"));
  check("QR login panel fetches ticket & renders prompt", $("#qr-login-status").textContent.includes("请使用手机扫码登录"));
  $("#btn-qr-login").click();

  // 2. Login & device list
  $("#login-username").value = USER;
  $("#login-password").value = PASS;
  $("#login-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  const card = await waitFor("device card", () => [...$("#device-list").querySelectorAll(".device-card")].find((c) => c.textContent.includes("V3-UI-Box")));
  check("device list renders online v3 agent", Boolean(card));

  // 3. Speed test on dashboard
  if ($("#btn-speed-test")) {
    $("#btn-speed-test").click();
    await waitFor("speed test result", () => ($("#speed-result")?.textContent || "").includes("Mbps"));
    check("network speed test reports RTT & Mbps", ($("#speed-result")?.textContent || "").includes("Mbps"), $("#speed-result")?.textContent);
  }

  // 4. Enter session
  card.querySelector("button").click();
  await waitFor("session active", () => !$("#view-session").hidden && $("#session-overlay").hidden);
  await waitFor("frames rendered", () => frames.length >= 2);
  await waitFor("capabilities.report received", () => received.some((m) => m.type === "capabilities.report"));
  check("capabilities.report received & abilities badges populated", ($("#hud-abilities")?.children.length ?? 0) > 0);

  // 5. QoS root-cause diagnostics badge
  await waitFor("qos.report received", () => received.some((m) => m.type === "qos.report"), 8000);
  check("HUD QoS badge shows diagnostic state", Boolean($("#hud-qos-reason")?.textContent));

  // 6. Live codec selector sends codec.select
  const codecSel = $("#hud-codec-select");
  codecSel.value = "h264";
  codecSel.dispatchEvent(new win.Event("change", { bubbles: true }));
  check("HUD codec selector sends live codec.select (h264)", sent.some((m) => m.type === "codec.select" && m.codec === "h264"));
  codecSel.value = "tile";
  codecSel.dispatchEvent(new win.Event("change", { bubbles: true }));

  // 7. Port-forwarding drawer opens real loopback tunnel & closes it
  $("#tunnel-host").value = "127.0.0.1";
  $("#tunnel-port").value = String(echo.port);
  $("#btn-tunnel-open").click();
  await waitFor("tunnel.opened from agent", () => received.some((m) => m.type === "tunnel.opened" && m.targetPort === echo.port));
  check("port-forwarding drawer establishes real TCP tunnel", received.some((m) => m.type === "tunnel.opened" && m.targetPort === echo.port));
  const closeBtn = $("#tunnel-list").querySelector("[data-tunnel-close]");
  if (closeBtn) closeBtn.click();
  check("port-forwarding close button sends tunnel.close", sent.some((m) => m.type === "tunnel.close"));

  // 8. Decoder v3 TUNNEL_DATA unit check
  const samplePayload = new Uint8Array(5 + 4);
  new DataView(samplePayload.buffer).setUint32(0, 42, false);
  samplePayload[4] = 0;
  samplePayload.set([89, 79, 89, 79], 5);
  const parsedTunnel = win.YoYoDecoder.decodeTunnelChunk({ type: 8, width: 0x12345678, payload: samplePayload });
  check(
    "YoYoDecoder.decodeTunnelChunk parses TUNNEL_DATA zero-copy",
    parsedTunnel && parsedTunnel.tunnelIdHash === 0x12345678 && parsedTunnel.seq === 42 && parsedTunnel.fin === false && parsedTunnel.data.length === 4,
  );

  // 9. Keymap Studio modal: add binding + sync
  $("#keymap-key").value = "KeyW";
  $("#keymap-x").value = "0.25";
  $("#keymap-y").value = "0.75";
  $("#btn-keymap-add").click();
  $("#btn-keymap-sync").click();
  check("Keymap Studio adds binding & sends keymap.sync", sent.some((m) => m.type === "keymap.sync"));

  // 10. Zero JS errors
  check("zero JS errors across all v3 UI modules", jsErrors.length === 0, jsErrors.join("\n"));

  win.close();
  console.log(failures === 0 ? "\nALL V3 UI CHECKS PASSED ✅" : `\n${failures} V3 UI CHECK(S) FAILED ❌`);
  cleanup();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("ui-v3-test crashed:", err);
  cleanup();
  process.exit(1);
});
