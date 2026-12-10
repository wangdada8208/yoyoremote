/**
 * YoYoRemote v11 — FPS relative-mouse engine, system-hotkey router +
 * anti-stuck key guard, stylus pen bridge, macro combo engine and
 * multi-touch / VKPlan dispatcher.
 *
 * Clean-room synthesis of `.re/evidence/v11/03-input-pen-macro.md` (§6 spec)
 * and `.re/evidence/v11/08-ui-capsule-mobile.md` (§3 VK overlay / macros):
 *  - HID Report 2 relative deltas are signed 16-bit counts clamped to
 *    ±32767 per report (larger deltas split across reports); fractional
 *    sub-pixel motion is carried in a residual accumulator and is NEVER
 *    truncated away, so slow micro-aim survives aggregation + sensitivity.
 *  - System-shortcut passthrough (`sendSystemShortcutsToControlled` +
 *    `localExceptions`), the always-local `Ctrl+Alt+Enter` unlock chord,
 *    and the anti-stuck triad: (1) focus-out release-all, (2) `kbd_heartbeat`
 *    watchdog -> `keyboard_neutral`, (3) disconnect/close release-all.
 *    Boot-report 6-key rollover drops extra usages but never modifiers.
 *  - Pen is v11-ORIGINAL (UU Remote 4.50 has no pen wire protocol):
 *    pressure 0..1 <-> 0..8192, tilt ±90, twist 0..359, tip/barrel/eraser,
 *    hover vs contact, per-pointer stroke state machine with
 *    release-on-leave.
 *  - Timed `kseq` macro steps (`down`/`up`/`delayMs` + the evidence §6.6
 *    action vocabulary), `isMacroReplace`, `pressAndLock`, turbo repeat
 *    with abort/cancel-on-blur, and hard bounds on steps/depth/repeats so
 *    a hostile or buggy macro cannot loop forever.
 *  - Android/mobile VKPlan JSON (shipped snake_case shape and the camelCase
 *    v11 shape) + `MultiTouchEvent` validation with clean active-contact
 *    tracking.
 *
 * Pure logic only: no OS input APIs are called here. Host adapters consume
 * the normalized reports/events this module emits.
 */

// ---------------------------------------------------------------------------
// Shared constants & helpers
// ---------------------------------------------------------------------------

export const S16_MAX = 32767;
export const ABS_COORD_MAX = 32767;
export const PRESSURE_8192_MAX = 8192;
export const DEFAULT_UNLOCK_CHORD = "Ctrl+Alt+Enter";

export const ANTI_STUCK = {
  heartbeatIntervalMs: 250,
  heartbeatTimeoutMs: 1000,
  focusLossPolicy: "release_all" as const,
  backendSwitchPolicy: "neutral_first" as const,
  splitOverflow: "drop_extras" as const,
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function requireFinite(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new TypeError(`${name} must be a finite number, got ${String(v)}`);
  }
  return v;
}

/** Clamp a delta into the signed-16 range of HID Report 2 (±32767). */
export function clampS16(v: number): number {
  requireFinite("delta", v);
  return clamp(Math.trunc(v), -S16_MAX, S16_MAX);
}

