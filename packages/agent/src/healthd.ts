/**
 * YoYoRemote — Standalone out-of-process `yoyo-healthd` supervisor.
 *
 * Runs outside the host agent process so hard kills (`SIGKILL`), OOM kills,
 * or event-loop freezes cannot strand physical monitors dark or leave host
 * audio muted.
 *
 * Reuses:
 *  - `HostSupervisorEngine` (v8-host-daemon.ts) for child lifecycle, backoff,
 *    and crash circuit-breaking.
 *  - `HealthdRpcAuth` (v8-host-daemon.ts) for HMAC-SHA256 authentication of
 *    every loopback `/healthd/report` and `/healthd/config` RPC with a
 *    per-boot 256-bit secret.
 *  - Platform privacy/display backends (v11-display-privacy-wol.ts) and
 *    argv-only `PlatformOsController` (platform-os.ts) for idempotent recovery.
 */

import http from "node:http";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import {
  HostSupervisorEngine,
  HealthdRpcAuth,
  normalizeHealthdMethod,
  type SupervisorCommandSpec,
  type SupervisorEvent,
} from "./v8-host-daemon.ts";
import {
  createPlatformDisplayBackend,
  createPlatformPrivacyBackend,
  type OsDisplayBackend,
  type PrivacyBackend,
  type PrivacyType,
  type Screen,
  type TopologySnapshot,
} from "./v11-display-privacy-wol.ts";
import {
  PlatformOsController,
  createArgvCommandRunner,
  detectPlatform,
  isOsExecEnabled,
  type CommandRunResult,
  type CommandRunner,
  type PlatformKind,
} from "./platform-os.ts";
import type { AudioRecoverySnapshot } from "./v11-audio-dsp-routing.ts";

// ---------------------------------------------------------------------------
// Persisted recovery state schema & atomic file helpers
// ---------------------------------------------------------------------------

export interface HealthdAudioRecoverySnapshot {
  originalDefaultRenderSink: string | null;
  originalDefaultCaptureSource: string | null;
  physicalRenderId: string | null;
  speakerVolume: number | null;
  nullSinkName: string | null;
  nullSinkModuleIndex: number | null;
}

export function normalizeAudioRecoverySnapshot(
  raw: unknown,
): HealthdAudioRecoverySnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const strOrNull = (v: unknown): string | null =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
  const speakerVolume =
    typeof obj.speakerVolume === "number" && Number.isFinite(obj.speakerVolume)
      ? obj.speakerVolume
      : null;
  const nullSinkModuleIndex =
    typeof obj.nullSinkModuleIndex === "number" &&
    Number.isInteger(obj.nullSinkModuleIndex) &&
    obj.nullSinkModuleIndex >= 0
      ? obj.nullSinkModuleIndex
      : null;
  return {
    originalDefaultRenderSink: strOrNull(obj.originalDefaultRenderSink),
    originalDefaultCaptureSource: strOrNull(obj.originalDefaultCaptureSource),
    physicalRenderId: strOrNull(obj.physicalRenderId),
    speakerVolume,
    nullSinkName: strOrNull(obj.nullSinkName),
    nullSinkModuleIndex,
  };
}

export function buildHealthdAudioRecoverySnapshot(
  audioRouting: { getRecoverySnapshot(): AudioRecoverySnapshot | null } | null | undefined,
): HealthdAudioRecoverySnapshot | null {
  const snap = audioRouting?.getRecoverySnapshot() ?? null;
  if (!snap) return null;
  const hms = snap.hostMuteSnapshot;
  const originalDefaultRenderSink =
    hms?.renderDefaults.console ?? hms?.renderDefaults.multimedia ?? null;
  const originalDefaultCaptureSource =
    hms?.captureDefaults.communications ??
    hms?.captureDefaults.console ??
    hms?.captureDefaults.multimedia ??
    null;
  return normalizeAudioRecoverySnapshot({
    originalDefaultRenderSink,
    originalDefaultCaptureSource,
    physicalRenderId: hms?.physicalRenderId ?? null,
    speakerVolume: hms ? hms.speakerVolume : null,
    nullSinkName: snap.nullSinkName,
    nullSinkModuleIndex: snap.nullSinkModuleIndex,
  });
}

export interface HealthdRecoveryState {
  version: 1;
  updatedAtMs: number;
  agentPid: number | null;
  roomId: string | null;
  platform: PlatformKind;
  privacyActive: boolean;
  privacyMode: PrivacyType;
  hostMuted: boolean;
  preConnectSnapshot: TopologySnapshot | null;
  audioRecovery: HealthdAudioRecoverySnapshot | null;
}

export function createEmptyRecoveryState(
  overrides: Partial<HealthdRecoveryState> = {},
): HealthdRecoveryState {
  return {
    version: 1,
    updatedAtMs: Date.now(),
    agentPid: null,
    roomId: null,
    platform: detectPlatform(),
    privacyActive: false,
    privacyMode: "off",
    hostMuted: false,
    preConnectSnapshot: null,
    audioRecovery: null,
    ...overrides,
  };
}

