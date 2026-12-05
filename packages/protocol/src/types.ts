/**
 * YoYoRemote Protocol (YRP) — shared type definitions.
 *
 * Control plane: WebSocket JSON messages (server <-> agent, server <-> controller).
 * Media plane:   binary WebSocket frames with a fixed header (see frame.ts).
 */

export const PROTOCOL_VERSION = 1;

/** Quality presets (mirror UU 远程 画质档位: 极致省流/高清/超清/原画, per APK dex strings). */
export type Quality = "saver" | "hd" | "uhd" | "master";

export interface QualitySpec {
  id: Quality;
  label: string;
  fps: number;
  /** downscale factor applied to the captured frame (1 = native) */
  scale: number;
}

export const QUALITY_PRESETS: Record<Quality, QualitySpec> = {
  saver: { id: "saver", label: "极致省流", fps: 5, scale: 0.5 },
  hd: { id: "hd", label: "高清", fps: 10, scale: 0.75 },
  uhd: { id: "uhd", label: "超清", fps: 15, scale: 1 },
  master: { id: "master", label: "原画", fps: 24, scale: 1 },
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
// Room commands (controller session toolbar -> agent)
// ---------------------------------------------------------------------------

/**
 * Session-toolbar commands, mirroring UU 远程's 会话工具条
 * (观看模式 / 静音 / 麦克风 / 隐私屏 / 锁屏 / 电源). Carried by
 * `room.command` (controller -> server), relayed as `room.command.set`
 * (server -> agent), acknowledged via `room.command.ack`
 * (agent -> server -> controller).
 */
export type RoomCommand =
  | { kind: "view_only"; on: boolean }
  | { kind: "mute"; on: boolean }
  | { kind: "mic"; on: boolean }
  | { kind: "privacy_screen"; on: boolean }
  | { kind: "lock" }
  | { kind: "power"; action: "shutdown" | "restart" | "sleep"; afterMinutes?: number }
  | { kind: "channel"; index: number };

export function isRoomCommand(v: unknown): v is RoomCommand {
  if (typeof v !== "object" || v === null) return false;
  const c = v as { kind?: unknown; on?: unknown; action?: unknown; afterMinutes?: unknown; index?: unknown };
  switch (c.kind) {
    case "view_only":
    case "mute":
    case "mic":
    case "privacy_screen":
      return typeof c.on === "boolean";
    case "lock":
      return true;
    case "channel":
      return typeof c.index === "number" && Number.isInteger(c.index) && c.index >= 0 && c.index <= 9;
    case "power":
      return (
        (c.action === "shutdown" || c.action === "restart" || c.action === "sleep") &&
        (c.afterMinutes === undefined ||
          (typeof c.afterMinutes === "number" &&
            Number.isFinite(c.afterMinutes) &&
            c.afterMinutes > 0 &&
            c.afterMinutes <= 24 * 60))
      );
    default:
      return false;
  }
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

export interface RoomMeta {
  roomId: string;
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
  | { v: 1; type: "room.ready"; roomId: string; width: number; height: number; fps: number }
  | { v: 1; type: "room.ended"; roomId: string; reason: string }
  | { v: 1; type: "input.ack"; roomId: string; seq: number; applied: boolean }
  | { v: 1; type: "room.command.ack"; roomId: string; command: RoomCommand; applied: boolean }
  | { v: 1; type: "stats"; fps: number; inputCount: number; uptimeMs: number };

export type ServerToAgentMessage =
  | { v: 1; type: "auth.ok"; token: string; deviceId: string; pairingCode: string }
  | { v: 1; type: "auth.fail"; reason: string }
  | { v: 1; type: "room.request"; roomId: string; quality: Quality }
  | { v: 1; type: "room.cancel"; roomId: string; reason: string }
  | { v: 1; type: "room.end"; roomId: string }
  | { v: 1; type: "room.ended"; roomId: string; reason: string }
  | { v: 1; type: "room.quality.set"; roomId: string; quality: Quality }
  | { v: 1; type: "room.command.set"; roomId: string; command: RoomCommand }
  | { v: 1; type: "input"; roomId: string; seq: number; event: InputEvent };

export type ControllerMessage =
  | { v: 1; type: "login"; token: string }
  | { v: 1; type: "devices.list" }
  | { v: 1; type: "room.join"; deviceId?: string; code?: string }
  | { v: 1; type: "input"; roomId: string; seq: number; event: InputEvent }
  | { v: 1; type: "room.quality"; roomId: string; quality: Quality }
  | { v: 1; type: "room.command"; roomId: string; command: RoomCommand }
  | { v: 1; type: "room.end"; roomId: string };

export type ServerToControllerMessage =
  | { v: 1; type: "auth.ok"; user: { username: string } }
  | { v: 1; type: "auth.fail"; reason: string }
  | { v: 1; type: "devices"; items: DeviceInfo[] }
  | { v: 1; type: "device.status"; device: DeviceInfo }
  | { v: 1; type: "room.joined"; room: RoomMeta }
  | { v: 1; type: "room.ended"; roomId: string; reason: string }
  | { v: 1; type: "input.ack"; roomId: string; seq: number; applied: boolean; rttMs: number }
  | { v: 1; type: "room.command.ack"; roomId: string; command: RoomCommand; applied: boolean }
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
  ROOM_NOT_FOUND: "room_not_found",
  INTERNAL: "internal",
} as const;