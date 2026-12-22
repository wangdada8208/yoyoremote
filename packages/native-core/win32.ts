/**
 * TypeScript wrappers for the real Win32 screen-capture / HID / privacy
 * addon (`build/yoyo_win32.node`, source: `src/win_capture_hid.c`, built
 * by `build-win32.mjs`).
 *
 * Capture is DXGI 1.2 Desktop Duplication (`IDXGIOutputDuplication`) with
 * an automatic seamless GDI `BitBlt` + `GetDIBits` fallback, so
 * `grabFrameRgba()` always returns valid BGRA->RGBA8888 frames — including
 * on Session-0 services, RDP sessions and headless Windows VMs where
 * Desktop Duplication is unavailable. Input is real `SendInput` plus a
 * dynamic `SendSAS`; privacy is a `WDA_EXCLUDEFROMCAPTURE` topmost black
 * curtain over WASAPI host mute.
 *
 * On non-Windows hosts (or when the addon has not been built) every entry
 * point reports unavailability cleanly: `isWin32AddonAvailable()` is
 * false and the classes throw a clear "build on win32" error instead of
 * crashing the host process.
 */
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Win32MonitorInfo {
  index: number;
  deviceName: string;
  left: number;
  top: number;
  width: number;
  height: number;
  isPrimary: boolean;
  currentWidth: number;
  currentHeight: number;
  refreshHz: number;
  handle: number;
}

export interface Win32Capabilities {
  osVersion: string;
  osMajor: number;
  osMinor: number;
  osBuild: number;
  arch: string;
  dxgiAvailable: boolean;
  dxgiDuplicationAvailable: boolean;
  hasSendSas: boolean;
  sendSasAvailable: boolean;
  audioEndpointCount: number;
  monitorCount: number;
  monitors: Win32MonitorInfo[];
  isWindows: boolean;
  platform: string;
  version: string;
}

export interface Win32FrameRgba {
  width: number;
  height: number;
  /** Tight RGBA8888 pixels, row-major, length === width * height * 4. */
  data: Buffer;
  /** True when pixels arrived via DXGI Desktop Duplication. */
  usingDxgi: boolean;
  /** True when pixels arrived via the GDI BitBlt/GetDIBits fallback. */
  usingGdi: boolean;
  bytesPerLine: number;
}

export interface Win32WindowInfo {
  hwnd: number;
  title: string;
  className: string;
  left: number;
  top: number;
  width: number;
  height: number;
  isMinimized: boolean;
}

export interface Win32WindowFrameRgba {
  hwnd: number;
  title: string;
  width: number;
  height: number;
  data: Buffer;
  bytesPerLine: number;
  usingPrintWindow: boolean;
}

export interface NativeCaptureHandle {
  monitorIndex: number;
  deviceName: string;
  width: number;
  height: number;
  usingDxgi: boolean;
  usingGdi: boolean;
  originX: number;
  originY: number;
  _native: unknown;
}

export type Win32MouseButton = "left" | "middle" | "right" | "x1" | "x2";

export interface Win32PenPayload {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  tip: boolean;
  barrel: boolean;
  eraser: boolean;
  inRange: boolean;
  phase?: string;
  pointerId?: number;
}

export interface Win32TouchContact {
  id: number;
  x: number;
  y: number;
  pressure: number;
  phase: "start" | "move" | "end" | "cancel";
}

export interface Win32AudioLoopbackHandle {
  sampleRate: number;
  channels: number;
  frameSamples: number;
  frameBytes: number;
  _native: unknown;
}

export interface Win32ViGEmReport {
  padIndex: number;
  buttons: number;
  leftTrigger: number;
  rightTrigger: number;
  thumbLX: number;
  thumbLY: number;
  thumbRX: number;
  thumbRY: number;
}

export interface Win32ViGEmRumbleEvent {
  padIndex: number;
  strongMagnitude: number;
  weakMagnitude: number;
  durationMs: number;
  startDelayMs?: number;
  roomId?: string;
}