export function defaultHealthdStateFile(): string {
  return process.env.YOYO_HEALTHD_STATE_FILE || join(tmpdir(), "yoyoremote-healthd-state.json");
}

/**
 * Atomically persist recovery state to disk (temp file + 0600 + rename) so a
 * `SIGKILL` mid-write can never corrupt the recovery snapshot.
 */
export function writeHealthdStateFile(filePath: string, state: HealthdRecoveryState): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const payload = JSON.stringify(state, null, 2);
  writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* chmod may be a no-op on Windows */
  }
  renameSync(tmp, filePath);
}

export function readHealthdStateFile(filePath: string): HealthdRecoveryState | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<HealthdRecoveryState>;
    if (!parsed || typeof parsed !== "object") return null;
    return createEmptyRecoveryState({
      updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : Date.now(),
      agentPid: typeof parsed.agentPid === "number" ? parsed.agentPid : null,
      roomId: typeof parsed.roomId === "string" ? parsed.roomId : null,
      platform:
        parsed.platform === "windows" || parsed.platform === "macos" || parsed.platform === "linux"
          ? parsed.platform
          : detectPlatform(),
      privacyActive: Boolean(parsed.privacyActive),
      privacyMode:
        parsed.privacyMode === "normal" || parsed.privacyMode === "enhanced" ? parsed.privacyMode : "off",
      hostMuted: Boolean(parsed.hostMuted),
      preConnectSnapshot: parsed.preConnectSnapshot ?? null,
      audioRecovery: normalizeAudioRecoverySnapshot(parsed.audioRecovery),
    });
  } catch {
    return null;
  }
}

export function clearHealthdStateFile(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Process liveness check
// ---------------------------------------------------------------------------

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    // EPERM means the process exists but belongs to another user.
    return code === "EPERM";
  }
}

// ---------------------------------------------------------------------------
// Signed loopback RPC client (used by packages/agent/src/index.ts & tests)
// ---------------------------------------------------------------------------

export interface HealthdReportPayload {
  agentPid?: number;
  roomId?: string | null;
  source?: "main_loop" | "streamer" | "lifecycle";
  tick?: number;
  frameSeq?: number;
  platform?: PlatformKind;
  privacyActive?: boolean;
  privacyMode?: PrivacyType;
  hostMuted?: boolean;
  preConnectSnapshot?: TopologySnapshot | null;
  audioRecovery?: HealthdAudioRecoverySnapshot | null;
}

export interface HealthdConfigPayload {
  heartbeatTimeoutMs?: number;
  pollIntervalMs?: number;
  agentPid?: number | null;
  recoveryEnabled?: boolean;
}

export interface HealthdClientOptions {
  /** Base loopback URL, e.g. `http://127.0.0.1:19876`. Falls back to `YOYO_HEALTHD_URL || YOYO_HOSTD_URL`. */
  baseUrl?: string;
  /** Shared per-boot HMAC-SHA256 secret (never logged). */
  secret?: string | Uint8Array;
  /** Optional local state file path for pre-privacy atomic persistence. */
  stateFile?: string;
  /** Optional peer image path header. */
  peerImagePath?: string;
  /** Request timeout in ms (default 1500). */
  timeoutMs?: number;
  /** Optional environment source for URL/secret resolution (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

export interface HealthdHeartbeatOptions {
  /** Heartbeat interval in ms (default 2000, minimum 50). */
  intervalMs?: number;
  /** Optional dynamic payload builder invoked on every heartbeat tick. */
  getPayload?: () => HealthdReportPayload;
  /** Send an initial heartbeat immediately when starting (default true). */
  immediate?: boolean;
  /** Optional callback invoked with each heartbeat response. */
  onResponse?: (res: HealthdRpcResponse) => void;
}

/**
 * Resolve the loopback supervisor URL for `HealthdClient`:
 * prefers `YOYO_HEALTHD_URL`, falling back to `YOYO_HOSTD_URL` when supervised
 * by `yoyo-hostd`.
 */
export function resolveHealthdBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.YOYO_HEALTHD_URL || env.YOYO_HOSTD_URL;
  const trimmed = raw?.trim();
  return trimmed ? trimmed.replace(/\/+$/, "") : undefined;
}

export interface HealthdRpcResponse {
  ok: boolean;
  status?: number;
  body?: Record<string, unknown>;
  error?: string;
}

export class HealthdClient {
  readonly baseUrl: string | null;
  readonly stateFile: string | null;
  private readonly auth: HealthdRpcAuth | null;
  private readonly peerImagePath?: string;
  private readonly timeoutMs: number;
  private currentState: HealthdRecoveryState;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTick = 0;

  constructor(opts: HealthdClientOptions = {}) {
    const env = opts.env ?? process.env;
    const rawBaseUrl =
      opts.baseUrl !== undefined ? opts.baseUrl.trim() : resolveHealthdBaseUrl(env);
    const rawSecret =
      opts.secret !== undefined
        ? opts.secret
        : opts.baseUrl === undefined
          ? env.YOYO_HEALTHD_SECRET?.trim() || undefined
          : undefined;
    this.baseUrl = rawBaseUrl ? rawBaseUrl.replace(/\/+$/, "") : null;
    this.stateFile = opts.stateFile ?? null;
    this.auth = rawSecret ? new HealthdRpcAuth({ secret: rawSecret }) : null;
    this.peerImagePath = opts.peerImagePath;
    this.timeoutMs = opts.timeoutMs ?? 1500;
    this.currentState = createEmptyRecoveryState({ agentPid: process.pid });
  }

