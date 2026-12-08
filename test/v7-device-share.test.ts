/**
 * v7 多用户设备共享与细粒度权限引擎测试。
 *
 * 覆盖：controller/viewer 默认权限、自定义权限覆盖、自我共享拒绝、
 * (deviceId, targetUser) 幂等 upsert、TTL 过期（SHARE_EXPIRED 与列表过滤）、
 * 撤销授权（owner/target 可撤销、第三方拒绝）、canPerformAction 三方对照、
 * 快照导出/导入 round-trip。
 *
 * Run via: node --test test/v7-device-share.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DeviceShareEngine,
  type DeviceShareGrant,
} from "../packages/server/src/device-share.ts";

test("grant controller share applies controller defaults", () => {
  const engine = new DeviceShareEngine();
  const grant = engine.grantShare({
    deviceId: "dev-1",
    ownerId: "alice",
    targetUser: "bob",
    role: "controller",
    nowMs: 1000,
  });
  assert.equal(grant.role, "controller");
  assert.equal(grant.deviceId, "dev-1");
  assert.equal(grant.ownerId, "alice");
  assert.equal(grant.targetUser, "bob");
  assert.equal(grant.expiresAtMs, null);
  assert.equal(grant.createdAtMs, 1000);
  assert.match(grant.shareId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(grant.permissions, {
    canInput: true,
    canTransferFiles: true,
    canRunTerminal: true,
    canPowerControl: false,
    canAnnotate: true,
  });
});

test("grant viewer share applies viewer defaults", () => {
  const engine = new DeviceShareEngine();
  const grant = engine.grantShare({
    deviceId: "dev-2",
    ownerId: "alice",
    targetUser: "bob",
    role: "viewer",
    nowMs: 2000,
  });
  assert.equal(grant.role, "viewer");
  assert.deepEqual(grant.permissions, {
    canInput: false,
    canTransferFiles: false,
    canRunTerminal: false,
    canPowerControl: false,
    canAnnotate: true,
  });
});

test("custom permission overrides merge over role defaults", () => {
  const engine = new DeviceShareEngine();
  const grant = engine.grantShare({
    deviceId: "dev-3",
    ownerId: "alice",
    targetUser: "bob",
    role: "controller",
    permissions: { canPowerControl: true, canTransferFiles: false },
    nowMs: 3000,
  });
  assert.deepEqual(grant.permissions, {
    canInput: true,
    canTransferFiles: false,
    canRunTerminal: true,
    canPowerControl: true,
    canAnnotate: true,
  });

  const viewerGrant = engine.grantShare({
    deviceId: "dev-4",
    ownerId: "alice",
    targetUser: "carol",
    role: "viewer",
    permissions: { canInput: true, canAnnotate: false },
    nowMs: 3100,
  });
  assert.deepEqual(viewerGrant.permissions, {
    canInput: true,
    canTransferFiles: false,
    canRunTerminal: false,
    canPowerControl: false,
    canAnnotate: false,
  });
});

test("ttl sets expiresAtMs relative to nowMs; omitted ttl means never expires", () => {
  const engine = new DeviceShareEngine();
  const grant = engine.grantShare({
    deviceId: "dev-5",
    ownerId: "alice",
    targetUser: "bob",
    role: "viewer",
    ttlMs: 60_000,
    nowMs: 5000,
  });
  assert.equal(grant.expiresAtMs, 65_000);

  const forever = engine.grantShare({
    deviceId: "dev-6",
    ownerId: "alice",
    targetUser: "carol",
    role: "viewer",
    nowMs: 5000,
  });
  assert.equal(forever.expiresAtMs, null);
});

test("note is preserved when provided", () => {
  const engine = new DeviceShareEngine();
  const grant = engine.grantShare({
    deviceId: "dev-7",
    ownerId: "alice",
    targetUser: "bob",
    role: "viewer",
    note: "临时观看",
    nowMs: 1,
  });
  assert.equal(grant.note, "临时观看");
});

test("self-share is rejected with 不能将设备共享给自己", () => {
  const engine = new DeviceShareEngine();
  assert.throws(
    () =>
      engine.grantShare({
        deviceId: "dev-8",
        ownerId: "alice",
        targetUser: "alice",
        role: "controller",
      }),
    /不能将设备共享给自己/,
  );
});

test("re-granting same (deviceId, targetUser) upserts without duplicating", () => {
  const engine = new DeviceShareEngine();
  const first = engine.grantShare({
    deviceId: "dev-9",
    ownerId: "alice",
    targetUser: "bob",
    role: "viewer",
    ttlMs: 60_000,
    nowMs: 10_000,
  });
  const second = engine.grantShare({
    deviceId: "dev-9",
    ownerId: "alice",
    targetUser: "bob",
    role: "controller",
    permissions: { canPowerControl: true },
    ttlMs: 120_000,
    note: "升级为控制",
    nowMs: 20_000,
  });
  // Upsert 复用同一 shareId，不产生重复记录。
  assert.equal(second.shareId, first.shareId);
  assert.equal(second.role, "controller");
  assert.equal(second.permissions.canPowerControl, true);
  assert.equal(second.expiresAtMs, 140_000);
  assert.equal(second.note, "升级为控制");
  // 列表只有一条。
  const listed = engine.listSharedDevicesForUser("bob", 30_000);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.shareId, first.shareId);
});

test("upsert also works across different devices independently", () => {
  const engine = new DeviceShareEngine();
  engine.grantShare({ deviceId: "dev-a", ownerId: "alice", targetUser: "bob", role: "viewer" });
  engine.grantShare({ deviceId: "dev-b", ownerId: "alice", targetUser: "bob", role: "controller" });
  const listed = engine.listSharedDevicesForUser("bob");
  assert.equal(listed.length, 2);
  const roles = listed.map((g) => `${g.deviceId}:${g.role}`).sort();
  assert.deepEqual(roles, ["dev-a:viewer", "dev-b:controller"]);
});

test("expired grant returns SHARE_EXPIRED and is filtered out of listings", () => {
  const engine = new DeviceShareEngine();
  engine.grantShare({
    deviceId: "dev-10",
    ownerId: "alice",
    targetUser: "bob",
    role: "viewer",
    ttlMs: 100,
    nowMs: 1000,
  });
  // 未过期。
  const active = engine.getEffectiveAccess("dev-10", "bob", "alice", 1050);
  assert.equal(active.allowed, true);
  // 已过期。
  const expired = engine.getEffectiveAccess("dev-10", "bob", "alice", 1101);
  assert.equal(expired.allowed, false);
  assert.equal(expired.reason, "SHARE_EXPIRED");
  // 列表过滤掉过期授权。
  assert.equal(engine.listSharedDevicesForUser("bob", 1101).length, 0);
  // 从未授权的用户是 NO_ACCESS。
  const unknown = engine.getEffectiveAccess("dev-10", "carol", "alice", 1000);
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.reason, "NO_ACCESS");
});

test("owner always has full access regardless of grants", () => {
  const engine = new DeviceShareEngine();
  const access = engine.getEffectiveAccess("dev-11", "alice", "alice", 1);
  assert.equal(access.allowed, true);
  assert.equal(access.isOwner, true);
  assert.equal(access.role, "controller");
  assert.deepEqual(access.permissions, {
    canInput: true,
    canTransferFiles: true,
    canRunTerminal: true,
    canPowerControl: true,
    canAnnotate: true,
  });
  assert.equal(engine.canPerformAction("dev-11", "alice", "alice", "canPowerControl"), true);
});

test("revoke authorization: owner ok, targetUser ok, third-party rejected", () => {
  const engine = new DeviceShareEngine();
  const grant = engine.grantShare({
    deviceId: "dev-12",
    ownerId: "alice",
    targetUser: "bob",
    role: "viewer",
  });

  // 第三方无权撤销。
  const thirdParty = engine.revokeShare(grant.shareId, "mallory");
  assert.equal(thirdParty.ok, false);
  assert.equal(thirdParty.message, "无权撤销此共享");
  assert.equal(engine.listSharedDevicesForUser("bob").length, 1);

  // 被共享者本人可撤销。
  const byTarget = engine.revokeShare(grant.shareId, "bob");
  assert.equal(byTarget.ok, true);
  assert.equal(byTarget.message, "已取消设备共享");
  assert.equal(engine.listSharesByDevice("dev-12").length, 0);

  // 再撤销不存在的记录。
  const again = engine.revokeShare(grant.shareId, "bob");
  assert.equal(again.ok, false);
  assert.equal(again.message, "共享记录不存在");

  // 所有者撤销路径。
  const grant2 = engine.grantShare({
    deviceId: "dev-13",
    ownerId: "alice",
    targetUser: "bob",
    role: "controller",
  });
  const byOwner = engine.revokeShare(grant2.shareId, "alice");
  assert.equal(byOwner.ok, true);
  assert.equal(byOwner.message, "已取消设备共享");
});

test("listSharesByDevice excludes expired grants", () => {
  const engine = new DeviceShareEngine();
  engine.grantShare({
    deviceId: "dev-14",
    ownerId: "alice",
    targetUser: "bob",
    role: "viewer",
    ttlMs: 50,
    nowMs: 1000,
  });
  engine.grantShare({
    deviceId: "dev-14",
    ownerId: "alice",
    targetUser: "carol",
    role: "controller",
    nowMs: 1000,
  });
  assert.equal(engine.listSharesByDevice("dev-14", 1010).length, 2);
  assert.equal(engine.listSharesByDevice("dev-14", 1060).length, 1);
  assert.equal(engine.listSharesByDevice("dev-14", 1060)[0]?.targetUser, "carol");
});

test("canPerformAction reflects owner vs controller vs viewer permissions", () => {
  const engine = new DeviceShareEngine();
  // 所有者：任何动作都放行。
  assert.equal(engine.canPerformAction("dev-15", "alice", "alice", "canPowerControl"), true);

  // 共享 controller：默认无电源控制，其余默认权限放行。
  engine.grantShare({
    deviceId: "dev-15",
    ownerId: "alice",
    targetUser: "bob",
    role: "controller",
  });
  assert.equal(engine.canPerformAction("dev-15", "bob", "alice", "canInput"), true);
  assert.equal(engine.canPerformAction("dev-15", "bob", "alice", "canTransferFiles"), true);
  assert.equal(engine.canPerformAction("dev-15", "bob", "alice", "canRunTerminal"), true);
  assert.equal(engine.canPerformAction("dev-15", "bob", "alice", "canAnnotate"), true);
  assert.equal(engine.canPerformAction("dev-15", "bob", "alice", "canPowerControl"), false);

  // 显式授予电源控制后放行。
  engine.grantShare({
    deviceId: "dev-16",
    ownerId: "alice",
    targetUser: "bob",
    role: "controller",
    permissions: { canPowerControl: true },
  });
  assert.equal(engine.canPerformAction("dev-16", "bob", "alice", "canPowerControl"), true);

  // 共享 viewer：仅标注放行，输入/文件/终端/电源均拒绝。
  engine.grantShare({
    deviceId: "dev-17",
    ownerId: "alice",
    targetUser: "bob",
    role: "viewer",
  });
  assert.equal(engine.canPerformAction("dev-17", "bob", "alice", "canAnnotate"), true);
  assert.equal(engine.canPerformAction("dev-17", "bob", "alice", "canInput"), false);
  assert.equal(engine.canPerformAction("dev-17", "bob", "alice", "canTransferFiles"), false);
  assert.equal(engine.canPerformAction("dev-17", "bob", "alice", "canRunTerminal"), false);
  assert.equal(engine.canPerformAction("dev-17", "bob", "alice", "canPowerControl"), false);

  // 无授权用户：全部拒绝。
  assert.equal(engine.canPerformAction("dev-17", "carol", "alice", "canAnnotate"), false);
});

test("exportSnapshot + importSnapshot round-trip preserves grants and access", () => {
  const engineA = new DeviceShareEngine();
  engineA.grantShare({
    deviceId: "dev-18",
    ownerId: "alice",
    targetUser: "bob",
    role: "controller",
    permissions: { canPowerControl: true },
    ttlMs: 3600_000,
    note: "协作",
    nowMs: 1000,
  });
  // 同一设备对另一用户独立建授权；对 bob 再授权则按 upsert 就地更新。
  engineA.grantShare({
    deviceId: "dev-18",
    ownerId: "alice",
    targetUser: "carol",
    role: "viewer",
    nowMs: 1000,
  });
  engineA.grantShare({
    deviceId: "dev-18",
    ownerId: "alice",
    targetUser: "bob",
    role: "viewer",
    nowMs: 2000,
  });

  const snapshot = engineA.exportSnapshot();
  assert.equal(snapshot.length, 2);

  const engineB = new DeviceShareEngine();
  engineB.importSnapshot(snapshot);

  assert.equal(engineB.listSharesByDevice("dev-18").length, 2);
  const bobAccess = engineB.getEffectiveAccess("dev-18", "bob", "alice", 3000);
  assert.equal(bobAccess.allowed, true);
  assert.equal(bobAccess.role, "viewer");
  assert.equal(bobAccess.permissions?.canInput, false);
  const carolAccess = engineB.getEffectiveAccess("dev-18", "carol", "alice", 3000);
  assert.equal(carolAccess.allowed, true);
  assert.equal(carolAccess.role, "viewer");
  assert.equal(carolAccess.permissions?.canInput, false);

  // 快照是深拷贝：修改导出中的权限不影响原引擎。
  const carolEntry = snapshot.find((g) => g.targetUser === "carol");
  assert.ok(carolEntry);
  carolEntry.permissions.canInput = true;
  assert.equal(engineA.getEffectiveAccess("dev-18", "carol", "alice", 3000)?.permissions?.canInput, false);
  // 导入后引擎使用快照中的值（深拷贝语义）。
  engineB.importSnapshot(snapshot);
  assert.equal(engineB.getEffectiveAccess("dev-18", "carol", "alice", 3000)?.permissions?.canInput, true);

  // importSnapshot 整体替换：空快照清空引擎。
  engineB.importSnapshot([]);
  assert.equal(engineB.listSharesByDevice("dev-18").length, 0);
});
