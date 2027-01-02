/**
 * YoYoRemote v8 — Bulletproof Host Daemon Supervisor (`yoyo-hostd` / `yoyo-healthd`).
 *
 * Clean-room implementation of the v8 blueprint
 * (`.re/evidence/v8/05-host-service-daemon.md` §4.1–§4.4 and
 * `.re/evidence/v8/10-webview-plugin-updater.md` §4.4):
 *
 *  - `HostSupervisorEngine`: per-child lifecycle state machine
 *    `stopped -> starting -> running -> degraded -> cooldown -> stopped`
 *    with exponential restart backoff, a sliding-window crash circuit
 *    breaker (`crashThreshold` crashes inside `crashWindowMs` opens a
 *    `cooldownMs` cooldown), healthy-run reset, planned-exit bypass, and
 *    idempotent stop (repeated signals are safe no-ops).
 *  - `HealthdRpcAuth`: HMAC-SHA256 signed loopback `/healthd/report` &
 *    `/healthd/config` verifier with a ±30 s timestamp replay window,
 *    one-shot nonces, body binding, and constant-time comparison.
 *  - `RedactedCrashReporter`: crash/error bundles that automatically
 *    redact tokens, passwords, emails, private keys and IP secrets
 *    (string fields *and* sensitive object keys) before persisting a
 *    bounded number of size-capped archives.
 *  - `RemoteProcessManager`: `proc.list.req -> proc.list.res` plus a
 *    guarded `proc.kill` that refuses PID <= 1, the self PID, hostd /
 *    agent / healthd PIDs, and protected OS system processes.
 *  - `SessionBroker`: audited session listing / spawn-in-session /
 *    honest SAS availability (never fakes a secure-attention chord).
 *  - `DeltaUpdateManager`: Ed25519- or HMAC-signed manifest verification
 *    with SHA-256 per-file (and per-chunk) hashes, a 3-failure quota
 *    that halts auto-update, staged atomic apply over a copy of the
 *    current tree, full-tree verification, and automatic rollback when
 *    the post-update health check fails.
 *
 * Zero external dependencies; every collaborator that could touch the
 * real OS (spawn, scheduler, clock, process listing/killing, fetching)
 * is injectable so the whole module is deterministic under test.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { compareSemver, computeSha256Hex, timingSafeSha256Equal } from "./updater.ts";
import type {
  ProcKillMsg,
  ProcListReqMsg,
  ProcListResMsg,
  ProcProcessEntry,
  V8ProcSignal,
} from "../../protocol/src/v8-types.ts";

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

const HEX_64_RE = /^[0-9a-f]{64}$/i;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toBuffer(data: string | Uint8Array): Buffer {
  return typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
}

/** Deterministic JSON with recursively sorted object keys (for signing). */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

function timingSafeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = aHex.trim().toLowerCase();
  const b = bHex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b) || a.length !== b.length || a.length % 2 !== 0) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function detectHostPlatform(): "linux" | "windows" | "macos" {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return "linux";
}

// ---------------------------------------------------------------------------
// 1. HostSupervisorEngine — child lifecycle, backoff & crash circuit breaker
// ---------------------------------------------------------------------------

export type HostSupervisorState = "stopped" | "starting" | "running" | "degraded" | "cooldown";

export type SupervisorExitReason = "early_exit" | "short_exit" | "crash" | "planned" | "stopped" | "spawn_failed" | "unknown";

export interface SupervisedChildHandle {
  pid?: number;
  kill?: (signal?: string) => void;
  onExit?: (cb: (code: number | null, signal: string | null) => void) => void;
}

export type ChildFactory = () => SupervisedChildHandle;

export interface SupervisorCommandSpec {
  cmd: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface SupervisorEvent {
  name: string;
  from: HostSupervisorState;
  to: HostSupervisorState;
  at: number;
  reason: string;
  backoffMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  message?: string;
}

export interface SupervisorSnapshot {
  name: string;
  state: HostSupervisorState;
  pid?: number;
  startedAt?: number;
  uptimeMs: number;
  restartCount: number;
  backoffAttempt: number;
  crashesInWindow: number;
  nextRetryAt?: number;
  cooldownUntil?: number;
  lastExitCode?: number | null;
  lastExitSignal?: string | null;
  lastExitReason?: SupervisorExitReason | string;
  lastError?: string;
}

export interface HostSupervisorOptions {
  /** First restart delay (default 3000 ms, blueprint `3s x 2^n`). */
  baseBackoffMs?: number;
  /** Restart delay cap (default 120000 ms). */
  maxBackoffMs?: number;
  backoffFactor?: number;
  /** Run this long and the backoff/crash counters reset (default 120000 ms). */
  healthyRunMs?: number;
  /** Exits faster than this are classified `early_exit` (default 10000 ms). */
  earlyExitMs?: number;
  /** Crashes inside the window that open the circuit breaker (default 5). */
  crashThreshold?: number;
  /** Sliding crash window (default 600000 ms = 10 min). */
  crashWindowMs?: number;
  /** Circuit-breaker hold once tripped (default 600000 ms = 10 min). */
  cooldownMs?: number;
  /** Restart automatically when a cooldown expires (default true). */
  autoRestartAfterCooldown?: boolean;
  /** Exit codes treated as planned (no backoff, no crash counting). */
  plannedExitCodes?: number[];
  /** Default real-process command for children registered without a factory. */
  command?: SupervisorCommandSpec;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  onEvent?: (e: SupervisorEvent) => void;
}

/** Exponential backoff: `min(max, base * factor^attempt)`. Pure & exported for tests. */
export function computeBackoffMs(
  attempt: number,
  opts?: { baseBackoffMs?: number; maxBackoffMs?: number; backoffFactor?: number },
): number {
  const base = Math.max(0, opts?.baseBackoffMs ?? 3_000);
  const max = Math.max(base, opts?.maxBackoffMs ?? 120_000);
  const factor = Math.max(1, opts?.backoffFactor ?? 2);
  const n = Math.max(0, Math.floor(attempt));
  return Math.min(max, Math.round(base * factor ** n));
}

interface ChildRecord {
  name: string;
  factory?: ChildFactory;
  state: HostSupervisorState;
  handle?: SupervisedChildHandle;
  pid?: number;
  startedAt?: number;
  restartCount: number;
  backoffAttempt: number;
  crashes: number[];
  timer?: unknown;
  stopping: boolean;
  nextRetryAt?: number;
  cooldownUntil?: number;
  lastExitCode?: number | null;
  lastExitSignal?: string | null;
  lastExitReason?: SupervisorExitReason | string;
  lastError?: string;
}

export class HostSupervisorEngine {
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly backoffFactor: number;
  private readonly healthyRunMs: number;
  private readonly earlyExitMs: number;
  private readonly crashThreshold: number;
  private readonly crashWindowMs: number;
  private readonly cooldownMs: number;
  private readonly autoRestartAfterCooldown: boolean;
  private readonly plannedExitCodes: ReadonlySet<number>;
  private readonly defaultCommand?: SupervisorCommandSpec;
  private readonly now: () => number;
  private readonly scheduleFn: (fn: () => void, ms: number) => unknown;
  private readonly cancelFn: (handle: unknown) => void;
  private readonly onEvent?: (e: SupervisorEvent) => void;

  private readonly children = new Map<string, ChildRecord>();
  private readonly events: SupervisorEvent[] = [];

