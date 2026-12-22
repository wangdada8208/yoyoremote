/**
 * Input injection adapters (agent-side).
 *
 * SyntheticInput keeps a visible remote-desktop state (cursor position,
 * pressed buttons, typed text, scroll) that the synthetic capture renders -
 * the control loop stays observable end-to-end.
 *
 * XdotoolInput maps DOM keyboard codes to xdotool keysyms and injects into a
 * real X11 desktop when DISPLAY + xdotool exist.
 *
 * NativeX11InputAdapter (v10 fast path) injects via the compiled
 * `yoyo_x11_hid.node` addon (XTest) when `--input x11` is passed, or when
 * DISPLAY is set and X11 capture/live input is enabled. It falls back
 * gracefully to synthetic/xdotool when no X11 display is present or in
 * dry/log mode, and closes its display cleanly on shutdown.
 *
 * v12 tri-platform native paths: on `win32` createInput auto-tries
 * `NativeWin32Input` (SendInput, packages/native-core/win32.ts) and on
 * `darwin` `NativeMacOsInput` (CGEvent, packages/native-core/macos.ts)
 * whenever the compiled addon is built, falling back cleanly to
 * synthetic when it is not (explicit `--input synthetic` always wins).
 *
 * Strict policy: `setViewOnly(true)` blocks EVERY injection (privacy_screen
 * etc. can also lock input via `setLocked`). The agent core enforces
 * view_only before events even reach here, and this is the second gate.
 */
import type { InputEvent, InputShortcutKind, KeyEvent } from "@yoyoremote/protocol";
import type { CaptureAdapter, RemoteState } from "./capture.ts";
import {
  createArgvCommandRunner,
  isOsExecEnabled,
  type CommandRunner,
  type CommandSpec,
} from "./platform-os.ts";

export interface NativePenInput {
  x: number;
  y: number;
  xNorm?: number;
  yNorm?: number;
  width?: number;
  height?: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  tip: boolean;
  barrel: boolean;
  eraser: boolean;
  inRange: boolean;
  phase: "hover" | "contact" | "up";
  pointerId?: number;
}

export interface NativeTouchContactInput {
  id: number;
  x: number;
  y: number;
  xNorm?: number;
  yNorm?: number;
  width?: number;
  height?: number;
  pressure: number;
  phase: "start" | "move" | "end" | "cancel";
}

export interface InputAdapter {
  /** Apply one input event; returns whether it was applied. */
  apply(event: InputEvent): boolean;
  /** Inject raw relative mouse motion (FPS pointer lock). */
  applyRelativeMouse?(dx: number, dy: number, wheel?: number, buttons?: number): boolean;
  /** Inject a native stylus/pen frame. Returns false when native pen is unavailable (caller falls back to mouse). */
  applyPen?(pen: NativePenInput): boolean;
  /** Inject a native multi-contact touch frame. Returns false when unavailable (caller falls back to mouse). */
  applyMultitouch?(contacts: NativeTouchContactInput[]): boolean;
  /** Trigger OS Secure Attention Sequence (Ctrl+Alt+Del) via Win32 SendSAS when available. */
  sendSas?(): boolean;
  /** Release any active native pen/touch pointers (disconnect / viewOnly). */
  releasePointers?(): void;
  /** Current observable state (for the synthetic renderer). */
  state(): RemoteState;
  /** Privacy mode: refuse all input (view_only / privacy_screen). */
  setViewOnly?(on: boolean): void;
  /** Set active display origin (x, y) to offset absolute pointer injection on secondary monitors. */
  setDisplayOrigin?(x: number, y: number): void;
  close(): void;
}

// ---------------------------------------------------------------------------
// Synthetic adapter
// ---------------------------------------------------------------------------

export class SyntheticInput implements InputAdapter {
  private _state: RemoteState = { mouseX: 640, mouseY: 360, mouseDown: false, typed: "", scrollY: 0 };
  private capture: CaptureAdapter | null = null;
  private viewOnly = false;

  attachCapture(c: CaptureAdapter): void {
    this.capture = c;
    c.setState?.(this._state);
  }

  setViewOnly(on: boolean): void {
    this.viewOnly = on;
    if (on) {
      this._state.mouseDown = false;
    }
  }

  apply(event: InputEvent): boolean {
    if (this.viewOnly) return false; // 观看模式：输入一律拒绝
    switch (event.kind) {
      case "mouse.move":
        this._state.mouseX = event.x;
        this._state.mouseY = event.y;
        break;
      case "mouse.down":
        this._state.mouseDown = true;
        this._state.mouseX = event.x;
        this._state.mouseY = event.y;
        // Click-to-focus interactive synthetic desktop windows (top-most first)
        if (event.x >= 180 && event.x <= 640 && event.y >= 320 && event.y <= 620) this._state.activeWindow = 2;
        else if (event.x >= 420 && event.x <= 880 && event.y >= 150 && event.y <= 450) this._state.activeWindow = 1;
        else if (event.x >= 40 && event.x <= 500 && event.y >= 56 && event.y <= 356) this._state.activeWindow = 0;
        break;
      case "mouse.up":
        this._state.mouseDown = false;
        break;
      case "mouse.wheel":
        this._state.scrollY = Math.max(0, this._state.scrollY + event.deltaY);
        break;
      case "key.down": {
        if (event.key === "Backspace") {
          this._state.typed = this._state.typed.slice(0, -1);
        } else if (event.key === "Enter") {
          this._state.typed = "";
        } else if (event.key.length === 1) {
          this._state.typed = (this._state.typed + event.key).slice(-64);
        }
        break;
      }
      case "key.up":
        break;
      case "text.input":
        this._state.typed = (this._state.typed + event.text).slice(-64);
        break;
      default:
        return false;
    }
    this.capture?.setState?.(this._state);
    return true;
  }

  applyRelativeMouse(dx: number, dy: number, wheel = 0): boolean {
    if (this.viewOnly) return false;
    this._state.mouseX = Math.max(0, this._state.mouseX + Math.round(dx));
    this._state.mouseY = Math.max(0, this._state.mouseY + Math.round(dy));
    if (wheel !== 0) {
      this._state.scrollY = Math.max(0, this._state.scrollY + wheel);
    }
    this.capture?.setState?.(this._state);
    return true;
  }

  state(): RemoteState {
    return this._state;
  }

  close(): void {}
}

// ---------------------------------------------------------------------------
// xdotool adapter (real X11)
// ---------------------------------------------------------------------------

