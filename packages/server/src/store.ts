/**
 * Persistent store for accounts, devices, guest invite tokens and
 * session audit logs. State survives restarts so the service behaves
 * like a real deployment.
 *
 * Two backends behind one surface (`StoreLike`):
 *   - Legacy JSON store (this file's `Store` class): persisted at
 *     `<YOYO_DATA_DIR>/store.json` (atomic tmp+rename writes), or
 *     in-memory only when the data dir is unset/`"memory"`.
 *   - v13 store (`v13-store.ts` `V13Store`): SQLite by default
 *     (WAL, migrations), with JSON/memory fallbacks.
 *
 * `createStoreFromEnv(env)` picks the backend (see its doc comment);
 * the legacy `Store` class remains exported unchanged for tests.
 * Pairing/guest codes are drawn with `node:crypto` `randomInt`
 * (V13-11) while keeping the 6-digit format.
 */
import { randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { normalizeMac } from "./wol.ts";
import {
  openStore,
  resolveStoreUrl,
  type BackupResult,
  type DeviceShareGrant,
  type DeviceThumbnailRecord,
  type IntegrityResult,
  type LegacyImportResult,
  type PruneResult,
  type RetentionOptions,
  type ShareGrantFilter,
  type V13Store,
  type WolHistoryEntry,
} from "./v13-store.ts";

export interface Account {
  username: string;
  salt: string;
  hash: string;
  createdAt: number;
}

export interface DeviceRecord {
  id: string;
  ownerId: string; // username
  name: string;
  os: string;
  /** free-form user notes */
  notes: string;
  /** user-defined tags */
  tags: string[];
  /** WoL MAC address (uppercase colon-separated); empty when unknown */
  mac: string;
  /** last WoL attempt timestamp */
  lastWol: number;
  pairingCode: string;
  online: boolean;
  lastSeen: number;
  token: string;
  /** v3: per-device user preferences (migrated on load) */
  preferences: DevicePreferences;
}

/** Per-device user preferences (v3). */
export interface DevicePreferences {
  /** refuse automatic disconnect of this device */
  disconnectLock: boolean;
  /** skip the owner-confirmation prompt when pairing */
  autoUnlock: boolean;
  /** enhanced privacy screen mode */
  privacyEnhanced: boolean;
  /** preferred stream quality preset */
  defaultQuality: "auto" | "saver" | "hd" | "uhd" | "master";
  /** preferred codec id (e.g. "tile" | "jpeg" | "h264") */
  defaultCodec: string;
  /** custom frame rate cap (0 = preset default) */
  customFps: number;
  /** custom bitrate cap in kbps (0 = preset default) */
  customBitrateKbps: number;
}

export const DEFAULT_DEVICE_PREFERENCES: DevicePreferences = {
  disconnectLock: false,
  autoUnlock: false,
  privacyEnhanced: false,
  defaultQuality: "hd",
  defaultCodec: "tile",
  customFps: 0,
  customBitrateKbps: 0,
};

/** Fill missing/invalid preference fields from defaults (safe migration). */
export function migratePreferences(p: Partial<DevicePreferences> | undefined | null): DevicePreferences {
  const d = DEFAULT_DEVICE_PREFERENCES;
  const quality = p?.defaultQuality;
  return {
    disconnectLock: typeof p?.disconnectLock === "boolean" ? p.disconnectLock : d.disconnectLock,
    autoUnlock: typeof p?.autoUnlock === "boolean" ? p.autoUnlock : d.autoUnlock,
    privacyEnhanced: typeof p?.privacyEnhanced === "boolean" ? p.privacyEnhanced : d.privacyEnhanced,
    defaultQuality: quality === "auto" || quality === "saver" || quality === "hd" || quality === "uhd" || quality === "master" ? quality : d.defaultQuality,
    defaultCodec: typeof p?.defaultCodec === "string" && p.defaultCodec.trim() ? p.defaultCodec.trim().slice(0, 32) : d.defaultCodec,
    customFps: typeof p?.customFps === "number" && Number.isFinite(p.customFps) && p.customFps >= 0 ? Math.floor(p.customFps) : d.customFps,
    customBitrateKbps:
      typeof p?.customBitrateKbps === "number" && Number.isFinite(p.customBitrateKbps) && p.customBitrateKbps >= 0 ? Math.floor(p.customBitrateKbps) : d.customBitrateKbps,
  };
}

/** Named device group owned by one account (v3, UU-aligned). */
export interface DeviceGroup {
  id: string;
  name: string;
  ownerId: string; // username
  deviceIds: string[];
  createdAt: number;
}

/** Cloud-synced keymapping profile (v3). */
export interface KeymapProfile {
  id: string;
  ownerId: string; // username
  name: string;
  /** arbitrary binding structure owned by the client */
  bindings: unknown;
  updatedAt: number;
}

export interface GuestInvite {
  token: string;
  code: string; // 6-digit guest assistance code
  deviceId: string;
  ownerId: string;
  createdAt: number;
  expiresAt: number;
  used: boolean;
  /** owner-confirmation flow requested */
  requiresConfirmation: boolean;
}

export interface AuditEvent {
  id: string;
  at: number;
  kind: string; // "login" | "session.start" | "session.end" | "guest.create" | ...
  actor: string; // username or "-"
  deviceId?: string;
  detail?: string;
}

export interface AuditQuery {
  limit?: number;
  before?: number;
  kind?: string;
  deviceId?: string;
}

/** QR login ticket (in-memory only in every backend). Mirrors `v13-store.ts`. */
export interface QrTicket {
  ticket: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "confirmed" | "expired";
  username?: string;
  token?: string;
  confirmedAt?: number;
}

/**
 * The store surface every existing caller (index.ts/hub.ts) uses: the
 * legacy `Store` API plus the v13 lifecycle (`ping`/`flush`/`close`)
 * and `firstAccountUsername` (for `Auth.isAdmin`). `createStoreFromEnv`
 * returns this backed by either the legacy JSON store or a `V13Store`.
 * v13-only extras are optional: present only on V13-backed stores.
 */
export interface StoreLike {
  readonly backendKind: "sqlite" | "json" | "memory";
  /** True when the store persists to disk (false for memory-only mode). */
  readonly persistent: boolean;

  // accounts
  createAccount(username: string, password: string): { ok: true; account: Account } | { ok: false; error: string };
  verifyAccount(username: string, password: string): Account | null;
  /** Username of the first registered account, or null when none/unknown. */
  firstAccountUsername(): string | null;

  // devices
  registerDevice(owner: string, name: string, os: string, extra?: { notes?: string; tags?: string[]; mac?: string }): DeviceRecord;
  getDeviceByToken(token: string): DeviceRecord | null;
  getDeviceById(id: string): DeviceRecord | null;
  findDeviceByCode(code: string): DeviceRecord | null;
  listDevices(owner: string): DeviceRecord[];
  markOffline(id: string): void;
  touch(id: string): void;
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

  // durability / lifecycle
  saveNow(): void;
  /** Flush pending writes synchronously. */
  flush(): void;
  /** Flush and release backend resources. Safe to call more than once. */
  close(): void;
  /** Cheap health check: true when the store is usable, false when broken. */
  ping(): boolean;

  // v13 extras — present only when backed by a `V13Store`.
  listWolHistory?(deviceId: string, limit?: number): WolHistoryEntry[];
  putShareGrant?(grant: DeviceShareGrant): DeviceShareGrant;
  getShareGrant?(shareId: string): DeviceShareGrant | null;
  listShareGrants?(filter?: ShareGrantFilter): DeviceShareGrant[];
  deleteShareGrant?(shareId: string): boolean;
  putThumbnail?(deviceId: string, thumb: DeviceThumbnailRecord): DeviceThumbnailRecord;
  getThumbnail?(deviceId: string): DeviceThumbnailRecord | null;
  deleteThumbnail?(deviceId: string): boolean;
  listThumbnails?(): Array<{ deviceId: string; thumbnail: DeviceThumbnailRecord }>;
  integrityCheck?(): IntegrityResult;
  backupTo?(path: string): BackupResult;
  pruneRetention?(opts?: RetentionOptions): PruneResult;
  getSchemaVersion?(): number;
  importLegacyJson?(dir: string): LegacyImportResult;
}

interface StoreShape {
  version: number;
  accounts: Account[];
  devices: DeviceRecord[];
  guestInvites: GuestInvite[];
  audit: AuditEvent[];
  deviceGroups: DeviceGroup[];
  keymaps: KeymapProfile[];
}

const GUEST_TTL_MS = 30 * 60 * 1000;
const AUDIT_MAX = 2000;
/** QR-login ticket TTL: 5 minutes. */
export const QR_TICKET_TTL_MS = 5 * 60 * 1000;
const KEYMAP_MAX_PER_OWNER = 100;

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString("hex");
}