  constructor(opts: HostSupervisorOptions = {}) {
    this.baseBackoffMs = Math.max(0, opts.baseBackoffMs ?? 3_000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, opts.maxBackoffMs ?? 120_000);
    this.backoffFactor = Math.max(1, opts.backoffFactor ?? 2);
    this.healthyRunMs = Math.max(0, opts.healthyRunMs ?? 120_000);
    this.earlyExitMs = Math.max(0, opts.earlyExitMs ?? 10_000);
    this.crashThreshold = Math.max(1, Math.floor(opts.crashThreshold ?? 5));
    this.crashWindowMs = Math.max(1, opts.crashWindowMs ?? 600_000);
    this.cooldownMs = Math.max(0, opts.cooldownMs ?? 600_000);
    this.autoRestartAfterCooldown = opts.autoRestartAfterCooldown ?? true;
    this.plannedExitCodes = new Set(opts.plannedExitCodes ?? []);
    this.defaultCommand = opts.command;
    this.now = opts.now ?? (() => Date.now());
    this.scheduleFn =
      opts.schedule ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        if (typeof t.unref === "function") t.unref();
        return t;
      });
    this.cancelFn = opts.cancel ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.onEvent = opts.onEvent;
  }

  registerChild(name: string, factory?: ChildFactory): void {
    const existing = this.children.get(name);
    if (existing) {
      existing.factory = factory ?? existing.factory;
      return;
    }
    this.children.set(name, {
      name,
      factory,
      state: "stopped",
      restartCount: 0,
      backoffAttempt: 0,
      crashes: [],
      stopping: false,
    });
  }

  /** Convenience: a factory backed by a real `child_process.spawn`. */
  static commandFactory(spec: SupervisorCommandSpec): ChildFactory {
    return () => {
      const child = spawn(spec.cmd, spec.args ?? [], {
        cwd: spec.cwd,
        env: spec.env ? { ...process.env, ...spec.env } : process.env,
        stdio: "ignore",
      });
      child.on("error", () => {});
      return {
        pid: child.pid,
        kill: (signal?: string) => {
          try {
            child.kill(signal as NodeJS.Signals | undefined);
          } catch {
            /* already gone */
          }
        },
        onExit: (cb) => {
          child.once("exit", (code, signal) => cb(code, signal));
        },
      };
    };
  }

  getState(name: string): HostSupervisorState {
    return this.mustGet(name).state;
  }

  getSnapshot(name: string): SupervisorSnapshot {
    return this.snapshot(this.mustGet(name));
  }

  listSnapshots(): SupervisorSnapshot[] {
    return [...this.children.values()].map((r) => this.snapshot(r));
  }

  getEvents(): readonly SupervisorEvent[] {
    return this.events;
  }

  /** Start a stopped child. Idempotent while starting/running/degraded. */
  start(name: string): SupervisorSnapshot {
    const rec = this.mustGet(name);
    if (rec.state === "starting" || rec.state === "running") return this.snapshot(rec);
    if (rec.state === "degraded") return this.snapshot(rec); // backoff timer will relaunch
    if (rec.state === "cooldown") {
      rec.lastError = "cooldown_active";
      return this.snapshot(rec);
    }
    this.launch(rec, "start");
    return this.snapshot(rec);
  }

  /** Stop a child. Safe to call repeatedly (double-signal safe). */
  stop(name: string): SupervisorSnapshot {
    const rec = this.mustGet(name);
    if (rec.state === "stopped" && rec.stopping) return this.snapshot(rec);
    rec.stopping = true;
    this.clearTimer(rec);
    const handle = rec.handle;
    rec.handle = undefined;
    rec.pid = undefined;
    rec.startedAt = undefined;
    rec.nextRetryAt = undefined;
    rec.cooldownUntil = undefined;
    if (handle?.kill) {
      try {
        handle.kill("TERM");
      } catch {
        /* ignore */
      }
    }
    this.transition(rec, "stopped", "planned_stop");
    return this.snapshot(rec);
  }

  stopAll(): SupervisorSnapshot[] {
    return [...this.children.keys()].map((n) => this.stop(n));
  }

  /** Operator-forced restart: bypasses cooldown and resets counters. */
  forceRestart(name: string): SupervisorSnapshot {
    const rec = this.mustGet(name);
    this.clearTimer(rec);
    const handle = rec.handle;
    rec.handle = undefined;
    rec.pid = undefined;
    if (handle?.kill) {
      try {
        handle.kill("TERM");
      } catch {
        /* ignore */
      }
    }
    rec.crashes = [];
    rec.backoffAttempt = 0;
    rec.stopping = false;
    rec.cooldownUntil = undefined;
    rec.nextRetryAt = undefined;
    this.transition(rec, "stopped", "force_restart");
    this.launch(rec, "force_restart");
    return this.snapshot(rec);
  }

  /** Health probe reported degradation without an exit (running -> degraded). */
  markDegraded(name: string, reason = "health_degraded"): SupervisorSnapshot {
    const rec = this.mustGet(name);
    if (rec.state === "running") this.transition(rec, "degraded", reason);
    return this.snapshot(rec);
  }

  markRunning(name: string, reason = "health_recovered"): SupervisorSnapshot {
    const rec = this.mustGet(name);
    if (rec.state === "degraded" && !rec.nextRetryAt) this.transition(rec, "running", reason);
    return this.snapshot(rec);
  }

  /**
   * Record a child exit (also wired automatically from handle.onExit).
   * Deterministic pure state transition apart from the injected scheduler.
   */
  handleExit(
    name: string,
    exit: { code?: number | null; signal?: string | null; reason?: SupervisorExitReason | string } = {},
  ): SupervisorSnapshot {
    const rec = this.mustGet(name);
    const code = exit.code ?? null;
    const signal = exit.signal ?? null;
    const now = this.now();
    const uptime = rec.startedAt !== undefined ? Math.max(0, now - rec.startedAt) : 0;

    rec.handle = undefined;
    rec.pid = undefined;
    rec.startedAt = undefined;
    rec.lastExitCode = code;
    rec.lastExitSignal = signal;

    const planned =
      rec.stopping ||
      exit.reason === "planned" ||
      (code !== null && this.plannedExitCodes.has(code));

    if (rec.state === "stopped" && rec.stopping) return this.snapshot(rec);

    if (planned) {
      rec.lastExitReason = "planned";
      this.clearTimer(rec);
      rec.nextRetryAt = undefined;
      rec.cooldownUntil = undefined;
      this.transition(rec, "stopped", "planned_exit", { exitCode: code, signal });
      return this.snapshot(rec);
    }

    // Healthy run: a long-lived child that finally exits resets the ladder.
    if (uptime >= this.healthyRunMs) {
      rec.backoffAttempt = 0;
      rec.crashes = [];
    }

    const derived: SupervisorExitReason =
      exit.reason === "early_exit" || exit.reason === "short_exit" || exit.reason === "crash"
        ? exit.reason
        : uptime < this.earlyExitMs
          ? "early_exit"
          : "short_exit";
    rec.lastExitReason = derived;
    rec.restartCount += 1;

    rec.crashes.push(now);
    this.pruneCrashes(rec, now);

    if (rec.crashes.length >= this.crashThreshold) {
      this.enterCooldown(rec, derived, code, signal);
      return this.snapshot(rec);
    }

    const backoffMs = computeBackoffMs(rec.backoffAttempt, {
      baseBackoffMs: this.baseBackoffMs,
      maxBackoffMs: this.maxBackoffMs,
      backoffFactor: this.backoffFactor,
    });
    rec.backoffAttempt += 1;
    this.transition(rec, "degraded", derived, { backoffMs, exitCode: code, signal });
    this.scheduleRetry(rec, backoffMs);
    return this.snapshot(rec);
  }

  // -- internals ------------------------------------------------------------

  private mustGet(name: string): ChildRecord {
    const rec = this.children.get(name);
    if (!rec) throw new Error(`unknown supervised child: ${name}`);
    return rec;
  }

  private snapshot(rec: ChildRecord): SupervisorSnapshot {
    const now = this.now();
    this.pruneCrashes(rec, now);
    return {
      name: rec.name,
      state: rec.state,
      ...(rec.pid !== undefined ? { pid: rec.pid } : {}),
      ...(rec.startedAt !== undefined ? { startedAt: rec.startedAt } : {}),
      uptimeMs: rec.startedAt !== undefined ? Math.max(0, now - rec.startedAt) : 0,
      restartCount: rec.restartCount,
      backoffAttempt: rec.backoffAttempt,
      crashesInWindow: rec.crashes.length,
      ...(rec.nextRetryAt !== undefined ? { nextRetryAt: rec.nextRetryAt } : {}),
      ...(rec.cooldownUntil !== undefined ? { cooldownUntil: rec.cooldownUntil } : {}),
      ...(rec.lastExitCode !== undefined ? { lastExitCode: rec.lastExitCode } : {}),
      ...(rec.lastExitReason !== undefined ? { lastExitReason: rec.lastExitReason } : {}),
      ...(rec.lastError ? { lastError: rec.lastError } : {}),
    };
  }

  private pruneCrashes(rec: ChildRecord, now: number): void {
    const cutoff = now - this.crashWindowMs;
    rec.crashes = rec.crashes.filter((t) => t > cutoff);
  }

  private transition(
    rec: ChildRecord,
    to: HostSupervisorState,
    reason: string,
    extra?: { backoffMs?: number; exitCode?: number | null; signal?: string | null; message?: string },
  ): void {
    const from = rec.state;
    rec.state = to;
    const event: SupervisorEvent = {
      name: rec.name,
      from,
      to,
      at: this.now(),
      reason,
      ...(extra?.backoffMs !== undefined ? { backoffMs: extra.backoffMs } : {}),
      ...(extra?.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
      ...(extra?.signal !== undefined ? { signal: extra.signal } : {}),
      ...(extra?.message ? { message: extra.message } : {}),
    };
    this.events.push(event);
    this.onEvent?.(event);
  }

  private factoryFor(rec: ChildRecord): ChildFactory {
    if (rec.factory) return rec.factory;
    if (this.defaultCommand) return HostSupervisorEngine.commandFactory(this.defaultCommand);
    throw new Error(`no spawn factory registered for child: ${rec.name}`);
  }

  private launch(rec: ChildRecord, reason: string): void {
    rec.stopping = false;
    rec.nextRetryAt = undefined;
    rec.cooldownUntil = undefined;
    this.transition(rec, "starting", reason);
    let handle: SupervisedChildHandle;
    try {
      handle = this.factoryFor(rec)();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      rec.lastError = message;
      rec.lastExitReason = "spawn_failed";
      const backoffMs = computeBackoffMs(rec.backoffAttempt, {
        baseBackoffMs: this.baseBackoffMs,
        maxBackoffMs: this.maxBackoffMs,
        backoffFactor: this.backoffFactor,
      });
      rec.backoffAttempt += 1;
      rec.restartCount += 1;
      this.transition(rec, "degraded", "spawn_failed", { backoffMs, message });
      this.scheduleRetry(rec, backoffMs);
      return;
    }
    rec.handle = handle;
    rec.pid = handle.pid;
    rec.lastError = undefined;
    if (handle.onExit) {
      handle.onExit((code, signal) => {
        if (rec.handle !== handle) return; // stale handle from a previous launch
        this.handleExit(rec.name, { code, signal });
      });
    }
    rec.startedAt = this.now();
    this.transition(rec, "running", reason);
  }

  private scheduleRetry(rec: ChildRecord, backoffMs: number): void {
    this.clearTimer(rec);
    rec.nextRetryAt = this.now() + backoffMs;
    rec.timer = this.scheduleFn(() => {
      rec.timer = undefined;
      rec.nextRetryAt = undefined;
      if (rec.stopping || rec.state !== "degraded") return;
      this.launch(rec, "backoff_retry");
    }, backoffMs);
  }

  private enterCooldown(
    rec: ChildRecord,
    reason: string,
    code: number | null,
    signal: string | null,
  ): void {
    this.clearTimer(rec);
    rec.cooldownUntil = this.now() + this.cooldownMs;
    this.transition(rec, "cooldown", "crash_threshold", { exitCode: code, signal, message: reason });
    rec.timer = this.scheduleFn(() => {
      rec.timer = undefined;
      if (rec.stopping || rec.state !== "cooldown") return;
      rec.cooldownUntil = undefined;
      rec.crashes = [];
      rec.backoffAttempt = 0;
      this.transition(rec, "stopped", "cooldown_expired");
      if (this.autoRestartAfterCooldown) this.launch(rec, "cooldown_expired");
    }, this.cooldownMs);
  }

  private clearTimer(rec: ChildRecord): void {
    if (rec.timer !== undefined) {
      this.cancelFn(rec.timer);
      rec.timer = undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// 2. HealthdRpcAuth — HMAC-SHA256 loopback /healthd/* verifier
// ---------------------------------------------------------------------------

export type HealthdMethod = "report" | "config";
export type HealthdRejection = "missing_signature" | "invalid_signature" | "stale_timestamp" | "replayed_nonce" | "missing_nonce" | "unauthorized_method" | "peer_not_found";

export interface HealthdVerifyInput {
  /** "report" | "config" (path suffix) or the full path. */
  method: string;
  /** Raw request body (string or bytes) — bound into the signature. */
  body: string | Uint8Array;
  /** Epoch ms embedded by the signer. */
  timestamp: number;
  /** One-shot nonce (hex). */
  nonce: string;
  /** Hex or base64 HMAC-SHA256 signature. */
  signature: string;
  /** Optional peer image-path allowlist (UU `image_path_unavailable` analog). */
  peerImagePath?: string;
}

export interface HealthdVerifyResult {
  ok: boolean;
  reason?: HealthdRejection | "ok";
  method?: HealthdMethod;
}

export interface HealthdRpcAuthOptions {
  /** Per-boot 256-bit secret shared by hostd/healthd/agent (never persisted/logged). */
  secret: string | Uint8Array;
  /** Acceptable clock skew (default ±30000 ms). */
  windowMs?: number;
  /** Remember nonces this long (default = window). */
  nonceTtlMs?: number;
  now?: () => number;
  randomNonce?: () => string;
  /** Allowed peer image paths; when set, matching is mandatory. */
  allowedPeerImagePaths?: string[];
}

/** Canonical bytes that get signed: method | timestamp | nonce | sha256(body). */
export function healthdSigningPayload(method: string, timestamp: number, nonce: string, body: string | Uint8Array): string {
  const bodyHash = computeSha256Hex(toBuffer(body));
  return `yoyo-healthd-v8|${method}|${timestamp}|${nonce}|${bodyHash}`;
}

export function signHealthdRequest(
  secret: string | Uint8Array,
  input: { method: string; body: string | Uint8Array; timestamp: number; nonce: string },
): string {
  const payload = healthdSigningPayload(input.method, input.timestamp, input.nonce, input.body);
  return crypto.createHmac("sha256", toBuffer(secret)).update(payload, "utf8").digest("hex");
}

export function normalizeHealthdMethod(method: string): HealthdMethod | null {
  const m = method.trim().toLowerCase();
  if (m === "report" || m.endsWith("/healthd/report")) return "report";
  if (m === "config" || m.endsWith("/healthd/config")) return "config";
  return null;
}

export class HealthdRpcAuth {
  readonly windowMs: number;
  private readonly secret: Buffer;
  private readonly nonceTtlMs: number;
  private readonly now: () => number;
  private readonly randomNonceFn: () => string;
  private readonly allowedPeerImagePaths?: string[];
  private readonly seenNonces = new Map<string, number>();

  constructor(opts: HealthdRpcAuthOptions) {
    if (!opts.secret || (typeof opts.secret === "string" && opts.secret.length === 0)) {
      throw new Error("HealthdRpcAuth requires a non-empty secret");
    }
    this.secret = toBuffer(opts.secret);
    this.windowMs = Math.max(1_000, opts.windowMs ?? 30_000);
    this.nonceTtlMs = Math.max(this.windowMs, opts.nonceTtlMs ?? this.windowMs);
    this.now = opts.now ?? (() => Date.now());
    this.randomNonceFn = opts.randomNonce ?? (() => crypto.randomBytes(16).toString("hex"));
    this.allowedPeerImagePaths = opts.allowedPeerImagePaths;
  }

  newNonce(): string {
    return this.randomNonceFn();
  }

  /** Lower-level signer used by the healthd client side. */
  sign(input: { method: string; body: string | Uint8Array; timestamp?: number; nonce?: string }): {
    signature: string;
    timestamp: number;
    nonce: string;
  } {
    const timestamp = input.timestamp ?? this.now();
    const nonce = input.nonce ?? this.randomNonceFn();
    return { signature: signHealthdRequest(this.secret, { method: input.method, body: input.body, timestamp, nonce }), timestamp, nonce };
  }

  verify(input: HealthdVerifyInput): HealthdVerifyResult {
    const normalized = normalizeHealthdMethod(input.method);
    if (!normalized) return { ok: false, reason: "unauthorized_method" };

    if (this.allowedPeerImagePaths && this.allowedPeerImagePaths.length > 0) {
      if (!input.peerImagePath || !this.allowedPeerImagePaths.includes(input.peerImagePath)) {
        return { ok: false, reason: "peer_not_found", method: normalized };
      }
    }

    if (!input.nonce || typeof input.nonce !== "string") {
      return { ok: false, reason: "missing_nonce", method: normalized };
    }
    if (!input.signature || typeof input.signature !== "string") {
      return { ok: false, reason: "missing_signature", method: normalized };
    }
    if (!Number.isFinite(input.timestamp)) {
      return { ok: false, reason: "stale_timestamp", method: normalized };
    }

    const now = this.now();
    if (Math.abs(now - input.timestamp) > this.windowMs) {
      return { ok: false, reason: "stale_timestamp", method: normalized };
    }

    const expected = signHealthdRequest(this.secret, {
      method: input.method,
      body: input.body,
      timestamp: input.timestamp,
      nonce: input.nonce,
    });
    const provided = decodeSignatureHex(input.signature);
    if (!provided || !timingSafeHexEqual(provided, expected)) {
      return { ok: false, reason: "invalid_signature", method: normalized };
    }

    this.pruneNonces(now);
    if (this.seenNonces.has(input.nonce)) {
      return { ok: false, reason: "replayed_nonce", method: normalized };
    }
    this.seenNonces.set(input.nonce, now + this.nonceTtlMs);
    return { ok: true, reason: "ok", method: normalized };
  }

  private pruneNonces(now: number): void {
    for (const [nonce, expiresAt] of this.seenNonces) {
      if (expiresAt <= now) this.seenNonces.delete(nonce);
    }
  }
}

function decodeSignatureHex(signature: string): string | null {
  const s = signature.trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return s.toLowerCase();
  // Tolerate base64 signatures (64 hex chars == 32 bytes == 44 base64 chars).
  try {
    const buf = Buffer.from(s, "base64");
    if (buf.byteLength === 32) return buf.toString("hex");
  } catch {
    /* fall through */
  }
  return null;
}

// ---------------------------------------------------------------------------
// 3. RedactedCrashReporter — PII-scrubbed, bounded crash bundles
// ---------------------------------------------------------------------------

export const CRASH_REDACTED = "[REDACTED]";

export interface CrashBundleInput {
  component?: string;
  message?: string;
  error?: unknown;
  stack?: string;
  breadcrumbs?: string[];
  context?: Record<string, unknown>;
  exitCode?: number | null;
  signal?: string | null;
}

export interface CrashBundle {
  id: string;
  component: string;
  at: number;
  message: string;
  stack?: string;
  errorName?: string;
  breadcrumbs: string[];
  context: Record<string, unknown>;
  exitCode?: number | null;
  signal?: string | null;
  redacted: true;
  /** SHA-256 of the canonical redacted payload (tamper evidence). */
  digest: string;
}

export interface RedactedCrashReporterOptions {
  /** Directory for persisted bundles; omit for in-memory only. */
  dir?: string;
  /** Keep at most N bundles on disk/memory (default 5, blueprint). */
  maxBundles?: number;
  /** Per-bundle byte cap (default 256 KiB, blueprint). */
  maxBytesPerBundle?: number;
  now?: () => number;
  idFactory?: () => string;
  maxBreadcrumbs?: number;
}

const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|pwd|credential|api[_-]?key|auth|session|cookie|private[_-]?key|access[_-]?key|refresh|bearer|pin\b|totp|otp|ssn|card|iban|bank|vault|dsn)/i;

const REDACTION_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  // URLs embedding credentials (user:pass@host).
  { re: /([a-z][a-z0-9+.-]{0,24}:\/\/)[^\s/:@]+:[^\s/@]+@/gi, replacement: `$1${CRASH_REDACTED}@` },
  // PEM / OpenSSH private keys (whole block).
  { re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g, replacement: CRASH_REDACTED },
  // Bearer tokens & Authorization headers.
  { re: /\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, replacement: `Bearer ${CRASH_REDACTED}` },
  { re: /\b((?:authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|token|password|passwd|pwd|secret|credential|pin|totp|dsn)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}&:]+)/gi, replacement: `$1${CRASH_REDACTED}` },
  // JWTs.
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: CRASH_REDACTED },
  // Emails.
  { re: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}\b/g, replacement: CRASH_REDACTED },
  // IPv4 addresses (IP secrets).
  { re: /\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b/g, replacement: CRASH_REDACTED },
  // Long opaque tokens / hex & base64 secrets (>= 32 chars).
  { re: /\b[0-9a-fA-F]{32,}\b/g, replacement: CRASH_REDACTED },
  { re: /\b[A-Za-z0-9+/]{40,}={0,2}\b/g, replacement: CRASH_REDACTED },
  // Windows product-key-like / long dash groups.
  { re: /\b(?:[A-Za-z0-9]{5}-){3,}[A-Za-z0-9]{5,}\b/g, replacement: CRASH_REDACTED },
];

