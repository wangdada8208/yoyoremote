/**
 * v12 Desktop Shell tests:
 *   - apps/desktop-shell/main.cjs    (Electron main: GPU flags, single-instance,
 *     deep links, tray, agent/server lifecycle, popout IPC, clean shutdown)
 *   - apps/desktop-shell/preload.cjs (contextBridge `window.yoyoDesktopShell`)
 *   - apps/desktop-shell/package.json + electron-builder.yml schema completeness
 *   - .github/workflows/release-desktop.yml matrix/build completeness
 *
 * Run via: TMPDIR=/tmp node --test test/v12-desktop-shell.test.ts
 * Electron itself is mocked; no `npm install` of Electron is required.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DESKTOP_DIR = join(ROOT, "apps", "desktop-shell");
const MAIN_PATH = join(DESKTOP_DIR, "main.cjs");
const PRELOAD_PATH = join(DESKTOP_DIR, "preload.cjs");
const MAIN_SRC = readFileSync(MAIN_PATH, "utf8");
const PRELOAD_SRC = readFileSync(PRELOAD_PATH, "utf8");

/* ------------------------------------------------------------------ */
/* CJS loader with an injectable `electron` module                     */
/* ------------------------------------------------------------------ */

function loadCjs(absPath: string, electronMock: AnyObj): AnyObj {
  const src = readFileSync(absPath, "utf8");
  const mod: AnyObj = { exports: {} };
  const realRequire = createRequire(absPath);
  const fakeRequire: AnyObj = (id: string) =>
    id === "electron" ? electronMock : realRequire(id);
  fakeRequire.main = undefined; // never auto-boot under test
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", src);
  wrapper(mod.exports, fakeRequire, mod, absPath, dirname(absPath));
  return mod.exports;
}

/* ------------------------------------------------------------------ */
/* Mock Electron                                                       */
/* ------------------------------------------------------------------ */

function defaultDisplays(): AnyObj[] {
  return [
    {
      id: 1, label: "Built-in Retina", bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 }, size: { width: 1920, height: 1080 },
      scaleFactor: 2, rotation: 0, internal: true,
    },
    {
      id: 2, label: "External 4K", bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
      workArea: { x: 1920, y: 0, width: 2560, height: 1400 }, size: { width: 2560, height: 1440 },
      scaleFactor: 1, rotation: 0, internal: false,
    },
  ];
}

function makeMockElectron(opts: AnyObj = {}): AnyObj {
  const events: string[] = opts.events || [];
  const switches: string[] = [];
  const protocolCalls: AnyObj[][] = [];
  const appHandlers = new Map<string, AnyObj[]>();
  let quitCalls = 0;
  let lockCalls = 0;
  let displays = opts.displays || defaultDisplays();

  const app: AnyObj = {
    isPackaged: false,
    commandLine: {
      appendSwitch(name: string, value?: string) {
        switches.push(value !== undefined ? `${name}=${value}` : name);
      },
    },
    on(event: string, fn: AnyObj) {
      const arr = appHandlers.get(event) || [];
      arr.push(fn);
      appHandlers.set(event, arr);
    },
    requestSingleInstanceLock() {
      lockCalls++;
      return opts.lock !== false;
    },
    setAsDefaultProtocolClient(...args: AnyObj[]) {
      protocolCalls.push(args);
      return true;
    },
    quit() {
      quitCalls++;
      events.push("app.quit");
    },
    whenReady() {
      return Promise.resolve();
    },
    getVersion() {
      return "0.1.0";
    },
    getPath() {
      return join(ROOT, "apps", "desktop-shell");
    },
  };

  class FakeBrowserWindow {
    static instances: AnyObj[] = [];
    options: AnyObj;
    webContents: AnyObj;
    destroyed = false;
    visible = true;
    focused = 0;
    shown = 0;
    fullscreen: AnyObj = null;
    kiosk: AnyObj = null;
    alwaysOnTop: AnyObj = null;
    loadedUrl: string | null = null;
    loadedFile: string | null = null;
    _handlers = new Map<string, AnyObj[]>();

    constructor(options: AnyObj) {
      this.options = options;
      const contentsHandlers = new Map<string, AnyObj[]>();
      this.webContents = {
        sent: [] as AnyObj[],
        reloads: 0,
        _openHandler: null as AnyObj,
        send(channel: string, payload: AnyObj) {
          this.sent.push({ channel, payload });
        },
        reload() {
          this.reloads++;
        },
        reloadIgnoringCache() {
          this.reloads++;
        },
        setWindowOpenHandler(fn: AnyObj) {
          this._openHandler = fn;
        },
        on(event: string, fn: AnyObj) {
          const arr = contentsHandlers.get(event) || [];
          arr.push(fn);
          contentsHandlers.set(event, arr);
        },
        _emit(event: string, ...args: AnyObj[]) {
          for (const fn of contentsHandlers.get(event) || []) fn(...args);
        },
      };
      FakeBrowserWindow.instances.push(this);
    }
    on(event: string, fn: AnyObj) {
      const arr = this._handlers.get(event) || [];
      arr.push(fn);
      this._handlers.set(event, arr);
    }
    _emit(event: string, ...args: AnyObj[]) {
      for (const fn of this._handlers.get(event) || []) fn(...args);
    }
    loadURL(url: string) {
      this.loadedUrl = url;
      return Promise.resolve();
    }
    loadFile(file: string) {
      this.loadedFile = file;
      return Promise.resolve();
    }
    show() { this.visible = true; this.shown++; }
    hide() { this.visible = false; }
    focus() { this.focused++; }
    restore() { this.visible = true; }
    isMinimized() { return false; }
    isDestroyed() { return this.destroyed; }
    setFullScreen(v: AnyObj) { this.fullscreen = v; }
    setKiosk(v: AnyObj) { this.kiosk = v; }
    setAlwaysOnTop(v: AnyObj) { this.alwaysOnTop = v; }
    close() {
      const ev: AnyObj = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this._emit("close", ev);
      if (!ev.defaultPrevented) this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      eventswidget(this);
      this._emit("closed");
    }
  }
  function eventswidget(_w: AnyObj) { /* hook kept tiny; destruction asserted via flags */ }

  class FakeTray {
    static instances: AnyObj[] = [];
    icon: AnyObj;
    tooltip: string | null = null;
    menu: AnyObj = null;
    destroyed = false;
    _handlers = new Map<string, AnyObj[]>();
    constructor(icon: AnyObj) {
      this.icon = icon;
      FakeTray.instances.push(this);
    }
    setToolTip(text: string) { this.tooltip = text; }
    setContextMenu(menu: AnyObj) { this.menu = menu; }
    on(event: string, fn: AnyObj) {
      const arr = this._handlers.get(event) || [];
      arr.push(fn);
      this._handlers.set(event, arr);
    }
    _emit(event: string, ...args: AnyObj[]) {
      for (const fn of this._handlers.get(event) || []) fn(...args);
    }
    destroy() { this.destroyed = true; }
  }

  const screen: AnyObj = new EventEmitter();
  screen.getAllDisplays = () => displays;
  screen.getPrimaryDisplay = () => displays[0];

  const ipcHandlers = new Map<string, AnyObj>();
  const ipcMain: AnyObj = {
    handle(channel: string, fn: AnyObj) { ipcHandlers.set(channel, fn); },
    on(channel: string, fn: AnyObj) { ipcHandlers.set(`on:${channel}`, fn); },
  };

  const openedExternal: string[] = [];
  const shellObj: AnyObj = {
    openExternal(url: string) {
      openedExternal.push(url);
      return Promise.resolve();
    },
  };

  const exposed: AnyObj[] = [];
  const contextBridge: AnyObj = {
    exposeInMainWorld(name: string, api: AnyObj) {
      exposed.push({ name, api });
    },
  };

  const dialogCalls: AnyObj[] = [];
  let dialogResponse = typeof opts.dialogResponse === "number" ? opts.dialogResponse : 0;
  const dialogObj: AnyObj = {
    showMessageBox(...args: AnyObj[]) {
      const boxOpts = args.length > 1 ? args[1] : args[0];
      dialogCalls.push(boxOpts);
      return Promise.resolve({ response: dialogResponse });
    },
  };

  const electron: AnyObj = {
    app,
    BrowserWindow: FakeBrowserWindow,
    Tray: FakeTray,
    Menu: {
      buildFromTemplate(template: AnyObj) {
        return { template };
      },
    },
    nativeImage: {
      createFromPath(p: string) { return { path: p, isEmpty: () => false }; },
      createEmpty() { return { isEmpty: () => true }; },
    },
    screen,
    ipcMain,
    shell: shellObj,
    dialog: dialogObj,
    contextBridge,
    ipcRenderer: {
      invoke: () => Promise.resolve({ ok: true }),
      on: () => {},
      removeListener: () => {},
    },
    process: { versions: { electron: "36.4.0" } },
    _test: {
      switches, protocolCalls, appHandlers, ipcHandlers, openedExternal, exposed, events, dialogCalls,
      setDialogResponse(idx: number) { dialogResponse = idx; },
      get quitCalls() { return quitCalls; },
      get lockCalls() { return lockCalls; },
      setDisplays(next: AnyObj[]) { displays = next; },
      windows: FakeBrowserWindow.instances,
      trays: FakeTray.instances,
    },
  };
  return electron;
}

function makeFakeSpawn(opts: AnyObj = {}): AnyObj {
  const children: AnyObj[] = [];
  const calls: AnyObj[] = [];
  const events: string[] = opts.events || [];
  const spawnImpl = (cmd: string, args: string[], options: AnyObj) => {
    calls.push({ cmd, args, options });
    const child: AnyObj = new EventEmitter();
    child.pid = 4200 + children.length;
    child.exitCode = null;
    child.killedWith = [];
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (signal?: string) => {
      const sig = signal || "SIGTERM";
      child.killedWith.push(sig);
      events.push(`kill:${child.pid}:${sig}`);
      if (opts.stubborn && sig === "SIGTERM") return true; // ignore polite termination
      queueMicrotask(() => {
        if (child.exitCode === null) {
          child.exitCode = 0;
          child.emit("exit", 0, null);
        }
      });
      return true;
    };
    children.push(child);
    return child;
  };
  return { spawnImpl, children, calls };
}

