/**
 * Screen capture adapters.
 *
 * SyntheticCapture renders a crisp, interactive fake desktop (top bar, live
 * clock, cursor with click ripples, window boxes, telemetry sparkline,
 * display indicator) that visually responds to injected mouse/keyboard
 * events - the whole control loop is observable without a real display.
 *
 * NativeX11CaptureAdapter (v10 fast path) grabs live RGBA frames directly
 * via the compiled `yoyo_x11_hid.node` addon (XShm/XGetImage, ~89 FPS on
 * Xvfb) when `--capture x11` / `captureMode === "x11"` and DISPLAY is set.
 * Any open/grab failure falls back gracefully (see createCapture).
 *
 * v12 tri-platform native paths: on `win32` createCapture auto-tries
 * `NativeWin32Capture` (DXGI/GDI, packages/native-core/win32.ts) and on
 * `darwin` `NativeMacOsCapture` (CoreGraphics, packages/native-core/
 * macos.ts) whenever the compiled addon is built, falling back cleanly
 * to synthetic when it is not. Native adapters also expose live window
 * enumeration / single-window capture (and X11 cursor shape) through
 * the optional CaptureAdapter methods below.
 *
 * X11Capture (legacy) spawns `ffmpeg -f x11grab` and reads raw RGBA frames
 * from its stdout when DISPLAY and ffmpeg are available.
 *
 * Selection: `--capture synthetic|x11|auto` CLI flag or YOYO_CAPTURE env,
 * default `auto` (real X11 when possible, clean fallback to synthetic).
 */
import { spawn, spawnSync } from "node:child_process";
import { NativeX11Capture } from "../../native-core/x11-hid.ts";
import {
  NativeWin32Capture,
  listWindows as win32ListWindows,
  grabWindowRgba as win32GrabWindowRgba,
} from "../../native-core/win32.ts";
import { NativeMacOsCapture } from "../../native-core/macos.ts";
import type { DisplayInfo } from "./displays.ts";

export interface CaptureAdapter {
  readonly width: number;
  readonly height: number;
  /** Grab one frame as RGBA pixels (row-major, 4 bytes/pixel). */
  grab(): Uint8Array;
  /** Optional: external state the renderer should reflect (cursor, keys). */
  setState?(s: RemoteState): void;
  /** Optional: switch capture in-place to the specified display. Returns true on success. */
  selectDisplay?(display: DisplayInfo): boolean;
  /** v12: enumerate live top-level windows (native backends only). */
  listWindows?(): CaptureWindowInfo[];
  /** v12: capture one window by native id (native backends only). */
  grabWindowRgba?(windowId: number): CaptureWindowFrame;
  /** v12: real cursor shape + hotspot (X11/libXfixes; null when unavailable). */
  getCursorShape?(): CaptureCursorShape | null;
  close(): void;
}

/** One live top-level window, normalized across X11/Win32/macOS backends. */
export interface CaptureWindowInfo {
  /** Native window id: X11 XID, Win32 HWND, or macOS CGWindowID. */
  windowId: number;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** X11 map state (0=unmapped, 1=unviewable, 2=viewable); native-only. */
  mapState?: number;
  /** Owning app / window class when the backend reports one. */
  appName?: string;
  minimized?: boolean;
}

/** Single-window capture result (tight RGBA8888). */
export interface CaptureWindowFrame {
  width: number;
  height: number;
  data: Uint8Array;
  windowId?: number;
  x?: number;
  y?: number;
}

/** Real cursor image + hotspot (X11 libXfixes; normalized shape). */
export interface CaptureCursorShape {
  serial?: number;
  width: number;
  height: number;
  xhot?: number;
  yhot?: number;
  rgba: Uint8Array;
}

