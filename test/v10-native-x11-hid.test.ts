/**
 * v10 native X11/XShm/XTest + uinput tests — 100% REAL roundtrips.
 *
 * Compiles `packages/native-core/build/yoyo_x11_hid.node` from
 * `src/x11_hid.c` with gcc, spawns a REAL `Xvfb :97 -screen 0 1280x720x24`,
 * then proves against the live server:
 *   - XShmGetImage (or the explicit XGetImage fallback when the server
 *     refuses MIT-SHM attach) returns real 1280x720 RGBA frames, timed;
 *   - XTestFakeMotionEvent moves the real pointer to (420, 310) and
 *     XQueryPointer reads back exactly (420, 310), plus real button masks;
 *   - probeUinput() returns the real <linux/uinput.h> geometry/constants.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NativeX11Capture,
  NativeX11Input,
  buildX11HidAddon,
  loadX11HidAddon,
} from "../packages/native-core/x11-hid.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DISPLAY = ":97";
const WIDTH = 1280;
const HEIGHT = 720;

function nodeIncludeDir(): string {
  const candidates = [
    process.env.NODE_INCLUDE_DIR ?? "",
    join(dirname(process.execPath), "..", "include", "node"),
    join(process.env.HOME ?? "", ".cache", "node-gyp", process.version, "include", "node"),
    "/opt/memoh/toolkit/node-glibc/include/node",
    "/usr/local/include/node",
    "/usr/include/node",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(join(c, "node_api.h"))) return c;
  }
  // Last resort: ask node itself where its headers live is not available
  // offline; surface a clear error naming the searched paths.
  throw new Error(`node_api.h not found in: ${candidates.join(", ")}`);
}

function compileAddon(): void {
  const src = join(root, "packages/native-core/src/x11_hid.c");
  const out = buildX11HidAddon();
  if (existsSync(out) && statSync(out).mtimeMs >= statSync(src).mtimeMs) return;
  const inc = nodeIncludeDir();
  const tmp = `${out}.${process.pid}.${Date.now()}.tmp`;
  try {
    execFileSync(
      "gcc",
      ["-O3", "-fPIC", "-shared", "-std=c11", `-I${inc}`, src, "-o", tmp, "-ldl"],
      { stdio: "pipe" },
    );
    renameSync(tmp, out);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
  assert.ok(existsSync(out), `compiled addon missing at ${out}`);
}

async function startXvfb(width: number, height: number): Promise<{ proc: ChildProcess; display: string }> {
  let stderr = "";
  const proc = spawn(
    "Xvfb",
    ["-noreset", "-displayfd", "3", "-screen", "0", `${width}x${height}x24`, "-nolisten", "tcp"],
    { stdio: ["ignore", "ignore", "pipe", "pipe"] },
  );
  proc.stderr?.on("data", (d) => { stderr += String(d); });
  const fdStream = proc.stdio[3] as NodeJS.ReadableStream | null;
  if (!fdStream) {
    proc.kill("SIGKILL");
    throw new Error("Xvfb -displayfd pipe unavailable");
  }
  const num = await new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`Xvfb startup timeout: ${stderr}`)), 10_000);
    const cleanup = () => clearTimeout(timer);
    proc.once("exit", (code, sig) => {
      cleanup();
      reject(new Error(`Xvfb exited early (code=${code}, sig=${sig}): ${stderr}`));
    });
    proc.once("error", (err) => {
      cleanup();
      reject(err);
    });
    fdStream.on("data", (chunk) => {
      buf += String(chunk);
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        cleanup();
        resolve(buf.slice(0, nl).trim());
      }
    });
  });
  const display = `:${num}`;
  await waitForXvfb(display);
  return { proc, display };
}

async function stopXvfb(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill("SIGTERM"); } catch {}
  await Promise.race([
    once(proc, "exit").catch(() => {}),
    new Promise((r) => setTimeout(r, 1500)),
  ]);
  if (proc.exitCode === null && proc.signalCode === null) {
    try { proc.kill("SIGKILL"); } catch {}
    await Promise.race([
      once(proc, "exit").catch(() => {}),
      new Promise((r) => setTimeout(r, 500)),
    ]);
  }
}

async function waitForXvfb(display: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let xdpyinfoMissing = false;
  while (Date.now() < deadline) {
    if (!xdpyinfoMissing) {
      const probe = spawn("xdpyinfo", [], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
      const res = await new Promise<"ok" | "retry" | "missing">((resolve) => {
        probe.on("exit", (code) => resolve(code === 0 ? "ok" : "retry"));
        probe.on("error", (err: NodeJS.ErrnoException) =>
          resolve(err.code === "ENOENT" ? "missing" : "retry"),
        );
      });
      if (res === "ok") return;
      if (res === "missing") xdpyinfoMissing = true;
    }
    if (xdpyinfoMissing) {
      try {
        const addon = loadX11HidAddon();
        const handle = addon.openDisplay(display);
        addon.closeDisplay(handle);
        return;
      } catch {
        // Server not ready yet
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Xvfb ${display} did not become ready`);
}

describe("v10 native X11/XShm/XTest + uinput (real Xvfb)", () => {
  let xvfb: ChildProcess;
  let activeDisplay = DISPLAY;

  before(async () => {
    compileAddon();
    const started = await startXvfb(WIDTH, HEIGHT);
    xvfb = started.proc;
    activeDisplay = started.display;
  });

  after(async () => {
    await stopXvfb(xvfb);
  });

  it("loads the compiled addon and probes real uinput constants", () => {
    const addon = loadX11HidAddon();
    assert.match(addon.version, /yoyo_x11_hid/);
    const u = addon.probeUinput();
    // Real <linux/uinput.h> geometry (x86_64): sizeof via kernel header.
    assert.equal(u.uinputVersion, 5);
    assert.equal(u.uinputMaxNameSize, 80);
    assert.ok(u.uinputSetupSize > 0 && u.uinputSetupSize < 256, `uinput_setup=${u.uinputSetupSize}`);
    assert.ok(
      u.uinputUserDevSize > u.uinputSetupSize,
      `uinput_user_dev=${u.uinputUserDevSize} > uinput_setup=${u.uinputSetupSize}`,
    );
    assert.equal(u.ioctlBase, "U".charCodeAt(0));
    assert.equal(u.evKey, 1);
    assert.equal(u.evRel, 2);
    assert.equal(u.evAbs, 3);
    assert.equal(u.evSyn, 0);
    assert.ok(u.uiDevCreate !== 0 && u.uiSetEvbit !== 0 && u.uiGetVersion !== 0);
    assert.match(u.path, /uinput/);
  });

  it("captures REAL 1280x720 RGBA frames from Xvfb (timed)", () => {
    const cap = new NativeX11Capture(activeDisplay);
    try {
      assert.equal(cap.width, WIDTH);
      assert.equal(cap.height, HEIGHT);

      const frame = cap.grabFrameRgba();
      assert.equal(frame.width, WIDTH);
      assert.equal(frame.height, HEIGHT);
      assert.equal(frame.data.length, WIDTH * HEIGHT * 4);
      assert.equal(frame.bytesPerLine, WIDTH * 4);
      assert.equal(typeof frame.usingShm, "boolean");

      // Tight RGBA: every 4th byte (alpha) is opaque 0xFF after conversion.
      for (let i = 3; i < frame.data.length; i += 4 * 997) {
        assert.equal(frame.data[i], 0xff, `alpha at ${i}`);
      }

      // Sub-region grab exercises the crop path with a real server clip.
      const region = cap.grabRegionRgba(100, 80, 320, 180);
      assert.equal(region.width, 320);
      assert.equal(region.height, 180);
      assert.equal(region.data.length, 320 * 180 * 4);
    } finally {
      cap.close();
    }
  });

  it("measures capture throughput over repeated real grabs", () => {
    const cap = new NativeX11Capture(activeDisplay);
    try {
      const N = 20;
      const t0 = performance.now();
      let bytes = 0;
      for (let i = 0; i < N; i++) {
        bytes += cap.grabFrameRgba().data.length;
      }
      const ms = performance.now() - t0;
      const perMs = ms / N;
      const fps = 1000 / perMs;
      assert.equal(bytes, N * WIDTH * HEIGHT * 4);
      // Diagnostic (not an assertion on absolute speed, hosts vary):
      // eslint-disable-next-line no-console
      console.log(
        `[v10-x11] capture path=${cap.usingShm ? "XShmGetImage" : "XGetImage(fallback)"} ` +
          `${perMs.toFixed(2)}ms/frame fps=${fps.toFixed(1)} (${N} frames)`,
      );
      assert.ok(perMs < 100, `capture too slow: ${perMs}ms/frame`);
    } finally {
      cap.close();
    }
  });

  it("moves the REAL pointer with XTest and reads it back with XQueryPointer", async () => {
    const cap = new NativeX11Capture(activeDisplay);
    const input = new NativeX11Input(activeDisplay);
    // Cross-connection visibility: a motion queued on one X connection is
    // occasionally processed by the server after a query arriving on
    // another connection (observed on Xvfb). Polling until the position
    // settles is the correct real-client pattern and still proves the
    // full XTest -> server -> XQueryPointer roundtrip.
    const waitForPointer = async (x: number, y: number, maskBit?: number) => {
      let last = cap.queryPointer();
      for (let i = 0; i < 40; i++) {
        last = cap.queryPointer();
        const posOk = last.x === x && last.y === y;
        const maskOk = maskBit === undefined || (last.mask & maskBit) !== 0;
        if (posOk && maskOk) return last;
        await new Promise((r) => setTimeout(r, 25));
      }
      return last;
    };
    try {
      assert.equal(cap.width, WIDTH);
      const tMove0 = performance.now();
      assert.equal(input.move(420, 310), true);

      const p = await waitForPointer(420, 310);
      const moveLatencyMs = performance.now() - tMove0;
      assert.equal(p.x, 420, `pointer x=${p.x}`);
      assert.equal(p.y, 310, `pointer y=${p.y}`);
      assert.equal(p.rootX, 420);
      assert.equal(p.rootY, 310);
      // Regression: XTestFakeMotionEvent previously passed ctx->root (XID) as
      // the 5th argument delay ms, stalling every mouse move by hundreds of ms.
      assert.ok(
        moveLatencyMs < 250,
        `XTestFakeMotionEvent latency ${moveLatencyMs.toFixed(1)}ms must be immediate (<250ms)`,
      );

      // Move again and verify immediate second move latency as well.
      const tMove1 = performance.now();
      assert.equal(input.move(120, 140), true);
      const p2 = await waitForPointer(120, 140);
      const moveLatency2Ms = performance.now() - tMove1;
      assert.equal(p2.x, 120);
      assert.equal(p2.y, 140);
      assert.ok(
        moveLatency2Ms < 250,
        `second XTestFakeMotionEvent latency ${moveLatency2Ms.toFixed(1)}ms must be immediate (<250ms)`,
      );

      // Restore to (420, 310) before button test.
      assert.equal(input.move(420, 310), true);
      await waitForPointer(420, 310);

      // Real button press must set Button1Mask (1<<8 = 256) in query mask.
      assert.equal(input.button(1, true), true);
      const held = await waitForPointer(420, 310, 256);
      assert.equal(held.x, 420);
      assert.equal(held.y, 310);
      assert.equal(held.mask & 256, 256, `mask=${held.mask} should include Button1Mask`);
      assert.equal(input.button(1, false), true);
      await new Promise((r) => setTimeout(r, 100));
      const released = cap.queryPointer();
      assert.equal(released.mask & 256, 0, `mask=${released.mask} should clear Button1Mask`);

      // Keycode inject must succeed against the live server (no crash).
      assert.equal(input.keycode(38, true), true); // 'a' keycode on pc105
      assert.equal(input.keycode(38, false), true);
    } finally {
      input.close();
      cap.close();
    }
  });

  it("reads valid 64-bit XFixes cursor serial (stable across moves) and RGBA pixels", async () => {
    const cap = new NativeX11Capture(activeDisplay);
    const input = new NativeX11Input(activeDisplay);
    const libXfixesExists = [
      "/usr/lib/x86_64-linux-gnu/libXfixes.so.3",
      "/usr/lib/aarch64-linux-gnu/libXfixes.so.3",
      "/usr/lib/libXfixes.so.3",
      "/lib/x86_64-linux-gnu/libXfixes.so.3",
      "/usr/lib64/libXfixes.so.3",
    ].some((p) => existsSync(p));
    try {
      assert.equal(input.move(100, 100), true);
      await new Promise((r) => setTimeout(r, 30));
      const shape1 = cap.getCursorShape();
      if (shape1 === null) {
        assert.equal(libXfixesExists, false, "libXfixes present but getCursorShape returned null");
        return;
      }
      assert.ok(shape1.serial > 0, `cursor serial=${shape1.serial} must be > 0`);
      assert.ok(shape1.width > 0 && shape1.height > 0, `${shape1.width}x${shape1.height}`);
      assert.ok(shape1.xhot >= 0 && shape1.xhot <= shape1.width, `xhot=${shape1.xhot}`);
      assert.ok(shape1.yhot >= 0 && shape1.yhot <= shape1.height, `yhot=${shape1.yhot}`);
      assert.equal(shape1.rgba.length, shape1.width * shape1.height * 4);

      // Moving the cursor must NOT change cursor_serial (regression: old code
      // read offset +0 which is x/y coordinates, busting the cursor cache).
      assert.equal(input.move(480, 260), true);
      await new Promise((r) => setTimeout(r, 30));
      const shape2 = cap.getCursorShape();
      assert.ok(shape2 !== null, "second getCursorShape returned null");
      assert.equal(
        shape2.serial,
        shape1.serial,
        `cursor serial changed on pointer move (${shape1.serial} -> ${shape2.serial})`,
      );
      assert.equal(shape2.rgba.length, shape2.width * shape2.height * 4);

      // Verify unpacked 64-bit unsigned long ARGB pixels produce non-empty RGBA
      // (at least some visible pixels with non-zero alpha).
      let visiblePixels = 0;
      for (let i = 3; i < shape2.rgba.length; i += 4) {
        if (shape2.rgba[i] > 0) visiblePixels++;
      }
      assert.ok(visiblePixels > 0, `expected visible cursor pixels, got ${visiblePixels}`);
    } finally {
      input.close();
      cap.close();
    }
  });

  it("rejects use after close instead of crashing", () => {
    const cap = new NativeX11Capture(activeDisplay);
    cap.close();
    assert.throws(() => cap.grabFrameRgba(), /closed/);
    assert.throws(() => cap.queryPointer(), /closed/);
  });
});

// Keep the compiled artifact tidy for downstream consumers.
after(() => {
  void rmSync; // artifact intentionally retained: buildX11HidAddon() path
});
