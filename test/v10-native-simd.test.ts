import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  isNativeLoaded,
  nativeAddonPath,
  nativeLoadError,
  addonVersion,
  getNativeCoreInfo,
  tileDiffRgba,
  downscaleRgba,
  xorParity,
  jsFallback,
  type DirtyRect,
} from "../packages/native-core/index.ts";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url))); // repo root
const packageDir = join(rootDir, "packages", "native-core");
const buildScript = join(packageDir, "build.mjs");
const compiledAddon = join(packageDir, "build", "yoyo_native.node");

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

/** Deterministic pseudo-random bytes (no Math.random: stable tests). */
function makeFrame(width: number, height: number, seed = 1): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  let s = seed >>> 0 || 1;
  for (let i = 0; i < buf.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    buf[i] = (s >>> 24) & 0xff;
  }
  return buf;
}

function paintRect(
  buf: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rgba: [number, number, number, number],
): void {
  for (let y = y0; y < y1; y++) {
    let off = (y * width + x0) * 4;
    for (let x = x0; x < x1; x++) {
      buf[off] = rgba[0];
      buf[off + 1] = rgba[1];
      buf[off + 2] = rgba[2];
      buf[off + 3] = rgba[3];
      off += 4;
    }
  }
}

function rectsEqual(a: DirtyRect[], b: DirtyRect[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i]!.x !== b[i]!.x ||
      a[i]!.y !== b[i]!.y ||
      a[i]!.w !== b[i]!.w ||
      a[i]!.h !== b[i]!.h
    ) {
      return false;
    }
  }
  return true;
}

