/**
 * YoYoRemote v11/v15 — Virtual Gamepad Injector (Linux uinput / Windows ViGEmBus /
 * Keyboard+Mouse fallback via PressedStateGuard + GamepadRumbleRouter feedback).
 *
 * Backend selection:
 *  - Linux: `/dev/uinput` virtual Xbox 360 gamepad emitting `EV_KEY` / `EV_ABS` /
 *    `EV_SYN` events when `/dev/uinput` is writable (or an injectable sink is given).
 *  - Windows: ViGEmBus driver bridge when ViGEmBus is detected via
 *    `v13-driver-manager.ts` (`win-virtual-gamepad` + `resolveGamepadFallback`)
 *    and a native/driver bridge hook is available.
 *  - Fallback (macOS, or Linux/Windows without a virtual gamepad driver):
 *    automatic keyboard/mouse mapper (WASD + right-stick mouse delta + D-pad
 *    arrows + standard action bindings) tracked in `PressedStateGuard` so stuck
 *    keys and mouse buttons are guaranteed to release cleanly on disconnect.
 *
 * Zero external dependencies; all host I/O is injectable so tests never touch
 * real `/dev/uinput` or Windows driver state.
 */

import { accessSync, constants as fsConstants } from "node:fs";
import type { GamepadRumbleMsg, GamepadState, KeyEvent } from "@yoyoremote/protocol";
import type { InputAdapter } from "./input.ts";
import { GamepadRumbleRouter, PressedStateGuard } from "./v8-cursor-input.ts";
import {
  DriverManager,
  normalizePlatform,
  resolveGamepadFallback,
  type DriverPlatform,
  type DriverStatus,
} from "./v13-driver-manager.ts";

// ---------------------------------------------------------------------------
// Linux <linux/input-event-codes.h> constants (Xbox 360 virtual pad ABI)
// ---------------------------------------------------------------------------

export const EV_SYN = 0x00;
export const EV_KEY = 0x01;
export const EV_ABS = 0x03;
export const SYN_REPORT = 0x00;

export const UINPUT_GAMEPAD_BUTTONS = {
  A: 0x130, // BTN_SOUTH
  B: 0x131, // BTN_EAST
  X: 0x133, // BTN_WEST
  Y: 0x134, // BTN_NORTH
  LB: 0x136, // BTN_TL
  RB: 0x137, // BTN_TR
  LT: 0x138, // BTN_TL2
  RT: 0x139, // BTN_TR2
  BACK: 0x13a, // BTN_SELECT
  START: 0x13b, // BTN_START
  L3: 0x13d, // BTN_THUMBL
  R3: 0x13e, // BTN_THUMBR
  DPAD_UP: 0x220, // BTN_DPAD_UP
  DPAD_DOWN: 0x221, // BTN_DPAD_DOWN
  DPAD_LEFT: 0x222, // BTN_DPAD_LEFT
  DPAD_RIGHT: 0x223, // BTN_DPAD_RIGHT
  GUIDE: 0x13c, // BTN_MODE
} as const;

export const UINPUT_GAMEPAD_AXES = {
  ABS_X: 0x00,
  ABS_Y: 0x01,
  ABS_Z: 0x02,
  ABS_RX: 0x03,
  ABS_RY: 0x04,
  ABS_RZ: 0x05,
  ABS_HAT0X: 0x10,
  ABS_HAT0Y: 0x11,
} as const;

/** Standard W3C Gamepad button index -> Linux uinput BTN_* code. */
const BUTTON_INDEX_TO_UINPUT: readonly number[] = [
  UINPUT_GAMEPAD_BUTTONS.A, // 0
  UINPUT_GAMEPAD_BUTTONS.B, // 1
  UINPUT_GAMEPAD_BUTTONS.X, // 2
  UINPUT_GAMEPAD_BUTTONS.Y, // 3
  UINPUT_GAMEPAD_BUTTONS.LB, // 4
  UINPUT_GAMEPAD_BUTTONS.RB, // 5
  UINPUT_GAMEPAD_BUTTONS.LT, // 6
  UINPUT_GAMEPAD_BUTTONS.RT, // 7
  UINPUT_GAMEPAD_BUTTONS.BACK, // 8
  UINPUT_GAMEPAD_BUTTONS.START, // 9
  UINPUT_GAMEPAD_BUTTONS.L3, // 10
  UINPUT_GAMEPAD_BUTTONS.R3, // 11
  UINPUT_GAMEPAD_BUTTONS.DPAD_UP, // 12
  UINPUT_GAMEPAD_BUTTONS.DPAD_DOWN, // 13
  UINPUT_GAMEPAD_BUTTONS.DPAD_LEFT, // 14
  UINPUT_GAMEPAD_BUTTONS.DPAD_RIGHT, // 15
  UINPUT_GAMEPAD_BUTTONS.GUIDE, // 16
];

/** Standard W3C Gamepad button index -> XUSB (ViGEm Xbox 360) bitmask. */
const BUTTON_INDEX_TO_XUSB: readonly number[] = [
  0x1000, // 0: A
  0x2000, // 1: B
  0x4000, // 2: X
  0x8000, // 3: Y
  0x0100, // 4: LB
  0x0200, // 5: RB
  0x0000, // 6: LT (analog trigger)
  0x0000, // 7: RT (analog trigger)
  0x0020, // 8: Back
  0x0010, // 9: Start
  0x0040, // 10: L3
  0x0080, // 11: R3
  0x0001, // 12: DPad Up
  0x0002, // 13: DPad Down
  0x0004, // 14: DPad Left
  0x0008, // 15: DPad Right
  0x0400, // 16: Guide
];