function makeFakeIpcRenderer(results: AnyObj = {}): AnyObj {
  const invokes: AnyObj[] = [];
  const listeners = new Map<string, AnyObj[]>();
  return {
    invokes,
    invoke(channel: string, payload?: AnyObj) {
      invokes.push({ channel, payload });
      return Promise.resolve(
        Object.prototype.hasOwnProperty.call(results, channel) ? results[channel] : { ok: true, channel },
      );
    },
    on(channel: string, fn: AnyObj) {
      const arr = listeners.get(channel) || [];
      arr.push(fn);
      listeners.set(channel, arr);
    },
    removeListener(channel: string, fn: AnyObj) {
      const arr = listeners.get(channel) || [];
      listeners.set(channel, arr.filter((f: AnyObj) => f !== fn));
    },
    _emit(channel: string, payload: AnyObj) {
      for (const fn of (listeners.get(channel) || []).slice()) fn({}, payload);
    },
    _listenerCount(channel: string) {
      return (listeners.get(channel) || []).length;
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush(n = 6) {
  for (let i = 0; i < n; i++) await tick();
}
async function waitFor(cond: () => boolean, tries = 100) {
  for (let i = 0; i < tries; i++) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 2));
  }
  return cond();
}

const quietLogger = { log() {}, error() {}, warn() {} };

let mainMod: AnyObj = loadCjs(MAIN_PATH, makeMockElectron());
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let preloadModCache: AnyObj = null;

function loadPreload(electronMock: AnyObj): AnyObj {
  preloadModCache = loadCjs(PRELOAD_PATH, electronMock);
  return preloadModCache;
}

function makeShell(electronMock: AnyObj, extra: AnyObj = {}): AnyObj {
  const fake = extra.fake || makeFakeSpawn(extra.spawnOpts || {});
  const shell = new mainMod.DesktopShell({
    electron: electronMock,
    spawnImpl: fake.spawnImpl,
    platform: extra.platform || "linux",
    env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1" },
    controllerUrl: "file:///controller/index.html",
    appPath: DESKTOP_DIR,
    logger: quietLogger,
    ...(extra.deps || {}),
  });
  return { shell, fake };
}

async function invokeIpc(electronMock: AnyObj, channel: string, payload?: AnyObj, event: AnyObj = {}) {
  const fn = electronMock._test.ipcHandlers.get(channel);
  assert.ok(fn, `ipc handler registered: ${channel}`);
  return fn(event, payload);
}

/* ------------------------------------------------------------------ */
/* Module load / syntax                                                */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: module load & exports", () => {
  it("loads main.cjs and preload.cjs without Electron installed", () => {
    mainMod = loadCjs(MAIN_PATH, makeMockElectron());
    for (const key of [
      "GPU_FLAGS", "parseDeepLink", "buildDeepLink", "isAllowlistedExternalUrl",
      "buildWindowOptions", "buildTrayMenuTemplate", "sanitizePopoutRequest",
      "resolveControllerUrl", "AgentProcessManager", "DesktopShell", "IPC_CHANNELS",
      "buildLinuxDesktopEntry", "buildWindowsRegistryScript", "registerDefaultProtocolClient",
    ]) {
      assert.ok(key in mainMod, `main.cjs exports ${key}`);
    }
    const preload = loadPreload(makeMockElectron());
    for (const key of ["createDesktopShellBridge", "isAllowlistedExternalUrl", "sanitizePopoutRequest", "IPC_CHANNELS"]) {
      assert.ok(key in preload, `preload.cjs exports ${key}`);
    }
  });

  it("main process uses hardened BrowserWindow defaults and required lifecycle hooks", () => {
    assert.match(MAIN_SRC, /contextIsolation:\s*true/);
    assert.match(MAIN_SRC, /nodeIntegration:\s*false/);
    assert.match(MAIN_SRC, /sandbox:\s*true/);
    assert.ok(!/nodeIntegration:\s*true/.test(MAIN_SRC));
    assert.match(MAIN_SRC, /requestSingleInstanceLock/);
    assert.match(MAIN_SRC, /getAllDisplays\(\)/);
    assert.match(MAIN_SRC, /before-quit/);
    assert.match(MAIN_SRC, /open-url/);
    assert.ok(MAIN_SRC.includes("yoyo:popout-monitor"));
    assert.match(MAIN_SRC, /SIGKILL/);
    assert.match(PRELOAD_SRC, /exposeInMainWorld\('yoyoDesktopShell'/);
    assert.ok(!PRELOAD_SRC.includes("child_process"));
  });
});

/* ------------------------------------------------------------------ */
/* GPU flags                                                           */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: GPU hardware acceleration flags", () => {
  it("declares WebCodecs/WebGL2/WebRTC hardware-decode flags", () => {
    const joined = mainMod.GPU_FLAGS.join(" ");
    for (const flag of ["ignore-gpu-blocklist", "enable-gpu-rasterization", "enable-zero-copy"]) {
      assert.ok(mainMod.GPU_FLAGS.includes(flag), `GPU flag ${flag}`);
    }
    assert.match(joined, /enable-features=.*WebCodecsModeHardwareAcceleration/);
    assert.ok(mainMod.GPU_FLAGS.includes("enable-webgl"));
  });

  it("applyGpuFlags splits name=value switches onto commandLine", () => {
    const electronMock = makeMockElectron();
    const applied = mainMod.applyGpuFlags(electronMock.app);
    assert.deepEqual(electronMock._test.switches, mainMod.GPU_FLAGS);
    assert.equal(applied.length, mainMod.GPU_FLAGS.length);
    assert.deepEqual(mainMod.applyGpuFlags(null), []);
    assert.deepEqual(mainMod.applyGpuFlags({}), []);
  });
});

/* ------------------------------------------------------------------ */
/* Deep links                                                          */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: deep-link parsing", () => {
  it("parses yoyoremote://connect/<deviceId>?code=<9digit> and round-trips", () => {
    const parsed = mainMod.parseDeepLink("yoyoremote://connect/dev-01_Ab?code=123456789");
    assert.deepEqual({ ...parsed }, { deviceId: "dev-01_Ab", code: "123456789" });
    const built = mainMod.buildDeepLink("dev-01_Ab", "123456789");
    assert.equal(built, "yoyoremote://connect/dev-01_Ab?code=123456789");
    assert.deepEqual({ ...mainMod.parseDeepLink(built) }, { deviceId: "dev-01_Ab", code: "123456789" });
  });

  it("rejects malformed or hostile deep links", () => {
    const bad = [
      "",
      "not a url",
      "https://connect/dev-1?code=123456789",
      "yoyoremote://pair/dev-1?code=123456789",
      "yoyoremote://connect/dev-1",
      "yoyoremote://connect/dev-1?code=12345678",
      "yoyoremote://connect/dev-1?code=1234567890",
      "yoyoremote://connect/dev-1?code=abcdefghi",
      "yoyoremote://connect/?code=123456789",
      "yoyoremote://connect/dev-1/extra?code=123456789",
      "yoyoremote://connect/dev%2F1?code=123456789",
      "yoyoremote://user:pw123@connect/dev-1?code=123456789",
      "yoyoremote://connect/dev-1:8443?code=123456789",
      null,
      undefined,
      42,
    ];
    for (const raw of bad) {
      assert.equal(mainMod.parseDeepLink(raw), null, `reject: ${String(raw)}`);
    }
    assert.throws(() => mainMod.buildDeepLink("bad/id", "123456789"), TypeError);
    assert.throws(() => mainMod.buildDeepLink("dev-1", "123"), TypeError);
    assert.equal(mainMod.findDeepLinkInArgv(["app", "--flag", "yoyoremote://connect/d1?code=111222333"]).deviceId, "d1");
    assert.equal(mainMod.findDeepLinkInArgv(["app"]), null);
    assert.equal(mainMod.findDeepLinkInArgv(undefined), null);
  });

  it("registers the protocol per platform and builds Linux/Windows registrations", () => {
    const calls: AnyObj[] = [];
    const app = { setAsDefaultProtocolClient: (...a: AnyObj[]) => { calls.push(a); return true; } };
    assert.equal(mainMod.registerDefaultProtocolClient(app, { platform: "darwin" }), true);
    assert.deepEqual(calls[0], ["yoyoremote"]);
    assert.equal(
      mainMod.registerDefaultProtocolClient(app, { platform: "win32", execPath: "C:\\Apps\\YoYoRemote.exe" }),
      true,
    );
    assert.deepEqual(calls[1], ["yoyoremote", "C:\\Apps\\YoYoRemote.exe", []]);
    assert.equal(mainMod.registerDefaultProtocolClient({}, { platform: "linux" }), false);

    const desktop = mainMod.buildLinuxDesktopEntry({ exec: "yoyoremote" });
    assert.match(desktop, /\[Desktop Entry\]/);
    assert.match(desktop, /MimeType=x-scheme-handler\/yoyoremote;/);
    assert.match(desktop, /Exec=yoyoremote %u/);

    const writes: AnyObj[] = [];
    const fakeFs = {
      mkdirSync(dir: string) { writes.push({ op: "mkdir", dir }); },
      writeFileSync(file: string, content: string) { writes.push({ op: "write", file, content }); },
    };
    const written = mainMod.writeLinuxDesktopFile({ homeDir: "/home/tester", fsImpl: fakeFs });
    assert.equal(written, join("/home/tester", ".local", "share", "applications", "yoyoremote.desktop"));
    assert.match(writes[1].content, /x-scheme-handler\/yoyoremote/);
    const failingFs = {
      mkdirSync() { throw new Error("readonly"); },
      writeFileSync() {},
    };
    assert.equal(mainMod.writeLinuxDesktopFile({ homeDir: "/nope", fsImpl: failingFs }), null);

    const reg = mainMod.buildWindowsRegistryScript({ execPath: "C:\\Program Files\\YoYoRemote\\YoYoRemote.exe" });
    assert.ok(reg.includes("HKEY_CURRENT_USER\\Software\\Classes\\yoyoremote"));
    assert.ok(reg.includes('"%1"'));
  });
});

