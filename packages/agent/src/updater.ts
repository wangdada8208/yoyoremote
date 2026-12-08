/**
 * YoYoRemote Agent v7 — Silent Health Telemetry, Pipeline Watchdog & SHA-256 Remote Updater.
 *
 * Capabilities:
 *  - Non-intrusive host health telemetry (CPU %, RAM, RSS, capture FPS, encode drop rate, watchdog restarts)
 *  - Capture/encoder pipeline heartbeat watchdog with automatic recovery & backoff
 *  - Secure remote updater with streaming SHA-256 timing-safe verification, semver downgrade guard,
 *    optional signature verification, atomic staging + backup, automatic rollback on failed health check,
 *    and busy-session deferral (silent update when no remote user is connected).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AgentHealthMsg,
  AgentUpdateApplyMsg,
  AgentUpdateStage,
  AgentUpdateStatusMsg,
} from "../../protocol/src/v7-types.ts";

// ---------------------------------------------------------------------------
// Semver utilities
// ---------------------------------------------------------------------------

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

export function parseSemver(version: string): ParsedSemver | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? "",
  };
}

/** Returns -1 if a < b, 0 if equal, 1 if a > b. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === "") return 1;
  if (pb.prerelease === "") return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

// ---------------------------------------------------------------------------
// Agent Health Telemetry & Watchdog
// ---------------------------------------------------------------------------

export type HealthSeverity = "healthy" | "degraded" | "critical";

export interface TelemetryRuntimeStats {
  activeRooms: number;
  captureFps: number;
  encodeDropRate: number;
}

export interface AgentHealthTelemetryOptions {
  deviceId: string;
  version: string;
  intervalMs?: number;
  historySize?: number;
  watchdogTimeoutMs?: number;
  getRuntimeStats?: () => TelemetryRuntimeStats;
  onReport?: (msg: AgentHealthMsg) => void;
  onWatchdogTrigger?: (info: { stalledMs: number; restartCount: number }) => void | Promise<void>;
  now?: () => number;
}

interface CpuSample {
  idle: number;
  total: number;
}

function sampleOsCpu(): CpuSample {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
  }
  return { idle, total };
}

export class AgentHealthTelemetry {
  readonly deviceId: string;
  readonly version: string;
  private readonly intervalMs: number;
  private readonly historySize: number;
  private readonly watchdogTimeoutMs: number;
  private readonly getRuntimeStats: () => TelemetryRuntimeStats;
  private readonly onReport?: (msg: AgentHealthMsg) => void;
  private readonly onWatchdogTrigger?: (info: { stalledMs: number; restartCount: number }) => void | Promise<void>;
  private readonly now: () => number;

  private startedAt: number;
  private lastCpu: CpuSample;
  private lastHeartbeatAt: number;
  private watchdogRestarts = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private history: AgentHealthMsg[] = [];
  private roomId?: string;

  constructor(opts: AgentHealthTelemetryOptions) {
    this.deviceId = opts.deviceId;
    this.version = opts.version;
    this.intervalMs = Math.max(500, opts.intervalMs ?? 10_000);
    this.historySize = Math.max(5, opts.historySize ?? 60);
    this.watchdogTimeoutMs = Math.max(1_000, opts.watchdogTimeoutMs ?? 15_000);
    this.getRuntimeStats = opts.getRuntimeStats ?? (() => ({ activeRooms: 0, captureFps: 0, encodeDropRate: 0 }));
    this.onReport = opts.onReport;
    this.onWatchdogTrigger = opts.onWatchdogTrigger;
    this.now = opts.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.lastHeartbeatAt = this.startedAt;
    this.lastCpu = sampleOsCpu();
  }

  setRoomId(roomId: string | undefined): void {
    this.roomId = roomId;
  }

  recordHeartbeat(): void {
    this.lastHeartbeatAt = this.now();
  }

  getWatchdogRestarts(): number {
    return this.watchdogRestarts;
  }

  getHistory(): readonly AgentHealthMsg[] {
    return this.history;
  }

  /** Inspect whether the capture/encode pipeline heartbeat has timed out. */
  async checkWatchdog(): Promise<boolean> {
    const stats = this.getRuntimeStats();
    if (stats.activeRooms <= 0) {
      this.lastHeartbeatAt = this.now();
      return false;
    }
    const stalledMs = this.now() - this.lastHeartbeatAt;
    if (stalledMs < this.watchdogTimeoutMs) return false;
    this.watchdogRestarts += 1;
    this.lastHeartbeatAt = this.now();
    if (this.onWatchdogTrigger) {
      await this.onWatchdogTrigger({ stalledMs, restartCount: this.watchdogRestarts });
    }
    return true;
  }

  /** Collect a fresh AgentHealthMsg snapshot and append it to the ring buffer. */
  collect(): AgentHealthMsg {
    const curCpu = sampleOsCpu();
    const dTotal = curCpu.total - this.lastCpu.total;
    const dIdle = curCpu.idle - this.lastCpu.idle;
    this.lastCpu = curCpu;
    const cpuPct = dTotal > 0 ? Math.max(0, Math.min(100, Number((((dTotal - dIdle) / dTotal) * 100).toFixed(1)))) : 0;

    const memTotalMb = Math.round(os.totalmem() / (1024 * 1024));
    const memFreeMb = Math.round(os.freemem() / (1024 * 1024));
    const memUsedMb = Math.max(0, memTotalMb - memFreeMb);
    const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const stats = this.getRuntimeStats();
    const ts = this.now();

    const msg: AgentHealthMsg = {
      v: 1,
      type: "agent.health",
      deviceId: this.deviceId,
      ...(this.roomId ? { roomId: this.roomId } : {}),
      uptimeSec: Math.max(0, Math.floor((ts - this.startedAt) / 1000)),
      cpuPct,
      memUsedMb,
      memTotalMb,
      rssMb,
      activeRooms: Math.max(0, stats.activeRooms),
      captureFps: Math.max(0, Number(stats.captureFps.toFixed(1))),
      encodeDropRate: Math.max(0, Math.min(1, Number(stats.encodeDropRate.toFixed(4)))),
      watchdogRestarts: this.watchdogRestarts,
      version: this.version,
      timestamp: ts,
    };

    this.history.push(msg);
    if (this.history.length > this.historySize) {
      this.history.splice(0, this.history.length - this.historySize);
    }
    return msg;
  }

  /** Classify host health into healthy / degraded / critical. */
  evaluateSeverity(snap: AgentHealthMsg): HealthSeverity {
    const memPct = snap.memTotalMb > 0 ? (snap.memUsedMb / snap.memTotalMb) * 100 : 0;
    if (snap.cpuPct >= 95 || memPct >= 95 || snap.encodeDropRate >= 0.35 || snap.watchdogRestarts >= 5) {
      return "critical";
    }
    if (snap.cpuPct >= 80 || memPct >= 85 || snap.encodeDropRate >= 0.1 || snap.watchdogRestarts >= 1) {
      return "degraded";
    }
    return "healthy";
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<AgentHealthMsg> {
    await this.checkWatchdog();
    const snap = this.collect();
    this.onReport?.(snap);
    return snap;
  }
}

