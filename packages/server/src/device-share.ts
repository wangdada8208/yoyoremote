/**
 * YoYoRemote v7 — 多用户设备共享与细粒度权限引擎
 *
 * 零外部依赖的服务器端共享引擎，1:1 对齐 UU 远程的 `/device/share/*` 与
 * `/device/controllable` 能力：
 *
 *  - 设备共享授权（`grantShare`）：设备所有者可将设备共享给其他用户，
 *    支持 `controller`（可控制）与 `viewer`（仅观看）两种角色，并可附加
 *    细粒度权限覆盖（输入、文件传输、终端、电源控制、标注）。
 *  - 自我共享拒绝：`ownerId === targetUser` 时抛错「不能将设备共享给自己」。
 *  - 幂等 Upsert：同一 `(deviceId, targetUser)` 的活跃授权会被就地更新
 *    （角色/权限/到期时间），不会产生重复记录。
 *  - TTL 到期（`expiresAtMs`）：过期授权自动从列表过滤，访问判定返回
 *    `SHARE_EXPIRED`。
 *  - 撤销授权（`revokeShare`）：仅设备所有者或被共享者可撤销，返回 UU 风格
 *    中文结果（「已取消设备共享」/「无权撤销此共享」/「共享记录不存在」）。
 *  - 有效访问（`getEffectiveAccess` / `canPerformAction`）：设备所有者永远
 *    拥有全部权限；被共享用户按授权角色与权限判定，未授权/已过期用户被拒绝。
 *  - 快照序列化（`exportSnapshot` / `importSnapshot`）：与持久化 Store 集成。
 */

import { randomUUID } from "node:crypto";

/** 共享角色：控制端（可操作）或观看端（仅查看）。 */
export type ShareRole = "controller" | "viewer";

/** 细粒度共享权限。 */
export interface SharePermissions {
  /** 是否允许远程输入（键鼠/触控）。 */
  canInput: boolean;
  /** 是否允许文件传输。 */
  canTransferFiles: boolean;
  /** 是否允许运行终端命令。 */
  canRunTerminal: boolean;
  /** 是否允许电源控制（关机/重启/睡眠）。 */
  canPowerControl: boolean;
  /** 是否允许屏幕标注。 */
  canAnnotate: boolean;
}

/** 一条设备共享授权记录。 */
export interface DeviceShareGrant {
  /** 唯一共享 id（`node:crypto` `randomUUID()`）。 */
  shareId: string;
  /** 被共享的设备 id。 */
  deviceId: string;
  /** 设备所有者（发起共享方）。 */
  ownerId: string;
  /** 被共享的目标用户。 */
  targetUser: string;
  /** 共享角色。 */
  role: ShareRole;
  /** 该授权的细粒度权限。 */
  permissions: SharePermissions;
  /** 授权创建时刻（毫秒时间戳）。 */
  createdAtMs: number;
  /** 授权到期时刻（毫秒时间戳）；`null` 表示永不过期。 */
  expiresAtMs: number | null;
  /** 可选备注。 */
  note?: string;
}

/** `grantShare` 的入参。 */
export interface GrantShareOptions {
  deviceId: string;
  ownerId: string;
  targetUser: string;
  role: ShareRole;
  /** 可选细粒度权限；缺省时按角色套用默认权限。 */
  permissions?: Partial<SharePermissions>;
  /** 授权有效期（毫秒）；缺省表示永不过期（`expiresAtMs = null`）。 */
  ttlMs?: number | null;
  note?: string;
  /** 当前时刻（毫秒时间戳），缺省取 `Date.now()`，便于测试。 */
  nowMs?: number;
}

/** `revokeShare` 的结果。 */
export interface RevokeResult {
  ok: boolean;
  message: string;
}

/** 共享访问被拒绝的机器可读原因。 */
export type AccessDenialReason = "NO_ACCESS" | "SHARE_EXPIRED";

/** `getEffectiveAccess` 的结果。 */
export interface EffectiveAccess {
  allowed: boolean;
  isOwner: boolean;
  reason?: AccessDenialReason;
  role?: ShareRole;
  permissions?: SharePermissions;
  shareId?: string;
}

const MSG_REVOKE_OK = "已取消设备共享";
const MSG_REVOKE_FORBIDDEN = "无权撤销此共享";
const MSG_REVOKE_NOT_FOUND = "共享记录不存在";

function defaultPermissionsFor(role: ShareRole): SharePermissions {
  if (role === "controller") {
    return {
      canInput: true,
      canTransferFiles: true,
      canRunTerminal: true,
      canPowerControl: false,
      canAnnotate: true,
    };
  }
  return {
    canInput: false,
    canTransferFiles: false,
    canRunTerminal: false,
    canPowerControl: false,
    canAnnotate: true,
  };
}