/* ------------------------------------------------------------------ */
/* External URL allowlist                                              */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: allowlisted openExternal (https-only)", () => {
  const preload = () => loadPreload(makeMockElectron());

  it("allowlist accepts only exact https hosts (main + preload agree)", () => {
    const pre = preload();
    for (const good of [
      "https://yoyoremote.app/download",
      "https://www.yoyoremote.app/docs",
      "https://updates.yoyoremote.app/releases/latest.yml",
      "https://github.com/yoyoremote/yoyoremote/releases",
    ]) {
      assert.equal(mainMod.isAllowlistedExternalUrl(good), true, good);
      assert.equal(pre.isAllowlistedExternalUrl(good), true, good);
    }
    const bad = [
      "http://github.com/x",
      "https://github.com.evil.example/x",
      "https://evilgithub.com/x",
      "https://yoyoremote.app.evil.example/",
      "https://user:pw123@github.com/x",
      "javascript:alert(1)",
      "data:text/html;base64,SGVsbG8=",
      "file:///etc/passwd",
      "yoyoremote://connect/dev-1?code=123456789",
      "",
      "not a url",
      null,
    ];
    for (const raw of bad) {
      assert.equal(mainMod.isAllowlistedExternalUrl(raw), false, String(raw));
      assert.equal(pre.isAllowlistedExternalUrl(raw), false, String(raw));
    }
  });

  it("shell.openExternal enforces the allowlist before touching the OS shell", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await assert.rejects(() => shell.openExternal("http://github.com/x"), TypeError);
    await assert.rejects(() => shell.openExternal("https://evil.example/x"), TypeError);
    assert.deepEqual(electronMock._test.openedExternal, []);
    const ok = await shell.openExternal("https://github.com/yoyoremote");
    assert.equal(ok.ok, true);
    assert.deepEqual(electronMock._test.openedExternal, ["https://github.com/yoyoremote"]);
  });

  it("preload bridge refuses non-allowlisted URLs before any IPC", async () => {
    const ipc = makeFakeIpcRenderer();
    const bridge = preload().createDesktopShellBridge(ipc);
    assert.throws(() => bridge.openExternal("http://github.com/x"), TypeError);
    assert.throws(() => bridge.openExternal("https://evil.example/x"), TypeError);
    assert.equal(ipc.invokes.length, 0);
    await bridge.openExternal("https://github.com/yoyoremote");
    assert.deepEqual(ipc.invokes[0], { channel: "yoyo:open-external", payload: "https://github.com/yoyoremote" });
  });
});

/* ------------------------------------------------------------------ */
/* Controller URL + window options                                     */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: controller URL & window hardening", () => {
  it("resolveControllerUrl honors env policy and packaged/dev layouts", () => {
    assert.equal(
      mainMod.resolveControllerUrl({ env: { YOYO_CONTROLLER_URL: "https://control.example.com/app" } }),
      "https://control.example.com/app",
    );
    assert.equal(
      mainMod.resolveControllerUrl({ env: { YOYO_CONTROLLER_URL: "http://127.0.0.1:8787/" } }),
      "http://127.0.0.1:8787/",
    );
    assert.throws(
      () => mainMod.resolveControllerUrl({ env: { YOYO_CONTROLLER_URL: "http://198.51.100.7/app" } }),
      TypeError,
    );
    const dev = mainMod.resolveControllerUrl({ env: {}, appPath: DESKTOP_DIR });
    assert.ok(dev.startsWith("file://") && dev.endsWith("/controller/index.html"), dev);
    const packaged = mainMod.resolveControllerUrl({
      env: {}, appPath: "/irrelevant", isPackaged: true, resourcesPath: "/opt/YoYoRemote/resources",
    });
    assert.equal(packaged, "http://127.0.0.1:8787/");
    const packagedCustomPort = mainMod.resolveControllerUrl({
      env: {}, appPath: "/irrelevant", isPackaged: true, resourcesPath: "/opt/YoYoRemote/resources", port: 9123,
    });
    assert.equal(packagedCustomPort, "http://127.0.0.1:9123/");
  });

  it("buildWindowOptions cannot be weakened by caller overrides", () => {
    const opts = mainMod.buildWindowOptions({
      width: 800, x: 10,
      webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false, webSecurity: false },
    });
    assert.equal(opts.webPreferences.nodeIntegration, false);
    assert.equal(opts.webPreferences.contextIsolation, true);
    assert.equal(opts.webPreferences.sandbox, true);
    assert.equal(opts.webPreferences.webSecurity, true);
    assert.equal(opts.webPreferences.allowRunningInsecureContent, false);
    assert.ok(String(opts.webPreferences.preload).endsWith("preload.cjs"));
    assert.equal(opts.x, 10);
  });
});

/* ------------------------------------------------------------------ */
/* Agent / server lifecycle                                            */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: embedded agent/server lifecycle", () => {
  it("startAll spawns server then agent and reports live status", () => {
    const fake = makeFakeSpawn();
    const mgr = new mainMod.AgentProcessManager({ spawnImpl: fake.spawnImpl, env: {}, platform: "linux", logger: quietLogger });
    const statuses: AnyObj[] = [];
    mgr.onStatus((s: AnyObj) => statuses.push(s));
    mgr.startAll();
    assert.equal(fake.calls.length, 2);
    assert.ok(String(fake.calls[0].args[0]).includes(join("packages", "server")), "server first");
    assert.ok(String(fake.calls[1].args[0]).includes(join("packages", "agent")), "agent second");
    assert.equal(fake.calls[0].options.windowsHide, true);
    const status = mgr.status();
    assert.equal(status.serverRunning, true);
    assert.equal(status.agentRunning, true);
    assert.equal(status.agentPid, fake.children[1].pid);
    assert.ok(statuses.length >= 2);
    assert.equal(mgr.isRunning("agent"), true);
  });

  it("toggleAgent starts then cleanly stops (SIGTERM, reaped)", async () => {
    const fake = makeFakeSpawn();
    const mgr = new mainMod.AgentProcessManager({ spawnImpl: fake.spawnImpl, env: {}, platform: "linux", logger: quietLogger });
    let status = await mgr.toggleAgent();
    assert.equal(status.agentRunning, true);
    status = await mgr.toggleAgent();
    assert.equal(status.agentRunning, false);
    assert.deepEqual(fake.children[0].killedWith, ["SIGTERM"]);
    assert.equal(mgr.children.size, 0);
  });

  it("escalates to SIGKILL for a stubborn child and still reaps it", async () => {
    const fake = makeFakeSpawn({ stubborn: true });
    const mgr = new mainMod.AgentProcessManager({
      spawnImpl: fake.spawnImpl, env: {}, platform: "linux", logger: quietLogger, graceMs: 15,
    });
    mgr.startAgent();
    const status = await mgr.stopRole("agent");
    assert.equal(status.agentRunning, false);
    assert.deepEqual(fake.children[0].killedWith, ["SIGTERM", "SIGKILL"]);
    assert.equal(mgr.children.size, 0);
  });

  it("stopAll is idempotent, shares one shutdown, and leaves zero children", async () => {
    const fake = makeFakeSpawn();
    const mgr = new mainMod.AgentProcessManager({ spawnImpl: fake.spawnImpl, env: {}, platform: "linux", logger: quietLogger });
    mgr.startAll();
    const p1 = mgr.stopAll();
    const p2 = mgr.stopAll();
    assert.equal(p1, p2);
    const [s1, s2] = await Promise.all([p1, p2]);
    assert.equal(s1.agentRunning, false);
    assert.equal(s2.serverRunning, false);
    await mgr.stopAll(); // second full shutdown is a no-op success
    assert.equal(mgr.children.size, 0);
    for (const child of fake.children) assert.deepEqual(child.killedWith, ["SIGTERM"]);
  });

  it("spontaneous child exit is reaped and broadcast", async () => {
    const fake = makeFakeSpawn();
    const mgr = new mainMod.AgentProcessManager({ spawnImpl: fake.spawnImpl, env: {}, platform: "linux", logger: quietLogger });
    const seen: AnyObj[] = [];
    mgr.onStatus((s: AnyObj) => seen.push(s));
    mgr.startAgent();
    const child = fake.children[0];
    child.exitCode = 1;
    child.emit("exit", 1, null);
    assert.equal(mgr.isRunning("agent"), false);
    assert.equal(seen[seen.length - 1].agentRunning, false);
  });
});

