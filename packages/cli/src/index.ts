#!/usr/bin/env node
/**
 * YoYoRemote CLI (`yoyo-cli`) — zero-dependency command-line client.
 *
 * Surpasses UU Remote's `uuyc-cli.exe` in scriptability:
 *   - every non-interactive verb (incl. `version`) honours `--json` with the
 *     `{success, timestamp, data | error}` envelope (exactly one of data/error)
 *   - secrets never travel in argv: `--token-stdin`, `--code-stdin`,
 *     $YOYO_TOKEN / $YOYO_SERVER environment fallback
 *   - documented exit codes 0..8 (UU left them undocumented):
 *       0 success · 1 generic failure · 2 usage/parse error
 *       3 server not running / unreachable · 4 timeout
 *       5 not logged in / auth required · 6 verification-code/credential failure
 *       7 remote-terminal wire error · 8 session not found / name conflict
 *   - headless one-shots UU lacks: `term exec`, `file {ls,mkdir,rm}`,
 *     `tunnel {open,close,ls}`, `fleet {broadcast,job}`,
 *     `security {totp-setup,audit-export}`
 *
 * Programmatic use (tests / embedding):
 *   import { runCli } from "./index.ts";
 *   const code = await runCli(["device", "list", "--json"], { stdout, stderr, stdin, env });
 *
 * When executed directly (`node packages/cli/src/index.ts ...`) the process
 * exit code is set from the returned code.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import { dirname, join } from "node:path";
import * as readline from "node:readline";
import {
  CliClient,
  CliError,
  ControllerSession,
  EXIT,
  cliErrors,
  mapServerError,
  type ErrorStage,
} from "./client.ts";
import {
  PROTOCOL_VERSION,
  FrameType,
  tunnelIdHash,
  encodeMediaFrame,
  decodeMediaFrame,
  decodeTunnelFrame,
  TUNNEL_FLAG_FIN,
} from "@yoyoremote/protocol";

export { CliClient, CliError, ControllerSession, EXIT } from "./client.ts";
export type { CliClientOptions, CliErrorBody, ErrorStage, ExitCode } from "./client.ts";

/** CLI version (kept in sync with packages/cli/package.json). */
export const CLI_VERSION = "0.1.0";
/** Build identifier surfaced by `version`. */
export const CLI_BUILD_NUMBER = "0.1.0+cli.v8";

/** IO surface injected by hosts/tests; defaults to process stdio. */
export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Async line source for --token-stdin/--code-stdin and interactive prompts. */
  stdin?: AsyncIterable<string> | (() => AsyncIterable<string>);
  env?: Record<string, string | undefined>;
  client?: CliClient;
  now?: () => Date;
  isTTY?: boolean;
  /** Sleep hook for retries/polling in tests (ms). */
  sleep?: (ms: number) => Promise<void>;
}

interface Opts {
  json: boolean;
  server?: string;
  tokenStdin: boolean;
  codeStdin: boolean;
  device?: string;
  room?: string;
  path?: string;
  shell?: string;
  name?: string;
  session?: string;
  timeout?: number;
  retries?: number;
  code?: string;
  pin?: string;
  mac?: string;
  port?: number;
  broadcast?: string;
  localPort?: number;
  targetHost?: string;
  targetPort?: number;
  deviceIds: string[];
  jobType?: string;
  payload?: string;
  fleetId?: string;
  jobId?: string;
  limit?: number;
  output?: string;
  format?: string;
  window?: string;
  /** `doctor --bundle` was given (bundle output is printed unless a file is named). */
  bundle: boolean;
  /** Output file from `--bundle=<file>` (a following positional also works). */
  bundleOutput?: string;
  /** Trusted Ed25519 public key for `update verify`: PEM string or PEM file path. */
  pubkey?: string;
  /** Base64 Ed25519 signature for `update verify` (`--sig` / `--signature`). */
  sig?: string;
  /** Installed version baseline for `update verify` version-monotonicity checks. */
  currentVersion?: string;
  /** Preview actions without writing files or invoking OS service managers. */
  dryRun: boolean;
  /** Target OS platform for `service` commands (`linux` | `macos` | `windows`). */
  platform?: string;
  /** Loopback `yoyo-hostd` base URL for `service status` and `doctor`. */
  hostdUrl?: string;
  /** Opt-in server-backed TOTP enrollment (`security totp-setup --enroll`). */
  enroll: boolean;
  /** CIDR allowlist entries (`security cidr set --allow <csv>`). */
  allow?: string[];
  /** CIDR denylist entries (`security cidr set --deny <csv>`). */
  deny?: string[];
  /** Trusted proxy entries (`security cidr set --trusted-proxies <csv>`). */
  trustedProxies?: string[];
  /** Target plugin ID (`plugin exec --plugin <pluginId>`). */
  plugin?: string;
  /** Plugin command name (`plugin exec --command <cmd>`). */
  command?: string;
  /** Everything after `--` (term exec command line). */
  rest: string[];
  positional: string[];
}

const SHELLS = ["powershell", "cmd", "zsh", "bash"] as const;
type Shell = (typeof SHELLS)[number];

const INTERACTIVE_TERMINAL_VERBS = new Set(["term-new", "term-attach", "lterm-new", "lterm-attach"]);

type Handler = (ctx: CmdCtx) => Promise<CmdResult>;

interface CmdCtx {
  opts: Opts;
  io: Required<Pick<CliIo, "stdout" | "stderr">> & CliIo;
  env: Record<string, string | undefined>;
  client: CliClient;
  sub: string[];
  readStdinLine: () => Promise<string>;
  readStdinAll: () => Promise<string>;
}

interface CmdResult {
  data: Record<string, unknown>;
  human?: string;
  exitCode?: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nowIso(io: CliIo): string {
  const d = typeof io.now === "function" ? io.now() : new Date();
  // UU format: %Y-%m-%dT%H:%M:%SZ (UTC, second precision).
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sleepDefault(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function defaultStdinLines(): AsyncIterable<string> {
  // readline over process.stdin yields lines without the trailing newline.
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  return (async function* () {
    for await (const line of rl) yield line;
  })();
}

/** Read every line from the injected stdin source into an array (cached per invocation). */
async function collectStdinLines(io: CliIo): Promise<string[]> {
  const src = typeof io.stdin === "function" ? io.stdin() : io.stdin;
  const iterable: AsyncIterable<string> = src ?? defaultStdinLines();
  const lines: string[] = [];
  for await (const chunk of iterable) {
    const text = String(chunk);
    // Async generators may yield whole blobs; split into lines.
    for (const part of text.split(/\r?\n/)) lines.push(part);
  }
  return lines;
}

function emptyOpts(): Opts {
  return {
    json: false,
    tokenStdin: false,
    codeStdin: false,
    bundle: false,
    dryRun: false,
    enroll: false,
    deviceIds: [],
    rest: [],
    positional: [],
  };
}

const VALUE_FLAGS = new Set(["--server", "--device", "-d", "--room", "--path", "--shell", "--name", "--session", "--timeout", "--retries", "--code", "--pin", "--mac", "--port", "--broadcast", "--local-port", "--target-host", "--target-port", "--devices", "--job-type", "--job", "--payload", "--fleet", "--fleet-id", "--job-id", "--limit", "--output", "-o", "--format", "--window", "--pubkey", "--sig", "--signature", "--current-version", "--platform", "--hostd-url", "--allow", "--deny", "--trusted-proxies", "--plugin", "--command"]);

/**
 * Tiny zero-dependency argv parser. Supports `--flag value`, `--flag=value`,
 * combined short clusters (`-h`, `-v`), `--` terminator, and positionals.
 * Unknown `--flags` are usage errors (exit 2), matching CLI11 strictness.
 */
function parseArgs(argv: string[]): Opts {
  const opts = emptyOpts();
  let afterDashDash = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (afterDashDash) {
      // `--json` is a CLI global even when it trails the `--` command tail
      // (e.g. `term -d DEV exec -- echo hi --json`); everything else is data.
      if (arg === "--json") {
        opts.json = true;
        continue;
      }
      opts.rest.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDashDash = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      opts.positional.push("__help__");
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      opts.positional.push("__version__");
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--token-stdin") {
      opts.tokenStdin = true;
      continue;
    }
    if (arg === "--code-stdin") {
      opts.codeStdin = true;
      continue;
    }
    // `doctor --bundle [out.json]`: boolean flag; a following bare token is
    // the optional output file (handled as a positional by cmdDoctor).
    if (arg === "--bundle") {
      opts.bundle = true;
      continue;
    }
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (arg === "--enroll") {
      opts.enroll = true;
      continue;
    }
    // --flag=value form
    if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      const flag = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      applyValueFlag(opts, flag, value);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      // `--pubkey` may carry a PEM literal (`-----BEGIN ...`) and `--sig` a
      // base64 value, both of which can start with `-`; only treat a known
      // flag token as "missing value" for those two.
      const valueBearing = arg === "--pubkey" || arg === "--sig" || arg === "--signature";
      const nextIsKnownFlag =
        next === "--pubkey" || next === "--sig" || next === "--signature" || next === "--json" || next === "--bundle";
      if (next === undefined || (next.startsWith("-") && !valueBearing) || (valueBearing && nextIsKnownFlag)) {
        throw cliErrors.usage(`option ${arg} requires a value`);
      }
      i++;
      applyValueFlag(opts, arg, next);
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1 && arg !== "-") {
      // Unknown short/flag cluster (e.g. -x, --bogus).
      throw cliErrors.usage(`unknown option: ${arg}`);
    }
    opts.positional.push(arg);
  }
  return opts;
}

function applyValueFlag(opts: Opts, flag: string, value: string): void {
  switch (flag) {
    case "--server":
      opts.server = value;
      break;
    case "--device":
    case "-d":
      opts.device = value;
      break;
    case "--room":
      opts.room = value;
      break;
    case "--path":
      opts.path = value;
      break;
    case "--shell":
      opts.shell = value;
      break;
    case "--name":
      opts.name = value;
      break;
    case "--session":
      opts.session = value;
      break;
    case "--timeout": {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw cliErrors.usage(`invalid --timeout value: ${value}`);
      opts.timeout = Math.floor(n);
      break;
    }
    case "--retries": {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) throw cliErrors.usage(`invalid --retries value: ${value}`);
      opts.retries = Math.floor(n);
      break;
    }
    case "--code":
      opts.code = value;
      break;
    case "--pin":
      opts.pin = value;
      break;
    case "--mac":
      opts.mac = value;
      break;
    case "--port": {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw cliErrors.usage(`invalid --port value: ${value}`);
      opts.port = Math.floor(n);
      break;
    }
    case "--broadcast":
      opts.broadcast = value;
      break;
    case "--local-port": {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw cliErrors.usage(`invalid --local-port value: ${value}`);
      opts.localPort = Math.floor(n);
      break;
    }
    case "--target-host":
      opts.targetHost = value;
      break;
    case "--target-port": {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw cliErrors.usage(`invalid --target-port value: ${value}`);
      opts.targetPort = Math.floor(n);
      break;
    }
    case "--devices":
      opts.deviceIds = value.split(",").map((s) => s.trim()).filter(Boolean);
      break;
    case "--job-type":
    case "--job":
      opts.jobType = value;
      break;
    case "--payload":
      opts.payload = value;
      break;
    case "--fleet":
    case "--fleet-id":
      opts.fleetId = value;
      break;
    case "--job-id":
      opts.jobId = value;
      break;
    case "--limit": {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) throw cliErrors.usage(`invalid --limit value: ${value}`);
      opts.limit = Math.floor(n);
      break;
    }
    case "--output":
    case "-o":
      opts.output = value;
      break;
    case "--format":
      opts.format = value;
      break;
    case "--window":
      opts.window = value;
      break;
    case "--bundle":
      opts.bundle = true;
      if (value) opts.bundleOutput = value;
      break;
    case "--pubkey":
      opts.pubkey = value;
      break;
    case "--sig":
    case "--signature":
      opts.sig = value;
      break;
    case "--current-version":
      opts.currentVersion = value;
      break;
    case "--platform":
      opts.platform = value;
      break;
    case "--hostd-url":
      opts.hostdUrl = value;
      break;
    case "--allow":
      opts.allow = value.split(",").map((s) => s.trim()).filter(Boolean);
      break;
    case "--deny":
      opts.deny = value.split(",").map((s) => s.trim()).filter(Boolean);
      break;
    case "--trusted-proxies":
      opts.trustedProxies = value.split(",").map((s) => s.trim()).filter(Boolean);
      break;
    case "--plugin":
      opts.plugin = value;
      break;
    case "--command":
      opts.command = value;
      break;
    default:
      throw cliErrors.usage(`unknown option: ${flag}`);
  }
}