/** Canonical button name aliases -> W3C standard button index (0..16). */
const NAMED_BUTTON_TO_INDEX: Record<string, number> = {
  A: 0,
  SOUTH: 0,
  CROSS: 0,
  B: 1,
  EAST: 1,
  CIRCLE: 1,
  X: 2,
  WEST: 2,
  SQUARE: 2,
  Y: 3,
  NORTH: 3,
  TRIANGLE: 3,
  LB: 4,
  L1: 4,
  RB: 5,
  R1: 5,
  LT: 6,
  L2: 6,
  RT: 7,
  R2: 7,
  BACK: 8,
  SELECT: 8,
  VIEW: 8,
  SHARE: 8,
  START: 9,
  MENU: 9,
  OPTIONS: 9,
  L3: 10,
  LS: 10,
  R3: 11,
  RS: 11,
  DPAD_UP: 12,
  UP: 12,
  DPAD_DOWN: 13,
  DOWN: 13,
  DPAD_LEFT: 14,
  LEFT: 14,
  DPAD_RIGHT: 15,
  RIGHT: 15,
  GUIDE: 16,
  HOME: 16,
};

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type GamepadBackendMode = "uinput" | "vigem" | "keyboard-mouse";

export interface UinputEventRecord {
  type: number;
  code: number;
  value: number;
  buffer: Buffer;
}

export interface UinputDeviceSink {
  emit(ev: UinputEventRecord): boolean;
  close(): void;
  onRumble?(cb: (ev: GamepadRumbleEvent) => void): void;
}

export interface ViGEmReport {
  padIndex: number;
  /** XUSB digital button bitmask. */
  buttons: number;
  /** 0..255 */
  leftTrigger: number;
  /** 0..255 */
  rightTrigger: number;
  /** -32768..32767 */
  thumbLX: number;
  /** -32768..32767 (XInput convention: +up, -down) */
  thumbLY: number;
  /** -32768..32767 */
  thumbRX: number;
  /** -32768..32767 (XInput convention: +up, -down) */
  thumbRY: number;
}

export interface ViGEmBridgeLike {
  connect?(padIndex: number): boolean;
  submitReport(report: ViGEmReport): boolean;
  disconnect?(padIndex?: number): void;
  onRumble?(cb: (ev: GamepadRumbleEvent) => void): void;
  close?(): void;
}

export interface GamepadRumbleEvent {
  padIndex: number;
  strongMagnitude: number;
  weakMagnitude: number;
  durationMs: number;
  startDelayMs?: number;
  roomId?: string;
}

/** Loose inbound `gamepad.state` snapshot supporting protocol bitmask + v10/v11 controller shapes. */
export interface GamepadStateInput {
  roomId?: string;
  padIndex?: number;
  index?: number;
  buttons?: number | ReadonlyArray<boolean | number | { pressed?: boolean; value?: number; name?: string }>;
  namedButtons?: Record<string, boolean | number>;
  axes?: ReadonlyArray<number>;
  seq?: number;
  connected?: boolean;
}

export interface NormalizedGamepadSnapshot {
  padIndex: number;
  /** Bitmask of buttons 0..16. */
  buttonsMask: number;
  /** Analog trigger values in 0..1. */
  leftTrigger: number;
  rightTrigger: number;
  /** Deadzoned, clamped stick axes in -1..1: [LX, LY, RX, RY]. */
  axes: [number, number, number, number];
}

export interface FallbackActionBinding {
  kind: "key" | "mouse";
  code?: string;
  key?: string;
  mouseButton?: 0 | 1 | 2;
}

export interface VirtualGamepadInjectorOptions {
  /** Active host InputAdapter (used for keyboard/mouse fallback). */
  input: InputAdapter;
  /** Shared PressedStateGuard so fallback keys/mouse buttons release cleanly on disconnect. */
  guard?: PressedStateGuard;
  /** Platform override (defaults to process.platform). */
  platform?: NodeJS.Platform | string;
  /** Stick deadzone in [0, 0.95] (default 0.15). */
  deadzone?: number;
  /** Left-stick threshold for WASD digital activation (default 0.35). */
  stickDigitalThreshold?: number;
  /** Right-stick pixels-per-snapshot scaling for mouse delta fallback (default 16). */
  rightStickMouseSpeed?: number;
  /** Path to Linux uinput device (default "/dev/uinput"). */
  uinputPath?: string;
  /** Injectable uinput writability check (defaults to fs.accessSync W_OK). */
  isUinputWritable?: (path: string) => boolean;
  /** Injectable uinput event sink (primarily for testing / native uinput bridge). */
  uinputSink?: UinputDeviceSink | null;
  /** Whether the injector owns `uinputSink` and should close it on teardown (default false). */
  ownUinputSink?: boolean;
  /**
   * Optional factory that opens a configured native `/dev/uinput` gamepad sink
   * (with kernel ioctl setup). Used on Linux startup and to reopen after a
   * `connected: false` disconnect destroys the virtual device.
   */
  createUinputSink?: () => UinputDeviceSink | null;
  /** DriverManager from v13-driver-manager.ts for Windows ViGEmBus detection. */
  driverManager?: DriverManager;
  /** Synchronous ViGEmBus presence override (for tests or pre-probed status). */
  vigemPresent?: boolean;
  /** Native/driver ViGEmBus bridge hook (Windows). */
  vigemBridge?: ViGEmBridgeLike | null;
  /** Disable opening real /dev/uinput in tests/dry-run. */
  dryRun?: boolean;
  /** GamepadRumbleRouter (or dynamic getter) for emitting `gamepad.rumble`. */
  rumbleRouter?: GamepadRumbleRouter;
  getRumbleRouter?: () => GamepadRumbleRouter | null;
  /** Room ID override when building rumble messages. */
  roomId?: string;
  /** Callback invoked whenever a `gamepad.rumble` message is emitted. */
  onRumble?: (msg: GamepadRumbleMsg) => void;
  /** Optional custom fallback button bindings (overrides defaults per button index). */
  fallbackBindings?: Partial<Record<number, FallbackActionBinding>>;
  /** Clock override (default Date.now). */
  now?: () => number;
  /** Optional logger. */
  log?: (msg: string) => void;
}