/* ------------------------------------------------------------------ */
/* App lifecycle: single instance, tray, deep links                    */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: app lifecycle", () => {
  it("init applies GPU flags, takes the single-instance lock, registers protocol/tray/ipc/window", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    const result = await shell.init();
    assert.equal(result.started, true);
    assert.ok(electronMock._test.switches.includes("ignore-gpu-blocklist"));
    assert.equal(electronMock._test.lockCalls, 1);
    assert.deepEqual(electronMock._test.protocolCalls[0], ["yoyoremote"]);
    assert.equal(electronMock._test.windows.length, 1);
    assert.equal(electronMock._test.windows[0].loadedUrl, "file:///controller/index.html");
    assert.equal(electronMock._test.trays.length, 1);
    assert.ok(electronMock._test.ipcHandlers.has("yoyo:popout-monitor"));
    assert.ok(electronMock._test.ipcHandlers.has("yoyo:get-displays"));
    assert.equal(electronMock._test.appHandlers.get("second-instance").length, 1);
    const again = await shell.init();
    assert.equal(again.reused, true);
    assert.equal(electronMock._test.windows.length, 1);
  });

  it("losing the single-instance lock quits immediately without windows/tray", async () => {
    const electronMock = makeMockElectron({ lock: false });
    const { shell } = makeShell(electronMock);
    const result = await shell.init();
    assert.equal(result.started, false);
    assert.equal(result.reason, "single-instance-lock");
    assert.equal(electronMock._test.quitCalls, 1);
    assert.equal(electronMock._test.windows.length, 0);
    assert.equal(electronMock._test.trays.length, 0);
  });

  it("second-instance argv deep link is delivered and focuses the window", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const win = electronMock._test.windows[0];
    win.hide();
    const handler = electronMock._test.appHandlers.get("second-instance")[0];
    handler({}, ["YoYoRemote", "yoyoremote://connect/dev-9?code=987654321"]);
    assert.deepEqual({ ...shell.getLastDeepLink() }, { deviceId: "dev-9", code: "987654321" });
    assert.equal(win.visible, true);
    assert.ok(win.focused >= 1);
    const sent = win.webContents.sent.filter((s: AnyObj) => s.channel === "yoyo:deep-link");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.deviceId, "dev-9");
  });

  it("macOS open-url deep link is prevented-default and parsed (invalid ones ignored)", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock, { platform: "darwin" });
    await shell.init();
    const handler = electronMock._test.appHandlers.get("open-url")[0];
    const ev: AnyObj = { prevented: false, preventDefault() { this.prevented = true; } };
    handler(ev, "yoyoremote://connect/mac-1?code=111000111");
    assert.equal(ev.prevented, true);
    assert.equal(shell.getLastDeepLink().deviceId, "mac-1");
    handler({}, "yoyoremote://connect/mac-1?code=nope");
    assert.equal(shell.getLastDeepLink().deviceId, "mac-1", "malformed link ignored");
  });

  it("closing the main window minimizes to tray instead of quitting", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const win = electronMock._test.windows[0];
    win.close();
    assert.equal(win.visible, false);
    assert.equal(win.destroyed, false);
    assert.equal(shell.state.minimizedToTray, true);
    assert.equal(electronMock._test.quitCalls, 0);
    shell.showMainWindow();
    assert.equal(win.visible, true);
    assert.equal(shell.state.minimizedToTray, false);
  });

  it("tray menu reflects live agent, privacy and quick-assist state; clicks act", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const template = shell.getTrayMenuTemplate();
    const byLabel = (substr: string) => template.find((i: AnyObj) => String(i.label || "").includes(substr));
    assert.ok(byLabel("Open Controller"));
    assert.ok(byLabel("Check for Updates"));
    assert.ok(byLabel("Quit"));
    const privacy = byLabel("Privacy Curtain");
    assert.equal(privacy.checked, false);
    assert.match(privacy.label, /Off/);
    assert.ok(byLabel("Start Local Agent"));

    shell.setPrivacyCurtain(true);
    const after = shell.getTrayMenuTemplate();
    const privacy2 = after.find((i: AnyObj) => String(i.label || "").includes("Privacy Curtain"));
    assert.equal(privacy2.checked, true);
    assert.match(privacy2.label, /On/);

    const code = shell.getQuickAssistCode();
    assert.match(code, /^\d{9}$/);
    assert.equal(shell.getQuickAssistCode(), code, "stable code");
    assert.ok(shell.getTrayMenuTemplate().some((i: AnyObj) => String(i.label || "").includes(code)));

    byLabel("Start Local Agent").click();
    await flush();
    assert.equal(shell.agentManager.status().agentRunning, true);
    assert.ok(shell.getTrayMenuTemplate().some((i: AnyObj) => String(i.label || "").includes("Stop Local Agent")));
    const tray = electronMock._test.trays[0];
    assert.match(tray.tooltip, /agent running/);
    assert.ok(tray.menu && tray.menu.template.length >= 7);
  });

  it("window-open handler denies everything except allowlisted https (opened externally)", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const win = electronMock._test.windows[0];
    const handler = win.webContents._openHandler;
    assert.deepEqual(handler({ url: "https://evil.example/phish" }), { action: "deny" });
    assert.deepEqual(handler({ url: "https://github.com/yoyoremote" }), { action: "deny" });
    await flush();
    assert.deepEqual(electronMock._test.openedExternal, ["https://github.com/yoyoremote"]);
  });

  it("before-quit reaps agent/server before app.quit and is idempotent", async () => {
    const events: string[] = [];
    const electronMock = makeMockElectron({ events });
    const fake = makeFakeSpawn({ events });
    const { shell } = makeShell(electronMock, { fake });
    await shell.init();
    shell.agentManager.startAll();
    shell.openMonitorPopout({ displayIndex: 1 });
    const handler = electronMock._test.appHandlers.get("before-quit")[0];
    const ev: AnyObj = { prevented: false, preventDefault() { this.prevented = true; } };
    handler(ev);
    assert.equal(ev.prevented, true, "first before-quit is deferred for cleanup");
    assert.ok(await waitFor(() => electronMock._test.quitCalls >= 1), "app.quit after cleanup");
    assert.equal(shell.agentManager.status().agentRunning, false);
    assert.equal(shell.agentManager.status().serverRunning, false);
    assert.equal(shell.agentManager.children.size, 0);
    assert.equal(electronMock._test.windows[1].destroyed, true, "popout destroyed");
    const quitAt = events.indexOf("app.quit");
    const killAt = events.findIndex((e: string) => e.startsWith("kill:"));
    assert.ok(killAt >= 0 && killAt < quitAt, `children killed (${killAt}) before quit (${quitAt})`);
    // Second before-quit pass must not preventDefault — Electron may really exit.
    const ev2: AnyObj = { prevented: false, preventDefault() { this.prevented = true; } };
    handler(ev2);
    assert.equal(ev2.prevented, false);
    await shell.shutdown();
    await shell.shutdown();
  });

  it("getPlatformInfo + checkForUpdates report honest status", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const info = shell.getPlatformInfo();
    assert.equal(info.protocol, "yoyoremote");
    assert.equal(info.electronVersion, "36.4.0");
    assert.equal(info.singleInstanceLock, true);
    assert.ok(info.gpuFlags.includes("enable-zero-copy"));
    const update = await shell.checkForUpdates();
    assert.equal(update.updateAvailable, false);
    assert.equal(update.reason, "no-update-feed-configured");
  });
});

/* ------------------------------------------------------------------ */
/* Displays, popouts, fullscreen lock                                  */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: displays & monitor popouts", () => {
  it("getDisplays normalizes screen.getAllDisplays() with the primary first", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const displays = shell.getDisplays();
    assert.equal(displays.length, 2);
    assert.equal(displays[0].primary, true);
    assert.equal(displays[0].id, "1");
    assert.equal(displays[1].label, "External 4K");
    assert.deepEqual(displays[1].bounds, { x: 1920, y: 0, width: 2560, height: 1440 });
  });

  it("openMonitorPopout binds a hardened window to the chosen display and reuses it", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const first = shell.openMonitorPopout({ displayId: "2" });
    assert.equal(first.ok, true);
    assert.equal(first.reused, false);
    assert.equal(first.display.id, "2");
    const win = first.window;
    assert.equal(win.options.x, 1920);
    assert.equal(win.options.y, 0);
    assert.equal(win.options.width, 2560);
    assert.match(win.options.title, /External 4K/);
    assert.equal(win.options.webPreferences.contextIsolation, true);
    assert.equal(win.options.webPreferences.sandbox, true);
    assert.match(win.loadedUrl, /^file:\/\/\/controller\/index\.html\?popout=1&displayId=2/);

    const second = shell.openMonitorPopout({ displayId: 2 });
    assert.equal(second.reused, true);
    assert.ok(win.focused >= 1);
    assert.equal(electronMock._test.windows.length, 2, "main + one popout, no duplicate");

    const closed = shell.closeMonitorPopout({ displayId: "2" });
    assert.equal(closed.closed, true);
    assert.equal(win.destroyed, true);
    assert.equal(shell.popouts.size, 0);
  });

  it("popout validation rejects unknown displays and malformed payloads", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    assert.throws(() => shell.openMonitorPopout({ displayId: "nope" }), RangeError);
    assert.throws(() => shell.openMonitorPopout({ displayIndex: 9 }), RangeError);
    assert.throws(() => shell.openMonitorPopout({ displayIndex: -1 }), RangeError);
    assert.throws(() => shell.openMonitorPopout({ mode: "orbit" }), TypeError);
    assert.throws(() => shell.openMonitorPopout("display-2"), TypeError);
    assert.equal(mainMod.sanitizePopoutRequest({ width: 99999 }).width, 7680, "dimensions clamped");
  });

  it("popout/fill-mode via IPC (yoyo:popout-monitor) returns a JSON-safe result", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const result = await invokeIpc(electronMock, "yoyo:popout-monitor", { displayIndex: 1, mode: "fullscreen" });
    assert.equal(result.ok, true);
    assert.equal(result.window, undefined, "BrowserWindow handle stripped at IPC boundary");
    assert.equal(result.display.id, "2");
    const popout = shell.popouts.get("2");
    assert.equal(popout.options.fullscreen, true);
    await assert.rejects(() => invokeIpc(electronMock, "yoyo:popout-monitor", { displayId: "ghost" }), RangeError);
  });

  it("fullscreen/kiosk lock drives native window state", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const main = electronMock._test.windows[0];
    const res = shell.setFullscreenLock({ kiosk: true });
    assert.deepEqual({ ...res }, { fullscreen: true, kiosk: true });
    assert.equal(main.kiosk, true);
    assert.equal(main.fullscreen, true);
    assert.equal(main.alwaysOnTop, true);
    assert.throws(() => shell.setFullscreenLock({ displayId: "ghost", fullscreen: true }), RangeError);
    assert.throws(() => shell.setFullscreenLock("lock"), TypeError);
  });

  it("display hot-plug broadcasts yoyo:displays-changed", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    const main = electronMock._test.windows[0];
    electronMock._test.setDisplays([
      ...defaultDisplays(),
      { id: 3, label: "USB-C Travel", bounds: { x: 4480, y: 0, width: 1280, height: 720 }, workArea: { x: 4480, y: 0, width: 1280, height: 720 }, size: { width: 1280, height: 720 }, scaleFactor: 1, rotation: 0 },
    ]);
    electronMock.screen.emit("display-added", electronMock.screen.getAllDisplays()[2]);
    const sent = main.webContents.sent.filter((s: AnyObj) => s.channel === "yoyo:displays-changed");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.length, 3);
  });
});