export class Store {
  private data: StoreShape = { version: 1, accounts: [], devices: [], guestInvites: [], audit: [], deviceGroups: [], keymaps: [] };
  /** QR login tickets live in memory only (short TTL, never persisted). */
  private qrTickets = new Map<string, QrTicket>();
  private saveTimer: NodeJS.Timeout | null = null;
  private file: string | null = null;
  private closed = false;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const dir = env.YOYO_DATA_DIR;
    if (dir && dir !== "memory") {
      this.file = join(dir, "store.json");
      if (existsSync(this.file)) {
        try {
          const parsed = JSON.parse(readFileSync(this.file, "utf8"));
          this.data = {
            version: 1,
            accounts: parsed.accounts ?? [],
            devices: parsed.devices ?? [],
            guestInvites: parsed.guestInvites ?? [],
            audit: parsed.audit ?? [],
            deviceGroups: parsed.deviceGroups ?? [],
            keymaps: parsed.keymaps ?? [],
          };
          // migrate legacy device records
          for (const d of this.data.devices) {
            d.notes ??= "";
            d.tags ??= [];
            d.mac ??= "";
            d.lastWol ??= 0;
            d.preferences = migratePreferences(d.preferences);
          }
        } catch {
          // corrupted store -> start fresh but keep a backup
          try {
            renameSync(this.file, this.file + ".corrupt." + Date.now());
          } catch {}
        }
      }
    }
  }

  /** True when the store persists to disk (false for memory-only mode). */
  get persistent(): boolean {
    return this.file !== null;
  }

  /** Backend kind in `V13Store` terms: `"json"` on disk, `"memory"` otherwise. */
  get backendKind(): "json" | "memory" {
    return this.file ? "json" : "memory";
  }

  // --- accounts -----------------------------------------------------------

  createAccount(username: string, password: string): { ok: true; account: Account } | { ok: false; error: string } {
    if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{2,24}$/.test(username)) {
      return { ok: false, error: "用户名需为 2-24 位字母/数字/下划线/中文" };
    }
    if (password.length < 4) return { ok: false, error: "密码至少 4 位" };
    if (this.data.accounts.some((a) => a.username === username)) {
      return { ok: false, error: "用户名已存在" };
    }
    const salt = randomBytes(16).toString("hex");
    const account: Account = { username, salt, hash: hashPassword(password, salt), createdAt: Date.now() };
    this.data.accounts.push(account);
    this.scheduleSave();
    return { ok: true, account };
  }

  verifyAccount(username: string, password: string): Account | null {
    const acc = this.data.accounts.find((a) => a.username === username);
    if (!acc) return null;
    const candidate = Buffer.from(hashPassword(password, acc.salt), "hex");
    const stored = Buffer.from(acc.hash, "hex");
    if (candidate.length !== stored.length) return null;
    return timingSafeEqual(candidate, stored) ? acc : null;
  }

  /** Username of the first registered account (insertion order), or null. */
  firstAccountUsername(): string | null {
    return this.data.accounts[0]?.username ?? null;
  }

  // --- devices ------------------------------------------------------------

  registerDevice(owner: string, name: string, os: string, extra?: { notes?: string; tags?: string[]; mac?: string }): DeviceRecord {
    let device = this.data.devices.find((d) => d.ownerId === owner && d.name === name);
    if (!device) {
      device = {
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
      this.data.devices.push(device);
    }
    if (extra) {
      if (typeof extra.notes === "string") device.notes = extra.notes;
      if (Array.isArray(extra.tags)) device.tags = extra.tags.filter((t) => typeof t === "string").slice(0, 32);
      if (typeof extra.mac === "string" && extra.mac.trim()) {
        const mac = normalizeMac(extra.mac);
        if (mac) device.mac = mac;
      }
    }
    device.token = randomBytes(24).toString("hex");
    device.pairingCode = String(randomInt(100000, 1000000));
    device.online = true;
    device.lastSeen = Date.now();
    this.scheduleSave();
    return device;
  }

  getDeviceByToken(token: string): DeviceRecord | null {
    return this.data.devices.find((d) => d.token === token) ?? null;
  }

  getDeviceById(id: string): DeviceRecord | null {
    return this.data.devices.find((d) => d.id === id) ?? null;
  }

  findDeviceByCode(code: string): DeviceRecord | null {
    return this.data.devices.find((d) => d.pairingCode === code && d.online) ?? null;
  }

  listDevices(owner: string): DeviceRecord[] {
    return this.data.devices.filter((d) => d.ownerId === owner);
  }

  markOffline(id: string) {
    const d = this.getDeviceById(id);
    if (d) {
      d.online = false;
      this.scheduleSave();
    }
  }

  touch(id: string) {
    const d = this.getDeviceById(id);
    if (d) {
      d.online = true;
      d.lastSeen = Date.now();
      this.scheduleSave();
    }
  }

  recordWol(id: string) {
    const d = this.getDeviceById(id);
    if (d) {
      d.lastWol = Date.now();
      this.scheduleSave();
    }
  }

  updateDevice(id: string, patch: { notes?: string; tags?: string[]; mac?: string }): DeviceRecord | null {
    const d = this.getDeviceById(id);
    if (!d) return null;
    if (typeof patch.notes === "string") d.notes = patch.notes.slice(0, 1024);
    if (Array.isArray(patch.tags)) d.tags = patch.tags.filter((t) => typeof t === "string").slice(0, 32);
    if (typeof patch.mac === "string") {
      d.mac = patch.mac.trim() ? normalizeMac(patch.mac) : "";
    }
    this.scheduleSave();
    return d;
  }

  countDevices(): number {
    return this.data.devices.length;
  }

  // --- device preferences (v3) ----------------------------------------------

  /** Read a device's preferences (owner check is the caller's job). */
  getDevicePreferences(id: string): DevicePreferences | null {
    const d = this.getDeviceById(id);
    return d ? d.preferences : null;
  }

  /** Merge-patch device preferences; invalid/unknown fields are ignored. */
  updateDevicePreferences(id: string, patch: Partial<DevicePreferences>): DevicePreferences | null {
    const d = this.getDeviceById(id);
    if (!d) return null;
    const p = d.preferences;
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
    this.scheduleSave();
    return d.preferences;
  }

  // --- device groups (v3) ---------------------------------------------------

  /** List all groups owned by `owner` (newest first). */
  listGroups(owner: string): DeviceGroup[] {
    return this.data.deviceGroups.filter((g) => g.ownerId === owner).slice().reverse();
  }

  /** Create a group; deviceIds are filtered to devices owned by `owner`. */
  createGroup(owner: string, name: string, deviceIds: string[]): DeviceGroup {
    const group: DeviceGroup = {
      id: randomUUID(),
      name: typeof name === "string" && name.trim() ? name.trim().slice(0, 64) : "未命名分组",
      ownerId: owner,
      deviceIds: this.ownedDeviceIds(owner, deviceIds),
      createdAt: Date.now(),
    };
    this.data.deviceGroups.push(group);
    this.scheduleSave();
    return group;
  }

  /** Patch name and/or deviceIds of a group owned by `owner`. Null when not found. */
  updateGroup(owner: string, id: string, patch: { name?: string; deviceIds?: string[] }): DeviceGroup | null {
    const g = this.data.deviceGroups.find((x) => x.id === id && x.ownerId === owner);
    if (!g) return null;
    if (typeof patch.name === "string" && patch.name.trim()) g.name = patch.name.trim().slice(0, 64);
    if (Array.isArray(patch.deviceIds)) g.deviceIds = this.ownedDeviceIds(owner, patch.deviceIds);
    this.scheduleSave();
    return g;
  }

  /** Delete a group owned by `owner`. True when one was removed. */
  deleteGroup(owner: string, id: string): boolean {
    const idx = this.data.deviceGroups.findIndex((x) => x.id === id && x.ownerId === owner);
    if (idx < 0) return false;
    this.data.deviceGroups.splice(idx, 1);
    this.scheduleSave();
    return true;
  }

  private ownedDeviceIds(owner: string, deviceIds: unknown): string[] {
    if (!Array.isArray(deviceIds)) return [];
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

  // --- cloud keymaps (v3) ----------------------------------------------------

  /** List keymapping profiles owned by `owner` (most recently updated first). */
  listKeymaps(owner: string): KeymapProfile[] {
    return this.data.keymaps.filter((k) => k.ownerId === owner).slice().sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Insert or update a keymapping profile (upsert by id when present and owned). */
  saveKeymap(owner: string, profile: { id?: string; name: string; bindings?: unknown }): KeymapProfile {
    const name = typeof profile.name === "string" && profile.name.trim() ? profile.name.trim().slice(0, 64) : "未命名映射";
    const bindings = profile.bindings ?? {};
    const existing = typeof profile.id === "string" ? this.data.keymaps.find((k) => k.id === profile.id && k.ownerId === owner) : undefined;
    if (existing) {
      existing.name = name;
      existing.bindings = bindings;
      existing.updatedAt = Date.now();
      this.scheduleSave();
      return existing;
    }
    const created: KeymapProfile = { id: randomUUID(), ownerId: owner, name, bindings, updatedAt: Date.now() };
    this.data.keymaps.push(created);
    // cap profiles per owner (keep the most recently updated)
    const mine = this.data.keymaps.filter((k) => k.ownerId === owner);
    if (mine.length > KEYMAP_MAX_PER_OWNER) {
      const keep = new Set(mine.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, KEYMAP_MAX_PER_OWNER).map((k) => k.id));
      this.data.keymaps = this.data.keymaps.filter((k) => k.ownerId !== owner || keep.has(k.id));
    }
    this.scheduleSave();
    return created;
  }

  /** Delete a keymapping profile owned by `owner`. True when one was removed. */
  deleteKeymap(owner: string, id: string): boolean {
    const idx = this.data.keymaps.findIndex((k) => k.id === id && k.ownerId === owner);
    if (idx < 0) return false;
    this.data.keymaps.splice(idx, 1);
    this.scheduleSave();
    return true;
  }

  // --- guest invites ------------------------------------------------------

  createGuestInvite(deviceId: string, ownerId: string, opts?: { requiresConfirmation?: boolean; ttlMs?: number }): GuestInvite {
    let code = "";
    do {
      code = String(randomInt(100000, 1000000));
    } while (this.data.guestInvites.some((g) => g.code === code && g.expiresAt > Date.now()));
    const ttl = opts?.ttlMs ?? GUEST_TTL_MS;
    const invite: GuestInvite = {
      token: randomBytes(16).toString("hex"),
      code,
      deviceId,
      ownerId,
      createdAt: Date.now(),
      expiresAt: Date.now() + ttl,
      used: false,
      requiresConfirmation: opts?.requiresConfirmation ?? false,
    };
    this.data.guestInvites.push(invite);
    // prune dead invites
    this.data.guestInvites = this.data.guestInvites.filter((g) => g.expiresAt > Date.now() - GUEST_TTL_MS);
    this.scheduleSave();
    return invite;
  }

  getGuestInvite(codeOrToken: string): GuestInvite | null {
    if (!codeOrToken) return null;
    const inv = this.data.guestInvites.find((g) => g.code === codeOrToken || g.token === codeOrToken);
    if (!inv) return null;
    if (inv.expiresAt < Date.now() || inv.used) return null;
    return inv;
  }

  markGuestInviteUsed(codeOrToken: string) {
    const inv = this.data.guestInvites.find((g) => g.code === codeOrToken || g.token === codeOrToken);
    if (inv) {
      inv.used = true;
      this.scheduleSave();
    }
  }

  // --- QR login tickets (v3, in-memory only) --------------------------------

  /** Mint a fresh pending QR-login ticket with a 5-minute TTL. */
  createQrTicket(): QrTicket {
    const now = Date.now();
    this.sweepQrTickets(now);
    const ticket: QrTicket = {
      ticket: randomBytes(16).toString("hex"),
      createdAt: now,
      expiresAt: now + QR_TICKET_TTL_MS,
      status: "pending",
    };
    this.qrTickets.set(ticket.ticket, ticket);
    return ticket;
  }

  /** Look up a ticket; lazily marks it expired. Null for unknown tickets. */
  getQrTicket(ticket: string): QrTicket | null {
    if (!ticket) return null;
    const t = this.qrTickets.get(ticket);
    if (!t) return null;
    if (t.status === "pending" && t.expiresAt < Date.now()) t.status = "expired";
    return t;
  }

  /**
   * Confirm a pending ticket on behalf of `username` with a freshly minted
   * login token. Null when the ticket is unknown, already consumed, or expired.
   */
  confirmQrTicket(ticket: string, username: string, token: string): QrTicket | null {
    const t = this.getQrTicket(ticket);
    if (!t || t.status !== "pending" || !username || !token) return null;
    t.status = "confirmed";
    t.username = username;
    t.token = token;
    t.confirmedAt = Date.now();
    return t;
  }

  private sweepQrTickets(now: number) {
    for (const [k, t] of this.qrTickets) {
      if (t.expiresAt < now - QR_TICKET_TTL_MS) this.qrTickets.delete(k);
    }
  }

  // --- audit logs ---------------------------------------------------------

  audit(kind: string, actor: string, opts?: { deviceId?: string; detail?: string }): AuditEvent {
    const ev: AuditEvent = { id: randomUUID(), at: Date.now(), kind, actor, ...opts };
    this.data.audit.push(ev);
    if (this.data.audit.length > AUDIT_MAX) this.data.audit.splice(0, this.data.audit.length - AUDIT_MAX);
    this.scheduleSave();
    return ev;
  }

  queryAudit(q: AuditQuery): AuditEvent[] {
    let rows = this.data.audit;
    if (q.kind) rows = rows.filter((e) => e.kind === q.kind);
    if (q.deviceId) rows = rows.filter((e) => e.deviceId === q.deviceId);
    if (q.before !== undefined) rows = rows.filter((e) => e.at < q.before!);
    const limit = Math.min(Math.max(q.limit ?? 100, 1), AUDIT_MAX);
    return rows.slice(-limit).reverse(); // newest first
  }

  // --- persistence ----------------------------------------------------------

  private scheduleSave() {
    if (!this.file || this.closed) return; // memory-only or closed
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 200);
    this.saveTimer.unref?.();
  }

  /** Write the JSON file now (no-op when memory-only). */
  private writeNow() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      renameSync(tmp, this.file);
    } catch (err) {
      console.error("[store] save failed:", err);
    }
  }

  saveNow() {
    if (this.closed) return;
    this.writeNow();
  }

  /** Flush pending writes synchronously (no-op after close). */
  flush() {
    if (this.closed) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.writeNow();
  }

  /** Flush and stop accepting scheduled saves. Idempotent. */
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.writeNow();
  }

  /** Cheap health check: always true for the in-process JSON store. */
  ping(): boolean {
    void this.countDevices();
    return true;
  }
}

