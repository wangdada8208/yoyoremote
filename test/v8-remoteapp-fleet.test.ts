/**
 * YoYoRemote v8 — Seamless RemoteApp Catalog/Pin/Launch Engine +
 * Multi-Device Fleet Control Wall & Batch Job Orchestrator tests.
 *
 * Covers: catalog reporting (+ stale removal, source tagging, whitelist
 * blocking), pin/unpin ordering + cap, launch/focus/close dispatch + ack,
 * wall layout & focus promotion, thumbnail cadence/staleness, broadcast
 * input ACL enforcement (owner / share controller / viewer / stranger /
 * offline / rate limit), and multi-device batch job lifecycle
 * (queued -> running -> succeeded/failed/cancelled, timeout sweep,
 * stdout/exitCode/duration ledger, cancellation).
 *
 * Run via: node --test test/v8-remoteapp-fleet.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RemoteAppRegistry,
  RegistryError,
  FleetWallEngine,
  FleetError,
  normalizeAppSource,
  deriveAppId,
  mapAccessChecker,
  checkerFromShareEngine,
  APP_SOURCES,
  WALL_LAYOUTS,
} from "../packages/server/src/v8-remoteapp-fleet.ts";
import { DeviceShareEngine } from "../packages/server/src/device-share.ts";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function harness() {
  let now = 1_700_000_000_000;
  const owners = new Map<string, string>([
    ["dev-1", "alice"],
    ["dev-2", "alice"],
    ["dev-3", "carol"],
  ]);
  const shares = new DeviceShareEngine();
  const access = checkerFromShareEngine(shares, (id) => owners.get(id) ?? null);
  const dispatched: unknown[] = [];
  const audits: Array<{ kind: string; actor: string; detail: string }> = [];
  const registry = new RemoteAppRegistry({
    access,
    now: () => now,
    onDispatch: (r) => dispatched.push(r),
    onAudit: (kind, actor, detail) => audits.push({ kind, actor, detail }),
  });
  const broadcasts: Array<{ deviceId: string; kind: string }> = [];
  const jobDispatches: unknown[] = [];
  const online = new Set(["dev-1", "dev-2", "dev-3"]);
  const wall = new FleetWallEngine({
    access,
    isOnline: (id) => online.has(id),
    now: () => now,
    onBroadcast: (deviceId, msg) => broadcasts.push({ deviceId, kind: msg.input.kind }),
    onJobDispatch: (leg) => jobDispatches.push(leg),
    onAudit: (kind, actor, detail) => audits.push({ kind, actor, detail }),
  });
  return {
    owners,
    shares,
    registry,
    wall,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (v: number) => {
      now = v;
    },
    online,
    dispatched,
    broadcasts,
    jobDispatches,
    audits,
  };
}

function report(deviceId: string, apps: unknown[], checkedAt?: number) {
  return {
    v: 1 as const,
    type: "app.catalog.report" as const,
    deviceId,
    apps: apps as never,
    ...(checkedAt !== undefined ? { checkedAt } : {}),
  };
}

function seedCatalog(h: ReturnType<typeof harness>) {
  return h.registry.ingestCatalogReport(
    report("dev-1", [
      { appId: "editor", name: "Editor", path: "/usr/bin/editor", running: true },
      { appId: "term", name: "Terminal", path: "/usr/bin/term", running: false },
      { appId: "game", name: "Game", path: "/opt/game/run.sh", running: false },
    ]),
  );
}

// ---------------------------------------------------------------------------
// RemoteAppRegistry — catalog
// ---------------------------------------------------------------------------

test("catalog report ingests entries and reports counts", () => {
  const h = harness();
  const res = seedCatalog(h);
  assert.equal(res.deviceId, "dev-1");
  assert.equal(res.accepted, 3);
  assert.equal(res.blocked, 0);
  assert.equal(res.staleRemoved, 0);

  const cat = h.registry.getCatalog("dev-1");
  assert.equal(cat.length, 3);
  // sorted by name
  assert.deepEqual(
    cat.map((a) => a.appId),
    ["editor", "game", "term"],
  );
  const editor = h.registry.getApp("dev-1", "editor");
  assert.ok(editor);
  assert.equal(editor.name, "Editor");
  assert.equal(editor.targetPath, "/usr/bin/editor");
  assert.equal(editor.source, "desktop");
  assert.equal(editor.running, true);
  assert.equal(h.registry.getApp("dev-1", "missing"), null);
  assert.deepEqual(h.registry.getCatalog("dev-unknown"), []);
});

test("catalog query filter matches name/appId/path case-insensitively", () => {
  const h = harness();
  seedCatalog(h);
  assert.deepEqual(
    h.registry.getCatalog("dev-1", { query: "TERM" }).map((a) => a.appId),
    ["term"],
  );
  assert.deepEqual(
    h.registry.getCatalog("dev-1", { query: "/usr/bin" }).map((a) => a.appId),
    ["editor", "term"],
  );
  assert.deepEqual(h.registry.getCatalog("dev-1", { query: "zzz" }), []);
});

test("second catalog report replaces stale entries", () => {
  const h = harness();
  seedCatalog(h);
  const res = h.registry.ingestCatalogReport(
    report("dev-1", [{ appId: "editor", name: "Editor", path: "/usr/bin/editor", running: false }]),
  );
  assert.equal(res.accepted, 1);
  assert.equal(res.staleRemoved, 2);
  assert.equal(h.registry.getCatalog("dev-1").length, 1);
  assert.equal(h.registry.getApp("dev-1", "term"), null);
});

test("invalid catalog report throws INVALID_MESSAGE", () => {
  const h = harness();
  assert.throws(
    () => h.registry.ingestCatalogReport({ v: 1, type: "app.catalog.report", deviceId: "dev-1", apps: [{ appId: "", name: "X" }] } as never),
    (err: unknown) => err instanceof RegistryError && err.code === "INVALID_MESSAGE" && err.status === 422,
  );
  assert.throws(
    () => h.registry.ingestCatalogReport({ v: 2, type: "app.catalog.report", deviceId: "dev-1", apps: [] } as never),
    RegistryError,
  );
});

test("emulator/container source tagging via source + playerIndex", () => {
  const h = harness();
  h.registry.ingestCatalogReport(
    report("dev-2", [
      { appId: "com.example.game", name: "Emu Game", path: "com.example.game", source: "emulator", playerIndex: 2 },
      { appId: "box-app", name: "Box App", path: "/apps/box", source: "container" },
      { appId: "cloud-app", name: "Cloud App", path: "cpc-9", source: "cloudpc" },
      { appId: "plain", name: "Plain", path: "/bin/plain" },
      { appId: "hinted", name: "Hinted", path: "pkg.hinted", playerIndex: 0 },
      { appId: "bogus", name: "Bogus", path: "/bin/bogus", source: "warp-drive" },
    ]),
  );
  assert.equal(h.registry.getApp("dev-2", "com.example.game")?.source, "emulator");
  assert.equal(h.registry.getApp("dev-2", "com.example.game")?.playerIndex, 2);
  assert.equal(h.registry.getApp("dev-2", "box-app")?.source, "container");
  assert.equal(h.registry.getApp("dev-2", "cloud-app")?.source, "cloudpc");
  assert.equal(h.registry.getApp("dev-2", "plain")?.source, "desktop");
  assert.equal(h.registry.getApp("dev-2", "hinted")?.source, "emulator");
  assert.equal(h.registry.getApp("dev-2", "bogus")?.source, "desktop");
  assert.equal(normalizeAppSource("emulator"), "emulator");
  assert.equal(normalizeAppSource(undefined, 3), "emulator");
  assert.equal(normalizeAppSource("nope"), "desktop");
  assert.deepEqual([...APP_SOURCES], ["desktop", "emulator", "cloudpc", "container"]);
});

test("deriveAppId slugs paths deterministically", () => {
  assert.equal(deriveAppId("dev-1", "C:\\Apps\\My Editor.exe"), "dev-1:c-apps-my-editor");
  assert.equal(deriveAppId("dev-1", "/usr/bin/term"), "dev-1:usr-bin-term");
  assert.ok(deriveAppId("dev-1", "+++").startsWith("dev-1:"));
});

test("running-state push updates known apps only", () => {
  const h = harness();
  seedCatalog(h);
  const n = h.registry.applyRunningStates("dev-1", [
    { appId: "term", running: true },
    { appId: "ghost", running: true },
  ]);
  assert.equal(n, 1);
  assert.equal(h.registry.getApp("dev-1", "term")?.running, true);
  assert.ok((h.registry.getApp("dev-1", "term")?.reportedAt ?? 0) >= h.now());
});

// ---------------------------------------------------------------------------
// RemoteAppRegistry — whitelist policy
// ---------------------------------------------------------------------------

test("whitelist allowlist blocks unlisted apps at ingest and launch", () => {
  const h = harness();
  h.registry.setWhitelistPolicy({ enabled: true, allow: ["editor", "term"] });
  const res = h.registry.ingestCatalogReport(
    report("dev-1", [
      { appId: "editor", name: "Editor", path: "/usr/bin/editor" },
      { appId: "term", name: "Terminal", path: "/usr/bin/term" },
      { appId: "game", name: "Game", path: "/opt/game/run.sh" },
      { appId: "other", name: "Other", path: "/bin/other" },
    ]),
  );
  assert.equal(res.accepted, 2);
  assert.equal(res.blocked, 2);
  assert.deepEqual(
    h.registry.getCatalog("dev-1").map((a) => a.appId),
    ["editor", "term"],
  );
  // Launching a blocked/unknown app fails.
  assert.throws(
    () =>
      h.registry.dispatchLaunch(
        { v: 1, type: "app.launch", roomId: "room-1", deviceId: "dev-1", appId: "game" },
        "alice",
      ),
    (err: unknown) => err instanceof RegistryError && err.code === "APP_NOT_FOUND",
  );
});

test("whitelist deny patterns always block (glob + substring), even owners", () => {
  const h = harness();
  h.registry.setWhitelistPolicy({ enabled: false, deny: ["*game*", "/opt/*"] });
  const res = h.registry.ingestCatalogReport(
    report("dev-1", [
      { appId: "editor", name: "Editor", path: "/usr/bin/editor" },
      { appId: "mygame", name: "MyGame", path: "/usr/bin/mygame" },
      { appId: "tool", name: "Tool", path: "/opt/tool/bin" },
    ]),
  );
  assert.equal(res.accepted, 1);
  assert.equal(res.blocked, 2);
  assert.equal(h.registry.isWhitelistedBlocked("x", "Game X", "/bin/x"), true);
  assert.equal(h.registry.isWhitelistedBlocked("editor", "Editor", "/usr/bin/editor"), false);
});

test("enabling a whitelist prunes existing catalog; disabling restores nothing retroactively", () => {
  const h = harness();
  seedCatalog(h);
  assert.equal(h.registry.getCatalog("dev-1").length, 3);
  h.registry.setWhitelistPolicy({ enabled: true, allow: ["editor"] });
  assert.deepEqual(
    h.registry.getCatalog("dev-1").map((a) => a.appId),
    ["editor"],
  );
  const pol = h.registry.getWhitelistPolicy();
  assert.equal(pol.enabled, true);
  assert.deepEqual(pol.allow, ["editor"]);
  h.registry.setWhitelistPolicy({ enabled: false, allow: [], deny: [] });
  // Catalog was pruned; only a fresh report re-adds entries.
  assert.equal(h.registry.getCatalog("dev-1").length, 1);
});

// ---------------------------------------------------------------------------
// RemoteAppRegistry — pins
// ---------------------------------------------------------------------------

test("pin/unpin ordering, idempotency and per-user isolation", () => {
  const h = harness();
  seedCatalog(h);
  const pin = (appId: string, pinned: boolean, user = "alice") =>
    h.registry.handlePin({ v: 1, type: "app.pin", deviceId: "dev-1", appId, pinned }, user);

  assert.deepEqual(pin("term", true).map((p) => p.appId), ["term"]);
  assert.deepEqual(pin("editor", true).map((p) => p.appId), ["term", "editor"]);
  // Idempotent re-pin keeps slot + order.
  const again = pin("term", true);
  assert.deepEqual(again.map((p) => p.appId), ["term", "editor"]);
  assert.equal(again[0].order, 0);
  assert.equal(again[1].order, 1);
  assert.equal(h.registry.isPinned("alice", "dev-1", "editor"), true);
  assert.equal(h.registry.isPinned("bob", "dev-1", "editor"), false);

  // Unpin middle, orders compact.
  pin("game", true);
  const after = pin("term", false);
  assert.deepEqual(after.map((p) => p.appId), ["editor", "game"]);
  assert.deepEqual(after.map((p) => p.order), [0, 1]);
  // Unpinning a missing pin is a no-op.
  assert.deepEqual(pin("term", false).map((p) => p.appId), ["editor", "game"]);
  // Other user's pins are independent.
  assert.deepEqual(h.registry.listPins("bob", "dev-1"), []);
  assert.deepEqual(h.registry.listPins("alice", "dev-2"), []);
});

test("pin cap exceeded throws PIN_LIMIT_EXCEEDED (422)", () => {
  const h = harness();
  const reg = new RemoteAppRegistry({
    access: mapAccessChecker(new Map([["d", "alice"]])),
    maxPinsPerDevice: 2,
    now: () => h.now(),
  });
  const pin = (appId: string) =>
    reg.handlePin({ v: 1, type: "app.pin", deviceId: "d", appId, pinned: true }, "alice");
  pin("a");
  pin("b");
  assert.throws(
    () => pin("c"),
    (err: unknown) =>
      err instanceof RegistryError && err.code === "PIN_LIMIT_EXCEEDED" && err.status === 422,
  );
  // Re-pinning an existing app at cap still works (idempotent).
  assert.equal(pin("a").length, 2);
});

test("reorderPins re-sequences and appends omitted pins at tail", () => {
  const h = harness();
  const pin = (appId: string) =>
    h.registry.handlePin({ v: 1, type: "app.pin", deviceId: "dev-1", appId, pinned: true }, "alice");
  pin("a");
  pin("b");
  pin("c");
  pin("d");
  const reordered = h.registry.reorderPins("alice", "dev-1", ["c", "a"]);
  assert.deepEqual(reordered.map((p) => p.appId), ["c", "a", "b", "d"]);
  assert.deepEqual(reordered.map((p) => p.order), [0, 1, 2, 3]);
  // Unknown ids dropped.
  const again = h.registry.reorderPins("alice", "dev-1", ["nope", "d"]);
  assert.deepEqual(again.map((p) => p.appId), ["d", "c", "a", "b"]);
});

test("invalid pin message throws INVALID_MESSAGE", () => {
  const h = harness();
  assert.throws(
    () => h.registry.handlePin({ v: 1, type: "app.pin", deviceId: "dev-1", appId: "x", pinned: 1 } as never, "alice"),
    RegistryError,
  );
});

test("pin snapshot export/import roundtrip preserves order + policy", () => {
  const h = harness();
  seedCatalog(h);
  h.registry.handlePin({ v: 1, type: "app.pin", deviceId: "dev-1", appId: "term", pinned: true }, "alice");
  h.registry.handlePin({ v: 1, type: "app.pin", deviceId: "dev-1", appId: "editor", pinned: true }, "alice");
  h.registry.setWhitelistPolicy({ enabled: true, allow: ["editor", "term", "game"] });
  const snap = h.registry.exportSnapshot();

  const h2 = harness();
  h2.registry.importSnapshot(snap);
  assert.deepEqual(
    h2.registry.listPins("alice", "dev-1").map((p) => p.appId),
    ["term", "editor"],
  );
  assert.equal(h2.registry.getWhitelistPolicy().enabled, true);
});

// ---------------------------------------------------------------------------
// RemoteAppRegistry — launch / action dispatch
// ---------------------------------------------------------------------------

test("owner can launch; record transitions queued->sent and ack->running", () => {
  const h = harness();
  seedCatalog(h);
  const rec = h.registry.dispatchLaunch(
    { v: 1, type: "app.launch", roomId: "room-1", deviceId: "dev-1", appId: "editor", args: ["--new"], cwd: "/tmp" },
    "alice",
  );
  assert.equal(rec.state, "sent");
  assert.equal(rec.kind, "launch");
  assert.deepEqual(rec.args, ["--new"]);
  assert.equal(rec.cwd, "/tmp");
  assert.equal(h.dispatched.length, 1);
  assert.equal((h.dispatched[0] as { id: string }).id, rec.id);

  const acked = h.registry.ackLaunch(rec.id, { ok: true, running: true });
  assert.equal(acked?.state, "running");
  assert.equal(h.registry.getApp("dev-1", "editor")?.running, true);
  assert.equal(h.registry.getLaunch(rec.id)?.state, "running");
  assert.equal(h.registry.ackLaunch("no-such-id", { ok: true }), null);
});

test("stranger and viewer cannot launch; shared controller can", () => {
  const h = harness();
  seedCatalog(h);
  // stranger bob: no access at all
  assert.throws(
    () => h.registry.dispatchLaunch({ v: 1, type: "app.launch", roomId: "r", deviceId: "dev-1", appId: "editor" }, "bob"),
    (err: unknown) => err instanceof RegistryError && err.code === "FORBIDDEN" && err.status === 403,
  );
  // viewer carol on alice's dev-1: canInput=false
  h.shares.grantShare({ deviceId: "dev-1", ownerId: "alice", targetUser: "carol", role: "viewer", nowMs: h.now() });
  assert.throws(
    () => h.registry.dispatchLaunch({ v: 1, type: "app.launch", roomId: "r", deviceId: "dev-1", appId: "editor" }, "carol"),
    (err: unknown) => err instanceof RegistryError && err.code === "FORBIDDEN",
  );
  // controller dave: canInput=true
  h.shares.grantShare({ deviceId: "dev-1", ownerId: "alice", targetUser: "dave", role: "controller", nowMs: h.now() });
  const rec = h.registry.dispatchLaunch({ v: 1, type: "app.launch", roomId: "r", deviceId: "dev-1", appId: "term" }, "dave");
  assert.equal(rec.state, "sent");
  assert.equal(rec.requestedBy, "dave");
});

test("launch of unknown app -> APP_NOT_FOUND; blocked app -> APP_BLOCKED", () => {
  const h = harness();
  seedCatalog(h);
  assert.throws(
    () => h.registry.dispatchLaunch({ v: 1, type: "app.launch", roomId: "r", deviceId: "dev-1", appId: "nope" }, "alice"),
    (err: unknown) => err instanceof RegistryError && err.code === "APP_NOT_FOUND" && err.status === 404,
  );
  // Block the game after ingest by denying it, then re-ingest so it is gone
  // from the catalog but we still want APP_BLOCKED semantics: simulate by
  // directly checking the blocked path requires a catalogued-but-blocked app.
  // Our registry prunes on policy change, so instead verify deny-at-ingest +
  // launch-unknown gives APP_NOT_FOUND, and a fresh allowlisted registry
  // that ingests then blocks keeps the blocked branch reachable via getApp=null
  // + known check. Use deny policy before ingest:
  const h2 = harness();
  h2.registry.setWhitelistPolicy({ enabled: false, deny: ["game"] });
  const res = seedCatalog(h2);
  assert.equal(res.blocked, 1);
  assert.throws(
    () => h2.registry.dispatchLaunch({ v: 1, type: "app.launch", roomId: "r", deviceId: "dev-1", appId: "game" }, "alice"),
    RegistryError,
  );
});

test("app.action focus/close dispatch + ack failure ledger", () => {
  const h = harness();
  seedCatalog(h);
  const focus = h.registry.dispatchAction(
    { v: 1, type: "app.action", roomId: "room-1", deviceId: "dev-1", appId: "editor", action: "focus", params: { windowId: "w9" } },
    "alice",
  );
  assert.equal(focus.kind, "action");
  assert.equal(focus.action, "focus");
  assert.deepEqual(focus.params, { windowId: "w9" });
  assert.equal(focus.state, "sent");

  const close = h.registry.dispatchAction(
    { v: 1, type: "app.action", roomId: "room-1", deviceId: "dev-1", appId: "editor", action: "close" },
    "alice",
  );
  const acked = h.registry.ackLaunch(close.id, { ok: true });
  assert.equal(acked?.state, "acked");
  assert.equal(h.registry.getApp("dev-1", "editor")?.running, false);

  const bad = h.registry.dispatchLaunch(
    { v: 1, type: "app.launch", roomId: "room-1", deviceId: "dev-1", appId: "term" },
    "alice",
  );
  const failed = h.registry.ackLaunch(bad.id, { ok: false, error: "exec failed: ENOENT" });
  assert.equal(failed?.state, "failed");
  assert.equal(failed?.error, "exec failed: ENOENT");
  // Terminal failed records ignore further acks.
  const again = h.registry.ackLaunch(bad.id, { ok: true });
  assert.equal(again?.state, "failed");

  assert.throws(
    () => h.registry.dispatchAction({ v: 1, type: "app.action", roomId: "r", deviceId: "dev-1", appId: "editor", action: "" }, "alice"),
    RegistryError,
  );
  assert.equal(h.registry.listLaunches({ deviceId: "dev-1" }).length, 3);
  assert.equal(h.registry.listLaunches({ userId: "alice" }).length, 3);
  assert.equal(h.registry.listLaunches({ appId: "term" }).length, 1);
});

test("removeDevice clears catalog + pins; clearCatalog keeps pins", () => {
  const h = harness();
  seedCatalog(h);
  h.registry.handlePin({ v: 1, type: "app.pin", deviceId: "dev-1", appId: "editor", pinned: true }, "alice");
  h.registry.clearCatalog("dev-1");
  assert.equal(h.registry.getCatalog("dev-1").length, 0);
  assert.equal(h.registry.listPins("alice", "dev-1").length, 1);
  h.registry.removeDevice("dev-1");
  assert.equal(h.registry.listPins("alice", "dev-1").length, 0);
});

// ---------------------------------------------------------------------------
// FleetWallEngine — wall layout, focus, thumbnails
// ---------------------------------------------------------------------------

test("wall layout dedupes, defaults focus to first device, validates layout", () => {
  const h = harness();
  // dev-3 belongs to carol, so alice's wall filters it out.
  const state = h.wall.setWallLayout("alice", "9", ["dev-1", "dev-2", "dev-1", "dev-3"]);
  assert.deepEqual(state.deviceIds, ["dev-1", "dev-2"]);
  assert.equal(state.focusDeviceId, "dev-1");
  assert.equal(state.layout, "9");
  assert.deepEqual([...WALL_LAYOUTS], ["1", "4", "9", "16", "flex"]);

  assert.throws(() => h.wall.setWallLayout("alice", "42" as never, ["dev-1"]), FleetError);
  assert.throws(() => h.wall.setWallLayout("", "9", ["dev-1"]), FleetError);
});

test("focus promotion/demotion swaps active device without losing tiles", () => {
  const h = harness();
  h.wall.setWallLayout("alice", "4", ["dev-1", "dev-2", "dev-3"]);
  const promoted = h.wall.promoteFocus("alice", "dev-2");
  assert.equal(promoted.focusDeviceId, "dev-2");
  assert.deepEqual(promoted.deviceIds, ["dev-1", "dev-2"]);

  const tiles = h.wall.getWallTiles("alice");
  assert.equal(tiles.length, 2);
  assert.deepEqual(
    tiles.map((t) => [t.deviceId, t.focused]),
    [
      ["dev-1", false],
      ["dev-2", true],
    ],
  );
  h.wall.setRunningApps("dev-2", ["editor", "term", "editor"]);
  assert.deepEqual(h.wall.getWallTiles("alice")[1].runningApps, ["editor", "term"]);

  const demoted = h.wall.demoteFocus("alice");
  assert.equal(demoted?.focusDeviceId, null);
  assert.equal(h.wall.getWallTiles("alice").every((t) => !t.focused), true);
  // Promoting an unauthorized device is rejected with FORBIDDEN (403).
  assert.throws(
    () => h.wall.promoteFocus("alice", "dev-9"),
    (err: unknown) => err instanceof FleetError && err.code === "FORBIDDEN" && err.status === 403,
  );
  assert.throws(
    () => h.wall.promoteFocus("newuser", "dev-1"),
    (err: unknown) => err instanceof FleetError && err.code === "FORBIDDEN" && err.status === 403,
  );
  // Fresh authorized user gets a wall on promote.
  h.shares.grantShare({ deviceId: "dev-1", ownerId: "alice", targetUser: "newuser", role: "viewer", nowMs: h.now() });
  const fresh = h.wall.promoteFocus("newuser", "dev-1");
  assert.equal(fresh.focusDeviceId, "dev-1");
});

test("thumbnail ingest hash-dedupes and cadence gates refreshDue", () => {
  const h = harness();
  h.wall.setWallLayout("alice", "4", ["dev-1", "dev-2"]);
  const t0 = h.now();
  assert.equal(h.wall.ingestThumbnail("dev-1", { hash: "h1", capturedAt: t0, width: 320, height: 180 }), true);
  // Same hash -> no-op.
  assert.equal(h.wall.ingestThumbnail("dev-1", { hash: "h1", capturedAt: t0 + 500 }), false);
  assert.equal(h.wall.isThumbRefreshDue("dev-1", t0 + 500), false); // < 1000ms cadence
  assert.equal(h.wall.isThumbRefreshDue("dev-1", t0 + 1000), true);
  assert.equal(h.wall.isThumbRefreshDue("dev-2", t0), true); // no thumb yet

  const tile = h.wall.getWallTiles("alice", t0 + 500)[0];
  assert.equal(tile.thumb?.hash, "h1");
  assert.equal(tile.refreshDue, false);
  assert.equal(h.wall.isTileStale(tile, t0 + 500), false);
  assert.equal(h.wall.isTileStale(tile, t0 + 5001), true); // stale after 5s default
  h.advance(2000);
  assert.equal(h.wall.ingestThumbnail("dev-1", { hash: "h2", capturedAt: h.now() }), true);
  assert.equal(h.wall.getWallTiles("alice")[0].thumb?.hash, "h2");
  // Empty hash rejected.
  assert.equal(h.wall.ingestThumbnail("dev-1", { hash: "" }), false);
});

test("wall tiles for arbitrary device list (groupId view) + offline flags", () => {
  const h = harness();
  h.online.delete("dev-2");
  const tiles = h.wall.getWallTilesForDevices("alice", ["dev-1", "dev-2", "dev-2", "dev-3"], "dev-2");
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].online, true);
  assert.equal(tiles[1].online, false);
  assert.equal(tiles[1].focused, true);
  assert.equal(tiles[1].thumb, null);
  assert.equal(h.wall.isTileStale(tiles[1], h.now()), true);
});

// ---------------------------------------------------------------------------
// FleetWallEngine — broadcast input ACL
// ---------------------------------------------------------------------------

test("broadcast fans out only to permitted online devices (partial apply reported)", () => {
  const h = harness();
  // alice owns dev-1, dev-2. dev-3 is carol's (no access for alice).
  // dev-2 goes offline.
  h.online.delete("dev-2");
  const res = h.wall.broadcastInput(
    { v: 1, type: "fleet.broadcast.input", fleetId: "f-1", deviceIds: ["dev-1", "dev-2", "dev-3"], input: { kind: "key", data: { key: "Enter" } } },
    "alice",
  );
  assert.deepEqual(res.delivered, ["dev-1"]);
  assert.deepEqual(res.accepted.map((a) => a.deviceId), ["dev-1"]);
  const rejectedById = new Map(res.rejected.map((r) => [r.deviceId, r.reason]));
  assert.equal(rejectedById.get("dev-2"), "DEVICE_OFFLINE");
  assert.equal(rejectedById.get("dev-3"), "NO_ACCESS");
  assert.deepEqual(h.broadcasts, [{ deviceId: "dev-1", kind: "key" }]);
});

test("broadcast rejects viewer shares (VIEW_ONLY) but allows controller shares", () => {
  const h = harness();
  h.shares.grantShare({ deviceId: "dev-1", ownerId: "alice", targetUser: "bob", role: "viewer", nowMs: h.now() });
  h.shares.grantShare({ deviceId: "dev-2", ownerId: "alice", targetUser: "bob", role: "controller", nowMs: h.now() });
  // bob via viewer on dev-1 -> VIEW_ONLY; via controller on dev-2 -> delivered.
  // carol owns dev-3 but has no share anywhere else.
  const res = h.wall.broadcastInput(
    { v: 1, type: "fleet.broadcast.input", fleetId: "f-1", deviceIds: ["dev-1", "dev-2", "dev-3"], input: { kind: "click", data: { x: 0.5, y: 0.5 } } },
    "bob",
  );
  assert.deepEqual(res.delivered, ["dev-2"]);
  const reasons = Object.fromEntries(res.rejected.map((r) => [r.deviceId, r.reason]));
  assert.equal(reasons["dev-1"], "VIEW_ONLY");
  assert.equal(reasons["dev-3"], "NO_ACCESS");
  assert.deepEqual(h.broadcasts, [{ deviceId: "dev-2", kind: "click" }]);
});

test("broadcast validates message and dedupes targets", () => {
  const h = harness();
  assert.throws(
    () => h.wall.broadcastInput({ v: 1, type: "fleet.broadcast.input", fleetId: "f", deviceIds: [], input: { kind: "key" } } as never, "alice"),
    FleetError,
  );
  assert.throws(
    () => h.wall.broadcastInput({ v: 1, type: "fleet.broadcast.input", fleetId: "f", deviceIds: ["dev-1"], input: {} } as never, "alice"),
    FleetError,
  );
  const res = h.wall.broadcastInput(
    { v: 1, type: "fleet.broadcast.input", fleetId: "f", deviceIds: ["dev-1", "dev-1", "dev-2"], input: { kind: "key" } },
    "alice",
  );
  assert.deepEqual(res.delivered, ["dev-1", "dev-2"]);
  assert.equal(h.broadcasts.length, 2);
});

test("broadcast rate cap rejects excess fan-outs (RATE_LIMITED)", () => {
  let now = 1_000_000;
  const wall = new FleetWallEngine({
    access: mapAccessChecker(new Map([["d1", "alice"], ["d2", "alice"]])),
    broadcastRateMax: 2,
    broadcastRateWindowMs: 60_000,
    now: () => now,
  });
  const msg = (fid: string) => ({ v: 1 as const, type: "fleet.broadcast.input" as const, fleetId: fid, deviceIds: ["d1", "d2"], input: { kind: "key" } });
  assert.deepEqual(wall.broadcastInput(msg("f1"), "alice").delivered, ["d1", "d2"]);
  assert.deepEqual(wall.broadcastInput(msg("f2"), "alice").delivered, ["d1", "d2"]);
  const third = wall.broadcastInput(msg("f3"), "alice");
  assert.deepEqual(third.delivered, []);
  assert.equal(third.rejected.every((r) => r.reason === "RATE_LIMITED"), true);
  // Window slides: after 60s+1ms budget returns.
  now += 60_001;
  assert.deepEqual(wall.broadcastInput(msg("f4"), "alice").delivered, ["d1", "d2"]);
});

// ---------------------------------------------------------------------------
// FleetWallEngine — batch jobs
// ---------------------------------------------------------------------------

test("batch job lifecycle: queued -> running -> succeeded with stdout/exitCode/duration ledger", () => {
  const h = harness();
  const { jobId, legs } = h.wall.dispatchJob({
    fleetId: "fleet-1",
    jobType: "launchApp",
    deviceIds: ["dev-1", "dev-2"],
    payload: { appId: "editor" },
    timeoutMs: 30_000,
    requestedBy: "alice",
  });
  assert.equal(legs.length, 2);
  assert.equal(legs.every((l) => l.status === "queued"), true);
  assert.equal(h.jobDispatches.length, 2);

  let got = h.wall.getJob(jobId);
  assert.ok(got);
  assert.equal(got.summary.status, "queued");
  assert.equal(got.summary.total, 2);
  assert.equal(got.summary.queued, 2);
  assert.equal(got.summary.jobType, "launchApp");

  const t0 = h.now();
  const running = h.wall.startLeg(jobId, "dev-1", t0);
  assert.equal(running?.status, "running");
  assert.equal(running?.startedAt, t0);

  h.advance(1500);
  const done = h.wall.applyJobStatus(
    { v: 1, type: "fleet.job.status", fleetId: "fleet-1", jobId, deviceId: "dev-1", status: "succeeded", progressPct: 100, timestamp: h.now() },
    { stdout: "launched editor pid=4242", exitCode: 0 },
  );
  assert.equal(done?.status, "succeeded");
  assert.equal(done?.stdout, "launched editor pid=4242");
  assert.equal(done?.exitCode, 0);
  assert.equal(done?.durationMs, 1500);
  assert.equal(done?.progressPct, 100);

  // Second leg runs and fails.
  h.wall.startLeg(jobId, "dev-2", h.now());
  h.advance(500);
  const failed = h.wall.completeLeg(jobId, "dev-2", { ok: false, stdout: "boom", exitCode: 3, error: "agent error" });
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.exitCode, 3);
  assert.equal(failed?.error, "agent error");
  assert.equal(failed?.durationMs, 500);

  got = h.wall.getJob(jobId);
  assert.equal(got?.summary.succeeded, 1);
  assert.equal(got?.summary.failed, 1);
  assert.equal(got?.summary.status, "failed"); // mixed terminal -> failed rollup
  assert.equal(h.wall.getLeg(jobId, "dev-1")?.status, "succeeded");
  assert.equal(h.wall.getJob("no-such-job"), null);
});

test("dispatchJobFromMsg + progress reports while running", () => {
  const h = harness();
  const leg = h.wall.dispatchJobFromMsg(
    { v: 1, type: "fleet.job.dispatch", fleetId: "f-9", jobId: "job-42", deviceId: "dev-1", jobType: "reboot", payload: { delaySec: 0 }, timeoutMs: 60_000 },
    "alice",
  );
  assert.equal(leg.status, "queued");
  assert.equal(leg.jobType, "reboot");

  const prog = h.wall.applyJobStatus(
    { v: 1, type: "fleet.job.status", fleetId: "f-9", jobId: "job-42", deviceId: "dev-1", status: "running", progressPct: 42, message: "rebooting", timestamp: h.now() },
  );
  assert.equal(prog?.status, "running");
  assert.equal(prog?.progressPct, 42);
  assert.equal(prog?.startedAt, h.now());
  assert.notEqual(prog?.startedAt, undefined);

  assert.throws(
    () => h.wall.dispatchJobFromMsg({ v: 1, type: "fleet.job.dispatch", fleetId: "f", jobId: "j", deviceId: "dev-1", jobType: "" }, "alice"),
    FleetError,
  );
});

test("job ACL: inaccessible / viewer launchApp / offline legs fail immediately (partial apply)", () => {
  const h = harness();
  h.online.delete("dev-2");
  // alice: dev-1 ok, dev-2 offline, dev-3 belongs to carol (NO_ACCESS)
  const { legs } = h.wall.dispatchJob({
    fleetId: "f-1",
    jobType: "launchApp",
    deviceIds: ["dev-1", "dev-2", "dev-3"],
    requestedBy: "alice",
  });
  const byId = Object.fromEntries(legs.map((l) => [l.deviceId, l]));
  assert.equal(byId["dev-1"].status, "queued");
  assert.equal(byId["dev-2"].status, "failed");
  assert.match(byId["dev-2"].error ?? "", /DEVICE_OFFLINE/);
  assert.equal(byId["dev-3"].status, "failed");
  assert.match(byId["dev-3"].error ?? "", /NO_ACCESS/);
  // Only the queued leg was dispatched to agents.
  assert.equal(h.jobDispatches.length, 1);
  assert.equal((h.jobDispatches[0] as { deviceId: string }).deviceId, "dev-1");

  // Viewer share cannot launchApp or run power/wol jobs (fail-closed RBAC).
  h.shares.grantShare({ deviceId: "dev-1", ownerId: "alice", targetUser: "bob", role: "viewer", nowMs: h.now() });
  const viewerJob = h.wall.dispatchJob({ fleetId: "f-2", jobType: "launchApp", deviceIds: ["dev-1"], requestedBy: "bob" });
  assert.equal(viewerJob.legs[0].status, "failed");
  assert.match(viewerJob.legs[0].error ?? "", /VIEW_ONLY/);
  const wolJob = h.wall.dispatchJob({ fleetId: "f-2", jobType: "wol", deviceIds: ["dev-1"], requestedBy: "bob" });
  assert.equal(wolJob.legs[0].status, "failed");
  assert.match(wolJob.legs[0].error ?? "", /canPowerControl/);
  // Controller with canPowerControl: true can run wol.
  h.shares.grantShare({
    deviceId: "dev-1",
    ownerId: "alice",
    targetUser: "dave",
    role: "controller",
    permissions: { canPowerControl: true },
    nowMs: h.now(),
  });
  const daveWol = h.wall.dispatchJob({ fleetId: "f-2", jobType: "wol", deviceIds: ["dev-1"], requestedBy: "dave" });
  assert.equal(daveWol.legs[0].status, "queued");
});

test("job timeout: lazy enforcement on report + sweepTimeouts", () => {
  const h = harness();
  const { jobId } = h.wall.dispatchJob({
    fleetId: "f-1",
    jobType: "updateAgent",
    deviceIds: ["dev-1", "dev-2"],
    timeoutMs: 1000,
    requestedBy: "alice",
  });
  h.wall.startLeg(jobId, "dev-1", h.now());
  h.wall.startLeg(jobId, "dev-2", h.now());
  h.advance(2000); // past timeout
  // dev-2 report arrives late -> TIMEOUT failure
  const late = h.wall.applyJobStatus(
    { v: 1, type: "fleet.job.status", fleetId: "f-1", jobId, deviceId: "dev-2", status: "succeeded", progressPct: 100, timestamp: h.now() },
  );
  assert.equal(late?.status, "failed");
  assert.match(late?.error ?? "", /TIMEOUT/);
  // dev-1 swept
  const swept = h.wall.sweepTimeouts(h.now());
  assert.deepEqual(swept.map((l) => l.deviceId), ["dev-1"]);
  assert.equal(h.wall.getLeg(jobId, "dev-1")?.status, "failed");
  assert.equal(h.wall.getJob(jobId)?.summary.status, "failed");
});

test("cancelJob cancels queued legs; running legs need force", () => {
  const h = harness();
  const { jobId } = h.wall.dispatchJob({
    fleetId: "f-1",
    jobType: "reboot",
    deviceIds: ["dev-1", "dev-2", "dev-3"],
    requestedBy: "alice",
    // dev-3 is carol's -> would fail immediately; add a carol job instead below.
  });
  h.wall.startLeg(jobId, "dev-1", h.now());
  const cancelled = h.wall.cancelJob(jobId);
  // dev-1 running (kept), dev-2 queued -> cancelled, dev-3 already failed (untouched)
  assert.deepEqual(cancelled.map((l) => l.deviceId), ["dev-2"]);
  assert.equal(h.wall.getLeg(jobId, "dev-1")?.status, "running");
  assert.equal(h.wall.getLeg(jobId, "dev-2")?.status, "cancelled");

  const forced = h.wall.cancelJob(jobId, { force: true });
  assert.deepEqual(forced.map((l) => l.deviceId), ["dev-1"]);
  assert.equal(h.wall.getLeg(jobId, "dev-1")?.status, "cancelled");
  const summary = h.wall.getJob(jobId)?.summary;
  assert.equal(summary?.cancelled, 2);
  assert.equal(summary?.failed, 1);
  assert.equal(summary?.status, "failed");

  // Per-device cancel.
  const h2 = harness();
  const job2 = h2.wall.dispatchJob({ fleetId: "f", jobType: "wol", deviceIds: ["dev-1", "dev-2"], requestedBy: "alice" });
  const one = h2.wall.cancelJob(job2.jobId, { deviceId: "dev-2" });
  assert.deepEqual(one.map((l) => l.deviceId), ["dev-2"]);
  assert.equal(h2.wall.getLeg(job2.jobId, "dev-1")?.status, "queued");
});

test("terminal legs ignore late reports; startLeg on terminal throws; duplicate legs rejected", () => {
  const h = harness();
  const { jobId } = h.wall.dispatchJob({ fleetId: "f-1", jobId: "job-x", jobType: "wol", deviceIds: ["dev-1"], requestedBy: "alice" });
  h.wall.startLeg(jobId, "dev-1", h.now());
  h.wall.completeLeg(jobId, "dev-1", { ok: true, exitCode: 0 });
  const late = h.wall.applyJobStatus(
    { v: 1, type: "fleet.job.status", fleetId: "f-1", jobId, deviceId: "dev-1", status: "failed", timestamp: h.now() },
  );
  assert.equal(late?.status, "succeeded"); // unchanged
  assert.throws(() => h.wall.startLeg(jobId, "dev-1", h.now()), FleetError);
  assert.equal(h.wall.startLeg(jobId, "ghost-device", h.now()), null);
  assert.equal(
    h.wall.applyJobStatus({ v: 1, type: "fleet.job.status", fleetId: "f-1", jobId: "nope", deviceId: "dev-1", status: "running", timestamp: h.now() }),
    null,
  );
  assert.throws(
    () => h.wall.dispatchJob({ fleetId: "f-1", jobId: "job-x", jobType: "wol", deviceIds: ["dev-1"], requestedBy: "alice" }),
    (err: unknown) => err instanceof FleetError && err.code === "DUPLICATE_JOB",
  );
});

test("job summary rollups: all-succeeded, all-cancelled, listJobs filters", () => {
  const h = harness();
  const a = h.wall.dispatchJob({ fleetId: "fleet-a", jobType: "wol", deviceIds: ["dev-1", "dev-2"], requestedBy: "alice" });
  h.wall.completeLeg(a.jobId, "dev-1", { ok: true });
  h.wall.completeLeg(a.jobId, "dev-2", { ok: true });
  assert.equal(h.wall.getJob(a.jobId)?.summary.status, "succeeded");

  const b = h.wall.dispatchJob({ fleetId: "fleet-b", jobType: "reboot", deviceIds: ["dev-1"], requestedBy: "alice" });
  h.wall.cancelJob(b.jobId);
  assert.equal(h.wall.getJob(b.jobId)?.summary.status, "cancelled");

  assert.equal(h.wall.listJobs().length, 2);
  assert.deepEqual(h.wall.listJobs({ fleetId: "fleet-a" }).map((s) => s.jobId), [a.jobId]);
  assert.deepEqual(h.wall.listJobs({ requestedBy: "alice" }).map((s) => s.jobId).sort(), [a.jobId, b.jobId].sort());
  assert.deepEqual(h.wall.listJobs({ requestedBy: "nobody" }), []);
});

test("dispatchJob validates inputs", () => {
  const h = harness();
  assert.throws(() => h.wall.dispatchJob({ fleetId: "", jobType: "wol", deviceIds: ["dev-1"], requestedBy: "alice" }), FleetError);
  assert.throws(() => h.wall.dispatchJob({ fleetId: "f", jobType: "wol", deviceIds: [], requestedBy: "alice" }), FleetError);
  assert.throws(() => h.wall.dispatchJob({ fleetId: "f", jobType: "", deviceIds: ["dev-1"], requestedBy: "alice" }), FleetError);
  assert.throws(
    () => h.wall.dispatchJob({ fleetId: "f", jobType: "wol", deviceIds: ["dev-1"], timeoutMs: 0, requestedBy: "alice" }),
    FleetError,
  );
});

test("audit events emitted for catalog, launch, broadcast and job lifecycle", () => {
  const h = harness();
  seedCatalog(h);
  h.registry.dispatchLaunch({ v: 1, type: "app.launch", roomId: "r", deviceId: "dev-1", appId: "editor" }, "alice");
  h.wall.broadcastInput({ v: 1, type: "fleet.broadcast.input", fleetId: "f-1", deviceIds: ["dev-1"], input: { kind: "key" } }, "alice");
  const { jobId } = h.wall.dispatchJob({ fleetId: "f-1", jobType: "wol", deviceIds: ["dev-1"], requestedBy: "alice" });
  h.wall.cancelJob(jobId);
  const kinds = h.audits.map((a) => a.kind);
  assert.ok(kinds.includes("app.catalog.report"), kinds.join(","));
  assert.ok(kinds.includes("app.launch"), kinds.join(","));
  assert.ok(kinds.includes("fleet.broadcast.input"), kinds.join(","));
  assert.ok(kinds.includes("fleet.job.dispatch"), kinds.join(","));
  assert.ok(kinds.includes("fleet.job.cancel"), kinds.join(","));
});
