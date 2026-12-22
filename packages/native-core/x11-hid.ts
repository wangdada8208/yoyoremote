/**
 * TypeScript wrappers for the real X11/XShm/XTest + uinput native addon
 * (`build/yoyo_x11_hid.node`, source: `src/x11_hid.c`).
 *
 * The addon dlopen()s libX11.so.6 / libXext.so.6 / libXtst.so.6 itself, so
 * no X11 development packages are needed at build or run time. Capture is
 * zero-copy MIT-SHM (`XShmGetImage`) when the server allows it, with an
 * automatic `XGetImage` fallback; injection uses XTest; `/dev/uinput` is
 * probed against the real `<linux/uinput.h>` constants.
 *
 * v12 adds true single-window (RemoteApp) capture and real cursor shape:
 * `listWindows()` enumerates top-level windows (title/geometry/mapState),
 * `grabWindowRgba(windowId)` captures one window by XID via `XGetImage`,
 * and `getCursorShape()` returns the real RGBA cursor + hotspot via a lazy
 * `dlopen("libXfixes.so.3")` (null when libXfixes/XFIXES is unavailable).
 */
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeFrameRgba {
  width: number;
  height: number;
  /** Tight RGBA8888 pixels, row-major, length === width * height * 4. */
  data: Buffer;
  /** True when pixels arrived via zero-copy MIT-SHM (XShmGetImage). */
  usingShm: boolean;
  bytesPerLine: number;
}

export interface NativePointer {
  x: number;
  y: number;
  mask: number;
  rootX: number;
  rootY: number;
  winX: number;
  winY: number;
  rootWindow: number;
  childWindow: number;
}

/** One top-level X11 window from `listWindows` (XQueryTree on the root). */
export interface NativeWindowInfo {
  /** X11 Window XID (pass to `grabWindowRgba`). */
  windowId: number;
  /** WM_NAME via XFetchName ("" when the window has no name). */
  title: string;
  x: number;
  y: number;
  /** Interior size in pixels (excludes border), via XGetWindowAttributes. */
  width: number;
  height: number;
  /** X11 map state: 0=unmapped, 1=unviewable, 2=viewable (visible). */
  mapState: number;
}

/** Single-window capture result from `grabWindowRgba` (XGetImage on the XID). */
export interface NativeWindowFrameRgba {
  width: number;
  height: number;
  /** Tight RGBA8888 pixels, row-major, length === width * height * 4. */
  data: Buffer;
  windowId: number;
  x: number;
  y: number;
}

/** Real cursor shape from libXfixes `XFixesGetCursorImage` (YRP CURSOR_SHAPE). */
export interface NativeCursorShape {
  /** XFixes cursor serial (changes whenever the cursor image changes). */
  serial: number;
  width: number;
  height: number;
  /** Hotspot offset within the cursor image. */
  xhot: number;
  yhot: number;
  /** RGBA8888 pixels, row-major, length === width * height * 4. */
  rgba: Buffer;
}

export interface NativeUinputProbe {
  path: string;
  exists: boolean;
  accessible: boolean;
  error: string;
  kernelVersion: number;
  uinputVersion: number;
  uinputMaxNameSize: number;
  uinputSetupSize: number;
  uinputUserDevSize: number;
  ioctlBase: number;
  uiDevCreate: number;
  uiDevDestroy: number;
  uiDevSetup: number;
  uiAbsSetup: number;
  uiSetEvbit: number;
  uiSetKeybit: number;
  uiSetRelbit: number;
  uiSetAbsbit: number;
  uiSetMscbit: number;
  uiSetLedbit: number;
  uiSetSndbit: number;
  uiSetFfbit: number;
  uiSetPhys: number;
  uiSetSwbit: number;
  uiSetPropbit: number;
  uiGetVersion: number;
  uiGetSysnameSize: number;
  evKey: number;
  evRel: number;
  evAbs: number;
  evSyn: number;
}

interface NativeHandle {
  width: number;
  height: number;
  usingShm: boolean;
  displayName: string;
  _native: unknown;
}