  /** True when both supervisor base URL and HMAC secret are configured. */
  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.auth);
  }

  /** True while the periodic `/healthd/report` heartbeat timer is active. */
  isHeartbeatRunning(): boolean {
    return this.heartbeatTimer !== null;
  }

  /**
   * Start periodically posting signed `/healthd/report` heartbeats to the
   * configured supervisor (`yoyo-healthd` or `yoyo-hostd`). Returns `false`
   * without starting a timer if URL or HMAC secret is not configured.
   */
  startHeartbeat(opts: HealthdHeartbeatOptions = {}): boolean {
    if (!this.baseUrl || !this.auth) return false;
    this.stopHeartbeat();
    const intervalMs = Math.max(50, Math.floor(opts.intervalMs ?? 2_000));
    const emit = (): void => {
      const tick = ++this.heartbeatTick;
      const dynamic = opts.getPayload ? opts.getPayload() : {};
      void this.persistAndReport({
        agentPid: process.pid,
        source: "main_loop",
        ...dynamic,
        tick,
      }).then((res) => {
        opts.onResponse?.(res);
      });
    };
    if (opts.immediate !== false) {
      emit();
    }
    this.heartbeatTimer = setInterval(emit, intervalMs);
    this.heartbeatTimer.unref?.();
    return true;
  }

  /** Stop the periodic heartbeat timer cleanly (idempotent). */
  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  getState(): HealthdRecoveryState {
    return { ...this.currentState };
  }

  /**
   * Persist updated state locally (synchronously & atomically) and forward a
   * signed `/healthd/report` RPC when a loopback supervisor URL is configured.
   */
  async persistAndReport(update: HealthdReportPayload): Promise<HealthdRpcResponse> {
    this.currentState = {
      ...this.currentState,
      updatedAtMs: Date.now(),
      agentPid: update.agentPid ?? this.currentState.agentPid ?? process.pid,
      ...(update.roomId !== undefined ? { roomId: update.roomId } : {}),
      ...(update.platform !== undefined ? { platform: update.platform } : {}),
      ...(update.privacyActive !== undefined ? { privacyActive: update.privacyActive } : {}),
      ...(update.privacyMode !== undefined ? { privacyMode: update.privacyMode } : {}),
      ...(update.hostMuted !== undefined ? { hostMuted: update.hostMuted } : {}),
      ...(update.preConnectSnapshot !== undefined
        ? { preConnectSnapshot: update.preConnectSnapshot }
        : {}),
      ...(update.audioRecovery !== undefined
        ? { audioRecovery: normalizeAudioRecoverySnapshot(update.audioRecovery) }
        : {}),
    };

    if (this.stateFile) {
      try {
        writeHealthdStateFile(this.stateFile, this.currentState);
      } catch {
        /* local persistence is best-effort */
      }
    }

    if (!this.baseUrl || !this.auth) {
      return { ok: true };
    }

    return this.postSigned("/healthd/report", "report", {
      ...update,
      agentPid: this.currentState.agentPid,
      roomId: this.currentState.roomId,
      platform: this.currentState.platform,
      privacyActive: this.currentState.privacyActive,
      privacyMode: this.currentState.privacyMode,
      hostMuted: this.currentState.hostMuted,
      preConnectSnapshot: this.currentState.preConnectSnapshot,
      audioRecovery: this.currentState.audioRecovery,
    });
  }

  async sendConfig(config: HealthdConfigPayload): Promise<HealthdRpcResponse> {
    if (!this.baseUrl || !this.auth) {
      return { ok: false, error: "healthd_client_not_configured" };
    }
    return this.postSigned("/healthd/config", "config", config);
  }

  private async postSigned(
    path: string,
    method: "report" | "config",
    payload: unknown,
  ): Promise<HealthdRpcResponse> {
    if (!this.baseUrl || !this.auth) {
      return { ok: false, error: "healthd_client_not_configured" };
    }
    const rawBody = JSON.stringify(payload);
    const signed = this.auth.sign({ method, body: rawBody });
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-healthd-timestamp": String(signed.timestamp),
      "x-healthd-nonce": signed.nonce,
      "x-healthd-signature": signed.signature,
    };
    if (this.peerImagePath) {
      headers["x-healthd-peer-image"] = this.peerImagePath;
    }
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          method: "POST",
          headers,
          body: rawBody,
          signal: ctrl.signal,
        });
        const text = await res.text();
        let parsed: Record<string, unknown> | undefined;
        try {
          parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
        } catch {
          parsed = undefined;
        }
        return { ok: res.ok, status: res.status, body: parsed };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// YoyoHealthdSupervisor — out-of-process RPC + PID/heartbeat watchdog
// ---------------------------------------------------------------------------