/** Recursively redact a value: sensitive keys wholesale, strings by pattern. */
export function redactCrashValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return CRASH_REDACTED;
  if (typeof value === "string") return redactCrashString(value);
  if (Array.isArray(value)) return value.map((v) => redactCrashValue(v, depth + 1));
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactCrashString(value.message),
      ...(value.stack ? { stack: redactCrashString(value.stack) } : {}),
    };
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? CRASH_REDACTED : redactCrashValue(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  return redactCrashString(String(value));
}

export function redactCrashString(input: string): string {
  // Fast paths keep pathological inputs (multi-MB stacks/blobs) linear:
  // cap the scanned text first, then run the pattern battery once.
  const SCAN_CAP = 64 * 1024;
  const capped = input.length > SCAN_CAP ? `${input.slice(0, SCAN_CAP)}\n[truncated]` : input;
  let out = capped;
  for (const { re, replacement } of REDACTION_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export class RedactedCrashReporter {
  readonly maxBundles: number;
  readonly maxBytesPerBundle: number;
  private readonly dir?: string;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly maxBreadcrumbs: number;
  private bundles: CrashBundle[] = [];

  constructor(opts: RedactedCrashReporterOptions = {}) {
    this.dir = opts.dir;
    this.maxBundles = Math.max(1, opts.maxBundles ?? 5);
    this.maxBytesPerBundle = Math.max(1024, opts.maxBytesPerBundle ?? 256 * 1024);
    this.now = opts.now ?? (() => Date.now());
    this.idFactory = opts.idFactory ?? (() => `${this.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`);
    this.maxBreadcrumbs = Math.max(0, opts.maxBreadcrumbs ?? 50);
  }

  getBundles(): readonly CrashBundle[] {
    return this.bundles;
  }

  /** Build a redacted bundle in memory (no I/O). */
  capture(input: CrashBundleInput): CrashBundle {
    const at = this.now();
    const errObj = input.error instanceof Error ? input.error : undefined;
    const rawMessage =
      input.message ??
      (errObj ? errObj.message : input.error !== undefined ? String(input.error) : "crash");
    const rawStack = input.stack ?? errObj?.stack;
    const breadcrumbs = (input.breadcrumbs ?? []).slice(-this.maxBreadcrumbs).map((b) => this.truncate(redactCrashString(String(b))));
    const context = (redactCrashValue(input.context ?? {}) as Record<string, unknown>) ?? {};

    const draft = {
      component: redactCrashString(input.component ?? "yoyo-hostd"),
      at,
      message: this.truncate(redactCrashString(rawMessage)),
      ...(rawStack ? { stack: this.truncate(redactCrashString(rawStack)) } : {}),
      ...(errObj ? { errorName: errObj.name } : {}),
      breadcrumbs,
      context,
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };

    const payload = stableStringify(draft);
    const digest = computeSha256Hex(Buffer.from(payload, "utf8"));
    const bundle: CrashBundle = { id: this.idFactory(), ...draft, redacted: true, digest };

    this.bundles.push(bundle);
    if (this.bundles.length > this.maxBundles) {
      this.bundles.splice(0, this.bundles.length - this.maxBundles);
    }
    return bundle;
  }

  /** Capture + persist (bounded ring on disk). Returns the bundle + path when written. */
  async report(input: CrashBundleInput): Promise<{ bundle: CrashBundle; path?: string }> {
    const bundle = this.capture(input);
    if (!this.dir) return { bundle };
    await fsp.mkdir(this.dir, { recursive: true });
    const file = path.join(this.dir, `crash-${bundle.id}.json`);
    let body = JSON.stringify(bundle, null, 2);
    if (Buffer.byteLength(body, "utf8") > this.maxBytesPerBundle) {
      body = this.shrinkToFit(bundle);
    }
    await fsp.writeFile(file, body, { mode: 0o600 });
    await this.pruneDir();
    return { bundle, path: file };
  }

  /** node:process uncaughtException/unhandledRejection bridge (report, never swallow). */
  reportError(error: unknown, extra?: Partial<CrashBundleInput>): CrashBundle {
    return this.capture({
      component: extra?.component ?? "yoyo-hostd",
      message: extra?.message ?? "uncaught error",
      error,
      stack: extra?.stack,
      breadcrumbs: extra?.breadcrumbs,
      context: extra?.context,
      exitCode: extra?.exitCode ?? 1,
      signal: extra?.signal,
    });
  }

  private truncate(s: string): string {
    const max = Math.min(this.maxBytesPerBundle, 16 * 1024);
    return s.length > max ? `${s.slice(0, max)}\n[truncated]` : s;
  }

  private shrinkToFit(bundle: CrashBundle): string {
    const slim: CrashBundle = {
      ...bundle,
      stack: bundle.stack ? bundle.stack.slice(0, 2048) : undefined,
      breadcrumbs: bundle.breadcrumbs.slice(-10),
      context: {},
    };
    let body = JSON.stringify(slim, null, 2);
    const max = this.maxBytesPerBundle;
    if (Buffer.byteLength(body, "utf8") > max) {
      body = body.slice(0, max);
    }
    return body;
  }

  private async pruneDir(): Promise<void> {
    if (!this.dir) return;
    let entries: string[];
    try {
      entries = await fsp.readdir(this.dir);
    } catch {
      return;
    }
    const crashFiles = entries.filter((e) => e.startsWith("crash-") && e.endsWith(".json")).sort();
    const excess = crashFiles.length - this.maxBundles;
    for (let i = 0; i < excess; i++) {
      await fsp.rm(path.join(this.dir, crashFiles[i]!), { force: true }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// 4. RemoteProcessManager — proc.list / guarded proc.kill
// ---------------------------------------------------------------------------

export type ProcKillRejection =
  | "protected_pid"
  | "self_pid"
  | "system_process"
  | "protected_component"
  | "not_found"
  | "invalid_signal"
  | "permission_denied";

export interface ProcKillResult {
  ok: boolean;
  pid: number;
  signal?: V8ProcSignal;
  reason?: ProcKillRejection;
  message: string;
}

export interface ProcessLister {
  list(): ProcProcessEntry[];
}

export type ProcessKiller = (pid: number, signal: V8ProcSignal) => void;

/** OS system images that must never be killed remotely (basename, lowercase). */
export const PROTECTED_SYSTEM_PROCESS_NAMES: readonly string[] = [
  "system",
  "registry",
  "smss.exe",
  "csrss.exe",
  "wininit.exe",
  "winlogon.exe",
  "services.exe",
  "lsass.exe",
  "lsm.exe",
  "spoolsv.exe",
  "explorer.exe",
  "dwm.exe",
  "fontdrvhost.exe",
  "sihost.exe",
  "taskhost.exe",
  "taskhostw.exe",
  "taskeng.exe",
  "ctfmon.exe",
  "conhost.exe",
  "init",
  "systemd",
  "kernel_task",
  "launchd",
  "windowserver",
  "loginwindow",
  "kthreadd",
  "kworker",
  "ksoftirqd",
  "migration",
  "idle",
  "swapper",
  "system idle process",
];

const PROTECTED_SET = new Set(PROTECTED_SYSTEM_PROCESS_NAMES.map((n) => n.toLowerCase()));

export function isProtectedSystemProcess(name: string): boolean {
  const base = name.trim().toLowerCase().split(/[\\/]/).pop() ?? "";
  return PROTECTED_SET.has(base) || PROTECTED_SET.has(name.trim().toLowerCase());
}

/** Default /proc + `ps` based lister (documented OS APIs only). */
export function defaultProcessLister(platform: string = process.platform): ProcessLister {
  return {
    list(): ProcProcessEntry[] {
      try {
        if (platform === "win32") return listWindowsProcesses();
        if (platform === "darwin") return listPosixProcesses(["ps", ["-Ao", "pid=,ppid=,%cpu=,rss=,user=,comm="]]);
        return listLinuxProcesses();
      } catch {
        return [];
      }
    },
  };
}

function listLinuxProcesses(): ProcProcessEntry[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return listPosixProcesses(["ps", ["-eo", "pid=,ppid=,%cpu=,rss=,user=,comm="]]);
  }
  const out: ProcProcessEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const open = stat.indexOf("(");
      const comm = open >= 0 && close > open ? stat.slice(open + 1, close) : `pid-${pid}`;
      const rest = stat.slice(close + 2).split(/\s+/);
      const ppid = Number(rest[1] ?? 0);
      let memMb: number | undefined;
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        const m = /VmRSS:\s*(\d+)\s*kB/.exec(status);
        if (m) memMb = Math.round(Number(m[1]) / 1024);
      } catch {
        /* optional */
      }
      out.push({ pid, name: comm, ...(ppid ? { ppid } : {}), ...(memMb !== undefined ? { memMb } : {}) });
    } catch {
      /* process exited mid-scan */
    }
  }
  return out.sort((a, b) => a.pid - b.pid);
}

function listPosixProcesses([cmd, args]: [string, string[]]): ProcProcessEntry[] {
  const stdout = execFileSync(cmd, args, { encoding: "utf8", timeout: 10_000 });
  const out: ProcProcessEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const cpuPct = Number(m[3]);
    const rssKb = Number(m[4]);
    const user = m[5]!;
    const comm = m[6]!.trim();
    const base = comm.split(/[\\/]/).pop() ?? comm;
    out.push({
      pid,
      name: base,
      ...(ppid ? { ppid } : {}),
      ...(Number.isFinite(cpuPct) ? { cpuPct: Math.max(0, Math.min(100, cpuPct)) } : {}),
      ...(Number.isFinite(rssKb) ? { memMb: Math.round(rssKb / 1024) } : {}),
      user,
    });
  }
  return out.sort((a, b) => a.pid - b.pid);
}

function listWindowsProcesses(): ProcProcessEntry[] {
  const script =
    "Get-CimInstance Win32_Process | ForEach-Object { \"{0}|{1}|{2}|{3}MB\" -f $_.ProcessId,$_.ParentProcessId,$_.Name,$_.WorkingSetSize }";
  const stdout = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 15_000,
  });
  const out: ProcProcessEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\d+)\|(\d+)\|(.+)\|([\d.]+)MB$/.exec(line.trim());
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const wsMb = Number(m[4]);
    out.push({
      pid,
      name: m[3]!,
      ...(ppid ? { ppid } : {}),
      ...(Number.isFinite(wsMb) ? { memMb: Math.round(wsMb) } : {}),
    });
  }
  return out.sort((a, b) => a.pid - b.pid);
}