export interface NativeX11PenPayload {
  x: number;
  y: number;
  xNorm?: number;
  yNorm?: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  tip: boolean;
  barrel: boolean;
  eraser: boolean;
  inRange: boolean;
  phase?: string;
}

export interface NativeX11TouchContact {
  id: number;
  x: number;
  y: number;
  xNorm?: number;
  yNorm?: number;
  pressure: number;
  phase: "start" | "move" | "end" | "cancel";
}

export interface NativeUinputGamepadHandle {
  fd: number;
  path: string;
  _native: unknown;
}

export interface NativeUinputEvent {
  type: number;
  code: number;
  value: number;
  buffer?: Buffer;
}

interface X11HidAddon {
  version: string;
  openDisplay(displayName?: string): NativeHandle;
  grabFrameRgba(handle: unknown, x?: number, y?: number, w?: number, h?: number): NativeFrameRgba;
  queryPointer(handle: unknown): NativePointer;
  injectMouseMove(handle: unknown, x: number, y: number): boolean;
  injectMouseMoveRelative?(handle: unknown, dx: number, dy: number): boolean;
  injectMouseButton(handle: unknown, button: number, down: boolean): boolean;
  injectKeycode(handle: unknown, keycode: number, down: boolean): boolean;
  injectUnicodeText?(handle: unknown, text: string): boolean;
  injectPen?(handle: unknown, pen: NativeX11PenPayload): boolean;
  injectTouch?(handle: unknown, contacts: NativeX11TouchContact[]): boolean;
  releasePointers?(handle: unknown): boolean;
  closeDisplay(handle: unknown): boolean;
  probeUinput(): NativeUinputProbe;
  openUinputGamepad?(devicePath?: string): NativeUinputGamepadHandle | null;
  emitUinputGamepadEvent?(handle: unknown, type: number, code: number, value: number): boolean;
  closeUinputGamepad?(handle: unknown): boolean;
  listWindows(handle: unknown): NativeWindowInfo[];
  grabWindowRgba(handle: unknown, windowId: number): NativeWindowFrameRgba;
  getCursorShape(handle: unknown): NativeCursorShape | null;
}

let cachedAddon: X11HidAddon | null = null;

function addonPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const envP = process.env.YOYO_NATIVE_DIR ? join(process.env.YOYO_NATIVE_DIR, "yoyo_x11_hid.node") : null;
  if (envP && existsSync(envP)) return envP;
  return join(here, "build", "yoyo_x11_hid.node");
}

/** Load (once) and return the compiled `yoyo_x11_hid.node` addon. */
export function loadX11HidAddon(): X11HidAddon {
  if (cachedAddon) return cachedAddon;
  const path = addonPath();
  if (!existsSync(path)) {
    throw new Error(
      `yoyo_x11_hid.node not found at ${path}; build it with gcc -O3 -fPIC -shared src/x11_hid.c -ldl`,
    );
  }
  const req = createRequire(import.meta.url);
  cachedAddon = req(path) as X11HidAddon;
  return cachedAddon;
}

/** Compile hint kept for callers/tests that want the canonical build path. */
export function buildX11HidAddon(): string {
  return addonPath();
}

export function probeNativeX11Hid(): {
  addonLoaded: boolean;
  version: string;
  uinput: NativeUinputProbe;
} {
  const addon = loadX11HidAddon();
  return {
    addonLoaded: true,
    version: addon.version,
    uinput: addon.probeUinput(),
  };
}

export class NativeX11Capture {
  readonly width: number;
  readonly height: number;
  readonly usingShm: boolean;
  readonly displayName: string;
  #handle: NativeHandle | null;
  #addon: X11HidAddon;

  constructor(displayName?: string) {
    this.#addon = loadX11HidAddon();
    const name = displayName ?? process.env.DISPLAY ?? ":0";
    this.#handle = this.#addon.openDisplay(name);
    this.width = this.#handle.width;
    this.height = this.#handle.height;
    this.usingShm = this.#handle.usingShm;
    this.displayName = name;
  }

  #requireHandle(): NativeHandle {
    if (!this.#handle) throw new Error("NativeX11Capture: display already closed");
    return this.#handle;
  }