/** Split an integer delta into per-report chunks each within ±32767. */
export function splitS16Delta(v: number): number[] {
  requireFinite("delta", v);
  let rest = Math.trunc(v);
  if (rest === 0) return [0];
  const out: number[] = [];
  while (rest !== 0) {
    const chunk = clamp(rest, -S16_MAX, S16_MAX);
    out.push(chunk);
    rest -= chunk;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Wire kinds & HID report unions (evidence §6.1/§6.2)
// ---------------------------------------------------------------------------

export type InputKind =
  | "mouse_move" | "mouse_move_absolute" | "mouse_move_relative" | "mouse_move_variety_relative"
  | "mouse_click" | "mouse_wheel"
  | "finger_move_absolute" | "finger_move_relative" | "finger_move_variety_relative"
  | "finger_down" | "finger_up" | "finger_click"
  | "virtual_keys_press" | "virtual_keys_release" | "virtual_keys_config"
  | "combination_keys_press" | "combination_keys_release"
  | "touch_event" | "kbd_heartbeat" | "keyboard_neutral" | "mouse_neutral"
  | "pen_event";

export interface KbdReportV11 {
  modifiers: number; // u8 bitmask LCtrl|LShift|LAlt|LGUI|RCtrl|RShift|RAlt|RGUI
  usages: number[]; // <= 6 HID usages 0x00..0xDD (extras dropped, see guard)
}

export interface RelMouseReportV11 {
  reportId: 2;
  buttons: number; // bits 0..4 L/M/R/Back/Forward
  dx: number; // s16 clamp ±32767 per report
  dy: number;
  wheel: number; // s8 -127..127
  acPan: number; // s8 -127..127
}

export interface AbsMouseReportV11 {
  reportId: 3;
  buttons: number;
  x: number; // 0..32767
  y: number;
}

export type SystemActionV11 =
  | "show_desktop" | "show_windows" | "show_taskmgr" | "lock_system"
  | "reboot_system" | "shutdown_system" | "mute_system" | "key_toggle";

export type InputAbility =
  | "smart_mouse" | "simulate_mouse" | "virtual_mouse" | "pad_touch" | "multi_touch"
  | "pen_tablet" | "game_mouse_lock" | "system_shortcut_passthrough" | "vk_plan"
  | "kbd_heartbeat" | "relative_aggregation";

export interface InputCapabilities {
  peerVersion: string;
  abilities: Partial<Record<InputAbility, string>>;
}

// ---------------------------------------------------------------------------
// 1. FpsRelativeMouseEngine — pointer-lock relative delta pipeline
// ---------------------------------------------------------------------------

export type MouseCurveName = "linear" | "expo" | "custom";
export type MouseCurveFn = (dx: number, dy: number) => { dx: number; dy: number };

export interface FpsRelativeOptions {
  /** Sensitivity multiplier, clamped to 0.1..5.0 (default 1). */
  sensitivity?: number;
  curve?: MouseCurveName;
  /** Required when curve === "custom". Receives sensitivity-scaled deltas. */
  customCurve?: MouseCurveFn;
  /** Coalesce sub-window bursts into one report (default false). */
  aggregation?: boolean;
  /** Alias for `aggregation` (evidence: mouse_move_aggregation). */
  mouseMoveAggregation?: boolean;
  /** Aggregation flush window in ms (default 1, ~1000 Hz). */
  aggregateWindowMs?: number;
  /**
   * Zero-OS-acceleration bypass: the pipeline consumes raw device counts
   * and applies NO acceleration curve of its own beyond the configured
   * sensitivity/curve, so an adapter feeding it raw input gets 1:1
   * counts. Default true; surfaced in state for the host adapter.
   */
  bypassOsAcceleration?: boolean;
  /** Alias for `bypassOsAcceleration`. */
  zeroOsAcceleration?: boolean;
  initiallyLocked?: boolean;
  now?: () => number;
}

export interface RelativePushOptions {
  t?: number;
  atMs?: number;
  buttons?: number;
  wheel?: number;
  acPan?: number;
}

export interface CursorArbitratorState {
  locked: boolean;
  visible: boolean;
  owner: "local" | "remote" | "hidden";
  warpToCenter: boolean;
  clipToWindow: boolean;
}

export interface CursorArbitratorSync {
  previous: CursorArbitratorState;
  current: CursorArbitratorState;
  changed: boolean;
  kind: "cursor_sync";
}

export interface FpsEngineStats {
  pushedSamples: number;
  emittedReports: number;
  flushes: number;
  sensitivity: number;
  curve: MouseCurveName;
  aggregation: boolean;
  osAccelerationBypassed: boolean;
}

const SENS_MIN = 0.1;
const SENS_MAX = 5.0;

/** Clamp/validate a sensitivity into the supported 0.1..5.0 range. */
export function clampSensitivity(v: number): number {
  requireFinite("sensitivity", v);
  return clamp(v, SENS_MIN, SENS_MAX);
}

/**
 * Pointer-lock relative mouse pipeline.
 *
 * Core invariant (sub-pixel preservation): scaled deltas are added to a
 * fractional residual accumulator; only the trunc-toward-zero integer part
 * is emitted per report and the fraction is retained. Ten 0.4-count micro
 * moves therefore emit exactly 4 counts total — motion is delayed by a
 * sample or two, never lost. Aggregation sums raw counts inside the flush
 * window and applies sensitivity/curve once at flush; the same residual
 * rule then applies, so aggregation cannot eat micro-aim either.
 */
export class FpsRelativeMouseEngine {
  private sens: number;
  private curveName: MouseCurveName;
  private customFn: MouseCurveFn | null;
  private readonly aggEnabled: boolean;
  private readonly aggWindowMs: number;
  private readonly bypassAccel: boolean;
  private readonly nowFn: () => number;

  private residualX = 0;
  private residualY = 0;
  private wheelResidual = 0;
  private pending: { dx: number; dy: number; buttons: number; wheel: number; acPan: number } | null = null;
  private aggStartT: number | null = null;

  private cursor: CursorArbitratorState;
  private pushed = 0;
  private emitted = 0;
  private flushCount = 0;

  constructor(opts: FpsRelativeOptions = {}) {
    this.sens = clampSensitivity(opts.sensitivity ?? 1);
    this.curveName = opts.curve ?? "linear";
    if (this.curveName !== "linear" && this.curveName !== "expo" && this.curveName !== "custom") {
      throw new RangeError(`curve must be "linear" | "expo" | "custom", got ${String(this.curveName)}`);
    }
    this.customFn = opts.customCurve ?? null;
    if (this.curveName === "custom" && typeof this.customFn !== "function") {
      throw new TypeError('curve "custom" requires a customCurve function');
    }
    this.aggEnabled = opts.mouseMoveAggregation ?? opts.aggregation ?? false;
    const win = opts.aggregateWindowMs ?? 1;
    requireFinite("aggregateWindowMs", win);
    if (win < 0) throw new RangeError(`aggregateWindowMs must be >= 0, got ${win}`);
    this.aggWindowMs = win;
    this.bypassAccel = opts.bypassOsAcceleration ?? opts.zeroOsAcceleration ?? true;
    this.nowFn = opts.now ?? Date.now;
    const locked = opts.initiallyLocked ?? false;
    this.cursor = {
      locked,
      visible: !locked,
      owner: locked ? "hidden" : "local",
      warpToCenter: locked,
      clipToWindow: locked,
    };
  }

  get sensitivity(): number { return this.sens; }
  get curve(): MouseCurveName { return this.curveName; }
  get aggregationEnabled(): boolean { return this.aggEnabled; }
  get osAccelerationBypassed(): boolean { return this.bypassAccel; }
  get locked(): boolean { return this.cursor.locked; }
  get cursorVisible(): boolean { return this.cursor.visible; }

  setSensitivity(v: number): number {
    this.sens = clampSensitivity(v);
    return this.sens;
  }

  setCurve(curve: MouseCurveName, custom?: MouseCurveFn): void {
    if (curve !== "linear" && curve !== "expo" && curve !== "custom") {
      throw new RangeError(`curve must be "linear" | "expo" | "custom", got ${String(curve)}`);
    }
    if (curve === "custom" && typeof (custom ?? this.customFn) !== "function") {
      throw new TypeError('curve "custom" requires a customCurve function');
    }
    this.curveName = curve;
    if (custom) this.customFn = custom;
  }

  /** Current fractional residuals (always in (-1, 1) per axis). */
  peekResidual(): { x: number; y: number; wheel: number } {
    return { x: this.residualX, y: this.residualY, wheel: this.wheelResidual };
  }

  /** Drop fractional residuals (e.g. on mode switch). Reports next move fresh. */
  resetResidual(): void {
    this.residualX = 0;
    this.residualY = 0;
    this.wheelResidual = 0;
  }

  reset(): void {
    this.resetResidual();
    this.pending = null;
    this.aggStartT = null;
    this.pushed = 0;
    this.emitted = 0;
    this.flushCount = 0;
  }

  stats(): FpsEngineStats {
    return {
      pushedSamples: this.pushed,
      emittedReports: this.emitted,
      flushes: this.flushCount,
      sensitivity: this.sens,
      curve: this.curveName,
      aggregation: this.aggEnabled,
      osAccelerationBypassed: this.bypassAccel,
    };
  }

  private applyCurve(dx: number, dy: number): { dx: number; dy: number } {
    const sx = dx * this.sens;
    const sy = dy * this.sens;
    if (this.curveName === "linear") return { dx: sx, dy: sy };
    if (this.curveName === "expo") {
      // Vector-magnitude acceleration: direction preserved, larger flicks
      // boosted up to 3x at |d| >= 200 counts. boost = 1 + min(mag,200)/100.
      const mag = Math.hypot(sx, sy);
      if (mag === 0) return { dx: 0, dy: 0 };
      const boost = 1 + Math.min(mag, 200) / 100;
      return { dx: sx * boost, dy: sy * boost };
    }
    const out = this.customFn!(sx, sy);
    return { dx: requireFinite("customCurve dx", out?.dx), dy: requireFinite("customCurve dy", out?.dy) };
  }

  private emitScaled(
    rawDx: number, rawDy: number, buttons: number, wheel: number, acPan: number,
  ): RelMouseReportV11[] {
    const scaled = this.applyCurve(rawDx, rawDy);
    const totalX = this.residualX + scaled.dx;
    const totalY = this.residualY + scaled.dy;
    const intX = Math.trunc(totalX);
    const intY = Math.trunc(totalY);
    this.residualX = totalX - intX;
    this.residualY = totalY - intY;

    const wheelTotal = this.wheelResidual + requireFinite("wheel", wheel);
    const wheelInt = clamp(Math.trunc(wheelTotal), -127, 127);
    this.wheelResidual = wheelTotal - Math.trunc(wheelTotal);

    if (intX === 0 && intY === 0 && wheelInt === 0 && Math.trunc(acPan) === 0) return [];
    const xs = splitS16Delta(intX);
    const ys = splitS16Delta(intY);
    const n = Math.max(xs.length, ys.length);
    const reports: RelMouseReportV11[] = [];
    for (let i = 0; i < n; i++) {
      reports.push({
        reportId: 2,
        buttons: buttons & 0x1f,
        dx: xs[i] ?? 0,
        dy: ys[i] ?? 0,
        wheel: i === 0 ? wheelInt : 0,
        acPan: i === 0 ? clamp(Math.trunc(requireFinite("acPan", acPan)), -127, 127) : 0,
      });
    }
    this.emitted += reports.length;
    return reports;
  }

  /**
   * Feed one raw relative sample. Without aggregation it emits immediately
   * (possibly zero reports when the scaled delta is still sub-pixel — the
   * motion accumulates in the residual). With aggregation, samples inside
   * the flush window are summed and flushed as one scaled delta.
   */
  push(dx: number, dy: number, opts: RelativePushOptions = {}): RelMouseReportV11[] {
    requireFinite("dx", dx);
    requireFinite("dy", dy);
    this.pushed++;
    const buttons = opts.buttons ?? 0;
    const wheel = opts.wheel ?? 0;
    const acPan = opts.acPan ?? 0;
    if (!this.aggEnabled) {
      return this.emitScaled(dx, dy, buttons, wheel, acPan);
    }
    const t = opts.t ?? opts.atMs ?? this.nowFn();
    requireFinite("t", t);
    if (this.pending === null) {
      this.pending = { dx: 0, dy: 0, buttons, wheel: 0, acPan };
      this.aggStartT = t;
    }
    this.pending.dx += dx;
    this.pending.dy += dy;
    this.pending.wheel += wheel;
    this.pending.buttons = buttons;
    this.pending.acPan = acPan;
    if (t - (this.aggStartT ?? t) >= this.aggWindowMs) return this.flush(t);
    return [];
  }

  /** Flush any aggregated burst now (residual rule still applies). */
  flush(_atMs?: number): RelMouseReportV11[] {
    this.flushCount++;
    if (this.pending === null) return [];
    const p = this.pending;
    this.pending = null;
    this.aggStartT = null;
    return this.emitScaled(p.dx, p.dy, p.buttons, p.wheel, p.acPan);
  }

  get hasPendingAggregation(): boolean { return this.pending !== null; }

  // --- Cursor visibility / arbitrator sync ----------------------------------

  getCursorState(): CursorArbitratorState {
    return { ...this.cursor };
  }

  /** Alias: the arbitrator's authoritative cursor/lock state. */
  get cursorArbitratorState(): CursorArbitratorState {
    return this.getCursorState();
  }

  /** Apply a partial arbitrator update; reports whether anything changed. */
  syncCursorArbitrator(partial: Partial<CursorArbitratorState>): CursorArbitratorSync {
    const previous = { ...this.cursor };
    this.cursor = { ...this.cursor, ...partial };
    if (this.cursor.locked) {
      this.cursor.warpToCenter = partial.warpToCenter ?? this.cursor.warpToCenter;
      this.cursor.clipToWindow = partial.clipToWindow ?? this.cursor.clipToWindow;
    }
    const changed =
      previous.locked !== this.cursor.locked ||
      previous.visible !== this.cursor.visible ||
      previous.owner !== this.cursor.owner ||
      previous.warpToCenter !== this.cursor.warpToCenter ||
      previous.clipToWindow !== this.cursor.clipToWindow;
    return { previous, current: { ...this.cursor }, changed, kind: "cursor_sync" };
  }

  /** Alias for `syncCursorArbitrator`. */
  syncCursorState(partial: Partial<CursorArbitratorState>): CursorArbitratorSync {
    return this.syncCursorArbitrator(partial);
  }

  engagePointerLock(): CursorArbitratorSync {
    return this.syncCursorArbitrator({ locked: true, visible: false, owner: "hidden", warpToCenter: true, clipToWindow: true });
  }

  releasePointerLock(): CursorArbitratorSync {
    this.pending = null;
    this.aggStartT = null;
    return this.syncCursorArbitrator({ locked: false, visible: true, owner: "local", warpToCenter: false, clipToWindow: false });
  }

  setCursorVisible(visible: boolean, owner?: CursorArbitratorState["owner"]): CursorArbitratorSync {
    return this.syncCursorArbitrator({ visible, owner: owner ?? (visible ? "remote" : "hidden") });
  }
}

// ---------------------------------------------------------------------------
// Key-name canonicalization (shared by router, guard, macros)
// ---------------------------------------------------------------------------

const MODIFIER_IDS = new Set([
  "ctrl_left", "ctrl_right", "shift_left", "shift_right",
  "alt_left", "alt_right", "meta_left", "meta_right",
]);

/** Canonical display name for a key token ("control" -> "CtrlLeft" etc.). */
export function normalizeKeyName(raw: string): string {
  if (raw === " ") return "Space";
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new TypeError(`key name must be a non-empty string, got ${String(raw)}`);
  }
  const t = raw.trim();
  // Single printable characters keep their (uppercased letter) identity.
  if (t.length === 1) {
    if (t === " ") return "Space";
    return t.toUpperCase();
  }
  const compact = t.toLowerCase().replace(/[\s_-]/g, "");
  const map: Record<string, string> = {
    control: "CtrlLeft", ctrl: "CtrlLeft", controlleft: "CtrlLeft", ctrlleft: "CtrlLeft", lcontrol: "CtrlLeft", lctrl: "CtrlLeft",
    controlright: "CtrlRight", ctrlright: "CtrlRight", rcontrol: "CtrlRight", rctrl: "CtrlRight",
    shift: "ShiftLeft", shiftleft: "ShiftLeft", lshift: "ShiftLeft",
    shiftright: "ShiftRight", rshift: "ShiftRight",
    alt: "AltLeft", altleft: "AltLeft", lalt: "AltLeft", option: "AltLeft",
    altright: "AltRight", ralt: "AltRight", rightalt: "AltRight",
    meta: "MetaLeft", metaleft: "MetaLeft", win: "MetaLeft", windows: "MetaLeft", cmd: "MetaLeft", command: "MetaLeft", super: "MetaLeft", lwin: "MetaLeft",
    metaright: "MetaRight", rwin: "MetaRight",
    enter: "Enter", return: "Enter", numpadenter: "NumpadEnter",
    escape: "Escape", esc: "Escape",
    space: "Space", spacebar: "Space",
    tab: "Tab", backspace: "Backspace", delete: "Delete", del: "Delete",
    capslock: "CapsLock", numlock: "NumLock", scrolllock: "ScrollLock",
    arrowup: "ArrowUp", up: "ArrowUp", arrowdown: "ArrowDown", down: "ArrowDown",
    arrowleft: "ArrowLeft", left: "ArrowLeft", arrowright: "ArrowRight", right: "ArrowRight",
  };
  if (map[compact]) return map[compact];
  if (/^f\d{1,2}$/.test(compact)) return `F${Number(compact.slice(1))}`;
  if (/^digit\d$/.test(compact)) return compact.slice(5);
  if (/^key[a-z]$/.test(compact)) return compact[3]!.toUpperCase();
  // Anything else (e.g. VK labels like MOUSE_PRIMARY, DPAD_UP): upper snake.
  return t.toUpperCase();
}

function keyIdOf(canonical: string): string {
  return canonical
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

/** True when a (raw or canonical) key token is a modifier. */
export function isModifierKey(raw: string): boolean {
  return MODIFIER_IDS.has(keyIdOf(normalizeKeyName(raw)));
}

/** HID boot-protocol modifier bit for a canonical modifier key id. */
function modifierBit(id: string): number {
  switch (id) {
    case "ctrl_left": return 0x01;
    case "shift_left": return 0x02;
    case "alt_left": return 0x04;
    case "meta_left": return 0x08;
    case "ctrl_right": return 0x10;
    case "shift_right": return 0x20;
    case "alt_right": return 0x40;
    case "meta_right": return 0x80;
    default: return 0;
  }
}

/** HID usage (boot protocol) for a canonical key name; 0 when unmapped. */
export function hidUsageForKey(raw: string): number {
  const k = normalizeKeyName(raw);
  if (k.length === 1 && k >= "A" && k <= "Z") return 0x04 + (k.charCodeAt(0) - 65);
  if (k.length === 1 && k >= "1" && k <= "9") return 0x1e + (k.charCodeAt(0) - 49);
  if (k === "0") return 0x27;
  const table: Record<string, number> = {
    Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c,
    Minus: 0x2d, Equal: 0x2e, BracketLeft: 0x2f, BracketRight: 0x30,
    Backslash: 0x31, Semicolon: 0x33, Quote: 0x34, Backquote: 0x35,
    Comma: 0x36, Period: 0x37, Slash: 0x38, CapsLock: 0x39,
    ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
    NumLock: 0x53, NumpadEnter: 0x58, Delete: 0x76,
  };
  if (table[k] !== undefined) return table[k]!;
  const f = /^F(\d{1,2})$/.exec(k);
  if (f) {
    const n = Number(f[1]);
    if (n >= 1 && n <= 12) return 0x3a + (n - 1);
  }
  return 0;
}

export interface NormalizedChord {
  /** Canonical key names in chord order (modifiers first as given). */
  keys: string[];
  /** Modifier key-ids present, e.g. ["ctrl_left", "alt_left"]. */
  modifiers: string[];
  /** Canonical "CtrlLeft+AltLeft+Enter" style join of key ids' display forms. */
  chord: string;
  /** Last non-modifier key, or null for a pure-modifier chord. */
  primaryKey: string | null;
}

function chordDisplayOf(keys: string[]): string {
  return keys.map((k) => k).join("+");
}

/**
 * Parse a chord from "Ctrl+Alt+Enter" text or a {key, modifiers} object.
 * Modifier tokens may carry ctrl/shift/alt/meta booleans (object form).
 */
export function normalizeChord(
  input: string | { key?: string; code?: string; modifiers?: Partial<Record<"ctrl" | "shift" | "alt" | "meta", boolean>>; ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean },
): NormalizedChord {
  let tokens: string[];
  const mods: string[] = [];
  if (typeof input === "string") {
    tokens = input.split("+").map((s) => s.trim()).filter((s) => s.length > 0);
    if (tokens.length === 0) throw new TypeError("chord must not be empty");
  } else if (input && typeof input === "object") {
    const key = input.key ?? input.code;
    if (typeof key !== "string" || key.trim() === "") {
      throw new TypeError("key event requires a non-empty key/code");
    }
    tokens = [key];
    const m = input.modifiers ?? input;
    if (m.ctrl) mods.push("CtrlLeft");
    if (m.shift) mods.push("ShiftLeft");
    if (m.alt) mods.push("AltLeft");
    if (m.meta) mods.push("MetaLeft");
  } else {
    throw new TypeError(`chord must be a string or key event object, got ${String(input)}`);
  }
  const keys = [...mods, ...tokens.map((t) => normalizeKeyName(t))];
  // De-duplicate while preserving order.
  const seen = new Set<string>();
  const deduped = keys.filter((k) => {
    const id = keyIdOf(k);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const modifiers = deduped.filter((k) => MODIFIER_IDS.has(keyIdOf(k))).map((k) => keyIdOf(k));
  const primary = [...deduped].reverse().find((k) => !MODIFIER_IDS.has(keyIdOf(k))) ?? null;
  return { keys: deduped, modifiers, chord: chordDisplayOf(deduped), primaryKey: primary };
}

function hasMod(chord: NormalizedChord, prefix: string): boolean {
  return chord.modifiers.some((m) => m.startsWith(prefix));
}

/** True for combos the OS reserves (Win+*, Alt+Tab/Esc/F4, Ctrl+Esc, ...). */
export function isSystemShortcut(input: Parameters<typeof normalizeChord>[0]): boolean {
  const c = normalizeChord(input);
  const primary = c.primaryKey;
  if (hasMod(c, "meta")) return true;
  if (primary === null) return false; // bare modifier press is not a shortcut
  if (hasMod(c, "alt") && (primary === "Tab" || primary === "Escape" || primary === "F4")) return true;
  if (hasMod(c, "ctrl") && primary === "Escape") return true;
  if (hasMod(c, "ctrl") && hasMod(c, "shift") && primary === "Escape") return true;
  if (hasMod(c, "ctrl") && hasMod(c, "alt") && primary === "Delete") return true;
  return false;
}

// ---------------------------------------------------------------------------
// 2a. SystemHotkeyRouter — passthrough gate with local exceptions + unlock
// ---------------------------------------------------------------------------

export interface SystemHotkeyRouterOptions {
  /** Mirror of `send_system_shortcuts_to_controlled`. Default true. */
  sendSystemShortcutsToControlled?: boolean;
  sendSystemShortcuts?: boolean;
  /** Chords that stay local even when passthrough is ON. */
  localExceptions?: string[];
  /** Alias of localExceptions (evidence: system_shortcut_local). */
  systemShortcutLocal?: string[];
  /** Always-local emergency unlock chord. Default "Ctrl+Alt+Enter". */
  unlockChord?: string;
}

export type HotkeyDecision =
  | { action: "unlock"; chord: string; keys: string[]; forward: false }
  | { action: "local"; reason: "local_exception" | "shortcut_disabled"; chord: string; keys: string[]; forward: false }
  | { action: "system_action"; systemAction: SystemActionV11; chord: string; keys: string[]; forward: false }
  | { action: "forward"; kind: "combination_keys_press" | "virtual_keys_press"; chord: string; keys: string[]; modifiers: string[]; forward: true };

export class SystemHotkeyRouter {
  private sendShortcuts: boolean;
  private exceptions = new Set<string>();
  private readonly unlock: NormalizedChord;

  constructor(opts: SystemHotkeyRouterOptions = {}) {
    this.sendShortcuts = opts.sendSystemShortcutsToControlled ?? opts.sendSystemShortcuts ?? true;
    for (const e of [...(opts.localExceptions ?? []), ...(opts.systemShortcutLocal ?? [])]) {
      this.exceptions.add(normalizeChord(e).chord);
    }
    this.unlock = normalizeChord(opts.unlockChord ?? DEFAULT_UNLOCK_CHORD);
  }

  get sendSystemShortcutsEnabled(): boolean { return this.sendShortcuts; }
  get unlockChord(): string { return this.unlock.chord; }
  get localExceptionChords(): string[] { return [...this.exceptions]; }

  setSendSystemShortcuts(v: boolean): void { this.sendShortcuts = !!v; }

  setLocalExceptions(list: string[]): void {
    this.exceptions = new Set(list.map((e) => normalizeChord(e).chord));
  }

  addLocalException(chord: string): void { this.exceptions.add(normalizeChord(chord).chord); }
  removeLocalException(chord: string): void { this.exceptions.delete(normalizeChord(chord).chord); }
  isLocalException(input: Parameters<typeof normalizeChord>[0]): boolean {
    return this.exceptions.has(normalizeChord(input).chord);
  }
  isUnlockChord(input: Parameters<typeof normalizeChord>[0]): boolean {
    return normalizeChord(input).chord === this.unlock.chord;
  }

  /**
   * Route one key/chord. Precedence: unlock chord (always local, never
   * forwarded) > Ctrl+Alt+Del (system-action channel, never synthesized
   * keys) > configured local exceptions > system-shortcut passthrough gate.
   */
  route(input: Parameters<typeof normalizeChord>[0]): HotkeyDecision {
    const c = normalizeChord(input);
    if (c.chord === this.unlock.chord) {
      return { action: "unlock", chord: c.chord, keys: c.keys, forward: false };
    }
    if (hasMod(c, "ctrl") && hasMod(c, "alt") && c.primaryKey === "Delete") {
      return { action: "system_action", systemAction: "show_taskmgr", chord: c.chord, keys: c.keys, forward: false };
    }
    if (this.exceptions.has(c.chord)) {
      return { action: "local", reason: "local_exception", chord: c.chord, keys: c.keys, forward: false };
    }
    if (isSystemShortcut(c.chord) && !this.sendShortcuts) {
      return { action: "local", reason: "shortcut_disabled", chord: c.chord, keys: c.keys, forward: false };
    }
    const isCombo = c.keys.length > 1;
    return {
      action: "forward",
      kind: isCombo ? "combination_keys_press" : "virtual_keys_press",
      chord: c.chord,
      keys: c.keys,
      modifiers: c.modifiers,
      forward: true,
    };
  }
}

// ---------------------------------------------------------------------------
// 2b. AntiStuckKeyGuard — pressed-set tracking + anti-stuck triad
// ---------------------------------------------------------------------------

export type AntiStuckReason = "focus_out" | "heartbeat_timeout" | "disconnect" | "manual" | "close";

export interface KeyReleaseEvent {
  kind: "key_up" | "modifier_up";
  key: string; // canonical name
  reason: AntiStuckReason;
  t: number;
}

export interface KeyboardNeutralEvent {
  kind: "keyboard_neutral";
  reason: AntiStuckReason;
  released: string[]; // canonical names, reverse press order
  t: number;
  modifiersMask: number; // mask before release
}

export interface AntiStuckOptions {
  heartbeatTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  maxTrackedKeys?: number;
  now?: () => number;
}

export interface PressedSnapshotV11 {
  keys: string[]; // non-modifiers, press order
  modifiers: string[];
  pressed: string[]; // all, press order
  count: number;
  hidReport: KbdReportV11;
  overflowKeys: string[]; // non-modifier keys beyond the 6-usage boot slots
}

interface HeldEntry { key: string; id: string; isModifier: boolean; at: number }

export class AntiStuckKeyGuard {
  readonly heartbeatTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  private readonly maxTracked: number;
  private readonly nowFn: () => number;
  private held = new Map<string, HeldEntry>();
  private lastHeartbeatMs: number | null = null;
  private firstPressMs: number | null = null;
  private heartbeatSeq = 0;
  private neutrals: KeyboardNeutralEvent[] = [];
  private closedFlag = false;
  droppedPresses = 0;

  constructor(opts: AntiStuckOptions = {}) {
    this.heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? ANTI_STUCK.heartbeatTimeoutMs;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? ANTI_STUCK.heartbeatIntervalMs;
    requireFinite("heartbeatTimeoutMs", this.heartbeatTimeoutMs);
    if (this.heartbeatTimeoutMs <= 0) throw new RangeError("heartbeatTimeoutMs must be > 0");
    const max = opts.maxTrackedKeys ?? 64;
    if (!Number.isInteger(max) || max < 1) throw new RangeError(`maxTrackedKeys must be an integer >= 1, got ${String(max)}`);
    this.maxTracked = max;
    this.nowFn = opts.now ?? Date.now;
    this.lastHeartbeatMs = this.nowFn();
  }

  get closed(): boolean { return this.closedFlag; }
  get size(): number { return this.held.size; }
  get count(): number { return this.held.size; }
  get lastHeartbeatAt(): number | null { return this.lastHeartbeatMs; }
  get heartbeatSeqNow(): number { return this.heartbeatSeq; }

  /** Track a key/modifier press. Returns false (and does not track) when the
   *  guard is closed (post-disconnect) or the tracked-set cap is reached. */
  press(rawKey: string, atMs?: number): boolean {
    const key = normalizeKeyName(rawKey);
    const id = keyIdOf(key);
    if (this.closedFlag) return false;
    if (this.held.has(id)) return true; // auto-repeat: already tracked
    if (this.held.size >= this.maxTracked) {
      this.droppedPresses++;
      return false;
    }
    const t = atMs ?? this.nowFn();
    if (this.firstPressMs === null) this.firstPressMs = t;
    this.held.set(id, { key, id, isModifier: MODIFIER_IDS.has(id), at: t });
    return true;
  }

  release(rawKey: string): boolean {
    const id = keyIdOf(normalizeKeyName(rawKey));
    const had = this.held.delete(id);
    if (had && this.held.size === 0) this.firstPressMs = null;
    return had;
  }

  // Aliases mirroring the v8 PressedStateGuard vocabulary.
  noteKeyDown(rawKey: string, atMs?: number): boolean { return this.press(rawKey, atMs); }
  noteKeyUp(rawKey: string): boolean { return this.release(rawKey); }
  keyDown(rawKey: string, atMs?: number): boolean { return this.press(rawKey, atMs); }
  keyUp(rawKey: string): boolean { return this.release(rawKey); }

  isPressed(rawKey: string): boolean {
    return this.held.has(keyIdOf(normalizeKeyName(rawKey)));
  }

  pressedKeys(): string[] {
    return [...this.held.values()].map((e) => e.key);
  }

  modifierMask(): number {
    let mask = 0;
    for (const e of this.held.values()) if (e.isModifier) mask |= modifierBit(e.id);
    return mask;
  }

  /**
   * Boot-protocol report: modifiers always ride the bitmask (never dropped);
   * non-modifier usages fill at most 6 slots in press order and extras are
   * reported as overflow (observed UU policy: drop extras, union semantics).
   */
  kbdReport(): KbdReportV11 & { overflowKeys: string[] } {
    const usages: number[] = [];
    const overflowKeys: string[] = [];
    for (const e of this.held.values()) {
      if (e.isModifier) continue;
      const u = hidUsageForKey(e.key);
      if (u === 0) continue;
      if (usages.length < 6) usages.push(u);
      else overflowKeys.push(e.key);
    }
    return { modifiers: this.modifierMask(), usages, overflowKeys };
  }

  snapshot(): PressedSnapshotV11 {
    const all = [...this.held.values()];
    const report = this.kbdReport();
    return {
      keys: all.filter((e) => !e.isModifier).map((e) => e.key),
      modifiers: all.filter((e) => e.isModifier).map((e) => e.key),
      pressed: all.map((e) => e.key),
      count: all.length,
      hidReport: { modifiers: report.modifiers, usages: report.usages },
      overflowKeys: report.overflowKeys,
    };
  }

  /** Client-side `kbd_heartbeat` tick; returns the heartbeat frame shape. */
  heartbeat(atMs?: number): { kind: "kbd_heartbeat"; kseq: number; t: number; heldModifiers: number } {
    const t = atMs ?? this.nowFn();
    requireFinite("heartbeat t", t);
    this.lastHeartbeatMs = t;
    this.heartbeatSeq++;
    return { kind: "kbd_heartbeat", kseq: this.heartbeatSeq, t, heldModifiers: this.modifierMask() };
  }
  noteHeartbeat(atMs?: number): ReturnType<AntiStuckKeyGuard["heartbeat"]> { return this.heartbeat(atMs); }
  onKbdHeartbeat(atMs?: number): ReturnType<AntiStuckKeyGuard["heartbeat"]> { return this.heartbeat(atMs); }

  /**
   * Release everything, emitting key-ups in REVERSE press order (character
   * before the modifiers pressed earlier, so no modifier can stick) and
   * recording a `keyboard_neutral` event. No-op ([]) when nothing is held.
   */
  releaseAll(reason: AntiStuckReason = "manual", atMs?: number): KeyReleaseEvent[] {
    if (this.held.size === 0) return [];
    const t = atMs ?? this.nowFn();
    const maskBefore = this.modifierMask();
    const entries = [...this.held.values()].reverse();
    this.held.clear();
    this.firstPressMs = null;
    const events: KeyReleaseEvent[] = entries.map((e) => ({
      kind: e.isModifier ? "modifier_up" : "key_up",
      key: e.key,
      reason,
      t,
    }));
    this.neutrals.push({
      kind: "keyboard_neutral",
      reason,
      released: entries.map((e) => e.key),
      t,
      modifiersMask: maskBefore,
    });
    return events;
  }

  /** Triad #1: window focus-out / deactivate releases all pressed keys. */
  handleFocusLoss(atMs?: number): KeyReleaseEvent[] { return this.releaseAll("focus_out", atMs); }
  onFocusOut(atMs?: number): KeyReleaseEvent[] { return this.handleFocusLoss(atMs); }
  handleFocusOut(atMs?: number): KeyReleaseEvent[] { return this.handleFocusLoss(atMs); }

  /** Triad #3: disconnect / close releases all and seals the guard. */
  handleDisconnect(atMs?: number): KeyReleaseEvent[] {
    const events = this.releaseAll("disconnect", atMs);
    if (events.length === 0) {
      // Still record the neutral so observers see the disconnect transition.
      this.neutrals.push({ kind: "keyboard_neutral", reason: "disconnect", released: [], t: atMs ?? this.nowFn(), modifiersMask: 0 });
    }
    this.closedFlag = true;
    return events;
  }
  onDisconnect(atMs?: number): KeyReleaseEvent[] { return this.handleDisconnect(atMs); }
  close(atMs?: number): KeyReleaseEvent[] { return this.handleDisconnect(atMs); }

  /**
   * Triad #2: heartbeat watchdog. When heartbeats have stalled past the
   * timeout while keys are held, synthesize `keyboard_neutral`. Returns the
   * releases + neutral event, or null when healthy / nothing held.
   */
  tick(atMs?: number): { releases: KeyReleaseEvent[]; neutral: KeyboardNeutralEvent } | null {
    if (this.closedFlag || this.held.size === 0) return null;
    const t = atMs ?? this.nowFn();
    requireFinite("tick t", t);
    const baseline = this.lastHeartbeatMs ?? this.firstPressMs;
    if (baseline === null) return null;
    if (t - baseline <= this.heartbeatTimeoutMs) return null;
    const releases = this.releaseAll("heartbeat_timeout", t);
    const neutral = this.neutrals[this.neutrals.length - 1]!;
    return { releases, neutral };
  }
  checkWatchdog(atMs?: number): ReturnType<AntiStuckKeyGuard["tick"]> { return this.tick(atMs); }

  lastNeutral(): KeyboardNeutralEvent | null {
    return this.neutrals.length ? { ...this.neutrals[this.neutrals.length - 1]! } : null;
  }

  drainEvents(): KeyboardNeutralEvent[] {
    const out = this.neutrals;
    this.neutrals = [];
    return out;
  }

  /** Clear pressed state, close latch and heartbeat baseline (reconnect). */
  reset(atMs?: number): void {
    this.held.clear();
    this.firstPressMs = null;
    this.closedFlag = false;
    this.droppedPresses = 0;
    this.lastHeartbeatMs = atMs ?? this.nowFn();
  }
}

// ---------------------------------------------------------------------------
// 3. StylusPenBridge — v11-original pen protocol (surpasses UU: none exists)
// ---------------------------------------------------------------------------

export type PenPhase = "hover" | "contact" | "up";

export interface PenButtonsV11 { tip: boolean; barrel: boolean; eraser: boolean }

/** Normalized pen event (the v11 wire shape). */
export interface PenEventV11 {
  kind: "pen_event";
  pointerId: number;
  phase: PenPhase;
  x: number; // 0..32767
  y: number; // 0..32767
  xNorm: number; // 0..1
  yNorm: number; // 0..1
  pressure01: number; // 0..1
  pressure8192: number; // 0..8192 canonical
  pressureRaw: number; // 0..deviceMaxPressure
  deviceMaxPressure: number;
  tiltX: number; // -90..90
  tiltY: number; // -90..90
  twist: number; // 0..359
  azimuth: number | null; // 0..359.9 or null
  buttons: PenButtonsV11;
  inRange: boolean;
}

/** Flexible raw pen input accepted by the bridge/normalizer. */
export interface PenEventInputV11 {
  pointerId?: number;
  x: number;
  y: number;
  pressure?: number;
  pressure01?: number;
  pressure8192?: number;
  pressureRaw?: number;
  deviceMaxPressure?: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  azimuth?: number;
  buttons?: Partial<PenButtonsV11>;
  tip?: boolean;
  barrel?: boolean;
  eraser?: boolean;
  phase?: PenPhase | string;
  contact?: boolean;
  hover?: boolean;
  inRange?: boolean;
  coordinateSpace?: "normalized" | "absolute32767" | "auto";
}

export interface PenNormalizeOptions {
  coordinateSpace?: "normalized" | "absolute32767" | "auto";
  deviceMaxPressure?: number;
}

const DEVICE_MAX_PRESSURES = [1024, 2048, 4096, 8192];

function normalizeAngle360(name: string, v: number): number {
  requireFinite(name, v);
  if (v < 0 || v > 360) throw new RangeError(`${name} must be within 0..360, got ${v}`);
  return v === 360 ? 0 : v;
}

function resolveCoord(name: string, v: number, other: number, space: string): { abs: number; norm: number } {
  requireFinite(name, v);
  requireFinite(`${name}Pair`, other);
  const mode = space === "auto" ? (Math.abs(v) <= 1 && Math.abs(other) <= 1 ? "normalized" : "absolute") : space;
  if (mode === "normalized") {
    if (v < 0 || v > 1) throw new RangeError(`${name} in normalized space must be within 0..1, got ${v}`);
    return { abs: Math.round(v * ABS_COORD_MAX), norm: v };
  }
  if (v < 0 || v > ABS_COORD_MAX) {
    throw new RangeError(`${name} in absolute space must be within 0..32767, got ${v}`);
  }
  const abs = Math.round(v);
  return { abs, norm: abs / ABS_COORD_MAX };
}

/**
 * Validate + normalize one raw pen sample into `PenEventV11`.
 * Pressure may arrive as `pressure`/`pressure01` (0..1), `pressure8192`
 * (0..8192) or `pressureRaw` (0..deviceMaxPressure); when several are
 * present they must agree (within rounding tolerance) or this throws.
 */
export function normalizePenEvent(raw: PenEventInputV11, opts: PenNormalizeOptions = {}): PenEventV11 {
  if (!raw || typeof raw !== "object") throw new TypeError("pen event must be an object");
  const pointerId = raw.pointerId ?? 1;
  if (!Number.isInteger(pointerId) || pointerId < 0) {
    throw new RangeError(`pointerId must be an integer >= 0, got ${String(pointerId)}`);
  }
  const deviceMaxPressure = raw.deviceMaxPressure ?? opts.deviceMaxPressure ?? 8192;
  if (!DEVICE_MAX_PRESSURES.includes(deviceMaxPressure)) {
    throw new RangeError(`deviceMaxPressure must be one of ${DEVICE_MAX_PRESSURES.join("/")}, got ${String(deviceMaxPressure)}`);
  }
  // Coordinates
  const space = raw.coordinateSpace ?? opts.coordinateSpace ?? "auto";
  if (space !== "normalized" && space !== "absolute32767" && space !== "auto") {
    throw new RangeError(`coordinateSpace must be normalized|absolute32767|auto, got ${String(space)}`);
  }
  requireFinite("x", raw.x);
  requireFinite("y", raw.y);
  const cx = resolveCoord("x", raw.x, raw.y, space);
  const cy = resolveCoord("y", raw.y, raw.x, space);

  // Pressure candidates
  const candidates: number[] = [];
  const p01 = raw.pressure01 ?? raw.pressure;
  if (p01 !== undefined) {
    requireFinite("pressure", p01);
    if (p01 < 0 || p01 > 1) throw new RangeError(`pressure must be within 0..1, got ${p01}`);
    candidates.push(p01);
  }
  if (raw.pressure8192 !== undefined) {
    requireFinite("pressure8192", raw.pressure8192);
    if (raw.pressure8192 < 0 || raw.pressure8192 > PRESSURE_8192_MAX) {
      throw new RangeError(`pressure8192 must be within 0..8192, got ${raw.pressure8192}`);
    }
    candidates.push(raw.pressure8192 / PRESSURE_8192_MAX);
  }
  if (raw.pressureRaw !== undefined) {
    requireFinite("pressureRaw", raw.pressureRaw);
    if (raw.pressureRaw < 0 || raw.pressureRaw > deviceMaxPressure) {
      throw new RangeError(`pressureRaw must be within 0..${deviceMaxPressure}, got ${raw.pressureRaw}`);
    }
    candidates.push(raw.pressureRaw / deviceMaxPressure);
  }
  let pressure01 = 0;
  if (candidates.length > 0) {
    pressure01 = candidates[0]!;
    for (const c of candidates.slice(1)) {
      if (Math.abs(c - pressure01) > 0.002) {
        throw new RangeError(`inconsistent pressure fields: pressure=${raw.pressure ?? raw.pressure01} pressure8192=${raw.pressure8192} pressureRaw=${raw.pressureRaw}`);
      }
    }
  }

  const tiltX = raw.tiltX ?? 0;
  const tiltY = raw.tiltY ?? 0;
  requireFinite("tiltX", tiltX);
  requireFinite("tiltY", tiltY);
  if (tiltX < -90 || tiltX > 90) throw new RangeError(`tiltX must be within -90..90, got ${tiltX}`);
  if (tiltY < -90 || tiltY > 90) throw new RangeError(`tiltY must be within -90..90, got ${tiltY}`);
  const twist = raw.twist === undefined ? 0 : (() => {
    const t = normalizeAngle360("twist", raw.twist);
    if (t > 359 && t !== Math.trunc(t)) throw new RangeError(`twist must be within 0..359, got ${raw.twist}`);
    return Math.trunc(t) === 360 ? 0 : t;
  })();
  const azimuth = raw.azimuth === undefined ? null : normalizeAngle360("azimuth", raw.azimuth);

  const barrel = raw.buttons?.barrel ?? raw.barrel ?? false;
  const eraser = raw.buttons?.eraser ?? raw.eraser ?? false;

  let phase: PenPhase;
  const rawPhase = raw.phase;
  if (rawPhase !== undefined && rawPhase !== "hover" && rawPhase !== "contact" && rawPhase !== "up") {
    throw new RangeError(`phase must be hover|contact|up, got ${String(rawPhase)}`);
  }
  let tipProvided = raw.buttons?.tip ?? raw.tip;
  if (raw.contact === true) tipProvided = true;
  if (raw.hover === true && tipProvided === undefined) tipProvided = false;

  if (rawPhase) phase = rawPhase as PenPhase;
  else if (raw.inRange === false) phase = "up";
  else if (tipProvided === true || eraser || pressure01 > 0) phase = "contact";
  else phase = "hover";

  const inRange = raw.inRange ?? phase !== "up";
  if (phase === "contact" && !inRange) throw new RangeError("contact phase requires inRange=true");
  if (phase === "hover" && tipProvided === true) throw new RangeError("hover phase cannot have the tip down");

  const tip = phase === "up" ? false : (tipProvided ?? (phase === "contact" ? true : false));

  return {
    kind: "pen_event",
    pointerId,
    phase,
    x: cx.abs,
    y: cy.abs,
    xNorm: cx.norm,
    yNorm: cy.norm,
    pressure01,
    pressure8192: Math.round(pressure01 * PRESSURE_8192_MAX),
    pressureRaw: Math.round(pressure01 * deviceMaxPressure),
    deviceMaxPressure,
    tiltX,
    tiltY,
    twist,
    azimuth,
    buttons: { tip, barrel: !!barrel, eraser: !!eraser },
    inRange,
  };
}

export interface PenStrokeSnapshot {
  pointerId: number;
  state: "hover" | "contact" | "idle";
  samples: number;
  contactEntries: number;
  peakPressure01: number;
  peakPressure8192: number;
  sawBarrel: boolean;
  sawEraser: boolean;
  startedAt: number | null;
  lastEvent: PenEventV11 | null;
}

export interface PenHandleResult {
  event: PenEventV11;
  stroke: PenStrokeSnapshot;
  transition: string;
  synthesizedRelease: boolean;
}

interface StrokeRec {
  pointerId: number;
  state: "hover" | "contact";
  samples: number;
  contactEntries: number;
  peakPressure01: number;
  sawBarrel: boolean;
  sawEraser: boolean;
  startedAt: number;
  lastEvent: PenEventV11;
}

function strokeSnapshot(s: StrokeRec): PenStrokeSnapshot {
  return {
    pointerId: s.pointerId,
    state: s.state,
    samples: s.samples,
    contactEntries: s.contactEntries,
    peakPressure01: s.peakPressure01,
    peakPressure8192: Math.round(s.peakPressure01 * PRESSURE_8192_MAX),
    sawBarrel: s.sawBarrel,
    sawEraser: s.sawEraser,
    startedAt: s.startedAt,
    lastEvent: s.lastEvent ? { ...s.lastEvent, buttons: { ...s.lastEvent.buttons } } : null,
  };
}

/**
 * Per-pointer pen stroke state machine:
 *   idle --(in-range, no tip)--> hover --(tip/contact)--> contact
 *   contact --(tip up, still in range)--> hover
 *   any --(phase up / out of range / leave)--> idle (stroke completed)
 * Leaving the surface mid-contact synthesizes a clean pressure-0 release.
 */
export class StylusPenBridge {
  private readonly opts: PenNormalizeOptions;
  private readonly nowFn: () => number;
  private active = new Map<number, StrokeRec>();
  private completed: PenStrokeSnapshot[] = [];

  constructor(opts: PenNormalizeOptions & { now?: () => number } = {}) {
    this.opts = { coordinateSpace: opts.coordinateSpace, deviceMaxPressure: opts.deviceMaxPressure };
    this.nowFn = opts.now ?? Date.now;
  }

  handle(raw: PenEventInputV11, atMs?: number): PenHandleResult {
    const event = normalizePenEvent(raw, this.opts);
    const t = atMs ?? this.nowFn();
    const prev = this.active.get(event.pointerId);
    const prevState = prev ? prev.state : "idle";

    if (event.phase === "up") {
      const base: StrokeRec = prev ?? {
        pointerId: event.pointerId, state: "hover", samples: 0, contactEntries: 0,
        peakPressure01: 0, sawBarrel: false, sawEraser: false, startedAt: t, lastEvent: event,
      };
      base.samples++;
      base.lastEvent = event;
      if (event.buttons.barrel) base.sawBarrel = true;
      if (event.buttons.eraser) base.sawEraser = true;
      const snap = strokeSnapshot(base);
      snap.state = "idle";
      this.active.delete(event.pointerId);
      if (prev) this.completed.push(snap);
      return { event, stroke: snap, transition: `${prevState}->idle`, synthesizedRelease: false };
    }

    let rec = prev;
    if (!rec) {
      rec = {
        pointerId: event.pointerId, state: event.phase, samples: 0, contactEntries: 0,
        peakPressure01: 0, sawBarrel: false, sawEraser: false, startedAt: t, lastEvent: event,
      };
      this.active.set(event.pointerId, rec);
    }
    if (event.phase === "contact" && prevState !== "contact") rec.contactEntries++;
    rec.state = event.phase;
    rec.samples++;
    rec.peakPressure01 = Math.max(rec.peakPressure01, event.pressure01);
    if (event.buttons.barrel) rec.sawBarrel = true;
    if (event.buttons.eraser) rec.sawEraser = true;
    rec.lastEvent = event;
    return { event, stroke: strokeSnapshot(rec), transition: `${prevState}->${event.phase}`, synthesizedRelease: false };
  }

  /** Clean release-on-leave: synthesize an `up` sample for an active pen. */
  handleLeave(pointerId: number, atMs?: number): PenHandleResult | null {
    if (!Number.isInteger(pointerId) || pointerId < 0) {
      throw new RangeError(`pointerId must be an integer >= 0, got ${String(pointerId)}`);
    }
    const rec = this.active.get(pointerId);
    if (!rec) return null;
    const last = rec.lastEvent;
    const event: PenEventV11 = {
      ...last,
      phase: "up",
      pressure01: 0,
      pressure8192: 0,
      pressureRaw: 0,
      buttons: { tip: false, barrel: false, eraser: false },
      inRange: false,
    };
    rec.samples++;
    rec.lastEvent = event;
    const snap = strokeSnapshot(rec);
    const prevState = snap.state;
    snap.state = "idle";
    this.active.delete(pointerId);
    this.completed.push(snap);
    void atMs;
    return { event, stroke: snap, transition: `${prevState}->idle`, synthesizedRelease: true };
  }
  releaseOnLeave(pointerId: number, atMs?: number): PenHandleResult | null { return this.handleLeave(pointerId, atMs); }
  onLeave(pointerId: number, atMs?: number): PenHandleResult | null { return this.handleLeave(pointerId, atMs); }

  getActiveStroke(pointerId: number): PenStrokeSnapshot | null {
    const rec = this.active.get(pointerId);
    return rec ? strokeSnapshot(rec) : null;
  }

  activeStrokes(): PenStrokeSnapshot[] {
    return [...this.active.values()].map(strokeSnapshot);
  }

  completedStrokes(): PenStrokeSnapshot[] {
    return this.completed.map((s) => ({ ...s }));
  }

  reset(): void {
    this.active.clear();
    this.completed = [];
  }
}

// ---------------------------------------------------------------------------
// 4a. MacroComboEngine — timed kseq steps, replace/lock/turbo, hard bounds
// ---------------------------------------------------------------------------

export type MacroAction =
  | "key_down" | "key_up" | "key_tap"
  | "combo_press" | "combo_release"
  | "mouse_down" | "mouse_up" | "mouse_click" | "wheel"
  | "delay" | "macro";

/** Canonical normalized macro step. */
export interface MacroStepV11 {
  action: MacroAction;
  key?: string;
  keys?: string[];
  button?: "left" | "middle" | "right" | "back" | "forward";
  delayMs?: number;
  repeats?: number;
  turboMs?: number;
  isMacroReplace?: boolean;
  pressAndLock?: boolean;
  steps?: MacroStepV11[]; // nested macro (action === "macro")
  deltaY?: number;
  deltaX?: number;
}

export interface MacroV11 {
  steps: MacroStepV11[];
  isMacroReplace?: boolean;
  pressAndLock?: boolean;
}

export class MacroLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MacroLimitError";
  }
}

export interface MacroEngineOptions {
  maxSteps?: number; // flattened steps per macro (default 512)
  maxExpandedSteps?: number; // incl. repeats at run/schedule time (default 10000)
  maxDepth?: number; // nested macro depth (default 8)
  maxDelayMs?: number; // per-delay-step cap (default 60000)
  maxRepeats?: number; // per-step repeats cap (default 1000)
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onEvent?: (e: MacroEventV11) => void;
}

export interface MacroEventV11 {
  kseq: number;
  atMs: number;
  kind: InputKind | "macro_event";
  action: MacroAction;
  key?: string;
  keys?: string[];
  button?: string;
  deltaY?: number;
  heldKeys: string[];
}

export interface MacroRunResult {
  events: MacroEventV11[];
  aborted: boolean;
  abortReason: string | null;
  replacedTrigger: boolean;
  durationMs: number;
  stepsExecuted: number;
}

const MACRO_ACTION_ALIASES: Record<string, MacroAction> = {
  down: "key_down", keydown: "key_down", key_down: "key_down", press: "key_down",
  up: "key_up", keyup: "key_up", key_up: "key_up", release: "key_up",
  tap: "key_tap", key_tap: "key_tap", keytap: "key_tap",
  combo: "combo_press", combo_press: "combo_press", combination_keys_press: "combo_press", combination_press: "combo_press",
  combo_release: "combo_release", combination_keys_release: "combo_release", combination_release: "combo_release",
  mouse_down: "mouse_down", mousedown: "mouse_down",
  mouse_up: "mouse_up", mouseup: "mouse_up",
  mouse_click: "mouse_click", mouseclick: "mouse_click", click: "mouse_click",
  wheel: "wheel", mouse_wheel: "wheel", mousewheel: "wheel",
  delay: "delay", wait: "delay",
  macro: "macro", sequence: "macro",
};

const MOUSE_BUTTONS = ["left", "middle", "right", "back", "forward"];

function keyLabelOf(v: unknown, path: string): string {
  if (typeof v === "string") return normalizeKeyName(v);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const label = o.label ?? o.key ?? o.name;
    if (typeof label === "string") return normalizeKeyName(label);
  }
  throw new TypeError(`${path}.key must be a string or {label} key ref`);
}

function keyListOf(v: unknown, path: string): string[] {
  if (typeof v === "string") {
    return v.split("+").map((s) => s.trim()).filter(Boolean).map((s) => normalizeKeyName(s));
  }
  if (Array.isArray(v)) return v.map((x, i) => keyLabelOf(x, `${path}[${i}]`));
  throw new TypeError(`${path} must be a string chord or an array of keys`);
}

function normalizeMacroStep(raw: unknown, path: string, depth: number, limits: { maxDepth: number; maxDelayMs: number; maxRepeats: number }): MacroStepV11 {
  if (typeof raw === "string") return { action: "key_tap", key: normalizeKeyName(raw) };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError(`${path} must be a macro step object or key string`);
  }
  const o = raw as Record<string, unknown>;
  let actionRaw = typeof o.action === "string" ? o.action : undefined;
  if (!actionRaw) {
    if (o.delayMs !== undefined || o.delay !== undefined || o.ms !== undefined) actionRaw = "delay";
    else if (o.down === true) actionRaw = "key_down";
    else if (o.up === true) actionRaw = "key_up";
    else if (o.steps !== undefined) actionRaw = "macro";
    else if (o.keys !== undefined || o.combo !== undefined) actionRaw = "combo_press";
    else if (o.key !== undefined || o.label !== undefined) actionRaw = "key_tap";
    else if (o.button !== undefined) actionRaw = "mouse_click";
    else actionRaw = "wheel";
  }
  const action = MACRO_ACTION_ALIASES[String(actionRaw).toLowerCase().replace(/[\s-]/g, "_")];
  if (!action) throw new TypeError(`${path}.action is unknown: ${String(actionRaw)}`);

  const delayRaw = (o.delayMs ?? o.delay ?? o.ms ?? o.durationMs) as number | undefined;
  if (delayRaw !== undefined) {
    requireFinite(`${path}.delayMs`, delayRaw);
    if (delayRaw < 0) throw new RangeError(`${path}.delayMs must be >= 0, got ${delayRaw}`);
    if (delayRaw > limits.maxDelayMs) {
      throw new MacroLimitError(`${path}.delayMs ${delayRaw} exceeds maxDelayMs ${limits.maxDelayMs}`);
    }
  }
  const repeatsRaw = o.repeats as number | undefined;
  if (repeatsRaw !== undefined) {
    if (!Number.isInteger(repeatsRaw) || repeatsRaw < 1) {
      throw new RangeError(`${path}.repeats must be an integer >= 1, got ${String(repeatsRaw)}`);
    }
    if (repeatsRaw > limits.maxRepeats) {
      throw new MacroLimitError(`${path}.repeats ${repeatsRaw} exceeds maxRepeats ${limits.maxRepeats}`);
    }
  }
  const turboRaw = (o.turboMs ?? o.turboIntervalMs) as number | undefined;
  if (turboRaw !== undefined) {
    requireFinite(`${path}.turboMs`, turboRaw);
    if (turboRaw < 0) throw new RangeError(`${path}.turboMs must be >= 0, got ${turboRaw}`);
  }

  const step: MacroStepV11 = { action };
  if (delayRaw !== undefined) step.delayMs = delayRaw;
  if (repeatsRaw !== undefined) step.repeats = repeatsRaw;
  if (turboRaw !== undefined) step.turboMs = turboRaw;
  if (o.isMacroReplace !== undefined) step.isMacroReplace = !!o.isMacroReplace;
  if (o.replaceTrigger !== undefined) step.isMacroReplace = !!o.replaceTrigger;
  if (o.pressAndLock !== undefined) step.pressAndLock = !!o.pressAndLock;

  switch (action) {
    case "key_down": case "key_up": case "key_tap": {
      const kv = o.key ?? o.label;
      if (kv === undefined) throw new TypeError(`${path} (${action}) requires a key`);
      step.key = keyLabelOf(kv, path);
      break;
    }
    case "combo_press": case "combo_release": {
      const kv = o.keys ?? o.combo ?? o.key;
      if (kv === undefined) throw new TypeError(`${path} (${action}) requires keys`);
      step.keys = keyListOf(kv, `${path}.keys`);
      if (step.keys.length === 0) throw new TypeError(`${path}.keys must not be empty`);
      break;
    }
    case "mouse_down": case "mouse_up": case "mouse_click": {
      const b = String(o.button ?? "left").toLowerCase();
      if (!MOUSE_BUTTONS.includes(b)) throw new RangeError(`${path}.button must be one of ${MOUSE_BUTTONS.join("/")}, got ${b}`);
      step.button = b as MacroStepV11["button"];
      break;
    }
    case "wheel": {
      const dy = (o.deltaY ?? o.dy ?? o.delta ?? 1) as number;
      const dx = (o.deltaX ?? o.dx ?? 0) as number;
      requireFinite(`${path}.deltaY`, dy);
      requireFinite(`${path}.deltaX`, dx);
      step.deltaY = dy;
      step.deltaX = dx;
      break;
    }
    case "delay": {
      if (step.delayMs === undefined) throw new TypeError(`${path} (delay) requires delayMs`);
      break;
    }
    case "macro": {
      if (depth + 1 > limits.maxDepth) {
        throw new MacroLimitError(`${path} exceeds max macro nesting depth ${limits.maxDepth}`);
      }
      if (!Array.isArray(o.steps)) throw new TypeError(`${path} (macro) requires a steps array`);
      step.steps = o.steps.map((s, i) => normalizeMacroStep(s, `${path}.steps[${i}]`, depth + 1, limits));
      break;
    }
  }
  return step;
}