export interface HealthdRecoveryResult {
  reason: string;
  recovered: boolean;
  curtainRemoved: boolean;
  displayRestored: boolean;
  audioUnmuted: boolean;
  atMs: number;
}

export interface YoyoHealthdOptions {
  /** Loopback bind host (default `127.0.0.1`). */
  host?: string;
  /** Loopback listen port (default `0` = ephemeral). */
  port?: number;
  /** Per-boot 256-bit HMAC secret (auto-generated if omitted). */
  secret?: string | Uint8Array;
  /** Local state file path for crash recovery persistence. */
  stateFile?: string;
  /** Heartbeat staleness threshold in ms (default 5000). */
  heartbeatTimeoutMs?: number;
  /** Monitor poll interval in ms (default 500). */
  pollIntervalMs?: number;
  /** Optional initial agent PID to monitor. */
  agentPid?: number | null;
  /** Optional allowed peer image paths passed to `HealthdRpcAuth`. */
  allowedPeerImagePaths?: string[];
  /** Dry-run gate for recovery OS actions (defaults to `!isOsExecEnabled()`). */
  dryRun?: boolean;
  /** Injectable platform privacy backend for recovery. */
  privacyBackend?: PrivacyBackend;
  /** Injectable platform display backend for recovery. */
  displayBackend?: OsDisplayBackend;
  /** Injectable OS controller for audio unmute recovery. */
  osController?: PlatformOsController;
  /** Injectable argv-only command runner for Linux `pactl` audio recovery. */
  commandRunner?: CommandRunner;
  /** Override `pactl` binary path on Linux (default `"pactl"`). */
  pactlPath?: string;
  /** Injectable process liveness checker (for tests). */
  isAlive?: (pid: number) => boolean;
  /** Injectable clock (for tests). */
  now?: () => number;
  /** Optional callback invoked after each recovery execution. */
  onRecovery?: (result: HealthdRecoveryResult) => void;
  /** Optional callback invoked on `HostSupervisorEngine` events. */
  onSupervisorEvent?: (event: SupervisorEvent) => void;
}