export interface RemoteState {
  mouseX: number;
  mouseY: number;
  mouseDown: boolean;
  /** last ~40 typed characters, newest last */
  typed: string;
  /** scroll offset in "pixels" */
  scrollY: number;
  /** which display index is selected (0 = primary) */
  displayIndex?: number;
  /** active window index to highlight (-1 = none) */
  activeWindow?: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 5x7 bitmap font (uppercase + digits + a few symbols). 1 = on pixel. */
const FONT: Record<string, number[][]> = buildFont();

function buildFont(): Record<string, number[][]> {
  const src: Record<string, string[]> = {
    A: [".##.", "#..#", "####", "#..#", "#..#"],
    B: ["###.", "#..#", "###.", "#..#", "###."],
    C: [".###", "#...", "#...", "#...", ".###"],
    D: ["###.", "#..#", "#..#", "#..#", "###."],
    E: ["####", "#...", "###.", "#...", "####"],
    F: ["####", "#...", "###.", "#...", "#..."],
    G: [".###", "#...", "#.##", "#..#", ".###"],
    H: ["#..#", "#..#", "####", "#..#", "#..#"],
    I: ["###", ".#.", ".#.", ".#.", "###"],
    J: ["..##", "...#", "...#", "#..#.", ".##.."],
    K: ["#..#", "#.#.", "##..", "#.#.", "#..#"],
    L: ["#...", "#...", "#...", "#...", "####"],
    M: ["#...#", "##.##", "#.#.#", "#...#", "#...#"],
    N: ["#..#", "##.#", "#.##", "#..#", "#..#"],
    O: [".##.", "#..#", "#..#", "#..#", ".##."],
    P: ["###.", "#..#", "###.", "#...", "#..."],
    Q: [".##.", "#..#", "#.#.", "#..#.", ".##.#"],
    R: ["###.", "#..#", "###.", "#.#.", "#..#"],
    S: [".###", "#...", ".##.", "...#", "###."],
    T: ["####", ".#.", ".#.", ".#.", ".#."],
    U: ["#..#", "#..#", "#..#", "#..#", ".##."],
    V: ["#...#", "#...#", "#...#", ".#.#.", "..#.."],
    W: ["#...#", "#...#", "#.#.#", "##.##", "#...#"],
    X: ["#..#", ".#.#.", "..#..", ".#.#.", "#..#"],
    Y: ["#...#", ".#.#.", "..#..", "..#..", "..#.."],
    Z: ["####", "..#.", ".#..", "#...", "####"],
    "0": [".##.", "#..#", "#..#", "#..#", ".##."],
    "1": [".#.", "##.", ".#.", ".#.", "###"],
    "2": ["###", "..#", ".##.", "#...", "####"],
    "3": ["###", "..#", ".##.", "...#", "###."],
    "4": ["#.#", "#.#", "####", "..#", "..#"],
    "5": ["####", "#...", "###.", "...#", "###."],
    "6": [".##.", "#...", "###.", "#..#", ".##."],
    "7": ["####", "..#", ".#.", ".#.", ".#."],
    "8": [".##.", "#..#", ".##.", "#..#", ".##."],
    "9": [".##.", "#..#", ".###", "...#", ".##."],
    ":": [".", "#", ".", "#", "."],
    ".": [".", ".", ".", ".", "#"],
    "-": ["...", "...", "###", "...", "..."],
    "/": ["...#", "..#.", ".#..", "#...", "...."],
    "(": ["..#", ".#.", ".#.", ".#.", "..#"],
    ")": ["#..", ".#.", ".#.", ".#.", "#.."],
    "%": ["#..#", "...#", ".#..", "#...", "#..#"],
    " ": ["..", "..", "..", "..", ".."],
  };
  const out: Record<string, number[][]> = {};
  for (const [ch, rows] of Object.entries(src)) {
    out[ch] = rows.map((r) => [...r].map((c) => (c === "#" ? 1 : 0)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Synthetic adapter: interactive fake desktop (1280x720)
// ---------------------------------------------------------------------------

const W = 1280;
const H = 720;

export class SyntheticCapture implements CaptureAdapter {
  readonly width = W;
  readonly height = H;
  private state: RemoteState = {
    mouseX: W / 2,
    mouseY: H / 2,
    mouseDown: false,
    typed: "",
    scrollY: 0,
    displayIndex: 0,
    activeWindow: 0,
  };
  private t = 0;
  private ripples: { x: number; y: number; born: number }[] = [];
  private lastDown = false;
  private spark = new Float32Array(96);
  private sparkHead = 0;
  private bgCache = new Map<number, Uint8Array>();

  private getWallpaper(di: number): Uint8Array {
    const cached = this.bgCache.get(di);
    if (cached) return cached;
    const bg = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) {
      const row = y * W * 4;
      for (let x = 0; x < W; x++) {
        const i = row + x * 4;
        const d = (x + y) % 97;
        bg[i] = (20 + Math.floor((x / W) * 28) + ((di * 13) % 36)) & 0xff;
        bg[i + 1] = (28 + Math.floor((y / H) * 26) + ((di * 7) % 24)) & 0xff;
        bg[i + 2] = clamp(52 + d * 0.35, 0, 255);
        bg[i + 3] = 255;
      }
    }
    this.bgCache.set(di, bg);
    return bg;
  }

  setState(s: RemoteState): void {
    this.state = s;
    if (s.mouseDown && !this.lastDown) {
      this.ripples.push({ x: s.mouseX, y: s.mouseY, born: this.t });
      if (this.ripples.length > 6) this.ripples.shift();
    }
    this.lastDown = s.mouseDown;
  }

  grab(): Uint8Array {
    this.t += 1;
    const { mouseX, mouseY, mouseDown, typed, scrollY, displayIndex, activeWindow } = this.state;
    const buf = new Uint8Array(W * H * 4);
    const di = clamp(displayIndex ?? 0, 0, 9);
    const aw = activeWindow ?? 0;

    // wallpaper: cached per displayIndex for ~15x faster capture & >95% live tile-diff savings
    buf.set(this.getWallpaper(di));

    // top menu bar
    this.rect(buf, 0, 0, W, 30, 14, 16, 22);
    this.text(buf, `YOYOREMOTE DISPLAY ${di + 1}`, 12, 8, 2, 140, 220, 255);
    this.text(buf, "FILE VIEW SESSION HELP", 260, 8, 2, 170, 175, 185);

    // live clock
    const now = new Date();
    const clock = [now.getHours(), now.getMinutes(), now.getSeconds()]
      .map((n) => String(n).padStart(2, "0"))
      .join(":");
    const cw = clock.length * 3 * 2;
    this.text(buf, clock, W - cw - 44, 8, 2, 235, 240, 250);

    // status dots
    for (let i = 0; i < 3; i++) {
      this.rect(buf, W - 30 + i * 8, 11, 5, 5, i <= di % 3 ? 80 : 40, i <= di % 3 ? 220 : 60, 120);
    }

    // windows
    const windows: { x: number; y: number; w: number; h: number; title: string; cr: number; cg: number; cb: number }[] = [
      { x: 40, y: 56, w: 460, h: 300, title: "TERMINAL", cr: 24, cg: 28, cb: 36 },
      { x: 420, y: 150, w: 460, h: 300, title: "FILES", cr: 30, cg: 36, cb: 48 },
      { x: 180, y: 320, w: 460, h: 300, title: "SETTINGS", cr: 36, cg: 42, cb: 56 },
    ];
    for (let i = 0; i < windows.length; i++) {
      const win = windows[i];
      const wy = win.y - (scrollY % 40);
      const active = i === aw;
      const dim = active ? 1 : 0.62;
      this.rect(buf, win.x, wy, win.w, win.h, win.cr * dim, win.cg * dim, win.cb * dim);
      this.rect(buf, win.x, wy, win.w, 26, 46 * dim, 52 * dim, 68 * dim);
      this.text(buf, win.title, win.x + 10, wy + 7, 2, active ? 220 : 130, active ? 235 : 140, 255);
      const dots: [number, number, number][] = [
        [255, 95, 86],
        [255, 189, 46],
        [39, 201, 63],
      ];
      for (let d = 0; d < 3; d++) {
        this.circle(buf, win.x + win.w - 14 - d * 14, wy + 13, 4, dots[d][0] * dim, dots[d][1] * dim, dots[d][2] * dim);
      }
      for (let line = 0; line < 8; line++) {
        const ly = wy + 40 + line * 18;
        const lw = 60 + ((line * 97 + i * 53) % Math.max(60, win.w - 120));
        this.rect(buf, win.x + 14, ly, lw, 6, 90 * dim, 100 * dim, 120 * dim);
      }
      if (active) this.border(buf, win.x - 1, wy - 1, win.w + 2, win.h + 2, 80, 160, 255);
    }

    // telemetry sparkline
    const SPX = 40;
    const SPY = 470;
    const SPW = 380;
    const SPH = 130;
    const sample =
      0.5 +
      0.32 * Math.sin(this.t / 9) +
      0.14 * Math.sin(this.t / 3.1) +
      Math.min(0.25, typed.length * 0.01) +
      0.05 * Math.sin((this.t + di * 17) / 2.3);
    this.spark[this.sparkHead] = clamp(sample, 0, 1);
    this.sparkHead = (this.sparkHead + 1) % this.spark.length;
    this.rect(buf, SPX - 8, SPY - 24, SPW + 16, SPH + 40, 16, 20, 28);
    this.text(buf, "CPU NET TELEMETRY", SPX, SPY - 18, 2, 150, 200, 255);
    for (let x = 0; x < SPW; x++) {
      const v = this.spark[(this.sparkHead + x) % this.spark.length];
      const yTop = SPY + SPH - v * SPH;
      this.rect(buf, SPX + x, yTop, 1, SPY + SPH - yTop + 1, 40, 200, 140);
    }
    for (let g = 0; g < 4; g++) {
      this.rect(buf, SPX, SPY + (SPH / 4) * g, SPW, 1, 40, 50, 66);
    }

    // typed text echo + caret
    if (typed) {
      const shown = typed.slice(-40);
      this.text(buf, shown, 80, H - 44, 3, 180, 255, 190);
      if (this.t % 30 < 15) {
        this.rect(buf, 80 + shown.length * 12, H - 46, 3, 18, 180, 255, 190);
      }
    }

    // display index indicator
    const indX = W - 160;
    const indY = H - 40;
    for (let i = 0; i < 4; i++) {
      const on = i === di;
      this.rect(buf, indX + i * 34, indY, 26, 18, on ? 70 : 34, on ? 170 : 44, on ? 255 : 62);
      this.text(buf, String(i + 1), indX + i * 34 + 9, indY + 4, 2, on ? 255 : 150, on ? 255 : 160, on ? 255 : 180);
    }

    // click ripples
    for (const r of this.ripples) {
      const age = this.t - r.born;
      if (age < 0 || age > 40) continue;
      const radius = 4 + age * 1.6;
      const alpha = 1 - age / 40;
      this.ring(buf, r.x, r.y, radius, Math.floor(120 * alpha) + 60, Math.floor(200 * alpha) + 40, 255);
    }
    this.ripples = this.ripples.filter((r) => this.t - r.born <= 40);

    // cursor
    const cx = clamp(Math.round(mouseX), 0, W - 1);
    const cy = clamp(Math.round(mouseY), 0, H - 1);
    this.drawCursor(buf, cx, cy, mouseDown);

    return buf;
  }

  close(): void {}

  // --- software raster helpers ------------------------------------------------

  private px(buf: Uint8Array, x: number, y: number, r: number, g: number, b: number) {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }

  private rect(buf: Uint8Array, x: number, y: number, w: number, h: number, r: number, g: number, b: number) {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(W, Math.floor(x + w));
    const y1 = Math.min(H, Math.floor(y + h));
    if (x0 >= x1 || y0 >= y1) return;
    const rr = clamp(Math.round(r), 0, 255);
    const gg = clamp(Math.round(g), 0, 255);
    const bb = clamp(Math.round(b), 0, 255);
    // Little-endian RGBA32 pack (0xAABBGGRR) for native Uint32Array.fill
    const rgba32 = ((255 << 24) | (bb << 16) | (gg << 8) | rr) >>> 0;
    const u32 = new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength >>> 2);
    for (let yy = y0; yy < y1; yy++) {
      const rowStart = yy * W;
      u32.fill(rgba32, rowStart + x0, rowStart + x1);
    }
  }

  private border(buf: Uint8Array, x: number, y: number, w: number, h: number, r: number, g: number, b: number) {
    this.rect(buf, x, y, w, 1, r, g, b);
    this.rect(buf, x, y + h - 1, w, 1, r, g, b);
    this.rect(buf, x, y, 1, h, r, g, b);
    this.rect(buf, x + w - 1, y, 1, h, r, g, b);
  }

  private circle(buf: Uint8Array, cx: number, cy: number, rad: number, r: number, g: number, b: number) {
    for (let dy = -rad; dy <= rad; dy++) {
      for (let dx = -rad; dx <= rad; dx++) {
        if (dx * dx + dy * dy <= rad * rad) this.px(buf, cx + dx, cy + dy, r, g, b);
      }
    }
  }

  private ring(buf: Uint8Array, cx: number, cy: number, rad: number, r: number, g: number, b: number) {
    const steps = Math.max(16, Math.floor(rad * 4));
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      this.px(buf, Math.round(cx + Math.cos(a) * rad), Math.round(cy + Math.sin(a) * rad), r, g, b);
    }
  }

  private text(buf: Uint8Array, s: string, x: number, y: number, scale: number, r: number, g: number, b: number) {
    let px = x;
    for (const ch of s.toUpperCase()) {
      const glyph = FONT[ch] ?? FONT[" "];
      for (let row = 0; row < glyph.length; row++) {
        for (let col = 0; col < glyph[row].length; col++) {
          if (!glyph[row][col]) continue;
          this.rect(buf, px + col * scale, y + row * scale, scale, scale, r, g, b);
        }
      }
      px += (glyph[0].length + 1) * scale;
    }
  }

  private drawCursor(buf: Uint8Array, x: number, y: number, down: boolean) {
    const c = down ? 255 : 235;
    for (let dy = 0; dy < 16; dy++) {
      const w = Math.min(16 - dy, 9);
      this.rect(buf, x, y + dy, w, 1, c, c, c);
    }
    this.rect(buf, x + 4, y + 11, 3, 7, c, c, c);
    for (let dy = 0; dy < 16; dy++) {
      this.px(buf, x - 1, y + dy, 20, 20, 20);
    }
    if (down) this.ring(buf, x + 2, y + 2, 10, 255, 120, 90);
  }
}

// ---------------------------------------------------------------------------
// Native X11 adapter (v10 fast path): yoyo_x11_hid.node XShm/XGetImage
// ---------------------------------------------------------------------------

/** Structural view of the native capture handle (avoids a hard import). */
interface NativeGrabFrame {
  width: number;
  height: number;
  data: Buffer;
  usingShm: boolean;
}
/** Structural mirrors of the v12 x11-hid.ts window/cursor exports. */
interface NativeX11WindowInfoLike {
  windowId: number;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  mapState: number;
}
interface NativeX11WindowFrameLike {
  width: number;
  height: number;
  data: Buffer;
  windowId: number;
  x: number;
  y: number;
}
interface NativeX11CursorShapeLike {
  serial: number;
  width: number;
  height: number;
  xhot: number;
  yhot: number;
  rgba: Buffer;
}
interface NativeX11CaptureLike {
  readonly width: number;
  readonly height: number;
  readonly usingShm: boolean;
  grabFrameRgba(): NativeGrabFrame;
  grabRegionRgba?(x: number, y: number, width: number, height: number): NativeGrabFrame;
  listWindows?(): NativeX11WindowInfoLike[];
  grabWindowRgba?(windowId: number): NativeX11WindowFrameLike;
  getCursorShape?(): NativeX11CursorShapeLike | null;
  close(): boolean;
}

let nativeCaptureCtor: (new (displayName?: string) => NativeX11CaptureLike) | null | undefined;

/**
 * Resolve the statically imported `NativeX11Capture` class. The underlying
 * `yoyo_x11_hid.node` binary is still loaded lazily inside `NativeX11Capture`
 * on construction, so importing this module never touches the addon on
 * non-X11 hosts.
 */
function loadNativeX11CaptureCtor(): (new (displayName?: string) => NativeX11CaptureLike) | null {
  if (nativeCaptureCtor !== undefined) return nativeCaptureCtor;
  nativeCaptureCtor = typeof NativeX11Capture === "function" ? NativeX11Capture : null;
  return nativeCaptureCtor;
}

/** True when the native X11 addon class can be loaded at all. */
export function isNativeX11CaptureAvailable(): boolean {
  return loadNativeX11CaptureCtor() !== null;
}

/**
 * CaptureAdapter backed by `NativeX11Capture`. Construction opens the X
 * display eagerly and throws when it cannot — `createCapture` catches
 * that and falls back. `grab()` returns tight RGBA8888.
 */
export class NativeX11CaptureAdapter implements CaptureAdapter {
  readonly usingShm: boolean;
  private inner: NativeX11CaptureLike;
  private region: { x: number; y: number; width: number; height: number } | null = null;
  private closed = false;
  private state: RemoteState | null = null;

  constructor(displayNameOrOpts?: string | { displayName?: string; inner?: NativeX11CaptureLike }) {
    if (displayNameOrOpts && typeof displayNameOrOpts === "object" && displayNameOrOpts.inner) {
      this.inner = displayNameOrOpts.inner;
    } else {
      const displayName = typeof displayNameOrOpts === "string" ? displayNameOrOpts : displayNameOrOpts?.displayName;
      const Ctor = loadNativeX11CaptureCtor();
      if (!Ctor) throw new Error("NativeX11Capture addon unavailable (yoyo_x11_hid.node not built)");
      this.inner = new Ctor(displayName ?? process.env.DISPLAY ?? ":0");
    }
    this.usingShm = this.inner.usingShm;
  }

  get width(): number {
    return this.region ? this.region.width : this.inner.width;
  }

  get height(): number {
    return this.region ? this.region.height : this.inner.height;
  }

  setState(s: RemoteState): void {
    this.state = s;
  }

  selectDisplay(display: DisplayInfo): boolean {
    if (this.closed) return false;
    if (
      !display ||
      !Number.isFinite(display.x) ||
      !Number.isFinite(display.y) ||
      !Number.isFinite(display.width) ||
      !Number.isFinite(display.height)
    ) {
      return false;
    }
    const gx = Math.max(0, Math.round(display.x));
    const gy = Math.max(0, Math.round(display.y));
    const gw = Math.min(Math.round(display.width), this.inner.width - gx);
    const gh = Math.min(Math.round(display.height), this.inner.height - gy);
    if (gw <= 0 || gh <= 0) return false;
    const isFullRoot = gx === 0 && gy === 0 && gw === this.inner.width && gh === this.inner.height;
    if (!isFullRoot && typeof this.inner.grabRegionRgba !== "function") {
      return false;
    }
    this.region = { x: gx, y: gy, width: gw, height: gh };
    return true;
  }

  grab(): Uint8Array {
    if (this.closed) throw new Error("NativeX11CaptureAdapter: closed");
    const frame =
      this.region && typeof this.inner.grabRegionRgba === "function"
        ? this.inner.grabRegionRgba(this.region.x, this.region.y, this.region.width, this.region.height)
        : this.inner.grabFrameRgba();
    // Native addon already returns tight RGBA; copy so callers may retain
    // the buffer across grabs (encoder keeps `prev` snapshots).
    return new Uint8Array(frame.data);
  }

  /** Last remote state pushed via setState (diagnostics). */
  get remoteState(): RemoteState | null {
    return this.state;
  }

  /**
   * v12: enumerate top-level X11 windows via `NativeX11Capture.listWindows()`
   * (packages/native-core/x11-hid.ts). Throws when closed or when the loaded
   * addon predates the v12 window API, so callers can fall back cleanly.
   */
  listWindows(): CaptureWindowInfo[] {
    if (this.closed) throw new Error("NativeX11CaptureAdapter: closed");
    if (typeof this.inner.listWindows !== "function") {
      throw new Error("NativeX11Capture addon does not expose listWindows() (rebuild yoyo_x11_hid.node)");
    }
    return this.inner.listWindows().map((w) => ({
      windowId: w.windowId,
      title: w.title ?? "",
      x: w.x,
      y: w.y,
      width: w.width,
      height: w.height,
      mapState: w.mapState,
    }));
  }

  /**
   * v12: capture one X11 window by XID via `NativeX11Capture.grabWindowRgba()`.
   * Throws for unknown/destroyed/unmapped ids (callers fall back to desktop).
   */
  grabWindowRgba(windowId: number): CaptureWindowFrame {
    if (this.closed) throw new Error("NativeX11CaptureAdapter: closed");
    if (!Number.isInteger(windowId) || windowId <= 0) {
      throw new Error(`NativeX11CaptureAdapter.grabWindowRgba: invalid windowId ${String(windowId)}`);
    }
    if (typeof this.inner.grabWindowRgba !== "function") {
      throw new Error("NativeX11Capture addon does not expose grabWindowRgba() (rebuild yoyo_x11_hid.node)");
    }
    const frame = this.inner.grabWindowRgba(windowId);
    return {
      width: frame.width,
      height: frame.height,
      data: new Uint8Array(frame.data),
      windowId: frame.windowId,
      x: frame.x,
      y: frame.y,
    };
  }

  /**
   * v12: real RGBA cursor shape + hotspot via `NativeX11Capture.getCursorShape()`
   * (libXfixes). Returns null gracefully when libXfixes/the XFIXES extension
   * is unavailable, or when the loaded addon predates the cursor API.
   */
  getCursorShape(): CaptureCursorShape | null {
    if (this.closed) throw new Error("NativeX11CaptureAdapter: closed");
    if (typeof this.inner.getCursorShape !== "function") return null;
    const shape = this.inner.getCursorShape();
    if (!shape) return null;
    return {
      serial: shape.serial,
      width: shape.width,
      height: shape.height,
      xhot: shape.xhot,
      yhot: shape.yhot,
      rgba: new Uint8Array(shape.rgba),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.inner.close();
    } catch {
      /* display already gone */
    }
  }
}

// ---------------------------------------------------------------------------
// X11 adapter: ffmpeg x11grab -> raw RGBA from stdout
// ---------------------------------------------------------------------------

export class X11Capture implements CaptureAdapter {
  readonly width: number;
  readonly height: number;
  private proc: import("node:child_process").ChildProcess | null = null;
  private display: string;
  private frameSize: number;
  private leftover: Buffer = Buffer.alloc(0);
  private lastFrame: Uint8Array | null = null;

  constructor(width = 1280, height = 720, display = process.env.DISPLAY ?? ":0") {
    this.width = width;
    this.height = height;
    this.display = display;
    this.frameSize = width * height * 4;
  }

  grab(): Uint8Array {
    if (!this.proc) {
      
      this.proc = spawn(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "x11grab",
          "-video_size",
          `${this.width}x${this.height}`,
          "-i",
          this.display,
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgba",
          "pipe:1",
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      this.proc.on("error", () => {
        this.proc = null;
      });
      this.proc.on("exit", () => {
        this.proc = null;
      });
      (this.proc.stdout as NodeJS.ReadableStream).on("data", (chunk: Buffer) => {
        if (chunk.length === 0) return;
        const combined = this.leftover.length === 0 ? chunk : Buffer.concat([this.leftover, chunk]);
        const fullFrames = Math.floor(combined.length / this.frameSize);
        if (fullFrames > 0) {
          const lastStart = (fullFrames - 1) * this.frameSize;
          this.lastFrame = new Uint8Array(combined.subarray(lastStart, lastStart + this.frameSize));
          const remStart = fullFrames * this.frameSize;
          this.leftover = remStart < combined.length ? Buffer.from(combined.subarray(remStart)) : Buffer.alloc(0);
        } else {
          this.leftover = this.leftover.length === 0 ? Buffer.from(chunk) : combined;
        }
      });
    }
    if (!this.lastFrame) throw new Error(`X11 capture warmup (display=${this.display})`);
    return this.lastFrame;
  }

  close(): void {
    this.proc?.stdout?.removeAllListeners("data");
    this.proc?.kill("SIGKILL");
    this.proc = null;
    this.leftover = Buffer.alloc(0);
  }
}

// ---------------------------------------------------------------------------
// Native Win32 adapter (v12): yoyo_win32.node DXGI/GDI capture
// (packages/native-core/win32.ts `NativeWin32Capture`)
// ---------------------------------------------------------------------------

interface NativeWin32GrabFrameLike {
  width: number;
  height: number;
  data: Buffer;
  usingDxgi: boolean;
  usingGdi: boolean;
  bytesPerLine: number;
}
interface NativeWin32WindowInfoLike {
  hwnd: number;
  title: string;
  className: string;
  left: number;
  top: number;
  width: number;
  height: number;
  isMinimized: boolean;
}
interface NativeWin32WindowFrameLike {
  hwnd: number;
  title: string;
  width: number;
  height: number;
  data: Buffer;
  bytesPerLine: number;
  usingPrintWindow: boolean;
}
interface NativeWin32CaptureLike {
  readonly width: number;
  readonly height: number;
  readonly usingDxgi: boolean;
  readonly usingGdi: boolean;
  grabFrameRgba(): NativeWin32GrabFrameLike;
  close(): boolean;
}
interface NativeWin32CaptureModuleLike {
  NativeWin32Capture?: new (monitorIndex?: number) => NativeWin32CaptureLike;
  listWindows?: () => NativeWin32WindowInfoLike[];
  grabWindowRgba?: (hwnd: number) => NativeWin32WindowFrameLike;
}

let nativeWin32CaptureMod: NativeWin32CaptureModuleLike | null | undefined;

/** Resolve `NativeWin32Capture` on win32 only; null otherwise. Never throws. */
function loadNativeWin32CaptureModule(): NativeWin32CaptureModuleLike | null {
  if (nativeWin32CaptureMod !== undefined) return nativeWin32CaptureMod;
  nativeWin32CaptureMod = null;
  if (process.platform !== "win32") return null;
  if (typeof NativeWin32Capture === "function") {
    nativeWin32CaptureMod = {
      NativeWin32Capture,
      listWindows: win32ListWindows,
      grabWindowRgba: win32GrabWindowRgba,
    };
  }
  return nativeWin32CaptureMod;
}

/** True when the `NativeWin32Capture` class can be loaded (win32 + built addon). */

/**
 * CaptureAdapter backed by `NativeWin32Capture`. Construction throws when
 * the addon is not built / cannot open a capture — `createCapture` catches
 * that and falls back gracefully. `grab()` returns tight RGBA8888.
 */
export class NativeWin32CaptureAdapter implements CaptureAdapter {
  private inner: NativeWin32CaptureLike;
  private mod: NativeWin32CaptureModuleLike;
  private closed = false;
  private state: RemoteState | null = null;

  constructor(monitorIndexOrOpts: number | { monitorIndex?: number; mod?: NativeWin32CaptureModuleLike } = 0) {
    const opts = typeof monitorIndexOrOpts === "object" && monitorIndexOrOpts !== null ? monitorIndexOrOpts : { monitorIndex: monitorIndexOrOpts };
    const mod = opts.mod ?? loadNativeWin32CaptureModule();
    if (!mod?.NativeWin32Capture) throw new Error("NativeWin32Capture addon unavailable (yoyo_win32.node not built)");
    this.mod = mod;
    this.inner = new mod.NativeWin32Capture(opts.monitorIndex ?? 0);
  }

  get width(): number {
    return this.inner.width;
  }

  get height(): number {
    return this.inner.height;
  }

  get usingDxgi(): boolean {
    return this.inner.usingDxgi;
  }

  get usingGdi(): boolean {
    return this.inner.usingGdi;
  }

  setState(s: RemoteState): void {
    this.state = s;
  }

  selectDisplay(display: DisplayInfo): boolean {
    if (this.closed || !this.mod.NativeWin32Capture) return false;
    const targetMonitorIndex = typeof display.nativeId === "number" ? display.nativeId : display.index;
    let next: NativeWin32CaptureLike;
    try {
      next = new this.mod.NativeWin32Capture(targetMonitorIndex);
    } catch {
      return false;
    }
    const prev = this.inner;
    this.inner = next;
    try {
      prev.close();
    } catch {
      /* previous capture already gone */
    }
    return true;
  }

  grab(): Uint8Array {
    if (this.closed) throw new Error("NativeWin32CaptureAdapter: closed");
    return new Uint8Array(this.inner.grabFrameRgba().data);
  }

  /** Last remote state pushed via setState (diagnostics). */
  get remoteState(): RemoteState | null {
    return this.state;
  }

  /** v12: enumerate visible top-level windows via win32.ts `listWindows()` (EnumWindows). */
  listWindows(): CaptureWindowInfo[] {
    if (this.closed) throw new Error("NativeWin32CaptureAdapter: closed");
    if (typeof this.mod.listWindows !== "function") {
      throw new Error("NativeWin32Capture addon does not expose listWindows() (rebuild yoyo_win32.node)");
    }
    return this.mod.listWindows().map((w) => ({
      windowId: w.hwnd,
      title: w.title ?? "",
      x: w.left,
      y: w.top,
      width: w.width,
      height: w.height,
      appName: w.className,
      minimized: w.isMinimized,
    }));
  }

  /** v12: capture one window by HWND via win32.ts `grabWindowRgba()` (PrintWindow). */
  grabWindowRgba(windowId: number): CaptureWindowFrame {
    if (this.closed) throw new Error("NativeWin32CaptureAdapter: closed");
    if (!Number.isInteger(windowId) || windowId <= 0) {
      throw new Error(`NativeWin32CaptureAdapter.grabWindowRgba: invalid windowId ${String(windowId)}`);
    }
    if (typeof this.mod.grabWindowRgba !== "function") {
      throw new Error("NativeWin32Capture addon does not expose grabWindowRgba() (rebuild yoyo_win32.node)");
    }
    const frame = this.mod.grabWindowRgba(windowId);
    return {
      width: frame.width,
      height: frame.height,
      data: new Uint8Array(frame.data),
      windowId: frame.hwnd,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.inner.close();
    } catch {
      /* capture already gone */
    }
  }
}

// ---------------------------------------------------------------------------
// Native macOS adapter (v12): yoyo_macos.node CoreGraphics capture
// (packages/native-core/macos.ts `NativeMacOsCapture`)
// ---------------------------------------------------------------------------

interface NativeMacOsGrabFrameLike {
  width: number;
  height: number;
  data: Buffer;
  bytesPerLine: number;
  api: string;
}
interface NativeMacOsWindowLike {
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
interface NativeMacOsCaptureLike {
  readonly displayId: number;
  readonly width: number;
  readonly height: number;
  grabFrameRgba(): NativeMacOsGrabFrameLike;
  listWindows(): NativeMacOsWindowLike[];
  grabWindowRgba(windowId: number): NativeMacOsGrabFrameLike;
  close(): boolean;
}
interface NativeMacOsCaptureModuleLike {
  NativeMacOsCapture?: new (displayId?: number) => NativeMacOsCaptureLike;
}

let nativeMacOsCaptureMod: NativeMacOsCaptureModuleLike | null | undefined;

/** Resolve `NativeMacOsCapture` on darwin only; null otherwise. Never throws. */
function loadNativeMacOsCaptureModule(): NativeMacOsCaptureModuleLike | null {
  if (nativeMacOsCaptureMod !== undefined) return nativeMacOsCaptureMod;
  nativeMacOsCaptureMod = null;
  if (process.platform !== "darwin") return null;
  if (typeof NativeMacOsCapture === "function") {
    nativeMacOsCaptureMod = { NativeMacOsCapture };
  }
  return nativeMacOsCaptureMod;
}

/** True when the `NativeMacOsCapture` class can be loaded (darwin + built addon). */

/**
 * CaptureAdapter backed by `NativeMacOsCapture`. Construction throws when
 * the addon is not built / cannot open a capture — `createCapture` catches
 * that and falls back gracefully. `grab()` returns tight RGBA8888.
 */
export class NativeMacOsCaptureAdapter implements CaptureAdapter {
  private inner: NativeMacOsCaptureLike;
  private mod: NativeMacOsCaptureModuleLike;
  private closed = false;
  private state: RemoteState | null = null;

  constructor(displayIdOrOpts: number | { displayId?: number; mod?: NativeMacOsCaptureModuleLike } = 0) {
    const opts = typeof displayIdOrOpts === "object" && displayIdOrOpts !== null ? displayIdOrOpts : { displayId: displayIdOrOpts };
    const mod = opts.mod ?? loadNativeMacOsCaptureModule();
    if (!mod?.NativeMacOsCapture) throw new Error("NativeMacOsCapture addon unavailable (yoyo_macos.node not built)");
    this.mod = mod;
    this.inner = new mod.NativeMacOsCapture(opts.displayId ?? 0);
  }

  get displayId(): number {
    return this.inner.displayId;
  }

  get width(): number {
    return this.inner.width;
  }

  get height(): number {
    return this.inner.height;
  }

  setState(s: RemoteState): void {
    this.state = s;
  }

  selectDisplay(display: DisplayInfo): boolean {
    if (this.closed || !this.mod.NativeMacOsCapture) return false;
    const targetDisplayId = typeof display.nativeId === "number" ? display.nativeId : display.index;
    let next: NativeMacOsCaptureLike;
    try {
      next = new this.mod.NativeMacOsCapture(targetDisplayId);
    } catch {
      return false;
    }
    const prev = this.inner;
    this.inner = next;
    try {
      prev.close();
    } catch {
      /* previous capture already gone */
    }
    return true;
  }

  grab(): Uint8Array {
    if (this.closed) throw new Error("NativeMacOsCaptureAdapter: closed");
    return new Uint8Array(this.inner.grabFrameRgba().data);
  }

  /** Last remote state pushed via setState (diagnostics). */
  get remoteState(): RemoteState | null {
    return this.state;
  }

  /** v12: enumerate on-screen windows via `NativeMacOsCapture.listWindows()`. */
  listWindows(): CaptureWindowInfo[] {
    if (this.closed) throw new Error("NativeMacOsCaptureAdapter: closed");
    return this.inner.listWindows().map((w) => ({
      windowId: w.windowId,
      title: w.title ?? "",
      x: w.x,
      y: w.y,
      width: w.width,
      height: w.height,
      appName: w.owner,
    }));
  }

  /** v12: capture one window by CGWindowID via `NativeMacOsCapture.grabWindowRgba()`. */
  grabWindowRgba(windowId: number): CaptureWindowFrame {
    if (this.closed) throw new Error("NativeMacOsCaptureAdapter: closed");
    if (!Number.isInteger(windowId) || windowId <= 0) {
      throw new Error(`NativeMacOsCaptureAdapter.grabWindowRgba: invalid windowId ${String(windowId)}`);
    }
    const frame = this.inner.grabWindowRgba(windowId);
    return {
      width: frame.width,
      height: frame.height,
      data: new Uint8Array(frame.data),
      windowId,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.inner.close();
    } catch {
      /* capture already gone */
    }
  }
}

// ---------------------------------------------------------------------------
// factory
// ---------------------------------------------------------------------------

export function haveFfmpeg(): boolean {
  try {
    const r = spawnSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

export type CaptureKind = "synthetic" | "x11" | "auto" | "win32" | "macos" | "native";

const CAPTURE_FALLBACK_WARNED = new Set<string>();

function warnCaptureFallback(kind: string, err: unknown): void {
  const key = `${kind}:${err instanceof Error ? err.message : String(err)}`;
  if (CAPTURE_FALLBACK_WARNED.has(key)) return;
  CAPTURE_FALLBACK_WARNED.add(key);
  console.log(
    `[capture] ${kind} capture unavailable (${err instanceof Error ? err.message : String(err)}); falling back`,
  );
}

/**
 * Try the native X11 fast path; on any failure fall back to the legacy
 * ffmpeg X11Capture when DISPLAY+ffmpeg exist, else synthetic. Never throws.
 */
function tryNativeX11OrFallback(display?: string): CaptureAdapter {
  try {
    return new NativeX11CaptureAdapter(display);
  } catch (err) {
    warnCaptureFallback("native X11", err);
  }
  if (process.env.DISPLAY && haveFfmpeg()) {
    try {
      return new X11Capture(1280, 720, display ?? process.env.DISPLAY);
    } catch (err) {
      warnCaptureFallback("native X11 (ffmpeg)", err);
    }
  }
  return new SyntheticCapture();
}

export function createCapture(kindArg?: string): CaptureAdapter {
  const kind = (kindArg ?? process.env.YOYO_CAPTURE ?? "auto") as CaptureKind;
  if (kind === "synthetic") return new SyntheticCapture();
  // v12: on win32 auto-try the DXGI/GDI native capture when the addon is
  // built (graceful synthetic fallback otherwise); explicit
  // `--capture win32|native` takes the same path.
  if (process.platform === "win32") {
    if (kind === "auto" || kind === "win32" || kind === "native") return tryNativeWin32OrFallback();
    if (kind === "macos") {
      warnCaptureFallback("native macOS", new Error(`macOS capture requested on platform ${process.platform}`));
      return new SyntheticCapture();
    }
  }
  // v12: on darwin auto-try the CoreGraphics native capture when the addon
  // is built (graceful synthetic fallback otherwise).
  if (process.platform === "darwin") {
    if (kind === "auto" || kind === "macos" || kind === "native") return tryNativeMacOsOrFallback();
    if (kind === "win32") {
      warnCaptureFallback("native Win32", new Error(`Win32 capture requested on platform ${process.platform}`));
      return new SyntheticCapture();
    }
  }
  if (kind === "win32" || kind === "macos" || kind === "native") {
    // Explicit native request on a non-matching platform: clean fallback.
    warnCaptureFallback(
      kind === "win32" ? "native Win32" : kind === "macos" ? "native macOS" : "native",
      new Error(`${kind} capture requested on platform ${process.platform}`),
    );
    return new SyntheticCapture();
  }
  if (kind === "x11") {
    // `--capture x11`: native fast path first (when DISPLAY is set),
    // graceful fallback to ffmpeg/synthetic if X11 open fails.
    if (process.env.DISPLAY) return tryNativeX11OrFallback();
    return new X11Capture();
  }
  // auto (linux/other): native X11 when DISPLAY set, else ffmpeg X11, else synthetic
  if (process.env.DISPLAY) return tryNativeX11OrFallback();
  return new SyntheticCapture();
}

/** Try the native Win32 fast path; synthetic fallback when the addon is absent. Never throws. */
function tryNativeWin32OrFallback(monitorIndex?: number): CaptureAdapter {
  try {
    return new NativeWin32CaptureAdapter(monitorIndex);
  } catch (err) {
    warnCaptureFallback("native Win32", err);
  }
  return new SyntheticCapture();
}

/** Try the native macOS fast path; synthetic fallback when the addon is absent. Never throws. */
function tryNativeMacOsOrFallback(displayId?: number): CaptureAdapter {
  try {
    return new NativeMacOsCaptureAdapter(displayId);
  } catch (err) {
    warnCaptureFallback("native macOS", err);
  }
  return new SyntheticCapture();
}