function medianMs(fn: () => unknown, runs = 9): number {
  const samples: number[] = [];
  fn(); // warm-up (JIT / page faults)
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

/* ------------------------------------------------------------------ */
/* Build + load                                                       */
/* ------------------------------------------------------------------ */

describe("v10 native SIMD core — build", () => {
  before(() => {
    if (!existsSync(compiledAddon)) {
      const res = spawnSync(process.execPath, [buildScript], {
        cwd: rootDir,
        stdio: "inherit",
        timeout: 120_000,
      });
      assert.equal(res.status, 0, "build.mjs must succeed");
    }
  });

  it("compiles build/yoyo_native.node with node build.mjs", () => {
    assert.ok(existsSync(compiledAddon), `expected ${compiledAddon} to exist`);
    assert.equal(nativeAddonPath, compiledAddon);
  });

  it("reports isNativeLoaded === true and addonVersion 1.0.0", () => {
    assert.equal(
      isNativeLoaded,
      true,
      `native addon failed to load: ${nativeLoadError ?? "unknown error"}`,
    );
    assert.equal(addonVersion(), "1.0.0");
    const info = getNativeCoreInfo();
    assert.equal(info.backend, "native");
    assert.equal(info.addonVersion, "1.0.0");
    assert.equal(info.nativeLoadError, null);
  });
});

/* ------------------------------------------------------------------ */
/* tileDiffRgba — bit-exact native vs JS                              */
/* ------------------------------------------------------------------ */

describe("v10 native SIMD core — tileDiffRgba parity", () => {
  const W = 1920;
  const H = 1080;

  it("returns no tiles for identical 1080p frames", () => {
    const prev = makeFrame(W, H, 7);
    const curr = prev.slice();
    assert.deepEqual(tileDiffRgba(prev, curr, W, H, 64), []);
    assert.deepEqual(jsFallback.tileDiffRgba(prev, curr, W, H, 64), []);
  });

  it("marks exactly the 64x64 tiles touched by a partial-motion rect", () => {
    const prev = makeFrame(W, H, 11);
    const curr = prev.slice();
    // Paint 100x70 at (130, 200): tiles x=128..191,192..255 ; y=192..255,256..319
    paintRect(curr, W, 130, 200, 230, 270, [255, 0, 0, 255]);
    const nativeRects = tileDiffRgba(prev, curr, W, H, 64);
    const jsRects = jsFallback.tileDiffRgba(prev, curr, W, H, 64);
    assert.ok(rectsEqual(nativeRects, jsRects));
    assert.deepEqual(nativeRects, [
      { x: 128, y: 192, w: 64, h: 64 },
      { x: 192, y: 192, w: 64, h: 64 },
      { x: 128, y: 256, w: 64, h: 64 },
      { x: 192, y: 256, w: 64, h: 64 },
    ]);
  });

  it("matches JS on full-motion 1080p (every tile dirty, edge tiles clipped)", () => {
    const prev = makeFrame(W, H, 21);
    const curr = makeFrame(W, H, 99);
    const nativeRects = tileDiffRgba(prev, curr, W, H, 64);
    const jsRects = jsFallback.tileDiffRgba(prev, curr, W, H, 64);
    assert.ok(rectsEqual(nativeRects, jsRects));
    // 1920/64=30 cols, ceil(1080/64)=17 rows -> 510 tiles; last row h=56.
    assert.equal(nativeRects.length, 510);
    assert.deepEqual(nativeRects[nativeRects.length - 1], {
      x: 1856,
      y: 1024,
      w: 64,
      h: 56,
    });
  });

  it("handles odd sizes and a single-pixel change with custom tileSize", () => {
    const w = 37;
    const h = 23;
    const prev = makeFrame(w, h, 5);
    const curr = prev.slice();
    curr[(h - 1) * w * 4 + (w - 1) * 4] ^= 0xff; // bottom-right pixel
    const nativeRects = tileDiffRgba(prev, curr, w, h, 16);
    const jsRects = jsFallback.tileDiffRgba(prev, curr, w, h, 16);
    assert.ok(rectsEqual(nativeRects, jsRects));
    assert.deepEqual(nativeRects, [{ x: 32, y: 16, w: 5, h: 7 }]);
  });

  it("accepts Buffer inputs and Uint8Array subarray views", () => {
    const prev = makeFrame(64, 64, 3);
    const curr = prev.slice();
    curr[0] ^= 0x01;
    const fromBuf = tileDiffRgba(Buffer.from(prev), Buffer.from(curr), 64, 64, 64);
    assert.deepEqual(fromBuf, [{ x: 0, y: 0, w: 64, h: 64 }]);

    // Views with a non-zero byteOffset (shared backing store).
    const backingPrev = new Uint8Array(prev.length + 8);
    backingPrev.set(prev, 8);
    const backingCurr = new Uint8Array(curr.length + 4);
    backingCurr.set(curr, 4);
    const prevView = backingPrev.subarray(8, 8 + prev.length);
    const currView = backingCurr.subarray(4, 4 + curr.length);
    const fromViews = tileDiffRgba(prevView, currView, 64, 64, 64);
    assert.deepEqual(fromViews, [{ x: 0, y: 0, w: 64, h: 64 }]);
  });

  it("throws TypeError/RangeError on bad arguments", () => {
    const frame = makeFrame(64, 64, 1);
    // Wrong buffer length -> RangeError.
    assert.throws(
      () => tileDiffRgba(frame, new Uint8Array(10), 64, 64, 64),
      RangeError,
    );
    // Non-positive dimensions -> RangeError.
    assert.throws(() => tileDiffRgba(frame, frame, 0, 64, 64), RangeError);
    assert.throws(() => tileDiffRgba(frame, frame, 64, 64, 0), RangeError);
    // Non-buffer arguments -> TypeError.
    assert.throws(
      () => tileDiffRgba("nope" as unknown as Uint8Array, frame, 64, 64, 64),
      TypeError,
    );
  });
});

/* ------------------------------------------------------------------ */
/* downscaleRgba — bit-exact native vs JS                             */
/* ------------------------------------------------------------------ */

describe("v10 native SIMD core — downscaleRgba parity", () => {
  it("matches JS for 1080p -> 960x540, 1280x720 and odd sizes", () => {
    const src = makeFrame(1920, 1080, 42);
    for (const [dw, dh] of [
      [960, 540],
      [1280, 720],
      [640, 360],
      [481, 271],
      [1919, 1079],
    ] as const) {
      const nativeOut = downscaleRgba(src, 1920, 1080, dw, dh);
      const jsOut = jsFallback.downscaleRgba(src, 1920, 1080, dw, dh);
      assert.equal(nativeOut.length, dw * dh * 4);
      assert.deepEqual(nativeOut, jsOut, `mismatch at ${dw}x${dh}`);
    }
  });

  it("is an exact copy at same size and handles small upscales", () => {
    const src = makeFrame(320, 200, 9);
    assert.deepEqual(downscaleRgba(src, 320, 200, 320, 200), src);
    const up = downscaleRgba(src, 320, 200, 640, 400);
    assert.deepEqual(up, jsFallback.downscaleRgba(src, 320, 200, 640, 400));
  });

  it("throws on length mismatch / bad dimensions", () => {
    const src = makeFrame(64, 64, 1);
    assert.throws(() => downscaleRgba(src, 32, 64, 16, 32), RangeError);
    assert.throws(() => downscaleRgba(src, 64, 64, 0, 32), RangeError);
    assert.throws(
      () => downscaleRgba(42 as unknown as Uint8Array, 64, 64, 32, 32),
      TypeError,
    );
  });
});

/* ------------------------------------------------------------------ */
/* xorParity — FEC encode + single-loss recovery                      */
/* ------------------------------------------------------------------ */

describe("v10 native SIMD core — xorParity FEC", () => {
  it("matches JS parity for equal and variable-length packet groups", () => {
    const group = [
      makeFramePacket(100, 1),
      makeFramePacket(63, 2),
      makeFramePacket(128, 3),
      makeFramePacket(0, 4),
      makeFramePacket(41, 5),
    ];
    const nativeParity = xorParity(group);
    const jsParity = jsFallback.xorParity(group);
    assert.equal(nativeParity.length, 128);
    assert.deepEqual(nativeParity, jsParity);
  });

  it("recovers a single lost packet: lost = parity XOR survivors", () => {
    const packets = [
      makeFramePacket(257, 11),
      makeFramePacket(200, 12),
      makeFramePacket(257, 13),
      makeFramePacket(257, 14),
      makeFramePacket(99, 15),
    ];
    const parity = xorParity(packets);

    // Lose packet #2 (the 200-byte one). Recovery XORs the parity with
    // every survivor (zero-padded) and truncates to the lost length.
    const survivors = packets.filter((_, i) => i !== 1);
    const recoveredFull = xorParity([parity, ...survivors]);
    const recovered = recoveredFull.subarray(0, packets[1]!.length);
    assert.deepEqual(recovered, packets[1]);

    // Lose the longest packet too — full-length recovery.
    const survivors2 = packets.filter((_, i) => i !== 0);
    const recovered0 = xorParity([parity, ...survivors2]);
    assert.deepEqual(recovered0, packets[0]);
  });

  it("handles empty input and empty packets", () => {
    assert.deepEqual(xorParity([]), new Uint8Array(0));
    assert.deepEqual(jsFallback.xorParity([]), new Uint8Array(0));
    assert.deepEqual(xorParity([new Uint8Array(0), new Uint8Array(0)]), new Uint8Array(0));
  });

  it("throws TypeError on non-array / non-buffer elements", () => {
    assert.throws(() => xorParity("nope" as unknown as Uint8Array[]), TypeError);
    assert.throws(
      () => xorParity([new Uint8Array(4), 7 as unknown as Uint8Array]),
      TypeError,
    );
  });
});

/** Variable-length packet payload (deterministic bytes). */
function makeFramePacket(len: number, seed: number): Uint8Array {
  const buf = new Uint8Array(len);
  let s = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < len; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    buf[i] = (s >>> 16) & 0xff;
  }
  return buf;
}