export interface MacroNormalizeLimits { maxSteps: number; maxDepth: number; maxDelayMs: number; maxRepeats: number; maxExpandedSteps: number }

const DEFAULT_MACRO_LIMITS: MacroNormalizeLimits = {
  maxSteps: 512, maxDepth: 8, maxDelayMs: 60000, maxRepeats: 1000, maxExpandedSteps: 10000,
};

function flattenSteps(steps: MacroStepV11[], limits: MacroNormalizeLimits, path = "steps"): MacroStepV11[] {
  const out: MacroStepV11[] = [];
  const walk = (list: MacroStepV11[]): void => {
    for (const s of list) {
      if (s.action === "macro") {
        if (!s.steps) throw new TypeError(`${path}: macro step without steps`);
        walk(s.steps);
      } else {
        out.push(s);
        if (out.length > limits.maxSteps) {
          throw new MacroLimitError(`macro exceeds maxSteps ${limits.maxSteps} (possible recursive/looping macro)`);
        }
      }
    }
  };
  walk(steps);
  return out;
}

/** Validate + normalize raw macro steps (either vocabulary), flattening nesting. */
export function normalizeMacroSteps(raw: unknown, limits: Partial<MacroNormalizeLimits> = {}): MacroStepV11[] {
  const lim = { ...DEFAULT_MACRO_LIMITS, ...limits };
  if (!Array.isArray(raw)) throw new TypeError("macro steps must be an array");
  if (raw.length === 0) throw new TypeError("macro steps must not be empty");
  const normalized = raw.map((s, i) => normalizeMacroStep(s, `steps[${i}]`, 0, lim));
  return flattenSteps(normalized, lim);
}

