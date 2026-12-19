/**
 * Controller <-> Electron preload bridge (`window.yoyoDesktopShell`) wiring tests.
 *
 * Loads `apps/controller/index.html`, `apps/controller/v11-multimon-pip.js`, and
 * `apps/controller/app.js` inside a `happy-dom` Window with a realistic mock
 * `window.yoyoDesktopShell` bridge and verifies:
 *   - Display list fetch + `onDisplaysChanged` updates
 *   - Local agent status + live toggle button (`toggleAgent`)
 *   - `yoyoremote://` deep links (`getDeepLink` + `onDeepLink`)
 *   - Privacy curtain sync (`getPrivacyCurtain` + `onPrivacyCurtain` + `#btn-privacy` -> `setPrivacyCurtain`)
 *   - Fullscreen lock sync (`#btn-fullscreen` -> `setFullscreenLock`)
 *   - External link interception (`<a target="_blank" href="https://...">` -> `openExternal`)
 *   - Popout viewer query route (`?popout=1&displayId=2&screenId=s2&roomId=r1`) + `onMonitorPopout`
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CTRL_DIR = join(ROOT, "apps", "controller");
const INDEX_HTML = readFileSync(join(CTRL_DIR, "index.html"), "utf8");
const MULTIMON_SRC = readFileSync(join(CTRL_DIR, "v11-multimon-pip.js"), "utf8");
const APP_SRC = readFileSync(join(CTRL_DIR, "app.js"), "utf8");

function stripScripts(html: string): string {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
}

function makeMockDesktopShell() {
  const listeners = new Map<string, Array<(payload: AnyObj) => void>>();
  const calls: AnyObj[] = [];
  let agentRunning = true;
  let privacyEnabled = false;

  const sub = (name: string) => (cb: (payload: AnyObj) => void) => {
    const arr = listeners.get(name) || [];
    arr.push(cb);
    listeners.set(name, arr);
    return () => {
      const cur = listeners.get(name) || [];
      listeners.set(name, cur.filter((f) => f !== cb));
    };
  };

  const bridge = {
    getPlatformInfo: async () => ({ platform: "linux", packaged: true, controllerUrl: "http://127.0.0.1:8787/" }),
    getDisplays: async () => [
      { id: "1", label: "Built-in", primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { id: "2", label: "External 4K", primary: false, bounds: { x: 1920, y: 0, width: 2560, height: 1440 } },
    ],
    getAgentStatus: async () => ({ agentRunning, serverRunning: true }),
    toggleAgent: async () => {
      agentRunning = !agentRunning;
      const st = { agentRunning, serverRunning: true };
      calls.push({ op: "toggleAgent", status: st });
      for (const fn of listeners.get("agentStatus") || []) fn(st);
      return st;
    },
    getDeepLink: async () => null,
    getPrivacyCurtain: async () => ({ enabled: privacyEnabled }),
    setPrivacyCurtain: async (enabled: boolean) => {
      privacyEnabled = enabled;
      calls.push({ op: "setPrivacyCurtain", enabled });
      return { enabled };
    },
    setFullscreenLock: async (payload: AnyObj) => {
      calls.push({ op: "setFullscreenLock", payload });
      return payload;
    },
    openExternal: async (url: string) => {
      calls.push({ op: "openExternal", url });
      return { ok: true, url };
    },
    openMonitorPopout: async (payload: AnyObj) => {
      calls.push({ op: "openMonitorPopout", payload });
      return { ok: true, display: { id: payload.displayId || "2" } };
    },
    closeMonitorPopout: async (payload: AnyObj) => {
      calls.push({ op: "closeMonitorPopout", payload });
      return { ok: true, closed: true };
    },
    onDisplaysChanged: sub("displaysChanged"),
    onAgentStatus: sub("agentStatus"),
    onDeepLink: sub("deepLink"),
    onPrivacyCurtain: sub("privacyCurtain"),
    onMonitorPopout: sub("monitorPopout"),
    onMonitorPopoutClosed: sub("monitorPopoutClosed"),
  };

  const emit = (name: string, payload: AnyObj) => {
    for (const fn of (listeners.get(name) || []).slice()) fn(payload);
  };

  return { bridge, calls, emit };
}

function bootController(opts: { url?: string; desktopShell?: AnyObj } = {}) {
  const win = new Window({ url: opts.url || "http://127.0.0.1:8787/" }) as AnyObj;
  win.document.write(stripScripts(INDEX_HTML));
  win.document.close();
  // Stub minimal browser APIs app.js touches on boot.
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
  if (opts.desktopShell) {
    win.yoyoDesktopShell = opts.desktopShell;
  }
  win.eval(MULTIMON_SRC);
  win.eval(APP_SRC);
  return win;
}

const flush = () => new Promise((r) => setTimeout(r, 15));

describe("Controller <-> window.yoyoDesktopShell preload bridge wiring", () => {
  it("binds displays, agent status/toggle, deep links, privacy curtain, fullscreen lock, and external links", async () => {
    const mock = makeMockDesktopShell();
    const win = bootController({ desktopShell: mock.bridge });
    try {
      await flush();
      const ds = win.__yoyoDesktopShellState;
      assert.ok(ds, "window.__yoyoDesktopShellState exposed");
      assert.equal(ds.available, true);
      assert.equal(ds.bound, true);
      assert.equal(ds.displays.length, 2);
      assert.equal(ds.agentStatus.agentRunning, true);

      // Display hot-plug updates state
      mock.emit("displaysChanged", [
        { id: "1", label: "Built-in", primary: true },
        { id: "2", label: "External 4K", primary: false },
        { id: "3", label: "Travel USB-C", primary: false },
      ]);
      assert.equal(ds.displays.length, 3);

      // Local agent toggle button wired in sidebar footer
      const statusEl = win.document.getElementById("desktop-shell-agent-status");
      const toggleBtn = win.document.getElementById("btn-desktop-toggle-agent");
      assert.ok(statusEl && toggleBtn, "desktop agent control rendered");
      assert.match(statusEl.textContent, /运行中/);
      toggleBtn.click();
      await flush();
      assert.equal(ds.agentStatus.agentRunning, false);
      assert.match(statusEl.textContent, /已停止/);
      assert.ok(mock.calls.some((c) => c.op === "toggleAgent"));

      // Deep link delivered via preload listener
      mock.emit("deepLink", { deviceId: "host-01", code: "123456789" });
      assert.deepEqual({ ...ds.lastDeepLink }, { deviceId: "host-01", code: "123456789" });

      // Privacy curtain: main -> renderer and renderer -> main
      mock.emit("privacyCurtain", { enabled: true });
      assert.equal(ds.privacyCurtain, true);
      assert.equal(win.document.getElementById("btn-privacy").classList.contains("active"), true);
      win.document.getElementById("btn-privacy").click();
      await flush();
      assert.ok(mock.calls.some((c) => c.op === "setPrivacyCurtain" && c.enabled === false));

      // Fullscreen lock button -> setFullscreenLock
      win.document.getElementById("btn-fullscreen").click();
      await flush();
      assert.ok(mock.calls.some((c) => c.op === "setFullscreenLock" && c.payload.fullscreen === true));

      // External https link -> shell.openExternal
      const link = win.document.createElement("a");
      link.setAttribute("href", "https://github.com/wangdada8208/yoyoremote");
      link.setAttribute("target", "_blank");
      win.document.body.appendChild(link);
      link.click();
      await flush();
      assert.ok(mock.calls.some((c) => c.op === "openExternal" && c.url === "https://github.com/wangdada8208/yoyoremote"));
    } finally {
      await win.happyDOM.close();
    }
  });

  it("activates popout viewer mode from ?popout=1 query params and onMonitorPopout metadata", async () => {
    const mock = makeMockDesktopShell();
    const win = bootController({
      url: "http://127.0.0.1:8787/?popout=1&displayId=2&screenId=s2&roomId=room-77&label=External+4K",
      desktopShell: mock.bridge,
    });
    try {
      await flush();
      assert.equal(win.document.body.dataset.popoutMode, "1");
      assert.equal(win.document.body.dataset.popoutDisplayId, "2");
      assert.equal(win.document.body.dataset.popoutScreenId, "s2");
      assert.match(win.document.title, /External 4K/);

      // Main process pushes updated popout metadata on did-finish-load
      mock.emit("monitorPopout", {
        displayId: "2",
        screenId: "s2",
        roomId: "room-77",
        label: "Studio Display",
        bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
      });
      assert.match(win.document.title, /Studio Display/);
      assert.equal(win.__yoyoDesktopShellState.popoutMeta.roomId, "room-77");
    } finally {
      await win.happyDOM.close();
    }
  });
});