function resolvePermissions(role: ShareRole, overrides?: Partial<SharePermissions>): SharePermissions {
  return { ...defaultPermissionsFor(role), ...(overrides ?? {}) };
}

function allTrue(): SharePermissions {
  return {
    canInput: true,
    canTransferFiles: true,
    canRunTerminal: true,
    canPowerControl: true,
    canAnnotate: true,
  };
}

/** 共享状态变更事件，用于持久化协调器同步到 Store。 */
export type DeviceShareChangeEvent =
  | { type: "grant"; grant: DeviceShareGrant }
  | { type: "revoke"; shareId: string };

/** `DeviceShareEngine` 构造选项。 */
export interface DeviceShareEngineOptions {
  /** 每次授权或撤销成功时触发（`importSnapshot` 不触发）。 */
  onChange?: (event: DeviceShareChangeEvent) => void;
}

/**
 * 设备共享引擎：授权发放、撤销、列表查询、有效访问判定与快照序列化的
 * 唯一事实来源。
 */
export class DeviceShareEngine {
  private readonly grants = new Map<string, DeviceShareGrant>();
  private onChange?: (event: DeviceShareChangeEvent) => void;

  constructor(opts: DeviceShareEngineOptions = {}) {
    this.onChange = opts.onChange;
  }

  /** 注册或替换状态变更回调（用于持久化协调器挂载）。 */
  setOnChange(cb: ((event: DeviceShareChangeEvent) => void) | undefined): void {
    this.onChange = cb;
  }

  /**
   * 发放（或幂等更新）一条设备共享授权。
   *
   * - 拒绝自我共享（抛「不能将设备共享给自己」）。
   * - 同一 `(deviceId, targetUser)` 已存在授权时就地更新角色/权限/
   *   到期时间，不生成重复记录；`shareId` 与 `createdAtMs` 保持不变。
   * - `ttlMs` 缺省或 `null` 表示永不过期（`expiresAtMs = null`）。
   */
  grantShare(opts: GrantShareOptions): DeviceShareGrant {
    const { deviceId, ownerId, targetUser, role } = opts;
    if (ownerId === targetUser) {
      throw new Error("不能将设备共享给自己");
    }
    const nowMs = opts.nowMs ?? Date.now();
    const permissions = resolvePermissions(role, opts.permissions);
    const expiresAtMs =
      opts.ttlMs === undefined || opts.ttlMs === null ? null : nowMs + Math.round(opts.ttlMs);

    // Upsert：查找同一 (deviceId, targetUser) 的既有记录，避免长期累积重复。
    let existing: DeviceShareGrant | undefined;
    for (const grant of this.grants.values()) {
      if (grant.deviceId === deviceId && grant.targetUser === targetUser) {
        existing = grant;
        break;
      }
    }

    if (existing) {
      existing.role = role;
      existing.permissions = permissions;
      existing.expiresAtMs = expiresAtMs;
      if (opts.note !== undefined) existing.note = opts.note;
      const copy: DeviceShareGrant = { ...existing, permissions: { ...existing.permissions } };
      this.onChange?.({ type: "grant", grant: { ...copy, permissions: { ...copy.permissions } } });
      return copy;
    }

    const grant: DeviceShareGrant = {
      shareId: randomUUID(),
      deviceId,
      ownerId,
      targetUser,
      role,
      permissions,
      createdAtMs: nowMs,
      expiresAtMs,
      ...(opts.note !== undefined ? { note: opts.note } : {}),
    };
    this.grants.set(grant.shareId, grant);
    const copy: DeviceShareGrant = { ...grant, permissions: { ...grant.permissions } };
    this.onChange?.({ type: "grant", grant: { ...copy, permissions: { ...copy.permissions } } });
    return copy;
  }

  /**
   * 撤销一条共享授权：仅设备所有者或被共享目标用户可操作。
   *
   * 返回 `{ ok, message }`：
   *  - 成功：`已取消设备共享`
   *  - 记录不存在：`共享记录不存在`
   *  - 无权操作：`无权撤销此共享`
   */
  revokeShare(shareId: string, actorId: string): RevokeResult {
    const grant = this.grants.get(shareId);
    if (!grant) {
      return { ok: false, message: MSG_REVOKE_NOT_FOUND };
    }
    if (grant.ownerId !== actorId && grant.targetUser !== actorId) {
      return { ok: false, message: MSG_REVOKE_FORBIDDEN };
    }
    this.grants.delete(shareId);
    this.onChange?.({ type: "revoke", shareId });
    return { ok: true, message: MSG_REVOKE_OK };
  }

