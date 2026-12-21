/**
 * YoYoRemote v9 — Cross-platform native desktop tray client & local control
 * console daemon (`yoyo-tray`).
 *
 * Zero external runtime deps: Node built-ins only. Loopback-only HTTP
 * control server (`127.0.0.1`) protected by a per-launch CSPRNG token and a
 * strict Host allowlist (DNS-rebinding defence). OS tray integration is
 * described by {@link OsTrayAdapter} with an injectable executor so tests
 * are deterministic and no real desktop session is required.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { platform as osPlatform, hostname } from "node:os";
import {
  V9_TRAY_ACTIONS,
  isHostTrayActionMsg,
  type HostTrayActionMsg,
  type HostServiceStatusMsg,
  type HostPermissionsReportMsg,
  type V9TrayAction,
  type V9PermissionStatus,
  type V9ServiceManager,
} from "../../protocol/src/v9-types.ts";
import { renderTrayHtml, formatAssistCode, type TrayPermissionView, type TraySessionView, type TrayStatusView } from "./tray-ui.ts";

export const TRAY_TOKEN_HEADER = "x-yoyo-tray-token";
export const LOOPBACK_HOST = "127.0.0.1";

const TRAY_ACTION_SET: ReadonlySet<string> = new Set(V9_TRAY_ACTIONS);
const MAX_BODY_BYTES = 64 * 1024;

export function generateTrayToken(): string {
  return randomBytes(32).toString("hex");
}

export function generateAssistCode(): string {
  // u32-safe 9-digit decimal code (matches V8_DEVICE_CODE_RE shape).
  const n = randomBytes(4).readUInt32BE(0) % 1_000_000_000;
  return String(n).padStart(9, "0");
}

export function formatDeviceCode(code: string): string {
  return formatAssistCode(code);
}

export function normalizeAssistCode(code: string): string {
  return String(code || "").replace(/\D/g, "");
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function isAllowedHost(hostHeader: string | undefined, port?: number): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  if (host === LOOPBACK_HOST) return true;
  if (host === "localhost") return false; // strict 127.0.0.1 only — no name-based rebinding surface
  if (host.startsWith(`${LOOPBACK_HOST}:`)) {
    const suffix = host.slice(LOOPBACK_HOST.length + 1);
    if (/^\d+$/.test(suffix)) return port === undefined || Number(suffix) === port;
    return false;
  }
  return false;
}

export interface TrayDaemonOptions {
  deviceId?: string;
  deviceName?: string;
  host?: string;
  port?: number;
  token?: string;
  assistCode?: string;
  allowRemote?: boolean;
  locked?: boolean;
  serviceStatus?: string;
  serviceManager?: V9ServiceManager;
  serviceInstalled?: boolean;
  serviceRunning?: boolean;
  autoStart?: boolean;
  version?: string;
  now?: () => number;
  codeGenerator?: () => string;
  executor?: TrayExecutor;
  platform?: string;
  onAction?: (action: V9TrayAction, detail: Record<string, unknown>) => void | Promise<void>;
  permissions?: TrayStatusView["permissions"];
  sessions?: TraySessionView[];
  opener?: (url: string) => void | Promise<void>;
  autoOpenBrowser?: boolean;
}

export interface TrayStatusResult extends TrayStatusView {
  service: HostServiceStatusMsg;
  permissionsReport: HostPermissionsReportMsg;
  token?: string;
}

export interface TrayActionResult {
  ok: true;
  action: V9TrayAction;
  deviceId: string;
  allowRemote: boolean;
  locked: boolean;
  serviceStatus: string;
  sessions: TraySessionView[];
  assistCode: string;
  assistCodeFormatted: string;
  message: HostTrayActionMsg;
  updateAvailable?: boolean;
  checkUpdateAvailable?: boolean;
}

export type TrayExecutor = (command: string, args: string[]) => Promise<{ stdout: string; stderr: string; code: number }>;

const defaultExecutor: TrayExecutor = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 8000 }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? 1 : 0;
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || ""), code });
    });
  });

export interface TrayMenuItem {
  id: V9TrayAction | "separator" | "status";
  label: string;
  enabled?: boolean;
  checked?: boolean;
}

export interface OsTrayDescriptor {
  platform: string;
  backend: string;
  tooltip: string;
  icon: string;
  menu: TrayMenuItem[];
  aumid?: string;
  activationAction: "show_main";
}

const ACTION_LABELS: Record<V9TrayAction, string> = {
  show_main: "Show Main Window",
  toggle_remote: "Allow Remote Control",
  copy_assist_code: "Copy Assist Code",
  lock_screen: "Lock Screen",
  disconnect_all: "Disconnect All Sessions",
  check_update: "Check for Updates",
  restart_service: "Restart Service",
  quit: "Quit YoYoRemote",
};

/**
 * Cross-platform native tray menu descriptor & OS notification dispatcher.
 * Linux: `notify-send` / SNI spec. macOS: `osascript` / NSStatusItem spec.
 * Windows: `Shell_NotifyIcon` PowerShell bridge spec.
 * The executor is injectable for deterministic testing (no real desktop needed).
 */