function macroInputOf(input: unknown): { stepsRaw: unknown; isMacroReplace: boolean; pressAndLock: boolean } {
  if (Array.isArray(input)) return { stepsRaw: input, isMacroReplace: false, pressAndLock: false };
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    if (Array.isArray(o.steps)) {
      return {
        stepsRaw: o.steps,
        isMacroReplace: !!(o.isMacroReplace ?? o.replaceTrigger),
        pressAndLock: !!o.pressAndLock,
      };
    }
  }
  throw new TypeError("macro must be a steps array or {steps, isMacroReplace} object");
}

/**
 * Timed macro executor. `schedule()` expands a macro into timestamped
 * events deterministically (delays move the cursor, no sleeping);
 * `run()` performs the same steps asynchronously, awaiting `delayMs`
 * between steps. Both enforce expanded-step bounds so `repeats` bombs
 * cannot spin forever. `run()` honors an AbortSignal, `abort()` and
 * `handleBlur()` (cancel-on-blur), releasing any keys the macro left down.
 */
export class MacroComboEngine {
  private readonly limits: MacroNormalizeLimits;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly sink: ((e: MacroEventV11) => void) | null;
  private kseqCounter = 0;
  private held = new Set<string>();
  private lockedKeysSet = new Set<string>();
  private abortFlag = false;
  private abortReason: string | null = null;
  private eventsLog: MacroEventV11[] = [];

