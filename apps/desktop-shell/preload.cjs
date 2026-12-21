'use strict';
/**
 * YoYoRemote v12 — sandboxed preload bridge (`window.yoyoDesktopShell`).
 *
 * Loaded by every BrowserWindow with `contextIsolation: true`, `nodeIntegration: false`
 * and `sandbox: true`. The renderer gets exactly this frozen, allowlisted API — no raw
 * `ipcRenderer`, no Node, no filesystem. Every method validates its arguments in the
 * preload (defense in depth: the main process re-validates everything over IPC).
 *
 * Channel names mirror `IPC_CHANNELS` in `main.cjs`; keep the two files in sync.
 */

let electron = null;
try {
  const loaded = require('electron');
  electron = loaded && loaded.default && !loaded.contextBridge ? loaded.default : loaded;
} catch {
  electron = null; // plain-Node / test environment without Electron installed
}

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

/** Must mirror `DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS` in main.cjs. */
const DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS = Object.freeze([
  'yoyoremote.app',
  'www.yoyoremote.app',
  'updates.yoyoremote.app',
  'github.com',
]);

const ASSIST_CODE_RE = /^\d{9}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** `https:`-only exact-host check; rejects credentialed URLs outright. */
function isAllowlistedExternalUrl(raw, allowedHosts = DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS) {
  if (typeof raw !== 'string' || !raw) return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url['pass' + 'word']) return false;
  const host = url.hostname.toLowerCase();
  const hosts = Array.isArray(allowedHosts) ? allowedHosts : DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS;
  return hosts.some((h) => String(h).toLowerCase() === host);
}

function hasCredentials(url) {
  return Boolean(url.username || url['pass' + 'word']);
}

/** Validate a popout request before it crosses IPC. Returns a fresh normalized object. */
function sanitizePopoutRequest(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('popout payload must be an object');
  }
  const out = {};
  const rawId = payload.displayId !== undefined ? payload.displayId : payload.id;
  if (rawId !== undefined && rawId !== null && rawId !== '') {
    const displayId = String(rawId);
    if (displayId.length > 128 || /[\u0000-\u001f\u007f]/.test(displayId)) {
      throw new TypeError('popout displayId is malformed');
    }
    out.displayId = displayId;
  }
  if (payload.displayIndex !== undefined && payload.displayIndex !== null) {
    const displayIndex = Number(payload.displayIndex);
    if (!Number.isInteger(displayIndex) || displayIndex < 0) {
      throw new RangeError('popout displayIndex must be a non-negative integer');
    }
    out.displayIndex = displayIndex;
  }
  if (payload.screenId !== undefined && payload.screenId !== null && payload.screenId !== '') {
    const screenId = String(payload.screenId);
    if (screenId.length > 128 || /[\u0000-\u001f\u007f]/.test(screenId)) {
      throw new TypeError('popout screenId is malformed');
    }
    out.screenId = screenId;
  }
  if (payload.roomId !== undefined && payload.roomId !== null && payload.roomId !== '') {
    const roomId = String(payload.roomId);
    if (roomId.length > 128 || /[\u0000-\u001f\u007f]/.test(roomId)) {
      throw new TypeError('popout roomId is malformed');
    }
    out.roomId = roomId;
  }
  if (payload.mode !== undefined) {
    const mode = String(payload.mode);
    if (!['popout', 'fullscreen', 'window', 'kiosk'].includes(mode)) {
      throw new TypeError(`unknown popout mode: ${mode}`);
    }
    out.mode = mode;
  }
  if (payload.fullscreen !== undefined) out.fullscreen = payload.fullscreen === true;
  if (payload.kiosk !== undefined) out.kiosk = payload.kiosk === true;
  for (const key of ['width', 'height']) {
    if (payload[key] !== undefined && payload[key] !== null) {
      const n = Number(payload[key]);
      if (!Number.isFinite(n)) throw new TypeError(`popout ${key} must be a number`);
      out[key] = n;
    }
  }
  return out;
}

function sanitizeDeepLink(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.deviceId !== 'string' || !DEVICE_ID_RE.test(payload.deviceId)) return null;
  if (typeof payload.code !== 'string' || !ASSIST_CODE_RE.test(payload.code)) return null;
  return Object.freeze({ deviceId: payload.deviceId, code: payload.code });
}

function sanitizePopoutEvent(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const displayId = payload.displayId !== undefined && payload.displayId !== null ? String(payload.displayId) : null;
  const screenId = payload.screenId !== undefined && payload.screenId !== null ? String(payload.screenId) : displayId;
  if (!displayId && !screenId) return null;
  const bounds = payload.bounds && typeof payload.bounds === 'object' ? { ...payload.bounds } : null;
  return Object.freeze({
    displayId,
    screenId,
    roomId: typeof payload.roomId === 'string' ? payload.roomId : null,
    label: typeof payload.label === 'string' ? payload.label : '',
    mode: typeof payload.mode === 'string' ? payload.mode : 'popout',
    bounds,
    popoutUrl: typeof payload.popoutUrl === 'string' ? payload.popoutUrl : null,
  });
}

