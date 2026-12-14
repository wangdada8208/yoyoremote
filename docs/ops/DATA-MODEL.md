# YoYoRemote data model (v13 store)

Production persistent storage for accounts, devices, groups, keymaps,
guest invites, audit log, WoL history, share grants and device
thumbnails. Implemented in `packages/server/src/v13-store.ts` with
versioned migrations in `packages/server/src/v13-migrations.ts`.

## Backends and URLs

One `V13Store` interface, opened with `openStore({ url })`:

| URL | Backend | Notes |
| --- | --- | --- |
| `sqlite:///abs/path/yoyo.db`, `sqlite://relative.db` | SQLite (`node:sqlite`, `DatabaseSync`) | WAL mode, `synchronous=FULL`, foreign keys on, `busy_timeout` 5000 ms (configurable), prepared statements, transactions |
| `sqlite://:memory:` | SQLite in-memory | Tests |
| `json://<dir>` or `json://<file>.json` | JSON file | Legacy-compatible `store.json` shape plus v13 tables; atomic tmp + fsync + rename writes, 200 ms debounce like the legacy store |
| `memory://` | JSON backend, no file | Tests / ephemeral |
| _(omitted)_ | falls back to `YOYO_DATA_DIR` | Set → `json://$YOYO_DATA_DIR`, unset/`memory` → in-memory, mirroring the legacy store |

If `node:sqlite` is unavailable (Node < 22.5), a `sqlite://` URL falls
back to the JSON backend at `<path>.json` so the server still boots;
check `isSqliteAvailable()` / `store.backendKind` to know which one you
got. Bare paths ending `.db`/`.sqlite`/`.sqlite3` select SQLite;
`.json` selects the JSON file; anything else is treated as a data
directory containing `store.json`.

Wiring entry points for the server bootstrap:

```ts
import { openStore, importLegacyJson } from "./v13-store.ts";

const store = openStore({ url: process.env.YOYO_DATABASE_URL ?? "sqlite://./data/yoyo.db" });
// one-shot legacy migration (backs up the source first):
const { store: migrated, backupPath, imported, skipped } =
  importLegacyJson("./data", { url: "sqlite://./data/yoyo.db" });
store.close(); // checkpoints the WAL on SQLite, flushes JSON writes
```

## Entity-relationship diagram

```mermaid
erDiagram
    accounts ||--o{ devices : owns
    accounts ||--o{ device_groups : owns
    accounts ||--o{ keymaps : owns
    device_groups ||--o{ group_devices : contains
    devices ||--o{ group_devices : member_of
    devices ||--o{ guest_invites : invites
    devices ||--o{ wol_history : wol_attempts
    devices ||--o{ share_grants : shared_as
    devices ||--o| thumbnails : latest_thumbnail
    accounts ||--o{ audit_log : actor
    devices ||--o{ audit_log : subject

    accounts {
        text username PK
        text salt
        text hash
        integer created_at
    }
    devices {
        text id PK
        text owner_id FK
        text name
        text os
        text notes
        text tags_json
        text mac
        integer last_wol
        text pairing_code
        integer online
        integer last_seen
        text token
        integer pref_disconnect_lock
        integer pref_auto_unlock
        integer pref_privacy_enhanced
        text pref_default_quality
        text pref_default_codec
        integer pref_custom_fps
        integer pref_custom_bitrate_kbps
    }
    device_groups {
        text id PK
        text name
        text owner_id FK
        integer created_at
    }
    group_devices {
        text group_id PK,FK
        text device_id PK,FK
        integer position
    }
    keymaps {
        text id PK
        text owner_id FK
        text name
        text bindings_json
        integer updated_at
    }
    guest_invites {
        text token PK
        text code
        text device_id FK
        text owner_id
        integer created_at
        integer expires_at
        integer used
        integer requires_confirmation
    }
    audit_log {
        text id PK
        integer at
        text kind
        text actor
        text device_id
        text detail
    }
    wol_history {
        text id PK
        text device_id FK
        integer at
        text actor
    }
    share_grants {
        text share_id PK
        text device_id FK
        text owner_id
        text target_user
        text role
        text permissions_json
        integer created_at_ms
        integer expires_at_ms
        text note
    }
    thumbnails {
        text device_id PK,FK
        text data_url
        integer width
        integer height
        text sha256
        integer updated_at
    }
    schema_version {
        integer version PK
        text name
        integer applied_at
    }
```

