/**
 * JSON file-backed persistent store for accounts, devices, guest invite
 * tokens and session audit logs. State survives restarts so the service
 * behaves like a real deployment.
 *
 * Data dir is controlled by env `YOYO_DATA_DIR`:
 *   - unset  -> in-memory only (tests never pollute the repo)
 *   - "memory" -> in-memory only
 *   - <path> -> persisted at <path>/store.json (atomic tmp+rename writes)
 */
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { normalizeMac } from "./wol.ts";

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

  constructor() {
    const dir = process.env.YOYO_DATA_DIR;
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
    device.pairingCode = String(100000 + Math.floor(Math.random() * 900000));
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
      code = String(100000 + Math.floor(Math.random() * 900000));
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
    if (!this.file) return; // memory-only
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 200);
    this.saveTimer.unref?.();
  }

  saveNow() {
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
}

/** Random 6-digit code (kept exported for tests/tools). */
export function randomCode(): string {
  return String(100000 + Math.floor(Math.random() * 900000));
}