/* ------------------------------------------------------------------ */
/* IPC surface                                                         */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: IPC surface", () => {
  it("registers every documented channel exactly once", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock);
    await shell.init();
    assert.equal(shell.registerIpc(), false, "second registration is a no-op");
    for (const channel of [
      "yoyo:get-platform-info", "yoyo:get-displays", "yoyo:popout-monitor",
      "yoyo:close-monitor-popout", "yoyo:toggle-agent", "yoyo:get-agent-status",
      "yoyo:get-deep-link", "yoyo:open-external", "yoyo:set-privacy-curtain",
      "yoyo:get-privacy-curtain", "yoyo:get-quick-assist-code", "yoyo:set-fullscreen-lock",
      "yoyo:check-for-updates", "yoyo:show-main-window",
    ]) {
      assert.ok(electronMock._test.ipcHandlers.has(channel), channel);
    }
  });

  it("toggle-agent / quick-assist / privacy / deep-link round-trip over IPC", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock, { deps: { quickAssistCode: "456789012" } });
    await shell.init();
    const started = await invokeIpc(electronMock, "yoyo:toggle-agent");
    assert.equal(started.agentRunning, true);
    const stopped = await invokeIpc(electronMock, "yoyo:toggle-agent");
    assert.equal(stopped.agentRunning, false);
    assert.deepEqual({ ...(await invokeIpc(electronMock, "yoyo:get-quick-assist-code")) }, { code: "456789012" });
    assert.deepEqual({ ...(await invokeIpc(electronMock, "yoyo:set-privacy-curtain", true)) }, { enabled: true });
    assert.deepEqual({ ...(await invokeIpc(electronMock, "yoyo:get-privacy-curtain")) }, { enabled: true });
    await assert.rejects(() => invokeIpc(electronMock, "yoyo:set-privacy-curtain", "yes"), TypeError);
    assert.equal(await invokeIpc(electronMock, "yoyo:get-deep-link"), null);
    shell.handleDeepLink("yoyoremote://connect/ipcdev?code=222333444");
    assert.equal((await invokeIpc(electronMock, "yoyo:get-deep-link")).deviceId, "ipcdev");
    await assert.rejects(() => invokeIpc(electronMock, "yoyo:open-external", "http://github.com/x"), TypeError);
  });

  it("IPC rejects untrusted sender frames", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock, { deps: { controllerUrl: "https://control.example.com/app/index.html" } });
    await shell.init();
    const trusted = await invokeIpc(
      electronMock, "yoyo:get-platform-info", undefined,
      { senderFrame: { url: "https://control.example.com/app/index.html" } },
    );
    assert.equal(trusted.protocol, "yoyoremote");
    await assert.rejects(
      () => invokeIpc(electronMock, "yoyo:get-platform-info", undefined, { senderFrame: { url: "https://evil.example/x" } }),
      TypeError,
    );
    await assert.rejects(
      () => invokeIpc(electronMock, "yoyo:open-external", "https://github.com/x", { senderFrame: { url: "https://evil.example/x" } }),
      TypeError,
    );
  });
});

/* ------------------------------------------------------------------ */
/* Preload bridge                                                      */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: preload bridge", () => {
  it("auto-exposes a frozen window.yoyoDesktopShell in Electron", () => {
    const electronMock = makeMockElectron();
    loadPreload(electronMock);
    assert.equal(electronMock._test.exposed.length, 1);
    assert.equal(electronMock._test.exposed[0].name, "yoyoDesktopShell");
    const bridge = electronMock._test.exposed[0].api;
    assert.equal(Object.isFrozen(bridge), true);
    for (const key of [
      "getPlatformInfo", "getDisplays", "openMonitorPopout", "closeMonitorPopout",
      "toggleAgent", "getDeepLink", "openExternal", "setPrivacyCurtain",
      "setFullscreenLock", "getQuickAssistCode", "onDeepLink",
    ]) {
      assert.equal(typeof bridge[key], "function", key);
    }
    assert.throws(() => { bridge.tampered = true; }, TypeError);
  });

  it("bridge methods invoke the documented channels with sanitized payloads", async () => {
    const ipc = makeFakeIpcRenderer({ "yoyo:get-displays": [{ id: "1" }] });
    const bridge = loadPreload(makeMockElectron()).createDesktopShellBridge(ipc);
    assert.deepEqual(await bridge.getDisplays(), [{ id: "1" }]);
    await bridge.openMonitorPopout({ displayId: 2, width: 800, evil: "drop-me" });
    assert.deepEqual(ipc.invokes[1], {
      channel: "yoyo:popout-monitor",
      payload: { displayId: "2", width: 800 },
    });
    assert.throws(() => bridge.openMonitorPopout({ mode: "orbit" }), TypeError);
    assert.throws(() => bridge.openMonitorPopout({ displayIndex: -2 }), RangeError);
    assert.throws(() => bridge.setPrivacyCurtain("on"), TypeError);
    await bridge.setFullscreenLock({ kiosk: true });
    assert.deepEqual(ipc.invokes[2].payload, { fullscreen: false, kiosk: true, lockKeyboard: false, displayId: undefined });
    await bridge.toggleAgent();
    await bridge.getDeepLink();
    await bridge.checkForUpdates();
    assert.deepEqual(
      ipc.invokes.slice(3).map((i: AnyObj) => i.channel),
      ["yoyo:toggle-agent", "yoyo:get-deep-link", "yoyo:check-for-updates"],
    );
  });

  it("onDeepLink delivers only sanitized links and unsubscribes cleanly", () => {
    const ipc = makeFakeIpcRenderer();
    const bridge = loadPreload(makeMockElectron()).createDesktopShellBridge(ipc);
    const seen: AnyObj[] = [];
    const unsubscribe = bridge.onDeepLink((link: AnyObj) => seen.push(link));
    ipc._emit("yoyo:deep-link", { deviceId: "dev-7", code: "123123123", extra: "stripped" });
    ipc._emit("yoyo:deep-link", { deviceId: "bad/id", code: "123123123" });
    ipc._emit("yoyo:deep-link", { deviceId: "dev-7", code: "short" });
    assert.deepEqual(seen.map((s: AnyObj) => ({ ...s })), [{ deviceId: "dev-7", code: "123123123" }]);
    unsubscribe();
    assert.equal(ipc._listenerCount("yoyo:deep-link"), 0);
    ipc._emit("yoyo:deep-link", { deviceId: "dev-8", code: "123123123" });
    assert.equal(seen.length, 1);
    assert.throws(() => bridge.onDeepLink("not-a-function"), TypeError);
    assert.throws(() => loadPreload(makeMockElectron()).createDesktopShellBridge({}), TypeError);
  });

  it("preload popout sanitizer strips unknown fields and stringifies display ids", () => {
    const pre = loadPreload(makeMockElectron());
    const clean = pre.sanitizePopoutRequest({ displayId: 7, mode: "kiosk", width: 1920, shell: "escape" });
    assert.deepEqual(clean, { displayId: "7", mode: "kiosk", width: 1920 });
    assert.throws(() => pre.sanitizePopoutRequest(null), TypeError);
    assert.throws(() => pre.sanitizePopoutRequest({ width: "wide" }), TypeError);
  });

  it("onMonitorPopout and onMonitorPopoutClosed sanitize payloads and unsubscribe cleanly", () => {
    const ipc = makeFakeIpcRenderer();
    const bridge = loadPreload(makeMockElectron()).createDesktopShellBridge(ipc);
    const opened: AnyObj[] = [];
    const closed: AnyObj[] = [];
    const unsubOpen = bridge.onMonitorPopout((p: AnyObj) => opened.push(p));
    const unsubClose = bridge.onMonitorPopoutClosed((p: AnyObj) => closed.push(p));

    ipc._emit("yoyo:popout-monitor", {
      displayId: 2,
      screenId: "s2",
      roomId: "room-42",
      label: "External 4K",
      mode: "fullscreen",
      bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
      extra: "dropped",
    });
    ipc._emit("yoyo:popout-monitor", null);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].displayId, "2");
    assert.equal(opened[0].screenId, "s2");
    assert.equal(opened[0].roomId, "room-42");
    assert.equal(opened[0].extra, undefined);

    ipc._emit("yoyo:monitor-popout-closed", { displayId: 2, screenId: "s2", roomId: "room-42" });
    assert.equal(closed.length, 1);
    assert.deepEqual({ ...closed[0] }, { displayId: "2", screenId: "s2", roomId: "room-42" });

    unsubOpen();
    unsubClose();
    assert.equal(ipc._listenerCount("yoyo:popout-monitor"), 0);
    assert.equal(ipc._listenerCount("yoyo:monitor-popout-closed"), 0);
  });
});

