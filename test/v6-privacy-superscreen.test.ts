/**
 * v6 privacy curtain renderer & SuperScreen virtual display manager tests.
 *
 * Run via node --test test/v6-privacy-superscreen.test.ts under Node 22+
 * type-stripping.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  renderPrivacyCurtain,
  isBlankOrBlack,
  type PrivacyFrameOptions,
} from "../packages/agent/src/privacy-renderer.ts";
import {
  VirtualDisplayManager,
  PRESET_DIMS,
  type VirtualDisplayPreset,
} from "../packages/agent/src/virtual-display.ts";

// ---------------------------------------------------------------------------
// renderPrivacyCurtain
// ---------------------------------------------------------------------------

test("renderPrivacyCurtain returns exact w*h*4 RGBA buffer", () => {
  const w = 320;
  const h = 180;
  const buf = renderPrivacyCurtain({ width: w, height: h });
  assert.ok(buf instanceof Uint8Array);
  assert.equal(buf.length, w * h * 4);

  const big = renderPrivacyCurtain({ width: 1280, height: 720 });
  assert.equal(big.length, 1280 * 720 * 4);

  const tiny = renderPrivacyCurtain({ width: 1, height: 1 });
  assert.equal(tiny.length, 4);
});

test("curtain is non-black, fully opaque, and cached render is identical", () => {
  const buf = renderPrivacyCurtain({ width: 200, height: 120 });
  assert.equal(isBlankOrBlack(buf), false, "curtain must carry visible content");

  for (let i = 3; i < buf.length; i += 4) {
    assert.equal(buf[i], 255, `alpha at pixel ${i / 4} must be 255`);
  }

  // Deterministic + cached: second call returns the same bytes.
  const again = renderPrivacyCurtain({ width: 200, height: 120 });
  assert.deepEqual(again, buf);

  // Different accent -> different key, still valid.
  const red = renderPrivacyCurtain({ width: 200, height: 120, accentHex: "#ff0000" });
  assert.equal(red.length, 200 * 120 * 4);
  assert.deepEqual(red, renderPrivacyCurtain({ width: 200, height: 120, accentHex: "#ff0000" }));
});

test("curtain renders centered shield pixels distinct from background", () => {
  const w = 256;
  const h = 256;
  const buf = renderPrivacyCurtain({ width: w, height: h });

  const cx = (w / 2) | 0;
  const cy = (h / 2) | 0;
  const centerIdx = (cy * w + cx) * 4;
  const bgIdx = (2 * w + 2) * 4; // near top-left corner (background)

  const [cr, cg, cb] = [buf[centerIdx], buf[centerIdx + 1], buf[centerIdx + 2]];
  const [br, bg2, bb] = [buf[bgIdx], buf[bgIdx + 1], buf[bgIdx + 2]];

  // Center must be brighter than the dark obsidian background (shield glow).
  assert.ok(
    cr + cg + cb > br + bg2 + bb,
    `center (${cr},${cg},${cb}) should be brighter than bg (${br},${bg2},${bb})`,
  );

  // Sample a horizontal band through the shield: some pixels must differ
  // strongly from the pure gradient background.
  let distinct = 0;
  const row = (cy | 0) * w * 4;
  for (let x = 0; x < w; x++) {
    const o = row + x * 4;
    if (Math.abs(buf[o] - 0x0d) > 24 || Math.abs(buf[o + 1] - 0x16) > 24 || Math.abs(buf[o + 2] - 0x2a) > 24) {
      distinct++;
    }
  }
  assert.ok(distinct > 20, `expected shield pixels across the row, got ${distinct}`);
});

test("isBlankOrBlack detects blank and non-blank buffers", () => {
  assert.equal(isBlankOrBlack(new Uint8Array(0)), true);
  assert.equal(isBlankOrBlack(new Uint8Array(4)), true); // one transparent black pixel
  const opaqueBlack = new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255]);
  assert.equal(isBlankOrBlack(opaqueBlack), true); // RGB all zero
  const visible = new Uint8Array([1, 0, 0, 255]);
  assert.equal(isBlankOrBlack(visible), false);
});

test("custom wallpaper RGBA scales and centers cleanly", () => {
  // 2x1 wallpaper: left half pure red, right half pure blue.
  const cw = 2;
  const ch = 1;
  const custom = new Uint8Array(cw * ch * 4);
  custom.set([255, 0, 0, 255], 0);
  custom.set([0, 0, 255, 255], 4);

  const w = 64;
  const h = 32;
  const buf = renderPrivacyCurtain({ width: w, height: h, customRgba: custom, customWidth: cw, customHeight: ch });
  assert.equal(buf.length, w * h * 4);

  // Alpha fully opaque everywhere (wallpaper is alpha-forced, gradient opaque).
  for (let i = 3; i < buf.length; i += 4) {
    assert.equal(buf[i], 255);
  }

  // The wallpaper is letterboxed with a margin; find the dominant hue in the
  // center band and confirm both red and blue regions were drawn.
  let redPx = 0;
  let bluePx = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const [r, g, b] = [buf[o], buf[o + 1], buf[o + 2]];
      if (r > 200 && g < 60 && b < 60) redPx++;
      if (b > 200 && r < 60 && g < 60) bluePx++;
    }
  }
  assert.ok(redPx > 20, `expected red region from scaled wallpaper, got ${redPx}`);
  assert.ok(bluePx > 20, `expected blue region from scaled wallpaper, got ${bluePx}`);

  // Wrong-size customRgba is ignored -> falls back to gradient curtain.
  const bad = renderPrivacyCurtain({ width: 32, height: 32, customRgba: new Uint8Array(4), customWidth: 16, customHeight: 16 });
  assert.equal(bad.length, 32 * 32 * 4);
  assert.equal(isBlankOrBlack(bad), false);
});

test("1280x720 curtain renders fast and deterministically", () => {
  // Use a distinct accentHex so the first call is guaranteed uncached.
  const opts: PrivacyFrameOptions = { width: 1280, height: 720, accentHex: "#22d3ef" };
  const t0 = performance.now();
  const a = renderPrivacyCurtain(opts);
  const uncachedMs = performance.now() - t0;

  // Warm-up cached call + determinism check.
  const b = renderPrivacyCurtain(opts);
  assert.deepEqual(a, b, "cached render must be deterministic");

  // Measure the median of several cached renders to avoid single-sample
  // CPU/GC jitter flakes on shared CI runners while verifying fast caching.
  const samples: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    renderPrivacyCurtain(opts);
    samples.push(performance.now() - start);
  }
  samples.sort((x, y) => x - y);
  const cachedMedianMs = samples[Math.floor(samples.length / 2)];
  assert.ok(
    cachedMedianMs < 15,
    `cached render median should be < 15ms, took ${cachedMedianMs.toFixed(2)}ms`,
  );
  assert.ok(
    cachedMedianMs < uncachedMs,
    `cached render median (${cachedMedianMs.toFixed(2)}ms) should be faster than uncached (${uncachedMs.toFixed(2)}ms)`,
  );
});

// ---------------------------------------------------------------------------
// VirtualDisplayManager
// ---------------------------------------------------------------------------

interface CmdCall { cmd: string; args: string[] }

function makeRunner(fail = false) {
  const calls: CmdCall[] = [];
  const runner = (cmd: string, args: string[]): { ok: boolean; stdout: string } => {
    calls.push({ cmd, args });
    return { ok: !fail, stdout: fail ? "xset: unable to open display" : "" };
  };
  return { calls, runner };
}

test("preset resolution: 1080p60 / 1440p120 / 4k60 / custom", () => {
  assert.deepEqual(PRESET_DIMS["1080p60"], { width: 1920, height: 1080, fps: 60 });
  assert.deepEqual(PRESET_DIMS["1440p120"], { width: 2560, height: 1440, fps: 120 });
  assert.deepEqual(PRESET_DIMS["4k60"], { width: 3840, height: 2160, fps: 60 });

  const mgr = new VirtualDisplayManager({ hasDisplayServer: false });
  const s1 = mgr.enable({ preset: "1080p60" });
  assert.equal(s1.width, 1920);
  assert.equal(s1.height, 1080);
  assert.equal(s1.fps, 60);

  const s2 = mgr.enable({ preset: "1440p120" });
  assert.equal(s2.width, 2560);
  assert.equal(s2.height, 1440);
  assert.equal(s2.fps, 120);

  const s3 = mgr.enable({ preset: "4k60" });
  assert.equal(s3.width, 3840);
  assert.equal(s3.height, 2160);
  assert.equal(s3.fps, 60);

  // custom without explicit dims falls back to the 1080p60 baseline.
  const s4 = mgr.enable({ preset: "custom" });
  assert.equal(s4.width, 1920);
  assert.equal(s4.height, 1080);
});

test("explicit dims override preset and are clamped/rounded to spec", () => {
  const mgr = new VirtualDisplayManager({ hasDisplayServer: false });

  // Odd dims -> even; out-of-range -> clamped; fps clamped 15..144.
  const s = mgr.enable({ preset: "custom", width: 1281, height: 721, fps: 200 });
  assert.equal(s.width, 1282);
  assert.equal(s.height, 722);
  assert.equal(s.fps, 144);
  assert.ok(s.width % 2 === 0 && s.height % 2 === 0);

  const s2 = mgr.enable({ preset: "custom", width: 100, height: 100, fps: 5 });
  assert.equal(s2.width, 640);
  assert.equal(s2.height, 480);
  assert.equal(s2.fps, 15);

  const s3 = mgr.enable({ preset: "custom", width: 9999, height: 9999, fps: 30 });
  assert.equal(s3.width, 3840);
  assert.equal(s3.height, 2160);
  assert.equal(s3.fps, 30);
});

test("DPMS off invoked via commandRunner when turnOffPhysical + display server", () => {
  const { calls, runner } = makeRunner();
  const mgr = new VirtualDisplayManager({ commandRunner: runner, hasDisplayServer: true });
  const s = mgr.enable({ turnOffPhysical: true, currentDisplayIndex: 1 });
  assert.equal(s.physicalOff, true);
  assert.equal(s.message, "超级屏创建成功，同时关闭被控端显示屏");
  assert.deepEqual(calls, [{ cmd: "xset", args: ["dpms", "force", "off"] }]);
  assert.equal(s.previousDisplayIndex, 1);
  assert.equal(s.backend, "xrandr");
});

test("no DPMS attempt without display server -> synthetic backend + virtual-mode message", () => {
  const { calls, runner } = makeRunner();
  const mgr = new VirtualDisplayManager({ commandRunner: runner, hasDisplayServer: false });
  const s = mgr.enable({ turnOffPhysical: true });
  assert.equal(s.physicalOff, false);
  assert.equal(s.backend, "virtual-synthetic");
  assert.equal(s.message, "超级屏已启用（虚拟模式）");
  assert.equal(calls.length, 0);
});

test("DPMS failure keeps virtual-mode message", () => {
  const { calls, runner } = makeRunner(true);
  const mgr = new VirtualDisplayManager({ commandRunner: runner, hasDisplayServer: true });
  const s = mgr.enable({ turnOffPhysical: true });
  assert.equal(s.physicalOff, false);
  assert.equal(s.message, "超级屏已启用（虚拟模式）");
  assert.deepEqual(calls, [{ cmd: "xset", args: ["dpms", "force", "off"] }]);
});

test("disable restores DPMS on, resets state, keeps previousDisplayIndex", () => {
  const { calls, runner } = makeRunner();
  const mgr = new VirtualDisplayManager({ commandRunner: runner, hasDisplayServer: true });
  mgr.enable({ turnOffPhysical: true, currentDisplayIndex: 2 });
  const s = mgr.disable();
  assert.equal(s.active, false);
  assert.equal(s.physicalOff, false);
  assert.equal(s.message, "已退出超级屏，恢复原有显示状态");
  assert.equal(s.previousDisplayIndex, 2);
  assert.deepEqual(calls, [
    { cmd: "xset", args: ["dpms", "force", "off"] },
    { cmd: "xset", args: ["dpms", "force", "on"] },
  ]);
});

test("disable without prior physical-off issues no DPMS-on command", () => {
  const { calls, runner } = makeRunner();
  const mgr = new VirtualDisplayManager({ commandRunner: runner, hasDisplayServer: true });
  mgr.enable({ currentDisplayIndex: 0 });
  const s = mgr.disable();
  assert.equal(s.active, false);
  assert.equal(calls.length, 0);
  assert.equal(s.message, "已退出超级屏，恢复原有显示状态");
});

test("state getter returns a copy (defensive snapshot)", () => {
  const mgr = new VirtualDisplayManager({ hasDisplayServer: false });
  mgr.enable({ preset: "4k60" });
  const a = mgr.state;
  const b = mgr.state;
  assert.notEqual(a, b);
  assert.deepEqual(a, b);
  a.width = 1; // mutating the snapshot must not corrupt manager state
  assert.equal(mgr.state.width, 3840);
});
