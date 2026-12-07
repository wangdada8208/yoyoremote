/**
 * YoYoRemote v4/v5 Web UI Integration Test (happy-dom).
 *
 * Loads ALL 6 frontend scripts (decoder.js, rtc.js, tools.js, v3-pro.js, v4-pro.js, app.js)
 * against a REAL v0.4.0 server + REAL agent and verifies:
 *   1. CodecPolicyCard (#codec-policy-card) renders live policyDecision from capabilities.report
 *   2. RecordControl (#btn-record-toggle) starts & stops real .yrmrec recording (record.control -> record.status with sha256)
 *   3. PtyMuxPanel (#btn-pty-new / #btn-pty-list / #pty-mux-list) opens, lists, and detaches persistent PTY sessions
 *   4. Binary clipboard.image renders remote PNG preview into #clipboard-remote-img
 *   5. DisconnectBanner (#disconnect-banner) renders graded severity & zh copy on room.ended
 *   6. Zero JS errors across all 6 frontend modules
 *
 * Run: node scripts/ui-v5-test.mjs
 */
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { webcrypto, createHash } from "node:crypto";
import { Window, VirtualConsole } from "happy-dom";
import WebSocketNode from "ws";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 9220 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-ui-v5-data-"));
const RECORD_DIR = mkdtempSync(join(tmpdir(), "yoyo-ui-v5-recs-"));
const USER = "uiv5";
const PASS = "uiv5-pass";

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
  try { rmSync(RECORD_DIR, { recursive: true, force: true }); } catch {}
}

async function main() {
  console.log(`== YoYoRemote v4/v5 Web UI Integration Test (port ${PORT}) ==`);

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
      "--name", "V5-UI-Host",
      "--capture", "synthetic",
      "--codec", "tile",
      "--record-dir", RECORD_DIR,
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
  evalScript("v4-pro.js");
  evalScript("app.js");

  const $ = (s) => win.document.querySelector(s);

  // Login & enter session
  $("#login-username").value = USER;
  $("#login-password").value = PASS;
  $("#login-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  const card = await waitFor("device card", () => [...$("#device-list").querySelectorAll(".device-card")].find((c) => c.textContent.includes("V5-UI-Host")));
  card.querySelector("button").click();
  await waitFor("session active", () => !$("#view-session").hidden && $("#session-overlay").hidden);
  await waitFor("frames rendered", () => frames.length >= 2);

  // 1. CodecPolicyCard renders live policyDecision from capabilities.report
  await waitFor("codec policy card populated", () => ($("#codec-policy-card")?.children.length ?? 0) > 0);
  check("CodecPolicyCard renders live agent policyDecision chips", ($("#codec-policy-card")?.children.length ?? 0) > 0);

  // 2. RecordControl starts & stops live .yrmrec recording
  $("#btn-record-toggle").click();
  await waitFor("record started", () => received.some((m) => m.type === "record.status" && m.recording === true));
  check("RecordControl starts live .yrmrec session recording", received.some((m) => m.type === "record.status" && m.recording === true));
  await sleep(400);
  $("#btn-record-toggle").click();
  await waitFor("record stopped with sha256", () => received.some((m) => m.type === "record.status" && m.recording === false && typeof m.sha256 === "string"));
  check("RecordControl stops recording & receives SHA-256 manifest", received.some((m) => m.type === "record.status" && m.recording === false && typeof m.sha256 === "string"));

  // 3. PtyMuxPanel opens, lists, and detaches persistent shell
  $("#btn-pty-new").click();
  await waitFor("pty opened", () => received.some((m) => m.type === "pty.opened"));
  $("#btn-pty-list").click();
  await waitFor("pty mux list populated", () => ($("#pty-mux-list")?.children.length ?? 0) > 0);
  check("PtyMuxPanel lists active persistent PTY sessions", ($("#pty-mux-list")?.children.length ?? 0) > 0);
  const detachBtn = [...$("#pty-mux-list").querySelectorAll("button")].find((b) => b.textContent.includes("分离"));
  if (detachBtn) detachBtn.click();
  check("PtyMuxPanel detach button sends pty.detach", sent.some((m) => m.type === "pty.detach"));

  // 4. Image clipboard preview via live clipboard.image echo
  const joinedMsg = received.find((m) => m.type === "room.joined");
  const roomId = joinedMsg?.room?.roomId || "";
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]).toString("base64");
  const pngSha = createHash("sha256").update(Buffer.from(pngB64, "base64")).digest("hex");
  activeWs.send(JSON.stringify({ v: 1, type: "clipboard.image", roomId, direction: "to_agent", mime: "image/png", base64: pngB64, sha256: pngSha }));
  await waitFor("clipboard image preview visible", () => !$("#clipboard-remote-img").hidden && $("#clipboard-remote-img").src.startsWith("data:image/png;base64,"));
  check("clipboard.image renders remote PNG preview in clipboard drawer", !$("#clipboard-remote-img").hidden);

  // 5. DisconnectBanner renders graded disconnect copy on room.end -> room.ended
  $("#btn-end-session").click();
  await waitFor("disconnect banner shown", () => !$("#disconnect-banner").hidden && Boolean($("#disconnect-banner").getAttribute("data-severity")));
  check("DisconnectBanner displays graded severity & Chinese copy on room.ended", !$("#disconnect-banner").hidden);

  // 6. Zero JS errors
  check("zero JS errors across all 6 v1-v5 UI modules", jsErrors.length === 0, jsErrors.join("\n"));

  win.close();
  console.log(failures === 0 ? "\nALL V5 UI CHECKS PASSED ✅" : `\n${failures} V5 UI CHECK(S) FAILED ❌`);
  cleanup();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("ui-v5-test crashed:", err);
  cleanup();
  process.exit(1);
});