// ---------------------------------------------------------------------------
// SHA-256 Remote Updater with Atomic Staging & Rollback
// ---------------------------------------------------------------------------

export interface UpdateArtifactPayload {
  bytes: Uint8Array;
}

export type UpdateFetcher = (
  url: string,
  onProgress: (receivedBytes: number) => void,
) => Promise<Uint8Array>;

export interface Sha256RemoteUpdaterOptions {
  deviceId: string;
  currentVersion: string;
  /** Working directory holding `current.bin`, `backup.bin`, and `staging/`. */
  workDir: string;
  /** Maximum accepted update artifact size in bytes (default 128 MiB). */
  maxBytes?: number;
  /** Allow http://localhost or http://127.0.0.1 for local/test servers (default false). */
  allowLocalHttp?: boolean;
  /** Allow installing a version lower than or equal to currentVersion (default false). */
  allowDowngrade?: boolean;
  /** Defer applying an update when active sessions exist (default true). */
  deferWhenBusy?: boolean;
  /** Custom download fetcher (defaults to Node global fetch). */
  fetcher?: UpdateFetcher;
  /** Optional signature verifier over (rawBytes, signature). */
  verifySignature?: (bytes: Uint8Array, signature: string | undefined) => boolean | Promise<boolean>;
  /** Post-swap health verification hook; return false or throw to trigger automatic rollback. */
  verifyInstalled?: (installedPath: string, targetVersion: string) => boolean | Promise<boolean>;
  /** Emit status updates as AgentUpdateStatusMsg. */
  onStatus?: (status: AgentUpdateStatusMsg) => void;
  now?: () => number;
}