/** Map a subset of DOM KeyboardEvent.code to xdotool keysyms. */
const CODE_TO_KEYSYM: Record<string, string> = {
  KeyA: "a", KeyB: "b", KeyC: "c", KeyD: "d", KeyE: "e", KeyF: "f", KeyG: "g",
  KeyH: "h", KeyI: "i", KeyJ: "j", KeyK: "k", KeyL: "l", KeyM: "m", KeyN: "n",
  KeyO: "o", KeyP: "p", KeyQ: "q", KeyR: "r", KeyS: "s", KeyT: "t", KeyU: "u",
  KeyV: "v", KeyW: "w", KeyX: "x", KeyY: "y", KeyZ: "z",
  Digit0: "0", Digit1: "1", Digit2: "2", Digit3: "3", Digit4: "4",
  Digit5: "5", Digit6: "6", Digit7: "7", Digit8: "8", Digit9: "9",
  Space: "space", Enter: "Return", Escape: "Escape", Backspace: "BackSpace",
  Tab: "Tab", CapsLock: "Caps_Lock", ShiftLeft: "Shift_L", ShiftRight: "Shift_R",
  ControlLeft: "Control_L", ControlRight: "Control_R", AltLeft: "Alt_L",
  AltRight: "Alt_R", MetaLeft: "Super_L", MetaRight: "Super_R",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  Home: "Home", End: "End", PageUp: "Page_Up", PageDown: "Page_Down",
  F1: "F1", F2: "F2", F3: "F3", F4: "F4", F5: "F5", F6: "F6",
  F7: "F7", F8: "F8", F9: "F9", F10: "F10", F11: "F11", F12: "F12",
};

import { spawnSync } from "node:child_process";
import { NativeX11Input } from "../../native-core/x11-hid.ts";
import { NativeWin32Input } from "../../native-core/win32.ts";
import { NativeMacOsInput } from "../../native-core/macos.ts";

export class XdotoolInput implements InputAdapter {
  private viewOnly = false;
  private originX = 0;
  private originY = 0;

  setViewOnly(on: boolean): void {
    this.viewOnly = on;
  }

  setDisplayOrigin(x: number, y: number): void {
    this.originX = Number.isFinite(x) ? Math.round(x) : 0;
    this.originY = Number.isFinite(y) ? Math.round(y) : 0;
  }

  apply(event: InputEvent): boolean {
    if (this.viewOnly) return false;
    const run = (args: string[]) => {
      try {
        const r = spawnSync("xdotool", args, { stdio: "ignore", timeout: 2000 });
        return r.status === 0;
      } catch {
        return false;
      }
    };
    switch (event.kind) {
      case "mouse.move":
        return run(["mousemove", "--sync", String(Math.round(this.originX + event.x)), String(Math.round(this.originY + event.y))]);
      case "mouse.down":
        return run(["mousedown", String(event.button + 1)]);
      case "mouse.up":
        return run(["mouseup", String(event.button + 1)]);
      case "mouse.wheel": {
        const btn = event.deltaY > 0 ? "5" : "4";
        return run(["click", btn]);
      }
      case "key.down": {
        const mods: string[] = [];
        if (event.modifiers.ctrl) mods.push("ctrl");
        if (event.modifiers.shift) mods.push("shift");
        if (event.modifiers.alt) mods.push("alt");
        if (event.modifiers.meta) mods.push("super");
        const keysym = CODE_TO_KEYSYM[event.code] ?? event.key.toLowerCase();
        return run(["key", "--clearmodifiers", ...mods, keysym]);
      }
      case "key.up":
        return true;
      case "text.input":
        return run(["type", "--clearmodifiers", "--", event.text]);
      default:
        return false;
    }
  }

  applyRelativeMouse(dx: number, dy: number): boolean {
    if (this.viewOnly) return false;
    try {
      const r = spawnSync("xdotool", ["mousemove_relative", "--sync", "--", String(Math.round(dx)), String(Math.round(dy))], {
        stdio: "ignore",
        timeout: 2000,
      });
      return r.status === 0;
    } catch {
      return false;
    }
  }

  state(): RemoteState {
    return { mouseX: 0, mouseY: 0, mouseDown: false, typed: "", scrollY: 0 };
  }

  close(): void {}
}

// ---------------------------------------------------------------------------
// Native X11 input adapter (v10 fast path): yoyo_x11_hid.node XTest
// ---------------------------------------------------------------------------
//
// DOM KeyboardEvent.code -> X11 keycode. Uses the standard evdev keycode
// table (same numbering xdotool/X11 evdev uses: KeyA=38 …). Unknown codes
// fall back to 0 (no-op-but-applied) rather than injecting garbage.

const CODE_TO_EVDEV_KEYCODE: Record<string, number> = {
  Escape: 9,
  Digit1: 10, Digit2: 11, Digit3: 12, Digit4: 13, Digit5: 14,
  Digit6: 15, Digit7: 16, Digit8: 17, Digit9: 18, Digit0: 19,
  Minus: 20, Equal: 21, Backspace: 22, Tab: 23,
  KeyQ: 24, KeyW: 25, KeyE: 26, KeyR: 27, KeyT: 28,
  KeyY: 29, KeyU: 30, KeyI: 31, KeyO: 32, KeyP: 33,
  BracketLeft: 34, BracketRight: 35, Enter: 36, ControlLeft: 37,
  KeyA: 38, KeyS: 39, KeyD: 40, KeyF: 41, KeyG: 42,
  KeyH: 43, KeyJ: 44, KeyK: 45, KeyL: 46, Semicolon: 47,
  Quote: 48, Backquote: 49, ShiftLeft: 50, Backslash: 51,
  KeyZ: 52, KeyX: 53, KeyC: 54, KeyV: 55, KeyB: 56,
  KeyN: 57, KeyM: 58, Comma: 59, Period: 60, Slash: 61, ShiftRight: 62,
  AltLeft: 64, Space: 65, CapsLock: 66,
  F1: 67, F2: 68, F3: 69, F4: 70, F5: 71, F6: 72, F7: 73, F8: 74, F9: 75, F10: 76,
  NumLock: 77, ScrollLock: 78,
  Numpad7: 79, Numpad8: 80, Numpad9: 81, NumpadSubtract: 82,
  Numpad4: 83, Numpad5: 84, Numpad6: 85, NumpadAdd: 86,
  Numpad1: 87, Numpad2: 88, Numpad3: 89, Numpad0: 90, NumpadDecimal: 91,
  F11: 95, F12: 96,
  ArrowUp: 111, ArrowDown: 116, ArrowLeft: 113, ArrowRight: 114,
  Home: 110, End: 115, PageUp: 112, PageDown: 117,
  Insert: 118, Delete: 119,
  ControlRight: 105, AltRight: 108, MetaLeft: 133, MetaRight: 134,
};

/** DOM code (or key) → evdev/X11 keycode; 0 when unmapped. */
export function keyCodeToX11Keycode(code: string, key?: string): number {
  const byCode = CODE_TO_EVDEV_KEYCODE[code];
  if (byCode !== undefined) return byCode;
  if (key && key.length === 1) {
    const upper = key.toUpperCase();
    const letter = CODE_TO_EVDEV_KEYCODE[`Key${upper}`];
    if (letter !== undefined) return letter;
    const digit = CODE_TO_EVDEV_KEYCODE[`Digit${key}`];
    if (digit !== undefined) return digit;
  }
  if (key === " ") return CODE_TO_EVDEV_KEYCODE.Space ?? 65;
  return 0;
}

export interface NativeX11InputLike {
  move(x: number, y: number): boolean;
  moveRelative?(dx: number, dy: number): boolean;
  button(button: number, down: boolean): boolean;
  keycode(keycode: number, down: boolean): boolean;
  injectUnicodeText?(text: string): boolean | void;
  injectPen?(pen: NativePenInput): boolean;
  injectTouch?(contacts: NativeTouchContactInput[]): boolean;
  releasePointers?(): boolean;
  close(): boolean;
}