/* ------------------------------------------------------------------ */
/* Embedded auto-start, loopback port selection & popout routing       */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: embedded auto-start & loopback port selection", () => {
  it("findAvailableLoopbackPort falls back to an ephemeral port when preferred port is busy", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const busyPort = (blocker.address() as net.AddressInfo).port;
    try {
      const chosen = await mainMod.findAvailableLoopbackPort(busyPort, "127.0.0.1");
      assert.ok(Number.isInteger(chosen) && chosen > 0 && chosen !== busyPort, `expected fallback port != ${busyPort}, got ${chosen}`);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("DesktopShell.init auto-starts server+agent on loopback, polls /api/health, and loads loopback HTTP URL", async () => {
    const electronMock = makeMockElectron();
    const fake = makeFakeSpawn();
    const healthUrls: string[] = [];
    const shell = new mainMod.DesktopShell({
      electron: electronMock,
      spawnImpl: fake.spawnImpl,
      platform: "linux",
      isPackaged: true,
      resourcesPath: "/opt/YoYoRemote/resources",
      env: {},
      appPath: DESKTOP_DIR,
      logger: quietLogger,
      findAvailablePort: async () => 18787,
      fetchImpl: async (url: string) => {
        healthUrls.push(url);
        return { status: 200, json: async () => ({ ok: true }) };
      },
      healthDeadlineMs: 1000,
      healthIntervalMs: 10,
    });

    const res = await shell.init();
    assert.equal(res.started, true);
    assert.equal(res.serverPort, 18787);
    assert.equal(shell.controllerUrl, "http://127.0.0.1:18787/");
    assert.equal(fake.calls.length, 2, "server and agent both spawned");
    assert.equal(fake.calls[0].options.env.HOST, "127.0.0.1");
    assert.equal(fake.calls[0].options.env.PORT, "18787");
    assert.equal(fake.calls[1].options.env.SERVER, "ws://127.0.0.1:18787");
    assert.deepEqual(healthUrls, ["http://127.0.0.1:18787/api/health"]);
    assert.equal(electronMock._test.windows[0].loadedUrl, "http://127.0.0.1:18787/");

    // Popout window loads the dedicated popout query route and enforces setWindowOpenHandler.
    const pop = shell.openMonitorPopout({ displayId: "2", screenId: "s2", roomId: "room-9" });
    assert.equal(pop.ok, true);
    const popUrl = new URL(pop.window.loadedUrl);
    assert.equal(popUrl.origin, "http://127.0.0.1:18787");
    assert.equal(popUrl.searchParams.get("popout"), "1");
    assert.equal(popUrl.searchParams.get("displayId"), "2");
    assert.equal(popUrl.searchParams.get("screenId"), "s2");
    assert.equal(popUrl.searchParams.get("roomId"), "room-9");
    assert.deepEqual(pop.window.webContents._openHandler({ url: "https://evil.example/" }), { action: "deny" });

    // did-finish-load delivers popout metadata; closing notifies main window.
    pop.window.webContents._emit("did-finish-load");
    const popSent = pop.window.webContents.sent.filter((s: AnyObj) => s.channel === "yoyo:popout-monitor");
    assert.equal(popSent.length, 1);
    assert.equal(popSent[0].payload.screenId, "s2");
    assert.equal(popSent[0].payload.roomId, "room-9");

    shell.closeMonitorPopout({ screenId: "s2" });
    const mainClosedEvts = electronMock._test.windows[0].webContents.sent.filter(
      (s: AnyObj) => s.channel === "yoyo:monitor-popout-closed",
    );
    assert.equal(mainClosedEvts.length, 1);
    assert.equal(mainClosedEvts[0].payload.screenId, "s2");

    await shell.shutdown();
    assert.equal(shell.agentManager.children.size, 0);
  });

  it("DesktopShell.init reaps both child processes if /api/health fails", async () => {
    const electronMock = makeMockElectron();
    const fake = makeFakeSpawn();
    const shell = new mainMod.DesktopShell({
      electron: electronMock,
      spawnImpl: fake.spawnImpl,
      platform: "linux",
      isPackaged: true,
      resourcesPath: "/opt/YoYoRemote/resources",
      env: {},
      appPath: DESKTOP_DIR,
      logger: quietLogger,
      findAvailablePort: async () => 18788,
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
      healthDeadlineMs: 40,
      healthIntervalMs: 10,
    });

    await assert.rejects(() => shell.init(), /ECONNREFUSED|timed out/);
    assert.equal(fake.calls.length, 2);
    assert.equal(shell.agentManager.children.size, 0, "all spawned children reaped on startup failure");
    assert.equal(electronMock._test.windows.length, 0, "main window not opened after startup failure");
  });
});

/* ------------------------------------------------------------------ */
/* package.json / electron-builder.yml / workflow schema               */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: packaging schema", () => {
  const pkg = JSON.parse(readFileSync(join(DESKTOP_DIR, "package.json"), "utf8"));
  const builderYml = readFileSync(join(DESKTOP_DIR, "electron-builder.yml"), "utf8");
  const workflowYml = readFileSync(join(ROOT, ".github", "workflows", "release-desktop.yml"), "utf8");

  it("package.json is a complete Electron app manifest", () => {
    assert.equal(pkg.name, "@yoyoremote/desktop-shell");
    assert.equal(pkg.main, "main.cjs");
    assert.match(pkg.dependencies["electron-updater"], /^\^?\d+\.\d+\.\d+$/, "electron-updater in runtime dependencies");
    assert.equal(pkg.devDependencies["electron-updater"], undefined, "electron-updater not in devDependencies");
    assert.match(pkg.devDependencies.electron, /^\^?\d+\.\d+\.\d+$/);
    assert.match(pkg.devDependencies["electron-builder"], /^\^?\d+\.\d+\.\d+$/);
    assert.ok(pkg.scripts.start.includes("electron"));
    for (const script of ["dist:win", "dist:mac", "dist:linux"]) {
      assert.ok(pkg.scripts[script].includes("electron-builder"), script);
      assert.ok(pkg.scripts[script].includes("electron-builder.yml"), script);
      assert.ok(pkg.scripts[script].includes("--publish never"), script);
    }
    assert.ok(pkg.scripts["dist:win"].includes("--win"));
    assert.ok(pkg.scripts["dist:win"].includes("--x64"));
    assert.ok(pkg.scripts["dist:mac"].includes("--mac"));
    assert.ok(pkg.scripts["dist:mac"].includes("--arm64"));
    assert.ok(pkg.scripts["dist:linux"].includes("--linux"));
  });

  it("electron-builder.yml covers Windows NSIS, macOS DMG and Linux AppImage/deb", () => {
    assert.ok(!builderYml.includes("\t"), "YAML must not contain tabs");
    for (const needle of [
      "appId: app.yoyoremote.desktop",
      "productName: YoYoRemote",
      "schemes:",
      "- yoyoremote",
      "target: nsis",
      "target: dmg",
      "target: zip",
      "target: AppImage",
      "target: deb",
      "createDesktopShortcut: true",
      'artifactName: ${productName}-Setup-${version}-${arch}.${ext}',
      "hardenedRuntime: true",
      "gatekeeperAssess: false",
      "entitlements: entitlements.mac.plist",
      "NSMicrophoneUsageDescription",
      "NSScreenCaptureDescription",
      "NSCameraUsageDescription",
      "category: public.app-category.utilities",
      "executableName: yoyoremote",
      "publish: null",
    ]) {
      assert.ok(builderYml.includes(needle), `electron-builder.yml contains: ${needle}`);
    }
    // No bogus MimeType line expected: protocol registration uses `protocols:`.
    assert.ok(builderYml.includes("protocols:"));
    for (const arch of ["- x64", "- arm64"]) {
      assert.ok(builderYml.includes(arch), `arch ${arch}`);
    }
    assert.ok(builderYml.includes('from: ../controller/'));
    assert.ok(builderYml.includes("to: controller/"));
  });

  it("electron-builder.yml ships every native addon via extraResources", () => {
    assert.ok(builderYml.includes("extraResources:"));
    for (const addon of ["yoyo_native.node", "yoyo_opus.node", "yoyo_win32.node", "yoyo_macos.node", "yoyo_x11_hid.node"]) {
      assert.ok(builderYml.includes(addon), `extraResources mentions ${addon}`);
      assert.ok(builderYml.includes(`native-addons/${addon}`) || builderYml.includes("native-addons/"), addon);
    }
    assert.ok(builderYml.includes('"**/*.node"'), "addons unpacked from ASAR");
    assert.ok(builderYml.includes("npmRebuild: false"), "addons prebuilt against Electron ABI in CI");
  });

  it("release workflow builds the full runner/arch matrix and publishes artifacts", () => {
    assert.ok(!workflowYml.includes("\t"), "workflow YAML must not contain tabs");
    for (const needle of [
      "windows-latest",
      "macos-14",
      "ubuntu-latest",
      "node-gyp",
      "electronjs.org/headers",
      "native-addons",
      "yoyo_win32",
      "yoyo_macos",
      "yoyo_x11_hid",
      "electron-builder --config electron-builder.yml --publish never --win --x64",
      "--mac --${ARCH}",
      "--linux --x64",
      "actions/upload-artifact@v4",
      "actions/download-artifact@v4",
      "softprops/action-gh-release@v2",
      "node --test test/v12-desktop-shell.test.ts",
      "com.apple.security.cs.disable-library-validation",
      "plutil -lint",
      "entitlements.mac.plist",
      "startsWith(github.ref, 'refs/tags/v')",
      "fail-fast: false",
    ]) {
      assert.ok(workflowYml.includes(needle), `workflow contains: ${needle}`);
    }
    // Every matrix leg declares its platform addon + arch.
    assert.match(workflowYml, /platform_addon: win32/);
    assert.match(workflowYml, /platform_addon: macos/);
    assert.match(workflowYml, /platform_addon: x11_hid/);
    assert.match(workflowYml, /arch: arm64/);
  });

  it("release workflow compiles real mac_capture_hid.m and win_capture_hid.c addons and aligns root workspaces", () => {
    // Parse every binding.gyp heredoc embedded in release-desktop.yml and inspect targets.
    const heredocs = [...workflowYml.matchAll(/cat > apps\/desktop-shell\/native-build\/binding\.gyp <<EOF\n([\s\S]*?)\n\s*EOF/g)];
    assert.equal(heredocs.length, 3, "expected linux, macOS, and Windows binding.gyp blocks");

    const targetsByName = new Map<string, Record<string, unknown>>();
    for (const [, raw] of heredocs) {
      const normalized = raw.replace(/\$\{SRC\}/g, "../../../packages/native-core/src");
      const parsed = JSON.parse(normalized) as { targets: Array<Record<string, unknown>> };
      assert.ok(Array.isArray(parsed.targets));
      for (const t of parsed.targets) {
        targetsByName.set(String(t.target_name), t);
      }
    }

    const macTarget = targetsByName.get("yoyo_macos") as {
      sources: string[];
      xcode_settings?: { OTHER_CFLAGS?: string[] };
      libraries?: string[];
    };
    assert.ok(macTarget, "yoyo_macos target present");
    assert.ok(macTarget.sources.some((s) => s.endsWith("mac_capture_hid.m")), "yoyo_macos compiles mac_capture_hid.m");
    assert.ok(!macTarget.sources.some((s) => s.includes("simd_core.c") || s.includes("addon.c")), "yoyo_macos must not compile decoy simd_core.c/addon.c");
    assert.ok(macTarget.xcode_settings?.OTHER_CFLAGS?.includes("-ObjC"), "yoyo_macos passes -ObjC");
    for (const fw of ["CoreGraphics", "CoreFoundation", "ApplicationServices", "AppKit", "CoreAudio", "AudioToolbox"]) {
      assert.ok(
        macTarget.libraries?.includes(`-framework ${fw}`),
        `yoyo_macos links -framework ${fw}`,
      );
    }

    const winTarget = targetsByName.get("yoyo_win32") as {
      sources: string[];
      libraries?: string[];
      msvs_settings?: {
        VCCLCompilerTool?: { AdditionalOptions?: string[] };
        VCLinkerTool?: { AdditionalOptions?: string[] };
      };
    };
    assert.ok(winTarget, "yoyo_win32 target present");
    assert.ok(winTarget.sources.some((s) => s.endsWith("win_capture_hid.c")), "yoyo_win32 compiles win_capture_hid.c");
    assert.ok(!winTarget.sources.some((s) => s.includes("simd_core.c") || s.includes("addon.c")), "yoyo_win32 must not compile decoy simd_core.c/addon.c");
    assert.ok(winTarget.msvs_settings?.VCCLCompilerTool?.AdditionalOptions?.includes("/std:c11"), "yoyo_win32 passes /std:c11");
    for (const lib of ["user32.lib", "gdi32.lib", "ole32.lib", "uuid.lib", "dxgi.lib", "d3d11.lib", "dwmapi.lib", "delayimp.lib"]) {
      assert.ok(winTarget.libraries?.includes(lib), `yoyo_win32 links ${lib}`);
    }
    assert.ok(winTarget.msvs_settings?.VCLinkerTool?.AdditionalOptions?.includes("/DELAYLOAD:dxgi.dll"), "yoyo_win32 delay-loads dxgi.dll");
    assert.ok(winTarget.msvs_settings?.VCLinkerTool?.AdditionalOptions?.includes("/DELAYLOAD:d3d11.dll"), "yoyo_win32 delay-loads d3d11.dll");

    // Root package.json workspaces must exclude apps/* so npm ci matches package-lock.json,
    // while release-desktop.yml still installs apps/desktop-shell separately.
    const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { workspaces?: string[] };
    assert.ok(Array.isArray(rootPkg.workspaces), "root package.json defines workspaces");
    assert.ok(!rootPkg.workspaces.includes("apps/*"), "root package.json excludes apps/*");
    assert.ok(workflowYml.includes("npm ci --ignore-scripts --workspaces=false"));
    assert.ok(workflowYml.includes("npm install --prefix apps/desktop-shell"));
  });
});

