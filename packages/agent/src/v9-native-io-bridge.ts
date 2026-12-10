/**
 * YoYoRemote v9 — Cross-platform native input injection, virtual audio and
 * virtual display OS bridge (Linux / Windows / macOS).
 *
 * Clean-room implementation of the bridge spec'd in
 * `.re/evidence/v9/05-os-driver-abstraction.md` §2.3/§2.4/§3.2/§3.3/§4.2.
 * Bridges native OS mechanisms per platform, with no native Node addons and
 * no shipped kernel drivers in v9.0:
 *
 *   input    Linux `xdotool` / `ydotool` (X11) or a `uinput` helper
 *            (Wayland), Windows `SendInput` (PowerShell P/Invoke or a
 *            bundled helper), macOS `CGEvent` (bundled Swift helper)
 *   audio    Linux PulseAudio/PipeWire `pactl module-null-sink`,
 *            Windows WASAPI loopback / virtual-cable probe,
 *            macOS BlackHole / CoreAudio probe
 *   display  Linux `xrandr --newmode/--addmode/--output` from the v8
 *            `EdidDisplayProfileManager` CVT-RB modelines, Windows
 *            `ChangeDisplaySettingsEx` spec, macOS display-helper spec
 *
 * Safety contract (the point of this module):
 *  - Dry-run by default. Every command is an argv-array `CommandSpec`
 *    executed through an injectable runner; with no runner the bridge
 *    *records* specs and never spawns a process. Live execution requires
 *    `dryRun: false` (and then uses a `shell: false` spawnSync runner).
 *  - Held keys/buttons are tracked with refcounts and
 *    `releaseAllHeld()` guarantees `keyup`/`mouseup` emission on
 *    disconnect, `close()`, and `setViewOnly(true)` — fixing the classic
 *    xdotool stuck-key hazard where `key.up` used to be a no-op.
 *  - Virtual audio modules created here are tracked and unloaded on
 *    teardown; display mode application reverts to the previous profile
 *    on any backend failure.
 *  - Unsupported capabilities fail honestly (`ok: false` + a named
 *    remedy) instead of faking success.
 *
 * Zero external dependencies beyond sibling agent modules.
 */
import { spawnSync } from "node:child_process";
import { buildHostMuteSpec, detectPlatform } from "./platform-os.ts";
import type { CommandRunner, CommandRunResult, CommandSpec, PlatformKind } from "./platform-os.ts";
import {
  EdidDisplayProfileManager,
  calculateCvtRbModeline,
  createDisplayProfile,
} from "./v8-audio-edid-hw.ts";
import type { CvtRbModeline, DisplayProfile, DisplayProfileSpec } from "./v8-audio-edid-hw.ts";
import type { InputEvent } from "../../protocol/src/types.ts";
import type { HostDriverEntry, HostDriverStatusMsg } from "../../protocol/src/v9-types.ts";
import type { InputAdapter } from "./input.ts";
import type { RemoteState } from "./capture.ts";

// ---------------------------------------------------------------------------
// Shared plumbing: command specs, dry-run executor, small validators
// ---------------------------------------------------------------------------

export type { CommandRunner, CommandRunResult, CommandSpec, PlatformKind };

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

/** Default live runner — argv arrays only, never a shell string. */
export function defaultLiveCommandRunner(spec: CommandSpec): CommandRunResult {
  try {
    const r = spawnSync(spec.cmd, spec.args, { shell: false, timeout: 5000, encoding: "utf8" });
    if (r.error) return { ok: false, stderr: r.error.message };
    return {
      ok: r.status === 0,
      stdout: r.stdout ?? undefined,
      stderr: r.stderr ? r.stderr : undefined,
    };
  } catch (err) {
    return { ok: false, stderr: err instanceof Error ? err.message : String(err) };
  }
}

interface RunnerCoreOptions {
  runner?: CommandRunner;
  dryRun?: boolean;
}

/**
 * Records every attempted spec in `history`. In dry-run mode (the default,
 * mirroring `PlatformOsController`) specs are recorded but the runner is
 * never invoked; otherwise specs go through the injected runner, or the
 * default live spawn runner when none was injected.
 */
class RunnerCore {
  readonly dryRun: boolean;
  readonly history: CommandSpec[] = [];
  private readonly runner: CommandRunner | null;

  constructor(opts: RunnerCoreOptions = {}) {
    this.runner = opts.runner ?? null;
    this.dryRun = opts.dryRun ?? true;
  }

