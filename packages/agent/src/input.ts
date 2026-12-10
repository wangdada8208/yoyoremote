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
 * Strict policy: `setViewOnly(true)` blocks EVERY injection (privacy_screen
 * etc. can also lock input via `setLocked`). The agent core enforces
 * view_only before events even reach here, and this is the second gate.
 */
import type { InputEvent } from "@yoyoremote/protocol";
import type { CaptureAdapter, RemoteState } from "./capture.ts";

export interface InputAdapter {
  /** Apply one input event; returns whether it was applied. */
  apply(event: InputEvent): boolean;
  /** Current observable state (for the synthetic renderer). */
  state(): RemoteState;
  /** Privacy mode: refuse all input (view_only / privacy_screen). */
  setViewOnly?(on: boolean): void;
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
      default:
        return false;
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
import { createRequire } from "node:module";

export class XdotoolInput implements InputAdapter {
  private viewOnly = false;

  setViewOnly(on: boolean): void {
    this.viewOnly = on;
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
        return run(["mousemove", "--sync", String(Math.round(event.x)), String(Math.round(event.y))]);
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
      default:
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

interface NativeX11InputLike {
  move(x: number, y: number): boolean;
  button(button: number, down: boolean): boolean;
  keycode(keycode: number, down: boolean): boolean;
  close(): boolean;
}

let nativeInputCtor: (new (displayName?: string) => NativeX11InputLike) | null | undefined;

function loadNativeX11InputCtor(): (new (displayName?: string) => NativeX11InputLike) | null {
  if (nativeInputCtor !== undefined) return nativeInputCtor;
  nativeInputCtor = null;
  try {
    const req = createRequire(import.meta.url);
    const mod = req("../../native-core/x11-hid.ts") as {
      NativeX11Input?: new (d?: string) => NativeX11InputLike;
    };
    if (typeof mod?.NativeX11Input === "function") nativeInputCtor = mod.NativeX11Input;
  } catch {
    nativeInputCtor = null;
  }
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
  private _state: RemoteState = { mouseX: 640, mouseY: 360, mouseDown: false, typed: "", scrollY: 0 };
  /** Events accepted (diagnostics/tests). */
  appliedCount = 0;

  constructor(opts: NativeX11InputOptions = {}) {
    this.dryRun = opts.dryRun ?? false;
    if (!this.dryRun) {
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
    if (on) this._state.mouseDown = false;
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
          this.inner?.move(Math.round(event.x), Math.round(event.y));
          break;
        }
        case "mouse.down": {
          this._state.mouseDown = true;
          this._state.mouseX = event.x;
          this._state.mouseY = event.y;
          this.inner?.move(Math.round(event.x), Math.round(event.y));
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

  state(): RemoteState {
    return this._state;
  }

  get isDryRun(): boolean {
    return this.dryRun;
  }

  /** Clean close: release the X display handle. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.inner?.close();
    } catch {
      /* already gone */
    }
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

function warnInputFallback(err: unknown): void {
  const key = err instanceof Error ? err.message : String(err);
  if (INPUT_FALLBACK_WARNED.has(key)) return;
  INPUT_FALLBACK_WARNED.add(key);
  console.log(`[input] native X11 input unavailable (${key}); falling back`);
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
