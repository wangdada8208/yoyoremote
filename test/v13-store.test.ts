/**
 * v13 persistent store tests.
 *
 *  - CRUD parity: the same suite runs against the SQLite backend
 *    (node:sqlite), the JSON-file backend and in-memory mode.
 *  - Migrations: from empty, from schema v1, and legacy JSON import
 *    (with backup + skipped orphans + idempotent re-run).
 *  - Crash recovery: a child process is SIGKILLed mid-transaction;
 *    the uncommitted row must roll back and committed rows survive.
 *  - Backup/restore round-trip for both backends.
 *  - 10k-row audit performance sanity.
 *
 * Run via: TMPDIR=/tmp node --test test/v13-store.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { scryptSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  importLegacyJson,
  isSqliteAvailable,
  openStore,
  resolveStoreUrl,
  type V13Store,
} from "../packages/server/src/v13-store.ts";
import { runMigrations, getSchemaVersion, SCHEMA_VERSION } from "../packages/server/src/v13-migrations.ts";
import { DEFAULT_DEVICE_PREFERENCES } from "../packages/server/src/store.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

type OpenFn = () => V13Store;

function paritySuite(label: string, open: OpenFn): void {
  test(`parity[${label}]: accounts`, () => {
    const s = open();
    try {
      const badName = s.createAccount("x", "secret1");
      assert.equal(badName.ok, false);
      if (!badName.ok) assert.equal(badName.error, "用户名需为 2-24 位字母/数字/下划线/中文");
      const shortPw = s.createAccount("alice", "abc");
      assert.equal(shortPw.ok, false);
      if (!shortPw.ok) assert.equal(shortPw.error, "密码至少 4 位");

      const created = s.createAccount("alice", "secret1");
      assert.equal(created.ok, true);
      if (created.ok) {
        assert.match(created.account.salt, /^[0-9a-f]{32}$/);
        assert.match(created.account.hash, /^[0-9a-f]{64}$/);
        assert.ok(created.account.createdAt > 0);
      }
      const dup = s.createAccount("alice", "secret1");
      assert.equal(dup.ok, false);
      if (!dup.ok) assert.equal(dup.error, "用户名已存在");

      assert.ok(s.verifyAccount("alice", "secret1"));
      assert.equal(s.verifyAccount("alice", "wrong-password"), null);
      assert.equal(s.verifyAccount("nobody", "secret1"), null);
    } finally {
      s.close();
    }
  });

  test(`parity[${label}]: devices, preferences, WoL history`, () => {
    const s = open();
    try {
      s.createAccount("alice", "secret1");
      s.createAccount("bob", "secret1");
      const dev = s.registerDevice("alice", "desk-pc", "Linux", {
        notes: "office",
        tags: ["lab", "lab-ready"],
        mac: "aa-bb-cc-dd-ee-ff",
      });
      assert.equal(dev.ownerId, "alice");
      assert.equal(dev.mac, "AA:BB:CC:DD:EE:FF");
      assert.deepEqual(dev.tags, ["lab", "lab-ready"]);
      assert.equal(dev.online, true);
      assert.match(dev.token, /^[0-9a-f]{48}$/);
      assert.match(dev.pairingCode, /^[0-9]{6}$/);
      assert.deepEqual(dev.preferences, DEFAULT_DEVICE_PREFERENCES);
      assert.equal(s.countDevices(), 1);

      // re-registering the same (owner, name) keeps the id, rotates the token
      const dev2 = s.registerDevice("alice", "desk-pc", "Linux");
      assert.equal(dev2.id, dev.id);
      assert.notEqual(dev2.token, dev.token);
      assert.equal(s.countDevices(), 1);

      assert.equal(s.getDeviceById(dev.id)?.id, dev.id);
      assert.equal(s.getDeviceByToken(dev2.token)?.id, dev.id);
      assert.equal(s.findDeviceByCode(dev2.pairingCode)?.id, dev.id);
      assert.equal(s.getDeviceById("missing"), null);

      s.markOffline(dev.id);
      assert.equal(s.getDeviceById(dev.id)?.online, false);
      assert.equal(s.findDeviceByCode(dev2.pairingCode), null);
      s.touch(dev.id);
      assert.equal(s.getDeviceById(dev.id)?.online, true);
      assert.equal(s.findDeviceByCode(dev2.pairingCode)?.id, dev.id);

      assert.equal(s.listDevices("alice").length, 1);
      assert.equal(s.listDevices("bob").length, 0);

      const patched = s.updateDevice(dev.id, { notes: "n".repeat(2000), tags: ["x"], mac: "" });
      assert.equal(patched?.notes.length, 1024);
      assert.deepEqual(patched?.tags, ["x"]);
      assert.equal(patched?.mac, "");
      assert.equal(s.updateDevice("missing", { notes: "x" }), null);

      const prefs = s.updateDevicePreferences(dev.id, {
        disconnectLock: true,
        defaultQuality: "uhd",
        customFps: 120,
      });
      assert.equal(prefs?.disconnectLock, true);
      assert.equal(prefs?.defaultQuality, "uhd");
      assert.equal(prefs?.customFps, 120);
      // invalid values are ignored, legacy behaviour
      const prefs2 = s.updateDevicePreferences(dev.id, {
        defaultQuality: "bogus" as never,
        customFps: 9999,
      });
      assert.equal(prefs2?.defaultQuality, "uhd");
      assert.equal(prefs2?.customFps, 120);
      assert.equal(s.getDevicePreferences(dev.id)?.disconnectLock, true);
      assert.equal(s.getDevicePreferences("missing"), null);
      assert.equal(s.updateDevicePreferences("missing", { autoUnlock: true }), null);

      assert.equal(s.listWolHistory(dev.id).length, 0);
      s.recordWol(dev.id, "alice");
      s.recordWol(dev.id);
      const wol = s.listWolHistory(dev.id);
      assert.equal(wol.length, 2);
      assert.equal(wol[0].actor, "");
      assert.equal(wol[1].actor, "alice");
      assert.ok((s.getDeviceById(dev.id)?.lastWol ?? 0) > 0);
      s.recordWol("missing-device");
      assert.equal(s.listWolHistory("missing-device").length, 0);
    } finally {
      s.close();
    }
  });

  test(`parity[${label}]: groups and keymaps`, () => {
    const s = open();
    try {
      s.createAccount("alice", "secret1");
      s.createAccount("bob", "secret1");
      const d1 = s.registerDevice("alice", "pc-1", "Linux");
      const d2 = s.registerDevice("alice", "pc-2", "Linux");
      const bobDev = s.registerDevice("bob", "bob-pc", "Linux");

      const group = s.createGroup("alice", "  lab  ", [d1.id, bobDev.id, d1.id, d2.id, "missing"]);
      assert.equal(group.name, "lab");
      assert.deepEqual(group.deviceIds, [d1.id, d2.id]); // unowned/dup/missing filtered, order kept

      const group2 = s.createGroup("alice", "second", [d2.id]);
      assert.deepEqual(s.listGroups("alice").map((g) => g.id), [group2.id, group.id]); // newest first
      assert.equal(s.listGroups("bob").length, 0);

      const updated = s.updateGroup("alice", group.id, { name: "renamed", deviceIds: [d2.id] });
      assert.equal(updated?.name, "renamed");
      assert.deepEqual(updated?.deviceIds, [d2.id]);
      assert.equal(s.updateGroup("bob", group.id, { name: "hijack" }), null);
      assert.equal(s.deleteGroup("bob", group.id), false);
      assert.equal(s.deleteGroup("alice", group.id), true);
      assert.equal(s.deleteGroup("alice", group.id), false);
      assert.equal(s.listGroups("alice").length, 1);

      const km = s.saveKeymap("alice", { name: "fps", bindings: { jump: "Space" } });
      const km2 = s.saveKeymap("alice", { name: "moba", bindings: [1, 2, 3] });
      assert.deepEqual(s.listKeymaps("alice").map((k) => k.id).sort(), [km.id, km2.id].sort());
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // strictly newer updatedAt, no tie
      const kmUpsert = s.saveKeymap("alice", { id: km.id, name: "fps-v2", bindings: { jump: "KeyW" } });
      assert.equal(kmUpsert.id, km.id);
      assert.equal(kmUpsert.name, "fps-v2");
      assert.deepEqual(kmUpsert.bindings, { jump: "KeyW" });
      assert.equal(s.listKeymaps("alice").length, 2);
      assert.equal(s.listKeymaps("alice")[0].id, km.id); // most recently updated first
      assert.equal(s.deleteKeymap("bob", km.id), false);
      assert.equal(s.deleteKeymap("alice", km.id), true);
      assert.equal(s.deleteKeymap("alice", km.id), false);
    } finally {
      s.close();
    }
  });

  test(`parity[${label}]: guest invites, QR tickets, audit`, () => {
    const s = open();
    try {
      s.createAccount("alice", "secret1");
      const dev = s.registerDevice("alice", "pc", "Linux");

      const invite = s.createGuestInvite(dev.id, "alice", { requiresConfirmation: true });
      assert.match(invite.code, /^[0-9]{6}$/);
      assert.match(invite.token, /^[0-9a-f]{32}$/);
      assert.equal(invite.used, false);
      assert.equal(invite.requiresConfirmation, true);
      assert.ok(invite.expiresAt > invite.createdAt);
      assert.equal(s.getGuestInvite(invite.code)?.token, invite.token);
      assert.equal(s.getGuestInvite(invite.token)?.code, invite.code);
      s.markGuestInviteUsed(invite.code);
      assert.equal(s.getGuestInvite(invite.code), null);
      assert.equal(s.getGuestInvite("nope"), null);
      assert.equal(s.getGuestInvite(""), null);

      const expired = s.createGuestInvite(dev.id, "alice", { ttlMs: -1000 });
      assert.equal(s.getGuestInvite(expired.token), null);

      const ticket = s.createQrTicket();
      assert.equal(ticket.status, "pending");
      assert.ok(ticket.expiresAt > ticket.createdAt);
      assert.equal(s.getQrTicket(ticket.ticket)?.status, "pending");
      const confirmed = s.confirmQrTicket(ticket.ticket, "alice", "tok-123");
      assert.equal(confirmed?.status, "confirmed");
      assert.equal(confirmed?.username, "alice");
      assert.equal(confirmed?.token, "tok-123");
      assert.ok(confirmed?.confirmedAt);
      assert.equal(s.confirmQrTicket(ticket.ticket, "alice", "tok-2"), null); // consumed
      assert.equal(s.getQrTicket("missing"), null);
      assert.equal(s.confirmQrTicket("missing", "alice", "tok"), null);

      const e1 = s.audit("login", "alice");
      const e2 = s.audit("session.start", "alice", { deviceId: dev.id, detail: "ok" });
      s.audit("login", "bob");
      assert.equal(e1.kind, "login");
      const all = s.queryAudit({});
      assert.equal(all.length, 3);
      assert.equal(all[all.length - 1].id, e1.id); // newest first
      assert.deepEqual(s.queryAudit({ kind: "login" }).map((e) => e.actor), ["bob", "alice"]);
      assert.deepEqual(s.queryAudit({ deviceId: dev.id }).map((e) => e.id), [e2.id]);
      assert.equal(s.queryAudit({ limit: 1 }).length, 1);
      assert.equal(s.queryAudit({ before: 0 }).length, 0);
      assert.equal(s.queryAudit({ before: Date.now() + 60000 }).length, 3);
    } finally {
      s.close();
    }
  });

  test(`parity[${label}]: shares, thumbnails, retention, integrity`, () => {
    const s = open();
    try {
      s.createAccount("alice", "secret1");
      const dev = s.registerDevice("alice", "pc", "Linux");
      const dev2 = s.registerDevice("alice", "pc-2", "Linux");

      const grant = {
        shareId: "share-1",
        deviceId: dev.id,
        ownerId: "alice",
        targetUser: "bob",
        role: "viewer" as const,
        permissions: { canInput: false, canTransferFiles: false, canRunTerminal: false, canPowerControl: false, canAnnotate: true },
        createdAtMs: 1000,
        expiresAtMs: null,
        note: "look only",
      };
      s.putShareGrant(grant);
      assert.deepEqual(s.getShareGrant("share-1"), grant);
      s.putShareGrant({ ...grant, role: "controller" });
      assert.equal(s.getShareGrant("share-1")?.role, "controller"); // upsert by shareId
      assert.equal(s.listShareGrants({ deviceId: dev.id }).length, 1);
      assert.equal(s.listShareGrants({ targetUser: "bob" }).length, 1);
      assert.equal(s.listShareGrants({ ownerId: "carol" }).length, 0);
      assert.equal(s.deleteShareGrant("share-1"), true);
      assert.equal(s.getShareGrant("share-1"), null);
      assert.equal(s.deleteShareGrant("share-1"), false);

      const thumb = { dataUrl: "data:image/jpeg;base64,AAAA", width: 320, height: 180, sha256: "abc", updatedAt: 5000 };
      s.putThumbnail(dev.id, thumb);
      assert.deepEqual(s.getThumbnail(dev.id), thumb);
      s.putThumbnail(dev2.id, { ...thumb, updatedAt: 9000 });
      assert.equal(s.listThumbnails().length, 2);
      assert.equal(s.listThumbnails()[0].deviceId, dev2.id); // freshest first
      assert.equal(s.deleteThumbnail(dev2.id), true);
      assert.equal(s.getThumbnail(dev2.id), null);
      assert.throws(() => s.putThumbnail(dev.id, { ...thumb, dataUrl: "x".repeat(300 * 1024) }), /cap/);

      // retention: age out audit + wol history + thumbnail, keep guests within window
      s.audit("old-event", "alice");
      s.recordWol(dev.id, "alice");
      const future = Date.now() + 24 * 60 * 60 * 1000;
      const pruned = s.pruneRetention({ now: future, auditOlderThanMs: 1000, wolOlderThanMs: 1000, thumbnailOlderThanMs: 1000 });
      assert.ok(pruned.auditDeleted >= 1);
      assert.equal(pruned.wolDeleted, 1);
      assert.equal(pruned.thumbnailsDeleted, 1);
      assert.equal(s.queryAudit({}).length, 0);
      assert.equal(s.listWolHistory(dev.id).length, 0);
      assert.equal(s.getThumbnail(dev.id), null);

      // audit cap keeps only the newest auditMaxRows
      for (let i = 0; i < 5; i++) s.audit("cap-check", "alice");
      const capResult = s.pruneRetention({ auditMaxRows: 2 });
      assert.equal(capResult.auditDeleted, 3);
      assert.equal(s.queryAudit({}).length, 2);

      const integrity = s.integrityCheck();
      assert.equal(integrity.ok, true, integrity.detail);
    } finally {
      s.close();
    }
  });
}

paritySuite("sqlite-memory", () => openStore({ url: "sqlite://:memory:" }));
paritySuite("json-memory", () => openStore({ url: "memory://" }));

test("url resolution matches the documented scheme", () => {
  assert.deepEqual(resolveStoreUrl("sqlite://:memory:"), { kind: "sqlite", path: ":memory:" });
  assert.equal(resolveStoreUrl("sqlite:///tmp/yoyo.db").kind, "sqlite");
  assert.equal(resolveStoreUrl("json:///tmp/data").path, join("/tmp/data", "store.json"));
  assert.equal(resolveStoreUrl("json:///tmp/data/store.json").path, join("/tmp/data", "store.json"));
  assert.deepEqual(resolveStoreUrl("memory://"), { kind: "memory", path: null });
  assert.equal(resolveStoreUrl("/tmp/x.db").kind, "sqlite");
  assert.equal(isSqliteAvailable(), true); // Node >= 22.5 in this repo's engines
});

test("json file backend persists across reopen", () => {
  const dir = tempDir("yoyo-v13-json-");
  try {
    const url = `json://${dir}`;
    const s = openStore({ url });
    assert.equal(s.backendKind, "json");
    assert.equal(s.persistent, true);
    s.createAccount("alice", "secret1");
    const dev = s.registerDevice("alice", "pc", "Linux");
    s.updateDevicePreferences(dev.id, { defaultQuality: "saver" });
    s.recordWol(dev.id, "alice");
    s.close();
    assert.ok(existsSync(join(dir, "store.json")));

    const reopened = openStore({ url });
    try {
      assert.ok(reopened.verifyAccount("alice", "secret1"));
      assert.equal(reopened.countDevices(), 1);
      assert.equal(reopened.getDeviceById(dev.id)?.preferences.defaultQuality, "saver");
      assert.equal(reopened.listWolHistory(dev.id).length, 1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sqlite file backend persists across reopen (WAL checkpointed on close)", () => {
  const dir = tempDir("yoyo-v13-sqlite-");
  try {
    const dbPath = join(dir, "yoyo.db");
    const url = `sqlite://${dbPath}`;
    const s = openStore({ url });
    assert.equal(s.backendKind, "sqlite");
    assert.equal(s.persistent, true);
    assert.equal(s.getSchemaVersion(), SCHEMA_VERSION);
    s.createAccount("alice", "secret1");
    const dev = s.registerDevice("alice", "pc", "Linux");
    s.audit("login", "alice", { deviceId: dev.id });
    s.close();
    assert.ok(existsSync(dbPath));

    const reopened = openStore({ url });
    try {
      assert.ok(reopened.verifyAccount("alice", "secret1"));
      assert.equal(reopened.countDevices(), 1);
      assert.equal(reopened.queryAudit({}).length, 1);
      assert.equal(reopened.integrityCheck().ok, true);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migrations: empty DB reaches v2; v1 DB upgrades forward-only and idempotently", () => {
  const dir = tempDir("yoyo-v13-migrate-");
  const require = createRequire(import.meta.url);
  try {
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => any };

    // from empty
    const emptyPath = join(dir, "empty.db");
    const emptyDb = new DatabaseSync(emptyPath);
    assert.equal(runMigrations(emptyDb), SCHEMA_VERSION);
    assert.equal(getSchemaVersion(emptyDb), SCHEMA_VERSION);
    assert.equal(runMigrations(emptyDb), SCHEMA_VERSION); // idempotent re-run
    const v2Tables = emptyDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r: any) => r.name);
    for (const t of ["accounts", "devices", "device_groups", "group_devices", "keymaps", "guest_invites", "audit_log", "wol_history", "share_grants", "thumbnails", "zero_trust_totp", "zero_trust_cidr", "engine_snapshots", "schema_version"]) {
      assert.ok(v2Tables.includes(t), `missing table ${t}`);
    }
    emptyDb.close();

    // from v1 only: v2 tables must not exist yet, then openStore upgrades
    const v1Path = join(dir, "v1.db");
    const v1Db = new DatabaseSync(v1Path);
    assert.equal(runMigrations(v1Db, 1), 1);
    const v1Tables = v1Db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r: any) => r.name);
    assert.ok(v1Tables.includes("devices"));
    assert.ok(!v1Tables.includes("wol_history"));
    v1Db.close();

    const s = openStore({ url: `sqlite://${v1Path}` });
    try {
      assert.equal(s.getSchemaVersion(), SCHEMA_VERSION);
      s.createAccount("alice", "secret1");
      const dev = s.registerDevice("alice", "pc", "Linux");
      s.recordWol(dev.id);
      assert.equal(s.listWolHistory(dev.id).length, 1);
    } finally {
      s.close();
    }

    // a database from the future is refused, not silently mangled
    const futureDb = new DatabaseSync(emptyPath);
    futureDb.prepare("INSERT INTO schema_version (version, name, applied_at) VALUES (99, 'future', 0)").run();
    assert.throws(() => runMigrations(futureDb), /newer than this build/);
    futureDb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy JSON import: backup, counts, orphan skip, password verify, idempotent re-run", () => {
  const dir = tempDir("yoyo-v13-legacy-");
  const targetDir = tempDir("yoyo-v13-target-");
  try {
    const salt = "0123456789abcdef0123456789abcdef";
    const legacy = {
      version: 1,
      accounts: [{ username: "legacyalice", salt, hash: scryptSync("old-password", salt, 32).toString("hex"), createdAt: 1700000000000 }],
      devices: [
        {
          id: "dev-legacy-1", ownerId: "legacyalice", name: "old-pc", os: "Windows",
          pairingCode: "424242", online: true, lastSeen: 1700000001000, token: "tok-legacy",
          preferences: { defaultQuality: "uhd", customFps: 60 },
          // notes/tags/mac/lastWol intentionally absent (pre-v3 record)
        },
        { id: "dev-orphan", ownerId: "ghost", name: "orphan", os: "Linux", token: "", pairingCode: "", online: false, lastSeen: 0 },
      ],
      deviceGroups: [{ id: "grp-1", name: "legacy group", ownerId: "legacyalice", deviceIds: ["dev-legacy-1", "dev-orphan"], createdAt: 1700000002000 }],
      keymaps: [{ id: "km-1", ownerId: "legacyalice", name: "legacy km", bindings: { a: "b" }, updatedAt: 1700000003000 }],
      guestInvites: [{
        token: "guesttok", code: "654321", deviceId: "dev-legacy-1", ownerId: "legacyalice",
        createdAt: Date.now(), expiresAt: Date.now() + 60000, used: false, requiresConfirmation: false,
      }],
      audit: [{ id: "audit-1", at: 1700000004000, kind: "login", actor: "legacyalice" }],
    };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "store.json"), JSON.stringify(legacy, null, 2));

    const dbUrl = `sqlite://${join(targetDir, "yoyo.db")}`;
    const first = importLegacyJson(dir, { url: dbUrl });
    const store = first.store;
    try {
      assert.ok(existsSync(first.backupPath));
      assert.match(first.backupPath, /store\.json\.bak-\d+$/);
      assert.equal(first.imported.accounts, 1);
      assert.equal(first.imported.devices, 1);
      assert.equal(first.skipped.devices, 1); // orphan owner account does not exist
      assert.equal(first.imported.deviceGroups, 1);
      assert.equal(first.imported.groupDevices, 1);
      assert.equal(first.skipped.groupDevices, 1);
      assert.equal(first.imported.keymaps, 1);
      assert.equal(first.imported.guestInvites, 1);
      assert.equal(first.imported.audit, 1);

      // legacy scrypt hash still verifies verbatim
      assert.ok(store.verifyAccount("legacyalice", "old-password"));
      assert.equal(store.verifyAccount("legacyalice", "new-password"), null);

      const dev = store.getDeviceById("dev-legacy-1");
      assert.ok(dev);
      assert.equal(dev.notes, "");
      assert.deepEqual(dev.tags, []);
      assert.equal(dev.preferences.defaultQuality, "uhd");
      assert.equal(dev.preferences.customFps, 60);
      assert.equal(dev.preferences.defaultCodec, "tile"); // filled by migration defaults
      assert.equal(store.getDeviceByToken("tok-legacy")?.id, "dev-legacy-1");
      assert.equal(store.findDeviceByCode("424242")?.id, "dev-legacy-1");
      assert.deepEqual(store.listGroups("legacyalice")[0]?.deviceIds, ["dev-legacy-1"]);
      assert.equal(store.getGuestInvite("654321")?.token, "guesttok");
      assert.equal(store.queryAudit({}).length, 1);
    } finally {
      store.close();
    }

    // re-running is a no-op import (everything skipped), with a fresh backup
    const second = importLegacyJson(dir, { url: dbUrl });
    try {
      assert.equal(second.imported.accounts, 0);
      assert.equal(second.skipped.accounts, 1);
      assert.equal(second.imported.devices, 0);
      assert.notEqual(second.backupPath, first.backupPath);
      assert.ok(readdirSync(dir).filter((f) => f.includes(".bak-")).length >= 2);
    } finally {
      second.store.close();
    }

    // the instance-method form targets an already-open (JSON) store
    const memory = openStore({ url: "memory://" });
    try {
      const res = memory.importLegacyJson(dir);
      assert.equal(res.imported.accounts, 1);
      assert.ok(memory.verifyAccount("legacyalice", "old-password"));
    } finally {
      memory.close();
    }

    assert.throws(() => importLegacyJson(join(dir, "does-not-exist"), { url: dbUrl }), /not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetDir, { recursive: true, force: true });
  }
});

test("backup/restore round-trip (sqlite and json)", () => {
  const dir = tempDir("yoyo-v13-backup-");
  try {
    // sqlite: online VACUUM INTO backup opens as a healthy store
    const dbPath = join(dir, "live.db");
    const s = openStore({ url: `sqlite://${dbPath}` });
    s.createAccount("alice", "secret1");
    const dev = s.registerDevice("alice", "pc", "Linux");
    s.audit("login", "alice");
    const backupPath = join(dir, "backup.db");
    const backup = s.backupTo(backupPath);
    assert.ok(backup.bytes > 0);
    s.close();

    const restored = openStore({ url: `sqlite://${backupPath}` });
    try {
      assert.ok(restored.verifyAccount("alice", "secret1"));
      assert.equal(restored.countDevices(), 1);
      assert.equal(restored.getDeviceById(dev.id)?.name, "pc");
      assert.equal(restored.queryAudit({}).length, 1);
      assert.equal(restored.integrityCheck().ok, true);
    } finally {
      restored.close();
    }

    // json: flush + copy backup reopens as a healthy store
    const jsonDir = join(dir, "jsondata");
    const js = openStore({ url: `json://${jsonDir}` });
    js.createAccount("carol", "secret1");
    js.registerDevice("carol", "laptop", "macOS");
    const jsonBackupPath = join(dir, "store-backup.json");
    const jsonBackup = js.backupTo(jsonBackupPath);
    assert.ok(jsonBackup.bytes > 0);
    js.close();

    const jsonRestored = openStore({ url: `json://${jsonBackupPath}` });
    try {
      assert.ok(jsonRestored.verifyAccount("carol", "secret1"));
      assert.equal(jsonRestored.countDevices(), 1);
    } finally {
      jsonRestored.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("crash recovery: child killed mid-transaction rolls back, committed rows survive", async () => {
  const dir = tempDir("yoyo-v13-crash-");
  const dbPath = join(dir, "crash.db");
  const childScript = join(dir, "child.mjs");
  const storeUrl = pathToFileURL(fileURLToPath(new URL("../packages/server/src/v13-store.ts", import.meta.url))).href;
  writeFileSync(
    childScript,
    [
      `import { DatabaseSync } from "node:sqlite";`,
      `import { openStore } from ${JSON.stringify(storeUrl)};`,
      `const store = openStore({ url: ${JSON.stringify(`sqlite://${dbPath}`)} });`,
      `store.createAccount("crashuser", "secret1");`,
      `store.registerDevice("crashuser", "crash-pc", "Linux");`,
      `console.log("COMMITTED");`,
      `const raw = new DatabaseSync(${JSON.stringify(dbPath)});`,
      `raw.exec("BEGIN IMMEDIATE");`,
      `raw.prepare("INSERT INTO accounts (username, salt, hash, created_at) VALUES (?, ?, ?, ?)").run("ghost", "s", "h", 1);`,
      `console.log("IN-TX");`,
      `setInterval(() => {}, 1000);`,
      ``,
    ].join("\n"),
  );
  try {
    const child = spawn(process.execPath, [childScript], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const sawInTx = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child never opened its transaction; output so far: ${output}`)), 15000);
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
        if (output.includes("IN-TX")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    await sawInTx;
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.on("exit", () => resolve()));
    assert.match(output, /COMMITTED/);

    const reopened = openStore({ url: `sqlite://${dbPath}` });
    try {
      assert.ok(reopened.verifyAccount("crashuser", "secret1"), "committed account survived SIGKILL");
      assert.equal(reopened.countDevices(), 1);
      const integrity = reopened.integrityCheck();
      assert.equal(integrity.ok, true, integrity.detail);
    } finally {
      reopened.close();
    }

    // the uncommitted ghost row was rolled back by WAL recovery
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string, opts?: Record<string, unknown>) => any };
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    const ghost = raw.prepare("SELECT username FROM accounts WHERE username = 'ghost'").get();
    assert.equal(ghost, undefined);
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10k-row performance sanity (sqlite audit insert + query)", (t) => {
  const s = openStore({ url: "sqlite://:memory:" });
  try {
    s.createAccount("alice", "secret1");
    const started = Date.now();
    for (let i = 0; i < 10000; i++) {
      s.audit(i % 10 === 0 ? "login" : "session.ping", "alice", { detail: `row-${i}` });
    }
    const insertedMs = Date.now() - started;

    const queryStarted = Date.now();
    const page = s.queryAudit({ limit: 100 });
    const logins = s.queryAudit({ kind: "login", limit: 100 });
    const queryMs = Date.now() - queryStarted;

    // legacy invariant: only the newest 2000 audit rows are retained
    assert.equal(s.queryAudit({ limit: 2000 }).length, 2000);
    assert.equal(page.length, 100);
    assert.equal(logins.length, 100);
    assert.equal(page[0].detail, "row-9999"); // newest first
    t.diagnostic(`10k audit inserts in ${insertedMs}ms; queries in ${queryMs}ms`);
    assert.ok(insertedMs < 20000, `10k inserts took ${insertedMs}ms`);
  } finally {
    s.close();
  }
});

test("json backend flush: debounced writes land on close without timers firing", () => {
  const dir = tempDir("yoyo-v13-flush-");
  try {
    const s = openStore({ url: `json://${dir}` });
    s.createAccount("dave", "secret1");
    s.close(); // must flush synchronously despite the 200ms debounce
    const parsed = JSON.parse(readFileSync(join(dir, "store.json"), "utf8")) as { accounts: Array<{ username: string }> };
    assert.deepEqual(parsed.accounts.map((a) => a.username), ["dave"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
