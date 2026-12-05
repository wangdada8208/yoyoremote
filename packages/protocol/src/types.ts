/**
 * YoYoRemote Protocol (YRP) — shared type definitions.
 *
 * Control plane: WebSocket JSON messages (server <-> agent, server <-> controller).
 * Media plane:   binary WebSocket frames with a fixed header (see frame.ts).
 */

export const PROTOCOL_VERSION = 1;

/** Quality presets for a remote-control session (mirrors UU 远程 画质档位). */
export type Quality = "smooth" | "standard" | "hd" | "ultra";

export interface QualitySpec {
  id: Quality;
  label: string;
  fps: number;
  /** downscale factor applied to the captured frame (1 = native) */
  scale: number;
}

export const QUALITY_PRESETS: Record<Quality, QualitySpec> = {
  smooth: { id: "smooth", label: "流畅", fps: 5, scale: 0.5 },
  standard: { id: "standard", label: "标准", fps: 10, scale: 0.75 },
  hd: { id: "hd", label: "高清", fps: 15, scale: 1 },
  ultra: { id: "ultra", label: "极致", fps: 24, scale: 1 },
};

export function isQuality(v: unknown): v is Quality {
  return typeof v === "string" && v in QUALITY_PRESETS;
}

// ---------------------------------------------------------------------------
// Input events (controller -> agent)
// ---------------------------------------------------------------------------

export interface MouseMoveEvent {
  kind: "mouse.move";
  /** coordinates in the remote desktop pixel space */
  x: number;
  y: number;
}

export interface MouseButtonEvent {
  kind: "mouse.down" | "mouse.up";
  button: 0 | 1 | 2;
  x: number;
  y: number;
}

export interface MouseWheelEvent {
  kind: "mouse.wheel";
  deltaX: number;
  deltaY: number;
  x: number;
  y: number;
}

export interface KeyEvent {
  kind: "key.down" | "key.up";
  /** DOM KeyboardEvent.code, e.g. "KeyA", "Space", "Escape" */
  code: string;
  /** DOM KeyboardEvent.key, e.g. "a" */
  key: string;
  modifiers: {
    ctrl: boolean;
    shift: boolean;
    alt: boolean;
    meta: boolean;
  };
}

export type InputEvent = MouseMoveEvent | MouseButtonEvent | MouseWheelEvent | KeyEvent;

export function isInputEvent(v: unknown): v is InputEvent {
  if (typeof v !== "object" || v === null) return false;
  const kind = (v as { kind?: unknown }).kind;
  return (
    kind === "mouse.move" ||
    kind === "mouse.down" ||
    kind === "mouse.up" ||
    kind === "mouse.wheel" ||
    kind === "key.down" ||
    kind === "key.up"
  );
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

export interface DeviceInfo {
  id: string;
  name: string;
  os: string;
  online: boolean;
  lastSeen: number;
  /** 6-digit quick-connect code (远程协助), rotated on each agent connect */
  pairingCode: string;
}

export interface SessionMeta {
  sessionId: string;
  deviceId: string;
  deviceName: string;
  width: number;
  height: number;
  quality: Quality;
}

// ---------------------------------------------------------------------------
// Control messages
// ---------------------------------------------------------------------------

export type AgentMessage =
  | { v: 1; type: "hello"; username: string; password: string; deviceName: string; os: string }
  | { v: 1; type: "auth.ok"; token: string; deviceId: string; pairingCode: string }
  | { v: 1; type: "auth.fail"; reason: string }
  | { v: 1; type: "heartbeat" }
  | { v: 1; type: "session.ready"; sessionId: string; width: number; height: number; fps: number }
  | { v: 1; type: "session.ended"; sessionId: string; reason: string }
  | { v: 1; type: "input.ack"; sessionId: string; seq: number; applied: boolean }
  | { v: 1; type: "stats"; fps: number; inputCount: number; uptimeMs: number };

export type ServerToAgentMessage =
  | { v: 1; type: "auth.ok"; token: string; deviceId: string; pairingCode: string }
  | { v: 1; type: "auth.fail"; reason: string }
  | { v: 1; type: "session.request"; sessionId: string; quality: Quality }
  | { v: 1; type: "session.cancel"; sessionId: string; reason: string }
  | { v: 1; type: "session.end"; sessionId: string }
  | { v: 1; type: "session.ended"; sessionId: string; reason: string }
  | { v: 1; type: "quality.set"; sessionId: string; quality: Quality }
  | { v: 1; type: "input"; sessionId: string; seq: number; event: InputEvent };

export type ControllerMessage =
  | { v: 1; type: "login"; token: string }
  | { v: 1; type: "devices.list" }
  | { v: 1; type: "session.start"; deviceId?: string; code?: string }
  | { v: 1; type: "input"; sessionId: string; seq: number; event: InputEvent }
  | { v: 1; type: "session.quality"; sessionId: string; quality: Quality }
  | { v: 1; type: "session.end"; sessionId: string };

export type ServerToControllerMessage =
  | { v: 1; type: "auth.ok"; user: { username: string } }
  | { v: 1; type: "auth.fail"; reason: string }
  | { v: 1; type: "devices"; items: DeviceInfo[] }
  | { v: 1; type: "device.status"; device: DeviceInfo }
  | { v: 1; type: "session.started"; session: SessionMeta }
  | { v: 1; type: "session.ended"; sessionId: string; reason: string }
  | { v: 1; type: "input.ack"; sessionId: string; seq: number; applied: boolean; rttMs: number }
  | { v: 1; type: "stats"; fps: number; inputCount: number }
  | { v: 1; type: "error"; code: string; message: string };

export type AnyMessage =
  | AgentMessage
  | ServerToAgentMessage
  | ControllerMessage
  | ServerToControllerMessage;

/** Error codes sent to controllers. */
export const ErrorCodes = {
  BAD_REQUEST: "bad_request",
  UNAUTHORIZED: "unauthorized",
  DEVICE_NOT_FOUND: "device_not_found",
  DEVICE_OFFLINE: "device_offline",
  SESSION_NOT_FOUND: "session_not_found",
  INTERNAL: "internal",
} as const;