/**
 * TypeScript wrappers for the real macOS CoreGraphics / CoreAudio /
 * AppKit native addon (`build/yoyo_macos.node`, source:
 * `src/mac_capture_hid.m`, built by `build-macos.mjs`).
 *
 * On non-macOS hosts every entry point fails safe:
 * `isMacOsAddonAvailable()` is false, `probeMacOsCapabilities()`
 * reports the platform honestly without touching the addon, and the
 * capture/input/privacy classes throw a clear "macOS-only" error.
 */
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeMacOsDisplay {
  displayId: number;
  /** Logical (point) width/height of the usable bounds. */
  width: number;
  height: number;
  /** Physical pixel width/height (2x logical on Retina). */
  pixelWidth: number;
  pixelHeight: number;
  /** pixelWidth / width — 2 on Retina, 1 otherwise. */
  backingScaleFactor: number;
  isMain: boolean;
  isBuiltin: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}

export type MacOsScreenRecordingPermission = "granted" | "denied" | "unavailable";

export interface NativeMacOsCapabilities {
  platform: string;
  version: string;
  osVersion: string;
  displays: NativeMacOsDisplay[];
  mainDisplayId: number;
  /** TCC Screen Recording granted? (CGPreflightScreenCaptureAccess) */
  screenCaptureGranted: boolean;
  /** Screen Recording permission status surfaced from probeCapabilities. */
  screenRecordingPermission?: MacOsScreenRecordingPermission;
  /** True on macOS 13+ when ScreenCaptureKit SCStream is available at runtime. */
  screenCaptureKitAvailable?: boolean;
  /** TCC Accessibility granted? (AXIsProcessTrusted) */
  accessibilityTrusted: boolean;
  audioDefaultOutputDeviceId: number;
  audioDefaultOutputDeviceName: string;
}

export interface NativeMacOsAudioHandle {
  sampleRate: number;
  channels: number;
  frameSamples: number;
  frameBytes: number;
}

export interface NativeMacOsFrame {
  width: number;
  height: number;
  /** Tight RGBA8888 pixels, row-major, length === width * height * 4. */
  data: Buffer;
  bytesPerLine: number;
  /** CoreGraphics call that produced the image. */
  api: string;
}

export interface NativeMacOsWindow {
  windowId: number;
  owner: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  layer: number;
  alpha: number;
  onScreen: boolean;
}

export interface NativeMacOsCaptureHandle {
  displayId: number;
  width: number;
  height: number;
  backingScaleFactor: number;
  _native?: unknown;
}

export interface NativeMacOsMuteResult {
  ok: boolean;
  deviceId: number;
  muted: boolean;
  previousMuted: boolean;
  error?: string;
}

export interface NativeMacOsDisplayModeResult {
  displayId: number;
  width: number;
  height: number;
  refreshHz: number;
}

export interface NativeMacOsPenPayload {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  tip: boolean;
  barrel: boolean;
  eraser: boolean;
  inRange?: boolean;
  phase?: string;
}

interface MacOsAddon {
  version: string;
  probeCapabilities(): NativeMacOsCapabilities;
  openCapture(displayId?: number): NativeMacOsCaptureHandle;
  grabFrameRgba(handle: unknown): NativeMacOsFrame;
  closeCapture(handle: unknown): boolean;
  listWindows(): NativeMacOsWindow[];
  grabWindowRgba(windowId: number): NativeMacOsFrame;
  injectMouseMove(x: number, y: number, dx?: number, dy?: number, relative?: boolean): boolean;
  injectMouseButton(button: number, down: boolean): boolean;
  injectMouseWheel(dx: number, dy: number): boolean;
  injectKey(macKeycode: number, down: boolean, flags?: number): boolean;
  injectUnicodeText?(text: string): boolean;
  injectPen?(pen: NativeMacOsPenPayload): boolean;
  setPrivacyCurtain(enabled: boolean): boolean;
  setHostMute(muted: boolean): NativeMacOsMuteResult;
  openAudioCapture?(): NativeMacOsAudioHandle;
  readAudioFrame?(handle: unknown): Buffer | null;
  closeAudioCapture?(handle: unknown): boolean;
  setDisplayMode(displayId: number, width: number, height: number, refreshHz?: number): NativeMacOsDisplayModeResult;
  restoreDisplayModes(): { restored: number };
}

let cachedAddon: MacOsAddon | null = null;
let cachedError: string | null = null;

export function macOsAddonPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const envP = process.env.YOYO_NATIVE_DIR ? join(process.env.YOYO_NATIVE_DIR, "yoyo_macos.node") : null;
  if (envP && existsSync(envP)) return envP;
  return join(here, "build", "yoyo_macos.node");
}

