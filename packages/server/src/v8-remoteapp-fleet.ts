/**
 * YoYoRemote v8 — Seamless RemoteApp Catalog/Pin/Launch Engine +
 * Multi-Device Fleet Control Wall & Batch Job Orchestrator.
 *
 * Clean-room design from .re/evidence/v8/11-remoteapp-fleet-wall.md §5-§6
 * (behavioral shape only: scan -> pin -> launch -> focus, plus wall /
 * broadcast / batch jobs — all original YoYoRemote schemas):
 *
 *  - `RemoteAppRegistry`: per-device app catalog reporting
 *    (`app.catalog.report`), per-user pin/unpin ordering (`app.pin`),
 *    whitelist policy enforcement, launch/focus/close action dispatching
 *    (`app.launch`, `app.action`), and emulator/container app source
 *    tagging (`desktop` | `emulator` | `cloudpc` | `container`).
 *  - `FleetWallEngine`: per-user multi-device thumbnail walls (layouts,
 *    active/focus promotion, thumbnail refresh cadence), Broadcast Input
 *    Fan-Out (`fleet.broadcast.input` verifying per-device owner/share
 *    permissions before fanning out), and a Batch Fleet Job Dispatcher
 *    (`fleet.job.dispatch` / `fleet.job.status`, lifecycle
 *    queued -> running -> succeeded/failed/cancelled per target device
 *    with stdout/exitCode/duration ledger).
 *
 * Zero external dependencies (Node stdlib only), deterministic via
 * injectable clocks — mirroring `device-share.ts` / `ratelimit.ts` style.
 */

import { randomUUID } from "node:crypto";
import {
  isAppActionMsg,
  isAppCatalogReportMsg,
  isAppLaunchMsg,
  isAppPinMsg,
  isFleetBroadcastInputMsg,
  isFleetJobDispatchMsg,
  type AppActionMsg,
  type AppCatalogEntry,
  type AppCatalogReportMsg,
  type AppLaunchMsg,
  type AppPinMsg,
  type FleetBroadcastInputMsg,
  type FleetJobDispatchMsg,
  type FleetJobStatusMsg,
  type V8FleetJobStatus,
} from "@yoyoremote/protocol";
import { DeviceShareEngine, type SharePermissions } from "./device-share.ts";

// ---------------------------------------------------------------------------
// Shared small helpers
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function clone<T>(v: T): T {
  return v === undefined ? v : (structuredClone(v) as T);
}

/** Device-owner lookup: "who owns deviceId?" — injected so this module stays
 *  decoupled from the Store. Returning null means unknown device. */
export type DeviceOwnerResolver = (deviceId: string) => string | null;

export interface AccessChecker {
  /** Effective share permissions for (user, device) or null when no access. */
  getPermissions(deviceId: string, userId: string): SharePermissions | null;
  /** True when the user owns the device. */
  isOwner(deviceId: string, userId: string): boolean;
}

/**
 * Adapt a {@link DeviceShareEngine} + owner resolver into an
 * {@link AccessChecker}. The owner always has every permission; a shared
 * user gets their grant's permissions; everyone else gets null.
 */
export function checkerFromShareEngine(
  engine: DeviceShareEngine,
  resolveOwner: DeviceOwnerResolver,
): AccessChecker {
  return {
    getPermissions(deviceId, userId) {
      const ownerId = resolveOwner(deviceId);
      if (ownerId === null) return null;
      const access = engine.getEffectiveAccess(deviceId, userId, ownerId);
      return access.allowed && access.permissions ? { ...access.permissions } : null;
    },
    isOwner(deviceId, userId) {
      return resolveOwner(deviceId) === userId;
    },
  };
}

