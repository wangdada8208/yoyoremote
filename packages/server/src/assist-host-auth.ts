/**
 * Unified Guest Assist host authorization policy and structured audit helpers.
 *
 * Single source of truth shared by both REST (`packages/server/src/index.ts`)
 * and WebSocket (`packages/server/src/hub.ts`) Assist host endpoints:
 *
 *  - Credential operations (`assist.info`, `assist.refresh`, `assist.pin`,
 *    `assist.invite`): device owner only (or target-device agent on WS).
 *  - Session management operations (`assist.confirm`, `assist.control_mode`,
 *    `assist.cancel`): target-device agent, device owner, or an active share
 *    with `canInput === true` evaluated directly via
 *    `DeviceShareEngine.canPerformAction`.
 */

import type { DeviceShareEngine } from "./device-share.ts";

export type AssistHostOperation =
  | "assist.info"
  | "assist.refresh"
  | "assist.pin"
  | "assist.invite"
  | "assist.confirm"
  | "assist.control_mode"
  | "assist.cancel";

export type AssistHostPolicyScope = "credential" | "session";

export type AssistHostDenialReason =
  | "UNAUTHENTICATED"
  | "GUEST_FORBIDDEN"
  | "DEVICE_NOT_FOUND"
  | "OWNER_REQUIRED"
  | "CAN_INPUT_REQUIRED"
  | "AGENT_DEVICE_MISMATCH";

export type AssistHostPrincipal = "agent" | "owner" | "controller_share";

export type AssistHostActor =
  | {
      kind: "agent";
      agentDeviceId: string | null | undefined;
      /** True only when the socket is the authenticated agent bound to the target device/room. */
      isTargetAgent: boolean;
    }
  | {
      kind: "account";
      username: string;
    }
  | {
      kind: "guest" | "unauthenticated";
      username?: string;
    };

export interface AssistHostAuthInput {
  operation: AssistHostOperation;
  deviceId: string;
  /** Owner username of `deviceId` resolved from Store (null/undefined if device does not exist). */
  deviceOwnerId: string | null | undefined;
  actor: AssistHostActor;
  /** Share engine used to evaluate `canPerformAction(..., "canInput")`. */
  shares: Pick<DeviceShareEngine, "canPerformAction">;
  nowMs?: number;
}

export interface AssistHostAuthDecision {
  allowed: boolean;
  scope: AssistHostPolicyScope;
  principal?: AssistHostPrincipal;
  reason?: AssistHostDenialReason;
}

const CREDENTIAL_OPERATIONS: ReadonlySet<AssistHostOperation> = new Set([
  "assist.info",
  "assist.refresh",
  "assist.pin",
  "assist.invite",
]);

/** Return the authorization scope ("credential" vs "session") for an Assist host operation. */
export function assistHostScopeFor(operation: AssistHostOperation): AssistHostPolicyScope {
  return CREDENTIAL_OPERATIONS.has(operation) ? "credential" : "session";
}

/**
 * Evaluate whether `actor` is authorized to execute `operation` against `deviceId`.
 *
 * Share permissions are always evaluated directly via `shares.canPerformAction(..., "canInput")`
 * so read-only viewer shares (whether room members or non-members) can never bypass checks.
 */
export function authorizeAssistHost(input: AssistHostAuthInput): AssistHostAuthDecision {
  const scope = assistHostScopeFor(input.operation);
  const { deviceId, deviceOwnerId, actor } = input;

  if (actor.kind === "agent") {
    if (!deviceId) {
      return { allowed: false, scope, reason: "DEVICE_NOT_FOUND" };
    }
    if (actor.isTargetAgent && actor.agentDeviceId === deviceId) {
      return { allowed: true, scope, principal: "agent" };
    }
    return { allowed: false, scope, reason: "AGENT_DEVICE_MISMATCH" };
  }

  if (actor.kind === "guest") {
    return { allowed: false, scope, reason: "GUEST_FORBIDDEN" };
  }

  if (actor.kind !== "account" || !actor.username) {
    return { allowed: false, scope, reason: "UNAUTHENTICATED" };
  }

  if (!deviceId || !deviceOwnerId) {
    return { allowed: false, scope, reason: "DEVICE_NOT_FOUND" };
  }

  if (actor.username === deviceOwnerId) {
    return { allowed: true, scope, principal: "owner" };
  }

  if (scope === "credential") {
    return { allowed: false, scope, reason: "OWNER_REQUIRED" };
  }

  if (input.shares.canPerformAction(deviceId, actor.username, deviceOwnerId, "canInput", input.nowMs)) {
    return { allowed: true, scope, principal: "controller_share" };
  }

  return { allowed: false, scope, reason: "CAN_INPUT_REQUIRED" };
}

export interface AssistAuthDeniedAuditParams {
  transport: "rest" | "ws";
  operation: AssistHostOperation;
  actor: string;
  deviceId?: string;
  roomId?: string;
  ip?: string;
  decision: AssistHostAuthDecision;
}

export interface AssistConfirmMismatchAuditParams {
  transport: "rest" | "ws";
  actor: string;
  requestId: string;
  expectedDeviceId: string;
  pendingDeviceId: string;
  roomId?: string;
  ip?: string;
}

/** Build structured audit payload for denied Assist host authorization attempts. */
export function buildAssistAuthDeniedAudit(params: AssistAuthDeniedAuditParams): {
  kind: "assist.auth.denied";
  actor: string;
  deviceId?: string;
  ip?: string;
  result: string;
  detail: Record<string, unknown>;
  detailText: string;
} {
  const reason = params.decision.reason ?? "DENIED";
  const detail: Record<string, unknown> = {
    transport: params.transport,
    operation: params.operation,
    scope: params.decision.scope,
    reason,
    ...(params.roomId ? { roomId: params.roomId } : {}),
  };
  const detailText =
    `transport=${params.transport} op=${params.operation} scope=${params.decision.scope} reason=${reason}` +
    (params.roomId ? ` room=${params.roomId}` : "");
  return {
    kind: "assist.auth.denied",
    actor: params.actor || "-",
    ...(params.deviceId ? { deviceId: params.deviceId } : {}),
    ...(params.ip ? { ip: params.ip } : {}),
    result: reason,
    detail,
    detailText,
  };
}

/** Build structured audit payload for cross-device `assist.confirm` mismatches. */
export function buildAssistConfirmMismatchAudit(params: AssistConfirmMismatchAuditParams): {
  kind: "assist.confirm.device_mismatch";
  actor: string;
  deviceId: string;
  ip?: string;
  result: "DEVICE_MISMATCH";
  detail: Record<string, unknown>;
  detailText: string;
} {
  const detail: Record<string, unknown> = {
    transport: params.transport,
    requestId: params.requestId,
    expectedDeviceId: params.expectedDeviceId,
    pendingDeviceId: params.pendingDeviceId,
    ...(params.roomId ? { roomId: params.roomId } : {}),
  };
  const detailText =
    `transport=${params.transport} request=${params.requestId} expected=${params.expectedDeviceId} pending=${params.pendingDeviceId}` +
    (params.roomId ? ` room=${params.roomId}` : "");
  return {
    kind: "assist.confirm.device_mismatch",
    actor: params.actor || "-",
    deviceId: params.expectedDeviceId,
    ...(params.ip ? { ip: params.ip } : {}),
    result: "DEVICE_MISMATCH",
    detail,
    detailText,
  };
}