let nativeInputCtor: (new (displayName?: string) => NativeX11InputLike) | null | undefined;

function loadNativeX11InputCtor(): (new (displayName?: string) => NativeX11InputLike) | null {
  if (nativeInputCtor !== undefined) return nativeInputCtor;
  nativeInputCtor = typeof NativeX11Input === "function" ? NativeX11Input : null;
  return nativeInputCtor;
}

/** True when the native X11 input class can be loaded at all. */
export function isNativeX11InputAvailable(): boolean {
  return loadNativeX11InputCtor() !== null;
}

export interface NativeX11InputOptions {
  displayName?: string;
  /** Dry/log mode: record events in state, never touch the X server. */
  dryRun?: boolean;
  /** Optional injected native handle (primarily for testing). */
  inner?: NativeX11InputLike;
}

/**
 * InputAdapter backed by `NativeX11Input` (XTest). Maintains the same
 * observable RemoteState as SyntheticInput (so synthetic capture still
 * renders state if attached) while ALSO injecting into the real X server.
 * Construction throws when the display can't be opened (factory catches).
 */
export class NativeX11InputAdapter implements InputAdapter {
  private inner: NativeX11InputLike | null = null;
  private viewOnly = false;
  private closed = false;
  private dryRun: boolean;
  private capture: CaptureAdapter | null = null;
  private originX = 0;
  private originY = 0;
  private _state: RemoteState = { mouseX: 640, mouseY: 360, mouseDown: false, typed: "", scrollY: 0 };
  /** Events accepted (diagnostics/tests). */
  appliedCount = 0;

  constructor(opts: NativeX11InputOptions = {}) {
    this.dryRun = opts.dryRun ?? false;
    if (opts.inner) {
      this.inner = opts.inner;
    } else if (!this.dryRun) {
      const Ctor = loadNativeX11InputCtor();
      if (!Ctor) throw new Error("NativeX11Input addon unavailable (yoyo_x11_hid.node not built)");
      this.inner = new Ctor(opts.displayName ?? process.env.DISPLAY ?? ":0");
    }
  }

  attachCapture(c: CaptureAdapter): void {
    this.capture = c;
    c.setState?.(this._state);
  }

  setViewOnly(on: boolean): void {
    this.viewOnly = on;
    if (on) {
      this._state.mouseDown = false;
      this.releasePointers();
    }
  }

  setDisplayOrigin(x: number, y: number): void {
    this.originX = Number.isFinite(x) ? Math.round(x) : 0;
    this.originY = Number.isFinite(y) ? Math.round(y) : 0;
  }

  private xbutton(button: number): number {
    // protocol: 0=left, 1=middle, 2=right → X11: 1,2,3
    const b = Number.isFinite(button) ? Math.round(button) : 0;
    return b === 1 ? 2 : b === 2 ? 3 : 1;
  }

  apply(event: InputEvent): boolean {
    if (this.viewOnly || this.closed) return false;
    try {
      switch (event.kind) {
        case "mouse.move": {
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.move(Math.round(this.originX + event.x), Math.round(this.originY + event.y));
          break;
        }
        case "mouse.down": {
          this._state.mouseDown = true;
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.move(Math.round(this.originX + event.x), Math.round(this.originY + event.y));
          this.inner?.button(this.xbutton(event.button), true);
          break;
        }
        case "mouse.up": {
          this._state.mouseDown = false;
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.button(this.xbutton(event.button), false);
          break;
        }
        case "mouse.wheel": {
          this._state.scrollY = Math.max(0, this._state.scrollY + event.deltaY);
          const steps = Math.abs(event.deltaY) >= 1 ? Math.min(10, Math.max(1, Math.round(Math.abs(event.deltaY) / 40) || 1)) : 1;
          const btn = event.deltaY > 0 ? 5 : 4;
          for (let i = 0; i < steps; i++) {
            this.inner?.button(btn, true);
            this.inner?.button(btn, false);
          }
          break;
        }
        case "key.down": {
          if (event.key === "Backspace") this._state.typed = this._state.typed.slice(0, -1);
          else if (event.key === "Enter") this._state.typed = "";
          else if (event.key.length === 1) this._state.typed = (this._state.typed + event.key).slice(-64);
          const kc = keyCodeToX11Keycode(event.code, event.key);
          if (kc > 0) this.inner?.keycode(kc, true);
          break;
        }
        case "key.up": {
          const kc = keyCodeToX11Keycode(event.code, event.key);
          if (kc > 0) this.inner?.keycode(kc, false);
          break;
        }
        case "text.input": {
          this._state.typed = (this._state.typed + event.text).slice(-64);
          if (!this.dryRun && this.inner && typeof this.inner.injectUnicodeText === "function") {
            this.inner.injectUnicodeText(event.text);
          }
          break;
        }
        default:
          return false;
      }
    } catch {
      // A flaky X connection must never crash the control loop; state above
      // still reflects the event for observers.
    }
    this.appliedCount++;
    this.capture?.setState?.(this._state);
    return true;
  }

  applyRelativeMouse(dx: number, dy: number, wheel = 0): boolean {
    if (this.viewOnly || this.closed) return false;
    const rdx = Math.round(dx);
    const rdy = Math.round(dy);
    this._state.mouseX = Math.max(0, this._state.mouseX + rdx);
    this._state.mouseY = Math.max(0, this._state.mouseY + rdy);
    try {
      if (!this.dryRun && this.inner) {
        if (typeof this.inner.moveRelative === "function") {
          this.inner.moveRelative(rdx, rdy);
        } else {
          this.inner.move(Math.round(this.originX + this._state.mouseX), Math.round(this.originY + this._state.mouseY));
        }
        if (wheel !== 0) {
          this._state.scrollY = Math.max(0, this._state.scrollY + wheel);
          const btn = wheel > 0 ? 5 : 4;
          this.inner.button(btn, true);
          this.inner.button(btn, false);
        }
      }
    } catch {
      /* flaky X connection must never crash control loop */
    }
    this.appliedCount++;
    this.capture?.setState?.(this._state);
    return true;
  }

  applyPen(pen: NativePenInput): boolean {
    if (this.viewOnly || this.closed || this.dryRun || !this.inner || typeof this.inner.injectPen !== "function") {
      return false;
    }
    try {
      const targetPen =
        this.originX !== 0 || this.originY !== 0
          ? { ...pen, x: Math.round(this.originX + pen.x), y: Math.round(this.originY + pen.y) }
          : pen;
      const ok = this.inner.injectPen(targetPen);
      if (!ok) return false;
      this._state.mouseX = pen.x;
      this._state.mouseY = pen.y;
      this._state.mouseDown = pen.tip;
      this.appliedCount++;
      this.capture?.setState?.(this._state);
      return true;
    } catch {
      return false;
    }
  }