export function defaultProcessKiller(platform: string = process.platform): ProcessKiller {
  return (pid, signal) => {
    if (platform === "win32") {
      // Windows has no POSIX signals; TERM/INT/HUP map to TerminateProcess via
      // taskkill, KILL forces /F. All other signals degrade to TERM.
      const force = signal === "KILL";
      execFileSync("taskkill", ["/PID", String(pid), ...(force ? ["/F"] : [])], { timeout: 10_000 });
      return;
    }
    process.kill(pid, signal);
  };
}

export interface RemoteProcessManagerOptions {
  lister?: ProcessLister;
  killer?: ProcessKiller;
  selfPid?: number;
  now?: () => number;
  /** Extra PIDs that must never be killed (hostd / agent / healthd). */
  protectedPids?: number[];
  /** Extra protected image basenames (lowercase compared). */
  protectedNames?: string[];
  platform?: string;
  maxProcesses?: number;
}

export class RemoteProcessManager {
  private readonly lister: ProcessLister;
  private readonly killer: ProcessKiller;
  private readonly selfPid: number;
  private readonly now: () => number;
  private readonly protectedPids: ReadonlySet<number>;
  private readonly extraProtectedNames: ReadonlySet<string>;
  private readonly maxProcesses: number;
  private cache: ProcProcessEntry[] | null = null;