  /** Grab the full root framebuffer as tight RGBA8888. */
  grabFrameRgba(): NativeFrameRgba {
    return this.#addon.grabFrameRgba(this.#requireHandle());
  }

  /** Grab a sub-rectangle (x, y, width, height) as tight RGBA8888. */
  grabRegionRgba(x: number, y: number, width: number, height: number): NativeFrameRgba {
    return this.#addon.grabFrameRgba(this.#requireHandle(), x, y, width, height);
  }

  queryPointer(): NativePointer {
    return this.#addon.queryPointer(this.#requireHandle());
  }

  /**
   * Enumerate top-level windows on this display (XQueryTree +
   * XGetWindowAttributes + XFetchName). Filter by `mapState === 2` for
   * visible windows suitable for `grabWindowRgba`.
   */
  listWindows(): NativeWindowInfo[] {
    return this.#addon.listWindows(this.#requireHandle());
  }

  /**
   * Capture one specific window by XID (XGetImage on that window) — true
   * single-window RemoteApp capture. Throws for unknown/destroyed ids and
   * for unmapped windows (server BadMatch), so map the window first.
   */
  grabWindowRgba(windowId: number): NativeWindowFrameRgba {
    return this.#addon.grabWindowRgba(this.#requireHandle(), windowId);
  }

  /**
   * Real RGBA cursor shape + hotspot via libXfixes (YRP CURSOR_SHAPE, 11).
   * Returns null gracefully when libXfixes.so.3 or the server-side XFIXES
   * extension is unavailable.
   */
  getCursorShape(): NativeCursorShape | null {
    return this.#addon.getCursorShape(this.#requireHandle());
  }

  close(): boolean {
    if (!this.#handle) return true;
    const ok = this.#addon.closeDisplay(this.#handle);
    this.#handle = null;
    return ok;
  }
}

/** Standalone window enumeration on an open capture (see method docs). */
export function listWindows(capture: NativeX11Capture): NativeWindowInfo[] {
  return capture.listWindows();
}

/** Standalone single-window capture on an open capture (see method docs). */
export function grabWindowRgba(
  capture: NativeX11Capture,
  windowId: number,
): NativeWindowFrameRgba {
  return capture.grabWindowRgba(windowId);
}

/** Standalone cursor-shape fetch on an open capture (see method docs). */
export function getCursorShape(capture: NativeX11Capture): NativeCursorShape | null {
  return capture.getCursorShape();
}

export class NativeX11Input {
  #handle: NativeHandle | null;
  #addon: X11HidAddon;

  constructor(displayName?: string) {
    this.#addon = loadX11HidAddon();
    const name = displayName ?? process.env.DISPLAY ?? ":0";
    this.#handle = this.#addon.openDisplay(name);
  }

  #requireHandle(): NativeHandle {
    if (!this.#handle) throw new Error("NativeX11Input: display already closed");
    return this.#handle;
  }

  /** Absolute pointer move via XTestFakeMotionEvent. */
  move(x: number, y: number): boolean {
    return this.#addon.injectMouseMove(this.#requireHandle(), x, y);
  }