/* ------------------------------------------------------------------ */
/* Auto-updater lifecycle, IPC, preload & tray transitions             */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: auto-updater lifecycle, IPC & tray actions", () => {
  function makeFakeAutoUpdater() {
    const emitter: AnyObj = new EventEmitter();
    emitter.autoDownload = true;
    emitter.feedConfigs = [] as AnyObj[];
    emitter.checkCalls = 0;
    emitter.downloadCalls = 0;
    emitter.quitAndInstallCalls = [] as AnyObj[];
    emitter.setFeedURL = (cfg: AnyObj) => { emitter.feedConfigs.push(cfg); };
    emitter.checkForUpdates = async () => {
      emitter.checkCalls += 1;
      emitter.emit("checking-for-update");
      const updateInfo = { version: "0.2.0", releaseName: "v0.2.0", releaseDate: "2026-12-21T00:00:00Z" };
      emitter.emit("update-available", updateInfo);
      return { updateInfo };
    };
    emitter.downloadUpdate = async () => {
      emitter.downloadCalls += 1;
      emitter.emit("download-progress", { percent: 42.4, bytesPerSecond: 1024000, transferred: 424000, total: 1000000 });
      emitter.emit("update-downloaded", { version: "0.2.0", releaseName: "v0.2.0" });
      return ["/tmp/yoyoremote-0.2.0.AppImage"];
    };
    emitter.quitAndInstall = (isSilent: boolean, isForceRunAfter: boolean) => {
      emitter.quitAndInstallCalls.push({ isSilent, isForceRunAfter });
    };
    return emitter;
  }

  it("wires check -> download -> progress -> downloaded -> quitAndInstall over IPC and tray, reaping children", async () => {
    const electronMock = makeMockElectron();
    const fake = makeFakeSpawn();
    const fakeUpdater = makeFakeAutoUpdater();
    const { shell } = makeShell(electronMock, {
      fake,
      deps: {
        env: { YOYO_DISABLE_EMBEDDED_AUTOSTART: "1", YOYO_UPDATE_URL: "https://updates.yoyoremote.app/releases/" },
        autoUpdater: fakeUpdater,
      },
    });
    await shell.init();
    shell.agentManager.startAll();
    const pop = shell.openMonitorPopout({ displayIndex: 1 });
    const mainWin = electronMock._test.windows[0];

    // 1. Check for updates via IPC
    const checkRes = await invokeIpc(electronMock, "yoyo:check-for-updates");
    assert.equal(checkRes.reason, "ok");
    assert.equal(checkRes.updateAvailable, true);
    assert.equal(checkRes.latestVersion, "0.2.0");
    assert.equal(fakeUpdater.autoDownload, false, "autoDownload stays false by default");
    assert.equal(fakeUpdater.feedConfigs[0].provider, "generic");
    assert.equal(fakeUpdater.feedConfigs[0].url, "https://updates.yoyoremote.app/releases/");

    // Tray offers Download Update (0.2.0)
    const trayAvail = shell.getTrayMenuTemplate();
    assert.ok(trayAvail.some((i: AnyObj) => String(i.label || "").includes("Download Update (0.2.0)")));

    // quitAndInstall before download is rejected cleanly
    const earlyInstall = await invokeIpc(electronMock, "yoyo:quit-and-install");
    assert.equal(earlyInstall.ok, false);
    assert.equal(earlyInstall.reason, "update-not-downloaded");

    // 2. Download update via IPC
    const dlRes = await invokeIpc(electronMock, "yoyo:download-update");
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.status, "downloaded");
    assert.equal(fakeUpdater.downloadCalls, 1);

    // Both main and popout windows received sanitized yoyo:update-status broadcasts
    const mainEvents = mainWin.webContents.sent.filter((s: AnyObj) => s.channel === "yoyo:update-status");
    const popEvents = pop.window.webContents.sent.filter((s: AnyObj) => s.channel === "yoyo:update-status");
    assert.ok(mainEvents.some((e: AnyObj) => e.payload.status === "checking"));
    assert.ok(mainEvents.some((e: AnyObj) => e.payload.status === "available" && e.payload.latestVersion === "0.2.0"));
    assert.ok(mainEvents.some((e: AnyObj) => e.payload.status === "downloading" && e.payload.percent === 42.4));
    assert.ok(mainEvents.some((e: AnyObj) => e.payload.status === "downloaded" && e.payload.percent === 100));
    assert.equal(popEvents.length, mainEvents.length, "all renderer windows receive update status");

    // Tray offers Restart to Install (0.2.0)
    const trayReady = shell.getTrayMenuTemplate();
    assert.ok(trayReady.some((i: AnyObj) => String(i.label || "").includes("Restart to Install (0.2.0)")));

    // getUpdateStatus IPC reflects downloaded state
    const curStatus = await invokeIpc(electronMock, "yoyo:get-update-status");
    assert.equal(curStatus.status, "downloaded");
    assert.equal(curStatus.latestVersion, "0.2.0");

    // 3. Quit and install via IPC reaps children before calling updater.quitAndInstall
    const installRes = await invokeIpc(electronMock, "yoyo:quit-and-install");
    assert.equal(installRes.ok, true);
    assert.equal(installRes.installing, true);
    assert.equal(shell.agentManager.children.size, 0, "embedded children reaped before install");
    assert.equal(fakeUpdater.quitAndInstallCalls.length, 1);
  });

  it("enforces sender-origin validation on downloadUpdate, quitAndInstall, and getUpdateStatus IPC", async () => {
    const electronMock = makeMockElectron();
    const { shell } = makeShell(electronMock, { deps: { controllerUrl: "https://control.example.com/app/index.html" } });
    await shell.init();
    const evilEvent = { senderFrame: { url: "https://evil.example/hijack" } };
    for (const channel of ["yoyo:download-update", "yoyo:quit-and-install", "yoyo:get-update-status"]) {
      await assert.rejects(() => invokeIpc(electronMock, channel, undefined, evilEvent), TypeError, `rejects untrusted ${channel}`);
    }
  });

  it("preload exposes downloadUpdate, quitAndInstall, getUpdateStatus, and sanitized onUpdateStatus", async () => {
    const ipc = makeFakeIpcRenderer({
      "yoyo:download-update": { ok: true, status: "downloading" },
      "yoyo:quit-and-install": { ok: true, installing: true },
      "yoyo:get-update-status": { status: "idle" },
    });
    const bridge = loadPreload(makeMockElectron()).createDesktopShellBridge(ipc);
    assert.equal(Object.isFrozen(bridge), true);
    await bridge.downloadUpdate();
    await bridge.quitAndInstall();
    await bridge.getUpdateStatus();
    assert.deepEqual(
      ipc.invokes.map((i: AnyObj) => i.channel),
      ["yoyo:download-update", "yoyo:quit-and-install", "yoyo:get-update-status"],
    );

    const seen: AnyObj[] = [];
    const unsub = bridge.onUpdateStatus((s: AnyObj) => seen.push(s));
    ipc._emit("yoyo:update-status", { status: "downloading", percent: 150, latestVersion: "0.2.0", evil: "drop" });
    ipc._emit("yoyo:update-status", { status: "bogus-state" });
    ipc._emit("yoyo:update-status", null);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].status, "downloading");
    assert.equal(seen[0].percent, 100, "percent clamped to 100");
    assert.equal(seen[0].latestVersion, "0.2.0");
    assert.equal(seen[0].evil, undefined);
    unsub();
    assert.equal(ipc._listenerCount("yoyo:update-status"), 0);
  });
});