export interface GamepadInjectResult {
  applied: boolean;
  backend: GamepadBackendMode;
  fallback: boolean;
  padIndex: number;
  snapshot: NormalizedGamepadSnapshot;
  uinputEvents?: number;
}

// ---------------------------------------------------------------------------
// Pure math & encoding helpers
// ---------------------------------------------------------------------------

export function clampAxis(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  if (value > 1) return 1;
  if (value < -1) return -1;
  return value === 0 ? 0 : value;
}

export function clampTrigger(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  if (value > 1) return 1;
  if (value < 0) return 0;
  return value === 0 ? 0 : value;
}

/**
 * Clamp axis to [-1, 1], zero out values within `deadzone`, and rescale
 * remaining range smoothly to [0, 1] preserving sign.
 */
export function applyStickDeadzone(value: number, deadzone = 0.15): number {
  const clamped = clampAxis(value);
  const dz = Math.max(0, Math.min(0.95, Number.isFinite(deadzone) ? deadzone : 0.15));
  const abs = Math.abs(clamped);
  if (abs < dz) return 0;
  if (dz === 0) return clamped;
  const scaled = (abs - dz) / (1 - dz);
  const out = Math.sign(clamped) * Math.min(1, scaled);
  return out === 0 ? 0 : out;
}

export function axisToInt16(value: number): number {
  const c = clampAxis(value);
  if (c >= 0) return Math.round(c * 32767);
  return Math.max(-32768, Math.round(c * 32768));
}

export function triggerToUint8(value: number): number {
  return Math.round(clampTrigger(value) * 255);
}

/**
 * Encode one 64-bit Linux `struct input_event` (24 bytes, little-endian):
 *   int64 tv_sec, int64 tv_usec, uint16 type, uint16 code, int32 value.
 */
export function encodeUinputEvent(
  type: number,
  code: number,
  value: number,
  nowMs = Date.now(),
): Buffer {
  const buf = Buffer.alloc(24);
  const sec = BigInt(Math.floor(nowMs / 1000));
  const usec = BigInt(Math.floor((nowMs % 1000) * 1000));
  buf.writeBigInt64LE(sec, 0);
  buf.writeBigInt64LE(usec, 8);
  buf.writeUInt16LE(type & 0xffff, 16);
  buf.writeUInt16LE(code & 0xffff, 18);
  buf.writeInt32LE(value | 0, 20);
  return buf;
}