function readHttpBody(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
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
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export class YoyoHealthdSupervisor {
  readonly host: string;
  readonly secret: string;
  readonly stateFile: string;
  readonly dryRun: boolean;
  readonly auth: HealthdRpcAuth;
  readonly supervisor: HostSupervisorEngine;

  private port: number;
  private heartbeatTimeoutMs: number;
  private pollIntervalMs: number;
  private recoveryEnabled = true;

  private readonly privacyBackend: PrivacyBackend;
  private readonly displayBackend: OsDisplayBackend;
  private readonly osController: PlatformOsController;
  private readonly commandRunner: CommandRunner;
  private readonly pactlPath: string;
  private readonly isAliveFn: (pid: number) => boolean;
  private readonly nowFn: () => number;
  private readonly onRecoveryFn?: (result: HealthdRecoveryResult) => void;

  private server: http.Server | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private monitoredPid: number | null;
  private lastHeartbeatAtMs: number | null = null;
  private state: HealthdRecoveryState;
  private recoveryInFlight: Promise<HealthdRecoveryResult> | null = null;
  private recoveryCount = 0;
  private lastRecovery: HealthdRecoveryResult | null = null;
  private recoveryHistory: HealthdRecoveryResult[] = [];
  private stopping = false;

  constructor(opts: YoyoHealthdOptions = {}) {
    this.host = opts.host ?? "127.0.0.1";
    this.port = opts.port ?? 0;
    this.secret =
      opts.secret !== undefined
        ? typeof opts.secret === "string"
          ? opts.secret
          : Buffer.from(opts.secret).toString("hex")
        : crypto.randomBytes(32).toString("hex");
    this.stateFile = opts.stateFile ?? defaultHealthdStateFile();
    this.heartbeatTimeoutMs = Math.max(200, opts.heartbeatTimeoutMs ?? 5_000);
    this.pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? 500);
    this.dryRun = opts.dryRun ?? !isOsExecEnabled();
    this.nowFn = opts.now ?? (() => Date.now());
    this.isAliveFn = opts.isAlive ?? isProcessAlive;
    this.onRecoveryFn = opts.onRecovery;

    this.auth = new HealthdRpcAuth({
      secret: this.secret,
      now: this.nowFn,
      allowedPeerImagePaths: opts.allowedPeerImagePaths,
    });

    this.displayBackend =
      opts.displayBackend ?? createPlatformDisplayBackend({ dryRun: this.dryRun });
    this.privacyBackend =
      opts.privacyBackend ??
      createPlatformPrivacyBackend({
        dryRun: this.dryRun,
        displayBackend: this.displayBackend,
      });
    this.commandRunner = opts.commandRunner ?? createArgvCommandRunner({ timeoutMs: 5000 });
    this.pactlPath = opts.pactlPath ?? "pactl";
    this.osController =
      opts.osController ??
      new PlatformOsController({
        dryRun: this.dryRun,
        runner: this.commandRunner,
      });

    this.monitoredPid = opts.agentPid ?? null;
    const diskState = readHealthdStateFile(this.stateFile);
    this.state = diskState ?? createEmptyRecoveryState({ agentPid: this.monitoredPid });
    if (this.monitoredPid === null && this.state.agentPid) {
      this.monitoredPid = this.state.agentPid;
    }

    this.supervisor = new HostSupervisorEngine({
      now: this.nowFn,
      onEvent: (ev) => {
        opts.onSupervisorEvent?.(ev);
        if (
          ev.name === "agent" &&
          (ev.to === "degraded" || ev.to === "cooldown") &&
          (ev.signal || (ev.exitCode !== undefined && ev.exitCode !== null && ev.exitCode !== 0))
        ) {
          const detail = ev.signal ? `signal:${ev.signal}` : `exit:${ev.exitCode}`;
          void this.triggerRecovery(`abnormal_exit:${detail}`);
        }
      },
    });
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  get listenPort(): number {
    return this.port;
  }

  getStatus(): {
    host: string;
    port: number;
    monitoredPid: number | null;
    lastHeartbeatAtMs: number | null;
    heartbeatTimeoutMs: number;
    pollIntervalMs: number;
    recoveryEnabled: boolean;
    recoveryCount: number;
    lastRecovery: HealthdRecoveryResult | null;
    state: HealthdRecoveryState;
  } {
    return {
      host: this.host,
      port: this.port,
      monitoredPid: this.monitoredPid,
      lastHeartbeatAtMs: this.lastHeartbeatAtMs,
      heartbeatTimeoutMs: this.heartbeatTimeoutMs,
      pollIntervalMs: this.pollIntervalMs,
      recoveryEnabled: this.recoveryEnabled,
      recoveryCount: this.recoveryCount,
      lastRecovery: this.lastRecovery,
      state: { ...this.state },
    };
  }

  getRecoveryHistory(): readonly HealthdRecoveryResult[] {
    return this.recoveryHistory;
  }

  /**
   * Register and start a supervised agent child process through
   * `HostSupervisorEngine`, injecting the per-boot loopback URL, secret, and
   * state file path into its environment.
   */
  spawnSupervisedAgent(spec: SupervisorCommandSpec): number | undefined {
    const mergedSpec: SupervisorCommandSpec = {
      ...spec,
      env: {
        ...spec.env,
        YOYO_HEALTHD_URL: this.baseUrl,
        YOYO_HEALTHD_SECRET: this.secret,
        YOYO_HEALTHD_STATE_FILE: this.stateFile,
      },
    };
    this.supervisor.registerChild("agent", HostSupervisorEngine.commandFactory(mergedSpec));
    const snap = this.supervisor.start("agent");
    if (snap.pid) {
      this.monitoredPid = snap.pid;
      this.state.agentPid = snap.pid;
      this.lastHeartbeatAtMs = this.nowFn();
    }
    return snap.pid;
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string }> {
    if (this.server) {
      return { host: this.host, port: this.port, baseUrl: this.baseUrl };
    }
    this.stopping = false;
    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
        }
        resolve();
      });
    });
    this.startMonitorLoop();
    return { host: this.host, port: this.port, baseUrl: this.baseUrl };
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stopMonitorLoop();
    this.supervisor.stopAll();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private startMonitorLoop(): void {
    this.stopMonitorLoop();
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private stopMonitorLoop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Run one liveness + heartbeat check cycle (also callable directly in tests). */
  async pollOnce(): Promise<HealthdRecoveryResult | null> {
    if (this.stopping || !this.recoveryEnabled) return null;

    // Refresh from disk if an external agent wrote state before HTTP report.
    const disk = readHealthdStateFile(this.stateFile);
    if (disk && disk.updatedAtMs > this.state.updatedAtMs) {
      this.state = disk;
      if (disk.agentPid && this.monitoredPid === null) {
        this.monitoredPid = disk.agentPid;
      }
    }

    const needsRecovery = this.hasActiveState(this.state);

    if (this.monitoredPid !== null && !this.isAliveFn(this.monitoredPid)) {
      const deadPid = this.monitoredPid;
      this.monitoredPid = null;
      this.lastHeartbeatAtMs = null;
      if (needsRecovery) {
        return this.triggerRecovery(`agent_pid_dead:${deadPid}`);
      }
      return null;
    }

    if (
      this.lastHeartbeatAtMs !== null &&
      this.nowFn() - this.lastHeartbeatAtMs > this.heartbeatTimeoutMs
    ) {
      this.lastHeartbeatAtMs = null;
      if (needsRecovery) {
        return this.triggerRecovery("heartbeat_timeout");
      }
    }

    return null;
  }

  private hasActiveState(st: HealthdRecoveryState): boolean {
    return Boolean(st.privacyActive || st.hostMuted || st.preConnectSnapshot || st.audioRecovery);
  }

  private runPactlRecovery(args: string[], description: string): CommandRunResult {
    if (this.dryRun) {
      return {
        ok: true,
        stdout: `dry-run: ${this.pactlPath} ${args.join(" ")}`,
        exitCode: 0,
      };
    }
    return this.commandRunner({
      cmd: this.pactlPath,
      args: [...args],
      description,
    });
  }

  /**
   * Idempotent crash/timeout recovery: removes privacy curtains, restores
   * display modes from the pre-connect snapshot, and unmutes host audio.
   * Concurrent invocations coalesce onto the same promise.
   */
  triggerRecovery(reason: string): Promise<HealthdRecoveryResult> {
    if (this.recoveryInFlight) return this.recoveryInFlight;
    this.recoveryInFlight = this.executeRecovery(reason).finally(() => {
      this.recoveryInFlight = null;
    });
    return this.recoveryInFlight;
  }

  private async executeRecovery(reason: string): Promise<HealthdRecoveryResult> {
    // Merge disk state in case the agent crashed after atomic write.
    const disk = readHealthdStateFile(this.stateFile);
    if (disk && disk.updatedAtMs >= this.state.updatedAtMs) {
      this.state = {
        ...this.state,
        ...disk,
        privacyActive: this.state.privacyActive || disk.privacyActive,
        hostMuted: this.state.hostMuted || disk.hostMuted,
        preConnectSnapshot: disk.preConnectSnapshot ?? this.state.preConnectSnapshot,
        audioRecovery: disk.audioRecovery ?? this.state.audioRecovery,
      };
    }

    const snap = this.state.preConnectSnapshot;
    const audioRecovery = this.state.audioRecovery;
    const shouldRemoveCurtain = this.state.privacyActive;
    const shouldRestoreDisplay = Boolean(snap);
    const shouldUnmute = Boolean(this.state.hostMuted || audioRecovery);

    if (!shouldRemoveCurtain && !shouldRestoreDisplay && !shouldUnmute) {
      const noop: HealthdRecoveryResult = {
        reason,
        recovered: false,
        curtainRemoved: false,
        displayRestored: false,
        audioUnmuted: false,
        atMs: this.nowFn(),
      };
      return noop;
    }

    let curtainRemoved = false;
    let displayRestored = false;
    let audioUnmuted = false;

    // 1. Remove privacy curtain(s) first so physical screens come back.
    if (shouldRemoveCurtain) {
      const physicalScreens: Screen[] =
        snap?.screens.filter((s) => s.type === "physical") ?? [
          {
            id: "primary",
            displayName: "Primary",
            isPrimary: true,
            type: "physical",
            rect: { x: 0, y: 0, w: 1920, h: 1080 },
            width: 1920,
            height: 1080,
            dpi: 96,
            dpiScale: 1,
            refreshHz: 60,
            orientation: "landscape",
          },
        ];
      for (const s of physicalScreens) {
        try {
          await this.privacyBackend.hideOverlay?.(s);
        } catch {
          /* best effort */
        }
        if (this.state.privacyMode === "enhanced") {
          try {
            await this.privacyBackend.blankPhysical?.(s, false);
          } catch {
            /* best effort */
          }
        }
      }
      try {
        await this.privacyBackend.showCursor?.();
      } catch {
        /* best effort */
      }
      try {
        await this.privacyBackend.showImeCandidates?.();
      } catch {
        /* best effort */
      }
      curtainRemoved = true;
    }

    // 2. Restore pre-connect display topology.
    if (shouldRestoreDisplay && snap) {
      try {
        if (this.displayBackend.restoreSnapshot) {
          await this.displayBackend.restoreSnapshot(snap, "strict");
        } else if (this.displayBackend.enableAllPhysical) {
          await this.displayBackend.enableAllPhysical(
            snap.screens.filter((s) => s.type === "physical"),
          );
        }
        displayRestored = true;
      } catch {
        try {
          await this.displayBackend.enableAllPhysical?.(
            snap.screens.filter((s) => s.type === "physical"),
          );
          displayRestored = true;
        } catch {
          /* best effort */
        }
      }
    }

    // 3. Unmute host audio (and tear down Linux virtual sink routing if recorded).
    if (shouldUnmute) {
      const isLinux =
        this.state.platform === "linux" && this.osController.platform === "linux";
      if (isLinux && audioRecovery) {
        let linuxOk = false;
        const nullSinkName = audioRecovery.nullSinkName;
        const origSink = audioRecovery.originalDefaultRenderSink;
        if (
          origSink &&
          origSink !== "@DEFAULT_SINK@" &&
          origSink !== "linux-default-sink" &&
          origSink !== "yoyoremote-virtual-speakers" &&
          origSink !== nullSinkName
        ) {
          try {
            const res = this.runPactlRecovery(
              ["set-default-sink", origSink],
              `restore original default sink ${origSink}`,
            );
            if (res.ok) linuxOk = true;
          } catch {
            /* best effort */
          }
        }

        const origSource = audioRecovery.originalDefaultCaptureSource;
        const nullSinkMonitor = nullSinkName ? `${nullSinkName}.monitor` : null;
        if (
          origSource &&
          origSource !== "@DEFAULT_SOURCE@" &&
          origSource !== "yoyoremote-virtual-microphone" &&
          origSource !== nullSinkMonitor
        ) {
          try {
            const res = this.runPactlRecovery(
              ["set-default-source", origSource],
              `restore original default source ${origSource}`,
            );
            if (res.ok) linuxOk = true;
          } catch {
            /* best effort */
          }
        }

        const rawPhysical = audioRecovery.physicalRenderId;
        const physicalSink =
          rawPhysical &&
          rawPhysical !== "linux-default-sink" &&
          rawPhysical !== "yoyoremote-virtual-speakers" &&
          rawPhysical !== nullSinkName
            ? rawPhysical
            : "@DEFAULT_SINK@";
        try {
          const res = this.runPactlRecovery(
            ["set-sink-mute", physicalSink, "0"],
            `unmute physical render sink ${physicalSink}`,
          );
          if (res.ok) linuxOk = true;
        } catch {
          /* best effort */
        }

        if (
          audioRecovery.nullSinkModuleIndex !== null &&
          Number.isInteger(audioRecovery.nullSinkModuleIndex) &&
          audioRecovery.nullSinkModuleIndex >= 0
        ) {
          try {
            const res = this.runPactlRecovery(
              ["unload-module", String(audioRecovery.nullSinkModuleIndex)],
              `unload privacy null-sink module ${audioRecovery.nullSinkModuleIndex}`,
            );
            if (res.ok) linuxOk = true;
          } catch {
            /* best effort */
          }
        }

        audioUnmuted = linuxOk;
      } else {
        let nativeOk = false;
        try {
          if (this.privacyBackend.setHostMute) {
            nativeOk = Boolean(await this.privacyBackend.setHostMute(false));
          }
        } catch {
          /* best effort */
        }
        try {
          const res = await this.osController.setHostMuted(false);
          audioUnmuted = nativeOk || res.ok;
        } catch {
          audioUnmuted = nativeOk;
        }
      }
    }

    // 4. Clear active recovery flags so subsequent calls are idempotent no-ops.
    this.state = {
      ...this.state,
      updatedAtMs: this.nowFn(),
      privacyActive: false,
      privacyMode: "off",
      hostMuted: false,
      preConnectSnapshot: null,
      audioRecovery: null,
    };
    try {
      writeHealthdStateFile(this.stateFile, this.state);
    } catch {
      /* best effort */
    }

    const result: HealthdRecoveryResult = {
      reason,
      recovered: curtainRemoved || displayRestored || audioUnmuted,
      curtainRemoved,
      displayRestored,
      audioUnmuted,
      atMs: this.nowFn(),
    };
    this.recoveryCount++;
    this.lastRecovery = result;
    this.recoveryHistory.push(result);
    this.onRecoveryFn?.(result);
    return result;
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

    if (req.method === "GET" && urlPath === "/healthd/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...this.getStatus() }));
      return;
    }

    if (req.method !== "POST" || (urlPath !== "/healthd/report" && urlPath !== "/healthd/config")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, reason: "not_found" }));
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readHttpBody(req);
    } catch (err) {
      res.writeHead(413, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, reason: err instanceof Error ? err.message : "bad_body" }));
      return;
    }

    const method = normalizeHealthdMethod(urlPath);
    const timestamp = Number(req.headers["x-healthd-timestamp"] ?? NaN);
    const nonce = String(req.headers["x-healthd-nonce"] ?? "");
    const signature = String(req.headers["x-healthd-signature"] ?? "");
    const peerImagePath = req.headers["x-healthd-peer-image"]
      ? String(req.headers["x-healthd-peer-image"])
      : undefined;

    const verified = this.auth.verify({
      method: method ?? urlPath,
      body: rawBody,
      timestamp,
      nonce,
      signature,
      peerImagePath,
    });

    if (!verified.ok) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, reason: verified.reason }));
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, reason: "invalid_json" }));
      return;
    }

    if (verified.method === "report") {
      const payload = parsed as HealthdReportPayload;
      this.lastHeartbeatAtMs = this.nowFn();
      if (typeof payload.agentPid === "number" && Number.isInteger(payload.agentPid) && payload.agentPid > 0) {
        this.monitoredPid = payload.agentPid;
      }
      this.state = {
        ...this.state,
        updatedAtMs: this.nowFn(),
        agentPid: this.monitoredPid,
        ...(payload.roomId !== undefined ? { roomId: payload.roomId } : {}),
        ...(payload.platform !== undefined ? { platform: payload.platform } : {}),
        ...(payload.privacyActive !== undefined ? { privacyActive: Boolean(payload.privacyActive) } : {}),
        ...(payload.privacyMode !== undefined ? { privacyMode: payload.privacyMode } : {}),
        ...(payload.hostMuted !== undefined ? { hostMuted: Boolean(payload.hostMuted) } : {}),
        ...(payload.preConnectSnapshot !== undefined
          ? { preConnectSnapshot: payload.preConnectSnapshot }
          : {}),
        ...(payload.audioRecovery !== undefined
          ? { audioRecovery: normalizeAudioRecoverySnapshot(payload.audioRecovery) }
          : {}),
      };
      try {
        writeHealthdStateFile(this.stateFile, this.state);
      } catch {
        /* best effort */
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, method: "report", monitoredPid: this.monitoredPid }));
      return;
    }

    // verified.method === "config"
    const cfg = parsed as HealthdConfigPayload;
    if (typeof cfg.heartbeatTimeoutMs === "number" && cfg.heartbeatTimeoutMs >= 200) {
      this.heartbeatTimeoutMs = cfg.heartbeatTimeoutMs;
    }
    if (typeof cfg.pollIntervalMs === "number" && cfg.pollIntervalMs >= 50) {
      this.pollIntervalMs = cfg.pollIntervalMs;
      if (this.pollTimer) this.startMonitorLoop();
    }
    if (cfg.agentPid !== undefined) {
      this.monitoredPid = cfg.agentPid;
    }
    if (typeof cfg.recoveryEnabled === "boolean") {
      this.recoveryEnabled = cfg.recoveryEnabled;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        method: "config",
        heartbeatTimeoutMs: this.heartbeatTimeoutMs,
        pollIntervalMs: this.pollIntervalMs,
        monitoredPid: this.monitoredPid,
        recoveryEnabled: this.recoveryEnabled,
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// Idempotent async signal shutdown coordinator (reused by agent index.ts)
// ---------------------------------------------------------------------------

export interface GracefulShutdownOptions {
  /** Async teardown routine to await before exiting. */
  teardown: (signal: string) => Promise<void> | void;
  /** Exit callback (defaults to `process.exit`). */
  exit?: (code: number) => void;
  /** Maximum time in ms to wait for async teardown before forcing exit (default 5000). */
  timeoutMs?: number;
}

/**
 * Ensures `SIGINT` / `SIGTERM` await async teardown (privacy exit + display
 * restore + audio restore) before exiting, and deduplicates repeated signals.
 */
export function createGracefulShutdownCoordinator(opts: GracefulShutdownOptions): {
  handleSignal: (signal: string) => Promise<void>;
  isShuttingDown: () => boolean;
} {
  const exitFn = opts.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = Math.max(50, opts.timeoutMs ?? 5_000);
  let inFlight: Promise<void> | null = null;

  const handleSignal = (signal: string): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.resolve(opts.teardown(signal)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch {
        /* shutdown teardown is best-effort */
      } finally {
        if (timer) clearTimeout(timer);
        exitFn(0);
      }
    })();
    return inFlight;
  };

  return {
    handleSignal,
    isShuttingDown: () => inFlight !== null,
  };
}

