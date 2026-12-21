/**
 * Controller Desktop Shell Status & Preflight UI tests (Happy DOM).
 *
 * Verifies:
 *   - Absent `window.yoyoDesktopShell` keeps `#desktop-host-status` hidden with no errors
 *   - Present `window.yoyoDesktopShell` hydrates autostart checkbox, `yoyo-hostd` health badge,
 *     and OS permission preflight summary + remediation banner (missing vs healthy states)
 *   - Toggling `#chk-desktop-autostart` calls `setAutostart(enabled)`, updates UI state & toast
 *   - Clicking `#btn-desktop-host-refresh` re-queries `getAutostart`, `getPermissions`, `getHostdStatus`
 *   - Defensive error handling when bridge methods are missing or reject
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

function bootController(opts: { url?: string; desktopShell?: AnyObj } = {}) {
  const win = new Window({ url: opts.url || "http://127.0.0.1:8787/" }) as AnyObj;
  win.document.write(stripScripts(INDEX_HTML));
  win.document.close();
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

function makeMockDesktopShell(overrides: {
  autostart?: AnyObj;
  permissions?: AnyObj;
  hostdStatus?: AnyObj;
} = {}) {
  const calls: AnyObj[] = [];
  let autostartState: AnyObj = overrides.autostart || {
    enabled: false,
    platform: "darwin",
    mechanism: "electron-login-item",
    detail: "Electron login item disabled",
    supported: true,
  };
  let permissionsState: AnyObj = overrides.permissions || {
    platform: "darwin",
    sessionKind: "aqua",
    screenRecording: "denied",
    accessibility: "not-determined",
    uinput: "not-applicable",
    captureReady: false,
    inputReady: false,
    remediation: [
      "Open System Settings -> Privacy & Security -> Screen Recording and enable YoYoRemote.",
      "Open System Settings -> Privacy & Security -> Accessibility and enable YoYoRemote.",
    ],
  };
  let hostdState: AnyObj = overrides.hostdStatus || {
    running: false,
    reachable: false,
    hostd: null,
    url: "http://127.0.0.1:8789",
    error: "connect ECONNREFUSED 127.0.0.1:8789",
  };

  const bridge: AnyObj = {
    getPlatformInfo: async () => ({ platform: autostartState.platform || "linux", packaged: true }),
    getDisplays: async () => [],
    getAgentStatus: async () => ({ agentRunning: true, serverRunning: true }),
    getDeepLink: async () => null,
    getPrivacyCurtain: async () => ({ enabled: false }),
    getAutostart: async () => {
      calls.push({ op: "getAutostart" });
      return { ...autostartState };
    },
    setAutostart: async (enabled: boolean) => {
      calls.push({ op: "setAutostart", enabled });
      autostartState = {
        ...autostartState,
        ok: true,
        enabled: Boolean(enabled),
        detail: enabled ? "Electron login item enabled" : "Electron login item disabled",
      };
      return { ...autostartState };
    },
    getPermissions: async () => {
      calls.push({ op: "getPermissions" });
      return { ...permissionsState };
    },
    getHostdStatus: async () => {
      calls.push({ op: "getHostdStatus" });
      return { ...hostdState };
    },
  };

  return {
    bridge,
    calls,
    setAutostartState(next: AnyObj) { autostartState = next; },
    setPermissionsState(next: AnyObj) { permissionsState = next; },
    setHostdState(next: AnyObj) { hostdState = next; },
  };
}

describe("Controller Desktop Host Status & Preflight UI", () => {
  it("keeps Desktop Host Status section hidden with no errors when window.yoyoDesktopShell is absent", async () => {
    const win = bootController();
    try {
      await waitFor(
        () => Boolean(win.__yoyoDesktopShellState) && win.__yoyoDesktopShellState.available === false,
        5000,
        10,
        "desktop shell absent state initialized",
      );
      const section = win.document.getElementById("desktop-host-status");
      assert.ok(section, "#desktop-host-status exists in DOM");
      assert.equal(section.hidden, true, "section remains hidden without desktop shell bridge");
      assert.equal(win.__yoyoDesktopShellState.available, false);
      assert.equal(win.__yoyoDesktopShellState.autostart, null);
      assert.equal(win.__yoyoDesktopShellState.permissions, null);
      assert.equal(win.__yoyoDesktopShellState.hostdStatus, null);
    } finally {
      await win.happyDOM.close();
    }
  });

  it("hydrates autostart, unreachable yoyo-hostd badge, and OS permission remediation banner when permissions are missing", async () => {
    const mock = makeMockDesktopShell();
    const win = bootController({ desktopShell: mock.bridge });
    try {
      await waitFor(
        () =>
          Boolean(win.__yoyoDesktopShellState?.autostart) &&
          Boolean(win.__yoyoDesktopShellState?.permissions) &&
          Boolean(win.__yoyoDesktopShellState?.hostdStatus) &&
          win.document.getElementById("desktop-hostd-badge")?.dataset?.status === "unreachable" &&
          win.document.getElementById("desktop-permissions-remediation")?.hidden === false,
        5000,
        10,
        "initial unreachable/missing-permissions hydration",
      );
      const section = win.document.getElementById("desktop-host-status");
      assert.equal(section.hidden, false, "section becomes visible when bridge is present");

      // State hydration
      const ds = win.__yoyoDesktopShellState;
      assert.equal(ds.available, true);
      assert.equal(ds.autostart.enabled, false);
      assert.equal(ds.hostdStatus.running, false);
      assert.equal(ds.permissions.screenRecording, "denied");

      // Autostart checkbox reflects initial state
      const chk = win.document.getElementById("chk-desktop-autostart");
      assert.equal(chk.checked, false);
      assert.equal(chk.disabled, false);

      // yoyo-hostd badge shows Unreachable + error detail
      const badge = win.document.getElementById("desktop-hostd-badge");
      const detail = win.document.getElementById("desktop-hostd-detail");
      assert.equal(badge.dataset.status, "unreachable");
      assert.match(badge.textContent, /Unreachable/);
      assert.match(detail.textContent, /ECONNREFUSED/);

      // OS Permission remediation banner is shown with remediation hints
      const banner = win.document.getElementById("desktop-permissions-remediation");
      const list = win.document.getElementById("desktop-permissions-remediation-list");
      assert.equal(banner.hidden, false, "remediation banner is visible when permissions are denied");
      assert.match(list.textContent, /Screen Recording/);
      assert.match(list.textContent, /Accessibility/);
    } finally {
      await win.happyDOM.close();
    }
  });

  it("displays healthy running state and hides remediation banner when all permissions are granted", async () => {
    const mock = makeMockDesktopShell({
      autostart: { enabled: true, platform: "linux", mechanism: "xdg-autostart", supported: true },
      permissions: {
        platform: "linux",
        sessionKind: "x11",
        screenRecording: "granted",
        accessibility: "not-applicable",
        uinput: "granted",
        captureReady: true,
        inputReady: true,
        remediation: [],
      },
      hostdStatus: {
        running: true,
        reachable: true,
        hostd: { ok: true, pid: 4242, uptimeSec: 360 },
        url: "http://127.0.0.1:8789",
        error: null,
      },
    });
    const win = bootController({ desktopShell: mock.bridge });
    try {
      await waitFor(
        () =>
          win.__yoyoDesktopShellState?.autostart?.enabled === true &&
          win.document.getElementById("desktop-hostd-badge")?.dataset?.status === "running" &&
          win.document.getElementById("desktop-permissions-remediation")?.hidden === true,
        5000,
        10,
        "healthy running hydration",
      );
      const chk = win.document.getElementById("chk-desktop-autostart");
      assert.equal(chk.checked, true);

      const badge = win.document.getElementById("desktop-hostd-badge");
      const detail = win.document.getElementById("desktop-hostd-detail");
      assert.equal(badge.dataset.status, "running");
      assert.match(badge.textContent, /Running/);
      assert.match(detail.textContent, /127\.0\.0\.1:8789/);
      assert.match(detail.textContent, /4242/);

      const summary = win.document.getElementById("desktop-permissions-summary");
      const banner = win.document.getElementById("desktop-permissions-remediation");
      assert.match(summary.textContent, /All permissions granted/);
      assert.equal(banner.hidden, true, "remediation banner stays hidden when permissions are granted");
    } finally {
      await win.happyDOM.close();
    }
  });

  it("toggles Launch at Login via setAutostart and refreshes diagnostics on Refresh button click", async () => {
    const mock = makeMockDesktopShell();
    const win = bootController({ desktopShell: mock.bridge });
    try {
      await waitFor(
        () =>
          Boolean(win.__yoyoDesktopShellState?.autostart) &&
          Boolean(win.__yoyoDesktopShellState?.permissions) &&
          Boolean(win.__yoyoDesktopShellState?.hostdStatus),
        5000,
        10,
        "initial diagnostics hydration before toggle",
      );

      // Toggle Launch at Login checkbox on
      const chk = win.document.getElementById("chk-desktop-autostart");
      chk.checked = true;
      chk.dispatchEvent(new win.Event("change", { bubbles: true }));
      await waitFor(
        () =>
          win.__yoyoDesktopShellState?.autostart?.enabled === true &&
          /开机自启/.test(win.document.getElementById("toast")?.textContent || ""),
        5000,
        10,
        "setAutostart toggle completion",
      );

      assert.ok(
        mock.calls.some((c) => c.op === "setAutostart" && c.enabled === true),
        "setAutostart(true) invoked on checkbox change",
      );
      assert.equal(win.__yoyoDesktopShellState.autostart.enabled, true);
      const toastEl = win.document.getElementById("toast");
      assert.match(toastEl.textContent, /开机自启/);

      // Update mock backend to healthy + running, then click Refresh
      mock.setPermissionsState({
        platform: "darwin",
        screenRecording: "granted",
        accessibility: "granted",
        uinput: "not-applicable",
        remediation: [],
      });
      mock.setHostdState({
        running: true,
        reachable: true,
        hostd: { ok: true, pid: 9001, uptimeSec: 45 },
        url: "http://127.0.0.1:8789",
        error: null,
      });

      const prevGetAutostart = mock.calls.filter((c) => c.op === "getAutostart").length;
      const prevGetPermissions = mock.calls.filter((c) => c.op === "getPermissions").length;
      const prevGetHostd = mock.calls.filter((c) => c.op === "getHostdStatus").length;

      win.document.getElementById("btn-desktop-host-refresh").click();
      await waitFor(
        () =>
          mock.calls.filter((c) => c.op === "getAutostart").length === prevGetAutostart + 1 &&
          mock.calls.filter((c) => c.op === "getPermissions").length === prevGetPermissions + 1 &&
          mock.calls.filter((c) => c.op === "getHostdStatus").length === prevGetHostd + 1 &&
          win.document.getElementById("desktop-hostd-badge")?.dataset?.status === "running" &&
          win.document.getElementById("desktop-permissions-remediation")?.hidden === true,
        5000,
        10,
        "refresh diagnostics completion",
      );

      assert.equal(mock.calls.filter((c) => c.op === "getAutostart").length, prevGetAutostart + 1);
      assert.equal(mock.calls.filter((c) => c.op === "getPermissions").length, prevGetPermissions + 1);
      assert.equal(mock.calls.filter((c) => c.op === "getHostdStatus").length, prevGetHostd + 1);

      const badge = win.document.getElementById("desktop-hostd-badge");
      const banner = win.document.getElementById("desktop-permissions-remediation");
      assert.equal(badge.dataset.status, "running");
      assert.equal(banner.hidden, true);

      // Debug/test action hooks exposed
      assert.equal(typeof win.__yoyoDesktopShellActions.refreshDesktopShellDiagnostics, "function");
      assert.equal(typeof win.__yoyoDesktopShellActions.toggleDesktopShellAutostart, "function");
    } finally {
      await win.happyDOM.close();
    }
  });

  it("handles missing or rejecting bridge methods gracefully without throwing", async () => {
    const partialBridge = {
      getAutostart: async () => { throw new Error("autostart boom"); },
      getHostdStatus: async () => { throw new Error("hostd timeout"); },
      // getPermissions and setAutostart intentionally omitted
    };
    const win = bootController({ desktopShell: partialBridge });
    try {
      await waitFor(
        () =>
          win.document.getElementById("desktop-hostd-badge")?.dataset?.status === "unreachable" &&
          /hostd timeout/.test(win.document.getElementById("desktop-hostd-detail")?.textContent || "") &&
          win.document.getElementById("chk-desktop-autostart")?.disabled === true,
        5000,
        10,
        "partial/rejecting bridge error handling",
      );
      const section = win.document.getElementById("desktop-host-status");
      assert.equal(section.hidden, false);
      const badge = win.document.getElementById("desktop-hostd-badge");
      const detail = win.document.getElementById("desktop-hostd-detail");
      assert.equal(badge.dataset.status, "unreachable");
      assert.match(detail.textContent, /hostd timeout/);

      const chk = win.document.getElementById("chk-desktop-autostart");
      assert.equal(chk.disabled, true, "checkbox disabled when setAutostart is absent");
    } finally {
      await win.happyDOM.close();
    }
  });

  it("treats not_required as non-applicable (skipped from chips) and shows All permissions granted when remaining checks are granted", async () => {
    const mock = makeMockDesktopShell({
      autostart: { enabled: true, platform: "linux", mechanism: "xdg-autostart", supported: true },
      permissions: {
        platform: "linux",
        sessionKind: "x11",
        screenRecording: "granted",
        accessibility: "not_required",
        uinput: "granted",
        captureReady: true,
        inputReady: true,
        remediation: [],
      },
      hostdStatus: {
        running: true,
        reachable: true,
        hostd: { ok: true, pid: 5150, uptimeSec: 120 },
        url: "http://127.0.0.1:8789",
        error: null,
      },
    });
    const win = bootController({ desktopShell: mock.bridge });
    try {
      await waitFor(
        () =>
          win.__yoyoDesktopShellState?.permissions?.accessibility === "not_required" &&
          Boolean(win.document.querySelector('#desktop-permissions-summary [data-status="healthy"]')),
        5000,
        10,
        "not_required permission hydration",
      );
      const summary = win.document.getElementById("desktop-permissions-summary");
      const chips = Array.from(summary.querySelectorAll(".desktop-perm-chip")) as AnyObj[];
      assert.equal(
        chips.some((c) => c.dataset?.permission === "accessibility"),
        false,
        "not_required permission is skipped from chips",
      );
      assert.equal(
        chips.some((c) => c.dataset?.permission === "screenRecording" && c.classList.contains("is-ok")),
        true,
      );
      assert.equal(
        chips.some((c) => c.dataset?.permission === "uinput" && c.classList.contains("is-ok")),
        true,
      );
      const healthyChip = summary.querySelector('[data-status="healthy"]');
      assert.ok(healthyChip, "healthy chip is rendered");
      assert.equal(healthyChip.classList.contains("is-ok"), true);
      assert.match(healthyChip.textContent, /All permissions granted/);
      assert.equal(win.document.getElementById("desktop-permissions-remediation").hidden, true);
    } finally {
      await win.happyDOM.close();
    }
  });

  it("localizes unknown permissions as 未知 and shows neutral unavailable/unconfirmed chip instead of All permissions granted on fallback/error payloads", async () => {
    const mock = makeMockDesktopShell({
      permissions: {
        platform: "darwin",
        sessionKind: "unknown",
        screenRecording: "unknown",
        accessibility: "unknown",
        uinput: "unknown",
        captureReady: false,
        inputReady: false,
        remediation: [],
        error: "permission probe unavailable",
      },
    });
    const win = bootController({ desktopShell: mock.bridge });
    try {
      await waitFor(
        () =>
          win.__yoyoDesktopShellState?.permissions?.error === "permission probe unavailable" &&
          Boolean(win.document.querySelector('#desktop-permissions-summary [data-status="unavailable"]')),
        5000,
        10,
        "unknown/error fallback permission hydration",
      );
      const summary = win.document.getElementById("desktop-permissions-summary");
      assert.doesNotMatch(summary.textContent, /All permissions granted/);
      const statusChip = summary.querySelector('[data-status="unavailable"]');
      assert.ok(statusChip, "neutral unavailable chip is rendered");
      assert.equal(statusChip.classList.contains("is-ok"), false, "fallback chip must not be green is-ok");
      assert.match(statusChip.textContent, /暂不可用/);
      assert.match(statusChip.textContent, /permission probe unavailable/);

      const screenChip = summary.querySelector('[data-permission="screenRecording"]');
      const accChip = summary.querySelector('[data-permission="accessibility"]');
      const uinputChip = summary.querySelector('[data-permission="uinput"]');
      assert.ok(screenChip && accChip && uinputChip, "unknown permission chips are rendered");
      assert.match(screenChip.textContent, /未知/);
      assert.match(accChip.textContent, /未知/);
      assert.match(uinputChip.textContent, /未知/);

      // Also verify unknown without error string shows neutral unconfirmed chip (never green All permissions granted)
      mock.setPermissionsState({
        platform: "darwin",
        sessionKind: "unknown",
        screenRecording: "unknown",
        accessibility: "unknown",
        uinput: "not_applicable",
        captureReady: false,
        inputReady: false,
        remediation: [],
      });
      win.document.getElementById("btn-desktop-host-refresh").click();
      await waitFor(
        () => Boolean(win.document.querySelector('#desktop-permissions-summary [data-status="unconfirmed"]')),
        5000,
        10,
        "unconfirmed unknown permission refresh",
      );
      const unconfirmedChip = summary.querySelector('[data-status="unconfirmed"]');
      assert.ok(unconfirmedChip, "neutral unconfirmed chip is rendered when statuses are unknown");
      assert.equal(unconfirmedChip.classList.contains("is-ok"), false);
      assert.doesNotMatch(summary.textContent, /All permissions granted/);
      assert.equal(
        Boolean(summary.querySelector('[data-permission="uinput"]')),
        false,
        "not_applicable permission is skipped from chips",
      );
    } finally {
      await win.happyDOM.close();
    }
  });

  it("drives Check, Download, progress, and Restart to Install controls and shows degraded runtime alert", async () => {
    const updateListeners: Array<(status: AnyObj) => void> = [];
    const agentListeners: Array<(status: AnyObj) => void> = [];
    const updateCalls: string[] = [];
    const mock = makeMockDesktopShell();
    mock.bridge.getUpdateStatus = async () => ({ status: "idle", currentVersion: "0.1.0" });
    mock.bridge.onUpdateStatus = (fn: (status: AnyObj) => void) => {
      updateListeners.push(fn);
      return () => {};
    };
    mock.bridge.onAgentStatus = (fn: (status: AnyObj) => void) => {
      agentListeners.push(fn);
      return () => {};
    };
    mock.bridge.checkForUpdates = async () => {
      updateCalls.push("check");
      for (const fn of updateListeners) fn({ status: "available", latestVersion: "0.2.0", currentVersion: "0.1.0" });
      return { updateAvailable: true, latestVersion: "0.2.0", currentVersion: "0.1.0", reason: "ok" };
    };
    mock.bridge.downloadUpdate = async () => {
      updateCalls.push("download");
      for (const fn of updateListeners) fn({ status: "downloading", percent: 55, latestVersion: "0.2.0" });
      for (const fn of updateListeners) fn({ status: "downloaded", percent: 100, latestVersion: "0.2.0" });
      return { ok: true, status: "downloaded", latestVersion: "0.2.0" };
    };
    mock.bridge.quitAndInstall = async () => {
      updateCalls.push("install");
      return { ok: true, installing: true };
    };

    const win = bootController({ desktopShell: mock.bridge });
    try {
      await waitFor(
        () => win.document.getElementById("desktop-host-status")?.hidden === false,
        5000,
        10,
        "desktop host status visible",
      );

      const banner = win.document.getElementById("desktop-update-banner");
      const statusText = win.document.getElementById("desktop-update-status");
      const checkBtn = win.document.getElementById("btn-desktop-update-check");
      const downloadBtn = win.document.getElementById("btn-desktop-update-download");
      const installBtn = win.document.getElementById("btn-desktop-update-install");
      assert.equal(downloadBtn.hidden, true);
      assert.equal(installBtn.hidden, true);

      // 1. Click Check for Updates -> shows Download button
      checkBtn.click();
      await waitFor(
        () => banner.dataset.status === "available" && downloadBtn.hidden === false,
        5000,
        10,
        "update available state",
      );
      assert.match(statusText.textContent, /0\.2\.0/);
      assert.equal(installBtn.hidden, true);

      // 2. Click Download -> transitions to downloaded and shows Restart to Install button
      downloadBtn.click();
      await waitFor(
        () => banner.dataset.status === "downloaded" && installBtn.hidden === false,
        5000,
        10,
        "update downloaded state",
      );
      assert.equal(downloadBtn.hidden, true);

      // 3. Click Restart to Install
      installBtn.click();
      await waitFor(() => updateCalls.includes("install"), 5000, 10, "quitAndInstall invoked");
      assert.deepEqual(updateCalls, ["check", "download", "install"]);

      // 4. Circuit-breaker degraded status shows runtime alert
      const runtimeAlert = win.document.getElementById("desktop-runtime-alert");
      assert.equal(runtimeAlert.hidden, true);
      for (const fn of agentListeners) {
        fn({ agentRunning: false, serverRunning: true, agentCircuitOpen: true, serverCircuitOpen: false, degraded: true });
      }
      await waitFor(() => runtimeAlert.hidden === false, 5000, 10, "degraded runtime alert shown");
      assert.match(runtimeAlert.textContent, /Agent/);
      assert.match(runtimeAlert.textContent, /熔断/);
    } finally {
      await win.happyDOM.close();
    }
  });
});
