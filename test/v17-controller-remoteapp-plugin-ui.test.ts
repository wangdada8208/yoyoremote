/**
 * Controller RemoteApp Ack & Runtime Plugin Inspector UI tests (Happy DOM).
 *
 * Verifies:
 *   1. RemoteAppDockUI handles `app.launch.ack` and `app.action.ack` (ok + error + PID display,
 *      onAck callback, status pill/feedback bar, and preservation across `app.catalog.report`).
 *   2. PluginInspectorUI sends `plugin.list`, renders `plugin.list.res` cards (`id`, `name`,
 *      `version`, `state`, `permissions`), invokes `plugin.command`, and renders `plugin.command.res`
 *      results and errors.
 *   3. Controller `app.js` routes `app.launch.ack`, `app.action.ack`, `plugin.list.res`, and
 *      `plugin.command.res` to the active UI instances, shows toasts for RemoteApp acks, and
 *      opens/refreshes the Runtime Plugin Inspector drawer when connected.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { RemoteAppDockUI, YoYoFleetWallV8 } from "../apps/controller/v8-fleet-wall.js";
import { PluginInspectorUI, ProControlsV8 } from "../apps/controller/v8-pro-controls.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CTRL_DIR = join(ROOT, "apps", "controller");
const INDEX_HTML = readFileSync(join(CTRL_DIR, "index.html"), "utf8");
const TOOLS_SRC = readFileSync(join(CTRL_DIR, "tools.js"), "utf8");
const MULTIMON_SRC = readFileSync(join(CTRL_DIR, "v11-multimon-pip.js"), "utf8");
const APP_SRC = readFileSync(join(CTRL_DIR, "app.js"), "utf8");

function stripScripts(html: string): string {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 10,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await Promise.resolve();
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  await Promise.resolve();
  if (predicate()) return;
  throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms`);
}

function makeSandboxWindow() {
  const win = new Window({ url: "http://127.0.0.1:8787/" }) as AnyObj;
  win.document.write(`<!doctype html><html><body><div id="dock"></div><div id="plugins"></div></body></html>`);
  win.document.close();
  return win;
}

function bootControllerWithV8Globals() {
  const win = new Window({ url: "http://127.0.0.1:8787/" }) as AnyObj;
  win.document.write(stripScripts(INDEX_HTML));
  win.document.close();

  const sentMessages: AnyObj[] = [];
  const sockets: AnyObj[] = [];

  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    url: string;
    readyState = 1;
    binaryType = "arraybuffer";
    listeners = new Map<string, Array<(ev: AnyObj) => void>>();
    onopen: ((ev: AnyObj) => void) | null = null;
    onmessage: ((ev: AnyObj) => void) | null = null;
    onclose: ((ev: AnyObj) => void) | null = null;
    onerror: ((ev: AnyObj) => void) | null = null;

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => {
        this._emit("open", {});
      });
    }

    addEventListener(type: string, fn: (ev: AnyObj) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type)!.push(fn);
    }

    removeEventListener(type: string, fn: (ev: AnyObj) => void) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }

    send(data: unknown) {
      if (typeof data === "string") {
        try {
          sentMessages.push(JSON.parse(data));
        } catch {
          sentMessages.push({ raw: data });
        }
      }
    }

    close() {
      this.readyState = 3;
      this._emit("close", { code: 1000 });
    }

    _emit(type: string, ev: AnyObj) {
      const handler = (this as AnyObj)[`on${type}`];
      if (typeof handler === "function") handler(ev);
      const list = this.listeners.get(type) || [];
      for (const fn of list) fn(ev);
    }

    receiveJson(payload: AnyObj) {
      this._emit("message", { data: JSON.stringify(payload) });
    }
  }

  win.WebSocket = MockWebSocket;
  win.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ devices: [], groups: [], preferences: {} }),
    text: async () => "{}",
  });
  win.localStorage.setItem("yoyo_token", "tok-test");
  win.localStorage.setItem("yoyo_user", "alice");
  win.HTMLCanvasElement.prototype.getContext = () => ({
    clearRect() {},
    fillRect() {},
    drawImage() {},
    putImageData() {},
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    fillText() {},
    save() {},
    restore() {},
    scale() {},
    setTransform() {},
  });
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  // Attach ES-module v8 globals before app.js boots (mirrors browser module globals).
  win.YoYoFleetWallV8 = YoYoFleetWallV8;
  win.YoYoProControlsV8 = ProControlsV8;
  win.YoYoProV8 = { ProControlsV8, PluginInspectorUI };
  win.PluginInspectorUI = PluginInspectorUI;

  win.eval(TOOLS_SRC);
  win.eval(MULTIMON_SRC);
  win.eval(APP_SRC);

  return { win, sentMessages, sockets };
}

describe("v17 RemoteAppDockUI — app.launch.ack & app.action.ack handling", () => {
  it("tracks running status, PID, onAck hook, and dock status pill/feedback on app.launch.ack ok + error", async () => {
    const win = makeSandboxWindow();
    try {
      const ackEvents: AnyObj[] = [];
      const dock = new RemoteAppDockUI({
        doc: win.document,
        containerEl: win.document.getElementById("dock"),
        deviceId: "dev-1",
        roomId: "room-42",
        hooks: {
          onAck: (rec: AnyObj, raw: AnyObj) => ackEvents.push({ rec, raw }),
        },
      });

      dock.setCatalog([
        { appId: "terminal", name: "Terminal", running: false },
        { appId: "editor", name: "Code Editor", running: false },
      ]);

      // Launch ack: ok with PID
      const handledLaunch = dock.handleMessage({
        v: 1,
        type: "app.launch.ack",
        roomId: "room-42",
        deviceId: "dev-1",
        appId: "terminal",
        ok: true,
        pid: 43210,
        state: "running",
      });
      assert.equal(handledLaunch, true);

      await waitFor(
        () => Boolean(win.document.querySelector('.remoteapp-status-pill[data-app-id="terminal"]')),
        2000,
        10,
        "terminal running pill rendered",
      );

      const termStatus = dock.getAppStatus("terminal");
      assert.ok(termStatus);
      assert.equal(termStatus.status, "running");
      assert.equal(termStatus.pid, 43210);
      assert.equal(termStatus.lastAction, "launch");
      assert.equal(termStatus.error, null);
      assert.equal(typeof termStatus.updatedAt, "number");
      assert.equal(dock.getApp("terminal")?.running, true);
      assert.equal(ackEvents.length, 1);
      assert.equal(ackEvents[0].rec.pid, 43210);

      const pill = win.document.querySelector('.remoteapp-status-pill[data-app-id="terminal"]');
      assert.equal(pill.getAttribute("data-status"), "running");
      assert.equal(pill.getAttribute("data-pid"), "43210");
      assert.match(pill.textContent, /43210/);

      const feedback = win.document.querySelector(".remoteapp-feedback");
      assert.equal(feedback.hidden, false);
      assert.equal(feedback.getAttribute("data-status"), "ok");
      assert.match(feedback.textContent, /Terminal/);
      assert.match(feedback.textContent, /43210/);

      // Subsequent app.catalog.report while still running preserves PID
      dock.handleMessage({
        v: 1,
        type: "app.catalog.report",
        deviceId: "dev-1",
        apps: [
          { appId: "terminal", name: "Terminal", running: true },
          { appId: "editor", name: "Code Editor", running: false },
        ],
      });
      assert.equal(dock.getAppStatus("terminal")?.pid, 43210);

      // Launch ack: error case
      const handledErr = dock.handleMessage({
        v: 1,
        type: "app.launch.ack",
        roomId: "room-42",
        deviceId: "dev-1",
        appId: "editor",
        ok: false,
        pid: null,
        state: "failed",
        error: "view_only",
      });
      assert.equal(handledErr, true);
      const errStatus = dock.getAppStatus("editor");
      assert.ok(errStatus);
      assert.equal(errStatus.status, "error");
      assert.equal(errStatus.error, "view_only");
      assert.equal(errStatus.lastAction, "launch");
      assert.equal(ackEvents.length, 2);

      const errPill = win.document.querySelector('.remoteapp-status-pill[data-app-id="editor"]');
      assert.equal(errPill.getAttribute("data-status"), "error");
      assert.match(errPill.textContent, /view_only/);
      assert.equal(feedback.getAttribute("data-status"), "error");
      assert.match(feedback.textContent, /view_only/);
    } finally {
      await win.happyDOM.close();
    }
  });

  it("handles app.action.ack focus, close, and error transitions", async () => {
    const win = makeSandboxWindow();
    try {
      const dock = new RemoteAppDockUI({
        doc: win.document,
        containerEl: win.document.getElementById("dock"),
        deviceId: "dev-1",
        roomId: "room-7",
      });
      dock.setCatalog([{ appId: "browser", name: "Chromium", running: true }]);

      // Focus ok
      dock.handleMessage({
        v: 1,
        type: "app.action.ack",
        roomId: "room-7",
        deviceId: "dev-1",
        appId: "browser",
        action: "focus",
        ok: true,
        pid: 8888,
        state: "running",
      });
      assert.equal(dock.getAppStatus("browser")?.status, "running");
      assert.equal(dock.getAppStatus("browser")?.lastAction, "focus");
      assert.equal(dock.getAppStatus("browser")?.pid, 8888);

      // Close ok -> transitions to closed and clears running/pid
      dock.handleMessage({
        v: 1,
        type: "app.action.ack",
        roomId: "room-7",
        deviceId: "dev-1",
        appId: "browser",
        action: "close",
        ok: true,
        pid: null,
        state: "closed",
      });
      const closedStatus = dock.getAppStatus("browser");
      assert.equal(closedStatus?.status, "closed");
      assert.equal(closedStatus?.lastAction, "close");
      assert.equal(closedStatus?.pid, null);
      assert.equal(dock.getApp("browser")?.running, false);

      const closedPill = win.document.querySelector('.remoteapp-status-pill[data-app-id="browser"]');
      assert.equal(closedPill.getAttribute("data-status"), "closed");
      assert.match(closedPill.textContent, /已关闭/);

      // Action error
      dock.handleMessage({
        v: 1,
        type: "app.action.ack",
        roomId: "room-7",
        deviceId: "dev-1",
        appId: "browser",
        action: "focus",
        ok: false,
        pid: null,
        state: "failed",
        error: "not_running",
      });
      assert.equal(dock.getAppStatus("browser")?.status, "error");
      assert.equal(dock.getAppStatus("browser")?.error, "not_running");
    } finally {
      await win.happyDOM.close();
    }
  });
});

describe("v17 PluginInspectorUI — plugin.list / plugin.list.res / plugin.command / plugin.command.res", () => {
  it("requests plugin.list, renders plugin cards, invokes plugin.command, and displays ok/error results", async () => {
    const win = makeSandboxWindow();
    try {
      const sent: AnyObj[] = [];
      const inspector = new PluginInspectorUI({
        doc: win.document,
        containerEl: win.document.getElementById("plugins"),
        roomId: "room-plugins-1",
        send: (msg: AnyObj) => sent.push(msg),
      });

      // Clicking refresh sends plugin.list
      const refreshBtn = win.document.querySelector(".v8-plugin-refresh-btn");
      assert.ok(refreshBtn, "refresh button rendered");
      refreshBtn.click();
      await waitFor(
        () => sent.some((m) => m.type === "plugin.list"),
        2000,
        10,
        "plugin.list emitted",
      );
      assert.deepEqual(sent[0], { v: 1, type: "plugin.list", roomId: "room-plugins-1" });

      // Handle plugin.list.res -> renders plugin cards
      const handledList = inspector.handleMessage({
        v: 1,
        type: "plugin.list.res",
        roomId: "room-plugins-1",
        plugins: [
          {
            id: "com.yoyo.diag",
            name: "Host Diagnostics",
            version: "1.2.3",
            state: "active",
            permissions: ["session:read", "host:stats"],
          },
          {
            id: "com.yoyo.broken",
            name: "Faulty Plugin",
            version: "0.1.0",
            state: "quarantined",
            permissions: [],
          },
        ],
      });
      assert.equal(handledList, true);

      await waitFor(
        () => win.document.querySelectorAll(".v8-plugin-card").length === 2,
        2000,
        10,
        "plugin cards rendered",
      );

      const cards = Array.from(win.document.querySelectorAll(".v8-plugin-card")) as AnyObj[];
      assert.equal(cards[0].getAttribute("data-plugin-id"), "com.yoyo.diag");
      assert.equal(cards[0].getAttribute("data-plugin-state"), "active");
      assert.match(cards[0].textContent, /Host Diagnostics/);
      assert.match(cards[0].textContent, /com\.yoyo\.diag/);
      assert.match(cards[0].textContent, /v1\.2\.3/);
      assert.match(cards[0].textContent, /session:read/);
      assert.match(cards[0].textContent, /host:stats/);
      assert.equal(cards[1].getAttribute("data-plugin-state"), "quarantined");

      // Submit command through form -> sends plugin.command
      const pluginInput = win.document.querySelector(".v8-plugin-cmd-plugin");
      const cmdInput = win.document.querySelector(".v8-plugin-cmd-name");
      const argsInput = win.document.querySelector(".v8-plugin-cmd-args");
      const form = win.document.querySelector(".v8-plugin-cmd-form");

      pluginInput.value = "com.yoyo.diag";
      cmdInput.value = "diag.ping";
      argsInput.value = JSON.stringify({ verbose: true });
      form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));

      await waitFor(
        () => sent.some((m) => m.type === "plugin.command"),
        2000,
        10,
        "plugin.command emitted",
      );
      const cmdMsg = sent.find((m) => m.type === "plugin.command");
      assert.deepEqual(cmdMsg, {
        v: 1,
        type: "plugin.command",
        roomId: "room-plugins-1",
        pluginId: "com.yoyo.diag",
        command: "diag.ping",
        args: { verbose: true },
      });

      // Handle plugin.command.res (ok)
      const handledOk = inspector.handleMessage({
        v: 1,
        type: "plugin.command.res",
        roomId: "room-plugins-1",
        pluginId: "com.yoyo.diag",
        name: "diag.ping",
        ok: true,
        results: 1,
        value: { pong: true, uptime: 99 },
      });
      assert.equal(handledOk, true);
      const resultEl = win.document.querySelector(".v8-plugin-cmd-result");
      assert.equal(resultEl.getAttribute("data-status"), "ok");
      assert.match(resultEl.textContent, /diag\.ping/);
      assert.match(resultEl.textContent, /"pong": true/);
      assert.equal(inspector.getLastResult()?.ok, true);

      // Handle plugin.command.res (error)
      const handledErr = inspector.handleMessage({
        v: 1,
        type: "plugin.command.res",
        roomId: "room-plugins-1",
        pluginId: "com.yoyo.broken",
        name: "broken.boom",
        ok: false,
        results: 0,
        error: "permission_denied",
      });
      assert.equal(handledErr, true);
      assert.equal(resultEl.getAttribute("data-status"), "error");
      assert.match(resultEl.textContent, /permission_denied/);
      assert.equal(inspector.getLastResult()?.ok, false);
      assert.equal(inspector.getLastResult()?.error, "permission_denied");
    } finally {
      await win.happyDOM.close();
    }
  });
});

describe("v17 Controller app.js integration — RemoteApp acks & PluginInspectorUI routing", () => {
  it("routes app.launch.ack, app.action.ack, plugin.list.res, and plugin.command.res and triggers toasts & drawer", async () => {
    const { win, sentMessages, sockets } = bootControllerWithV8Globals();
    try {
      await waitFor(
        () =>
          sockets.length > 0 &&
          Boolean(win.document.querySelector('[data-remoteapp-dock="1"]')) &&
          Boolean(win.document.querySelector('[data-v8-plugin-inspector="1"]')),
        5000,
        10,
        "controller WS and v8 docks bound",
      );

      const ws = sockets[0];
      ws.receiveJson({
        v: 1,
        type: "session.started",
        room: {
          roomId: "room-live-9",
          deviceId: "dev-1",
          deviceName: "Test Host",
          width: 1280,
          height: 720,
        },
      });

      // Seed RemoteApp catalog then send app.launch.ack (ok)
      ws.receiveJson({
        v: 1,
        type: "app.catalog.report",
        deviceId: "dev-1",
        apps: [{ appId: "calc", name: "Calculator", running: false }],
      });
      ws.receiveJson({
        v: 1,
        type: "app.launch.ack",
        roomId: "room-live-9",
        deviceId: "dev-1",
        appId: "calc",
        ok: true,
        pid: 7777,
        state: "running",
      });

      await waitFor(
        () =>
          Boolean(win.document.querySelector('.remoteapp-status-pill[data-app-id="calc"][data-pid="7777"]')) &&
          /Calculator/.test(win.document.getElementById("toast")?.textContent || "") &&
          /7777/.test(win.document.getElementById("toast")?.textContent || ""),
        5000,
        10,
        "app.launch.ack routed to dock and toast",
      );

      // Send app.action.ack (error)
      ws.receiveJson({
        v: 1,
        type: "app.action.ack",
        roomId: "room-live-9",
        deviceId: "dev-1",
        appId: "calc",
        action: "close",
        ok: false,
        pid: null,
        state: "failed",
        error: "view_only",
      });

      await waitFor(
        () =>
          win.document.querySelector('.remoteapp-status-pill[data-app-id="calc"]')?.getAttribute("data-status") === "error" &&
          /view_only/.test(win.document.getElementById("toast")?.textContent || ""),
        5000,
        10,
        "app.action.ack error routed to dock and toast",
      );

      // Click the Plugin Inspector drawer tab -> opens #drawer-plugins-v8 and emits plugin.list
      const pluginTabBtn = win.document.getElementById("btn-drawer-plugins-v8");
      assert.ok(pluginTabBtn, "#btn-drawer-plugins-v8 exists");
      pluginTabBtn.click();

      await waitFor(
        () =>
          win.document.getElementById("drawer-plugins-v8")?.hidden === false &&
          sentMessages.some((m) => m.type === "plugin.list" && m.roomId === "room-live-9"),
        5000,
        10,
        "plugin drawer opened and plugin.list sent",
      );

      // Deliver plugin.list.res -> cards appear in #v8-plugin-inspector-root
      ws.receiveJson({
        v: 1,
        type: "plugin.list.res",
        roomId: "room-live-9",
        plugins: [
          { id: "p-hello", name: "Hello Plugin", version: "2.0.0", state: "active", permissions: ["session:read"] },
        ],
      });

      await waitFor(
        () => Boolean(win.document.querySelector('#v8-plugin-inspector-root .v8-plugin-card[data-plugin-id="p-hello"]')),
        5000,
        10,
        "plugin.list.res rendered in controller drawer",
      );

      // Deliver plugin.command.res -> result appears in inspector
      ws.receiveJson({
        v: 1,
        type: "plugin.command.res",
        roomId: "room-live-9",
        pluginId: "p-hello",
        name: "hello.greet",
        ok: true,
        results: 1,
        value: "hi from agent",
      });

      await waitFor(
        () => /hi from agent/.test(win.document.querySelector("#v8-plugin-inspector-root .v8-plugin-cmd-result")?.textContent || ""),
        5000,
        10,
        "plugin.command.res rendered in controller drawer",
      );
    } finally {
      await win.happyDOM.close();
    }
  });
});