export class OsTrayAdapter {
  readonly platform: string;
  readonly executor: TrayExecutor;
  readonly calls: Array<{ command: string; args: string[] }> = [];

  constructor(opts?: { platform?: string; executor?: TrayExecutor }) {
    this.platform = opts?.platform ?? osPlatform();
    this.executor = opts?.executor ?? defaultExecutor;
  }

  get backend(): string {
    if (this.platform === "darwin") return "NSStatusItem";
    if (this.platform === "win32") return "Shell_NotifyIcon";
    return "StatusNotifierItem";
  }

  describeMenu(status: Pick<TrayStatusView, "allowRemote" | "sessions" | "deviceName" | "serviceStatus">): TrayMenuItem[] {
    return [
      { id: "status", label: `${status.deviceName} · ${status.serviceStatus || "running"} · ${status.sessions.length} session(s)`, enabled: false },
      { id: "show_main", label: ACTION_LABELS.show_main, enabled: true },
      { id: "toggle_remote", label: ACTION_LABELS.toggle_remote, enabled: true, checked: status.allowRemote },
      { id: "copy_assist_code", label: ACTION_LABELS.copy_assist_code, enabled: true },
      { id: "separator", label: "---", enabled: false },
      { id: "lock_screen", label: ACTION_LABELS.lock_screen, enabled: true },
      { id: "disconnect_all", label: ACTION_LABELS.disconnect_all, enabled: status.sessions.length > 0 },
      { id: "separator", label: "---", enabled: false },
      { id: "check_update", label: ACTION_LABELS.check_update, enabled: true },
      { id: "restart_service", label: ACTION_LABELS.restart_service, enabled: true },
      { id: "quit", label: ACTION_LABELS.quit, enabled: true },
    ];
  }

  describeTray(status: TrayStatusView): OsTrayDescriptor {
    const descriptor: OsTrayDescriptor = {
      platform: this.platform,
      backend: this.backend,
      tooltip: `YoYoRemote — ${status.deviceName}`,
      icon: this.platform === "win32" ? "IDI_LOGO" : "yoyoremote-tray",
      menu: this.describeMenu(status),
      activationAction: "show_main",
    };
    if (this.platform === "win32") descriptor.aumid = "com.yoyoremote.tray";
    return descriptor;
  }

