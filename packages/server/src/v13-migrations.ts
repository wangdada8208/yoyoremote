/**
 * Versioned, forward-only SQLite migrations for the v13 store.
 *
 * Policy: migrations run in ascending version order, each in its own
 * transaction together with its `schema_version` row, so a crash either
 * leaves the previous version fully intact or the new version fully
 * applied. Re-running on an up-to-date database is a no-op. Downgrades
 * are never attempted: opening a database newer than this build
 * understands throws instead of guessing.
 */

export interface PreparedLike {
  run(...args: unknown[]): unknown;
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
}

export interface DbLike {
  exec(sql: string): unknown;
  prepare(sql: string): PreparedLike;
}

export interface Migration {
  version: number;
  name: string;
  up(db: DbLike): void;
}

export const SCHEMA_VERSION = 4;

const V1_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  username   TEXT PRIMARY KEY,
  salt       TEXT NOT NULL,
  hash       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id                TEXT PRIMARY KEY,
  owner_id          TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  os                TEXT NOT NULL DEFAULT '',
  notes             TEXT NOT NULL DEFAULT '',
  tags_json         TEXT NOT NULL DEFAULT '[]',
  mac               TEXT NOT NULL DEFAULT '',
  last_wol          INTEGER NOT NULL DEFAULT 0,
  pairing_code      TEXT NOT NULL DEFAULT '',
  online            INTEGER NOT NULL DEFAULT 0,
  last_seen         INTEGER NOT NULL DEFAULT 0,
  token             TEXT NOT NULL DEFAULT '',
  pref_disconnect_lock    INTEGER NOT NULL DEFAULT 0,
  pref_auto_unlock        INTEGER NOT NULL DEFAULT 0,
  pref_privacy_enhanced   INTEGER NOT NULL DEFAULT 0,
  pref_default_quality    TEXT NOT NULL DEFAULT 'hd',
  pref_default_codec      TEXT NOT NULL DEFAULT 'tile',
  pref_custom_fps         INTEGER NOT NULL DEFAULT 0,
  pref_custom_bitrate_kbps INTEGER NOT NULL DEFAULT 0,
  UNIQUE (owner_id, name)
);
CREATE INDEX IF NOT EXISTS idx_devices_owner ON devices(owner_id);
CREATE INDEX IF NOT EXISTS idx_devices_token ON devices(token) WHERE token <> '';
CREATE INDEX IF NOT EXISTS idx_devices_pairing_code ON devices(pairing_code) WHERE pairing_code <> '';
CREATE INDEX IF NOT EXISTS idx_devices_online ON devices(online);

