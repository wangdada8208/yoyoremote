'use strict';
/**
 * YoYoRemote v12 — Standalone cross-platform native desktop shell (Electron main process).
 *
 * Responsibilities:
 *  - GPU hardware-acceleration Chromium flags (WebCodecs / WebGL2 / WebRTC HW decode).
 *  - Single-instance lock + `yoyoremote://connect/<deviceId>?code=<9digit>` deep links
 *    (Windows registry, macOS `open-url`, Linux `.desktop` MIME handler).
 *  - Native system tray (minimize-to-tray on close) with a live status menu.
 *  - Embedded local Agent + Server child-process lifecycle (clean reap on quit, zero orphans).
 *  - Multi-monitor popout windows (`yoyo:popout-monitor`), fullscreen/kiosk lock,
 *    display-bounds queries via `screen.getAllDisplays()`.
 *  - Safe context-isolated IPC (`contextIsolation`, no `nodeIntegration`, sandboxed preload).
 *
 * The module is loadable outside Electron (plain Node + a mocked `electron` module in
 * tests): Electron is required defensively and the app only auto-boots when this file is
 * the entry point (`require.main === module`).
 */

const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { spawn: defaultSpawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { randomInt } = require('node:crypto');

let electron = null;
try {
  const loaded = require('electron');
  electron = loaded && loaded.default && !loaded.app ? loaded.default : loaded;
} catch {
  electron = null; // plain-Node / test environment without Electron installed
}

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const PROTOCOL = 'yoyoremote';
const PROTOCOL_PREFIX = `${PROTOCOL}://`;
const APP_NAME = 'YoYoRemote';

/** Chromium switches applied before `app.whenReady()`. Strings may carry `=value`. */
const GPU_FLAGS = Object.freeze([
  'ignore-gpu-blocklist',
  'enable-gpu-rasterization',
  'enable-zero-copy',
  'disable-software-rasterizer',
  'enable-features=WebCodecsModeHardwareAcceleration,VaapiVideoDecoder,VaapiVideoEncoder,CanvasOopRasterization',
  'enable-webgl',
]);

/** Exact `https:` hosts the renderer is allowed to open in the system browser. */
const DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS = Object.freeze([
  'yoyoremote.app',
  'www.yoyoremote.app',
  'updates.yoyoremote.app',
  'github.com',
]);

const IPC_CHANNELS = Object.freeze({
  GET_PLATFORM_INFO: 'yoyo:get-platform-info',
  GET_DISPLAYS: 'yoyo:get-displays',
  POPOUT_MONITOR: 'yoyo:popout-monitor',
  CLOSE_MONITOR_POPOUT: 'yoyo:close-monitor-popout',
  TOGGLE_AGENT: 'yoyo:toggle-agent',
  GET_AGENT_STATUS: 'yoyo:get-agent-status',
  GET_DEEP_LINK: 'yoyo:get-deep-link',
  OPEN_EXTERNAL: 'yoyo:open-external',
  SET_PRIVACY_CURTAIN: 'yoyo:set-privacy-curtain',
  GET_PRIVACY_CURTAIN: 'yoyo:get-privacy-curtain',
  GET_QUICK_ASSIST_CODE: 'yoyo:get-quick-assist-code',
  SET_FULLSCREEN_LOCK: 'yoyo:set-fullscreen-lock',
  CHECK_FOR_UPDATES: 'yoyo:check-for-updates',
  DOWNLOAD_UPDATE: 'yoyo:download-update',
  QUIT_AND_INSTALL: 'yoyo:quit-and-install',
  GET_UPDATE_STATUS: 'yoyo:get-update-status',
  SHOW_MAIN_WINDOW: 'yoyo:show-main-window',
  GET_AUTOSTART: 'yoyo:get-autostart',
  SET_AUTOSTART: 'yoyo:set-autostart',
  GET_PERMISSIONS: 'yoyo:get-permissions',
  GET_HOSTD_STATUS: 'yoyo:get-hostd-status',
  DEEP_LINK: 'yoyo:deep-link',
  AGENT_STATUS: 'yoyo:agent-status',
  PRIVACY_CURTAIN: 'yoyo:privacy-curtain',
  DISPLAYS_CHANGED: 'yoyo:displays-changed',
  POPOUT_CLOSED: 'yoyo:monitor-popout-closed',
  UPDATE_STATUS: 'yoyo:update-status',
});

const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ASSIST_CODE_RE = /^\d{9}$/;
const DEFAULT_AGENT_GRACE_MS = 3000;
const DEFAULT_RESTART_BASE_DELAY_MS = 1000;
const DEFAULT_RESTART_MAX_DELAY_MS = 30000;
const DEFAULT_CRASH_MAX_RESTARTS = 5;
const DEFAULT_CRASH_WINDOW_MS = 60000;
const DEFAULT_RENDERER_MAX_RELOADS = 3;
const DEFAULT_RENDERER_RELOAD_WINDOW_MS = 60000;
const UPDATE_STATUS_STATES = Object.freeze([
  'idle',
  'checking',
  'available',
  'not-available',
  'downloading',
  'downloaded',
  'error',
]);
const SMOKE_FLAG = '--smoke';
const DEFAULT_SERVER_PORT = 8787;
const DEFAULT_HOSTD_PORT = 19877;
const DEFAULT_LOOPBACK_HOST = '127.0.0.1';
const DEFAULT_HOSTD_URL = `http://${DEFAULT_LOOPBACK_HOST}:${DEFAULT_HOSTD_PORT}`;
const DEFAULT_HOSTD_TIMEOUT_MS = 1500;
const DISABLE_AUTOSTART_ENV = 'YOYO_DISABLE_EMBEDDED_AUTOSTART';

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/** Append every GPU flag to an Electron `app` (or any commandLine-shaped mock). */
function applyGpuFlags(app) {
  const commandLine = app && app.commandLine;
  if (!commandLine || typeof commandLine.appendSwitch !== 'function') return [];
  const applied = [];
  for (const flag of GPU_FLAGS) {
    const eq = flag.indexOf('=');
    if (eq > 0) commandLine.appendSwitch(flag.slice(0, eq), flag.slice(eq + 1));
    else commandLine.appendSwitch(flag);
    applied.push(flag);
  }
  return applied;
}

function isValidDeviceId(deviceId) {
  return typeof deviceId === 'string' && DEVICE_ID_RE.test(deviceId);
}

function isValidAssistCode(code) {
  return typeof code === 'string' && ASSIST_CODE_RE.test(code);
}

/**
 * Parse `yoyoremote://connect/<deviceId>?code=<9digit>`.
 * Returns a frozen `{ deviceId, code }` or `null` for anything malformed/hostile.
 */
function parseDeepLink(raw) {
  if (typeof raw !== 'string') return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== `${PROTOCOL}:`) return null;
  if (url.username || url.password || url.port) return null;
  if (url.hostname !== 'connect') return null;
  let deviceId;
  try {
    deviceId = decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch {
    return null;
  }
  if (!DEVICE_ID_RE.test(deviceId) || deviceId.includes('/')) return null;
  const code = url.searchParams.get('code');
  if (!isValidAssistCode(code)) return null;
  return Object.freeze({ deviceId, code });
}

function findDeepLinkInArgv(argv) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    if (typeof arg === 'string' && arg.startsWith(PROTOCOL_PREFIX)) {
      const parsed = parseDeepLink(arg);
      if (parsed) return parsed;
    }
  }
  return null;
}

/** Build a deep link; throws `TypeError` on an invalid device id / code. */
function buildDeepLink(deviceId, code) {
  if (!isValidDeviceId(deviceId)) throw new TypeError(`invalid deviceId: ${String(deviceId)}`);
  if (!isValidAssistCode(code)) throw new TypeError('assist code must be exactly 9 digits');
  return `${PROTOCOL_PREFIX}connect/${encodeURIComponent(deviceId)}?code=${code}`;
}

/**
 * `https:`-only, exact-host allowlist check for `shell.openExternal`.
 * Credentials in the URL, non-https schemes and look-alike hosts are rejected.
 */
function isAllowlistedExternalUrl(raw, allowedHosts = DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS) {
  if (typeof raw !== 'string' || !raw) return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  const hosts = Array.isArray(allowedHosts) ? allowedHosts : DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS;
  return hosts.some((h) => String(h).toLowerCase() === host);
}

/**
 * Validate/normalize a monitor-popout request coming from the renderer.
 * Throws `TypeError`/`RangeError` on malformed payloads (IPC layer converts to errors).
 */
function sanitizePopoutRequest(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('popout payload must be an object');
  }
  let displayId = null;
  const rawId = payload.displayId !== undefined ? payload.displayId : payload.id;
  if (rawId !== undefined && rawId !== null && rawId !== '') {
    displayId = String(rawId);
    if (displayId.length > 128 || /[\u0000-\u001f\u007f]/.test(displayId)) {
      throw new TypeError('popout displayId is malformed');
    }
  }
  let displayIndex = null;
  if (payload.displayIndex !== undefined && payload.displayIndex !== null) {
    displayIndex = Number(payload.displayIndex);
    if (!Number.isInteger(displayIndex) || displayIndex < 0) {
      throw new RangeError('popout displayIndex must be a non-negative integer');
    }
  }
  let screenId = null;
  if (payload.screenId !== undefined && payload.screenId !== null && payload.screenId !== '') {
    screenId = String(payload.screenId);
    if (screenId.length > 128 || /[\u0000-\u001f\u007f]/.test(screenId)) {
      throw new TypeError('popout screenId is malformed');
    }
  }
  let roomId = null;
  if (payload.roomId !== undefined && payload.roomId !== null && payload.roomId !== '') {
    roomId = String(payload.roomId);
    if (roomId.length > 128 || /[\u0000-\u001f\u007f]/.test(roomId)) {
      throw new TypeError('popout roomId is malformed');
    }
  }
  const mode = payload.mode === undefined ? 'popout' : String(payload.mode);
  if (!['popout', 'fullscreen', 'window', 'kiosk'].includes(mode)) {
    throw new TypeError(`unknown popout mode: ${mode}`);
  }
  const clampDim = (value, fallback, min, max, name) => {
    if (value === undefined || value === null) return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new TypeError(`popout ${name} must be a number`);
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  return Object.freeze({
    displayId,
    displayIndex,
    screenId,
    roomId,
    mode,
    fullscreen: mode === 'fullscreen' || mode === 'kiosk' || payload.fullscreen === true,
    kiosk: mode === 'kiosk' || payload.kiosk === true,
    width: clampDim(payload.width, null, 320, 7680, 'width'),
    height: clampDim(payload.height, null, 200, 4320, 'height'),
  });
}

/** Normalize an Electron `Display` into a renderer-safe plain object. */
function normalizeDisplay(display, primaryId) {
  if (!display || typeof display !== 'object') return null;
  const bounds = display.bounds || { x: 0, y: 0, width: 0, height: 0 };
  const workArea = display.workArea || bounds;
  const size = display.size || { width: bounds.width, height: bounds.height };
  const id = String(display.id);
  return Object.freeze({
    id,
    displayId: id,
    label: typeof display.label === 'string' && display.label ? display.label : `Display ${id}`,
    bounds: { ...bounds },
    workArea: { ...workArea },
    size: { ...size },
    scaleFactor: typeof display.scaleFactor === 'number' ? display.scaleFactor : 1,
    rotation: typeof display.rotation === 'number' ? display.rotation : 0,
    internal: display.internal === true,
    primary: primaryId !== undefined && primaryId !== null ? id === String(primaryId) : false,
  });
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function isEmbeddedAutoStartDisabled(env = process.env, opts = {}) {
  if (opts && opts.autoStart === false) return true;
  const raw = env && env[DISABLE_AUTOSTART_ENV];
  if (raw === undefined || raw === null) return false;
  const norm = String(raw).trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

function probePort(port, host = DEFAULT_LOOPBACK_HOST) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref?.();
    srv.once('error', (err) => {
      try { srv.close(); } catch { /* noop */ }
      reject(err);
    });
    srv.listen(port, host, () => {
      const addr = srv.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : port;
      srv.close(() => resolve(boundPort));
    });
  });
}

/**
 * Pick an available loopback TCP port, preferring `preferredPort` and falling
 * back to an OS-assigned ephemeral port when busy.
 */
async function findAvailableLoopbackPort(preferredPort = DEFAULT_SERVER_PORT, host = DEFAULT_LOOPBACK_HOST) {
  const preferred = Number(preferredPort);
  if (Number.isInteger(preferred) && preferred > 0 && preferred <= 65535) {
    try {
      return await probePort(preferred, host);
    } catch {
      /* busy or unavailable — fall back to ephemeral port */
    }
  }
  return probePort(0, host);
}

