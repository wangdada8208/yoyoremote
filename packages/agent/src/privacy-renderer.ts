/**
 * v6 隐私屏保渲染器 (Privacy curtain renderer).
 *
 * Zero-dependency RGBA8888 frame renderer for UU Remote 4.50's custom
 * privacy screensaver. Deterministic and fast: the default obsidian curtain
 * is cached per (width, height, accentHex) so repeated frames cost ~0ms.
 */

export interface PrivacyFrameOptions {
  width: number;
  height: number;
  title?: string;
  /** Custom wallpaper pixels (RGBA8888, customWidth*customHeight*4 bytes). */
  customRgba?: Uint8Array;
  customWidth?: number;
  customHeight?: number;
  /** Accent color, e.g. "#22d3ee". Defaults to UU cyan. */
  accentHex?: string;
}

const DEFAULT_ACCENT_RGB: readonly [number, number, number] = [0x22, 0xd3, 0xee];

const TOP_RGB: readonly [number, number, number] = [0x0a, 0x10, 0x20]; // #0a1020
const BOTTOM_RGB: readonly [number, number, number] = [0x11, 0x1c, 0x33]; // #111c33
const BLACK_RGB: readonly [number, number, number] = [0, 0, 0];
const BORDER_ALPHA = 112;

function parseHexColor(hex: string): [number, number, number] {
  let h = hex.trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  if (h.length !== 6) return [...DEFAULT_ACCENT_RGB];
  const n = Number.parseInt(h, 16);
  if (Number.isNaN(n)) return [...DEFAULT_ACCENT_RGB];
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function blend(out: Uint8Array, offset: number, r: number, g: number, b: number, alpha: number): void {
  const inv = 1 - alpha;
  out[offset] = (out[offset] * inv + r * alpha) | 0;
  out[offset + 1] = (out[offset + 1] * inv + g * alpha) | 0;
  out[offset + 2] = (out[offset + 2] * inv + b * alpha) | 0;
  out[offset + 3] = 255;
}

/**
 * Renders the privacy curtain frame.
 *
 * - With a valid `customRgba` wallpaper: nearest-neighbor scale the wallpaper
 *   to fit inside the frame (aspect preserved), center it over the obsidian
 *   gradient with a letterbox margin, and stamp the corner lock badge on top.
 * - Without: crisp UU-style dark obsidian curtain — vertical gradient
 *   #0a1020 -> #111c33, centered glowing cyan shield with lock keyhole,
 *   subtle border frame. Deterministic and cached per (w, h, accentHex).
 *
 * Returns an exact `width * height * 4` RGBA8888 buffer.
 */
export function renderPrivacyCurtain(opts: PrivacyFrameOptions): Uint8Array {
  const width = Math.max(1, Math.trunc(opts.width));
  const height = Math.max(1, Math.trunc(opts.height));
  const cw = Math.trunc(opts.customWidth ?? 0);
  const ch = Math.trunc(opts.customHeight ?? 0);
  const custom = opts.customRgba;

  const hasCustom =
    custom != null && cw > 0 && ch > 0 && custom.length >= cw * ch * 4;

  if (hasCustom) {
    return renderCustomWallpaper(width, height, custom as Uint8Array, cw, ch, opts.accentHex);
  }
  return renderObsidianCurtain(width, height, opts.accentHex);
}

// ---------------------------------------------------------------------------
// Default obsidian curtain (cached by width/height/accentHex)
// ---------------------------------------------------------------------------

const curtainCache = new Map<string, Uint8Array>();
const CURTAIN_CACHE_MAX_ENTRIES = 12;

function renderObsidianCurtain(width: number, height: number, accentHex?: string): Uint8Array {
  const key = `${width}x${height}|${(accentHex ?? "#22d3ee").toLowerCase()}`;
  const hit = curtainCache.get(key);
  if (hit) return hit.slice();

  const buf = new Uint8Array(width * height * 4);
  const accent = accentHex ? parseHexColor(accentHex) : DEFAULT_ACCENT_RGB;

  // --- Vertical gradient background ---
  const rowSpan = Math.max(1, height - 1);
  for (let y = 0; y < height; y++) {
    const t = y / rowSpan;
    const ri = (TOP_RGB[0] + (BOTTOM_RGB[0] - TOP_RGB[0]) * t) | 0;
    const gi = (TOP_RGB[1] + (BOTTOM_RGB[1] - TOP_RGB[1]) * t) | 0;
    const bi = (TOP_RGB[2] + (BOTTOM_RGB[2] - TOP_RGB[2]) * t) | 0;
    let off = y * width * 4;
    for (let x = 0; x < width; x++) {
      buf[off] = ri;
      buf[off + 1] = gi;
      buf[off + 2] = bi;
      buf[off + 3] = 255;
      off += 4;
    }
  }

  const cx = width / 2;
  const cy = height / 2;
  const maxDim = Math.min(width, height);
  const shieldW = Math.max(24, Math.min(maxDim * 0.3, 240));
  const shieldH = shieldW * 1.2;

  // --- Glowing halo around the shield ---
  const glowR = shieldW * 1.9;
  const glowR2 = glowR * glowR;
  const gy0 = Math.max(0, Math.floor(cy - glowR));
  const gy1 = Math.min(height - 1, Math.ceil(cy + glowR));
  const gx0 = Math.max(0, Math.floor(cx - glowR));
  const gx1 = Math.min(width - 1, Math.ceil(cx + glowR));
  for (let y = gy0; y <= gy1; y++) {
    const dy = y - cy;
    for (let x = gx0; x <= gx1; x++) {
      const dx = x - cx;
      const d2 = dx * dx + dy * dy;
      if (d2 >= glowR2) continue;
      const falloff = 1 - Math.sqrt(d2) / glowR;
      const a = 0.085 * falloff * falloff;
      blend(buf, (y * width + x) * 4, accent[0], accent[1], accent[2], a);
    }
  }

  // --- Shield polygon (rounded top corners, V-tapered bottom) ---
  const top = cy - shieldH / 2;
  const bottom = cy + shieldH / 2;
  const left = cx - shieldW / 2;
  const right = cx + shieldW / 2;
  const corner = shieldW * 0.14;
  const shoulderY = top + shieldH * 0.58;

  for (let y = Math.max(0, Math.floor(top - 1)); y <= Math.min(height - 1, Math.ceil(bottom + 1)); y++) {
    const fy = y + 0.5;
    for (let x = Math.max(0, Math.floor(left - 1)); x <= Math.min(width - 1, Math.ceil(right + 1)); x++) {
      const fx = x + 0.5;
      const cov = shieldCoverage(fx, fy, cx, top, bottom, left, right, shoulderY, corner);
      if (cov <= 0) continue;
      const shade = 0.92 + 0.08 * ((fy - top) / shieldH);
      blend(buf, (y * width + x) * 4,
        (accent[0] * shade) | 0, (accent[1] * shade) | 0, (accent[2] * shade) | 0,
        0.92 * cov);
    }
  }

  // --- Lock keyhole punched out of the shield (dark cutout) ---
  const keyholeR = shieldW * 0.14;
  const keyholeCy = cy - shieldH * 0.06;
  const stemHalfW = keyholeR * 0.55;
  const stemBottom = keyholeCy + shieldH * 0.2;
  for (let y = Math.max(0, Math.floor(keyholeCy - keyholeR - 1)); y <= Math.min(height - 1, Math.ceil(stemBottom + 1)); y++) {
    const fy = y + 0.5;
    for (let x = Math.max(0, Math.floor(cx - keyholeR - 1)); x <= Math.min(width - 1, Math.ceil(cx + keyholeR + 1)); x++) {
      const fx = x + 0.5;
      const dx = fx - cx;
      const dy = fy - keyholeCy;
      const inCircle = dx * dx + dy * dy <= keyholeR * keyholeR;
      const inStem = fy >= keyholeCy && fy <= stemBottom && Math.abs(dx) <= stemHalfW;
      if (inCircle || inStem) {
        blend(buf, (y * width + x) * 4, BLACK_RGB[0], BLACK_RGB[1], BLACK_RGB[2], 0.82);
      }
    }
  }

  // --- Subtle border frame ---
  const b = Math.max(2, Math.round(Math.min(width, height) * 0.006));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x < b || y < b || x >= width - b || y >= height - b) {
        blend(buf, (y * width + x) * 4, accent[0], accent[1], accent[2], BORDER_ALPHA / 255);
      }
    }
  }

  if (curtainCache.size >= CURTAIN_CACHE_MAX_ENTRIES) {
    const oldest = curtainCache.keys().next().value;
    if (oldest !== undefined) curtainCache.delete(oldest);
  }
  curtainCache.set(key, buf);
  return buf.slice();
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