  /** 列出某设备的全部未过期授权（按 `createdAtMs` 升序）。 */
  listSharesByDevice(deviceId: string, nowMs: number = Date.now()): DeviceShareGrant[] {
    return this.collectActive(nowMs).filter((g) => g.deviceId === deviceId);
  }

  /** 列出某用户可访问的全部未过期设备授权（按 `createdAtMs` 升序）。 */
  listSharedDevicesForUser(
    username: string,
    nowMs: number = Date.now(),
  ): DeviceShareGrant[] {
    return this.collectActive(nowMs).filter((g) => g.targetUser === username);
  }

  /** Backward-compatible alias for `listSharedDevicesForUser`. */
  listSharesForUser(
    username: string,
    nowMs: number = Date.now(),
  ): DeviceShareGrant[] {
    return this.listSharedDevicesForUser(username, nowMs);
  }

  /**
   * 查询 `username` 对 `ownerId` 名下 `deviceId` 的有效访问：
   *  - 所有者：始终 `allowed: true`，全权限，`isOwner: true`，角色 `controller`。
   *  - 有未过期授权的用户：`allowed: true`，按授权角色与权限。
   *  - 授权已过期：`allowed: false, reason: "SHARE_EXPIRED"`。
   *  - 无任何授权：`allowed: false, reason: "NO_ACCESS"`。
   */
  getEffectiveAccess(
    deviceId: string,
    username: string,
    ownerId: string,
    nowMs: number = Date.now(),
  ): EffectiveAccess {
    if (ownerId === username) {
      return { allowed: true, isOwner: true, role: "controller", permissions: allTrue() };
    }
    const active = this.findActiveGrant(deviceId, username, nowMs);
    if (active) {
      return {
        allowed: true,
        isOwner: false,
        role: active.role,
        permissions: { ...active.permissions },
        shareId: active.shareId,
      };
    }
    // 有记录但已过期 → SHARE_EXPIRED；从未授权 → NO_ACCESS。
    const hasAny = this.collectAll().some(
      (g) => g.deviceId === deviceId && g.targetUser === username,
    );
    return {
      allowed: false,
      isOwner: false,
      reason: hasAny ? "SHARE_EXPIRED" : "NO_ACCESS",
    };
  }

  /** 细粒度动作判定：基于 `getEffectiveAccess` 的权限位。 */
  canPerformAction(
    deviceId: string,
    username: string,
    ownerId: string,
    action: keyof SharePermissions,
    nowMs: number = Date.now(),
  ): boolean {
    const access = this.getEffectiveAccess(deviceId, username, ownerId, nowMs);
    if (!access.allowed || !access.permissions) return false;
    return access.permissions[action];
  }

  /** 导出全部授权快照（深拷贝），用于持久化 Store。 */
  exportSnapshot(): DeviceShareGrant[] {
    return Array.from(this.grants.values(), (g) => ({
      ...g,
      permissions: { ...g.permissions },
    }));
  }

  /**
   * 导入授权快照：整体替换当前引擎状态。逐项深拷贝，防御外部篡改；
   * 缺少关键字段的条目会被跳过。
   */
  importSnapshot(grants: DeviceShareGrant[]): void {
    this.grants.clear();
    for (const grant of grants) {
      if (
        !grant ||
        typeof grant.shareId !== "string" ||
        typeof grant.deviceId !== "string" ||
        typeof grant.ownerId !== "string" ||
        typeof grant.targetUser !== "string" ||
        !grant.permissions
      ) {
        continue;
      }
      this.grants.set(grant.shareId, {
        ...grant,
        permissions: { ...grant.permissions },
      });
    }
  }

  // ---- 内部工具 ----

  private collectActive(nowMs: number): DeviceShareGrant[] {
    return Array.from(this.grants.values())
      .filter((g) => g.expiresAtMs === null || g.expiresAtMs > nowMs)
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
  }

  private collectAll(): DeviceShareGrant[] {
    return Array.from(this.grants.values());
  }

  private findActiveGrant(
    deviceId: string,
    username: string,
    nowMs: number,
  ): DeviceShareGrant | undefined {
    for (const grant of this.grants.values()) {
      if (grant.deviceId !== deviceId || grant.targetUser !== username) continue;
      if (grant.expiresAtMs === null || grant.expiresAtMs > nowMs) return grant;
    }
    return undefined;
  }
}