  constructor(opts: RemoteProcessManagerOptions = {}) {
    const platform = opts.platform ?? process.platform;
    this.lister = opts.lister ?? defaultProcessLister(platform);
    this.killer = opts.killer ?? defaultProcessKiller(platform);
    this.selfPid = opts.selfPid ?? process.pid;
    this.now = opts.now ?? (() => Date.now());
    this.protectedPids = new Set(opts.protectedPids ?? []);
    this.extraProtectedNames = new Set((opts.protectedNames ?? []).map((n) => n.toLowerCase()));
    this.maxProcesses = Math.max(1, opts.maxProcesses ?? 1024);
  }

  /** Handle `proc.list.req` -> `proc.list.res` (filter + cap + sort by pid). */
  handleListReq(req: ProcListReqMsg): ProcListResMsg {
    const all = this.listProcesses();
    const needle = req.filter?.trim().toLowerCase();
    const filtered = needle
      ? all.filter((p) => p.name.toLowerCase().includes(needle) || String(p.pid) === needle)
      : all;
    const sorted = [...filtered].sort((a, b) => a.pid - b.pid);
    const truncated = sorted.length > this.maxProcesses;
    return {
      v: 1,
      type: "proc.list.res",
      roomId: req.roomId,
      processes: sorted.slice(0, this.maxProcesses),
      ...(truncated ? { truncated: true } : {}),
      timestamp: this.now(),
    };
  }

  listProcesses(): ProcProcessEntry[] {
    try {
      const raw = this.lister.list();
      this.cache = raw;
      return raw;
    } catch {
      return this.cache ?? [];
    }
  }

  /** Guard evaluation without side effects (shared by kill + tests). */
  checkKillable(pid: number, known?: readonly ProcProcessEntry[]): { ok: true; entry?: ProcProcessEntry } | { ok: false; reason: ProcKillRejection; message: string } {
    if (!Number.isInteger(pid) || pid <= 1) {
      return { ok: false, reason: "protected_pid", message: `refusing to kill PID ${pid}: PID <= 1 is reserved` };
    }
    if (pid === this.selfPid) {
      return { ok: false, reason: "self_pid", message: `refusing to kill self PID ${pid}` };
    }
    if (this.protectedPids.has(pid)) {
      return { ok: false, reason: "protected_component", message: `refusing to kill protected YoYoRemote component PID ${pid}` };
    }
    const pool = known ?? (this.cache && this.cache.length > 0 ? this.cache : this.safeList());
    const entry = pool.find((p) => p.pid === pid);
    if (!entry) {
      return { ok: false, reason: "not_found", message: `process ${pid} not found` };
    }
    const base = entry.name.trim().toLowerCase().split(/[\\/]/).pop() ?? "";
    if (isProtectedSystemProcess(entry.name) || this.extraProtectedNames.has(base)) {
      return { ok: false, reason: "system_process", message: `refusing to kill protected system process ${entry.name} (PID ${pid})` };
    }
    return { ok: true, entry };
  }