  constructor(opts: MacroEngineOptions = {}) {
    this.limits = {
      maxSteps: opts.maxSteps ?? DEFAULT_MACRO_LIMITS.maxSteps,
      maxDepth: opts.maxDepth ?? DEFAULT_MACRO_LIMITS.maxDepth,
      maxDelayMs: opts.maxDelayMs ?? DEFAULT_MACRO_LIMITS.maxDelayMs,
      maxRepeats: opts.maxRepeats ?? DEFAULT_MACRO_LIMITS.maxRepeats,
      maxExpandedSteps: opts.maxExpandedSteps ?? DEFAULT_MACRO_LIMITS.maxExpandedSteps,
    };
    this.sleepFn = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.nowFn = opts.now ?? Date.now;
    this.sink = opts.onEvent ?? null;
  }

  get kseq(): number { return this.kseqCounter; }
  get aborted(): boolean { return this.abortFlag; }
  getHeldKeys(): string[] { return [...this.held]; }
  getLockedKeys(): string[] { return [...this.lockedKeysSet]; }
  isLocked(key: string): boolean { return this.lockedKeysSet.has(normalizeKeyName(key)); }

  private emit(action: MacroAction, atMs: number, extra: Partial<MacroEventV11> = {}): MacroEventV11 {
    const kind: MacroEventV11["kind"] =
      action === "key_down" || action === "key_tap" ? "virtual_keys_press" :
      action === "key_up" ? "virtual_keys_release" :
      action === "combo_press" ? "combination_keys_press" :
      action === "combo_release" ? "combination_keys_release" :
      action === "mouse_down" || action === "mouse_up" || action === "mouse_click" ? "mouse_click" :
      action === "wheel" ? "mouse_wheel" : "macro_event";
    const ev: MacroEventV11 = {
      kseq: ++this.kseqCounter,
      atMs,
      kind,
      action,
      heldKeys: [...this.held],
      ...extra,
    };
    if (extra.key) ev.heldKeys = [...this.held];
    this.eventsLog.push(ev);
    this.sink?.(ev);
    return ev;
  }