  applyMultitouch(contacts: NativeTouchContactInput[]): boolean {
    if (this.viewOnly || this.closed || this.dryRun || !this.inner || typeof this.inner.injectTouch !== "function") {
      return false;
    }
    try {
      const targetContacts =
        this.originX !== 0 || this.originY !== 0
          ? contacts.map((c) => ({ ...c, x: Math.round(this.originX + c.x), y: Math.round(this.originY + c.y) }))
          : contacts;
      const ok = this.inner.injectTouch(targetContacts);
      if (!ok) return false;
      const first = contacts[0];
      if (first) {
        this._state.mouseX = first.x;
        this._state.mouseY = first.y;
        this._state.mouseDown = contacts.some((c) => c.phase === "start" || c.phase === "move");
      }
      this.appliedCount++;
      this.capture?.setState?.(this._state);
      return true;
    } catch {
      return false;
    }
  }

  releasePointers(): void {
    try {
      this.inner?.releasePointers?.();
    } catch {
      /* best effort */
    }
  }

  state(): RemoteState {
    return this._state;
  }

  get isDryRun(): boolean {
    return this.dryRun;
  }

  /** Clean close: release pointers and the X display + uinput handles. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.inner?.releasePointers?.();
      this.inner?.close();
    } catch {
      /* already gone */
    }
    this.inner = null;
  }
}

// ---------------------------------------------------------------------------
// Native Win32 input adapter (v12): yoyo_win32.node SendInput
// (packages/native-core/win32.ts `NativeWin32Input`)
// ---------------------------------------------------------------------------

/** DOM code -> Win32 virtual-key code (VK_*). */
const CODE_TO_VK: Record<string, number> = buildVkMap();

function buildVkMap(): Record<string, number> {
  const m: Record<string, number> = {
    Escape: 27, Tab: 9, CapsLock: 20, Space: 32, Enter: 13, Backspace: 8,
    ShiftLeft: 160, ShiftRight: 161, ControlLeft: 162, ControlRight: 163,
    AltLeft: 164, AltRight: 165, MetaLeft: 91, MetaRight: 92,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45, Delete: 46,
    Minus: 189, Equal: 187, BracketLeft: 219, BracketRight: 221, Backslash: 220,
    Semicolon: 186, Quote: 222, Comma: 188, Period: 190, Slash: 191, Backquote: 192,
  };
  for (let i = 0; i < 26; i++) m[`Key${String.fromCharCode(65 + i)}`] = 65 + i;
  for (let d = 0; d <= 9; d++) m[`Digit${d}`] = 48 + d;
  for (let f = 1; f <= 12; f++) m[`F${f}`] = 111 + f;
  return m;
}

/** VKs that need KEYEVENTF_EXTENDEDKEY in SendInput. */
const VK_EXTENDED_CODES = new Set([
  "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown",
  "Home", "End", "PageUp", "PageDown", "Insert", "Delete",
  "ControlRight", "AltRight",
]);

/** DOM code (or key) -> Win32 VK code; 0 when unmapped. */
export function keyCodeToVk(code: string, key?: string): number {
  const byCode = CODE_TO_VK[code];
  if (byCode !== undefined) return byCode;
  if (key && key.length === 1) {
    const upper = key.toUpperCase();
    const letter = CODE_TO_VK[`Key${upper}`];
    if (letter !== undefined) return letter;
    const digit = CODE_TO_VK[`Digit${key}`];
    if (digit !== undefined) return digit;
    if (/[a-z]/i.test(key)) return upper.charCodeAt(0);
    if (/[0-9]/.test(key)) return key.charCodeAt(0);
  }
  if (key === " ") return CODE_TO_VK.Space ?? 32;
  return 0;
}

export interface NativeWin32InputLike {
  move(x: number, y: number, absolute?: boolean): boolean;
  button(button: number, down: boolean): boolean;
  wheel(dx: number, dy: number): boolean;
  key(vk: number, scan: number, down: boolean, extended?: boolean): boolean;
  injectUnicodeText?(text: string): boolean | void;
  sendSas?(): boolean;
  injectPen?(pen: NativePenInput): boolean;
  injectTouch?(contacts: NativeTouchContactInput[]): boolean;
  releasePointers?(): boolean;
  close?(): boolean;
}

let nativeWin32InputCtor: (new () => NativeWin32InputLike) | null | undefined;

function loadNativeWin32InputCtor(): (new () => NativeWin32InputLike) | null {
  if (nativeWin32InputCtor !== undefined) return nativeWin32InputCtor;
  nativeWin32InputCtor = null;
  if (process.platform !== "win32") return null;
  if (typeof NativeWin32Input === "function") nativeWin32InputCtor = NativeWin32Input;
  return nativeWin32InputCtor;
}

/** True when the native Win32 input class can be loaded (win32 + built addon). */

/**
 * InputAdapter backed by `NativeWin32Input` (SendInput). Maintains the same
 * observable RemoteState as the other adapters while ALSO injecting into
 * the real desktop. Construction throws when the addon is unavailable
 * (factory catches). Dry-run records state only, never touches the OS.
 */
export class NativeWin32InputAdapter implements InputAdapter {
  private inner: NativeWin32InputLike | null = null;
  private viewOnly = false;
  private closed = false;
  private dryRun: boolean;
  private capture: CaptureAdapter | null = null;
  private originX = 0;
  private originY = 0;
  private _state: RemoteState = { mouseX: 640, mouseY: 360, mouseDown: false, typed: "", scrollY: 0 };
  /** Events accepted (diagnostics/tests). */
  appliedCount = 0;

  constructor(opts: { dryRun?: boolean; inner?: NativeWin32InputLike } = {}) {
    this.dryRun = opts.dryRun ?? false;
    if (opts.inner) {
      this.inner = opts.inner;
    } else if (!this.dryRun) {
      const Ctor = loadNativeWin32InputCtor();
      if (!Ctor) throw new Error("NativeWin32Input addon unavailable (yoyo_win32.node not built)");
      this.inner = new Ctor();
    }
  }

  attachCapture(c: CaptureAdapter): void {
    this.capture = c;
    c.setState?.(this._state);
  }

  setViewOnly(on: boolean): void {
    this.viewOnly = on;
    if (on) {
      this._state.mouseDown = false;
      this.releasePointers();
    }
  }

  setDisplayOrigin(x: number, y: number): void {
    this.originX = Number.isFinite(x) ? Math.round(x) : 0;
    this.originY = Number.isFinite(y) ? Math.round(y) : 0;
  }

  private winButton(button: number): number {
    // protocol: 0=left, 1=middle, 2=right -> SendInput: 1, 2, 3
    const b = Number.isFinite(button) ? Math.round(button) : 0;
    return b === 1 ? 2 : b === 2 ? 3 : 1;
  }

