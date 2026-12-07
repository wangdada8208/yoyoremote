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
// factory
// ---------------------------------------------------------------------------

export function createInput(kindArg?: string): InputAdapter {
  const kind = kindArg ?? process.env.YOYO_INPUT ?? "synthetic";
  if (kind === "xdotool") return new XdotoolInput();
  return new SyntheticInput();
}