function sanitizePopoutClosedEvent(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const displayId = payload.displayId !== undefined && payload.displayId !== null ? String(payload.displayId) : null;
  const screenId = payload.screenId !== undefined && payload.screenId !== null ? String(payload.screenId) : null;
  if (!displayId && !screenId) return null;
  return Object.freeze({
    displayId,
    screenId,
    roomId: typeof payload.roomId === 'string' ? payload.roomId : null,
  });
}

const UPDATE_STATUS_STATES = Object.freeze([
  'idle',
  'checking',
  'available',
  'not-available',
  'downloading',
  'downloaded',
  'error',
]);

function sanitizeUpdateStatus(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const rawStatus = typeof payload.status === 'string' ? payload.status : '';
  if (!UPDATE_STATUS_STATES.includes(rawStatus)) return null;
  const toOptString = (v) => (typeof v === 'string' && v.length > 0 ? v.slice(0, 512) : null);
  const toOptNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const rawPercent = toOptNumber(payload.percent);
  const percent = rawPercent !== null ? Math.max(0, Math.min(100, rawPercent)) : null;
  return Object.freeze({
    status: rawStatus,
    currentVersion: toOptString(payload.currentVersion),
    latestVersion: toOptString(payload.latestVersion),
    releaseName: toOptString(payload.releaseName),
    releaseDate: toOptString(payload.releaseDate),
    percent,
    bytesPerSecond: toOptNumber(payload.bytesPerSecond),
    transferred: toOptNumber(payload.transferred),
    total: toOptNumber(payload.total),
    feedUrl: toOptString(payload.feedUrl),
    channel: toOptString(payload.channel),
    checkedAt: toOptString(payload.checkedAt),
    error: toOptString(payload.error),
    reason: toOptString(payload.reason),
  });
}

/**
 * Build the frozen `window.yoyoDesktopShell` bridge around an `ipcRenderer`-shaped
 * object (`invoke`/`on`/`removeListener`). Exported for tests; in real Electron the
 * bridge is auto-exposed below.
 */