CREATE TABLE IF NOT EXISTS device_groups (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  owner_id   TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_groups_owner ON device_groups(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS group_devices (
  group_id  TEXT NOT NULL REFERENCES device_groups(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  position  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_group_devices_device ON group_devices(device_id);

CREATE TABLE IF NOT EXISTS keymaps (
  id           TEXT PRIMARY KEY,
  owner_id     TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  bindings_json TEXT NOT NULL DEFAULT '{}',
  updated_at   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_keymaps_owner_updated ON keymaps(owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS guest_invites (
  token                TEXT PRIMARY KEY,
  code                 TEXT NOT NULL,
  device_id            TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  owner_id             TEXT NOT NULL,
  created_at           INTEGER NOT NULL,
  expires_at           INTEGER NOT NULL,
  used                 INTEGER NOT NULL DEFAULT 0,
  requires_confirmation INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_guest_invites_code ON guest_invites(code);
CREATE INDEX IF NOT EXISTS idx_guest_invites_expires ON guest_invites(expires_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id        TEXT PRIMARY KEY,
  at        INTEGER NOT NULL,
  kind      TEXT NOT NULL,
  actor     TEXT NOT NULL DEFAULT '-',
  device_id TEXT,
  detail    TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_kind_at ON audit_log(kind, at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_device_at ON audit_log(device_id, at DESC);
`;

const V2_SQL = `
CREATE TABLE IF NOT EXISTS wol_history (
  id        TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  at        INTEGER NOT NULL,
  actor     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_wol_history_device_at ON wol_history(device_id, at DESC);

CREATE TABLE IF NOT EXISTS share_grants (
  share_id      TEXT PRIMARY KEY,
  device_id     TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  owner_id      TEXT NOT NULL,
  target_user   TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'viewer',
  permissions_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL DEFAULT 0,
  expires_at_ms INTEGER,
  note          TEXT
);
CREATE INDEX IF NOT EXISTS idx_share_grants_device ON share_grants(device_id);
CREATE INDEX IF NOT EXISTS idx_share_grants_target ON share_grants(target_user);
CREATE INDEX IF NOT EXISTS idx_share_grants_owner ON share_grants(owner_id);

CREATE TABLE IF NOT EXISTS thumbnails (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  data_url  TEXT NOT NULL,
  width     INTEGER NOT NULL DEFAULT 0,
  height    INTEGER NOT NULL DEFAULT 0,
  sha256    TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_thumbnails_updated ON thumbnails(updated_at DESC);
`;

const V3_SQL = `
CREATE TABLE IF NOT EXISTS zero_trust_totp (
  user_id         TEXT PRIMARY KEY,
  secret          TEXT NOT NULL,
  account         TEXT NOT NULL DEFAULT '',
  issuer          TEXT NOT NULL DEFAULT 'YoYoRemote',
  digits          INTEGER NOT NULL DEFAULT 6,
  period          INTEGER NOT NULL DEFAULT 30,
  algorithm       TEXT NOT NULL DEFAULT 'sha1',
  window          INTEGER NOT NULL DEFAULT 1,
  recovery_hashes TEXT NOT NULL DEFAULT '[]',
  last_used_step  INTEGER NOT NULL DEFAULT -1,
  created_at      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS zero_trust_cidr (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  allowlist_json       TEXT NOT NULL DEFAULT '[]',
  denylist_json        TEXT NOT NULL DEFAULT '[]',
  trusted_proxies_json TEXT NOT NULL DEFAULT '[]',
  default_allow        INTEGER NOT NULL DEFAULT 1,
  updated_at           INTEGER NOT NULL DEFAULT 0
);
`;

const V4_SQL = `
CREATE TABLE IF NOT EXISTS engine_snapshots (
  engine       TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  updated_at   INTEGER NOT NULL DEFAULT 0
);
`;

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "core-tables",
    up(db) {
      db.exec(V1_SQL);
    },
  },
  {
    version: 2,
    name: "wol-share-thumbnail-tables",
    up(db) {
      db.exec(V2_SQL);
    },
  },
  {
    version: 3,
    name: "zero-trust-state",
    up(db) {
      db.exec(V3_SQL);
    },
  },
  {
    version: 4,
    name: "engine-snapshots",
    up(db) {
      db.exec(V4_SQL);
    },
  },
];

export function ensureMigrationTable(db: DbLike): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_version (
       version    INTEGER PRIMARY KEY,
       name       TEXT NOT NULL,
       applied_at INTEGER NOT NULL
     );`,
  );
}

export function getSchemaVersion(db: DbLike): number {
  ensureMigrationTable(db);
  const row = db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_version").get() as
    | { v: number }
    | undefined;
  return Number(row?.v ?? 0);
}

/** Apply every pending migration up to `targetVersion` (default: latest). */
export function runMigrations(db: DbLike, targetVersion: number = SCHEMA_VERSION): number {
  ensureMigrationTable(db);
  const current = getSchemaVersion(db);
  const latest = MIGRATIONS.reduce((m, x) => Math.max(m, x.version), 0);
  if (current > latest) {
    throw new Error(
      `[v13-store] database schema version ${current} is newer than this build supports (${latest}); refusing to open`,
    );
  }
  const goal = Math.min(targetVersion, latest);
  for (const migration of MIGRATIONS) {
    if (migration.version <= current || migration.version > goal) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.prepare("INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, Date.now());
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* transaction may already be gone after a fatal error */
      }
      throw err;
    }
  }
  return getSchemaVersion(db);
}
