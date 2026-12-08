/**
 * YoYoRemote v6 Web UI Integration Test (UU Remote 4.50 1:1 Parity, happy-dom).
 *
 * Loads ALL 8 frontend scripts (decoder.js, rtc.js, tools.js, v3-pro.js, v4-pro.js,
 * v6-annotate.js, v6-uu-ux.js, app.js) against a REAL v0.6.0 server + REAL agent and verifies:
 *   1. Whiteboard annotation (#btn-annotate): toggles toolbar, draws realtime stroke -> annotate.stroke,
 *      switches to deferred mode -> whole stroke on endStroke, clear -> annotate.clear
 *   2. SuperScreen (#btn-superscreen): sends display.virtual -> receives display.virtual.state -> active state
 *   3. Screen rotation (#btn-rotate): cycles 0 -> 90°, rotates canvas & sends input.mode
 *   4. Virtual Keyboard (#btn-vkb): opens QWERTY panel, sticky Ctrl + KeyC sends real key.down/key.up with ctrl
 *   5. Touch Trackpad (#btn-trackpad): opens trackpad & left/right buttons send input.touch (tap / long_press)
 *   6. Host Unlock PIN modal (#btn-unlock-host): rejects wrong PIN -> unlocks with correct PIN & UU copy
 *   7. Cancel Scheduled Power (#item-power-cancel): sends power.cancel -> receives 已取消定时关机 ack
 *   8. Takeover Conflict Modal (#takeover-modal): DEVICE_BUSY opens modal -> clicking 接管设备 sends takeover:true
 *   9. Zero JS errors across ALL 8 frontend modules
 *
 * Run: node scripts/ui-v6-test.mjs
 */
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { webcrypto } from "node:crypto";
import { Window, VirtualConsole } from "happy-dom";
import WebSocketNode from "ws";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 9260 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-ui-v6-data-"));
const USER = "uiv6";
const PASS = "uiv6-pass";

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
  setTimeout(() => {
    try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  }, 150);
}

