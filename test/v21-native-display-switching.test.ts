/**
 * Unit & integration tests for native display discovery, in-place capture
 * switching with atomic rollback, encoder dimension reconfiguration, and
 * active-display pointer coordinate offset mapping.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import vm from "node:vm";
import type { ChildProcess, spawn } from "node:child_process";

import {
  listDisplays,
  virtualDisplays,
  selectDisplay,
  activeDisplay,
  activeIndexGet,
  type DisplayInfo,
} from "../packages/agent/src/displays.ts";
import {
  NativeX11CaptureAdapter,
  NativeWin32CaptureAdapter,
  NativeMacOsCaptureAdapter,
  SyntheticCapture,
} from "../packages/agent/src/capture.ts";
import {
  NativeX11InputAdapter,
  NativeWin32InputAdapter,
  NativeMacOsInputAdapter,
} from "../packages/agent/src/input.ts";
import { TileDiffEncoder } from "../packages/agent/src/encoder.ts";
import { H264Encoder } from "../packages/agent/src/h264.ts";
import { LiveVideoStreamEncoder } from "../packages/agent/src/v10-live-codec-stream.ts";

describe("v21: native display discovery & fallback", () => {
  it("enumerates real Win32 monitors via probeNativeWin32 and maps nativeId", () => {
    const displays = listDisplays({
      platform: "win32",
      probeWin32: () => ({
        addonLoaded: true,
        version: "1.0.0",
        capabilities: {
          osVersion: "10.0.22631",
          osMajor: 10,
          osMinor: 0,
          osBuild: 22631,
          arch: "x64",
          dxgiAvailable: true,
          dxgiDuplicationAvailable: true,
          hasSendSas: true,
          sendSasAvailable: true,
          audioEndpointCount: 1,
          monitorCount: 2,
          monitors: [
            {
              index: 0,
              deviceName: "\\\\.\\DISPLAY1",
              left: 0,
              top: 0,
              width: 2560,
              height: 1440,
              isPrimary: true,
              currentWidth: 2560,
              currentHeight: 1440,
              refreshHz: 144,
              handle: 101,
            },
            {
              index: 1,
              deviceName: "\\\\.\\DISPLAY2",
              left: 2560,
              top: 0,
              width: 3840,
              height: 2160,
              isPrimary: false,
              currentWidth: 3840,
              currentHeight: 2160,
              refreshHz: 60,
              handle: 102,
            },
          ],
          isWindows: true,
          platform: "win32",
          version: "1.0.0",
        },
      }),
    });

    assert.equal(displays.length, 2);
    assert.deepEqual(displays[0], {
      index: 0,
      name: "\\\\.\\DISPLAY1",
      x: 0,
      y: 0,
      width: 2560,
      height: 1440,
      primary: true,
      nativeId: 0,
    });
    assert.deepEqual(displays[1], {
      index: 1,
      name: "\\\\.\\DISPLAY2",
      x: 2560,
      y: 0,
      width: 3840,
      height: 2160,
      primary: false,
      nativeId: 1,
    });
  });

  it("falls back to virtualDisplays() on win32 when probeNativeWin32 throws or returns empty", () => {
    const onThrow = listDisplays({
      platform: "win32",
      probeWin32: () => {
        throw new Error("yoyo_win32.node not built");
      },
    });
    assert.deepEqual(onThrow, virtualDisplays());

    const onEmpty = listDisplays({
      platform: "win32",
      probeWin32: () => ({
        addonLoaded: true,
        version: "1.0.0",
        capabilities: {
          osVersion: "10.0",
          osMajor: 10,
          osMinor: 0,
          osBuild: 19045,
          arch: "x64",
          dxgiAvailable: false,
          dxgiDuplicationAvailable: false,
          hasSendSas: false,
          sendSasAvailable: false,
          audioEndpointCount: 0,
          monitorCount: 0,
          monitors: [],
          isWindows: true,
          platform: "win32",
          version: "1.0.0",
        },
      }),
    });
    assert.deepEqual(onEmpty, virtualDisplays());
  });

  it("enumerates real macOS displays via probeMacOsCapabilities with CGDirectDisplayID", () => {
    const displays = listDisplays({
      platform: "darwin",
      probeMacOs: () => ({
        platform: "darwin",
        version: "1.0.0",
        osVersion: "14.5",
        displays: [
          {
            displayId: 69733248,
            width: 1728,
            height: 1117,
            pixelWidth: 3456,
            pixelHeight: 2234,
            backingScaleFactor: 2,
            isMain: true,
            isBuiltin: true,
            bounds: { x: 0, y: 0, width: 1728, height: 1117 },
          },
          {
            displayId: 724851120,
            width: 2560,
            height: 1440,
            pixelWidth: 5120,
            pixelHeight: 2880,
            backingScaleFactor: 2,
            isMain: false,
            isBuiltin: false,
            bounds: { x: 1728, y: -160, width: 2560, height: 1440 },
          },
        ],
        mainDisplayId: 69733248,
        screenCaptureGranted: true,
        screenRecordingPermission: "granted",
        accessibilityTrusted: true,
        audioDefaultOutputDeviceId: 1,
        audioDefaultOutputDeviceName: "MacBook Pro Speakers",
      }),
    });

    assert.equal(displays.length, 2);
    assert.deepEqual(displays[0], {
      index: 0,
      name: "Built-in Display",
      x: 0,
      y: 0,
      width: 1728,
      height: 1117,
      primary: true,
      nativeId: 69733248,
    });
    assert.deepEqual(displays[1], {
      index: 1,
      name: "Display 2",
      x: 1728,
      y: -160,
      width: 2560,
      height: 1440,
      primary: false,
      nativeId: 724851120,
    });
  });

  it("falls back to virtualDisplays() on darwin when probeMacOsCapabilities has no displays", () => {
    const displays = listDisplays({
      platform: "darwin",
      probeMacOs: () => ({
        platform: "darwin",
        version: "unavailable",
        osVersion: "",
        displays: [],
        mainDisplayId: 0,
        screenCaptureGranted: false,
        screenRecordingPermission: "unavailable",
        accessibilityTrusted: false,
        audioDefaultOutputDeviceId: 0,
        audioDefaultOutputDeviceName: "",
      }),
    });
    assert.deepEqual(displays, virtualDisplays());
  });

  it("parses Linux xrandr --listmonitors (including /mm format & signed offsets) and falls back on error", () => {
    const xrandrOut = [
      "Monitors: 2",
      " 0: +*DP-1 1920/527x1080/296+0+0  DP-1",
      " 1: +HDMI-1 2560/600x1440/340+1920+0  HDMI-1",
    ].join("\n");

    const displays = listDisplays({
      platform: "linux",
      execXrandr: () => xrandrOut,
    });
    assert.equal(displays.length, 2);
    assert.deepEqual(displays[0], {
      index: 0,
      name: "DP-1",
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      primary: true,
    });
    assert.deepEqual(displays[1], {
      index: 1,
      name: "HDMI-1",
      x: 1920,
      y: 0,
      width: 2560,
      height: 1440,
      primary: false,
    });

    const fallback = listDisplays({
      platform: "linux",
      execXrandr: () => {
        throw new Error("xrandr not found");
      },
    });
    assert.deepEqual(fallback, virtualDisplays());
  });

  it("selectDisplay accepts preloaded displays and updates activeDisplay/activeIndexGet", () => {
    const custom: DisplayInfo[] = [
      { index: 0, name: "M0", x: 0, y: 0, width: 1920, height: 1080, primary: true },
      { index: 1, name: "M1", x: 1920, y: 0, width: 1080, height: 1920, primary: false },
    ];
    assert.equal(selectDisplay(1, custom), true);
    assert.equal(activeIndexGet(), 1);
    assert.deepEqual(activeDisplay(), custom[1]);
    assert.equal(selectDisplay(5, custom), false);
    assert.equal(activeIndexGet(), 1);
    assert.equal(selectDisplay(0, custom), true);
    assert.equal(activeIndexGet(), 0);
  });
});

describe("v21: in-place capture switching & atomic rollback", () => {
  it("NativeX11CaptureAdapter switches to monitor region via grabRegionRgba and updates live getters", () => {
    const calls: Array<{ fn: string; args?: number[] }> = [];
    const mockInner = {
      width: 4480,
      height: 1440,
      usingShm: true,
      grabFrameRgba() {
        calls.push({ fn: "grabFrameRgba" });
        return { width: 4480, height: 1440, data: Buffer.alloc(4480 * 1440 * 4, 0x11), usingShm: true };
      },
      grabRegionRgba(x: number, y: number, w: number, h: number) {
        calls.push({ fn: "grabRegionRgba", args: [x, y, w, h] });
        return { width: w, height: h, data: Buffer.alloc(w * h * 4, x > 0 ? 0x22 : 0x33), usingShm: false };
      },
      close() {
        calls.push({ fn: "close" });
        return true;
      },
    };

    const adapter = new NativeX11CaptureAdapter({ inner: mockInner });
    assert.equal(adapter.width, 4480);
    assert.equal(adapter.height, 1440);

    const mon1: DisplayInfo = { index: 1, name: "HDMI-1", x: 1920, y: 0, width: 2560, height: 1440, primary: false };
    assert.equal(adapter.selectDisplay(mon1), true);
    assert.equal(adapter.width, 2560);
    assert.equal(adapter.height, 1440);

    const frame1 = adapter.grab();
    assert.equal(frame1.length, 2560 * 1440 * 4);
    assert.equal(frame1[0], 0x22);
    assert.deepEqual(calls[calls.length - 1], { fn: "grabRegionRgba", args: [1920, 0, 2560, 1440] });

    // Out-of-bounds monitor fails without corrupting current region
    const oob: DisplayInfo = { index: 2, name: "Ghost", x: 5000, y: 0, width: 1920, height: 1080, primary: false };
    assert.equal(adapter.selectDisplay(oob), false);
    assert.equal(adapter.width, 2560);
    assert.equal(adapter.height, 1440);

    // Switch back to monitor 0
    const mon0: DisplayInfo = { index: 0, name: "DP-1", x: 0, y: 0, width: 1920, height: 1080, primary: true };
    assert.equal(adapter.selectDisplay(mon0), true);
    assert.equal(adapter.width, 1920);
    assert.equal(adapter.height, 1080);
    const frame0 = adapter.grab();
    assert.equal(frame0.length, 1920 * 1080 * 4);
    assert.equal(frame0[0], 0x33);
    assert.deepEqual(calls[calls.length - 1], { fn: "grabRegionRgba", args: [0, 0, 1920, 1080] });

    adapter.close();
  });

  it("NativeWin32CaptureAdapter opens new handle before closing old one and rolls back atomically on error", () => {
    const events: string[] = [];
    const specs: Record<number, { width: number; height: number; fill: number; fail?: boolean }> = {
      0: { width: 1920, height: 1080, fill: 0xaa },
      1: { width: 3840, height: 2160, fill: 0xbb },
      2: { width: 1280, height: 720, fill: 0xcc, fail: true },
    };

    class FakeWin32Capture {
      readonly width: number;
      readonly height: number;
      readonly usingDxgi = true;
      readonly usingGdi = false;
      private monitorIndex: number;
      private fill: number;
      closed = false;

      constructor(monitorIndex = 0) {
        const spec = specs[monitorIndex];
        events.push(`open:${monitorIndex}`);
        if (!spec || spec.fail) {
          throw new Error(`DXGI duplication failed for monitor ${monitorIndex}`);
        }
        this.monitorIndex = monitorIndex;
        this.width = spec.width;
        this.height = spec.height;
        this.fill = spec.fill;
      }

      grabFrameRgba() {
        if (this.closed) throw new Error("grab on closed handle");
        return {
          width: this.width,
          height: this.height,
          data: Buffer.alloc(this.width * this.height * 4, this.fill),
          usingDxgi: true,
          usingGdi: false,
          bytesPerLine: this.width * 4,
        };
      }

      close() {
        this.closed = true;
        events.push(`close:${this.monitorIndex}`);
        return true;
      }
    }

    const adapter = new NativeWin32CaptureAdapter({ monitorIndex: 0, mod: { NativeWin32Capture: FakeWin32Capture } });
    assert.equal(adapter.width, 1920);
    assert.equal(adapter.height, 1080);

    // Switch to monitor 1 -> open:1 happens BEFORE close:0
    const mon1: DisplayInfo = { index: 1, name: "DISPLAY2", x: 1920, y: 0, width: 3840, height: 2160, primary: false, nativeId: 1 };
    assert.equal(adapter.selectDisplay(mon1), true);
    assert.deepEqual(events, ["open:0", "open:1", "close:0"]);
    assert.equal(adapter.width, 3840);
    assert.equal(adapter.height, 2160);
    assert.equal(adapter.grab()[0], 0xbb);

    // Failed switch to monitor 2 -> rolls back cleanly, monitor 1 stays open and active
    const mon2: DisplayInfo = { index: 2, name: "DISPLAY3", x: 5760, y: 0, width: 1280, height: 720, primary: false, nativeId: 2 };
    assert.equal(adapter.selectDisplay(mon2), false);
    assert.deepEqual(events, ["open:0", "open:1", "close:0", "open:2"]);
    assert.equal(adapter.width, 3840);
    assert.equal(adapter.height, 2160);
    assert.equal(adapter.grab()[0], 0xbb);

    adapter.close();
    assert.deepEqual(events, ["open:0", "open:1", "close:0", "open:2", "close:1"]);
  });

  it("NativeMacOsCaptureAdapter switches by CGDirectDisplayID, opens before close, and rolls back on error", () => {
    const events: string[] = [];
    const specs: Record<number, { width: number; height: number; fill: number; fail?: boolean }> = {
      69733248: { width: 1728, height: 1117, fill: 0x41 },
      724851120: { width: 2560, height: 1440, fill: 0x42 },
      999999: { width: 1920, height: 1080, fill: 0x43, fail: true },
    };

    class FakeMacOsCapture {
      readonly displayId: number;
      readonly width: number;
      readonly height: number;
      private fill: number;
      closed = false;

      constructor(displayId = 69733248) {
        const spec = specs[displayId];
        events.push(`open:${displayId}`);
        if (!spec || spec.fail) {
          throw new Error(`CGDisplay ${displayId} unavailable`);
        }
        this.displayId = displayId;
        this.width = spec.width;
        this.height = spec.height;
        this.fill = spec.fill;
      }

      grabFrameRgba() {
        if (this.closed) throw new Error("grab on closed handle");
        return {
          width: this.width,
          height: this.height,
          data: Buffer.alloc(this.width * this.height * 4, this.fill),
          bytesPerLine: this.width * 4,
          api: "CGDisplayCreateImage",
        };
      }

      listWindows() {
        return [];
      }

      grabWindowRgba() {
        return this.grabFrameRgba();
      }

      close() {
        this.closed = true;
        events.push(`close:${this.displayId}`);
        return true;
      }
    }

    const adapter = new NativeMacOsCaptureAdapter({
      displayId: 69733248,
      mod: { NativeMacOsCapture: FakeMacOsCapture },
    });
    assert.equal(adapter.displayId, 69733248);
    assert.equal(adapter.width, 1728);
    assert.equal(adapter.height, 1117);

    const mon1: DisplayInfo = {
      index: 1,
      name: "Display 2",
      x: 1728,
      y: 0,
      width: 2560,
      height: 1440,
      primary: false,
      nativeId: 724851120,
    };
    assert.equal(adapter.selectDisplay(mon1), true);
    assert.deepEqual(events, ["open:69733248", "open:724851120", "close:69733248"]);
    assert.equal(adapter.displayId, 724851120);
    assert.equal(adapter.width, 2560);
    assert.equal(adapter.height, 1440);
    assert.equal(adapter.grab()[0], 0x42);

    // Failed switch rolls back atomically
    const disconnected: DisplayInfo = {
      index: 2,
      name: "Display 3",
      x: 4288,
      y: 0,
      width: 1920,
      height: 1080,
      primary: false,
      nativeId: 999999,
    };
    assert.equal(adapter.selectDisplay(disconnected), false);
    assert.deepEqual(events, ["open:69733248", "open:724851120", "close:69733248", "open:999999"]);
    assert.equal(adapter.displayId, 724851120);
    assert.equal(adapter.width, 2560);
    assert.equal(adapter.height, 1440);
    assert.equal(adapter.grab()[0], 0x42);

    adapter.close();
  });

  it("preserves SyntheticCapture with virtualDisplays() in headless environments", () => {
    const cap = new SyntheticCapture();
    const displays = virtualDisplays();
    assert.equal(displays.length, 2);
    cap.setState({ mouseX: 10, mouseY: 20, mouseDown: false, typed: "", scrollY: 0, displayIndex: 1 });
    const frame = cap.grab();
    assert.equal(frame.length, cap.width * cap.height * 4);
    cap.close();
  });
});

describe("v21: encoder dimension reconfiguration & keyframe forcing", () => {
  it("TileDiffEncoder resets and emits keyframe when dimensions change or forceKeyframe is called", () => {
    const enc = new TileDiffEncoder();
    const frameA = new Uint8Array(64 * 64 * 4).fill(0x55);
    const r1 = enc.encodeFrame({ rgba: frameA, width: 64, height: 64, seq: 0, timestampMs: 1, roomId: "r1", codec: "tile" });
    assert.equal(r1.keyframe, true);

    const r2 = enc.encodeFrame({ rgba: frameA, width: 64, height: 64, seq: 1, timestampMs: 2, roomId: "r1", codec: "tile" });
    assert.equal(r2.keyframe, false);

    // Same dimensions + forceKeyframe -> emits keyframe
    enc.forceKeyframe();
    const r3 = enc.encodeFrame({ rgba: frameA, width: 64, height: 64, seq: 2, timestampMs: 3, roomId: "r1", codec: "tile" });
    assert.equal(r3.keyframe, true);

    // Different dimensions -> automatically resets & emits keyframe
    const frameB = new Uint8Array(128 * 96 * 4).fill(0x77);
    const r4 = enc.encodeFrame({ rgba: frameB, width: 128, height: 96, seq: 3, timestampMs: 4, roomId: "r1", codec: "tile" });
    assert.equal(r4.keyframe, true);
  });

  it("H264Encoder forceKeyframe() and dimension changes reconfigure cleanly", () => {
    const enc = new H264Encoder({ keyframeEvery: 60 });
    // Force deterministic fallback path for synchronous assertions
    (enc as unknown as { mode: string }).mode = "annexb-fallback";

    const frameA = new Uint8Array(64 * 64 * 4).fill(0x20);
    const f1 = enc.encodeFrame(frameA, 64, 64);
    assert.ok(f1);
    assert.equal(f1.keyframe, true);
    assert.equal(f1.width, 64);
    assert.equal(f1.height, 64);

    const f2 = enc.encodeFrame(frameA, 64, 64);
    assert.ok(f2);
    assert.equal(f2.keyframe, false);

    // Same dimensions after forceKeyframe -> keyframe emitted
    enc.forceKeyframe();
    const f3 = enc.encodeFrame(frameA, 64, 64);
    assert.ok(f3);
    assert.equal(f3.keyframe, true);

    // Dimension change -> reconfigured cleanly
    const frameB = new Uint8Array(128 * 80 * 4).fill(0x40);
    const f4 = enc.encodeFrame(frameB, 128, 80);
    assert.ok(f4);
    assert.equal(f4.width, 128);
    assert.equal(f4.height, 80);
    enc.stop();
  });

  it("LiveVideoStreamEncoder spawns with updated dimensions on rebuild and handles forceKeyframe", async () => {
    const spawnedArgs: string[][] = [];
    const fakeSpawn = ((_cmd: string, args: readonly string[]) => {
      spawnedArgs.push([...args]);
      const proc = new EventEmitter() as ChildProcess;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(proc, {
        stdin,
        stdout,
        stderr,
        killed: false,
        kill() {
          (proc as unknown as { killed: boolean }).killed = true;
          proc.emit("exit", 0, null);
          return true;
        },
      });
      return proc;
    }) as unknown as typeof spawn;

    const enc1 = new LiveVideoStreamEncoder({
      codec: "h264",
      width: 640,
      height: 360,
      fps: 30,
      roomId: "r1",
      spawnFn: fakeSpawn,
    });
    enc1.pushRgbaFrame(new Uint8Array(640 * 360 * 4));
    assert.equal(spawnedArgs.length, 1);
    assert.ok(spawnedArgs[0].includes("640x360"));

    await enc1.forceKeyframe("display.select");
    assert.equal(spawnedArgs.length, 2);
    await enc1.stop();

    // Rebuild with monitor 1 dimensions (1280x720)
    const enc2 = new LiveVideoStreamEncoder({
      codec: "h264",
      width: 1280,
      height: 720,
      fps: 30,
      roomId: "r1",
      spawnFn: fakeSpawn,
    });
    enc2.pushRgbaFrame(new Uint8Array(1280 * 720 * 4));
    assert.equal(spawnedArgs.length, 3);
    assert.ok(spawnedArgs[2].includes("1280x720"));
    await enc2.stop();
  });
});

describe("v21: active display pointer coordinate offset mapping", () => {
  it("NativeX11InputAdapter offsets absolute mouse, pen, and touch coordinates by display origin", () => {
    const moves: Array<[number, number]> = [];
    const buttons: Array<[number, boolean]> = [];
    const pens: Array<[number, number]> = [];
    const touches: Array<Array<[number, number]>> = [];

    const adapter = new NativeX11InputAdapter({
      inner: {
        move(x, y) {
          moves.push([x, y]);
          return true;
        },
        button(b, d) {
          buttons.push([b, d]);
          return true;
        },
        keycode() {
          return true;
        },
        injectPen(p) {
          pens.push([p.x, p.y]);
          return true;
        },
        injectTouch(cs) {
          touches.push(cs.map((c) => [c.x, c.y]));
          return true;
        },
        close() {
          return true;
        },
      },
    });

    adapter.setDisplayOrigin(1920, 120);
    adapter.apply({ kind: "mouse.move", x: 100, y: 200 });
    adapter.apply({ kind: "mouse.down", x: 150, y: 250, button: 0 });
    assert.deepEqual(moves, [
      [2020, 320],
      [2070, 370],
    ]);
    assert.deepEqual(buttons, [[1, true]]);
    // Observable RemoteState stays capture-local
    assert.equal(adapter.state().mouseX, 150);
    assert.equal(adapter.state().mouseY, 250);

    adapter.applyPen({
      x: 50,
      y: 60,
      pressure: 0.5,
      tiltX: 0,
      tiltY: 0,
      twist: 0,
      tip: true,
      barrel: false,
      eraser: false,
      inRange: true,
      phase: "contact",
    });
    assert.deepEqual(pens, [[1970, 180]]);

    adapter.applyMultitouch([{ id: 1, x: 10, y: 20, pressure: 1, phase: "start" }]);
    assert.deepEqual(touches, [[[1930, 140]]]);

    // Resetting back to primary monitor (0, 0)
    adapter.setDisplayOrigin(0, 0);
    adapter.apply({ kind: "mouse.move", x: 30, y: 40 });
    assert.deepEqual(moves[moves.length - 1], [30, 40]);

    adapter.close();
  });

  it("NativeWin32InputAdapter offsets absolute mouse, pen, and touch coordinates (including negative origins)", () => {
    const moves: Array<[number, number, boolean | undefined]> = [];
    const pens: Array<[number, number]> = [];
    const touches: Array<Array<[number, number]>> = [];

    const adapter = new NativeWin32InputAdapter({
      inner: {
        move(x, y, abs) {
          moves.push([x, y, abs]);
          return true;
        },
        button() {
          return true;
        },
        wheel() {
          return true;
        },
        key() {
          return true;
        },
        injectPen(p) {
          pens.push([p.x, p.y]);
          return true;
        },
        injectTouch(cs) {
          touches.push(cs.map((c) => [c.x, c.y]));
          return true;
        },
      },
    });

    adapter.setDisplayOrigin(-1920, 80);
    adapter.apply({ kind: "mouse.move", x: 100, y: 50 });
    adapter.apply({ kind: "mouse.down", x: 200, y: 60, button: 0 });
    assert.deepEqual(moves, [
      [-1820, 130, true],
      [-1720, 140, true],
    ]);
    assert.equal(adapter.state().mouseX, 200);
    assert.equal(adapter.state().mouseY, 60);

    adapter.applyPen({
      x: 20,
      y: 30,
      pressure: 0.8,
      tiltX: 0,
      tiltY: 0,
      twist: 0,
      tip: true,
      barrel: false,
      eraser: false,
      inRange: true,
      phase: "contact",
    });
    assert.deepEqual(pens, [[-1900, 110]]);

    adapter.applyMultitouch([{ id: 1, x: 5, y: 10, pressure: 1, phase: "start" }]);
    assert.deepEqual(touches, [[[-1915, 90]]]);

    adapter.close();
  });

  it("NativeMacOsInputAdapter offsets absolute mouse and pen coordinates by display origin", () => {
    const moves: Array<[number, number]> = [];
    const pens: Array<[number, number]> = [];

    const adapter = new NativeMacOsInputAdapter({
      inner: {
        move(x, y) {
          moves.push([x, y]);
          return true;
        },
        button() {
          return true;
        },
        wheel() {
          return true;
        },
        key() {
          return true;
        },
        injectPen(p) {
          pens.push([p.x, p.y]);
          return true;
        },
      },
    });

    adapter.setDisplayOrigin(1728, -160);
    adapter.apply({ kind: "mouse.move", x: 300, y: 400 });
    adapter.apply({ kind: "mouse.down", x: 310, y: 410, button: 0 });
    assert.deepEqual(moves, [
      [2028, 240],
      [2038, 250],
    ]);
    assert.equal(adapter.state().mouseX, 310);
    assert.equal(adapter.state().mouseY, 410);

    adapter.applyPen({
      x: 100,
      y: 200,
      pressure: 0.7,
      tiltX: 0,
      tiltY: 0,
      twist: 0,
      tip: true,
      barrel: false,
      eraser: false,
      inRange: true,
      phase: "contact",
    });
    assert.deepEqual(pens, [[1828, 40]]);

    adapter.close();
  });
});

function extractControllerFunction(src: string, fnName: string): string {
  const marker = `function ${fnName}(`;
  const start = src.indexOf(marker);
  assert.ok(start !== -1, `expected ${marker} in apps/controller/app.js`);
  const end = src.indexOf("\nfunction ", start + marker.length);
  return src.slice(start, end === -1 ? src.length : end);
}

describe("v21: controller same-room dimension update on monitor switch", () => {
  it("updates canvas/stream dimensions on same-room room.joined without resetting sessionStart or toolbar toggles", () => {
    const appSrc = readFileSync(new URL("../apps/controller/app.js", import.meta.url), "utf8");
    assert.ok(appSrc.includes('case "room.joined":'), "app.js must handle room.joined");
    assert.ok(appSrc.includes("onSessionStarted(msg.room);"), "room.joined must route to onSessionStarted(msg.room)");

    const onSessionStartedSrc = extractControllerFunction(appSrc, "onSessionStarted");
    const resetToolbarSrc = extractControllerFunction(appSrc, "resetToolbar");

    const makeClassList = () => {
      const set = new Set<string>();
      return {
        add(cls: string) {
          set.add(cls);
        },
        remove(cls: string) {
          set.delete(cls);
        },
        contains(cls: string) {
          return set.has(cls);
        },
      };
    };

    const calls = {
      showView: [] as string[],
      syncWebGl2: [] as Array<[number, number]>,
      setNaturalSize: [] as Array<[number, number]>,
      initV2: [] as string[],
      bindV10: 0,
      enableWebGl2: 0,
      startAutoP2p: 0,
      bindV11: 0,
      bindV12: 0,
      updateStats: 0,
    };

    let fakeNow = 1_700_000_000_000;
    const state = {
      roomId: null as string | null,
      memberRole: "controller" as string | null,
      canvasW: 0,
      canvasH: 0,
      fpsWindow: [] as number[],
      byteWindow: [] as number[],
      sessionStart: 0,
      viewOnly: false,
      audioOn: false,
      micOn: false,
      privacyOn: false,
      inputEnabled: { keyboard: true, mouse: true },
      v8: {
        viewport: {
          setNaturalSize(w: number, h: number) {
            calls.setNaturalSize.push([w, h]);
          },
        },
      },
    };

    const els = {
      sessionDeviceName: { textContent: "" },
      sessionState: { classList: makeClassList() },
      canvas: { width: 0, height: 0 },
      btnKeyboard: { classList: makeClassList() },
      btnMouse: { classList: makeClassList() },
      btnAudio: { classList: makeClassList() },
      btnMic: { classList: makeClassList() },
      btnPrivacy: { classList: makeClassList() },
      itemViewOnly: { classList: makeClassList() },
      popoverPower: { hidden: false },
      confirmModal: { hidden: false },
    };

    const sandbox: Record<string, unknown> = {
      state,
      els,
      Date: { now: () => fakeNow },
      console,
      setTimeout: () => 1,
      showView: (view: string) => calls.showView.push(view),
      setOverlay: () => {},
      syncV10WebGl2CanvasSize: (w: number, h: number) => calls.syncWebGl2.push([w, h]),
      initV2SessionTools: (roomId: string) => calls.initV2.push(roomId),
      bindV10Features: () => {
        calls.bindV10 += 1;
      },
      enableV10WebGl2Renderer: () => {
        calls.enableWebGl2 += 1;
      },
      isActiveController: () => state.memberRole !== "viewer",
      startV10AutoP2p: () => {
        calls.startAutoP2p += 1;
      },
      bindV11Features: () => {
        calls.bindV11 += 1;
      },
      bindV12Features: () => {
        calls.bindV12 += 1;
      },
      tickSession: () => {},
      updateStatsPanel: () => {
        calls.updateStats += 1;
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(
      `let sessionTimer = null;\nlet sessionStart = 0;\n${onSessionStartedSrc}\n${resetToolbarSrc}\nthis.__onSessionStarted = onSessionStarted;`,
      sandbox,
      { filename: "apps/controller/app.js#onSessionStarted" },
    );
    const onSessionStarted = sandbox.__onSessionStarted as (session: {
      roomId: string;
      deviceName?: string;
      width?: number;
      height?: number;
    }) => void;

    // 1. Initial room.joined starts the session at 1920x1080
    onSessionStarted({ roomId: "room-abc", deviceName: "Studio-Mac", width: 1920, height: 1080 });
    assert.equal(state.roomId, "room-abc");
    assert.equal(state.canvasW, 1920);
    assert.equal(state.canvasH, 1080);
    assert.equal(els.canvas.width, 1920);
    assert.equal(els.canvas.height, 1080);
    assert.equal(state.sessionStart, fakeNow);
    assert.equal(calls.initV2.length, 1);
    assert.equal(calls.bindV10, 1);
    assert.equal(calls.startAutoP2p, 1);
    assert.equal(calls.updateStats, 1);
    assert.deepEqual(calls.syncWebGl2, [[1920, 1080]]);

    // User enables toolbar toggles and records active metrics mid-session
    state.audioOn = true;
    state.micOn = true;
    state.privacyOn = true;
    state.viewOnly = true;
    state.inputEnabled.keyboard = false;
    els.btnAudio.classList.add("active");
    els.btnMic.classList.add("active");
    els.btnPrivacy.classList.add("active");
    els.btnKeyboard.classList.remove("active");
    els.itemViewOnly.classList.add("on");
    state.fpsWindow.push(1, 2, 3);
    state.byteWindow.push(100, 200);

    // 2. Monitor switch triggers room.ready -> room.joined for the SAME roomId with new dimensions
    const initialStart = state.sessionStart;
    fakeNow += 45_000;
    onSessionStarted({ roomId: "room-abc", deviceName: "Studio-Mac", width: 2560, height: 1440 });

    // Dimensions and stats updated
    assert.equal(state.canvasW, 2560);
    assert.equal(state.canvasH, 1440);
    assert.equal(els.canvas.width, 2560);
    assert.equal(els.canvas.height, 1440);
    assert.deepEqual(calls.syncWebGl2, [
      [1920, 1080],
      [2560, 1440],
    ]);
    assert.deepEqual(calls.setNaturalSize, [[2560, 1440]]);
    assert.equal(calls.updateStats, 2);

    // Session start time, active toolbar toggles, and session tools NOT reset
    assert.equal(state.sessionStart, initialStart);
    assert.equal(state.audioOn, true);
    assert.equal(state.micOn, true);
    assert.equal(state.privacyOn, true);
    assert.equal(state.viewOnly, true);
    assert.equal(state.inputEnabled.keyboard, false);
    assert.equal(els.btnAudio.classList.contains("active"), true);
    assert.equal(els.btnMic.classList.contains("active"), true);
    assert.equal(els.btnPrivacy.classList.contains("active"), true);
    assert.equal(els.btnKeyboard.classList.contains("active"), false);
    assert.equal(els.itemViewOnly.classList.contains("on"), true);
    assert.equal(state.fpsWindow.length, 3);
    assert.equal(state.byteWindow.length, 2);
    assert.equal(calls.initV2.length, 1);
    assert.equal(calls.bindV10, 1);
    assert.equal(calls.startAutoP2p, 1);

    // 3. Joining a DIFFERENT room still performs full initialization & toolbar reset
    fakeNow += 15_000;
    onSessionStarted({ roomId: "room-xyz", deviceName: "Linux-Box", width: 1280, height: 720 });
    assert.equal(state.roomId, "room-xyz");
    assert.equal(state.canvasW, 1280);
    assert.equal(state.canvasH, 720);
    assert.equal(state.sessionStart, fakeNow);
    assert.equal(state.audioOn, false);
    assert.equal(state.micOn, false);
    assert.equal(state.privacyOn, false);
    assert.equal(state.viewOnly, false);
    assert.equal(state.inputEnabled.keyboard, true);
    assert.equal(els.btnAudio.classList.contains("active"), false);
    assert.equal(els.btnKeyboard.classList.contains("active"), true);
    assert.equal(els.itemViewOnly.classList.contains("on"), false);
    assert.equal(calls.initV2.length, 2);
    assert.equal(calls.bindV10, 2);
    assert.equal(calls.startAutoP2p, 2);
  });
});