  apply(event: InputEvent): boolean {
    if (this.viewOnly || this.closed) return false;
    try {
      switch (event.kind) {
        case "mouse.move": {
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.move(Math.round(this.originX + event.x), Math.round(this.originY + event.y), true);
          break;
        }
        case "mouse.down": {
          this._state.mouseDown = true;
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.move(Math.round(this.originX + event.x), Math.round(this.originY + event.y), true);
          this.inner?.button(this.winButton(event.button), true);
          break;
        }
        case "mouse.up": {
          this._state.mouseDown = false;
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.button(this.winButton(event.button), false);
          break;
        }
        case "mouse.wheel": {
          this._state.scrollY = Math.max(0, this._state.scrollY + event.deltaY);
          const steps = Math.abs(event.deltaY) >= 1 ? Math.min(10, Math.max(1, Math.round(Math.abs(event.deltaY) / 40) || 1)) : 1;
          // Windows: positive wheel delta = wheel up/away, so scroll-down is negative.
          const dy = event.deltaY > 0 ? -120 : 120;
          for (let i = 0; i < steps; i++) this.inner?.wheel(0, dy);
          break;
        }
        case "key.down": {
          if (event.key === "Backspace") this._state.typed = this._state.typed.slice(0, -1);
          else if (event.key === "Enter") this._state.typed = "";
          else if (event.key.length === 1) this._state.typed = (this._state.typed + event.key).slice(-64);
          const vk = keyCodeToVk(event.code, event.key);
          if (vk > 0) this.inner?.key(vk, 0, true, VK_EXTENDED_CODES.has(event.code));
          break;
        }
        case "key.up": {
          const vk = keyCodeToVk(event.code, event.key);
          if (vk > 0) this.inner?.key(vk, 0, false, VK_EXTENDED_CODES.has(event.code));
          break;
        }
        case "text.input": {
          this._state.typed = (this._state.typed + event.text).slice(-64);
          if (!this.dryRun && this.inner && typeof this.inner.injectUnicodeText === "function") {
            this.inner.injectUnicodeText(event.text);
          }
          break;
        }
        default:
          return false;
      }
    } catch {
      // A flaky native call must never crash the control loop.
    }
    this.appliedCount++;
    this.capture?.setState?.(this._state);
    return true;
  }

  applyRelativeMouse(dx: number, dy: number, wheel = 0): boolean {
    if (this.viewOnly || this.closed) return false;
    const rdx = Math.round(dx);
    const rdy = Math.round(dy);
    this._state.mouseX = Math.max(0, this._state.mouseX + rdx);
    this._state.mouseY = Math.max(0, this._state.mouseY + rdy);
    try {
      if (!this.dryRun && this.inner) {
        this.inner.move(rdx, rdy, false);
        if (wheel !== 0) {
          this._state.scrollY = Math.max(0, this._state.scrollY + wheel);
          this.inner.wheel(0, wheel > 0 ? -120 : 120);
        }
      }
    } catch {
      /* flaky native call must never crash control loop */
    }
    this.appliedCount++;
    this.capture?.setState?.(this._state);
    return true;
  }

  applyPen(pen: NativePenInput): boolean {
    if (this.viewOnly || this.closed || this.dryRun || !this.inner || typeof this.inner.injectPen !== "function") {
      return false;
    }
    try {
      const targetPen =
        this.originX !== 0 || this.originY !== 0
          ? { ...pen, x: Math.round(this.originX + pen.x), y: Math.round(this.originY + pen.y) }
          : pen;
      const ok = this.inner.injectPen(targetPen);
      if (!ok) return false;
      this._state.mouseX = pen.x;
      this._state.mouseY = pen.y;
      this._state.mouseDown = pen.tip;
      this.appliedCount++;
      this.capture?.setState?.(this._state);
      return true;
    } catch {
      return false;
    }
  }

  applyMultitouch(contacts: NativeTouchContactInput[]): boolean {
    if (this.viewOnly || this.closed || this.dryRun || !this.inner || typeof this.inner.injectTouch !== "function") {
      return false;
    }
    try {
      const targetContacts =
        this.originX !== 0 || this.originY !== 0
          ? contacts.map((c) => ({ ...c, x: Math.round(this.originX + c.x), y: Math.round(this.originY + c.y) }))
          : contacts;
      const ok = this.inner.injectTouch(targetContacts);
      if (!ok) return false;
      const first = contacts[0];
      if (first) {
        this._state.mouseX = first.x;
        this._state.mouseY = first.y;
        this._state.mouseDown = contacts.some((c) => c.phase === "start" || c.phase === "move");
      }
      this.appliedCount++;
      this.capture?.setState?.(this._state);
      return true;
    } catch {
      return false;
    }
  }

  sendSas(): boolean {
    if (this.viewOnly || this.closed || this.dryRun || !this.inner || typeof this.inner.sendSas !== "function") {
      return false;
    }
    try {
      return this.inner.sendSas();
    } catch {
      return false;
    }
  }

  releasePointers(): void {
    try {
      this.inner?.releasePointers?.();
    } catch {
      /* best effort */
    }
  }

  state(): RemoteState {
    return this._state;
  }

  get isDryRun(): boolean {
    return this.dryRun;
  }

  /** Clean close: destroy synthetic pointer handles. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.inner?.close?.();
    } catch {
      /* already gone */
    }
    this.inner = null;
  }
}

// ---------------------------------------------------------------------------
// Native macOS input adapter (v12): yoyo_macos.node CGEvent
// (packages/native-core/macos.ts `NativeMacOsInput`)
// ---------------------------------------------------------------------------

/** DOM code -> macOS virtual keycode (Carbon HIToolbox kVK_* values). */
const CODE_TO_MAC_KEYCODE: Record<string, number> = {
  KeyA: 0, KeyS: 1, KeyD: 2, KeyF: 3, KeyH: 4, KeyG: 5, KeyZ: 6, KeyX: 7,
  KeyC: 8, KeyV: 9, KeyB: 11, KeyQ: 12, KeyW: 13, KeyE: 14, KeyR: 15,
  KeyY: 16, KeyT: 17, Digit1: 18, Digit2: 19, Digit3: 20, Digit4: 21,
  Digit6: 22, Digit5: 23, Equal: 24, Digit9: 25, Digit7: 26, Minus: 27,
  Digit8: 28, Digit0: 29, BracketRight: 30, KeyO: 31, KeyU: 32,
  BracketLeft: 33, KeyI: 34, KeyP: 35, KeyL: 37, KeyJ: 38, Quote: 39,
  KeyK: 40, Semicolon: 41, Backslash: 42, Comma: 43, Slash: 44, KeyN: 45,
  KeyM: 46, Period: 47, Tab: 48, Space: 49, Backquote: 50, Backspace: 51,
  Enter: 36, Escape: 53,
  MetaLeft: 55, MetaRight: 54, ShiftLeft: 56, CapsLock: 57, AltLeft: 58,
  ControlLeft: 59, ShiftRight: 60, AltRight: 61, ControlRight: 62,
  F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97, F7: 98, F8: 100,
  F9: 101, F10: 109, F11: 103, F12: 111,
  Home: 115, PageUp: 116, Delete: 117, End: 119, PageDown: 121,
  ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126,
};

/** DOM code (or key) -> macOS virtual keycode; -1 when unmapped. */
export function keyCodeToMacKeycode(code: string, key?: string): number {
  const byCode = CODE_TO_MAC_KEYCODE[code];
  if (byCode !== undefined) return byCode;
  if (key && key.length === 1) {
    const upper = key.toUpperCase();
    const letter = CODE_TO_MAC_KEYCODE[`Key${upper}`];
    if (letter !== undefined) return letter;
    const digit = CODE_TO_MAC_KEYCODE[`Digit${key}`];
    if (digit !== undefined) return digit;
  }
  if (key === " ") return CODE_TO_MAC_KEYCODE.Space ?? 49;
  return -1;
}

