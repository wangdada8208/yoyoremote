/**
 * YoYoRemote v8 — Hardware Cursor Shape Channel, 4-Mode Input/Touch Engine,
 * Stuck-Key Auto-Release Guard, and Gamepad Rumble Dispatcher.
 *
 * Clean-room synthesis of the v8 evidence:
 *  - `.re/evidence/v8/04-renderer-ipc-ui.md` §2.4/§4.2: remote custom-cursor
 *    pipeline (`CursorShape`, cache retention + arrow fallback), three UU
 *    mouse modes, capture-owner arbitration.
 *  - `.re/evidence/v8/06-drivers-audio-hw.md` §2.4/§4.3: VHF HID report
 *    unions (keyboard 6KRO, relative/absolute pointers), release-on-close
 *    synthesis so a crashed host process cannot leave stuck keys/buttons,
 *    ViGEm gamepad rumble feedback.
 *  - `.re/evidence/v8/09-android-touch-keymapping.md` §2.4/§2.6/§4.2: the
 *    four peer-gated touch/mouse abilities (`pad_touch`, `virtual_mouse`,
 *    `simulate_mouse`, `smart_mouse`) and their gesture semantics.
 *
 * Wire contracts reused byte-for-byte from the frozen protocol:
 *  - `FrameType.CURSOR_SHAPE = 11` via `encodeCursorShapeFrame`
 *    (payload `[u32 shapeId][u16 hotX][u16 hotY][u8 format][u8 systemId][data]`,
 *    format 0=rgba / 1=deflate-rgba / 2=hidden / 3=system).
 *  - `input.mouse_mode` / `cursor.shape.meta` v8 control messages.
 *  - `gamepad.rumble` v7 control message (slots 0..3).
 *
 * No UU names, strings, assets, or protocols are copied; every identifier
 * and behaviour below is YoYoRemote-original.
 */
import { deflateRawSync } from "node:zlib";
import {
  CursorFormat,
  encodeCursorShapeFrame,
  decodeCursorShapeFrame,
  decodeMediaFrame,
  type DecodedCursorShape,
} from "../../protocol/src/frame.ts";
import type {
  InputEvent,
  KeyEvent,
  MouseButtonEvent,
  MouseMoveEvent,
  MouseWheelEvent,
} from "../../protocol/src/types.ts";
import {
  isInputMouseModeMsg,
  type CursorShapeMetaMsg,
  type InputMouseModeMsg,
  type V8CursorFormat,
  type V8MouseMode,
} from "../../protocol/src/v8-types.ts";
import type { GamepadRumbleMsg } from "../../protocol/src/v7-types.ts";

// ---------------------------------------------------------------------------
// Shared little helpers
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function requireFinite(name: string, v: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new TypeError(`${name} must be a finite number, got ${String(v)}`);
  }
  return v;
}

function isU16(v: number): boolean {
  return Number.isInteger(v) && v >= 0 && v <= 0xffff;
}

function isU32(v: number): boolean {
  return Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
}

// ---------------------------------------------------------------------------
// 1. CursorShapeChannel — hardware cursor shapes with an LRU pixel cache
// ---------------------------------------------------------------------------

/** Canonical content tags mixed into the shape hash (wire-format independent). */
const CURSOR_KIND_PIXELS = 10;
const CURSOR_KIND_HIDDEN = 2;
const CURSOR_KIND_SYSTEM = 3;

export type CursorShapeFormatInput = V8CursorFormat | number;

/** Map a v8 format name ("rgba" | "deflate-rgba" | "hidden" | "system") or a
 *  numeric `CursorFormat` value to the numeric wire format byte. */
export function cursorFormatToWire(format: CursorShapeFormatInput): number {
  if (typeof format === "number") {
    if (
      format === CursorFormat.RGBA ||
      format === CursorFormat.DEFLATE_RGBA ||
      format === CursorFormat.HIDDEN ||
      format === CursorFormat.SYSTEM
    ) {
      return format;
    }
    throw new Error(`unknown cursor format: ${format}`);
  }
  switch (format) {
    case "rgba":
      return CursorFormat.RGBA;
    case "deflate-rgba":
      return CursorFormat.DEFLATE_RGBA;
    case "hidden":
      return CursorFormat.HIDDEN;
    case "system":
      return CursorFormat.SYSTEM;
    default:
      throw new Error(`unknown cursor format: ${String(format)}`);
  }
}

/** Map a numeric wire format byte back to its v8 format name. */
export function cursorFormatToName(wire: number): V8CursorFormat {
  switch (wire) {
    case CursorFormat.RGBA:
      return "rgba";
    case CursorFormat.DEFLATE_RGBA:
      return "deflate-rgba";
    case CursorFormat.HIDDEN:
      return "hidden";
    case CursorFormat.SYSTEM:
      return "system";
    default:
      throw new Error(`unknown cursor wire format: ${wire}`);
  }
}

/**
 * One host cursor shape as observed by the agent.
 *
 * `pixels` is always the RAW RGBA8888 rect (`width*height*4` bytes) for the
 * pixel-carrying formats (`rgba` / `deflate-rgba`); the channel decides the
 * actual wire encoding (a `deflate-rgba` request falls back to raw RGBA when
 * deflating would not shrink the bytes). `hidden`/`system` carry no pixels.
 */
export interface CursorShapeInput {
  format: CursorShapeFormatInput;
  width: number;
  height: number;
  hotX: number;
  hotY: number;
  /** OS system cursor id (format `system`); u8 on the wire. */
  systemCursorId?: number;
  /** Raw RGBA8888 bytes for `rgba`/`deflate-rgba`; must be absent/empty otherwise. */
  pixels?: Uint8Array;
}

function cursorKindOf(wire: number): number {
  if (wire === CursorFormat.HIDDEN) return CURSOR_KIND_HIDDEN;
  if (wire === CursorFormat.SYSTEM) return CURSOR_KIND_SYSTEM;
  return CURSOR_KIND_PIXELS;
}

/**
 * Stable content hash -> `shapeId`.
 *
 * FNV-1a 32 over a canonical content tuple: kind tag, width/height (u32 BE),
 * hotspot (u16 BE), system cursor id (u8, system shapes only), then the raw
 * pixel bytes. Requesting `rgba` vs `deflate-rgba` for identical pixels
 * yields the SAME id (compression is a wire choice, not content), so the
 * controller cache key is encoding-independent.
 */