export interface UpdateApplyResult {
  ok: boolean;
  stage: AgentUpdateStage;
  currentVersion: string;
  targetVersion: string;
  sha256Verified: boolean;
  rolledBack: boolean;
  deferred?: boolean;
  installedPath?: string;
  message: string;
}

const HEX_64_RE = /^[0-9a-f]{64}$/;

export function computeSha256Hex(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function timingSafeSha256Equal(actualHex: string, expectedHex: string): boolean {
  const a = actualHex.trim().toLowerCase();
  const e = expectedHex.trim().toLowerCase();
  if (!HEX_64_RE.test(a) || !HEX_64_RE.test(e)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(e, "hex"));
}

export class Sha256RemoteUpdater {
  readonly deviceId: string;
  private currentVersion: string;
  private readonly workDir: string;
  private readonly maxBytes: number;
  private readonly allowLocalHttp: boolean;
  private readonly allowDowngrade: boolean;
  private readonly deferWhenBusy: boolean;
  private readonly fetcher: UpdateFetcher;
  private readonly verifySignature?: (bytes: Uint8Array, signature: string | undefined) => boolean | Promise<boolean>;
  private readonly verifyInstalled?: (installedPath: string, targetVersion: string) => boolean | Promise<boolean>;
  private readonly onStatus?: (status: AgentUpdateStatusMsg) => void;
  private readonly now: () => number;

  private stage: AgentUpdateStage = "idle";
  private inProgress = false;
  private pendingApply: AgentUpdateApplyMsg | null = null;
  private statusHistory: AgentUpdateStatusMsg[] = [];

  constructor(opts: Sha256RemoteUpdaterOptions) {
    this.deviceId = opts.deviceId;
    this.currentVersion = opts.currentVersion;
    this.workDir = opts.workDir;
    this.maxBytes = opts.maxBytes ?? 128 * 1024 * 1024;
    this.allowLocalHttp = opts.allowLocalHttp ?? false;
    this.allowDowngrade = opts.allowDowngrade ?? false;
    this.deferWhenBusy = opts.deferWhenBusy ?? true;
    this.verifySignature = opts.verifySignature;
    this.verifyInstalled = opts.verifyInstalled;
    this.onStatus = opts.onStatus;
    this.now = opts.now ?? (() => Date.now());
    this.fetcher = opts.fetcher ?? ((url, onProgress) => this.defaultFetch(url, onProgress));
  }

  getCurrentVersion(): string {
    return this.currentVersion;
  }

  getStage(): AgentUpdateStage {
    return this.stage;
  }

  getStatusHistory(): readonly AgentUpdateStatusMsg[] {
    return this.statusHistory;
  }

  hasPendingUpdate(): boolean {
    return this.pendingApply !== null;
  }

  getActiveBinaryPath(): string {
    return path.join(this.workDir, "current.bin");
  }

  getBackupBinaryPath(): string {
    return path.join(this.workDir, "backup.bin");
  }

  private emit(
    stage: AgentUpdateStage,
    progressPct: number,
    opts?: { targetVersion?: string; sha256Verified?: boolean; message?: string },
  ): AgentUpdateStatusMsg {
    this.stage = stage;
    const status: AgentUpdateStatusMsg = {
      v: 1,
      type: "agent.update.status",
      deviceId: this.deviceId,
      stage,
      currentVersion: this.currentVersion,
      ...(opts?.targetVersion ? { targetVersion: opts.targetVersion } : {}),
      progressPct: Math.max(0, Math.min(100, Math.round(progressPct))),
      ...(opts?.sha256Verified !== undefined ? { sha256Verified: opts.sha256Verified } : {}),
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

  private async defaultFetch(url: string, onProgress: (receivedBytes: number) => void): Promise<Uint8Array> {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} downloading update`);
    }
    const reader = res.body?.getReader();
    if (!reader) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > this.maxBytes) {
        throw new Error(`artifact exceeds maxBytes (${this.maxBytes})`);
      }
      onProgress(buf.byteLength);
      return buf;
    }
    const chunks: Uint8Array[] = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.byteLength;
        if (received > this.maxBytes) {
          await reader.cancel();
          throw new Error(`artifact exceeds maxBytes (${this.maxBytes})`);
        }
        chunks.push(value);
        onProgress(received);
      }
    }
    const out = new Uint8Array(received);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  /**
   * Apply a remote update instruction with full SHA-256 verification, atomic staging,
   * health verification, and automatic rollback on failure.
   */
  async apply(req: AgentUpdateApplyMsg, ctx?: { activeRooms?: number }): Promise<UpdateApplyResult> {
    if (this.inProgress) {
      return {
        ok: false,
        stage: this.stage,
        currentVersion: this.currentVersion,
        targetVersion: req.targetVersion,
        sha256Verified: false,
        rolledBack: false,
        message: "update already in progress",
      };
    }

    if (this.deferWhenBusy && (ctx?.activeRooms ?? 0) > 0) {
      this.pendingApply = req;
      this.emit("staging", 0, {
        targetVersion: req.targetVersion,
        message: `deferred silent update until ${ctx?.activeRooms} active room(s) disconnect`,
      });
      return {
        ok: true,
        stage: "staging",
        currentVersion: this.currentVersion,
        targetVersion: req.targetVersion,
        sha256Verified: false,
        rolledBack: false,
        deferred: true,
        message: "update deferred while session is active",
      };
    }

    if (!this.allowDowngrade && compareSemver(req.targetVersion, this.currentVersion) <= 0) {
      const msg = `target version ${req.targetVersion} is not newer than ${this.currentVersion}`;
      this.emit("failed", 0, { targetVersion: req.targetVersion, sha256Verified: false, message: msg });
      return {
        ok: false,
        stage: "failed",
        currentVersion: this.currentVersion,
        targetVersion: req.targetVersion,
        sha256Verified: false,
        rolledBack: false,
        message: msg,
      };
    }

    if (!HEX_64_RE.test(req.sha256.toLowerCase())) {
      const msg = "invalid expected SHA-256 digest format";
      this.emit("failed", 0, { targetVersion: req.targetVersion, sha256Verified: false, message: msg });
      return {
        ok: false,
        stage: "failed",
        currentVersion: this.currentVersion,
        targetVersion: req.targetVersion,
        sha256Verified: false,
        rolledBack: false,
        message: msg,
      };
    }

    if (req.sizeBytes <= 0 || req.sizeBytes > this.maxBytes) {
      const msg = `declared sizeBytes ${req.sizeBytes} exceeds allowed limit ${this.maxBytes}`;
      this.emit("failed", 0, { targetVersion: req.targetVersion, sha256Verified: false, message: msg });
      return {
        ok: false,
        stage: "failed",
        currentVersion: this.currentVersion,
        targetVersion: req.targetVersion,
        sha256Verified: false,
        rolledBack: false,
        message: msg,
      };
    }

    const urlCheck = this.validateDownloadUrl(req.downloadUrl);
    if (!urlCheck.ok) {
      const msg = urlCheck.reason ?? "invalid download URL";
      this.emit("failed", 0, { targetVersion: req.targetVersion, sha256Verified: false, message: msg });
      return {
        ok: false,
        stage: "failed",
        currentVersion: this.currentVersion,
        targetVersion: req.targetVersion,
        sha256Verified: false,
        rolledBack: false,
        message: msg,
      };
    }

    this.inProgress = true;
    this.pendingApply = null;
    const stagingDir = path.join(this.workDir, "staging");
    const stagedPath = path.join(stagingDir, `agent-${req.targetVersion.replace(/[^0-9A-Za-z._-]/g, "_")}.bin`);
    const currentPath = this.getActiveBinaryPath();
    const backupPath = this.getBackupBinaryPath();

    try {
      await fsp.mkdir(stagingDir, { recursive: true });
      this.emit("downloading", 5, { targetVersion: req.targetVersion, message: `downloading ${req.targetVersion}` });

      const bytes = await this.fetcher(req.downloadUrl, (received) => {
        const pct = Math.min(60, 5 + (received / Math.max(1, req.sizeBytes)) * 55);
        this.emit("downloading", pct, { targetVersion: req.targetVersion });
      });

      if (bytes.byteLength !== req.sizeBytes) {
        const msg = `size mismatch: expected ${req.sizeBytes} bytes, got ${bytes.byteLength}`;
        this.emit("failed", 65, { targetVersion: req.targetVersion, sha256Verified: false, message: msg });
        return {
          ok: false,
          stage: "failed",
          currentVersion: this.currentVersion,
          targetVersion: req.targetVersion,
          sha256Verified: false,
          rolledBack: false,
          message: msg,
        };
      }

      this.emit("verifying", 70, { targetVersion: req.targetVersion, message: "verifying SHA-256 digest" });
      const actualHex = computeSha256Hex(bytes);
      const shaOk = timingSafeSha256Equal(actualHex, req.sha256);
      if (!shaOk) {
        const msg = `SHA-256 mismatch: expected ${req.sha256}, got ${actualHex}`;
        this.emit("failed", 75, { targetVersion: req.targetVersion, sha256Verified: false, message: msg });
        return {
          ok: false,
          stage: "failed",
          currentVersion: this.currentVersion,
          targetVersion: req.targetVersion,
          sha256Verified: false,
          rolledBack: false,
          message: msg,
        };
      }

      if (this.verifySignature) {
        const sigOk = await this.verifySignature(bytes, req.signature);
        if (!sigOk) {
          const msg = "artifact signature verification failed";
          this.emit("failed", 78, { targetVersion: req.targetVersion, sha256Verified: true, message: msg });
          return {
            ok: false,
            stage: "failed",
            currentVersion: this.currentVersion,
            targetVersion: req.targetVersion,
            sha256Verified: true,
            rolledBack: false,
            message: msg,
          };
        }
      }

      this.emit("staging", 82, {
        targetVersion: req.targetVersion,
        sha256Verified: true,
        message: "writing verified artifact to staging",
      });
      await fsp.writeFile(stagedPath, bytes);

      // Atomic backup of previous active binary if present
      const hadCurrent = fs.existsSync(currentPath);
      if (hadCurrent) {
        await fsp.copyFile(currentPath, backupPath);
      }

      this.emit("restarting", 90, {
        targetVersion: req.targetVersion,
        sha256Verified: true,
        message: "atomically activating staged update",
      });
      await fsp.rename(stagedPath, currentPath);

      // Post-install health verification & rollback if requested
      let verifiedOk = true;
      let verifyError = "";
      if (this.verifyInstalled) {
        try {
          verifiedOk = await this.verifyInstalled(currentPath, req.targetVersion);
          if (!verifiedOk) verifyError = "post-install health check returned false";
        } catch (err) {
          verifiedOk = false;
          verifyError = err instanceof Error ? err.message : String(err);
        }
      }

      if (!verifiedOk) {
        const shouldRollback = req.rollbackOnFailure !== false;
        if (shouldRollback && hadCurrent && fs.existsSync(backupPath)) {
          await fsp.copyFile(backupPath, currentPath);
          const msg = `post-install check failed (${verifyError}); rolled back to ${this.currentVersion}`;
          this.emit("rolled_back", 100, {
            targetVersion: req.targetVersion,
            sha256Verified: true,
            message: msg,
          });
          return {
            ok: false,
            stage: "rolled_back",
            currentVersion: this.currentVersion,
            targetVersion: req.targetVersion,
            sha256Verified: true,
            rolledBack: true,
            installedPath: currentPath,
            message: msg,
          };
        }
        const msg = `post-install check failed (${verifyError})`;
        this.emit("failed", 100, { targetVersion: req.targetVersion, sha256Verified: true, message: msg });
        return {
          ok: false,
          stage: "failed",
          currentVersion: this.currentVersion,
          targetVersion: req.targetVersion,
          sha256Verified: true,
          rolledBack: false,
          message: msg,
        };
      }

      this.currentVersion = req.targetVersion;
      const versionMeta = path.join(this.workDir, "version.json");
      await fsp.writeFile(
        versionMeta,
        JSON.stringify({ version: this.currentVersion, sha256: actualHex, updatedAt: this.now() }, null, 2),
      );

      this.emit("verified", 100, {
        targetVersion: req.targetVersion,
        sha256Verified: true,
        message: `updated to ${req.targetVersion} (SHA-256 verified)`,
      });

      return {
        ok: true,
        stage: "verified",
        currentVersion: this.currentVersion,
        targetVersion: req.targetVersion,
        sha256Verified: true,
        rolledBack: false,
        installedPath: currentPath,
        message: `updated to ${req.targetVersion}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit("failed", 0, { targetVersion: req.targetVersion, sha256Verified: false, message: msg });
      return {
        ok: false,
        stage: "failed",
        currentVersion: this.currentVersion,
        targetVersion: req.targetVersion,
        sha256Verified: false,
        rolledBack: false,
        message: msg,
      };
    } finally {
      this.inProgress = false;
      await fsp.rm(stagedPath, { force: true }).catch(() => {});
    }
  }

  /** Apply a previously deferred silent update once all active sessions have disconnected. */
  async applyDeferredIfIdle(activeRooms: number): Promise<UpdateApplyResult | null> {
    if (activeRooms > 0 || !this.pendingApply) return null;
    const next = this.pendingApply;
    this.pendingApply = null;
    return this.apply(next, { activeRooms: 0 });
  }
}