function validateShell(shell: string | undefined): Shell | undefined {
  if (shell === undefined) return undefined;
  if ((SHELLS as readonly string[]).includes(shell)) return shell as Shell;
  throw cliErrors.usage(`Error: shell must be powershell, cmd, zsh, or bash (got: ${shell})`);
}

function requirePositional(ctx: CmdCtx, index: number, usageHint: string): string {
  const v = ctx.sub[index];
  if (v === undefined || v === "") {
    throw cliErrors.usage(`missing required argument: ${usageHint}`);
  }
  return v;
}

function firstPositionalOr(ctx: CmdCtx, fallback: string | undefined): string | undefined {
  return ctx.sub[0] ?? fallback;
}

async function resolveCode(ctx: CmdCtx, opts: Opts): Promise<string | undefined> {
  if (opts.codeStdin && opts.code !== undefined) {
    throw cliErrors.usage("Error: CODE and --code-stdin are mutually exclusive");
  }
  if (opts.codeStdin) {
    const line = (await ctx.readStdinLine()).trim();
    if (!line) throw cliErrors.usage("Error: --code-stdin produced an empty code");
    return line;
  }
  return opts.code;
}

async function resolveToken(ctx: CmdCtx, opts: Opts): Promise<string | undefined> {
  if (opts.tokenStdin) {
    const line = (await ctx.readStdinLine()).trim();
    if (!line) throw cliErrors.auth("Error: --token-stdin produced an empty token");
    return line;
  }
  return undefined; // fall back to $YOYO_TOKEN via client
}

function buildClient(ctx: CmdCtx, opts: Opts, tokenOverride?: string): CliClient {
  if (ctx.io.client) return ctx.io.client;
  return new CliClient({
    server: opts.server ?? ctx.env.YOYO_SERVER,
    token: tokenOverride ?? ctx.env.YOYO_TOKEN,
    timeoutMs: opts.timeout ?? undefined,
    retries: opts.retries,
    env: ctx.env,
  });
}

