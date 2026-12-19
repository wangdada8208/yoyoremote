#!/usr/bin/env node
/**
 * YoYoRemote — Runnable `yoyo-hostd` host supervisor daemon.
 *
 * Supervises both the `agent` process and the `healthd` watchdog via
 * `HostSupervisorEngine` (exponential restart backoff, sliding-window crash
 * circuit breaker, clean SIGINT/SIGTERM shutdown) and exposes a loopback HTTP
 * control/status plane on `127.0.0.1`:
 *   - `GET  /hostd/status`    — unauthenticated loopback JSON status for CLI queries
 *   - `POST /healthd/report`  — HMAC-SHA256 authenticated via `HealthdRpcAuth`
 *   - `POST /healthd/config`  — HMAC-SHA256 authenticated via `HealthdRpcAuth`
 *
 * All OS-touching collaborators (child factories, HTTP bind host/port, clock,
 * scheduler) are injectable so tests run deterministically without stray procs.
 */

import http from "node:http";
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HostSupervisorEngine,
  HealthdRpcAuth,
  normalizeHealthdMethod,
  type ChildFactory,
  type HostSupervisorOptions,
  type SupervisedChildHandle,
  type SupervisorCommandSpec,
  type SupervisorEvent,
  type SupervisorSnapshot,
} from "./v8-host-daemon.ts";
import {
  createGracefulShutdownCoordinator,
  defaultHealthdStateFile,
} from "./healthd.ts";

export const DEFAULT_HOSTD_HOST = "127.0.0.1";
export const DEFAULT_HOSTD_PORT = 19877;

export type HostdChildName = "agent" | "healthd";

export interface HostdConfigState {
  heartbeatTimeoutMs: number;
  recoveryEnabled: boolean;
}

export interface HostdReportRecord {
  receivedAtMs: number;
  payload: Record<string, unknown>;
}

export interface HostdStatus {
  ok: true;
  pid: number;
  host: string;
  port: number;
  baseUrl: string;
  startedAtMs: number;
  uptimeMs: number;
  children: {
    agent: SupervisorSnapshot;
    healthd: SupervisorSnapshot;
  };
  snapshots: SupervisorSnapshot[];
  lastReport: HostdReportRecord | null;
  config: HostdConfigState;
  eventsCount: number;
}

export interface StartHostdOptions {
  /** Loopback bind host (default `127.0.0.1`). */
  host?: string;
  /** Loopback HTTP port (default `0` = ephemeral; CLI entrypoint defaults to `19877`). */
  port?: number;
  /** Shared loopback HMAC secret; generated if omitted and no secretFile/env is set. */
  secret?: string | Uint8Array;
  /** Optional path to load or atomically persist (0600) the shared HMAC secret. */
  secretFile?: string;
  /** Optional healthd state file passed through to supervised children. */
  stateFile?: string;
  /** Allowed peer image paths passed to `HealthdRpcAuth`. */
  allowedPeerImagePaths?: string[];
  /** Custom child factory for the `agent` process (for deterministic testing). */
  agentFactory?: ChildFactory;
  /** Custom child factory for the `healthd` watchdog process (for deterministic testing). */
  healthdFactory?: ChildFactory;
  /** Optional generic spawn hook invoked when a dedicated factory is not supplied. */
  spawnChild?: (name: HostdChildName, spec: SupervisorCommandSpec) => SupervisedChildHandle;
  /** Optional custom command spec for `agent`. */
  agentCommand?: SupervisorCommandSpec;
  /** Optional custom command spec for `healthd`. */
  healthdCommand?: SupervisorCommandSpec;
  /** Extra CLI args forwarded to the default `agent` child process. */
  agentArgs?: string[];
  /** Extra CLI args forwarded to the default `healthd` child process. */
  healthdArgs?: string[];
  /** Options forwarded to `HostSupervisorEngine` (backoff, circuit breaker, clock/scheduler). */
  supervisor?: HostSupervisorOptions;
  /** Injectable clock for HTTP/auth timestamps (defaults to `supervisor.now` or `Date.now`). */
  now?: () => number;
  /** Automatically start `healthd` and `agent` children upon startup (default `true`). */
  autoStart?: boolean;
  /** Register process SIGINT/SIGTERM handlers (default `false`; `true` in CLI main). */
  registerSignals?: boolean;
  /** Initial heartbeat timeout configuration (default `5000`). */
  heartbeatTimeoutMs?: number;
  /** Initial recovery-enabled flag (default `true`). */
  recoveryEnabled?: boolean;
  /** Optional callback on supervisor state transitions. */
  onEvent?: (event: SupervisorEvent) => void;
}