/** Random 6-digit code (kept exported for tests/tools). CSPRNG (V13-11). */
export function randomCode(): string {
  return String(randomInt(100000, 1000000));
}

// --- env-driven factory (v13 wiring) -----------------------------------------
//
// `createStoreFromEnv(env)` selects the backend from the environment:
//   - `YOYO_STORE_URL` set (e.g. `sqlite://...`, `json://...`, `memory://`),
//     or `YOYO_STORE=sqlite`  ->  a `V13Store` (see `v13-store.ts`).
//     With `YOYO_STORE=sqlite` and no URL, the database lives at
//     `<YOYO_DATA_DIR>/yoyoremote.db` (`sqlite://:memory:` when the data
//     dir is unset/`"memory"`). When `node:sqlite` is unavailable the
//     v13 factory falls back to JSON at `<path>.json` (see `backendKind`).
//   - otherwise               ->  the legacy JSON `Store` above, unchanged.
//
// On the V13 path, when `<YOYO_DATA_DIR>/store.json` exists and the
// target backend is new/empty, the legacy file is auto-imported once
// via `importLegacyJson` (the source is backed up to
// `store.json.bak-<timestamp>` first; re-imports are insert-or-ignore).
// Both paths return the same `StoreLike` surface (legacy API +
// `ping()`/`flush()`/`close()`), so index.ts/hub.ts callers are
// unaffected by the backend choice.