/** Coverage of the shield silhouette at pixel center (fx, fy), 0..1. */
function shieldCoverage(
  fx: number, fy: number,
  cx: number, top: number, bottom: number, left: number, right: number,
  shoulderY: number, corner: number,
): number {
  if (fx < left || fx > right || fy < top || fy > bottom) return 0;

  // Top rounded corners.
  if (fy < top + corner) {
    const lcx = left + corner;
    const rcx = right - corner;
    if (fx < lcx) {
      const dx = fx - lcx;
      const dy = fy - (top + corner);
      return clamp01(corner - Math.sqrt(dx * dx + dy * dy) + 0.5);
    }
    if (fx > rcx) {
      const dx = fx - rcx;
      const dy = fy - (top + corner);
      return clamp01(corner - Math.sqrt(dx * dx + dy * dy) + 0.5);
    }
    return 1;
  }

  // Below shoulders: V taper down to the bottom point.
  if (fy > shoulderY) {
    const t = (fy - shoulderY) / (bottom - shoulderY);
    const halfW = ((right - left) / 2) * (1 - t);
    return clamp01(halfW - Math.abs(fx - cx) + 0.5);
  }

  return 1;
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

// ---------------------------------------------------------------------------
// Custom wallpaper mode
// ---------------------------------------------------------------------------

function renderCustomWallpaper(
  width: number,
  height: number,
  custom: Uint8Array,
  cw: number,
  ch: number,
  accentHex?: string,
): Uint8Array {
  // Obsidian gradient base (cached) provides the letterbox area.
  const buf = renderObsidianCurtain(width, height, accentHex);

  // Fit wallpaper inside the frame with an 8% margin, aspect preserved.
  const margin = Math.max(8, Math.round(Math.min(width, height) * 0.08));
  const availW = Math.max(1, width - margin * 2);
  const availH = Math.max(1, height - margin * 2);
  const scale = Math.min(availW / cw, availH / ch);
  const dstW = Math.max(1, Math.round(cw * scale));
  const dstH = Math.max(1, Math.round(ch * scale));
  const ox = Math.floor((width - dstW) / 2);
  const oy = Math.floor((height - dstH) / 2);

  // Nearest-neighbor scale of the wallpaper into the centered region.
  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.min(ch - 1, Math.floor((dy * ch) / dstH));
    const outRow = (oy + dy) * width * 4;
    for (let dx = 0; dx < dstW; dx++) {
      const sx = Math.min(cw - 1, Math.floor((dx * cw) / dstW));
      const srcOff = (sy * cw + sx) * 4;
      const outOff = outRow + dx * 4;
      buf_put_buf(buf, outOff, custom, srcOff);
    }
  }

  // Subtle corner lock badge (top-left), stamped over the wallpaper.
  drawCornerLockBadge(buf, width, height, accentHex);

  return buf;
}

