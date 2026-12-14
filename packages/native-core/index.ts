/**
 * @yoyoremote/native-core — native C SIMD RGBA helpers with a
 * byte-identical pure-JS fallback.
 *
 * Loads `build/yoyo_native.node` (built by `node build.mjs` with
 * gcc -O3 -fPIC -shared against the Node-API v8 headers) via
 * `createRequire(import.meta.url)`. When the .node binary is absent
 * (different OS/arch) or fails to load, every export transparently
 * falls back to the JS implementation below — which mirrors the C
 * semantics exactly (64x64 tile scan order, nearest-neighbour
 * downscale mapping, zero-padded XOR parity).
 *
 *   isNativeLoaded   — true when the C addon is active
 *   addonVersion()   — "1.0.0" (native) / "1.0.0-js" (fallback)
 *   tileDiffRgba()   — dirty 64x64 (or tileSize) rects [{x,y,w,h}]
 *   downscaleRgba()  — nearest-neighbour RGBA resize
 *   xorParity()      — zero-padded XOR of all packets (FEC parity)
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface DirtyRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface NativeAddon {
  tileDiffRgba(
    prev: Uint8Array,
    curr: Uint8Array,
    width: number,
    height: number,
    tileSize: number,
  ): DirtyRect[];
  downscaleRgba(
    src: Uint8Array,
    sw: number,
    sh: number,
    dw: number,
    dh: number,
  ): Uint8Array;
  xorParity(buffers: Uint8Array[]): Uint8Array;
  addonVersion(): string;
}

/* ------------------------------------------------------------------ */
/* Pure-JS fallbacks (must stay byte-identical to src/simd_core.c)    */
/* ------------------------------------------------------------------ */

function jsTileDiffRgba(
  prev: Uint8Array,
  curr: Uint8Array,
  width: number,
  height: number,
  tileSize: number,
): DirtyRect[] {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0 || !Number.isInteger(tileSize) || tileSize <= 0) {
    throw new RangeError(`invalid tileDiff dimensions: width=${width} height=${height} tileSize=${tileSize}`);
  }
  const expected = width * height * 4;
  if (prev.length !== expected || curr.length !== expected) {
    throw new RangeError(
      `RGBA buffer length must equal width*height*4 (${expected}): prev=${prev.length} curr=${curr.length}`,
    );
  }
  const tilesX = Math.ceil(width / tileSize);
  const tilesY = Math.ceil(height / tileSize);
  const stride = width * 4;
  const out: DirtyRect[] = [];
  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty * tileSize;
    const y1 = Math.min(height, y0 + tileSize);
    for (let tx = 0; tx < tilesX; tx++) {
      const x0 = tx * tileSize;
      const x1 = Math.min(width, x0 + tileSize);
      const rowBytes = (x1 - x0) * 4;
      let dirty = false;
      outer: for (let y = y0; y < y1; y++) {
        const off = y * stride + x0 * 4;
        for (let b = 0; b < rowBytes; b++) {
          if (prev[off + b] !== curr[off + b]) {
            dirty = true;
            break outer;
          }
        }
      }
      if (dirty) out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
  }
  return out;
}

function jsDownscaleRgba(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array {
  const dst = new Uint8Array(dw * dh * 4);
  const xRatio = sw / dw;
  const yRatio = sh / dh;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.floor(y * yRatio));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.floor(x * xRatio));
      const si = (sy * sw + sx) * 4;
      const di = (y * dw + x) * 4;
      dst[di] = src[si]!;
      dst[di + 1] = src[si + 1]!;
      dst[di + 2] = src[si + 2]!;
      dst[di + 3] = src[si + 3]!;
    }
  }
  return dst;
}

function jsXorParity(packets: Uint8Array[]): Uint8Array {
  let maxLen = 0;
  for (const p of packets) maxLen = Math.max(maxLen, p.length);
  const parity = new Uint8Array(maxLen);
  for (const p of packets) {
    for (let i = 0; i < p.length; i++) parity[i] = parity[i]! ^ p[i]!;
  }
  return parity;
}

/* ------------------------------------------------------------------ */
/* Native loading                                                     */
/* ------------------------------------------------------------------ */

const hereDir = dirname(fileURLToPath(import.meta.url));
const nativePath = (process.env.YOYO_NATIVE_DIR && existsSync(join(process.env.YOYO_NATIVE_DIR, "yoyo_native.node")))
  ? join(process.env.YOYO_NATIVE_DIR, "yoyo_native.node")
  : join(hereDir, "build", "yoyo_native.node");

let native: NativeAddon | null = null;
let nativeError: string | null = null;

if (existsSync(nativePath)) {
  try {
    const require = createRequire(import.meta.url);
    const loaded = require(nativePath) as NativeAddon;
    if (
      typeof loaded.tileDiffRgba === "function" &&
      typeof loaded.downscaleRgba === "function" &&
      typeof loaded.xorParity === "function" &&
      typeof loaded.addonVersion === "function"
    ) {
      native = loaded;
    } else {
      nativeError = "yoyo_native.node missing expected exports";
    }
  } catch (err) {
    nativeError = err instanceof Error ? err.message : String(err);
  }
} else {
  nativeError = `native addon not built (${nativePath} missing)`;
}

/** True when the C addon (build/yoyo_native.node) is loaded and active. */
export const isNativeLoaded: boolean = native !== null;

/** Why the native addon is inactive (null when loaded). */
export const nativeLoadError: string | null = native === null ? nativeError : null;

/** Path of the native binary that was attempted (for diagnostics). */
export const nativeAddonPath: string = nativePath;

/* ------------------------------------------------------------------ */
/* Public API (delegates to C when loaded, JS otherwise)              */
/* ------------------------------------------------------------------ */

export function tileDiffRgba(
  prev: Uint8Array,
  curr: Uint8Array,
  width: number,
  height: number,
  tileSize: number = 64,
): DirtyRect[] {
  if (native) return native.tileDiffRgba(prev, curr, width, height, tileSize);
  return jsTileDiffRgba(prev, curr, width, height, tileSize);
}

export function downscaleRgba(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array {
  if (native) return native.downscaleRgba(src, sw, sh, dw, dh);
  return jsDownscaleRgba(src, sw, sh, dw, dh);
}

export function xorParity(packets: Uint8Array[]): Uint8Array {
  if (native) return native.xorParity(packets);
  return jsXorParity(packets);
}

export function addonVersion(): string {
  if (native) return native.addonVersion();
  return "1.0.0-js";
}

/**
 * Pure-JS reference implementations, exposed for bit-exact parity
 * tests (and by callers that explicitly want the portable path).
 */
export const jsFallback = {
  tileDiffRgba: jsTileDiffRgba,
  downscaleRgba: jsDownscaleRgba,
  xorParity: jsXorParity,
} as const;

/** Diagnostic snapshot of which backend is serving each operation. */
export function getNativeCoreInfo(): {
  isNativeLoaded: boolean;
  nativeAddonPath: string;
  nativeLoadError: string | null;
  addonVersion: string;
  backend: "native" | "js-fallback";
} {
  return {
    isNativeLoaded,
    nativeAddonPath,
    nativeLoadError,
    addonVersion: addonVersion(),
    backend: native ? "native" : "js-fallback",
  };
}
