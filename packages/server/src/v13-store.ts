/**
 * v13 persistent store: one `V13Store` interface, two backends.
 *
 *  - `sqlite://<path>`  -> SQLite via `node:sqlite` (DatabaseSync, WAL,
 *    prepared statements, transactions, foreign keys, versioned
 *    migrations from `v13-migrations.ts`). Feature-detected at open
 *    time; when `node:sqlite` is missing the factory falls back to the
 *    JSON-file backend at `<path>.json`.
 *  - `json://<dir>` / `json://<file>.json` -> JSON file backend with the
 *    same public API (atomic tmp+fsync+rename writes). This is the
 *    successor of the legacy `store.ts` JSON store: same method
 *    semantics and error strings, plus the v13-only tables
 *    (wol_history, share_grants, thumbnails) persisted in the same file.
 *  - `memory://` -> the JSON backend without a file (tests).
 *
 * Passwords keep the legacy scrypt format (`scryptSync(pw, salt, 32)`
 * hex, 16-byte hex salt) so accounts imported from a legacy store keep
 * verifying. Secrets are never logged.
 *
 * Wiring entry points: `openStore({ url })` and `importLegacyJson(dir, { url })`.
 */
import { randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import {
  DEFAULT_DEVICE_PREFERENCES,
  migratePreferences,
  QR_TICKET_TTL_MS,
  type Account,
  type AuditEvent,
  type AuditQuery,
  type DeviceGroup,
  type DevicePreferences,
  type DeviceRecord,
  type GuestInvite,
  type KeymapProfile,
} from "./store.ts";
import { normalizeMac } from "./wol.ts";
import { runMigrations, SCHEMA_VERSION, type DbLike } from "./v13-migrations.ts";
import type { DeviceShareGrant, SharePermissions } from "./device-share.ts";
import type {
  PersistedCidrPolicy,
  PersistedTotpRecord,
  PersistedTotpRecoveryEntry,
  PersistedZeroTrustState,
  TotpAlgorithm,
} from "./v8-zero-trust.ts";

export type {
  Account,
  AuditEvent,
  AuditQuery,
  DeviceGroup,
  DevicePreferences,
  DeviceRecord,
  GuestInvite,
  KeymapProfile,
} from "./store.ts";
export type { DeviceShareGrant, SharePermissions } from "./device-share.ts";
export type { PersistedZeroTrustState } from "./v8-zero-trust.ts";

/** QR login ticket (in-memory only in every backend, as in the legacy store). */
export interface QrTicket {
  ticket: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "confirmed" | "expired";
  username?: string;
  token?: string;
  confirmedAt?: number;
}

export interface WolHistoryEntry {
  id: string;
  deviceId: string;
  at: number;
  actor: string;
}

/** Latest live thumbnail per device (mirrors hub.ts `DeviceThumbnail`). */
export interface DeviceThumbnailRecord {
  dataUrl: string;
  width: number;
  height: number;
  sha256: string;
  updatedAt: number;
}

export interface ShareGrantFilter {
  deviceId?: string;
  ownerId?: string;
  targetUser?: string;
}

export const SECURITY_ENGINE_NAMES = ["session_policy", "guest_assist", "remote_apps"] as const;
export type SecurityEngineName = (typeof SECURITY_ENGINE_NAMES)[number];

export function isSecurityEngineName(v: unknown): v is SecurityEngineName {
  return v === "session_policy" || v === "guest_assist" || v === "remote_apps";
}

export interface RetentionOptions {
  /** Keep at most this many newest audit rows (default 2000, the legacy cap). */
  auditMaxRows?: number;
  /** Delete audit rows older than `now - auditOlderThanMs` when set. */
  auditOlderThanMs?: number;
  /** Delete WoL history rows older than `now - wolOlderThanMs` when set. */
  wolOlderThanMs?: number;
  /** Delete thumbnails not updated within `now - thumbnailOlderThanMs` when set. */
  thumbnailOlderThanMs?: number;
  now?: number;
}

export interface PruneResult {
  auditDeleted: number;
  wolDeleted: number;
  thumbnailsDeleted: number;
  guestInvitesDeleted: number;
}

export interface IntegrityResult {
  ok: boolean;
  detail: string;
}

export interface BackupResult {
  path: string;
  bytes: number;
}

export interface ImportCounts {
  accounts: number;
  devices: number;
  deviceGroups: number;
  groupDevices: number;
  keymaps: number;
  guestInvites: number;
  audit: number;
  wolHistory: number;
  shareGrants: number;
  thumbnails: number;
}

export interface LegacyImportResult {
  sourceFile: string;
  backupPath: string;
  imported: ImportCounts;
  skipped: ImportCounts;
}

/**
 * The full v13 store surface. Every method from the legacy `Store`
 * class is present with the same semantics; v13 additions
 * (persistence, WoL history, shares, thumbnails, retention) follow.
 */
export interface V13Store {
  /** "sqlite" | "json" | "memory" */
  readonly backendKind: "sqlite" | "json" | "memory";
  /** True when the store persists to disk. */
  readonly persistent: boolean;

  // accounts
  createAccount(username: string, password: string): { ok: true; account: Account } | { ok: false; error: string };
  verifyAccount(username: string, password: string): Account | null;

  // devices
  registerDevice(owner: string, name: string, os: string, extra?: { notes?: string; tags?: string[]; mac?: string }): DeviceRecord;
  getDeviceByToken(token: string): DeviceRecord | null;
  getDeviceById(id: string): DeviceRecord | null;
  findDeviceByCode(code: string): DeviceRecord | null;
  listDevices(owner: string): DeviceRecord[];
  markOffline(id: string): void;
  touch(id: string): void;
  /** Records the WoL attempt on the device and appends a wol_history row. */
  recordWol(id: string, actor?: string): void;
  updateDevice(id: string, patch: { notes?: string; tags?: string[]; mac?: string }): DeviceRecord | null;
  countDevices(): number;
  getDevicePreferences(id: string): DevicePreferences | null;
  updateDevicePreferences(id: string, patch: Partial<DevicePreferences>): DevicePreferences | null;

  // device groups
  listGroups(owner: string): DeviceGroup[];
  createGroup(owner: string, name: string, deviceIds: string[]): DeviceGroup;
  updateGroup(owner: string, id: string, patch: { name?: string; deviceIds?: string[] }): DeviceGroup | null;
  deleteGroup(owner: string, id: string): boolean;

  // cloud keymaps
  listKeymaps(owner: string): KeymapProfile[];
  saveKeymap(owner: string, profile: { id?: string; name: string; bindings?: unknown }): KeymapProfile;
  deleteKeymap(owner: string, id: string): boolean;

  // guest invites
  createGuestInvite(deviceId: string, ownerId: string, opts?: { requiresConfirmation?: boolean; ttlMs?: number }): GuestInvite;
  getGuestInvite(codeOrToken: string): GuestInvite | null;
  markGuestInviteUsed(codeOrToken: string): void;

  // QR login tickets (memory only)
  createQrTicket(): QrTicket;
  getQrTicket(ticket: string): QrTicket | null;
  confirmQrTicket(ticket: string, username: string, token: string): QrTicket | null;

  // audit
  audit(kind: string, actor: string, opts?: { deviceId?: string; detail?: string }): AuditEvent;
  queryAudit(q: AuditQuery): AuditEvent[];

  // v13: WoL history
  listWolHistory(deviceId: string, limit?: number): WolHistoryEntry[];

  // v13: persistent share grants
  putShareGrant(grant: DeviceShareGrant): DeviceShareGrant;
  getShareGrant(shareId: string): DeviceShareGrant | null;
  listShareGrants(filter?: ShareGrantFilter): DeviceShareGrant[];
  deleteShareGrant(shareId: string): boolean;

  // v13: persistent latest thumbnails
  putThumbnail(deviceId: string, thumb: DeviceThumbnailRecord): DeviceThumbnailRecord;
  getThumbnail(deviceId: string): DeviceThumbnailRecord | null;
  deleteThumbnail(deviceId: string): boolean;
  listThumbnails(): Array<{ deviceId: string; thumbnail: DeviceThumbnailRecord }>;

  // v17: persistent Zero-Trust state (TOTP enrollments + CIDR policy)
  getZeroTrustState(): PersistedZeroTrustState | null;
  saveZeroTrustState(state: PersistedZeroTrustState): void;

  // v18: persistent security engine snapshots (session_policy, guest_assist, remote_apps)
  getEngineSnapshot(engine: SecurityEngineName): unknown | null;
  saveEngineSnapshot(engine: SecurityEngineName, snapshot: unknown): void;

  // v13: durability / maintenance
  /** Flush pending writes (JSON) or checkpoint the WAL (SQLite). */
  saveNow(): void;
  flush(): void;
  close(): void;
  integrityCheck(): IntegrityResult;
  backupTo(path: string): BackupResult;
  pruneRetention(opts?: RetentionOptions): PruneResult;
  /** Current schema version (SQLite `schema_version`; JSON reports the in-file shape version). */
  getSchemaVersion(): number;
  /** One-shot import of a legacy JSON store dir/file into this store (backs the source up first). */
  importLegacyJson(dir: string): LegacyImportResult;
}

/** Alias kept for wiring code that prefers the legacy name. */
export type Store = V13Store;

export interface OpenStoreOptions {
  /** `sqlite://path`, `json://dir|file`, `memory://`, or a bare path. */
  url?: string;
  /** SQLite busy timeout in ms (default 5000). */
  busyTimeoutMs?: number;
}

const GUEST_TTL_MS = 30 * 60 * 1000;
const AUDIT_MAX = 2000;
const KEYMAP_MAX_PER_OWNER = 100;
const THUMBNAIL_MAX_BYTES = 256 * 1024;
const USERNAME_RE = /^[a-zA-Z0-9_\u4e00-\u9fa5]{2,24}$/;

// --- shared pure helpers (single source of legacy semantics) ----------------

function clone<T>(value: T): T {
  if (value === undefined) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

// --- boundary type guards -----------------------------------------------------
// Defense-in-depth: chaos/type-confused callers must never push non-string /
// non-finite values into SQLite bindings or scrypt. Every public method
// sanitizes its inputs at entry and returns its clean typed failure instead.
const isStr = (v: unknown): v is string => typeof v === "string";
const isFinNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function sanitizeRetention(opts: unknown): RetentionOptions {
  if (!isObj(opts)) return {};
  const out: RetentionOptions = {};
  if (isFinNum(opts.now)) out.now = opts.now;
  if (isFinNum(opts.auditMaxRows)) out.auditMaxRows = Math.max(0, Math.floor(opts.auditMaxRows));
  if (isFinNum(opts.auditOlderThanMs)) out.auditOlderThanMs = opts.auditOlderThanMs;
  if (isFinNum(opts.wolOlderThanMs)) out.wolOlderThanMs = opts.wolOlderThanMs;
  if (isFinNum(opts.thumbnailOlderThanMs)) out.thumbnailOlderThanMs = opts.thumbnailOlderThanMs;
  return out;
}

function sanitizeAuditQuery(q: unknown): AuditQuery {
  if (!isObj(q)) return {};
  const out: AuditQuery = {};
  if (typeof q.kind === "string") out.kind = q.kind;
  if (typeof q.deviceId === "string") out.deviceId = q.deviceId;
  if (isFinNum(q.before)) out.before = q.before;
  if (isFinNum(q.limit)) out.limit = q.limit;
  return out;
}

function hashPassword(password: string, salt: string): string {
  if (typeof password !== "string" || typeof salt !== "string") return "";
  return scryptSync(password, salt, 32).toString("hex");
}

function verifyHash(password: string, salt: string, storedHash: string): boolean {
  if (typeof password !== "string" || typeof salt !== "string" || typeof storedHash !== "string") return false;
  const candidate = Buffer.from(hashPassword(password, salt), "hex");
  const stored = Buffer.from(storedHash, "hex");
  if (candidate.length !== stored.length) return false;
  return timingSafeEqual(candidate, stored);
}

function validateAccountInput(username: string, password: string): string | null {
  if (typeof username !== "string") return "用户名需为 2-24 位字母/数字/下划线/中文";
  if (!USERNAME_RE.test(username)) return "用户名需为 2-24 位字母/数字/下划线/中文";
  if (typeof password !== "string" || password.length < 4) return "密码至少 4 位";
  return null;
}

function randomSixDigitCode(): string {
  return String(randomInt(100000, 1000000));
}

function applyDeviceExtra(device: DeviceRecord, extra?: { notes?: string; tags?: string[]; mac?: string }): void {
  if (!extra || typeof extra !== "object") return;
  if (typeof extra.notes === "string") device.notes = extra.notes;
  if (Array.isArray(extra.tags)) device.tags = extra.tags.filter((t) => typeof t === "string").slice(0, 32);
  if (typeof extra.mac === "string" && extra.mac.trim()) {
    const mac = normalizeMac(extra.mac);
    if (mac) device.mac = mac;
  }
}

function applyDevicePatch(device: DeviceRecord, patch: { notes?: string; tags?: string[]; mac?: string }): void {
  if (!patch || typeof patch !== "object") return;
  if (typeof patch.notes === "string") device.notes = patch.notes.slice(0, 1024);
  if (Array.isArray(patch.tags)) device.tags = patch.tags.filter((t) => typeof t === "string").slice(0, 32);
  if (typeof patch.mac === "string") device.mac = patch.mac.trim() ? normalizeMac(patch.mac) : "";
}

function applyPreferencesPatch(p: DevicePreferences, patch: Partial<DevicePreferences>): void {
  if (!patch || typeof patch !== "object") return;
  if (typeof patch.disconnectLock === "boolean") p.disconnectLock = patch.disconnectLock;
  if (typeof patch.autoUnlock === "boolean") p.autoUnlock = patch.autoUnlock;
  if (typeof patch.privacyEnhanced === "boolean") p.privacyEnhanced = patch.privacyEnhanced;
  const q = patch.defaultQuality;
  if (q === "auto" || q === "saver" || q === "hd" || q === "uhd" || q === "master") p.defaultQuality = q;
  if (typeof patch.defaultCodec === "string" && patch.defaultCodec.trim()) p.defaultCodec = patch.defaultCodec.trim().slice(0, 32);
  if (typeof patch.customFps === "number" && Number.isFinite(patch.customFps) && patch.customFps >= 0 && patch.customFps <= 240) {
    p.customFps = Math.floor(patch.customFps);
  }
  if (typeof patch.customBitrateKbps === "number" && Number.isFinite(patch.customBitrateKbps) && patch.customBitrateKbps >= 0 && patch.customBitrateKbps <= 500_000) {
    p.customBitrateKbps = Math.floor(patch.customBitrateKbps);
  }
}

function freshDevice(owner: string, name: string, os: string): DeviceRecord {
  return {
    id: randomUUID(),
    ownerId: owner,
    name,
    os,
    notes: "",
    tags: [],
    mac: "",
    lastWol: 0,
    pairingCode: "",
    online: false,
    lastSeen: 0,
    token: "",
    preferences: { ...DEFAULT_DEVICE_PREFERENCES },
  };
}

function rotateDeviceCredentials(device: DeviceRecord): void {
  device.token = randomBytes(24).toString("hex");
  device.pairingCode = randomSixDigitCode();
  device.online = true;
  device.lastSeen = Date.now();
}

function normalizeGroupName(name: unknown): string {
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 64) : "未命名分组";
}

function normalizeKeymapName(name: unknown): string {
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 64) : "未命名映射";
}