export function computeCursorShapeId(shape: CursorShapeInput): number {
  const wire = cursorFormatToWire(shape.format);
  let h = 0x811c9dc5;
  const mixByte = (b: number): void => {
    h ^= b & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  };
  const mixU32 = (v: number): void => {
    mixByte((v >>> 24) & 0xff);
    mixByte((v >>> 16) & 0xff);
    mixByte((v >>> 8) & 0xff);
    mixByte(v & 0xff);
  };
  const mixU16 = (v: number): void => {
    mixByte((v >>> 8) & 0xff);
    mixByte(v & 0xff);
  };
  mixByte(cursorKindOf(wire));
  mixU32(shape.width >>> 0);
  mixU32(shape.height >>> 0);
  mixU16(shape.hotX & 0xffff);
  mixU16(shape.hotY & 0xffff);
  mixByte(wire === CursorFormat.SYSTEM ? (shape.systemCursorId ?? 0) & 0xff : 0);
  const pixels = shape.pixels ?? new Uint8Array(0);
  for (let i = 0; i < pixels.length; i++) {
    h ^= pixels[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export interface CursorShapeChannelOptions {
  roomId: string;
  /** LRU capacity in shapes (default 32, >= 1). */
  capacity?: number;
  /** Clock for frame timestamps, epoch ms (default `Date.now`). */
  now?: () => number;
}

export interface CursorShapeCacheEntry {
  shapeId: number;
  /** Actual wire encoding name chosen for this shape. */
  format: V8CursorFormat;
  wireFormat: number;
  width: number;
  height: number;
  hotX: number;
  hotY: number;
  systemCursorId: number;
  /** Raw RGBA8888 pixels (pixel shapes) or null (hidden/system). */
  pixels: Uint8Array | null;
}

export interface CursorShapeUpdateResult {
  shapeId: number;
  /** True when the shape's pixels were already in the LRU cache. */
  cacheHit: boolean;
  /** True when this shape differs from the previously active shape. */
  changed: boolean;
  /** Full `CURSOR_SHAPE` binary frame on a cache miss + change, else null
   *  (repeated/reactivated shapes only need the tiny meta reference). */
  frame: Buffer | null;
  /** Always present: the tiny `cursor.shape.meta` reference for this shape. */
  meta: CursorShapeMetaMsg;
  /** v8 format name of the actual wire encoding. */
  format: V8CursorFormat;
  /** Numeric `CursorFormat` of the actual wire encoding. */
  wireFormat: number;
}

export interface CursorShapeCacheStats {
  capacity: number;
  size: number;
  hits: number;
  misses: number;
  evictions: number;
  framesEmitted: number;
  activeShapeId: number | null;
}

/**
 * Tracks the host's active cursor shape and streams shape updates.
 *
 * Semantics (mirroring the observed UU cache-retention behaviour):
 *  - First sighting of a shape: cache miss -> emit a full `CURSOR_SHAPE`
 *    binary frame via `encodeCursorShapeFrame` and remember the pixels.
 *  - Shape already cached (still active, or returning after another shape):
 *    cache hit -> `frame: null`; the caller sends only `meta`
 *    (`cursor.shape.meta`, a few dozen bytes) referencing `shapeId`.
 *  - Repeating the currently active shape: `changed: false`, no frame.
 *  - LRU eviction drops the least-recently-used shape (hits refresh recency);
 *    an evicted shape is a miss again when it returns.
 */
export class CursorShapeChannel {
  readonly roomId: string;
  private readonly capacity: number;
  private readonly nowFn: () => number;
  private readonly cache = new Map<number, CursorShapeCacheEntry>();
  private active: CursorShapeCacheEntry | null = null;
  private seq = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private framesEmitted = 0;

  constructor(opts: CursorShapeChannelOptions) {
    if (!opts || typeof opts.roomId !== "string" || opts.roomId.length === 0) {
      throw new Error("CursorShapeChannel requires a non-empty roomId");
    }
    const capacity = opts.capacity ?? 32;
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`cursor cache capacity must be an integer >= 1, got ${String(capacity)}`);
    }
    this.roomId = opts.roomId;
    this.capacity = capacity;
    this.nowFn = opts.now ?? Date.now;
  }

  /** Currently active shape (survives LRU eviction of its cache entry). */
  get activeShape(): CursorShapeCacheEntry | null {
    return this.active ? { ...this.active } : null;
  }

  get activeShapeId(): number | null {
    return this.active ? this.active.shapeId : null;
  }

  get size(): number {
    return this.cache.size;
  }

  has(shapeId: number): boolean {
    return this.cache.has(shapeId >>> 0);
  }

  /** Look a shape up by id (previous-cache retention); does not affect recency. */
  peek(shapeId: number): CursorShapeCacheEntry | null {
    const e = this.cache.get(shapeId >>> 0);
    return e ? { ...e } : null;
  }

  stats(): CursorShapeCacheStats {
    return {
      capacity: this.capacity,
      size: this.cache.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      framesEmitted: this.framesEmitted,
      activeShapeId: this.activeShapeId,
    };
  }

  /** Drop every cached shape and the active reference; counters reset. */
  clear(): void {
    this.cache.clear();
    this.active = null;
    this.seq = 0;
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.framesEmitted = 0;
  }

  private metaFor(entry: CursorShapeCacheEntry): CursorShapeMetaMsg {
    const meta: CursorShapeMetaMsg = {
      v: 1,
      type: "cursor.shape.meta",
      roomId: this.roomId,
      shapeId: entry.shapeId,
      format: entry.format,
      width: entry.width,
      height: entry.height,
      hotX: entry.hotX,
      hotY: entry.hotY,
    };
    if (entry.wireFormat === CursorFormat.SYSTEM) meta.systemCursorId = entry.systemCursorId;
    return meta;
  }

  private touch(entry: CursorShapeCacheEntry): void {
    // Refresh LRU recency: re-insert at the MRU end.
    this.cache.delete(entry.shapeId);
    this.cache.set(entry.shapeId, entry);
  }

  /**
   * Observe the host cursor shape. Returns the meta reference always, and a
   * full binary frame only on a cache miss where the shape changed.
   * Throws on malformed shapes (nothing is cached in that case).
   */
  update(shape: CursorShapeInput): CursorShapeUpdateResult {
    const wire = cursorFormatToWire(shape.format);
    const { width, height, hotX, hotY } = shape;
    const systemCursorId = shape.systemCursorId ?? 0;
    const isPixel = wire === CursorFormat.RGBA || wire === CursorFormat.DEFLATE_RGBA;
    const pixels = shape.pixels ?? new Uint8Array(0);

    if (!isU32(width) || !isU32(height)) {
      throw new Error(`cursor dims out of u32 range: ${width}x${height}`);
    }
    if (!isU16(hotX) || !isU16(hotY)) {
      throw new Error(`cursor hotspot out of u16 range: hotX=${hotX} hotY=${hotY}`);
    }
    if (!Number.isInteger(systemCursorId) || systemCursorId < 0 || systemCursorId > 0xff) {
      throw new Error(`cursor systemCursorId ${systemCursorId} out of u8 range`);
    }
    if (isPixel) {
      if (width < 1 || height < 1) throw new Error(`pixel cursor dims must be >= 1: ${width}x${height}`);
      if (pixels.length !== width * height * 4) {
        throw new Error(`cursor pixels ${pixels.length} != ${width}*${height}*4 = ${width * height * 4}`);
      }
    } else if (pixels.length !== 0) {
      throw new Error(`cursor format ${wire} must carry no pixel bytes, got ${pixels.length}`);
    }

    const shapeId = computeCursorShapeId(shape);
    const changed = this.active === null || this.active.shapeId !== shapeId;

    const cached = this.cache.get(shapeId);
    if (cached) {
      this.hits++;
      this.touch(cached);
      this.active = cached;
      return {
        shapeId,
        cacheHit: true,
        changed,
        frame: null,
        meta: this.metaFor(cached),
        format: cached.format,
        wireFormat: cached.wireFormat,
      };
    }

    this.misses++;
    // Choose the actual wire encoding: an explicit deflate request (or a raw
    // request) — deflate only wins when it actually shrinks the payload.
    let wireFormat = wire;
    let wirePixels: Uint8Array = pixels;
    if (wire === CursorFormat.RGBA || wire === CursorFormat.DEFLATE_RGBA) {
      const wantsDeflate = wire === CursorFormat.DEFLATE_RGBA;
      if (wantsDeflate) {
        const deflated = deflateRawSync(pixels, { level: 6 });
        if (deflated.length < pixels.length) {
          wireFormat = CursorFormat.DEFLATE_RGBA;
          wirePixels = deflated;
        } else {
          wireFormat = CursorFormat.RGBA;
          wirePixels = pixels;
        }
      }
    } else {
      wirePixels = new Uint8Array(0);
    }

    const entry: CursorShapeCacheEntry = {
      shapeId,
      format: cursorFormatToName(wireFormat),
      wireFormat,
      width,
      height,
      hotX,
      hotY,
      systemCursorId: wireFormat === CursorFormat.SYSTEM ? systemCursorId : 0,
      pixels: isPixel ? new Uint8Array(pixels) : null,
    };

    let frame: Buffer | null = null;
    if (changed) {
      frame = encodeCursorShapeFrame({
        seq: this.seq++,
        timestampMs: this.nowFn(),
        roomId: this.roomId,
        cursorW: width,
        cursorH: height,
        shapeId,
        hotX,
        hotY,
        format: wireFormat,
        systemCursorId: entry.systemCursorId,
        pixels: wirePixels,
      });
      this.framesEmitted++;
    }

    this.cache.set(shapeId, entry);
    while (this.cache.size > this.capacity) {
      const oldest = this.cache.keys().next().value as number;
      this.cache.delete(oldest);
      this.evictions++;
    }
    this.active = entry;

    return {
      shapeId,
      cacheHit: false,
      changed,
      frame,
      meta: this.metaFor(entry),
      format: entry.format,
      wireFormat,
    };
  }
}

/** Decode a full `CURSOR_SHAPE` binary frame buffer; null when malformed. */
export function decodeCursorShapeBuffer(buf: Uint8Array): DecodedCursorShape | null {
  const frame = decodeMediaFrame(buf);
  if (!frame) return null;
  return decodeCursorShapeFrame(frame);
}

// ---------------------------------------------------------------------------
// 2. PressedStateGuard — stuck-key / stuck-button auto-release
// ---------------------------------------------------------------------------

/** Synthetic touch cancellation emitted by `PressedStateGuard.releaseAll`. */
export interface TouchCancelEvent {
  kind: "touch.cancel";
  pointerId: number;
  x: number;
  y: number;
}

/** Events a release-all synthesis can emit. */
export type SyntheticReleaseEvent = KeyEvent | MouseButtonEvent | TouchCancelEvent;

export interface PressedSnapshot {
  /** Held keyboard codes, in press order. */
  keys: string[];
  /** Held mouse buttons, in press order. */
  buttons: number[];
  /** Held touch pointer ids, in press order. */
  touches: number[];
}

export interface PressedStateGuardOptions {
  /** Max simultaneously tracked keys per client (default 64). */
  maxKeysPerClient?: number;
}

interface HeldKey {
  code: string;
  key: string;
  modifiers: KeyEvent["modifiers"];
}

interface HeldButton {
  button: number;
  x: number;
  y: number;
}

interface HeldTouch {
  pointerId: number;
  x: number;
  y: number;
}

interface ClientPressed {
  keys: Map<string, HeldKey>;
  buttons: Map<number, HeldButton>;
  touches: Map<number, HeldTouch>;
}

/**
 * Tracks every currently held key, mouse button, and touch pointer per
 * client, and synthesizes the matching release events on demand.
 *
 * `releaseAll(clientId)` (also exposed as the disconnect / focus-loss hooks)
 * emits, in order: `key.up` for every held key in REVERSE press order (so a
 * character is released before the Ctrl/Shift/Alt modifier that was pressed
 * before it — no stuck modifiers), then `mouse.up` per held button, then
 * `touch.cancel` per held pointer. State is cleared; a second call is a
 * no-op returning `[]`.
 */
export class PressedStateGuard {
  private readonly clients = new Map<string, ClientPressed>();
  private readonly maxKeys: number;

  constructor(opts?: PressedStateGuardOptions) {
    const maxKeys = opts?.maxKeysPerClient ?? 64;
    if (!Number.isInteger(maxKeys) || maxKeys < 1) {
      throw new Error(`maxKeysPerClient must be an integer >= 1, got ${String(maxKeys)}`);
    }
    this.maxKeys = maxKeys;
  }

  private ensure(clientId: string): ClientPressed {
    let c = this.clients.get(clientId);
    if (!c) {
      c = { keys: new Map(), buttons: new Map(), touches: new Map() };
      this.clients.set(clientId, c);
    }
    return c;
  }

  /** Track a keydown. Returns false only when the per-client key cap is
   *  already reached and this is a new key (extra usages are dropped,
   *  mirroring the observed 6KRO-union overflow policy). */
  noteKeyDown(clientId: string, event: KeyEvent): boolean {
    const c = this.ensure(clientId);
    const existing = c.keys.get(event.code);
    if (existing) {
      existing.key = event.key;
      existing.modifiers = { ...event.modifiers };
      return true;
    }
    if (c.keys.size >= this.maxKeys) return false;
    c.keys.set(event.code, { code: event.code, key: event.key, modifiers: { ...event.modifiers } });
    return true;
  }

  /** Track a keyup. Returns whether the key was tracked as held. */
  noteKeyUp(clientId: string, code: string): boolean {
    const c = this.clients.get(clientId);
    if (!c) return false;
    return c.keys.delete(code);
  }

  noteMouseDown(clientId: string, button: number, x: number, y: number): boolean {
    const c = this.ensure(clientId);
    c.buttons.set(button, { button, x, y });
    return true;
  }

  noteMouseUp(clientId: string, button: number): boolean {
    const c = this.clients.get(clientId);
    if (!c) return false;
    return c.buttons.delete(button);
  }

  noteTouchDown(clientId: string, pointerId: number, x: number, y: number): boolean {
    const c = this.ensure(clientId);
    c.touches.set(pointerId, { pointerId, x, y });
    return true;
  }

  noteTouchUp(clientId: string, pointerId: number): boolean {
    const c = this.clients.get(clientId);
    if (!c) return false;
    return c.touches.delete(pointerId);
  }

  /** Dispatch any protocol `InputEvent` into the tracker. Mouse moves update
   *  the stored position of held buttons (drag positions). */
  trackInputEvent(clientId: string, event: InputEvent): boolean {
    switch (event.kind) {
      case "key.down":
        return this.noteKeyDown(clientId, event);
      case "key.up":
        return this.noteKeyUp(clientId, event.code);
      case "mouse.down":
        return this.noteMouseDown(clientId, event.button, event.x, event.y);
      case "mouse.up":
        return this.noteMouseUp(clientId, event.button);
      case "mouse.move": {
        const c = this.clients.get(clientId);
        if (!c) return false;
        for (const b of c.buttons.values()) {
          b.x = event.x;
          b.y = event.y;
        }
        return c.buttons.size > 0;
      }
      case "mouse.wheel":
        return false;
      default:
        return false;
    }
  }

  isKeyPressed(clientId: string, code: string): boolean {
    return this.clients.get(clientId)?.keys.has(code) ?? false;
  }

  has(clientId: string): boolean {
    return this.clients.has(clientId);
  }

  get clientCount(): number {
    return this.clients.size;
  }

  snapshot(clientId: string): PressedSnapshot {
    const c = this.clients.get(clientId);
    if (!c) return { keys: [], buttons: [], touches: [] };
    return {
      keys: [...c.keys.keys()],
      buttons: [...c.buttons.keys()],
      touches: [...c.touches.keys()],
    };
  }

  /**
   * Emit synthetic releases for everything `clientId` still holds and clear
   * its state. Order: keys (reverse press order, modifiers pressed first are
   * therefore released last), then buttons, then touches (both reversed).
   */
  releaseAll(clientId: string): SyntheticReleaseEvent[] {
    const c = this.clients.get(clientId);
    if (!c) return [];
    this.clients.delete(clientId);
    const events: SyntheticReleaseEvent[] = [];
    const keys = [...c.keys.values()].reverse();
    for (const k of keys) {
      events.push({ kind: "key.up", code: k.code, key: k.key, modifiers: { ...k.modifiers } });
    }
    const buttons = [...c.buttons.values()].reverse();
    for (const b of buttons) {
      events.push({ kind: "mouse.up", button: b.button as MouseButtonEvent["button"], x: b.x, y: b.y });
    }
    const touches = [...c.touches.values()].reverse();
    for (const t of touches) {
      events.push({ kind: "touch.cancel", pointerId: t.pointerId, x: t.x, y: t.y });
    }
    return events;
  }

  /** Disconnect hook: identical to `releaseAll`. */
  handleDisconnect(clientId: string): SyntheticReleaseEvent[] {
    return this.releaseAll(clientId);
  }

  /** Window/controller focus-loss hook: identical to `releaseAll`. */
  handleFocusLoss(clientId: string): SyntheticReleaseEvent[] {
    return this.releaseAll(clientId);
  }
}

// ---------------------------------------------------------------------------
// 3. InputModeEngine — the four UU touch/mouse modes
// ---------------------------------------------------------------------------

/** A point in either viewport CSS pixels (`x`/`y`) or normalized desktop
 *  space (`nx`/`ny`, 0..1). Normalized values win when both are present. */
export interface ViewportPoint {
  x?: number;
  y?: number;
  nx?: number;
  ny?: number;
}

export interface PointerSample extends ViewportPoint {
  pointerId?: number;
  /** Mouse button for down/up (0=left, 1=middle, 2=right). Default 0. */
  button?: number;
  /** Sample timestamp, ms (any monotonic clock; defaults to the engine clock). */
  timeMs?: number;
  /** Explicit viewport-pixel deltas (pointer-lock style); preferred over
   *  deltas computed from successive positions. */
  movementX?: number;
  movementY?: number;
}

export interface NormalizedPoint {
  nx: number;
  ny: number;
  /** Viewport CSS pixels (rect-relative). */
  vx: number;
  vy: number;
  /** Remote desktop pixels. */
  x: number;
  y: number;
}

/** Relative (HID-style) pointer motion emitted by trackpad/FPS behaviours. */
export interface RelativeMoveEvent {
  kind: "mouse.relative";
  dx: number;
  dy: number;
}

/** Two-pointer pinch (viewport zoom gesture). */
export interface PinchEvent {
  kind: "touch.pinch";
  /** Scale factor relative to the previous pinch distance (> 0). */
  scale: number;
  x: number;
  y: number;
  nx: number;
  ny: number;
}

/** Touch contact event (pad-touch style). */
export interface TouchPointEvent {
  kind: "touch.down" | "touch.move" | "touch.up" | "touch.cancel";
  pointerId: number;
  x: number;
  y: number;
  nx: number;
  ny: number;
}

export type EngineEvent =
  | InputEvent
  | RelativeMoveEvent
  | PinchEvent
  | TouchPointEvent
  | SyntheticReleaseEvent;

export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RemoteSize {
  width: number;
  height: number;
}

export interface InputModeEngineOptions {
  mode?: V8MouseMode;
  viewport?: Partial<ViewportRect>;
  remote?: Partial<RemoteSize>;
  /** Pointer sensitivity multiplier, clamped to the v8 range 0.1..5 (default 1). */
  sensitivity?: number;
  /** Natural (touchpad-style) scrolling: invert both wheel axes (default false). */
  naturalScroll?: boolean;
  /** Apply the acceleration curve to relative deltas (default true). */
  acceleration?: boolean;
  /** simulate_mouse/smart long-press duration that becomes a right click (default 500 ms). */
  holdForRightClickMs?: number;
  /** Movement (viewport px) that commits a tap-pending press into a drag (default 12). */
  dragThresholdPx?: number;
  /** smart_mouse absolute smoothing factor in (0, 1]; 1 = no smoothing (default 1). */
  smoothingAlpha?: number;
  /** Optional stuck-key guard fed automatically with emitted press/release events. */
  guard?: PressedStateGuard;
  /** Guard client id (default "default"). */
  clientId?: string;
  /** Clock used when a sample carries no `timeMs` (default `Date.now`). */
  now?: () => number;
}

export const INPUT_MODE_SENSITIVITY_MIN = 0.1;
export const INPUT_MODE_SENSITIVITY_MAX = 5;
export const SIMULATE_HOLD_MS = 500;
export const INPUT_DRAG_THRESHOLD_PX = 12;

/** Effective behaviour kind of the active mode. */
export type InputActiveKind = "absolute" | "relative" | "emulated";

interface ActivePointer {
  id: number;
  nx: number;
  ny: number;
  vx: number;
  vy: number;
  down: boolean;
  secondary: boolean;
  pending: boolean;
  committed: boolean;
  button: number;
  downTimeMs: number;
  anchorVx: number;
  anchorVy: number;
  smoothNx: number;
  smoothNy: number;
}

const DEFAULT_VIEWPORT: ViewportRect = { x: 0, y: 0, width: 1920, height: 1080 };
const DEFAULT_REMOTE: RemoteSize = { width: 1920, height: 1080 };

function clampSensitivity(v: number): number {
  requireFinite("sensitivity", v);
  return clamp(v, INPUT_MODE_SENSITIVITY_MIN, INPUT_MODE_SENSITIVITY_MAX);
}

function checkButton(button: number): number {
  if (!Number.isInteger(button) || button < 0 || button > 2) {
    throw new RangeError(`mouse button must be an integer 0..2, got ${String(button)}`);
  }
  return button;
}

/**
 * Translates controller pointer/touch gestures into agent input events under
 * one of the four v8 modes:
 *
 *  - `pad_touch` — absolute tablet touch: finger position maps 1:1 (through
 *    viewport normalization) to remote pixels. Down/move/up emit
 *    `mouse.down/move/up` at the touched point; a second simultaneous
 *    pointer turns moves into `touch.pinch` zoom events.
 *  - `virtual_mouse` — relative trackpad: drag deltas move an internal
 *    emulated cursor; moves emit `mouse.relative` with sensitivity and an
 *    acceleration curve (precision zone <= 8 viewport px/event at 1x, then
 *    `1 + (speed-8)/40` capped at 3x), sub-pixel accumulation, and edge
 *    clamping (emitted deltas are the actually-applied ones).
 *  - `simulate_mouse` — touch-emulated cursor: relative drags move a visible
 *    absolute cursor (`mouse.move`), a quick tap clicks it, a hold
 *    (>= `holdForRightClickMs`, default 500 ms) right-clicks it, and moving
 *    past the drag threshold commits a left-button drag.
 *  - `smart_mouse` — auto-switching: on the desktop it behaves as a smoothed
 *    absolute pointer with tap-vs-drag disambiguation (tap = click,
 *    long-press = right-click); under pointer lock or when the foreground
 *    app is flagged FPS it switches to relative deltas (FPS pointer-lock).
 *
 * When constructed with a `PressedStateGuard`, every emitted press is noted
 * and `setMode`/`handleDisconnect`/`handleFocusLoss` first release whatever
 * the client still holds, so mode switches can never strand a stuck
 * modifier or button.
 */
export class InputModeEngine {
  private _mode: V8MouseMode;
  private viewport: ViewportRect;
  private remote: RemoteSize;
  private sensitivityValue: number;
  private naturalScrollValue: boolean;
  private readonly accelerationEnabled: boolean;
  private readonly holdMs: number;
  private readonly dragThresholdPx: number;
  private readonly smoothingAlpha: number;
  private readonly guard: PressedStateGuard | null;
  private readonly clientId: string;
  private readonly nowFn: () => number;

  private pointers = new Map<number, ActivePointer>();
  private cursorPos: { x: number; y: number };
  private accX = 0;
  private accY = 0;
  private pointerLockedValue = false;
  private appKind = "desktop";

  constructor(opts?: InputModeEngineOptions) {
    const o = opts ?? {};
    this._mode = o.mode ?? "smart_mouse";
    this.viewport = { ...DEFAULT_VIEWPORT, ...(o.viewport ?? {}) };
    this.remote = { ...DEFAULT_REMOTE, ...(o.remote ?? {}) };
    this.validateGeometry();
    this.sensitivityValue = clampSensitivity(o.sensitivity ?? 1);
    this.naturalScrollValue = o.naturalScroll ?? false;
    this.accelerationEnabled = o.acceleration ?? true;
    this.holdMs = o.holdForRightClickMs ?? SIMULATE_HOLD_MS;
    this.dragThresholdPx = o.dragThresholdPx ?? INPUT_DRAG_THRESHOLD_PX;
    this.smoothingAlpha = o.smoothingAlpha ?? 1;
    if (!(this.holdMs >= 0)) throw new Error(`holdForRightClickMs must be >= 0, got ${String(this.holdMs)}`);
    if (!(this.dragThresholdPx >= 0)) throw new Error(`dragThresholdPx must be >= 0, got ${String(this.dragThresholdPx)}`);
    if (!(this.smoothingAlpha > 0 && this.smoothingAlpha <= 1)) {
      throw new Error(`smoothingAlpha must be in (0, 1], got ${String(this.smoothingAlpha)}`);
    }
    this.guard = o.guard ?? null;
    this.clientId = o.clientId ?? "default";
    this.nowFn = o.now ?? Date.now;
    this.cursorPos = { x: Math.floor(this.remote.width / 2), y: Math.floor(this.remote.height / 2) };
  }

  private validateGeometry(): void {
    if (!(this.viewport.width > 0) || !(this.viewport.height > 0)) {
      throw new Error(`viewport width/height must be > 0, got ${this.viewport.width}x${this.viewport.height}`);
    }
    if (!(this.remote.width > 0) || !(this.remote.height > 0)) {
      throw new Error(`remote width/height must be > 0, got ${this.remote.width}x${this.remote.height}`);
    }
    requireFinite("viewport.x", this.viewport.x);
    requireFinite("viewport.y", this.viewport.y);
  }

  get mode(): V8MouseMode {
    return this._mode;
  }

  get sensitivity(): number {
    return this.sensitivityValue;
  }

  get naturalScroll(): boolean {
    return this.naturalScrollValue;
  }

  get pointerLocked(): boolean {
    return this.pointerLockedValue;
  }

  /** Emulated/absolute cursor position in remote pixels. */
  get cursor(): { x: number; y: number } {
    return { ...this.cursorPos };
  }

  /** True while smart_mouse should use relative (FPS) motion. */
  get smartRelative(): boolean {
    return this._mode === "smart_mouse" && (this.pointerLockedValue || this.appKind === "fps");
  }

  get activeKind(): InputActiveKind {
    switch (this._mode) {
      case "pad_touch":
        return "absolute";
      case "virtual_mouse":
        return "relative";
      case "simulate_mouse":
        return "emulated";
      case "smart_mouse":
        return this.smartRelative ? "relative" : "absolute";
    }
  }

  setViewport(rect: Partial<ViewportRect>): void {
    this.viewport = { ...this.viewport, ...rect };
    this.validateGeometry();
  }

  setRemoteSize(size: Partial<RemoteSize>): void {
    this.remote = { ...this.remote, ...size };
    this.validateGeometry();
    this.cursorPos = {
      x: clamp(this.cursorPos.x, 0, this.remote.width - 1),
      y: clamp(this.cursorPos.y, 0, this.remote.height - 1),
    };
  }

  /** Set sensitivity, clamped to the v8-attested 0.1..5 range. Returns the applied value. */
  setSensitivity(v: number): number {
    this.sensitivityValue = clampSensitivity(v);
    return this.sensitivityValue;
  }

  setNaturalScroll(on: boolean): void {
    this.naturalScrollValue = Boolean(on);
  }

  setPointerLocked(locked: boolean): void {
    const next = Boolean(locked);
    if (next !== this.pointerLockedValue) {
      this.pointerLockedValue = next;
      this.accX = 0;
      this.accY = 0;
    }
  }

  /** Foreground app classification; `"fps"` forces smart_mouse relative motion. */
  setAppKind(kind: string): void {
    this.appKind = String(kind).toLowerCase();
  }

  private remoteFromNorm(nx: number, ny: number): { x: number; y: number } {
    return {
      x: clamp(Math.floor(nx * this.remote.width), 0, this.remote.width - 1),
      y: clamp(Math.floor(ny * this.remote.height), 0, this.remote.height - 1),
    };
  }

  /** Normalize a viewport point (CSS px or 0..1) to desktop space + remote pixels. */
  normalizePoint(p: ViewportPoint): NormalizedPoint {
    const hasN = p.nx !== undefined || p.ny !== undefined;
    let nx: number;
    let ny: number;
    if (hasN) {
      requireFinite("nx", p.nx ?? 0);
      requireFinite("ny", p.ny ?? 0);
      nx = clamp(p.nx ?? 0, 0, 1);
      ny = clamp(p.ny ?? 0, 0, 1);
    } else if (p.x !== undefined || p.y !== undefined) {
      requireFinite("x", p.x ?? this.viewport.x);
      requireFinite("y", p.y ?? this.viewport.y);
      nx = clamp(((p.x ?? this.viewport.x) - this.viewport.x) / this.viewport.width, 0, 1);
      ny = clamp(((p.y ?? this.viewport.y) - this.viewport.y) / this.viewport.height, 0, 1);
    } else {
      throw new Error("pointer sample needs x/y (viewport px) or nx/ny (normalized)");
    }
    const { x, y } = this.remoteFromNorm(nx, ny);
    return { nx, ny, vx: this.viewport.x + nx * this.viewport.width, vy: this.viewport.y + ny * this.viewport.height, x, y };
  }

  private resolveOptional(p: ViewportPoint, fallback: NormalizedPoint): NormalizedPoint {
    if (p.nx !== undefined || p.ny !== undefined || p.x !== undefined || p.y !== undefined) {
      return this.normalizePoint(p);
    }
    return fallback;
  }

  /** Like `normalizePoint`, but movement-only samples (pointer lock) fall back
   *  to the previous pointer position, then to the emulated cursor. */
  private resolveSamplePoint(p: ViewportPoint, fallback?: NormalizedPoint): NormalizedPoint {
    if (p.nx !== undefined || p.ny !== undefined || p.x !== undefined || p.y !== undefined) {
      return this.normalizePoint(p);
    }
    if (fallback) return fallback;
    return this.normalizePoint({
      nx: this.remote.width > 0 ? this.cursorPos.x / this.remote.width : 0,
      ny: this.remote.height > 0 ? this.cursorPos.y / this.remote.height : 0,
    });
  }

  private accelFactor(speedViewportPx: number): number {
    if (!this.accelerationEnabled) return 1;
    if (speedViewportPx <= 8) return 1;
    return Math.min(1 + (speedViewportPx - 8) / 40, 3);
  }

  /**
   * Convert a viewport-space delta into an applied remote-pixel delta for the
   * emulated cursor: remote scaling x sensitivity x acceleration, with
   * sub-pixel accumulation and edge clamping (returns actually-applied dx/dy).
   */
  private applyRelativeDelta(dvx: number, dvy: number): { dx: number; dy: number } {
    const speed = Math.hypot(dvx, dvy);
    const factor = this.accelFactor(speed);
    const rawX = dvx * (this.remote.width / this.viewport.width) * this.sensitivityValue * factor;
    const rawY = dvy * (this.remote.height / this.viewport.height) * this.sensitivityValue * factor;
    this.accX += rawX;
    this.accY += rawY;
    let wantX = Math.trunc(this.accX);
    let wantY = Math.trunc(this.accY);
    this.accX -= wantX;
    this.accY -= wantY;
    const newX = clamp(this.cursorPos.x + wantX, 0, this.remote.width - 1);
    const newY = clamp(this.cursorPos.y + wantY, 0, this.remote.height - 1);
    const dx = newX - this.cursorPos.x;
    const dy = newY - this.cursorPos.y;
    this.cursorPos = { x: newX, y: newY };
    void wantX;
    void wantY;
    return { dx, dy };
  }

  private noteGuard(events: EngineEvent[]): void {
    if (!this.guard) return;
    for (const e of events) {
      if (e.kind === "mouse.down") this.guard.noteMouseDown(this.clientId, e.button, e.x, e.y);
      else if (e.kind === "mouse.up") this.guard.noteMouseUp(this.clientId, e.button);
    }
  }

  private mouseDown(button: number, x: number, y: number): MouseButtonEvent {
    return { kind: "mouse.down", button: button as MouseButtonEvent["button"], x, y };
  }

  private mouseUp(button: number, x: number, y: number): MouseButtonEvent {
    return { kind: "mouse.up", button: button as MouseButtonEvent["button"], x, y };
  }

  private countOtherDown(excludeId: number): number {
    let n = 0;
    for (const p of this.pointers.values()) {
      if (p.id !== excludeId && p.down) n++;
    }
    return n;
  }

  private pinchScaleBetween(a: ActivePointer, b: ActivePointer, prevA?: ActivePointer, prevB?: ActivePointer): number | null {
    const prevDist = Math.hypot(prevA!.vx - prevB!.vx, prevA!.vy - prevB!.vy);
    const curDist = Math.hypot(a.vx - b.vx, a.vy - b.vy);
    if (!(prevDist > 0) || !(curDist > 0)) return null;
    return curDist / prevDist;
  }

  pointerDown(sample: PointerSample): EngineEvent[] {
    const id = sample.pointerId ?? 1;
    const button = checkButton(sample.button ?? 0);
    const prior = this.pointers.get(id);
    const n = this.resolveSamplePoint(sample, prior ? {
      nx: prior.nx, ny: prior.ny, vx: prior.vx, vy: prior.vy, x: this.cursorPos.x, y: this.cursorPos.y,
    } : undefined);
    const othersDown = this.countOtherDown(id);
    const ptr: ActivePointer = {
      id,
      nx: n.nx,
      ny: n.ny,
      vx: n.vx,
      vy: n.vy,
      down: true,
      secondary: othersDown > 0,
      pending: false,
      committed: false,
      button,
      downTimeMs: sample.timeMs ?? this.nowFn(),
      anchorVx: n.vx,
      anchorVy: n.vy,
      smoothNx: n.nx,
      smoothNy: n.ny,
    };
    this.pointers.set(id, ptr);

    switch (this._mode) {
      case "pad_touch": {
        if (ptr.secondary) return [];
        this.cursorPos = { x: n.x, y: n.y };
        const evs: EngineEvent[] = [this.mouseDown(button, n.x, n.y)];
        this.noteGuard(evs);
        return evs;
      }
      case "virtual_mouse": {
        const evs: EngineEvent[] = [this.mouseDown(button, this.cursorPos.x, this.cursorPos.y)];
        this.noteGuard(evs);
        return evs;
      }
      case "simulate_mouse": {
        ptr.pending = true;
        return [];
      }
      case "smart_mouse": {
        if (this.smartRelative) {
          const evs: EngineEvent[] = [this.mouseDown(button, this.cursorPos.x, this.cursorPos.y)];
          this.noteGuard(evs);
          return evs;
        }
        if (ptr.secondary) return [];
        ptr.pending = true;
        this.cursorPos = { x: n.x, y: n.y };
        return [];
      }
    }
  }

  pointerMove(sample: PointerSample): EngineEvent[] {
    const id = sample.pointerId ?? 1;
    const existing = this.pointers.get(id);
    const n = this.resolveSamplePoint(sample, existing ? {
      nx: existing.nx, ny: existing.ny, vx: existing.vx, vy: existing.vy, x: this.cursorPos.x, y: this.cursorPos.y,
    } : undefined);
    const t = sample.timeMs ?? this.nowFn();
    void t;

    let ptr = existing;
    if (!ptr) {
      ptr = {
        id,
        nx: n.nx,
        ny: n.ny,
        vx: n.vx,
        vy: n.vy,
        down: false,
        secondary: false,
        pending: false,
        committed: false,
        button: checkButton(sample.button ?? 0),
        downTimeMs: 0,
        anchorVx: n.vx,
        anchorVy: n.vy,
        smoothNx: n.nx,
        smoothNy: n.ny,
      };
      this.pointers.set(id, ptr);
      // First sighting is a hover move with no delta.
      if (this._mode === "pad_touch" || (this._mode === "smart_mouse" && !this.smartRelative)) {
        this.cursorPos = { x: n.x, y: n.y };
        return [{ kind: "mouse.move", x: n.x, y: n.y }];
      }
      return [];
    }

    const prevVx = ptr.vx;
    const prevVy = ptr.vy;
    const prevSnap: ActivePointer = { ...ptr };
    const dvx = sample.movementX !== undefined || sample.movementY !== undefined
      ? (sample.movementX ?? 0)
      : n.vx - prevVx;
    const dvy = sample.movementX !== undefined || sample.movementY !== undefined
      ? (sample.movementY ?? 0)
      : n.vy - prevVy;
    ptr.nx = n.nx;
    ptr.ny = n.ny;
    ptr.vx = n.vx;
    ptr.vy = n.vy;

    // Two-pointer pinch (absolute behaviours): suppress mouse motion.
    const downPointers = [...this.pointers.values()].filter((p) => p.down);
    if (
      ptr.down &&
      downPointers.length >= 2 &&
      (this._mode === "pad_touch" || (this._mode === "smart_mouse" && !this.smartRelative))
    ) {
      const other = downPointers.find((p) => p.id !== id)!;
      const otherPrev = other.id === id ? prevSnap : { ...other };
      const selfPrev = prevSnap;
      void otherPrev;
      const scale = this.pinchScaleBetween(ptr, other, selfPrev, { ...other });
      if (scale === null || scale === 1) return [];
      const { x, y } = this.remoteFromNorm((ptr.nx + other.nx) / 2, (ptr.ny + other.ny) / 2);
      return [{ kind: "touch.pinch", scale, x, y, nx: (ptr.nx + other.nx) / 2, ny: (ptr.ny + other.ny) / 2 }];
    }

    switch (this._mode) {
      case "pad_touch": {
        this.cursorPos = { x: n.x, y: n.y };
        return [{ kind: "mouse.move", x: n.x, y: n.y }];
      }
      case "virtual_mouse": {
        if (dvx === 0 && dvy === 0) return [];
        const { dx, dy } = this.applyRelativeDelta(dvx, dvy);
        if (dx === 0 && dy === 0) return [];
        return [{ kind: "mouse.relative", dx, dy }];
      }
      case "simulate_mouse": {
        const { dx, dy } = this.applyRelativeDelta(dvx, dvy);
        const movedDist = Math.hypot(n.vx - ptr.anchorVx, n.vy - ptr.anchorVy);
        const evs: EngineEvent[] = [];
        if (ptr.pending && !ptr.committed && ptr.down && movedDist > this.dragThresholdPx) {
          ptr.pending = false;
          ptr.committed = true;
          evs.push(this.mouseDown(0, this.cursorPos.x, this.cursorPos.y));
        }
        if (dx !== 0 || dy !== 0 || evs.length > 0) {
          evs.push({ kind: "mouse.move", x: this.cursorPos.x, y: this.cursorPos.y });
        }
        this.noteGuard(evs.filter((e) => e.kind === "mouse.down"));
        return evs;
      }
      case "smart_mouse": {
        if (this.smartRelative) {
          if (dvx === 0 && dvy === 0) return [];
          const { dx, dy } = this.applyRelativeDelta(dvx, dvy);
          if (dx === 0 && dy === 0) return [];
          return [{ kind: "mouse.relative", dx, dy }];
        }
        ptr.smoothNy = ptr.smoothNy + (n.ny - ptr.smoothNy) * this.smoothingAlpha;
        ptr.smoothNx = ptr.smoothNx + (n.nx - ptr.smoothNx) * this.smoothingAlpha;
        const sRemote = this.remoteFromNorm(ptr.smoothNx, ptr.smoothNy);
        const evs: EngineEvent[] = [];
        if (ptr.pending && !ptr.committed && ptr.down) {
          const movedDist = Math.hypot(n.vx - ptr.anchorVx, n.vy - ptr.anchorVy);
          if (movedDist > this.dragThresholdPx) {
            ptr.pending = false;
            ptr.committed = true;
            evs.push(this.mouseDown(ptr.button, sRemote.x, sRemote.y));
          }
        }
        this.cursorPos = { ...sRemote };
        evs.push({ kind: "mouse.move", x: sRemote.x, y: sRemote.y });
        this.noteGuard(evs.filter((e) => e.kind === "mouse.down"));
        return evs;
      }
    }
  }

  pointerUp(sample: PointerSample): EngineEvent[] {
    return this.endPointer(sample, false);
  }

  pointerCancel(sample: PointerSample): EngineEvent[] {
    return this.endPointer(sample, true);
  }

  private endPointer(sample: PointerSample, cancelled: boolean): EngineEvent[] {
    const id = sample.pointerId ?? 1;
    const ptr = this.pointers.get(id);
    if (!ptr) return [];
    const n = this.resolveOptional(sample, {
      nx: ptr.nx,
      ny: ptr.ny,
      vx: ptr.vx,
      vy: ptr.vy,
      x: this.cursorPos.x,
      y: this.cursorPos.y,
    });
    const button = sample.button !== undefined ? checkButton(sample.button) : ptr.button;
    const t = sample.timeMs ?? this.nowFn();
    const durationMs = ptr.down ? t - ptr.downTimeMs : 0;
    const movedDist = Math.hypot(n.vx - ptr.anchorVx, n.vy - ptr.anchorVy);
    this.pointers.delete(id);

    const upAt = (x: number, y: number, b: number): EngineEvent[] => {
      const evs: EngineEvent[] = [this.mouseUp(b, x, y)];
      this.noteGuard(evs);
      return evs;
    };
    const clickAt = (x: number, y: number, b: number): EngineEvent[] => {
      const evs: EngineEvent[] = [this.mouseDown(b, x, y), this.mouseUp(b, x, y)];
      this.noteGuard(evs);
      return evs;
    };

    switch (this._mode) {
      case "pad_touch": {
        if (ptr.secondary) {
          // Pinch ends: the remaining pointer resyncs from its stored
          // position on its next move (no jump, no stray mouse.up).
          return [];
        }
        this.cursorPos = { x: n.x, y: n.y };
        return upAt(n.x, n.y, button);
      }
      case "virtual_mouse": {
        return upAt(this.cursorPos.x, this.cursorPos.y, button);
      }
      case "simulate_mouse": {
        if (cancelled) {
          return ptr.committed ? upAt(this.cursorPos.x, this.cursorPos.y, 0) : [];
        }
        if (ptr.committed) return upAt(this.cursorPos.x, this.cursorPos.y, 0);
        if (ptr.pending) {
          const hold = durationMs >= this.holdMs && movedDist <= this.dragThresholdPx;
          return clickAt(this.cursorPos.x, this.cursorPos.y, hold ? 2 : 0);
        }
        return [];
      }
      case "smart_mouse": {
        if (this.smartRelative) {
          return upAt(this.cursorPos.x, this.cursorPos.y, button);
        }
        if (ptr.secondary) return [];
        if (cancelled) {
          return ptr.committed ? upAt(this.cursorPos.x, this.cursorPos.y, ptr.button) : [];
        }
        if (ptr.committed) return upAt(this.cursorPos.x, this.cursorPos.y, ptr.button);
        if (ptr.pending) {
          const hold = durationMs >= this.holdMs && movedDist <= this.dragThresholdPx;
          const b = hold ? 2 : ptr.button;
          return clickAt(this.cursorPos.x, this.cursorPos.y, b);
        }
        return upAt(this.cursorPos.x, this.cursorPos.y, button);
      }
    }
  }

  /** Convenience tap: down + up at the same sample/clock. */
  tap(sample: PointerSample): EngineEvent[] {
    return [...this.pointerDown(sample), ...this.pointerUp(sample)];
  }

  /** Wheel event with natural-scroll inversion applied to both axes. */
  wheel(sample: PointerSample & { deltaX?: number; deltaY?: number }): EngineEvent[] {
    const dX = sample.deltaX ?? sample.movementX ?? 0;
    const dY = sample.deltaY ?? sample.movementY ?? 0;
    requireFinite("wheel.deltaX", dX);
    requireFinite("wheel.deltaY", dY);
    if (dX === 0 && dY === 0) return [];
    const inv = this.naturalScrollValue ? -1 : 1;
    const relative = this._mode === "virtual_mouse" || this._mode === "simulate_mouse" || this.smartRelative;
    let x = this.cursorPos.x;
    let y = this.cursorPos.y;
    if (!relative && (sample.x !== undefined || sample.y !== undefined || sample.nx !== undefined || sample.ny !== undefined)) {
      const n = this.normalizePoint(sample);
      x = n.x;
      y = n.y;
    }
    return [{ kind: "mouse.wheel", deltaX: dX * inv, deltaY: dY * inv, x, y }];
  }

  /** Explicit pinch/zoom-preview gesture (all modes; viewport-level). */
  pinch(sample: ViewportPoint & { scale: number }): EngineEvent[] {
    requireFinite("pinch.scale", sample.scale);
    if (!(sample.scale > 0)) throw new Error(`pinch scale must be > 0, got ${sample.scale}`);
    let nx = 0.5;
    let ny = 0.5;
    let x = this.cursorPos.x;
    let y = this.cursorPos.y;
    if (sample.x !== undefined || sample.y !== undefined || sample.nx !== undefined || sample.ny !== undefined) {
      const n = this.normalizePoint(sample);
      nx = n.nx;
      ny = n.ny;
      x = n.x;
      y = n.y;
    }
    return [{ kind: "touch.pinch", scale: sample.scale, x, y, nx, ny }];
  }

  /** Pass a key event through (noting it in the guard, if attached). */
  keyDown(event: KeyEvent): EngineEvent[] {
    if (event.kind !== "key.down") throw new Error(`keyDown expects a key.down event, got ${String(event.kind)}`);
    this.guard?.noteKeyDown(this.clientId, event);
    return [event];
  }

  keyUp(event: KeyEvent): EngineEvent[] {
    if (event.kind !== "key.up") throw new Error(`keyUp expects a key.up event, got ${String(event.kind)}`);
    this.guard?.noteKeyUp(this.clientId, event.code);
    return [event];
  }

  /**
   * Switch mode. Any still-held inputs are released first (via the guard,
   * when attached) and in-flight pointers are forgotten, so a mode switch
   * mid-press can never strand a stuck key/button. Returns release events.
   */
  setMode(mode: V8MouseMode): EngineEvent[] {
    const releases: EngineEvent[] = this.guard ? this.guard.releaseAll(this.clientId) : [];
    this._mode = mode;
    this.pointers.clear();
    this.accX = 0;
    this.accY = 0;
    return releases;
  }

  /** Apply a validated v8 `input.mouse_mode` message; returns release events. */
  applyMouseModeMsg(msg: InputMouseModeMsg): EngineEvent[] {
    if (!isInputMouseModeMsg(msg)) {
      throw new Error("invalid input.mouse_mode message");
    }
    const events = this.setMode(msg.mode);
    if (msg.sensitivity !== undefined) this.setSensitivity(msg.sensitivity);
    if (msg.lock !== undefined) this.setPointerLocked(msg.lock);
    return events;
  }

  /** Build the outbound `input.mouse_mode` message for the current state. */
  modeMessage(roomId: string): InputMouseModeMsg {
    if (typeof roomId !== "string" || roomId.length === 0) {
      throw new Error("modeMessage requires a non-empty roomId");
    }
    return {
      v: 1,
      type: "input.mouse_mode",
      roomId,
      mode: this._mode,
      sensitivity: this.sensitivityValue,
      lock: this.pointerLockedValue,
    };
  }

  /** Legacy v6 switches: `smartMouse` -> smart_mouse, `tabletMode` -> pad_touch. */
  applyLegacyInputMode(opts: { tabletMode?: boolean; naturalScroll?: boolean; smartMouse?: boolean }): EngineEvent[] {
    if (opts.naturalScroll !== undefined) this.setNaturalScroll(opts.naturalScroll);
    if (opts.smartMouse) return this.setMode("smart_mouse");
    if (opts.tabletMode) return this.setMode("pad_touch");
    return [];
  }

  /** Disconnect hook: release everything held (via guard) and forget pointers. */
  handleDisconnect(): EngineEvent[] {
    const releases: EngineEvent[] = this.guard ? this.guard.releaseAll(this.clientId) : [];
    this.pointers.clear();
    return releases;
  }

  /** Focus-loss hook: identical to `handleDisconnect`. */
  handleFocusLoss(): EngineEvent[] {
    return this.handleDisconnect();
  }

  reset(): void {
    this.pointers.clear();
    this.accX = 0;
    this.accY = 0;
    this.cursorPos = { x: Math.floor(this.remote.width / 2), y: Math.floor(this.remote.height / 2) };
  }
}

// ---------------------------------------------------------------------------
// 4. GamepadRumbleRouter — rate-limited `gamepad.rumble` builder
// ---------------------------------------------------------------------------

export const RUMBLE_PAD_SLOTS = 4;
export const RUMBLE_MAX_DURATION_MS = 10_000;
export const RUMBLE_MAX_START_DELAY_MS = 5_000;
export const RUMBLE_DEFAULT_MIN_INTERVAL_MS = 50;

export interface RumbleRequest {
  /** Controller slot 0..3. */
  padIndex: number;
  /** Low-frequency motor 0..1 (clamped). */
  strongMagnitude?: number;
  /** High-frequency motor 0..1 (clamped). */
  weakMagnitude?: number;
  /** Vibration duration ms (clamped to 0..maxDurationMs). */
  durationMs: number;
  /** Optional start delay ms (clamped to 0..5000). */
  startDelayMs?: number;
  /** Room override (defaults to the router's roomId). */
  roomId?: string;
}

export interface RumbleRouterOptions {
  roomId?: string;
  /** Hard duration ceiling (default 10000, the validator maximum). */
  maxDurationMs?: number;
  /** Minimum per-slot interval between emitted rumbles (default 50 ms). */
  minIntervalMs?: number;
  /** Clock (default `Date.now`). */
  now?: () => number;
}

export interface RumbleStats {
  emitted: number;
  throttled: number;
}

/**
 * Builds rate-limited `gamepad.rumble` messages for slots 0..3.
 *
 * Magnitudes clamp to 0..1, duration to 0..`maxDurationMs` (default the
 * protocol maximum 10000 ms), start delay to 0..5000 ms. Per slot, a build
 * arriving sooner than `minIntervalMs` after the last emitted message for
 * that slot returns `null` (counted in `stats().throttled`); slots are
 * throttled independently. `stop()`/`stopAll()` always emit zero-magnitude
 * messages (rate-limit bypass) so a game can silence a pad immediately.
 */
export class GamepadRumbleRouter {
  private readonly defaultRoomId: string | undefined;
  private readonly maxDurationMs: number;
  private readonly minIntervalMs: number;
  private readonly nowFn: () => number;
  private readonly lastEmitAt: (number | null)[] = [null, null, null, null];
  private readonly lastMsg: (GamepadRumbleMsg | null)[] = [null, null, null, null];
  private emittedCount = 0;
  private throttledCount = 0;

  constructor(opts?: RumbleRouterOptions) {
    const o = opts ?? {};
    this.defaultRoomId = o.roomId;
    this.maxDurationMs = o.maxDurationMs ?? RUMBLE_MAX_DURATION_MS;
    if (!(this.maxDurationMs >= 0)) {
      throw new Error(`maxDurationMs must be >= 0, got ${String(this.maxDurationMs)}`);
    }
    this.minIntervalMs = o.minIntervalMs ?? RUMBLE_DEFAULT_MIN_INTERVAL_MS;
    if (!(this.minIntervalMs >= 0)) {
      throw new Error(`minIntervalMs must be >= 0, got ${String(this.minIntervalMs)}`);
    }
    this.nowFn = o.now ?? Date.now;
  }

  private checkSlot(padIndex: number): number {
    if (!Number.isInteger(padIndex) || padIndex < 0 || padIndex > RUMBLE_PAD_SLOTS - 1) {
      throw new RangeError(`padIndex must be an integer 0..3, got ${String(padIndex)}`);
    }
    return padIndex;
  }

  private resolveRoom(req: RumbleRequest): string {
    const roomId = req.roomId ?? this.defaultRoomId;
    if (typeof roomId !== "string" || roomId.length === 0) {
      throw new Error("rumble requires a roomId (request or router default)");
    }
    return roomId;
  }

  /** Last emitted message for a slot (copy), or null. */
  lastEmitted(padIndex: number): GamepadRumbleMsg | null {
    const slot = this.checkSlot(padIndex);
    const m = this.lastMsg[slot];
    return m ? { ...m } : null;
  }

  stats(): RumbleStats {
    return { emitted: this.emittedCount, throttled: this.throttledCount };
  }

  reset(): void {
    this.lastEmitAt.fill(null);
    this.lastMsg.fill(null);
    this.emittedCount = 0;
    this.throttledCount = 0;
  }

  private emit(msg: GamepadRumbleMsg, atMs: number): GamepadRumbleMsg {
    const slot = msg.padIndex;
    this.lastEmitAt[slot] = atMs;
    this.lastMsg[slot] = { ...msg };
    this.emittedCount++;
    return msg;
  }

  /**
   * Build one rumble message, or null when rate-limited for that slot.
   * `atMs` overrides the router clock (deterministic tests / batching).
   */
  build(req: RumbleRequest, atMs?: number): GamepadRumbleMsg | null {
    const slot = this.checkSlot(req.padIndex);
    const roomId = this.resolveRoom(req);
    const strong = clamp(requireFinite("strongMagnitude", req.strongMagnitude ?? 0), 0, 1);
    const weak = clamp(requireFinite("weakMagnitude", req.weakMagnitude ?? 0), 0, 1);
    const durationMs = Math.round(clamp(requireFinite("durationMs", req.durationMs), 0, this.maxDurationMs));
    const startDelayMs = req.startDelayMs === undefined
      ? undefined
      : Math.round(clamp(requireFinite("startDelayMs", req.startDelayMs), 0, RUMBLE_MAX_START_DELAY_MS));

    const at = atMs ?? this.nowFn();
    requireFinite("atMs", at);
    const last = this.lastEmitAt[slot];
    if (last !== null && at - last < this.minIntervalMs) {
      this.throttledCount++;
      return null;
    }

    const msg: GamepadRumbleMsg = {
      v: 1,
      type: "gamepad.rumble",
      roomId,
      padIndex: slot,
      strongMagnitude: strong,
      weakMagnitude: weak,
      durationMs,
    };
    if (startDelayMs !== undefined) msg.startDelayMs = startDelayMs;
    return this.emit(msg, at);
  }

  /** Immediately silence one pad (zero magnitudes, zero duration). Bypasses throttling. */
  stop(padIndex: number, atMs?: number): GamepadRumbleMsg {
    const slot = this.checkSlot(padIndex);
    const roomId = this.defaultRoomId;
    if (typeof roomId !== "string" || roomId.length === 0) {
      throw new Error("stop requires a router roomId; use build() with a request roomId instead");
    }
    const at = atMs ?? this.nowFn();
    requireFinite("atMs", at);
    return this.emit(
      {
        v: 1,
        type: "gamepad.rumble",
        roomId,
        padIndex: slot,
        strongMagnitude: 0,
        weakMagnitude: 0,
        durationMs: 0,
      },
      at,
    );
  }

  /** Silence all four slots. */
  stopAll(atMs?: number): GamepadRumbleMsg[] {
    const out: GamepadRumbleMsg[] = [];
    for (let slot = 0; slot < RUMBLE_PAD_SLOTS; slot++) out.push(this.stop(slot, atMs));
    return out;
  }
}