/** True only on darwin when the compiled addon exists and loads. */
export function isMacOsAddonAvailable(): boolean {
  if (process.platform !== "darwin") return false;
  if (!existsSync(macOsAddonPath())) return false;
  try {
    loadMacOsAddon();
    return true;
  } catch {
    return false;
  }
}

/** Load (once) and return the compiled `yoyo_macos.node` addon. */
export function loadMacOsAddon(): MacOsAddon {
  if (cachedAddon) return cachedAddon;
  if (cachedError) throw new Error(cachedError);
  if (process.platform !== "darwin") {
    throw new Error(
      `yoyo_macos.node is macOS-only (platform=${process.platform}); see packages/native-core/macos.ts`,
    );
  }
  const path = macOsAddonPath();
  if (!existsSync(path)) {
    const msg = `yoyo_macos.node not found at ${path}; build it with node packages/native-core/build-macos.mjs`;
    cachedError = msg;
    throw new Error(msg);
  }
  try {
    const req = createRequire(import.meta.url);
    const loaded = req(path) as MacOsAddon;
    if (
      !loaded ||
      typeof loaded.probeCapabilities !== "function" ||
      typeof loaded.openCapture !== "function" ||
      typeof loaded.grabFrameRgba !== "function" ||
      typeof loaded.injectMouseMove !== "function" ||
      typeof loaded.setPrivacyCurtain !== "function" ||
      typeof loaded.setHostMute !== "function"
    ) {
      throw new Error(
        "yoyo_macos.node loaded but lacks required exports (probeCapabilities/openCapture/grabFrameRgba/injectMouseMove/setPrivacyCurtain/setHostMute)",
      );
    }
    cachedAddon = loaded;
    return loaded;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    cachedError = msg;
    throw new Error(`failed to load yoyo_macos.node: ${msg}`);
  }
}

/** Compile hint kept for callers/tests that want the canonical build path. */
export function buildMacOsAddon(): string {
  return macOsAddonPath();
}

/**
 * Capabilities probe. On non-macOS (or without the addon) this never
 * throws: it reports the real platform and empty/denied TCC fields so
 * callers can branch on `screenCaptureGranted` uniformly.
 */
export function probeMacOsCapabilities(): NativeMacOsCapabilities {
  if (isMacOsAddonAvailable()) {
    const caps = loadMacOsAddon().probeCapabilities();
    return {
      ...caps,
      screenRecordingPermission:
        caps.screenRecordingPermission ?? (caps.screenCaptureGranted ? "granted" : "denied"),
    };
  }
  return {
    platform: process.platform,
    version: "unavailable",
    osVersion: "",
    displays: [],
    mainDisplayId: 0,
    screenCaptureGranted: false,
    screenRecordingPermission: "unavailable",
    screenCaptureKitAvailable: false,
    accessibilityTrusted: false,
    audioDefaultOutputDeviceId: 0,
    audioDefaultOutputDeviceName: "",
  };
}

/** Surface Screen Recording permission status from probeCapabilities without throwing. */
export function getMacOsScreenRecordingPermission(): MacOsScreenRecordingPermission {
  const caps = probeMacOsCapabilities();
  if (caps.screenRecordingPermission) return caps.screenRecordingPermission;
  return caps.screenCaptureGranted ? "granted" : "denied";
}

/** True on macOS when yoyo_macos.node exports ScreenCaptureKit audio capture. */
export function isMacOsAudioCaptureAvailable(): boolean {
  if (!isMacOsAddonAvailable()) return false;
  try {
    const addon = loadMacOsAddon();
    return (
      typeof addon.openAudioCapture === "function" &&
      typeof addon.readAudioFrame === "function" &&
      typeof addon.closeAudioCapture === "function"
    );
  } catch {
    return false;
  }
}

export class NativeMacOsCapture {
  readonly displayId: number;
  readonly width: number;
  readonly height: number;
  readonly backingScaleFactor: number;
  #handle: NativeMacOsCaptureHandle | null;
  #addon: MacOsAddon;

  constructor(displayId = 0) {
    this.#addon = loadMacOsAddon();
    this.#handle = this.#addon.openCapture(displayId);
    this.displayId = this.#handle.displayId;
    this.width = this.#handle.width;
    this.height = this.#handle.height;
    this.backingScaleFactor = this.#handle.backingScaleFactor;
  }

  #requireHandle(): NativeMacOsCaptureHandle {
    if (!this.#handle) throw new Error("NativeMacOsCapture: capture already closed");
    return this.#handle;
  }

  /** Grab the full display framebuffer as tight RGBA8888. */
  grabFrameRgba(): NativeMacOsFrame {
    return this.#addon.grabFrameRgba(this.#requireHandle());
  }

  listWindows(): NativeMacOsWindow[] {
    this.#requireHandle();
    return this.#addon.listWindows();
  }