/** First account username in a legacy store.json file, or null. */
function readFirstLegacyUsername(file: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { accounts?: Array<{ username?: unknown }> };
    const username = parsed.accounts?.[0]?.username;
    return typeof username === "string" && username ? username : null;
  } catch {
    return null;
  }
}

/** Adapt a `V13Store` to `StoreLike`, adding `ping`/`firstAccountUsername`. */
function wrapV13Store(base: V13Store, seedFirstUsername: string | null = null): StoreLike {
  let firstUsername: string | null = seedFirstUsername;
  const noteAccount = (username: string) => {
    if (firstUsername === null && username) firstUsername = username;
  };
  return {
    backendKind: base.backendKind,
    get persistent() {
      return base.persistent;
    },
    createAccount: (username, password) => {
      const res = base.createAccount(username, password);
      if (res.ok) noteAccount(res.account.username);
      return res;
    },
    verifyAccount: (username, password) => base.verifyAccount(username, password),
    firstAccountUsername: () => {
      if (firstUsername !== null) return firstUsername;
      // `V13Store` has no account-enumeration API; fall back to the
      // oldest `account.register` audit actor (written by index.ts).
      try {
        const regs = base.queryAudit({ kind: "account.register", limit: 2000 });
        const oldest = regs[regs.length - 1];
        if (oldest && oldest.actor && oldest.actor !== "-") {
          firstUsername = oldest.actor;
          return firstUsername;
        }
      } catch {
        /* audit unavailable -> unknown */
      }
      return null;
    },
    registerDevice: (owner, name, os, extra) => base.registerDevice(owner, name, os, extra),
    getDeviceByToken: (token) => base.getDeviceByToken(token),
    getDeviceById: (id) => base.getDeviceById(id),
    findDeviceByCode: (code) => base.findDeviceByCode(code),
    listDevices: (owner) => base.listDevices(owner),
    markOffline: (id) => base.markOffline(id),
    touch: (id) => base.touch(id),
    recordWol: (id, actor) => base.recordWol(id, actor),
    updateDevice: (id, patch) => base.updateDevice(id, patch),
    countDevices: () => base.countDevices(),
    getDevicePreferences: (id) => base.getDevicePreferences(id),
    updateDevicePreferences: (id, patch) => base.updateDevicePreferences(id, patch),
    listGroups: (owner) => base.listGroups(owner),
    createGroup: (owner, name, deviceIds) => base.createGroup(owner, name, deviceIds),
    updateGroup: (owner, id, patch) => base.updateGroup(owner, id, patch),
    deleteGroup: (owner, id) => base.deleteGroup(owner, id),
    listKeymaps: (owner) => base.listKeymaps(owner),
    saveKeymap: (owner, profile) => base.saveKeymap(owner, profile),
    deleteKeymap: (owner, id) => base.deleteKeymap(owner, id),
    createGuestInvite: (deviceId, ownerId, opts) => base.createGuestInvite(deviceId, ownerId, opts),
    getGuestInvite: (codeOrToken) => base.getGuestInvite(codeOrToken),
    markGuestInviteUsed: (codeOrToken) => base.markGuestInviteUsed(codeOrToken),
    createQrTicket: () => base.createQrTicket(),
    getQrTicket: (ticket) => base.getQrTicket(ticket),
    confirmQrTicket: (ticket, username, token) => base.confirmQrTicket(ticket, username, token),
    audit: (kind, actor, opts) => base.audit(kind, actor, opts),
    queryAudit: (q) => base.queryAudit(q),
    saveNow: () => base.saveNow(),
    flush: () => base.flush(),
    close: () => base.close(),
    ping: () => {
      try {
        return base.integrityCheck().ok;
      } catch {
        return false;
      }
    },
    listWolHistory: (deviceId, limit) => base.listWolHistory(deviceId, limit),
    putShareGrant: (grant) => base.putShareGrant(grant),
    getShareGrant: (shareId) => base.getShareGrant(shareId),
    listShareGrants: (filter) => base.listShareGrants(filter),
    deleteShareGrant: (shareId) => base.deleteShareGrant(shareId),
    putThumbnail: (deviceId, thumb) => base.putThumbnail(deviceId, thumb),
    getThumbnail: (deviceId) => base.getThumbnail(deviceId),
    deleteThumbnail: (deviceId) => base.deleteThumbnail(deviceId),
    listThumbnails: () => base.listThumbnails(),
    integrityCheck: () => base.integrityCheck(),
    backupTo: (path) => base.backupTo(path),
    pruneRetention: (opts) => base.pruneRetention(opts),
    getSchemaVersion: () => base.getSchemaVersion(),
    importLegacyJson: (dir) => {
      if (firstUsername === null) {
        const file = dir.endsWith(".json") ? dir : join(dir, "store.json");
        noteAccount(readFirstLegacyUsername(file) ?? "");
      }
      return base.importLegacyJson(dir);
    },
  };
}