function humanLines(obj: Record<string, unknown>): string {
  return Object.entries(obj)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

async function cmdVersion(ctx: CmdCtx): Promise<CmdResult> {
  // Local + server versions. `version --json` IS supported (surpasses UU,
  // which rejects it). Server probe is best-effort: appVersion stays null
  // when the server is unreachable instead of failing the whole verb.
  let appVersion: string | null = null;
  let buildNumber: string | null = CLI_BUILD_NUMBER;
  try {
    const health = await ctx.client.health();
    if (typeof health.version === "string") appVersion = health.version;
    if (typeof health.buildNumber === "string") buildNumber = health.buildNumber;
  } catch {
    /* local version still reported */
  }
  const data: Record<string, unknown> = {
    cliVersion: CLI_VERSION,
    appVersion,
    buildNumber,
    protocolVersion: PROTOCOL_VERSION,
  };
  return {
    data,
    human: `cliVersion: ${CLI_VERSION}\nappVersion: ${appVersion ?? "unknown"}\nbuildNumber: ${buildNumber}\nprotocolVersion: ${PROTOCOL_VERSION}`,
  };
}

async function cmdStatus(ctx: CmdCtx): Promise<CmdResult> {
  const health = await ctx.client.health();
  let metrics: Record<string, unknown> = {};
  try {
    metrics = await ctx.client.metrics();
  } catch {
    metrics = {};
  }
  const data: Record<string, unknown> = {
    osVersion: typeof health.osVersion === "string" ? health.osVersion : "unknown",
    isLoggedIn: Boolean(ctx.client.token),
    serviceStatus: health.ok === true ? "running" : "unknown",
    networkStatus: "ok",
    lastError: null,
    serverVersion: typeof health.version === "string" ? health.version : null,
    uptimeMs: typeof health.uptimeMs === "number" ? health.uptimeMs : null,
    persistent: typeof health.persistent === "boolean" ? health.persistent : null,
    onlineAgents: typeof metrics.onlineAgents === "number" ? metrics.onlineAgents : null,
    connectedControllers:
      typeof metrics.connectedControllers === "number" ? metrics.connectedControllers : null,
    activeRooms: typeof metrics.activeRooms === "number" ? metrics.activeRooms : null,
  };
  return {
    data,
    human: `osVersion: ${data.osVersion}\nisLoggedIn: ${data.isLoggedIn}\nserviceStatus: ${data.serviceStatus}\nnetworkStatus: ${data.networkStatus}\nlastError: ${data.lastError ?? "none"}`,
  };
}

async function cmdEcho(ctx: CmdCtx): Promise<CmdResult> {
  const message = ctx.sub.join(" ");
  if (!message.trim()) throw cliErrors.usage("echo requires a message argument");
  // REST echo_server probe (UU /api/v1/echo_server parity); falls back to health.
  let echo: Record<string, unknown>;
  try {
    echo = await ctx.client.echoServer({});
  } catch {
    echo = await ctx.client.health();
  }
  const data: Record<string, unknown> = {
    message,
    connection: "established",
    serverTimeMs: typeof echo.serverTimeMs === "number" ? echo.serverTimeMs : null,
    selected: isRecord(echo.selected) ? echo.selected : null,
  };
  return { data, human: `echo: ${message}` };
}

// -- device -----------------------------------------------------------------

async function cmdDeviceList(ctx: CmdCtx): Promise<CmdResult> {
  const body = await ctx.client.listDevices();
  const devices = Array.isArray(body.devices) ? body.devices : [];
  const rows = devices.filter(isRecord).map((d) => ({
    id: String(d.id ?? ""),
    name: String(d.name ?? ""),
    os: String(d.os ?? "unknown"),
    online: Boolean(d.online),
    lastSeen: typeof d.lastSeen === "number" ? d.lastSeen : null,
  }));
  const human =
    rows.length === 0
      ? "No devices"
      : rows.map((d) => `${d.name}\t${d.id}\t${d.online ? "online" : "offline"}`).join("\n");
  return { data: { devices: rows }, human };
}

async function cmdDeviceInfo(ctx: CmdCtx): Promise<CmdResult> {
  const id = requirePositional(ctx, 0, "device info <device_id>");
  const body = await ctx.client.deviceDetail(id);
  const d = isRecord(body.device) ? body.device : body;
  const data: Record<string, unknown> = {
    deviceId: typeof d.id === "string" ? d.id : id,
    deviceName: typeof d.name === "string" ? d.name : "unknown",
    platform: typeof d.os === "string" ? d.os : "unknown",
    os: typeof d.os === "string" ? d.os : "unknown",
    online: typeof d.online === "boolean" ? d.online : null,
    isOnline: typeof d.online === "boolean" ? d.online : null,
    lastSeen: typeof d.lastSeen === "number" ? d.lastSeen : "unknown",
    mac: typeof d.mac === "string" ? d.mac : null,
    pairingCode: typeof d.pairingCode === "string" ? d.pairingCode : null,
    notes: typeof d.notes === "string" ? d.notes : null,
    tags: Array.isArray(d.tags) ? d.tags : [],
  };
  return {
    data,
    human: `Name: ${data.deviceName}\nDevice ID: ${data.deviceId}\nPlatform: ${data.platform}\nLast seen: ${data.lastSeen}`,
  };
}

async function cmdDeviceWol(ctx: CmdCtx): Promise<CmdResult> {
  const id = requirePositional(ctx, 0, "device wol <device_id>");
  const body = await ctx.client.deviceWol(id, {
    mac: ctx.opts.mac,
    port: ctx.opts.port,
    broadcast: ctx.opts.broadcast,
  });
  const data: Record<string, unknown> = {
    deviceId: id,
    mac: typeof body.mac === "string" ? body.mac : (ctx.opts.mac ?? null),
    port: typeof body.port === "number" ? body.port : (ctx.opts.port ?? 9),
    host: typeof body.host === "string" ? body.host : (ctx.opts.broadcast ?? "255.255.255.255"),
    sent: true,
  };
  return { data, human: `Wake-on-LAN sent to ${data.mac} (${id})` };
}

async function cmdDeviceConnect(ctx: CmdCtx): Promise<CmdResult> {
  const id = requirePositional(ctx, 0, "device connect <device_id>");
  const code = await resolveCode(ctx, ctx.opts);
  // Join (or create) a room on the target device. A pairing/verification
  // code rides along as `code` when supplied (human `device connect` in UU
  // reprompts; yoyo-cli never prompts for secrets in argv or on a TTY here).
  const joined = await ctx.client.requestRoom({ deviceId: id, code }, async ({ roomId }) => {
    return { roomId };
  });
  const data: Record<string, unknown> = {
    operation: "device.connect",
    deviceId: id,
    roomId: joined.roomId,
    connected: true,
  };
  return { data, human: `Operation: device.connect\nConnect submitted: ${id}` };
}

async function cmdDeviceDisconnect(ctx: CmdCtx): Promise<CmdResult> {
  const id = ctx.sub[0];
  // Disconnect = end any room we hold for the device. With no id we report
  // the CLI-side connection ledger (one-shot rooms are already closed).
  const data: Record<string, unknown> = {
    operation: "device.disconnect",
    deviceId: id ?? null,
    disconnected: 0,
    changed: false,
  };
  if (id) {
    // Best-effort: resolve device (404 -> exit 8), then report no live record.
    await ctx.client.deviceDetail(id);
    data.disconnected = 0;
  }
  return {
    data,
    human: id
      ? `Disconnected: ${id} (0 devices)`
      : "No device connection records (no changes needed)",
  };
}

async function cmdDeviceStatus(ctx: CmdCtx): Promise<CmdResult> {
  const body = await ctx.client.listDevices();
  const devices = Array.isArray(body.devices) ? body.devices.filter(isRecord) : [];
  const connections = devices
    .filter((d) => d.online === true)
    .map((d) => ({ deviceId: String(d.id ?? ""), deviceName: String(d.name ?? ""), connectionState: "online" }));
  const data: Record<string, unknown> = {
    connections,
    hasActiveConnections: connections.length > 0,
    connectionState: connections.length > 0 ? "connected" : "idle",
  };
  return {
    data,
    human: connections.length > 0 ? humanLines(data) : "No active device connections",
  };
}

// -- assist -----------------------------------------------------------------

async function cmdAssistId(ctx: CmdCtx): Promise<CmdResult> {
  // Assisted device id == pairing device on the first owned device.
  const body = await ctx.client.listDevices();
  const devices = Array.isArray(body.devices) ? body.devices.filter(isRecord) : [];
  const dev = devices[0];
  if (!dev) throw cliErrors.notFound("no devices registered; nothing to assist");
  const data: Record<string, unknown> = {
    assistId: typeof dev.id === "string" ? dev.id : null,
    deviceId: typeof dev.id === "string" ? dev.id : null,
    deviceName: typeof dev.name === "string" ? dev.name : null,
    pinMode: "temporary",
  };
  return { data, human: `Assist ID: ${data.assistId}` };
}

async function cmdAssistResetCode(ctx: CmdCtx): Promise<CmdResult> {
  // Rotation goes through the guest-invite lifecycle on the first device.
  const body = await ctx.client.listDevices();
  const devices = Array.isArray(body.devices) ? body.devices.filter(isRecord) : [];
  const dev = devices[0];
  if (!dev || typeof dev.id !== "string") throw cliErrors.notFound("no devices registered; nothing to assist");
  const inv = await ctx.client.jsonRequest("POST", "/api/v1/guest/create", {
    deviceId: dev.id,
    confirmRequired: false,
  });
  const data: Record<string, unknown> = {
    deviceId: dev.id,
    code: typeof inv.code === "string" ? inv.code : null,
    token: typeof inv.token === "string" ? inv.token : null,
    expiresAt: typeof inv.expiresAt === "number" ? inv.expiresAt : null,
    confirmRequired: Boolean(inv.confirmRequired),
  };
  return { data, human: `Temporary code: ${data.code}` };
}

async function cmdAssistSetCode(ctx: CmdCtx): Promise<CmdResult> {
  const hasPositional = ctx.sub[0] !== undefined && ctx.sub[0] !== "";
  const hasCodeFlag = ctx.opts.code !== undefined;
  if (ctx.opts.codeStdin && (hasPositional || hasCodeFlag)) {
    throw cliErrors.usage("Error: CODE and --code-stdin are mutually exclusive");
  }
  let code: string | undefined;
  if (ctx.opts.codeStdin) {
    code = (await ctx.readStdinLine()).trim();
    if (!code) throw cliErrors.usage("Error: --code-stdin produced an empty code");
  } else if (hasPositional) {
    code = ctx.sub[0];
  } else if (hasCodeFlag) {
    code = ctx.opts.code;
  }
  if (!code) {
    throw cliErrors.usage("Error: assist set-code requires CODE or --code-stdin");
  }
  // The custom code is stored as the unlock PIN of the first owned device
  // (the server hashes it; plaintext never persists server-side).
  const body = await ctx.client.listDevices();
  const devices = Array.isArray(body.devices) ? body.devices.filter(isRecord) : [];
  const dev = devices[0];
  if (!dev || typeof dev.id !== "string") throw cliErrors.notFound("no devices registered; nothing to assist");
  await ctx.client.jsonRequest("POST", `/api/devices/${encodeURIComponent(dev.id)}/unlock-pin`, { pin: code });
  const data: Record<string, unknown> = { deviceId: dev.id, message: "Custom code set", pinMode: "custom" };
  return { data, human: "Custom code set" };
}

async function cmdAssistStatus(ctx: CmdCtx): Promise<CmdResult> {
  const id = ctx.sub[0];
  if (id) {
    const body = await ctx.client.deviceDetail(id);
    const d = isRecord(body.device) ? body.device : body;
    const data: Record<string, unknown> = {
      assistId: id,
      deviceId: id,
      enabled: true,
      online: typeof d.online === "boolean" ? d.online : null,
      pinMode: "temporary",
    };
    return { data, human: humanLines(data) };
  }
  const body = await ctx.client.listDevices();
  const devices = Array.isArray(body.devices) ? body.devices.filter(isRecord) : [];
  const data: Record<string, unknown> = {
    enabled: devices.length > 0,
    assistId: devices[0] && typeof devices[0].id === "string" ? devices[0].id : null,
    deviceCount: devices.length,
  };
  return { data, human: humanLines(data) };
}

async function cmdAssistJoin(ctx: CmdCtx): Promise<CmdResult> {
  const codeArg = ctx.sub[0];
  const codeStdinCode = ctx.opts.codeStdin ? (await ctx.readStdinLine()).trim() : undefined;
  const code = codeStdinCode ?? ctx.opts.code ?? codeArg;
  if (!code) throw cliErrors.usage("assist join requires a device code (positional, --code, or --code-stdin)");
  const pin = ctx.opts.pin;
  const guestId = `cli-guest-${randomBytes(4).toString("hex")}`;
  const guestName = ctx.env.YOYO_USER ?? "yoyo-cli guest";
  // Zero-account: guest.join needs no login token on the hub.
  const created = (await ctx.client.withGuestController(async (session) => {
    session.send({ type: "guest.join", code, token: code, pin, name: guestName, guestId });
    const reply = await session.waitFor(
      (m) => m.type === "room.joined" || m.type === "error",
      ctx.client.timeoutMs,
    );
    if (reply.type === "error") {
      throw mapServerError(
        typeof reply.code === "string" ? reply.code : undefined,
        typeof reply.message === "string" ? reply.message : "assist join failed",
      );
    }
    const room = isRecord(reply.room) ? reply.room : {};
    // End the room politely before closing.
    if (typeof room.roomId === "string") {
      try {
        session.send({ type: "room.end", roomId: room.roomId });
      } catch {
        /* ignore */
      }
    }
    return reply;
  })) as Record<string, unknown>;
  const room = isRecord(created.room) ? created.room : {};
  const data: Record<string, unknown> = {
    assistId: code,
    code,
    roomId: typeof room.roomId === "string" ? room.roomId : null,
    deviceId: typeof room.deviceId === "string" ? room.deviceId : null,
    deviceName: typeof room.deviceName === "string" ? room.deviceName : null,
    guestId,
    joined: true,
  };
  return { data, human: `Joined assist session for ${data.deviceName ?? code}` };
}

// -- file -------------------------------------------------------------------

function resolveRoomTarget(ctx: CmdCtx): { deviceId?: string; code?: string } {
  const deviceId = ctx.opts.device ?? ctx.sub[0];
  return { deviceId, code: ctx.opts.code };
}

async function cmdFileLs(ctx: CmdCtx): Promise<CmdResult> {
  const path = ctx.opts.path ?? (ctx.sub[1] ?? ctx.sub[0]) ?? ".";
  const transferId = `cli-ls-${randomBytes(4).toString("hex")}`;
  const res = await ctx.client.requestRoom(resolveRoomTarget(ctx), async ({ session, roomId }) => {
    if (!roomId) throw cliErrors.remote("file ls: no room established");
    const reply = await session.request(
      { type: "file.list.req", roomId, path, transferId },
      (m) => (m.type === "file.list.res" && m.transferId === transferId) || (m.type === "file.error" && m.transferId === transferId),
      ctx.client.timeoutMs,
    );
    if (reply.type === "file.error") {
      throw cliErrors.remote(
        typeof reply.message === "string" ? reply.message : "file list failed",
        typeof reply.code === "string" ? reply.code : undefined,
      );
    }
    return reply;
  });
  const entries = Array.isArray(res.entries) ? res.entries.filter(isRecord) : [];
  const rows = entries.map((e) => ({
    name: String(e.name ?? ""),
    path: typeof e.path === "string" ? e.path : path,
    isDir: Boolean(e.isDir),
    size: typeof e.size === "number" ? e.size : 0,
    mtime: typeof e.mtime === "number" ? e.mtime : null,
  }));
  const human =
    rows.length === 0
      ? `No entries in ${path}`
      : rows.map((e) => `${e.isDir ? "d" : "-"} ${e.size}\t${e.name}`).join("\n");
  return { data: { path, entries: rows }, human };
}

async function cmdFileMkdir(ctx: CmdCtx): Promise<CmdResult> {
  const path = ctx.opts.path ?? (ctx.sub[1] ?? ctx.sub[0]);
  if (!path) throw cliErrors.usage("file mkdir requires a path");
  const res = await ctx.client.requestRoom(resolveRoomTarget(ctx), async ({ session, roomId }) => {
    if (!roomId) throw cliErrors.remote("file mkdir: no room established");
    const reply = await session.request(
      { type: "fs.mkdir", roomId, path },
      (m) => (m.type === "fs.op.res" && m.op === "mkdir") || m.type === "error",
      ctx.client.timeoutMs,
    );
    return reply;
  });
  if (res.type === "error") {
    throw mapServerError(typeof res.code === "string" ? res.code : undefined, String(res.message ?? "mkdir failed"));
  }
  const data: Record<string, unknown> = { operation: "fs.mkdir", path, ok: res.ok !== false };
  return { data, human: `Created directory: ${path}` };
}

async function cmdFileRm(ctx: CmdCtx): Promise<CmdResult> {
  const path = ctx.opts.path ?? (ctx.sub[1] ?? ctx.sub[0]);
  if (!path) throw cliErrors.usage("file rm requires a path");
  const res = await ctx.client.requestRoom(resolveRoomTarget(ctx), async ({ session, roomId }) => {
    if (!roomId) throw cliErrors.remote("file rm: no room established");
    const reply = await session.request(
      { type: "fs.remove", roomId, path, recursive: true },
      (m) => (m.type === "fs.op.res" && m.op === "remove") || m.type === "error",
      ctx.client.timeoutMs,
    );
    return reply;
  });
  if (res.type === "error") {
    throw mapServerError(typeof res.code === "string" ? res.code : undefined, String(res.message ?? "rm failed"));
  }
  const data: Record<string, unknown> = { operation: "fs.remove", path, ok: res.ok !== false };
  return { data, human: `Removed: ${path}` };
}

// -- term (remote) ----------------------------------------------------------

interface TermSessionView {
  name: string;
  id: string;
  state: string;
  createdAt: number | null;
  attachable: boolean;
  shell: string | null;
}

function toTermView(s: Record<string, unknown>): TermSessionView {
  const state =
    s.alive === false ? "exited" : s.detached === true ? "detached" : "running";
  return {
    name: typeof s.name === "string" ? s.name : String(s.ptyId ?? ""),
    id: String(s.ptyId ?? s.id ?? ""),
    state,
    createdAt: typeof s.createdAt === "number" ? s.createdAt : null,
    attachable: s.alive !== false,
    shell: typeof s.shell === "string" ? s.shell : null,
  };
}

function requireTermDevice(ctx: CmdCtx): string {
  const device = ctx.opts.device ?? ctx.sub[0];
  if (!device) throw cliErrors.usage("Error: term requires -d/--device");
  return device;
}

async function listTermSessions(ctx: CmdCtx, device: string): Promise<TermSessionView[]> {
  return ctx.client.requestRoom({ deviceId: device }, async ({ session, roomId }) => {
    if (!roomId) throw cliErrors.remote("term: no room established");
    const reply = await session.request(
      { type: "pty.list", roomId },
      (m) => m.type === "pty.sessions" || m.type === "error",
      ctx.client.timeoutMs,
    );
    if (reply.type === "error") {
      throw mapServerError(typeof reply.code === "string" ? reply.code : undefined, String(reply.message ?? "pty.list failed"));
    }
    const sessions = Array.isArray(reply.sessions) ? reply.sessions.filter(isRecord) : [];
    return sessions.map(toTermView);
  });
}

async function cmdTermLs(ctx: CmdCtx): Promise<CmdResult> {
  const device = requireTermDevice(ctx);
  const sessions = await listTermSessions(ctx, device);
  const human =
    sessions.length === 0
      ? "No terminal sessions"
      : sessions
          .map((s) => `${s.name} (${s.state})${s.createdAt ? ` (created ${new Date(s.createdAt).toISOString()})` : ""}`)
          .join("\n");
  return { data: { deviceId: device, sessions }, human };
}

async function cmdTermNew(ctx: CmdCtx): Promise<CmdResult> {
  const device = requireTermDevice(ctx);
  const name = ctx.opts.name ?? ctx.sub[0];
  const shell = validateShell(ctx.opts.shell);
  const res = await ctx.client.requestRoom({ deviceId: device }, async ({ session, roomId }) => {
    if (!roomId) throw cliErrors.remote("term new: no room established");
    const reply = await session.request(
      {
        type: "pty.open",
        roomId,
        name,
        shell,
        cols: 80,
        rows: 24,
      },
      (m) => m.type === "pty.opened" || m.type === "error",
      ctx.client.timeoutMs,
    );
    if (reply.type === "error") {
      throw mapServerError(typeof reply.code === "string" ? reply.code : undefined, String(reply.message ?? "pty.open failed"));
    }
    return reply;
  });
  const data: Record<string, unknown> = {
    operation: "term.new",
    deviceId: device,
    session: typeof res.name === "string" ? res.name : (name ?? null),
    ptyId: typeof res.ptyId === "string" ? res.ptyId : null,
    shell: shell ?? null,
    changed: true,
  };
  return { data, human: `Created terminal session: ${data.session ?? data.ptyId}` };
}

async function cmdTermKill(ctx: CmdCtx): Promise<CmdResult> {
  const device = requireTermDevice(ctx);
  const name = ctx.opts.name ?? ctx.sub[0] ?? ctx.opts.session;
  if (!name) throw cliErrors.usage("Error: session name is required");
  const res = await ctx.client.requestRoom({ deviceId: device }, async ({ session, roomId }) => {
    if (!roomId) throw cliErrors.remote("term kill: no room established");
    // Resolve name -> ptyId first (UU term.kill semantics).
    const listReply = await session.request(
      { type: "pty.list", roomId },
      (m) => m.type === "pty.sessions" || m.type === "error",
      ctx.client.timeoutMs,
    );
    const sessions = Array.isArray(listReply.sessions) ? listReply.sessions.filter(isRecord) : [];
    const match = sessions.find((s) => s.name === name || s.ptyId === name);
    if (!match) {
      throw cliErrors.notFound(`terminal session not found: ${name}`);
    }
    const ptyId = String(match.ptyId ?? "");
    session.send({ type: "pty.close", roomId, ptyId });
    return { ptyId };
  });
  const data: Record<string, unknown> = {
    operation: "term.kill",
    deviceId: device,
    session: name,
    ptyId: res.ptyId,
    changed: true,
  };
  return { data, human: `Session terminated: ${name}` };
}

async function cmdTermExec(ctx: CmdCtx): Promise<CmdResult> {
  const device = ctx.opts.device ?? ctx.sub[0];
  if (!device) throw cliErrors.usage("Error: term exec requires -d/--device <DEV>");
  const commandParts = ctx.opts.rest.length > 0 ? ctx.opts.rest : (ctx.opts.device ? ctx.sub.slice(0) : ctx.sub.slice(1));
  if (commandParts.length === 0) {
    throw cliErrors.usage("term exec requires a command after --");
  }
  const command = commandParts.join(" ");
  const sessionName = ctx.opts.session ?? ctx.opts.name;
  const shell = validateShell(ctx.opts.shell);
  const marker = `__YOYO_EXIT_${randomBytes(4).toString("hex")}__`;
  const text = await ctx.client.requestRoom({ deviceId: device }, async ({ session, roomId }) => {
    if (!roomId) throw cliErrors.remote("term exec: no room established");
    // Open (or reuse) a session, run the command, wait for the exit marker.
    let ptyId: string | null = null;
    const opened = await session.request(
      { type: "pty.open", roomId, name: sessionName, shell, cols: 120, rows: 30 },
      (m) => m.type === "pty.opened" || m.type === "error",
      ctx.client.timeoutMs,
    );
    if (opened.type === "error") {
      throw mapServerError(typeof opened.code === "string" ? opened.code : undefined, String(opened.message ?? "pty.open failed"));
    }
    ptyId = typeof opened.ptyId === "string" ? opened.ptyId : null;
    if (!ptyId) throw cliErrors.remote("term exec: session opened without a ptyId");
    const collected: string[] = [];
    let buffer = "";
    const resultPromise = new Promise<{ stdout: string; exitCode: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(cliErrors.timeout("term exec timed out waiting for command output"));
      }, ctx.client.timeoutMs);
      const onMsg = (ev: MessageEvent) => {
        const raw = typeof ev.data === "string" ? ev.data : "";
        if (!raw) return;
        let msg: unknown;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!isRecord(msg) || msg.type !== "pty.data" || msg.ptyId !== ptyId) return;
        const decoded = Buffer.from(String(msg.data ?? ""), "base64").toString("utf8");
        buffer += decoded;
        collected.push(decoded);
        const m = buffer.match(new RegExp(`${marker}:(\\d+)`));
        if (m) {
          cleanup();
          // Strip the marker line itself from the visible output.
          const out = buffer.replace(new RegExp(`.*${marker}:\\d+.*(\r?\n)?`), "");
          resolve({ stdout: out, exitCode: Number(m[1]) });
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        session.socket.removeEventListener("message", onMsg);
      };
      session.socket.addEventListener("message", onMsg as EventListener);
    });
    const script = `${command}\n__ec=$?; echo "${marker}:$__ec"\n`;
    session.send({
      type: "pty.data",
      roomId,
      ptyId,
      data: Buffer.from(script, "utf8").toString("base64"),
    });
    const result = await resultPromise;
    session.send({ type: "pty.close", roomId, ptyId });
    return result;
  });
  const data: Record<string, unknown> = {
    exit_code: text.exitCode,
    exitCode: text.exitCode,
    stdout: text.stdout,
    stderr: "",
    command,
    deviceId: device,
  };
  return {
    data,
    human: text.stdout,
    exitCode: text.exitCode === 0 ? 0 : EXIT.GENERIC,
  };
}

