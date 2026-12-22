/**
 * YoYoRemote v6 — UU 会话安全与接管策略引擎
 *
 * 零外部依赖的服务器端策略引擎，1:1 对齐 UU 远程的会话安全行为：
 *
 *  - 每台设备的被控开关（`allowRemoteControl`）：关闭时任何控制端都无法
 *    接入该设备（UU 的「允许远程控制」开关）。
 *  - 会话冲突门控（`canJoinDevice`）：设备已有活跃远控房间时，普通接入被
 *    拒绝并提示「当前设备正在被控中，接管设备后可进行远控」；控制端可显式
 *    选择 `joinExisting`（加入现有会话）或 `takeover`（强制接管），后者受
 *    被控端 `allowTakeover` 约束。
 *  - 解锁凭据（`setUnlockCredential` / `verifyUnlockCredential`）：被控端可
 *    设置解锁密码，服务端用 `node:crypto` 的 `scryptSync` + 16 字节随机盐
 *    存哈希（绝不存明文），验证走 `timingSafeEqual` 常数时间比较，并复刻 UU
 *    的 5 次错误临时锁定体验与中文文案。
 *  - 定时电源任务（`schedulePower` / `cancelPower`）：被控端定时关机/重启/
 *    睡眠的排程与取消，取消文案与 UU 一致（「已取消定时关机」）。
 */

import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/** 单台设备的被控安全策略。 */
export interface DeviceSecurityPolicy {
  /** 是否允许远程控制（被控总开关，默认 true）。 */
  allowRemoteControl: boolean;
  /** 解锁远控前是否要求输入解锁凭据（默认 false；设置密码后自动置 true）。 */
  requireUnlockPin: boolean;
  /** 是否允许其他控制端强制接管当前会话（默认 true）。 */
  allowTakeover: boolean;
  /** scrypt 哈希（hex），仅在 `requireUnlockPin` 时存在；绝不存明文。 */
  unlockPinHash?: string;
  /** 16 字节随机盐（hex），仅在 `requireUnlockPin` 时存在。 */
  unlockPinSalt?: string;
}

/** 一条已排程的定时电源任务。 */
export interface ScheduledPowerJob {
  /** 目标被控端设备 id。 */
  deviceId: string;
  /** 电源动作。 */
  action: "shutdown" | "restart" | "sleep";
  /** 排程时刻（毫秒时间戳，= 调用时刻）。 */
  scheduledAtMs: number;
  /** 实际执行时刻（毫秒时间戳）= scheduledAtMs + afterMinutes * 60_000。 */
  executeAtMs: number;
  /** 创建者（控制端标识，如账号 id）。 */
  createdBy: string;
}

/** `canJoinDevice` 的机器可读错误码。 */
export type JoinDenialCode = "REMOTE_DISABLED" | "DEVICE_BUSY" | "TAKEOVER_DENIED";

/** `canJoinDevice` 的入参。 */
export interface JoinOptions {
  /** 该设备当前是否已有活跃远控房间。 */
  hasActiveRoom: boolean;
  /** 控制端是否请求强制接管。 */
  takeover?: boolean;
  /** 控制端是否加入现有会话。 */
  joinExisting?: boolean;
}

/** `canJoinDevice` 的结果。 */
export interface JoinDecision {
  allowed: boolean;
  code?: JoinDenialCode;
  message?: string;
}

/** `verifyUnlockCredential` 的结果。 */
export interface UnlockVerdict {
  ok: boolean;
  message: string;
}

/** 持久化的单设备失败计数与锁定状态。 */
export interface SessionPolicyAttemptRecord {
  deviceId: string;
  failed: number;
  lockedUntilMs: number;
}

/** `SessionPolicyEngine` 的可持久化快照（绝不含明文解锁凭据）。 */
export interface SessionPolicySnapshot {
  version: 1;
  policies: Array<{ deviceId: string; policy: DeviceSecurityPolicy }>;
  attempts: SessionPolicyAttemptRecord[];
  powerJobs: ScheduledPowerJob[];
}

/** `SessionPolicyEngine` 构造选项。 */
export interface SessionPolicyEngineOptions {
  /** 每次策略/凭据/锁定/电源任务状态变更时触发（importSnapshot 不触发）。 */
  onChange?: () => void;
}

const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SALT_BYTES = 16;
/** UU 复刻：连续 5 次验证失败触发临时锁定。 */
const MAX_FAILED_ATTEMPTS = 5;
/** 临时锁定时长（毫秒）。 */
const LOCKOUT_DURATION_MS = 60_000;

const MSG_TOO_MANY_FAILURES = "验证失败次数过多，请稍后重试";
const MSG_SUCCESS_UNLOCKS = "验证成功将解锁被控端";
const MSG_WRONG_PASSWORD = "密码错误，请重新输入";
const MSG_CANCELLED = "已取消定时关机";
const MSG_NO_POWER_JOB = "当前无定时电源任务";
const MSG_NOT_SET = "该设备未设置解锁凭据";