  /** Relative pointer move via XTestFakeRelativeMotionEvent (FPS pointer lock). */
  moveRelative(dx: number, dy: number): boolean {
    if (typeof this.#addon.injectMouseMoveRelative !== "function") return false;
    return this.#addon.injectMouseMoveRelative(this.#requireHandle(), dx, dy);
  }

  /** Mouse button press/release (1=left, 2=middle, 3=right, 4/5=wheel). */
  button(button: number, down: boolean): boolean {
    return this.#addon.injectMouseButton(this.#requireHandle(), button, down);
  }

  /** Raw X11 keycode press/release via XTestFakeKeyEvent. */
  keycode(keycode: number, down: boolean): boolean {
    return this.#addon.injectKeycode(this.#requireHandle(), keycode, down);
  }

  /** Inject Unicode text directly via temporary X11 keysym mapping + XTestFakeKeyEvent. */
  injectUnicodeText(text: string): boolean {
    if (typeof this.#addon.injectUnicodeText !== "function") return false;
    return this.#addon.injectUnicodeText(this.#requireHandle(), text);
  }

  /** Native stylus injection via persistent /dev/uinput virtual tablet. */
  injectPen(pen: NativeX11PenPayload): boolean {
    if (typeof this.#addon.injectPen !== "function") return false;
    return this.#addon.injectPen(this.#requireHandle(), pen);
  }

  /** Native multi-contact touch injection via persistent /dev/uinput MT device. */
  injectTouch(contacts: NativeX11TouchContact[]): boolean {
    if (typeof this.#addon.injectTouch !== "function") return false;
    return this.#addon.injectTouch(this.#requireHandle(), contacts);
  }

  /** Release any active uinput pen/touch contacts without closing the display. */
  releasePointers(): boolean {
    if (!this.#handle || typeof this.#addon.releasePointers !== "function") return false;
    return this.#addon.releasePointers(this.#handle);
  }

  queryPointer(): NativePointer {
    return this.#addon.queryPointer(this.#requireHandle());
  }

  close(): boolean {
    if (!this.#handle) return true;
    const ok = this.#addon.closeDisplay(this.#handle);
    this.#handle = null;
    return ok;
  }
}

export interface NativeUinputGamepadAddonLike {
  openUinputGamepad?(devicePath?: string): NativeUinputGamepadHandle | null;
  emitUinputGamepadEvent?(handle: unknown, type: number, code: number, value: number): boolean;
  closeUinputGamepad?(handle: unknown): boolean;
}

/**
 * Standalone Linux `/dev/uinput` virtual Xbox 360 gamepad sink backed by
 * `yoyo_x11_hid.node` kernel ioctls (`UI_SET_EVBIT`, `UI_SET_KEYBIT`,
 * `UI_SET_ABSBIT`, `UI_ABS_SETUP`, `UI_DEV_SETUP`, `UI_DEV_CREATE`,
 * `UI_DEV_DESTROY`). Requires no X11 display handle and satisfies
 * `UinputDeviceSink`.
 */
export class NativeUinputGamepadSink {
  readonly path: string;
  #handle: NativeUinputGamepadHandle | null = null;
  #addon: NativeUinputGamepadAddonLike;

  constructor(devicePath = "/dev/uinput", addon?: NativeUinputGamepadAddonLike) {
    this.path = devicePath;
    this.#addon = addon ?? loadX11HidAddon();
    if (
      typeof this.#addon.openUinputGamepad !== "function" ||
      typeof this.#addon.emitUinputGamepadEvent !== "function" ||
      typeof this.#addon.closeUinputGamepad !== "function"
    ) {
      throw new Error(
        "yoyo_x11_hid.node does not export uinput gamepad functions (openUinputGamepad/emitUinputGamepadEvent/closeUinputGamepad)",
      );
    }
    const handle = this.#addon.openUinputGamepad(devicePath);
    if (!handle) {
      throw new Error(`NativeUinputGamepadSink: failed to initialize uinput gamepad at ${devicePath}`);
    }
    this.#handle = handle;
  }

  /**
   * Attempt to open and configure a virtual uinput gamepad, returning `null`
   * without throwing when the native addon or `/dev/uinput` is unavailable.
   */
  static tryOpen(
    devicePath = "/dev/uinput",
    addon?: NativeUinputGamepadAddonLike,
  ): NativeUinputGamepadSink | null {
    try {
      return new NativeUinputGamepadSink(devicePath, addon);
    } catch {
      return null;
    }
  }

  get ready(): boolean {
    return this.#handle !== null;
  }

  emit(ev: NativeUinputEvent): boolean {
    if (!this.#handle || typeof this.#addon.emitUinputGamepadEvent !== "function") return false;
    return this.#addon.emitUinputGamepadEvent(this.#handle, ev.type, ev.code, ev.value) === true;
  }

  close(): void {
    if (!this.#handle) return;
    const handle = this.#handle;
    this.#handle = null;
    try {
      this.#addon.closeUinputGamepad?.(handle);
    } catch {
      /* ignore teardown errors */
    }
  }
}
