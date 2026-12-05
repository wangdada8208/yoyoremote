/**
 * Screen capture adapters.
 *
 * The synthetic adapter renders an animated fake desktop (gradient, windows,
 * clock, cursor, typed keys) so the whole pipeline is exercisable without a
 * real display. The X11 adapter is a stub that documents how a real capture
 * (ffmpeg x11grab -> RGBA) would plug in.
 */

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
}

// ---------------------------------------------------------------------------
// Synthetic adapter
// ---------------------------------------------------------------------------

const W = 1280;
const H = 720;

export class SyntheticCapture implements CaptureAdapter {
  readonly width = W;
  readonly height = H;
  private state: RemoteState = { mouseX: W / 2, mouseY: H / 2, mouseDown: false, typed: "", scrollY: 0 };
  private t = 0;

  setState(s: RemoteState): void {
    this.state = s;
  }

  grab(): Uint8Array {
    this.t += 1;
    const { mouseX, mouseY, mouseDown, typed, scrollY } = this.state;
    const buf = new Uint8Array(W * H * 4);

    // --- background: slow horizontal gradient ------------------------------
    const phase = (this.t % 240) / 240;
    for (let y = 0; y < H; y++) {
      const row = y * W * 4;
      for (let x = 0; x < W; x++) {
        const i = row + x * 4;
        const gx = Math.floor((255 * x) / W);
        const gy = Math.floor((120 * y) / H);
        buf[i] = (gx + Math.floor(phase * 40)) & 0xff;
        buf[i + 1] = gy + 40;
        buf[i + 2] = 90 + ((x + y + this.t) % 30);
        buf[i + 3] = 255;
      }
    }

    // --- fake "desktop" elements ------------------------------------------
    this.fillRect(buf, 60, 60 - (scrollY % 40), 520, 320, 24, 26, 32); // window 1
    this.fillRect(buf, 60, 60 - (scrollY % 40), 520, 28, 40, 44, 56); // title bar
    this.fillRect(buf, 640, 120 - (scrollY % 40), 560, 420, 30, 32, 40); // window 2
    this.fillRect(buf, 640, 120 - (scrollY % 40), 560, 28, 52, 58, 72);
    this.fillRect(buf, 120, 460 - (scrollY % 40), 400, 180, 200, 60, 60); // accent box

    // --- clock (changes every frame -> proves liveness) --------------------
    const now = new Date();
    const clock = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
    this.drawText(buf, clock, 980, 40, 34, 255, 255, 255);

    // --- typed text ---------------------------------------------------------
    if (typed) {
      const shown = typed.slice(-40);
      this.drawText(buf, shown, 80, 640, 26, 180, 255, 180);
    }

    // --- cursor -------------------------------------------------------------
    const cx = Math.max(0, Math.min(W - 1, Math.round(mouseX)));
    const cy = Math.max(0, Math.min(H - 1, Math.round(mouseY)));
    this.drawCursor(buf, cx, cy, mouseDown);

    return buf;
  }

  close(): void {}

  // --- tiny software raster helpers ----------------------------------------