function assertThumbnailSize(thumb: DeviceThumbnailRecord): void {
  if (typeof thumb?.dataUrl !== "string" || thumb.dataUrl.length === 0) {
    throw new Error("[v13-store] thumbnail dataUrl is required");
  }
  if (Buffer.byteLength(thumb.dataUrl, "utf8") > THUMBNAIL_MAX_BYTES) {
    throw new Error(`[v13-store] thumbnail exceeds ${THUMBNAIL_MAX_BYTES} byte cap`);
  }
}

function emptyCounts(): ImportCounts {
  return {
    accounts: 0, devices: 0, deviceGroups: 0, groupDevices: 0, keymaps: 0,
    guestInvites: 0, audit: 0, wolHistory: 0, shareGrants: 0, thumbnails: 0,
  };
}

// --- QR tickets (shared by both backends, never persisted) -------------------

class QrTicketJar {
  private tickets = new Map<string, QrTicket>();

  create(): QrTicket {
    const now = Date.now();
    for (const [k, t] of this.tickets) {
      if (t.expiresAt < now - QR_TICKET_TTL_MS) this.tickets.delete(k);
    }
    const ticket: QrTicket = {
      ticket: randomBytes(16).toString("hex"),
      createdAt: now,
      expiresAt: now + QR_TICKET_TTL_MS,
      status: "pending",
    };
    this.tickets.set(ticket.ticket, ticket);
    return clone(ticket);
  }

  get(ticketId: string): QrTicket | null {
    if (typeof ticketId !== "string" || !ticketId) return null;
    const t = this.tickets.get(ticketId);
    if (!t) return null;
    if (t.status === "pending" && t.expiresAt < Date.now()) t.status = "expired";
    return clone(t);
  }

  confirm(ticketId: string, username: string, token: string): QrTicket | null {
    if (typeof ticketId !== "string" || typeof username !== "string" || typeof token !== "string") return null;
    const t = this.tickets.get(ticketId);
    if (!t) return null;
    if (t.status === "pending" && t.expiresAt < Date.now()) t.status = "expired";
    if (t.status !== "pending" || !username || !token) return null;
    t.status = "confirmed";
    t.username = username;
    t.token = token;
    t.confirmedAt = Date.now();
    return clone(t);
  }
}

// --- legacy JSON shape handling ----------------------------------------------

interface LegacyShape {
  accounts: Account[];
  devices: DeviceRecord[];
  deviceGroups: DeviceGroup[];
  keymaps: KeymapProfile[];
  guestInvites: GuestInvite[];
  audit: AuditEvent[];
  wolHistory: WolHistoryEntry[];
  shareGrants: DeviceShareGrant[];
  thumbnails: Array<{ deviceId: string; thumbnail: DeviceThumbnailRecord }>;
  zeroTrust?: PersistedZeroTrustState | null;
  engineSnapshots?: Partial<Record<SecurityEngineName, unknown>>;
}

function emptyLegacyShape(): LegacyShape {
  return { accounts: [], devices: [], deviceGroups: [], keymaps: [], guestInvites: [], audit: [], wolHistory: [], shareGrants: [], thumbnails: [], zeroTrust: null, engineSnapshots: {} };
}

function normalizeZeroTrustState(raw: unknown): PersistedZeroTrustState | null {
  if (!isObj(raw)) return null;
  const rawTotp = Array.isArray(raw.totp) ? raw.totp : [];
  const totp: PersistedTotpRecord[] = [];
  for (const item of rawTotp) {
    if (!isObj(item)) continue;
    if (typeof item.userId !== "string" || !item.userId || typeof item.secret !== "string" || !item.secret) continue;
    const algorithm: TotpAlgorithm =
      item.algorithm === "sha1" || item.algorithm === "sha256" || item.algorithm === "sha512"
        ? item.algorithm
        : "sha1";
    const digits = isFinNum(item.digits) && Number.isInteger(item.digits) && item.digits >= 4 && item.digits <= 10 ? item.digits : 6;
    const period = isFinNum(item.period) && item.period > 0 ? item.period : 30;
    const window = isFinNum(item.window) && Number.isInteger(item.window) && item.window >= 0 ? item.window : 1;
    const lastUsedStep = isFinNum(item.lastUsedStep) ? Math.floor(item.lastUsedStep) : -1;
    const createdAt = isFinNum(item.createdAt) ? item.createdAt : 0;
    const recoveryHashes: PersistedTotpRecoveryEntry[] = [];
    if (Array.isArray(item.recoveryHashes)) {
      for (const h of item.recoveryHashes) {
        if (typeof h === "string" && h) {
          recoveryHashes.push({ hash: h, used: false, createdAt });
        } else if (isObj(h) && typeof h.hash === "string" && h.hash) {
          recoveryHashes.push({
            hash: h.hash,
            used: h.used === true,
            createdAt: isFinNum(h.createdAt) ? h.createdAt : createdAt,
          });
        }
      }
    }
    totp.push({
      userId: item.userId,
      secret: item.secret,
      account: typeof item.account === "string" && item.account ? item.account : item.userId,
      issuer: typeof item.issuer === "string" && item.issuer ? item.issuer : "YoYoRemote",
      digits,
      period,
      algorithm,
      window,
      recoveryHashes,
      lastUsedStep,
      createdAt,
    });
  }
  const rawCidr = isObj(raw.cidr) ? raw.cidr : {};
  const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const cidr: PersistedCidrPolicy = {
    allowlist: strArr(rawCidr.allowlist),
    denylist: strArr(rawCidr.denylist),
    trustedProxies: strArr(rawCidr.trustedProxies),
    defaultAllow: typeof rawCidr.defaultAllow === "boolean" ? rawCidr.defaultAllow : true,
  };
  return { totp, cidr };
}

function normalizeLegacyDevice(raw: Record<string, unknown>): DeviceRecord {
  const base = freshDevice(String(raw.ownerId ?? ""), String(raw.name ?? ""), String(raw.os ?? ""));
  const device: DeviceRecord = {
    ...base,
    id: typeof raw.id === "string" && raw.id ? raw.id : base.id,
    notes: typeof raw.notes === "string" ? raw.notes : "",
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === "string") : [],
    mac: typeof raw.mac === "string" ? raw.mac : "",
    lastWol: typeof raw.lastWol === "number" ? raw.lastWol : 0,
    pairingCode: typeof raw.pairingCode === "string" ? raw.pairingCode : "",
    online: raw.online === true,
    lastSeen: typeof raw.lastSeen === "number" ? raw.lastSeen : 0,
    token: typeof raw.token === "string" ? raw.token : "",
    preferences: migratePreferences(raw.preferences as Partial<DevicePreferences> | undefined),
  };
  return device;
}

/** Parse an already-read legacy store object into the normalized v13 shape. */
function normalizeLegacyShape(parsed: Record<string, unknown>): LegacyShape {
  const out = emptyLegacyShape();
  const arr = (key: string): unknown[] => (Array.isArray(parsed[key]) ? (parsed[key] as unknown[]) : []);
  for (const a of arr("accounts") as Account[]) {
    if (a && typeof a.username === "string") out.accounts.push(a);
  }
  for (const d of arr("devices")) {
    if (d && typeof d === "object") out.devices.push(normalizeLegacyDevice(d as Record<string, unknown>));
  }
  for (const g of arr("deviceGroups") as DeviceGroup[]) {
    if (g && typeof g.id === "string") out.deviceGroups.push({ ...g, deviceIds: Array.isArray(g.deviceIds) ? g.deviceIds : [] });
  }
  for (const k of arr("keymaps") as KeymapProfile[]) {
    if (k && typeof k.id === "string") out.keymaps.push(k);
  }
  for (const g of arr("guestInvites") as GuestInvite[]) {
    if (g && typeof g.token === "string") out.guestInvites.push(g);
  }
  for (const e of arr("audit") as AuditEvent[]) {
    if (e && typeof e.id === "string") out.audit.push(e);
  }
  for (const w of arr("wolHistory") as WolHistoryEntry[]) {
    if (w && typeof w.id === "string" && typeof w.deviceId === "string") out.wolHistory.push(w);
  }
  for (const s of arr("shareGrants") as DeviceShareGrant[]) {
    if (s && typeof s.shareId === "string") out.shareGrants.push(s);
  }
  const thumbs = parsed.thumbnails;
  if (Array.isArray(thumbs)) {
    for (const t of thumbs as Array<{ deviceId: string; thumbnail: DeviceThumbnailRecord }>) {
      if (t && typeof t.deviceId === "string" && t.thumbnail) out.thumbnails.push(t);
    }
  } else if (thumbs && typeof thumbs === "object") {
    for (const [deviceId, thumbnail] of Object.entries(thumbs as Record<string, DeviceThumbnailRecord>)) {
      out.thumbnails.push({ deviceId, thumbnail });
    }
  }
  if (parsed.zeroTrust !== undefined && parsed.zeroTrust !== null) {
    out.zeroTrust = normalizeZeroTrustState(parsed.zeroTrust);
  }
  if (parsed.engineSnapshots !== undefined && parsed.engineSnapshots !== null) {
    if (!isObj(parsed.engineSnapshots)) {
      throw new Error("[v13-store] corrupt engineSnapshots: expected an object");
    }
    const snaps: Partial<Record<SecurityEngineName, unknown>> = {};
    for (const key of SECURITY_ENGINE_NAMES) {
      if (Object.prototype.hasOwnProperty.call(parsed.engineSnapshots, key) && parsed.engineSnapshots[key] !== undefined) {
        snaps[key] = parsed.engineSnapshots[key];
      }
    }
    out.engineSnapshots = snaps;
  }
  return out;
}

function resolveLegacySourceFile(dirOrFile: string): string {
  if (typeof dirOrFile !== "string" || !dirOrFile) throw new Error("[v13-store] legacy store path must be a non-empty string");
  return dirOrFile.endsWith(".json") ? dirOrFile : join(dirOrFile, "store.json");
}

function backupLegacySource(sourceFile: string): string {
  const backupPath = `${sourceFile}.bak-${Date.now()}`;
  copyFileSync(sourceFile, backupPath);
  return backupPath;
}

// --- JSON-file / memory backend ----------------------------------------------

interface JsonShape extends LegacyShape {
  version: number;
}

