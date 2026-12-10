/**
 * Agent media encoder — delegates wire formatting to @yoyoremote/protocol
 * (YRM1 32-byte header + SIMD-accelerated 64x64 dirty-rect tile diff + deflate).
 *
 * v10: automatic fast path via the compiled C11 SIMD addon
 * (@yoyoremote/native-core `tileDiffRgba` / `downscaleRgba` /
 * `xorParity`, `build/yoyo_native.node`). The import is lazy (dynamic
 * `import()` kicked off at module init) and fully guarded: when the
 * `.node` addon isn't built — or the package isn't linked — every call
 * transparently falls back to the exact protocol JS tile-diff/downscale
 * logic used in v1..v9, so wire bytes stay compatible either way.
 */
import { deflateRawSync } from "node:zlib";
import {
  encodeMediaFrame,
  encodeTileDiff,
  encodeTileDiffPayload,
  encodeVideoFrame,
  FrameType,
  TileCodec,
} from "@yoyoremote/protocol";

export interface NativeCoreApi {
  tileDiffRgba(
    prev: Uint8Array,
    curr: Uint8Array,
    width: number,
    height: number,
    tileSize?: number,
  ): Array<{ x: number; y: number; w: number; h: number }>;
  downscaleRgba(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array;
  xorParity(packets: Uint8Array[]): Uint8Array;
  readonly isNativeLoaded: boolean;
  readonly nativeLoadError: string | null;
}

let nativeCorePromise: Promise<NativeCoreApi | null> | null = null;
let nativeCoreSync: NativeCoreApi | null = null;

/** Start (once) the lazy native-core import. Safe to call repeatedly. */
export function ensureNativeCoreLoaded(): Promise<NativeCoreApi | null> {
  if (!nativeCorePromise) {
    nativeCorePromise = (async (): Promise<NativeCoreApi | null> => {
      try {
        const mod = (await import("@yoyoremote/native-core").catch(
          () => import("../../native-core/index.ts").catch(() => null),
        )) as unknown as NativeCoreApi | null;
        if (
          mod &&
          typeof mod.tileDiffRgba === "function" &&
          typeof mod.downscaleRgba === "function" &&
          typeof mod.xorParity === "function"
        ) {
          nativeCoreSync = mod;
          return mod;
        }
        return null;
      } catch {
        return null;
      }
    })();
  }
  return nativeCorePromise;
}

/** Kick off the lazy load at module init (fire-and-forget). Frames encoded
 * before it resolves use the JS path; later frames pick the native fast
 * path up automatically with no caller changes. */
void ensureNativeCoreLoaded();

/** Synchronous peek: the loaded native API, or null while/never loaded. */
export function getLoadedNativeCore(): NativeCoreApi | null {
  return nativeCoreSync;
}

/** True once the compiled `.node` addon (not the JS fallback) is active. */
export function isNativeEncoderLoaded(): boolean {
  return nativeCoreSync?.isNativeLoaded === true;
}

/** YRP tile payload codec values (mirrors protocol TileCodec). */
const TILE_RAW = TileCodec.RAW;
const TILE_DEFLATE = TileCodec.DEFLATE;

function extractTileRect(
  rgba: Uint8Array,
  width: number,
  x: number,
  y: number,
  w: number,
  h: number,
): Uint8Array {
  const region = new Uint8Array(w * h * 4);
  const rowBytes = w * 4;
  for (let row = 0; row < h; row++) {
    const srcOff = (y + row) * width * 4 + x * 4;
    region.set(rgba.subarray(srcOff, srcOff + rowBytes), row * rowBytes);
  }
  return region;
}

/**
 * Native-fast-path tile-diff payload. Returns null when the native API is
 * not (yet) loaded or throws — callers then use the protocol JS encoder,
 * which selects identical 64x64 tiles (same scan order), so the wire
 * payload is byte-compatible between the two paths.
 */
export function encodeTileDiffNative(
  native: NativeCoreApi | null,
  prev: Uint8Array | null,
  curr: Uint8Array,
  width: number,
  height: number,
  opts: { deflate?: boolean; tileSize?: number } = {},
): Buffer | null {
  if (!native || !prev) return null;
  if (prev.length !== curr.length || curr.length !== width * height * 4) return null;
  try {
    const tileSize = opts.tileSize ?? 64;
    const rects = native.tileDiffRgba(prev, curr, width, height, tileSize);
    if (!Array.isArray(rects)) return null;
    const useDeflate = opts.deflate ?? true;
    const tiles: Array<{ x: number; y: number; w: number; h: number; codec: number; data: Uint8Array }> = [];
    let dirtyPixels = 0;
    for (const r of rects) {
      const x = Math.max(0, Math.floor(r.x));
      const y = Math.max(0, Math.floor(r.y));
      const w = Math.min(Math.floor(r.w), width - x);
      const h = Math.min(Math.floor(r.h), height - y);
      if (w <= 0 || h <= 0) continue;
      dirtyPixels += w * h;
      const region = extractTileRect(curr, width, x, y, w, h);
      if (useDeflate) {
        const z = deflateRawSync(region, { level: 1 });
        if (z.length < region.length) {
          tiles.push({ x, y, w, h, codec: TILE_DEFLATE, data: z });
          continue;
        }
      }
      tiles.push({ x, y, w, h, codec: TILE_RAW, data: region });
    }
    // Mirror the protocol encoder's >70%-changed collapse to one tile.
    if (dirtyPixels > width * height * 0.7 && tiles.length > 1) {
      if (useDeflate) {
        const z = deflateRawSync(curr, { level: 1 });
        if (z.length < curr.length) {
          return encodeTileDiffPayload({
            tiles: [{ x: 0, y: 0, w: width, h: height, codec: TILE_DEFLATE, data: z }],
          });
        }
      }
      return encodeTileDiffPayload({
        tiles: [{ x: 0, y: 0, w: width, h: height, codec: TILE_RAW, data: curr }],
      });
    }
    return encodeTileDiffPayload({ tiles });
  } catch {
    return null;
  }
}

/** Downscale via the native addon when loaded; otherwise the JS mapping
 * (byte-identical nearest-neighbour sampling to the C implementation). */
export function downscaleRgbaFast(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  native: NativeCoreApi | null = nativeCoreSync,
): Uint8Array {
  const api = native ?? nativeCoreSync;
  if (api) {
    try {
      const out = api.downscaleRgba(src, sw, sh, dw, dh);
      if (out && out.length === dw * dh * 4) return out;
    } catch {
      /* fall through to JS */
    }
  }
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

/** XOR parity via the native addon when loaded; otherwise the JS fold. */
export function xorParityFast(packets: Uint8Array[]): Uint8Array {
  if (nativeCoreSync) {
    try {
      return nativeCoreSync.xorParity(packets);
    } catch {
      /* fall through to JS */
    }
  }
  let maxLen = 0;
  for (const p of packets) maxLen = Math.max(maxLen, p.length);
  const parity = new Uint8Array(maxLen);
  for (const p of packets) {
    for (let i = 0; i < p.length; i++) parity[i] = parity[i]! ^ p[i]!;
  }
  return parity;
}

export class TileDiffEncoder {
  private width = 0;
  private height = 0;
  private prev: Uint8Array | null = null;
  private forceFull = true;
  private framesSinceKey = 0;
  /** Frames encoded via the native fast path (diagnostics/tests). */
  nativeFrames = 0;
  /** Frames encoded via the JS fallback. */
  jsFrames = 0;

  reset(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.prev = null;
    this.forceFull = true;
    this.framesSinceKey = 0;
  }

  forceKeyframe(): void {
    this.forceFull = true;
  }

  /** Backwards-compatible alias used by older callers/tests. */
  forceKeyFrame(): void {
    this.forceKeyframe();
  }

  /** True when the compiled SIMD addon is serving tile diffs. */
  get nativeActive(): boolean {
    return isNativeEncoderLoaded();
  }

  encodeFrame(opts: {
    rgba: Uint8Array;
    width: number;
    height: number;
    seq: number;
    timestampMs: number;
    roomId: string;
    codec: "tile" | "rgba";
    deflate?: boolean;
    lowLatency?: boolean;
    keyframeEvery?: number;
  }): { buf: Buffer; keyframe: boolean } {
    const { rgba, width, height, seq, timestampMs, roomId, codec } = opts;
    if (width !== this.width || height !== this.height) {
      this.reset(width, height);
    }
    const keyEvery = opts.keyframeEvery ?? 60;
    const isKey = this.forceFull || this.prev === null || this.framesSinceKey >= keyEvery;
    this.forceFull = false;

    if (codec === "rgba") {
      this.prev = new Uint8Array(rgba);
      this.framesSinceKey = isKey ? 0 : this.framesSinceKey + 1;
      this.jsFrames++;
      return {
        keyframe: isKey,
        buf: encodeVideoFrame({
          seq,
          timestampMs,
          roomId,
          width,
          height,
          rgba,
          keyframe: isKey,
          lowLatency: opts.lowLatency,
        }),
      };
    }

    const deflate = opts.deflate ?? true;
    let payload: Buffer | null = null;
    if (!isKey && this.prev) {
      payload = encodeTileDiffNative(nativeCoreSync, this.prev, rgba, width, height, { deflate });
      if (payload) this.nativeFrames++;
    }
    if (!payload) {
      payload = encodeTileDiff(isKey ? null : this.prev, rgba, width, height, {
        deflate,
        forceKeyframe: isKey,
      });
      this.jsFrames++;
    }
    this.prev = new Uint8Array(rgba);
    this.framesSinceKey = isKey ? 0 : this.framesSinceKey + 1;

    return {
      keyframe: isKey,
      buf: encodeMediaFrame({
        type: FrameType.VIDEO_TILE_DIFF,
        payload,
        seq,
        timestampMs,
        roomId,
        width,
        height,
        keyframe: isKey,
        lowLatency: opts.lowLatency,
        compressed: deflate,
      }),
    };
  }
}