export interface HostdInstance {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly secret: string;
  readonly supervisor: HostSupervisorEngine;
  readonly auth: HealthdRpcAuth;
  getStatus(): HostdStatus;
  forceRestart(name: HostdChildName): SupervisorSnapshot;
  stop(): Promise<void>;
}

function loadOrCreateSecret(opts: StartHostdOptions): string {
  if (opts.secret !== undefined) {
    const s =
      typeof opts.secret === "string"
        ? opts.secret.trim()
        : Buffer.from(opts.secret).toString("hex");
    if (s.length > 0) return s;
  }

  if (opts.secretFile) {
    if (existsSync(opts.secretFile)) {
      const existing = readFileSync(opts.secretFile, "utf8").trim();
      if (existing.length > 0) return existing;
    }
    const generated = crypto.randomBytes(32).toString("hex");
    const dir = dirname(opts.secretFile);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${opts.secretFile}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    writeFileSync(tmp, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* chmod may be a no-op on Windows */
    }
    renameSync(tmp, opts.secretFile);
    return generated;
  }

  const envSecret = process.env.YOYO_HEALTHD_SECRET?.trim();
  if (envSecret) return envSecret;

  return crypto.randomBytes(32).toString("hex");
}

function readHttpBody(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function buildDefaultSpecs(
  baseUrl: string,
  secret: string,
  stateFile: string,
  opts: StartHostdOptions,
): { agent: SupervisorCommandSpec; healthd: SupervisorCommandSpec } {
  const srcDir = dirname(fileURLToPath(import.meta.url));
  const sharedEnv: Record<string, string> = {
    YOYO_HOSTD_URL: baseUrl,
    YOYO_HEALTHD_SECRET: secret,
    YOYO_HEALTHD_STATE_FILE: stateFile,
  };

  const healthdSpec: SupervisorCommandSpec = opts.healthdCommand
    ? {
        ...opts.healthdCommand,
        env: { ...sharedEnv, ...opts.healthdCommand.env },
      }
    : {
        cmd: process.execPath,
        args: [join(srcDir, "healthd.ts"), "--state-file", stateFile, ...(opts.healthdArgs ?? [])],
        env: sharedEnv,
      };

  const agentSpec: SupervisorCommandSpec = opts.agentCommand
    ? {
        ...opts.agentCommand,
        env: { ...sharedEnv, ...opts.agentCommand.env },
      }
    : {
        cmd: process.execPath,
        args: [join(srcDir, "index.ts"), ...(opts.agentArgs ?? [])],
        env: sharedEnv,
      };

  return { agent: agentSpec, healthd: healthdSpec };
}

/**
 * Start the `yoyo-hostd` supervisor daemon.
 *
 * Binds the loopback HTTP server first so the effective port is known before
 * supervised children (`healthd` and `agent`) are spawned with `YOYO_HOSTD_URL`
 * and `YOYO_HEALTHD_SECRET`.
 */
export async function startHostd(opts: StartHostdOptions = {}): Promise<HostdInstance> {
  const host = opts.host ?? DEFAULT_HOSTD_HOST;
  let port = opts.port ?? 0;
  const secret = loadOrCreateSecret(opts);
  const stateFile = opts.stateFile ?? defaultHealthdStateFile();
  const nowFn = opts.now ?? opts.supervisor?.now ?? (() => Date.now());
  const startedAtMs = nowFn();

  const auth = new HealthdRpcAuth({
    secret,
    now: nowFn,
    allowedPeerImagePaths: opts.allowedPeerImagePaths,
  });

  const supOpts: HostSupervisorOptions = {
    plannedExitCodes: [0],
    ...opts.supervisor,
    now: nowFn,
    onEvent: (ev) => {
      opts.supervisor?.onEvent?.(ev);
      opts.onEvent?.(ev);
    },
  };
  const supervisor = new HostSupervisorEngine(supOpts);

  const config: HostdConfigState = {
    heartbeatTimeoutMs: Math.max(200, opts.heartbeatTimeoutMs ?? 5_000),
    recoveryEnabled: opts.recoveryEnabled ?? true,
  };
  let lastReport: HostdReportRecord | null = null;

  const getBaseUrl = (): string => `http://${host}:${port}`;

  const getStatus = (): HostdStatus => {
    const agent = supervisor.getSnapshot("agent");
    const healthd = supervisor.getSnapshot("healthd");
    return {
      ok: true,
      pid: process.pid,
      host,
      port,
      baseUrl: getBaseUrl(),
      startedAtMs,
      uptimeMs: Math.max(0, nowFn() - startedAtMs),
      children: { agent, healthd },
      snapshots: [healthd, agent],
      lastReport,
      config: { ...config },
      eventsCount: supervisor.getEvents().length,
    };
  };

  const handleHttpRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

    if (req.method === "GET" && urlPath === "/hostd/status") {
      sendJson(res, 200, getStatus() as unknown as Record<string, unknown>);
      return;
    }

    if (req.method !== "POST" || (urlPath !== "/healthd/report" && urlPath !== "/healthd/config")) {
      sendJson(res, 404, { ok: false, reason: "not_found" });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readHttpBody(req);
    } catch (err) {
      sendJson(res, 413, {
        ok: false,
        reason: err instanceof Error ? err.message : "bad_body",
      });
      return;
    }

    const method = normalizeHealthdMethod(urlPath);
    const timestamp = Number(req.headers["x-healthd-timestamp"] ?? NaN);
    const nonce = String(req.headers["x-healthd-nonce"] ?? "");
    const signature = String(req.headers["x-healthd-signature"] ?? "");
    const peerImagePath = req.headers["x-healthd-peer-image"]
      ? String(req.headers["x-healthd-peer-image"])
      : undefined;

    const verified = auth.verify({
      method: method ?? urlPath,
      body: rawBody,
      timestamp,
      nonce,
      signature,
      peerImagePath,
    });

    if (!verified.ok) {
      sendJson(res, 401, { ok: false, reason: verified.reason });
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const candidate = rawBody ? JSON.parse(rawBody) : {};
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
        sendJson(res, 400, { ok: false, reason: "invalid_json" });
        return;
      }
      parsed = candidate as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { ok: false, reason: "invalid_json" });
      return;
    }

    if (verified.method === "report") {
      const receivedAtMs = nowFn();
      lastReport = { receivedAtMs, payload: parsed };
      if (parsed.degraded === true) {
        const target: HostdChildName = parsed.child === "healthd" ? "healthd" : "agent";
        supervisor.markDegraded(
          target,
          typeof parsed.reason === "string" ? parsed.reason : "healthd_report_degraded",
        );
      } else if (parsed.degraded === false) {
        const target: HostdChildName = parsed.child === "healthd" ? "healthd" : "agent";
        supervisor.markRunning(target, "healthd_report_recovered");
      }
      sendJson(res, 200, {
        ok: true,
        method: "report",
        receivedAtMs,
        children: {
          agent: supervisor.getState("agent"),
          healthd: supervisor.getState("healthd"),
        },
      });
      return;
    }

    // verified.method === "config"
    if (typeof parsed.heartbeatTimeoutMs === "number" && Number.isFinite(parsed.heartbeatTimeoutMs) && parsed.heartbeatTimeoutMs >= 200) {
      config.heartbeatTimeoutMs = Math.floor(parsed.heartbeatTimeoutMs);
    }
    if (typeof parsed.recoveryEnabled === "boolean") {
      config.recoveryEnabled = parsed.recoveryEnabled;
    }
    let restarted: HostdChildName | null = null;
    if (parsed.forceRestart === "agent" || parsed.forceRestart === "healthd") {
      supervisor.forceRestart(parsed.forceRestart);
      restarted = parsed.forceRestart;
    }
    sendJson(res, 200, {
      ok: true,
      method: "config",
      config: { ...config },
      ...(restarted ? { restarted } : {}),
    });
  };

  let server: http.Server | null = http.createServer((req, res) => {
    void handleHttpRequest(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server!.once("error", rejectListen);
    server!.listen(port, host, () => {
      const addr = server!.address();
      if (addr && typeof addr === "object") {
        port = addr.port;
      }
      resolveListen();
    });
  });

  const specs = buildDefaultSpecs(getBaseUrl(), secret, stateFile, opts);

  const healthdFactory: ChildFactory =
    opts.healthdFactory ??
    (opts.spawnChild
      ? () => opts.spawnChild!("healthd", specs.healthd)
      : HostSupervisorEngine.commandFactory(specs.healthd));

  const agentFactory: ChildFactory =
    opts.agentFactory ??
    (opts.spawnChild
      ? () => opts.spawnChild!("agent", specs.agent)
      : HostSupervisorEngine.commandFactory(specs.agent));

  supervisor.registerChild("healthd", healthdFactory);
  supervisor.registerChild("agent", agentFactory);

  if (opts.autoStart !== false) {
    supervisor.start("healthd");
    supervisor.start("agent");
  }

  let stopPromise: Promise<void> | null = null;
  let onSigInt: (() => void) | null = null;
  let onSigTerm: (() => void) | null = null;

  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (onSigInt) {
        process.off("SIGINT", onSigInt);
        onSigInt = null;
      }
      if (onSigTerm) {
        process.off("SIGTERM", onSigTerm);
        onSigTerm = null;
      }
      supervisor.stopAll();
      if (server) {
        const srv = server;
        server = null;
        await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
      }
    })();
    return stopPromise;
  };

  if (opts.registerSignals) {
    const coordinator = createGracefulShutdownCoordinator({
      teardown: async () => {
        await stop();
      },
    });
    onSigInt = () => {
      void coordinator.handleSignal("SIGINT");
    };
    onSigTerm = () => {
      void coordinator.handleSignal("SIGTERM");
    };
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
  }

  return {
    get host() {
      return host;
    },
    get port() {
      return port;
    },
    get baseUrl() {
      return getBaseUrl();
    },
    secret,
    supervisor,
    auth,
    getStatus,
    forceRestart: (name: HostdChildName) => supervisor.forceRestart(name),
    stop,
  };
}