/** Check whether a uinput device path is writable by the current process. */
export function isUinputWritable(path = "/dev/uinput"): boolean {
  try {
    accessSync(path, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Default keyboard/mouse fallback bindings
// ---------------------------------------------------------------------------

export const DEFAULT_GAMEPAD_FALLBACK_BINDINGS: Readonly<Record<number, FallbackActionBinding>> = {
  0: { kind: "key", code: "Space", key: " " }, // A -> Jump / Confirm
  1: { kind: "key", code: "Escape", key: "Escape" }, // B -> Cancel / Back
  2: { kind: "key", code: "KeyR", key: "r" }, // X -> Reload / Action
  3: { kind: "key", code: "KeyE", key: "e" }, // Y -> Interact / Swap
  4: { kind: "key", code: "KeyQ", key: "q" }, // LB
  5: { kind: "key", code: "KeyF", key: "f" }, // RB
  6: { kind: "mouse", mouseButton: 2 }, // LT -> Right mouse (aim)
  7: { kind: "mouse", mouseButton: 0 }, // RT -> Left mouse (fire)
  8: { kind: "key", code: "Tab", key: "Tab" }, // Back / Select
  9: { kind: "key", code: "Enter", key: "Enter" }, // Start
  10: { kind: "key", code: "ShiftLeft", key: "Shift" }, // L3 -> Sprint
  11: { kind: "key", code: "KeyV", key: "v" }, // R3 -> Melee
  12: { kind: "key", code: "ArrowUp", key: "ArrowUp" }, // D-Pad Up
  13: { kind: "key", code: "ArrowDown", key: "ArrowDown" }, // D-Pad Down
  14: { kind: "key", code: "ArrowLeft", key: "ArrowLeft" }, // D-Pad Left
  15: { kind: "key", code: "ArrowRight", key: "ArrowRight" }, // D-Pad Right
};

const EMPTY_MODS: KeyEvent["modifiers"] = { ctrl: false, shift: false, alt: false, meta: false };

interface PadRuntimeState {
  buttonsMask: number;
  leftTrigger: number;
  rightTrigger: number;
  axes: [number, number, number, number];
  /** Fallback keys currently held by this pad (WASD + action keys). */
  heldKeys: Set<string>;
  /** Fallback mouse buttons currently held by this pad (LT/RT). */
  heldMouseButtons: Set<0 | 1 | 2>;
}

function emptyPadState(): PadRuntimeState {
  return {
    buttonsMask: 0,
    leftTrigger: 0,
    rightTrigger: 0,
    axes: [0, 0, 0, 0],
    heldKeys: new Set(),
    heldMouseButtons: new Set(),
  };
}

// ---------------------------------------------------------------------------
// VirtualGamepadInjector
// ---------------------------------------------------------------------------

export class VirtualGamepadInjector {
  readonly platform: DriverPlatform;
  private readonly input: InputAdapter;
  private readonly guard: PressedStateGuard;
  private readonly deadzone: number;
  private readonly stickDigitalThreshold: number;
  private readonly rightStickMouseSpeed: number;
  private readonly uinputPath: string;
  private readonly checkUinputWritable: (path: string) => boolean;
  private readonly createUinputSink: (() => UinputDeviceSink | null) | null;
  private readonly driverManager: DriverManager | null;
  private readonly dryRun: boolean;
  private readonly nowFn: () => number;
  private readonly logFn?: (msg: string) => void;
  private readonly fallbackBindings: Record<number, FallbackActionBinding>;
  private readonly rumbleRouter: GamepadRumbleRouter | null;
  private readonly getRumbleRouter?: () => GamepadRumbleRouter | null;
  private readonly onRumble?: (msg: GamepadRumbleMsg) => void;
  private roomId: string | undefined;

  private uinputSink: UinputDeviceSink | null = null;
  private uinputOwned = false;
  private vigemBridge: ViGEmBridgeLike | null = null;
  private vigemPresent: boolean;
  private activeBackend: GamepadBackendMode = "keyboard-mouse";
  private viewOnly = false;
  private closed = false;
  private readonly pads = new Map<number, PadRuntimeState>();

  constructor(opts: VirtualGamepadInjectorOptions) {
    this.input = opts.input;
    this.guard = opts.guard ?? new PressedStateGuard();
    this.platform = normalizePlatform(opts.platform ?? process.platform);
    this.deadzone = Math.max(0, Math.min(0.95, opts.deadzone ?? 0.15));
    this.stickDigitalThreshold = Math.max(this.deadzone, Math.min(0.99, opts.stickDigitalThreshold ?? 0.35));
    this.rightStickMouseSpeed = Number.isFinite(opts.rightStickMouseSpeed)
      ? Math.max(1, opts.rightStickMouseSpeed as number)
      : 16;
    this.uinputPath = opts.uinputPath ?? "/dev/uinput";
    this.checkUinputWritable = opts.isUinputWritable ?? isUinputWritable;
    this.createUinputSink = opts.createUinputSink ?? null;
    this.driverManager = opts.driverManager ?? null;
    this.dryRun = opts.dryRun ?? false;
    this.nowFn = opts.now ?? Date.now;
    this.logFn = opts.log;
    this.rumbleRouter = opts.rumbleRouter ?? null;
    this.getRumbleRouter = opts.getRumbleRouter;
    this.roomId = opts.roomId;
    this.onRumble = opts.onRumble;

    this.fallbackBindings = { ...DEFAULT_GAMEPAD_FALLBACK_BINDINGS };
    if (opts.fallbackBindings) {
      for (const [k, v] of Object.entries(opts.fallbackBindings)) {
        if (v) this.fallbackBindings[Number(k)] = v;
      }
    }

    this.vigemBridge = opts.vigemBridge ?? null;
    this.vigemPresent = opts.vigemPresent ?? false;

    if (this.vigemBridge?.onRumble) {
      this.vigemBridge.onRumble((ev) => {
        this.reportRumble(ev);
      });
    }

    if (opts.uinputSink) {
      this.uinputSink = opts.uinputSink;
      this.uinputOwned = opts.ownUinputSink ?? false;
      this.uinputSink.onRumble?.((ev) => {
        this.reportRumble(ev);
      });
    }

    this.selectInitialBackend();
  }

  private tryOpenNativeUinputSink(): UinputDeviceSink | null {
    if (!this.createUinputSink) return null;
    try {
      const sink = this.createUinputSink();
      if (!sink) return null;
      this.uinputSink = sink;
      this.uinputOwned = true;
      sink.onRumble?.((ev) => {
        this.reportRumble(ev);
      });
      return sink;
    } catch {
      return null;
    }
  }

  private selectInitialBackend(): void {
    if (this.platform === "linux") {
      if (this.uinputSink) {
        this.activeBackend = "uinput";
        return;
      }
      if (!this.dryRun && this.createUinputSink && this.checkUinputWritable(this.uinputPath)) {
        if (this.tryOpenNativeUinputSink()) {
          this.activeBackend = "uinput";
          return;
        }
      }
      this.activeBackend = "keyboard-mouse";
      return;
    }

    if (this.platform === "win32") {
      const resolved = resolveGamepadFallback(this.vigemPresent && this.vigemBridge !== null);
      this.activeBackend = resolved.fallback ? "keyboard-mouse" : "vigem";
      return;
    }

    // macOS has no virtual gamepad driver in v13 -> keyboard/mouse fallback.
    this.activeBackend = "keyboard-mouse";
  }

  /**
   * Asynchronously probe the OS driver status via `v13-driver-manager.ts`
   * (`win-virtual-gamepad` on Windows, `linux-uinput-gamepad` on Linux) and
   * update the active backend using `resolveGamepadFallback`.
   */
  async probeDriverStatus(): Promise<DriverStatus | null> {
    if (!this.driverManager) return null;
    if (this.platform === "win32") {
      const st = await this.driverManager.status("win-virtual-gamepad");
      this.vigemPresent = st.present;
      const resolved = resolveGamepadFallback(st.present && this.vigemBridge !== null);
      this.activeBackend = resolved.fallback ? "keyboard-mouse" : "vigem";
      return st;
    }
    if (this.platform === "linux") {
      const st = await this.driverManager.status("linux-uinput-gamepad");
      if (st.present && !this.uinputSink && !this.dryRun && this.createUinputSink) {
        this.tryOpenNativeUinputSink();
      }
      const resolved = resolveGamepadFallback(st.present && this.uinputSink !== null);
      this.activeBackend = resolved.fallback ? "keyboard-mouse" : "uinput";
      return st;
    }
    return null;
  }

  get backend(): GamepadBackendMode {
    return this.activeBackend;
  }

  get usingFallback(): boolean {
    return this.activeBackend === "keyboard-mouse";
  }

  setViewOnly(on: boolean): void {
    this.viewOnly = on;
    if (on) this.releaseAll("view_only");
  }

  setRoomId(roomId: string | undefined): void {
    this.roomId = roomId;
  }

  /** Normalize any protocol / v10 / v11 `gamepad.state` payload. */
  normalizeSnapshot(msg: GamepadStateInput | GamepadState): NormalizedGamepadSnapshot {
    const rawPad = typeof (msg as GamepadStateInput).padIndex === "number"
      ? (msg as GamepadStateInput).padIndex!
      : typeof (msg as GamepadStateInput).index === "number"
        ? (msg as GamepadStateInput).index!
        : 0;
    const padIndex = Number.isInteger(rawPad) && rawPad >= 0 && rawPad <= 3 ? rawPad : 0;

    let buttonsMask = 0;
    let leftTrigger = 0;
    let rightTrigger = 0;

    const rawButtons = msg.buttons;
    if (typeof rawButtons === "number" && Number.isFinite(rawButtons)) {
      buttonsMask = (rawButtons >>> 0) & 0x1ffff;
      if ((buttonsMask & (1 << 6)) !== 0) leftTrigger = 1;
      if ((buttonsMask & (1 << 7)) !== 0) rightTrigger = 1;
    } else if (Array.isArray(rawButtons)) {
      const limit = Math.min(rawButtons.length, 17);
      for (let i = 0; i < limit; i++) {
        const entry = rawButtons[i];
        let pressed = false;
        let val = 0;
        if (typeof entry === "boolean") {
          pressed = entry;
          val = entry ? 1 : 0;
        } else if (typeof entry === "number") {
          val = clampTrigger(entry);
          pressed = val >= 0.5;
        } else if (entry && typeof entry === "object") {
          val = typeof entry.value === "number" ? clampTrigger(entry.value) : entry.pressed ? 1 : 0;
          pressed = Boolean(entry.pressed) || val >= 0.5;
        }
        if (pressed) buttonsMask |= 1 << i;
        if (i === 6) leftTrigger = Math.max(leftTrigger, val);
        if (i === 7) rightTrigger = Math.max(rightTrigger, val);
      }
    }

    const named = (msg as GamepadStateInput).namedButtons;
    if (named && typeof named === "object") {
      for (const [name, rawVal] of Object.entries(named)) {
        const idx = NAMED_BUTTON_TO_INDEX[name.toUpperCase()];
        if (idx === undefined) continue;
        const val = typeof rawVal === "number" ? clampTrigger(rawVal) : rawVal ? 1 : 0;
        const pressed = typeof rawVal === "boolean" ? rawVal : val >= 0.5;
        if (pressed) buttonsMask |= 1 << idx;
        if (idx === 6) leftTrigger = Math.max(leftTrigger, val);
        if (idx === 7) rightTrigger = Math.max(rightTrigger, val);
      }
    }

    const rawAxes = Array.isArray(msg.axes) ? msg.axes : [];
    const lx = applyStickDeadzone(rawAxes[0] ?? 0, this.deadzone);
    const ly = applyStickDeadzone(rawAxes[1] ?? 0, this.deadzone);
    const rx = applyStickDeadzone(rawAxes[2] ?? 0, this.deadzone);
    const ry = applyStickDeadzone(rawAxes[3] ?? 0, this.deadzone);

    // Optional analog trigger axes (axes[4], axes[5]) when triggers weren't supplied in buttons.
    if (rawAxes.length >= 5 && leftTrigger === 0 && typeof rawAxes[4] === "number" && Number.isFinite(rawAxes[4])) {
      leftTrigger = clampTrigger((clampAxis(rawAxes[4]) + 1) / 2);
      if (leftTrigger >= 0.5) buttonsMask |= 1 << 6;
    }
    if (rawAxes.length >= 6 && rightTrigger === 0 && typeof rawAxes[5] === "number" && Number.isFinite(rawAxes[5])) {
      rightTrigger = clampTrigger((clampAxis(rawAxes[5]) + 1) / 2);
      if (rightTrigger >= 0.5) buttonsMask |= 1 << 7;
    }

    return {
      padIndex,
      buttonsMask,
      leftTrigger,
      rightTrigger,
      axes: [lx, ly, rx, ry],
    };
  }

  /** Inject one incoming `gamepad.state` snapshot into the active backend. */
  inject(msg: GamepadStateInput | GamepadState): GamepadInjectResult {
    const snap = this.normalizeSnapshot(msg);
    if (typeof msg.roomId === "string" && msg.roomId.length > 0) {
      this.roomId = msg.roomId;
    }
    if (this.viewOnly || this.closed) {
      return {
        applied: false,
        backend: this.activeBackend,
        fallback: this.usingFallback,
        padIndex: snap.padIndex,
        snapshot: snap,
      };
    }

    if ((msg as GamepadStateInput).connected === false) {
      this.releasePad(snap.padIndex, "pad_disconnected");
      return {
        applied: true,
        backend: this.activeBackend,
        fallback: this.usingFallback,
        padIndex: snap.padIndex,
        snapshot: snap,
      };
    }

    const prev = this.ensurePad(snap.padIndex);

    if (this.activeBackend === "uinput") {
      if (!this.uinputSink && !this.dryRun && this.createUinputSink) {
        if (!this.tryOpenNativeUinputSink()) {
          this.logFn?.("[gamepad] /dev/uinput reopen failed; falling back to keyboard/mouse mapping");
          this.activeBackend = "keyboard-mouse";
        }
      }
      if (this.activeBackend === "uinput" && this.uinputSink) {
        const emitted = this.injectUinput(prev, snap);
        if (emitted >= 0) {
          this.savePadState(prev, snap);
          return {
            applied: true,
            backend: "uinput",
            fallback: false,
            padIndex: snap.padIndex,
            snapshot: snap,
            uinputEvents: emitted,
          };
        }
        // uinput write failed -> gracefully degrade to keyboard/mouse fallback.
        this.logFn?.("[gamepad] /dev/uinput write failed; falling back to keyboard/mouse mapping");
        if (this.uinputOwned) {
          this.uinputSink.close();
          this.uinputOwned = false;
        }
        this.uinputSink = null;
        this.activeBackend = "keyboard-mouse";
      }
    }

    if (this.activeBackend === "vigem" && this.vigemBridge) {
      const ok = this.injectVigem(snap);
      if (ok) {
        this.savePadState(prev, snap);
        return {
          applied: true,
          backend: "vigem",
          fallback: false,
          padIndex: snap.padIndex,
          snapshot: snap,
        };
      }
      this.logFn?.("[gamepad] ViGEmBus dispatch failed; falling back to keyboard/mouse mapping");
      this.activeBackend = "keyboard-mouse";
    }

    this.injectKeyboardMouseFallback(prev, snap);
    this.savePadState(prev, snap);
    return {
      applied: true,
      backend: "keyboard-mouse",
      fallback: true,
      padIndex: snap.padIndex,
      snapshot: snap,
    };
  }

  /**
   * Report host-side vibration (from a virtual gamepad driver or test harness)
   * and emit a rate-limited `gamepad.rumble` message via `GamepadRumbleRouter`.
   */
  reportRumble(ev: GamepadRumbleEvent, atMs?: number): GamepadRumbleMsg | null {
    if (this.closed) return null;
    const router = this.getRumbleRouter?.() ?? this.rumbleRouter;
    if (!router) return null;
    const roomId = ev.roomId ?? this.roomId;
    try {
      const built = router.build(
        {
          padIndex: ev.padIndex,
          strongMagnitude: ev.strongMagnitude,
          weakMagnitude: ev.weakMagnitude,
          durationMs: ev.durationMs,
          startDelayMs: ev.startDelayMs,
          roomId,
        },
        atMs,
      );
      if (built) this.onRumble?.(built);
      return built;
    } catch {
      return null;
    }
  }

  /** Release all held buttons, keys, mouse buttons, and axes across all pads. */
  releaseAll(reason = "disconnect"): void {
    for (const padIndex of [...this.pads.keys()]) {
      this.releasePad(padIndex, reason);
    }
  }

  /** Release one gamepad slot cleanly. */
  releasePad(padIndex: number, reason = "disconnect"): void {
    const prev = this.pads.get(padIndex);
    const clientId = this.clientIdFor(padIndex);

    // Always drain PressedStateGuard so no fallback keys or mouse buttons stick.
    const releases = this.guard.releaseAll(clientId);
    for (const rel of releases) {
      if (rel.kind === "key.up" || rel.kind === "mouse.up") {
        try {
          this.input.apply(rel);
        } catch {
          /* best effort */
        }
      }
    }

    if (prev) {
      prev.heldKeys.clear();
      prev.heldMouseButtons.clear();

      const zeroSnap: NormalizedGamepadSnapshot = {
        padIndex,
        buttonsMask: 0,
        leftTrigger: 0,
        rightTrigger: 0,
        axes: [0, 0, 0, 0],
      };

      const hadState =
        prev.buttonsMask !== 0 ||
        prev.leftTrigger !== 0 ||
        prev.rightTrigger !== 0 ||
        prev.axes.some((a) => a !== 0);

      if (hadState) {
        if (this.activeBackend === "uinput" && this.uinputSink) {
          this.injectUinput(prev, zeroSnap);
        } else if (this.activeBackend === "vigem" && this.vigemBridge) {
          this.injectVigem(zeroSnap);
        }
      }
      this.savePadState(prev, zeroSnap);
    }

    if (reason === "pad_disconnected") {
      this.pads.delete(padIndex);
      if (this.activeBackend === "vigem" && this.vigemBridge?.disconnect) {
        try {
          this.vigemBridge.disconnect(padIndex);
        } catch {
          /* ignore */
        }
      }
      if (
        this.activeBackend === "uinput" &&
        this.pads.size === 0 &&
        this.uinputOwned &&
        this.uinputSink &&
        this.createUinputSink
      ) {
        try {
          this.uinputSink.close();
        } catch {
          /* ignore */
        }
        this.uinputSink = null;
        this.uinputOwned = false;
      }
    }
  }

  /** Close injector and release all held inputs and native handles. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.releaseAll("close");
    this.closed = true;
    if (this.uinputSink && this.uinputOwned) {
      try {
        this.uinputSink.close();
      } catch {
        /* ignore */
      }
    }
    this.uinputSink = null;
    this.uinputOwned = false;
    if (this.vigemBridge?.disconnect) {
      for (const padIndex of this.pads.keys()) {
        try {
          this.vigemBridge.disconnect(padIndex);
        } catch {
          /* ignore */
        }
      }
    }
    if (this.vigemBridge?.close) {
      try {
        this.vigemBridge.close();
      } catch {
        /* ignore */
      }
    }
    this.pads.clear();
  }

  // -------------------------------------------------------------------------
  // Private backend implementations
  // -------------------------------------------------------------------------

  private clientIdFor(padIndex: number): string {
    return `gamepad:${padIndex}`;
  }

  private ensurePad(padIndex: number): PadRuntimeState {
    let st = this.pads.get(padIndex);
    if (!st) {
      st = emptyPadState();
      this.pads.set(padIndex, st);
      if (this.activeBackend === "vigem" && this.vigemBridge?.connect) {
        try {
          this.vigemBridge.connect(padIndex);
        } catch {
          /* ignore */
        }
      }
    }
    return st;
  }

  private savePadState(dst: PadRuntimeState, snap: NormalizedGamepadSnapshot): void {
    dst.buttonsMask = snap.buttonsMask;
    dst.leftTrigger = snap.leftTrigger;
    dst.rightTrigger = snap.rightTrigger;
    dst.axes = [snap.axes[0], snap.axes[1], snap.axes[2], snap.axes[3]];
  }

  /** Returns number of uinput events emitted, or -1 if the sink failed. */
  private injectUinput(prev: PadRuntimeState, snap: NormalizedGamepadSnapshot): number {
    const sink = this.uinputSink;
    if (!sink) return -1;
    const now = this.nowFn();
    let count = 0;

    const sendEv = (type: number, code: number, value: number): boolean => {
      const ok = sink.emit({
        type,
        code,
        value,
        buffer: encodeUinputEvent(type, code, value, now),
      });
      if (ok) count++;
      return ok;
    };

    // Digital buttons (0..16)
    const diff = prev.buttonsMask ^ snap.buttonsMask;
    for (let i = 0; i < BUTTON_INDEX_TO_UINPUT.length; i++) {
      if ((diff & (1 << i)) !== 0) {
        const pressed = (snap.buttonsMask & (1 << i)) !== 0 ? 1 : 0;
        if (!sendEv(EV_KEY, BUTTON_INDEX_TO_UINPUT[i], pressed)) return -1;
      }
    }

    // D-pad hat axes (ABS_HAT0X / ABS_HAT0Y)
    const prevHatX = ((prev.buttonsMask & (1 << 15)) ? 1 : 0) - ((prev.buttonsMask & (1 << 14)) ? 1 : 0);
    const nextHatX = ((snap.buttonsMask & (1 << 15)) ? 1 : 0) - ((snap.buttonsMask & (1 << 14)) ? 1 : 0);
    if (prevHatX !== nextHatX) {
      if (!sendEv(EV_ABS, UINPUT_GAMEPAD_AXES.ABS_HAT0X, nextHatX)) return -1;
    }
    const prevHatY = ((prev.buttonsMask & (1 << 13)) ? 1 : 0) - ((prev.buttonsMask & (1 << 12)) ? 1 : 0);
    const nextHatY = ((snap.buttonsMask & (1 << 13)) ? 1 : 0) - ((snap.buttonsMask & (1 << 12)) ? 1 : 0);
    if (prevHatY !== nextHatY) {
      if (!sendEv(EV_ABS, UINPUT_GAMEPAD_AXES.ABS_HAT0Y, nextHatY)) return -1;
    }

    // Analog sticks (ABS_X, ABS_Y, ABS_RX, ABS_RY)
    const axisCodes = [
      UINPUT_GAMEPAD_AXES.ABS_X,
      UINPUT_GAMEPAD_AXES.ABS_Y,
      UINPUT_GAMEPAD_AXES.ABS_RX,
      UINPUT_GAMEPAD_AXES.ABS_RY,
    ];
    for (let i = 0; i < 4; i++) {
      const prevVal = axisToInt16(prev.axes[i]);
      const nextVal = axisToInt16(snap.axes[i]);
      if (prevVal !== nextVal) {
        if (!sendEv(EV_ABS, axisCodes[i], nextVal)) return -1;
      }
    }

    // Analog triggers (ABS_Z, ABS_RZ)
    const prevLt = triggerToUint8(prev.leftTrigger);
    const nextLt = triggerToUint8(snap.leftTrigger);
    if (prevLt !== nextLt) {
      if (!sendEv(EV_ABS, UINPUT_GAMEPAD_AXES.ABS_Z, nextLt)) return -1;
    }
    const prevRt = triggerToUint8(prev.rightTrigger);
    const nextRt = triggerToUint8(snap.rightTrigger);
    if (prevRt !== nextRt) {
      if (!sendEv(EV_ABS, UINPUT_GAMEPAD_AXES.ABS_RZ, nextRt)) return -1;
    }

    if (count > 0) {
      if (!sendEv(EV_SYN, SYN_REPORT, 0)) return -1;
    }
    return count;
  }

  private injectVigem(snap: NormalizedGamepadSnapshot): boolean {
    if (!this.vigemBridge) return false;
    let xusbButtons = 0;
    for (let i = 0; i < BUTTON_INDEX_TO_XUSB.length; i++) {
      if ((snap.buttonsMask & (1 << i)) !== 0) {
        xusbButtons |= BUTTON_INDEX_TO_XUSB[i];
      }
    }
    const report: ViGEmReport = {
      padIndex: snap.padIndex,
      buttons: xusbButtons,
      leftTrigger: triggerToUint8(snap.leftTrigger),
      rightTrigger: triggerToUint8(snap.rightTrigger),
      thumbLX: axisToInt16(snap.axes[0]),
      // XInput Y axis is inverted relative to Web Gamepad API (+up, -down).
      thumbLY: axisToInt16(-snap.axes[1]),
      thumbRX: axisToInt16(snap.axes[2]),
      thumbRY: axisToInt16(-snap.axes[3]),
    };
    try {
      return this.vigemBridge.submitReport(report) === true;
    } catch {
      return false;
    }
  }

  private injectKeyboardMouseFallback(prev: PadRuntimeState, snap: NormalizedGamepadSnapshot): void {
    const clientId = this.clientIdFor(snap.padIndex);
    const desiredKeys = new Map<string, string>(); // code -> key
    const desiredMouseButtons = new Set<0 | 1 | 2>();

    // Left stick -> WASD
    const [lx, ly, rx, ry] = snap.axes;
    const thr = this.stickDigitalThreshold;
    if (lx < -thr) desiredKeys.set("KeyA", "a");
    if (lx > thr) desiredKeys.set("KeyD", "d");
    if (ly < -thr) desiredKeys.set("KeyW", "w");
    if (ly > thr) desiredKeys.set("KeyS", "s");

    // Digital & trigger buttons -> configured fallback bindings
    for (let i = 0; i < 16; i++) {
      const pressed =
        (snap.buttonsMask & (1 << i)) !== 0 ||
        (i === 6 && snap.leftTrigger >= 0.5) ||
        (i === 7 && snap.rightTrigger >= 0.5);
      if (!pressed) continue;
      const binding = this.fallbackBindings[i];
      if (!binding) continue;
      if (binding.kind === "key" && binding.code) {
        desiredKeys.set(binding.code, binding.key ?? binding.code);
      } else if (binding.kind === "mouse" && binding.mouseButton !== undefined) {
        desiredMouseButtons.add(binding.mouseButton);
      }
    }

    // Release keys no longer desired
    for (const code of [...prev.heldKeys]) {
      if (!desiredKeys.has(code)) {
        prev.heldKeys.delete(code);
        this.guard.noteKeyUp(clientId, code);
        this.input.apply({ kind: "key.up", code, key: code, modifiers: { ...EMPTY_MODS } });
      }
    }

    // Press newly desired keys
    for (const [code, key] of desiredKeys) {
      if (!prev.heldKeys.has(code)) {
        const ev: KeyEvent = { kind: "key.down", code, key, modifiers: { ...EMPTY_MODS } };
        if (this.guard.noteKeyDown(clientId, ev)) {
          prev.heldKeys.add(code);
          this.input.apply(ev);
        }
      }
    }

    const st = this.input.state?.();
    const curX = typeof st?.mouseX === "number" ? st.mouseX : 640;
    const curY = typeof st?.mouseY === "number" ? st.mouseY : 360;

    // Release mouse buttons no longer desired
    for (const btn of [...prev.heldMouseButtons]) {
      if (!desiredMouseButtons.has(btn)) {
        prev.heldMouseButtons.delete(btn);
        this.guard.noteMouseUp(clientId, btn);
        this.input.apply({ kind: "mouse.up", button: btn, x: curX, y: curY });
      }
    }

    // Press newly desired mouse buttons
    for (const btn of desiredMouseButtons) {
      if (!prev.heldMouseButtons.has(btn)) {
        prev.heldMouseButtons.add(btn);
        this.guard.noteMouseDown(clientId, btn, curX, curY);
        this.input.apply({ kind: "mouse.down", button: btn, x: curX, y: curY });
      }
    }

    // Right stick -> relative mouse delta
    if (rx !== 0 || ry !== 0) {
      const dx = Math.round(rx * this.rightStickMouseSpeed);
      const dy = Math.round(ry * this.rightStickMouseSpeed);
      if (dx !== 0 || dy !== 0) {
        if (typeof this.input.applyRelativeMouse === "function") {
          this.input.applyRelativeMouse(dx, dy);
        } else {
          this.input.apply({
            kind: "mouse.move",
            x: Math.max(0, curX + dx),
            y: Math.max(0, curY + dy),
          });
        }
      }
    }
  }
}