// -- tunnel -----------------------------------------------------------------

const tunnelLedger = new Map<string, { tunnelId: string; roomId: string; deviceId: string; targetHost: string; targetPort: number; localPort?: number; openedAt: number }>();

async function cmdTunnelOpen(ctx: CmdCtx): Promise<CmdResult> {
  const device = ctx.opts.device ?? ctx.sub[0];
  if (!device) throw cliErrors.usage("tunnel open requires -d/--device <DEV>");
  const targetHost = ctx.opts.targetHost ?? ctx.sub[1] ?? "127.0.0.1";
  const targetPort = ctx.opts.targetPort ?? (ctx.sub[2] ? Number(ctx.sub[2]) : undefined) ?? 80;
  if (!Number.isFinite(targetPort) || targetPort <= 0 || targetPort > 65535) {
    throw cliErrors.usage(`invalid --target-port value: ${targetPort}`);
  }
  const tunnelId = `cli-tunnel-${randomBytes(4).toString("hex")}`;
  const localPort = ctx.opts.localPort;
  // Bound the open: if the agent never answers, surface exit 4 (timeout)
  // rather than leaking an indefinitely-half-open tunnel.
  const res = await ctx.client.requestRoom({ deviceId: device }, async ({ session, roomId }) => {
    if (!roomId) throw cliErrors.remote("tunnel open: no room established");
    const off = session.onBinaryFrame(() => {
      /* TUNNEL_DATA frames are consumed by the listener below during a real session */
    });
    try {
      session.send({ type: "tunnel.open", roomId, tunnelId, targetHost, targetPort });
      const reply = await session.waitFor(
        (m) => m.type === "tunnel.opened" || m.type === "tunnel.error" || m.type === "error",
        ctx.client.timeoutMs,
      );
      if (reply.type === "tunnel.error") {
        throw cliErrors.remote(
          typeof reply.message === "string" ? reply.message : "tunnel open failed",
          typeof reply.code === "string" ? reply.code : undefined,
        );
      }
      if (reply.type === "error") {
        throw mapServerError(typeof reply.code === "string" ? reply.code : undefined, String(reply.message ?? "tunnel open failed"));
      }
      // Bridge local TCP <-> TUNNEL_DATA frames while the room lives.
      if (localPort !== undefined) {
        await bridgeLocalPort(ctx, session, roomId, tunnelId, localPort);
      }
      return { opened: reply };
    } finally {
      off();
    }
  });
  tunnelLedger.set(tunnelId, {
    tunnelId,
    roomId: "",
    deviceId: device,
    targetHost,
    targetPort,
    localPort,
    openedAt: Date.now(),
  });
  const data: Record<string, unknown> = {
    operation: "tunnel.open",
    tunnelId,
    deviceId: device,
    targetHost,
    targetPort,
    localPort: localPort ?? null,
    opened: res.opened.type === "tunnel.opened",
  };
  return { data, human: `Tunnel opened: ${targetHost}:${targetPort} (${tunnelId})` };
}