/* ------------------------------------------------------------------ */
/* Child process exponential-backoff supervision & circuit breaker     */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: child restart backoff & crash circuit breaker", () => {
  function makeFakeTimers() {
    let nextId = 1;
    const scheduled: Array<{ id: number; fn: () => void; delayMs: number; cleared: boolean }> = [];
    const setTimeoutImpl = (fn: () => void, delayMs: number) => {
      const entry = { id: nextId++, fn, delayMs, cleared: false };
      scheduled.push(entry);
      return { id: entry.id, unref() {} };
    };
    const clearTimeoutImpl = (handle: AnyObj) => {
      const found = scheduled.find((s) => s.id === handle?.id);
      if (found) found.cleared = true;
    };
    return {
      scheduled,
      setTimeoutImpl,
      clearTimeoutImpl,
      runNext() {
        const next = scheduled.find((s) => !s.cleared);
        if (!next) return false;
        next.cleared = true;
        next.fn();
        return true;
      },
    };
  }

  it("restarts crashed children with exponential backoff and trips circuit breaker on repeated failures", async () => {
    const fake = makeFakeSpawn();
    const timers = makeFakeTimers();
    let clock = 1000;
    const mgr = new mainMod.AgentProcessManager({
      spawnImpl: fake.spawnImpl,
      env: {},
      platform: "linux",
      logger: quietLogger,
      restartBaseDelayMs: 100,
      restartMaxDelayMs: 500,
      crashMaxRestarts: 4,
      crashWindowMs: 60000,
      now: () => clock,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });

    mgr.startAgent();
    assert.equal(fake.children.length, 1);

    // Crash 1 -> delay 100ms
    fake.children[0].exitCode = 1;
    fake.children[0].emit("exit", 1, null);
    assert.equal(mgr.isRunning("agent"), false);
    assert.equal(timers.scheduled.length, 1);
    assert.equal(timers.scheduled[0].delayMs, 100);
    assert.equal(mgr.status().agentCircuitOpen, false);

    clock += 100;
    assert.equal(timers.runNext(), true);
    assert.equal(fake.children.length, 2);
    assert.equal(mgr.isRunning("agent"), true);

    // Crash 2 -> delay 200ms
    fake.children[1].exitCode = 1;
    fake.children[1].emit("exit", 1, null);
    assert.equal(timers.scheduled[1].delayMs, 200);
    clock += 200;
    assert.equal(timers.runNext(), true);
    assert.equal(fake.children.length, 3);

    // Crash 3 -> delay 400ms
    fake.children[2].exitCode = 1;
    fake.children[2].emit("exit", 1, null);
    assert.equal(timers.scheduled[2].delayMs, 400);
    clock += 400;
    assert.equal(timers.runNext(), true);
    assert.equal(fake.children.length, 4);

    // Crash 4 within 60s window -> trips circuit breaker, no further restart scheduled
    fake.children[3].exitCode = 1;
    fake.children[3].emit("exit", 1, null);
    assert.equal(timers.scheduled.length, 3, "no restart scheduled once circuit breaker trips");
    const st = mgr.status();
    assert.equal(st.agentRunning, false);
    assert.equal(st.agentCircuitOpen, true);
    assert.equal(st.degraded, true);

    // Manual start clears circuit breaker and resumes
    mgr.startAgent();
    assert.equal(mgr.isRunning("agent"), true);
    assert.equal(mgr.status().agentCircuitOpen, false);
    assert.equal(mgr.status().degraded, false);
  });

  it("prunes crashes outside the sliding window and suppresses restarts on intentional stopRole/stopAll", async () => {
    const fake = makeFakeSpawn();
    const timers = makeFakeTimers();
    let clock = 1000;
    const mgr = new mainMod.AgentProcessManager({
      spawnImpl: fake.spawnImpl,
      env: {},
      platform: "linux",
      logger: quietLogger,
      restartBaseDelayMs: 50,
      restartMaxDelayMs: 500,
      crashMaxRestarts: 3,
      crashWindowMs: 10000,
      now: () => clock,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });

    mgr.startServer();
    // Crash 1 at t=1000
    fake.children[0].exitCode = 1;
    fake.children[0].emit("exit", 1, null);
    clock += 50;
    timers.runNext();
    // Crash 2 at t=1050
    fake.children[1].exitCode = 1;
    fake.children[1].emit("exit", 1, null);
    // Advance beyond 10s sliding window before crash 3
    clock += 15000;
    timers.runNext();
    fake.children[2].exitCode = 1;
    fake.children[2].emit("exit", 1, null);
    assert.equal(mgr.status().serverCircuitOpen, false, "old crashes outside sliding window pruned");
    assert.equal(timers.scheduled.length, 3, "still scheduled restart");

    // Intentional stopRole cancels pending restart timer and does not respawn
    await mgr.stopRole("server");
    assert.equal(timers.scheduled[2].cleared, true, "pending restart timer cleared by stopRole");
    assert.equal(timers.runNext(), false);

    // Intentional stopAll on running processes suppresses restarts
    mgr.startAll();
    const countBeforeStop = fake.children.length;
    await mgr.stopAll();
    assert.equal(fake.children.length, countBeforeStop, "stopAll did not trigger restarts");
    assert.equal(timers.runNext(), false, "no restart timers scheduled after stopAll");
  });

  it("surfaces degraded circuit-breaker status in tray menu and tooltip", async () => {
    const electronMock = makeMockElectron();
    const fake = makeFakeSpawn();
    const timers = makeFakeTimers();
    const mgr = new mainMod.AgentProcessManager({
      spawnImpl: fake.spawnImpl,
      env: {},
      platform: "linux",
      logger: quietLogger,
      crashMaxRestarts: 1,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });
    const { shell } = makeShell(electronMock, { deps: { agentManager: mgr } });
    await shell.init();
    mgr.startAgent();
    fake.children[0].exitCode = 1;
    fake.children[0].emit("exit", 1, null);

    const template = shell.getTrayMenuTemplate();
    assert.ok(template.some((i: AnyObj) => String(i.label || "").includes("Degraded (Restart Paused)")));
    assert.match(electronMock._test.trays[0].tooltip, /degraded/);
  });
});

/* ------------------------------------------------------------------ */
/* Renderer crash (render-process-gone) & hang (unresponsive) recovery */
/* ------------------------------------------------------------------ */

describe("v12 desktop shell: renderer crash & hang recovery", () => {
  it("auto-reloads main window up to limit, ignores clean-exit, and shows recovery prompt with Reload/Quit", async () => {
    const electronMock = makeMockElectron({ dialogResponse: 0 });
    const { shell } = makeShell(electronMock, { deps: { rendererMaxReloads: 2, rendererReloadWindowMs: 60000 } });
    await shell.init();
    const win = electronMock._test.windows[0];

    // clean-exit is ignored
    win.webContents._emit("render-process-gone", {}, { reason: "clean-exit" });
    assert.equal(win.webContents.reloads, 0);

    // 1st crash -> auto-reload
    win.webContents._emit("render-process-gone", {}, { reason: "crashed" });
    assert.equal(win.webContents.reloads, 1);

    // 2nd hang (unresponsive) -> auto-reload (hits limit of 2)
    win.webContents._emit("unresponsive");
    assert.equal(win.webContents.reloads, 2);
    assert.equal(electronMock._test.dialogCalls.length, 0);

    // 3rd crash -> exceeds limit, shows recovery dialog; Reload (response 0) resets and reloads
    win.webContents._emit("render-process-gone", {}, { reason: "oom" });
    await flush();
    assert.equal(electronMock._test.dialogCalls.length, 1);
    assert.deepEqual(electronMock._test.dialogCalls[0].buttons, ["Reload", "Quit"]);
    assert.equal(win.webContents.reloads, 3, "dialog Reload button triggered reload");

    // Exhaust again and choose Quit (response 1)
    electronMock._test.setDialogResponse(1);
    win.webContents._emit("render-process-gone", {}, { reason: "crashed" });
    win.webContents._emit("render-process-gone", {}, { reason: "crashed" });
    win.webContents._emit("render-process-gone", {}, { reason: "crashed" });
    assert.ok(await waitFor(() => electronMock._test.quitCalls >= 1), "dialog Quit button triggered app quit");
  });

  it("auto-reloads monitor popout on render-process-gone, re-sends popout metadata, and prompts on limit", async () => {
    const electronMock = makeMockElectron({ dialogResponse: 0 });
    const { shell } = makeShell(electronMock, { deps: { rendererMaxReloads: 2, rendererReloadWindowMs: 60000 } });
    await shell.init();
    const pop = shell.openMonitorPopout({ displayId: "2", screenId: "s2", roomId: "room-77" });
    const popWin = pop.window;

    popWin.webContents._emit("did-finish-load");
    assert.equal(popWin.webContents.sent.filter((s: AnyObj) => s.channel === "yoyo:popout-monitor").length, 1);

    // Crash popout -> auto-reload; simulated did-finish-load re-sends popout metadata
    popWin.webContents._emit("render-process-gone", {}, { reason: "crashed" });
    assert.equal(popWin.webContents.reloads, 1);
    popWin.webContents._emit("did-finish-load");
    const sentMeta = popWin.webContents.sent.filter((s: AnyObj) => s.channel === "yoyo:popout-monitor");
    assert.equal(sentMeta.length, 2, "popout metadata re-delivered after reload");
    assert.equal(sentMeta[1].payload.roomId, "room-77");
    assert.equal(sentMeta[1].payload.screenId, "s2");

    // 2nd crash -> auto-reload; 3rd crash -> recovery prompt
    popWin.webContents._emit("unresponsive");
    assert.equal(popWin.webContents.reloads, 2);
    popWin.webContents._emit("render-process-gone", {}, { reason: "killed" });
    await flush();
    assert.equal(electronMock._test.dialogCalls.length, 1);
    assert.match(electronMock._test.dialogCalls[0].message, /popout/i);
  });
});