// ---------------------------------------------------------------------------
// Standalone CLI entry point (`node packages/agent/src/healthd.ts`)
// ---------------------------------------------------------------------------

function parseCliArg(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return undefined;
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const argv = process.argv.slice(2);
  const host = parseCliArg(argv, "--host") ?? process.env.YOYO_HEALTHD_HOST ?? "127.0.0.1";
  const port = Number(parseCliArg(argv, "--port") ?? process.env.YOYO_HEALTHD_PORT ?? 0);
  const stateFile = parseCliArg(argv, "--state-file") ?? defaultHealthdStateFile();
  const heartbeatTimeoutMs = Number(
    parseCliArg(argv, "--heartbeat-timeout-ms") ?? process.env.YOYO_HEALTHD_TIMEOUT_MS ?? 5_000,
  );
  const pollIntervalMs = Number(
    parseCliArg(argv, "--poll-interval-ms") ?? process.env.YOYO_HEALTHD_POLL_MS ?? 500,
  );
  const agentPidRaw = parseCliArg(argv, "--agent-pid") ?? process.env.YOYO_AGENT_PID;
  const agentPid = agentPidRaw ? Number(agentPidRaw) : null;
  const secret = process.env.YOYO_HEALTHD_SECRET;

  const healthd = new YoyoHealthdSupervisor({
    host,
    port: Number.isFinite(port) ? port : 0,
    secret,
    stateFile,
    heartbeatTimeoutMs: Number.isFinite(heartbeatTimeoutMs) ? heartbeatTimeoutMs : 5_000,
    pollIntervalMs: Number.isFinite(pollIntervalMs) ? pollIntervalMs : 500,
    agentPid: agentPid && Number.isInteger(agentPid) ? agentPid : null,
    onRecovery: (r) => {
      console.log(
        `[yoyo-healthd] recovery reason=${r.reason} curtainRemoved=${r.curtainRemoved} displayRestored=${r.displayRestored} audioUnmuted=${r.audioUnmuted}`,
      );
    },
  });

  const info = await healthd.start();
  console.log(
    `[yoyo-healthd] listening on ${info.baseUrl} stateFile=${healthd.stateFile} dryRun=${healthd.dryRun}`,
  );

  const spawnIdx = argv.indexOf("--spawn-agent");
  if (spawnIdx >= 0) {
    const agentArgs = argv.slice(spawnIdx + 1);
    const agentEntry = join(dirname(fileURLToPath(import.meta.url)), "index.ts");
    const pid = healthd.spawnSupervisedAgent({
      cmd: process.execPath,
      args: [agentEntry, ...agentArgs],
    });
    console.log(`[yoyo-healthd] spawned supervised agent pid=${pid ?? "unknown"}`);
  }

  const shutdown = createGracefulShutdownCoordinator({
    teardown: async () => {
      await healthd.stop();
    },
  });
  process.on("SIGINT", () => {
    void shutdown.handleSignal("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown.handleSignal("SIGTERM");
  });
}