  /** Spec-only description of the native bridge command per OS (no side effects). */
  bridgeSpec(action?: V9TrayAction): { command: string; args: string[]; note: string } {
    if (this.platform === "darwin") {
      return {
        command: "osascript",
        args: ["-e", `tell application "YoYoRemote Tray" to ${action ? `perform action "${action}"` : "show menu"}`],
        note: "NSStatusItem + NSMenu via osascript bridge",
      };
    }
    if (this.platform === "win32") {
      return {
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-WindowStyle",
          "Hidden",
          "-Command",
          `[void][System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms'); $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Application; $n.Text = 'YoYoRemote'; ${action ? `$n.ShowBalloonTip(3000, 'YoYoRemote', '${action}', [System.Windows.Forms.ToolTipIcon]::Info);` : "$n.Visible = $true;"}`,
        ],
        note: "Shell_NotifyIcon via PowerShell NotifyIcon bridge",
      };
    }
    return {
      command: "notify-send",
      args: ["YoYoRemote", action ? `Tray action: ${action}` : "YoYoRemote is running"],
      note: "StatusNotifierItem (SNI) over D-Bus; notify-send for balloons",
    };
  }

  async notify(title: string, message: string): Promise<{ command: string; args: string[]; code: number }> {
    let command: string;
    let args: string[];
    if (this.platform === "darwin") {
      command = "osascript";
      const esc = (s: string) => s.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
      args = ["-e", `display notification "${esc(message)}" with title "${esc(title)}"`];
    } else if (this.platform === "win32") {
      command = "powershell.exe";
      const esc = (s: string) => s.replaceAll("'", "''");
      args = ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `$n = New-Object System.Windows.Forms.NotifyIcon; $n.BalloonTipTitle = '${esc(title)}'; $n.BalloonTipText = '${esc(message)}'; $n.ShowBalloonTip(3000);`];
    } else {
      command = "notify-send";
      args = [title, message];
    }
    this.calls.push({ command, args });
    const result = await this.executor(command, args);
    return { command, args, code: result.code };
  }

  async dispatch(action: V9TrayAction): Promise<{ command: string; args: string[]; code: number }> {
    const spec = this.bridgeSpec(action);
    this.calls.push({ command: spec.command, args: spec.args });
    const result = await this.executor(spec.command, spec.args);
    return { command: spec.command, args: spec.args, code: result.code };
  }
}

export class TrayDaemon {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly host: string;
  readonly requestedPort: number;
  readonly token: string;
  readonly version: string;
  readonly platform: string;
  readonly trayAdapter: OsTrayAdapter;
  readonly startedAt: number;

  allowRemote: boolean;
  locked: boolean;
  serviceStatus: string;
  checkUpdateAvailable = false;
  updateCheckedAt: number | undefined;
  lastAction: V9TrayAction | undefined;
  readonly actionLog: HostTrayActionMsg[] = [];

  private assistCodeValue: string;
  private sessionsList: TraySessionView[];
  private server: Server | undefined;
  private currentPort = 0;
  private nowFn: () => number;
  private codeGen: () => string;
  private onAction?: TrayDaemonOptions["onAction"];
  private opener?: TrayDaemonOptions["opener"];
  private autoOpenBrowser: boolean;
  private serviceManager: V9ServiceManager;
  private serviceInstalled: boolean;
  private serviceRunningValue: boolean;
  private autoStartValue: boolean;
  private permissionsOverride: TrayStatusView["permissions"] | undefined;
  private shuttingDown = false;
  private quitRequested = false;

  constructor(opts: TrayDaemonOptions = {}) {
    this.deviceId = opts.deviceId || "yoyo-host-001";
    this.deviceName = opts.deviceName || hostname() || "YoYoRemote Host";
    this.host = opts.host || LOOPBACK_HOST;
    if (this.host !== LOOPBACK_HOST) throw new Error("TrayDaemon is loopback-only: host must be 127.0.0.1");
    this.requestedPort = opts.port ?? 0;
    this.token = opts.token && opts.token.length >= 16 ? opts.token : generateTrayToken();
    this.version = opts.version || "9.0.0";
    this.platform = opts.platform || osPlatform();
    this.startedAt = opts.now ? opts.now() : Date.now();
    this.nowFn = opts.now || Date.now;
    this.codeGen = opts.codeGenerator || generateAssistCode;
    const initial = opts.assistCode && /^\d{9}$/.test(normalizeAssistCode(opts.assistCode)) ? normalizeAssistCode(opts.assistCode) : this.codeGen();
    this.assistCodeValue = initial;
    this.allowRemote = opts.allowRemote ?? true;
    this.locked = opts.locked ?? false;
    this.serviceStatus = opts.serviceStatus || "running";
    this.serviceManager = opts.serviceManager || (this.platform === "darwin" ? "launchd" : this.platform === "win32" ? "windows_scm" : "standalone");
    this.serviceInstalled = opts.serviceInstalled ?? false;
    this.serviceRunningValue = opts.serviceRunning ?? true;
    this.autoStartValue = opts.autoStart ?? false;
    this.sessionsList = (opts.sessions || []).map((s) => ({ ...s }));
    this.onAction = opts.onAction;
    this.opener = opts.opener;
    this.autoOpenBrowser = opts.autoOpenBrowser ?? false;
    this.trayAdapter = new OsTrayAdapter({ platform: this.platform, executor: opts.executor });
    if (Array.isArray(opts.permissions)) {
      this.permissionsOverride = opts.permissions.map((p) => ({ ...p }));
    }
  }