/**
 * Open the store selected by `env` (see the factory comment above).
 * Returns the legacy surface (`StoreLike`) on either backend so
 * existing index.ts/hub.ts callers keep working unchanged.
 */
export function createStoreFromEnv(env: NodeJS.ProcessEnv = process.env): StoreLike {
  const storeUrl = (env.YOYO_STORE_URL ?? "").trim();
  const storeMode = (env.YOYO_STORE ?? "").trim().toLowerCase();
  if (!storeUrl && storeMode !== "sqlite") {
    return new Store(env);
  }
  const dataDirRaw = (env.YOYO_DATA_DIR ?? "").trim();
  const dataDir = dataDirRaw && dataDirRaw !== "memory" ? dataDirRaw : null;
  const url = storeUrl || (dataDir ? `sqlite://${join(dataDir, "yoyoremote.db")}` : "sqlite://:memory:");
  const base = openStore({ url });
  let seed: string | null = null;
  if (dataDir) {
    const legacyFile = join(dataDir, "store.json");
    if (existsSync(legacyFile)) {
      seed = readFirstLegacyUsername(legacyFile);
      const resolvedPath = resolveStoreUrl(url).path;
      const targetExisted = resolvedPath ? existsSync(resolvedPath) : false;
      const targetEmpty = base.countDevices() === 0 && base.queryAudit({ limit: 1 }).length === 0;
      if (!targetExisted || targetEmpty) {
        try {
          base.importLegacyJson(dataDir);
        } catch (err) {
          console.error("[store] legacy import failed:", err instanceof Error ? err.message : String(err));
        }
      }
    }
  }
  return wrapV13Store(base, seed);
}