interface Win32Addon {
  version: string;
  addonVersion(): string;
  probeCapabilities(): Win32Capabilities;
  openCapture(monitorIndex?: number): NativeCaptureHandle;
  grabFrameRgba(handle: unknown): Win32FrameRgba;
  closeCapture(handle: unknown): boolean;
  injectMouseMove(x: number, y: number, absolute?: boolean): boolean;
  injectMouseButton(button: Win32MouseButton | number, down: boolean): boolean;
  injectMouseWheel(dx: number, dy: number): boolean;
  injectKey(vk: number, scan: number, down: boolean, extended?: boolean): boolean;
  injectUnicodeText?(text: string): boolean;
  sendSas(): boolean;
  injectPen?(pen: Win32PenPayload): boolean;
  injectTouch?(contacts: Win32TouchContact[]): boolean;
  closePointerDevices?(): boolean;
  setPrivacyCurtain(enabled: boolean): boolean;
  setHostMute(muted: boolean): boolean;
  openAudioLoopback?(): Win32AudioLoopbackHandle;
  readAudioFrame?(handle: unknown): Buffer | null;
  closeAudioLoopback?(handle: unknown): boolean;
  listWindows(): Win32WindowInfo[];
  grabWindowRgba(hwnd: number | { hwnd: number }): Win32WindowFrameRgba;
  setDisplayMode(deviceName: string, width: number, height: number, refreshHz?: number): boolean;
  restoreDisplayModes(): boolean;
  vigemConnect?(padIndex: number): boolean;
  vigemSubmitReport?(report: Win32ViGEmReport): boolean;
  vigemDisconnect?(padIndex?: number): boolean;
  vigemSetRumbleCallback?(cb: ((ev: Win32ViGEmRumbleEvent) => void) | null): boolean;
}

let cachedAddon: Win32Addon | null = null;
let cachedError: string | null = null;

export function win32AddonPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const envP = process.env.YOYO_NATIVE_DIR ? join(process.env.YOYO_NATIVE_DIR, "yoyo_win32.node") : null;
  if (envP && existsSync(envP)) return envP;
  return join(here, "build", "yoyo_win32.node");
}

/** True when running on win32 with a loadable yoyo_win32.node present. */
export function isWin32AddonAvailable(): boolean {
  if (process.platform !== "win32") return false;
  return existsSync(win32AddonPath());
}

