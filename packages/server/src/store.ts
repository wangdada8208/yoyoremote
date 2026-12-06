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
}

const GUEST_TTL_MS = 30 * 60 * 1000;
const AUDIT_MAX = 2000;

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString("hex");
}

export class Store {
  private data: StoreShape = { version: 1, accounts: [], devices: [], guestInvites: [], audit: [] };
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
          };
          // migrate legacy device records
          for (const d of this.data.devices) {
            d.notes ??= "";
            d.tags ??= [];
            d.mac ??= "";
            d.lastWol ??= 0;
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