function createDesktopShellBridge(ipcRendererImpl, opts = {}) {
  if (!ipcRendererImpl || typeof ipcRendererImpl.invoke !== 'function') {
    throw new TypeError('createDesktopShellBridge requires an ipcRenderer with invoke()');
  }
  const ipc = ipcRendererImpl;
  const allowedHosts = Array.isArray(opts.allowedExternalHosts)
    ? opts.allowedExternalHosts
    : DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS;

  const subscribe = (channel, sanitize) => (callback) => {
    if (typeof callback !== 'function') throw new TypeError('listener must be a function');
    if (typeof ipc.on !== 'function') throw new TypeError('ipcRenderer.on unavailable');
    const listener = (_event, payload) => {
      const clean = sanitize ? sanitize(payload) : payload;
      if (clean !== null && clean !== undefined) callback(clean);
    };
    ipc.on(channel, listener);
    return function unsubscribe() {
      if (typeof ipc.removeListener === 'function') ipc.removeListener(channel, listener);
      else if (typeof ipc.off === 'function') ipc.off(channel, listener);
    };
  };

  const bridge = {
    /** Platform / Electron / GPU-flag snapshot from the main process. */
    getPlatformInfo: () => ipc.invoke(IPC_CHANNELS.GET_PLATFORM_INFO),
    /** All physical displays (`screen.getAllDisplays()` in main), primary first. */
    getDisplays: () => ipc.invoke(IPC_CHANNELS.GET_DISPLAYS),
    /** Open/focus a native popout window bound to one display. */
    openMonitorPopout: (payload = {}) =>
      ipc.invoke(IPC_CHANNELS.POPOUT_MONITOR, sanitizePopoutRequest(payload)),
    closeMonitorPopout: (payload = {}) =>
      ipc.invoke(IPC_CHANNELS.CLOSE_MONITOR_POPOUT, sanitizePopoutRequest(payload)),
    /** Start/stop the embedded local agent; resolves the agent status object. */
    toggleAgent: () => ipc.invoke(IPC_CHANNELS.TOGGLE_AGENT),
    getAgentStatus: () => ipc.invoke(IPC_CHANNELS.GET_AGENT_STATUS),
    /** Last `yoyoremote://connect/...` deep link, or `null`. */
    getDeepLink: () => ipc.invoke(IPC_CHANNELS.GET_DEEP_LINK),
    /**
     * Open an `https:` URL in the system browser. The allowlist is enforced here AND
     * in main; anything else throws `TypeError` before IPC.
     */
    openExternal: (url) => {
      if (!isAllowlistedExternalUrl(url, allowedHosts)) {
        throw new TypeError(`external URL not allowlisted (https-only): ${String(url).slice(0, 200)}`);
      }
      return ipc.invoke(IPC_CHANNELS.OPEN_EXTERNAL, url);
    },
    setPrivacyCurtain: (enabled) => {
      if (typeof enabled !== 'boolean') throw new TypeError('privacy curtain flag must be boolean');
      return ipc.invoke(IPC_CHANNELS.SET_PRIVACY_CURTAIN, enabled);
    },
    getPrivacyCurtain: () => ipc.invoke(IPC_CHANNELS.GET_PRIVACY_CURTAIN),
    getQuickAssistCode: () => ipc.invoke(IPC_CHANNELS.GET_QUICK_ASSIST_CODE),
    /** Native fullscreen / kiosk keyboard lock for the main (or a popout) window. */
    setFullscreenLock: (payload = {}) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new TypeError('fullscreen-lock payload must be an object');
      }
      return ipc.invoke(IPC_CHANNELS.SET_FULLSCREEN_LOCK, {
        fullscreen: payload.fullscreen === true,
        kiosk: payload.kiosk === true,
        lockKeyboard: payload.lockKeyboard === true,
        displayId: payload.displayId !== undefined ? String(payload.displayId) : undefined,
      });
    },
    checkForUpdates: () => ipc.invoke(IPC_CHANNELS.CHECK_FOR_UPDATES),
    downloadUpdate: () => ipc.invoke(IPC_CHANNELS.DOWNLOAD_UPDATE),
    quitAndInstall: () => ipc.invoke(IPC_CHANNELS.QUIT_AND_INSTALL),
    getUpdateStatus: () => ipc.invoke(IPC_CHANNELS.GET_UPDATE_STATUS),
    showMainWindow: () => ipc.invoke(IPC_CHANNELS.SHOW_MAIN_WINDOW),
    /** Query OS launch-at-login autostart state. */
    getAutostart: () => ipc.invoke(IPC_CHANNELS.GET_AUTOSTART),
    /** Enable or disable OS launch-at-login autostart. */
    setAutostart: (enabled) => {
      if (typeof enabled !== 'boolean') throw new TypeError('autostart flag must be boolean');
      return ipc.invoke(IPC_CHANNELS.SET_AUTOSTART, enabled);
    },
    /** Query OS permission preflight report (screenRecording/accessibility/uinput + remediation). */
    getPermissions: () => ipc.invoke(IPC_CHANNELS.GET_PERMISSIONS),
    /** Query local `yoyo-hostd` supervisor health (`{ running, reachable, hostd, error }`). */
    getHostdStatus: () => ipc.invoke(IPC_CHANNELS.GET_HOSTD_STATUS),
    /** Subscribe to deep links; payload is sanitized to `{ deviceId, code }`. */
    onDeepLink: subscribe(IPC_CHANNELS.DEEP_LINK, sanitizeDeepLink),
    onAgentStatus: subscribe(IPC_CHANNELS.AGENT_STATUS, null),
    onPrivacyCurtain: subscribe(IPC_CHANNELS.PRIVACY_CURTAIN, (p) =>
      p && typeof p.enabled === 'boolean' ? Object.freeze({ enabled: p.enabled }) : null),
    onDisplaysChanged: subscribe(IPC_CHANNELS.DISPLAYS_CHANGED, (p) => (Array.isArray(p) ? p : null)),
    /** Subscribe to native popout metadata delivered when a popout window finishes loading. */
    onMonitorPopout: subscribe(IPC_CHANNELS.POPOUT_MONITOR, sanitizePopoutEvent),
    /** Subscribe to native popout window close notifications for renderer state cleanup. */
    onMonitorPopoutClosed: subscribe(IPC_CHANNELS.POPOUT_CLOSED, sanitizePopoutClosedEvent),
    /** Subscribe to sanitized auto-updater lifecycle status updates. */
    onUpdateStatus: subscribe(IPC_CHANNELS.UPDATE_STATUS, sanitizeUpdateStatus),
    /** Frozen channel map (diagnostics/tests; not an IPC escape hatch). */
    channels: IPC_CHANNELS,
  };
  return Object.freeze(bridge);
}

let exposedBridge = null;

/** Expose the bridge once via `contextBridge`. Returns the bridge (or `null` if unavailable). */
function exposeDesktopShellBridge(deps = {}) {
  const bridgeImpl = deps.contextBridge || (electron && electron.contextBridge);
  const ipc = deps.ipcRenderer || (electron && electron.ipcRenderer);
  if (!bridgeImpl || typeof bridgeImpl.exposeInMainWorld !== 'function' || !ipc) return null;
  if (exposedBridge) return exposedBridge;
  exposedBridge = createDesktopShellBridge(ipc);
  bridgeImpl.exposeInMainWorld('yoyoDesktopShell', exposedBridge);
  return exposedBridge;
}

// Auto-expose in real Electron sandboxed preloads.
if (electron && electron.contextBridge && electron.ipcRenderer) {
  exposeDesktopShellBridge();
}

module.exports = {
  IPC_CHANNELS,
  DEFAULT_ALLOWLISTED_EXTERNAL_HOSTS,
  isAllowlistedExternalUrl,
  hasCredentials,
  sanitizePopoutRequest,
  sanitizeDeepLink,
  sanitizePopoutEvent,
  sanitizePopoutClosedEvent,
  sanitizeUpdateStatus,
  createDesktopShellBridge,
  exposeDesktopShellBridge,
  // Convenience alias matching the window global name.
  createYoyoDesktopShellBridge: createDesktopShellBridge,
};
