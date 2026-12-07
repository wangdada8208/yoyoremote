/**
 * v6 UU 会话安全与接管策略引擎测试。
 *
 * 覆盖：被控开关门控、活跃会话接管/加入冲突、scrypt 解锁凭据（不存明文、
 * 5 次锁定）、定时电源任务生命周期。
 *
 * Run via: node --test test/v6-session-policy.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionPolicyEngine } from "../packages/server/src/session-policy.ts";

test("default policy allows remote control and takeover", () => {
  const engine = new SessionPolicyEngine();
  const policy = engine.getPolicy("dev-1");
  assert.equal(policy.allowRemoteControl, true);
  assert.equal(policy.requireUnlockPin, false);
  assert.equal(policy.allowTakeover, true);
});

test("allowRemoteControl: false blocks join with 该设备未开启被控功能", () => {
  const engine = new SessionPolicyEngine();
  engine.updatePolicy("dev-2", { allowRemoteControl: false });

  const decision = engine.canJoinDevice("dev-2", { hasActiveRoom: false });
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, "REMOTE_DISABLED");
  assert.equal(decision.message, "该设备未开启被控功能");

  // 即使请求接管也不能绕过被控开关。
  const takeover = engine.canJoinDevice("dev-2", { hasActiveRoom: true, takeover: true });
  assert.equal(takeover.allowed, false);
  assert.equal(takeover.code, "REMOTE_DISABLED");
});

test("active room blocks plain join with 当前设备正在被控中，接管设备后可进行远控", () => {
  const engine = new SessionPolicyEngine();
  const decision = engine.canJoinDevice("dev-3", { hasActiveRoom: true });
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, "DEVICE_BUSY");
  assert.equal(decision.message, "当前设备正在被控中，接管设备后可进行远控");
});

test("joinExisting: true is allowed while a room is active", () => {
  const engine = new SessionPolicyEngine();
  const decision = engine.canJoinDevice("dev-4", { hasActiveRoom: true, joinExisting: true });
  assert.equal(decision.allowed, true);
});

test("takeover: true allowed when allowTakeover is true", () => {
  const engine = new SessionPolicyEngine();
  const decision = engine.canJoinDevice("dev-5", { hasActiveRoom: true, takeover: true });
  assert.equal(decision.allowed, true);
});

test("takeover: true rejected with 该设备不允许强制接管 when allowTakeover is false", () => {
  const engine = new SessionPolicyEngine();
  engine.updatePolicy("dev-6", { allowTakeover: false });
  const decision = engine.canJoinDevice("dev-6", { hasActiveRoom: true, takeover: true });
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, "TAKEOVER_DENIED");
  assert.equal(decision.message, "该设备不允许强制接管");
});

test("setUnlockCredential never stores plaintext; verify accepts exact password", () => {
  const engine = new SessionPolicyEngine();
  const secret = "hunter2-secret-密码";
  engine.setUnlockCredential("dev-7", secret);

  const policy = engine.getPolicy("dev-7");
  assert.equal(policy.requireUnlockPin, true);
  assert.ok(policy.unlockPinHash && policy.unlockPinHash.length > 0);
  assert.ok(policy.unlockPinSalt && policy.unlockPinSalt.length > 0);
  // 存储中绝不出现明文。
  const serialized = JSON.stringify(policy);
  assert.equal(serialized.includes(secret), false);
  assert.equal(policy.unlockPinHash!.includes(secret), false);
  assert.equal(policy.unlockPinSalt!.includes(secret), false);

  const result = engine.verifyUnlockCredential("dev-7", secret);
  assert.equal(result.ok, true);
  assert.equal(result.message, "验证成功将解锁被控端");
});

test("verifyUnlockCredential rejects wrong password with 密码错误，请重新输入", () => {
  const engine = new SessionPolicyEngine();
  engine.setUnlockCredential("dev-8", "correct-password");
  const result = engine.verifyUnlockCredential("dev-8", "wrong-password");
  assert.equal(result.ok, false);
  assert.equal(result.message, "密码错误，请重新输入");
});

test("5 wrong attempts trigger lockout 验证失败次数过多，请稍后重试", () => {
  const engine = new SessionPolicyEngine();
  engine.setUnlockCredential("dev-9", "real-password");

  // 前 4 次失败返回普通错误文案。
  for (let i = 0; i < 4; i++) {
    const r = engine.verifyUnlockCredential("dev-9", `bad-${i}`);
    assert.equal(r.ok, false);
    assert.equal(r.message, "密码错误，请重新输入");
  }
  // 第 5 次失败触发临时锁定文案。
  const fifth = engine.verifyUnlockCredential("dev-9", "bad-4");
  assert.equal(fifth.ok, false);
  assert.equal(fifth.message, "验证失败次数过多，请稍后重试");

  // 锁定期间即使输入正确密码也被拒绝。
  const locked = engine.verifyUnlockCredential("dev-9", "real-password");
  assert.equal(locked.ok, false);
  assert.equal(locked.message, "验证失败次数过多，请稍后重试");
});

test("schedulePower + getScheduledPower + cancelPower lifecycle", () => {
  const engine = new SessionPolicyEngine();
  const now = 1_700_000_000_000;

  // 初始无任务。
  assert.equal(engine.getScheduledPower("dev-10"), null);
  const cancelMissing = engine.cancelPower("dev-10");
  assert.equal(cancelMissing.cancelled, false);
  assert.equal(cancelMissing.message, "当前无定时电源任务");

  // 排程定时关机。
  const job = engine.schedulePower("dev-10", "shutdown", 30, "controller-1", now);
  assert.equal(job.deviceId, "dev-10");
  assert.equal(job.action, "shutdown");
  assert.equal(job.scheduledAtMs, now);
  assert.equal(job.executeAtMs, now + 30 * 60_000);
  assert.equal(job.createdBy, "controller-1");

  const fetched = engine.getScheduledPower("dev-10");
  assert.ok(fetched);
  assert.equal(fetched!.executeAtMs, job.executeAtMs);

  // 取消成功。
  const cancelled = engine.cancelPower("dev-10");
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.message, "已取消定时关机");
  assert.equal(engine.getScheduledPower("dev-10"), null);

  // 再取消一次回到无任务提示。
  const again = engine.cancelPower("dev-10");
  assert.equal(again.cancelled, false);
  assert.equal(again.message, "当前无定时电源任务");
});
