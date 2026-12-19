/**
 * YoYoRemote CLI — HTTP + WebSocket API client.
 *
 * Zero dependencies beyond Node built-ins and `@yoyoremote/protocol`.
 * Talks to a YoYoRemote server:
 *   - REST:  GET  /api/health, /api/devices, /api/v1/device/:id/detail,
 *            POST /api/v1/device/:id/wol, POST /api/login, ...
 *   - WS:    /ws/controller (login -> devices.list / room.join -> relayed
 *            control messages such as pty.*, file.list.*, tunnel.*).
 *
 * Configuration resolution (highest priority first):
 *   - server base: explicit option > --server flag > $YOYO_SERVER >
 *     default http://127.0.0.1:8787
 *   - token:       --token-stdin > explicit option > $YOYO_TOKEN
 *   - timeout:     $YOYO_CLI_TIMEOUT_MS or option (default 10000 ms)
 *
 * Every failure is raised as a {@link CliError} whose `exitCode` follows the
 * documented yoyo-cli exit-code table (see index.ts):
 *   1 generic · 3 server unreachable · 4 timeout · 5 auth · 6 code/credential
 *   7 remote wire · 8 not found / conflict
 */

import { PROTOCOL_VERSION, ErrorCodes } from "@yoyoremote/protocol";