async function bridgeLocalPort(
  ctx: CmdCtx,
  session: ControllerSession,
  roomId: string,
  tunnelId: string,
  localPort: number,
): Promise<void> {
  const net = await import("node:net");
  const hash = tunnelIdHash(tunnelId);
  let seq = 0;
  const server = net.createServer((sock) => {
    const off = session.onBinaryFrame((buf) => {
      const frame = decodeMediaFrame(buf);
      if (!frame || frame.type !== FrameType.TUNNEL_DATA) return;
      const dec = decodeTunnelFrame(frame);
      if (!dec || dec.tunnelIdHash !== hash) return;
      if (dec.chunk.data.length > 0) sock.write(Buffer.from(dec.chunk.data));
      if (dec.chunk.flags & TUNNEL_FLAG_FIN) sock.end();
    });
    sock.on("data", (chunk: Buffer) => {
      const payload = encodeMediaFrame({
        type: FrameType.TUNNEL_DATA,
        payload: Buffer.concat([
          (() => {
            const b = Buffer.alloc(5);
            b.writeUInt32BE(seq++, 0);
            b.writeUInt8(0, 4);
            return b;
          })(),
          chunk,
        ]),
        seq: seq,
        timestampMs: Date.now() % 0x100000000,
        roomId,
        width: hash,
        height: 0,
        keyframe: false,
        lowLatency: true,
      });
      session.sendBinary(payload);
    });
    sock.on("close", () => off());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(localPort, "127.0.0.1", () => resolve());
  });
  ctx.io.stderr(`[yoyo-cli] tunnel ${tunnelId} listening on 127.0.0.1:${localPort}\n`);
  // Keep listening until process exit / room close; the caller closes the
  // room. Detach so a one-shot CLI invocation does not hang forever on the
  // listener alone — real long-lived use keeps node alive via the socket.
}

async function cmdTunnelClose(ctx: CmdCtx): Promise<CmdResult> {
  const tunnelId = ctx.opts.name ?? ctx.sub[0];
  if (!tunnelId) throw cliErrors.usage("tunnel close requires a tunnel id");
  const device = ctx.opts.device ?? ctx.sub[1];
  if (device) {
    await ctx.client.requestRoom({ deviceId: device }, async ({ session, roomId }) => {
      session.send({ type: "tunnel.close", roomId, tunnelId });
      return null;
    });
  }
  const existed = tunnelLedger.delete(tunnelId);
  const data: Record<string, unknown> = { operation: "tunnel.close", tunnelId, closed: true, changed: existed || Boolean(device) };
  return { data, human: `Tunnel closed: ${tunnelId}` };
}

async function cmdTunnelLs(ctx: CmdCtx): Promise<CmdResult> {
  const tunnels = [...tunnelLedger.values()];
  const data: Record<string, unknown> = { tunnels };
  return {
    data,
    human: tunnels.length === 0 ? "No tunnels" : tunnels.map((t) => `${t.tunnelId}\t${t.targetHost}:${t.targetPort}`).join("\n"),
  };
}

// -- fleet ------------------------------------------------------------------

async function cmdFleetBroadcast(ctx: CmdCtx): Promise<CmdResult> {
  const deviceIds = ctx.opts.deviceIds.length > 0 ? ctx.opts.deviceIds : ctx.sub.slice(0);
  if (deviceIds.length === 0) throw cliErrors.usage("fleet broadcast requires at least one --devices entry");
  const inputText = ctx.opts.payload ?? ctx.opts.rest.join(" ") ?? ctx.sub[ctx.sub.length - 1];
  const fleetId = ctx.opts.fleetId ?? `fleet-${randomBytes(3).toString("hex")}`;
  const results: Array<Record<string, unknown>> = [];
  for (const deviceId of deviceIds) {
    try {
      const r = await ctx.client.requestRoom({ deviceId }, async ({ session, roomId }) => {
        session.send({
          v: 1,
          type: "fleet.broadcast.input",
          roomId,
          fleetId,
          deviceIds: [deviceId],
          input: { kind: "text", data: inputText },
        });
        return { roomId };
      });
      results.push({ deviceId, roomId: r.roomId, ok: true });
    } catch (err) {
      results.push({
        deviceId,
        ok: false,
        error: err instanceof CliError ? err.message : String(err),
      });
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  const data: Record<string, unknown> = {
    operation: "fleet.broadcast.input",
    fleetId,
    deviceIds,
    input: inputText,
    results,
    sent: okCount,
  };
  return {
    data,
    human: `Broadcast sent to ${okCount}/${deviceIds.length} devices`,
    exitCode: okCount === deviceIds.length ? 0 : EXIT.GENERIC,
  };
}

async function cmdFleetJob(ctx: CmdCtx): Promise<CmdResult> {
  const deviceId = ctx.opts.device ?? ctx.sub[0];
  if (!deviceId) throw cliErrors.usage("fleet job requires -d/--device <DEV>");
  const jobType = ctx.opts.jobType ?? (ctx.opts.device ? ctx.sub[0] : ctx.sub[1]) ?? "shell";
  let payload: Record<string, unknown> = {};
  if (ctx.opts.payload) {
    try {
      payload = JSON.parse(ctx.opts.payload) as Record<string, unknown>;
    } catch {
      payload = { command: ctx.opts.payload };
    }
  } else if (ctx.opts.rest.length > 0) {
    payload = { command: ctx.opts.rest.join(" ") };
  }
  const jobId = ctx.opts.jobId ?? `job-${randomBytes(4).toString("hex")}`;
  const fleetId = ctx.opts.fleetId ?? "default";
  const res = await ctx.client.requestRoom({ deviceId }, async ({ session, roomId }) => {
    session.send({
      v: 1,
      type: "fleet.job.dispatch",
      roomId,
      fleetId,
      jobId,
      deviceId,
      jobType,
      payload,
    });
    const reply = await session.waitFor(
      (m) => m.type === "fleet.job.status" || m.type === "error",
      ctx.client.timeoutMs,
    );
    return reply;
  });
  if (res.type === "error") {
    throw mapServerError(typeof res.code === "string" ? res.code : undefined, String(res.message ?? "fleet job failed"));
  }
  const data: Record<string, unknown> = {
    operation: "fleet.job.dispatch",
    fleetId,
    jobId,
    deviceId,
    jobType,
    status: typeof res.status === "string" ? res.status : "dispatched",
    progressPct: typeof res.progressPct === "number" ? res.progressPct : null,
    message: typeof res.message === "string" ? res.message : null,
  };
  return { data, human: `Job ${jobId} (${jobType}) -> ${data.status}` };
}

// -- doctor / update (v12) --------------------------------------------------

/** `--pubkey` accepts a PEM string literal or a path to a PEM file. */
function resolvePubKeyInput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("-----BEGIN")) {
    // Shell-passed PEMs sometimes arrive with literal `\n` escapes.
    return trimmed.includes("\\n") && !trimmed.includes("\n") ? trimmed.replace(/\\n/g, "\n") : trimmed;
  }
  try {
    if (existsSync(trimmed)) return readFileSync(trimmed, "utf8");
  } catch {
    /* fall through to using the value as-is */
  }
  return trimmed;
}

/** `--sig` accepts a base64 string, or a `.sig`/`.b64`/`.txt` file holding one. */
function resolveSignatureInput(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.endsWith(".sig") || trimmed.endsWith(".b64") || trimmed.endsWith(".txt")) &&
    existsSync(trimmed)
  ) {
    try {
      return readFileSync(trimmed, "utf8").trim();
    } catch {
      /* fall through to using the value as-is */
    }
  }
  return trimmed;
}

function scrubDeepWith(value: unknown, scrub: (input: string) => string): unknown {
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map((item) => scrubDeepWith(item, scrub));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[scrub(k)] = scrubDeepWith(v, scrub);
    }
    return out;
  }
  return value;
}