  get port(): number {
    return this.currentPort || this.requestedPort;
  }

  get url(): string {
    return `http://${LOOPBACK_HOST}:${this.port}`;
  }

  get assistCode(): string {
    return this.assistCodeValue;
  }

  get assistCodeFormatted(): string {
    return formatAssistCode(this.assistCodeValue);
  }

  get isRunning(): boolean {
    return Boolean(this.server?.listening);
  }

  get serviceRunning(): boolean {
    return this.serviceRunningValue;
  }

  uptimeSec(): number {
    return Math.max(0, Math.floor((this.nowFn() - this.startedAt) / 1000));
  }

  setSessions(sessions: TraySessionView[]): void {
    this.sessionsList = sessions.map((s) => ({ ...s }));
  }

  getSessions(): TraySessionView[] {
    return this.sessionsList.map((s) => ({ ...s }));
  }

  addSession(session: TraySessionView): void {
    this.sessionsList.push({ ...session });
  }

  refreshAssistCode(): string {
    let next = this.codeGen();
    let guard = 0;
    while (next === this.assistCodeValue && guard++ < 8) next = this.codeGen();
    this.assistCodeValue = next;
    return this.assistCodeValue;
  }

  permissionsReport(): HostPermissionsReportMsg {
    const map = new Map(this.defaultPermissions().map((p) => [p.name.toLowerCase(), p.status as V9PermissionStatus]));
    const pick = (key: string): V9PermissionStatus => {
      const v = map.get(key);
      return v === "granted" || v === "denied" || v === "unknown" || v === "not_required" ? v : "unknown";
    };
    const remediation: string[] = [];
    for (const p of this.defaultPermissions()) {
      if (p.status === "denied" || p.status === "unknown") {
        remediation.push(`${p.name}: ${p.detail || "grant the required OS permission"}`);
      }
    }
    const report: HostPermissionsReportMsg = {
      v: 1,
      type: "host.permissions.report",
      deviceId: this.deviceId,
      platform: this.platform,
      screenRecording: pick("screen recording"),
      accessibility: pick("accessibility"),
      microphone: pick("microphone"),
      inputDevice: pick("input device"),
    };
    if (remediation.length) report.remediation = remediation;
    return report;
  }

  private defaultPermissions(): TrayPermissionView[] {
    if (this.permissionsOverride?.length) return this.permissionsOverride;
    if (this.platform === "linux") {
      return [
        { name: "Screen Recording", status: "granted" },
        { name: "Accessibility", status: "not_required" },
        { name: "Microphone", status: "unknown", detail: "PulseAudio/PipeWire socket not probed" },
        { name: "Input Device", status: "unknown", detail: "Check /dev/uinput write access" },
      ];
    }
    if (this.platform === "darwin") {
      return [
        { name: "Screen Recording", status: "unknown", detail: "System Settings → Privacy & Security → Screen Recording" },
        { name: "Accessibility", status: "unknown", detail: "System Settings → Privacy & Security → Accessibility" },
        { name: "Microphone", status: "unknown", detail: "System Settings → Privacy & Security → Microphone" },
        { name: "Input Device", status: "not_required" },
      ];
    }
    if (this.platform === "win32") {
      return [
        { name: "Screen Recording", status: "granted" },
        { name: "Accessibility", status: "granted" },
        { name: "Microphone", status: "unknown" },
        { name: "Input Device", status: "granted", detail: "Session-0 service ready" },
      ];
    }
    return [
      { name: "Screen Recording", status: "unknown" },
      { name: "Accessibility", status: "unknown" },
      { name: "Microphone", status: "unknown" },
      { name: "Input Device", status: "unknown" },
    ];
  }

