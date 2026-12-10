/**
 * TypeScript wrappers for the real X11/XShm/XTest + uinput native addon
 * (`build/yoyo_x11_hid.node`, source: `src/x11_hid.c`).
 *
 * The addon dlopen()s libX11.so.6 / libXext.so.6 / libXtst.so.6 itself, so
 * no X11 development packages are needed at build or run time. Capture is
 * zero-copy MIT-SHM (`XShmGetImage`) when the server allows it, with an
 * automatic `XGetImage` fallback; injection uses XTest; `/dev/uinput` is
 * probed against the real `<linux/uinput.h>` constants.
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

interface X11HidAddon {
  version: string;
  openDisplay(displayName?: string): NativeHandle;
  grabFrameRgba(handle: unknown, x?: number, y?: number, w?: number, h?: number): NativeFrameRgba;
  queryPointer(handle: unknown): NativePointer;
  injectMouseMove(handle: unknown, x: number, y: number): boolean;
  injectMouseButton(handle: unknown, button: number, down: boolean): boolean;
  injectKeycode(handle: unknown, keycode: number, down: boolean): boolean;
  closeDisplay(handle: unknown): boolean;
  probeUinput(): NativeUinputProbe;
}

let cachedAddon: X11HidAddon | null = null;

function addonPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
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

  close(): boolean {
    if (!this.#handle) return true;
    const ok = this.#addon.closeDisplay(this.#handle);
    this.#handle = null;
    return ok;
  }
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

  /** Mouse button press/release (1=left, 2=middle, 3=right, 4/5=wheel). */
  button(button: number, down: boolean): boolean {
    return this.#addon.injectMouseButton(this.#requireHandle(), button, down);
  }

  /** Raw X11 keycode press/release via XTestFakeKeyEvent. */
  keycode(keycode: number, down: boolean): boolean {
    return this.#addon.injectKeycode(this.#requireHandle(), keycode, down);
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
