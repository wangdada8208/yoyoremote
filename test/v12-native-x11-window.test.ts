/**
 * v12 native X11 window APIs — real roundtrips against Xvfb :187.
 *
 * Compiles `packages/native-core/build/yoyo_x11_hid.node` from
 * `src/x11_hid.c`, spawns a REAL `Xvfb :187 -screen 0 1024x768x24` plus a
 * tiny real X11 client (compiled below) that creates/maps a named window,
 * then proves:
 *   - `listWindows(handle)` (XQueryTree + XGetWindowAttributes + XFetchName)
 *     finds the mapped helper window with exact title/geometry/mapState;
 *   - `grabWindowRgba(handle, windowId)` (XGetImage on the window XID)
 *     returns a tight RGBA frame of exactly that window — the true
 *     single-window RemoteApp capture path — and rejects bogus ids;
 *   - `getCursorShape(handle)` (lazy dlopen libXfixes.so.3 +
 *     XFixesGetCursorImage) returns a real RGBA cursor + hotspot, or clean
 *     null when libXfixes is unavailable on the host;
 *   - all legacy exports (openDisplay/grabFrameRgba/queryPointer/
 *     injectMouseMove/injectMouseButton/injectKeycode/closeDisplay/
 *     probeUinput) are retained unchanged.
 *
 * Xvfb and the helper client are reaped cleanly (SIGTERM -> SIGKILL).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NativeX11Capture,
  buildX11HidAddon,
  getCursorShape,
  grabWindowRgba,
  listWindows,
  loadX11HidAddon,
} from "../packages/native-core/x11-hid.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DISPLAY = ":187";
const WIDTH = 1024;
const HEIGHT = 768;
const WIN_TITLE = "YoYoV12RemoteApp";
const WIN_X = 40;
const WIN_Y = 30;
const WIN_W = 320;
const WIN_H = 240;

function nodeIncludeDir(): string {
  const candidates = [
    join(dirname(process.execPath), "..", "include", "node"),
    join(process.env.HOME ?? "", ".cache", "node-gyp", process.version, "include", "node"),
    "/data/.memoh/deps/node/versions/26.13.0/include/node",
    "/opt/memoh/toolkit/node-glibc/include/node",
    "/usr/local/include/node",
    "/usr/include/node",
  ];
  for (const c of candidates) {
    if (existsSync(join(c, "node_api.h"))) return c;
  }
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

/** Minimal real X11 client: creates + maps a named window, reports its XID
 *  to a file, then pauses until killed. Uses the real header when present,
 *  otherwise hand-declared stable Xlib prototypes (no dev package needed). */
const HELPER_C = `
#if defined(__has_include) && __has_include(<X11/X11.h>)
#include <X11/X11.h>
#else
typedef struct _XDisplay Display;
typedef unsigned long Window;
extern Display *XOpenDisplay(const char *);
extern unsigned long XDefaultRootWindow(Display *);
extern Window XCreateSimpleWindow(Display *, Window, int, int, unsigned int,
                                  unsigned int, unsigned int, unsigned long,
                                  unsigned long);
extern int XStoreName(Display *, Window, const char *);
extern int XMapWindow(Display *, Window);
extern int XSync(Display *, int);
#endif
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
int main(int argc, char **argv) {
  Display *d = XOpenDisplay(0);
  if (!d) return 2;
  Window root = XDefaultRootWindow(d);
  Window win = XCreateSimpleWindow(d, root, ${WIN_X}, ${WIN_Y}, ${WIN_W}, ${WIN_H},
                                   2, 0xffffffUL, 0x000000UL);
  XStoreName(d, win, "${WIN_TITLE}");
  XMapWindow(d, win);
  XSync(d, 0);
  if (argc > 1) {
    FILE *f = fopen(argv[1], "w");
    if (f) { fprintf(f, "%lu\\n", (unsigned long)win); fclose(f); }
  }
  for (;;) pause();
  return 0;
}
`;

function compileHelper(dir: string): string {
  const src = join(dir, "x11helper.c");
  const out = join(dir, "x11helper");
  writeFileSync(src, HELPER_C);
  try {
    execFileSync("gcc", ["-O2", "-o", out, src, "-l:libX11.so.6"], { stdio: "pipe" });
  } catch {
    execFileSync("gcc", ["-O2", "-o", out, src, "-lX11"], { stdio: "pipe" });
  }
  assert.ok(existsSync(out), `helper client missing at ${out}`);
  return out;
}