/** Build the dedicated popout viewer URL from the base controller URL. */
function buildPopoutUrl(baseUrl, meta = {}) {
  const url = new URL(baseUrl);
  url.searchParams.set('popout', '1');
  if (meta.displayId !== undefined && meta.displayId !== null && meta.displayId !== '') {
    url.searchParams.set('displayId', String(meta.displayId));
  }
  if (meta.screenId !== undefined && meta.screenId !== null && meta.screenId !== '') {
    url.searchParams.set('screenId', String(meta.screenId));
  }
  if (meta.roomId !== undefined && meta.roomId !== null && meta.roomId !== '') {
    url.searchParams.set('roomId', String(meta.roomId));
  }
  if (meta.label !== undefined && meta.label !== null && meta.label !== '') {
    url.searchParams.set('label', String(meta.label));
  }
  if (meta.mode !== undefined && meta.mode !== null && meta.mode !== '') {
    url.searchParams.set('mode', String(meta.mode));
  }
  return url.toString();
}

/**
 * Resolve where the main window loads from:
 *  1. `$YOYO_CONTROLLER_URL` (https anywhere, http only on loopback — operator-trusted env)
 *  2. packaged or embedded loopback server: `http://127.0.0.1:<port>/`
 *  3. dev (without embedded server port): `<appDir>/../controller/index.html`
 */
function resolveControllerUrl(opts = {}) {
  const env = opts.env || process.env;
  const override = env && env.YOYO_CONTROLLER_URL;
  if (override) {
    let url;
    try {
      url = new URL(override);
    } catch {
      throw new TypeError(`invalid YOYO_CONTROLLER_URL: ${override}`);
    }
    if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
      return override;
    }
    throw new TypeError('YOYO_CONTROLLER_URL must be https (or http on loopback)');
  }
  const hasExplicitPort = Number.isInteger(opts.port) && opts.port > 0;
  if (opts.isPackaged || hasExplicitPort) {
    const envPort = env && env.PORT ? Number(env.PORT) : NaN;
    const port = hasExplicitPort
      ? opts.port
      : (Number.isInteger(envPort) && envPort > 0 ? envPort : DEFAULT_SERVER_PORT);
    return `http://${DEFAULT_LOOPBACK_HOST}:${port}/`;
  }
  const appPath = opts.appPath || __dirname;
  const file = path.join(appPath, '..', 'controller', 'index.html');
  return pathToFileURL(file).href;
}

/**
 * Resolve the `yoyo-hostd` loopback supervisor base URL:
 *  1. explicit `opts.hostdUrl`
 *  2. `$YOYO_HOSTD_URL`
 *  3. default loopback URL (`http://127.0.0.1:19877`)
 * Only `http:` on loopback or `https:` is permitted.
 */
function resolveHostdUrl(opts = {}) {
  const env = opts.env || process.env;
  const raw = opts.hostdUrl || (env && env.YOYO_HOSTD_URL) || DEFAULT_HOSTD_URL;
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    throw new TypeError(`invalid hostd URL: ${String(raw)}`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new TypeError('hostd URL must be https or http on loopback');
  }
  return url.toString().replace(/\/+$/, '');
}

/**
 * Query `GET <hostdUrl>/hostd/status` with a short timeout and return a
 * normalized frozen `{ running, reachable, hostd, url, error }` snapshot.
 */