`audit_log.device_id` intentionally has **no** foreign key: audit rows
must survive device deletion. QR login tickets are never persisted
(short TTL, in-memory only in both backends, as in the legacy store).

## Tables

| Table | Purpose | Key constraints |
| --- | --- | --- |
| `accounts` | Login accounts. `salt`/`hash` are the legacy scrypt format (`scryptSync(pw, salt, 32)` hex, 16-byte hex salt) — imported accounts keep verifying, nothing is re-hashed or weakened. | PK `username` |
| `devices` | Registered devices plus per-device preferences (denormalized `pref_*` columns instead of a JSON blob so they stay queryable and type-checked by `CHECK`-free validation in the store layer). | PK `id`; `UNIQUE(owner_id, name)` mirrors legacy re-registration; FK `owner_id → accounts` CASCADE |
| `device_groups` / `group_devices` | Named groups; membership rows carry `position` to preserve member order. | FKs CASCADE on both sides |
| `keymaps` | Cloud keymapping profiles; `bindings_json` is the opaque client structure. Capped at 100 per owner (oldest evicted), as legacy. | FK `owner_id → accounts` CASCADE |
| `guest_invites` | 6-digit guest-assist invites with TTL and owner-confirmation flag. | FK `device_id → devices` CASCADE |
| `audit_log` | Append-only security/session audit. Capped at 2000 newest rows (legacy invariant, enforced on insert). | PK `id` |
| `wol_history` (v2) | One row per `recordWol` attempt (device FK CASCADE). The device row also keeps `last_wol` for legacy readers. | FK CASCADE |
| `share_grants` (v2) | Persistent device-share grants (mirrors `DeviceShareGrant` in `device-share.ts`); the in-memory share engine can hydrate from these. | PK `share_id`, FK CASCADE |
| `thumbnails` (v2) | Latest live thumbnail per device (≤ 256 KiB `dataUrl`), replacing the hub's in-memory-only cache when wired. | PK/FK `device_id` CASCADE |
| `schema_version` | Applied migrations (`version`, `name`, `applied_at`). | PK `version` |

### Indexes

| Index | Serves |
| --- | --- |
| `idx_devices_owner`, `idx_devices_token` (partial, `token <> ''`), `idx_devices_pairing_code` (partial), `idx_devices_online` | device listing, token/code auth lookups |
| `idx_device_groups_owner (owner_id, created_at DESC)` | group listing |
| `idx_group_devices_device` | reverse membership lookup |
| `idx_keymaps_owner_updated (owner_id, updated_at DESC)` | keymap listing + 100-per-owner cap |
| `idx_guest_invites_code`, `idx_guest_invites_expires` | code lookup, expiry pruning |
| `idx_audit_at`, `idx_audit_kind_at`, `idx_audit_device_at` | newest-first audit queries with filters |
| `idx_wol_history_device_at` | per-device WoL history |
| `idx_share_grants_device/_target/_owner` | share engine lookups |
| `idx_thumbnails_updated` | freshness scans / retention |

The JSON backend stores the same entities in one document
(`accounts`, `devices`, `deviceGroups`, `keymaps`, `guestInvites`,
`audit`, `wolHistory`, `shareGrants`, `thumbnails[]`, `version: 2`);
legacy `store.json` files (without the v13 keys) load with empty v13
collections.

## Durability, concurrency, crash safety

- **SQLite:** WAL journal, `synchronous=FULL`, `busy_timeout=5000`,
  `foreign_keys=ON`. Every multi-row operation (`registerDevice`,
  group edits, `saveKeymap` cap, `recordWol`, guest-invite creation,
  legacy import) runs in a single `BEGIN IMMEDIATE` transaction, so a
  crash mid-operation leaves either all or none of it. `close()`
  runs `PRAGMA wal_checkpoint(TRUNCATE)` before closing.