export interface NativeMacOsInputLike {
  move(x: number, y: number, dx?: number, dy?: number, relative?: boolean): boolean;
  button(button: number, down: boolean): boolean;
  wheel(dx: number, dy: number): boolean;
  key(macKeycode: number, down: boolean, flags?: number): boolean;
  injectUnicodeText?(text: string): boolean | void;
  injectPen?(pen: NativePenInput): boolean;
}

let nativeMacOsInputCtor: (new () => NativeMacOsInputLike) | null | undefined;

function loadNativeMacOsInputCtor(): (new () => NativeMacOsInputLike) | null {
  if (nativeMacOsInputCtor !== undefined) return nativeMacOsInputCtor;
  nativeMacOsInputCtor = null;
  if (process.platform !== "darwin") return null;
  if (typeof NativeMacOsInput === "function") nativeMacOsInputCtor = NativeMacOsInput;
  return nativeMacOsInputCtor;
}

/** True when the native macOS input class can be loaded (darwin + built addon). */

/**
 * InputAdapter backed by `NativeMacOsInput` (CGEvent). Same observable-state
 * contract as the other adapters; construction throws when the addon is
 * unavailable (factory catches). Dry-run records state only.
 */
export class NativeMacOsInputAdapter implements InputAdapter {
  private inner: NativeMacOsInputLike | null = null;
  private viewOnly = false;
  private closed = false;
  private dryRun: boolean;
  private capture: CaptureAdapter | null = null;
  private originX = 0;
  private originY = 0;
  private _state: RemoteState = { mouseX: 640, mouseY: 360, mouseDown: false, typed: "", scrollY: 0 };
  /** Events accepted (diagnostics/tests). */
  appliedCount = 0;

  constructor(opts: { dryRun?: boolean; inner?: NativeMacOsInputLike } = {}) {
    this.dryRun = opts.dryRun ?? false;
    if (opts.inner) {
      this.inner = opts.inner;
    } else if (!this.dryRun) {
      const Ctor = loadNativeMacOsInputCtor();
      if (!Ctor) throw new Error("NativeMacOsInput addon unavailable (yoyo_macos.node not built)");
      this.inner = new Ctor();
    }
  }

  attachCapture(c: CaptureAdapter): void {
    this.capture = c;
    c.setState?.(this._state);
  }

  setViewOnly(on: boolean): void {
    this.viewOnly = on;
    if (on) this._state.mouseDown = false;
  }

  setDisplayOrigin(x: number, y: number): void {
    this.originX = Number.isFinite(x) ? Math.round(x) : 0;
    this.originY = Number.isFinite(y) ? Math.round(y) : 0;
  }

  private macButton(button: number): number {
    // protocol: 0=left, 1=middle, 2=right -> macOS addon: 0=left, 1=right, 2=middle
    const b = Number.isFinite(button) ? Math.round(button) : 0;
    return b === 1 ? 2 : b === 2 ? 1 : 0;
  }

  apply(event: InputEvent): boolean {
    if (this.viewOnly || this.closed) return false;
    try {
      switch (event.kind) {
        case "mouse.move": {
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.move(Math.round(this.originX + event.x), Math.round(this.originY + event.y));
          break;
        }
        case "mouse.down": {
          this._state.mouseDown = true;
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.move(Math.round(this.originX + event.x), Math.round(this.originY + event.y));
          this.inner?.button(this.macButton(event.button), true);
          break;
        }
        case "mouse.up": {
          this._state.mouseDown = false;
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.button(this.macButton(event.button), false);
          break;
        }
        case "mouse.wheel": {
          this._state.scrollY = Math.max(0, this._state.scrollY + event.deltaY);
          const steps = Math.abs(event.deltaY) >= 1 ? Math.min(10, Math.max(1, Math.round(Math.abs(event.deltaY) / 40) || 1)) : 1;
          const dy = event.deltaY > 0 ? -1 : 1;
          for (let i = 0; i < steps; i++) this.inner?.wheel(0, dy);
          break;
        }
        case "key.down": {
          if (event.key === "Backspace") this._state.typed = this._state.typed.slice(0, -1);
          else if (event.key === "Enter") this._state.typed = "";
          else if (event.key.length === 1) this._state.typed = (this._state.typed + event.key).slice(-64);
          const kc = keyCodeToMacKeycode(event.code, event.key);
          if (kc >= 0) this.inner?.key(kc, true);
          break;
        }
        case "key.up": {
          const kc = keyCodeToMacKeycode(event.code, event.key);
          if (kc >= 0) this.inner?.key(kc, false);
          break;
        }
        case "text.input": {
          this._state.typed = (this._state.typed + event.text).slice(-64);
          if (!this.dryRun && this.inner && typeof this.inner.injectUnicodeText === "function") {
            this.inner.injectUnicodeText(event.text);
          }
          break;
        }
        default:
          return false;
      }
    } catch {
      // A flaky native call must never crash the control loop.
    }
    this.appliedCount++;
    this.capture?.setState?.(this._state);
    return true;
  }

  applyRelativeMouse(dx: number, dy: number, wheel = 0): boolean {
    if (this.viewOnly || this.closed) return false;
    const rdx = Math.round(dx);
    const rdy = Math.round(dy);
    this._state.mouseX = Math.max(0, this._state.mouseX + rdx);
    this._state.mouseY = Math.max(0, this._state.mouseY + rdy);
    try {
      if (!this.dryRun && this.inner) {
        this.inner.move(0, 0, rdx, rdy, true);
        if (wheel !== 0) {
          this._state.scrollY = Math.max(0, this._state.scrollY + wheel);
          this.inner.wheel(0, wheel > 0 ? -1 : 1);
        }
      }
    } catch {
      /* flaky native call must never crash control loop */
    }
    this.appliedCount++;
    this.capture?.setState?.(this._state);
    return true;
  }

  applyPen(pen: NativePenInput): boolean {
    if (this.viewOnly || this.closed || this.dryRun || !this.inner || typeof this.inner.injectPen !== "function") {
      return false;
    }
    try {
      const targetPen =
        this.originX !== 0 || this.originY !== 0
          ? { ...pen, x: Math.round(this.originX + pen.x), y: Math.round(this.originY + pen.y) }
          : pen;
      const ok = this.inner.injectPen(targetPen);
      if (!ok) return false;
      this._state.mouseX = pen.x;
      this._state.mouseY = pen.y;
      this._state.mouseDown = pen.tip;
      this.appliedCount++;
      this.capture?.setState?.(this._state);
      return true;
    } catch {
      return false;
    }
  }

  /** Public macOS CGEvent APIs do not support multi-finger touch; stay on safe single-cursor fallback. */
  applyMultitouch(_contacts: NativeTouchContactInput[]): boolean {
    return false;
  }

  state(): RemoteState {
    return this._state;
  }

  get isDryRun(): boolean {
    return this.dryRun;
  }

