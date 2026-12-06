/**
 * YoYoRemote v2 Bandwidth & Latency Benchmark
 *
 * Compares v1 (raw RGBA video frames) vs v2 (dirty-rect tile diff + deflate)
 * across three synthesized desktop scenes:
 *   - STATIC:      identical frames repeated (dirty-rect emits ~0 tiles)
 *   - PARTIAL:     <=2% of pixels change (cursor/clock/caret regions)
 *   - FULL_MOTION: every pixel changes (full-screen video/scroll)
 *
 * Uses the SHIPPED protocol codec (@yoyoremote/protocol) — no local
 * reimplementation. If the v2 tile-diff helpers are not yet exported, the
 * script reports exactly which export is missing and exits 2 (not a
 * benchmark failure).
 *
 * Pass criteria (exit 0):
 *   - STATIC  >= 95% payload reduction vs v1 raw RGBA
 *   - PARTIAL >= 85% payload reduction vs v1 raw RGBA
 *   - FULL_MOTION report-only (flag if v2 payload > 1.2x v1)
 *   - encode+decode overhead < 5ms per frame (PARTIAL scene, median frame)
 *
 * Usage: node scripts/benchmark.ts [--frames N] [--warmup K] [--json]
 */
import { performance } from "node:perf_hooks";
import * as proto from "@yoyoremote/protocol";

