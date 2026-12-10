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
 * X11Capture (legacy) spawns `ffmpeg -f x11grab` and reads raw RGBA frames
 * from its stdout when DISPLAY and ffmpeg are available.
 *
 * Selection: `--capture synthetic|x11|auto` CLI flag or YOYO_CAPTURE env,
 * default `auto` (real X11 when possible, clean fallback to synthetic).
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";

export interface CaptureAdapter {
  readonly width: number;
  readonly height: number;
  /** Grab one frame as RGBA pixels (row-major, 4 bytes/pixel). */
  grab(): Uint8Array;
  /** Optional: external state the renderer should reflect (cursor, keys). */
  setState?(s: RemoteState): void;
  close(): void;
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
interface NativeX11CaptureLike {
  readonly width: number;
  readonly height: number;
  readonly usingShm: boolean;
  grabFrameRgba(): NativeGrabFrame;
  close(): boolean;
}

let nativeCaptureCtor: (new (displayName?: string) => NativeX11CaptureLike) | null | undefined;

/**
 * Lazily resolve the native `NativeX11Capture` class. Uses a synchronous
 * createRequire of the workspace TS module when available under Node's
 * type-stripping loader; returns null (→ graceful fallback) when the
 * addon isn't built or DISPLAY can't be opened. Never throws.
 */
function loadNativeX11CaptureCtor(): (new (displayName?: string) => NativeX11CaptureLike) | null {
  if (nativeCaptureCtor !== undefined) return nativeCaptureCtor;
  nativeCaptureCtor = null;
  try {
    const req = createRequire(import.meta.url);
    const mod = req("../../native-core/x11-hid.ts") as {
      NativeX11Capture?: new (d?: string) => NativeX11CaptureLike;
    };
    if (typeof mod?.NativeX11Capture === "function") nativeCaptureCtor = mod.NativeX11Capture;
  } catch {
    nativeCaptureCtor = null;
  }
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
  readonly width: number;
  readonly height: number;
  readonly usingShm: boolean;
  private inner: NativeX11CaptureLike;
  private closed = false;
  private state: RemoteState | null = null;

  constructor(displayName?: string) {
    const Ctor = loadNativeX11CaptureCtor();
    if (!Ctor) throw new Error("NativeX11Capture addon unavailable (yoyo_x11_hid.node not built)");
    this.inner = new Ctor(displayName ?? process.env.DISPLAY ?? ":0");
    this.width = this.inner.width;
    this.height = this.inner.height;
    this.usingShm = this.inner.usingShm;
  }

  setState(s: RemoteState): void {
    this.state = s;
  }

  grab(): Uint8Array {
    if (this.closed) throw new Error("NativeX11CaptureAdapter: closed");
    const frame = this.inner.grabFrameRgba();
    // Native addon already returns tight RGBA; copy so callers may retain
    // the buffer across grabs (encoder keeps `prev` snapshots).
    return new Uint8Array(frame.data);
  }

  /** Last remote state pushed via setState (diagnostics). */
  get remoteState(): RemoteState | null {
    return this.state;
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
        this.leftover = Buffer.concat([this.leftover, chunk]);
      });
    }
    while (this.leftover.length >= this.frameSize) {
      this.lastFrame = new Uint8Array(this.leftover.subarray(0, this.frameSize));
      this.leftover = this.leftover.subarray(this.frameSize);
    }
    if (!this.lastFrame) throw new Error(`X11 capture warmup (display=${this.display})`);
    return this.lastFrame;
  }

  close(): void {
    this.proc?.kill("SIGKILL");
    this.proc = null;
  }
}

// ---------------------------------------------------------------------------
// factory
// ---------------------------------------------------------------------------

export function haveFfmpeg(): boolean {
  try {
    const r = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return r.status === 0;
  } catch {
    return false;
  }
}

export type CaptureKind = "synthetic" | "x11" | "auto";

const CAPTURE_FALLBACK_WARNED = new Set<string>();

function warnCaptureFallback(kind: string, err: unknown): void {
  const key = `${kind}:${err instanceof Error ? err.message : String(err)}`;
  if (CAPTURE_FALLBACK_WARNED.has(key)) return;
  CAPTURE_FALLBACK_WARNED.add(key);
  console.log(
    `[capture] native X11 capture unavailable (${err instanceof Error ? err.message : String(err)}); falling back`,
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
    warnCaptureFallback("x11-native", err);
  }
  if (process.env.DISPLAY && haveFfmpeg()) {
    try {
      return new X11Capture(1280, 720, display ?? process.env.DISPLAY);
    } catch (err) {
      warnCaptureFallback("x11-ffmpeg", err);
    }
  }
  return new SyntheticCapture();
}

export function createCapture(kindArg?: string): CaptureAdapter {
  const kind = (kindArg ?? process.env.YOYO_CAPTURE ?? "auto") as CaptureKind;
  if (kind === "x11") {
    // `--capture x11`: native fast path first (when DISPLAY is set),
    // graceful fallback to ffmpeg/synthetic if X11 open fails.
    if (process.env.DISPLAY) return tryNativeX11OrFallback();
    return new X11Capture();
  }
  if (kind === "synthetic") return new SyntheticCapture();
  // auto: native X11 when DISPLAY set, else ffmpeg X11, else synthetic
  if (process.env.DISPLAY) return tryNativeX11OrFallback();
  return new SyntheticCapture();
}