async function probeDoctorHostd(
  rawUrl: string,
  timeoutMs: number,
  sanitizeUrl: (u: string) => string,
  scrub: (s: string) => string,
): Promise<Record<string, unknown>> {
  const baseUrl = rawUrl.replace(/\/+$/, "");
  const safeUrl = sanitizeUrl(baseUrl);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(100, timeoutMs));
  timer.unref?.();
  try {
    const res = await fetch(`${baseUrl}/hostd/status`, {
      method: "GET",
      signal: ctrl.signal,
    });
    const text = await res.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      const json = JSON.parse(text) as unknown;
      if (isRecord(json)) parsed = json;
    } catch {
      parsed = null;
    }
    const running = res.ok && parsed?.ok === true;
    return scrubDeepWith(
      {
        url: safeUrl,
        reachable: res.ok,
        running,
        status: parsed,
        error: running ? null : `HTTP ${res.status}`,
      },
      scrub,
    ) as Record<string, unknown>;
  } catch (err) {
    return scrubDeepWith(
      {
        url: safeUrl,
        reachable: false,
        running: false,
        status: null,
        error: err instanceof Error ? err.message : String(err),
      },
      scrub,
    ) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

async function cmdDoctor(ctx: CmdCtx): Promise<CmdResult> {
  // `doctor --bundle [out.json]` — sanitized diagnostic bundle via the
  // agent's DoctorBundleExporter (every string field secret-scrubbed),
  // enriched with optional loopback hostd health check and OS permission
  // preflight summary. Dynamic imports keep heavy graphs out of other verbs.
  const mod = await import("../../agent/src/v12-updater-doctor.ts");
  const exporter = new mod.DoctorBundleExporter({ env: ctx.env });
  const baseBundle = exporter.collect() as unknown as Record<string, unknown>;

  const hostdUrl = ctx.opts.hostdUrl ?? ctx.env.YOYO_HOSTD_URL ?? "http://127.0.0.1:19877";
  const hostdTimeoutMs = Math.min(ctx.opts.timeout ?? 1500, 3000);
  const hostd = await probeDoctorHostd(hostdUrl, hostdTimeoutMs, mod.sanitizeServerUrl, mod.scrubSecrets);

  let permissions: Record<string, unknown>;
  try {
    const permMod = await import("../../desktop/src/tcc-permissions.ts");
    const detailed = permMod.inspectOsPermissionsDetailed({
      platform: ctx.opts.platform,
      env: ctx.env,
    });
    permissions = scrubDeepWith(
      {
        platform: detailed.platform,
        sessionKind: detailed.sessionKind,
        captureReady: detailed.captureReady,
        inputReady: detailed.inputReady,
        audioReady: detailed.audioReady,
        report: detailed.report,
        checks: detailed.checks,
      },
      mod.scrubSecrets,
    ) as Record<string, unknown>;
  } catch (err) {
    permissions = scrubDeepWith(
      {
        platform: ctx.opts.platform ?? process.platform,
        sessionKind: "unknown",
        captureReady: false,
        inputReady: false,
        audioReady: false,
        report: null,
        checks: [],
        error: err instanceof Error ? err.message : String(err),
      },
      mod.scrubSecrets,
    ) as Record<string, unknown>;
  }

  const bundle: Record<string, unknown> = {
    ...baseBundle,
    hostd,
    permissions,
  };
  const bundleJson = JSON.stringify(bundle, null, 2);
  let output: string | undefined = ctx.opts.bundleOutput ?? ctx.opts.output;
  if (!output) {
    // `--bundle [out.json]` / bare `doctor [out.json]`: the file, when
    // named, arrives as the first positional (after an optional `bundle`).
    const first = ctx.sub[0];
    if (first === "bundle") output = ctx.sub[1];
    else if (first) output = first;
  }
  if (output) {
    try {
      writeFileSync(output, bundleJson.endsWith("\n") ? bundleJson : bundleJson + "\n", "utf8");
    } catch (err) {
      throw cliErrors.usage(
        `doctor --bundle: cannot write bundle to ${output} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  const data: Record<string, unknown> = {
    ...bundle,
    bundle,
    operation: "doctor.bundle",
    output: output ?? null,
    written: Boolean(output),
  };
  return {
    data,
    // Without --json the bundle JSON itself is the human output, so the
    // command composes directly with `jq` / file redirection.
    human: output ? `Doctor bundle written to ${output}` : bundleJson,
  };
}

async function cmdUpdateVerify(ctx: CmdCtx): Promise<CmdResult> {
  // `update verify <manifest.json> --pubkey <pem> --sig <base64>`
  const manifestPath = requirePositional(ctx, 0, "update verify <manifest.json> --pubkey <pem> --sig <base64>");
  if (!ctx.opts.pubkey) {
    throw cliErrors.usage("update verify requires --pubkey <pem> (PEM string or path to a .pem file)");
  }
  if (!ctx.opts.sig) {
    throw cliErrors.usage("update verify requires --sig <base64> (base64 Ed25519 signature)");
  }
  let manifestText: string;
  try {
    manifestText = readFileSync(manifestPath, "utf8");
  } catch (err) {
    throw cliErrors.usage(
      `update verify: cannot read manifest ${manifestPath} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed = JSON.parse(manifestText) as unknown;
    if (!isRecord(parsed)) throw new Error("manifest must be a JSON object");
    manifest = parsed;
  } catch (err) {
    throw cliErrors.usage(
      `update verify: invalid manifest JSON in ${manifestPath} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const publicKey = resolvePubKeyInput(ctx.opts.pubkey);
  const signatureBase64 = resolveSignatureInput(ctx.opts.sig);
  type UpdateManifest = import("../../agent/src/v12-updater-doctor.ts").UpdateManifest;
  const mod = await import("../../agent/src/v12-updater-doctor.ts");
  type ArtifactLike = { path?: unknown };
  const artifacts: ArtifactLike[] = Array.isArray(manifest.artifacts)
    ? (manifest.artifacts.filter(isRecord) as ArtifactLike[])
    : [];
  // Best effort: artifact bytes sitting next to the manifest (or at the
  // manifest-relative path from the cwd) get hash-checked by the updater.
  const manifestDir = dirname(manifestPath);
  const files: Record<string, Uint8Array> = {};
  for (const artifact of artifacts) {
    if (typeof artifact.path !== "string") continue;
    for (const candidate of [join(manifestDir, artifact.path), artifact.path]) {
      try {
        if (existsSync(candidate)) {
          files[artifact.path] = readFileSync(candidate);
          break;
        }
      } catch {
        /* try the next candidate */
      }
    }
  }
  // Verify-only baseline: the CLI does not know the installed version, so
  // `--current-version` wins when given, else the manifest's own floor.
  const currentVersion =
    ctx.opts.currentVersion ?? (typeof manifest.fromVersion === "string" ? manifest.fromVersion : "0.0.0");
  const updater = new mod.SignedDeltaUpdater({ publicKey, installDir: manifestDir, currentVersion });
  const verificationFailed = (message: string): CliError =>
    new CliError(`update verify: ${message}`, {
      code: "signature_verification_failed",
      stage: "execute",
      exitCode: EXIT.GENERIC,
    });
  let artifactsVerified = false;
  try {
    updater.verifyPackage({ manifest: manifest as unknown as UpdateManifest, signatureBase64, files });
    artifactsVerified = true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const missingArtifactBytes =
      /missing artifact bytes/.test(message) || /artifacts must be a non-empty array/.test(message);
    if (!missingArtifactBytes) throw verificationFailed(message);
    // Verify-only invocation (no artifact bytes supplied): still check
    // the real Ed25519 signature over the canonical manifest bytes with
    // the same trusted key the updater would use.
    let signatureValid = false;
    try {
      signatureValid = cryptoVerify(
        null,
        mod.canonicalManifestBytes(manifest as unknown as UpdateManifest),
        publicKey,
        Buffer.from(signatureBase64, "base64"),
      );
    } catch (verifyErr) {
      throw verificationFailed(
        `Ed25519 verification errored (${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)})`,
      );
    }
    if (!signatureValid) {
      throw verificationFailed("Ed25519 signature verification FAILED — manifest rejected");
    }
  }
  const data: Record<string, unknown> = {
    operation: "update.verify",
    ok: true,
    valid: true,
    verified: true,
    signatureValid: true,
    algorithm: "Ed25519",
    version: typeof manifest.version === "string" ? manifest.version : null,
    fromVersion: typeof manifest.fromVersion === "string" ? manifest.fromVersion : null,
    currentVersion,
    artifactCount: artifacts.length,
    artifactsVerified,
    manifest: manifestPath,
    stage: "verified",
  };
  const artifactNote = artifactsVerified
    ? " (artifact SHA-256 + sizes verified)"
    : " (signature only; no artifact bytes supplied)";
  return {
    data,
    human: `Signature verified: Ed25519 OK for version ${String(data.version)} (${artifacts.length} artifacts)${artifactNote}`,
  };
}

// -- security ---------------------------------------------------------------

/** RFC 4226 HOTP / RFC 6238 TOTP (SHA-1, 6 digits, 30s step) — zero deps. */
export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = createHash("sha1");
  // HMAC-SHA1 without node:crypto createHmac dependency gymnastics: use it directly.
  const mac = hmacSha1(secret, msg);
  const offset = mac[mac.length - 1] & 0x0f;
  const code =
    (((mac[offset] & 0x7f) << 24) | ((mac[offset + 1] & 0xff) << 16) | ((mac[offset + 2] & 0xff) << 8) | (mac[offset + 3] & 0xff)) %
    10 ** digits;
  return String(code).padStart(digits, "0");
}

function hmacSha1(key: Buffer, msg: Buffer): Buffer {
  // Local HMAC-SHA1 (avoids importing createHmac just for tests' sake; still node:crypto).
  return hmacSha1Impl(key, msg);
}

import { createHmac } from "node:crypto";
function hmacSha1Impl(key: Buffer, msg: Buffer): Buffer {
  return createHmac("sha1", key).update(msg).digest();
}

/** Current TOTP code for a base32 secret (30s step). Exposed for tests/embedding. */
export function totpCode(base32Secret: string, atMs = Date.now()): string {
  const key = base32Decode(base32Secret);
  return hotp(key, Math.floor(atMs / 30_000));
}

/** Verify a TOTP code (±1 step window). Exposed for tests/embedding. */
export function verifyTotp(base32Secret: string, code: string, atMs = Date.now()): boolean {
  const normalized = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(normalized)) return false;
  const step = Math.floor(atMs / 30_000);
  for (const delta of [-1, 0, 1]) {
    if (hotp(base32Decode(base32Secret), step + delta) === normalized) return true;
  }
  return false;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw cliErrors.usage(`invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

async function cmdSecurityTotpSetup(ctx: CmdCtx): Promise<CmdResult> {
  if (ctx.opts.enroll) {
    const res = await ctx.client.securityTotpSetup(ctx.opts.name ? { account: ctx.opts.name } : {});
    const secret = typeof res.secret === "string" ? res.secret : "";
    const otpauthUri = typeof res.otpauthUri === "string" ? res.otpauthUri : "";
    const recoveryCodes = Array.isArray(res.recoveryCodes)
      ? res.recoveryCodes.filter((c): c is string => typeof c === "string")
      : [];
    const digits = typeof res.digits === "number" ? res.digits : 6;
    const period = typeof res.period === "number" ? res.period : 30;
    const algorithm = typeof res.algorithm === "string" ? res.algorithm : "SHA1";
    const account = ctx.opts.name ?? ctx.env.YOYO_USER ?? "yoyo-cli";
    const data: Record<string, unknown> = {
      operation: "security.totp.setup",
      enrolled: true,
      account,
      issuer: "YoYoRemote",
      secret,
      otpauthUri,
      recoveryCodes,
      digits,
      period,
      periodSec: period,
      algorithm,
    };
    const human = [
      `TOTP enrolled on server`,
      `TOTP secret: ${secret}`,
      `otpauth: ${otpauthUri}`,
      `recoveryCodes (${recoveryCodes.length}): ${recoveryCodes.join(", ")}`,
    ].join("\n");
    return { data, human };
  }

  const account = ctx.opts.name ?? ctx.env.YOYO_USER ?? "yoyo-cli";
  const issuer = "YoYoRemote";
  const secretBytes = randomBytes(20);
  const secret = base32Encode(secretBytes);
  const otpauth = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&digits=6&period=30`;
  const data: Record<string, unknown> = {
    account,
    issuer,
    secret,
    otpauthUri: otpauth,
    digits: 6,
    periodSec: 30,
    algorithm: "SHA1",
  };
  return {
    data,
    human: `TOTP secret: ${secret}\n otpauth: ${otpauth}`,
  };
}

async function cmdSecurityTotpVerify(ctx: CmdCtx): Promise<CmdResult> {
  const resolved = await resolveCode(ctx, ctx.opts);
  const code = resolved ?? ctx.sub[0];
  if (!code || !code.trim()) {
    throw cliErrors.usage("security totp-verify requires --code <6-digit> (or --code-stdin)");
  }
  const res = await ctx.client.securityTotpVerify(code.trim());
  const data: Record<string, unknown> = {
    operation: "security.totp.verify",
    ok: res.ok !== false,
    verified: res.verified === true,
  };
  return { data, human: "TOTP verified" };
}

async function cmdSecurityCidrGet(ctx: CmdCtx): Promise<CmdResult> {
  const res = await ctx.client.securityCidrGet();
  const allowlist = Array.isArray(res.allowlist) ? res.allowlist.filter((x): x is string => typeof x === "string") : [];
  const denylist = Array.isArray(res.denylist) ? res.denylist.filter((x): x is string => typeof x === "string") : [];
  const trustedProxies = Array.isArray(res.trustedProxies)
    ? res.trustedProxies.filter((x): x is string => typeof x === "string")
    : [];
  const data: Record<string, unknown> = {
    operation: "security.cidr.get",
    allowlist,
    denylist,
    trustedProxies,
  };
  const human = [
    `allowlist: ${allowlist.length ? allowlist.join(", ") : "(empty)"}`,
    `denylist: ${denylist.length ? denylist.join(", ") : "(empty)"}`,
    `trustedProxies: ${trustedProxies.length ? trustedProxies.join(", ") : "(empty)"}`,
  ].join("\n");
  return { data, human };
}

async function cmdSecurityCidrSet(ctx: CmdCtx): Promise<CmdResult> {
  const body: { allowlist?: string[]; denylist?: string[]; trustedProxies?: string[] } = {};
  if (ctx.opts.allow !== undefined) body.allowlist = ctx.opts.allow;
  if (ctx.opts.deny !== undefined) body.denylist = ctx.opts.deny;
  if (ctx.opts.trustedProxies !== undefined) body.trustedProxies = ctx.opts.trustedProxies;
  if (
    body.allowlist === undefined &&
    body.denylist === undefined &&
    body.trustedProxies === undefined
  ) {
    throw cliErrors.usage("security cidr set requires at least one of --allow, --deny, or --trusted-proxies");
  }
  const res = await ctx.client.securityCidrSet(body);
  const allowlist = Array.isArray(res.allowlist) ? res.allowlist.filter((x): x is string => typeof x === "string") : [];
  const denylist = Array.isArray(res.denylist) ? res.denylist.filter((x): x is string => typeof x === "string") : [];
  const trustedProxies = Array.isArray(res.trustedProxies)
    ? res.trustedProxies.filter((x): x is string => typeof x === "string")
    : [];
  const data: Record<string, unknown> = {
    operation: "security.cidr.set",
    allowlist,
    denylist,
    trustedProxies,
  };
  const human = [
    `CIDR policy updated`,
    `allowlist: ${allowlist.length ? allowlist.join(", ") : "(empty)"}`,
    `denylist: ${denylist.length ? denylist.join(", ") : "(empty)"}`,
    `trustedProxies: ${trustedProxies.length ? trustedProxies.join(", ") : "(empty)"}`,
  ].join("\n");
  return { data, human };
}

// -- plugin -----------------------------------------------------------------

async function cmdPluginList(ctx: CmdCtx): Promise<CmdResult> {
  const deviceId = ctx.opts.device ?? ctx.sub[0];
  if (!deviceId) throw cliErrors.usage("plugin list requires --device <id>");
  const { roomId, response } = await ctx.client.pluginList(deviceId);
  const rawPlugins = Array.isArray(response.plugins) ? response.plugins.filter(isRecord) : [];
  const plugins = rawPlugins.map((p) => ({
    id: String(p.id ?? ""),
    name: String(p.name ?? ""),
    version: String(p.version ?? ""),
    state: String(p.state ?? "unknown"),
    permissions: Array.isArray(p.permissions) ? p.permissions.filter((x): x is string => typeof x === "string") : [],
  }));
  const data: Record<string, unknown> = {
    operation: "plugin.list",
    deviceId,
    roomId,
    plugins,
  };
  const human =
    plugins.length === 0
      ? "No plugins loaded"
      : plugins.map((p) => `${p.id}\t${p.name}\t${p.version}\t${p.state}`).join("\n");
  return { data, human };
}

async function cmdPluginExec(ctx: CmdCtx): Promise<CmdResult> {
  const deviceId = ctx.opts.device;
  if (!deviceId) throw cliErrors.usage("plugin exec requires --device <id>");
  const pluginId = ctx.opts.plugin;
  if (!pluginId) throw cliErrors.usage("plugin exec requires --plugin <pluginId>");
  const command = ctx.opts.command;
  if (!command) throw cliErrors.usage("plugin exec requires --command <cmd>");
  let payload: unknown = {};
  if (ctx.opts.payload !== undefined) {
    try {
      payload = JSON.parse(ctx.opts.payload);
    } catch (err) {
      throw cliErrors.usage(
        `plugin exec: invalid --payload JSON (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  const { roomId, response } = await ctx.client.pluginExec(deviceId, { pluginId, command, payload });
  const data: Record<string, unknown> = {
    operation: "plugin.command",
    deviceId,
    roomId,
    pluginId: typeof response.pluginId === "string" ? response.pluginId : pluginId,
    requestedPluginId: pluginId,
    command,
    name: typeof response.name === "string" ? response.name : command,
    ok: response.ok !== false,
    results: typeof response.results === "number" ? response.results : null,
    value: response.value !== undefined ? response.value : null,
  };
  const human =
    data.value !== null
      ? `${String(data.pluginId)}:${command} -> ${typeof data.value === "object" ? JSON.stringify(data.value) : String(data.value)}`
      : `${String(data.pluginId)}:${command} -> ok`;
  return { data, human };
}

async function cmdSecurityAuditExport(ctx: CmdCtx): Promise<CmdResult> {
  const limit = ctx.opts.limit ?? 100;
  const body = await ctx.client.auditLogs({ limit, kind: ctx.opts.format, deviceId: ctx.opts.device });
  const items = Array.isArray(body.items) ? body.items : [];
  const format = (ctx.opts.format === "csv" ? "csv" : "json") as "json" | "csv";
  // Re-fetch with kind filter only when format is a real kind filter.
  let exportedItems = items;
  let text: string;
  if (format === "csv") {
    const rows = items.filter(isRecord);
    const header = "ts,kind,actor,deviceId,detail";
    const lines = rows.map((e) =>
      [
        typeof e.ts === "number" ? new Date(e.ts).toISOString() : "",
        String(e.kind ?? ""),
        String(e.actor ?? ""),
        String(e.deviceId ?? ""),
        String(e.detail ?? "").replace(/"/g, '""'),
      ]
        .map((v) => (v.includes(",") || v.includes('"') ? `"${v}"` : v))
        .join(","),
    );
    text = [header, ...lines].join("\n") + "\n";
    exportedItems = items;
  } else {
    text = JSON.stringify(items, null, 2) + "\n";
  }
  if (ctx.opts.output) {
    writeFileSync(ctx.opts.output, text, "utf8");
  }
  const data: Record<string, unknown> = {
    format,
    count: exportedItems.length,
    output: ctx.opts.output ?? null,
    items: format === "json" ? exportedItems : undefined,
  };
  if (format === "csv") {
    return { data: { format, count: exportedItems.length, output: ctx.opts.output ?? null, csv: text }, human: text };
  }
  return {
    data,
    human: ctx.opts.output ? `Wrote ${exportedItems.length} audit entries to ${ctx.opts.output}` : JSON.stringify(items, null, 2),
  };
}

// -- service ----------------------------------------------------------------

async function loadServiceInstaller() {
  return import("../../agent/src/service-installer.ts");
}

function parseServicePlatformOrUsage(
  normalizeFn: (p?: string) => "linux" | "macos" | "windows",
  platform?: string,
): "linux" | "macos" | "windows" {
  try {
    return normalizeFn(platform);
  } catch (err) {
    throw cliErrors.usage(err instanceof Error ? err.message : String(err));
  }
}

async function cmdServicePrint(ctx: CmdCtx): Promise<CmdResult> {
  const mod = await loadServiceInstaller();
  const platform = parseServicePlatformOrUsage(mod.normalizeServicePlatform, ctx.opts.platform);
  const manifest = mod.generateServiceManifest({ platform, hostdPort: ctx.opts.port });
  if (ctx.opts.output) {
    writeFileSync(ctx.opts.output, manifest.content, "utf8");
  }
  const data: Record<string, unknown> = {
    operation: "service.print",
    platform: manifest.platform,
    serviceName: manifest.serviceName,
    fileName: manifest.fileName,
    defaultPath: manifest.defaultPath,
    output: ctx.opts.output ?? null,
    content: manifest.content,
    installCommands: manifest.installCommands.map((c) => c.display),
    uninstallCommands: manifest.uninstallCommands.map((c) => c.display),
  };
  return {
    data,
    human: ctx.opts.output
      ? `Wrote ${manifest.serviceName} (${manifest.platform}) manifest to ${ctx.opts.output}`
      : manifest.content,
  };
}

async function cmdServiceInstall(ctx: CmdCtx): Promise<CmdResult> {
  const mod = await loadServiceInstaller();
  const platform = parseServicePlatformOrUsage(mod.normalizeServicePlatform, ctx.opts.platform);
  const res = mod.installService({
    platform,
    hostdPort: ctx.opts.port,
    dryRun: ctx.opts.dryRun,
    output: ctx.opts.output,
  });
  const data: Record<string, unknown> = {
    operation: "service.install",
    platform: res.platform,
    serviceName: res.serviceName,
    dryRun: res.dryRun,
    targetPath: res.targetPath,
    wroteFile: res.wroteFile,
    plannedCommands: res.plannedCommands,
    executedCommands: res.executedCommands,
    manifest: res.manifest.content,
  };
  const human = res.dryRun
    ? `[dry-run] Would write ${res.serviceName} (${res.platform}) to ${res.targetPath}\nCommands:\n${res.plannedCommands.map((c) => `  ${c}`).join("\n")}`
    : `Installed ${res.serviceName} (${res.platform}) at ${res.targetPath}`;
  return { data, human };
}

async function cmdServiceUninstall(ctx: CmdCtx): Promise<CmdResult> {
  const mod = await loadServiceInstaller();
  const platform = parseServicePlatformOrUsage(mod.normalizeServicePlatform, ctx.opts.platform);
  const res = mod.uninstallService({
    platform,
    dryRun: ctx.opts.dryRun,
    output: ctx.opts.output,
  });
  const data: Record<string, unknown> = {
    operation: "service.uninstall",
    platform: res.platform,
    serviceName: res.serviceName,
    dryRun: res.dryRun,
    targetPath: res.targetPath,
    removedFile: res.removedFile,
    plannedCommands: res.plannedCommands,
    executedCommands: res.executedCommands,
  };
  const human = res.dryRun
    ? `[dry-run] Would uninstall ${res.serviceName} (${res.platform}) from ${res.targetPath}\nCommands:\n${res.plannedCommands.map((c) => `  ${c}`).join("\n")}`
    : `Uninstalled ${res.serviceName} (${res.platform}) (removedFile=${res.removedFile})`;
  return { data, human };
}

async function cmdServiceStatus(ctx: CmdCtx): Promise<CmdResult> {
  const mod = await loadServiceInstaller();
  const platform = parseServicePlatformOrUsage(mod.normalizeServicePlatform, ctx.opts.platform);
  const hostdUrl = ctx.opts.hostdUrl ?? ctx.env.YOYO_HOSTD_URL ?? "http://127.0.0.1:19877";
  const status = await mod.queryServiceStatus({
    platform,
    output: ctx.opts.output,
    hostdUrl,
    timeoutMs: ctx.opts.timeout,
  });
  const data: Record<string, unknown> = {
    operation: "service.status",
    ...status,
  };
  const human = [
    `serviceName: ${status.serviceName}`,
    `platform: ${status.platform}`,
    `manifestPath: ${status.manifestPath} (${status.manifestExists ? "present" : "missing"})`,
    `hostdUrl: ${status.hostdUrl}`,
    `running: ${status.running}`,
    ...(status.error ? [`error: ${status.error}`] : []),
  ].join("\n");
  return { data, human };
}

// ---------------------------------------------------------------------------
// Help text
// ---------------------------------------------------------------------------

export const HELP = `yoyo-cli — YoYoRemote command-line client

Usage: yoyo-cli [global options] <command> [args]

Global options:
  --json             Output JSON envelope {success,timestamp,data|error}
  --server <url>     Server base URL (env: YOYO_SERVER, default http://127.0.0.1:8787)
  --token-stdin      Read bearer token from stdin (never argv; env: YOYO_TOKEN)
  --code-stdin       Read verification/assist code from stdin
  -d, --device <id>  Target device (term/file/tunnel/fleet verbs)
  --timeout <ms>     Per-request timeout (env: YOYO_CLI_TIMEOUT_MS)
  --retries <n>      Retries for idempotent GETs (default 2)
  -h, --help         Show this help
  -v, --version      Show version

Commands:
  version                       CLI + server + protocol versions (--json supported)
  status                        Server diagnostics (health + metrics)
  echo <message>                Test communication with the server
  device list                   List owned devices
  device info <id>              Device details
  device wol <id> [--mac M]     Wake-on-LAN (surpasses UU: no CLI WoL there)
  device connect <id> [--code C|--code-stdin]
  device disconnect [<id>]
  device status                 Connection ledger
  assist id                     Get remote-assist device id
  assist reset-code             Rotate temporary assist code
  assist set-code <CODE>|--code-stdin
  assist status [<id>]
  assist join <code> [--pin P]  Zero-account quick-assist join
  file ls [-d DEV] [path]       List remote directory
  file mkdir [-d DEV] <path>    Create remote directory
  file rm [-d DEV] <path>       Remove remote path
  term -d <DEV> ls              List remote terminal sessions
  term -d <DEV> new [NAME] [--shell powershell|cmd|zsh|bash]
  term -d <DEV> kill <NAME>     Terminate a terminal session
  term -d <DEV> exec -- <cmd>   Headless one-shot (surpasses UU; --json ok)
  tunnel open -d <DEV> [--target-host H] [--target-port P] [--local-port N]
  tunnel close <id> [-d DEV]
  tunnel ls                     List CLI-side tunnels
  fleet broadcast --devices a,b -- <text>
  fleet job -d <DEV> [--job-type T] [--payload JSON] [-- -- command]
  security totp-setup [--name account] [--enroll]
  security totp-verify --code <6-digit>
  security cidr get
  security cidr set [--allow <csv>] [--deny <csv>] [--trusted-proxies <csv>]
  security audit-export [--format json|csv] [--limit N] [--output file]
  plugin list --device <id>     List loaded runtime plugins on agent
  plugin exec --device <id> --plugin <pluginId> --command <cmd> [--payload <json>]
                                Execute a runtime plugin command on agent
  doctor [--bundle [out.json]] [--hostd-url URL] [--platform P]
                                Sanitized JSON diagnostic bundle with hostd + OS permissions
  update verify <manifest.json> --pubkey <pem> --sig <base64>
                                  Verify an Ed25519-signed update manifest (--current-version optional)
  service print [--platform linux|macos|windows] [--output file]
                                  Print or write OS service manifest for yoyo-hostd
  service install [--platform P] [--dry-run] [--output file]
                                  Install yoyo-hostd OS service (systemd/launchd/Windows)
  service uninstall [--platform P] [--dry-run] [--output file]
                                  Uninstall yoyo-hostd OS service
  service status [--platform P] [--hostd-url URL]
                                  Query local yoyo-hostd supervisor status and manifest presence

Terminal-taking verbs (term new) reject --json with exit 2, UU parity.

Exit codes:
  0 success
  1 generic execute failure
  2 usage / parse error
  3 server not running / unreachable
  4 timeout waiting for response
  5 not logged in / auth required
  6 verification-code / credential failure
  7 remote-terminal wire error
  8 session not found / name conflict
`;

const COMMANDS: Record<string, Handler> = {
  version: cmdVersion,
  status: cmdStatus,
  echo: cmdEcho,
  "device-list": cmdDeviceList,
  "device-info": cmdDeviceInfo,
  "device-wol": cmdDeviceWol,
  "device-connect": cmdDeviceConnect,
  "device-disconnect": cmdDeviceDisconnect,
  "device-status": cmdDeviceStatus,
  "assist-id": cmdAssistId,
  "assist-reset-code": cmdAssistResetCode,
  "assist-set-code": cmdAssistSetCode,
  "assist-status": cmdAssistStatus,
  "assist-join": cmdAssistJoin,
  "file-ls": cmdFileLs,
  "file-mkdir": cmdFileMkdir,
  "file-rm": cmdFileRm,
  "term-ls": cmdTermLs,
  "term-new": cmdTermNew,
  "term-kill": cmdTermKill,
  "term-exec": cmdTermExec,
  "tunnel-open": cmdTunnelOpen,
  "tunnel-close": cmdTunnelClose,
  "tunnel-ls": cmdTunnelLs,
  "fleet-broadcast": cmdFleetBroadcast,
  "fleet-job": cmdFleetJob,
  "security-totp-setup": cmdSecurityTotpSetup,
  "security-totp-verify": cmdSecurityTotpVerify,
  "security-cidr-get": cmdSecurityCidrGet,
  "security-cidr-set": cmdSecurityCidrSet,
  "security-audit-export": cmdSecurityAuditExport,
  "plugin-list": cmdPluginList,
  "plugin-exec": cmdPluginExec,
  doctor: cmdDoctor,
  "update-verify": cmdUpdateVerify,
  "service-print": cmdServicePrint,
  "service-install": cmdServiceInstall,
  "service-uninstall": cmdServiceUninstall,
  "service-status": cmdServiceStatus,
};

function resolveCommand(positional: string[]): { key: string; sub: string[] } {
  const [cmd, sub1, sub2] = positional;
  if (cmd === undefined) throw cliErrors.usage("no command given (see --help)");
  const three = `${cmd}-${sub1 ?? ""}-${sub2 ?? ""}`;
  if (sub1 !== undefined && sub2 !== undefined && COMMANDS[three] !== undefined) {
    return { key: three, sub: positional.slice(3) };
  }
  const two = `${cmd}-${sub1 ?? ""}`;
  if (sub1 !== undefined && COMMANDS[two] !== undefined) {
    return { key: two, sub: positional.slice(2) };
  }
  if (COMMANDS[cmd] !== undefined) {
    return { key: cmd, sub: positional.slice(1) };
  }
  if (cmd === "security" && sub1 === "cidr") {
    throw cliErrors.usage(
      sub2 === undefined
        ? "security cidr requires a subcommand: get or set"
        : `unknown security cidr subcommand: ${sub2}`,
    );
  }
  if (cmd === "plugin" && sub1 === undefined) {
    throw cliErrors.usage("plugin requires a subcommand: list or exec");
  }
  if (
    ["device", "assist", "file", "term", "tunnel", "fleet", "security", "plugin", "doctor", "update", "service"].includes(cmd) &&
    sub1 !== undefined
  ) {
    throw cliErrors.usage(`unknown ${cmd} subcommand: ${sub1}`);
  }
  if (cmd === "service" && sub1 === undefined) {
    throw cliErrors.usage("service requires a subcommand: print, install, uninstall, or status");
  }
  throw cliErrors.usage(`unknown command: ${cmd}`);
}

function successEnvelope(io: CliIo, data: Record<string, unknown>): string {
  return JSON.stringify({ success: true, timestamp: nowIso(io), data }) + "\n";
}

function errorEnvelope(io: CliIo, err: CliError): string {
  const body: Record<string, unknown> = {
    code: err.code,
    message: err.message,
    stage: err.stage,
    exitCode: err.exitCode,
  };
  if (err.remoteCode !== undefined) body.remoteCode = err.remoteCode;
  return JSON.stringify({ success: false, timestamp: nowIso(io), error: body }) + "\n";
}

/**
 * Run the CLI for `argv` (without node/script prefixes) against `io`.
 * Returns the process exit code; never throws for expected failures.
 */
export async function runCli(argv: string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((t: string) => process.stdout.write(t));
  const stderr = io.stderr ?? ((t: string) => process.stderr.write(t));
  const env = io.env ?? process.env;
  const fullIo: Required<Pick<CliIo, "stdout" | "stderr">> & CliIo = { ...io, stdout, stderr, env };

  let opts: Opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    const ce = err instanceof CliError ? err : cliErrors.usage(err instanceof Error ? err.message : String(err));
    stderr(errorEnvelope(fullIo, ce));
    return ce.exitCode;
  }

  // --help / --version / bare invocation (human text even with --json for help)
  if (opts.positional.includes("__help__") || argv.length === 0) {
    stdout(HELP);
    return EXIT.OK;
  }
  if (opts.positional.includes("__version__")) {
    if (opts.json) {
      const data = { cliVersion: CLI_VERSION, appVersion: null, buildNumber: CLI_BUILD_NUMBER, protocolVersion: PROTOCOL_VERSION };
      stdout(successEnvelope(fullIo, data));
    } else {
      stdout(`yoyo-cli ${CLI_VERSION} (build ${CLI_BUILD_NUMBER}, protocol ${PROTOCOL_VERSION})\n`);
    }
    return EXIT.OK;
  }

  let stdinLines: string[] | null = null;
  let stdinCursor = 0;
  const readStdinLine = async (): Promise<string> => {
    if (stdinLines === null) stdinLines = await collectStdinLines(fullIo);
    const line = stdinLines[stdinCursor] ?? "";
    stdinCursor++;
    // Skip blank separator lines left by whole-blob splitters.
    if (line === "") return stdinCursor < stdinLines.length ? readStdinLine() : "";
    return line;
  };
  const readStdinAll = async (): Promise<string> => {
    if (stdinLines === null) stdinLines = await collectStdinLines(fullIo);
    return stdinLines.join("\n");
  };

  let command: { key: string; sub: string[] };
  try {
    // `term exec` needs the raw `--` tail; resolveCommand works on positionals.
    command = resolveCommand(opts.positional);
  } catch (err) {
    const ce = err instanceof CliError ? err : cliErrors.usage(String(err));
    if (opts.json) stdout(errorEnvelope(fullIo, ce));
    else stderr(`Error: ${ce.message}\n`);
    return ce.exitCode;
  }

  // Interactive terminal-taking verbs reject --json (UU parity, exit 2).
  if (opts.json && INTERACTIVE_TERMINAL_VERBS.has(command.key)) {
    const ce = cliErrors.usage("Error: This command takes over the terminal and does not support --json");
    stdout(errorEnvelope(fullIo, ce));
    return ce.exitCode;
  }

  const ctx: CmdCtx = {
    opts,
    io: fullIo,
    env,
    client: undefined as unknown as CliClient,
    sub: command.sub,
    readStdinLine,
    readStdinAll,
  };

  try {
    if (opts.tokenStdin) {
      const token = (await readStdinLine()).trim();
      if (!token) throw cliErrors.auth("Error: --token-stdin produced an empty token");
      ctx.client = io.client ?? new CliClient({
        server: opts.server ?? env.YOYO_SERVER,
        token,
        timeoutMs: opts.timeout,
        retries: opts.retries,
        env,
      });
    } else {
      ctx.client = buildClient(ctx, opts);
    }
    const handler = COMMANDS[command.key];
    const result = await handler(ctx);
    const exitCode = result.exitCode ?? EXIT.OK;
    if (opts.json) {
      stdout(successEnvelope(fullIo, result.data));
    } else {
      const human = result.human ?? humanLines(result.data);
      stdout(human.endsWith("\n") ? human : human + "\n");
    }
    return exitCode;
  } catch (err) {
    const ce = err instanceof CliError ? err : cliErrors.remote(err instanceof Error ? err.message : String(err));
    if (opts.json) {
      stdout(errorEnvelope(fullIo, ce));
    } else {
      stderr(`Error: ${ce.message}\n`);
    }
    return ce.exitCode;
  }
}

/** True when this module is the process entry point. */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === new URL(`file://${entry}`).href || import.meta.url.endsWith(entry.replace(/\\/g, "/"));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const argv = process.argv.slice(2);
  runCli(argv)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = EXIT.GENERIC;
    });
}