async function waitForXvfb(display: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = spawn("xdpyinfo", [], {
      env: { ...process.env, DISPLAY: display },
      stdio: "ignore",
    });
    const ok = await new Promise<boolean>((resolve) => {
      probe.on("exit", (code) => resolve(code === 0));
      probe.on("error", () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Xvfb ${display} did not become ready`);
}

async function waitForFile(path: string, timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8").trim();
      if (text.length > 0) return text;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`helper did not report its window id at ${path}`);
}

async function reap(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  child.kill("SIGTERM");
  const grace = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 800)),
  ]);
  if (!grace) {
    child.kill("SIGKILL");
    await Promise.race([
      exited,
      new Promise((r) => setTimeout(r, 800)),
    ]);
  }
}

function libXfixesPresent(): boolean {
  const paths = [
    "/usr/lib/x86_64-linux-gnu/libXfixes.so.3",
    "/usr/lib/libXfixes.so.3",
    "/lib/x86_64-linux-gnu/libXfixes.so.3",
    "/usr/lib64/libXfixes.so.3",
  ];
  return paths.some((p) => existsSync(p));
}

describe("v12 native X11 window APIs (real Xvfb :187)", () => {
  let xvfb: ChildProcess;
  let helper: ChildProcess;
  let helperWinId: number;
  let workDir: string;
  let activeDisplay = DISPLAY;

  before(async () => {
    compileAddon();
    workDir = mkdtempSync(join(tmpdir(), "yoyo-v12-x11-"));
    let stderr = "";
    xvfb = spawn(
      "Xvfb",
      ["-noreset", "-displayfd", "3", "-screen", "0", `${WIDTH}x${HEIGHT}x24`, "-nolisten", "tcp"],
      { stdio: ["ignore", "ignore", "pipe", "pipe"] },
    );
    xvfb.stderr?.on("data", (d) => { stderr += String(d); });
    const fdStream = xvfb.stdio[3] as NodeJS.ReadableStream | null;
    if (!fdStream) throw new Error("Xvfb -displayfd pipe unavailable");
    const num = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`Xvfb startup timeout: ${stderr}`)), 10_000);
      const done = () => clearTimeout(timer);
      xvfb.once("exit", (code, sig) => { done(); reject(new Error(`Xvfb exited early (${code}/${sig}): ${stderr}`)); });
      xvfb.once("error", (err) => { done(); reject(err); });
      fdStream.on("data", (chunk) => {
        buf += String(chunk);
        const nl = buf.indexOf("\n");
        if (nl >= 0) { done(); resolve(buf.slice(0, nl).trim()); }
      });
    });
    activeDisplay = `:${num}`;
    await waitForXvfb(activeDisplay);

    const helperBin = compileHelper(workDir);
    const idFile = join(workDir, "winid.txt");
    helper = spawn(helperBin, [idFile], {
      env: { ...process.env, DISPLAY: activeDisplay },
      stdio: "ignore",
    });
    const idText = await waitForFile(idFile);
    helperWinId = Number(idText);
    assert.ok(Number.isInteger(helperWinId) && helperWinId > 0, `helper win id=${idText}`);
    // Give the server a beat to process the map request.
    await new Promise((r) => setTimeout(r, 300));
  });

  after(async () => {
    await reap(helper);
    await reap(xvfb);
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it("exports the 3 new functions and retains every legacy export", () => {
    const addon = loadX11HidAddon() as unknown as Record<string, unknown>;
    const names = [
      // legacy (must be preserved 100%)
      "openDisplay", "grabFrameRgba", "queryPointer", "injectMouseMove",
      "injectMouseButton", "injectKeycode", "closeDisplay", "probeUinput", "version",
      // v12 additions
      "listWindows", "grabWindowRgba", "getCursorShape",
    ];
    for (const name of names) {
      assert.ok(name in addon, `addon missing export ${name}`);
      if (name !== "version") {
        assert.equal(typeof addon[name], "function", `${name} must be a function`);
      }
    }
    assert.match(String(addon.version), /yoyo_x11_hid\/2/);
  });

  it("listWindows finds the real mapped helper window with exact geometry", () => {
    const cap = new NativeX11Capture(activeDisplay);
    try {
      const wins = cap.listWindows();
      assert.ok(Array.isArray(wins), "listWindows must return an array");
      const found = wins.find((w) => w.windowId === helperWinId);
      assert.ok(
        found,
        `helper window ${helperWinId} not in listWindows: ${JSON.stringify(wins)}`,
      );
      assert.equal(found.title, WIN_TITLE);
      assert.equal(found.x, WIN_X);
      assert.equal(found.y, WIN_Y);
      assert.equal(found.width, WIN_W);
      assert.equal(found.height, WIN_H);
      assert.equal(found.mapState, 2, "mapped window must report mapState=2 (viewable)");
    } finally {
      cap.close();
    }
  });

  it("grabWindowRgba captures the single window by XID (true RemoteApp path)", () => {
    const cap = new NativeX11Capture(activeDisplay);
    try {
      const t0 = performance.now();
      const frame = cap.grabWindowRgba(helperWinId);
      const ms = performance.now() - t0;
      assert.equal(frame.windowId, helperWinId);
      assert.equal(frame.width, WIN_W);
      assert.equal(frame.height, WIN_H);
      assert.equal(frame.x, WIN_X);
      assert.equal(frame.y, WIN_Y);
      assert.equal(frame.data.length, WIN_W * WIN_H * 4);
      // Tight RGBA: sampled alpha bytes are opaque after conversion.
      for (let i = 3; i < frame.data.length; i += 4 * 613) {
        assert.equal(frame.data[i], 0xff, `alpha at ${i}`);
      }
      // eslint-disable-next-line no-console
      console.log(`[v12-x11] grabWindowRgba ${WIN_W}x${WIN_H} in ${ms.toFixed(2)}ms`);
    } finally {
      cap.close();
    }
  });

  it("grabWindowRgba rejects bogus window ids instead of crashing", () => {
    const cap = new NativeX11Capture(activeDisplay);
    try {
      assert.throws(() => cap.grabWindowRgba(4242424242), /grabWindowRgba/);
      assert.throws(() => cap.grabWindowRgba(0), /grabWindowRgba/);
    } finally {
      cap.close();
    }
  });

  it("getCursorShape returns a real RGBA cursor shape (or clean null without libXfixes)", () => {
    const cap = new NativeX11Capture(activeDisplay);
    try {
      const shape = cap.getCursorShape();
      if (shape === null) {
        // Graceful-null path is only acceptable when libXfixes is truly absent.
        assert.equal(libXfixesPresent(), false, "libXfixes present but getCursorShape returned null");
        return;
      }
      assert.ok(shape.serial > 0, `serial=${shape.serial}`);
      assert.ok(shape.width > 0 && shape.height > 0, `${shape.width}x${shape.height}`);
      assert.ok(shape.xhot >= 0 && shape.xhot <= shape.width, `xhot=${shape.xhot}`);
      assert.ok(shape.yhot >= 0 && shape.yhot <= shape.height, `yhot=${shape.yhot}`);
      assert.equal(shape.rgba.length, shape.width * shape.height * 4);
      // eslint-disable-next-line no-console
      console.log(
        `[v12-x11] cursor ${shape.width}x${shape.height} hot=(${shape.xhot},${shape.yhot}) serial=${shape.serial}`,
      );
    } finally {
      cap.close();
    }
  });

  it("standalone wrappers delegate to the capture methods", () => {
    const cap = new NativeX11Capture(activeDisplay);
    try {
      const wins = listWindows(cap);
      assert.ok(wins.some((w) => w.windowId === helperWinId && w.title === WIN_TITLE));
      const frame = grabWindowRgba(cap, helperWinId);
      assert.equal(frame.width, WIN_W);
      assert.equal(frame.height, WIN_H);
      const shape = getCursorShape(cap);
      assert.ok(shape === null || shape.rgba.length === shape.width * shape.height * 4);
    } finally {
      cap.close();
    }
  });

  it("rejects use after close instead of crashing", () => {
    const cap = new NativeX11Capture(activeDisplay);
    cap.close();
    assert.throws(() => cap.listWindows(), /closed/);
    assert.throws(() => cap.grabWindowRgba(helperWinId), /closed/);
    assert.throws(() => cap.getCursorShape(), /closed/);
  });
});