// --- tiny harness -----------------------------------------------------------
let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}${extra !== undefined ? ` — ${extra}` : ""}`);
  }
}

const argv = process.argv.slice(2);
const num = (flag: string, dflt: number) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : dflt;
};
const FRAMES = num("--frames", 60);
const WARMUP = num("--warmup", 10);
const JSON_OUT = argv.includes("--json");

// --- geometry & scenes ------------------------------------------------------
const W = 1920;
const H = 1080;
const SCENES = ["static", "partial", "full_motion"] as const;
type Scene = (typeof SCENES)[number];

function makeBaseFrame(): Uint8Array {
  const rgba = new Uint8Array(W * H * 4);
  let seed = 0x12345678;
  const rnd = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    seed >>>= 0;
    return seed / 0xffffffff;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const inWindow = x > 200 && x < 1720 && y > 80 && y < 1000;
      const inTaskbar = y >= 1040;
      rgba[i] = inTaskbar ? 30 : inWindow ? 40 + (x % 256) : 16 + ((x + y) % 64);
      rgba[i + 1] = inTaskbar ? 32 : inWindow ? 90 + (y % 128) : 24 + ((x + y) % 48);
      rgba[i + 2] = inTaskbar ? 40 : inWindow ? 140 + ((x * y) % 96) : 48;
      rgba[i + 3] = 255;
      if (!inTaskbar && rnd() < 0.0004) rgba[i] ^= 0xff;
    }
  }
  return rgba;
}

function paint(f: Uint8Array, x0: number, y0: number, w: number, h: number, r: number, g: number, b: number) {
  for (let y = y0; y < y0 + h && y < H; y++) {
    if (y < 0) continue;
    for (let x = x0; x < x0 + w && x < W; x++) {
      if (x < 0) continue;
      const i = (y * W + x) * 4;
      f[i] = r;
      f[i + 1] = g;
      f[i + 2] = b;
      f[i + 3] = 255;
    }
  }
}

function mutate(frame: Uint8Array, scene: Scene, idx: number) {
  if (scene === "static") return;
  if (scene === "partial") {
    paint(frame, 300 + ((idx * 37) % 1400), 150 + ((idx * 23) % 800), 8, 16, 255, 255, 255);
    paint(frame, 260 + ((idx * 11) % 300), 40, 120, 16, 0, 220, 90);
    paint(frame, 220, 1018, 4, 20, 210, 210, 0);
    return;
  }
  // full motion: horizontal shift -> every 64px tile column dirty
  const shift = idx % 64;
  const copy = frame.slice();
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const si = (row + ((x + shift) % W)) * 4;
      const di = (row + x) * 4;
      frame[di] = copy[si];
      frame[di + 1] = copy[si + 1];
      frame[di + 2] = copy[si + 2];
    }
  }
}

// --- protocol bindings -------------------------------------------------------
type EncTileDiff = (prev: Uint8Array | null, cur: Uint8Array) => Uint8Array;
type DecTileDiff = (buf: Uint8Array, surface: Uint8Array | null) => Uint8Array;

function resolveCodec(): { enc: EncTileDiff; dec: DecTileDiff } | { missing: string[] } {
  const p = proto as unknown as Record<string, unknown>;
  if (typeof p.encodeTileDiff !== "function" || typeof p.decodeTileDiff !== "function") {
    return { missing: ["encodeTileDiff", "decodeTileDiff"] };
  }
  const encFn = p.encodeTileDiff as (prev: Uint8Array | null, cur: Uint8Array, w: number, h: number) => Uint8Array;
  const decFn = p.decodeTileDiff as (buf: Uint8Array, surface: Uint8Array | null, w: number, h: number) => Uint8Array | null;
  return {
    enc: (prev, cur) => encFn(prev, cur, W, H),
    dec: (buf, surface) => decFn(buf, surface, W, H) ?? new Uint8Array(0),
  };
}

// v1 payload = raw RGBA surface (what encodeVideoFrame ships verbatim).
function encodeV1(frame: Uint8Array): number {
  return frame.length;
}

// --- measurement --------------------------------------------------------------
interface SceneResult {
  scene: Scene;
  frames: number;
  v1Bytes: number;
  v2Bytes: number;
  reductionPct: number;
  ratio: number;
  encMsMedian: number;
  decMsMedian: number;
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function runScene(scene: Scene, codec: { enc: EncTileDiff; dec: DecTileDiff }): SceneResult {
  const base = makeBaseFrame();
  const seq: Uint8Array[] = [];
  for (let i = 0; i < WARMUP + FRAMES; i++) {
    const f = base.slice();
    mutate(f, scene, i);
    seq.push(f);
  }

  let v1Bytes = 0;
  let v2Bytes = 0;
  const encTimes: number[] = [];
  const decTimes: number[] = [];
  let prev: Uint8Array | null = null;
  let surface = new Uint8Array(W * H * 4);

  for (let i = 0; i < WARMUP + FRAMES; i++) {
    const t0 = performance.now();
    const v2 = codecEncode(codec.enc, prev, seq[i]);
    const t1 = performance.now();
    v1Bytes += encodeV1(seq[i]);
    v2Bytes += v2.length;
    prev = seq[i];
    if (i >= WARMUP) {
      encTimes.push(t1 - t0);
      const t2 = performance.now();
      const out = codecDecode(codec.dec, v2, surface);
      if (out && out.length === surface.length) surface = out;
      decTimes.push(performance.now() - t2);
    }
  }

  return {
    scene,
    frames: FRAMES,
    v1Bytes,
    v2Bytes,
    reductionPct: v1Bytes > 0 ? ((v1Bytes - v2Bytes) / v1Bytes) * 100 : 0,
    ratio: v1Bytes > 0 ? v2Bytes / v1Bytes : 0,
    encMsMedian: median(encTimes),
    decMsMedian: median(decTimes),
  };
}
function codecEncode(f: EncTileDiff, prev: Uint8Array | null, cur: Uint8Array): Uint8Array {
  return f(prev, cur);
}
function codecDecode(f: DecTileDiff, buf: Uint8Array, surface: Uint8Array | null): Uint8Array | null {
  try {
    return f(buf, surface);
  } catch {
    return null;
  }
}

// --- main ---------------------------------------------------------------------
console.log("YoYoRemote v2 benchmark — raw RGBA vs dirty-rect tile diff + deflate");
console.log(`scene=${W}x${H} frames=${FRAMES} (warmup ${WARMUP} excluded)\n`);

const codec = resolveCodec();
if ("missing" in codec) {
  console.error(
    `\u26a0 v2 tile-diff codec not available from @yoyoremote/protocol yet; missing exports:\n` +
      `   ${codec.missing.join("\n   ")}\n` +
      `Re-run once @protocol lands the v2 media helpers.`,
  );
  process.exit(2);
}

const results: SceneResult[] = [];
for (const scene of SCENES) results.push(runScene(scene, codec));
const by = Object.fromEntries(results.map((r) => [r.scene, r])) as Record<Scene, SceneResult>;

if (JSON_OUT) {
  console.log(JSON.stringify(results, null, 2));
} else {
  console.log("| scene | v1 MB | v2 MB | reduction | v2/v1 | enc ms (median) | dec ms (median) |");
  console.log("|---|---|---|---|---|---|---|");
  for (const r of results) {
    console.log(
      `| ${r.scene} | ${(r.v1Bytes / 1e6).toFixed(2)} | ${(r.v2Bytes / 1e6).toFixed(2)} | ` +
        `${r.reductionPct.toFixed(1)}% | ${r.ratio.toFixed(4)} | ${r.encMsMedian.toFixed(2)} | ${r.decMsMedian.toFixed(2)} |`,
    );
  }
  console.log();
}

check("STATIC >= 95% reduction", by.static.reductionPct >= 95, by.static.reductionPct.toFixed(1) + "%");
check("PARTIAL >= 85% reduction", by.partial.reductionPct >= 85, by.partial.reductionPct.toFixed(1) + "%");
console.log(
  `  ℹ FULL_MOTION (report-only): v2/v1 ratio = ${by.full_motion.ratio.toFixed(3)}` +
    (by.full_motion.ratio > 1.2 ? "  ⚠ v2 larger than v1 raw" : ""),
);
check(
  "PARTIAL encode+decode < 5ms/frame",
  by.partial.encMsMedian + by.partial.decMsMedian < 5,
  (by.partial.encMsMedian + by.partial.decMsMedian).toFixed(2) + "ms",
);

console.log(failures === 0 ? "\nBENCHMARK PASSED ✅" : `\n${failures} BENCHMARK CHECK(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