  private fillRect(buf: Uint8Array, x: number, y: number, w: number, h: number, r: number, g: number, b: number) {
    for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++) {
      for (let xx = Math.max(0, x); xx < Math.min(W, x + w); xx++) {
        const i = (yy * W + xx) * 4;
        buf[i] = r;
        buf[i + 1] = g;
        buf[i + 2] = b;
        buf[i + 3] = 255;
      }
    }
  }

  /** 5x7 bitmap font, uppercase letters + digits + a few symbols. */
  private static readonly FONT: Record<string, string[]> = {
    A: [".##..", "#..#.", "####", "#..#.", "#..#."],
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
    O: [".##..", "#..#", "#..#", "#..#", ".##.."],
    P: ["###.", "#..#", "###.", "#...", "#..."],
    Q: [".##..", "#..#", "#.#.", "#..#.", ".##.#"],
    R: ["###.", "#..#", "###.", "#.#.", "#..#"],
    S: [".###", "#...", ".##.", "...#", "###."],
    T: ["####", ".#.", ".#.", ".#.", ".#."],
    U: ["#..#", "#..#", "#..#", "#..#", ".##.."],
    V: ["#...#", "#...#", "#...#", ".#.#.", "..#.."],
    W: ["#...#", "#...#", "#.#.#", "##.##", "#...#"],
    X: ["#..#", ".#.#.", "..#..", ".#.#.", "#..#"],
    Y: ["#...#", ".#.#.", "..#..", "..#..", "..#.."],
    Z: ["####", "..#.", ".#..", "#...", "####"],
    "0": [".##.", "#..#", "#..#", "#..#", ".##."],
    "1": [".#.", "##.", ".#.", ".#.", "###"],
    "2": ["###", "..#", ".##.", "#...", "####"],
    "3": ["###", "..#", ".##.", "..#", "###"],
    "4": ["#.#", "#.#", "####", "..#", "..#"],
    "5": ["####", "#...", "###.", "..#", "###."],
    "6": [".##.", "#...", "###.", "#..#", ".##."],
    "7": ["####", "..#", ".#.", ".#.", ".#."],
    "8": [".##.", "#..#", ".##.", "#..#", ".##."],
    "9": [".##.", "#..#", ".###", "..#", ".##."],
    ":": ["#", ".", "#", ".", "#"],
    ".": [".", ".", ".", ".", "#"],
    "-": ["...", "...", "###", "...", "..."],
    " ": ["..", "..", "..", "..", ".."],
  };

  private drawText(buf: Uint8Array, text: string, x: number, y: number, scale: number, r: number, g: number, b: number) {
    let px = x;
    for (const ch of text.toUpperCase()) {
      const glyph = SyntheticCapture.FONT[ch] ?? SyntheticCapture.FONT[" "];
      for (let row = 0; row < glyph.length; row++) {
        for (let col = 0; col < glyph[row].length; col++) {
          if (glyph[row][col] !== "#") continue;
          this.fillRect(buf, px + col * scale, y + row * scale, scale, scale, r, g, b);
        }
      }
      px += (glyph[0].length + 1) * scale;
    }
  }

  private drawCursor(buf: Uint8Array, x: number, y: number, down: boolean) {
    const color = down ? 255 : 240;
    // simple arrow: filled triangle + stem
    for (let dy = 0; dy < 18; dy++) {
      const width = Math.min(18 - dy, 10);
      this.fillRect(buf, x, y + dy, width, 1, color, color, color);
    }
    this.fillRect(buf, x + 4, y + 12, 4, 8, color, color, color);
  }
}

// ---------------------------------------------------------------------------
// X11 adapter (stub — documents the real integration point)
// ---------------------------------------------------------------------------

/**
 * Real-desktop capture would spawn:
 *   ffmpeg -f x11grab -video_size ${W}x${H} -i :0.0 -f rawvideo -pix_fmt rgba pipe:1
 * and read H*W*4 bytes per frame from stdout. Kept as a stub so the agent
 * runs everywhere; enable with YOYO_CAPTURE=x11 when ffmpeg is available.
 */
export class X11Capture implements CaptureAdapter {
  readonly width: number;
  readonly height: number;
  private proc: unknown = null;

  private display: string;
  constructor(width = 1280, height = 720, display = process.env.DISPLAY ?? ":0") {
    this.width = width;
    this.height = height;
    this.display = display;
  }

  grab(): Uint8Array {
    throw new Error(
      `X11 capture not bundled (display=${this.display}). ` +
        "Build with ffmpeg x11grab support or run with YOYO_CAPTURE=synthetic.",
    );
  }

  close(): void {
    /* would kill the ffmpeg process */
  }
}

export function createCapture(): CaptureAdapter {
  const kind = process.env.YOYO_CAPTURE ?? "synthetic";
  if (kind === "x11") return new X11Capture();
  return new SyntheticCapture();
}