// ---------------------------------------------------------------------------
// Standalone CLI entry point (`node packages/agent/src/hostd.ts`)
// ---------------------------------------------------------------------------

function parseCliArg(argv: string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === flag && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === resolve(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(
      `yoyo-hostd — YoYoRemote host supervisor daemon\n\n` +
        `Usage: node packages/agent/src/hostd.ts [options]\n\n` +
        `Options:\n` +
        `  --host <addr>          Loopback bind address (default: 127.0.0.1)\n` +
        `  --port <port>          Loopback HTTP port (default: ${DEFAULT_HOSTD_PORT}, env: YOYO_HOSTD_PORT)\n` +
        `  --secret-file <path>   Load or generate (0600) shared HMAC secret\n` +
        `  --state-file <path>    Healthd recovery state file path\n` +
        `  --no-auto-start        Do not auto-spawn agent/healthd children on boot\n` +
        `  -h, --help             Show this help\n`,
    );
    process.exit(0);
  }

  const host = parseCliArg(argv, "--host") ?? process.env.YOYO_HOSTD_HOST ?? DEFAULT_HOSTD_HOST;
  const portRaw = parseCliArg(argv, "--port") ?? process.env.YOYO_HOSTD_PORT ?? String(DEFAULT_HOSTD_PORT);
  const port = Number(portRaw);
  const secretFile = parseCliArg(argv, "--secret-file") ?? process.env.YOYO_HOSTD_SECRET_FILE;
  const stateFile = parseCliArg(argv, "--state-file") ?? defaultHealthdStateFile();
  const autoStart = !argv.includes("--no-auto-start");

  const hostd = await startHostd({
    host,
    port: Number.isFinite(port) && port >= 0 ? Math.floor(port) : DEFAULT_HOSTD_PORT,
    secretFile,
    stateFile,
    autoStart,
    registerSignals: true,
    onEvent: (ev) => {
      console.log(
        `[yoyo-hostd] child=${ev.name} ${ev.from}->${ev.to} reason=${ev.reason}${ev.backoffMs !== undefined ? ` backoffMs=${ev.backoffMs}` : ""}`,
      );
    },
  });

  console.log(
    `[yoyo-hostd] listening on ${hostd.baseUrl} pid=${process.pid} agent=${hostd.supervisor.getState("agent")} healthd=${hostd.supervisor.getState("healthd")}`,
  );
}