  serviceStatusMsg(): HostServiceStatusMsg {
    return {
      v: 1,
      type: "host.service.status",
      deviceId: this.deviceId,
      installed: this.serviceInstalled,
      running: this.serviceRunningValue,
      serviceManager: this.serviceManager,
      autoStart: this.autoStartValue,
      version: this.version,
      uptimeSec: this.uptimeSec(),
    };
  }

  statusView(): TrayStatusView {
    return {
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      platform: this.platform,
      version: this.version,
      assistCode: this.assistCodeValue,
      assistCodeFormatted: this.assistCodeFormatted,
      allowRemote: this.allowRemote,
      locked: this.locked,
      serviceStatus: this.serviceStatus,
      serviceManager: this.serviceManager,
      serviceRunning: this.serviceRunningValue,
      checkUpdateAvailable: this.checkUpdateAvailable,
      sessions: this.getSessions(),
      permissions: this.defaultPermissions(),
      uptimeSec: this.uptimeSec(),
    };
  }

  async start(): Promise<{ port: number; url: string; token: string }> {
    if (this.server) return { port: this.port, url: this.url, token: this.token };
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) this.sendJson(res, 500, { error: "internal_error" });
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, LOOPBACK_HOST, () => {
        const addr = server.address();
        if (addr && typeof addr === "object") this.currentPort = addr.port;
        resolve();
      });
    });
    if (this.autoOpenBrowser && this.opener) {
      try {
        await this.opener(`${this.url}/?token=${encodeURIComponent(this.token)}`);
      } catch {
        // opener failure must not kill the daemon
      }
    }
    return { port: this.port, url: this.url, token: this.token };
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Drop keep-alive sockets so close() settles promptly in tests.
      (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      setTimeout(resolve, 500).unref?.();
    });
  }

  /** Apply a tray action; returns a protocol-valid `host.tray.action` echo. */
  async applyAction(action: V9TrayAction, detail: Record<string, unknown> = {}): Promise<TrayActionResult> {
    const message: HostTrayActionMsg = { v: 1, type: "host.tray.action", deviceId: this.deviceId, action };
    if (!isHostTrayActionMsg(message)) throw new Error(`invalid tray action message: ${action}`);
    this.lastAction = action;
    this.actionLog.push(message);

    let refreshed = false;
    switch (action) {
      case "show_main":
        break;
      case "toggle_remote": {
        if (typeof detail.allowRemote === "boolean") this.allowRemote = detail.allowRemote;
        else this.allowRemote = !this.allowRemote;
        break;
      }
      case "copy_assist_code": {
        if (detail.refresh === true) {
          this.refreshAssistCode();
          refreshed = true;
        }
        break;
      }
      case "lock_screen":
        this.locked = true;
        break;
      case "disconnect_all": {
        const sessionId = typeof detail.sessionId === "string" ? detail.sessionId : undefined;
        if (sessionId) this.sessionsList = this.sessionsList.filter((s) => s.sessionId !== sessionId);
        else this.sessionsList = [];
        break;
      }
      case "check_update":
        this.updateCheckedAt = this.nowFn();
        this.checkUpdateAvailable = false;
        break;
      case "restart_service":
        this.serviceStatus = "running";
        this.serviceRunningValue = true;
        break;
      case "quit":
        this.quitRequested = true;
        break;
      default: {
        const exhaustive: never = action;
        throw new Error(`unhandled tray action: ${String(exhaustive)}`);
      }
    }

    if (this.onAction) await this.onAction(action, detail);

    // Best-effort OS tray side effects; a broken desktop session never fails the HTTP action.
    try {
      if (action === "lock_screen" || action === "disconnect_all" || action === "toggle_remote") {
        await this.trayAdapter.notify("YoYoRemote", `${ACTION_LABELS[action]} — ${this.deviceName}`);
      } else if (action === "show_main" || action === "copy_assist_code") {
        await this.trayAdapter.dispatch(action);
      }
    } catch {
      // intentional: tray bridge is best-effort
    }

    return {
      ok: true,
      action,
      deviceId: this.deviceId,
      allowRemote: this.allowRemote,
      locked: this.locked,
      serviceStatus: this.serviceStatus,
      sessions: this.getSessions(),
      assistCode: this.assistCodeValue,
      assistCodeFormatted: this.assistCodeFormatted,
      message,
      updateAvailable: this.checkUpdateAvailable,
      checkUpdateAvailable: this.checkUpdateAvailable,
      ...(refreshed ? {} : {}),
    };
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers[TRAY_TOKEN_HEADER];
    const value = Array.isArray(header) ? header[0] : header;
    if (!value) return false;
    return safeEqual(value, this.token);
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(payload);
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buf.length;
      if (size > MAX_BODY_BYTES) throw new Error("body_too_large");
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return {};
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("body_must_be_object");
    return parsed as Record<string, unknown>;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method || "GET";
    const rawUrl = req.url || "/";
    const parsed = new URL(rawUrl, `http://${LOOPBACK_HOST}`);
    const path = parsed.pathname;

    // DNS-rebinding defence: reject any non-loopback Host before anything else.
    if (!isAllowedHost(req.headers.host, this.port || undefined)) {
      this.sendJson(res, 403, { error: "forbidden_host" });
      return;
    }

    if (method === "GET" && path === "/") {
      // The HTML shell is public (no secrets in markup beyond the token the
      // page needs to call its own API — embedded only for loopback Hosts).
      const html = renderTrayHtml({ csrfToken: this.token, status: this.statusView(), host: LOOPBACK_HOST, port: this.port });
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
      });
      res.end(html);
      return;
    }

    if (method === "GET" && path === "/api/tray/status") {
      if (!this.authorized(req)) {
        this.sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const view = this.statusView();
      this.sendJson(res, 200, {
        ok: true,
        ...view,
        service: this.serviceStatusMsg(),
        permissionsReport: this.permissionsReport(),
        tray: this.trayAdapter.describeTray(view),
      });
      return;
    }

    if (method === "GET" && path === "/api/tray/assist-code") {
      if (!this.authorized(req)) {
        this.sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      this.sendJson(res, 200, {
        ok: true,
        deviceId: this.deviceId,
        assistCode: this.assistCodeValue,
        assistCodeFormatted: this.assistCodeFormatted,
        deviceCode: this.assistCodeValue,
        formattedCode: this.assistCodeFormatted,
      });
      return;
    }

    if (method === "POST" && path === "/api/tray/action") {
      if (!this.authorized(req)) {
        this.sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await this.readBody(req);
      } catch {
        this.sendJson(res, 400, { error: "bad_request" });
        return;
      }
      const action = body.action;
      if (typeof action !== "string" || !TRAY_ACTION_SET.has(action)) {
        this.sendJson(res, 400, { error: "unknown_action", actions: [...V9_TRAY_ACTIONS] });
        return;
      }
      const result = await this.applyAction(action as V9TrayAction, body);
      this.sendJson(res, 200, result);
      if (action === "quit") {
        this.shuttingDown = true;
        setImmediate(() => {
          void this.stop().catch(() => undefined);
        });
      }
      return;
    }

    this.sendJson(res, 404, { error: "not_found", path });
  }
}