async function queryHostdStatus(opts = {}) {
  let baseUrl;
  try {
    baseUrl = resolveHostdUrl(opts);
  } catch (err) {
    return Object.freeze({
      running: false,
      reachable: false,
      hostd: null,
      url: null,
      error: err && err.message ? err.message : String(err),
    });
  }

  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return Object.freeze({
      running: false,
      reachable: false,
      hostd: null,
      url: baseUrl,
      error: 'fetch unavailable',
    });
  }

  const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : DEFAULT_HOSTD_TIMEOUT_MS;
  const endpoint = `${baseUrl}/hostd/status`;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const res = await fetchImpl(endpoint, {
      method: 'GET',
      headers: { accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const status = res && typeof res.status === 'number' ? res.status : (res && res.ok ? 200 : 0);
    if (status < 200 || status >= 300) {
      return Object.freeze({
        running: false,
        reachable: false,
        hostd: null,
        url: baseUrl,
        error: `hostd status HTTP ${status || 'unknown'}`,
      });
    }
    let body = null;
    try {
      body = typeof res.json === 'function' ? await res.json() : null;
    } catch (parseErr) {
      return Object.freeze({
        running: false,
        reachable: true,
        hostd: null,
        url: baseUrl,
        error: `invalid hostd JSON: ${parseErr && parseErr.message ? parseErr.message : String(parseErr)}`,
      });
    }
    const running = Boolean(body && typeof body === 'object' && body.ok === true);
    return Object.freeze({
      running,
      reachable: true,
      hostd: body && typeof body === 'object' ? body : null,
      url: baseUrl,
      error: running ? null : 'hostd reported not ok',
    });
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    return Object.freeze({
      running: false,
      reachable: false,
      hostd: null,
      url: baseUrl,
      error: isAbort ? `timeout after ${timeoutMs}ms` : (err && err.message ? err.message : String(err)),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Secure `BrowserWindow` options. Renderer never gets Node (`sandbox` + preload only). */
function buildWindowOptions(opts = {}) {
  const webPreferences = {
    preload: opts.preloadPath || path.join(__dirname, 'preload.cjs'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    spellcheck: false,
  };
  const options = {
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: true,
    autoHideMenuBar: true,
    title: APP_NAME,
    webPreferences,
  };
  for (const key of ['width', 'height', 'minWidth', 'minHeight', 'x', 'y', 'title', 'fullscreen', 'kiosk', 'alwaysOnTop', 'icon']) {
    if (opts[key] !== undefined) options[key] = opts[key];
  }
  if (opts.webPreferences) Object.assign(webPreferences, opts.webPreferences);
  // Hard invariants: caller overrides can never weaken renderer isolation.
  webPreferences.contextIsolation = true;
  webPreferences.nodeIntegration = false;
  webPreferences.sandbox = true;
  webPreferences.webSecurity = true;
  return options;
}

/**
 * Tray menu template (pure data + optional handlers). Labels are the live-status surface:
 * agent state, privacy-curtain state and the current quick-assist code.
 */
function buildTrayMenuTemplate(state = {}, handlers = {}) {
  const code = state.quickAssistCode ? ` (${state.quickAssistCode})` : '';
  const click = handlers && typeof handlers === 'object' ? handlers : {};
  const item = (label, handlerName, extra = {}) => {
    const entry = { label, ...extra };
    if (handlers && typeof click[handlerName] === 'function') entry.click = click[handlerName];
    return entry;
  };
  let hostdLabel = 'Host Daemon Status: Unknown';
  if (state.hostdStatus && typeof state.hostdStatus === 'object') {
    if (state.hostdStatus.running) {
      const pid = state.hostdStatus.hostd && state.hostdStatus.hostd.pid ? ` (PID ${state.hostdStatus.hostd.pid})` : '';
      hostdLabel = `Host Daemon Status: Running${pid}`;
    } else if (state.hostdStatus.reachable === false) {
      hostdLabel = 'Host Daemon Status: Offline';
    } else {
      hostdLabel = 'Host Daemon Status: Stopped';
    }
  }

  const update = state.updateStatus && typeof state.updateStatus === 'object' ? state.updateStatus : null;
  const updateState = update && typeof update.status === 'string' ? update.status : 'idle';
  const verSuffix = update && update.latestVersion ? ` (${update.latestVersion})` : '';
  let updateMenuItem;
  if (updateState === 'checking') {
    updateMenuItem = { label: 'Checking for Updates…', enabled: false };
  } else if (updateState === 'available') {
    updateMenuItem = item(`Download Update${verSuffix}`, 'downloadUpdate');
  } else if (updateState === 'downloading') {
    const pct = typeof update.percent === 'number' && Number.isFinite(update.percent)
      ? ` (${Math.round(Math.max(0, Math.min(100, update.percent)))}%)`
      : '…';
    updateMenuItem = { label: `Downloading Update${pct}`, enabled: false };
  } else if (updateState === 'downloaded') {
    updateMenuItem = item(`Restart to Install${verSuffix}`, 'quitAndInstall');
  } else if (updateState === 'error') {
    updateMenuItem = item('Check for Updates (Retry)', 'checkForUpdates');
  } else {
    updateMenuItem = item('Check for Updates', 'checkForUpdates');
  }

  const degradedItems = (state.agentCircuitOpen || state.serverCircuitOpen || state.degraded)
    ? [{ label: 'Embedded Runtime: Degraded (Restart Paused)', enabled: false }]
    : [];

  return [
    item('Open Controller', 'openController'),
    item(`Quick-Assist Code${code}`, 'showQuickAssistCode'),
    { type: 'separator' },
    {
      label: state.privacyCurtain ? 'Privacy Curtain: On' : 'Privacy Curtain: Off',
      type: 'checkbox',
      checked: state.privacyCurtain === true,
      ...(handlers && typeof click.togglePrivacyCurtain === 'function' ? { click: click.togglePrivacyCurtain } : {}),
    },
    {
      label: 'Launch at Login',
      type: 'checkbox',
      checked: state.autostartEnabled === true,
      ...(handlers && typeof click.toggleAutostart === 'function' ? { click: click.toggleAutostart } : {}),
    },
    item(state.agentRunning ? 'Stop Local Agent' : 'Start Local Agent', 'toggleAgent'),
    ...degradedItems,
    {
      label: hostdLabel,
      enabled: false,
    },
    { type: 'separator' },
    updateMenuItem,
    item('Quit YoYoRemote', 'quit'),
  ];
}

/** Linux `.desktop` entry registering the `yoyoremote://` MIME/scheme handler. */
function buildLinuxDesktopEntry(opts = {}) {
  const exec = opts.exec || 'yoyoremote';
  const icon = opts.icon || 'yoyoremote';
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=YoYoRemote',
    'GenericName=Remote Desktop',
    `Exec=${exec} %u`,
    `Icon=${icon}`,
    'Terminal=false',
    'Categories=Network;RemoteAccess;',
    'StartupNotify=true',
    'MimeType=x-scheme-handler/yoyoremote;',
    '',
  ].join('\n');
}

/**
 * Write the Linux handler to `~/.local/share/applications/yoyoremote.desktop`
 * (best-effort; Electron's `setAsDefaultProtocolClient` covers most distros instead).
 * Returns the written path, or `null` on failure. `fsImpl` is injectable for tests.
 */
function writeLinuxDesktopFile(opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const homeDir = opts.homeDir || require('node:os').homedir();
  const dir = path.join(homeDir, '.local', 'share', 'applications');
  const file = path.join(dir, 'yoyoremote.desktop');
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    fsImpl.writeFileSync(file, buildLinuxDesktopEntry(opts.desktopEntry || {}), 'utf8');
    return file;
  } catch {
    return null;
  }
}

/** Windows registry script registering the `yoyoremote://` protocol under HKCU. */
function buildWindowsRegistryScript(opts = {}) {
  const execPath = String(opts.execPath || 'C:\\Program Files\\YoYoRemote\\YoYoRemote.exe').replace(/"/g, '');
  const command = `"${execPath}" "%1"`;
  return [
    'Windows Registry Editor Version 5.00',
    '',
    '[HKEY_CURRENT_USER\\Software\\Classes\\yoyoremote]',
    '@="URL:YoYoRemote Protocol"',
    '"URL Protocol"=""',
    '',
    '[HKEY_CURRENT_USER\\Software\\Classes\\yoyoremote\\shell\\open\\command]',
    `@="${command}"`,
    '',
  ].join('\r\n');
}

/**
 * Register `yoyoremote://` with the OS. Windows needs the executable path + `%1` arg;
 * macOS uses `open-url` (see DesktopShell) and Linux the `.desktop` MIME handler above.
 */
function registerDefaultProtocolClient(app, opts = {}) {
  if (!app || typeof app.setAsDefaultProtocolClient !== 'function') return false;
  const platform = opts.platform || process.platform;
  try {
    if (platform === 'win32' && opts.execPath) {
      app.setAsDefaultProtocolClient(PROTOCOL, opts.execPath, Array.isArray(opts.args) ? opts.args : []);
    } else {
      app.setAsDefaultProtocolClient(PROTOCOL);
    }
    return true;
  } catch {
    return false;
  }
}

function generateAssistCode() {
  // Exactly 9 digits, never a leading zero ambiguity for `?code=` parsing.
  return String(randomInt(100000000, 1000000000));
}

/** True when argv carries the v13 packaged-app smoke flag. */
function hasSmokeFlag(argv) {
  return Array.isArray(argv) && argv.includes(SMOKE_FLAG);
}

function sanitizeUpdateStatus(payload = {}) {
  const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const status = typeof src.status === 'string' && UPDATE_STATUS_STATES.includes(src.status) ? src.status : 'idle';
  const toOptString = (v) => (typeof v === 'string' && v.length > 0 ? v.slice(0, 512) : null);
  const toOptNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const rawPercent = toOptNumber(src.percent);
  const percent = rawPercent !== null ? Math.max(0, Math.min(100, rawPercent)) : null;
  return Object.freeze({
    status,
    currentVersion: toOptString(src.currentVersion),
    latestVersion: toOptString(src.latestVersion),
    releaseName: toOptString(src.releaseName),
    releaseDate: toOptString(src.releaseDate),
    percent,
    bytesPerSecond: toOptNumber(src.bytesPerSecond),
    transferred: toOptNumber(src.transferred),
    total: toOptNumber(src.total),
    feedUrl: toOptString(src.feedUrl),
    channel: toOptString(src.channel),
    checkedAt: toOptString(src.checkedAt),
    error: toOptString(src.error),
    reason: toOptString(src.reason),
  });
}

/**
 * Generated update-feed block for electron-builder.yml (documentation /
 * tooling surface): generic provider reading $YOYO_UPDATE_URL. Kept in
 * sync with `publish:` in electron-builder.yml (`publish: null` in the
 * committed file so unsigned local builds never try to publish).
 */
function buildUpdateFeedConfig(opts = {}) {
  const env = opts.env || process.env;
  const url = opts.url || (env && env.YOYO_UPDATE_URL) || '';
  if (!url) return Object.freeze({ configured: false, provider: 'generic', url: '', channel: 'latest' });
  return Object.freeze({ configured: true, provider: 'generic', url: String(url), channel: 'latest' });
}

/**
 * Resolve the bundled runtime entries produced by scripts/bundle-runtime.mjs:
 * `<resourcesPath>/runtime/{agent,server}/index.mjs` when packaged.
 * Returns nulls when no resourcesPath is supplied (dev: repo TS entries).
 */
function resolveBundledRuntimeEntries(opts = {}) {
  const resourcesPath = opts.resourcesPath;
  if (!resourcesPath) return Object.freeze({ agentEntry: null, serverEntry: null });
  return Object.freeze({
    agentEntry: path.join(resourcesPath, 'runtime', 'agent', 'index.mjs'),
    serverEntry: path.join(resourcesPath, 'runtime', 'server', 'index.mjs'),
  });
}

/**
 * Resolve the bundled desktop helper modules produced by
 * scripts/bundle-runtime.mjs:
 * `<resourcesPath>/runtime/desktop/{autostart,tcc-permissions}.mjs` when packaged.
 * Returns nulls when no resourcesPath is supplied (dev: repo TS entries).
 */
function resolveBundledDesktopModules(opts = {}) {
  const resourcesPath = opts.resourcesPath;
  if (!resourcesPath) return Object.freeze({ autostartEntry: null, permissionsEntry: null });
  return Object.freeze({
    autostartEntry: path.join(resourcesPath, 'runtime', 'desktop', 'autostart.mjs'),
    permissionsEntry: path.join(resourcesPath, 'runtime', 'desktop', 'tcc-permissions.mjs'),
  });
}

/**
 * Environment for embedded agent/server children. In packaged mode the
 * children get explicit web-root/native-dir/update hints; in dev mode
 * the env is passed through untouched (repo TS entries self-locate).
 */
function buildChildEnv(opts = {}) {
  const env = { ...(opts.env || process.env) };
  if (opts.resourcesPath) {
    env.YOYO_WEB_ROOT = env.YOYO_WEB_ROOT || path.join(opts.resourcesPath, 'controller');
    env.YOYO_NATIVE_DIR = env.YOYO_NATIVE_DIR || path.join(opts.resourcesPath, 'runtime', 'native');
  } else if (opts.appPath) {
    env.YOYO_WEB_ROOT = env.YOYO_WEB_ROOT || path.join(opts.appPath, '..', 'controller');
  }
  if (opts.host) {
    env.HOST = env.HOST || String(opts.host);
  } else if (opts.loopbackOnly) {
    env.HOST = env.HOST || DEFAULT_LOOPBACK_HOST;
  }
  if (Number.isInteger(opts.port) && opts.port > 0) {
    env.PORT = String(opts.port);
    if (!env.SERVER) env.SERVER = `ws://${env.HOST || DEFAULT_LOOPBACK_HOST}:${opts.port}`;
  }
  if (opts.updateUrl) env.YOYO_UPDATE_URL = env.YOYO_UPDATE_URL || opts.updateUrl;
  return env;
}

/* ------------------------------------------------------------------ */
/* Embedded Agent/Server child-process lifecycle                       */
/* ------------------------------------------------------------------ */

class AgentProcessManager {
  /**
   * @param {object} [opts]
   * @param {(cmd:string,args:string[],o:object)=>object} [opts.spawnImpl]
   * @param {string} [opts.execPath] interpreter/binary used to run entries
   *   (packaged Electron: set `electronNode: true` to run entries via `ELECTRON_RUN_AS_NODE`)
   * @param {string} [opts.agentEntry] entry file for the local agent
   * @param {string} [opts.serverEntry] entry file for the local signaling server
   * @param {object} [opts.env]
   * @param {string} [opts.platform]
   * @param {{log?:Function,error?:Function,warn?:Function}|Console} [opts.logger]
   */
  constructor(opts = {}) {
    this._spawn = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : defaultSpawn;
    this._execPath = opts.execPath || process.execPath;
    this._electronNode = opts.electronNode === true;
    this._env = opts.env || process.env;
    this._platform = opts.platform || process.platform;
    this._logger = opts.logger || console;
    this._graceMs = typeof opts.graceMs === 'number' ? opts.graceMs : DEFAULT_AGENT_GRACE_MS;
    this._autoRestart = opts.autoRestart !== false;
    this._restartBaseDelayMs = typeof opts.restartBaseDelayMs === 'number' && opts.restartBaseDelayMs >= 0
      ? opts.restartBaseDelayMs
      : DEFAULT_RESTART_BASE_DELAY_MS;
    this._restartMaxDelayMs = typeof opts.restartMaxDelayMs === 'number' && opts.restartMaxDelayMs >= 0
      ? opts.restartMaxDelayMs
      : DEFAULT_RESTART_MAX_DELAY_MS;
    this._crashMaxRestarts = typeof opts.crashMaxRestarts === 'number' && opts.crashMaxRestarts > 0
      ? opts.crashMaxRestarts
      : DEFAULT_CRASH_MAX_RESTARTS;
    this._crashWindowMs = typeof opts.crashWindowMs === 'number' && opts.crashWindowMs > 0
      ? opts.crashWindowMs
      : DEFAULT_CRASH_WINDOW_MS;
    this._now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this._setTimeout = typeof opts.setTimeoutImpl === 'function' ? opts.setTimeoutImpl : setTimeout;
    this._clearTimeout = typeof opts.clearTimeoutImpl === 'function' ? opts.clearTimeoutImpl : clearTimeout;
    this._resourcesPath = opts.resourcesPath || null;
    this._updateUrl = opts.updateUrl || null;

    const appDir = opts.appPath || __dirname;
    const resourcesPath = opts.resourcesPath;
    // Packaged layout (v13): scripts/bundle-runtime.mjs emits
    // <resources>/runtime/{agent,server}/index.mjs; electron-builder.yml
    // ships apps/desktop-shell/runtime/ there via extraResources.
    // Dev layout (no resourcesPath): repo TS entries under Node's
    // type-stripping loader — unchanged from v12.
    const bundled = resolveBundledRuntimeEntries({ resourcesPath });
    const packagedEntry = (name) =>
      resourcesPath ? path.join(resourcesPath, 'runtime', name, 'index.mjs') : null;
    this.agentEntry = opts.agentEntry
      || (this._env && this._env.YOYO_AGENT_ENTRY)
      || bundled.agentEntry
      || packagedEntry('agent')
      || path.join(appDir, '..', '..', 'packages', 'agent', 'src', 'index.ts');
    this.serverEntry = opts.serverEntry
      || (this._env && this._env.YOYO_SERVER_ENTRY)
      || bundled.serverEntry
      || packagedEntry('server')
      || path.join(appDir, '..', '..', 'packages', 'server', 'src', 'index.ts');
    this.agentArgs = Array.isArray(opts.agentArgs) ? opts.agentArgs : [];
    this.serverArgs = Array.isArray(opts.serverArgs) ? opts.serverArgs : [];

    /** role -> { child, role, pid, startedAt, exitPromise } */
    this.children = new Map();
    this._roleState = new Map();
    this._statusListeners = new Set();
    this._stopPromise = null;
  }

  _getRoleState(role) {
    let st = this._roleState.get(role);
    if (!st) {
      st = {
        intentionalStop: false,
        crashTimestamps: [],
        consecutiveFailures: 0,
        restartTimer: null,
        nextRestartAt: null,
        circuitOpen: false,
        lastExitCode: null,
        lastExitSignal: null,
        lastError: null,
      };
      this._roleState.set(role, st);
    }
    return st;
  }

  _clearRestartTimer(role) {
    const st = this._getRoleState(role);
    if (st.restartTimer !== null) {
      try { this._clearTimeout(st.restartTimer); } catch { /* noop */ }
      st.restartTimer = null;
    }
    st.nextRestartAt = null;
  }

  onStatus(listener) {
    if (typeof listener !== 'function') throw new TypeError('status listener must be a function');
    this._statusListeners.add(listener);
    return () => this._statusListeners.delete(listener);
  }

  _emitStatus() {
    const status = this.status();
    for (const fn of [...this._statusListeners]) {
      try { fn(status); } catch { /* a broken listener must not break lifecycle */ }
    }
    return status;
  }

  isRunning(role) {
    return this._isAlive(this.children.get(role));
  }

  _isAlive(rec) {
    if (!rec || !rec.child) return false;
    // Real ChildProcess: exitCode null while running. Fakes may omit exitCode entirely.
    return rec.child.exitCode === null || rec.child.exitCode === undefined;
  }

  status() {
    const agent = this.children.get('agent');
    const server = this.children.get('server');
    const agentState = this._getRoleState('agent');
    const serverState = this._getRoleState('server');
    return Object.freeze({
      agentRunning: this._isAlive(agent),
      serverRunning: this._isAlive(server),
      agentPid: agent && agent.child ? (agent.child.pid ?? null) : null,
      serverPid: server && server.child ? (server.child.pid ?? null) : null,
      agentEntry: this.agentEntry,
      serverEntry: this.serverEntry,
      agentRestartCount: agentState.consecutiveFailures,
      serverRestartCount: serverState.consecutiveFailures,
      agentCircuitOpen: agentState.circuitOpen,
      serverCircuitOpen: serverState.circuitOpen,
      agentNextRestartAt: agentState.nextRestartAt,
      serverNextRestartAt: serverState.nextRestartAt,
      degraded: agentState.circuitOpen || serverState.circuitOpen,
    });
  }

  _spawnRole(role, entry, args, spawnOpts = {}) {
    const existing = this.children.get(role);
    if (existing && this._isAlive(existing)) return existing;
    if (!entry) throw new TypeError(`${role} entry is not configured`);

    const roleState = this._getRoleState(role);
    this._clearRestartTimer(role);
    roleState.intentionalStop = false;
    if (!spawnOpts.isRestart) {
      roleState.circuitOpen = false;
      roleState.crashTimestamps = [];
      roleState.consecutiveFailures = 0;
      roleState.lastError = null;
    }

    const env = buildChildEnv({ env: this._env, resourcesPath: this._resourcesPath, updateUrl: this._updateUrl });
    if (this._electronNode) env.ELECTRON_RUN_AS_NODE = '1';
    const child = this._spawn(this._execPath, [entry, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (!child || typeof child.on !== 'function') {
      throw new TypeError(`spawn for ${role} did not return a child process`);
    }
    let resolveExit;
    const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    const record = { child, role, pid: child.pid ?? null, startedAt: new Date().toISOString(), exitPromise };
    this.children.set(role, record);

    let terminated = false;
    const handleTermination = (code, signal, error) => {
      if (terminated) return;
      terminated = true;
      if (this.children.get(role) === record) this.children.delete(role);
      resolveExit({ code: code ?? null, signal: signal ?? null, ...(error ? { error } : {}) });
      roleState.lastExitCode = code ?? null;
      roleState.lastExitSignal = signal ?? null;
      if (error) roleState.lastError = error && error.message ? error.message : String(error);

      if (!roleState.intentionalStop && this._autoRestart) {
        const now = this._now();
        roleState.crashTimestamps = roleState.crashTimestamps.filter((ts) => now - ts <= this._crashWindowMs);
        roleState.crashTimestamps.push(now);
        roleState.consecutiveFailures += 1;

        if (roleState.crashTimestamps.length >= this._crashMaxRestarts) {
          roleState.circuitOpen = true;
          this._clearRestartTimer(role);
          this._logger.error?.(
            `[yoyo-agent:${role}] crash circuit breaker tripped (${roleState.crashTimestamps.length} crashes in ${this._crashWindowMs}ms); pausing restarts`,
          );
        } else {
          const exp = Math.pow(2, Math.max(0, roleState.consecutiveFailures - 1));
          const delayMs = Math.min(this._restartMaxDelayMs, Math.round(this._restartBaseDelayMs * exp));
          roleState.nextRestartAt = now + delayMs;
          this._logger.warn?.(
            `[yoyo-agent:${role}] unexpected exit (code=${code ?? 'null'}, signal=${signal ?? 'null'}); scheduling restart #${roleState.consecutiveFailures} in ${delayMs}ms`,
          );
          const timer = this._setTimeout(() => {
            if (roleState.restartTimer === timer) roleState.restartTimer = null;
            roleState.nextRestartAt = null;
            if (roleState.intentionalStop || roleState.circuitOpen) return;
            try {
              this._spawnRole(role, entry, args, { isRestart: true });
            } catch (err) {
              this._logger.error?.(`[yoyo-agent:${role}] restart spawn failed: ${err && err.message ? err.message : err}`);
              this._emitStatus();
            }
          }, delayMs);
          if (timer && typeof timer.unref === 'function') timer.unref();
          roleState.restartTimer = timer;
        }
      }
      this._emitStatus();
    };

    child.on('exit', (code, signal) => handleTermination(code, signal, null));
    if (typeof child.on === 'function') {
      child.on('error', (err) => {
        this._logger.error?.(`[yoyo-agent:${role}] error: ${err && err.message ? err.message : err}`);
        handleTermination(null, null, err);
      });
    }
    for (const streamName of ['stdout', 'stderr']) {
      const stream = child[streamName];
      if (stream && typeof stream.on === 'function') {
        stream.on('data', (chunk) => {
          const line = String(chunk).trim();
          if (line) this._logger.log?.(`[yoyo-${role}] ${line}`);
        });
      }
    }
    this._emitStatus();
    return record;
  }

  startAgent() {
    return this._spawnRole('agent', this.agentEntry, this.agentArgs);
  }

  startServer() {
    return this._spawnRole('server', this.serverEntry, this.serverArgs);
  }

  /** Server first (signaling), then the agent that connects to it. */
  startAll() {
    const server = this.startServer();
    const agent = this.startAgent();
    return Object.freeze({ server, agent });
  }

  async stopRole(role, opts = {}) {
    const roleState = this._getRoleState(role);
    roleState.intentionalStop = true;
    this._clearRestartTimer(role);

    const record = this.children.get(role);
    if (!record || !this._isAlive(record)) {
      this.children.delete(role);
      this._emitStatus();
      return this.status();
    }
    const graceMs = typeof opts.graceMs === 'number' ? opts.graceMs : this._graceMs;
    const { child } = record;
    const exited = record.exitPromise || Promise.resolve();
    const kill = (signal) => {
      try {
        if (typeof child.kill === 'function') {
          if (this._platform === 'win32') child.kill();
          else child.kill(signal);
        } else if (typeof child.pid === 'number') {
          process.kill(child.pid, signal);
        }
      } catch { /* already gone */ }
    };
    kill('SIGTERM');
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), graceMs)),
    ]);
    if (!graceful && this._isAlive(record)) {
      kill('SIGKILL');
      await Promise.race([
        exited.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
      ]);
    }
    if (this.children.get(role) === record) this.children.delete(role);
    this._emitStatus();
    return this.status();
  }

  /** Stop agent + server in parallel. Idempotent: concurrent calls share one shutdown. */
  stopAll(opts = {}) {
    if (this._stopPromise) return this._stopPromise;
    this._stopPromise = (async () => {
      try {
        const results = await Promise.allSettled([
          this.stopRole('agent', opts),
          this.stopRole('server', opts),
        ]);
        for (const r of results) {
          if (r.status === 'rejected') this._logger.error?.(`[yoyo-agent] stop failed: ${r.reason}`);
        }
        return this.status();
      } finally {
        this._stopPromise = null;
      }
    })();
    return this._stopPromise;
  }

  async toggleAgent() {
    const record = this.children.get('agent');
    if (record && this._isAlive(record)) {
      await this.stopRole('agent');
    } else {
      this.startAgent();
    }
    return this.status();
  }
}

/* ------------------------------------------------------------------ */
/* Desktop shell                                                       */
/* ------------------------------------------------------------------ */

class DesktopShell {
  /**
   * @param {object} [deps]
   * @param {object} [deps.electron] injected Electron module (tests pass a mock)
   * @param {typeof AgentProcessManager|string} [deps.agentManager]
   * @param {Function} [deps.spawnImpl]
   * @param {string} [deps.platform]
   * @param {string} [deps.arch]
   * @param {string} [deps.appPath]
   * @param {string} [deps.resourcesPath]
   * @param {boolean} [deps.isPackaged]
   * @param {string} [deps.controllerUrl]
   * @param {string[]} [deps.allowedExternalHosts]
   * @param {object} [deps.env]
   * @param {{log:Function,error:Function,warn:Function}} [deps.logger]
   */
  constructor(deps = {}) {
    this.electron = deps.electron || electron;
    if (!this.electron || !this.electron.app) {
      throw new Error('DesktopShell requires Electron (app) — pass deps.electron in tests');
    }
    const { app, BrowserWindow, Tray, Menu, nativeImage, screen, ipcMain, shell, dialog } = this.electron;
    this.app = app;
    this.BrowserWindow = BrowserWindow;
    this.Tray = Tray;
    this.Menu = Menu;
    this.nativeImage = nativeImage;
    this.screen = screen || null;
    this.ipcMain = ipcMain || null;
    this.shell = shell || null;
    this.dialog = deps.dialog || dialog || null;

    this.platform = deps.platform || process.platform;
    this.arch = deps.arch || process.arch;
    this.appPath = deps.appPath || __dirname;
    this.resourcesPath = deps.resourcesPath || null;
    this.isPackaged = deps.isPackaged === true;
    this.env = deps.env || process.env;
    this.logger = deps.logger || console;
    this.allowedExternalHosts = Array.isArray(deps.allowedExternalHosts)
      ? deps.allowedExternalHosts
      : DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS;

    this._controllerUrlExplicit = Boolean(deps.controllerUrl || (this.env && this.env.YOYO_CONTROLLER_URL));
    this.serverPort = null;
    this._findAvailablePort = typeof deps.findAvailablePort === 'function'
      ? deps.findAvailablePort
      : findAvailableLoopbackPort;
    this._fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : undefined;
    this._healthDeadlineMs = typeof deps.healthDeadlineMs === 'number' ? deps.healthDeadlineMs : undefined;
    this._healthIntervalMs = typeof deps.healthIntervalMs === 'number' ? deps.healthIntervalMs : undefined;
    this._autostartManager = deps.autostartManager || null;
    this._autostartOptions = deps.autostartOptions && typeof deps.autostartOptions === 'object' ? deps.autostartOptions : null;
    this._preferElectronLoginItem = deps.preferElectronLoginItem === true;
    this._permissionsInspector = typeof deps.permissionsInspector === 'function' ? deps.permissionsInspector : null;
    this._permissionsOptions = deps.permissionsOptions && typeof deps.permissionsOptions === 'object' ? deps.permissionsOptions : null;
    this.hostdUrl = deps.hostdUrl || null;
    this._hostdTimeoutMs = typeof deps.hostdTimeoutMs === 'number' ? deps.hostdTimeoutMs : DEFAULT_HOSTD_TIMEOUT_MS;
    this._hostdFetchImpl = typeof deps.hostdFetchImpl === 'function' ? deps.hostdFetchImpl : undefined;
    this._desktopAutostartModPromise = null;
    this._desktopPermissionsModPromise = null;
    this._autoUpdater = deps.autoUpdater || null;
    this._boundUpdater = null;
    this._now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    this._rendererMaxReloads = typeof deps.rendererMaxReloads === 'number' && deps.rendererMaxReloads > 0
      ? deps.rendererMaxReloads
      : DEFAULT_RENDERER_MAX_RELOADS;
    this._rendererReloadWindowMs = typeof deps.rendererReloadWindowMs === 'number' && deps.rendererReloadWindowMs > 0
      ? deps.rendererReloadWindowMs
      : DEFAULT_RENDERER_RELOAD_WINDOW_MS;

    this.controllerUrl = deps.controllerUrl || resolveControllerUrl({
      env: this.env,
      appPath: this.appPath,
      resourcesPath: this.resourcesPath,
      isPackaged: this.isPackaged,
    });

    this.agentManager = deps.agentManager instanceof AgentProcessManager
      ? deps.agentManager
      : new AgentProcessManager({
          spawnImpl: deps.spawnImpl,
          env: this.env,
          platform: this.platform,
          appPath: this.appPath,
          resourcesPath: this.resourcesPath,
          agentEntry: deps.agentEntry,
          serverEntry: deps.serverEntry,
          electronNode: deps.electronNode === true,
          execPath: deps.agentExecPath,
          logger: this.logger,
          updateUrl: deps.updateUrl || buildUpdateFeedConfig({ env: this.env }).url || null,
        });

    this.state = {
      ready: false,
      quitting: false,
      privacyCurtain: false,
      autostartEnabled: deps.autostartEnabled === true,
      hostdStatus: null,
      updateStatus: sanitizeUpdateStatus({ status: 'idle', currentVersion: this._safeAppVersion() }),
      minimizedToTray: false,
      quickAssistCode: isValidAssistCode(deps.quickAssistCode) ? deps.quickAssistCode : null,
      lastDeepLink: null,
      deepLinks: [],
    };
    this.gotSingleInstanceLock = false;
    this.mainWindow = null;
    this.tray = null;
    this.popouts = new Map(); // displayId -> BrowserWindow
    this._popoutMeta = new Map(); // displayId -> { displayId, screenId, roomId }
    this._windows = new Set();
    this._ipcRegistered = false;
    this._shutdownPromise = null;
    this._quitCleanupDone = false;

    this.agentManager.onStatus?.(() => {
      this.updateTray();
      this._sendToAllWindows(IPC_CHANNELS.AGENT_STATUS, this.agentManager.status());
    });
  }

  /* -- lifecycle ---------------------------------------------------- */

  async init(opts = {}) {
    if (this.state.ready) return { started: true, reused: true };
    applyGpuFlags(this.app);

    const gotLock = typeof this.app.requestSingleInstanceLock === 'function'
      ? this.app.requestSingleInstanceLock()
      : true;
    this.gotSingleInstanceLock = gotLock !== false;
    if (!this.gotSingleInstanceLock) {
      // Another YoYoRemote instance owns the tray/agent; hand focus to it and exit.
      try { this.app.quit(); } catch { /* noop */ }
      return Object.freeze({ started: false, reason: 'single-instance-lock' });
    }

    registerDefaultProtocolClient(this.app, {
      platform: this.platform,
      execPath: this.platform === 'win32' ? (opts.execPath || process.execPath) : undefined,
    });
    if (this.platform === 'linux' && typeof opts.homeDir === 'string') {
      this.linuxDesktopFile = writeLinuxDesktopFile({ homeDir: opts.homeDir });
    }

    this.app.on?.('second-instance', (_event, argv) => { this.handleSecondInstance(argv); });
    if (this.platform === 'darwin') {
      this.app.on?.('open-url', (event, url) => {
        event?.preventDefault?.();
        this.handleDeepLink(url);
      });
    }
    this.app.on?.('before-quit', (event) => { this._onBeforeQuit(event); });
    this.app.on?.('window-all-closed', () => this._onWindowAllClosed());

    if (typeof this.app.whenReady === 'function') await this.app.whenReady();

    this.registerIpc();
    this.createTray();
    this._bindScreenEvents();
    // Cold start may itself be a deep-link invocation (Windows/Linux argv).
    const coldLink = findDeepLinkInArgv(process.argv);
    if (coldLink) this.handleDeepLink(`${PROTOCOL_PREFIX}connect/${coldLink.deviceId}?code=${coldLink.code}`);

    if (!isEmbeddedAutoStartDisabled(this.env, opts)) {
      const preferredPort = typeof opts.port === 'number'
        ? opts.port
        : Number(this.env && this.env.PORT) || DEFAULT_SERVER_PORT;
      const port = await this._findAvailablePort(preferredPort, DEFAULT_LOOPBACK_HOST);
      this.serverPort = port;
      const embeddedEnv = buildChildEnv({
        env: this.agentManager._env || this.env,
        resourcesPath: this.resourcesPath,
        appPath: this.appPath,
        host: DEFAULT_LOOPBACK_HOST,
        port,
        loopbackOnly: true,
      });
      this.agentManager._env = embeddedEnv;
      if (!this._controllerUrlExplicit) {
        this.controllerUrl = resolveControllerUrl({
          env: this.env,
          appPath: this.appPath,
          resourcesPath: this.resourcesPath,
          isPackaged: this.isPackaged,
          port,
        });
      }
      try {
        this.agentManager.startAll();
        await pollHealth(smokeHealthUrl(port), {
          deadlineMs: typeof opts.healthDeadlineMs === 'number' ? opts.healthDeadlineMs : this._healthDeadlineMs,
          intervalMs: typeof opts.healthIntervalMs === 'number' ? opts.healthIntervalMs : this._healthIntervalMs,
          fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : this._fetchImpl,
        });
      } catch (err) {
        await this.agentManager.stopAll().catch(() => {});
        throw err;
      }
    }

    if (opts.createWindow !== false) this.createMainWindow();
    this.state.ready = true;
    this.updateTray();
    return Object.freeze({ started: true, reason: null, serverPort: this.serverPort, controllerUrl: this.controllerUrl });
  }

  _onBeforeQuit(event) {
    if (this._quitCleanupDone) return; // second pass: let Electron quit for real
    event?.preventDefault?.();
    void this.shutdown().then(() => {
      this._quitCleanupDone = true;
      try { this.app.quit(); } catch { /* noop */ }
    });
  }

  _onWindowAllClosed() {
    // Minimize-to-tray keeps the process resident; only quit on macOS convention
    // when there is deliberately no tray.
    if (this.platform !== 'darwin' && !this.tray) {
      void this.shutdown().then(() => { try { this.app.quit(); } catch { /* noop */ } });
    }
  }

  /** Idempotent full shutdown: popouts -> agent/server reap -> tray destroy -> windows destroy. */
  shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this.state.quitting = true;
    this._shutdownPromise = (async () => {
      for (const win of [...this.popouts.values()]) {
        try { win.destroy ? win.destroy() : win.close?.(); } catch { /* noop */ }
      }
      this.popouts.clear();
      this._popoutMeta.clear();
      try { await this.agentManager.stopAll(); } catch (err) {
        this.logger.error?.(`[yoyo-shell] agent stop failed: ${err && err.message ? err.message : err}`);
      }
      try { this.tray?.destroy?.(); } catch { /* noop */ }
      this.tray = null;
      if (this.mainWindow) {
        try { this.mainWindow.destroy ? this.mainWindow.destroy() : this.mainWindow.close?.(); } catch { /* noop */ }
        this.mainWindow = null;
      }
      this._windows.clear();
      return this.agentManager.status();
    })();
    return this._shutdownPromise;
  }

  async quit() {
    this.state.quitting = true;
    await this.shutdown();
    this._quitCleanupDone = true;
    try { this.app.quit(); } catch { /* noop */ }
    return this.agentManager.status();
  }

  /* -- windows ------------------------------------------------------- */

  _trackWindow(win) {
    if (!win) return win;
    this._windows.add(win);
    if (typeof win.on === 'function') {
      win.on('closed', () => {
        this._windows.delete(win);
        if (this.mainWindow === win) this.mainWindow = null;
        for (const [id, w] of this.popouts) {
          if (w === win) {
            this.popouts.delete(id);
            const meta = this._popoutMeta.get(id) || { displayId: id, screenId: null, roomId: null };
            this._popoutMeta.delete(id);
            this._sendToAllWindows(IPC_CHANNELS.POPOUT_CLOSED, Object.freeze({
              displayId: meta.displayId,
              screenId: meta.screenId,
              roomId: meta.roomId,
            }));
          }
        }
      });
    }
    return win;
  }

  _safeAppVersion() {
    try { return typeof this.app?.getVersion === 'function' ? this.app.getVersion() : null; } catch { return null; }
  }

  _attachRendererRecovery(win, opts = {}) {
    if (!win) return;
    const contents = win.webContents;
    const kind = opts.kind || 'main';
    const reloadUrl = opts.reloadUrl || this.controllerUrl;
    const reloadTimestamps = [];

    const triggerReload = () => {
      if (win.isDestroyed?.()) return false;
      if (contents && typeof contents.reloadIgnoringCache === 'function') {
        contents.reloadIgnoringCache();
        return true;
      }
      if (contents && typeof contents.reload === 'function') {
        contents.reload();
        return true;
      }
      if (typeof win.reload === 'function') {
        win.reload();
        return true;
      }
      if (typeof win.loadURL === 'function' && reloadUrl) {
        void win.loadURL(reloadUrl);
        return true;
      }
      return false;
    };

    const showRecoveryPrompt = (trigger, detail) => {
      const dialogApi = this.dialog;
      if (!dialogApi || typeof dialogApi.showMessageBox !== 'function') return;
      const message = kind === 'popout'
        ? 'A monitor popout window crashed or stopped responding repeatedly.'
        : 'The YoYoRemote window crashed or stopped responding repeatedly.';
      const boxOpts = {
        type: 'error',
        title: `${APP_NAME} Renderer Recovery`,
        message,
        detail: `Reason: ${detail || trigger}. Choose Reload to try again or Quit to exit.`,
        buttons: ['Reload', 'Quit'],
        defaultId: 0,
        cancelId: 1,
      };
      const promise = win.isDestroyed?.()
        ? Promise.resolve(dialogApi.showMessageBox(boxOpts))
        : Promise.resolve(dialogApi.showMessageBox(win, boxOpts));
      void promise.then((res) => {
        const idx = typeof res === 'number' ? res : (res && typeof res.response === 'number' ? res.response : 1);
        if (idx === 0) {
          reloadTimestamps.length = 0;
          triggerReload();
        } else {
          void this.quit();
        }
      }).catch((err) => {
        this.logger.error?.(`[yoyo-shell] recovery dialog failed: ${err && err.message ? err.message : err}`);
      });
    };

    const handleFailure = (trigger, detail) => {
      if (this.state.quitting || win.isDestroyed?.()) return;
      const now = this._now();
      while (reloadTimestamps.length > 0 && now - reloadTimestamps[0] > this._rendererReloadWindowMs) {
        reloadTimestamps.shift();
      }
      if (reloadTimestamps.length < this._rendererMaxReloads) {
        reloadTimestamps.push(now);
        this.logger.warn?.(
          `[yoyo-shell] ${kind} renderer ${trigger} (${detail || 'unknown'}); auto-reloading (${reloadTimestamps.length}/${this._rendererMaxReloads})`,
        );
        triggerReload();
        return;
      }
      this.logger.error?.(
        `[yoyo-shell] ${kind} renderer ${trigger} exceeded reload limit (${this._rendererMaxReloads} in ${this._rendererReloadWindowMs}ms)`,
      );
      showRecoveryPrompt(trigger, detail);
    };

    if (contents && typeof contents.on === 'function') {
      contents.on('render-process-gone', (_event, details) => {
        const reason = details && typeof details.reason === 'string' ? details.reason : 'unknown';
        if (reason === 'clean-exit') return;
        handleFailure('render-process-gone', reason);
      });
      contents.on('unresponsive', () => {
        handleFailure('unresponsive', 'renderer-unresponsive');
      });
    }
    if (typeof win.on === 'function' && !(contents && typeof contents.on === 'function')) {
      win.on('unresponsive', () => {
        handleFailure('unresponsive', 'window-unresponsive');
      });
    }
  }

  createMainWindow() {
    if (this.mainWindow && !this.mainWindow.isDestroyed?.()) return this.mainWindow;
    if (typeof this.BrowserWindow !== 'function') throw new Error('BrowserWindow unavailable');
    const win = new this.BrowserWindow(buildWindowOptions({ preloadPath: path.join(this.appPath, 'preload.cjs') }));
    this.mainWindow = this._trackWindow(win);

    // Minimize-to-tray: closing the controller window hides it instead of quitting,
    // unless a real quit is in progress (`state.quitting`).
    if (typeof win.on === 'function') {
      win.on('close', (event) => {
        if (!this.state.quitting) {
          event?.preventDefault?.();
          win.hide?.();
          this.state.minimizedToTray = true;
        }
      });
    }
    const contents = win.webContents;
    if (contents && typeof contents.setWindowOpenHandler === 'function') {
      contents.setWindowOpenHandler(({ url }) => {
        if (isAllowlistedExternalUrl(url, this.allowedExternalHosts)) {
          void this.openExternal(url);
        }
        return { action: 'deny' };
      });
    }
    this._attachRendererRecovery(win, { kind: 'main', reloadUrl: this.controllerUrl });
    if (typeof win.loadURL === 'function') void win.loadURL(this.controllerUrl);
    else if (typeof win.loadFile === 'function') void win.loadFile(path.join(this.appPath, '..', 'controller', 'index.html'));
    this.state.minimizedToTray = false;
    return win;
  }

  showMainWindow() {
    if (!this.mainWindow || this.mainWindow.isDestroyed?.()) return this.createMainWindow();
    const win = this.mainWindow;
    if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore?.();
    win.show?.();
    win.focus?.();
    this.state.minimizedToTray = false;
    return win;
  }

  hideMainWindow() {
    this.mainWindow?.hide?.();
    this.state.minimizedToTray = true;
    return { hidden: true, minimizedToTray: true };
  }

  _sendToAllWindows(channel, payload) {
    for (const win of [...this._windows]) {
      try { win.webContents?.send?.(channel, payload); } catch { /* window going away */ }
    }
    if (this.mainWindow && !this._windows.has(this.mainWindow)) {
      try { this.mainWindow.webContents?.send?.(channel, payload); } catch { /* noop */ }
    }
  }

  _sendToWindow(win, channel, payload) {
    try { win?.webContents?.send?.(channel, payload); } catch { /* noop */ }
  }

  /* -- displays + popouts -------------------------------------------- */

  getDisplays() {
    if (!this.screen || typeof this.screen.getAllDisplays !== 'function') return [];
    let primary = null;
    try {
      primary = typeof this.screen.getPrimaryDisplay === 'function' ? this.screen.getPrimaryDisplay() : null;
    } catch { primary = null; }
    const primaryId = primary ? primary.id : null;
    const list = this.screen.getAllDisplays() || [];
    const normalized = list.map((d) => normalizeDisplay(d, primaryId)).filter(Boolean);
    normalized.sort((a, b) => Number(b.primary) - Number(a.primary));
    return normalized;
  }

  _findDisplay(request) {
    const displays = this.getDisplays();
    if (request.displayId !== null && request.displayId !== undefined) {
      const byId = displays.find((d) => d.id === request.displayId);
      if (!byId) throw new RangeError(`unknown displayId: ${request.displayId}`);
      return byId;
    }
    if (request.displayIndex !== null && request.displayIndex !== undefined) {
      const byIndex = displays[request.displayIndex];
      if (!byIndex) throw new RangeError(`displayIndex out of range: ${request.displayIndex}`);
      return byIndex;
    }
    return displays[0] || null;
  }

  /**
   * Open (or focus) a dedicated popout window bound to one physical display.
   * IPC channel: `yoyo:popout-monitor`.
   */
  openMonitorPopout(payload = {}) {
    const request = sanitizePopoutRequest(payload);
    const display = this._findDisplay(request);
    if (!display) throw new RangeError('no displays available for popout');

    const existing = this.popouts.get(display.id);
    if (existing && !existing.isDestroyed?.()) {
      existing.show?.();
      existing.focus?.();
      return Object.freeze({ ok: true, reused: true, display, bounds: display.workArea });
    }
    if (typeof this.BrowserWindow !== 'function') throw new Error('BrowserWindow unavailable');

    const area = display.workArea || display.bounds;
    const win = new this.BrowserWindow(buildWindowOptions({
      preloadPath: path.join(this.appPath, 'preload.cjs'),
      x: area.x,
      y: area.y,
      width: request.width ?? area.width,
      height: request.height ?? area.height,
      fullscreen: request.fullscreen,
      kiosk: request.kiosk,
      alwaysOnTop: request.kiosk,
      title: `${APP_NAME} — ${display.label}`,
    }));
    this._trackWindow(win);
    const popoutUrl = buildPopoutUrl(this.controllerUrl, {
      displayId: display.id,
      screenId: request.screenId || display.id,
      roomId: request.roomId || '',
      label: display.label,
      mode: request.mode,
    });
    const popoutMeta = Object.freeze({
      displayId: display.id,
      screenId: request.screenId || display.id,
      roomId: request.roomId || null,
      label: display.label,
      bounds: display.bounds,
      mode: request.mode,
      popoutUrl,
    });
    this.popouts.set(display.id, win);
    this._popoutMeta.set(display.id, popoutMeta);
    const contents = win.webContents;
    if (contents && typeof contents.setWindowOpenHandler === 'function') {
      contents.setWindowOpenHandler(({ url }) => {
        if (isAllowlistedExternalUrl(url, this.allowedExternalHosts)) {
          void this.openExternal(url);
        }
        return { action: 'deny' };
      });
    }
    if (typeof win.loadURL === 'function') void win.loadURL(popoutUrl);
    if (contents && typeof contents.on === 'function') {
      contents.on('did-finish-load', () => this._sendToWindow(win, IPC_CHANNELS.POPOUT_MONITOR, popoutMeta));
    }
    this._attachRendererRecovery(win, { kind: 'popout', reloadUrl: popoutUrl, popoutMeta });
    return Object.freeze({ ok: true, reused: false, display, bounds: area, popoutUrl, window: win });
  }

  closeMonitorPopout(payload = {}) {
    const request = sanitizePopoutRequest(payload && typeof payload === 'object' ? payload : {});
    let targetId = request.displayId;
    if (!targetId && request.displayIndex !== null) {
      const displays = this.getDisplays();
      targetId = displays[request.displayIndex]?.id || null;
    }
    if (!targetId && request.screenId) {
      for (const [id, meta] of this._popoutMeta) {
        if (meta && meta.screenId === request.screenId) {
          targetId = id;
          break;
        }
      }
    }
    if (!targetId) return Object.freeze({ ok: true, closed: false, reason: 'no-display-specified' });
    const win = this.popouts.get(targetId);
    if (!win) return Object.freeze({ ok: true, closed: false, displayId: targetId });
    const meta = this._popoutMeta.get(targetId) || { displayId: targetId, screenId: request.screenId || null, roomId: request.roomId || null };
    this.popouts.delete(targetId);
    this._popoutMeta.delete(targetId);
    try { win.destroy ? win.destroy() : win.close?.(); } catch { /* noop */ }
    this._sendToAllWindows(IPC_CHANNELS.POPOUT_CLOSED, Object.freeze({
      displayId: meta.displayId,
      screenId: meta.screenId,
      roomId: meta.roomId,
    }));
    return Object.freeze({ ok: true, closed: true, displayId: targetId, screenId: meta.screenId });
  }

  /** Native fullscreen + kiosk (keyboard-lock approximation) on the main window. */
  setFullscreenLock(payload = {}) {
    if (!payload || typeof payload !== 'object') throw new TypeError('fullscreen-lock payload must be an object');
    const fullscreen = payload.fullscreen === true;
    const kiosk = payload.kiosk === true || payload.lockKeyboard === true;
    const win = payload.displayId ? this.popouts.get(String(payload.displayId)) : this.mainWindow;
    if (!win) throw new RangeError('no window available for fullscreen lock');
    if (typeof win.setKiosk === 'function') win.setKiosk(kiosk);
    if (typeof win.setFullScreen === 'function') win.setFullScreen(fullscreen || kiosk);
    if (typeof win.setAlwaysOnTop === 'function') win.setAlwaysOnTop(kiosk);
    return Object.freeze({ fullscreen: fullscreen || kiosk, kiosk });
  }

  _bindScreenEvents() {
    if (!this.screen || typeof this.screen.on !== 'function') return;
    const changed = () => {
      this._sendToAllWindows(IPC_CHANNELS.DISPLAYS_CHANGED, this.getDisplays());
      this.updateTray();
    };
    this.screen.on('display-added', changed);
    this.screen.on('display-removed', changed);
    this.screen.on('display-metrics-changed', changed);
  }

  /* -- tray ------------------------------------------------------------ */

  getTrayState() {
    const agentStatus = this.agentManager.status();
    return {
      agentRunning: agentStatus.agentRunning,
      serverRunning: agentStatus.serverRunning,
      agentCircuitOpen: agentStatus.agentCircuitOpen === true,
      serverCircuitOpen: agentStatus.serverCircuitOpen === true,
      degraded: agentStatus.degraded === true,
      privacyCurtain: this.state.privacyCurtain,
      autostartEnabled: this.state.autostartEnabled === true,
      hostdStatus: this.state.hostdStatus,
      updateStatus: this.state.updateStatus,
      quickAssistCode: this.state.quickAssistCode,
      lastDeepLink: this.state.lastDeepLink,
    };
  }

  getTrayMenuTemplate() {
    return buildTrayMenuTemplate(this.getTrayState(), {
      openController: () => this.showMainWindow(),
      showQuickAssistCode: () => {
        const code = this.getQuickAssistCode();
        this._sendToAllWindows(IPC_CHANNELS.GET_QUICK_ASSIST_CODE, Object.freeze({ code }));
        this.showMainWindow();
        return code;
      },
      togglePrivacyCurtain: () => this.setPrivacyCurtain(!this.state.privacyCurtain),
      toggleAutostart: () => { void this.setAutostart(!this.state.autostartEnabled); },
      toggleAgent: () => { void this.toggleAgent(); },
      checkForUpdates: () => { void this.checkForUpdates(); },
      downloadUpdate: () => { void this.downloadUpdate(); },
      quitAndInstall: () => { void this.quitAndInstall(); },
      quit: () => { void this.quit(); },
    });
  }

  createTray() {
    if (this.tray) return this.tray;
    if (typeof this.Tray !== 'function' || !this.Menu) return null;
    let icon = null;
    // Packaged: tray PNGs ship inside runtime/ (extraResources); dev: build/.
    const trayCandidates = this.resourcesPath
      ? [path.join(this.resourcesPath, 'runtime', 'tray-icon.png'), path.join(this.appPath, 'build', 'icon.png')]
      : [path.join(this.appPath, 'build', 'tray-icon.png'), path.join(this.appPath, 'build', 'icon.png')];
    const candidate = trayCandidates.find((p) => fs.existsSync(p)) || trayCandidates[0];
    try {
      if (this.nativeImage && typeof this.nativeImage.createFromPath === 'function' && fs.existsSync(candidate)) {
        icon = this.nativeImage.createFromPath(candidate);
        if (icon && typeof icon.isEmpty === 'function' && icon.isEmpty()) icon = null;
      }
      if (!icon && this.nativeImage && typeof this.nativeImage.createEmpty === 'function') {
        icon = this.nativeImage.createEmpty();
      }
    } catch { icon = null; }
    const tray = new this.Tray(icon);
    this.tray = tray;
    tray.setToolTip?.(`${APP_NAME} — right-click for controls`);
    this.updateTray();
    if (typeof tray.on === 'function') tray.on('click', () => this.showMainWindow());
    return tray;
  }

  updateTray() {
    if (!this.tray || !this.Menu || typeof this.Menu.buildFromTemplate !== 'function') return false;
    try {
      this.tray.setContextMenu?.(this.Menu.buildFromTemplate(this.getTrayMenuTemplate()));
      const s = this.agentManager.status();
      const degradedSuffix = s.degraded ? ' — degraded (restarts paused)' : '';
      const privacySuffix = this.state.privacyCurtain ? ' — privacy curtain ON' : '';
      this.tray.setToolTip?.(`${APP_NAME} — agent ${s.agentRunning ? 'running' : 'stopped'}${degradedSuffix}${privacySuffix}`);
      return true;
    } catch {
      return false;
    }
  }

  /* -- deep links ------------------------------------------------------- */

  handleDeepLink(raw) {
    const parsed = parseDeepLink(raw);
    if (!parsed) {
      this.logger.warn?.(`[yoyo-shell] ignoring malformed deep link: ${String(raw).slice(0, 120)}`);
      return null;
    }
    this.state.lastDeepLink = parsed;
    this.state.deepLinks.push(parsed);
    this._sendToAllWindows(IPC_CHANNELS.DEEP_LINK, parsed);
    if (this.mainWindow && !this.mainWindow.isDestroyed?.()) this.showMainWindow();
    return parsed;
  }

  handleSecondInstance(argv) {
    const parsed = findDeepLinkInArgv(argv);
    if (parsed) this.handleDeepLink(buildDeepLink(parsed.deviceId, parsed.code));
    if (this.mainWindow) this.showMainWindow();
    else if (this.state.ready) this.createMainWindow();
    return parsed;
  }

  getLastDeepLink() {
    return this.state.lastDeepLink;
  }

  /* -- status / actions -------------------------------------------------- */

  getPlatformInfo() {
    let appVersion = null;
    try { appVersion = typeof this.app.getVersion === 'function' ? this.app.getVersion() : null; } catch { appVersion = null; }
    const electronVersion = this.electron.process?.versions?.electron
      || (typeof process.versions?.electron === 'string' ? process.versions.electron : null);
    return Object.freeze({
      platform: this.platform,
      arch: this.arch,
      appName: APP_NAME,
      appVersion,
      electronVersion,
      protocol: PROTOCOL,
      packaged: this.isPackaged,
      singleInstanceLock: this.gotSingleInstanceLock,
      gpuFlags: [...GPU_FLAGS],
      controllerUrl: this.controllerUrl,
      displays: this.getDisplays().length,
    });
  }

  getQuickAssistCode() {
    if (!isValidAssistCode(this.state.quickAssistCode)) {
      this.state.quickAssistCode = generateAssistCode();
      this.updateTray();
    }
    return this.state.quickAssistCode;
  }

  setPrivacyCurtain(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('privacy curtain flag must be boolean');
    this.state.privacyCurtain = enabled;
    const payload = Object.freeze({ enabled });
    this._sendToAllWindows(IPC_CHANNELS.PRIVACY_CURTAIN, payload);
    this.updateTray();
    return payload;
  }

  async toggleAgent() {
    const status = await this.agentManager.toggleAgent();
    this.updateTray();
    this._sendToAllWindows(IPC_CHANNELS.AGENT_STATUS, status);
    return status;
  }

  _hasElectronLoginItemApi() {
    return Boolean(
      this.app
      && typeof this.app.getLoginItemSettings === 'function'
      && typeof this.app.setLoginItemSettings === 'function',
    );
  }

  async _loadDesktopModuleCandidates(bundledPath, devRelFile) {
    const candidates = [];
    if (bundledPath && fs.existsSync(bundledPath)) {
      candidates.push(bundledPath);
    }
    if (!this.isPackaged) {
      const devPath = path.resolve(this.appPath, '..', '..', 'packages', 'desktop', 'src', devRelFile);
      if (fs.existsSync(devPath)) {
        candidates.push(devPath);
      }
    }
    for (const modPath of candidates) {
      try {
        const mod = await import(pathToFileURL(modPath).href);
        if (mod) return mod;
      } catch {
        // try next candidate when unpackaged
      }
    }
    return null;
  }

  async _loadDesktopAutostartModule() {
    if (!this._desktopAutostartModPromise) {
      const bundled = resolveBundledDesktopModules({ resourcesPath: this.resourcesPath });
      this._desktopAutostartModPromise = this._loadDesktopModuleCandidates(
        bundled.autostartEntry,
        'autostart.ts',
      );
    }
    return this._desktopAutostartModPromise;
  }

  async _loadDesktopPermissionsModule() {
    if (!this._desktopPermissionsModPromise) {
      const bundled = resolveBundledDesktopModules({ resourcesPath: this.resourcesPath });
      this._desktopPermissionsModPromise = this._loadDesktopModuleCandidates(
        bundled.permissionsEntry,
        'tcc-permissions.ts',
      );
    }
    return this._desktopPermissionsModPromise;
  }

  async _resolveAutostartBackend() {
    if (this._autostartManager) return { kind: 'manager', manager: this._autostartManager };
    if (this._autostartOptions) {
      const mod = await this._loadDesktopAutostartModule();
      if (mod && typeof mod.createAutoStartManager === 'function') {
        this._autostartManager = mod.createAutoStartManager({
          platform: this.platform,
          env: this.env,
          ...this._autostartOptions,
        });
        return { kind: 'manager', manager: this._autostartManager };
      }
    }
    const useElectron = this._hasElectronLoginItemApi()
      && (this._preferElectronLoginItem || this.platform === 'darwin' || this.platform === 'win32');
    if (useElectron) return { kind: 'electron' };

    const mod = await this._loadDesktopAutostartModule();
    if (mod && typeof mod.createAutoStartManager === 'function') {
      this._autostartManager = mod.createAutoStartManager({
        platform: this.platform,
        env: this.env,
      });
      return { kind: 'manager', manager: this._autostartManager };
    }
    if (this._hasElectronLoginItemApi()) return { kind: 'electron' };
    return { kind: 'unsupported' };
  }

  async getAutostart() {
    const backend = await this._resolveAutostartBackend();
    if (backend.kind === 'manager') {
      const mgr = backend.manager;
      const raw = typeof mgr.status === 'function'
        ? await mgr.status()
        : (typeof mgr.get === 'function' ? await mgr.get() : { enabled: this.state.autostartEnabled });
      const enabled = Boolean(raw && raw.enabled === true);
      this.state.autostartEnabled = enabled;
      this.updateTray();
      return Object.freeze({
        enabled,
        platform: (raw && raw.platform) || this.platform,
        mechanism: (raw && raw.mechanism) || 'autostart-manager',
        location: (raw && raw.location) || null,
        detail: (raw && raw.detail) || '',
        supported: raw && typeof raw.supported === 'boolean' ? raw.supported : true,
      });
    }
    if (backend.kind === 'electron') {
      const settings = this.app.getLoginItemSettings() || {};
      const enabled = Boolean(settings.openAtLogin === true);
      this.state.autostartEnabled = enabled;
      this.updateTray();
      return Object.freeze({
        enabled,
        platform: this.platform,
        mechanism: 'electron-login-item',
        location: null,
        detail: enabled ? 'Electron login item enabled' : 'Electron login item disabled',
        supported: true,
      });
    }
    return Object.freeze({
      enabled: this.state.autostartEnabled === true,
      platform: this.platform,
      mechanism: 'unsupported',
      location: null,
      detail: 'autostart backend unavailable',
      supported: false,
    });
  }

  async setAutostart(enabled) {
    if (typeof enabled !== 'boolean') {
      throw new TypeError('autostart flag must be boolean');
    }
    const backend = await this._resolveAutostartBackend();
    if (backend.kind === 'manager') {
      const mgr = backend.manager;
      let opResult = null;
      if (enabled && typeof mgr.enable === 'function') {
        opResult = await mgr.enable();
      } else if (!enabled && typeof mgr.disable === 'function') {
        opResult = await mgr.disable();
      } else if (typeof mgr.set === 'function') {
        opResult = await mgr.set(enabled);
      } else {
        throw new Error('autostart manager does not implement enable/disable or set');
      }
      const status = typeof mgr.status === 'function'
        ? await mgr.status()
        : (typeof mgr.get === 'function' ? await mgr.get() : null);
      const nextEnabled = status && typeof status.enabled === 'boolean' ? status.enabled : enabled;
      this.state.autostartEnabled = nextEnabled;
      this.updateTray();
      return Object.freeze({
        ok: opResult && typeof opResult.ok === 'boolean' ? opResult.ok : true,
        enabled: nextEnabled,
        platform: (status && status.platform) || (opResult && opResult.platform) || this.platform,
        mechanism: (status && status.mechanism) || 'autostart-manager',
        location: (status && status.location) || null,
        detail: (status && status.detail) || '',
        supported: true,
        ...(opResult && Array.isArray(opResult.steps) ? { steps: opResult.steps } : {}),
      });
    }
    if (backend.kind === 'electron') {
      this.app.setLoginItemSettings({ openAtLogin: enabled, args: ['--auto-run'] });
      const settings = this.app.getLoginItemSettings() || {};
      const nextEnabled = typeof settings.openAtLogin === 'boolean' ? settings.openAtLogin : enabled;
      this.state.autostartEnabled = nextEnabled;
      this.updateTray();
      return Object.freeze({
        ok: true,
        enabled: nextEnabled,
        platform: this.platform,
        mechanism: 'electron-login-item',
        location: null,
        detail: nextEnabled ? 'Electron login item enabled' : 'Electron login item disabled',
        supported: true,
      });
    }
    this.state.autostartEnabled = enabled;
    this.updateTray();
    return Object.freeze({
      ok: false,
      enabled: this.state.autostartEnabled,
      platform: this.platform,
      mechanism: 'unsupported',
      location: null,
      detail: 'autostart backend unavailable',
      supported: false,
    });
  }

  async getPermissions(opts = {}) {
    const inspectOpts = {
      platform: this.platform,
      env: this.env,
      ...(this._permissionsOptions || {}),
      ...(opts && typeof opts === 'object' ? opts : {}),
    };

    const normalize = (raw) => {
      const report = raw && raw.report && typeof raw.report === 'object' ? raw.report : raw;
      const screenRecording = (report && report.screenRecording) || 'unknown';
      const accessibility = (report && report.accessibility) || 'unknown';
      const microphone = (report && report.microphone) || 'unknown';
      const inputDevice = (report && report.inputDevice) || 'unknown';
      const remediation = report && Array.isArray(report.remediation) ? [...report.remediation] : [];
      const checks = raw && Array.isArray(raw.checks) ? raw.checks : [];
      return Object.freeze({
        platform: (raw && raw.platform) || (report && report.platform) || this.platform,
        sessionKind: (raw && raw.sessionKind) || 'unknown',
        screenRecording,
        accessibility,
        microphone,
        inputDevice,
        uinput: inputDevice,
        captureReady: raw && typeof raw.captureReady === 'boolean' ? raw.captureReady : screenRecording === 'granted',
        inputReady: raw && typeof raw.inputReady === 'boolean' ? raw.inputReady : inputDevice === 'granted',
        audioReady: raw && typeof raw.audioReady === 'boolean' ? raw.audioReady : microphone === 'granted',
        remediation,
        checks,
        report: report || null,
      });
    };

    if (this._permissionsInspector) {
      const raw = await this._permissionsInspector(inspectOpts);
      return normalize(raw);
    }

    const mod = await this._loadDesktopPermissionsModule();
    if (mod && typeof mod.inspectOsPermissionsDetailed === 'function') {
      return normalize(mod.inspectOsPermissionsDetailed(inspectOpts));
    }
    if (mod && typeof mod.inspectOsPermissions === 'function') {
      return normalize(mod.inspectOsPermissions(inspectOpts));
    }
    return Object.freeze({
      platform: this.platform,
      sessionKind: 'unknown',
      screenRecording: 'unknown',
      accessibility: 'unknown',
      microphone: 'unknown',
      inputDevice: 'unknown',
      uinput: 'unknown',
      captureReady: false,
      inputReady: false,
      audioReady: false,
      remediation: [],
      checks: [],
      report: null,
      error: 'permission preflight inspector unavailable',
    });
  }

  async getHostdStatus(opts = {}) {
    const result = await queryHostdStatus({
      hostdUrl: (opts && opts.hostdUrl) || this.hostdUrl || undefined,
      env: this.env,
      timeoutMs: (opts && typeof opts.timeoutMs === 'number') ? opts.timeoutMs : this._hostdTimeoutMs,
      fetchImpl: (opts && typeof opts.fetchImpl === 'function')
        ? opts.fetchImpl
        : (this._hostdFetchImpl || this._fetchImpl),
    });
    this.state.hostdStatus = result;
    this.updateTray();
    return result;
  }

  _getAutoUpdater() {
    if (this._autoUpdater) return this._autoUpdater;
    try {
      const loaded = require('electron-updater');
      return loaded && loaded.autoUpdater ? loaded.autoUpdater : loaded;
    } catch {
      return null;
    }
  }

  _setUpdateStatus(patch = {}) {
    const next = sanitizeUpdateStatus({
      ...(this.state.updateStatus || {}),
      currentVersion: this.getPlatformInfo().appVersion,
      ...patch,
    });
    this.state.updateStatus = next;
    this._sendToAllWindows(IPC_CHANNELS.UPDATE_STATUS, next);
    this.updateTray();
    return next;
  }

  _bindAutoUpdaterListeners(updater) {
    if (!updater || typeof updater.on !== 'function' || this._boundUpdater === updater) return false;
    this._boundUpdater = updater;
    updater.on('checking-for-update', () => {
      this._setUpdateStatus({
        status: 'checking',
        error: null,
        percent: null,
        checkedAt: new Date().toISOString(),
      });
    });
    updater.on('update-available', (info) => {
      this._setUpdateStatus({
        status: 'available',
        latestVersion: info && info.version ? String(info.version) : null,
        releaseName: info && info.releaseName ? String(info.releaseName) : null,
        releaseDate: info && info.releaseDate ? String(info.releaseDate) : null,
        percent: null,
        error: null,
        reason: 'ok',
        checkedAt: new Date().toISOString(),
      });
    });
    updater.on('update-not-available', (info) => {
      this._setUpdateStatus({
        status: 'not-available',
        latestVersion: info && info.version ? String(info.version) : this.getPlatformInfo().appVersion,
        percent: null,
        error: null,
        reason: 'ok',
        checkedAt: new Date().toISOString(),
      });
    });
    updater.on('download-progress', (progress) => {
      this._setUpdateStatus({
        status: 'downloading',
        percent: progress && typeof progress.percent === 'number' ? progress.percent : null,
        bytesPerSecond: progress && typeof progress.bytesPerSecond === 'number' ? progress.bytesPerSecond : null,
        transferred: progress && typeof progress.transferred === 'number' ? progress.transferred : null,
        total: progress && typeof progress.total === 'number' ? progress.total : null,
        error: null,
      });
    });
    updater.on('update-downloaded', (info) => {
      this._setUpdateStatus({
        status: 'downloaded',
        latestVersion: (info && info.version ? String(info.version) : null) || this.state.updateStatus.latestVersion,
        releaseName: (info && info.releaseName ? String(info.releaseName) : null) || this.state.updateStatus.releaseName,
        releaseDate: (info && info.releaseDate ? String(info.releaseDate) : null) || this.state.updateStatus.releaseDate,
        percent: 100,
        error: null,
        reason: 'ok',
      });
    });
    updater.on('error', (err) => {
      this._setUpdateStatus({
        status: 'error',
        error: err && err.message ? err.message : String(err || 'unknown updater error'),
        reason: 'updater-error',
      });
    });
    return true;
  }

  getUpdateStatus() {
    return this.state.updateStatus;
  }

  async checkForUpdates() {
    // Default (no feed): $YOYO_UPDATE_URL unset and no electron-updater
    // feed compiled into the build (`publish: null` in committed
    // electron-builder.yml) — the honest result is "no feed", never a
    // fabricated version comparison. When a feed IS configured (env
    // YOYO_UPDATE_URL at runtime), delegate to electron-updater's checkForUpdates.
    const feed = buildUpdateFeedConfig({ env: this.env });
    const currentVersion = this.getPlatformInfo().appVersion;
    const checkedAt = new Date().toISOString();
    if (!feed.configured) {
      this._setUpdateStatus({
        status: 'idle',
        currentVersion,
        channel: 'stable',
        checkedAt,
        feedUrl: null,
        error: null,
        reason: 'no-update-feed-configured',
      });
      return Object.freeze({
        updateAvailable: false,
        checkedAt,
        channel: 'stable',
        currentVersion,
        reason: 'no-update-feed-configured',
      });
    }
    const updater = this._getAutoUpdater();
    if (!updater || typeof updater.checkForUpdates !== 'function') {
      this._setUpdateStatus({
        status: 'error',
        currentVersion,
        channel: feed.channel,
        checkedAt,
        feedUrl: feed.url,
        error: 'electron-updater unavailable',
        reason: 'updater-unavailable',
      });
      return Object.freeze({
        updateAvailable: false,
        checkedAt,
        channel: feed.channel,
        currentVersion,
        reason: 'updater-unavailable',
        feedUrl: feed.url,
      });
    }
    this._bindAutoUpdaterListeners(updater);
    try {
      if (typeof updater.setFeedURL === 'function') {
        updater.setFeedURL({ provider: 'generic', url: feed.url, channel: feed.channel });
      }
      updater.autoDownload = false;
      this._setUpdateStatus({
        status: 'checking',
        currentVersion,
        channel: feed.channel,
        feedUrl: feed.url,
        checkedAt,
        error: null,
        reason: null,
      });
      const result = await updater.checkForUpdates();
      const info = (result && result.updateInfo) || {};
      const latestVersion = info.version ? String(info.version) : null;
      const updateAvailable = latestVersion ? latestVersion !== currentVersion : false;
      const afterCheckedAt = new Date().toISOString();
      if (this.state.updateStatus.status === 'checking' || this.state.updateStatus.status === 'idle') {
        this._setUpdateStatus({
          status: updateAvailable ? 'available' : 'not-available',
          currentVersion,
          latestVersion,
          releaseName: info.releaseName ? String(info.releaseName) : null,
          releaseDate: info.releaseDate ? String(info.releaseDate) : null,
          channel: feed.channel,
          feedUrl: feed.url,
          checkedAt: afterCheckedAt,
          error: null,
          reason: 'ok',
        });
      }
      return Object.freeze({
        updateAvailable,
        checkedAt: afterCheckedAt,
        channel: feed.channel,
        currentVersion,
        latestVersion,
        reason: 'ok',
        feedUrl: feed.url,
      });
    } catch (err) {
      const errMsg = err && err.message ? err.message : String(err);
      this._setUpdateStatus({
        status: 'error',
        currentVersion,
        channel: feed.channel,
        feedUrl: feed.url,
        checkedAt: new Date().toISOString(),
        error: errMsg,
        reason: 'check-failed',
      });
      return Object.freeze({
        updateAvailable: false,
        checkedAt: new Date().toISOString(),
        channel: feed.channel,
        currentVersion,
        reason: 'check-failed',
        feedUrl: feed.url,
        error: errMsg,
      });
    }
  }

  async downloadUpdate() {
    const feed = buildUpdateFeedConfig({ env: this.env });
    if (!feed.configured) {
      return Object.freeze({ ok: false, reason: 'no-update-feed-configured' });
    }
    const updater = this._getAutoUpdater();
    if (!updater || typeof updater.downloadUpdate !== 'function') {
      return Object.freeze({ ok: false, reason: 'updater-unavailable' });
    }
    this._bindAutoUpdaterListeners(updater);
    updater.autoDownload = false;
    try {
      if (this.state.updateStatus.status !== 'downloaded') {
        this._setUpdateStatus({
          status: 'downloading',
          percent: this.state.updateStatus.percent ?? 0,
          error: null,
          feedUrl: feed.url,
          channel: feed.channel,
        });
      }
      await updater.downloadUpdate();
      return Object.freeze({
        ok: true,
        status: this.state.updateStatus.status,
        latestVersion: this.state.updateStatus.latestVersion,
      });
    } catch (err) {
      const errMsg = err && err.message ? err.message : String(err);
      this._setUpdateStatus({
        status: 'error',
        error: errMsg,
        reason: 'download-failed',
      });
      return Object.freeze({ ok: false, reason: 'download-failed', error: errMsg });
    }
  }

  async quitAndInstall() {
    const updater = this._getAutoUpdater();
    if (!updater || typeof updater.quitAndInstall !== 'function') {
      return Object.freeze({ ok: false, reason: 'updater-unavailable' });
    }
    if (this.state.updateStatus.status !== 'downloaded') {
      return Object.freeze({ ok: false, reason: 'update-not-downloaded' });
    }
    this.state.quitting = true;
    await this.shutdown();
    this._quitCleanupDone = true;
    updater.quitAndInstall(false, true);
    return Object.freeze({ ok: true, installing: true });
  }

  async openExternal(rawUrl) {
    if (!isAllowlistedExternalUrl(rawUrl, this.allowedExternalHosts)) {
      throw new TypeError(`external URL not allowlisted (https-only): ${String(rawUrl).slice(0, 200)}`);
    }
    if (!this.shell || typeof this.shell.openExternal !== 'function') {
      throw new Error('shell.openExternal unavailable');
    }
    await this.shell.openExternal(rawUrl);
    return Object.freeze({ ok: true, url: rawUrl });
  }

  /* -- IPC ---------------------------------------------------------------- */

  _assertTrustedSender(event) {
    const frameUrl = event?.senderFrame?.url;
    if (typeof frameUrl !== 'string' || !frameUrl) return; // direct/test invocation
    if (frameUrl.startsWith('file://')) return;
    try {
      const url = new URL(frameUrl);
      if (url.protocol === 'https:' && isAllowlistedExternalUrl(frameUrl, this.allowedExternalHosts)) return;
      if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return;
      if (url.protocol === 'https:' && url.origin === new URL(this.controllerUrl).origin) return;
    } catch { /* fall through to rejection */ }
    throw new TypeError(`untrusted IPC sender frame: ${frameUrl.slice(0, 120)}`);
  }

  registerIpc(ipcMain = this.ipcMain) {
    if (!ipcMain || this._ipcRegistered) return false;
    const handler = (channel, fn) => {
      if (typeof ipcMain.handle === 'function') {
        ipcMain.handle(channel, async (event, payload) => {
          this._assertTrustedSender(event);
          return fn(payload, event);
        });
      } else if (typeof ipcMain.on === 'function') {
        ipcMain.on(channel, (event, payload) => {
          this._assertTrustedSender(event);
          void Promise.resolve(fn(payload, event)).catch((err) => {
            this.logger.error?.(`[yoyo-shell] IPC ${channel} failed: ${err && err.message ? err.message : err}`);
          });
        });
      }
    };
    handler(IPC_CHANNELS.GET_PLATFORM_INFO, () => this.getPlatformInfo());
    handler(IPC_CHANNELS.GET_DISPLAYS, () => this.getDisplays());
    handler(IPC_CHANNELS.POPOUT_MONITOR, (payload) => {
      const { window: _win, ...result } = this.openMonitorPopout(payload);
      return result;
    });
    handler(IPC_CHANNELS.CLOSE_MONITOR_POPOUT, (payload) => this.closeMonitorPopout(payload));
    handler(IPC_CHANNELS.TOGGLE_AGENT, () => this.toggleAgent());
    handler(IPC_CHANNELS.GET_AGENT_STATUS, () => this.agentManager.status());
    handler(IPC_CHANNELS.GET_DEEP_LINK, () => this.getLastDeepLink());
    handler(IPC_CHANNELS.OPEN_EXTERNAL, (payload) => this.openExternal(payload));
    handler(IPC_CHANNELS.SET_PRIVACY_CURTAIN, (payload) => this.setPrivacyCurtain(payload));
    handler(IPC_CHANNELS.GET_PRIVACY_CURTAIN, () => Object.freeze({ enabled: this.state.privacyCurtain }));
    handler(IPC_CHANNELS.GET_QUICK_ASSIST_CODE, () => Object.freeze({ code: this.getQuickAssistCode() }));
    handler(IPC_CHANNELS.SET_FULLSCREEN_LOCK, (payload) => this.setFullscreenLock(payload));
    handler(IPC_CHANNELS.CHECK_FOR_UPDATES, () => this.checkForUpdates());
    handler(IPC_CHANNELS.DOWNLOAD_UPDATE, () => this.downloadUpdate());
    handler(IPC_CHANNELS.QUIT_AND_INSTALL, () => this.quitAndInstall());
    handler(IPC_CHANNELS.GET_UPDATE_STATUS, () => this.getUpdateStatus());
    handler(IPC_CHANNELS.SHOW_MAIN_WINDOW, () => { this.showMainWindow(); return Object.freeze({ ok: true }); });
    handler(IPC_CHANNELS.GET_AUTOSTART, () => this.getAutostart());
    handler(IPC_CHANNELS.SET_AUTOSTART, (payload) => this.setAutostart(payload));
    handler(IPC_CHANNELS.GET_PERMISSIONS, () => this.getPermissions());
    handler(IPC_CHANNELS.GET_HOSTD_STATUS, () => this.getHostdStatus());
    this._ipcRegistered = true;
    return true;
  }
}

function createDesktopShell(deps = {}) {
  return new DesktopShell(deps);
}

/* ------------------------------------------------------------------ */
/* Smoke mode (`--smoke`, v13 CI): start embedded server+agent, poll    */
/* /api/health, exit 0 on success / non-zero on failure. Used by the    */
/* release workflow against the packaged binary (headless via xvfb on   */
/* Linux runners; no window is created in smoke mode).                  */
/* ------------------------------------------------------------------ */

function smokeHealthUrl(port) {
  return `http://127.0.0.1:${port}/api/health`;
}

async function pollHealth(url, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable (Node >= 18 required)');
  const deadlineMs = typeof opts.deadlineMs === 'number' ? opts.deadlineMs : 30000;
  const intervalMs = typeof opts.intervalMs === 'number' ? opts.intervalMs : 500;
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started <= deadlineMs) {
    try {
      const res = await fetchImpl(url);
      if (res && res.status === 200) {
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        if (body && body.ok === true) return Object.freeze({ ok: true, url, body });
        lastError = new Error(`health body not ok: ${JSON.stringify(body)}`);
      } else {
        lastError = new Error(`health status ${res && res.status}`);
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw lastError || new Error(`health check timed out after ${deadlineMs}ms: ${url}`);
}

/**
 * Verify that the bundled desktop helper modules exist under
 * `<resourcesPath>/runtime/desktop/` and export their expected entry points.
 * Used by packaged `--smoke` runs to fail early before release artifacts upload.
 */
async function verifyBundledDesktopModules(opts = {}) {
  const bundled = resolveBundledDesktopModules({ resourcesPath: opts.resourcesPath });
  if (!bundled.autostartEntry || !bundled.permissionsEntry) {
    throw new Error('resourcesPath is required to verify bundled desktop modules');
  }
  if (!fs.existsSync(bundled.autostartEntry)) {
    throw new Error(`missing bundled desktop autostart module: ${bundled.autostartEntry}`);
  }
  if (!fs.existsSync(bundled.permissionsEntry)) {
    throw new Error(`missing bundled desktop permissions module: ${bundled.permissionsEntry}`);
  }
  const autostartMod = await import(pathToFileURL(bundled.autostartEntry).href);
  if (!autostartMod || typeof autostartMod.createAutoStartManager !== 'function') {
    throw new Error(`bundled desktop autostart module missing createAutoStartManager export: ${bundled.autostartEntry}`);
  }
  const permissionsMod = await import(pathToFileURL(bundled.permissionsEntry).href);
  if (
    !permissionsMod
    || typeof permissionsMod.inspectOsPermissionsDetailed !== 'function'
    || typeof permissionsMod.inspectOsPermissions !== 'function'
  ) {
    throw new Error(`bundled desktop permissions module missing expected exports: ${bundled.permissionsEntry}`);
  }
  return Object.freeze({
    autostart: true,
    permissions: true,
    autostartEntry: bundled.autostartEntry,
    permissionsEntry: bundled.permissionsEntry,
  });
}

/**
 * Run the smoke sequence against an AgentProcessManager (injectable for
 * tests). Starts server+agent, polls /api/health, always reaps children.
 * When `resourcesPath` is provided (packaged builds), also verifies that
 * the bundled desktop helper modules load cleanly.
 * @returns {Promise<{ok:true, health:object, desktopModules?:object}>} throws on failure (after reap)
 */
async function runSmoke(opts = {}) {
  let desktopModules = null;
  if (opts.resourcesPath && opts.skipDesktopModulesCheck !== true) {
    desktopModules = await verifyBundledDesktopModules({ resourcesPath: opts.resourcesPath });
  }
  const manager = opts.agentManager || new AgentProcessManager({
    env: opts.env || process.env,
    resourcesPath: opts.resourcesPath || null,
    appPath: opts.appPath || __dirname,
    electronNode: opts.electronNode === true,
    execPath: opts.execPath,
    logger: opts.logger || console,
  });
  const port = typeof opts.port === 'number' ? opts.port : DEFAULT_SERVER_PORT;
  const serverEnv = { ...(opts.env || process.env), PORT: String(port), YOYO_SMOKE: '1' };
  // Ensure the embedded server actually listens on the smoke port even
  // when the manager was constructed with a bare env snapshot.
  manager._env = { ...manager._env, ...serverEnv };
  manager.startAll();
  try {
    const health = await pollHealth(smokeHealthUrl(port), {
      deadlineMs: opts.deadlineMs,
      intervalMs: opts.intervalMs,
      fetchImpl: opts.fetchImpl,
    });
    return Object.freeze({ ok: true, health, ...(desktopModules ? { desktopModules } : {}) });
  } finally {
    await manager.stopAll();
  }
}

/* ------------------------------------------------------------------ */
/* Auto-boot (real Electron entry point only)                          */
/* ------------------------------------------------------------------ */

if (typeof module !== 'undefined' && require.main === module && electron && electron.app) {
  if (hasSmokeFlag(process.argv)) {
    // Smoke mode must not create windows/tray or take the single-instance
    // lock in a way that blocks CI; it only exercises the embedded
    // server+agent lifecycle and /api/health.
    runSmoke({
      resourcesPath: typeof process.resourcesPath === 'string' ? process.resourcesPath : null,
      electronNode: true,
      port: Number(process.env.PORT || DEFAULT_SERVER_PORT),
    }).then((result) => {
      console.log(`[yoyo-smoke] OK ${JSON.stringify(result.health.body || {})}${result.desktopModules ? ' desktopModules=ok' : ''}`);
      process.exit(0);
    }).catch((err) => {
      console.error(`[yoyo-smoke] FAIL ${err && err.message ? err.message : err}`);
      process.exit(1);
    });
  } else {
    const shell = createDesktopShell({
      electron,
      isPackaged: Boolean(electron.app.isPackaged),
      resourcesPath: typeof process.resourcesPath === 'string' ? process.resourcesPath : null,
      electronNode: true,
    });
    shell.init().catch((err) => {
      console.error(`[yoyo-shell] startup failed: ${err && err.stack ? err.stack : err}`);
      try { electron.app.quit(); } catch { /* noop */ }
    });
  }
}

module.exports = {
  PROTOCOL,
  PROTOCOL_PREFIX,
  APP_NAME,
  GPU_FLAGS,
  DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS,
  IPC_CHANNELS,
  DEFAULT_AGENT_GRACE_MS,
  DEFAULT_RESTART_BASE_DELAY_MS,
  DEFAULT_RESTART_MAX_DELAY_MS,
  DEFAULT_CRASH_MAX_RESTARTS,
  DEFAULT_CRASH_WINDOW_MS,
  DEFAULT_RENDERER_MAX_RELOADS,
  DEFAULT_RENDERER_RELOAD_WINDOW_MS,
  applyGpuFlags,
  isValidDeviceId,
  isValidAssistCode,
  parseDeepLink,
  findDeepLinkInArgv,
  buildDeepLink,
  isAllowlistedExternalUrl,
  sanitizePopoutRequest,
  normalizeDisplay,
  isLoopbackHost,
  resolveControllerUrl,
  buildWindowOptions,
  buildTrayMenuTemplate,
  buildLinuxDesktopEntry,
  writeLinuxDesktopFile,
  buildWindowsRegistryScript,
  registerDefaultProtocolClient,
  generateAssistCode,
  hasSmokeFlag,
  buildUpdateFeedConfig,
  sanitizeUpdateStatus,
  resolveBundledRuntimeEntries,
  resolveBundledDesktopModules,
  verifyBundledDesktopModules,
  buildChildEnv,
  SMOKE_FLAG,
  DEFAULT_SERVER_PORT,
  DEFAULT_HOSTD_PORT,
  DEFAULT_LOOPBACK_HOST,
  DEFAULT_HOSTD_URL,
  DEFAULT_HOSTD_TIMEOUT_MS,
  DISABLE_AUTOSTART_ENV,
  resolveHostdUrl,
  queryHostdStatus,
  isEmbeddedAutoStartDisabled,
  findAvailableLoopbackPort,
  buildPopoutUrl,
  smokeHealthUrl,
  pollHealth,
  runSmoke,
  AgentProcessManager,
  DesktopShell,
  createDesktopShell,
};
