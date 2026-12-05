/**
 * DOM-level UI test for the YoYoRemote controller web app (apps/controller).
 *
 * Runs the *real* UI code inside happy-dom (no browser binary needed) against
 * a real server + synthetic agent booted as child processes, then drives the
 * full user flow and asserts on the live DOM at every step:
 *
 *   1. login view renders on boot (no token)
 *   2. register + login through the form -> WebSocket connects, device view
 *   3. agent device card appears with its 6-digit pairing code
 *   4. click 远程控制 -> session view, canvas sized, video frames render
 *   5. input events round-trip and latency shows up in the stats bar
 *   6. quality switch sends room.quality and the session keeps streaming
 *   7. Escape ends the session, UI returns to the device list, frames stop
 *   8. reconnect via the 6-digit connect-code path, then end again
 *
 * Usage: node scripts/ui-dom-test.mjs
 */
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Window, VirtualConsole } from "happy-dom";
import WebSocketNode from "ws";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.UI_TEST_PORT ?? 8800 + Math.floor(Math.random() * 150));
const BASE = `http://127.0.0.1:${PORT}`;
const USER = "uitester";
const PASS = "uitest-pass-123";

let failures = 0;
function check(name, cond, extra) {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

async function waitFor(name, fn, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      /* keep polling */
    }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for: ${name}`);
    await sleep(100);
  }
}

// --------------------------------------------------------------------------
// child processes (server + agent), stdout/stderr captured for debugging
// --------------------------------------------------------------------------

const procs = [];
function startProc(label, script, args, env) {
  const chunks = [];
  const child = spawn(process.execPath, [script, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => chunks.push(d));
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => chunks.push(d));
  const rec = { label, child, chunks, text: () => chunks.join("") };
  procs.push(rec);
  return rec;
}

function cleanup() {
  for (const p of procs) {
    try {
      p.child.kill("SIGTERM");
    } catch {}
  }
  try {
    rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {}
}

const DATA_DIR = join("/tmp/opencode", `yoyo-ui-dom-test-${PORT}`);
let env = null;

// --------------------------------------------------------------------------
// happy-dom environment: real index.html + real app.js, stubbed canvas/WS
// --------------------------------------------------------------------------

function buildWindow(port) {
  const jsErrors = [];
  class CapturingConsole extends VirtualConsole {
    exception(...args) {
      jsErrors.push(args.map((a) => a?.stack ?? String(a)).join(" "));
    }
    error(...args) {
      jsErrors.push(args.map((a) => a?.stack ?? String(a)).join(" "));
    }
  }
  const vc = new CapturingConsole();

  const win = new Window({ url: `http://127.0.0.1:${port}/`, virtualConsole: vc });
  const html = readFileSync(join(ROOT, "apps/controller/index.html"), "utf8");
  const bodyHtml = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;
  win.document.body.innerHTML = bodyHtml;

  // canvas 2d stub that records every rendered frame
  const frames = [];
  const canvasProto = Object.getPrototypeOf(win.document.createElement("canvas"));
  canvasProto.getContext = function getContext() {
    return {
      putImageData(img) {
        frames.push({ w: img.width, h: img.height, bytes: img.data?.length ?? 0 });
      },
      drawImage() {},
      fillRect() {},
      clearRect() {},
      save() {},
      restore() {},
    };
  };
  win.ImageData = class ImageDataStub {
    constructor(data, width, height) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };

  // WebSocket shim over node's `ws`, recording every control message sent
  const sent = [];
  const wsInstances = [];
  class WSShim {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.binaryType = "blob";
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      const ws = new WebSocketNode(url);
      this._ws = ws;
      wsInstances.push(this);
      ws.on("open", () => {
        this.readyState = 1;
        this.onopen?.({ type: "open" });
      });
      ws.on("message", (data, isBinary) => {
        const payload = isBinary
          ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          : data.toString();
        this.onmessage?.({ data: payload });
      });
      ws.on("close", () => {
        this.readyState = 3;
        this.onclose?.({ type: "close" });
      });
      ws.on("error", (err) => this.onerror?.({ error: err }));
    }
    send(data) {
      sent.push(typeof data === "string" ? JSON.parse(data) : data);
      if (this._ws.readyState === 1) this._ws.send(data);
    }
    close() {
      try {
        this._ws.close();
      } catch {}
    }
  }
  WSShim.CONNECTING = 0;
  WSShim.OPEN = 1;
  WSShim.CLOSED = 3;

  const alerts = [];
  const appSrc = readFileSync(join(ROOT, "apps/controller/app.js"), "utf8");
  const run = new Function(
    "window",
    "document",
    "localStorage",
    "fetch",
    "WebSocket",
    "location",
    "performance",
    "ImageData",
    "alert",
    "setTimeout",
    "clearTimeout",
    appSrc,
  );
  run(
    win,
    win.document,
    win.localStorage,
    (path, opts) => fetch(String(path).startsWith("http") ? path : `http://127.0.0.1:${port}${path}`, opts),
    WSShim,
    win.location,
    win.performance,
    win.ImageData,
    (msg) => alerts.push(String(msg)),
    setTimeout,
    clearTimeout,
  );

  return { win, frames, sent, jsErrors, alerts };
}