/* ------------------------------------------------------------------ */
/* Benchmark: 1080p native C vs pure JS                               */
/* ------------------------------------------------------------------ */

describe("v10 native SIMD core — 1080p benchmark", () => {
  it("benchmarks native C tile-diff vs JS fallback (informational speedup)", () => {
    const W = 1920;
    const H = 1080;
    const prev = makeFrame(W, H, 77);
    const curr = prev.slice();
    paintRect(curr, W, 500, 300, 900, 500, [10, 200, 30, 255]);

    const nativeRects = tileDiffRgba(prev, curr, W, H, 64);
    const jsRects = jsFallback.tileDiffRgba(prev, curr, W, H, 64);
    assert.ok(rectsEqual(nativeRects, jsRects));

    const nativeMs = medianMs(() => tileDiffRgba(prev, curr, W, H, 64));
    const jsMs = medianMs(() => jsFallback.tileDiffRgba(prev, curr, W, H, 64));
    const speedup = jsMs / Math.max(nativeMs, 1e-9);
    console.log(
      `[native-core bench] 1080p tileDiff partial-motion: ` +
        `native=${nativeMs.toFixed(3)}ms js=${jsMs.toFixed(3)}ms ` +
        `speedup=${speedup.toFixed(2)}x dirtyTiles=${nativeRects.length}`,
    );
    // Native must be at least sane (no pathological slow path).
    assert.ok(nativeMs < 50, `native diff too slow: ${nativeMs.toFixed(3)}ms`);
    assert.ok(jsMs > 0);
  });

  it("benchmarks native C downscale + xor parity at 1080p scale", () => {
    const src = makeFrame(1920, 1080, 55);
    const packets = Array.from({ length: 8 }, (_, i) =>
      makeFramePacket(64 * 1024, 100 + i),
    );

    const nativeDownMs = medianMs(() => downscaleRgba(src, 1920, 1080, 960, 540), 5);
    const jsDownMs = medianMs(
      () => jsFallback.downscaleRgba(src, 1920, 1080, 960, 540),
      5,
    );
    const nativeXorMs = medianMs(() => xorParity(packets), 9);
    const jsXorMs = medianMs(() => jsFallback.xorParity(packets), 9);
    console.log(
      `[native-core bench] 1080p->540p downscale: native=${nativeDownMs.toFixed(3)}ms ` +
        `js=${jsDownMs.toFixed(3)}ms speedup=${(jsDownMs / Math.max(nativeDownMs, 1e-9)).toFixed(2)}x | ` +
        `xorParity 8x64KiB: native=${nativeXorMs.toFixed(3)}ms js=${jsXorMs.toFixed(3)}ms ` +
        `speedup=${(jsXorMs / Math.max(nativeXorMs, 1e-9)).toFixed(2)}x`,
    );
    assert.ok(nativeDownMs < 50, `native downscale too slow: ${nativeDownMs.toFixed(3)}ms`);
    assert.ok(nativeXorMs < 50, `native xorParity too slow: ${nativeXorMs.toFixed(3)}ms`);
  });
});