  run(spec: CommandSpec): CommandRunResult {
    this.history.push(spec);
    if (this.dryRun) {
      return { ok: true, stdout: `dry-run: ${spec.cmd} ${spec.args.join(" ")}` };
    }
    const runner = this.runner ?? defaultLiveCommandRunner;
    try {
      return runner(spec);
    } catch (err) {
      return { ok: false, stderr: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Run specs in order; stop at the first failure when `stopOnFailure`. */
  runAll(
    specs: readonly CommandSpec[],
    stopOnFailure = true,
  ): { ok: boolean; results: CommandRunResult[]; attempted: CommandSpec[]; failedAt: number } {
    const results: CommandRunResult[] = [];
    const attempted: CommandSpec[] = [];
    let failedAt = -1;
    for (let i = 0; i < specs.length; i++) {
      attempted.push(specs[i]);
      const r = this.run(specs[i]);
      results.push(r);
      if (!r.ok) {
        failedAt = i;
        if (stopOnFailure) break;
      }
    }
    return { ok: failedAt === -1, results, attempted, failedAt };
  }
}

// ---------------------------------------------------------------------------
// DOM KeyboardEvent.code -> OS key maps
// ---------------------------------------------------------------------------

export interface DomKeyMapping {
  /** xdotool keysym. */
  x11: string;
  /** Linux evdev key code (for ydotool / uinput helpers). */
  evdev: number;
  /** Windows virtual-key code (for SendInput). */
  vk: number;
  /** macOS virtual keycode (for CGEvent helpers); null when macOS has no equivalent. */
  mac: number | null;
}

const EVDEV_LETTER: Record<string, number> = {
  Q: 16, W: 17, E: 18, R: 19, T: 20, Y: 21, U: 22, I: 23, O: 24, P: 25,
  A: 30, S: 31, D: 32, F: 33, G: 34, H: 35, J: 36, K: 37, L: 38,
  Z: 44, X: 45, C: 46, V: 47, B: 48, N: 49, M: 50,
};

const MAC_LETTER: Record<string, number> = {
  A: 0, S: 1, D: 2, F: 3, H: 4, G: 5, Z: 6, X: 7, C: 8, V: 9,
  B: 11, Q: 12, W: 13, E: 14, R: 15, Y: 16, T: 17,
  U: 32, I: 34, O: 31, P: 35, J: 38, K: 40, L: 37, N: 45, M: 46,
};

const MAC_DIGIT: Record<string, number> = {
  "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25, "0": 29,
};

const MAC_FKEY: Record<string, number> = {
  F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97,
  F7: 98, F8: 100, F9: 101, F10: 109, F11: 103, F12: 111,
};

function buildDomKeyMap(): Record<string, DomKeyMapping> {
  const map: Record<string, DomKeyMapping> = {};
  for (const [letter, evdev] of Object.entries(EVDEV_LETTER)) {
    map[`Key${letter}`] = {
      x11: letter.toLowerCase(),
      evdev,
      vk: letter.charCodeAt(0),
      mac: MAC_LETTER[letter] ?? null,
    };
  }
  for (let d = 0; d <= 9; d++) {
    const evdev = d === 0 ? 11 : d + 1;
    map[`Digit${d}`] = { x11: String(d), evdev, vk: String(d).charCodeAt(0), mac: MAC_DIGIT[String(d)] ?? null };
    const npEvdev = [82, 79, 80, 81, 75, 76, 77, 71, 72, 73][d];
    map[`Numpad${d}`] = { x11: `KP_${d}`, evdev: npEvdev, vk: 0x60 + d, mac: null };
  }
  for (let f = 1; f <= 12; f++) {
    map[`F${f}`] = {
      x11: `F${f}`,
      evdev: f <= 10 ? 58 + f : f === 11 ? 87 : 88,
      vk: 0x6f + f,
      mac: MAC_FKEY[`F${f}`] ?? null,
    };
  }
  const specials: Record<string, DomKeyMapping> = {
    Space: { x11: "space", evdev: 57, vk: 0x20, mac: 49 },
    Enter: { x11: "Return", evdev: 28, vk: 0x0d, mac: 36 },
    NumpadEnter: { x11: "KP_Enter", evdev: 96, vk: 0x0d, mac: 76 },
    Escape: { x11: "Escape", evdev: 1, vk: 0x1b, mac: 53 },
    Backspace: { x11: "BackSpace", evdev: 14, vk: 0x08, mac: 51 },
    Tab: { x11: "Tab", evdev: 15, vk: 0x09, mac: 48 },
    CapsLock: { x11: "Caps_Lock", evdev: 58, vk: 0x14, mac: 57 },
    ShiftLeft: { x11: "Shift_L", evdev: 42, vk: 0xa0, mac: 56 },
    ShiftRight: { x11: "Shift_R", evdev: 54, vk: 0xa1, mac: 60 },
    ControlLeft: { x11: "Control_L", evdev: 29, vk: 0xa2, mac: 59 },
    ControlRight: { x11: "Control_R", evdev: 97, vk: 0xa3, mac: 62 },
    AltLeft: { x11: "Alt_L", evdev: 56, vk: 0xa4, mac: 58 },
    AltRight: { x11: "Alt_R", evdev: 100, vk: 0xa5, mac: 61 },
    MetaLeft: { x11: "Super_L", evdev: 125, vk: 0x5b, mac: 55 },
    MetaRight: { x11: "Super_R", evdev: 126, vk: 0x5c, mac: 54 },
    ArrowUp: { x11: "Up", evdev: 103, vk: 0x26, mac: 126 },
    ArrowDown: { x11: "Down", evdev: 108, vk: 0x28, mac: 125 },
    ArrowLeft: { x11: "Left", evdev: 105, vk: 0x25, mac: 123 },
    ArrowRight: { x11: "Right", evdev: 106, vk: 0x27, mac: 124 },
    Home: { x11: "Home", evdev: 102, vk: 0x24, mac: 115 },
    End: { x11: "End", evdev: 107, vk: 0x23, mac: 119 },
    PageUp: { x11: "Page_Up", evdev: 104, vk: 0x21, mac: 116 },
    PageDown: { x11: "Page_Down", evdev: 109, vk: 0x22, mac: 121 },
    Insert: { x11: "Insert", evdev: 110, vk: 0x2d, mac: null },
    Delete: { x11: "Delete", evdev: 111, vk: 0x2e, mac: 117 },
    PrintScreen: { x11: "Print", evdev: 99, vk: 0x2c, mac: null },
    ContextMenu: { x11: "Menu", evdev: 139, vk: 0x5d, mac: null },
    Minus: { x11: "minus", evdev: 12, vk: 0xbd, mac: 27 },
    Equal: { x11: "equal", evdev: 13, vk: 0xbb, mac: 24 },
    BracketLeft: { x11: "bracketleft", evdev: 26, vk: 0xdb, mac: 33 },
    BracketRight: { x11: "bracketright", evdev: 27, vk: 0xdd, mac: 30 },
    Semicolon: { x11: "semicolon", evdev: 39, vk: 0xba, mac: 41 },
    Quote: { x11: "apostrophe", evdev: 40, vk: 0xde, mac: 39 },
    Backquote: { x11: "grave", evdev: 41, vk: 0xc0, mac: 50 },
    Backslash: { x11: "backslash", evdev: 43, vk: 0xdc, mac: 42 },
    Comma: { x11: "comma", evdev: 51, vk: 0xbc, mac: 43 },
    Period: { x11: "period", evdev: 52, vk: 0xbe, mac: 47 },
    Slash: { x11: "slash", evdev: 53, vk: 0xbf, mac: 44 },
  };
  Object.assign(map, specials);
  return map;
}

/** DOM `KeyboardEvent.code` -> per-OS native key tokens. */
export const DOM_KEY_MAP: Readonly<Record<string, DomKeyMapping>> = buildDomKeyMap();

export function domKeyMapping(code: string): DomKeyMapping | null {
  return DOM_KEY_MAP[code] ?? null;
}

export function domCodeToX11Keysym(code: string): string | null {
  return DOM_KEY_MAP[code]?.x11 ?? null;
}

export function domCodeToEvdevCode(code: string): number | null {
  return DOM_KEY_MAP[code]?.evdev ?? null;
}

export function domCodeToWindowsVk(code: string): number | null {
  return DOM_KEY_MAP[code]?.vk ?? null;
}

export function domCodeToMacVirtualKeycode(code: string): number | null {
  return DOM_KEY_MAP[code]?.mac ?? null;
}

// ---------------------------------------------------------------------------
// Windows SendInput PowerShell specs (pure builders)
// ---------------------------------------------------------------------------

const SENDINPUT_MOUSE_DEFS =
  "using System;using System.Runtime.InteropServices;" +
  "[StructLayout(LayoutKind.Sequential)]public struct MOUSEINPUT{public int dx;public int dy;public uint mouseData;public uint dwFlags;public uint time;public IntPtr dwExtraInfo;}" +
  "[StructLayout(LayoutKind.Sequential)]public struct KEYBDINPUT{public ushort wVk;public ushort wScan;public uint dwFlags;public uint time;public IntPtr dwExtraInfo;}" +
  "[StructLayout(LayoutKind.Explicit)]public struct INPUTUNION{[FieldOffset(0)]public MOUSEINPUT mi;[FieldOffset(0)]public KEYBDINPUT ki;}" +
  "[StructLayout(LayoutKind.Sequential)]public struct INPUT{public int type;public INPUTUNION u;}" +
  "public class Native{[DllImport(\"user32.dll\",SetLastError=true)]public static extern uint SendInput(uint n,INPUT[] p,int cb);}";

const SENDINPUT_KEY_DEFS =
  "using System;using System.Runtime.InteropServices;" +
  "[StructLayout(LayoutKind.Sequential)]public struct KEYBDINPUT{public ushort wVk;public ushort wScan;public uint dwFlags;public uint time;public IntPtr dwExtraInfo;}" +
  "[StructLayout(LayoutKind.Explicit)]public struct INPUTUNION{[FieldOffset(0)]public KEYBDINPUT ki;}" +
  "[StructLayout(LayoutKind.Sequential)]public struct INPUT{public int type;public INPUTUNION u;}" +
  "public class Native{[DllImport(\"user32.dll\",SetLastError=true)]public static extern uint SendInput(uint n,INPUT[] p,int cb);[DllImport(\"user32.dll\")]public static extern uint MapVirtualKeyW(uint uCode,uint uMapType);}";

/** MOUSEEVENTF_MOVE / _ABSOLUTE / _LEFTDOWN / _LEFTUP / _RIGHTDOWN / _RIGHTUP / _MIDDLEDOWN / _MIDDLEUP / _WHEEL / _HWHEEL */
export const WIN_MOUSE_FLAGS = {
  MOVE: 0x0001,
  ABSOLUTE: 0x8000,
  LEFT_DOWN: 0x0002,
  LEFT_UP: 0x0004,
  RIGHT_DOWN: 0x0008,
  RIGHT_UP: 0x0010,
  MIDDLE_DOWN: 0x0020,
  MIDDLE_UP: 0x0040,
  WHEEL: 0x0800,
  HWHEEL: 0x1000,
} as const;

/** KEYEVENTF_EXTENDEDKEY / KEYEVENTF_KEYUP / KEYEVENTF_UNICODE / KEYEVENTF_SCANCODE */
export const WIN_KEY_FLAGS = { EXTENDED: 0x0001, KEYUP: 0x0002, UNICODE: 0x0004, SCANCODE: 0x0008 } as const;

export function buildWindowsKeySpec(vk: number, down: boolean, powershellPath = "powershell.exe"): CommandSpec {
  const flags = down ? 0 : WIN_KEY_FLAGS.KEYUP;
  const script =
    `Add-Type -TypeDefinition "${SENDINPUT_KEY_DEFS}";` +
    `$i=New-Object INPUT;$i.type=1;$i.u.ki.wVk=0x${vk.toString(16)};` +
    `$i.u.ki.wScan=[Native]::MapVirtualKeyW(0x${vk.toString(16)},0);` +
    `$i.u.ki.dwFlags=${flags};` +
    `[Native]::SendInput(1,@($i),[Runtime.InteropServices.Marshal]::SizeOf($i))|Out-Null`;
  return {
    cmd: powershellPath,
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    description: `SendInput keyboard ${down ? "down" : "up"} vk=0x${vk.toString(16)}`,
  };
}

export interface WindowsMouseSpecInput {
  /** Signed relative mickeys (no ABSOLUTE) or normalized 0..65535 coords (with ABSOLUTE). */
  dx: number;
  dy: number;
  absolute: boolean;
  /** Protocol button 0=left,1=middle,2=right; omit for move-only. */
  button?: 0 | 1 | 2;
  down?: boolean;
  /** Signed wheel clicks for this spec (protocol deltaY>0 = scroll down). */
  wheelClicksY?: number;
  wheelClicksX?: number;
}

export function buildWindowsMouseSpec(input: WindowsMouseSpecInput, powershellPath = "powershell.exe"): CommandSpec {
  const parts: string[] = ["$i=New-Object INPUT;$i.type=0;"];
  parts.push(`$i.u.mi.dx=${Math.round(input.dx)};$i.u.mi.dy=${Math.round(input.dy)};`);
  let flags = input.absolute ? WIN_MOUSE_FLAGS.ABSOLUTE : WIN_MOUSE_FLAGS.MOVE;
  let data = 0;
  if (input.button !== undefined) {
    const down = input.down ?? true;
    flags |= down
      ? [WIN_MOUSE_FLAGS.LEFT_DOWN, WIN_MOUSE_FLAGS.MIDDLE_DOWN, WIN_MOUSE_FLAGS.RIGHT_DOWN][input.button]
      : [WIN_MOUSE_FLAGS.LEFT_UP, WIN_MOUSE_FLAGS.MIDDLE_UP, WIN_MOUSE_FLAGS.RIGHT_UP][input.button];
  }
  if (input.wheelClicksY) {
    flags |= WIN_MOUSE_FLAGS.WHEEL;
    data = (-120 * Math.round(input.wheelClicksY)) >>> 0;
  } else if (input.wheelClicksX) {
    flags |= WIN_MOUSE_FLAGS.HWHEEL;
    data = (-120 * Math.round(input.wheelClicksX)) >>> 0;
  }
  parts.push(`$i.u.mi.mouseData=[uint32]${data};$i.u.mi.dwFlags=0x${flags.toString(16)};`);
  parts.push("[Native]::SendInput(1,@($i),[Runtime.InteropServices.Marshal]::SizeOf($i))|Out-Null");
  const script = `Add-Type -TypeDefinition "${SENDINPUT_MOUSE_DEFS}";` + parts.join("");
  return {
    cmd: powershellPath,
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    description: `SendInput mouse dx=${Math.round(input.dx)} dy=${Math.round(input.dy)} flags=0x${flags.toString(16)}`,
  };
}

/** Unicode text via KEYEVENTF_UNICODE INPUTs (UTF-16 code units, numbers only in-script). */
export function buildWindowsTextSpec(text: string, powershellPath = "powershell.exe"): CommandSpec {
  const units: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp > 0xffff) {
      const v = cp - 0x10000;
      units.push(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
    } else {
      units.push(cp);
    }
  }
  const list = units.join(",");
  const script =
    `Add-Type -TypeDefinition "${SENDINPUT_KEY_DEFS}";` +
    `$units=@(${list});foreach($u in $units){` +
    `$d=New-Object INPUT;$d.type=1;$d.u.ki.wVk=0;$d.u.ki.wScan=$u;$d.u.ki.dwFlags=${WIN_KEY_FLAGS.UNICODE};` +
    `[Native]::SendInput(1,@($d),[Runtime.InteropServices.Marshal]::SizeOf($d))|Out-Null;` +
    `$up=New-Object INPUT;$up.type=1;$up.u.ki.wVk=0;$up.u.ki.wScan=$u;$up.u.ki.dwFlags=${WIN_KEY_FLAGS.UNICODE | WIN_KEY_FLAGS.KEYUP};` +
    `[Native]::SendInput(1,@($up),[Runtime.InteropServices.Marshal]::SizeOf($up))|Out-Null}`;
  return {
    cmd: powershellPath,
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    description: `SendInput unicode text (${units.length} UTF-16 units)`,
  };
}

// ---------------------------------------------------------------------------
// NativeInputBridge
// ---------------------------------------------------------------------------

export type NativeInputKind = "synthetic" | "xdotool" | "ydotool" | "uinput" | "sendinput" | "cgevent";

export type NativeInputKindAlias = NativeInputKind | "auto" | "x11" | "wayland" | "win32" | "darwin" | "hid";

const INPUT_KIND_ALIASES: Record<string, NativeInputKind | "auto"> = {
  synthetic: "synthetic",
  xdotool: "xdotool",
  x11: "xdotool",
  ydotool: "ydotool",
  uinput: "uinput",
  wayland: "uinput",
  sendinput: "sendinput",
  win32: "sendinput",
  cgevent: "cgevent",
  darwin: "cgevent",
  cg: "cgevent",
  hid: "synthetic",
  auto: "auto",
};

export function normalizeNativeInputKind(kind: string | undefined | null): NativeInputKind | "auto" {
  if (!kind) return "auto";
  return INPUT_KIND_ALIASES[String(kind).trim().toLowerCase()] ?? "auto";
}

/**
 * Pure backend selection (no probing side effects):
 * linux + Wayland-only session -> uinput helper, otherwise xdotool;
 * windows -> sendinput; macos -> cgevent. `YOYO_INPUT` env wins when set
 * (via `env` param, defaulting to `process.env`).
 */
export function selectNativeInputKind(
  platform: PlatformKind,
  opts: { env?: Record<string, string | undefined>; kind?: string } = {},
): NativeInputKind {
  const forced = normalizeNativeInputKind(opts.kind ?? opts.env?.YOYO_INPUT ?? process.env.YOYO_INPUT);
  if (forced !== "auto") return forced;
  if (platform === "windows") return "sendinput";
  if (platform === "macos") return "cgevent";
  const env = opts.env ?? process.env;
  const wayland = Boolean(env.WAYLAND_DISPLAY);
  const x11 = Boolean(env.DISPLAY);
  return wayland && !x11 ? "uinput" : "xdotool";
}

export interface NativeInputBridgeOptions extends RunnerCoreOptions {
  platform?: PlatformKind;
  kind?: NativeInputKind | "auto" | string;
  env?: Record<string, string | undefined>;
  /** Desktop pixel space for absolute coords / Windows normalization. Default 1280x720. */
  desktopWidth?: number;
  desktopHeight?: number;
  /** Custom client-coords -> desktop-pixels mapping (wins over scaling). */
  mapPoint?: (x: number, y: number) => { x: number; y: number };
  /** Treat incoming coordinates as normalized 0..1 and scale by desktop size. */
  normalizedCoordinates?: boolean;
  viewOnly?: boolean;
  xdotoolPath?: string;
  ydotoolPath?: string;
  /** Helper for the uinput kind. Default "yoyoremote-uinput-helper". */
  uinputHelperPath?: string;
  /** Helper for the sendinput kind; when set, JSON payloads replace PowerShell. */
  windowsHelperPath?: string;
  /** Helper for the cgevent kind. Default "yoyoremote-input-helper". */
  macosHelperPath?: string;
  /** Generic helper override for uinput/sendinput/cgevent kinds. */
  helperPath?: string;
  powershellPath?: string;
}

export type NativeIoBridgeOptions = NativeInputBridgeOptions;

export interface ReleaseAllHeldResult {
  ok: boolean;
  /** Logical held-key ids released (DOM codes, plus `mod:<name>` synthetic modifiers). */
  releasedKeys: string[];
  releasedButtons: Array<0 | 1 | 2>;
  specs: CommandSpec[];
}

export interface TouchPointEvent {
  phase: "start" | "move" | "end" | "cancel";
  id: number;
  x: number;
  y: number;
  pressure?: number;
}

/** Protocol wheel notch size: 120 units per click (Win32 WHEEL_DELTA / DOM deltaMode 0). */
export const WHEEL_DELTA_NOTCH = 120;
const MAX_WHEEL_CLICKS_PER_EVENT = 10;

const MOUSE_BUTTON_NAMES = ["left", "middle", "right"] as const;

type ModifierName = "ctrl" | "shift" | "alt" | "meta";
const MODIFIER_NAMES: ModifierName[] = ["ctrl", "shift", "alt", "meta"];

/**
 * Synthetic-modifier native tokens per direct backend (left-side variants,
 * so a modifier carried in `event.modifiers` shares the refcounted token
 * with an independently held `ShiftLeft`/`ControlLeft` key press).
 */
const MODIFIER_TOKENS: Record<ModifierName, { xdotool: string; evdev: number; vk: number; mac: number }> = {
  ctrl: { xdotool: "Control_L", evdev: 29, vk: 0xa2, mac: 59 },
  shift: { xdotool: "Shift_L", evdev: 42, vk: 0xa0, mac: 56 },
  alt: { xdotool: "Alt_L", evdev: 56, vk: 0xa4, mac: 58 },
  meta: { xdotool: "Super_L", evdev: 125, vk: 0x5b, mac: 55 },
};

function modifierFlagsOf(event: InputEvent): ModifierName[] {
  if (event.kind !== "key.down" && event.kind !== "key.up") return [];
  const out: ModifierName[] = [];
  const m = (event as { modifiers?: Record<string, unknown> }).modifiers;
  if (m?.ctrl) out.push("ctrl");
  if (m?.shift) out.push("shift");
  if (m?.alt) out.push("alt");
  if (m?.meta) out.push("meta");
  return out;
}

/**
 * Cross-platform native input injection bridge.
 *
 * Translates protocol `InputEvent`s (DOM `KeyboardEvent.code`, protocol
 * mouse buttons 0/1/2, absolute moves, protocol wheel deltas) into
 * OS-native command specs, tracks held keys/buttons with refcounts, and
 * guarantees {@link NativeInputBridge.releaseAllHeld} on disconnect —
 * every held key gets a `keyup` and every held button a `mouseup`, even
 * if the matching `key.up`/`mouse.up` event was lost.
 *
 * Helper protocol (uinput / sendinput-with-helper / cgevent kinds): the
 * bundled helper binary is invoked as `<helper> --input-json <json>` with
 * payloads such as `{type:"key-down",code,key,modifiers}`,
 * `{type:"mouse-down",button:"left",x,y}`, `{type:"wheel",clicksX,clicksY}`,
 * `{type:"rel-move",dx,dy}`, `{type:"touch",phase,id,x,y}`,
 * `{type:"text",text}`. The payload schema is YoYoRemote's own helper
 * contract, not any vendor driver's.
 */
export class NativeInputBridge implements InputAdapter {
  readonly platform: PlatformKind;
  readonly kind: NativeInputKind;
  /** Every spec attempted (live or dry-run), in order. */
  readonly history: CommandSpec[];
  readonly dryRun: boolean;

  private readonly core: RunnerCore;
  private readonly desktopWidth: number;
  private readonly desktopHeight: number;
  private readonly mapPointFn: ((x: number, y: number) => { x: number; y: number }) | null;
  private readonly normalizedCoordinates: boolean;
  private readonly xdotoolPath: string;
  private readonly ydotoolPath: string;
  private readonly uinputHelperPath: string;
  private readonly windowsHelperPath: string | null;
  private readonly macosHelperPath: string;
  private readonly powershellPath: string;

  private viewOnlyState = false;
  private closedState = false;
  private _state: RemoteState = { mouseX: 0, mouseY: 0, mouseDown: false, typed: "", scrollY: 0 };

  /** Direct-backend refcounts: native token -> press count. */
  private heldKeyTokens = new Map<string, number>();
  /** DOM code -> tokens pressed on its behalf (main token + synthetic modifiers). */
  private heldCodes = new Map<string, { tokens: string[]; modIds: string[]; key: string }>();
  /** Helper-backend held keys: DOM code -> last seen key string. */
  private heldHelperKeys = new Map<string, { key: string; modifiers: ModifierName[] }>();
  private heldButtons = new Set<0 | 1 | 2>();
  private wheelAccY = 0;
  private wheelAccX = 0;

  constructor(opts: NativeInputBridgeOptions = {}) {
    this.platform = opts.platform ?? detectPlatform();
    this.kind = selectNativeInputKind(this.platform, { env: opts.env, kind: opts.kind });
    this.core = new RunnerCore(opts);
    this.dryRun = this.core.dryRun;
    this.history = this.core.history;
    this.desktopWidth =
      opts.desktopWidth !== undefined && isFiniteNumber(opts.desktopWidth) && opts.desktopWidth > 0
        ? Math.round(opts.desktopWidth)
        : 1280;
    this.desktopHeight =
      opts.desktopHeight !== undefined && isFiniteNumber(opts.desktopHeight) && opts.desktopHeight > 0
        ? Math.round(opts.desktopHeight)
        : 720;
    this.mapPointFn = opts.mapPoint ?? null;
    this.normalizedCoordinates = opts.normalizedCoordinates ?? false;
    this.viewOnlyState = opts.viewOnly ?? false;
    this.xdotoolPath = opts.xdotoolPath ?? "xdotool";
    this.ydotoolPath = opts.ydotoolPath ?? "ydotool";
    this.powershellPath = opts.powershellPath ?? "powershell.exe";
    this.uinputHelperPath = opts.uinputHelperPath ?? opts.helperPath ?? "yoyoremote-uinput-helper";
    const winHelper = opts.windowsHelperPath ?? opts.helperPath;
    this.windowsHelperPath = winHelper !== undefined ? winHelper : null;
    this.macosHelperPath = opts.macosHelperPath ?? opts.helperPath ?? "yoyoremote-input-helper";
  }

  get backendName(): string {
    return this.kind;
  }

  /** True when this bridge targets a real OS injection path (not synthetic). */
  get available(): boolean {
    return this.kind !== "synthetic";
  }

  isViewOnly(): boolean {
    return this.viewOnlyState;
  }

  isClosed(): boolean {
    return this.closedState;
  }

  private get helperKind(): boolean {
    return (
      this.kind === "uinput" ||
      this.kind === "cgevent" ||
      (this.kind === "sendinput" && this.windowsHelperPath !== null)
    );
  }

  private helperCmd(): string {
    if (this.kind === "uinput") return this.uinputHelperPath;
    if (this.kind === "sendinput") return this.windowsHelperPath ?? "yoyoremote-input-helper";
    return this.macosHelperPath;
  }

  private exec(spec: CommandSpec): CommandRunResult {
    if (this.kind === "synthetic") return { ok: true };
    return this.core.run(spec);
  }

  private execAll(specs: readonly CommandSpec[]): { ok: boolean } {
    if (this.kind === "synthetic") return { ok: true };
    return this.core.runAll(specs);
  }

  private helperSpec(payload: Record<string, unknown>): CommandSpec {
    return {
      cmd: this.helperCmd(),
      args: ["--input-json", JSON.stringify(payload)],
      description: `native input helper ${String(payload.type ?? "event")}`,
    };
  }

  private mapPoint(x: number, y: number): { x: number; y: number } {
    if (this.mapPointFn) {
      const p = this.mapPointFn(x, y);
      return { x: Math.max(0, Math.round(p.x)), y: Math.max(0, Math.round(p.y)) };
    }
    if (this.normalizedCoordinates) {
      return {
        x: clampInt(x * this.desktopWidth, 0, this.desktopWidth),
        y: clampInt(y * this.desktopHeight, 0, this.desktopHeight),
      };
    }
    return { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
  }

  private windowsNormalized(x: number, y: number): { nx: number; ny: number } {
    const nx = this.desktopWidth > 1 ? clampInt((x / (this.desktopWidth - 1)) * 65535, 0, 65535) : 0;
    const ny = this.desktopHeight > 1 ? clampInt((y / (this.desktopHeight - 1)) * 65535, 0, 65535) : 0;
    return { nx, ny };
  }

  // -- per-kind spec builders ------------------------------------------------

  private moveSpecs(x: number, y: number): CommandSpec[] {
    switch (this.kind) {
      case "synthetic":
        return [];
      case "xdotool":
        return [{ cmd: this.xdotoolPath, args: ["mousemove", "--sync", String(x), String(y)], description: `xdotool mousemove ${x} ${y}` }];
      case "ydotool":
        return [{ cmd: this.ydotoolPath, args: ["mousemove", "--absolute", String(x), String(y)], description: `ydotool mousemove --absolute ${x} ${y}` }];
      case "sendinput":
        if (this.windowsHelperPath !== null) return [this.helperSpec({ type: "move", x, y, absolute: true })];
        {
          const { nx, ny } = this.windowsNormalized(x, y);
          return [buildWindowsMouseSpec({ dx: nx, dy: ny, absolute: true }, this.powershellPath)];
        }
      default:
        return [this.helperSpec({ type: "move", x, y, absolute: true })];
    }
  }

  private relativeMoveSpecs(dx: number, dy: number): CommandSpec[] {
    switch (this.kind) {
      case "synthetic":
        return [];
      case "xdotool":
        return [{ cmd: this.xdotoolPath, args: ["mousemove_relative", "--sync", String(dx), String(dy)], description: `xdotool mousemove_relative ${dx} ${dy}` }];
      case "ydotool":
        return [{ cmd: this.ydotoolPath, args: ["mousemove", String(dx), String(dy)], description: `ydotool mousemove (relative) ${dx} ${dy}` }];
      case "sendinput":
        if (this.windowsHelperPath !== null) return [this.helperSpec({ type: "rel-move", dx, dy })];
        return [buildWindowsMouseSpec({ dx, dy, absolute: false }, this.powershellPath)];
      default:
        return [this.helperSpec({ type: "rel-move", dx, dy })];
    }
  }

  private mouseButtonSpecs(button: 0 | 1 | 2, down: boolean, x: number, y: number): CommandSpec[] {
    const name = MOUSE_BUTTON_NAMES[button];
    switch (this.kind) {
      case "synthetic":
        return [];
      case "xdotool":
        return [{
          cmd: this.xdotoolPath,
          args: ["mousemove", "--sync", String(x), String(y), down ? "mousedown" : "mouseup", String(button + 1)],
          description: `xdotool ${down ? "mousedown" : "mouseup"} ${button + 1} at ${x},${y}`,
        }];
      case "ydotool":
        return [
          { cmd: this.ydotoolPath, args: ["mousemove", "--absolute", String(x), String(y)], description: `ydotool mousemove --absolute ${x} ${y}` },
          { cmd: this.ydotoolPath, args: [down ? "mousedown" : "mouseup", name], description: `ydotool ${down ? "mousedown" : "mouseup"} ${name}` },
        ];
      case "sendinput":
        if (this.windowsHelperPath !== null) {
          return [this.helperSpec({ type: down ? "mouse-down" : "mouse-up", button: name, x, y })];
        }
        {
          const { nx, ny } = this.windowsNormalized(x, y);
          return [buildWindowsMouseSpec({ dx: nx, dy: ny, absolute: true, button, down }, this.powershellPath)];
        }
      default:
        return [this.helperSpec({ type: down ? "mouse-down" : "mouse-up", button: name, x, y })];
    }
  }

  /** Button release without a move (used by releaseAllHeld). */
  private mouseUpSpec(button: 0 | 1 | 2): CommandSpec | null {
    const name = MOUSE_BUTTON_NAMES[button];
    switch (this.kind) {
      case "synthetic":
        return null;
      case "xdotool":
        return { cmd: this.xdotoolPath, args: ["mouseup", String(button + 1)], description: `xdotool mouseup ${button + 1} (releaseAllHeld)` };
      case "ydotool":
        return { cmd: this.ydotoolPath, args: ["mouseup", name], description: `ydotool mouseup ${name} (releaseAllHeld)` };
      case "sendinput":
        if (this.windowsHelperPath !== null) return this.helperSpec({ type: "mouse-up", button: name });
        return buildWindowsMouseSpec({ dx: 0, dy: 0, absolute: false, button, down: false }, this.powershellPath);
      default:
        return this.helperSpec({ type: "mouse-up", button: name });
    }
  }

  private wheelSpecs(clicksX: number, clicksY: number): CommandSpec[] {
    switch (this.kind) {
      case "synthetic":
        return [];
      case "xdotool": {
        const args: string[] = ["click"];
        const yBtn = clicksY > 0 ? "5" : "4";
        for (let i = 0; i < Math.abs(clicksY); i++) args.push(yBtn);
        const xBtn = clicksX > 0 ? "7" : "6";
        for (let i = 0; i < Math.abs(clicksX); i++) args.push(xBtn);
        return [{ cmd: this.xdotoolPath, args, description: `xdotool wheel click x=${clicksX} y=${clicksY}` }];
      }
      case "ydotool": {
        const args: string[] = ["click"];
        for (let i = 0; i < Math.abs(clicksY); i++) args.push(clicksY > 0 ? "5" : "4");
        for (let i = 0; i < Math.abs(clicksX); i++) args.push(clicksX > 0 ? "7" : "6");
        return [{ cmd: this.ydotoolPath, args, description: `ydotool wheel click x=${clicksX} y=${clicksY}` }];
      }
      case "sendinput":
        if (this.windowsHelperPath !== null) return [this.helperSpec({ type: "wheel", clicksX, clicksY })];
        {
          const specs: CommandSpec[] = [];
          if (clicksY !== 0) specs.push(buildWindowsMouseSpec({ dx: 0, dy: 0, absolute: false, wheelClicksY: clicksY }, this.powershellPath));
          if (clicksX !== 0) specs.push(buildWindowsMouseSpec({ dx: 0, dy: 0, absolute: false, wheelClicksX: clicksX }, this.powershellPath));
          return specs;
        }
      default:
        return [this.helperSpec({ type: "wheel", clicksX, clicksY })];
    }
  }

  private keySpec(token: string, down: boolean): CommandSpec {
    switch (this.kind) {
      case "ydotool":
        return { cmd: this.ydotoolPath, args: ["key", `${token}:${down ? 1 : 0}`], description: `ydotool key ${token}:${down ? 1 : 0}` };
      case "sendinput":
        return buildWindowsKeySpec(Number(token), down, this.powershellPath);
      case "synthetic":
        return { cmd: "synthetic", args: [], description: `synthetic key ${token} ${down ? "down" : "up"}` };
      default:
        // xdotool direct
        return { cmd: this.xdotoolPath, args: [down ? "keydown" : "keyup", token], description: `xdotool ${down ? "keydown" : "keyup"} ${token}` };
    }
  }

  /** Native token for a key event on direct backends; null when unmappable. */
  private tokenForKey(code: string, key: string): string | null {
    const m = DOM_KEY_MAP[code];
    switch (this.kind) {
      case "xdotool":
      case "synthetic": {
        if (m) return m.x11;
        if (key === " ") return "space";
        if (key.length === 1) return key;
        const lowered = key.toLowerCase();
        return lowered && !/\s/.test(lowered) ? lowered : null;
      }
      case "ydotool": {
        if (m) return String(m.evdev);
        if (/^[a-zA-Z]$/.test(key)) return String(DOM_KEY_MAP[`Key${key.toUpperCase()}`]?.evdev ?? "");
        if (/^[0-9]$/.test(key)) return String(DOM_KEY_MAP[`Digit${key}`]?.evdev ?? "");
        return null;
      }
      case "sendinput": {
        if (m) return String(m.vk);
        if (/^[a-zA-Z0-9]$/.test(key)) return String(key.toUpperCase().charCodeAt(0));
        return null;
      }
      default:
        return null; // helper kinds carry the DOM code in the payload
    }
  }

  private modifierToken(mod: ModifierName): string {
    const t = MODIFIER_TOKENS[mod];
    switch (this.kind) {
      case "ydotool":
        return String(t.evdev);
      case "sendinput":
        return String(t.vk);
      default:
        return t.xdotool;
    }
  }

  // -- held-key refcounting ----------------------------------------------------

  private pressToken(token: string): boolean {
    const count = this.heldKeyTokens.get(token) ?? 0;
    if (count > 0) {
      this.heldKeyTokens.set(token, count + 1);
      return true;
    }
    const r = this.exec(this.keySpec(token, true));
    if (r.ok) this.heldKeyTokens.set(token, 1);
    return r.ok;
  }

  private releaseToken(token: string): boolean {
    const count = this.heldKeyTokens.get(token) ?? 0;
    if (count > 1) {
      this.heldKeyTokens.set(token, count - 1);
      return true;
    }
    const r = this.exec(this.keySpec(token, false));
    if (r.ok) this.heldKeyTokens.delete(token);
    else if (count === 1) this.heldKeyTokens.set(token, 1);
    return r.ok;
  }

  /** Snapshot of currently held logical keys/buttons (for status/tests). */
  holdState(): { keys: string[]; buttons: Array<0 | 1 | 2> } {
    const keys: string[] = [];
    if (this.helperKind) {
      keys.push(...this.heldHelperKeys.keys());
    } else {
      for (const entry of this.heldCodes.values()) keys.push(...entry.modIds);
      keys.push(...this.heldCodes.keys());
    }
    return { keys, buttons: [...this.heldButtons] };
  }

  /**
   * Guarantee no stuck keys/buttons: emit `keyup` for every held key token
   * (reverse press order, so chords unwind naturally) and `mouseup` for
   * every held button, then clear local tracking. Idempotent — a second
   * call releases nothing and issues no specs. Called automatically by
   * `close()` and `setViewOnly(true)`.
   */
  releaseAllHeld(): ReleaseAllHeldResult {
    const start = this.history.length;
    const releasedKeys: string[] = [];
    const releasedButtons: Array<0 | 1 | 2> = [];
    let ok = true;

    if (this.helperKind) {
      const codes = [...this.heldHelperKeys.keys()].reverse();
      for (const code of codes) {
        const held = this.heldHelperKeys.get(code);
        const r = this.exec(this.helperSpec({ type: "key-up", code, key: held?.key ?? "", modifiers: held?.modifiers ?? [] }));
        if (!r.ok) ok = false;
        releasedKeys.push(code);
      }
      this.heldHelperKeys.clear();
    } else {
      const tokens = [...this.heldKeyTokens.keys()].reverse();
      for (const token of tokens) {
        const r = this.exec(this.keySpec(token, false));
        if (!r.ok) ok = false;
      }
      // Logical ids: DOM codes first-class, synthetic modifiers as mod:<name>.
      for (const [code, entry] of this.heldCodes) {
        releasedKeys.push(code, ...entry.modIds);
      }
      this.heldKeyTokens.clear();
      this.heldCodes.clear();
    }

    for (const button of [...this.heldButtons].reverse()) {
      const spec = this.mouseUpSpec(button);
      if (spec) {
        const r = this.exec(spec);
        if (!r.ok) ok = false;
      }
      releasedButtons.push(button);
    }
    this.heldButtons.clear();
    this._state.mouseDown = false;

    const specs = this.kind === "synthetic" ? [] : this.history.slice(start);
    return { ok, releasedKeys, releasedButtons, specs };
  }

  // -- InputAdapter surface -----------------------------------------------------

  setViewOnly(on: boolean): void {
    if (on) this.releaseAllHeld();
    this.viewOnlyState = on;
    if (on) this._state.mouseDown = false;
  }

  close(): void {
    if (this.closedState) return;
    try {
      this.releaseAllHeld();
    } finally {
      this.closedState = true;
    }
  }

  state(): RemoteState {
    return { ...this._state };
  }

  apply(event: InputEvent): boolean {
    if (this.viewOnlyState || this.closedState) return false;
    if (!event || typeof event !== "object") return false;
    switch (event.kind) {
      case "mouse.move": {
        if (!isFiniteNumber(event.x) || !isFiniteNumber(event.y)) return false;
        const p = this.mapPoint(event.x, event.y);
        const r = this.execAll(this.moveSpecs(p.x, p.y));
        if (!r.ok) return false;
        this._state.mouseX = p.x;
        this._state.mouseY = p.y;
        return true;
      }
      case "mouse.down":
      case "mouse.up": {
        if (!isFiniteNumber(event.x) || !isFiniteNumber(event.y)) return false;
        const button = event.button as 0 | 1 | 2;
        if (button !== 0 && button !== 1 && button !== 2) return false;
        const down = event.kind === "mouse.down";
        const p = this.mapPoint(event.x, event.y);
        const r = this.execAll(this.mouseButtonSpecs(button, down, p.x, p.y));
        if (!r.ok) return false;
        if (down) this.heldButtons.add(button);
        else this.heldButtons.delete(button);
        this._state.mouseX = p.x;
        this._state.mouseY = p.y;
        this._state.mouseDown = this.heldButtons.size > 0;
        return true;
      }
      case "mouse.wheel": {
        if (!isFiniteNumber(event.deltaX) || !isFiniteNumber(event.deltaY)) return false;
        if (isFiniteNumber(event.x)) this._state.mouseX = event.x;
        if (isFiniteNumber(event.y)) this._state.mouseY = event.y;
        this.wheelAccY += event.deltaY;
        this.wheelAccX += event.deltaX;
        let clicksY = Math.trunc(this.wheelAccY / WHEEL_DELTA_NOTCH);
        let clicksX = Math.trunc(this.wheelAccX / WHEEL_DELTA_NOTCH);
        if (Math.abs(clicksY) > MAX_WHEEL_CLICKS_PER_EVENT) clicksY = Math.sign(clicksY) * MAX_WHEEL_CLICKS_PER_EVENT;
        if (Math.abs(clicksX) > MAX_WHEEL_CLICKS_PER_EVENT) clicksX = Math.sign(clicksX) * MAX_WHEEL_CLICKS_PER_EVENT;
        this.wheelAccY -= clicksY * WHEEL_DELTA_NOTCH;
        this.wheelAccX -= clicksX * WHEEL_DELTA_NOTCH;
        if (Math.abs(this.wheelAccY) >= WHEEL_DELTA_NOTCH * MAX_WHEEL_CLICKS_PER_EVENT) this.wheelAccY = 0;
        if (Math.abs(this.wheelAccX) >= WHEEL_DELTA_NOTCH * MAX_WHEEL_CLICKS_PER_EVENT) this.wheelAccX = 0;
        this._state.scrollY = Math.max(0, this._state.scrollY + event.deltaY);
        if (clicksX === 0 && clicksY === 0) return true; // sub-notch delta buffered
        return this.execAll(this.wheelSpecs(clicksX, clicksY)).ok;
      }
      case "key.down":
      case "key.up": {
        const code = typeof event.code === "string" ? event.code : "";
        const key = typeof event.key === "string" ? event.key : "";
        if (!code) return false;
        return event.kind === "key.down" ? this.keyDown(code, key, event) : this.keyUp(code, key, event);
      }
      default:
        return false;
    }
  }

  private keyDown(code: string, key: string, event: InputEvent): boolean {
    if (event.kind === "key.down") {
      if (key === "Backspace") this._state.typed = this._state.typed.slice(0, -1);
      else if (key === "Enter") this._state.typed = "";
      else if (key.length === 1) this._state.typed = (this._state.typed + key).slice(-64);
    }
    const modifiers = modifierFlagsOf(event);
    if (this.helperKind) {
      const r = this.exec(this.helperSpec({ type: "key-down", code, key, modifiers }));
      if (r.ok) this.heldHelperKeys.set(code, { key, modifiers });
      return r.ok;
    }
    const token = this.tokenForKey(code, key);
    if (token === null) return false;
    const pressed: string[] = [];
    const modIds: string[] = [];
    let ok = true;
    if (this.pressToken(token)) pressed.push(token);
    else ok = false;
    for (const mod of MODIFIER_NAMES) {
      if (!modifiers.includes(mod)) continue;
      const modToken = this.modifierToken(mod);
      if (modToken === token) continue; // the code itself is that modifier
      if (this.pressToken(modToken)) {
        pressed.push(modToken);
        modIds.push(`mod:${mod}`);
      } else {
        ok = false;
      }
    }
    if (pressed.length > 0) this.heldCodes.set(code, { tokens: pressed, modIds, key });
    return ok && pressed.includes(token);
  }

  private keyUp(code: string, key: string, event: InputEvent): boolean {
    if (this.helperKind) {
      const held = this.heldHelperKeys.get(code);
      const r = this.exec(
        this.helperSpec({ type: "key-up", code, key: key || held?.key || "", modifiers: modifierFlagsOf(event) }),
      );
      if (r.ok) this.heldHelperKeys.delete(code);
      return r.ok;
    }
    const entry = this.heldCodes.get(code);
    if (entry) {
      let ok = true;
      for (const token of entry.tokens) {
        if (!this.releaseToken(token)) ok = false;
      }
      // Only forget the code when every release reached the OS; otherwise
      // the key is still held and releaseAllHeld() must be able to retry.
      if (ok) this.heldCodes.delete(code);
      return ok;
    }
    // Untracked key-up: still emit an OS-level release so a key pressed
    // before tracking (or by another path) cannot stay stuck.
    const token = this.tokenForKey(code, key);
    if (token === null) return false;
    if ((this.heldKeyTokens.get(token) ?? 0) > 0) return this.releaseToken(token);
    return this.exec(this.keySpec(token, false)).ok;
  }

  /** Relative mouse move (delta pixels / mickeys) — no absolute target. */
  applyRelative(dx: number, dy: number): boolean {
    if (this.viewOnlyState || this.closedState) return false;
    if (!isFiniteNumber(dx) || !isFiniteNumber(dy)) return false;
    const r = this.execAll(this.relativeMoveSpecs(Math.round(dx), Math.round(dy)));
    if (!r.ok) return false;
    this._state.mouseX = Math.max(0, this._state.mouseX + Math.round(dx));
    this._state.mouseY = Math.max(0, this._state.mouseY + Math.round(dy));
    return true;
  }

  /**
   * Touch point. Supported only where the OS/helper exposes touch
   * injection (uinput MT helper, Windows touch helper); xdotool/cgevent
   * have no public touch path and return false honestly.
   */
  applyTouch(touch: TouchPointEvent): boolean {
    if (this.viewOnlyState || this.closedState) return false;
    if (!touch || !isFiniteNumber(touch.x) || !isFiniteNumber(touch.y)) return false;
    const p = this.mapPoint(touch.x, touch.y);
    if (this.kind === "synthetic") {
      this._state.mouseX = p.x;
      this._state.mouseY = p.y;
      return true;
    }
    if (this.kind === "uinput" || (this.kind === "sendinput" && this.windowsHelperPath !== null)) {
      const r = this.execAll([
        this.helperSpec({ type: "touch", phase: touch.phase, id: touch.id, x: p.x, y: p.y, pressure: touch.pressure }),
      ]);
      if (r.ok) {
        this._state.mouseX = p.x;
        this._state.mouseY = p.y;
      }
      return r.ok;
    }
    return false;
  }

  /** Type arbitrary text (xdotool/ydotool `type`, SendInput unicode, helper text). */
  typeText(text: string): boolean {
    if (this.viewOnlyState || this.closedState) return false;
    if (typeof text !== "string") return false;
    if (text.length === 0) return true;
    this._state.typed = (this._state.typed + text).slice(-64);
    switch (this.kind) {
      case "synthetic":
        return true;
      case "xdotool":
        return this.execAll([{ cmd: this.xdotoolPath, args: ["type", "--clearmodifiers", "--", text], description: `xdotool type (${text.length} chars)` }]).ok;
      case "ydotool":
        return this.execAll([{ cmd: this.ydotoolPath, args: ["type", text], description: `ydotool type (${text.length} chars)` }]).ok;
      case "sendinput":
        if (this.windowsHelperPath !== null) return this.execAll([this.helperSpec({ type: "text", text })]).ok;
        return this.execAll([buildWindowsTextSpec(text, this.powershellPath)]).ok;
      default:
        return this.execAll([this.helperSpec({ type: "text", text })]).ok;
    }
  }

  statusEntry(): HostDriverEntry {
    const detail = this.closedState
      ? "bridge closed"
      : this.viewOnlyState
        ? "view-only (input blocked)"
        : this.kind === "synthetic"
          ? "synthetic fallback (no OS injection)"
          : this.dryRun
            ? "dry-run (specs recorded, not executed)"
            : this.platform;
    return { name: this.kind, kind: "input", available: this.available, detail };
  }
}

/** Evidence §4.2 name for the same bridge class. */
export const NativeIoBridge = NativeInputBridge;

export function createNativeInputBridge(opts: NativeInputBridgeOptions = {}): NativeInputBridge {
  return new NativeInputBridge(opts);
}

// ---------------------------------------------------------------------------
// NativeAudioBridge
// ---------------------------------------------------------------------------

export type NativeAudioKind = "pulseaudio" | "wasapi" | "coreaudio" | "synthetic";

export function selectNativeAudioKind(platform: PlatformKind): NativeAudioKind {
  if (platform === "windows") return "wasapi";
  if (platform === "macos") return "coreaudio";
  return "pulseaudio";
}

export interface ManagedVirtualSink {
  name: string;
  /** PulseAudio module index for sinks we loaded; null when not module-owned. */
  moduleIndex: number | null;
  createdByUs: boolean;
  monitorSource?: string;
  description?: string;
}

export interface VirtualSinkResult {
  ok: boolean;
  supported: boolean;
  dryRun: boolean;
  sink: ManagedVirtualSink | null;
  specs: CommandSpec[];
  error?: string;
  detail?: string;
}

export interface AudioProbeReport {
  platform: PlatformKind;
  kind: NativeAudioKind;
  ok: boolean;
  dryRun: boolean;
  sinks: string[];
  sources: string[];
  virtualSinkPresent: boolean;
  /** macOS BlackHole presence; null when not applicable / not probed. */
  blackholePresent: boolean | null;
  /** Windows sound-device names from the probe (wasapi kind only). */
  devices: string[];
  detail: string;
  specs: CommandSpec[];
}

export interface AudioTeardownResult {
  ok: boolean;
  specs: CommandSpec[];
  unloaded: string[];
  detail?: string;
}

export interface NativeAudioBridgeOptions extends RunnerCoreOptions {
  platform?: PlatformKind;
  kind?: NativeAudioKind | string;
  /** Default virtual sink name (Linux). Default "yoyoremote-virtual". */
  sinkName?: string;
  pactlPath?: string;
  ffmpegPath?: string;
  powershellPath?: string;
  /** Bundled WASAPI/CoreAudio helper (Windows virtual cable, macOS taps). */
  helperPath?: string;
}

/** Parse `pactl list short sinks|sources` TSV output into row cells. */
export function parsePactlShortList(stdout: string): string[][] {
  const rows: string[][] = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rows.push(trimmed.split(/\s+/));
  }
  return rows;
}

/** Parse the module index printed by `pactl load-module` (first integer). */
export function parsePactlModuleIndex(stdout: string): number | null {
  const m = /(\d+)/.exec(String(stdout));
  return m ? Number(m[1]) : null;
}

export function detectBlackHole(stdout: string): boolean {
  return /blackhole/i.test(String(stdout));
}

/** Windows sound-device probe spec (Win32_SoundDevice names, one per line). */
export function buildWasapiProbeSpec(powershellPath = "powershell.exe"): CommandSpec {
  return {
    cmd: powershellPath,
    args: ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_SoundDevice | Select-Object -ExpandProperty Name"],
    description: "Probe Windows sound devices (WASAPI endpoint presence)",
  };
}

export interface AudioStreamSpecOptions {
  sinkName?: string;
  sampleRateHz?: number;
  channels?: number;
  ffmpegPath?: string;
  helperPath?: string;
}

/** System-audio capture pipe spec (monitor source / WASAPI loopback / SCK audio). */
export function buildAudioCaptureSpec(platform: PlatformKind, opts: AudioStreamSpecOptions = {}): CommandSpec {
  const sink = opts.sinkName ?? "yoyoremote-virtual";
  const sr = String(opts.sampleRateHz ?? 48000);
  const ch = String(opts.channels ?? 2);
  const ffmpeg = opts.ffmpegPath ?? "ffmpeg";
  if (platform === "linux") {
    return {
      cmd: ffmpeg,
      args: ["-hide_banner", "-loglevel", "error", "-f", "pulse", "-i", `${sink}.monitor`, "-f", "s16le", "-ac", ch, "-ar", sr, "pipe:1"],
      description: `Capture ${sink}.monitor via ffmpeg pulse input`,
    };
  }
  if (platform === "windows") {
    return {
      cmd: opts.helperPath ?? "yoyoremote-wasapi-helper",
      args: ["--wasapi-loopback", "--sample-rate", sr, "--channels", ch],
      description: "Capture WASAPI loopback via bundled helper (PCM to stdout)",
    };
  }
  return {
    cmd: opts.helperPath ?? "yoyoremote-sck-helper",
    args: ["--screencapturekit-audio", "--sample-rate", sr, "--channels", ch],
    description: "Capture macOS system audio via ScreenCaptureKit helper (PCM to stdout)",
  };
}

/** Render (playback) pipe spec: remote PCM into the virtual sink / device. */
export function buildAudioRenderSpec(platform: PlatformKind, opts: AudioStreamSpecOptions = {}): CommandSpec {
  const sink = opts.sinkName ?? "yoyoremote-virtual";
  const sr = String(opts.sampleRateHz ?? 48000);
  const ch = String(opts.channels ?? 2);
  const ffmpeg = opts.ffmpegPath ?? "ffmpeg";
  if (platform === "linux") {
    return {
      cmd: ffmpeg,
      args: ["-hide_banner", "-loglevel", "error", "-f", "s16le", "-ac", ch, "-ar", sr, "-i", "pipe:0", "-f", "pulse", sink],
      description: `Render PCM into PulseAudio sink ${sink} via ffmpeg`,
    };
  }
  if (platform === "windows") {
    return {
      cmd: opts.helperPath ?? "yoyoremote-wasapi-helper",
      args: ["--wasapi-render", "--sample-rate", sr, "--channels", ch],
      description: "Render PCM via WASAPI helper (PCM from stdin)",
    };
  }
  return {
    cmd: opts.helperPath ?? "yoyoremote-input-helper",
    args: ["--coreaudio-render", "--sample-rate", sr, "--channels", ch],
    description: "Render PCM via CoreAudio helper (PCM from stdin)",
  };
}

/**
 * Virtual-audio bridge.
 *
 * Linux: creates a real PulseAudio/PipeWire null sink
 * (`pactl load-module module-null-sink sink_name=...`) whose `.monitor`
 * source is the system-audio capture tap, and unloads exactly the module
 * indexes it loaded on teardown. Windows: WASAPI loopback capture is
 * probed honestly; creating a virtual endpoint needs the bundled WASAPI
 * helper (v9.1) or a signed v9.2 endpoint driver — reported, never faked.
 * macOS: detects an installed BlackHole device and adopts it (never
 * uninstalled by YoYoRemote).
 */
export class NativeAudioBridge {
  readonly platform: PlatformKind;
  readonly kind: NativeAudioKind;
  readonly history: CommandSpec[];
  readonly dryRun: boolean;
  readonly sinkName: string;

  private readonly core: RunnerCore;
  private readonly sinkNameExplicit: boolean;
  private readonly pactlPath: string;
  private readonly ffmpegPath: string;
  private readonly powershellPath: string;
  private readonly helperPath: string | null;
  private readonly tracked = new Map<string, ManagedVirtualSink>();
  private virtualAvailable = false;
  private probedOk = false;
  private blackholePresentState: boolean | null = null;
  private nextSyntheticModuleIndex = 9000;

  constructor(opts: NativeAudioBridgeOptions = {}) {
    this.platform = opts.platform ?? detectPlatform();
    const wanted = typeof opts.kind === "string" ? opts.kind.toLowerCase() : "";
    this.kind =
      wanted === "pulseaudio" || wanted === "pulse" || wanted === "pipewire"
        ? "pulseaudio"
        : wanted === "wasapi"
          ? "wasapi"
          : wanted === "coreaudio" || wanted === "blackhole"
            ? "coreaudio"
            : wanted === "synthetic"
              ? "synthetic"
              : selectNativeAudioKind(this.platform);
    this.core = new RunnerCore(opts);
    this.dryRun = this.core.dryRun;
    this.history = this.core.history;
    this.sinkNameExplicit = opts.sinkName !== undefined;
    this.sinkName = opts.sinkName ?? "yoyoremote-virtual";
    this.pactlPath = opts.pactlPath ?? "pactl";
    this.ffmpegPath = opts.ffmpegPath ?? "ffmpeg";
    this.powershellPath = opts.powershellPath ?? "powershell.exe";
    this.helperPath = opts.helperPath ?? null;
  }

  get backendName(): string {
    return this.kind;
  }

  /** True once a virtual sink/device is known present (probed or created). */
  get available(): boolean {
    return this.virtualAvailable;
  }

  private exec(spec: CommandSpec): CommandRunResult {
    return this.core.run(spec);
  }

  /** Sinks this bridge currently tracks (created or adopted). */
  sinks(): ManagedVirtualSink[] {
    return [...this.tracked.values()].map((s) => ({ ...s }));
  }

  isVirtualSinkPresent(name?: string): boolean {
    return this.tracked.has(name ?? this.sinkName);
  }

  probe(): AudioProbeReport {
    const start = this.history.length;
    const specsDone = () => this.history.slice(start);
    if (this.kind === "synthetic") {
      return {
        platform: this.platform, kind: this.kind, ok: true, dryRun: this.dryRun,
        sinks: [], sources: [], virtualSinkPresent: false, blackholePresent: null,
        devices: [], detail: "synthetic audio (no OS probe)", specs: [],
      };
    }
    if (this.platform === "windows") {
      if (this.helperPath !== null) {
        const r = this.exec({ cmd: this.helperPath, args: ["--audio-probe"], description: "WASAPI helper audio probe" });
        this.probedOk = r.ok;
        if (r.ok) this.virtualAvailable = true;
        return {
          platform: this.platform, kind: this.kind, ok: r.ok, dryRun: this.dryRun,
          sinks: [...this.tracked.keys()], sources: [], virtualSinkPresent: this.virtualAvailable,
          blackholePresent: null, devices: [], detail: r.ok ? "WASAPI helper probe ok" : "WASAPI helper probe failed",
          specs: specsDone(),
        };
      }
      const r = this.exec(buildWasapiProbeSpec(this.powershellPath));
      const devices = r.ok
        ? String(r.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        : [];
      this.probedOk = r.ok;
      return {
        platform: this.platform, kind: this.kind, ok: r.ok, dryRun: this.dryRun,
        sinks: [...this.tracked.keys()], sources: [], virtualSinkPresent: this.tracked.size > 0,
        blackholePresent: null, devices,
        detail: r.ok
          ? `probed ${devices.length} sound device(s); virtual cable requires the bundled WASAPI helper`
          : "Windows sound-device probe failed",
        specs: specsDone(),
      };
    }
    if (this.platform === "macos") {
      const r = this.exec({ cmd: "system_profiler", args: ["SPAudioDataType"], description: "Probe macOS audio devices (BlackHole detection)" });
      if (!this.dryRun && r.ok) {
        this.blackholePresentState = detectBlackHole(r.stdout ?? "");
        if (this.blackholePresentState) this.virtualAvailable = true;
      }
      this.probedOk = r.ok;
      const present = this.blackholePresentState === true;
      return {
        platform: this.platform, kind: this.kind, ok: r.ok, dryRun: this.dryRun,
        sinks: present ? ["BlackHole 2ch"] : [...this.tracked.keys()], sources: [],
        virtualSinkPresent: present || this.tracked.size > 0,
        blackholePresent: this.blackholePresentState, devices: [],
        detail: this.dryRun
          ? "dry-run probe (specs recorded only)"
          : present
            ? "BlackHole audio device detected"
            : "no BlackHole device in system_profiler output",
        specs: specsDone(),
      };
    }
    // Linux PulseAudio/PipeWire
    const info = this.exec({ cmd: this.pactlPath, args: ["info"], description: "pactl info (PulseAudio/PipeWire server probe)" });
    const sinkRows = this.exec({ cmd: this.pactlPath, args: ["list", "short", "sinks"], description: "pactl list short sinks" });
    const srcRows = this.exec({ cmd: this.pactlPath, args: ["list", "short", "sources"], description: "pactl list short sources" });
    this.probedOk = info.ok;
    if (this.dryRun) {
      const sinks = [...this.tracked.keys()];
      return {
        platform: this.platform, kind: this.kind, ok: true, dryRun: true,
        sinks, sources: sinks.map((s) => `${s}.monitor`), virtualSinkPresent: sinks.length > 0,
        blackholePresent: null, devices: [], detail: "dry-run probe (specs recorded only)", specs: specsDone(),
      };
    }
    const sinks = parsePactlShortList(sinkRows.stdout ?? "").map((row) => row[1]).filter(Boolean);
    const sources = parsePactlShortList(srcRows.stdout ?? "").map((row) => row[1]).filter(Boolean);
    const present = sinks.includes(this.sinkName);
    if (present) this.virtualAvailable = true;
    return {
      platform: this.platform, kind: this.kind, ok: info.ok, dryRun: false,
      sinks, sources, virtualSinkPresent: present, blackholePresent: null, devices: [],
      detail: info.ok ? `PulseAudio server reachable; ${sinks.length} sink(s)` : "pactl info failed (no PulseAudio/PipeWire server?)",
      specs: specsDone(),
    };
  }

  /**
   * Ensure a virtual audio sink exists. Idempotent per bridge instance:
   * repeat calls for the same name return the tracked sink and issue no
   * new commands. Only sinks loaded by this bridge are unloaded later.
   */
  ensureVirtualSink(opts: { name?: string; sinkName?: string; description?: string } = {}): VirtualSinkResult {
    const name =
      opts.name ?? opts.sinkName ?? (this.platform === "macos" && !this.sinkNameExplicit ? "BlackHole 2ch" : this.sinkName);
    const description = opts.description ?? "YoYoRemote Virtual";
    const fail = (error: string, detail: string, supported = true, specs: CommandSpec[] = []): VirtualSinkResult => ({
      ok: false, supported, dryRun: this.dryRun, sink: null, specs, error, detail,
    });
    if (!/^[A-Za-z0-9._ -]+$/.test(name) || name.length === 0 || name.length > 64) {
      return fail(`invalid-sink-name: ${name}`, "sink names must be 1..64 chars of [A-Za-z0-9._ -]");
    }
    const existing = this.tracked.get(name);
    if (existing) {
      return { ok: true, supported: true, dryRun: this.dryRun, sink: { ...existing }, specs: [], detail: "already present (idempotent)" };
    }
    if (this.kind === "synthetic") {
      return fail("synthetic-audio", "synthetic audio bridge has no OS virtual sink", false);
    }
    const start = this.history.length;
    const done = () => this.history.slice(start);

    if (this.platform === "linux") {
      const spec: CommandSpec = {
        cmd: this.pactlPath,
        args: ["load-module", "module-null-sink", `sink_name=${name}`, `sink_properties=device.description=${description}`],
        description: `Load PulseAudio null sink ${name}`,
      };
      const r = this.exec(spec);
      if (!r.ok) return fail("load-module-failed", r.stderr ?? r.stdout ?? "pactl load-module failed", true, done());
      let moduleIndex: number | null;
      if (this.dryRun) {
        moduleIndex = this.nextSyntheticModuleIndex++;
      } else {
        moduleIndex = parsePactlModuleIndex(r.stdout ?? "");
        if (moduleIndex === null) {
          return fail("could-not-parse-module-index", `pactl load-module output had no module index: ${String(r.stdout ?? "").trim()}`, true, done());
        }
      }
      const sink: ManagedVirtualSink = { name, moduleIndex, createdByUs: true, monitorSource: `${name}.monitor`, description };
      this.tracked.set(name, sink);
      this.virtualAvailable = true;
      return { ok: true, supported: true, dryRun: this.dryRun, sink: { ...sink }, specs: done() };
    }

    if (this.platform === "windows") {
      if (this.helperPath === null) {
        return fail(
          "virtual-cable-helper-not-installed",
          "Windows virtual audio endpoint requires the bundled WASAPI helper (v9.1) or a signed v9.2 endpoint driver; WASAPI loopback capture is available via probe()/buildAudioCaptureSpec",
          false,
        );
      }
      const r = this.exec({ cmd: this.helperPath, args: ["--ensure-virtual-cable", name], description: `WASAPI helper ensure virtual cable ${name}` });
      if (!r.ok) return fail("ensure-virtual-cable-failed", r.stderr ?? "helper failed", true, done());
      const sink: ManagedVirtualSink = { name, moduleIndex: null, createdByUs: true, description };
      this.tracked.set(name, sink);
      this.virtualAvailable = true;
      return { ok: true, supported: true, dryRun: this.dryRun, sink: { ...sink }, specs: done() };
    }

    // macOS
    if (this.helperPath !== null) {
      const r = this.exec({ cmd: this.helperPath, args: ["--ensure-virtual-device", name], description: `CoreAudio helper ensure virtual device ${name}` });
      if (!r.ok) return fail("ensure-virtual-device-failed", r.stderr ?? "helper failed", true, done());
      const sink: ManagedVirtualSink = { name, moduleIndex: null, createdByUs: true, description };
      this.tracked.set(name, sink);
      this.virtualAvailable = true;
      return { ok: true, supported: true, dryRun: this.dryRun, sink: { ...sink }, specs: done() };
    }
    if (this.blackholePresentState === null && !this.dryRun) this.probe();
    if (this.blackholePresentState === true) {
      const sink: ManagedVirtualSink = { name, moduleIndex: null, createdByUs: false, description };
      this.tracked.set(name, sink);
      this.virtualAvailable = true;
      return {
        ok: true, supported: true, dryRun: this.dryRun, sink: { ...sink }, specs: done(),
        detail: "existing BlackHole device adopted (not created by YoYoRemote; never uninstalled)",
      };
    }
    return fail(
      this.blackholePresentState === false ? "blackhole-not-installed" : "blackhole-not-probed",
      "Install BlackHole 2ch (user action) and re-probe, or supply a bundled CoreAudio helper; YoYoRemote does not install kernel audio drivers itself",
      true,
      done(),
    );
  }

  /**
   * Unload exactly the virtual sinks/modules this bridge created and clear
   * tracking. Idempotent. Adopted system devices (BlackHole) are released
   * from tracking only — never uninstalled.
   */
  teardown(): AudioTeardownResult {
    const start = this.history.length;
    const unloaded: string[] = [];
    let ok = true;
    const entries = [...this.tracked.values()].reverse();
    for (const sink of entries) {
      if (!sink.createdByUs) continue;
      if (this.platform === "linux") {
        if (sink.moduleIndex === null) continue;
        const r = this.exec({ cmd: this.pactlPath, args: ["unload-module", String(sink.moduleIndex)], description: `pactl unload-module ${sink.moduleIndex} (${sink.name})` });
        if (r.ok) unloaded.push(sink.name);
        else ok = false;
      } else if (this.platform === "windows" && this.helperPath !== null) {
        const r = this.exec({ cmd: this.helperPath, args: ["--remove-virtual-cable", sink.name], description: `WASAPI helper remove virtual cable ${sink.name}` });
        if (r.ok) unloaded.push(sink.name);
        else ok = false;
      }
    }
    this.tracked.clear();
    this.virtualAvailable = false;
    const specs = this.history.slice(start);
    const detail =
      this.platform === "macos"
        ? "BlackHole is a system-installed device; YoYoRemote does not unload or remove it"
        : unloaded.length > 0
          ? `unloaded ${unloaded.length} virtual sink(s)`
          : "nothing created by this bridge to unload";
    return { ok, specs, unloaded, detail };
  }

  shutdown(): AudioTeardownResult {
    return this.teardown();
  }

  close(): AudioTeardownResult {
    return this.teardown();
  }

  /** List current sinks/sources (Linux parses pactl; other OSes report tracked/probed devices). */
  listAudioDevices(): { ok: boolean; sinks: string[]; sources: string[]; specs: CommandSpec[] } {
    const start = this.history.length;
    if (this.platform === "linux" && this.kind === "pulseaudio") {
      if (this.dryRun) {
        const sinks = [...this.tracked.keys()];
        return { ok: true, sinks, sources: sinks.map((s) => `${s}.monitor`), specs: [] };
      }
      const sinkRows = this.exec({ cmd: this.pactlPath, args: ["list", "short", "sinks"], description: "pactl list short sinks" });
      const srcRows = this.exec({ cmd: this.pactlPath, args: ["list", "short", "sources"], description: "pactl list short sources" });
      return {
        ok: sinkRows.ok && srcRows.ok,
        sinks: parsePactlShortList(sinkRows.stdout ?? "").map((r) => r[1]).filter(Boolean),
        sources: parsePactlShortList(srcRows.stdout ?? "").map((r) => r[1]).filter(Boolean),
        specs: this.history.slice(start),
      };
    }
    const report = this.probe();
    return { ok: report.ok, sinks: report.sinks, sources: report.sources, specs: report.specs };
  }

  /** Mute/unmute a sink (Linux) or the default device (Windows/macOS via platform-os specs). */
  setSinkMuted(name: string, mute: boolean): { ok: boolean; spec: CommandSpec } {
    const spec: CommandSpec =
      this.platform === "linux"
        ? { cmd: this.pactlPath, args: ["set-sink-mute", name, mute ? "1" : "0"], description: `${mute ? "Mute" : "Unmute"} sink ${name} (pactl)` }
        : buildHostMuteSpec(this.platform, mute);
    const r = this.exec(spec);
    return { ok: r.ok, spec };
  }

  captureSpec(opts: AudioStreamSpecOptions = {}): CommandSpec {
    return buildAudioCaptureSpec(this.platform, {
      sinkName: this.sinkName,
      ffmpegPath: this.ffmpegPath,
      helperPath: this.helperPath ?? undefined,
      ...opts,
    });
  }

  renderSpec(opts: AudioStreamSpecOptions = {}): CommandSpec {
    return buildAudioRenderSpec(this.platform, {
      sinkName: this.sinkName,
      ffmpegPath: this.ffmpegPath,
      helperPath: this.helperPath ?? undefined,
      ...opts,
    });
  }

  statusEntry(): HostDriverEntry {
    const name =
      this.platform === "linux" ? "pulseaudio-null-sink" : this.platform === "windows" ? "wasapi-virtual-cable" : "blackhole";
    const detail = this.virtualAvailable
      ? "virtual sink present"
      : this.probedOk
        ? "backend probed; no virtual sink (call ensureVirtualSink())"
        : this.dryRun
          ? "dry-run (virtual sink not created)"
          : "not probed";
    return { name, kind: "audio", available: this.virtualAvailable, detail };
  }
}

export function createNativeAudioBridge(opts: NativeAudioBridgeOptions = {}): NativeAudioBridge {
  return new NativeAudioBridge(opts);
}

// ---------------------------------------------------------------------------
// NativeDisplayBridge
// ---------------------------------------------------------------------------

export type DisplaySessionKind = "x11" | "wayland" | "console" | "headless" | "unknown";

export interface XrandrModeInfo {
  name: string;
  width: number;
  height: number;
  refreshHz: number;
  current: boolean;
  preferred: boolean;
}

export interface XrandrOutputInfo {
  name: string;
  connected: boolean;
  primary: boolean;
  modes: XrandrModeInfo[];
}

export interface XrandrQueryParse {
  outputs: XrandrOutputInfo[];
}

/** Parse `xrandr --query` output into outputs/modes (current `*`, preferred `+`). */
export function parseXrandrQuery(stdout: string): XrandrQueryParse {
  const outputs: XrandrOutputInfo[] = [];
  let current: XrandrOutputInfo | null = null;
  for (const rawLine of String(stdout).split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    if (!/^\s/.test(rawLine)) {
      const header = /^(\S+)\s+(connected|disconnected)(\s+primary)?\b/.exec(rawLine);
      if (header) {
        current = {
          name: header[1],
          connected: header[2] === "connected",
          primary: Boolean(header[3]),
          modes: [],
        };
        outputs.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const modeMatch = /^\s+(\S+)\s+(.+)$/.exec(rawLine);
    if (!modeMatch) continue;
    const dimMatch = /^(\d+)x(\d+)/.exec(modeMatch[1]);
    if (!dimMatch) continue;
    const tokens = modeMatch[2].trim().split(/\s+/);
    const first = tokens[0] ?? "";
    const refreshHz = Number.parseFloat(first.replace(/[*+]/g, ""));
    current.modes.push({
      name: modeMatch[1],
      width: Number(dimMatch[1]),
      height: Number(dimMatch[2]),
      refreshHz: Number.isFinite(refreshHz) ? refreshHz : 0,
      current: first.includes("*") || tokens.some((t) => t.includes("*")),
      preferred: first.includes("+") || tokens.some((t) => t.includes("+")),
    });
  }
  return { outputs };
}

type ProfileShape = { width: number; height: number; refreshHz?: number; fps?: number };

function profileRefresh(profile: ProfileShape): number {
  return profile.refreshHz ?? profile.fps ?? 60;
}

/**
 * Linux X11 mode-materialization commands from a CVT-RB modeline:
 * `xrandr --newmode ... --addmode <output> ... --output <output> --mode ... --rate ...`.
 */
export function buildXrandrModeCommands(
  profile: ProfileShape,
  outputName = "VIRTUAL1",
  xrandrPath = "xrandr",
): CommandSpec[] {
  const m = calculateCvtRbModeline(profile.width, profile.height, profileRefresh(profile));
  return [
    {
      cmd: xrandrPath,
      args: ["--newmode", m.name, m.pixelClockMHz.toFixed(2), String(m.hActive), String(m.hSyncStart), String(m.hSyncEnd), String(m.hTotal), String(m.vActive), String(m.vSyncStart), String(m.vSyncEnd), String(m.vTotal), `${m.hsyncPolarity}hsync`, `${m.vsyncPolarity}vsync`],
      description: `xrandr --newmode ${m.name} (CVT-RB ${m.pixelClockMHz.toFixed(2)}MHz)`,
    },
    {
      cmd: xrandrPath,
      args: ["--addmode", outputName, m.name],
      description: `xrandr --addmode ${outputName} ${m.name}`,
    },
    {
      cmd: xrandrPath,
      args: ["--output", outputName, "--mode", m.name, "--rate", String(profileRefresh(profile))],
      description: `xrandr --output ${outputName} --mode ${m.name} --rate ${profileRefresh(profile)}`,
    },
  ];
}

/** Windows physical mode-change spec (ChangeDisplaySettingsEx + DEVMODE via PowerShell). */
export function buildWindowsDisplayModeSpec(profile: ProfileShape, powershellPath = "powershell.exe"): CommandSpec {
  // Validates ranges via the CVT-RB calculator (throws RangeError when invalid).
  calculateCvtRbModeline(profile.width, profile.height, profileRefresh(profile));
  const fields = 0x80000 | 0x100000 | 0x400000; // DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY
  const defs =
    "using System;using System.Runtime.InteropServices;" +
    "[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Ansi)]public struct DEVMODE{" +
    "[MarshalAs(UnmanagedType.ByValArray,SizeConst=32)]public byte[] dmDeviceName;public short dmSpecVersion;public short dmDriverVersion;public short dmSize;public short dmDriverExtra;public int dmFields;" +
    "public int dmPositionX;public int dmPositionY;public int dmDisplayOrientation;public int dmDisplayFixedOutput;public short dmColor;public short dmDuplex;public short dmYResolution;public short dmTTOption;public short dmCollate;" +
    "[MarshalAs(UnmanagedType.ByValArray,SizeConst=32)]public byte[] dmFormName;public short dmLogPixels;public int dmBitsPerPel;public int dmPelsWidth;public int dmPelsHeight;" +
    "public int dmDisplayFlags;public int dmDisplayFrequency;public int dmICMMethod;public int dmICMIntent;public int dmMediaType;public int dmDitherType;public int dmReserved1;public int dmReserved2;public int dmPanningWidth;public int dmPanningHeight;}" +
    "public class Disp{[DllImport(\"user32.dll\",CharSet=CharSet.Ansi)]public static extern int ChangeDisplaySettingsEx(string lpszDeviceName,ref DEVMODE lpDevMode,IntPtr hwnd,int dwFlags,IntPtr lParam);}";
  const script =
    `Add-Type -TypeDefinition "${defs}";` +
    `$dm=New-Object DEVMODE;$dm.dmDeviceName=New-Object byte[] 32;$dm.dmFormName=New-Object byte[] 32;` +
    `$dm.dmSize=[Runtime.InteropServices.Marshal]::SizeOf($dm);$dm.dmFields=${fields};` +
    `$dm.dmPelsWidth=${Math.round(profile.width)};$dm.dmPelsHeight=${Math.round(profile.height)};$dm.dmDisplayFrequency=${Math.round(profileRefresh(profile))};` +
    `$dm.dmBitsPerPel=32;[Disp]::ChangeDisplaySettingsEx($null,[ref]$dm,[IntPtr]::Zero,9,[IntPtr]::Zero)|Out-Null`;
  return {
    cmd: powershellPath,
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    description: `ChangeDisplaySettingsEx ${profile.width}x${profile.height}@${profileRefresh(profile)} (physical display)`,
  };
}

/** macOS mode-change spec via the bundled CG display helper. */
export function buildMacosDisplayModeSpec(profile: ProfileShape, helperPath = "yoyoremote-display-helper"): CommandSpec {
  calculateCvtRbModeline(profile.width, profile.height, profileRefresh(profile));
  const mode = `${Math.round(profile.width)}x${Math.round(profile.height)}@${Math.round(profileRefresh(profile))}`;
  return {
    cmd: helperPath,
    args: ["--set-mode", mode],
    description: `CGDisplayConfig set mode ${mode} via bundled helper`,
  };
}

export interface ApplyDisplayResult {
  ok: boolean;
  platform: PlatformKind;
  dryRun: boolean;
  profile: DisplayProfile | null;
  previousProfileId: string | null;
  modeline: CvtRbModeline | null;
  /** Every spec attempted (target commands, plus revert commands on failure). */
  commands: CommandSpec[];
  reverted: boolean;
  error?: string;
  detail?: string;
}

export interface DisplayProbeReport {
  platform: PlatformKind;
  ok: boolean;
  dryRun: boolean;
  outputs: XrandrOutputInfo[];
  virtualOutputPresent: boolean;
  currentMode: string | null;
  detail: string;
  specs: CommandSpec[];
}

export interface RemoveModeResult {
  ok: boolean;
  specs: CommandSpec[];
  removedMode: string | null;
  error?: string;
  detail?: string;
}

export interface NativeDisplayBridgeOptions extends RunnerCoreOptions {
  platform?: PlatformKind;
  /** xrandr output to materialize modes on. Default "VIRTUAL1". */
  outputName?: string;
  sessionKind?: DisplaySessionKind;
  /** Existing EdidDisplayProfileManager to resolve profiles/modelines through. */
  manager?: EdidDisplayProfileManager;
  helperPath?: string;
  xrandrPath?: string;
  powershellPath?: string;
}

/**
 * Virtual/physical display bridge.
 *
 * Linux X11: materializes a profile as a new xrandr mode on a virtual
 * output using the v8 CVT-RB modeline, adding the mode then switching the
 * output to it. Any backend failure triggers a best-effort revert to the
 * previously applied profile and leaves bridge state untouched. Windows
 * applies physical mode changes via `ChangeDisplaySettingsEx` (virtual
 * IddDriver displays are a v9.1+ signed-driver program — reported, not
 * faked). macOS mode changes go through the bundled CG helper only.
 */
export class NativeDisplayBridge {
  readonly platform: PlatformKind;
  readonly history: CommandSpec[];
  readonly dryRun: boolean;
  readonly outputName: string;
  readonly sessionKind: DisplaySessionKind;

  private readonly core: RunnerCore;
  private readonly manager: EdidDisplayProfileManager;
  private readonly helperPath: string | null;
  private readonly xrandrPath: string;
  private readonly powershellPath: string;
  private current_: DisplayProfile;
  private previous_: DisplayProfile | null = null;
  private appliedMode: string | null = null;
  private appliedOutput: string;

  constructor(opts: NativeDisplayBridgeOptions = {}) {
    this.platform = opts.platform ?? detectPlatform();
    this.core = new RunnerCore(opts);
    this.dryRun = this.core.dryRun;
    this.history = this.core.history;
    this.outputName = opts.outputName ?? "VIRTUAL1";
    this.appliedOutput = this.outputName;
    this.sessionKind =
      opts.sessionKind ?? (this.platform === "linux" ? (process.env.WAYLAND_DISPLAY && !process.env.DISPLAY ? "wayland" : "x11") : "unknown");
    this.manager = opts.manager ?? new EdidDisplayProfileManager({ backend: "synthetic" });
    this.current_ = this.manager.getCurrentProfile();
    this.previous_ = this.manager.getPreviousProfile();
    this.helperPath = opts.helperPath ?? null;
    this.xrandrPath = opts.xrandrPath ?? "xrandr";
    this.powershellPath = opts.powershellPath ?? "powershell.exe";
  }

  get backendName(): string {
    return this.platform === "linux" ? "xrandr" : this.platform === "windows" ? "change-display-settings" : "cgdisplayconfig";
  }

  get available(): boolean {
    return this.statusEntry().available;
  }

  currentProfile(): DisplayProfile {
    return { ...this.current_ };
  }

  previousProfile(): DisplayProfile | null {
    return this.previous_ ? { ...this.previous_ } : null;
  }

  appliedModeInfo(): { output: string; modeName: string } | null {
    return this.appliedMode ? { output: this.appliedOutput, modeName: this.appliedMode } : null;
  }

  /** xrandr command sequence that would materialize a profile on an output. */
  buildXrandrCommands(profile: DisplayProfile | DisplayProfileSpec, outputName?: string): CommandSpec[] {
    return buildXrandrModeCommands(profile as ProfileShape, outputName ?? this.outputName, this.xrandrPath);
  }

  buildModeCommands(profile: DisplayProfile, outputName?: string): CommandSpec[] {
    if (this.platform === "linux") return this.buildXrandrCommands(profile, outputName);
    if (this.platform === "windows") return [buildWindowsDisplayModeSpec(profile, this.powershellPath)];
    return this.helperPath !== null ? [buildMacosDisplayModeSpec(profile, this.helperPath)] : [];
  }

  private resolveProfile(idOrSpec: string | DisplayProfileSpec | DisplayProfile): DisplayProfile {
    if (typeof idOrSpec === "string") {
      const p = this.manager.getProfile(idOrSpec);
      if (!p) throw new RangeError(`unknown display profile: ${idOrSpec}`);
      return p;
    }
    return createDisplayProfile(idOrSpec);
  }

  applyProfile(idOrSpec: string | DisplayProfileSpec | DisplayProfile, opts: { outputName?: string } = {}): ApplyDisplayResult {
    let profile: DisplayProfile;
    try {
      profile = this.resolveProfile(idOrSpec);
    } catch (err) {
      return {
        ok: false, platform: this.platform, dryRun: this.dryRun, profile: null,
        previousProfileId: this.previous_?.id ?? null, modeline: null, commands: [], reverted: false,
        error: err instanceof Error ? err.message : String(err), detail: "profile resolution failed; nothing applied",
      };
    }
    return this.applyResolved(profile, opts.outputName ?? this.outputName);
  }

  /** Re-apply the previously active profile (revert of a revert re-applies). */
  revert(): ApplyDisplayResult {
    if (!this.previous_) {
      return {
        ok: false, platform: this.platform, dryRun: this.dryRun, profile: { ...this.current_ },
        previousProfileId: null, modeline: null, commands: [], reverted: false, error: "no-previous-profile",
      };
    }
    return this.applyResolved({ ...this.previous_ }, this.appliedOutput);
  }

  private applyResolved(profile: DisplayProfile, outputName: string): ApplyDisplayResult {
    const from = this.current_;
    const modeline = calculateCvtRbModeline(profile.width, profile.height, profile.refreshHz);
    const base = {
      platform: this.platform, dryRun: this.dryRun, profile: { ...profile },
      previousProfileId: this.previous_?.id ?? null, modeline,
    };
    if (this.platform === "linux" && this.sessionKind === "wayland") {
      return {
        ...base, ok: false, commands: [], reverted: false, error: "wayland-mode-set-unsupported",
        detail: "Wayland mode-set is compositor-specific; v9 is report-only there (wlr-randr). Use an X11 session for xrandr modes.",
      };
    }
    if (this.platform === "macos" && this.helperPath === null) {
      return {
        ...base, ok: false, commands: [], reverted: false, error: "display-helper-not-installed",
        detail: "macOS mode changes and virtual displays require the bundled CG display helper (CGVirtualDisplay is a v9.1+ program); no mode was changed.",
      };
    }
    const commands = this.buildModeCommands(profile, outputName);
    const run = this.core.runAll(commands);
    if (!run.ok) {
      const failed = commands[run.failedAt];
      // Safe revert: best-effort re-apply of the previously active profile.
      const revertCommands = this.buildModeCommands(from, this.appliedOutput);
      const revertRun = this.core.runAll(revertCommands, false);
      return {
        ...base, ok: false, commands: [...run.attempted, ...revertRun.attempted],
        previousProfileId: this.previous_?.id ?? null, reverted: revertCommands.length > 0,
        error: `backend command failed: ${failed?.cmd ?? "?"} ${(failed?.args ?? []).join(" ")}`.trim(),
        detail: "previous mode re-applied on a best-effort basis; active profile unchanged",
      };
    }
    this.previous_ = { ...from };
    this.current_ = { ...profile };
    if (this.platform === "linux") {
      this.appliedMode = modeline.name;
      this.appliedOutput = outputName;
    }
    return {
      ...base, ok: true, commands: run.attempted, previousProfileId: from.id, reverted: false,
      detail: this.platform === "windows"
        ? "physical display mode changed; virtual IddDriver displays are v9.1+"
        : `mode ${modeline.name} active on ${outputName}`,
    };
  }

  /** Remove a previously added xrandr mode (`--delmode` + `--rmmode`). Linux only. */
  removeMode(modeName?: string): RemoveModeResult {
    if (this.platform !== "linux") {
      return { ok: false, specs: [], removedMode: null, error: "remove-mode-unsupported", detail: "only Linux xrandr modes are added/removed by this bridge" };
    }
    const mode = modeName ?? this.appliedMode;
    if (!mode) return { ok: true, specs: [], removedMode: null, detail: "nothing-to-remove (no mode applied by this bridge)" };
    const specs: CommandSpec[] = [
      { cmd: this.xrandrPath, args: ["--delmode", this.appliedOutput, mode], description: `xrandr --delmode ${this.appliedOutput} ${mode}` },
      { cmd: this.xrandrPath, args: ["--rmmode", mode], description: `xrandr --rmmode ${mode}` },
    ];
    const run = this.core.runAll(specs, false);
    const ok = run.ok;
    if (ok && mode === this.appliedMode) this.appliedMode = null;
    return { ok, specs: run.attempted, removedMode: mode, ...(ok ? {} : { error: "xrandr remove-mode command failed" }) };
  }

  probe(): DisplayProbeReport {
    const start = this.history.length;
    const done = () => this.history.slice(start);
    if (this.platform === "linux") {
      const r = this.core.run({ cmd: this.xrandrPath, args: ["--query"], description: "xrandr --query (display probe)" });
      if (this.dryRun) {
        return {
          platform: this.platform, ok: true, dryRun: true, outputs: [],
          virtualOutputPresent: this.appliedMode !== null, currentMode: this.appliedMode,
          detail: "dry-run probe (specs recorded only)", specs: done(),
        };
      }
      const parsed = parseXrandrQuery(r.stdout ?? "");
      const virtual = parsed.outputs.some((o) => o.name === this.outputName || o.name.startsWith("VIRTUAL"));
      const currentMode =
        parsed.outputs.flatMap((o) => o.modes).find((m) => m.current)?.name ?? null;
      return {
        platform: this.platform, ok: r.ok, dryRun: false, outputs: parsed.outputs,
        virtualOutputPresent: virtual, currentMode,
        detail: r.ok ? `${parsed.outputs.length} output(s) enumerated` : "xrandr --query failed",
        specs: done(),
      };
    }
    if (this.platform === "windows") {
      const spec: CommandSpec = {
        cmd: this.powershellPath,
        args: ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_VideoController | ForEach-Object { \"$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)@$($_.CurrentRefreshRate)\" }"],
        description: "Probe Windows current display mode (Win32_VideoController)",
      };
      const r = this.core.run(spec);
      const modeMatch = this.dryRun ? null : /(\d+)x(\d+)@(\d+)/.exec(r.stdout ?? "");
      return {
        platform: this.platform, ok: r.ok, dryRun: this.dryRun, outputs: [], virtualOutputPresent: false,
        currentMode: modeMatch ? modeMatch[0] : null,
        detail: this.dryRun ? "dry-run probe (specs recorded only)" : r.ok ? "physical display probed; virtual IddDriver display is v9.1+" : "Windows display probe failed",
        specs: done(),
      };
    }
    if (this.helperPath !== null) {
      const r = this.core.run({ cmd: this.helperPath, args: ["--display-probe"], description: "CG display helper probe" });
      return {
        platform: this.platform, ok: r.ok, dryRun: this.dryRun, outputs: [], virtualOutputPresent: false,
        currentMode: null, detail: r.ok ? "display helper probe ok" : "display helper probe failed", specs: done(),
      };
    }
    const r = this.core.run({ cmd: "system_profiler", args: ["SPDisplaysDataType"], description: "Probe macOS displays (system_profiler)" });
    const modeMatch = this.dryRun ? null : /Resolution:\s*(\d+)\s*x\s*(\d+)/.exec(r.stdout ?? "");
    return {
      platform: this.platform, ok: r.ok, dryRun: this.dryRun, outputs: [], virtualOutputPresent: false,
      currentMode: modeMatch ? `${modeMatch[1]}x${modeMatch[2]}` : null,
      detail: this.dryRun ? "dry-run probe (specs recorded only)" : "physical displays only; virtual display (CGVirtualDisplay) is v9.1+",
      specs: done(),
    };
  }

  statusEntry(): HostDriverEntry {
    if (this.platform === "linux") {
      const wayland = this.sessionKind === "wayland";
      return {
        name: "xrandr", kind: "display", available: !wayland,
        detail: wayland ? "Wayland session: mode-set unsupported in v9 (report-only)" : this.dryRun ? "dry-run (mode specs recorded, not applied)" : "X11 xrandr modes available",
      };
    }
    if (this.platform === "windows") {
      return {
        name: "change-display-settings", kind: "display", available: true,
        detail: "physical modes only; virtual IddDriver display is v9.1+",
      };
    }
    return {
      name: "cgvirtualdisplay", kind: "display", available: this.helperPath !== null,
      detail: this.helperPath !== null ? "bundled CG display helper present" : "requires bundled CG display helper (v9.1+)",
    };
  }
}

export function createNativeDisplayBridge(opts: NativeDisplayBridgeOptions = {}): NativeDisplayBridge {
  return new NativeDisplayBridge(opts);
}

// ---------------------------------------------------------------------------
// host.driver.status builder (protocol-valid by construction)
// ---------------------------------------------------------------------------

export interface BuildHostDriverStatusOptions {
  platform?: PlatformKind | string;
  captureBackend?: string;
  inputBackend?: string;
  audioBackend?: string;
  displayBackend?: string;
  /** Explicit driver entries (sanitized before use). Wins over bridge-derived entries. */
  drivers?: HostDriverEntry[];
  input?: NativeInputBridge;
  audio?: NativeAudioBridge;
  display?: NativeDisplayBridge;
}

function defaultBackendFor(platform: string, surface: "capture" | "input" | "audio" | "display"): string {
  if (platform === "windows") {
    return surface === "capture" ? "gdigrab" : surface === "input" ? "sendinput" : surface === "audio" ? "wasapi" : "change-display-settings";
  }
  if (platform === "macos") {
    return surface === "capture" ? "avfoundation" : surface === "input" ? "cgevent" : surface === "audio" ? "coreaudio" : "cgdisplayconfig";
  }
  if (platform === "linux") {
    return surface === "capture" ? "x11grab" : surface === "input" ? "xdotool" : surface === "audio" ? "pulseaudio" : "xrandr";
  }
  return "synthetic";
}

function defaultDriverEntries(platform: string): HostDriverEntry[] {
  if (platform === "linux") {
    return [
      { name: "xdotool", kind: "input", available: true, detail: "unprobed (default v9 backend)" },
      { name: "pulseaudio-null-sink", kind: "audio", available: true, detail: "unprobed (default v9 backend)" },
      { name: "xrandr", kind: "display", available: true, detail: "unprobed (default v9 backend)" },
    ];
  }
  if (platform === "windows") {
    return [
      { name: "sendinput", kind: "input", available: true, detail: "unprobed (default v9 backend)" },
      { name: "wasapi-loopback", kind: "audio", available: true, detail: "unprobed (default v9 backend)" },
      { name: "wasapi-virtual-cable", kind: "audio", available: false, detail: "requires bundled WASAPI helper (v9.1) or a v9.2 endpoint driver" },
      { name: "iddriver-virtual-display", kind: "display", available: false, detail: "virtual IddDriver display is a v9.1+ signed-driver program; physical modes via ChangeDisplaySettingsEx" },
    ];
  }
  if (platform === "macos") {
    return [
      { name: "cgevent", kind: "input", available: true, detail: "unprobed (default v9 backend); requires Accessibility grant of the helper" },
      { name: "blackhole", kind: "audio", available: false, detail: "probe with NativeAudioBridge.probe()" },
      { name: "cgvirtualdisplay", kind: "display", available: false, detail: "requires bundled CG display helper (v9.1+)" },
    ];
  }
  return [];
}

/** Drop entries that would fail the protocol validator; cap at its 256-entry limit. */
function sanitizeDriverEntries(entries: readonly HostDriverEntry[]): HostDriverEntry[] {
  const out: HostDriverEntry[] = [];
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    if (typeof e.name !== "string" || e.name.length === 0) continue;
    if (typeof e.kind !== "string" || e.kind.length === 0) continue;
    if (typeof e.available !== "boolean") continue;
    const clean: HostDriverEntry = { name: e.name, kind: e.kind, available: e.available };
    if (typeof e.version === "string" && e.version.length > 0) clean.version = e.version;
    if (typeof e.detail === "string" && e.detail.length > 0) clean.detail = e.detail;
    out.push(clean);
    if (out.length >= 256) break;
  }
  return out;
}

function nonEmptyString(v: string | undefined, fallback: string): string {
  return typeof v === "string" && v.length > 0 ? v : fallback;
}

/**
 * Build a protocol-valid `host.driver.status` message (passes
 * `isHostDriverStatusMsg` from `@yoyoremote/protocol` v9 types).
 *
 * Backends default per platform (linux x11grab/xdotool/pulseaudio/xrandr,
 * windows gdigrab/sendinput/wasapi/change-display-settings, macos
 * avfoundation/cgevent/coreaudio/cgdisplayconfig) and can be overridden
 * explicitly or derived from live bridges (`opts.input/audio/display`,
 * whose `statusEntry()` contributes the driver entries). Throws only on
 * an empty `deviceId`; malformed driver entries are sanitized out rather
 * than emitted.
 */
export function buildHostDriverStatus(deviceId: string, opts: BuildHostDriverStatusOptions = {}): HostDriverStatusMsg {
  if (typeof deviceId !== "string" || deviceId.trim().length === 0) {
    throw new RangeError("deviceId must be a non-empty string");
  }
  const platform =
    typeof opts.platform === "string" && opts.platform.length > 0 ? opts.platform : detectPlatform();
  const captureBackend = nonEmptyString(opts.captureBackend, defaultBackendFor(platform, "capture"));
  const inputBackend = nonEmptyString(
    opts.inputBackend ?? opts.input?.backendName,
    defaultBackendFor(platform, "input"),
  );
  const audioBackend = nonEmptyString(
    opts.audioBackend ?? opts.audio?.backendName,
    defaultBackendFor(platform, "audio"),
  );
  const displayBackend = nonEmptyString(
    opts.displayBackend ?? opts.display?.backendName,
    defaultBackendFor(platform, "display"),
  );

  let drivers: HostDriverEntry[];
  if (opts.drivers !== undefined) {
    drivers = sanitizeDriverEntries(opts.drivers);
  } else if (opts.input || opts.audio || opts.display) {
    const entries: HostDriverEntry[] = [];
    if (opts.input) entries.push(opts.input.statusEntry());
    if (opts.audio) entries.push(opts.audio.statusEntry());
    if (opts.display) entries.push(opts.display.statusEntry());
    drivers = sanitizeDriverEntries(entries);
  } else {
    drivers = sanitizeDriverEntries(defaultDriverEntries(platform));
  }

  return {
    v: 1,
    type: "host.driver.status",
    deviceId,
    platform,
    captureBackend,
    inputBackend,
    audioBackend,
    displayBackend,
    drivers,
  };
}