/** Why the addon is unavailable (null when available). */
export function win32AddonUnavailableReason(): string | null {
  if (process.platform !== "win32") {
    return `yoyo_win32 is Windows-only (host platform: ${process.platform}); build with node packages/native-core/build-win32.mjs on win32`;
  }
  if (!existsSync(win32AddonPath())) {
    return `yoyo_win32.node not found at ${win32AddonPath()}; build with node packages/native-core/build-win32.mjs`;
  }
  try {
    loadWin32Addon();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Load (once) and return the compiled `yoyo_win32.node` addon. */
export function loadWin32Addon(): Win32Addon {
  if (cachedAddon) return cachedAddon;
  if (cachedError) throw new Error(cachedError);
  const path = win32AddonPath();
  if (!existsSync(path)) {
    const msg = `yoyo_win32.node not found at ${path}; build it on Windows with node packages/native-core/build-win32.mjs`;
    cachedError = msg;
    throw new Error(msg);
  }
  try {
    const req = createRequire(import.meta.url);
    const loaded = req(path) as Win32Addon;
    if (
      typeof loaded.probeCapabilities !== "function" ||
      typeof loaded.openCapture !== "function" ||
      typeof loaded.grabFrameRgba !== "function" ||
      typeof loaded.injectMouseMove !== "function" ||
      typeof loaded.setPrivacyCurtain !== "function" ||
      typeof loaded.setHostMute !== "function"
    ) {
      throw new Error("yoyo_win32.node loaded but lacks required exports (probeCapabilities/openCapture/grabFrameRgba/injectMouseMove/setPrivacyCurtain/setHostMute)");
    }
    cachedAddon = loaded;
    return loaded;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    cachedError = msg;
    throw new Error(`failed to load yoyo_win32.node: ${msg}`);
  }
}

/** Compile hint kept for callers/tests that want the canonical build path. */
export function buildWin32AddonPath(): string {
  return win32AddonPath();
}

/** Eager capability probe (throws on non-win32 / missing addon). */
export function probeNativeWin32(): { addonLoaded: boolean; version: string; capabilities: Win32Capabilities } {
  const addon = loadWin32Addon();
  return {
    addonLoaded: true,
    version: typeof addon.version === "string" ? addon.version : addon.addonVersion(),
    capabilities: addon.probeCapabilities(),
  };
}

export class NativeWin32Capture {
  readonly monitorIndex: number;
  readonly deviceName: string;
  readonly width: number;
  readonly height: number;
  readonly usingDxgi: boolean;
  readonly usingGdi: boolean;
  #handle: NativeCaptureHandle | null;
  #addon: Win32Addon;

  constructor(monitorIndex = 0) {
    this.#addon = loadWin32Addon();
    this.#handle = this.#addon.openCapture(monitorIndex);
    this.monitorIndex = this.#handle.monitorIndex;
    this.deviceName = this.#handle.deviceName;
    this.width = this.#handle.width;
    this.height = this.#handle.height;
    this.usingDxgi = this.#handle.usingDxgi;
    this.usingGdi = this.#handle.usingGdi;
  }

  #requireHandle(): NativeCaptureHandle {
    if (!this.#handle) throw new Error("NativeWin32Capture: capture already closed");
    return this.#handle;
  }

  /** Grab the monitor frame as tight RGBA8888 (DXGI, else GDI fallback). */
  grabFrameRgba(): Win32FrameRgba {
    return this.#addon.grabFrameRgba(this.#requireHandle());
  }

  close(): boolean {
    if (!this.#handle) return true;
    const ok = this.#addon.closeCapture(this.#handle);
    this.#handle = null;
    return ok;
  }
}

export class NativeWin32Input {
  #addon: Win32Addon;

  constructor() {
    this.#addon = loadWin32Addon();
  }

  /** Mouse move; `absolute=true` maps pixel coords to the full virtual desktop. */
  move(x: number, y: number, absolute = false): boolean {
    return this.#addon.injectMouseMove(x, y, absolute);
  }

  /** Mouse button press/release ("left"|"middle"|"right"|"x1"|"x2" or 1-5). */
  button(button: Win32MouseButton | number, down: boolean): boolean {
    return this.#addon.injectMouseButton(button, down);
  }

  /** Vertical (`dy`) / horizontal (`dx`) wheel ticks, 120 per notch. */
  wheel(dx: number, dy: number): boolean {
    return this.#addon.injectMouseWheel(dx, dy);
  }

  /** Virtual-key / scan-code press; `extended` sets KEYEVENTF_EXTENDEDKEY. */
  key(vk: number, scan: number, down: boolean, extended = false): boolean {
    return this.#addon.injectKey(vk, scan, down, extended);
  }

  /** Inject Unicode text directly via SendInput KEYEVENTF_UNICODE (no clipboard). */
  injectUnicodeText(text: string): boolean {
    if (typeof this.#addon.injectUnicodeText !== "function") return false;
    return this.#addon.injectUnicodeText(text);
  }

  /** Ctrl+Alt+Del via dynamic sas.dll SendSAS (false when unavailable). */
  sendSas(): boolean {
    return this.#addon.sendSas();
  }

  /** Native stylus injection via Win32 CreateSyntheticPointerDevice (PT_PEN). */
  injectPen(pen: Win32PenPayload): boolean {
    if (typeof this.#addon.injectPen !== "function") return false;
    return this.#addon.injectPen(pen);
  }

  /** Native multi-contact touch injection via Win32 PT_TOUCH synthetic pointer. */
  injectTouch(contacts: Win32TouchContact[]): boolean {
    if (typeof this.#addon.injectTouch !== "function") return false;
    return this.#addon.injectTouch(contacts);
  }

  /** Destroy synthetic pointer handles cleanly. */
  closePointerDevices(): boolean {
    if (typeof this.#addon.closePointerDevices !== "function") return true;
    return this.#addon.closePointerDevices();
  }

  releasePointers(): boolean {
    return this.closePointerDevices();
  }

  close(): boolean {
    return this.closePointerDevices();
  }
}

export class NativeWin32Privacy {
  #addon: Win32Addon;

  constructor() {
    this.#addon = loadWin32Addon();
  }

  /**
   * Show/hide the topmost layered black curtain. Physical viewers see
   * black; the window carries WDA_EXCLUDEFROMCAPTURE so DXGI/GDI capture
   * continues to see the real desktop cleanly.
   */
  setPrivacyCurtain(enabled: boolean): boolean {
    return this.#addon.setPrivacyCurtain(enabled);
  }

  /** WASAPI-mute (or unmute) the default render endpoint. Always restorable. */
  setHostMute(muted: boolean): boolean {
    return this.#addon.setHostMute(muted);
  }

  /**
   * Enable privacy (curtain + mute) and return a restore function that
   * guarantees both are undone — the safe pattern for assisted sessions.
   */
  enablePrivacy(): () => boolean {
    const curtain = this.setPrivacyCurtain(true);
    const mute = this.setHostMute(true);
    return () => {
      const c = this.setPrivacyCurtain(false);
      const m = this.setHostMute(false);
      return c && m && curtain && mute;
    };
  }
}

/** Enumerate visible top-level windows (EnumWindows). */
export function listWindows(): Win32WindowInfo[] {
  return loadWin32Addon().listWindows();
}

/** Capture a single window via PrintWindow(PW_RENDERFULLCONTENT). */
export function grabWindowRgba(hwnd: number | { hwnd: number }): Win32WindowFrameRgba {
  return loadWin32Addon().grabWindowRgba(hwnd);
}

/** Change a display mode (snapshotting the old one for restore). */
export function setDisplayMode(deviceName: string, width: number, height: number, refreshHz?: number): boolean {
  return loadWin32Addon().setDisplayMode(deviceName, width, height, refreshHz);
}

/** Restore every display mode snapshotted by `setDisplayMode`. */
export function restoreDisplayModes(): boolean {
  return loadWin32Addon().restoreDisplayModes();
}

/** True when on Windows and yoyo_win32.node exports WASAPI loopback capture. */
export function isWin32AudioLoopbackAvailable(): boolean {
  if (!isWin32AddonAvailable()) return false;
  try {
    const addon = loadWin32Addon();
    return (
      typeof addon.openAudioLoopback === "function" &&
      typeof addon.readAudioFrame === "function" &&
      typeof addon.closeAudioLoopback === "function"
    );
  } catch {
    return false;
  }
}

/**
 * Native Windows WASAPI loopback audio capture (48 kHz stereo s16le,
 * 960 samples/channel = 3,840 bytes per 20 ms frame).
 */
export class NativeWin32AudioLoopback {
  readonly sampleRate: number;
  readonly channels: number;
  readonly frameSamples: number;
  readonly frameBytes: number;
  #handle: Win32AudioLoopbackHandle | null;
  #addon: Win32Addon;

  constructor() {
    this.#addon = loadWin32Addon();
    if (
      typeof this.#addon.openAudioLoopback !== "function" ||
      typeof this.#addon.readAudioFrame !== "function" ||
      typeof this.#addon.closeAudioLoopback !== "function"
    ) {
      throw new Error("yoyo_win32.node does not export WASAPI loopback capture (openAudioLoopback/readAudioFrame/closeAudioLoopback)");
    }
    this.#handle = this.#addon.openAudioLoopback();
    this.sampleRate = this.#handle.sampleRate;
    this.channels = this.#handle.channels;
    this.frameSamples = this.#handle.frameSamples;
    this.frameBytes = this.#handle.frameBytes;
  }

  #requireHandle(): Win32AudioLoopbackHandle {
    if (!this.#handle) throw new Error("NativeWin32AudioLoopback: audio loopback already closed");
    return this.#handle;
  }

  /** Non-blocking read of one 20 ms 48 kHz stereo s16le frame (3,840 B), or null if not yet buffered. */
  readAudioFrame(): Buffer | null {
    return this.#addon.readAudioFrame!(this.#requireHandle());
  }

  /** Stop the WASAPI capture thread and release COM resources. Idempotent. */
  close(): boolean {
    if (!this.#handle) return true;
    const handle = this.#handle;
    this.#handle = null;
    return this.#addon.closeAudioLoopback!(handle);
  }
}

export interface Win32ViGEmAddonLike {
  vigemConnect?(padIndex: number): boolean;
  vigemSubmitReport?(report: Win32ViGEmReport): boolean;
  vigemDisconnect?(padIndex?: number): boolean;
  vigemSetRumbleCallback?(cb: ((ev: Win32ViGEmRumbleEvent) => void) | null): boolean;
}

/**
 * Native Windows ViGEmBus virtual Xbox 360 gamepad bridge backed by dynamic
 * `ViGEmClient.dll` loading in `yoyo_win32.node`. Satisfies `ViGEmBridgeLike`.
 */
export class NativeWin32ViGEmBridge {
  #addon: Win32ViGEmAddonLike;
  #closed = false;

  constructor(addon?: Win32ViGEmAddonLike) {
    this.#addon = addon ?? loadWin32Addon();
    if (
      typeof this.#addon.vigemConnect !== "function" ||
      typeof this.#addon.vigemSubmitReport !== "function" ||
      typeof this.#addon.vigemDisconnect !== "function"
    ) {
      throw new Error(
        "yoyo_win32.node does not export ViGEmClient bridge functions (vigemConnect/vigemSubmitReport/vigemDisconnect)",
      );
    }
  }

  /**
   * Attempt to create a `NativeWin32ViGEmBridge`, returning `null` cleanly
   * without throwing when the Win32 addon or ViGEm exports are unavailable.
   */
  static tryCreate(addon?: Win32ViGEmAddonLike): NativeWin32ViGEmBridge | null {
    try {
      return new NativeWin32ViGEmBridge(addon);
    } catch {
      return null;
    }
  }

  connect(padIndex: number): boolean {
    if (this.#closed) return false;
    return this.#addon.vigemConnect!(padIndex) === true;
  }

  submitReport(report: Win32ViGEmReport): boolean {
    if (this.#closed) return false;
    return this.#addon.vigemSubmitReport!(report) === true;
  }

  disconnect(padIndex?: number): void {
    try {
      if (padIndex === undefined) {
        this.#addon.vigemDisconnect!();
      } else {
        this.#addon.vigemDisconnect!(padIndex);
      }
    } catch {
      /* ignore teardown errors */
    }
  }

  onRumble(cb: (ev: Win32ViGEmRumbleEvent) => void): void {
    if (this.#closed || typeof this.#addon.vigemSetRumbleCallback !== "function") return;
    try {
      this.#addon.vigemSetRumbleCallback(cb);
    } catch {
      /* ignore if rumble callback unavailable */
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#addon.vigemSetRumbleCallback?.(null);
    } catch {
      /* ignore */
    }
    this.disconnect();
  }
}