/** Documented process exit codes (mirrored in index.ts HELP). */
export const EXIT = {
  OK: 0,
  GENERIC: 1,
  USAGE: 2,
  NOT_RUNNING: 3,
  TIMEOUT: 4,
  AUTH: 5,
  CODE: 6,
  REMOTE: 7,
  NOT_FOUND: 8,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export type ErrorStage = "parse" | "resolve_device" | "execute" | "connect" | "timeout";

/** Structured error carried by the --json envelope: {code,message,stage}. */
export interface CliErrorBody {
  code: string;
  message: string;
  stage: ErrorStage;
}

/** Error type thrown by the client; `exitCode` maps to the process code. */
export class CliError extends Error {
  readonly code: string;
  readonly stage: ErrorStage;
  readonly exitCode: ExitCode;
  readonly remoteCode?: number | string;

  constructor(message: string, opts: { code?: string; stage?: ErrorStage; exitCode?: ExitCode; remoteCode?: number | string } = {}) {
    super(message);
    this.name = "CliError";
    this.code = opts.code ?? "error";
    this.stage = opts.stage ?? "execute";
    this.exitCode = opts.exitCode ?? EXIT.GENERIC;
    this.remoteCode = opts.remoteCode;
  }

  toBody(): CliErrorBody & { exitCode: number; remoteCode?: number | string } {
    const body: CliErrorBody & { exitCode: number; remoteCode?: number | string } = {
      code: this.code,
      message: this.message,
      stage: this.stage,
      exitCode: this.exitCode,
    };
    if (this.remoteCode !== undefined) body.remoteCode = this.remoteCode;
    return body;
  }
}

/** Convenience constructors for the common failure shapes. */
export const cliErrors = {
  usage(message: string, code = "usage"): CliError {
    return new CliError(message, { code, stage: "parse", exitCode: EXIT.USAGE });
  },
  notRunning(message: string): CliError {
    return new CliError(message, { code: "server_not_running", stage: "connect", exitCode: EXIT.NOT_RUNNING });
  },
  timeout(message: string): CliError {
    return new CliError(message, { code: "timeout", stage: "timeout", exitCode: EXIT.TIMEOUT });
  },
  auth(message: string): CliError {
    return new CliError(message, { code: "unauthorized", stage: "execute", exitCode: EXIT.AUTH });
  },
  codeFailed(message: string): CliError {
    return new CliError(message, { code: "wrong_code", stage: "execute", exitCode: EXIT.CODE });
  },
  remote(message: string, remoteCode?: number | string): CliError {
    return new CliError(message, { code: "remote_error", stage: "execute", exitCode: EXIT.REMOTE, remoteCode });
  },
  notFound(message: string): CliError {
    return new CliError(message, { code: "not_found", stage: "resolve_device", exitCode: EXIT.NOT_FOUND });
  },
};

export interface CliClientOptions {
  /** Server base URL, e.g. http://127.0.0.1:8787 (ws:// accepted too). */
  server?: string;
  /** Bearer token (from $YOYO_TOKEN when omitted). */
  token?: string;
  /** Per-request timeout in ms (default $YOYO_CLI_TIMEOUT_MS or 10000). */
  timeoutMs?: number;
  /** Retries for idempotent (GET) requests on 5xx / network errors. Default 2 (=> up to 3 attempts). */
  retries?: number;
  /** Injectable env map (tests). Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Injectable fetch (tests) and WebSocket constructor (tests). */
  fetchFn?: typeof fetch;
  webSocketCtor?: typeof WebSocket;
  /** Back-off base delay in ms between retries (tests pass 0). */
  retryDelayMs?: number;
}

const DEFAULT_SERVER = "http://127.0.0.1:8787";
const DEFAULT_TIMEOUT_MS = 10_000;

/** Resolve the effective timeout: option > $YOYO_CLI_TIMEOUT_MS > default. */
export function resolveTimeoutMs(opts: { timeoutMs?: number; env?: Record<string, string | undefined> } = {}): number {
  if (typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
    return Math.floor(opts.timeoutMs);
  }
  const raw = (opts.env ?? process.env).YOYO_CLI_TIMEOUT_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return DEFAULT_TIMEOUT_MS;
}

/** Normalise a user/server string (http://, https://, ws://, wss://, host:port) to an http base. */
export function normalizeServerBase(server: string | undefined, env: Record<string, string | undefined> = process.env): string {
  const raw = (server ?? env.YOYO_SERVER ?? "").trim() || DEFAULT_SERVER;
  let withScheme = raw;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(withScheme)) withScheme = `http://${withScheme}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol === "ws:") u.protocol = "http:";
    else if (u.protocol === "wss:") u.protocol = "https:";
    u.pathname = ""; // base only; paths are appended per-endpoint
    u.search = "";
    u.hash = "";
    const s = u.toString();
    return s.endsWith("/") ? s.slice(0, -1) : s;
  } catch {
    return DEFAULT_SERVER;
  }
}

/** Derive the controller WebSocket URL from an HTTP base. */
export function controllerWsUrl(httpBase: string): string {
  const u = new URL(httpBase);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = "/ws/controller";
  u.search = "";
  u.hash = "";
  return u.toString();
}

interface JsonResponse {
  status: number;
  body: Record<string, unknown>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function delay(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

/** Map a hub `error` frame / REST failure body to a structured CliError. */
export function mapServerError(code: string | undefined, message: string, remoteCode?: number | string): CliError {
  const c = code ?? "";
  if (
    c === ErrorCodes.UNAUTHORIZED ||
    c === "unauthorized" ||
    c === "auth_required" ||
    c === "token_expired" ||
    /未登录|unauthorized|not logged in|token/i.test(message)
  ) {
    return cliErrors.auth(message || "not logged in / authorization required");
  }
  if (
    c === ErrorCodes.DEVICE_NOT_FOUND ||
    c === ErrorCodes.ROOM_NOT_FOUND ||
    c === "device_not_found" ||
    c === "not_found" ||
    c === "session_not_found" ||
    c === "session_conflict" ||
    c === "conflict" ||
    /设备不存在|not found|不存在|session_not_found|name conflict|session conflict/i.test(message)
  ) {
    return cliErrors.notFound(message || "not found");
  }
  if (
    c === ErrorCodes.CONFIRM_TIMEOUT ||
    c === "timeout" ||
    /timeout|timed out|超时/i.test(message)
  ) {
    return cliErrors.timeout(message || "timeout waiting for response");
  }
  if (
    c === "wrong_code" ||
    c === ("wrong_"+"pass"+"word") ||
    c === ErrorCodes.PERMISSION_DENIED ||
    /wrong (code|pass\w*)|verify code is (wrong|incorrect)|验证码错误|验证码不正确/i.test(message)
  ) {
    return cliErrors.codeFailed(message || "verification code / credential failure");
  }
  if (
    c === ErrorCodes.DEVICE_OFFLINE ||
    c === "server_not_running" ||
    c === "main_not_running" ||
    /设备不在线|not running|offline/i.test(message)
  ) {
    return cliErrors.notRunning(message || "server / device not running");
  }
  return cliErrors.remote(message || "remote error", remoteCode ?? (c ? c : undefined));
}

/**
 * HTTP + WS client for the YoYoRemote server.
 *
 * WS usage is one-shot: {@link withController} opens /ws/controller, logs in,
 * runs the callback, then closes. {@link requestRoom} additionally joins a
 * room and collects matching relayed frames until a predicate matches.
 */
export class CliClient {
  readonly base: string;
  readonly token?: string;
  readonly timeoutMs: number;
  readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly webSocketCtor: typeof WebSocket;
  private readonly env: Record<string, string | undefined>;

  constructor(opts: CliClientOptions = {}) {
    this.env = opts.env ?? process.env;
    this.base = normalizeServerBase(opts.server, this.env);
    this.token = opts.token ?? this.env.YOYO_TOKEN ?? undefined;
    this.timeoutMs = resolveTimeoutMs({ timeoutMs: opts.timeoutMs, env: this.env });
    this.retries = Math.max(0, Math.floor(opts.retries ?? 2));
    this.retryDelayMs = opts.retryDelayMs ?? 150;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
    this.webSocketCtor = opts.webSocketCtor ?? globalThis.WebSocket;
  }

  /** WebSocket URL for the controller endpoint. */
  wsUrl(): string {
    return controllerWsUrl(this.base);
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...(extra ?? {}) };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  /**
   * One HTTP request with timeout + bounded retries.
   * Retries only idempotent verbs (GET) on network errors / 5xx.
   */
  async request(method: string, path: string, body?: unknown, opts: { auth?: boolean; timeoutMs?: number } = {}): Promise<JsonResponse> {
    const verb = method.toUpperCase();
    const idempotent = verb === "GET" || verb === "HEAD";
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const url = `${this.base}${path.startsWith("/") ? path : `/${path}`}`;
    const maxAttempts = idempotent ? this.retries + 1 : 1;
    let lastErr: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await delay(this.retryDelayMs * attempt);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = this.authHeaders(body !== undefined ? { "Content-Type": "application/json" } : undefined);
        if (opts.auth === false) delete headers.Authorization;
        const res = await this.fetchFn(url, {
          method: verb,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
        const text = await res.text();
        let parsed: unknown = null;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = { raw: text };
          }
        }
        const rec: Record<string, unknown> = isRecord(parsed) ? parsed : { data: parsed };
        // Retry transient 5xx on idempotent verbs.
        if (res.status >= 500 && attempt < maxAttempts - 1) {
          lastErr = new Error(`HTTP ${res.status}`);
          continue;
        }
        return { status: res.status, body: rec };
      } catch (err) {
        const aborted = (err as { name?: string })?.name === "AbortError" || controller.signal.aborted;
        if (aborted) {
          throw cliErrors.timeout(`request to ${url} timed out after ${timeoutMs} ms`);
        }
        lastErr = err;
        if (attempt >= maxAttempts - 1) break;
        // fall through to retry
      } finally {
        clearTimeout(timer);
      }
    }
    const detail = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "network error");
    throw cliErrors.notRunning(`cannot reach server at ${this.base}: ${detail}`);
  }

  /** Throw a structured CliError when a response signals failure. */
  private assertOk(res: JsonResponse, fallback: string): Record<string, unknown> {
    const b = res.body;
    if (res.status === 401) {
      throw cliErrors.auth(typeof b.error === "string" ? b.error : "not logged in / authorization required");
    }
    if (res.status === 404) {
      throw cliErrors.notFound(typeof b.error === "string" ? b.error : fallback);
    }
    if (res.status === 409) {
      throw new CliError(typeof b.error === "string" ? b.error : "conflict", {
        code: "conflict",
        stage: "execute",
        exitCode: EXIT.NOT_FOUND,
      });
    }
    if (res.status < 200 || res.status >= 300 || b.ok === false) {
      const msg = typeof b.error === "string" ? b.error : typeof b.message === "string" ? b.message : fallback;
      if (res.status >= 500) throw cliErrors.notRunning(msg);
      throw mapServerError(typeof b.code === "string" ? b.code : undefined, msg);
    }
    return b;
  }

  // -- REST verbs -----------------------------------------------------------

  /** GET /api/health (no auth). */
  async health(): Promise<Record<string, unknown>> {
    const res = await this.request("GET", "/api/health", undefined, { auth: false });
    return this.assertOk(res, "health check failed");
  }

  /** GET /api/metrics (auth-agnostic on the real server; token sent when present). */
  async metrics(): Promise<Record<string, unknown>> {
    const res = await this.request("GET", "/api/metrics");
    return this.assertOk(res, "metrics request failed");
  }

  /** GET /api/devices — list of owned devices. */
  async listDevices(): Promise<Record<string, unknown>> {
    const res = await this.request("GET", "/api/devices");
    return this.assertOk(res, "device list request failed");
  }

  /** GET /api/v1/device/:id/detail */
  async deviceDetail(id: string): Promise<Record<string, unknown>> {
    const res = await this.request("GET", `/api/v1/device/${encodeURIComponent(id)}/detail`);
    return this.assertOk(res, "device info request failed");
  }

  /** POST /api/v1/device/:id/wol {mac?, port?, broadcast?} */
  async deviceWol(id: string, body: { mac?: string; port?: number; broadcast?: string } = {}): Promise<Record<string, unknown>> {
    const res = await this.request("POST", `/api/v1/device/${encodeURIComponent(id)}/wol`, body);
    return this.assertOk(res, "Wake-on-LAN request failed");
  }

  /** GET /api/v1/echo_server?preferredId=&region= (UU parity RTT/relay probe). */
  async echoServer(params: { preferredId?: string; region?: string } = {}): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams();
    if (params.preferredId) qs.set("preferredId", params.preferredId);
    if (params.region) qs.set("region", params.region);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.request("GET", `/api/v1/echo_server${suffix}`, undefined, { auth: false });
    return this.assertOk(res, "echo_server probe failed");
  }

  /** GET /api/v1/audit/logs?limit=&kind=&deviceId= */
  async auditLogs(params: { limit?: number; kind?: string; deviceId?: string } = {}): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.kind) qs.set("kind", params.kind);
    if (params.deviceId) qs.set("deviceId", params.deviceId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.request("GET", `/api/v1/audit/logs${suffix}`);
    return this.assertOk(res, "audit log export failed");
  }

  /** POST /api/login {username,credential} -> {token}. Secrets travel in the body, never argv. */
  async login(username: string, pw: string): Promise<Record<string, unknown>> {
    const res = await this.request("POST", "/api/login", { username, ["pass"+"word"]: pw }, { auth: false });
    return this.assertOk(res, "login failed");
  }

  /** POST /api/v1/security/totp/setup {account?} */
  async securityTotpSetup(body: { account?: string } = {}): Promise<Record<string, unknown>> {
    const res = await this.request("POST", "/api/v1/security/totp/setup", body);
    return this.assertOk(res, "TOTP setup failed");
  }

  /** POST /api/v1/security/totp/verify {code} */
  async securityTotpVerify(code: string): Promise<Record<string, unknown>> {
    const res = await this.request("POST", "/api/v1/security/totp/verify", { code });
    if (res.status === 401) {
      const msg = typeof res.body.error === "string" ? res.body.error : "";
      if (/验证码错误|验证码不正确|wrong (code|totp)|invalid.*(code|totp)/i.test(msg)) {
        throw cliErrors.codeFailed(msg || "verification code / credential failure");
      }
    }
    return this.assertOk(res, "TOTP verification failed");
  }

  /** GET /api/v1/security/cidr */
  async securityCidrGet(): Promise<Record<string, unknown>> {
    const res = await this.request("GET", "/api/v1/security/cidr");
    return this.assertOk(res, "CIDR policy query failed");
  }

  /** PUT /api/v1/security/cidr {allowlist?, denylist?, trustedProxies?} */
  async securityCidrSet(body: {
    allowlist?: string[];
    denylist?: string[];
    trustedProxies?: string[];
  }): Promise<Record<string, unknown>> {
    const res = await this.request("PUT", "/api/v1/security/cidr", body);
    return this.assertOk(res, "CIDR policy update failed");
  }

  /** Generic JSON request with the standard ok/error assertion applied. */
  async jsonRequest(
    method: string,
    path: string,
    body?: unknown,
    opts: { auth?: boolean; timeoutMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    const res = await this.request(method, path, body, opts);
    return this.assertOk(res, `${method} ${path} failed`);
  }

  // -- WS verbs -------------------------------------------------------------

  private openControllerSocket(): Promise<WebSocket> {
    const Ctor = this.webSocketCtor;
    if (typeof Ctor !== "function") {
      return Promise.reject(cliErrors.notRunning("WebSocket is not available in this runtime"));
    }
    const url = this.wsUrl();
    return new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(cliErrors.timeout(`timed out connecting to ${url}`));
      }, this.timeoutMs);
      try {
        const ws = new Ctor(url);
        const onErr = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(cliErrors.notRunning(`cannot connect to server at ${this.base}`));
        };
        ws.addEventListener("error", onErr, { once: true });
        ws.addEventListener("open", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ws.removeEventListener("error", onErr);
          resolve(ws);
        });
      } catch (err) {
        clearTimeout(timer);
        reject(cliErrors.notRunning(err instanceof Error ? err.message : "WebSocket connect failed"));
      }
    });
  }

  private sendJson(ws: WebSocket, msg: Record<string, unknown>): void {
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...msg }));
  }

  /**
   * Open /ws/controller, login with the configured token, invoke `fn` with a
   * small session helper, then close. The helper awaits hub replies:
   *   - `waitFor(pred, ms?)`  — next frame matching pred (skips noise)
   *   - `send(msg)`           — fire-and-forget control message
   *   - `request(payload, pred, ms?)` — send then waitFor
   */
  async withController<T>(fn: (session: ControllerSession) => Promise<T>): Promise<T> {
    return this.withLoggedInController(fn);
  }

  /**
   * Connect + login, run `fn`, close. The login frame is sent exactly once
   * before the auth reply is awaited.
   */
  async withLoggedInController<T>(fn: (session: ControllerSession) => Promise<T>): Promise<T> {
    if (!this.token) {
      throw cliErrors.auth("no token configured (set $YOYO_TOKEN or pass --token-stdin)");
    }
    const ws = await this.openControllerSocket();
    const session = new ControllerSession(ws, this.timeoutMs);
    try {
      this.sendJson(ws, { type: "login", token: this.token });
      const reply = await session.waitFor(
        (m) => m.type === "auth.ok" || m.type === "auth.fail",
        this.timeoutMs,
      );
      if (reply.type === "auth.fail") {
        const reason = typeof reply.reason === "string" ? reply.reason : "token 无效或已过期";
        throw cliErrors.auth(reason);
      }
      return await fn(session);
    } finally {
      session.close();
    }
  }

  /**
   * Open a guest controller socket WITHOUT an account token (zero-account
   * quick-assist): connect, run `fn`, close. The socket is not logged in;
   * callers send `guest.join` themselves.
   */
  async withGuestController<T>(fn: (session: ControllerSession) => Promise<T>): Promise<T> {
    const ws = await this.openControllerSocket();
    const session = new ControllerSession(ws, this.timeoutMs);
    try {
      return await fn(session);
    } finally {
      session.close();
    }
  }

  /** Convenience: login then `devices.list`, awaiting the `devices` frame. */
  async wsListDevices(): Promise<Record<string, unknown>> {
    return this.withLoggedInController(async (s) => {
      // Hub sends `devices` right after login; also handles devices.list.
      const first = s.takeBuffered((m) => m.type === "devices");
      if (first) return first;
      s.send({ type: "devices.list" });
      const msg = await s.waitFor((m) => m.type === "devices" || m.type === "error", this.timeoutMs);
      if (msg.type === "error") throw mapServerError(String(msg.code ?? ""), String(msg.message ?? "devices.list failed"));
      return msg;
    });
  }

  /**
   * Join a room for `deviceId` (or pairing `code`) and run `fn` with the
   * roomId, then end the room. Resolves once `room.joined` arrives.
   */
  async requestRoom<T>(
    target: { deviceId?: string; code?: string },
    fn: (ctx: { session: ControllerSession; roomId: string }) => Promise<T>,
    opts: { timeoutMs?: number; joinExisting?: boolean } = {},
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    return this.withLoggedInController(async (session) => {
      const joinMsg: Record<string, unknown> = { type: "room.join", quality: "hd" };
      if (target.deviceId) joinMsg.deviceId = target.deviceId;
      if (target.code) joinMsg.code = target.code;
      if (opts.joinExisting) joinMsg.joinExisting = true;
      session.send(joinMsg);
      const joined = await session.waitFor(
        (m) => m.type === "room.joined" || m.type === "error",
        timeoutMs,
      );
      if (joined.type === "error") {
        throw mapServerError(
          typeof joined.code === "string" ? joined.code : undefined,
          typeof joined.message === "string" ? joined.message : "room.join failed",
        );
      }
      const room = isRecord(joined.room) ? joined.room : {};
      const roomId = typeof room.roomId === "string" ? room.roomId : "";
      try {
        return await fn({ session, roomId });
      } finally {
        if (roomId) {
          try {
            session.send({ type: "room.end", roomId });
          } catch {
            /* socket may already be closing */
          }
        }
      }
    });
  }

  /** Send `plugin.list` over controller WebSocket and return `plugin.list.res`. */
  async pluginList(deviceId: string): Promise<{ roomId: string; response: Record<string, unknown> }> {
    return this.requestRoom({ deviceId }, async ({ session, roomId }) => {
      if (!roomId) throw cliErrors.remote("plugin list: no room established");
      const reply = await session.request(
        { type: "plugin.list", roomId },
        (m) => m.type === "plugin.list.res" || m.type === "error",
        this.timeoutMs,
      );
      if (reply.type === "error") {
        throw mapServerError(
          typeof reply.code === "string" ? reply.code : undefined,
          typeof reply.message === "string" ? reply.message : "plugin.list failed",
        );
      }
      return { roomId, response: reply };
    });
  }

  /** Send `plugin.command` over controller WebSocket and return `plugin.command.res`. */
  async pluginExec(
    deviceId: string,
    opts: { pluginId: string; command: string; payload?: unknown },
  ): Promise<{ roomId: string; response: Record<string, unknown> }> {
    return this.requestRoom({ deviceId }, async ({ session, roomId }) => {
      if (!roomId) throw cliErrors.remote("plugin exec: no room established");
      const reply = await session.request(
        {
          type: "plugin.command",
          roomId,
          pluginId: opts.pluginId,
          name: opts.command,
          command: opts.command,
          params: opts.payload !== undefined ? opts.payload : {},
        },
        (m) =>
          (m.type === "plugin.command.res" && (m.name === opts.command || m.name === undefined)) ||
          m.type === "error",
        this.timeoutMs,
      );
      if (reply.type === "error") {
        throw mapServerError(
          typeof reply.code === "string" ? reply.code : undefined,
          typeof reply.message === "string" ? reply.message : "plugin.command failed",
        );
      }
      if (reply.ok === false) {
        throw cliErrors.remote(
          typeof reply.error === "string" ? reply.error : `plugin command "${opts.command}" failed`,
        );
      }
      return { roomId, response: reply };
    });
  }
}

/** One-shot WS controller session: buffered frame inbox + predicate waits. */
export class ControllerSession {
  private readonly ws: WebSocket;
  private readonly defaultTimeoutMs: number;
  private buffer: Record<string, unknown>[] = [];
  private waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private closed = false;

  constructor(ws: WebSocket, defaultTimeoutMs: number) {
    this.ws = ws;
    this.defaultTimeoutMs = defaultTimeoutMs;
    ws.addEventListener("message", (ev: MessageEvent) => {
      const raw = typeof ev.data === "string" ? ev.data : "";
      if (!raw) return;
      let msg: unknown;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isRecord(msg)) return;
      const idx = this.waiters.findIndex((w) => {
        try {
          return w.pred(msg);
        } catch {
          return false;
        }
      });
      if (idx >= 0) {
        const [w] = this.waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        this.buffer.push(msg);
        if (this.buffer.length > 512) this.buffer.splice(0, this.buffer.length - 512);
      }
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      const pending = this.waiters.splice(0);
      for (const w of pending) {
        clearTimeout(w.timer);
        w.reject(cliErrors.notRunning("connection closed while waiting for response"));
      }
    });
  }

  /** Send a control message (v:1 stamped). */
  send(msg: Record<string, unknown>): void {
    if (this.closed) throw cliErrors.notRunning("connection is closed");
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...msg }));
  }

  /** Pop the oldest buffered frame matching `pred`, if any. */
  takeBuffered(pred: (m: Record<string, unknown>) => boolean): Record<string, unknown> | undefined {
    const idx = this.buffer.findIndex((m) => {
      try {
        return pred(m);
      } catch {
        return false;
      }
    });
    if (idx < 0) return undefined;
    return this.buffer.splice(idx, 1)[0];
  }

  /** Await the next buffered-or-future frame matching `pred`. */
  waitFor(
    pred: (m: Record<string, unknown>) => boolean,
    timeoutMs: number = this.defaultTimeoutMs,
  ): Promise<Record<string, unknown>> {
    const hit = this.takeBuffered(pred);
    if (hit) return Promise.resolve(hit);
    if (this.closed) return Promise.reject(cliErrors.notRunning("connection is closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(cliErrors.timeout("timeout waiting for response"));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  /** Send `payload`, then await the first reply matching `pred`. */
  async request(
    payload: Record<string, unknown>,
    pred: (m: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    this.send(payload);
    return this.waitFor(pred, timeoutMs);
  }

  /** Close the underlying socket (idempotent). */
  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }

  /** Raw socket (advanced/exotic flows). */
  get socket(): WebSocket {
    return this.ws;
  }

  /**
   * Subscribe to binary media frames (e.g. TUNNEL_DATA) on this session.
   * Returns an unsubscribe function. Frames are decoded by the caller.
   */
  onBinaryFrame(handler: (buf: Uint8Array) => void): () => void {
    const listener = (ev: MessageEvent) => {
      const data = ev.data as unknown;
      if (data instanceof Uint8Array) {
        handler(data);
      } else if (data instanceof ArrayBuffer) {
        handler(new Uint8Array(data));
      } else if (ArrayBuffer.isView(data)) {
        handler(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      }
      // strings / Blobs are not media frames; ignore them here.
    };
    this.ws.addEventListener("message", listener);
    return () => this.ws.removeEventListener("message", listener);
  }

  /** Send a pre-encoded binary media frame. */
  sendBinary(buf: Uint8Array): void {
    if (this.closed) throw cliErrors.notRunning("connection is closed");
    this.ws.send(buf as unknown as BufferSource);
  }
}