- **JSON:** writes go to `<file>.tmp-<pid>`, are fsynced, then
  atomically renamed over `store.json` (debounced 200 ms like legacy;
  `flush()`/`saveNow()`/`close()` force a write). A corrupt file is
  renamed to `store.json.corrupt.<ts>` on load and the store restarts
  empty — same recovery behaviour as the legacy store.
- **Health checks:** `integrityCheck()` runs SQLite
  `PRAGMA integrity_check` + `foreign_key_check` (JSON: re-parse the
  file). Call it at boot and after restores.

## Backup and restore runbook

Online backup (no downtime, consistent snapshot via `VACUUM INTO`):

```ts
store.backupTo("/backups/yoyo-2026-12-11.db"); // SQLite: VACUUM INTO; JSON: flush + copy
```

Equivalent CLI with the `sqlite3` binary:

```sh
sqlite3 /data/yoyo.db ".backup /backups/yoyo-$(date +%F).db"
```

Restore:

1. Stop the server (or point it at a fresh DB file).
2. Verify the backup: `sqlite3 yoyo-<date>.db "PRAGMA integrity_check;"` → `ok`.
3. Replace the live file (including removing stale `-wal`/`-shm`
   sidecars), or copy it to the path in `YOYO_DATABASE_URL`.
4. Start the server; confirm boot logs show schema version 2 and run
   `integrityCheck()` from a health/admin path if available.

For the JSON backend, back up `store.json` (the `.tmp-*` file is
never a valid restore source) and restore by copying it back.

Schedule nightly backups off-box; test a restore quarterly.

## Legacy JSON import

```ts
import { importLegacyJson } from "./v13-store.ts";
const { backupPath, imported, skipped, store } =
  importLegacyJson("/data/legacy", { url: "sqlite:///data/yoyo.db" });
```

- Copies `<dir>/store.json` to `store.json.bak-<timestamp>` **before**
  reading it; the original is left in place.
- Imports in one transaction (SQLite) / one save (JSON),
  insert-or-ignore per natural key (`accounts.username`,
  `devices.id`, …), so re-running is safe and counts land in
  `imported`/`skipped`.
- Rows whose account/device parent is missing (orphans the legacy
  store tolerated) are skipped and counted, never invented.
- Password hashes are copied verbatim — verification behaviour is
  unchanged. Secrets are never logged; only counts and paths.

An already-open store can also absorb a legacy dir itself:
`store.importLegacyJson(dir)` (same backup + counts, returns
`LegacyImportResult` without the `store` field).

## Migration policy

- Forward-only, versioned (`v13-migrations.ts`): v1 = core tables,
  v2 = `wol_history` + `share_grants` + `thumbnails`.
- Each migration runs in its own transaction together with its
  `schema_version` row; a crash leaves the previous version intact.
  All DDL uses `IF NOT EXISTS`, so re-running migrations is a no-op.
- Opening a database **newer** than the code understands throws —
  downgrade by deploying the matching build, never by editing
  `schema_version` by hand.
- New migrations must be additive (new tables/columns/indexes);
  destructive changes need a new version that copies data inside the
  same transaction. Never edit an already-released migration.
- Schema changes ship with a test that migrates from empty and from
  the previous version (see `test/v13-store.test.ts`).

## Retention

`pruneRetention({ auditMaxRows, auditOlderThanMs, wolOlderThanMs,
thumbnailOlderThanMs, now })` returns per-table deletion counts:

- audit: newest `auditMaxRows` kept (default 2000, the legacy cap,
  also enforced on every insert), optionally age-pruned;
- `wol_history` / `thumbnails`: age-pruned when the `*OlderThanMs`
  option is set;
- guest invites: rows expired more than one guest TTL (30 min) ago
  are always pruned (matches legacy lazy pruning).

Suggested schedule: daily `pruneRetention({ auditOlderThanMs: 90d,
wolOlderThanMs: 90d, thumbnailOlderThanMs: 7d })` from a cron/admin
job — thumbnails are a cache, audit/WoL are history.