  /** Flatten + validate macro steps (public; throws MacroLimitError on abuse). */
  expand(input: unknown): MacroStepV11[] {
    const { stepsRaw } = macroInputOf(input);
    return normalizeMacroSteps(stepsRaw, this.limits);
  }

  private expandedCount(steps: MacroStepV11[]): number {
    let n = 0;
    for (const s of steps) {
      n += (s.repeats ?? 1);
      if (n > this.limits.maxExpandedSteps) {
        throw new MacroLimitError(`macro expands beyond maxExpandedSteps ${this.limits.maxExpandedSteps}`);
      }
    }
    return n;
  }

  private applyStepSync(step: MacroStepV11, atMs: number, out: MacroEventV11[], heldSim: Set<string>): void {
    const emitHere = (a: MacroAction, extra: Partial<MacroEventV11> = {}): void => {
      // schedule() uses a local held-set simulation + the shared kseq counter.
      const saved = this.held;
      this.held = heldSim;
      const ev = this.emit(a, atMs, extra);
      this.held = saved;
      out.push(ev);
    };
    switch (step.action) {
      case "key_down": heldSim.add(step.key!); emitHere("key_down", { key: step.key }); break;
      case "key_up": heldSim.delete(step.key!); emitHere("key_up", { key: step.key }); break;
      case "key_tap":
        emitHere("key_down", { key: step.key, action: "key_tap" });
        emitHere("key_up", { key: step.key, action: "key_tap" });
        break;
      case "combo_press":
        for (const k of step.keys!) heldSim.add(k);
        emitHere("combo_press", { keys: [...step.keys!] });
        break;
      case "combo_release":
        for (const k of step.keys!) heldSim.delete(k);
        emitHere("combo_release", { keys: [...step.keys!] });
        break;
      case "mouse_down": case "mouse_up": case "mouse_click":
        emitHere(step.action, { button: step.button });
        break;
      case "wheel":
        emitHere("wheel", { deltaY: step.deltaY });
        break;
      default:
        break; // delay handled by cursor movement
    }
  }

  /**
   * Deterministic expansion: returns timestamped events where `delay`
   * steps advance the clock. With `isMacroReplace`, a synthetic key-up for
   * the trigger key leads the sequence (the trigger press is replaced,
   * not augmented). Local held-key simulation only; engine state (locks)
   * is updated for pressAndLock steps.
   */
  schedule(
    input: unknown,
    opts: { startAtMs?: number; triggerKey?: string } = {},
  ): { events: MacroEventV11[]; endAtMs: number; durationMs: number; stepsExecuted: number } {
    const { stepsRaw, isMacroReplace, pressAndLock } = macroInputOf(input);
    const steps = normalizeMacroSteps(stepsRaw, this.limits);
    this.expandedCount(steps);
    const out: MacroEventV11[] = [];
    const heldSim = new Set<string>([...this.held]);
    let cursor = opts.startAtMs ?? 0;
    const start = cursor;
    let executed = 0;

    if (isMacroReplace && opts.triggerKey) {
      const tk = normalizeKeyName(opts.triggerKey);
      heldSim.delete(tk);
      const saved = this.held; this.held = heldSim;
      out.push(this.emit("key_up", cursor, { key: tk }));
      this.held = saved;
    }

    for (const step of steps) {
      const stepDelay = step.action === "delay" ? (step.delayMs ?? 0) : 0;
      const reps = step.repeats ?? 1;
      for (let r = 0; r < reps; r++) {
        if (step.action === "delay") {
          cursor += stepDelay;
        } else {
          if (step.turboMs !== undefined && r > 0) cursor += step.turboMs;
          this.applyStepSync(step, cursor, out, heldSim);
          if (step.pressAndLock && step.key) this.lockedKeysSet.add(step.key);
        }
        executed++;
        if (executed > this.limits.maxExpandedSteps) {
          throw new MacroLimitError(`macro exceeds maxExpandedSteps ${this.limits.maxExpandedSteps}`);
        }
      }
    }
    if (pressAndLock && opts.triggerKey) this.lockedKeysSet.add(normalizeKeyName(opts.triggerKey));
    return { events: out, endAtMs: cursor, durationMs: cursor - start, stepsExecuted: executed };
  }

  /** Synchronous alias of `schedule()`. */
  execute(input: unknown, opts: { startAtMs?: number; triggerKey?: string } = {}): ReturnType<MacroComboEngine["schedule"]> {
    return this.schedule(input, opts);
  }