  /** Clean close. Idempotent (the macOS input handle owns no session state). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.inner = null;
  }
}

// ---------------------------------------------------------------------------
// factory
// ---------------------------------------------------------------------------

export interface CreateInputOptions {
  /** "x11" | "xdotool" | "synthetic" — overrides env/arg. */
  kind?: string;
  /** Capture mode hint: "x11" capture enables live X11 input (when DISPLAY set). */
  captureKind?: string;
  displayName?: string;
}

const INPUT_FALLBACK_WARNED = new Set<string>();

function warnInputFallback(err: unknown, label = "native X11"): void {
  const msg = err instanceof Error ? err.message : String(err);
  const key = `${label}:${msg}`;
  if (INPUT_FALLBACK_WARNED.has(key)) return;
  INPUT_FALLBACK_WARNED.add(key);
  console.log(`[input] ${label} input unavailable (${msg}); falling back`);
}

function isDryLogMode(): boolean {
  return (
    process.env.YOYO_INPUT_DRY === "1" ||
    process.env.YOYO_INPUT_MODE === "dry" ||
    process.env.YOYO_INPUT_MODE === "log"
  );
}

/**
 * Create the input adapter.
 * - `createInput("x11")` / `--input x11` / `YOYO_INPUT=x11`: native X11
 *   fast path when DISPLAY is set; graceful synthetic fallback otherwise.
 * - `createInput(undefined, { captureKind: "x11" })` with DISPLAY set and
 *   not dry/log mode: also enables live X11 input (capture+input pair).
 * - Default (no DISPLAY / dry mode): synthetic (exact v1..v9 behavior).
 * The legacy single-string-arg call shape is preserved.
 */
export function createInput(kindArg?: string, opts?: CreateInputOptions): InputAdapter {
  const envKind = process.env.YOYO_INPUT ?? "";
  const kind = (opts?.kind ?? kindArg ?? (envKind || "synthetic")).toLowerCase();
  const captureKind = (opts?.captureKind ?? "").toLowerCase();

  if (kind === "xdotool") return new XdotoolInput();

  // v12: on win32/darwin auto-try the platform native input when the addon
  // is built (graceful synthetic fallback otherwise). An explicit
  // `--input synthetic` always wins over the capture-kind auto pairing.
  const explicitSynthetic =
    kindArg?.toLowerCase() === "synthetic" ||
    opts?.kind?.toLowerCase() === "synthetic" ||
    envKind.toLowerCase() === "synthetic";
  const wantPlatformNative =
    !explicitSynthetic &&
    (kind === "win32" || kind === "windows" || kind === "macos" || kind === "darwin" || kind === "native" ||
      captureKind === "win32" || captureKind === "windows" || captureKind === "macos" || captureKind === "darwin" ||
      captureKind === "native" || captureKind === "auto");
  if (wantPlatformNative && process.platform === "win32") {
    if (isDryLogMode()) return new NativeWin32InputAdapter({ dryRun: true });
    try {
      return new NativeWin32InputAdapter();
    } catch (err) {
      warnInputFallback(err, "native Win32");
      // fall through to synthetic (observable, safe)
    }
  } else if (wantPlatformNative && process.platform === "darwin") {
    if (isDryLogMode()) return new NativeMacOsInputAdapter({ dryRun: true });
    try {
      return new NativeMacOsInputAdapter();
    } catch (err) {
      warnInputFallback(err, "native macOS");
      // fall through to synthetic (observable, safe)
    }
  } else if (
    (kind === "win32" || kind === "windows" || kind === "macos" || kind === "darwin") &&
    process.platform !== "win32" &&
    process.platform !== "darwin"
  ) {
    warnInputFallback(new Error(`${kind} input requested on platform ${process.platform}`), "native input");
  }

  const wantX11 = kind === "x11" || kind === "native" || captureKind === "x11";
  if (wantX11 && process.env.DISPLAY && !isDryLogMode()) {
    try {
      return new NativeX11InputAdapter({ displayName: opts?.displayName });
    } catch (err) {
      warnInputFallback(err);
      // fall through to synthetic (observable, safe)
    }
  } else if (wantX11 && isDryLogMode()) {
    // Dry/log mode: state-tracking adapter, never touches the X server.
    return new NativeX11InputAdapter({ dryRun: true, displayName: opts?.displayName });
  }
  return new SyntheticInput();
}

// ---------------------------------------------------------------------------
// System Shortcut Dispatcher (ctrl_alt_del, lock, alt_tab, win_d, task_mgr)
// ---------------------------------------------------------------------------

export type ShortcutPlatform = "win32" | "darwin" | "linux";

export interface SystemShortcutDeps {
  /** Active input adapter for key-chord injection and Win32 SendSAS. */
  input: InputAdapter;
  /** Target platform override (defaults to process.platform). */
  platform?: NodeJS.Platform | string;
  /** Gate for OS lock command execution (defaults to isOsExecEnabled()). */
  osExecEnabled?: boolean;
  /** Injectable command runner for OS commands (defaults to createArgvCommandRunner()). */
  runCommand?: CommandRunner;
  /** Optional elevated host service SendSAS hook (defaults to input.sendSas?.()). */
  sendSas?: () => boolean;
  /** Hard view-only gate: refuses all shortcuts when true. */
  viewOnly?: boolean;
  /** Optional logger callback. */
  log?: (msg: string) => void;
}

export interface SystemShortcutResult {
  ok: boolean;
  shortcut: InputShortcutKind | string;
  platform: ShortcutPlatform;
  method: "key_chord" | "os_command" | "send_sas" | "dry_run" | "unsupported" | "blocked";
  dryRun: boolean;
  message: string;
  /** Ordered key codes pressed when method === "key_chord". */
  chord?: string[];
  /** Command spec executed or planned when method === "os_command" | "dry_run". */
  command?: CommandSpec;
}

interface ChordKeySpec {
  code: string;
  key: string;
  mod?: keyof KeyEvent["modifiers"];
}

function normalizeShortcutPlatform(platform?: string): ShortcutPlatform {
  const p = String(platform ?? process.platform).toLowerCase();
  if (p === "win32" || p === "windows" || p.startsWith("win")) return "win32";
  if (p === "darwin" || p === "macos" || p === "mac" || p === "osx") return "darwin";
  return "linux";
}

function buildChordSpecs(
  shortcut: "alt_tab" | "win_d" | "task_mgr",
  platform: ShortcutPlatform,
): ChordKeySpec[] {
  if (shortcut === "alt_tab") {
    return platform === "darwin"
      ? [
          { code: "MetaLeft", key: "Meta", mod: "meta" },
          { code: "Tab", key: "Tab" },
        ]
      : [
          { code: "AltLeft", key: "Alt", mod: "alt" },
          { code: "Tab", key: "Tab" },
        ];
  }
  if (shortcut === "win_d") {
    return platform === "darwin"
      ? [{ code: "F11", key: "F11" }]
      : [
          { code: "MetaLeft", key: "Meta", mod: "meta" },
          { code: "KeyD", key: "d" },
        ];
  }
  // task_mgr
  return platform === "darwin"
    ? [
        { code: "MetaLeft", key: "Meta", mod: "meta" },
        { code: "AltLeft", key: "Alt", mod: "alt" },
        { code: "Escape", key: "Escape" },
      ]
    : [
        { code: "ControlLeft", key: "Control", mod: "ctrl" },
        { code: "ShiftLeft", key: "Shift", mod: "shift" },
        { code: "Escape", key: "Escape" },
      ];
}