class JsonFileStore implements V13Store {
  readonly backendKind: "json" | "memory";
  private data: JsonShape = { version: SCHEMA_VERSION, ...emptyLegacyShape() };
  private thumbnailsMap = new Map<string, DeviceThumbnailRecord>();
  private qr = new QrTicketJar();
  private file: string | null;
  private saveTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private corruptLoadError: Error | null = null;

  constructor(file: string | null) {
    this.file = file;
    this.backendKind = file ? "json" : "memory";
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        const shape = normalizeLegacyShape(parsed);
        this.data = { version: SCHEMA_VERSION, ...shape };
      } catch (err) {
        this.corruptLoadError = err instanceof Error ? err : new Error(String(err));
        try {
          renameSync(file, `${file}.corrupt.${Date.now()}`);
        } catch {
          /* keep backup error non-fatal; getEngineSnapshot fails closed */
        }
      }
    }
    for (const t of this.data.thumbnails) this.thumbnailsMap.set(t.deviceId, t.thumbnail);
    this.data.thumbnails = [];
  }

  get persistent(): boolean {
    return this.file !== null;
  }

  private scheduleSave(): void {
    if (!this.file || this.closed) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 200);
    this.saveTimer.unref?.();
  }

  saveNow(): void {
    if (!this.file) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      const payload: JsonShape = {
        version: SCHEMA_VERSION,
        accounts: this.data.accounts,
        devices: this.data.devices,
        deviceGroups: this.data.deviceGroups,
        keymaps: this.data.keymaps,
        guestInvites: this.data.guestInvites,
        audit: this.data.audit,
        wolHistory: this.data.wolHistory,
        shareGrants: this.data.shareGrants,
        thumbnails: [...this.thumbnailsMap.entries()].map(([deviceId, thumbnail]) => ({ deviceId, thumbnail })),
        ...(this.data.zeroTrust ? { zeroTrust: this.data.zeroTrust } : {}),
        ...(this.data.engineSnapshots && Object.keys(this.data.engineSnapshots).length > 0
          ? { engineSnapshots: this.data.engineSnapshots }
          : {}),
      };
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2));
      renameSync(tmp, this.file);
    } catch (err) {
      console.error("[store] save failed:", err instanceof Error ? err.message : String(err));
    }
  }

  flush(): void {
    this.saveNow();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.saveNow();
  }

  integrityCheck(): IntegrityResult {
    if (!this.file) return { ok: true, detail: "in-memory store (nothing on disk to check)" };
    try {
      if (!existsSync(this.file)) return { ok: true, detail: "no store file yet (empty store)" };
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown>;
      normalizeLegacyShape(parsed);
      return {
        ok: true,
        detail: `json file parses (${this.data.accounts.length} accounts, ${this.data.devices.length} devices, ${this.data.audit.length} audit rows)`,
      };
    } catch (err) {
      return { ok: false, detail: `json file unreadable: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  backupTo(path: string): BackupResult {
    if (typeof path !== "string" || !path) throw new Error("[v13-store] backup path must be a non-empty string");
    this.saveNow();
    mkdirSync(dirname(path) || ".", { recursive: true });
    if (this.file && existsSync(this.file)) {
      copyFileSync(this.file, path);
    } else {
      writeFileSync(path, JSON.stringify({ ...this.data, version: 2, thumbnails: [...this.thumbnailsMap.values()] }, null, 2));
    }
    return { path, bytes: statSync(path).size };
  }

  getSchemaVersion(): number {
    return SCHEMA_VERSION;
  }

  pruneRetention(opts: RetentionOptions = {}): PruneResult {
    opts = sanitizeRetention(opts);
    const now = opts.now ?? Date.now();
    let auditDeleted = 0;
    const maxRows = opts.auditMaxRows ?? AUDIT_MAX;
    if (this.data.audit.length > maxRows) {
      auditDeleted += this.data.audit.length - maxRows;
      this.data.audit = this.data.audit.slice(-maxRows);
    }
    if (opts.auditOlderThanMs !== undefined) {
      const before = this.data.audit.length;
      this.data.audit = this.data.audit.filter((e) => e.at >= now - opts.auditOlderThanMs!);
      auditDeleted += before - this.data.audit.length;
    }
    let wolDeleted = 0;
    if (opts.wolOlderThanMs !== undefined) {
      const before = this.data.wolHistory.length;
      this.data.wolHistory = this.data.wolHistory.filter((w) => w.at >= now - opts.wolOlderThanMs!);
      wolDeleted = before - this.data.wolHistory.length;
    }
    let thumbnailsDeleted = 0;
    if (opts.thumbnailOlderThanMs !== undefined) {
      for (const [deviceId, thumb] of this.thumbnailsMap) {
        if (thumb.updatedAt < now - opts.thumbnailOlderThanMs) {
          this.thumbnailsMap.delete(deviceId);
          thumbnailsDeleted++;
        }
      }
    }
    const guestBefore = this.data.guestInvites.length;
    this.data.guestInvites = this.data.guestInvites.filter((g) => g.expiresAt > now - GUEST_TTL_MS);
    const result: PruneResult = {
      auditDeleted,
      wolDeleted,
      thumbnailsDeleted,
      guestInvitesDeleted: guestBefore - this.data.guestInvites.length,
    };
    if (result.auditDeleted || result.wolDeleted || result.thumbnailsDeleted || result.guestInvitesDeleted) this.scheduleSave();
    return result;
  }

  importLegacyJson(dir: string): LegacyImportResult {
    const sourceFile = resolveLegacySourceFile(dir);
    if (!existsSync(sourceFile)) throw new Error(`[v13-store] legacy store not found: ${sourceFile}`);
    const backupPath = backupLegacySource(sourceFile);
    const shape = normalizeLegacyShape(JSON.parse(readFileSync(sourceFile, "utf8")) as Record<string, unknown>);
    const { imported, skipped } = this.importShape(shape);
    return { sourceFile, backupPath, imported, skipped };
  }

  /** Insert-or-ignore import of a normalized legacy shape. Counts actual inserts. */
  importShape(shape: LegacyShape): { imported: ImportCounts; skipped: ImportCounts } {
    const imported = emptyCounts();
    const skipped = emptyCounts();
    for (const a of shape.accounts) {
      if (this.data.accounts.some((x) => x.username === a.username)) skipped.accounts++;
      else { this.data.accounts.push(clone(a)); imported.accounts++; }
    }
    for (const d of shape.devices) {
      if (this.data.devices.some((x) => x.id === d.id || (x.ownerId === d.ownerId && x.name === d.name))) skipped.devices++;
      else { this.data.devices.push(clone(d)); imported.devices++; }
    }
    const deviceIds = new Set(this.data.devices.map((d) => d.id));
    for (const g of shape.deviceGroups) {
      if (this.data.deviceGroups.some((x) => x.id === g.id)) { skipped.deviceGroups++; continue; }
      const kept = g.deviceIds.filter((id) => deviceIds.has(id));
      this.data.deviceGroups.push({ ...clone(g), deviceIds: kept });
      imported.deviceGroups++;
      imported.groupDevices += kept.length;
      skipped.groupDevices += g.deviceIds.length - kept.length;
    }
    for (const k of shape.keymaps) {
      if (this.data.keymaps.some((x) => x.id === k.id)) skipped.keymaps++;
      else { this.data.keymaps.push(clone(k)); imported.keymaps++; }
    }
    for (const g of shape.guestInvites) {
      if (!deviceIds.has(g.deviceId) || this.data.guestInvites.some((x) => x.token === g.token)) skipped.guestInvites++;
      else { this.data.guestInvites.push(clone(g)); imported.guestInvites++; }
    }
    for (const e of shape.audit) {
      if (this.data.audit.some((x) => x.id === e.id)) skipped.audit++;
      else { this.data.audit.push(clone(e)); imported.audit++; }
    }
    for (const w of shape.wolHistory) {
      if (!deviceIds.has(w.deviceId) || this.data.wolHistory.some((x) => x.id === w.id)) skipped.wolHistory++;
      else { this.data.wolHistory.push(clone(w)); imported.wolHistory++; }
    }
    for (const s of shape.shareGrants) {
      if (!deviceIds.has(s.deviceId) || this.data.shareGrants.some((x) => x.shareId === s.shareId)) skipped.shareGrants++;
      else { this.data.shareGrants.push(clone(s)); imported.shareGrants++; }
    }
    for (const t of shape.thumbnails) {
      if (!deviceIds.has(t.deviceId) || this.thumbnailsMap.has(t.deviceId)) skipped.thumbnails++;
      else { this.thumbnailsMap.set(t.deviceId, clone(t.thumbnail)); imported.thumbnails++; }
    }
    if (shape.zeroTrust && !this.data.zeroTrust) {
      this.data.zeroTrust = clone(shape.zeroTrust);
    }
    if (shape.engineSnapshots) {
      this.data.engineSnapshots ??= {};
      for (const key of SECURITY_ENGINE_NAMES) {
        if (shape.engineSnapshots[key] !== undefined && this.data.engineSnapshots[key] === undefined) {
          this.data.engineSnapshots[key] = clone(shape.engineSnapshots[key]);
        }
      }
    }
    this.scheduleSave();
    return { imported, skipped };
  }

  // accounts
  createAccount(username: string, password: string) {
    if (typeof username !== "string" || typeof password !== "string") return { ok: false as const, error: "invalid account input" };
    const invalid = validateAccountInput(username, password);
    if (invalid) return { ok: false as const, error: invalid };
    if (this.data.accounts.some((a) => a.username === username)) return { ok: false as const, error: "用户名已存在" };
    const salt = randomBytes(16).toString("hex");
    const account: Account = { username, salt, hash: hashPassword(password, salt), createdAt: Date.now() };
    this.data.accounts.push(account);
    this.scheduleSave();
    return { ok: true as const, account: clone(account) };
  }

  verifyAccount(username: string, password: string): Account | null {
    if (typeof username !== "string" || typeof password !== "string") return null;
    const acc = this.data.accounts.find((a) => a.username === username);
    if (!acc) return null;
    return verifyHash(password, acc.salt, acc.hash) ? clone(acc) : null;
  }

  // devices
  registerDevice(owner: string, name: string, os: string, extra?: { notes?: string; tags?: string[]; mac?: string }): DeviceRecord {
    const safeOwner = typeof owner === "string" ? owner : "";
    const safeName = typeof name === "string" ? name : "";
    const safeOs = typeof os === "string" ? os : "";
    let device = this.data.devices.find((d) => d.ownerId === safeOwner && d.name === safeName);
    if (!device) {
      device = freshDevice(safeOwner, safeName, safeOs);
      this.data.devices.push(device);
    }
    applyDeviceExtra(device, extra);
    rotateDeviceCredentials(device);
    this.scheduleSave();
    return clone(device);
  }

  getDeviceByToken(token: string): DeviceRecord | null {
    if (typeof token !== "string") return null;
    const d = this.data.devices.find((x) => x.token === token);
    return d ? clone(d) : null;
  }

  getDeviceById(id: string): DeviceRecord | null {
    if (typeof id !== "string") return null;
    const d = this.data.devices.find((x) => x.id === id);
    return d ? clone(d) : null;
  }

  findDeviceByCode(code: string): DeviceRecord | null {
    if (typeof code !== "string") return null;
    const d = this.data.devices.find((x) => x.pairingCode === code && x.online);
    return d ? clone(d) : null;
  }

  listDevices(owner: string): DeviceRecord[] {
    if (typeof owner !== "string") return [];
    return clone(this.data.devices.filter((d) => d.ownerId === owner));
  }

  markOffline(id: string): void {
    if (typeof id !== "string") return;
    const d = this.data.devices.find((x) => x.id === id);
    if (d) { d.online = false; this.scheduleSave(); }
  }

  touch(id: string): void {
    if (typeof id !== "string") return;
    const d = this.data.devices.find((x) => x.id === id);
    if (d) { d.online = true; d.lastSeen = Date.now(); this.scheduleSave(); }
  }

  recordWol(id: string, actor = ""): void {
    if (typeof id !== "string") return;
    const safeActor = typeof actor === "string" ? actor : "";
    const d = this.data.devices.find((x) => x.id === id);
    if (d) {
      d.lastWol = Date.now();
      this.data.wolHistory.push({ id: randomUUID(), deviceId: id, at: d.lastWol, actor: safeActor });
      this.scheduleSave();
    }
  }

  updateDevice(id: string, patch: { notes?: string; tags?: string[]; mac?: string }): DeviceRecord | null {
    if (typeof id !== "string") return null;
    const safePatch: { notes?: string; tags?: string[]; mac?: string } = isObj(patch) ? (patch as { notes?: string; tags?: string[]; mac?: string }) : {};
    const d = this.data.devices.find((x) => x.id === id);
    if (!d) return null;
    applyDevicePatch(d, safePatch);
    this.scheduleSave();
    return clone(d);
  }

  countDevices(): number {
    return this.data.devices.length;
  }

  getDevicePreferences(id: string): DevicePreferences | null {
    if (typeof id !== "string") return null;
    const d = this.data.devices.find((x) => x.id === id);
    return d ? clone(d.preferences) : null;
  }

  updateDevicePreferences(id: string, patch: Partial<DevicePreferences>): DevicePreferences | null {
    if (typeof id !== "string") return null;
    const safePatch: Partial<DevicePreferences> = isObj(patch) ? (patch as Partial<DevicePreferences>) : {};
    const d = this.data.devices.find((x) => x.id === id);
    if (!d) return null;
    applyPreferencesPatch(d.preferences, safePatch);
    this.scheduleSave();
    return clone(d.preferences);
  }

  // groups
  private ownedDeviceIds(owner: string, deviceIds: unknown): string[] {
    if (!Array.isArray(deviceIds)) return [];
    if (typeof owner !== "string") return [];
    const owned = new Set(this.data.devices.filter((d) => d.ownerId === owner).map((d) => d.id));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of deviceIds) {
      if (typeof id === "string" && owned.has(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out.slice(0, 256);
  }

  listGroups(owner: string): DeviceGroup[] {
    if (typeof owner !== "string") return [];
    return clone(this.data.deviceGroups.filter((g) => g.ownerId === owner).slice().reverse());
  }

  createGroup(owner: string, name: string, deviceIds: string[]): DeviceGroup {
    const safeOwner = typeof owner === "string" ? owner : "";
    const safeName = typeof name === "string" ? name : "";
    const group: DeviceGroup = {
      id: randomUUID(),
      name: normalizeGroupName(safeName),
      ownerId: safeOwner,
      deviceIds: this.ownedDeviceIds(safeOwner, Array.isArray(deviceIds) ? deviceIds : []),
      createdAt: Date.now(),
    };
    this.data.deviceGroups.push(group);
    this.scheduleSave();
    return clone(group);
  }

  updateGroup(owner: string, id: string, patch: { name?: string; deviceIds?: string[] }): DeviceGroup | null {
    if (typeof owner !== "string" || typeof id !== "string") return null;
    const safePatch: { name?: string; deviceIds?: string[] } = isObj(patch) ? (patch as { name?: string; deviceIds?: string[] }) : {};
    const g = this.data.deviceGroups.find((x) => x.id === id && x.ownerId === owner);
    if (!g) return null;
    if (typeof safePatch.name === "string" && safePatch.name.trim()) g.name = safePatch.name.trim().slice(0, 64);
    if (Array.isArray(safePatch.deviceIds)) g.deviceIds = this.ownedDeviceIds(owner, safePatch.deviceIds);
    this.scheduleSave();
    return clone(g);
  }

  deleteGroup(owner: string, id: string): boolean {
    if (typeof owner !== "string" || typeof id !== "string") return false;
    const idx = this.data.deviceGroups.findIndex((x) => x.id === id && x.ownerId === owner);
    if (idx < 0) return false;
    this.data.deviceGroups.splice(idx, 1);
    this.scheduleSave();
    return true;
  }

  // keymaps
  listKeymaps(owner: string): KeymapProfile[] {
    if (typeof owner !== "string") return [];
    return clone(this.data.keymaps.filter((k) => k.ownerId === owner).sort((a, b) => b.updatedAt - a.updatedAt));
  }

  saveKeymap(owner: string, profile: { id?: string; name: string; bindings?: unknown }): KeymapProfile {
    const safeOwner = typeof owner === "string" ? owner : "";
    const safeProfile: { id?: string; name: string; bindings?: unknown } = isObj(profile) ? (profile as { id?: string; name: string; bindings?: unknown }) : { name: "" };
    const name = normalizeKeymapName(typeof safeProfile.name === "string" ? safeProfile.name : "");
    const bindings = safeProfile.bindings ?? {};
    const existing = typeof safeProfile.id === "string" ? this.data.keymaps.find((k) => k.id === safeProfile.id && k.ownerId === safeOwner) : undefined;
    if (existing) {
      existing.name = name;
      existing.bindings = clone(bindings);
      existing.updatedAt = Date.now();
      this.scheduleSave();
      return clone(existing);
    }
    const created: KeymapProfile = { id: randomUUID(), ownerId: safeOwner, name, bindings: clone(bindings), updatedAt: Date.now() };
    this.data.keymaps.push(created);
    const mine = this.data.keymaps.filter((k) => k.ownerId === safeOwner);
    if (mine.length > KEYMAP_MAX_PER_OWNER) {
      const keep = new Set(mine.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, KEYMAP_MAX_PER_OWNER).map((k) => k.id));
      this.data.keymaps = this.data.keymaps.filter((k) => k.ownerId !== safeOwner || keep.has(k.id));
    }
    this.scheduleSave();
    return clone(created);
  }

  deleteKeymap(owner: string, id: string): boolean {
    if (typeof owner !== "string" || typeof id !== "string") return false;
    const idx = this.data.keymaps.findIndex((k) => k.id === id && k.ownerId === owner);
    if (idx < 0) return false;
    this.data.keymaps.splice(idx, 1);
    this.scheduleSave();
    return true;
  }

  // guest invites
  createGuestInvite(deviceId: string, ownerId: string, opts?: { requiresConfirmation?: boolean; ttlMs?: number }): GuestInvite {
    const safeDeviceId = typeof deviceId === "string" ? deviceId : "";
    const safeOwnerId = typeof ownerId === "string" ? ownerId : "";
    const safeOpts: { requiresConfirmation?: boolean; ttlMs?: number } = isObj(opts)
      ? { ...(typeof opts.requiresConfirmation === "boolean" ? { requiresConfirmation: opts.requiresConfirmation } : {}), ...(isFinNum(opts.ttlMs) ? { ttlMs: opts.ttlMs } : {}) }
      : {};
    let code = randomSixDigitCode();
    while (this.data.guestInvites.some((g) => g.code === code && g.expiresAt > Date.now())) code = randomSixDigitCode();
    const ttl = safeOpts.ttlMs ?? GUEST_TTL_MS;
    const now = Date.now();
    const invite: GuestInvite = {
      token: randomBytes(16).toString("hex"),
      code,
      deviceId: safeDeviceId,
      ownerId: safeOwnerId,
      createdAt: now,
      expiresAt: now + ttl,
      used: false,
      requiresConfirmation: safeOpts.requiresConfirmation ?? false,
    };
    this.data.guestInvites.push(invite);
    this.data.guestInvites = this.data.guestInvites.filter((g) => g.expiresAt > Date.now() - GUEST_TTL_MS);
    this.scheduleSave();
    return clone(invite);
  }

  getGuestInvite(codeOrToken: string): GuestInvite | null {
    if (typeof codeOrToken !== "string" || !codeOrToken) return null;
    const inv = this.data.guestInvites.find((g) => g.code === codeOrToken || g.token === codeOrToken);
    if (!inv) return null;
    if (inv.expiresAt < Date.now() || inv.used) return null;
    return clone(inv);
  }

  markGuestInviteUsed(codeOrToken: string): void {
    if (typeof codeOrToken !== "string") return;
    const inv = this.data.guestInvites.find((g) => g.code === codeOrToken || g.token === codeOrToken);
    if (inv) { inv.used = true; this.scheduleSave(); }
  }

  // QR tickets
  createQrTicket(): QrTicket { return this.qr.create(); }
  getQrTicket(ticket: string): QrTicket | null { return typeof ticket === "string" ? this.qr.get(ticket) : null; }
  confirmQrTicket(ticket: string, username: string, token: string): QrTicket | null { return typeof ticket === "string" && typeof username === "string" && typeof token === "string" ? this.qr.confirm(ticket, username, token) : null; }

  // audit
  audit(kind: string, actor: string, opts?: { deviceId?: string; detail?: string }): AuditEvent {
    const safeOpts: { deviceId?: string; detail?: string } = isObj(opts)
      ? { ...(typeof opts.deviceId === "string" ? { deviceId: opts.deviceId } : {}), ...(typeof opts.detail === "string" ? { detail: opts.detail } : {}) }
      : {};
    const ev: AuditEvent = { id: randomUUID(), at: Date.now(), kind: typeof kind === "string" ? kind : "", actor: typeof actor === "string" ? actor : "-", ...safeOpts };
    this.data.audit.push(ev);
    if (this.data.audit.length > AUDIT_MAX) this.data.audit.splice(0, this.data.audit.length - AUDIT_MAX);
    this.scheduleSave();
    return clone(ev);
  }

  queryAudit(q: AuditQuery): AuditEvent[] {
    const safeQ = sanitizeAuditQuery(q);
    let rows = this.data.audit;
    if (safeQ.kind) rows = rows.filter((e) => e.kind === safeQ.kind);
    if (safeQ.deviceId) rows = rows.filter((e) => e.deviceId === safeQ.deviceId);
    if (safeQ.before !== undefined) rows = rows.filter((e) => e.at < safeQ.before!);
    const limit = Math.min(Math.max(safeQ.limit ?? 100, 1), AUDIT_MAX);
    return clone(rows.slice(-limit).reverse());
  }

  // v13 extras
  listWolHistory(deviceId: string, limit = 100): WolHistoryEntry[] {
    if (typeof deviceId !== "string") return [];
    const lim = Math.min(Math.max(isFinNum(limit) ? limit : 100, 1), 1000);
    return clone(this.data.wolHistory.filter((w) => w.deviceId === deviceId).slice(-lim).reverse());
  }

  putShareGrant(grant: DeviceShareGrant): DeviceShareGrant {
    if (!isObj(grant) || typeof grant.shareId !== "string" || typeof grant.deviceId !== "string" || typeof grant.ownerId !== "string" || typeof grant.targetUser !== "string" || typeof grant.role !== "string" || !isFinNum(grant.createdAtMs) || (grant.expiresAtMs !== undefined && grant.expiresAtMs !== null && !isFinNum(grant.expiresAtMs)) || (grant.note !== undefined && typeof grant.note !== "string")) {
      return clone(grant);
    }
    const copy = clone(grant);
    const idx = this.data.shareGrants.findIndex((g) => g.shareId === copy.shareId);
    if (idx >= 0) this.data.shareGrants[idx] = copy;
    else this.data.shareGrants.push(copy);
    this.scheduleSave();
    return clone(copy);
  }

  getShareGrant(shareId: string): DeviceShareGrant | null {
    if (typeof shareId !== "string") return null;
    const g = this.data.shareGrants.find((x) => x.shareId === shareId);
    return g ? clone(g) : null;
  }

  listShareGrants(filter: ShareGrantFilter = {}): DeviceShareGrant[] {
    const safeFilter: ShareGrantFilter = isObj(filter)
      ? { ...(typeof filter.deviceId === "string" ? { deviceId: filter.deviceId } : {}), ...(typeof filter.ownerId === "string" ? { ownerId: filter.ownerId } : {}), ...(typeof filter.targetUser === "string" ? { targetUser: filter.targetUser } : {}) }
      : {};
    return clone(this.data.shareGrants.filter((g) =>
      (!safeFilter.deviceId || g.deviceId === safeFilter.deviceId) &&
      (!safeFilter.ownerId || g.ownerId === safeFilter.ownerId) &&
      (!safeFilter.targetUser || g.targetUser === safeFilter.targetUser)));
  }

  deleteShareGrant(shareId: string): boolean {
    if (typeof shareId !== "string") return false;
    const idx = this.data.shareGrants.findIndex((g) => g.shareId === shareId);
    if (idx < 0) return false;
    this.data.shareGrants.splice(idx, 1);
    this.scheduleSave();
    return true;
  }

  putThumbnail(deviceId: string, thumb: DeviceThumbnailRecord): DeviceThumbnailRecord {
    if (typeof deviceId !== "string" || !isObj(thumb) || typeof thumb.dataUrl !== "string" || !isFinNum(thumb.width) || !isFinNum(thumb.height) || typeof thumb.sha256 !== "string" || !isFinNum(thumb.updatedAt)) {
      throw new Error("[v13-store] thumbnail requires string deviceId/dataUrl/sha256 and finite numeric width/height/updatedAt");
    }
    assertThumbnailSize(thumb);
    const copy = clone(thumb);
    this.thumbnailsMap.set(deviceId, copy);
    this.scheduleSave();
    return clone(copy);
  }

  getThumbnail(deviceId: string): DeviceThumbnailRecord | null {
    if (typeof deviceId !== "string") return null;
    const t = this.thumbnailsMap.get(deviceId);
    return t ? clone(t) : null;
  }

  deleteThumbnail(deviceId: string): boolean {
    if (typeof deviceId !== "string") return false;
    const had = this.thumbnailsMap.delete(deviceId);
    if (had) this.scheduleSave();
    return had;
  }

  listThumbnails(): Array<{ deviceId: string; thumbnail: DeviceThumbnailRecord }> {
    return [...this.thumbnailsMap.entries()]
      .map(([deviceId, thumbnail]) => ({ deviceId, thumbnail: clone(thumbnail) }))
      .sort((a, b) => b.thumbnail.updatedAt - a.thumbnail.updatedAt);
  }

  getZeroTrustState(): PersistedZeroTrustState | null {
    return this.data.zeroTrust ? clone(this.data.zeroTrust) : null;
  }

  saveZeroTrustState(state: PersistedZeroTrustState): void {
    const normalized = normalizeZeroTrustState(state);
    if (!normalized) return;
    this.data.zeroTrust = clone(normalized);
    this.scheduleSave();
  }

  getEngineSnapshot(engine: SecurityEngineName): unknown | null {
    if (!isSecurityEngineName(engine)) {
      throw new Error(`[v13-store] unknown security engine: ${String(engine)}`);
    }
    if (this.corruptLoadError) {
      throw new Error(`[v13-store] persisted store file is corrupt: ${this.corruptLoadError.message}`);
    }
    const snaps = this.data.engineSnapshots;
    if (!snaps || !Object.prototype.hasOwnProperty.call(snaps, engine) || snaps[engine] === undefined) {
      return null;
    }
    return clone(snaps[engine]);
  }

  saveEngineSnapshot(engine: SecurityEngineName, snapshot: unknown): void {
    if (!isSecurityEngineName(engine)) {
      throw new Error(`[v13-store] unknown security engine: ${String(engine)}`);
    }
    this.data.engineSnapshots ??= {};
    this.data.engineSnapshots[engine] = clone(snapshot);
    this.scheduleSave();
  }
}

// --- SQLite backend ------------------------------------------------------------

type SqliteDb = DbLike & { close(): void };

let cachedSqliteCtor: (new (path: string) => SqliteDb) | null | undefined;

function loadSqliteCtor(): (new (path: string) => SqliteDb) | null {
  if (cachedSqliteCtor !== undefined) return cachedSqliteCtor;
  try {
    const mod = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => SqliteDb };
    cachedSqliteCtor = typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    cachedSqliteCtor = null;
  }
  return cachedSqliteCtor;
}

/** True when `node:sqlite` is available (Node >= 22.5). */
export function isSqliteAvailable(): boolean {
  return loadSqliteCtor() !== null;
}

const DEVICE_COLUMNS =
  "id, owner_id, name, os, notes, tags_json, mac, last_wol, pairing_code, online, last_seen, token, " +
  "pref_disconnect_lock, pref_auto_unlock, pref_privacy_enhanced, pref_default_quality, pref_default_codec, pref_custom_fps, pref_custom_bitrate_kbps";

type Row = Record<string, unknown>;

function str(row: Row, key: string): string {
  const v = row[key];
  return v === null || v === undefined ? "" : String(v);
}
function num(row: Row, key: string): number {
  const v = row[key];
  return typeof v === "number" ? v : Number(v ?? 0);
}
function parseJsonSafe(text: string, fallback: unknown): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return fallback;
  }
}

class SqliteStore implements V13Store {
  readonly backendKind = "sqlite" as const;
  private db: SqliteDb;
  private stmts = new Map<string, ReturnType<DbLike["prepare"]>>();
  private qr = new QrTicketJar();
  private closed = false;
  private txDepth = 0;
  private dbPath: string;

  constructor(path: string, busyTimeoutMs = 5000) {
    const Ctor = loadSqliteCtor();
    if (!Ctor) throw new Error("[v13-store] node:sqlite is not available in this Node runtime");
    this.dbPath = path;
    if (path !== ":memory:") mkdirSync(dirname(path) || ".", { recursive: true });
    this.db = new Ctor(path);
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec("PRAGMA synchronous=FULL;");
    this.db.exec("PRAGMA foreign_keys=ON;");
    const safeBusyTimeoutMs = isFinNum(busyTimeoutMs) ? busyTimeoutMs : 5000;
    this.db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(safeBusyTimeoutMs))};`);
    this.db.exec("PRAGMA cache_size=-16000;");
    runMigrations(this.db);
  }

  get persistent(): boolean {
    return this.dbPath !== ":memory:";
  }

  private stmt(sql: string) {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  private get(sql: string, ...args: unknown[]): Row | undefined {
    return this.stmt(sql).get(...args) as Row | undefined;
  }

  private all(sql: string, ...args: unknown[]): Row[] {
    return this.stmt(sql).all(...args) as Row[];
  }

  private run(sql: string, ...args: unknown[]): { changes: number; lastInsertRowid: number } {
    return this.stmt(sql).run(...args) as { changes: number; lastInsertRowid: number };
  }

  private withTx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.txDepth++;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  saveNow(): void {
    if (this.closed) return;
    try {
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {
      /* closing handles the final checkpoint */
    }
  }

  flush(): void {
    this.saveNow();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      /* still close */
    }
    this.db.close();
    this.stmts.clear();
  }

  integrityCheck(): IntegrityResult {
    const row = this.get("PRAGMA integrity_check") as Row | undefined;
    const first = row ? String(Object.values(row)[0] ?? "") : "";
    const fkViolations = this.all("PRAGMA foreign_key_check").length;
    const ok = first === "ok" && fkViolations === 0;
    return {
      ok,
      detail: ok ? "integrity_check ok, foreign_key_check clean" : `integrity_check=${first || "empty"} foreign_key_violations=${fkViolations}`,
    };
  }

  backupTo(path: string): BackupResult {
    if (typeof path !== "string" || !path) throw new Error("[v13-store] backup path must be a non-empty string");
    mkdirSync(dirname(path) || ".", { recursive: true });
    if (existsSync(path)) rmSync(path, { force: true });
    const escaped = path.replace(/'/g, "''");
    this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    this.db.exec(`VACUUM INTO '${escaped}';`);
    return { path, bytes: statSync(path).size };
  }

  getSchemaVersion(): number {
    const row = this.get("SELECT COALESCE(MAX(version), 0) AS v FROM schema_version");
    return row ? num(row, "v") : 0;
  }

  pruneRetention(opts: RetentionOptions = {}): PruneResult {
    opts = sanitizeRetention(opts);
    const now = opts.now ?? Date.now();
    return this.withTx(() => {
      let auditDeleted = 0;
      const maxRows = opts.auditMaxRows ?? AUDIT_MAX;
      const totalRow = this.get("SELECT COUNT(*) AS c FROM audit_log");
      const excessRows = (totalRow ? num(totalRow, "c") : 0) - maxRows;
      if (excessRows > 0) {
        auditDeleted += this.run(
          "DELETE FROM audit_log WHERE rowid IN (SELECT rowid FROM audit_log ORDER BY rowid ASC LIMIT ?)",
          excessRows,
        ).changes;
      }
      if (opts.auditOlderThanMs !== undefined) {
        auditDeleted += this.run("DELETE FROM audit_log WHERE at < ?", now - opts.auditOlderThanMs).changes;
      }
      let wolDeleted = 0;
      if (opts.wolOlderThanMs !== undefined) {
        wolDeleted = this.run("DELETE FROM wol_history WHERE at < ?", now - opts.wolOlderThanMs).changes;
      }
      let thumbnailsDeleted = 0;
      if (opts.thumbnailOlderThanMs !== undefined) {
        thumbnailsDeleted = this.run("DELETE FROM thumbnails WHERE updated_at < ?", now - opts.thumbnailOlderThanMs).changes;
      }
      const guestInvitesDeleted = this.run("DELETE FROM guest_invites WHERE expires_at < ?", now - GUEST_TTL_MS).changes;
      return { auditDeleted, wolDeleted, thumbnailsDeleted, guestInvitesDeleted };
    });
  }

  importLegacyJson(dir: string): LegacyImportResult {
    const sourceFile = resolveLegacySourceFile(dir);
    if (!existsSync(sourceFile)) throw new Error(`[v13-store] legacy store not found: ${sourceFile}`);
    const backupPath = backupLegacySource(sourceFile);
    const shape = normalizeLegacyShape(JSON.parse(readFileSync(sourceFile, "utf8")) as Record<string, unknown>);
    const { imported, skipped } = this.importShape(shape);
    return { sourceFile, backupPath, imported, skipped };
  }

  importShape(shape: LegacyShape): { imported: ImportCounts; skipped: ImportCounts } {
    const imported = emptyCounts();
    const skipped = emptyCounts();
    this.withTx(() => {
      for (const a of shape.accounts) {
        const r = this.run("INSERT OR IGNORE INTO accounts (username, salt, hash, created_at) VALUES (?, ?, ?, ?)", a.username, a.salt, a.hash, a.createdAt);
        if (r.changes > 0) imported.accounts++; else skipped.accounts++;
      }
      const accountExists = (u: string) => this.get("SELECT 1 AS x FROM accounts WHERE username = ?", u) !== undefined;
      for (const d of shape.devices) {
        if (!accountExists(d.ownerId)) { skipped.devices++; continue; }
        const r = this.run(
          `INSERT OR IGNORE INTO devices (${DEVICE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...this.deviceParams(d),
        );
        if (r.changes > 0) imported.devices++; else skipped.devices++;
      }
      const deviceExists = (id: string) => this.get("SELECT 1 AS x FROM devices WHERE id = ?", id) !== undefined;
      for (const g of shape.deviceGroups) {
        if (!accountExists(g.ownerId) || this.get("SELECT 1 AS x FROM device_groups WHERE id = ?", g.id) !== undefined) {
          skipped.deviceGroups++;
          skipped.groupDevices += g.deviceIds.length;
          continue;
        }
        this.run("INSERT INTO device_groups (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)", g.id, g.name, g.ownerId, g.createdAt);
        imported.deviceGroups++;
        let pos = 0;
        for (const deviceId of g.deviceIds) {
          if (!deviceExists(deviceId)) { skipped.groupDevices++; continue; }
          const r = this.run("INSERT OR IGNORE INTO group_devices (group_id, device_id, position) VALUES (?, ?, ?)", g.id, deviceId, pos++);
          if (r.changes > 0) imported.groupDevices++; else skipped.groupDevices++;
        }
      }
      for (const k of shape.keymaps) {
        if (!accountExists(k.ownerId)) { skipped.keymaps++; continue; }
        const r = this.run(
          "INSERT OR IGNORE INTO keymaps (id, owner_id, name, bindings_json, updated_at) VALUES (?, ?, ?, ?, ?)",
          k.id, k.ownerId, k.name, JSON.stringify(k.bindings ?? {}), k.updatedAt,
        );
        if (r.changes > 0) imported.keymaps++; else skipped.keymaps++;
      }
      for (const g of shape.guestInvites) {
        if (!deviceExists(g.deviceId)) { skipped.guestInvites++; continue; }
        const r = this.run(
          "INSERT OR IGNORE INTO guest_invites (token, code, device_id, owner_id, created_at, expires_at, used, requires_confirmation) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          g.token, g.code, g.deviceId, g.ownerId, g.createdAt, g.expiresAt, g.used ? 1 : 0, g.requiresConfirmation ? 1 : 0,
        );
        if (r.changes > 0) imported.guestInvites++; else skipped.guestInvites++;
      }
      for (const e of shape.audit) {
        const r = this.run(
          "INSERT OR IGNORE INTO audit_log (id, at, kind, actor, device_id, detail) VALUES (?, ?, ?, ?, ?, ?)",
          e.id, e.at, e.kind, e.actor, e.deviceId ?? null, e.detail ?? null,
        );
        if (r.changes > 0) imported.audit++; else skipped.audit++;
      }
      // keep the same cap invariant as audit()
      this.run("DELETE FROM audit_log WHERE rowid NOT IN (SELECT rowid FROM audit_log ORDER BY rowid DESC LIMIT ?)", AUDIT_MAX);
      for (const w of shape.wolHistory) {
        if (!deviceExists(w.deviceId)) { skipped.wolHistory++; continue; }
        const r = this.run("INSERT OR IGNORE INTO wol_history (id, device_id, at, actor) VALUES (?, ?, ?, ?)", w.id, w.deviceId, w.at, w.actor ?? "");
        if (r.changes > 0) imported.wolHistory++; else skipped.wolHistory++;
      }
      for (const s of shape.shareGrants) {
        if (!deviceExists(s.deviceId)) { skipped.shareGrants++; continue; }
        const r = this.run(
          "INSERT OR IGNORE INTO share_grants (share_id, device_id, owner_id, target_user, role, permissions_json, created_at_ms, expires_at_ms, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          s.shareId, s.deviceId, s.ownerId, s.targetUser, s.role, JSON.stringify(s.permissions ?? {}), s.createdAtMs, s.expiresAtMs ?? null, s.note ?? null,
        );
        if (r.changes > 0) imported.shareGrants++; else skipped.shareGrants++;
      }
      for (const t of shape.thumbnails) {
        if (!deviceExists(t.deviceId)) { skipped.thumbnails++; continue; }
        const r = this.run(
          "INSERT OR IGNORE INTO thumbnails (device_id, data_url, width, height, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          t.deviceId, t.thumbnail.dataUrl, t.thumbnail.width, t.thumbnail.height, t.thumbnail.sha256, t.thumbnail.updatedAt,
        );
        if (r.changes > 0) imported.thumbnails++; else skipped.thumbnails++;
      }
      if (shape.zeroTrust && this.getZeroTrustState() === null) {
        this.saveZeroTrustState(shape.zeroTrust);
      }
      if (shape.engineSnapshots) {
        for (const key of SECURITY_ENGINE_NAMES) {
          if (
            shape.engineSnapshots[key] !== undefined &&
            this.get("SELECT 1 AS x FROM engine_snapshots WHERE engine = ?", key) === undefined
          ) {
            this.run(
              "INSERT INTO engine_snapshots (engine, payload_json, updated_at) VALUES (?, ?, ?)",
              key,
              JSON.stringify(shape.engineSnapshots[key]),
              Date.now(),
            );
          }
        }
      }
    });
    return { imported, skipped };
  }

  // row mapping
  private deviceParams(d: DeviceRecord): unknown[] {
    const p = d.preferences;
    return [
      d.id, d.ownerId, d.name, d.os, d.notes, JSON.stringify(d.tags ?? []), d.mac, d.lastWol,
      d.pairingCode, d.online ? 1 : 0, d.lastSeen, d.token,
      p.disconnectLock ? 1 : 0, p.autoUnlock ? 1 : 0, p.privacyEnhanced ? 1 : 0,
      p.defaultQuality, p.defaultCodec, p.customFps, p.customBitrateKbps,
    ];
  }

  private rowToDevice(row: Row): DeviceRecord {
    const tags = parseJsonSafe(str(row, "tags_json") || "[]", []);
    const preferences = migratePreferences({
      disconnectLock: num(row, "pref_disconnect_lock") === 1,
      autoUnlock: num(row, "pref_auto_unlock") === 1,
      privacyEnhanced: num(row, "pref_privacy_enhanced") === 1,
      defaultQuality: str(row, "pref_default_quality") as DevicePreferences["defaultQuality"],
      defaultCodec: str(row, "pref_default_codec"),
      customFps: num(row, "pref_custom_fps"),
      customBitrateKbps: num(row, "pref_custom_bitrate_kbps"),
    });
    return {
      id: str(row, "id"),
      ownerId: str(row, "owner_id"),
      name: str(row, "name"),
      os: str(row, "os"),
      notes: str(row, "notes"),
      tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
      mac: str(row, "mac"),
      lastWol: num(row, "last_wol"),
      pairingCode: str(row, "pairing_code"),
      online: num(row, "online") === 1,
      lastSeen: num(row, "last_seen"),
      token: str(row, "token"),
      preferences,
    };
  }

  private accountExists(username: string): boolean {
    if (typeof username !== "string") return false;
    return this.get("SELECT 1 AS x FROM accounts WHERE username = ?", username) !== undefined;
  }

  private deviceExists(id: string): boolean {
    if (typeof id !== "string") return false;
    return this.get("SELECT 1 AS x FROM devices WHERE id = ?", id) !== undefined;
  }

  private deviceRowById(id: string): Row | undefined {
    if (typeof id !== "string") return undefined;
    return this.get(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id = ?`, id);
  }

  private updateDeviceRow(d: DeviceRecord): void {
    this.run(
      "UPDATE devices SET name=?, os=?, notes=?, tags_json=?, mac=?, last_wol=?, pairing_code=?, online=?, last_seen=?, token=?, " +
        "pref_disconnect_lock=?, pref_auto_unlock=?, pref_privacy_enhanced=?, pref_default_quality=?, pref_default_codec=?, pref_custom_fps=?, pref_custom_bitrate_kbps=? WHERE id=?",
      d.name, d.os, d.notes, JSON.stringify(d.tags ?? []), d.mac, d.lastWol, d.pairingCode, d.online ? 1 : 0, d.lastSeen, d.token,
      d.preferences.disconnectLock ? 1 : 0, d.preferences.autoUnlock ? 1 : 0, d.preferences.privacyEnhanced ? 1 : 0,
      d.preferences.defaultQuality, d.preferences.defaultCodec, d.preferences.customFps, d.preferences.customBitrateKbps,
      d.id,
    );
  }

  // accounts
  createAccount(username: string, password: string) {
    if (typeof username !== "string" || typeof password !== "string") return { ok: false as const, error: "invalid account input" };
    const invalid = validateAccountInput(username, password);
    if (invalid) return { ok: false as const, error: invalid };
    if (this.get("SELECT 1 AS x FROM accounts WHERE username = ?", username)) return { ok: false as const, error: "用户名已存在" };
    const salt = randomBytes(16).toString("hex");
    const account: Account = { username, salt, hash: hashPassword(password, salt), createdAt: Date.now() };
    this.run("INSERT INTO accounts (username, salt, hash, created_at) VALUES (?, ?, ?, ?)", account.username, account.salt, account.hash, account.createdAt);
    return { ok: true as const, account: clone(account) };
  }

  verifyAccount(username: string, password: string): Account | null {
    if (typeof username !== "string" || typeof password !== "string") return null;
    const row = this.get("SELECT username, salt, hash, created_at FROM accounts WHERE username = ?", username);
    if (!row) return null;
    if (!verifyHash(password, str(row, "salt"), str(row, "hash"))) return null;
    return { username: str(row, "username"), salt: str(row, "salt"), hash: str(row, "hash"), createdAt: num(row, "created_at") };
  }

  // devices
  registerDevice(owner: string, name: string, os: string, extra?: { notes?: string; tags?: string[]; mac?: string }): DeviceRecord {
    const safeOwner = typeof owner === "string" ? owner : "";
    const safeName = typeof name === "string" ? name : "";
    const safeOs = typeof os === "string" ? os : "";
    return this.withTx(() => {
      const existing = this.get(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE owner_id = ? AND name = ?`, safeOwner, safeName);
      if (!existing && !this.accountExists(safeOwner)) throw new Error("[v13-store] registerDevice requires an existing account owner");
      let device = existing ? this.rowToDevice(existing) : freshDevice(safeOwner, safeName, safeOs);
      applyDeviceExtra(device, extra);
      rotateDeviceCredentials(device);
      if (existing) {
        this.updateDeviceRow(device);
      } else {
        this.run(
          `INSERT INTO devices (${DEVICE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...this.deviceParams(device),
        );
      }
      const reread = this.deviceRowById(device.id);
      return reread ? this.rowToDevice(reread) : clone(device);
    });
  }

  getDeviceByToken(token: string): DeviceRecord | null {
    if (typeof token !== "string") return null;
    const row = this.get(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE token = ? ORDER BY rowid LIMIT 1`, token);
    return row ? this.rowToDevice(row) : null;
  }

  getDeviceById(id: string): DeviceRecord | null {
    if (typeof id !== "string") return null;
    const row = this.deviceRowById(id);
    return row ? this.rowToDevice(row) : null;
  }

  findDeviceByCode(code: string): DeviceRecord | null {
    if (typeof code !== "string") return null;
    const row = this.get(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE pairing_code = ? AND online = 1 ORDER BY rowid LIMIT 1`, code);
    return row ? this.rowToDevice(row) : null;
  }

  listDevices(owner: string): DeviceRecord[] {
    if (typeof owner !== "string") return [];
    return this.all(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE owner_id = ? ORDER BY rowid`, owner).map((r) => this.rowToDevice(r));
  }

  markOffline(id: string): void {
    if (typeof id !== "string") return;
    this.run("UPDATE devices SET online = 0 WHERE id = ?", id);
  }

  touch(id: string): void {
    if (typeof id !== "string") return;
    this.run("UPDATE devices SET online = 1, last_seen = ? WHERE id = ?", Date.now(), id);
  }

  recordWol(id: string, actor = ""): void {
    if (typeof id !== "string") return;
    const safeActor = typeof actor === "string" ? actor : "";
    this.withTx(() => {
      const now = Date.now();
      const r = this.run("UPDATE devices SET last_wol = ? WHERE id = ?", now, id);
      if (r.changes > 0) {
        this.run("INSERT INTO wol_history (id, device_id, at, actor) VALUES (?, ?, ?, ?)", randomUUID(), id, now, safeActor);
      }
    });
  }

  updateDevice(id: string, patch: { notes?: string; tags?: string[]; mac?: string }): DeviceRecord | null {
    if (typeof id !== "string") return null;
    const safePatch: { notes?: string; tags?: string[]; mac?: string } = isObj(patch) ? (patch as { notes?: string; tags?: string[]; mac?: string }) : {};
    return this.withTx(() => {
      const row = this.deviceRowById(id);
      if (!row) return null;
      const device = this.rowToDevice(row);
      applyDevicePatch(device, safePatch);
      this.updateDeviceRow(device);
      return clone(device);
    });
  }

  countDevices(): number {
    const row = this.get("SELECT COUNT(*) AS c FROM devices");
    return row ? num(row, "c") : 0;
  }

  getDevicePreferences(id: string): DevicePreferences | null {
    if (typeof id !== "string") return null;
    const row = this.deviceRowById(id);
    return row ? this.rowToDevice(row).preferences : null;
  }

  updateDevicePreferences(id: string, patch: Partial<DevicePreferences>): DevicePreferences | null {
    if (typeof id !== "string") return null;
    const safePatch: Partial<DevicePreferences> = isObj(patch) ? (patch as Partial<DevicePreferences>) : {};
    return this.withTx(() => {
      const row = this.deviceRowById(id);
      if (!row) return null;
      const device = this.rowToDevice(row);
      applyPreferencesPatch(device.preferences, safePatch);
      this.updateDeviceRow(device);
      return clone(device.preferences);
    });
  }

  // groups
  private ownedDeviceIds(owner: string, deviceIds: unknown): string[] {
    if (!Array.isArray(deviceIds)) return [];
    if (typeof owner !== "string") return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of deviceIds) {
      if (typeof id !== "string" || seen.has(id)) continue;
      seen.add(id);
      if (this.get("SELECT 1 AS x FROM devices WHERE id = ? AND owner_id = ?", id, owner)) out.push(id);
      if (out.length >= 256) break;
    }
    return out;
  }

  private rowToGroup(row: Row, deviceIds: string[]): DeviceGroup {
    return { id: str(row, "id"), name: str(row, "name"), ownerId: str(row, "owner_id"), deviceIds, createdAt: num(row, "created_at") };
  }

  private groupDeviceIds(groupId: string): string[] {
    if (typeof groupId !== "string") return [];
    return this.all("SELECT device_id FROM group_devices WHERE group_id = ? ORDER BY position", groupId).map((r) => str(r, "device_id"));
  }

  listGroups(owner: string): DeviceGroup[] {
    if (typeof owner !== "string") return [];
    return this.all("SELECT id, name, owner_id, created_at FROM device_groups WHERE owner_id = ? ORDER BY rowid DESC", owner)
      .map((r) => this.rowToGroup(r, this.groupDeviceIds(str(r, "id"))));
  }

  createGroup(owner: string, name: string, deviceIds: string[]): DeviceGroup {
    const safeOwner = typeof owner === "string" ? owner : "";
    const safeName = typeof name === "string" ? name : "";
    if (!this.accountExists(safeOwner)) throw new Error("[v13-store] createGroup requires an existing account owner");
    return this.withTx(() => {
      const owned = this.ownedDeviceIds(safeOwner, Array.isArray(deviceIds) ? deviceIds : []);
      const group: DeviceGroup = { id: randomUUID(), name: normalizeGroupName(safeName), ownerId: safeOwner, deviceIds: owned, createdAt: Date.now() };
      this.run("INSERT INTO device_groups (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)", group.id, group.name, group.ownerId, group.createdAt);
      owned.forEach((deviceId, i) => {
        this.run("INSERT INTO group_devices (group_id, device_id, position) VALUES (?, ?, ?)", group.id, deviceId, i);
      });
      return clone(group);
    });
  }

  updateGroup(owner: string, id: string, patch: { name?: string; deviceIds?: string[] }): DeviceGroup | null {
    if (typeof owner !== "string" || typeof id !== "string") return null;
    const safePatch: { name?: string; deviceIds?: string[] } = isObj(patch) ? (patch as { name?: string; deviceIds?: string[] }) : {};
    return this.withTx(() => {
      const row = this.get("SELECT id, name, owner_id, created_at FROM device_groups WHERE id = ? AND owner_id = ?", id, owner);
      if (!row) return null;
      let name = str(row, "name");
      if (typeof safePatch.name === "string" && safePatch.name.trim()) name = safePatch.name.trim().slice(0, 64);
      this.run("UPDATE device_groups SET name = ? WHERE id = ?", name, id);
      if (Array.isArray(safePatch.deviceIds)) {
        const owned = this.ownedDeviceIds(owner, safePatch.deviceIds);
        this.run("DELETE FROM group_devices WHERE group_id = ?", id);
        owned.forEach((deviceId, i) => {
          this.run("INSERT INTO group_devices (group_id, device_id, position) VALUES (?, ?, ?)", id, deviceId, i);
        });
      }
      const reread = this.get("SELECT id, name, owner_id, created_at FROM device_groups WHERE id = ?", id)!;
      return this.rowToGroup(reread, this.groupDeviceIds(id));
    });
  }

  deleteGroup(owner: string, id: string): boolean {
    if (typeof owner !== "string" || typeof id !== "string") return false;
    return this.run("DELETE FROM device_groups WHERE id = ? AND owner_id = ?", id, owner).changes > 0;
  }

  // keymaps
  private rowToKeymap(row: Row): KeymapProfile {
    return {
      id: str(row, "id"),
      ownerId: str(row, "owner_id"),
      name: str(row, "name"),
      bindings: parseJsonSafe(str(row, "bindings_json") || "{}", {}),
      updatedAt: num(row, "updated_at"),
    };
  }

  listKeymaps(owner: string): KeymapProfile[] {
    if (typeof owner !== "string") return [];
    return this.all("SELECT id, owner_id, name, bindings_json, updated_at FROM keymaps WHERE owner_id = ? ORDER BY updated_at DESC, rowid DESC", owner)
      .map((r) => this.rowToKeymap(r));
  }

  saveKeymap(owner: string, profile: { id?: string; name: string; bindings?: unknown }): KeymapProfile {
    const safeOwner = typeof owner === "string" ? owner : "";
    const safeProfile: { id?: string; name: string; bindings?: unknown } = isObj(profile) ? (profile as { id?: string; name: string; bindings?: unknown }) : { name: "" };
    if (!this.accountExists(safeOwner)) throw new Error("[v13-store] saveKeymap requires an existing account owner");
    return this.withTx(() => {
      const name = normalizeKeymapName(typeof safeProfile.name === "string" ? safeProfile.name : "");
      const bindings = safeProfile.bindings ?? {};
      const bindingsJson = JSON.stringify(bindings) ?? "{}";
      const existing = typeof safeProfile.id === "string"
        ? this.get("SELECT id FROM keymaps WHERE id = ? AND owner_id = ?", safeProfile.id, safeOwner)
        : undefined;
      const now = Date.now();
      if (existing) {
        this.run("UPDATE keymaps SET name = ?, bindings_json = ?, updated_at = ? WHERE id = ?", name, bindingsJson, now, safeProfile.id);
        return this.rowToKeymap(this.get("SELECT id, owner_id, name, bindings_json, updated_at FROM keymaps WHERE id = ?", safeProfile.id)!);
      }
      const created: KeymapProfile = { id: randomUUID(), ownerId: safeOwner, name, bindings: clone(bindings), updatedAt: now };
      this.run(
        "INSERT INTO keymaps (id, owner_id, name, bindings_json, updated_at) VALUES (?, ?, ?, ?, ?)",
        created.id, created.ownerId, created.name, JSON.stringify(bindings), created.updatedAt,
      );
      this.run(
        "DELETE FROM keymaps WHERE owner_id = ? AND rowid NOT IN (SELECT rowid FROM keymaps WHERE owner_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?)",
        safeOwner, safeOwner, KEYMAP_MAX_PER_OWNER,
      );
      return clone(created);
    });
  }

  deleteKeymap(owner: string, id: string): boolean {
    if (typeof owner !== "string" || typeof id !== "string") return false;
    return this.run("DELETE FROM keymaps WHERE id = ? AND owner_id = ?", id, owner).changes > 0;
  }

  // guest invites
  private rowToGuestInvite(row: Row): GuestInvite {
    return {
      token: str(row, "token"),
      code: str(row, "code"),
      deviceId: str(row, "device_id"),
      ownerId: str(row, "owner_id"),
      createdAt: num(row, "created_at"),
      expiresAt: num(row, "expires_at"),
      used: num(row, "used") === 1,
      requiresConfirmation: num(row, "requires_confirmation") === 1,
    };
  }

  createGuestInvite(deviceId: string, ownerId: string, opts?: { requiresConfirmation?: boolean; ttlMs?: number }): GuestInvite {
    const safeDeviceId = typeof deviceId === "string" ? deviceId : "";
    const safeOwnerId = typeof ownerId === "string" ? ownerId : "";
    const safeOpts: { requiresConfirmation?: boolean; ttlMs?: number } = isObj(opts)
      ? { ...(typeof opts.requiresConfirmation === "boolean" ? { requiresConfirmation: opts.requiresConfirmation } : {}), ...(isFinNum(opts.ttlMs) ? { ttlMs: opts.ttlMs } : {}) }
      : {};
    if (!this.deviceExists(safeDeviceId)) throw new Error("[v13-store] createGuestInvite requires an existing device");
    return this.withTx(() => {
      const now = Date.now();
      let code = randomSixDigitCode();
      while (this.get("SELECT 1 AS x FROM guest_invites WHERE code = ? AND expires_at > ?", code, now)) code = randomSixDigitCode();
      const invite: GuestInvite = {
        token: randomBytes(16).toString("hex"),
        code,
        deviceId: safeDeviceId,
        ownerId: safeOwnerId,
        createdAt: now,
        expiresAt: now + (safeOpts.ttlMs ?? GUEST_TTL_MS),
        used: false,
        requiresConfirmation: safeOpts.requiresConfirmation ?? false,
      };
      this.run(
        "INSERT INTO guest_invites (token, code, device_id, owner_id, created_at, expires_at, used, requires_confirmation) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        invite.token, invite.code, invite.deviceId, invite.ownerId, invite.createdAt, invite.expiresAt, 0, invite.requiresConfirmation ? 1 : 0,
      );
      this.run("DELETE FROM guest_invites WHERE expires_at < ?", now - GUEST_TTL_MS);
      return clone(invite);
    });
  }

  getGuestInvite(codeOrToken: string): GuestInvite | null {
    if (typeof codeOrToken !== "string" || !codeOrToken) return null;
    const row = this.get(
      "SELECT token, code, device_id, owner_id, created_at, expires_at, used, requires_confirmation FROM guest_invites WHERE code = ? OR token = ? ORDER BY rowid LIMIT 1",
      codeOrToken, codeOrToken,
    );
    if (!row) return null;
    const invite = this.rowToGuestInvite(row);
    if (invite.expiresAt < Date.now() || invite.used) return null;
    return invite;
  }

  markGuestInviteUsed(codeOrToken: string): void {
    if (typeof codeOrToken !== "string") return;
    this.run("UPDATE guest_invites SET used = 1 WHERE code = ? OR token = ?", codeOrToken, codeOrToken);
  }

  // QR tickets
  createQrTicket(): QrTicket { return this.qr.create(); }
  getQrTicket(ticket: string): QrTicket | null { return typeof ticket === "string" ? this.qr.get(ticket) : null; }
  confirmQrTicket(ticket: string, username: string, token: string): QrTicket | null { return typeof ticket === "string" && typeof username === "string" && typeof token === "string" ? this.qr.confirm(ticket, username, token) : null; }

  // audit
  audit(kind: string, actor: string, opts?: { deviceId?: string; detail?: string }): AuditEvent {
    const safeOpts: { deviceId?: string; detail?: string } = isObj(opts)
      ? { ...(typeof opts.deviceId === "string" ? { deviceId: opts.deviceId } : {}), ...(typeof opts.detail === "string" ? { detail: opts.detail } : {}) }
      : {};
    const ev: AuditEvent = { id: randomUUID(), at: Date.now(), kind: typeof kind === "string" ? kind : "", actor: typeof actor === "string" ? actor : "-", ...safeOpts };
    this.withTx(() => {
      const r = this.run(
        "INSERT INTO audit_log (id, at, kind, actor, device_id, detail) VALUES (?, ?, ?, ?, ?, ?)",
        ev.id, ev.at, ev.kind, ev.actor, ev.deviceId ?? null, ev.detail ?? null,
      );
      // Keep only the newest AUDIT_MAX rows: rowids are monotonic, so the
      // aged-out rows are exactly those at or below (inserted rowid - cap),
      // which the PK index deletes without scanning the table.
      const excess = r.lastInsertRowid - AUDIT_MAX;
      if (excess > 0) this.run("DELETE FROM audit_log WHERE rowid <= ?", excess);
    });
    return clone(ev);
  }

  private rowToAudit(row: Row): AuditEvent {
    const ev: AuditEvent = { id: str(row, "id"), at: num(row, "at"), kind: str(row, "kind"), actor: str(row, "actor") };
    const deviceId = row.device_id;
    if (typeof deviceId === "string" && deviceId) ev.deviceId = deviceId;
    const detail = row.detail;
    if (typeof detail === "string" && detail) ev.detail = detail;
    return ev;
  }

  queryAudit(q: AuditQuery): AuditEvent[] {
    const safeQ = sanitizeAuditQuery(q);
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (safeQ.kind) { clauses.push("kind = ?"); args.push(safeQ.kind); }
    if (safeQ.deviceId) { clauses.push("device_id = ?"); args.push(safeQ.deviceId); }
    if (safeQ.before !== undefined) { clauses.push("at < ?"); args.push(safeQ.before); }
    const limit = Math.min(Math.max(safeQ.limit ?? 100, 1), AUDIT_MAX);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.all(
      `SELECT id, at, kind, actor, device_id, detail FROM audit_log ${where} ORDER BY at DESC, rowid DESC LIMIT ?`,
      ...args, limit,
    ).map((r) => this.rowToAudit(r));
  }

  // v13 extras
  listWolHistory(deviceId: string, limit = 100): WolHistoryEntry[] {
    if (typeof deviceId !== "string") return [];
    const lim = Math.min(Math.max(isFinNum(limit) ? limit : 100, 1), 1000);
    return this.all("SELECT id, device_id, at, actor FROM wol_history WHERE device_id = ? ORDER BY at DESC, rowid DESC LIMIT ?", deviceId, lim)
      .map((r) => ({ id: str(r, "id"), deviceId: str(r, "device_id"), at: num(r, "at"), actor: str(r, "actor") }));
  }

  private rowToShare(row: Row): DeviceShareGrant {
    const permissions = parseJsonSafe(str(row, "permissions_json") || "{}", {}) as Partial<SharePermissions>;
    const grant: DeviceShareGrant = {
      shareId: str(row, "share_id"),
      deviceId: str(row, "device_id"),
      ownerId: str(row, "owner_id"),
      targetUser: str(row, "target_user"),
      role: str(row, "role") === "controller" ? "controller" : "viewer",
      permissions: permissions as SharePermissions,
      createdAtMs: num(row, "created_at_ms"),
      expiresAtMs: row.expires_at_ms === null || row.expires_at_ms === undefined ? null : num(row, "expires_at_ms"),
    };
    if (typeof row.note === "string" && row.note) grant.note = row.note;
    return grant;
  }

  putShareGrant(grant: DeviceShareGrant): DeviceShareGrant {
    if (!isObj(grant) || typeof grant.shareId !== "string" || typeof grant.deviceId !== "string" || typeof grant.ownerId !== "string" || typeof grant.targetUser !== "string" || typeof grant.role !== "string" || !isFinNum(grant.createdAtMs) || (grant.expiresAtMs !== undefined && grant.expiresAtMs !== null && !isFinNum(grant.expiresAtMs)) || (grant.note !== undefined && typeof grant.note !== "string")) {
      return clone(grant);
    }
    if (!this.deviceExists(grant.deviceId)) throw new Error("[v13-store] putShareGrant requires an existing device");
    this.run(
      "INSERT INTO share_grants (share_id, device_id, owner_id, target_user, role, permissions_json, created_at_ms, expires_at_ms, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(share_id) DO UPDATE SET device_id=excluded.device_id, owner_id=excluded.owner_id, target_user=excluded.target_user, role=excluded.role, " +
        "permissions_json=excluded.permissions_json, created_at_ms=excluded.created_at_ms, expires_at_ms=excluded.expires_at_ms, note=excluded.note",
      grant.shareId, grant.deviceId, grant.ownerId, grant.targetUser, grant.role,
      JSON.stringify(isObj(grant.permissions) ? grant.permissions : {}), grant.createdAtMs, isFinNum(grant.expiresAtMs) ? grant.expiresAtMs : null, typeof grant.note === "string" ? grant.note : null,
    );
    return clone(grant);
  }

  getShareGrant(shareId: string): DeviceShareGrant | null {
    if (typeof shareId !== "string") return null;
    const row = this.get(
      "SELECT share_id, device_id, owner_id, target_user, role, permissions_json, created_at_ms, expires_at_ms, note FROM share_grants WHERE share_id = ?",
      shareId,
    );
    return row ? this.rowToShare(row) : null;
  }

  listShareGrants(filter: ShareGrantFilter = {}): DeviceShareGrant[] {
    const safeFilter: ShareGrantFilter = isObj(filter)
      ? { ...(typeof filter.deviceId === "string" ? { deviceId: filter.deviceId } : {}), ...(typeof filter.ownerId === "string" ? { ownerId: filter.ownerId } : {}), ...(typeof filter.targetUser === "string" ? { targetUser: filter.targetUser } : {}) }
      : {};
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (safeFilter.deviceId) { clauses.push("device_id = ?"); args.push(safeFilter.deviceId); }
    if (safeFilter.ownerId) { clauses.push("owner_id = ?"); args.push(safeFilter.ownerId); }
    if (safeFilter.targetUser) { clauses.push("target_user = ?"); args.push(safeFilter.targetUser); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.all(
      `SELECT share_id, device_id, owner_id, target_user, role, permissions_json, created_at_ms, expires_at_ms, note FROM share_grants ${where} ORDER BY rowid`,
      ...args,
    ).map((r) => this.rowToShare(r));
  }

  deleteShareGrant(shareId: string): boolean {
    if (typeof shareId !== "string") return false;
    return this.run("DELETE FROM share_grants WHERE share_id = ?", shareId).changes > 0;
  }

  putThumbnail(deviceId: string, thumb: DeviceThumbnailRecord): DeviceThumbnailRecord {
    if (typeof deviceId !== "string" || !isObj(thumb) || typeof thumb.dataUrl !== "string" || !isFinNum(thumb.width) || !isFinNum(thumb.height) || typeof thumb.sha256 !== "string" || !isFinNum(thumb.updatedAt)) {
      throw new Error("[v13-store] thumbnail requires string deviceId/dataUrl/sha256 and finite numeric width/height/updatedAt");
    }
    assertThumbnailSize(thumb);
    if (!this.deviceExists(deviceId)) throw new Error("[v13-store] putThumbnail requires an existing device");
    this.run(
      "INSERT INTO thumbnails (device_id, data_url, width, height, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(device_id) DO UPDATE SET data_url=excluded.data_url, width=excluded.width, height=excluded.height, sha256=excluded.sha256, updated_at=excluded.updated_at",
      deviceId, thumb.dataUrl, thumb.width, thumb.height, thumb.sha256, thumb.updatedAt,
    );
    return clone(thumb);
  }

  getThumbnail(deviceId: string): DeviceThumbnailRecord | null {
    if (typeof deviceId !== "string") return null;
    const row = this.get("SELECT data_url, width, height, sha256, updated_at FROM thumbnails WHERE device_id = ?", deviceId);
    if (!row) return null;
    return { dataUrl: str(row, "data_url"), width: num(row, "width"), height: num(row, "height"), sha256: str(row, "sha256"), updatedAt: num(row, "updated_at") };
  }

  deleteThumbnail(deviceId: string): boolean {
    if (typeof deviceId !== "string") return false;
    return this.run("DELETE FROM thumbnails WHERE device_id = ?", deviceId).changes > 0;
  }

  listThumbnails(): Array<{ deviceId: string; thumbnail: DeviceThumbnailRecord }> {
    return this.all("SELECT device_id, data_url, width, height, sha256, updated_at FROM thumbnails ORDER BY updated_at DESC")
      .map((r) => ({
        deviceId: str(r, "device_id"),
        thumbnail: { dataUrl: str(r, "data_url"), width: num(r, "width"), height: num(r, "height"), sha256: str(r, "sha256"), updatedAt: num(r, "updated_at") },
      }));
  }

  getZeroTrustState(): PersistedZeroTrustState | null {
    const totpRows = this.all(
      "SELECT user_id, secret, account, issuer, digits, period, algorithm, window, recovery_hashes, last_used_step, created_at FROM zero_trust_totp ORDER BY created_at ASC, user_id ASC",
    );
    const cidrRow = this.get(
      "SELECT allowlist_json, denylist_json, trusted_proxies_json, default_allow FROM zero_trust_cidr WHERE id = 1",
    );
    if (totpRows.length === 0 && !cidrRow) return null;

    const totp: PersistedTotpRecord[] = totpRows.map((row) => {
      const algoRaw = str(row, "algorithm");
      const algorithm: TotpAlgorithm = algoRaw === "sha256" || algoRaw === "sha512" ? algoRaw : "sha1";
      const parsedRecovery = parseJsonSafe(str(row, "recovery_hashes") || "[]", []);
      const recoveryHashes: PersistedTotpRecoveryEntry[] = [];
      const createdAt = num(row, "created_at");
      if (Array.isArray(parsedRecovery)) {
        for (const h of parsedRecovery) {
          if (typeof h === "string" && h) {
            recoveryHashes.push({ hash: h, used: false, createdAt });
          } else if (isObj(h) && typeof h.hash === "string" && h.hash) {
            recoveryHashes.push({
              hash: h.hash,
              used: h.used === true,
              createdAt: isFinNum(h.createdAt) ? h.createdAt : createdAt,
            });
          }
        }
      }
      return {
        userId: str(row, "user_id"),
        secret: str(row, "secret"),
        account: str(row, "account") || str(row, "user_id"),
        issuer: str(row, "issuer") || "YoYoRemote",
        digits: num(row, "digits") || 6,
        period: num(row, "period") || 30,
        algorithm,
        window: num(row, "window"),
        recoveryHashes,
        lastUsedStep: num(row, "last_used_step"),
        createdAt,
      };
    });

    const strList = (raw: unknown): string[] => (Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
    const cidr: PersistedCidrPolicy = cidrRow
      ? {
          allowlist: strList(parseJsonSafe(str(cidrRow, "allowlist_json") || "[]", [])),
          denylist: strList(parseJsonSafe(str(cidrRow, "denylist_json") || "[]", [])),
          trustedProxies: strList(parseJsonSafe(str(cidrRow, "trusted_proxies_json") || "[]", [])),
          defaultAllow: num(cidrRow, "default_allow") !== 0,
        }
      : { allowlist: [], denylist: [], trustedProxies: [], defaultAllow: true };

    return { totp, cidr };
  }

  saveZeroTrustState(state: PersistedZeroTrustState): void {
    const normalized = normalizeZeroTrustState(state);
    if (!normalized) return;
    this.withTx(() => {
      this.run("DELETE FROM zero_trust_totp");
      for (const rec of normalized.totp) {
        this.run(
          "INSERT INTO zero_trust_totp (user_id, secret, account, issuer, digits, period, algorithm, window, recovery_hashes, last_used_step, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          rec.userId,
          rec.secret,
          rec.account,
          rec.issuer,
          rec.digits,
          rec.period,
          rec.algorithm,
          rec.window ?? 1,
          JSON.stringify(rec.recoveryHashes ?? []),
          rec.lastUsedStep,
          rec.createdAt,
        );
      }
      this.run(
        "INSERT INTO zero_trust_cidr (id, allowlist_json, denylist_json, trusted_proxies_json, default_allow, updated_at) VALUES (1, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET allowlist_json=excluded.allowlist_json, denylist_json=excluded.denylist_json, trusted_proxies_json=excluded.trusted_proxies_json, default_allow=excluded.default_allow, updated_at=excluded.updated_at",
        JSON.stringify(normalized.cidr.allowlist),
        JSON.stringify(normalized.cidr.denylist),
        JSON.stringify(normalized.cidr.trustedProxies),
        normalized.cidr.defaultAllow ? 1 : 0,
        Date.now(),
      );
    });
  }

  getEngineSnapshot(engine: SecurityEngineName): unknown | null {
    if (!isSecurityEngineName(engine)) {
      throw new Error(`[v13-store] unknown security engine: ${String(engine)}`);
    }
    const row = this.get("SELECT payload_json FROM engine_snapshots WHERE engine = ?", engine);
    if (!row) return null;
    const raw = row.payload_json;
    if (typeof raw !== "string") {
      throw new Error(`[v13-store] corrupt engine_snapshots row for ${engine}: payload_json is not a string`);
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch (err) {
      throw new Error(
        `[v13-store] corrupt engine_snapshots JSON for ${engine}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  saveEngineSnapshot(engine: SecurityEngineName, snapshot: unknown): void {
    if (!isSecurityEngineName(engine)) {
      throw new Error(`[v13-store] unknown security engine: ${String(engine)}`);
    }
    const payloadJson = JSON.stringify(snapshot);
    this.withTx(() => {
      this.run(
        "INSERT INTO engine_snapshots (engine, payload_json, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(engine) DO UPDATE SET payload_json=excluded.payload_json, updated_at=excluded.updated_at",
        engine,
        payloadJson,
        Date.now(),
      );
    });
  }
}

// --- factory -------------------------------------------------------------------

export interface ResolvedStoreUrl {
  kind: "sqlite" | "json" | "memory";
  /** Absolute or relative filesystem path, or ":memory:" for sqlite memory. Null for memory kind. */
  path: string | null;
}

/** Resolve a store URL (see `openStore`) to its backend kind and filesystem path. */
export function resolveStoreUrl(url?: string): ResolvedStoreUrl {
  if (typeof url !== "string" || url === "") {
    const envDir = process.env.YOYO_DATA_DIR;
    if (envDir && envDir !== "memory") return { kind: "json", path: join(envDir, "store.json") };
    return { kind: "memory", path: null };
  }
  if (url === "memory://" || url === "memory:") return { kind: "memory", path: null };
  if (url.startsWith("sqlite://")) {
    const path = decodeURIComponent(url.slice("sqlite://".length));
    return { kind: "sqlite", path: path || ":memory:" };
  }
  if (url.startsWith("json://")) {
    const path = decodeURIComponent(url.slice("json://".length));
    if (!path) return { kind: "memory", path: null };
    return { kind: "json", path: path.endsWith(".json") ? path : join(path, "store.json") };
  }
  if (url === ":memory:") return { kind: "sqlite", path: ":memory:" };
  if (/\.(db|sqlite|sqlite3)$/i.test(url)) return { kind: "sqlite", path: url };
  if (url.endsWith(".json")) return { kind: "json", path: url };
  return { kind: "json", path: join(url, "store.json") };
}

/**
 * Open a v13 store.
 *
 *  - `openStore({ url: "sqlite:///abs/path/yoyo.db" })` (or `sqlite://relative.db`)
 *  - `openStore({ url: "sqlite://:memory:" })`
 *  - `openStore({ url: "json:///abs/data-dir" })` (writes `<dir>/store.json`)
 *  - `openStore({ url: "memory://" })`
 *  - `openStore({})` falls back to `YOYO_DATA_DIR` like the legacy store.
 *
 * When `node:sqlite` is unavailable, a `sqlite://` url falls back to the
 * JSON backend at `<path>.json` (documented in DATA-MODEL.md).
 */
export function openStore(opts: OpenStoreOptions | string = {}): V13Store {
  const options: OpenStoreOptions = typeof opts === "string" ? { url: opts } : isObj(opts) ? opts : {};
  const busyTimeoutMs = isFinNum(options.busyTimeoutMs) ? options.busyTimeoutMs : undefined;
  const resolved = resolveStoreUrl(options.url);
  if (resolved.kind === "sqlite" && resolved.path) {
    if (isSqliteAvailable()) {
      return new SqliteStore(resolved.path, busyTimeoutMs);
    }
    const fallbackPath = resolved.path === ":memory:" ? null : resolved.path.endsWith(".json") ? resolved.path : `${resolved.path}.json`;
    return new JsonFileStore(fallbackPath);
  }
  if (resolved.kind === "json" && resolved.path) return new JsonFileStore(resolved.path);
  return new JsonFileStore(null);
}

/**
 * One-shot migration: back up `<dir>/store.json` to
 * `<dir>/store.json.bak-<timestamp>`, open the target store at `url`,
 * and import every legacy row (insert-or-ignore, single transaction
 * for SQLite). Re-running skips rows that already exist.
 */
export function importLegacyJson(
  dir: string,
  opts: { url: string; busyTimeoutMs?: number },
): LegacyImportResult & { store: V13Store } {
  if (!isObj(opts) || typeof opts.url !== "string") throw new Error("[v13-store] importLegacyJson requires options with a url string");
  const sourceFile = resolveLegacySourceFile(dir);
  if (!existsSync(sourceFile)) throw new Error(`[v13-store] legacy store not found: ${sourceFile}`);
  const backupPath = backupLegacySource(sourceFile);
  const store = openStore({ url: opts.url, busyTimeoutMs: opts.busyTimeoutMs });
  const shape = normalizeLegacyShape(JSON.parse(readFileSync(sourceFile, "utf8")) as Record<string, unknown>);
  let counts: { imported: ImportCounts; skipped: ImportCounts };
  if (store instanceof SqliteStore) counts = store.importShape(shape);
  else if (store instanceof JsonFileStore) counts = store.importShape(shape);
  else throw new Error("[v13-store] unsupported backend for legacy import");
  return { sourceFile, backupPath, imported: counts.imported, skipped: counts.skipped, store };
}

export { SCHEMA_VERSION };