  private applyStepLive(step: MacroStepV11, atMs: number, out: MacroEventV11[]): void {
    switch (step.action) {
      case "key_down": this.held.add(step.key!); out.push(this.emit("key_down", atMs, { key: step.key })); break;
      case "key_up": this.held.delete(step.key!); out.push(this.emit("key_up", atMs, { key: step.key })); break;
      case "key_tap":
        out.push(this.emit("key_down", atMs, { key: step.key, action: "key_tap" }));
        out.push(this.emit("key_up", atMs, { key: step.key, action: "key_tap" }));
        break;
      case "combo_press":
        for (const k of step.keys!) this.held.add(k);
        out.push(this.emit("combo_press", atMs, { keys: [...step.keys!] }));
        break;
      case "combo_release":
        for (const k of step.keys!) this.held.delete(k);
        out.push(this.emit("combo_release", atMs, { keys: [...step.keys!] }));
        break;
      case "mouse_down": case "mouse_up": case "mouse_click":
        out.push(this.emit(step.action, atMs, { button: step.button }));
        break;
      case "wheel":
        out.push(this.emit("wheel", atMs, { deltaY: step.deltaY }));
        break;
      default: break;
    }
  }

  private releaseHeldLive(atMs: number, out: MacroEventV11[]): void {
    const keys = [...this.held].reverse();
    for (const k of keys) {
      this.held.delete(k);
      out.push(this.emit("key_up", atMs, { key: k }));
    }
  }

  /** Cancel the current run/turbo; held keys are released by the run loop. */
  abort(reason = "abort"): void {
    this.abortFlag = true;
    this.abortReason = reason;
  }

  /** Cancel-on-blur: abort and immediately release macro-held keys. */
  handleBlur(): MacroEventV11[] {
    this.abort("blur");
    const out: MacroEventV11[] = [];
    this.releaseHeldLive(this.nowFn(), out);
    return out;
  }
  cancelOnBlur(): MacroEventV11[] { return this.handleBlur(); }

  /**
   * Execute a macro asynchronously, sleeping `delayMs`/`turboMs` between
   * steps through the injected sleeper. Aborts (AbortSignal, `abort()`,
   * or `handleBlur()`) stop execution at the next step boundary and
   * release keys the macro still holds.
   */
  async run(
    input: unknown,
    opts: { triggerKey?: string; signal?: AbortSignal } = {},
  ): Promise<MacroRunResult> {
    const { stepsRaw, isMacroReplace } = macroInputOf(input);
    const steps = normalizeMacroSteps(stepsRaw, this.limits);
    this.expandedCount(steps);
    const started = this.nowFn();
    const out: MacroEventV11[] = [];
    let replacedTrigger = false;
    let executed = 0;
    this.abortFlag = false;
    this.abortReason = null;

    const isAborted = (): boolean => this.abortFlag || !!opts.signal?.aborted;

    if (isMacroReplace && opts.triggerKey) {
      const tk = normalizeKeyName(opts.triggerKey);
      if (this.held.has(tk)) {
        this.held.delete(tk);
        out.push(this.emit("key_up", this.nowFn(), { key: tk }));
        replacedTrigger = true;
      }
    }

    outer:
    for (const step of steps) {
      if (isAborted()) break;
      const reps = step.repeats ?? 1;
      for (let r = 0; r < reps; r++) {
        if (isAborted()) break outer;
        if (step.action === "delay") {
          const d = step.delayMs ?? 0;
          if (d > 0) await this.sleepFn(d);
          if (isAborted()) break outer;
        } else {
          if (step.turboMs !== undefined && r > 0 && step.turboMs > 0) {
            await this.sleepFn(step.turboMs);
            if (isAborted()) break outer;
          }
          this.applyStepLive(step, this.nowFn(), out);
          if (step.pressAndLock && step.key) this.lockedKeysSet.add(step.key);
        }
        executed++;
        if (executed > this.limits.maxExpandedSteps) {
          this.releaseHeldLive(this.nowFn(), out);
          throw new MacroLimitError(`macro exceeds maxExpandedSteps ${this.limits.maxExpandedSteps}`);
        }
      }
    }

    const aborted = isAborted();
    if (aborted) this.releaseHeldLive(this.nowFn(), out);
    return {
      events: out,
      aborted,
      abortReason: aborted ? (this.abortReason ?? "signal") : null,
      replacedTrigger,
      durationMs: this.nowFn() - started,
      stepsExecuted: executed,
    };
  }

  /**
   * Turbo auto-repeat: tap `key` every `intervalMs` until aborted or
   * `maxRepeats` taps (hard-capped) have fired. The returned promise
   * resolves with the emitted events; call `handle.stop()` / engine
   * `abort()` / blur to end it.
   */
  turboTap(
    key: string,
    opts: { intervalMs?: number; maxRepeats?: number; signal?: AbortSignal } = {},
  ): { promise: Promise<MacroEventV11[]>; stop: () => void } {
    const canonical = normalizeKeyName(key);
    const intervalMs = opts.intervalMs ?? 100;
    requireFinite("turbo intervalMs", intervalMs);
    if (intervalMs < 0) throw new RangeError(`turbo intervalMs must be >= 0, got ${intervalMs}`);
    const cap = opts.maxRepeats ?? 1000;
    if (!Number.isInteger(cap) || cap < 1 || cap > this.limits.maxExpandedSteps) {
      throw new MacroLimitError(`turbo maxRepeats must be an integer in 1..${this.limits.maxExpandedSteps}, got ${String(opts.maxRepeats)}`);
    }
    let stopped = false;
    const stop = (): void => { stopped = true; };
    const promise = (async (): Promise<MacroEventV11[]> => {
      const out: MacroEventV11[] = [];
      for (let i = 0; i < cap; i++) {
        if (stopped || this.abortFlag || opts.signal?.aborted) break;
        const t = this.nowFn();
        out.push(this.emit("key_down", t, { key: canonical, action: "key_tap" }));
        out.push(this.emit("key_up", t, { key: canonical, action: "key_tap" }));
        if (i + 1 >= cap) break;
        if (intervalMs > 0) await this.sleepFn(intervalMs);
      }
      return out;
    })();
    return { promise, stop };
  }

  /**
   * Toggle a `pressAndLock` latch: first call presses+locks the key (stays
   * down after the triggering macro), next call releases it.
   */
  togglePressAndLock(key: string): { locked: boolean; events: MacroEventV11[] } {
    const canonical = normalizeKeyName(key);
    const t = this.nowFn();
    const events: MacroEventV11[] = [];
    if (this.lockedKeysSet.has(canonical)) {
      this.lockedKeysSet.delete(canonical);
      this.held.delete(canonical);
      events.push(this.emit("key_up", t, { key: canonical }));
      return { locked: false, events };
    }
    this.lockedKeysSet.add(canonical);
    this.held.add(canonical);
    events.push(this.emit("key_down", t, { key: canonical }));
    return { locked: true, events };
  }

  drainEvents(): MacroEventV11[] {
    const out = this.eventsLog;
    this.eventsLog = [];
    return out;
  }

  resetState(clearSeq = false): void {
    this.held.clear();
    this.lockedKeysSet.clear();
    this.abortFlag = false;
    this.abortReason = null;
    this.eventsLog = [];
    if (clearSeq) this.kseqCounter = 0;
  }
}

// ---------------------------------------------------------------------------
// 4b. MultiTouchDispatcher — contact tracking + pinch/centroid summaries
// ---------------------------------------------------------------------------

export type TouchPhaseV11 = "start" | "move" | "end" | "cancel";

export interface MultiTouchPointV11 {
  id: number;
  x: number; // 0..32767
  y: number; // 0..32767
  nx: number; // 0..1
  ny: number; // 0..1
  phase: TouchPhaseV11;
  pressure: number; // 0..1
}

export interface MultiTouchEventV11 {
  kind: "touch_event";
  points: MultiTouchPointV11[];
}

export interface TouchDispatchResult {
  event: MultiTouchEventV11;
  activeContacts: MultiTouchPointV11[];
  activeCount: number;
  centroid: { nx: number; ny: number } | null;
  pinch: { distance: number; scale: number | null } | null;
}

const TOUCH_PHASE_ALIASES: Record<string, TouchPhaseV11> = {
  start: "start", down: "start", began: "start", begin: "start", touchdown: "start",
  move: "move", moved: "move", drag: "move",
  end: "end", up: "end", ended: "end", touchup: "end",
  cancel: "cancel", cancelled: "cancel", canceled: "cancel",
};

export function normalizeTouchPhase(raw: unknown, path = "phase"): TouchPhaseV11 {
  const p = TOUCH_PHASE_ALIASES[String(raw).toLowerCase()];
  if (!p) throw new RangeError(`${path} must be start|move|end|cancel, got ${String(raw)}`);
  return p;
}

export function normalizeMultiTouchPoint(
  raw: unknown,
  opts: { coordinateSpace?: "normalized" | "absolute32767" | "auto" } = {},
  path = "point",
): MultiTouchPointV11 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError(`${path} must be an object`);
  const o = raw as Record<string, unknown>;
  const id = o.id ?? o.pointerId;
  if (!Number.isInteger(id) || (id as number) < 0) {
    throw new RangeError(`${path}.id must be an integer >= 0, got ${String(id)}`);
  }
  if (typeof o.x !== "number" || typeof o.y !== "number") {
    throw new TypeError(`${path} requires numeric x and y`);
  }
  const space = opts.coordinateSpace ?? (o.coordinateSpace as string) ?? "auto";
  const cx = resolveCoord(`${path}.x`, o.x, o.y, space);
  const cy = resolveCoord(`${path}.y`, o.y, o.x, space);
  const phase = normalizeTouchPhase(o.phase ?? (o.action as unknown), `${path}.phase`);
  const pressureRaw = (o.pressure ?? (phase === "end" || phase === "cancel" ? 0 : 1)) as number;
  requireFinite(`${path}.pressure`, pressureRaw);
  if (pressureRaw < 0 || pressureRaw > 1) {
    throw new RangeError(`${path}.pressure must be within 0..1, got ${pressureRaw}`);
  }
  return { id: id as number, x: cx.abs, y: cy.abs, nx: cx.norm, ny: cy.norm, phase, pressure: pressureRaw };
}

/** Validate + normalize a whole `MultiTouchEvent` payload (no state). */
export function normalizeMultiTouchEvent(
  raw: unknown,
  opts: { coordinateSpace?: "normalized" | "absolute32767" | "auto"; maxPoints?: number } = {},
): MultiTouchEventV11 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError("multi-touch event must be an object");
  const o = raw as Record<string, unknown>;
  const pointsRaw = o.points as unknown[] | undefined;
  if (!Array.isArray(pointsRaw) || pointsRaw.length === 0) {
    throw new TypeError("multi-touch event requires a non-empty points array");
  }
  const maxPoints = opts.maxPoints ?? 10;
  if (pointsRaw.length > maxPoints) {
    throw new RangeError(`multi-touch event has ${pointsRaw.length} points, max is ${maxPoints}`);
  }
  const points = pointsRaw.map((p, i) => normalizeMultiTouchPoint(p, opts, `points[${i}]`));
  const seen = new Set<number>();
  for (const p of points) {
    if (seen.has(p.id)) throw new RangeError(`duplicate contact id ${p.id} in one multi-touch event`);
    seen.add(p.id);
  }
  return { kind: "touch_event", points };
}

/**
 * Stateful multi-touch dispatcher. Enforces the contact lifecycle:
 * `start` only for inactive ids, `move`/`end`/`cancel` only for active
 * ids; `end`/`cancel` remove the contact cleanly. Summarizes the active
 * set (centroid + two-finger pinch scale vs the previous frame).
 */
export class MultiTouchDispatcher {
  private readonly maxContacts: number;
  private readonly space: "normalized" | "absolute32767" | "auto";
  private active = new Map<number, MultiTouchPointV11>();
  private prevPinchDistance: number | null = null;

  constructor(opts: { maxContacts?: number; coordinateSpace?: "normalized" | "absolute32767" | "auto" } = {}) {
    this.maxContacts = opts.maxContacts ?? 10;
    if (!Number.isInteger(this.maxContacts) || this.maxContacts < 1) {
      throw new RangeError(`maxContacts must be an integer >= 1, got ${String(opts.maxContacts)}`);
    }
    this.space = opts.coordinateSpace ?? "auto";
  }