// --------------------------------------------------------------------------

async function main() {
  console.log(`== YoYoRemote DOM UI test (port ${PORT}) ==`);

  // 1. boot server + register + agent
  const server = startProc("server", join(ROOT, "packages/server/src/index.ts"), [], {
    PORT: String(PORT),
    YOYO_DATA_DIR: DATA_DIR,
  });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try {
      up = (await fetch(`${BASE}/api/health`)).ok;
    } catch {}
    if (!up) await sleep(200);
  }
  check("server is up", up, server.text().slice(-400));
  if (!up) process.exit(1);

  const reg = await fetch(`${BASE}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }).then((r) => r.json());
  check("register ok (or already exists)", reg.ok === true || reg.error === "用户名已存在", JSON.stringify(reg));

  const agent = startProc("agent", join(ROOT, "packages/agent/src/index.ts"), [
    "--server",
    `ws://127.0.0.1:${PORT}`,
    "--user",
    USER,
    "--pass",
    PASS,
    "--name",
    "UI Test Box",
    "--os",
    "linux",
  ], {});
  let agentAuthed = false;
  for (let i = 0; i < 100 && !agentAuthed; i++) {
    agentAuthed = /authenticated/.test(agent.text());
    if (!agentAuthed) await sleep(150);
  }
  check("agent connected + authenticated", agentAuthed, agent.text().slice(-400));
  if (!agentAuthed) process.exit(1);
  const agentCode = agent.text().match(/pairingCode=(\d{6})/)?.[1] ?? null;

  // 2. build the DOM environment around the real UI code
  env = buildWindow(PORT);
  const { win, frames, sent, jsErrors, alerts } = env;
  const $ = (sel) => win.document.querySelector(sel);

  try {
    // boot state
    check(
      "login view visible on boot, other views hidden",
      !$("#view-login").hidden && $("#view-devices").hidden && $("#view-session").hidden,
    );

    // login through the form (account was pre-registered via REST for the agent)
    $("#login-username").value = USER;
    $("#login-password").value = PASS;
    $("#login-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await waitFor("devices view after login", () => !$("#view-devices").hidden);
    check("whoami shows username", $("#whoami").textContent === USER);
    check("login error hidden", $("#login-error").hidden);

    // device card appears (agent registered server-side, pushed over WS)
    const card = await waitFor(
      "device card for the agent",
      () =>
        [...$("#device-list").querySelectorAll(".device-card")].find((c) =>
          c.textContent.includes("UI Test Box"),
        ),
      20000,
    );
    const codeMatch = card.textContent.match(/验证码\s*(\d{6})/);
    check("device card shows 6-digit pairing code", !!codeMatch, card.textContent);
    if (agentCode) check("UI code matches agent log", codeMatch?.[1] === agentCode, `${codeMatch?.[1]} vs ${agentCode}`);
    const ctrlBtn = [...card.querySelectorAll("button")].find((b) => b.textContent.includes("远程控制"));
    check("远程控制 button present + enabled (device online)", !!ctrlBtn && !ctrlBtn.disabled);

    // start a session
    ctrlBtn.click();
    const startMsg = sent.find((m) => m.type === "room.join");
    check("room.join sent with deviceId", !!startMsg?.deviceId, JSON.stringify(sent.at(-1)));
    await waitFor("session view visible", () => !$("#view-session").hidden);
    await waitFor("session overlay hidden (room.joined)", () => $("#session-overlay").hidden);
    check("session device name shown", $("#session-device-name").textContent.includes("UI Test Box"));

    // frames render
    await waitFor("video frames rendered", () => frames.length >= 2, 15000);
    const canvas = $("#remote-canvas");
    const f0 = frames[0];
    check(
      "frame dims match canvas + RGBA payload",
      f0.w === canvas.width && f0.h === canvas.height && f0.bytes === f0.w * f0.h * 4,
      `frame ${f0.w}x${f0.h} bytes=${f0.bytes}, canvas ${canvas.width}x${canvas.height}`,
    );
    check("fps counter updates from frames", /\d+ fps/.test($("#stats-fps").textContent), $("#stats-fps").textContent);

    // input round-trip -> latency stat
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true }));
    win.dispatchEvent(new win.KeyboardEvent("keyup", { key: "a", code: "KeyA", bubbles: true }));
    await waitFor("input ack latency shown", () => /\d+ ms/.test($("#stats-latency").textContent), 8000);

    // quality switch
    const framesBefore = frames.length;
    $("#quality-select").value = "master";
    $("#quality-select").dispatchEvent(new win.Event("change", { bubbles: true }));
    const qMsg = sent.find((m) => m.type === "room.quality");
    check("room.quality sent with new value", qMsg?.quality === "master", JSON.stringify(qMsg));

    // toolbar commands (mute / privacy / lock / view-only) emit room.command
    sent.length = 0;
    $("#btn-audio").click();
    $("#btn-privacy").click();
    $("#btn-lock").click(); // opens custom confirm modal
    $("#confirm-ok").click(); // confirm -> sends lock command
    $("#popover-more").hidden = false;
    $("#item-view-only").click();
    const cmds = sent.filter((m) => m.type === "room.command");
    const kinds = cmds.map((m) => m.command?.kind);
    check(
      "toolbar buttons send room.command (mute/privacy/lock/view_only)",
      kinds.includes("mute") && kinds.includes("privacy_screen") && kinds.includes("lock") && kinds.includes("view_only"),
      JSON.stringify(kinds),
    );
    $("#popover-more").hidden = true;
    await sleep(1500);
    check("session keeps streaming after quality switch", frames.length > framesBefore, `${framesBefore} -> ${frames.length}`);

    // Escape ends the session
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitFor("back to devices view after Escape", () => !$("#view-devices").hidden);
    const framesAtEnd = frames.length;
    await sleep(1500);
    check("frames stop after session end", frames.length === framesAtEnd, `${framesAtEnd} -> ${frames.length}`);

    // connect-code path
    const code = codeMatch?.[1];
    check("have pairing code for connect-code test", !!code);
    $("#connect-code-input").value = code;
    $("#btn-connect-code").click();
    check("session view via connect code", !$("#view-session").hidden);
    check("overlay shows 正在连接设备", $("#session-overlay").textContent.includes("正在连接"));
    await waitFor("overlay hidden after code start", () => $("#session-overlay").hidden, 15000);
    const framesBefore2 = frames.length;
    await waitFor("frames resume after code reconnect", () => frames.length >= framesBefore2 + 2, 15000);
    $("#btn-end-session").click();
    await waitFor("devices view after ending code session", () => !$("#view-devices").hidden);

    // no unhandled JS errors during the whole run
    check("no JS errors from UI code", jsErrors.length === 0, jsErrors.join("\n"));
    check("no unexpected alerts", alerts.length === 0, alerts.join("; "));
  } finally {
    try {
      win.close();
    } catch {}
  }

  console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});

const watchdog = setTimeout(() => {
  console.error("\n✗ WATCHDOG: test exceeded 150s, forcing exit");
  cleanup();
  process.exit(1);
}, 150_000);

main()
  .catch((err) => {
    console.error("\n✗ test crashed:", err?.stack ?? err);
    for (const p of procs) {
      const t = p.text();
      console.error(`--- ${p.label} output (head) ---\n${t.slice(0, 600)}`);
      console.error(`--- ${p.label} output (tail) ---\n${t.slice(-3000)}`);
    }
    failures++;
  })
  .finally(() => {
    clearTimeout(watchdog);
    try {
      env?.win?.close();
    } catch {}
    cleanup();
    // force-exit: happy-dom internals or child-process stdio can keep the loop alive
    process.exit(failures === 0 ? 0 : 1);
  });