function emitKeyChord(input: InputAdapter, keys: ChordKeySpec[]): boolean {
  const mods: KeyEvent["modifiers"] = { ctrl: false, shift: false, alt: false, meta: false };
  const pressed: ChordKeySpec[] = [];
  let allOk = true;

  for (const k of keys) {
    if (k.mod) mods[k.mod] = true;
    const ok = input.apply({
      kind: "key.down",
      code: k.code,
      key: k.key,
      modifiers: { ...mods },
    });
    if (!ok) {
      allOk = false;
      break;
    }
    pressed.push(k);
  }

  // Always release any pressed keys in reverse order so modifiers never stick.
  for (let i = pressed.length - 1; i >= 0; i--) {
    const k = pressed[i];
    if (k.mod) mods[k.mod] = false;
    const upOk = input.apply({
      kind: "key.up",
      code: k.code,
      key: k.key,
      modifiers: { ...mods },
    });
    if (!upOk) allOk = false;
  }

  return allOk && pressed.length === keys.length;
}

const MACOS_CGSESSION_PATH =
  "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession";

function buildShortcutLockSpecs(platform: ShortcutPlatform): CommandSpec[] {
  if (platform === "win32") {
    return [
      {
        cmd: "rundll32.exe",
        args: ["user32.dll,LockWorkStation"],
        description: "Lock Windows workstation via LockWorkStation",
      },
    ];
  }
  if (platform === "darwin") {
    return [
      {
        cmd: MACOS_CGSESSION_PATH,
        args: ["-suspend"],
        description: "Suspend macOS user session (CGSession -suspend)",
      },
      {
        cmd: "pmset",
        args: ["displaysleepnow"],
        description: "Lock macOS display immediately (pmset displaysleepnow)",
      },
    ];
  }
  return [
    {
      cmd: "loginctl",
      args: ["lock-session"],
      description: "Lock Linux graphical session (loginctl lock-session)",
    },
  ];
}

/**
 * Execute a remote system shortcut (`ctrl_alt_del`, `lock`, `alt_tab`, `win_d`,
 * `task_mgr`) across Windows, macOS, and Linux.
 *
 * - Key-chord shortcuts (`alt_tab`, `win_d`, `task_mgr`) dispatch platform-
 *   appropriate key press/release sequences through `deps.input`.
 * - `lock` invokes the OS lock command gated by `isOsExecEnabled()`, returning
 *   an honest dry-run status when OS execution is disabled.
 * - `ctrl_alt_del` invokes Windows `SendSAS` when elevated/available, or
 *   returns an honest error without faking success or synthesizing raw keys.
 */
export function executeSystemShortcut(
  shortcut: InputShortcutKind | string,
  deps: SystemShortcutDeps,
): SystemShortcutResult {
  const platform = normalizeShortcutPlatform(deps.platform);
  const logFn = deps.log;

  if (deps.viewOnly) {
    const res: SystemShortcutResult = {
      ok: false,
      shortcut,
      platform,
      method: "blocked",
      dryRun: false,
      message: `shortcut ${shortcut} blocked in view-only mode`,
    };
    logFn?.(`[shortcut] ${res.message}`);
    return res;
  }

  if (shortcut === "alt_tab" || shortcut === "win_d" || shortcut === "task_mgr") {
    const keys = buildChordSpecs(shortcut, platform);
    const chord = keys.map((k) => k.code);
    const applied = emitKeyChord(deps.input, keys);
    const res: SystemShortcutResult = {
      ok: applied,
      shortcut,
      platform,
      method: "key_chord",
      dryRun: false,
      chord,
      message: applied
        ? `dispatched ${shortcut} chord (${chord.join("+")}) on ${platform}`
        : `failed to inject ${shortcut} chord (${chord.join("+")}) on ${platform}`,
    };
    logFn?.(`[shortcut] ${res.message}`);
    return res;
  }

  if (shortcut === "lock") {
    const specs = buildShortcutLockSpecs(platform);
    const primarySpec = specs[0];
    const osExecEnabled = deps.osExecEnabled ?? isOsExecEnabled();
    if (!osExecEnabled) {
      const res: SystemShortcutResult = {
        ok: false,
        shortcut,
        platform,
        method: "dry_run",
        dryRun: true,
        command: primarySpec,
        message: `dry-run: OS exec disabled (set YOYO_OS_EXEC=1 to run ${primarySpec.cmd} ${primarySpec.args.join(" ")})`,
      };
      logFn?.(`[shortcut] ${res.message}`);
      return res;
    }

    const runner = deps.runCommand ?? createArgvCommandRunner();
    let lastErr = "";
    let lastSpec = primarySpec;
    for (const spec of specs) {
      lastSpec = spec;
      try {
        const out = runner(spec);
        if (out.ok) {
          const res: SystemShortcutResult = {
            ok: true,
            shortcut,
            platform,
            method: "os_command",
            dryRun: false,
            command: spec,
            message: `executed lock command (${spec.cmd} ${spec.args.join(" ")}) on ${platform}`,
          };
          logFn?.(`[shortcut] ${res.message}`);
          return res;
        }
        lastErr = out.stderr || `exit ${out.exitCode ?? 1}`;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    const res: SystemShortcutResult = {
      ok: false,
      shortcut,
      platform,
      method: "os_command",
      dryRun: false,
      command: lastSpec,
      message: `lock command failed (${lastSpec.cmd} ${lastSpec.args.join(" ")}): ${lastErr}`,
    };
    logFn?.(`[shortcut] ${res.message}`);
    return res;
  }

  if (shortcut === "ctrl_alt_del") {
    if (platform !== "win32") {
      const res: SystemShortcutResult = {
        ok: false,
        shortcut,
        platform,
        method: "unsupported",
        dryRun: false,
        message: `ctrl_alt_del (Windows SAS) is not supported on ${platform}; use lock or task_mgr instead`,
      };
      logFn?.(`[shortcut] ${res.message}`);
      return res;
    }
    let sasOk = false;
    try {
      sasOk = deps.sendSas ? deps.sendSas() === true : deps.input.sendSas?.() === true;
    } catch {
      sasOk = false;
    }
    const res: SystemShortcutResult = sasOk
      ? {
          ok: true,
          shortcut,
          platform,
          method: "send_sas",
          dryRun: false,
          message: "dispatched Windows SAS (Ctrl+Alt+Del) via SendSAS",
        }
      : {
          ok: false,
          shortcut,
          platform,
          method: "unsupported",
          dryRun: false,
          message: "Windows SendSAS unavailable (requires elevated host service / native Win32 addon)",
        };
    logFn?.(`[shortcut] ${res.message}`);
    return res;
  }

  const res: SystemShortcutResult = {
    ok: false,
    shortcut,
    platform,
    method: "unsupported",
    dryRun: false,
    message: `unknown system shortcut: ${String(shortcut)}`,
  };
  logFn?.(`[shortcut] ${res.message}`);
  return res;
}

