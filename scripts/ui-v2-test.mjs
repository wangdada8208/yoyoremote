/**
 * YoYoRemote v2 Web UI Integration Test (happy-dom).
 *
 * Loads ALL v2 frontend scripts (decoder.js, rtc.js, tools.js, app.js) against
 * a real v2 server + agent and verifies:
 *   - E2EE badge activates automatically via Web Crypto ECDH P-256 + AES-256-GCM
 *   - VIDEO_TILE_DIFF + E2EE_WRAPPED frames decode onto canvas & update Telemetry HUD
 *   - Multi-monitor drawer renders virtual displays & sends display.select
 *   - Bidirectional clipboard drawer sends clipboard.sync & displays remote text
 *   - File transfer drawer lists sandbox files
 *   - Remote terminal drawer opens PTY, sends command, renders stdout
 *   - Guest assistance modal generates 6-digit invite code
 *   - Shortcut macro menu & virtual gamepad send input.shortcut / gamepad.state
 *   - Zero JS errors
 *
 * Run: node scripts/ui-v2-test.mjs
 */
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { webcrypto } from "node:crypto";
import { Window, VirtualConsole } from "happy-dom";
import WebSocketNode from "ws";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 8950 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-ui-v2-data-"));
const FILE_ROOT = mkdtempSync(join(tmpdir(), "yoyo-ui-v2-files-"));
const USER = "uiv2";
const PASS = "uiv2-pass";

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
function cleanup() {
  for (const p of procs) {
    try { p.kill("SIGTERM"); } catch {}
  }
  try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  try { rmSync(FILE_ROOT, { recursive: true, force: true }); } catch {}
}

async function main() {
  console.log(`== YoYoRemote v2 Web UI Integration Test (port ${PORT}) ==`);
  writeFileSync(join(FILE_ROOT, "demo.txt"), "hello v2 ui", "utf8");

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
      "--name", "V2-UI-Box",
      "--capture", "synthetic",
      "--codec", "tile",
      "--file-root", FILE_ROOT,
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
  class WSShim {
    constructor(url) {
      this.readyState = 0;
      const ws = new WebSocketNode(url);
      this._ws = ws;
      ws.on("open", () => { this.readyState = 1; this.onopen?.({}); });
      ws.on("message", (data, isBinary) => {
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

  // Execute all 4 v2 scripts in order (matching index.html)
  const evalScript = (file) => {
    const src = readFileSync(join(ROOT, "apps/controller", file), "utf8");
    const fn = new Function(
      "window", "document", "localStorage", "fetch", "WebSocket", "location",
      "performance", "ImageData", "crypto", "DecompressionStream", "Response",
      "TextEncoder", "TextDecoder", "atob", "btoa", "setTimeout", "clearTimeout",
      "setInterval", "clearInterval",
      src,
    );
    fn(
      win, win.document, win.localStorage,
      (p, o) => fetch(String(p).startsWith("http") ? p : `${BASE}${p}`, o),
      WSShim, win.location, win.performance, win.ImageData,
      webcrypto, globalThis.DecompressionStream, globalThis.Response,
      TextEncoder, TextDecoder, atob, btoa, setTimeout, clearTimeout,
      setInterval, clearInterval,
    );
  };

  evalScript("decoder.js");
  evalScript("rtc.js");
  evalScript("tools.js");
  evalScript("app.js");

  const $ = (s) => win.document.querySelector(s);

  // Login & enter session
  $("#login-username").value = USER;
  $("#login-password").value = PASS;
  $("#login-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  const card = await waitFor("device card", () => [...$("#device-list").querySelectorAll(".device-card")].find((c) => c.textContent.includes("V2-UI-Box")));
  card.querySelector("button").click();
  await waitFor("session active", () => !$("#view-session").hidden && $("#session-overlay").hidden);

  // E2EE auto-activates over Web Crypto + encrypted tile-diff frames render
  await waitFor("E2EE badge visible", () => !$("#badge-e2ee").hidden);
  check("zero-knowledge E2EE activates automatically in Web UI", !$("#badge-e2ee").hidden);

  await waitFor("E2EE decrypted tile-diff frames rendered", () => frames.length >= 2);
  check("E2EE + TILE_DIFF frames render onto canvas", frames.length >= 2, `frames=${frames.length}`);
  check("HUD codec badge shows TILE-Z·E2EE", $("#hud-codec").textContent.includes("E2EE"), $("#hud-codec").textContent);

  // Multi-monitor drawer
  win.document.querySelector('[data-drawer="monitor"]').click();
  await waitFor("2 monitor pills", () => win.document.querySelectorAll("#monitor-pills .pill").length >= 2);
  win.document.querySelectorAll("#monitor-pills .pill")[1].click();
  check("multi-monitor drawer selects display 1", sent.some((m) => m.type === "display.select" && m.index === 1));

  // Clipboard drawer
  win.document.querySelector('[data-drawer="clipboard"]').click();
  $("#clipboard-input").value = "UI Clipboard Test";
  $("#btn-clipboard-send").click();
  await waitFor("remote clipboard echoed", () => $("#clipboard-remote").textContent.includes("UI Clipboard Test"));
  check("bidirectional clipboard drawer syncs text", $("#clipboard-remote").textContent.includes("UI Clipboard Test"));

  // File transfer drawer
  win.document.querySelector('[data-drawer="files"]').click();
  await waitFor("file list populated", () => $("#file-list").textContent.includes("demo.txt"));
  check("file transfer drawer lists remote sandbox files", $("#file-list").textContent.includes("demo.txt"));

  // Remote terminal drawer
  win.document.querySelector('[data-drawer="terminal"]').click();
  await waitFor("PTY opened in terminal drawer", () => $("#term-output").textContent.includes("PTY 已连接"));
  $("#term-input").value = "echo UI_PTY_SUCCESS";
  $("#term-input").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitFor("PTY output rendered", () => $("#term-output").textContent.includes("UI_PTY_SUCCESS"));
  check("remote terminal drawer runs command & renders output", $("#term-output").textContent.includes("UI_PTY_SUCCESS"));

  // Guest assistance modal
  $("#btn-guest").click();
  await waitFor("guest code modal shown", () => !$("#guest-modal").hidden && /\d{6}/.test($("#guest-msg").textContent));
  check("guest assistance modal generates 6-digit invite code", /\d{6}/.test($("#guest-msg").textContent));
  $("#guest-close").click();

  // Macros + virtual gamepad
  $("#btn-macro").click();
  win.document.querySelector('[data-shortcut="ctrl_alt_del"]').click();
  check("shortcut macro sends input.shortcut", sent.some((m) => m.type === "input.shortcut" && m.shortcut === "ctrl_alt_del"));

  $("#btn-gamepad").click();
  check("virtual gamepad overlay toggles open", !$("#gamepad-overlay").hidden);
  win.document.querySelector('[data-pad-bit="7"]').dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true }));
  check("virtual gamepad button sends gamepad.state", sent.some((m) => m.type === "gamepad.state" && m.buttons === (1 << 7)));

  check("zero JS errors across all v2 UI modules", jsErrors.length === 0, jsErrors.join("\n"));

  win.close();
  console.log(failures === 0 ? "\nALL V2 UI CHECKS PASSED ✅" : `\n${failures} V2 UI CHECK(S) FAILED ❌`);
  cleanup();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("ui-v2-test crashed:", err);
  cleanup();
  process.exit(1);
});