/** 每设备的验证失败计数与锁定状态（引擎内部）。 */
interface AttemptState {
  failed: number;
  lockedUntilMs: number;
}

function defaultPolicy(): DeviceSecurityPolicy {
  return {
    allowRemoteControl: true,
    requireUnlockPin: false,
    allowTakeover: true,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * v6 会话安全与接管策略引擎：per-device 策略、接管冲突门控、scrypt 解锁
 * 验证与定时电源任务的唯一事实来源。
 */
export class SessionPolicyEngine {
  private readonly policies = new Map<string, DeviceSecurityPolicy>();
  private readonly attempts = new Map<string, AttemptState>();
  private readonly powerJobs = new Map<string, ScheduledPowerJob>();
  private onChange?: () => void;

  constructor(opts: SessionPolicyEngineOptions = {}) {
    this.onChange = opts.onChange;
  }

  /** 注册或替换状态变更回调（用于持久化协调器挂载）。 */
  setOnChange(cb: (() => void) | undefined): void {
    this.onChange = cb;
  }

  private notifyChange(): void {
    this.onChange?.();
  }

  /** 读取设备策略；未配置过的设备返回默认策略（不持久化占位）。 */
  getPolicy(deviceId: string): DeviceSecurityPolicy {
    const stored = this.policies.get(deviceId);
    return stored ? { ...stored } : defaultPolicy();
  }

  /** 增量更新策略布尔开关；返回更新后的完整策略快照。 */
  updatePolicy(
    deviceId: string,
    patch: Partial<Pick<DeviceSecurityPolicy, "allowRemoteControl" | "requireUnlockPin" | "allowTakeover">>,
  ): DeviceSecurityPolicy {
    const current = this.policies.get(deviceId) ?? defaultPolicy();
    const next: DeviceSecurityPolicy = { ...current };
    if (patch.allowRemoteControl !== undefined) next.allowRemoteControl = patch.allowRemoteControl;
    if (patch.requireUnlockPin !== undefined) next.requireUnlockPin = patch.requireUnlockPin;
    if (patch.allowTakeover !== undefined) next.allowTakeover = patch.allowTakeover;
    this.policies.set(deviceId, next);
    this.notifyChange();
    return { ...next };
  }

  /**
   * 为设备设置解锁凭据：生成 16 字节随机盐，`scryptSync` 存哈希，
   * 明文永不落盘，并自动置 `requireUnlockPin = true`。
   */
  setUnlockCredential(deviceId: string, plaintextPinOrPassword: string): void {
    if (typeof plaintextPinOrPassword !== "string" || plaintextPinOrPassword.length === 0) {
      throw new Error("解锁凭据不能为空");
    }
    const salt = randomBytes(SALT_BYTES);
    const hash = scryptSync(plaintextPinOrPassword, salt, SCRYPT_KEYLEN, { maxmem: SCRYPT_MAXMEM });
    const policy = this.policies.get(deviceId) ?? defaultPolicy();
    policy.unlockPinSalt = salt.toString("hex");
    policy.unlockPinHash = hash.toString("hex");
    policy.requireUnlockPin = true;
    this.policies.set(deviceId, policy);
    // 重设凭据视为身份变更，清零历史失败计数。
    this.attempts.delete(deviceId);
    this.notifyChange();
  }

  /**
   * 常数时间验证解锁凭据。复刻 UU 文案：
   *  - 成功：`验证成功将解锁被控端`
   *  - 失败：`密码错误，请重新输入`
   *  - 连续 5 次失败：`验证失败次数过多，请稍后重试`（临时锁定）
   */
  verifyUnlockCredential(deviceId: string, candidate: string): UnlockVerdict {
    const policy = this.policies.get(deviceId);
    if (!policy || !policy.unlockPinHash || !policy.unlockPinSalt) {
      return { ok: false, message: MSG_NOT_SET };
    }

    const hadAttempt = this.attempts.has(deviceId);
    const attempt = this.attempts.get(deviceId) ?? { failed: 0, lockedUntilMs: 0 };
    const now = Date.now();
    if (attempt.lockedUntilMs > now) {
      return { ok: false, message: MSG_TOO_MANY_FAILURES };
    }
    // 锁定窗口已过则重置计数。
    if (attempt.lockedUntilMs !== 0 && attempt.lockedUntilMs <= now) {
      attempt.failed = 0;
      attempt.lockedUntilMs = 0;
    }

    const expected = Buffer.from(policy.unlockPinHash, "hex");
    const candidateHash = scryptSync(candidate, Buffer.from(policy.unlockPinSalt, "hex"), expected.length, {
      maxmem: SCRYPT_MAXMEM,
    });
    const ok = expected.length === candidateHash.length && timingSafeEqual(expected, candidateHash);

    if (ok) {
      if (hadAttempt) {
        this.attempts.delete(deviceId);
        this.notifyChange();
      }
      return { ok: true, message: MSG_SUCCESS_UNLOCKS };
    }

    attempt.failed += 1;
    if (attempt.failed >= MAX_FAILED_ATTEMPTS) {
      attempt.failed = 0;
      attempt.lockedUntilMs = now + LOCKOUT_DURATION_MS;
      this.attempts.set(deviceId, attempt);
      this.notifyChange();
      return { ok: false, message: MSG_TOO_MANY_FAILURES };
    }
    this.attempts.set(deviceId, attempt);
    this.notifyChange();
    return { ok: false, message: MSG_WRONG_PASSWORD };
  }

  /**
   * 门控控制端接入：被控开关关闭 → `REMOTE_DISABLED`；已有活跃房间且既非
   * `joinExisting` 也非 `takeover` → `DEVICE_BUSY`；请求接管但被控端
   * `allowTakeover` 为 false → `TAKEOVER_DENIED`；其余放行。
   */
  canJoinDevice(deviceId: string, opts: JoinOptions): JoinDecision {
    const policy = this.getPolicy(deviceId);
    if (!policy.allowRemoteControl) {
      return { allowed: false, code: "REMOTE_DISABLED", message: "该设备未开启被控功能" };
    }
    if (opts.hasActiveRoom && !opts.joinExisting && !opts.takeover) {
      return { allowed: false, code: "DEVICE_BUSY", message: "当前设备正在被控中，接管设备后可进行远控" };
    }
    if (opts.hasActiveRoom && opts.takeover && !policy.allowTakeover) {
      return { allowed: false, code: "TAKEOVER_DENIED", message: "该设备不允许强制接管" };
    }
    return { allowed: true };
  }

  /** 排程一次定时电源动作；同一设备重复排程会覆盖旧任务。 */
  schedulePower(
    deviceId: string,
    action: "shutdown" | "restart" | "sleep",
    afterMinutes: number,
    createdBy: string,
    now: number = Date.now(),
  ): ScheduledPowerJob {
    if (!Number.isFinite(afterMinutes) || afterMinutes <= 0) {
      throw new Error("afterMinutes 必须为正数");
    }
    const job: ScheduledPowerJob = {
      deviceId,
      action,
      scheduledAtMs: now,
      executeAtMs: now + Math.round(afterMinutes * 60_000),
      createdBy,
    };
    this.powerJobs.set(deviceId, job);
    this.notifyChange();
    return { ...job };
  }

  /** 取消设备当前的定时电源任务；无任务时返回 UU 同款提示。 */
  cancelPower(deviceId: string): { cancelled: boolean; message: string } {
    if (!this.powerJobs.has(deviceId)) {
      return { cancelled: false, message: MSG_NO_POWER_JOB };
    }
    this.powerJobs.delete(deviceId);
    this.notifyChange();
    return { cancelled: true, message: MSG_CANCELLED };
  }

  /** 查询设备当前的定时电源任务；无任务返回 null。 */
  getScheduledPower(deviceId: string): ScheduledPowerJob | null {
    const job = this.powerJobs.get(deviceId);
    return job ? { ...job } : null;
  }

  /**
   * 导出可持久化快照（深拷贝）：包含每设备策略、scrypt PIN 哈希与盐、
   * 活跃锁定/失败计数与定时电源任务。绝不写出任何明文解锁凭据。
   */
  exportSnapshot(): SessionPolicySnapshot {
    const policies: Array<{ deviceId: string; policy: DeviceSecurityPolicy }> = [];
    for (const [deviceId, p] of this.policies.entries()) {
      const cleanPolicy: DeviceSecurityPolicy = {
        allowRemoteControl: p.allowRemoteControl,
        requireUnlockPin: p.requireUnlockPin,
        allowTakeover: p.allowTakeover,
      };
      if (typeof p.unlockPinHash === "string" && p.unlockPinHash.length > 0) {
        cleanPolicy.unlockPinHash = p.unlockPinHash;
      }
      if (typeof p.unlockPinSalt === "string" && p.unlockPinSalt.length > 0) {
        cleanPolicy.unlockPinSalt = p.unlockPinSalt;
      }
      policies.push({ deviceId, policy: cleanPolicy });
    }
    const attempts: SessionPolicyAttemptRecord[] = Array.from(this.attempts.entries(), ([deviceId, a]) => ({
      deviceId,
      failed: a.failed,
      lockedUntilMs: a.lockedUntilMs,
    }));
    const powerJobs: ScheduledPowerJob[] = Array.from(this.powerJobs.values(), (j) => ({ ...j }));
    return { version: 1, policies, attempts, powerJobs };
  }

  /**
   * 导入持久化快照（整体替换当前引擎状态，不触发 `onChange`）。
   * 采用 fail-closed 严格校验：快照结构或字段类型损坏时直接抛错，
   * 绝不静默回退到宽松默认策略。
   */
  importSnapshot(snapshot: SessionPolicySnapshot): void {
    if (!isPlainObject(snapshot)) {
      throw new Error("[session-policy] corrupt snapshot: expected an object");
    }
    if (snapshot.version !== 1) {
      throw new Error(`[session-policy] corrupt snapshot: unsupported version ${String(snapshot.version)}`);
    }
    if (!Array.isArray(snapshot.policies)) {
      throw new Error("[session-policy] corrupt snapshot: policies must be an array");
    }
    if (!Array.isArray(snapshot.attempts)) {
      throw new Error("[session-policy] corrupt snapshot: attempts must be an array");
    }
    if (!Array.isArray(snapshot.powerJobs)) {
      throw new Error("[session-policy] corrupt snapshot: powerJobs must be an array");
    }

    const nextPolicies = new Map<string, DeviceSecurityPolicy>();
    for (const entry of snapshot.policies) {
      if (!isPlainObject(entry) || typeof entry.deviceId !== "string" || entry.deviceId.length === 0 || !isPlainObject(entry.policy)) {
        throw new Error("[session-policy] corrupt snapshot: invalid policy entry");
      }
      const p = entry.policy;
      if (
        typeof p.allowRemoteControl !== "boolean" ||
        typeof p.requireUnlockPin !== "boolean" ||
        typeof p.allowTakeover !== "boolean"
      ) {
        throw new Error(`[session-policy] corrupt snapshot: invalid policy flags for device ${entry.deviceId}`);
      }
      if (p.unlockPinHash !== undefined && typeof p.unlockPinHash !== "string") {
        throw new Error(`[session-policy] corrupt snapshot: invalid unlockPinHash for device ${entry.deviceId}`);
      }
      if (p.unlockPinSalt !== undefined && typeof p.unlockPinSalt !== "string") {
        throw new Error(`[session-policy] corrupt snapshot: invalid unlockPinSalt for device ${entry.deviceId}`);
      }
      const clean: DeviceSecurityPolicy = {
        allowRemoteControl: p.allowRemoteControl,
        requireUnlockPin: p.requireUnlockPin,
        allowTakeover: p.allowTakeover,
        ...(typeof p.unlockPinHash === "string" && p.unlockPinHash.length > 0 ? { unlockPinHash: p.unlockPinHash } : {}),
        ...(typeof p.unlockPinSalt === "string" && p.unlockPinSalt.length > 0 ? { unlockPinSalt: p.unlockPinSalt } : {}),
      };
      nextPolicies.set(entry.deviceId, clean);
    }

    const nextAttempts = new Map<string, AttemptState>();
    for (const a of snapshot.attempts) {
      if (
        !isPlainObject(a) ||
        typeof a.deviceId !== "string" ||
        a.deviceId.length === 0 ||
        typeof a.failed !== "number" ||
        !Number.isFinite(a.failed) ||
        a.failed < 0 ||
        typeof a.lockedUntilMs !== "number" ||
        !Number.isFinite(a.lockedUntilMs) ||
        a.lockedUntilMs < 0
      ) {
        throw new Error("[session-policy] corrupt snapshot: invalid attempt entry");
      }
      nextAttempts.set(a.deviceId, { failed: Math.floor(a.failed), lockedUntilMs: a.lockedUntilMs });
    }

    const nextPowerJobs = new Map<string, ScheduledPowerJob>();
    for (const j of snapshot.powerJobs) {
      if (
        !isPlainObject(j) ||
        typeof j.deviceId !== "string" ||
        j.deviceId.length === 0 ||
        (j.action !== "shutdown" && j.action !== "restart" && j.action !== "sleep") ||
        typeof j.scheduledAtMs !== "number" ||
        !Number.isFinite(j.scheduledAtMs) ||
        typeof j.executeAtMs !== "number" ||
        !Number.isFinite(j.executeAtMs) ||
        typeof j.createdBy !== "string"
      ) {
        throw new Error("[session-policy] corrupt snapshot: invalid powerJob entry");
      }
      nextPowerJobs.set(j.deviceId, {
        deviceId: j.deviceId,
        action: j.action,
        scheduledAtMs: j.scheduledAtMs,
        executeAtMs: j.executeAtMs,
        createdBy: j.createdBy,
      });
    }

    this.policies.clear();
    for (const [k, v] of nextPolicies) this.policies.set(k, v);
    this.attempts.clear();
    for (const [k, v] of nextAttempts) this.attempts.set(k, v);
    this.powerJobs.clear();
    for (const [k, v] of nextPowerJobs) this.powerJobs.set(k, v);
  }
}