  /** Handle `proc.kill` (also callable directly). */
  handleKill(req: ProcKillMsg): ProcKillResult {
    const requested: V8ProcSignal = req.signal ?? (req.force ? "KILL" : "TERM");
    if (!isValidProcSignal(requested)) {
      return { ok: false, pid: req.pid, reason: "invalid_signal", message: `invalid signal: ${String(requested)}` };
    }
    const check = this.checkKillable(req.pid);
    if (!check.ok) return { ok: false, pid: req.pid, signal: requested, reason: check.reason, message: check.message };
    try {
      this.killer(req.pid, requested);
      if (this.cache) this.cache = this.cache.filter((p) => p.pid !== req.pid);
      return { ok: true, pid: req.pid, signal: requested, message: `sent ${requested} to PID ${req.pid}${check.entry ? ` (${check.entry.name})` : ""}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const denied = /EPERM|permission|denied|access/i.test(msg) || (err as NodeJS.ErrnoException)?.code === "EPERM";
      return {
        ok: false,
        pid: req.pid,
        signal: requested,
        reason: denied ? "permission_denied" : "not_found",
        message: denied ? `permission denied killing PID ${req.pid}: ${msg}` : `failed to kill PID ${req.pid}: ${msg}`,
      };
    }
  }

  private safeList(): ProcProcessEntry[] {
    try {
      const raw = this.lister.list();
      this.cache = raw;
      return raw;
    } catch {
      return [];
    }
  }
}

const VALID_PROC_SIGNALS: ReadonlySet<string> = new Set(["TERM", "KILL", "INT", "HUP"]);
export function isValidProcSignal(v: unknown): v is V8ProcSignal {
  return typeof v === "string" && VALID_PROC_SIGNALS.has(v);
}

// ---------------------------------------------------------------------------
// 5. SessionBroker — audited session spawn / SAS abstraction (hostd only)
// ---------------------------------------------------------------------------

export type SessionSpawnMode = "normal" | "elevated" | "winlogon-uiaccess";
export type SasAvailability = "unavailable" | "via-hostd" | "opt-in-uinput";

export interface SessionInfo {
  sessionId: number;
  user?: string;
  state: "active" | "locked" | "disconnected" | "idle";
  isConsole?: boolean;
}

export interface SessionBrokerOptions {
  platform?: string;
  sessions?: SessionInfo[];
  activeConsoleSessionId?: number;
  audit?: (entry: { at: number; action: string; ok: boolean; detail: string }) => void;
  now?: () => number;
  spawner?: (spec: { argv: string[]; cwd?: string; env?: Record<string, string>; sessionId?: number; mode: SessionSpawnMode }) => { pid?: number };
}

export interface SessionSpawnRequest {
  sessionId?: number;
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  mode?: SessionSpawnMode;
}

export class SessionBroker {
  private readonly platform: string;
  private readonly sessions: SessionInfo[];
  private readonly activeConsoleSessionId: number | undefined;
  private readonly auditFn?: SessionBrokerOptions["audit"];
  private readonly now: () => number;
  private readonly spawner?: SessionBrokerOptions["spawner"];
  private auditLog: Array<{ at: number; action: string; ok: boolean; detail: string }> = [];

  constructor(opts: SessionBrokerOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.sessions = opts.sessions ?? [{ sessionId: 0, state: "active", isConsole: true }];
    this.activeConsoleSessionId = opts.activeConsoleSessionId;
    this.auditFn = opts.audit;
    this.now = opts.now ?? (() => Date.now());
    this.spawner = opts.spawner;
  }

  listSessions(): SessionInfo[] {
    return this.sessions.map((s) => ({ ...s }));
  }

  activeConsole(): SessionInfo | undefined {
    if (this.activeConsoleSessionId !== undefined) {
      return this.sessions.find((s) => s.sessionId === this.activeConsoleSessionId);
    }
    return this.sessions.find((s) => s.isConsole) ?? this.sessions[0];
  }

  spawnIn(req: SessionSpawnRequest): { ok: boolean; pid?: number; sessionId?: number; mode: SessionSpawnMode; message: string } {
    const mode: SessionSpawnMode = req.mode ?? "normal";
    const target = req.sessionId !== undefined ? this.sessions.find((s) => s.sessionId === req.sessionId) : this.activeConsole();
    if (!target) {
      this.recordAudit("session.spawnIn", false, `unknown session ${String(req.sessionId)}`);
      return { ok: false, mode, message: `session not found: ${String(req.sessionId)}` };
    }
    if (!Array.isArray(req.argv) || req.argv.length === 0 || req.argv.some((a) => typeof a !== "string" || a.length === 0)) {
      this.recordAudit("session.spawnIn", false, "empty argv");
      return { ok: false, mode, sessionId: target.sessionId, message: "argv must be a non-empty string array" };
    }
    if (mode === "winlogon-uiaccess" && this.platform !== "win32") {
      this.recordAudit("session.spawnIn", false, "winlogon-uiaccess unavailable off Windows");
      return { ok: false, mode, sessionId: target.sessionId, message: "SAS_UNAVAILABLE: winlogon-uiaccess mode exists only on Windows" };
    }
    if (!this.spawner) {
      // Hostd wiring is injected by the real daemon; until then be honest
      // rather than pretending a local spawn happened in another session.
      this.recordAudit("session.spawnIn", false, "no spawner configured");
      return { ok: false, mode, sessionId: target.sessionId, message: "session spawner not configured (inject spawner in hostd)" };
    }
    try {
      const spawned = this.spawner({ argv: req.argv, cwd: req.cwd, env: req.env, sessionId: target.sessionId, mode });
      this.recordAudit("session.spawnIn", true, `${req.argv.join(" ")} mode=${mode} session=${target.sessionId}`);
      return { ok: true, pid: spawned.pid, sessionId: target.sessionId, mode, message: "spawned" };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.recordAudit("session.spawnIn", false, message);
      return { ok: false, mode, sessionId: target.sessionId, message };
    }
  }

  /** Honest SAS reporting: never fake a secure-attention chord with SendInput. */
  sasAvailability(): { available: boolean; via: SasAvailability; message: string } {
    if (this.platform === "win32") {
      return { available: true, via: "via-hostd", message: "SAS via hostd SYSTEM context only (audited); unavailable to unprivileged agent" };
    }
    if (this.platform === "darwin") {
      return { available: false, via: "unavailable", message: "SAS_UNAVAILABLE: macOS has no service-callable secure-attention path (CGSecureEventTap is per-process)" };
    }
    return { available: false, via: "opt-in-uinput", message: "Linux SAS requires explicit opt-in via uinput SysRq equivalent, audited by hostd" };
  }

  sendSAS(): { ok: boolean; code: string; message: string } {
    const sas = this.sasAvailability();
    if (this.platform !== "win32") {
      this.recordAudit("session.sendSAS", false, sas.message);
      return { ok: false, code: "SAS_UNAVAILABLE", message: sas.message };
    }
    // Windows production wiring delegates to the documented service-level
    // secure-attention path in hostd; the portable engine never synthesizes
    // a plain key chord, so without host injection we report honestly.
    this.recordAudit("session.sendSAS", false, "host injection not configured in portable engine");
    return { ok: false, code: "SAS_UNAVAILABLE", message: "SAS_UNAVAILABLE: hostd secure-attention injection not configured" };
  }

  getAuditLog(): readonly { at: number; action: string; ok: boolean; detail: string }[] {
    return this.auditLog;
  }

  private recordAudit(action: string, ok: boolean, detail: string): void {
    const entry = { at: this.now(), action, ok, detail };
    this.auditLog.push(entry);
    this.auditFn?.(entry);
  }
}

// ---------------------------------------------------------------------------
// 6. DeltaUpdateManager — signed-manifest delta updater with rollback
// ---------------------------------------------------------------------------

export type DeltaUpdateStage =
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "staging"
  | "restarting"
  | "verified"
  | "rolled_back"
  | "failed";

export interface DeltaManifestChunk {
  sha256: string;
  size?: number;
}

export interface DeltaManifestFile {
  path: string;
  sha256: string;
  size?: number;
  mode?: string;
  url?: string;
  chunks?: DeltaManifestChunk[];
}

export interface DeltaManifestDelta {
  from?: string;
  fromVersion?: string;
  algo?: string;
  patchSha256?: string;
  baseSha256?: string;
  url?: string;
}

export interface DeltaManifest {
  version: string;
  channel?: string;
  minVersion?: string;
  files: DeltaManifestFile[];
  delta?: DeltaManifestDelta;
  rollbackVersion?: string;
  changelogUrl?: string;
  signature?: string;
}

export interface DeltaUpdateStatus {
  stage: DeltaUpdateStage;
  progressPct: number;
  currentVersion: string;
  targetVersion?: string;
  manifestVerified?: boolean;
  rolledBack?: boolean;
  failureCount?: number;
  halted?: boolean;
  message?: string;
  timestamp: number;
}

export interface DeltaApplyResult {
  ok: boolean;
  stage: DeltaUpdateStage;
  currentVersion: string;
  targetVersion: string;
  manifestVerified: boolean;
  rolledBack: boolean;
  halted: boolean;
  failureCount: number;
  deferred?: boolean;
  installedDir?: string;
  message: string;
}

export interface DeltaApplyRequest {
  manifest: DeltaManifest;
  /** Full file payloads keyed by manifest-relative path. */
  files?: Record<string, Uint8Array>;
  /** Delta patch payload (used when a deltaApplier is configured). */
  patchBytes?: Uint8Array;
  /** Base URL joined with each file's `path`/`url` when `files` is absent. */
  downloadBaseUrl?: string;
}

export type DeltaFetcher = (url: string, onProgress: (receivedBytes: number) => void) => Promise<Uint8Array>;

export type DeltaApplier = (args: {
  baseDir: string;
  patchBytes: Uint8Array;
  stagingDir: string;
  manifest: DeltaManifest;
}) => Promise<void>;

export interface DeltaUpdateManagerOptions {
  workDir: string;
  currentVersion?: string;
  /** Ed25519 public key (KeyObject, PEM string, SPKI DER Buffer, or base64 DER). */
  publicKey?: crypto.KeyObject | string | Buffer;
  /** HMAC-SHA256 secret (alternative to Ed25519; used only when no publicKey). */
  hmacSecret?: string | Uint8Array;
  /** Max consecutive failed attempts before auto-update halts (default 3). */
  maxFailedAttempts?: number;
  allowDowngrade?: boolean;
  deferWhenBusy?: boolean;
  allowLocalHttp?: boolean;
  maxBytes?: number;
  fetcher?: DeltaFetcher;
  deltaApplier?: DeltaApplier;
  verifyInstalled?: (installedDir: string, targetVersion: string) => boolean | Promise<boolean>;
  onStatus?: (status: DeltaUpdateStatus) => void;
  now?: () => number;
}

/** Canonical payload that gets signed: manifest JSON without `signature`. */
export function canonicalManifestPayload(manifest: DeltaManifest): string {
  const { signature: _sig, ...rest } = manifest;
  return stableStringify(rest);
}

export function signManifestHmac(secret: string | Uint8Array, manifest: DeltaManifest): string {
  return crypto.createHmac("sha256", toBuffer(secret)).update(canonicalManifestPayload(manifest), "utf8").digest("hex");
}

export function signManifestEd25519(privateKey: crypto.KeyObject | string | Buffer, manifest: DeltaManifest): string {
  const key: crypto.KeyObject =
    typeof privateKey === "object" && privateKey !== null && "type" in (privateKey as object)
      ? (privateKey as crypto.KeyObject)
      : crypto.createPrivateKey(privateKey as string | Buffer);
  return crypto.sign(null, Buffer.from(canonicalManifestPayload(manifest), "utf8"), key).toString("base64");
}

export function generateDeltaSigningKeyPair(): { publicKeyPem: string; privateKeyPem: string; publicKeyDerBase64: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyDerBase64: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
}

/** Split bytes into fixed-size chunks and hash each (manifest builder helper). */
export function computeChunkHashes(bytes: Uint8Array, chunkSize: number): DeltaManifestChunk[] {
  const size = Math.max(1, Math.floor(chunkSize));
  const out: DeltaManifestChunk[] = [];
  for (let off = 0; off < bytes.byteLength; off += size) {
    const slice = bytes.subarray(off, Math.min(bytes.byteLength, off + size));
    out.push({ sha256: computeSha256Hex(slice), size: slice.byteLength });
  }
  if (out.length === 0) out.push({ sha256: computeSha256Hex(new Uint8Array(0)), size: 0 });
  return out;
}

function normalizePublicKey(input: crypto.KeyObject | string | Buffer): crypto.KeyObject {
  if (typeof input === "object" && input !== null && Buffer.isBuffer(input) === false && "type" in input) {
    return input as crypto.KeyObject;
  }
  if (typeof input === "string" && input.includes("BEGIN")) {
    return crypto.createPublicKey(input);
  }
  const der = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "base64");
  return crypto.createPublicKey({ key: der, format: "der", type: "spki" });
}

function decodeSignature(signature: string): Buffer | null {
  const s = signature.trim();
  if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0) return Buffer.from(s, "hex");
  try {
    return Buffer.from(s, "base64");
  } catch {
    return null;
  }
}

function isSafeRelativePath(p: string): boolean {
  if (!p || p.includes("\0")) return false;
  if (path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p)) return false;
  const parts = p.split(/[\\/]+/);
  return parts.every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

interface PersistedUpdateState {
  failureCount?: number;
  halted?: boolean;
  currentVersion?: string;
  updatedAt?: number;
}

export class DeltaUpdateManager {
  readonly maxFailedAttempts: number;
  private currentVersion: string;
  private readonly workDir: string;
  private readonly publicKey?: crypto.KeyObject;
  private readonly hmacSecret?: Buffer;
  private readonly allowDowngrade: boolean;
  private readonly deferWhenBusy: boolean;
  private readonly allowLocalHttp: boolean;
  private readonly maxBytes: number;
  private readonly fetcher?: DeltaFetcher;
  private readonly deltaApplier?: DeltaApplier;
  private readonly verifyInstalled?: DeltaUpdateManagerOptions["verifyInstalled"];
  private readonly onStatus?: (status: DeltaUpdateStatus) => void;
  private readonly now: () => number;

  private stage: DeltaUpdateStage = "idle";
  private inProgress = false;
  private failureCount = 0;
  private halted = false;
  private statusHistory: DeltaUpdateStatus[] = [];

  constructor(opts: DeltaUpdateManagerOptions) {
    this.workDir = opts.workDir;
    this.maxFailedAttempts = Math.max(1, Math.floor(opts.maxFailedAttempts ?? 3));
    this.publicKey = opts.publicKey !== undefined ? normalizePublicKey(opts.publicKey) : undefined;
    this.hmacSecret = opts.hmacSecret !== undefined ? toBuffer(opts.hmacSecret) : undefined;
    this.allowDowngrade = opts.allowDowngrade ?? false;
    this.deferWhenBusy = opts.deferWhenBusy ?? false;
    this.allowLocalHttp = opts.allowLocalHttp ?? false;
    this.maxBytes = opts.maxBytes ?? 128 * 1024 * 1024;
    this.fetcher = opts.fetcher;
    this.deltaApplier = opts.deltaApplier;
    this.verifyInstalled = opts.verifyInstalled;
    this.onStatus = opts.onStatus;
    this.now = opts.now ?? (() => Date.now());

    const persisted = this.readPersistedState();
    this.failureCount = persisted?.failureCount ?? 0;
    this.halted = persisted?.halted ?? this.failureCount >= this.maxFailedAttempts;
    this.currentVersion = opts.currentVersion ?? persisted?.currentVersion ?? "0.0.0";
  }

  getCurrentVersion(): string {
    return this.currentVersion;
  }

  getStage(): DeltaUpdateStage {
    return this.stage;
  }

  getFailureCount(): number {
    return this.failureCount;
  }

  isHalted(): boolean {
    return this.halted;
  }

  getStatusHistory(): readonly DeltaUpdateStatus[] {
    return this.statusHistory;
  }

  getCurrentDir(): string {
    return path.join(this.workDir, "current");
  }

  getBackupDir(): string {
    return path.join(this.workDir, "backup");
  }

  getStagingDir(): string {
    return path.join(this.workDir, "staging");
  }

  /** Manual/operator intervention (e.g. after fixing the release channel). */
  async resetFailureQuota(): Promise<void> {
    this.failureCount = 0;
    this.halted = false;
    await this.persistState();
    this.emit("idle", 0, { message: "failure quota reset by operator" });
  }

  /** Verify structure + signature + per-file hash formats. Pure (no I/O). */
  verifyManifest(manifest: DeltaManifest): { ok: boolean; reason?: string; message: string } {
    if (!isPlainRecord(manifest)) return { ok: false, reason: "invalid_manifest", message: "manifest is not an object" };
    if (!manifest.version || !parseDeltaSemver(manifest.version)) {
      return { ok: false, reason: "invalid_version", message: `invalid manifest version: ${String(manifest.version)}` };
    }
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      return { ok: false, reason: "invalid_files", message: "manifest must list at least one file" };
    }
    const seenPaths = new Set<string>();
    for (const f of manifest.files) {
      if (!isSafeRelativePath(f.path)) {
        return { ok: false, reason: "unsafe_path", message: `unsafe manifest path: ${String(f.path)}` };
      }
      if (seenPaths.has(f.path)) {
        return { ok: false, reason: "duplicate_path", message: `duplicate manifest path: ${f.path}` };
      }
      seenPaths.add(f.path);
      if (!HEX_64_RE.test(f.sha256 ?? "")) {
        return { ok: false, reason: "invalid_file_hash", message: `invalid SHA-256 for ${f.path}` };
      }
      if (f.size !== undefined && (!Number.isInteger(f.size) || f.size < 0 || f.size > this.maxBytes)) {
        return { ok: false, reason: "invalid_file_size", message: `invalid size for ${f.path}: ${String(f.size)}` };
      }
      for (const chunk of f.chunks ?? []) {
        if (!HEX_64_RE.test(chunk.sha256 ?? "")) {
          return { ok: false, reason: "invalid_chunk_hash", message: `invalid chunk SHA-256 for ${f.path}` };
        }
      }
    }
    if (manifest.minVersion !== undefined && compareSemver(this.currentVersion, manifest.minVersion) < 0) {
      return { ok: false, reason: "min_version_not_met", message: `current ${this.currentVersion} < manifest minVersion ${manifest.minVersion}` };
    }
    if (manifest.delta?.patchSha256 !== undefined && !HEX_64_RE.test(manifest.delta.patchSha256)) {
      return { ok: false, reason: "invalid_patch_hash", message: "invalid delta patchSha256" };
    }
    if (!manifest.signature) {
      return { ok: false, reason: "signature_missing", message: "manifest signature is mandatory in v8" };
    }
    if (this.publicKey) {
      const sig = decodeSignature(manifest.signature);
      if (!sig || sig.byteLength !== 64) {
        return { ok: false, reason: "signature_invalid", message: "Ed25519 signature must decode to 64 bytes" };
      }
      let ok = false;
      try {
        ok = crypto.verify(null, Buffer.from(canonicalManifestPayload(manifest), "utf8"), this.publicKey, sig);
      } catch {
        ok = false;
      }
      if (!ok) return { ok: false, reason: "signature_invalid", message: "Ed25519 manifest signature verification failed" };
      return { ok: true, message: "manifest verified (Ed25519)" };
    }
    if (this.hmacSecret) {
      const expected = signManifestHmac(this.hmacSecret, manifest);
      const provided = decodeSignature(manifest.signature);
      if (!provided || provided.byteLength !== 32) {
        return { ok: false, reason: "signature_invalid", message: "HMAC signature must decode to 32 bytes" };
      }
      if (!timingSafeBytesEqual(provided, Buffer.from(expected, "hex"))) {
        return { ok: false, reason: "signature_invalid", message: "HMAC manifest signature verification failed" };
      }
      return { ok: true, message: "manifest verified (HMAC-SHA256)" };
    }
    return { ok: false, reason: "no_verifier_configured", message: "no Ed25519 public key or HMAC secret configured; refusing unsigned manifest" };
  }

  /** Verify SHA-256 (+ optional chunk hashes) of a single payload. Pure. */
  verifyFileBytes(file: DeltaManifestFile, bytes: Uint8Array): { ok: boolean; message: string } {
    if (file.size !== undefined && bytes.byteLength !== file.size) {
      return { ok: false, message: `size mismatch for ${file.path}: expected ${file.size}, got ${bytes.byteLength}` };
    }
    const actual = computeSha256Hex(bytes);
    if (!timingSafeSha256Equal(actual, file.sha256)) {
      return { ok: false, message: `SHA-256 mismatch for ${file.path}: expected ${file.sha256}, got ${actual}` };
    }
    if (file.chunks && file.chunks.length > 0) {
      let offset = 0;
      for (let i = 0; i < file.chunks.length; i++) {
        const chunk = file.chunks[i]!;
        const isLast = i === file.chunks.length - 1;
        if (chunk.size === undefined && !isLast) {
          return { ok: false, message: `chunk ${i} of ${file.path} has no size (only the last chunk may omit it)` };
        }
        const end = chunk.size === undefined ? bytes.byteLength : offset + chunk.size;
        if (end > bytes.byteLength) {
          return { ok: false, message: `chunk ${i} of ${file.path} exceeds payload` };
        }
        const slice = bytes.subarray(offset, end);
        if (!timingSafeSha256Equal(computeSha256Hex(slice), chunk.sha256)) {
          return { ok: false, message: `chunk ${i} SHA-256 mismatch for ${file.path}` };
        }
        offset = end;
      }
      if (offset !== bytes.byteLength) {
        return { ok: false, message: `chunk sizes for ${file.path} do not add up to payload size` };
      }
    }
    return { ok: true, message: `verified ${file.path}` };
  }

  /**
   * Apply a signed manifest: verify -> stage (over a copy of the current
   * tree) -> verify every file -> atomic dir swap -> post-update health
   * check -> auto-rollback on failure. Failed attempts consume quota.
   */
  async apply(req: DeltaApplyRequest, ctx?: { activeSessions?: number }): Promise<DeltaApplyResult> {
    const manifest = req.manifest;
    const targetVersion = manifest?.version ?? "";

    if (this.halted) {
      const message = `auto-update halted: failure quota reached (${this.failureCount}/${this.maxFailedAttempts}); operator reset required`;
      this.emit("failed", 0, { targetVersion, manifestVerified: false, message });
      return this.result(false, "failed", targetVersion, false, false, message);
    }
    if (this.inProgress) {
      return this.result(false, this.stage, targetVersion, false, false, "update already in progress");
    }
    if (this.deferWhenBusy && (ctx?.activeSessions ?? 0) > 0) {
      this.emit("staging", 0, {
        targetVersion,
        message: `deferred update until ${ctx?.activeSessions} active session(s) disconnect`,
      });
      const r = this.result(true, "staging", targetVersion, false, false, "update deferred while sessions are active");
      r.deferred = true;
      return r;
    }

    this.inProgress = true;
    const stagingDir = this.getStagingDir();
    const currentDir = this.getCurrentDir();
    const backupDir = this.getBackupDir();
    let hadCurrent = false;
    let swapped = false;
    try {
      this.emit("checking", 5, { targetVersion, message: "checking signed manifest" });
      const structural = this.verifyManifest(manifest);
      if (!structural.ok) {
        return await this.fail(targetVersion, false, `manifest verification failed (${structural.reason ?? "invalid"}): ${structural.message}`);
      }
      if (!this.allowDowngrade && compareSemver(targetVersion, this.currentVersion) <= 0) {
        return await this.fail(targetVersion, true, `target version ${targetVersion} is not newer than ${this.currentVersion}`);
      }

      this.emit("verifying", 15, { targetVersion, manifestVerified: true, message: structural.message });

      await fsp.mkdir(this.workDir, { recursive: true });
      await fsp.rm(stagingDir, { recursive: true, force: true });
      await fsp.mkdir(stagingDir, { recursive: true });
      hadCurrent = fs.existsSync(currentDir);
      if (hadCurrent) {
        await copyTree(currentDir, stagingDir);
      }

      const useDelta =
        this.deltaApplier !== undefined &&
        req.patchBytes !== undefined &&
        manifest.delta !== undefined &&
        (manifest.delta.fromVersion ?? manifest.delta.from) === this.currentVersion;

      if (useDelta) {
        if (manifest.delta?.patchSha256) {
          const patchActual = computeSha256Hex(req.patchBytes!);
          if (!timingSafeSha256Equal(patchActual, manifest.delta.patchSha256)) {
            return await this.fail(targetVersion, true, `delta patch SHA-256 mismatch: expected ${manifest.delta.patchSha256}, got ${patchActual}`);
          }
        }
        this.emit("downloading", 40, { targetVersion, manifestVerified: true, message: "applying delta patch to staged tree" });
        await this.deltaApplier!({ baseDir: currentDir, patchBytes: req.patchBytes!, stagingDir, manifest });
        // Verify the patched tree end-to-end (falls back to failure, never partial trust).
        for (const file of manifest.files) {
          const stagedPath = path.join(stagingDir, file.path);
          let bytes: Buffer;
          try {
            bytes = await fsp.readFile(stagedPath);
          } catch {
            return await this.fail(targetVersion, true, `delta did not produce ${file.path} in staged tree`);
          }
          const v = this.verifyFileBytes(file, bytes);
          if (!v.ok) return await this.fail(targetVersion, true, v.message);
        }
      } else {
        this.emit("downloading", 30, { targetVersion, manifestVerified: true, message: "fetching update files" });
        const total = Math.max(1, manifest.files.length);
        for (let i = 0; i < manifest.files.length; i++) {
          const file = manifest.files[i]!;
          let bytes = req.files?.[file.path];
          if (!bytes && req.downloadBaseUrl) {
            const url = joinUpdateUrl(req.downloadBaseUrl, file.url ?? file.path);
            const urlCheck = this.validateDownloadUrl(url);
            if (!urlCheck.ok) {
              return await this.fail(targetVersion, true, urlCheck.reason ?? "invalid download URL");
            }
            if (!this.fetcher) {
              return await this.fail(targetVersion, true, "no fetcher configured for downloadBaseUrl");
            }
            bytes = await this.fetcher(url, () => {});
          }
          if (!bytes) {
            return await this.fail(targetVersion, true, `missing payload for ${file.path} (no files entry, downloadBaseUrl, or delta)`);
          }
          if (bytes.byteLength > this.maxBytes) {
            return await this.fail(targetVersion, true, `${file.path} exceeds maxBytes (${this.maxBytes})`);
          }
          const v = this.verifyFileBytes(file, bytes);
          if (!v.ok) return await this.fail(targetVersion, true, v.message);
          const dest = path.join(stagingDir, file.path);
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          await fsp.writeFile(dest, bytes);
          this.emit("downloading", 30 + Math.round(((i + 1) / total) * 40), {
            targetVersion,
            manifestVerified: true,
            message: `staged ${file.path}`,
          });
        }
      }

      this.emit("staging", 80, { targetVersion, manifestVerified: true, message: "staged tree verified; swapping atomically" });

      // Atomic swap: current -> backup, staging -> current (same filesystem).
      await fsp.rm(backupDir, { recursive: true, force: true });
      if (hadCurrent) {
        await fsp.rename(currentDir, backupDir);
      }
      try {
        await fsp.rename(stagingDir, currentDir);
        swapped = true;
      } catch (err) {
        // Restore the previous tree before reporting failure.
        if (hadCurrent && fs.existsSync(backupDir) && !fs.existsSync(currentDir)) {
          await fsp.rename(backupDir, currentDir).catch(() => {});
        }
        throw err;
      }

      this.emit("restarting", 90, { targetVersion, manifestVerified: true, message: "post-update health check" });
      let healthy = true;
      let healthError = "";
      if (this.verifyInstalled) {
        try {
          healthy = await this.verifyInstalled(currentDir, targetVersion);
          if (!healthy) healthError = "post-update health check returned false";
        } catch (err) {
          healthy = false;
          healthError = err instanceof Error ? err.message : String(err);
        }
      }

      if (!healthy) {
        const rolledBack = await this.rollback(currentDir, backupDir, hadCurrent);
        swapped = false;
        const message = `post-update health check failed (${healthError}); ${rolledBack ? `rolled back to ${this.currentVersion}` : "no backup available to roll back"}`;
        const failed = await this.fail(targetVersion, true, message, { rolledBack, stage: rolledBack ? "rolled_back" : "failed" });
        return failed;
      }

      this.currentVersion = targetVersion;
      this.failureCount = 0;
      this.halted = false;
      await fsp.writeFile(
        path.join(currentDir, "version.json"),
        JSON.stringify({ version: targetVersion, updatedAt: this.now() }, null, 2),
      ).catch(() => {});
      await this.persistState();
      this.emit("verified", 100, {
        targetVersion,
        manifestVerified: true,
        rolledBack: false,
        message: `updated to ${targetVersion}`,
      });
      return this.result(true, "verified", targetVersion, true, false, `updated to ${targetVersion}`, currentDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // If the swap landed but the tail failed, try to restore the old tree.
      if (swapped) {
        const rolledBack = await this.rollback(currentDir, backupDir, hadCurrent);
        if (rolledBack) {
          return await this.fail(targetVersion, true, `apply failed after swap (${message}); rolled back to ${this.currentVersion}`, {
            rolledBack: true,
            stage: "rolled_back",
          });
        }
      }
      return await this.fail(targetVersion, true, message);
    } finally {
      this.inProgress = false;
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // -- internals ------------------------------------------------------------

  private result(
    ok: boolean,
    stage: DeltaUpdateStage,
    targetVersion: string,
    manifestVerified: boolean,
    rolledBack: boolean,
    message: string,
    installedDir?: string,
  ): DeltaApplyResult {
    return {
      ok,
      stage,
      currentVersion: this.currentVersion,
      targetVersion,
      manifestVerified,
      rolledBack,
      halted: this.halted,
      failureCount: this.failureCount,
      ...(installedDir ? { installedDir } : {}),
      message,
    };
  }

  private async fail(
    targetVersion: string,
    manifestVerified: boolean,
    message: string,
    opts?: { rolledBack?: boolean; stage?: DeltaUpdateStage },
  ): Promise<DeltaApplyResult> {
    this.failureCount += 1;
    if (this.failureCount >= this.maxFailedAttempts) this.halted = true;
    const stage = opts?.stage ?? "failed";
    await this.persistState();
    this.emit(stage, 100, {
      targetVersion,
      manifestVerified,
      rolledBack: opts?.rolledBack ?? false,
      message: `${message} (failure ${this.failureCount}/${this.maxFailedAttempts})`,
    });
    const r = this.result(false, stage, targetVersion, manifestVerified, opts?.rolledBack ?? false, message);
    if (opts?.rolledBack) r.installedDir = this.getCurrentDir();
    return r;
  }

  private async rollback(currentDir: string, backupDir: string, hadCurrent: boolean): Promise<boolean> {
    try {
      await fsp.rm(currentDir, { recursive: true, force: true });
      if (hadCurrent && fs.existsSync(backupDir)) {
        await fsp.rename(backupDir, currentDir);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private emit(
    stage: DeltaUpdateStage,
    progressPct: number,
    opts?: { targetVersion?: string; manifestVerified?: boolean; rolledBack?: boolean; message?: string },
  ): DeltaUpdateStatus {
    this.stage = stage;
    const status: DeltaUpdateStatus = {
      stage,
      progressPct: Math.max(0, Math.min(100, Math.round(progressPct))),
      currentVersion: this.currentVersion,
      ...(opts?.targetVersion ? { targetVersion: opts.targetVersion } : {}),
      ...(opts?.manifestVerified !== undefined ? { manifestVerified: opts.manifestVerified } : {}),
      ...(opts?.rolledBack !== undefined ? { rolledBack: opts.rolledBack } : {}),
      failureCount: this.failureCount,
      halted: this.halted,
      ...(opts?.message ? { message: opts.message } : {}),
      timestamp: this.now(),
    };
    this.statusHistory.push(status);
    this.onStatus?.(status);
    return status;
  }

  private validateDownloadUrl(rawUrl: string): { ok: boolean; reason?: string } {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, reason: "invalid download URL" };
    }
    if (parsed.protocol === "https:") return { ok: true };
    if (
      this.allowLocalHttp &&
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
    ) {
      return { ok: true };
    }
    return { ok: false, reason: `disallowed update URL protocol/host: ${parsed.protocol}//${parsed.hostname}` };
  }

  private statePath(): string {
    return path.join(this.workDir, "update-state.json");
  }

  private readPersistedState(): PersistedUpdateState | null {
    try {
      const raw = fs.readFileSync(this.statePath(), "utf8");
      const parsed = JSON.parse(raw) as PersistedUpdateState;
      return isPlainRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async persistState(): Promise<void> {
    try {
      await fsp.mkdir(this.workDir, { recursive: true });
      const state: PersistedUpdateState = {
        failureCount: this.failureCount,
        halted: this.halted,
        currentVersion: this.currentVersion,
        updatedAt: this.now(),
      };
      await fsp.writeFile(this.statePath(), JSON.stringify(state, null, 2));
    } catch {
      /* persistence is best-effort; in-memory quota still enforced */
    }
  }
}

function parseDeltaSemver(version: string): boolean {
  return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version.trim());
}

function joinUpdateUrl(base: string, rel: string): string {
  return `${base.replace(/\/+$/, "")}/${rel.replace(/^\/+/, "")}`;
}

async function copyTree(src: string, dest: string): Promise<void> {
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await fsp.mkdir(to, { recursive: true });
      await copyTree(from, to);
    } else if (entry.isFile()) {
      await fsp.copyFile(from, to);
    }
  }
}

// ---------------------------------------------------------------------------
// Convenience facade: one hostd object wiring the engines together
// ---------------------------------------------------------------------------

export interface HostDaemonOptions {
  supervisor?: HostSupervisorOptions;
  healthd?: HealthdRpcAuthOptions;
  crash?: RedactedCrashReporterOptions;
  processManager?: RemoteProcessManagerOptions;
  sessionBroker?: SessionBrokerOptions;
}

export class HostDaemon {
  readonly supervisor: HostSupervisorEngine;
  readonly healthd?: HealthdRpcAuth;
  readonly crash: RedactedCrashReporter;
  readonly processes: RemoteProcessManager;
  readonly sessions: SessionBroker;

  constructor(opts: HostDaemonOptions = {}) {
    this.supervisor = new HostSupervisorEngine(opts.supervisor ?? {});
    this.healthd = opts.healthd ? new HealthdRpcAuth(opts.healthd) : undefined;
    this.crash = new RedactedCrashReporter(opts.crash ?? {});
    this.processes = new RemoteProcessManager(opts.processManager ?? {});
    this.sessions = new SessionBroker(opts.sessionBroker ?? {});
  }
}