  get activeCount(): number { return this.active.size; }
  activeIds(): number[] { return [...this.active.keys()]; }
  activeContacts(): MultiTouchPointV11[] {
    return [...this.active.values()].map((p) => ({ ...p, phase: p.phase }));
  }
  getContact(id: number): MultiTouchPointV11 | null {
    const p = this.active.get(id);
    return p ? { ...p } : null;
  }

  dispatch(raw: unknown): TouchDispatchResult {
    const event = normalizeMultiTouchEvent(raw, { coordinateSpace: this.space, maxPoints: this.maxContacts });
    // Validate the whole batch against current state before applying any.
    for (const p of event.points) {
      const isActive = this.active.has(p.id);
      if (p.phase === "start" && isActive) {
        throw new RangeError(`touch start for already-active contact id ${p.id}`);
      }
      if (p.phase !== "start" && !isActive) {
        throw new RangeError(`touch ${p.phase} for unknown contact id ${p.id}`);
      }
    }
    const startCount = event.points.filter((p) => p.phase === "start").length;
    if (this.active.size + startCount > this.maxContacts) {
      throw new RangeError(`touch contacts would exceed maxContacts ${this.maxContacts}`);
    }
    for (const p of event.points) {
      if (p.phase === "end" || p.phase === "cancel") this.active.delete(p.id);
      else this.active.set(p.id, { ...p });
    }

    const contacts = this.activeContacts();
    let centroid: TouchDispatchResult["centroid"] = null;
    if (contacts.length > 0) {
      centroid = {
        nx: contacts.reduce((s, p) => s + p.nx, 0) / contacts.length,
        ny: contacts.reduce((s, p) => s + p.ny, 0) / contacts.length,
      };
    }
    let pinch: TouchDispatchResult["pinch"] = null;
    if (contacts.length === 2) {
      const [a, b] = contacts as [MultiTouchPointV11, MultiTouchPointV11];
      const distance = Math.hypot(a.nx - b.nx, a.ny - b.ny);
      pinch = {
        distance,
        scale: this.prevPinchDistance !== null && this.prevPinchDistance > 0 ? distance / this.prevPinchDistance : null,
      };
      this.prevPinchDistance = distance;
    } else {
      this.prevPinchDistance = null;
    }

    return { event, activeContacts: contacts, activeCount: contacts.length, centroid, pinch };
  }

  /** Cancel every active contact (returns the synthesized cancel points). */
  releaseAll(): MultiTouchPointV11[] {
    const cancels: MultiTouchPointV11[] = [...this.active.values()].map((p) => ({
      ...p, phase: "cancel" as const, pressure: 0,
    }));
    this.active.clear();
    this.prevPinchDistance = null;
    return cancels;
  }

  reset(): void {
    this.active.clear();
    this.prevPinchDistance = null;
  }
}

// ---------------------------------------------------------------------------
// 4c. VKPlan validation/normalization (Android keymapping plans)
// ---------------------------------------------------------------------------

export type VkType =
  | "single_key" | "direction_swipehold" | "directional_mouse_scroll"
  | "macro_sequence" | "combo" | "joystick" | "wheel" | "collection_wheel" | "mouse_buttons";

export interface VkKeyRef { label: string; androidCode?: number; hidUsage?: number }

export interface VkKeyV11 {
  type: VkType;
  label: string;
  displayName: string;
  description: string;
  icon: {
    position: { layout: "global"; relX: number; relY: number };
    radius: number;
    visibility: boolean;
  };
  extra?: {
    pressCanBeDragged?: boolean;
    pressAndLock?: boolean;
    sensitivity?: number;
    movable?: boolean;
    turboMs?: number;
    combo?: VkKeyRef[];
    macro?: MacroStepV11[];
    isMacroReplace?: boolean;
  };
}

export interface VkPlanV11 {
  name: string;
  source: string;
  platform?: "win" | "mac" | "linux" | "cloudpc";
  version?: number;
  virtualKeys: VkKeyV11[];
}

export type VKPlanV11 = VkPlanV11;

const VK_TYPE_ALIASES: Record<string, VkType> = {
  single_key: "single_key", direction_swipehold: "direction_swipehold",
  directional_mouse_scroll: "directional_mouse_scroll",
  macro_sequence: "macro_sequence", macro_key: "macro_sequence", macro: "macro_sequence",
  combo: "combo", combined_key: "combo", combined: "combo",
  joystick: "joystick", wheel: "wheel", collection_wheel: "collection_wheel",
  mouse_buttons: "mouse_buttons",
};

const VK_PLATFORMS = ["win", "mac", "linux", "cloudpc"];

function vkBool(v: unknown, path: string): boolean {
  if (typeof v !== "boolean") throw new TypeError(`${path} must be a boolean, got ${typeof v}`);
  return v;
}

function vkNumber(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new TypeError(`${path} must be a finite number, got ${String(v)}`);
  return v;
}

function normalizeVkKey(raw: unknown, path: string): VkKeyV11 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError(`${path} must be an object`);
  const o = raw as Record<string, unknown>;
  const typeRaw = String(o.type ?? "");
  const type = VK_TYPE_ALIASES[typeRaw.toLowerCase()];
  if (!type) throw new RangeError(`${path}.type is unknown: ${typeRaw} (expected one of ${Object.keys(VK_TYPE_ALIASES).join(", ")})`);

  const label = o.label ?? "";
  if (typeof label !== "string") throw new TypeError(`${path}.label must be a string`);
  const displayName = (o.display_name ?? o.displayName ?? "") as unknown;
  if (typeof displayName !== "string") throw new TypeError(`${path}.display_name must be a string`);
  const description = (o.description ?? "") as unknown;
  if (typeof description !== "string") throw new TypeError(`${path}.description must be a string`);

  // Icon (position in percent of screen, radius in px-ish units).
  const iconRaw = (o.icon ?? {}) as Record<string, unknown>;
  const posRaw = ((iconRaw.position ?? {}) as Record<string, unknown>);
  const relX = vkNumber(posRaw.rel_x ?? posRaw.relX ?? 0, `${path}.icon.position.rel_x`);
  const relY = vkNumber(posRaw.rel_y ?? posRaw.relY ?? 0, `${path}.icon.position.rel_y`);
  if (relX < 0 || relX > 100) throw new RangeError(`${path}.icon.position.rel_x must be within 0..100, got ${relX}`);
  if (relY < 0 || relY > 100) throw new RangeError(`${path}.icon.position.rel_y must be within 0..100, got ${relY}`);
  const layout = posRaw.layout ?? "global";
  if (layout !== "global") throw new RangeError(`${path}.icon.position.layout must be "global", got ${String(layout)}`);
  const radius = vkNumber(iconRaw.radius ?? 18, `${path}.icon.radius`);
  if (radius <= 0 || radius > 500) throw new RangeError(`${path}.icon.radius must be within (0, 500], got ${radius}`);
  const visibility = iconRaw.visibility === undefined ? true : vkBool(iconRaw.visibility, `${path}.icon.visibility`);

  const key: VkKeyV11 = {
    type,
    label,
    displayName,
    description,
    icon: { position: { layout: "global", relX, relY }, radius, visibility },
  };

  if (o.extra !== undefined) {
    if (!o.extra || typeof o.extra !== "object" || Array.isArray(o.extra)) {
      throw new TypeError(`${path}.extra must be an object`);
    }
    const ex = o.extra as Record<string, unknown>;
    const extra: NonNullable<VkKeyV11["extra"]> = {};
    const dragged = ex.press_can_be_dragged ?? ex.pressCanBeDragged;
    if (dragged !== undefined) extra.pressCanBeDragged = vkBool(dragged, `${path}.extra.press_can_be_dragged`);
    const lock = ex.press_and_lock ?? ex.pressAndLock;
    if (lock !== undefined) extra.pressAndLock = vkBool(lock, `${path}.extra.press_and_lock`);
    if (ex.sensitivity !== undefined) {
      const s = vkNumber(ex.sensitivity, `${path}.extra.sensitivity`);
      if (s < 0) throw new RangeError(`${path}.extra.sensitivity must be >= 0, got ${s}`);
      extra.sensitivity = s;
    }
    if (ex.movable !== undefined) extra.movable = vkBool(ex.movable, `${path}.extra.movable`);
    const turbo = ex.turboMs ?? ex.turbo_ms;
    if (turbo !== undefined) {
      const tnum = vkNumber(turbo, `${path}.extra.turboMs`);
      if (tnum < 0) throw new RangeError(`${path}.extra.turboMs must be >= 0, got ${tnum}`);
      extra.turboMs = tnum;
    }
    if (ex.isMacroReplace !== undefined) extra.isMacroReplace = vkBool(ex.isMacroReplace, `${path}.extra.isMacroReplace`);
    if (ex.is_macro_replace !== undefined) extra.isMacroReplace = vkBool(ex.is_macro_replace, `${path}.extra.is_macro_replace`);
    const comboRaw = ex.combo ?? ex.keys;
    if (comboRaw !== undefined) {
      extra.combo = keyListOf(comboRaw, `${path}.extra.combo`).map((labelStr) => ({ label: labelStr }));
    }
    const macroRaw = ex.macro ?? ex.macro_sequence ?? ex.steps;
    if (macroRaw !== undefined) {
      try {
        extra.macro = normalizeMacroSteps(macroRaw);
      } catch (err) {
        throw new TypeError(`${path}.extra.macro: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    key.extra = extra;
  }
  return key;
}

/**
 * Validate + normalize one VKPlan. Accepts the shipped Android asset shape
 * (`{config_info:{name,source}, virtual_keys:[{type,label,display_name,
 * icon:{position:{layout,rel_x,rel_y},radius,visibility},extra}]}`), the
 * camelCase v11 shape, or a single-element array wrapping either.
 */
export function normalizeVkPlan(raw: unknown): VkPlanV11 {
  let planRaw: unknown = raw;
  if (Array.isArray(raw)) {
    if (raw.length !== 1) throw new TypeError(`VKPlan array asset must contain exactly one plan, got ${raw.length}`);
    planRaw = raw[0];
  }
  if (!planRaw || typeof planRaw !== "object" || Array.isArray(planRaw)) {
    throw new TypeError("VKPlan must be an object");
  }
  const o = planRaw as Record<string, unknown>;
  const info = (o.config_info ?? o.configInfo ?? o.info ?? {}) as Record<string, unknown>;
  const name = (o.name ?? info.name) as unknown;
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError("VKPlan requires a non-empty name (config_info.name)");
  }
  const source = (o.source ?? info.source ?? "") as unknown;
  if (typeof source !== "string") throw new TypeError("VKPlan source must be a string");

  const keysRaw = (o.virtual_keys ?? o.virtualKeys) as unknown;
  if (!Array.isArray(keysRaw)) throw new TypeError("VKPlan requires a virtual_keys/virtualKeys array");
  const virtualKeys = keysRaw.map((k, i) => normalizeVkKey(k, `virtualKeys[${i}]`));

  const plan: VkPlanV11 = { name, source, virtualKeys };
  if (o.platform !== undefined) {
    const p = String(o.platform).toLowerCase();
    if (!VK_PLATFORMS.includes(p)) throw new RangeError(`VKPlan platform must be one of ${VK_PLATFORMS.join("/")}, got ${String(o.platform)}`);
    plan.platform = p as VkPlanV11["platform"];
  }
  if (o.version !== undefined) {
    const v = vkNumber(o.version, "VKPlan.version");
    if (v < 0) throw new RangeError(`VKPlan.version must be >= 0, got ${v}`);
    plan.version = v;
  }
  return plan;
}

/** Validate + normalize an array asset of VKPlans (the shipped shape). */
export function normalizeVkPlans(raw: unknown): VkPlanV11[] {
  if (!Array.isArray(raw)) throw new TypeError("VKPlan asset must be an array of plans");
  return raw.map((p, i) => {
    try {
      // Single-plan path without the 1-element-array unwrap restriction.
      return normalizeVkPlan(p);
    } catch (err) {
      throw err instanceof Error ? new TypeError(`plans[${i}]: ${err.message}`) : err;
    }
  });
}

/** Alias emphasizing validation semantics (throws on any malformed plan). */
export function validateVkPlan(raw: unknown): VkPlanV11 {
  return normalizeVkPlan(raw);
}