  grabWindowRgba(windowId: number): NativeMacOsFrame {
    this.#requireHandle();
    return this.#addon.grabWindowRgba(windowId);
  }

  close(): boolean {
    if (!this.#handle) return true;
    const ok = this.#addon.closeCapture(this.#handle);
    this.#handle = null;
    return ok;
  }
}

export class NativeMacOsInput {
  #addon: MacOsAddon;

  constructor() {
    this.#addon = loadMacOsAddon();
  }

  /** Absolute move, or relative delta move when `relative` is true. */
  move(x: number, y: number, dx = 0, dy = 0, relative = false): boolean {
    return this.#addon.injectMouseMove(x, y, dx, dy, relative);
  }

  /** Mouse button press/release (0=left, 1=right, 2=middle). */
  button(button: number, down: boolean): boolean {
    return this.#addon.injectMouseButton(button, down);
  }

  wheel(dx: number, dy: number): boolean {
    return this.#addon.injectMouseWheel(dx, dy);
  }

  /** Raw macOS virtual keycode press/release with CGEventFlags. */
  key(macKeycode: number, down: boolean, flags = 0): boolean {
    return this.#addon.injectKey(macKeycode, down, flags);
  }

  /** Inject Unicode text directly via CGEventKeyboardSetUnicodeString (chunked <=20 UTF-16 units). */
  injectUnicodeText(text: string): boolean {
    if (typeof this.#addon.injectUnicodeText !== "function") return false;
    return this.#addon.injectUnicodeText(text);
  }

  /** Stylus injection via CGEvent tablet point fields. */
  injectPen(pen: NativeMacOsPenPayload): boolean {
    if (typeof this.#addon.injectPen !== "function") return false;
    return this.#addon.injectPen(pen);
  }
}

export class NativeMacOsPrivacy {
  #addon: MacOsAddon;
  #curtain = false;

  constructor() {
    this.#addon = loadMacOsAddon();
  }

  /** Capture-excluded black curtain (on) / remove it (off). */
  setPrivacyCurtain(enabled: boolean): boolean {
    const ok = this.#addon.setPrivacyCurtain(enabled);
    this.#curtain = enabled;
    return ok;
  }

  get curtainEnabled(): boolean {
    return this.#curtain;
  }

  close(): boolean {
    if (this.#curtain) return this.setPrivacyCurtain(false);
    return true;
  }
}

/** CoreAudio host-output mute with saved-state restore on unmute. */
export function setMacOsHostMute(muted: boolean): NativeMacOsMuteResult {
  return loadMacOsAddon().setHostMute(muted);
}

/** Switch a display mode; originals are restorable (snapshot kept in addon). */
export function setMacOsDisplayMode(
  displayId: number,
  width: number,
  height: number,
  refreshHz = 0,
): NativeMacOsDisplayModeResult {
  return loadMacOsAddon().setDisplayMode(displayId, width, height, refreshHz);
}

export function restoreMacOsDisplayModes(): { restored: number } {
  return loadMacOsAddon().restoreDisplayModes();
}

/**
 * Native macOS 13+ ScreenCaptureKit system audio capture (48 kHz stereo
 * s16le, 960 samples/channel = 3,840 bytes per 20 ms frame).
 */
export class NativeMacOsAudioCapture {
  readonly sampleRate: number;
  readonly channels: number;
  readonly frameSamples: number;
  readonly frameBytes: number;
  #handle: NativeMacOsAudioHandle | null;
  #addon: MacOsAddon;

  constructor() {
    this.#addon = loadMacOsAddon();
    if (
      typeof this.#addon.openAudioCapture !== "function" ||
      typeof this.#addon.readAudioFrame !== "function" ||
      typeof this.#addon.closeAudioCapture !== "function"
    ) {
      throw new Error(
        "yoyo_macos.node does not export ScreenCaptureKit audio capture (openAudioCapture/readAudioFrame/closeAudioCapture)",
      );
    }
    this.#handle = this.#addon.openAudioCapture();
    this.sampleRate = this.#handle.sampleRate;
    this.channels = this.#handle.channels;
    this.frameSamples = this.#handle.frameSamples;
    this.frameBytes = this.#handle.frameBytes;
  }

  #requireHandle(): NativeMacOsAudioHandle {
    if (!this.#handle) throw new Error("NativeMacOsAudioCapture: audio capture already closed");
    return this.#handle;
  }

  /** Non-blocking read of one 20 ms 48 kHz stereo s16le frame (3,840 B), or null if not yet buffered. */
  readAudioFrame(): Buffer | null {
    return this.#addon.readAudioFrame!(this.#requireHandle());
  }

  /** Stop the SCStream and release resources. Idempotent. */
  close(): boolean {
    if (!this.#handle) return true;
    const handle = this.#handle;
    this.#handle = null;
    return this.#addon.closeAudioCapture!(handle);
  }
}