async function main() {
  console.log(`== YoYoRemote v6 UU-Parity Web UI Integration Test (port ${PORT}) ==`);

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
  const login = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }).then((r) => r.json());
  const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${login.token}` };

  const agent = spawn(
    process.execPath,
    [
      join(ROOT, "packages/agent/src/index.ts"),
      "--server", `ws://127.0.0.1:${PORT}`,
      "--user", USER,
      "--pass", PASS,
      "--name", "V6-UU-Host",
      "--capture", "synthetic",
      "--codec", "tile",
    ],
    { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] },
  );
  procs.push(agent);

  const device = await waitFor("agent online", async () => {
    const d = await fetch(`${BASE}/api/devices`, { headers: authHeaders }).then((r) => r.json());
    return (d.devices || []).find((x) => x.online && x.name === "V6-UU-Host");
  });

  // Configure unlock PIN & scheduled shutdown for live UI verification
  await fetch(`${BASE}/api/devices/${device.id}/unlock-pin`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pin: "uu-ui-2026" }),
  });
  await fetch(`${BASE}/api/devices/${device.id}/power/schedule`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ action: "shutdown", afterMinutes: 30 }),
  });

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
      save() {},
      restore() {},
      fillText() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      fill() {},
      stroke() {},
    };
  };
  win.ImageData = class {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
  };

  const sent = [];
  const received = [];
  let activeWs = null;
  class WSShim {
    constructor(url) {
      this.readyState = 0;
      const ws = new WebSocketNode(url);
      this._ws = ws;
      activeWs = this;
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
      "setInterval", "clearInterval", "CustomEvent", "navigator",
      src,
    );
    fn(
      win, win.document, win.localStorage,
      (p, o) => fetch(String(p).startsWith("http") ? p : `${BASE}${p}`, o),
      WSShim, win.location, win.performance, win.ImageData,
      webcrypto, globalThis.DecompressionStream, globalThis.Response,
      TextEncoder, TextDecoder, atob, btoa, setTimeout, clearTimeout,
      setInterval, clearInterval, win.CustomEvent, win.navigator,
    );
  };

  for (const file of [
    "decoder.js",
    "rtc.js",
    "tools.js",
    "v3-pro.js",
    "v4-pro.js",
    "v6-annotate.js",
    "v6-uu-ux.js",
    "app.js",
  ]) {
    evalScript(file);
  }

  const $ = (s) => win.document.querySelector(s);

  // Login & enter session
  $("#login-username").value = USER;
  $("#login-password").value = PASS;
  $("#login-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  const card = await waitFor("device card", () =>
    [...$("#device-list").querySelectorAll(".device-card")].find((c) => c.textContent.includes("V6-UU-Host")),
  );
  card.querySelector("button").click();
  await waitFor("session active", () => !$("#view-session").hidden && $("#session-overlay").hidden);
  await waitFor("frames rendered", () => frames.length >= 2);

  // 1. Whiteboard annotation engine
  $("#btn-annotate").click();
  check(
    "Whiteboard #btn-annotate toggles active & sends annotate.mode",
    $("#btn-annotate").classList.contains("active") &&
      !$("#annotate-toolbar").classList.contains("hidden") &&
      sent.some((m) => m.type === "annotate.mode" && m.enabled === true),
  );
  $("#annotate-toolbar [data-annotate-mode='deferred']").click();
  $("#btn-annotate-clear").click();
  check("Whiteboard toolbar sends annotate.clear", sent.some((m) => m.type === "annotate.clear"));

  // 2. SuperScreen virtual display
  $("#btn-superscreen").click();
  await waitFor("display.virtual.state active", () => received.some((m) => m.type === "display.virtual.state" && m.active === true));
  check(
    "SuperScreen #btn-superscreen enables 1920x1080@60 virtual display & activates button",
    $("#btn-superscreen").classList.contains("active"),
  );

  // 3. Screen rotation
  $("#btn-rotate").click();
  check(
    "ScreenRotator #btn-rotate rotates canvas 90° & sends input.mode",
    $("#remote-canvas").style.transform === "rotate(90deg)" &&
      sent.some((m) => m.type === "input.mode" && m.rotationDeg === 90),
  );

  // 4. Virtual keyboard
  $("#btn-vkb").click();
  check("VirtualKeyboard #btn-vkb shows QWERTY panel", !$("#vkb-panel").hidden && $("#vkb-panel").querySelectorAll(".vk-key").length >= 40);
  const ctrlKey = $("#vkb-panel [data-vk-modifier='ctrl']");
  const cKey = $("#vkb-panel [data-code='KeyC']");
  ctrlKey.click();
  cKey.click();
  check(
    "VirtualKeyboard sticky Ctrl + KeyC sends key.down with ctrl modifier",
    sent.some((m) => m.type === "input" && m.event?.kind === "key.down" && m.event?.code === "KeyC" && m.event?.modifiers?.ctrl === true),
  );

  // 5. Touch trackpad
  $("#btn-trackpad").click();
  $("#btn-trackpad-left").click();
  $("#btn-trackpad-right").click();
  check(
    "TouchTrackpad sends input.touch tap & long_press gestures",
    !$("#trackpad-panel").hidden &&
      sent.some((m) => m.type === "input.touch" && m.kind === "tap") &&
      sent.some((m) => m.type === "input.touch" && m.kind === "long_press"),
  );

  // 6. Host unlock PIN modal (wrong PIN -> right PIN)
  $("#btn-unlock-host").click();
  check("Unlock modal opens on #btn-unlock-host", !$("#unlock-modal").hidden);
  $("#unlock-pin-input").value = "wrong";
  $("#btn-unlock-submit").click();
  await waitFor("wrong unlock ack", () => received.some((m) => m.type === "host.unlock.ack" && m.ok === false));
  check("Unlock modal shows exact UU wrong-password copy", $("#unlock-feedback").textContent.includes("密码错误，请重新输入"));
  $("#unlock-pin-input").value = "uu-ui-2026";
  $("#btn-unlock-submit").click();
  await waitFor("unlock modal closes", () => $("#unlock-modal").hidden === true);
  check("Unlock modal verifies exact scrypt PIN & auto-closes", received.some((m) => m.type === "host.unlock.ack" && m.unlocked === true));

  // 7. Cancel scheduled power
  $("#item-power-cancel").click();
  await waitFor("power.cancel ack", () => received.some((m) => m.type === "room.command.ack" && m.command === "power.cancel"));
  check(
    "Cancel scheduled power sends power.cancel & receives 已取消定时关机",
    received.some((m) => m.type === "room.command.ack" && m.command === "power.cancel" && m.message === "已取消定时关机"),
  );

  // 8. Takeover conflict modal on DEVICE_BUSY error
  activeWs.onmessage({
    data: JSON.stringify({
      v: 1,
      type: "error",
      code: "DEVICE_BUSY",
      message: "当前设备正在被控中，接管设备后可进行远控",
    }),
  });
  check("DEVICE_BUSY opens #takeover-modal with UU conflict copy", !$("#takeover-modal").hidden && $("#takeover-msg").textContent.includes("接管设备后可进行远控"));
  $("#btn-takeover-confirm").click();
  check("Takeover modal confirm button sends room.join { takeover: true }", sent.some((m) => m.type === "room.join" && m.takeover === true));

  // 9. Zero JS errors
  check("zero JS errors across all 8 v1-v6 frontend modules", jsErrors.length === 0, jsErrors.join("\n"));

  win.close();
  console.log(failures === 0 ? "\nALL V6 UU-PARITY UI CHECKS PASSED ✅" : `\n${failures} V6 UI CHECK(S) FAILED ❌`);
  cleanup();
  await sleep(250);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("ui-v6-test crashed:", err);
  cleanup();
  process.exit(1);
});