function buf_put_buf(dst: Uint8Array, dstOff: number, src: Uint8Array, srcOff: number): void {
  dst[dstOff] = src[srcOff];
  dst[dstOff + 1] = src[srcOff + 1];
  dst[dstOff + 2] = src[srcOff + 2];
  dst[dstOff + 3] = 255;
}

function drawCornerLockBadge(buf: Uint8Array, width: number, height: number, accentHex?: string): void {
  const accent = accentHex ? parseHexColor(accentHex) : DEFAULT_ACCENT_RGB;
  const size = Math.max(28, Math.round(Math.min(width, height) * 0.075));
  const pad = Math.max(6, Math.round(size * 0.35));
  const bx = pad;
  const by = pad;
  const r = size * 0.22;

  // Rounded dark plate.
  for (let y = by; y < by + size && y < height; y++) {
    for (let x = bx; x < bx + size && x < width; x++) {
      const fx = x + 0.5 - bx;
      const fy = y + 0.5 - by;
      let cov = 1;
      const corners: Array<[number, number, boolean, boolean]> = [
        [r, r, true, true], [size - r, r, false, true],
        [r, size - r, true, false], [size - r, size - r, false, false],
      ];
      for (const [ccx, ccy, leftCorner, topCorner] of corners) {
        const inX = leftCorner ? fx < r : fx > size - r;
        const inY = topCorner ? fy < r : fy > size - r;
        if (inX && inY) {
          const d = Math.hypot(fx - ccx, fy - ccy);
          cov = Math.min(cov, clamp01(r - d + 0.5));
        }
      }
      if (cov > 0) {
        blend(buf, (y * width + x) * 4, 6, 10, 20, 0.88 * cov);
      }
    }
  }

  // Accent ring.
  const ccx = bx + size / 2;
  const ccy = by + size / 2;
  const ringOuter = size * 0.46;
  const ringInner = ringOuter - Math.max(2, size * 0.05);
  for (let y = by; y < by + size && y < height; y++) {
    for (let x = bx; x < bx + size && x < width; x++) {
      const d = Math.hypot(x + 0.5 - ccx, y + 0.5 - ccy);
      if (d <= ringOuter && d >= ringInner) {
        blend(buf, (y * width + x) * 4, accent[0], accent[1], accent[2], 0.9);
      }
    }
  }

  // Mini lock body.
  const bodyW = size * 0.34;
  const bodyH = size * 0.26;
  const bodyTop = ccy - bodyH * 0.1;
  for (let y = Math.floor(bodyTop); y < bodyTop + bodyH && y < height; y++) {
    for (let x = Math.floor(ccx - bodyW / 2); x < ccx + bodyW / 2 && x < width; x++) {
      if (x >= 0 && y >= 0) blend(buf, (y * width + x) * 4, 235, 244, 255, 0.92);
    }
  }

  // Shackle arc (upper half).
  const shackleR = size * 0.15;
  for (let y = Math.floor(ccy - size * 0.36); y <= Math.floor(bodyTop) && y < height; y++) {
    for (let x = Math.floor(ccx - shackleR); x <= Math.ceil(ccx + shackleR); x++) {
      if (x < 0 || y < 0) continue;
      const d = Math.hypot(x + 0.5 - ccx, y + 0.5 - ccy);
      if (d <= shackleR && d >= shackleR - Math.max(1.5, size * 0.04) && y + 0.5 <= ccy) {
        blend(buf, (y * width + x) * 4, 235, 244, 255, 0.92);
      }
    }
  }

  // Keyhole dot on the body.
  const dotR = Math.max(1.5, size * 0.045);
  for (let y = Math.floor(bodyTop + bodyH * 0.25); y < bodyTop + bodyH * 0.75 && y < height; y++) {
    for (let x = Math.floor(ccx - dotR); x <= Math.ceil(ccx + dotR); x++) {
      if (x < 0 || y < 0) continue;
      if (Math.hypot(x + 0.5 - ccx, y + 0.5 - (bodyTop + bodyH * 0.5)) <= dotR) {
        blend(buf, (y * width + x) * 4, 20, 30, 50, 0.95);
      }
    }
  }
}

/**
 * True when every pixel is fully transparent or pure black RGB — i.e. the
 * frame carries no visible content. Used to verify a curtain actually
 * rendered.
 */
export function isBlankOrBlack(rgba: Uint8Array): boolean {
  if (rgba.length < 4) return true;
  const pixels = Math.floor(rgba.length / 4);
  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    if (rgba[o + 3] !== 0 && (rgba[o] !== 0 || rgba[o + 1] !== 0 || rgba[o + 2] !== 0)) {
      return false;
    }
  }
  return true;
}
