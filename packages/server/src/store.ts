/**
 * JSON file-backed store for accounts, devices and sessions.
 * Keeps state across restarts so the demo works like a real service.
 */
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";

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
  pairingCode: string;
  online: boolean;
  lastSeen: number;
  token: string;
}

export interface SessionRecord {
  id: string;
  deviceId: string;
  owner: string;
  createdAt: number;
}

interface StoreShape {
  accounts: Account[];
  devices: DeviceRecord[];
}

const DATA_DIR = process.env.YOYO_DATA_DIR ?? join(process.cwd(), ".data");
const STORE_FILE = join(DATA_DIR, "store.json");

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString("hex");
}

export class Store {
  private data: StoreShape = { accounts: [], devices: [] };
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    if (existsSync(STORE_FILE)) {
      try {
        this.data = JSON.parse(readFileSync(STORE_FILE, "utf8"));
      } catch {
        // corrupted store -> start fresh but keep a backup
        try {
          renameSync(STORE_FILE, STORE_FILE + ".corrupt." + Date.now());
        } catch {}
      }
    }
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

  registerDevice(owner: string, name: string, os: string): DeviceRecord {
    let device = this.data.devices.find((d) => d.ownerId === owner && d.name === name);
    if (!device) {
      device = {
        id: randomUUID(),
        ownerId: owner,
        name,
        os,
        pairingCode: "",
        online: false,
        lastSeen: 0,
        token: "",
      };
      this.data.devices.push(device);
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
    }
  }

  // --- persistence ----------------------------------------------------------

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 200);
    this.saveTimer.unref?.();
  }

  saveNow() {
    try {
      mkdirSync(dirname(STORE_FILE), { recursive: true });
      const tmp = STORE_FILE + ".tmp";
      writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      renameSync(tmp, STORE_FILE);
    } catch (err) {
      console.error("[store] save failed:", err);
    }
  }
}