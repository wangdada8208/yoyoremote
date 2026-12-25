/**
 * YoYoRemote v16 — Desktop Shell IPC & Tray Controls tests:
 *   - `yoyo:get-autostart` / `yoyo:set-autostart` (packages/desktop/src/autostart.ts,
 *     Electron login item API, and injectable override)
 *   - `yoyo:get-permissions` (packages/desktop/src/tcc-permissions.ts preflight)
 *   - `yoyo:get-hostd-status` (loopback GET /hostd/status with short timeout + live startHostd)
 *   - Preload bridge exposure (`getAutostart`, `setAutostart`, `getPermissions`, `getHostdStatus`)
 *   - Tray menu controls ("Launch at Login" checkbox + "Host Daemon Status" info item)
 *
 * Run via: node --test test/v16-desktop-shell-ipc.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

import { startHostd, type HostdInstance } from "../packages/agent/src/hostd.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DESKTOP_DIR = join(ROOT, "apps", "desktop-shell");
const MAIN_PATH = join(DESKTOP_DIR, "main.cjs");
const PRELOAD_PATH = join(DESKTOP_DIR, "preload.cjs");

function loadCjs(absPath: string, electronMock: AnyObj): AnyObj {
  const src = readFileSync(absPath, "utf8");
  const mod: AnyObj = { exports: {} };
  const realRequire = createRequire(absPath);
  const fakeRequire: AnyObj = (id: string) =>
    id === "electron" ? electronMock : realRequire(id);
  fakeRequire.main = undefined;
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", src);
  wrapper(mod.exports, fakeRequire, mod, absPath, dirname(absPath));
  return mod.exports;
}

function makeMockElectron(opts: AnyObj = {}): AnyObj {
  const ipcHandlers = new Map<string, AnyObj>();
  const exposed: AnyObj[] = [];
  let openAtLogin = opts.initialOpenAtLogin === true;
  const loginItemCalls: AnyObj[] = [];

  class FakeBrowserWindow {
    webContents = {
      sent: [] as AnyObj[],
      send(channel: string, payload: AnyObj) {
        this.sent.push({ channel, payload });
      },
      setWindowOpenHandler() {},
      on() {},
    };
    on() {}
    loadURL() { return Promise.resolve(); }
    show() {}
    hide() {}
    focus() {}
    isDestroyed() { return false; }
    destroy() {}
  }

  class FakeTray {
    tooltip: string | null = null;
    menu: AnyObj = null;
    setToolTip(t: string) { this.tooltip = t; }
    setContextMenu(m: AnyObj) { this.menu = m; }
    on() {}
    destroy() {}
  }

  const app: AnyObj = {
    isPackaged: false,
    commandLine: { appendSwitch() {} },
    on() {},
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient: () => true,
    whenReady: () => Promise.resolve(),
    quit() {},
    getVersion: () => "0.1.0",
  };

  if (opts.withLoginItemApi) {
    app.getLoginItemSettings = () => ({ openAtLogin });
    app.setLoginItemSettings = (settings: AnyObj) => {
      loginItemCalls.push(settings);
      if (settings && typeof settings.openAtLogin === "boolean") {
        openAtLogin = settings.openAtLogin;
      }
    };
  }

  const screen: AnyObj = new EventEmitter();
  screen.getAllDisplays = () => [];
  screen.getPrimaryDisplay = () => null;

  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    Tray: FakeTray,
    Menu: {
      buildFromTemplate(template: AnyObj) {
        return { template };
      },
    },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => false }),
      createEmpty: () => ({ isEmpty: () => true }),
    },
    screen,
    ipcMain: {
      handle(channel: string, fn: AnyObj) { ipcHandlers.set(channel, fn); },
      on(channel: string, fn: AnyObj) { ipcHandlers.set(`on:${channel}`, fn); },
    },
    shell: { openExternal: () => Promise.resolve() },
    contextBridge: {
      exposeInMainWorld(name: string, api: AnyObj) {
        exposed.push({ name, api });
      },
    },
    ipcRenderer: {
      invoke: () => Promise.resolve({ ok: true }),
      on: () => {},
      removeListener: () => {},
    },
    process: { versions: { electron: "36.4.0" } },
    _test: {
      ipcHandlers,
      exposed,
      loginItemCalls,
      get openAtLogin() { return openAtLogin; },
    },
  };
}

function makeFakeIpcRenderer(results: AnyObj = {}): AnyObj {
  const invokes: AnyObj[] = [];
  return {
    invokes,
    invoke(channel: string, payload?: AnyObj) {
      invokes.push({ channel, payload });
      return Promise.resolve(
        Object.prototype.hasOwnProperty.call(results, channel) ? results[channel] : { ok: true, channel },
      );
    },
    on() {},
    removeListener() {},
  };
}

function makeFakeSupervisedChild(pid: number) {
  let exitCb: ((code: number | null, signal: string | null) => void) | undefined;
  return {
    pid,
    kill() {
      exitCb?.(0, "SIGTERM");
    },
    onExit(cb: (code: number | null, signal: string | null) => void) {
      exitCb = cb;
    },
  };
}

async function invokeIpc(electronMock: AnyObj, channel: string, payload?: AnyObj, event: AnyObj = {}) {
  const fn = electronMock._test.ipcHandlers.get(channel);
  assert.ok(fn, `ipc handler registered: ${channel}`);
  return fn(event, payload);
}

const quietLogger = { log() {}, error() {}, warn() {} };
const mainMod = loadCjs(MAIN_PATH, makeMockElectron());

describe("v16 desktop shell: IPC channels & preload bridge exposure", () => {
  it("keeps main.cjs and preload.cjs IPC_CHANNELS in sync for all v16 channels", () => {
    const preload = loadCjs(PRELOAD_PATH, makeMockElectron());
    for (const [key, channel] of [
      ["GET_AUTOSTART", "yoyo:get-autostart"],
      ["SET_AUTOSTART", "yoyo:set-autostart"],
      ["GET_PERMISSIONS", "yoyo:get-permissions"],
      ["GET_HOSTD_STATUS", "yoyo:get-hostd-status"],
    ] as const) {
      assert.equal(mainMod.IPC_CHANNELS[key], channel);
      assert.equal(preload.IPC_CHANNELS[key], channel);
    }
  });

  it("exposes getAutostart, setAutostart, getPermissions, getHostdStatus on frozen window.yoyoDesktopShell", async () => {
    const electronMock = makeMockElectron();
    const preload = loadCjs(PRELOAD_PATH, electronMock);
    assert.equal(electronMock._test.exposed.length, 1);
    const exposedBridge = electronMock._test.exposed[0].api;
    assert.equal(Object.isFrozen(exposedBridge), true);
    for (const method of ["getAutostart", "setAutostart", "getPermissions", "getHostdStatus"]) {
      assert.equal(typeof exposedBridge[method], "function", `window.yoyoDesktopShell.${method}`);
    }

    const ipc = makeFakeIpcRenderer({
      "yoyo:get-autostart": { enabled: false, platform: "linux" },
      "yoyo:set-autostart": { ok: true, enabled: true, platform: "linux" },
      "yoyo:get-permissions": { platform: "linux", screenRecording: "granted", uinput: "granted", remediation: [] },
      "yoyo:get-hostd-status": { running: true, reachable: true, hostd: { ok: true, pid: 1234 }, error: null },
    });
    const bridge = preload.createDesktopShellBridge(ipc);

    assert.deepEqual(await bridge.getAutostart(), { enabled: false, platform: "linux" });
    assert.deepEqual(await bridge.setAutostart(true), { ok: true, enabled: true, platform: "linux" });
    assert.deepEqual(await bridge.getPermissions(), {
      platform: "linux",
      screenRecording: "granted",
      uinput: "granted",
      remediation: [],
    });
    assert.deepEqual(await bridge.getHostdStatus(), {
      running: true,
      reachable: true,
      hostd: { ok: true, pid: 1234 },
      error: null,
    });

    assert.deepEqual(ipc.invokes, [
      { channel: "yoyo:get-autostart", payload: undefined },
      { channel: "yoyo:set-autostart", payload: true },
      { channel: "yoyo:get-permissions", payload: undefined },
      { channel: "yoyo:get-hostd-status", payload: undefined },
    ]);

    // Preload validates boolean argument before crossing IPC
    assert.throws(() => bridge.setAutostart("yes"), TypeError);
    assert.throws(() => bridge.setAutostart(1), TypeError);
    assert.equal(ipc.invokes.length, 4);
  });

  it("registers all 4 new IPC channels and rejects untrusted sender frames", async () => {
    const electronMock = makeMockElectron();
    const shell = new mainMod.DesktopShell({
      electron: electronMock,
      platform: "linux",
      env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1" },
      controllerUrl: "https://control.example.com/app/index.html",
      appPath: DESKTOP_DIR,
      logger: quietLogger,
    });
    await shell.init({ createWindow: false });

    for (const ch of [
      "yoyo:get-autostart",
      "yoyo:set-autostart",
      "yoyo:get-permissions",
      "yoyo:get-hostd-status",
    ]) {
      assert.ok(electronMock._test.ipcHandlers.has(ch), `registered ${ch}`);
      await assert.rejects(
        () => invokeIpc(electronMock, ch, true, { senderFrame: { url: "https://evil.example/pwn" } }),
        TypeError,
      );
    }
    await shell.shutdown();
  });
});

describe("v16 desktop shell: autostart IPC round-trip", () => {
  it("round-trips via real packages/desktop/src/autostart.ts in an isolated temp homeDir", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "yoyo-v16-autostart-"));
    const commands: AnyObj[] = [];
    try {
      const electronMock = makeMockElectron();
      const shell = new mainMod.DesktopShell({
        electron: electronMock,
        platform: "linux",
        env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1" },
        controllerUrl: "file:///controller/index.html",
        appPath: DESKTOP_DIR,
        logger: quietLogger,
        autostartOptions: {
          homeDir: tmpHome,
          execPath: "/usr/local/bin/yoyoremote",
          executor: (spec: AnyObj) => {
            commands.push(spec);
            return { ok: true, stdout: "" };
          },
        },
      });
      await shell.init({ createWindow: false });

      const initial = await invokeIpc(electronMock, "yoyo:get-autostart");
      assert.equal(initial.enabled, false);
      assert.equal(initial.platform, "linux");
      assert.equal(initial.mechanism, "xdg-autostart+systemd-user");
      assert.equal(initial.supported, true);

      const enabled = await invokeIpc(electronMock, "yoyo:set-autostart", true);
      assert.equal(enabled.ok, true);
      assert.equal(enabled.enabled, true);
      assert.ok(existsSync(join(tmpHome, ".config", "autostart", "yoyoremote.desktop")));
      assert.ok(commands.some((c) => c.cmd === "systemctl" && c.args.includes("enable")));

      const afterEnable = await invokeIpc(electronMock, "yoyo:get-autostart");
      assert.equal(afterEnable.enabled, true);

      const disabled = await invokeIpc(electronMock, "yoyo:set-autostart", false);
      assert.equal(disabled.ok, true);
      assert.equal(disabled.enabled, false);
      assert.equal(existsSync(join(tmpHome, ".config", "autostart", "yoyoremote.desktop")), false);
      assert.ok(commands.some((c) => c.cmd === "systemctl" && c.args.includes("disable")));

      await assert.rejects(() => invokeIpc(electronMock, "yoyo:set-autostart", "true"), TypeError);
      await shell.shutdown();
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("supports Electron app.getLoginItemSettings / setLoginItemSettings on macOS/Windows", async () => {
    const electronMock = makeMockElectron({ withLoginItemApi: true, initialOpenAtLogin: false });
    const shell = new mainMod.DesktopShell({
      electron: electronMock,
      platform: "darwin",
      env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1" },
      controllerUrl: "file:///controller/index.html",
      appPath: DESKTOP_DIR,
      logger: quietLogger,
    });
    await shell.init({ createWindow: false });

    const s0 = await invokeIpc(electronMock, "yoyo:get-autostart");
    assert.equal(s0.enabled, false);
    assert.equal(s0.mechanism, "electron-login-item");

    const s1 = await invokeIpc(electronMock, "yoyo:set-autostart", true);
    assert.equal(s1.ok, true);
    assert.equal(s1.enabled, true);
    assert.equal(electronMock._test.openAtLogin, true);
    assert.equal(electronMock._test.loginItemCalls.length, 1);
    assert.equal(electronMock._test.loginItemCalls[0].openAtLogin, true);

    const s2 = await invokeIpc(electronMock, "yoyo:set-autostart", false);
    assert.equal(s2.ok, true);
    assert.equal(s2.enabled, false);
    assert.equal(electronMock._test.openAtLogin, false);

    await shell.shutdown();
  });
});

describe("v16 desktop shell: OS permission preflight IPC", () => {
  it("returns Linux screenRecording/accessibility/uinput status and remediation hints via tcc-permissions.ts", async () => {
    const electronMock = makeMockElectron();
    const shell = new mainMod.DesktopShell({
      electron: electronMock,
      platform: "linux",
      env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1", XDG_SESSION_TYPE: "wayland" },
      controllerUrl: "file:///controller/index.html",
      appPath: DESKTOP_DIR,
      logger: quietLogger,
      permissionsOptions: {
        deviceId: "linux-dev-1",
        probes: {
          uinputExists: true,
          uinputWritable: false,
          pipewireSocket: false,
          pulseSocket: false,
        },
      },
    });
    await shell.init({ createWindow: false });

    const perms = await invokeIpc(electronMock, "yoyo:get-permissions");
    assert.equal(perms.platform, "linux");
    assert.equal(perms.sessionKind, "wayland");
    assert.equal(perms.screenRecording, "denied");
    assert.equal(perms.accessibility, "not_required");
    assert.equal(perms.uinput, "denied");
    assert.equal(perms.inputDevice, "denied");
    assert.equal(perms.captureReady, false);
    assert.equal(perms.inputReady, false);
    assert.ok(Array.isArray(perms.remediation) && perms.remediation.length >= 2);
    assert.ok(perms.remediation.some((r: string) => r.includes("uinput") || r.includes("usermod")));
    assert.ok(Array.isArray(perms.checks) && perms.checks.length >= 4);
    assert.equal(perms.report.type, "host.permissions.report");

    await shell.shutdown();
  });

  it("returns macOS TCC screenRecording/accessibility status and System Settings remediation hints", async () => {
    const electronMock = makeMockElectron();
    const shell = new mainMod.DesktopShell({
      electron: electronMock,
      platform: "darwin",
      env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1" },
      controllerUrl: "file:///controller/index.html",
      appPath: DESKTOP_DIR,
      logger: quietLogger,
      permissionsOptions: {
        deviceId: "mac-dev-1",
        probes: {
          screenRecording: "denied",
          accessibility: "granted",
          microphone: "granted",
        },
      },
    });
    await shell.init({ createWindow: false });

    const perms = await invokeIpc(electronMock, "yoyo:get-permissions");
    assert.equal(perms.platform, "macos");
    assert.equal(perms.screenRecording, "denied");
    assert.equal(perms.accessibility, "granted");
    assert.equal(perms.captureReady, false);
    assert.equal(perms.inputReady, true);
    assert.ok(perms.remediation.some((r: string) => r.includes("x-apple.systempreferences")));

    await shell.shutdown();
  });
});

describe("v16 desktop shell: tray menu controls & live hostd supervisor health", () => {
  it("includes Launch at Login checkbox and Host Daemon Status info item in tray menu", async () => {
    let enabled = false;
    const electronMock = makeMockElectron();
    const shell = new mainMod.DesktopShell({
      electron: electronMock,
      platform: "linux",
      env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1" },
      controllerUrl: "file:///controller/index.html",
      appPath: DESKTOP_DIR,
      logger: quietLogger,
      autostartManager: {
        status: () => ({ enabled, platform: "linux", mechanism: "mock-autostart", detail: "mock" }),
        enable: () => { enabled = true; return { ok: true }; },
        disable: () => { enabled = false; return { ok: true }; },
      },
    });
    await shell.init({ createWindow: false });

    const findItem = (needle: string) =>
      shell.getTrayMenuTemplate().find((entry: AnyObj) => String(entry.label || "").includes(needle));

    const loginItem = findItem("Launch at Login");
    assert.ok(loginItem, "Launch at Login tray item exists");
    assert.equal(loginItem.type, "checkbox");
    assert.equal(loginItem.checked, false);
    assert.equal(typeof loginItem.click, "function");

    const hostdItem = findItem("Host Daemon Status");
    assert.ok(hostdItem, "Host Daemon Status info item exists");
    assert.equal(hostdItem.enabled, false);
    assert.match(hostdItem.label, /Unknown/);

    const waitForLaunchAtLoginChecked = async (expected: boolean, timeoutMs = 200) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (findItem("Launch at Login")?.checked === expected) {
          return;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
    };

    // Clicking "Launch at Login" toggles autostart and updates the checkbox
    loginItem.click();
    await waitForLaunchAtLoginChecked(true);
    assert.equal(enabled, true);
    assert.equal(findItem("Launch at Login").checked, true);

    findItem("Launch at Login").click();
    await waitForLaunchAtLoginChecked(false);
    assert.equal(enabled, false);
    assert.equal(findItem("Launch at Login").checked, false);

    await shell.shutdown();
  });

  it("queries a live startHostd instance via yoyo:get-hostd-status and updates tray status", async () => {
    let hostd: HostdInstance | null = null;
    try {
      let nextPid = 9100;
      hostd = await startHostd({
        host: "127.0.0.1",
        port: 0,
        autoStart: true,
        agentFactory: () => makeFakeSupervisedChild(nextPid++),
        healthdFactory: () => makeFakeSupervisedChild(nextPid++),
      });

      const electronMock = makeMockElectron();
      const shell = new mainMod.DesktopShell({
        electron: electronMock,
        platform: "linux",
        env: {
          YOYO_DISABLE_EMBEDDED_AUTOSTART: "1",
          YOYO_HOSTD_URL: hostd.baseUrl,
        },
        controllerUrl: "file:///controller/index.html",
        appPath: DESKTOP_DIR,
        logger: quietLogger,
        hostdTimeoutMs: 1000,
      });
      await shell.init({ createWindow: false });

      const liveStatus = await invokeIpc(electronMock, "yoyo:get-hostd-status");
      assert.equal(liveStatus.running, true);
      assert.equal(liveStatus.reachable, true);
      assert.equal(liveStatus.error, null);
      assert.equal(liveStatus.url, hostd.baseUrl);
      assert.ok(liveStatus.hostd && liveStatus.hostd.ok === true);
      assert.equal(liveStatus.hostd.pid, process.pid);
      assert.equal(liveStatus.hostd.children.agent.state, "running");
      assert.equal(liveStatus.hostd.children.healthd.state, "running");

      const trayHostdRunning = shell.getTrayMenuTemplate().find(
        (entry: AnyObj) => String(entry.label || "").includes("Host Daemon Status"),
      );
      assert.ok(trayHostdRunning);
      assert.equal(trayHostdRunning.enabled, false);
      assert.match(trayHostdRunning.label, new RegExp(`Running \\(PID ${process.pid}\\)`));

      // Stop hostd and confirm graceful offline status + tray update
      await hostd.stop();
      hostd = null;

      const offlineStatus = await invokeIpc(electronMock, "yoyo:get-hostd-status");
      assert.equal(offlineStatus.running, false);
      assert.equal(offlineStatus.reachable, false);
      assert.equal(offlineStatus.hostd, null);
      assert.ok(typeof offlineStatus.error === "string" && offlineStatus.error.length > 0);

      const trayHostdOffline = shell.getTrayMenuTemplate().find(
        (entry: AnyObj) => String(entry.label || "").includes("Host Daemon Status"),
      );
      assert.ok(trayHostdOffline);
      assert.match(trayHostdOffline.label, /Offline/);

      await shell.shutdown();
    } finally {
      if (hostd) await hostd.stop();
    }
  });

  it("handles hostd query timeouts and rejects non-loopback HTTP hostd URLs safely", async () => {
    const timedOut = await mainMod.queryHostdStatus({
      hostdUrl: "http://127.0.0.1:19877",
      timeoutMs: 25,
      fetchImpl: (_url: string, init: AnyObj) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    assert.equal(timedOut.running, false);
    assert.equal(timedOut.reachable, false);
    assert.equal(timedOut.hostd, null);
    assert.match(timedOut.error, /timeout/i);

    const rejected = await mainMod.queryHostdStatus({
      hostdUrl: "http://198.51.100.10:19877",
    });
    assert.equal(rejected.running, false);
    assert.equal(rejected.reachable, false);
    assert.equal(rejected.hostd, null);
    assert.match(rejected.error, /loopback/i);
  });
});

describe("v16 desktop shell: packaged-mode bundled desktop helpers", () => {
  it("loads bundled autostart.mjs and tcc-permissions.mjs from isolated resourcesPath without packages/desktop/src", async () => {
    const tmpResources = mkdtempSync(join(tmpdir(), "yoyo-v16-pkg-res-"));
    const isolatedAppPath = mkdtempSync(join(tmpdir(), "yoyo-v16-pkg-app-"));
    const tmpHome = mkdtempSync(join(tmpdir(), "yoyo-v16-pkg-home-"));
    const commands: AnyObj[] = [];
    try {
      const { bundleRuntime } = await import("../scripts/bundle-runtime.mjs");
      const runtimeOut = join(tmpResources, "runtime");
      await bundleRuntime({ outDir: runtimeOut, skipNative: true });

      const autostartBundle = join(runtimeOut, "desktop", "autostart.mjs");
      const permissionsBundle = join(runtimeOut, "desktop", "tcc-permissions.mjs");
      assert.ok(existsSync(autostartBundle), "desktop/autostart.mjs bundled");
      assert.ok(existsSync(permissionsBundle), "desktop/tcc-permissions.mjs bundled");

      // Confirm zero unbundled .ts imports in either desktop helper bundle.
      const tsImportRe = /\b(?:from|import|require)\s*\(?\s*["'][^"']*\.ts["']/;
      assert.equal(tsImportRe.test(readFileSync(autostartBundle, "utf8")), false, "autostart.mjs has zero .ts imports");
      assert.equal(tsImportRe.test(readFileSync(permissionsBundle, "utf8")), false, "tcc-permissions.mjs has zero .ts imports");

      // Sanity-check that isolatedAppPath has no parent packages/desktop/src tree.
      assert.equal(
        existsSync(join(isolatedAppPath, "..", "..", "packages", "desktop", "src", "autostart.ts")),
        false,
      );

      // Linux packaged mode: both getPermissions() and getAutostart()/setAutostart() work.
      const linuxElectron = makeMockElectron();
      linuxElectron.app.isPackaged = true;
      const linuxShell = new mainMod.DesktopShell({
        electron: linuxElectron,
        isPackaged: true,
        resourcesPath: tmpResources,
        appPath: isolatedAppPath,
        platform: "linux",
        env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1", XDG_SESSION_TYPE: "wayland" },
        controllerUrl: "file:///controller/index.html",
        logger: quietLogger,
        autostartOptions: {
          homeDir: tmpHome,
          execPath: "/opt/YoYoRemote/yoyoremote",
          executor: (spec: AnyObj) => {
            commands.push(spec);
            return { ok: true, stdout: "" };
          },
        },
        permissionsOptions: {
          deviceId: "pkg-linux-1",
          probes: {
            uinputExists: true,
            uinputWritable: false,
            pipewireSocket: true,
            pulseSocket: false,
          },
        },
      });
      await linuxShell.init({ createWindow: false });

      const linuxPerms = await linuxShell.getPermissions();
      assert.equal(linuxPerms.error, undefined);
      assert.equal(linuxPerms.platform, "linux");
      assert.equal(linuxPerms.sessionKind, "wayland");
      assert.equal(linuxPerms.uinput, "denied");
      assert.equal(linuxPerms.audioReady, true);
      assert.ok(Array.isArray(linuxPerms.checks) && linuxPerms.checks.length >= 4);
      assert.ok(linuxPerms.remediation.some((r: string) => r.includes("uinput") || r.includes("usermod")));
      assert.equal(linuxPerms.report?.type, "host.permissions.report");

      const auto0 = await linuxShell.getAutostart();
      assert.equal(auto0.supported, true);
      assert.equal(auto0.enabled, false);
      assert.equal(auto0.platform, "linux");
      assert.equal(auto0.mechanism, "xdg-autostart+systemd-user");

      const auto1 = await linuxShell.setAutostart(true);
      assert.equal(auto1.ok, true);
      assert.equal(auto1.enabled, true);
      assert.equal(auto1.mechanism, "xdg-autostart+systemd-user");
      assert.ok(existsSync(join(tmpHome, ".config", "autostart", "yoyoremote.desktop")));
      assert.ok(commands.some((c) => c.cmd === "systemctl" && c.args.includes("enable")));

      await linuxShell.shutdown();

      // macOS packaged mode: getPermissions() loads bundled tcc-permissions.mjs.
      const macElectron = makeMockElectron();
      macElectron.app.isPackaged = true;
      const macShell = new mainMod.DesktopShell({
        electron: macElectron,
        isPackaged: true,
        resourcesPath: tmpResources,
        appPath: isolatedAppPath,
        platform: "darwin",
        env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1" },
        controllerUrl: "file:///controller/index.html",
        logger: quietLogger,
        permissionsOptions: {
          deviceId: "pkg-mac-1",
          probes: {
            screenRecording: "denied",
            accessibility: "granted",
            microphone: "granted",
          },
        },
      });
      await macShell.init({ createWindow: false });

      const macPerms = await macShell.getPermissions();
      assert.equal(macPerms.error, undefined);
      assert.equal(macPerms.platform, "macos");
      assert.equal(macPerms.screenRecording, "denied");
      assert.equal(macPerms.accessibility, "granted");
      assert.ok(macPerms.remediation.some((r: string) => r.includes("x-apple.systempreferences")));

      await macShell.shutdown();
    } finally {
      rmSync(tmpResources, { recursive: true, force: true });
      rmSync(isolatedAppPath, { recursive: true, force: true });
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("does not fall back to repository .ts sources when isPackaged is true and bundles are missing", async () => {
    const emptyResources = mkdtempSync(join(tmpdir(), "yoyo-v16-pkg-empty-"));
    try {
      const electronMock = makeMockElectron();
      electronMock.app.isPackaged = true;
      const shell = new mainMod.DesktopShell({
        electron: electronMock,
        isPackaged: true,
        resourcesPath: emptyResources,
        appPath: DESKTOP_DIR, // even when repo checkout is adjacent, packaged mode must not load .ts
        platform: "linux",
        env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1" },
        controllerUrl: "file:///controller/index.html",
        logger: quietLogger,
      });
      await shell.init({ createWindow: false });

      const perms = await shell.getPermissions();
      assert.equal(perms.error, "permission preflight inspector unavailable");
      const auto = await shell.getAutostart();
      assert.equal(auto.supported, false);
      assert.equal(auto.mechanism, "unsupported");

      await shell.shutdown();
    } finally {
      rmSync(emptyResources, { recursive: true, force: true });
    }
  });
});