/** Adapter from a plain device->owner map (handy in tests / wirings). */
export function mapAccessChecker(
  owners: ReadonlyMap<string, string>,
  shares?: DeviceShareEngine,
): AccessChecker {
  if (shares) return checkerFromShareEngine(shares, (id) => owners.get(id) ?? null);
  return {
    getPermissions(deviceId, userId) {
      return owners.get(deviceId) === userId
        ? {
            canInput: true,
            canTransferFiles: true,
            canRunTerminal: true,
            canPowerControl: true,
            canAnnotate: true,
          }
        : null;
    },
    isOwner(deviceId, userId) {
      return owners.get(deviceId) === userId;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. RemoteAppRegistry
// ---------------------------------------------------------------------------

/** Where a catalogued app comes from. */
export const APP_SOURCES = ["desktop", "emulator", "cloudpc", "container"] as const;
export type AppSource = (typeof APP_SOURCES)[number];

/** Normalized catalog entry kept by the registry (superset of the wire shape). */
export interface RemoteApp {
  appId: string;
  deviceId: string;
  name: string;
  /** Executable path (desktop) or package name (emulator/container). */
  targetPath: string;
  icon?: string;
  /** sha256 of icon bytes when the agent reports it. */
  iconHash?: string;
  source: AppSource;
  /** Optional emulator Player/container index (emulator source only). */
  playerIndex?: number;
  running: boolean;
  /** Epoch ms of the last agent state report (0 = never reported). */
  reportedAt: number;
}

/** One pin row. Pins are server-owned truth: per (userId, deviceId), ordered. */
export interface PinnedApp {
  userId: string;
  deviceId: string;
  appId: string;
  pinnedAt: number;
  /** Monotonic order within (userId, deviceId); lower = earlier. */
  order: number;
}

/** Ledger row for a dispatched launch/action. */
export interface AppLaunchRecord {
  id: string;
  kind: "launch" | "action";
  action?: string;
  deviceId: string;
  appId: string;
  roomId: string;
  requestedBy: string;
  args?: string[];
  cwd?: string;
  params?: Record<string, unknown>;
  state: "queued" | "sent" | "acked" | "running" | "failed";
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export type RegistryErrorCode =
  | "INVALID_MESSAGE"
  | "APP_NOT_FOUND"
  | "APP_BLOCKED"
  | "PIN_LIMIT_EXCEEDED"
  | "FORBIDDEN"
  | "DEVICE_NOT_FOUND";

export class RegistryError extends Error {
  readonly code: RegistryErrorCode;
  readonly status: number;
  constructor(code: RegistryErrorCode, message: string, status: number) {
    super(message);
    this.name = "RegistryError";
    this.code = code;
    this.status = status;
  }
}

export interface RemoteAppRegistryOptions {
  access: AccessChecker;
  /** Max pins per (user, device), e.g. 24 (v8 choice in evidence §5.1). Default 24. */
  maxPinsPerDevice?: number;
  /** Max catalog entries kept per device. Default 5000 (wire cap). */
  maxCatalogPerDevice?: number;
  /** Max launch records retained (oldest evicted). Default 1000. */
  maxLaunchRecords?: number;
  /** Sink for dispatched actions: (record) => void. Default: ledger only. */
  onDispatch?: (record: AppLaunchRecord) => void;
  /** Sink for audit events (kind, actor, detail). Default: no-op. */
  onAudit?: (kind: string, actor: string, detail: string) => void;
  /** Invoked whenever persistent pins or whitelist policy mutate (not on ephemeral catalog/launches or importSnapshot). */
  onChange?: () => void;
  now?: () => number;
}

export interface RemoteAppSnapshot {
  pins: PinnedApp[];
  policy: { enabled: boolean; allow: string[]; deny: string[] };
}

export interface CatalogReportResult {
  deviceId: string;
  accepted: number;
  blocked: number;
  staleRemoved: number;
  checkedAt: number;
}

/** Normalize an agent-supplied source tag; unknown tags fall back to desktop
 *  unless an emulator playerIndex hints otherwise. */
export function normalizeAppSource(raw: unknown, playerIndex?: unknown): AppSource {
  if (
    raw === "desktop" ||
    raw === "emulator" ||
    raw === "cloudpc" ||
    raw === "container"
  ) {
    return raw;
  }
  if (typeof playerIndex === "number" && Number.isFinite(playerIndex)) return "emulator";
  return "desktop";
}

/** Stable synthetic appId for entries that only carry a path (never empty). */
export function deriveAppId(deviceId: string, targetPathOrName: string): string {
  const slug = targetPathOrName
    .trim()
    .toLowerCase()
    .replace(/\\/g, "/")
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug ? `${deviceId}:${slug}` : `${deviceId}:${targetPathOrName}`;
}

interface WhitelistPolicy {
  enabled: boolean;
  /** Exact appIds / names / targetPaths (lowercased match set). */
  allow: Set<string>;
  /** Patterns that always block (lowercased substring or glob-ish trailing *). */
  deny: Set<string>;
}

function matchesPattern(value: string, pattern: string): boolean {
  const v = value.toLowerCase();
  let p = pattern.toLowerCase();
  const leadStar = p.startsWith("*");
  const trailStar = p.endsWith("*");
  if (leadStar) p = p.slice(1);
  if (trailStar && p.length > 0) p = p.slice(0, -1);
  if (leadStar && trailStar) return v.includes(p); // *core* -> substring
  if (leadStar) return v.endsWith(p); // *suffix
  if (trailStar) return v.startsWith(p); // prefix*
  return v === p || v.includes(p);
}

export class RemoteAppRegistry {
  private readonly access: AccessChecker;
  private readonly maxPinsPerDevice: number;
  private readonly maxCatalogPerDevice: number;
  private readonly maxLaunchRecords: number;
  private readonly onDispatch?: (record: AppLaunchRecord) => void;
  private readonly onAudit?: (kind: string, actor: string, detail: string) => void;
  private onChange?: () => void;
  private readonly now: () => number;

  /** deviceId -> appId -> RemoteApp */
  private readonly catalog = new Map<string, Map<string, RemoteApp>>();
  /** `${userId}\0${deviceId}` -> ordered pins (ascending order) */
  private readonly pins = new Map<string, PinnedApp[]>();
  private readonly launches = new Map<string, AppLaunchRecord>();
  private policy: WhitelistPolicy = { enabled: false, allow: new Set(), deny: new Set() };

  constructor(opts: RemoteAppRegistryOptions) {
    if (!opts?.access) throw new Error("RemoteAppRegistry: access checker is required");
    this.access = opts.access;
    this.maxPinsPerDevice = Math.max(1, Math.floor(opts.maxPinsPerDevice ?? 24));
    this.maxCatalogPerDevice = Math.max(1, Math.floor(opts.maxCatalogPerDevice ?? 5000));
    this.maxLaunchRecords = Math.max(1, Math.floor(opts.maxLaunchRecords ?? 1000));
    this.onDispatch = opts.onDispatch;
    this.onAudit = opts.onAudit;
    this.onChange = opts.onChange;
    this.now = opts.now ?? Date.now;
  }

  /** Register or replace persistence change callback. */
  setOnChange(cb: (() => void) | undefined): void {
    this.onChange = cb;
  }

  // ---- whitelist policy ----------------------------------------------------

  /**
   * Replace the global whitelist policy (admin-managed). When `enabled` and
   * the allow-set is non-empty, only matching apps may be catalogued /
   * launched; deny patterns always block. Matching is against appId, name
   * and targetPath (case-insensitive, `*prefix` / `suffix*` globs).
   */
  setWhitelistPolicy(policy: {
    enabled?: boolean;
    allow?: string[];
    deny?: string[];
  }): { enabled: boolean; allow: string[]; deny: string[] } {
    const out = this.applyWhitelistPolicy(policy);
    this.onChange?.();
    return out;
  }

  private applyWhitelistPolicy(policy: {
    enabled?: boolean;
    allow?: string[];
    deny?: string[];
  }): { enabled: boolean; allow: string[]; deny: string[] } {
    const allow = new Set((policy.allow ?? []).filter(isNonEmptyString).map((s) => s.toLowerCase()));
    const deny = new Set((policy.deny ?? []).filter(isNonEmptyString).map((s) => s.toLowerCase()));
    this.policy = { enabled: policy.enabled ?? allow.size > 0, allow, deny };
    // Prune already-catalogued apps that the new policy blocks.
    for (const [deviceId, apps] of this.catalog) {
      for (const [appId, app] of apps) {
        if (this.isBlocked(app)) apps.delete(appId);
      }
      if (apps.size === 0) this.catalog.delete(deviceId);
    }
    return this.getWhitelistPolicy();
  }

  getWhitelistPolicy(): { enabled: boolean; allow: string[]; deny: string[] } {
    return {
      enabled: this.policy.enabled,
      allow: [...this.policy.allow],
      deny: [...this.policy.deny],
    };
  }

  private isBlocked(app: Pick<RemoteApp, "appId" | "name" | "targetPath">): boolean {
    const fields = [app.appId, app.name, app.targetPath];
    for (const p of this.policy.deny) {
      if (fields.some((f) => matchesPattern(f, p))) return true;
    }
    if (this.policy.enabled && this.policy.allow.size > 0) {
      const allowed = fields.some((f) => [...this.policy.allow].some((p) => matchesPattern(f, p)));
      if (!allowed) return true;
    }
    return false;
  }

  /** Would this (hypothetical) entry be blocked by the whitelist policy? */
  isWhitelistedBlocked(appId: string, name: string, targetPath: string): boolean {
    return this.isBlocked({ appId, name, targetPath });
  }

  // ---- catalog -------------------------------------------------------------

  /**
   * Ingest an `app.catalog.report`. The report replaces the device catalog
   * (stale entries are removed), whitelist-blocked entries are dropped and
   * counted, and per-user pin flags are re-applied on read. Returns counts.
   */
  ingestCatalogReport(msg: AppCatalogReportMsg): CatalogReportResult {
    if (!isAppCatalogReportMsg(msg)) {
      throw new RegistryError("INVALID_MESSAGE", "invalid app.catalog.report", 422);
    }
    const checkedAt = typeof msg.checkedAt === "number" ? msg.checkedAt : this.now();
    const previous = this.catalog.get(msg.deviceId) ?? new Map<string, RemoteApp>();
    const next = new Map<string, RemoteApp>();
    let blocked = 0;
    for (const raw of msg.apps) {
      const ext = raw as AppCatalogEntry & {
        source?: unknown;
        playerIndex?: unknown;
        iconHash?: unknown;
        targetPath?: unknown;
      };
      const targetPath =
        (isNonEmptyString(ext.targetPath) ? ext.targetPath : undefined) ??
        (isNonEmptyString(raw.path) ? raw.path : "") ??
        "";
      const app: RemoteApp = {
        appId: raw.appId,
        deviceId: msg.deviceId,
        name: raw.name,
        targetPath,
        ...(isNonEmptyString(raw.icon) ? { icon: raw.icon } : {}),
        ...(isNonEmptyString(ext.iconHash) ? { iconHash: ext.iconHash } : {}),
        source: normalizeAppSource(ext.source, ext.playerIndex),
        ...(typeof ext.playerIndex === "number" && Number.isFinite(ext.playerIndex)
          ? { playerIndex: Math.floor(ext.playerIndex) }
          : {}),
        running: raw.running === true,
        reportedAt: checkedAt,
      };
      if (this.isBlocked(app)) {
        blocked++;
        continue;
      }
      if (next.size < this.maxCatalogPerDevice) next.set(app.appId, app);
    }
    let staleRemoved = 0;
    for (const id of previous.keys()) {
      if (!next.has(id)) staleRemoved++;
    }
    if (next.size === 0) this.catalog.delete(msg.deviceId);
    else this.catalog.set(msg.deviceId, next);
    this.onAudit?.(
      "app.catalog.report",
      msg.deviceId,
      `device=${msg.deviceId} accepted=${next.size} blocked=${blocked} staleRemoved=${staleRemoved}`,
    );
    return { deviceId: msg.deviceId, accepted: next.size, blocked, staleRemoved, checkedAt };
  }

  /** Catalog for a device (optionally substring-filtered), pin flags applied
   *  for `viewerId` when given. Blocked apps never appear. */
  getCatalog(deviceId: string, opts?: { query?: string; viewerId?: string }): RemoteApp[] {
    const apps = this.catalog.get(deviceId);
    if (!apps) return [];
    const q = opts?.query?.trim().toLowerCase();
    const out: RemoteApp[] = [];
    for (const app of apps.values()) {
      if (this.isBlocked(app)) continue;
      if (q && !(app.name.toLowerCase().includes(q) || app.appId.toLowerCase().includes(q) || app.targetPath.toLowerCase().includes(q))) {
        continue;
      }
      out.push(clone(app));
    }
    out.sort((a, b) => a.name.localeCompare(b.name) || a.appId.localeCompare(b.appId));
    return out;
  }

  getApp(deviceId: string, appId: string): RemoteApp | null {
    const app = this.catalog.get(deviceId)?.get(appId);
    if (!app || this.isBlocked(app)) return null;
    return clone(app);
  }

  /** Apply a partial running-state push (`app.state` style): updates only
   *  the `running` flag + reportedAt for known apps; unknown ids are ignored. */
  applyRunningStates(
    deviceId: string,
    states: Array<{ appId: string; running: boolean }>,
    at: number = this.now(),
  ): number {
    const apps = this.catalog.get(deviceId);
    if (!apps) return 0;
    let updated = 0;
    for (const s of states) {
      const app = apps.get(s.appId);
      if (app) {
        app.running = s.running === true;
        app.reportedAt = at;
        updated++;
      }
    }
    return updated;
  }

  removeDevice(deviceId: string): void {
    this.catalog.delete(deviceId);
    let pinsChanged = false;
    for (const [key, pins] of this.pins) {
      const next = pins.filter((p) => p.deviceId !== deviceId);
      if (next.length !== pins.length) pinsChanged = true;
      if (next.length === 0) this.pins.delete(key);
      else this.pins.set(key, next);
    }
    if (pinsChanged) this.onChange?.();
  }

  /** Drop a device's catalog (device offline) but keep pins (server truth). */
  clearCatalog(deviceId: string): void {
    this.catalog.delete(deviceId);
  }

  // ---- pins ------------------------------------------------------------------

  private pinKey(userId: string, deviceId: string): string {
    return `${userId}\0${deviceId}`;
  }

  /**
   * Pin/unpin (`app.pin`). Idempotent: re-pinning an already pinned app is a
   * no-op that keeps its slot; unpinning a missing pin is a no-op. Exceeding
   * the per-(user,device) cap throws `PIN_LIMIT_EXCEEDED` (422) — mirroring
   * UU's `pin_count_exceeded` rejection. Returns the ordered pin list.
   */
  handlePin(msg: AppPinMsg, userId: string): PinnedApp[] {
    if (!isAppPinMsg(msg)) {
      throw new RegistryError("INVALID_MESSAGE", "invalid app.pin", 422);
    }
    if (!isNonEmptyString(userId)) {
      throw new RegistryError("FORBIDDEN", "userId is required to pin", 403);
    }
    const key = this.pinKey(userId, msg.deviceId);
    const pins = this.pins.get(key) ?? [];
    const existingIdx = pins.findIndex((p) => p.appId === msg.appId);

    if (!msg.pinned) {
      if (existingIdx >= 0) {
        pins.splice(existingIdx, 1);
        pins.forEach((p, i) => (p.order = i));
        this.pins.set(key, pins);
        this.onAudit?.("app.pin.remove", userId, `device=${msg.deviceId} app=${msg.appId}`);
        this.onChange?.();
      }
      return clone(pins);
    }

    if (existingIdx >= 0) return clone(pins); // idempotent
    if (pins.length >= this.maxPinsPerDevice) {
      throw new RegistryError(
        "PIN_LIMIT_EXCEEDED",
        `pin_count_exceeded: max ${this.maxPinsPerDevice} pins per device`,
        422,
      );
    }
    const maxOrder = pins.reduce((m, p) => Math.max(m, p.order), -1);
    pins.push({
      userId,
      deviceId: msg.deviceId,
      appId: msg.appId,
      pinnedAt: this.now(),
      order: maxOrder + 1,
    });
    this.pins.set(key, pins);
    this.onAudit?.("app.pin.add", userId, `device=${msg.deviceId} app=${msg.appId} order=${maxOrder + 1}`);
    this.onChange?.();
    return clone(pins);
  }

  /** Ordered pins for (user, device), ascending order. */
  listPins(userId: string, deviceId: string): PinnedApp[] {
    const pins = this.pins.get(this.pinKey(userId, deviceId)) ?? [];
    return clone([...pins].sort((a, b) => a.order - b.order));
  }

  isPinned(userId: string, deviceId: string, appId: string): boolean {
    return (this.pins.get(this.pinKey(userId, deviceId)) ?? []).some((p) => p.appId === appId);
  }

  /** Reorder pins: `orderedAppIds` becomes the new sequence. Unknown ids are
   *  dropped; omitted pinned apps keep their relative order at the tail. */
  reorderPins(userId: string, deviceId: string, orderedAppIds: string[]): PinnedApp[] {
    const key = this.pinKey(userId, deviceId);
    const pins = this.pins.get(key) ?? [];
    if (pins.length === 0) return [];
    const byId = new Map(pins.map((p) => [p.appId, p]));
    const seen = new Set<string>();
    const next: PinnedApp[] = [];
    for (const id of orderedAppIds) {
      const pin = byId.get(id);
      if (pin && !seen.has(id)) {
        pin.order = next.length;
        next.push(pin);
        seen.add(id);
      }
    }
    for (const pin of [...pins].sort((a, b) => a.order - b.order)) {
      if (!seen.has(pin.appId)) {
        pin.order = next.length;
        next.push(pin);
        seen.add(pin.appId);
      }
    }
    this.pins.set(key, next);
    this.onChange?.();
    return clone(next);
  }

  // ---- launch / focus / close dispatch ---------------------------------------

  private requireControl(deviceId: string, userId: string, verb: string): void {
    const perms = this.access.getPermissions(deviceId, userId);
    if (!perms) {
      throw new RegistryError("FORBIDDEN", `no access to device ${deviceId} for ${verb}`, 403);
    }
    if (!perms.canInput) {
      throw new RegistryError("FORBIDDEN", `viewer role cannot ${verb} (canInput=false)`, 403);
    }
  }

  private newLaunchRecord(partial: Omit<AppLaunchRecord, "id" | "state" | "createdAt" | "updatedAt">): AppLaunchRecord {
    const now = this.now();
    const record: AppLaunchRecord = {
      ...partial,
      id: randomUUID(),
      state: "queued",
      createdAt: now,
      updatedAt: now,
    };
    this.launches.set(record.id, record);
    // bounded ledger: evict oldest
    while (this.launches.size > this.maxLaunchRecords) {
      const oldest = this.launches.keys().next().value as string;
      this.launches.delete(oldest);
    }
    return record;
  }

  /**
   * Dispatch an `app.launch`. Validates the message, enforces control
   * permission + whitelist, records the ledger entry, transitions
   * queued -> sent, and hands off to `onDispatch`. The caller (hub) is
   * responsible for forwarding the queued record to the agent; this
   * registry never performs I/O itself.
   */
  dispatchLaunch(msg: AppLaunchMsg, requestedBy: string): AppLaunchRecord {
    if (!isAppLaunchMsg(msg)) {
      throw new RegistryError("INVALID_MESSAGE", "invalid app.launch", 422);
    }
    this.requireControl(msg.deviceId, requestedBy, "launch apps");
    const app = this.getApp(msg.deviceId, msg.appId);
    if (!app) {
      const known = this.catalog.get(msg.deviceId)?.get(msg.appId);
      if (known && this.isBlocked(known)) {
        throw new RegistryError("APP_BLOCKED", `app ${msg.appId} is blocked by whitelist policy`, 403);
      }
      throw new RegistryError("APP_NOT_FOUND", `app ${msg.appId} not in catalog of ${msg.deviceId}`, 404);
    }
    const record = this.newLaunchRecord({
      kind: "launch",
      deviceId: msg.deviceId,
      appId: msg.appId,
      roomId: msg.roomId,
      requestedBy,
      ...(msg.args ? { args: [...msg.args] } : {}),
      ...(msg.cwd ? { cwd: msg.cwd } : {}),
    });
    record.state = "sent";
    record.updatedAt = this.now();
    this.onDispatch?.(clone(record));
    this.onAudit?.("app.launch", requestedBy, `device=${msg.deviceId} app=${msg.appId} id=${record.id} source=${app.source}`);
    return clone(record);
  }

  /** Dispatch an `app.action` (focus/close/minimize/close_window/...). */
  dispatchAction(msg: AppActionMsg, requestedBy: string): AppLaunchRecord {
    if (!isAppActionMsg(msg)) {
      throw new RegistryError("INVALID_MESSAGE", "invalid app.action", 422);
    }
    this.requireControl(msg.deviceId, requestedBy, `perform app action ${msg.action}`);
    const app = this.getApp(msg.deviceId, msg.appId);
    if (!app) {
      const known = this.catalog.get(msg.deviceId)?.get(msg.appId);
      if (known && this.isBlocked(known)) {
        throw new RegistryError("APP_BLOCKED", `app ${msg.appId} is blocked by whitelist policy`, 403);
      }
      throw new RegistryError("APP_NOT_FOUND", `app ${msg.appId} not in catalog of ${msg.deviceId}`, 404);
    }
    const record = this.newLaunchRecord({
      kind: "action",
      action: msg.action,
      deviceId: msg.deviceId,
      appId: msg.appId,
      roomId: msg.roomId,
      requestedBy,
      ...(msg.params ? { params: clone(msg.params) } : {}),
    });
    record.state = "sent";
    record.updatedAt = this.now();
    this.onDispatch?.(clone(record));
    this.onAudit?.("app.action", requestedBy, `device=${msg.deviceId} app=${msg.appId} action=${msg.action} id=${record.id}`);
    return clone(record);
  }

  /** Ack a previously dispatched record (agent -> hub). Idempotent for
   *  already-terminal records. Returns null for unknown ids. */
  ackLaunch(
    recordId: string,
    outcome: { ok: boolean; error?: string; running?: boolean },
  ): AppLaunchRecord | null {
    const record = this.launches.get(recordId);
    if (!record) return null;
    if (record.state === "failed") return clone(record);
    if (outcome.ok) {
      record.state = outcome.running ? "running" : "acked";
      record.error = undefined;
      if (outcome.running !== undefined) {
        const app = this.catalog.get(record.deviceId)?.get(record.appId);
        if (app) app.running = outcome.running;
      }
      if (record.kind === "action" && (record.action === "close" || record.action === "close_window")) {
        const app = this.catalog.get(record.deviceId)?.get(record.appId);
        if (app) app.running = false;
      }
    } else {
      record.state = "failed";
      record.error = outcome.error ?? "agent rejected launch";
    }
    record.updatedAt = this.now();
    this.onAudit?.("app.launch.ack", record.requestedBy, `id=${record.id} ok=${outcome.ok} state=${record.state}`);
    return clone(record);
  }

  getLaunch(recordId: string): AppLaunchRecord | null {
    const r = this.launches.get(recordId);
    return r ? clone(r) : null;
  }

  listLaunches(filter?: { deviceId?: string; userId?: string; appId?: string }): AppLaunchRecord[] {
    const out: AppLaunchRecord[] = [];
    for (const r of this.launches.values()) {
      if (filter?.deviceId && r.deviceId !== filter.deviceId) continue;
      if (filter?.userId && r.requestedBy !== filter.userId) continue;
      if (filter?.appId && r.appId !== filter.appId) continue;
      out.push(clone(r));
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Snapshot/restore pins + policy (catalog is agent-reported cache and is
   *  intentionally not persisted here — mirrors evidence §5.1). */
  exportSnapshot(): RemoteAppSnapshot {
    const pins: PinnedApp[] = [];
    for (const list of this.pins.values()) pins.push(...clone(list));
    return { pins, policy: this.getWhitelistPolicy() };
  }

  importSnapshot(snap: {
    pins?: PinnedApp[];
    policy?: { enabled?: boolean; allow?: string[]; deny?: string[] };
  }): void {
    this.pins.clear();
    for (const pin of snap.pins ?? []) {
      if (!pin || !isNonEmptyString(pin.userId) || !isNonEmptyString(pin.deviceId) || !isNonEmptyString(pin.appId)) continue;
      const key = this.pinKey(pin.userId, pin.deviceId);
      const list = this.pins.get(key) ?? [];
      list.push({ ...pin });
      this.pins.set(key, list);
    }
    for (const list of this.pins.values()) {
      list.sort((a, b) => a.order - b.order).forEach((p, i) => (p.order = i));
    }
    if (snap.policy) this.applyWhitelistPolicy(snap.policy);
    else this.applyWhitelistPolicy({ enabled: false, allow: [], deny: [] });
  }
}

// ---------------------------------------------------------------------------
// 2. FleetWallEngine
// ---------------------------------------------------------------------------

/** Layout presets for a user's wall. */
export const WALL_LAYOUTS = ["1", "4", "9", "16", "flex"] as const;
export type WallLayout = (typeof WALL_LAYOUTS)[number];

export interface WallTileThumb {
  hash: string;
  capturedAt: number;
  width: number;
  height: number;
  /** Base64 thumbnail bytes when the caller transports them inline. */
  b64?: string;
}

export interface WallTile {
  deviceId: string;
  online: boolean;
  /** Epoch ms the device was last seen online (0 = never). */
  lastSeen: number;
  thumb: WallTileThumb | null;
  /** True when the tile is the user's active/focus device. */
  focused: boolean;
  /** Running app names/ids reported for this device (best effort). */
  runningApps: string[];
  /** Whether a thumbnail refresh is currently due. */
  refreshDue: boolean;
}

export interface WallLayoutState {
  userId: string;
  layout: WallLayout;
  /** Ordered device ids as placed on the wall. */
  deviceIds: string[];
  /** Active/focus device (promoted tile) or null. */
  focusDeviceId: string | null;
  updatedAt: number;
}

export interface BroadcastTargetResult {
  deviceId: string;
  ok: boolean;
  /** Machine-readable denial/failure reason when !ok. */
  reason?: "NO_ACCESS" | "VIEW_ONLY" | "DEVICE_OFFLINE" | "RATE_LIMITED";
  error?: string;
}

export interface BroadcastResult {
  fleetId: string;
  accepted: BroadcastTargetResult[];
  rejected: BroadcastTargetResult[];
  /** Devices the input was actually fanned out to (== accepted ok). */
  delivered: string[];
}

export type FleetJobPhase = "queued" | "running" | "succeeded" | "failed" | "cancelled";

/** Ledger row for one (job, device) leg of a batch fleet job. */
export interface FleetJobLeg {
  jobId: string;
  fleetId: string;
  deviceId: string;
  jobType: string;
  payload?: Record<string, unknown>;
  status: FleetJobPhase;
  progressPct: number;
  message?: string;
  stdout?: string;
  exitCode?: number;
  error?: string;
  /** Epoch ms timestamps. */
  queuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  timeoutMs?: number;
  requestedBy: string;
}

export interface FleetJobSummary {
  jobId: string;
  fleetId: string;
  jobType: string;
  requestedBy: string;
  total: number;
  queued: number;
  running: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  /** "queued" while any leg is queued/running, else terminal rollup. */
  status: FleetJobPhase;
  createdAt: number;
  updatedAt: number;
}

export type FleetErrorCode =
  | "INVALID_MESSAGE"
  | "FORBIDDEN"
  | "JOB_NOT_FOUND"
  | "JOB_TERMINAL"
  | "DEVICE_NOT_FOUND"
  | "DUPLICATE_JOB";

export class FleetError extends Error {
  readonly code: FleetErrorCode;
  readonly status: number;
  constructor(code: FleetErrorCode, message: string, status: number) {
    super(message);
    this.name = "FleetError";
    this.code = code;
    this.status = status;
  }
}

export interface FleetWallOptions {
  access: AccessChecker;
  /** Device liveness probe. Default: every device treated as online. */
  isOnline?: (deviceId: string) => boolean;
  /** Thumbnail refresh cadence per tile (ms). Default 1000 (≤1 fps, evidence §6.1). */
  thumbRefreshMs?: number;
  /** A thumb older than this is stale/greyed. Default = 5 * thumbRefreshMs. */
  thumbStaleMs?: number;
  /** Max broadcast fan-outs per user per window. Default 120. */
  broadcastRateMax?: number;
  /** Sliding window (ms) for the broadcast rate cap. Default 60_000. */
  broadcastRateWindowMs?: number;
  /** Max retained job ledgers (legs evicted oldest-first). Default 2000. */
  maxJobLegs?: number;
  /** Default per-leg timeout (ms) when dispatch omits timeoutMs. Default 60_000. */
  defaultJobTimeoutMs?: number;
  onBroadcast?: (deviceId: string, msg: FleetBroadcastInputMsg, actor: string) => void;
  onJobDispatch?: (leg: FleetJobLeg) => void;
  onAudit?: (kind: string, actor: string, detail: string) => void;
  now?: () => number;
}

const DEFAULT_JOB_TIMEOUT_MS = 60_000;

export class FleetWallEngine {
  private readonly access: AccessChecker;
  private readonly isOnline: (deviceId: string) => boolean;
  private readonly thumbRefreshMs: number;
  private readonly thumbStaleMs: number;
  private readonly broadcastRateMax: number;
  private readonly broadcastRateWindowMs: number;
  private readonly maxJobLegs: number;
  private readonly defaultJobTimeoutMs: number;
  private readonly onBroadcast?: (deviceId: string, msg: FleetBroadcastInputMsg, actor: string) => void;
  private readonly onJobDispatch?: (leg: FleetJobLeg) => void;
  private readonly onAudit?: (kind: string, actor: string, detail: string) => void;
  private readonly now: () => number;

  /** userId -> wall state */
  private readonly walls = new Map<string, WallLayoutState>();
  /** deviceId -> latest thumbnail */
  private readonly thumbs = new Map<string, WallTileThumb>();
  /** deviceId -> lastSeen epoch ms (wall bookkeeping) */
  private readonly lastSeen = new Map<string, number>();
  /** deviceId -> running app ids/names */
  private readonly runningByDevice = new Map<string, string[]>();
  /** userId -> broadcast timestamps (rate cap) */
  private readonly broadcastLog = new Map<string, number[]>();
  /** `${jobId}\0${deviceId}` -> leg */
  private readonly legs = new Map<string, FleetJobLeg>();
  /** jobId -> legs snapshot meta */
  private readonly jobMeta = new Map<string, { fleetId: string; jobType: string; requestedBy: string; createdAt: number }>();

  constructor(opts: FleetWallOptions) {
    if (!opts?.access) throw new Error("FleetWallEngine: access checker is required");
    this.access = opts.access;
    this.isOnline = opts.isOnline ?? (() => true);
    this.thumbRefreshMs = Math.max(100, Math.floor(opts.thumbRefreshMs ?? 1000));
    this.thumbStaleMs = Math.max(this.thumbRefreshMs, Math.floor(opts.thumbStaleMs ?? this.thumbRefreshMs * 5));
    this.broadcastRateMax = Math.max(1, Math.floor(opts.broadcastRateMax ?? 120));
    this.broadcastRateWindowMs = Math.max(1, Math.floor(opts.broadcastRateWindowMs ?? 60_000));
    this.maxJobLegs = Math.max(1, Math.floor(opts.maxJobLegs ?? 2000));
    this.defaultJobTimeoutMs = Math.max(1, Math.floor(opts.defaultJobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS));
    this.onBroadcast = opts.onBroadcast;
    this.onJobDispatch = opts.onJobDispatch;
    this.onAudit = opts.onAudit;
    this.now = opts.now ?? Date.now;
  }

  get thumbRefreshIntervalMs(): number {
    return this.thumbRefreshMs;
  }

  // ---- wall layout & tiles ---------------------------------------------------

  /** Create/replace a user's wall layout. Device ids are deduped and capped
   *  at 512; focus falls back to the first device when the previous focus
   *  is not part of the new layout. */
  setWallLayout(
    userId: string,
    layout: WallLayout,
    deviceIds: string[],
  ): WallLayoutState {
    if (!isNonEmptyString(userId)) throw new FleetError("INVALID_MESSAGE", "userId is required", 422);
    if (!(WALL_LAYOUTS as readonly string[]).includes(layout)) {
      throw new FleetError("INVALID_MESSAGE", `invalid wall layout ${String(layout)}`, 422);
    }
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const id of deviceIds ?? []) {
      if (isNonEmptyString(id) && !seen.has(id)) {
        seen.add(id);
        if (!this.access.getPermissions(id, userId)) continue;
        deduped.push(id);
      }
      if (deduped.length >= 512) break;
    }
    const prev = this.walls.get(userId);
    const focusDeviceId =
      prev?.focusDeviceId && deduped.includes(prev.focusDeviceId)
        ? prev.focusDeviceId
        : (deduped[0] ?? null);
    const state: WallLayoutState = {
      userId,
      layout,
      deviceIds: deduped,
      focusDeviceId,
      updatedAt: this.now(),
    };
    this.walls.set(userId, state);
    for (const id of deduped) {
      if (!this.lastSeen.has(id)) this.lastSeen.set(id, this.isOnline(id) ? this.now() : 0);
    }
    return clone(state);
  }

  getWallLayout(userId: string): WallLayoutState | null {
    if (!isNonEmptyString(userId)) return null;
    const w = this.walls.get(userId);
    if (!w) return null;
    const deviceIds = w.deviceIds.filter((id) => this.access.getPermissions(id, userId) !== null);
    const focusDeviceId =
      w.focusDeviceId && deviceIds.includes(w.focusDeviceId)
        ? w.focusDeviceId
        : null;
    return clone({ ...w, deviceIds, focusDeviceId });
  }

  /** Promote a device to the user's active/focus slot ("click tile ->
   *  promote" in evidence §6.1). The device joins the wall if absent. */
  promoteFocus(userId: string, deviceId: string): WallLayoutState {
    if (!isNonEmptyString(userId)) {
      throw new FleetError("INVALID_MESSAGE", "userId is required", 422);
    }
    if (!isNonEmptyString(deviceId)) {
      throw new FleetError("INVALID_MESSAGE", "deviceId is required", 422);
    }
    if (!this.access.getPermissions(deviceId, userId)) {
      throw new FleetError("FORBIDDEN", `actor ${userId} has no access to ${deviceId}`, 403);
    }
    let wall = this.walls.get(userId);
    if (!wall) {
      wall = { userId, layout: "9", deviceIds: [], focusDeviceId: null, updatedAt: this.now() };
      this.walls.set(userId, wall);
    }
    wall.deviceIds = wall.deviceIds.filter((id) => this.access.getPermissions(id, userId) !== null);
    if (!wall.deviceIds.includes(deviceId)) wall.deviceIds.push(deviceId);
    wall.focusDeviceId = deviceId;
    wall.updatedAt = this.now();
    if (!this.lastSeen.has(deviceId)) {
      this.lastSeen.set(deviceId, this.isOnline(deviceId) ? this.now() : 0);
    }
    this.onAudit?.("fleet.wall.focus", userId, `device=${deviceId}`);
    return clone(wall);
  }

  /** Demote focus (back to wall): clears the focus slot but keeps tiles. */
  demoteFocus(userId: string): WallLayoutState | null {
    const wall = this.walls.get(userId);
    if (!wall) return null;
    wall.focusDeviceId = null;
    wall.updatedAt = this.now();
    return clone(wall);
  }

  /** Record a device's latest thumbnail (`fleet.thumb` push). Hash-deduped:
   *  an identical hash as the current thumb is a no-op (returns false). */
  ingestThumbnail(
    deviceId: string,
    thumb: { hash: string; capturedAt?: number; width?: number; height?: number; b64?: string },
  ): boolean {
    if (!isNonEmptyString(deviceId) || !isNonEmptyString(thumb?.hash)) return false;
    const prev = this.thumbs.get(deviceId);
    if (prev && prev.hash === thumb.hash) return false;
    const now = this.now();
    this.thumbs.set(deviceId, {
      hash: thumb.hash,
      capturedAt: typeof thumb.capturedAt === "number" ? thumb.capturedAt : now,
      width: Math.max(1, Math.floor(thumb.width ?? 320)),
      height: Math.max(1, Math.floor(thumb.height ?? 180)),
      ...(isNonEmptyString(thumb.b64) ? { b64: thumb.b64 } : {}),
    });
    this.lastSeen.set(deviceId, now);
    return true;
  }

  /** Record the running-app rollup for a wall tile. */
  setRunningApps(deviceId: string, runningApps: string[]): void {
    this.runningByDevice.set(
      deviceId,
      [...new Set((runningApps ?? []).filter(isNonEmptyString))].slice(0, 256),
    );
  }

  /** Mark a device seen/unseen for wall bookkeeping. */
  noteDeviceSeen(deviceId: string, online: boolean, at: number = this.now()): void {
    if (online) this.lastSeen.set(deviceId, at);
    else if (!this.lastSeen.has(deviceId)) this.lastSeen.set(deviceId, 0);
  }

  /** Is a fresh thumbnail due for this device? (cadence gate, ≤1 fps default) */
  isThumbRefreshDue(deviceId: string, at: number = this.now()): boolean {
    const thumb = this.thumbs.get(deviceId);
    if (!thumb) return true;
    return at - thumb.capturedAt >= this.thumbRefreshMs;
  }

  private tileFor(deviceId: string, focused: boolean, at: number): WallTile {
    const thumb = this.thumbs.get(deviceId) ?? null;
    const online = this.isOnline(deviceId);
    return {
      deviceId,
      online,
      lastSeen: this.lastSeen.get(deviceId) ?? 0,
      thumb: thumb ? clone(thumb) : null,
      focused,
      runningApps: [...(this.runningByDevice.get(deviceId) ?? [])],
      refreshDue: online && this.isThumbRefreshDue(deviceId, at),
    };
  }

  /** Full tile list for a user's wall (layout order, focus flagged). */
  getWallTiles(userId: string, at: number = this.now()): WallTile[] {
    if (!isNonEmptyString(userId)) return [];
    const wall = this.walls.get(userId);
    if (!wall) return [];
    return wall.deviceIds
      .filter((id) => this.access.getPermissions(id, userId) !== null)
      .map((id) => this.tileFor(id, wall.focusDeviceId === id, at));
  }

  /** Tile view restricted to `groupId` membership (evidence: `?groupId=`). */
  getWallTilesForDevices(
    userId: string,
    deviceIds: string[],
    focusDeviceId: string | null = null,
    at: number = this.now(),
  ): WallTile[] {
    if (!isNonEmptyString(userId)) return [];
    const seen = new Set<string>();
    const out: WallTile[] = [];
    for (const id of deviceIds) {
      if (!isNonEmptyString(id) || seen.has(id)) continue;
      seen.add(id);
      if (!this.access.getPermissions(id, userId)) continue;
      out.push(this.tileFor(id, focusDeviceId === id, at));
    }
    return out;
  }

  /** True when the tile's thumbnail is stale (grey-out condition). */
  isTileStale(tile: WallTile, at: number = this.now()): boolean {
    if (!tile.thumb) return true;
    return at - tile.thumb.capturedAt > this.thumbStaleMs;
  }

  // ---- broadcast input fan-out -------------------------------------------------

  private consumeBroadcastBudget(userId: string, at: number): boolean {
    const windowStart = at - this.broadcastRateWindowMs;
    const log = (this.broadcastLog.get(userId) ?? []).filter((t) => t > windowStart);
    if (log.length >= this.broadcastRateMax) {
      this.broadcastLog.set(userId, log);
      return false;
    }
    log.push(at);
    this.broadcastLog.set(userId, log);
    return true;
  }

  /**
   * Fan out one input event to many devices (`fleet.broadcast.input`).
   * Every target is ACL-checked individually (owner or share with
   * `canInput`); partial application is reported per device, never silent
   * (evidence §6.2). Offline devices and rate-limited calls are rejected
   * per-target. Accepted targets are handed to `onBroadcast`.
   */
  broadcastInput(msg: FleetBroadcastInputMsg, actor: string): BroadcastResult {
    if (!isFleetBroadcastInputMsg(msg)) {
      throw new FleetError("INVALID_MESSAGE", "invalid fleet.broadcast.input", 422);
    }
    if (!isNonEmptyString(actor)) {
      throw new FleetError("FORBIDDEN", "actor is required to broadcast input", 403);
    }
    const at = this.now();
    const withinBudget = this.consumeBroadcastBudget(actor, at);
    const accepted: BroadcastTargetResult[] = [];
    const rejected: BroadcastTargetResult[] = [];
    const delivered: string[] = [];
    const seen = new Set<string>();

    for (const deviceId of msg.deviceIds) {
      if (seen.has(deviceId)) continue;
      seen.add(deviceId);
      if (!this.isOnline(deviceId)) {
        rejected.push({ deviceId, ok: false, reason: "DEVICE_OFFLINE", error: `device ${deviceId} is offline` });
        continue;
      }
      const perms = this.access.getPermissions(deviceId, actor);
      if (!perms) {
        rejected.push({ deviceId, ok: false, reason: "NO_ACCESS", error: `actor ${actor} has no access to ${deviceId}` });
        continue;
      }
      if (!perms.canInput) {
        rejected.push({ deviceId, ok: false, reason: "VIEW_ONLY", error: `viewer role cannot broadcast input to ${deviceId}` });
        continue;
      }
      if (!withinBudget) {
        rejected.push({ deviceId, ok: false, reason: "RATE_LIMITED", error: "broadcast rate limit exceeded" });
        continue;
      }
      accepted.push({ deviceId, ok: true });
      delivered.push(deviceId);
      this.onBroadcast?.(deviceId, clone(msg), actor);
    }
    this.onAudit?.(
      "fleet.broadcast.input",
      actor,
      `fleet=${msg.fleetId} kind=${msg.input.kind} delivered=${delivered.length} rejected=${rejected.length}`,
    );
    return { fleetId: msg.fleetId, accepted, rejected, delivered };
  }

  // ---- batch fleet jobs ---------------------------------------------------------

  private legKey(jobId: string, deviceId: string): string {
    return `${jobId}\0${deviceId}`;
  }

  private evictOldLegs(): void {
    while (this.legs.size > this.maxJobLegs) {
      // Evict the oldest terminal leg first; fall back to oldest overall.
      let victim: string | undefined;
      let oldestAt = Infinity;
      for (const [key, leg] of this.legs) {
        const terminal = leg.status === "succeeded" || leg.status === "failed" || leg.status === "cancelled";
        if (terminal && leg.queuedAt < oldestAt) {
          oldestAt = leg.queuedAt;
          victim = key;
        }
      }
      if (!victim) {
        for (const [key, leg] of this.legs) {
          if (leg.queuedAt < oldestAt) {
            oldestAt = leg.queuedAt;
            victim = key;
          }
        }
      }
      if (!victim) break;
      this.legs.delete(victim);
    }
  }

  /**
   * Dispatch a batch job (`fleet.job.dispatch` is one leg; this method fans
   * one logical job out to many devices). Each leg starts `queued` with a
   * timeout; legs the actor may not control / offline devices start
   * `failed` immediately with the reason recorded (partial-apply is
   * reported, never silent). Duplicate (jobId, deviceId) legs are rejected.
   */
  dispatchJob(opts: {
    fleetId: string;
    jobId?: string;
    jobType: string;
    deviceIds: string[];
    payload?: Record<string, unknown>;
    timeoutMs?: number;
    requestedBy: string;
    /** When false, offline devices are queued instead of failed. Default true. */
    failOffline?: boolean;
  }): { jobId: string; legs: FleetJobLeg[] } {
    if (!isNonEmptyString(opts?.fleetId) || !isNonEmptyString(opts?.jobType) || !isNonEmptyString(opts?.requestedBy)) {
      throw new FleetError("INVALID_MESSAGE", "fleetId, jobType and requestedBy are required", 422);
    }
    if (!Array.isArray(opts.deviceIds) || opts.deviceIds.length === 0) {
      throw new FleetError("INVALID_MESSAGE", "deviceIds must be a non-empty array", 422);
    }
    if (opts.timeoutMs !== undefined && !(opts.timeoutMs >= 1 && opts.timeoutMs <= 86_400_000)) {
      throw new FleetError("INVALID_MESSAGE", "timeoutMs out of range", 422);
    }
    const jobId = isNonEmptyString(opts.jobId) ? opts.jobId : randomUUID();
    const at = this.now();
    const timeoutMs = opts.timeoutMs ?? this.defaultJobTimeoutMs;
    const failOffline = opts.failOffline !== false;

    const seen = new Set<string>();
    const created: FleetJobLeg[] = [];
    for (const deviceId of opts.deviceIds) {
      if (!isNonEmptyString(deviceId) || seen.has(deviceId)) continue;
      seen.add(deviceId);
      const key = this.legKey(jobId, deviceId);
      if (this.legs.has(key)) {
        throw new FleetError("DUPLICATE_JOB", `job ${jobId} already has a leg for ${deviceId}`, 409);
      }
      const leg: FleetJobLeg = {
        jobId,
        fleetId: opts.fleetId,
        deviceId,
        jobType: opts.jobType,
        ...(opts.payload ? { payload: clone(opts.payload) } : {}),
        status: "queued",
        progressPct: 0,
        queuedAt: at,
        timeoutMs,
        requestedBy: opts.requestedBy,
      };
      const perms = this.access.getPermissions(deviceId, opts.requestedBy);
      const authError = this.authorizeJobLeg(deviceId, opts.requestedBy, opts.jobType, perms);
      if (authError) {
        leg.status = "failed";
        leg.error = authError;
        leg.finishedAt = at;
        leg.durationMs = 0;
      } else if (!this.isOnline(deviceId) && failOffline) {
        leg.status = "failed";
        leg.error = `DEVICE_OFFLINE: ${deviceId} is offline`;
        leg.finishedAt = at;
        leg.durationMs = 0;
      }
      this.legs.set(key, leg);
      created.push(clone(leg));
      if (leg.status === "queued") this.onJobDispatch?.(clone(leg));
    }
    this.evictOldLegs();
    if (!this.jobMeta.has(jobId)) {
      this.jobMeta.set(jobId, {
        fleetId: opts.fleetId,
        jobType: opts.jobType,
        requestedBy: opts.requestedBy,
        createdAt: at,
      });
    }
    this.onAudit?.(
      "fleet.job.dispatch",
      opts.requestedBy,
      `fleet=${opts.fleetId} job=${jobId} type=${opts.jobType} legs=${created.length}`,
    );
    return { jobId, legs: created };
  }

  /** Fail-closed capability RBAC table for fleet job dispatch.
   *  Unknown/unmapped jobTypes default to owner-only so new job types cannot bypass RBAC. */
  private authorizeJobLeg(
    deviceId: string,
    requestedBy: string,
    jobType: string,
    perms: SharePermissions | null,
  ): string | null {
    if (!perms) {
      return `NO_ACCESS: actor ${requestedBy} has no access to ${deviceId}`;
    }
    const capabilityTable: Readonly<Record<string, keyof SharePermissions | "owner">> = {
      shell: "canRunTerminal",
      power: "canPowerControl",
      reboot: "canPowerControl",
      shutdown: "canPowerControl",
      sleep: "canPowerControl",
      wol: "canPowerControl",
      launchApp: "canInput",
      closeApp: "canInput",
      file: "canTransferFiles",
      fileTransfer: "canTransferFiles",
      "file.transfer": "canTransferFiles",
      transferFile: "canTransferFiles",
      upload: "canTransferFiles",
      download: "canTransferFiles",
      update: "owner",
      updateAgent: "owner",
    };
    const required = Object.prototype.hasOwnProperty.call(capabilityTable, jobType)
      ? capabilityTable[jobType]
      : undefined;
    if (required === undefined) {
      if (!this.access.isOwner(deviceId, requestedBy)) {
        return `FORBIDDEN: actor ${requestedBy} lacks owner permission for jobType ${jobType} on ${deviceId}`;
      }
      return null;
    }
    if (required === "owner") {
      if (!this.access.isOwner(deviceId, requestedBy)) {
        return `FORBIDDEN: only device owner may run ${jobType} on ${deviceId}`;
      }
      return null;
    }
    if (!perms[required]) {
      if (required === "canInput") {
        return `VIEW_ONLY: viewer role cannot run ${jobType} on ${deviceId}`;
      }
      return `FORBIDDEN: actor ${requestedBy} lacks ${required} to run ${jobType} on ${deviceId}`;
    }
    return null;
  }

  /** Dispatch from a wire `fleet.job.dispatch` message (single-device leg). */
  dispatchJobFromMsg(msg: FleetJobDispatchMsg, requestedBy: string): FleetJobLeg {
    if (!isFleetJobDispatchMsg(msg)) {
      throw new FleetError("INVALID_MESSAGE", "invalid fleet.job.dispatch", 422);
    }
    const { legs } = this.dispatchJob({
      fleetId: msg.fleetId,
      jobId: msg.jobId,
      jobType: msg.jobType,
      deviceIds: [msg.deviceId],
      payload: msg.payload,
      timeoutMs: msg.timeoutMs,
      requestedBy,
    });
    return legs[0];
  }

  private rollupStatus(legs: FleetJobLeg[]): FleetJobPhase {
    if (legs.some((l) => l.status === "running")) return "running";
    if (legs.some((l) => l.status === "queued")) return "queued";
    if (legs.every((l) => l.status === "succeeded")) return "succeeded";
    if (legs.every((l) => l.status === "cancelled")) return "cancelled";
    if (legs.some((l) => l.status === "failed")) return "failed";
    if (legs.some((l) => l.status === "cancelled")) return "cancelled";
    return "succeeded";
  }

  getJob(jobId: string): { summary: FleetJobSummary; legs: FleetJobLeg[] } | null {
    const meta = this.jobMeta.get(jobId);
    const legs = [...this.legs.values()].filter((l) => l.jobId === jobId);
    if (!meta && legs.length === 0) return null;
    const counts = { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
    let updatedAt = meta?.createdAt ?? 0;
    for (const l of legs) {
      counts[l.status]++;
      updatedAt = Math.max(updatedAt, l.finishedAt ?? l.startedAt ?? l.queuedAt);
    }
    const summary: FleetJobSummary = {
      jobId,
      fleetId: meta?.fleetId ?? legs[0]?.fleetId ?? "",
      jobType: meta?.jobType ?? legs[0]?.jobType ?? "",
      requestedBy: meta?.requestedBy ?? legs[0]?.requestedBy ?? "",
      total: legs.length,
      queued: counts.queued,
      running: counts.running,
      succeeded: counts.succeeded,
      failed: counts.failed,
      cancelled: counts.cancelled,
      status: this.rollupStatus(legs),
      createdAt: meta?.createdAt ?? legs[0]?.queuedAt ?? 0,
      updatedAt,
    };
    return { summary, legs: clone(legs) };
  }

  /** User-scoped job lookup: returns null when the job does not exist or belongs to another user. */
  getJobForUser(jobId: string, userId: string): { summary: FleetJobSummary; legs: FleetJobLeg[] } | null {
    if (!isNonEmptyString(userId)) return null;
    const got = this.getJob(jobId);
    if (!got || got.summary.requestedBy !== userId) return null;
    return got;
  }

  getLeg(jobId: string, deviceId: string): FleetJobLeg | null {
    const leg = this.legs.get(this.legKey(jobId, deviceId));
    return leg ? clone(leg) : null;
  }

  listJobs(filter?: { fleetId?: string; requestedBy?: string }): FleetJobSummary[] {
    const out: FleetJobSummary[] = [];
    const ids = new Set<string>([...this.jobMeta.keys(), ...[...this.legs.values()].map((l) => l.jobId)]);
    for (const id of ids) {
      const got = this.getJob(id);
      if (!got) continue;
      if (filter?.fleetId && got.summary.fleetId !== filter.fleetId) continue;
      if (filter?.requestedBy && got.summary.requestedBy !== filter.requestedBy) continue;
      out.push(got.summary);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Transition a queued leg to running and stamp start time. Returns the
   *  updated leg, or null when the leg does not exist. Terminal legs throw. */
  startLeg(jobId: string, deviceId: string, at: number = this.now()): FleetJobLeg | null {
    const leg = this.legs.get(this.legKey(jobId, deviceId));
    if (!leg) return null;
    if (leg.status === "succeeded" || leg.status === "failed" || leg.status === "cancelled") {
      throw new FleetError("JOB_TERMINAL", `job ${jobId} leg for ${deviceId} is already ${leg.status}`, 409);
    }
    if (leg.status === "running") return clone(leg);
    leg.status = "running";
    leg.startedAt = at;
    if (leg.progressPct === 0) leg.progressPct = 1;
    return clone(leg);
  }

  /**
   * Apply a `fleet.job.status` report to a leg: progress updates while
   * running; terminal reports stamp stdout/exitCode/message. Timeout is
   * enforced lazily — a leg still running past its timeout fails when a
   * later report (or sweep) arrives.
   */
  applyJobStatus(msg: FleetJobStatusMsg, opts?: { stdout?: string; exitCode?: number; error?: string }): FleetJobLeg | null {
    const leg = this.legs.get(this.legKey(msg.jobId, msg.deviceId));
    if (!leg) return null;
    const at = typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : this.now();
    if (leg.status === "succeeded" || leg.status === "failed" || leg.status === "cancelled") {
      return clone(leg); // terminal: ignore late reports
    }
    // Lazy timeout enforcement.
    if (
      leg.status === "running" &&
      leg.startedAt !== undefined &&
      leg.timeoutMs !== undefined &&
      at - leg.startedAt > leg.timeoutMs
    ) {
      leg.status = "failed";
      leg.error = `TIMEOUT: exceeded ${leg.timeoutMs}ms`;
      leg.finishedAt = at;
      leg.durationMs = at - leg.startedAt;
      if (opts?.stdout !== undefined) leg.stdout = opts.stdout;
      if (opts?.exitCode !== undefined) leg.exitCode = opts.exitCode;
      return clone(leg);
    }
    if (msg.status === "running") {
      if (leg.status === "queued") {
        leg.status = "running";
        leg.startedAt = at;
      }
      leg.progressPct = msg.progressPct ?? leg.progressPct;
      if (msg.message) leg.message = msg.message;
      return clone(leg);
    }
    if (msg.status === "queued") {
      return clone(leg);
    }
    // Terminal.
    leg.status = msg.status; // succeeded | failed | cancelled
    if (msg.status === "succeeded") leg.progressPct = 100;
    else if (typeof msg.progressPct === "number") leg.progressPct = msg.progressPct;
    if (msg.message) leg.message = msg.message;
    if (opts?.stdout !== undefined) leg.stdout = opts.stdout;
    if (opts?.exitCode !== undefined) leg.exitCode = opts.exitCode;
    if (opts?.error !== undefined) leg.error = opts.error;
    if (leg.status === "failed" && !leg.error) leg.error = msg.message ?? "job failed";
    leg.finishedAt = at;
    leg.durationMs = leg.startedAt !== undefined ? Math.max(0, at - leg.startedAt) : 0;
    this.onAudit?.(
      "fleet.job.status",
      leg.requestedBy,
      `job=${leg.jobId} device=${leg.deviceId} status=${leg.status} exitCode=${leg.exitCode ?? "-"}`,
    );
    return clone(leg);
  }

  /** Complete a leg in one call (equivalent to a terminal status report). */
  completeLeg(
    jobId: string,
    deviceId: string,
    outcome: { ok: boolean; stdout?: string; exitCode?: number; error?: string; message?: string },
    at: number = this.now(),
  ): FleetJobLeg | null {
    return this.applyJobStatus(
      {
        v: 1,
        type: "fleet.job.status",
        fleetId: this.legs.get(this.legKey(jobId, deviceId))?.fleetId ?? "",
        jobId,
        deviceId,
        status: outcome.ok ? "succeeded" : "failed",
        ...(outcome.message ? { message: outcome.message } : {}),
        timestamp: at,
      },
      { stdout: outcome.stdout, exitCode: outcome.exitCode, error: outcome.error },
    );
  }

  /** Cancel queued legs (and optionally running legs) of a job. Running
   *  legs are only cancelled when `force` is set — otherwise they are left
   *  to finish (agent may still report). Returns affected legs. */
  cancelJob(jobId: string, opts?: { deviceId?: string; force?: boolean }): FleetJobLeg[] {
    const affected: FleetJobLeg[] = [];
    const at = this.now();
    for (const leg of this.legs.values()) {
      if (leg.jobId !== jobId) continue;
      if (opts?.deviceId && leg.deviceId !== opts.deviceId) continue;
      if (leg.status === "queued" || (opts?.force && leg.status === "running")) {
        leg.status = "cancelled";
        leg.finishedAt = at;
        leg.durationMs = leg.startedAt !== undefined ? Math.max(0, at - leg.startedAt) : 0;
        leg.message = leg.message ?? "cancelled by operator";
        affected.push(clone(leg));
      }
    }
    if (affected.length > 0) {
      this.onAudit?.("fleet.job.cancel", affected[0].requestedBy, `job=${jobId} cancelled=${affected.length}`);
    }
    return affected;
  }

  /** Sweep running legs past their timeout; fails them in place. */
  sweepTimeouts(at: number = this.now()): FleetJobLeg[] {
    const swept: FleetJobLeg[] = [];
    for (const leg of this.legs.values()) {
      if (
        leg.status === "running" &&
        leg.startedAt !== undefined &&
        leg.timeoutMs !== undefined &&
        at - leg.startedAt > leg.timeoutMs
      ) {
        leg.status = "failed";
        leg.error = `TIMEOUT: exceeded ${leg.timeoutMs}ms`;
        leg.finishedAt = at;
        leg.durationMs = at - leg.startedAt;
        swept.push(clone(leg));
      }
    }
    return swept;
  }
}