export function parseTrayCliArgs(argv: string[]): { port: number; deviceId?: string; deviceName?: string; noOpen: boolean; help: boolean } {
  let port = 0;
  let deviceId: string | undefined;
  let deviceName: string | undefined;
  let noOpen = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const [flag, inline] = arg.includes("=") ? arg.split(/=(.+)/s).slice(0, 2) : [arg, undefined];
    const value = () => inline ?? argv[++i] ?? "";
    switch (flag) {
      case "--port": {
        const n = Number(value());
        if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`invalid --port value: ${arg}`);
        port = n;
        break;
      }
      case "--device-id":
        deviceId = value();
        break;
      case "--device-name":
        deviceName = value();
        break;
      case "--no-open":
        noOpen = true;
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      default:
        if (flag.startsWith("--")) throw new Error(`unknown flag: ${flag}`);
        break;
    }
  }
  return { port, deviceId, deviceName, noOpen, help };
}

export const TRAY_CLI_HELP = `YoYoRemote Tray (yoyo-tray)
Usage: yoyo-tray [--port N] [--device-id ID] [--device-name NAME] [--no-open]
  --port N          Loopback port (0 = ephemeral, default)
  --device-id ID    Device id shown in host.* messages
  --device-name     Human-readable host name
  --no-open         Do not open the local control console in a browser
  --help            Show this help`;
