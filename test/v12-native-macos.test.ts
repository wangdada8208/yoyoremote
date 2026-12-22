/**
 * v12 native macOS addon tests.
 *
 * The ObjC source cannot compile on this Linux host, so on non-darwin
 * these tests validate the real source structure (every required
 * CoreGraphics/CoreAudio/AppKit/N-API symbol present), the build
 * script contract, and the TypeScript wrapper's safe cross-platform
 * behavior. On darwin (e.g. the release workflow's macos-14 runner)
 * they additionally compile `yoyo_macos.node` with clang and run the
 * live capture/TCC/input probes against the real machine.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Module } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  NativeMacOsAudioCapture,
  NativeMacOsCapture,
  NativeMacOsInput,
  NativeMacOsPrivacy,
  buildMacOsAddon,
  getMacOsScreenRecordingPermission,
  isMacOsAddonAvailable,
  isMacOsAudioCaptureAvailable,
  loadMacOsAddon,
  macOsAddonPath,
  probeMacOsCapabilities,
  restoreMacOsDisplayModes,
  setMacOsDisplayMode,
  setMacOsHostMute,
} from "../packages/native-core/macos.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(root, "packages/native-core/src/mac_capture_hid.m");
const BUILD_MJS = join(root, "packages/native-core/build-macos.mjs");
const MACOS_TS = join(root, "packages/native-core/macos.ts");
const isDarwin = process.platform === "darwin";

const src = readFileSync(SRC, "utf8");
const buildSrc = readFileSync(BUILD_MJS, "utf8");
const tsSrc = readFileSync(MACOS_TS, "utf8");

describe("v12 native macOS ObjC source structure", () => {
  it("exists and is a real N-API addon entry point", () => {
    assert.ok(existsSync(SRC));
    assert.match(src, /NAPI_MODULE\(yoyo_macos, fn_init\)/);
    assert.match(src, /#define NAPI_VERSION 8/);
    assert.match(src, /#include <node_api\.h>/);
    assert.match(src, /yoyo_macos\/1/);
  });

  it("probes real displays and TCC permissions", () => {
    for (const sym of [
      "CGGetActiveDisplayList",
      "CGDisplayBounds",
      "CGDisplayPixelsWide",
      "CGDisplayPixelsHigh",
      "CGMainDisplayID",
      "CGPreflightScreenCaptureAccess",
      "AXIsProcessTrusted",
      "kAudioHardwarePropertyDefaultOutputDevice",
      "AudioObjectGetPropertyData",
    ]) {
      assert.ok(src.includes(sym), `missing ${sym}`);
    }
    // Retina backing scale is derived from real pixel/logical geometry.
    assert.match(src, /backingScaleFactor/);
    assert.match(src, /display_backing_scale/);
  });

  it("captures via CGDisplayCreateImage with CGWindowListCreateImage fallback into RGBA8888", () => {
    for (const sym of [
      "CGDisplayCreateImage",
      "CGWindowListCreateImage",
      "CGBitmapContextCreate",
      "kCGImageAlphaPremultipliedLast",
      "kCGBitmapByteOrder32Big",
      "CGImageGetWidth",
      "CGImageGetHeight",
      "CGContextDrawImage",
    ]) {
      assert.ok(src.includes(sym), `missing ${sym}`);
    }
    assert.match(src, /fn_open_capture/);
    assert.match(src, /fn_grab_frame_rgba/);
    assert.match(src, /fn_close_capture/);
    // Fallback path is real code, not a comment.
    assert.match(src, /if \(!img\) \{[\s\S]*?CGWindowListCreateImage/);
  });

  it("enumerates windows and captures a single window", () => {
    for (const sym of [
      "CGWindowListCopyWindowInfo",
      "kCGWindowListOptionOnScreenOnly",
      "kCGWindowListOptionIncludingWindow",
      "kCGWindowBounds",
      "kCGWindowOwnerName",
      "kCGWindowNumber",
    ]) {
      assert.ok(src.includes(sym), `missing ${sym}`);
    }
    assert.match(src, /fn_list_windows/);
    assert.match(src, /fn_grab_window_rgba/);
  });

  it("injects HID input via CGEvent* + CGEventPost(kCGHIDEventTap)", () => {
    for (const sym of [
      "CGEventCreateMouseEvent",
      "CGEventCreateScrollWheelEvent",
      "CGEventCreateKeyboardEvent",
      "CGEventPost",
      "kCGHIDEventTap",
      "kCGEventMouseMoved",
      "kCGEventLeftMouseDown",
      "kCGEventRightMouseDown",
      "kCGEventOtherMouseDown",
      "CGEventSetIntegerValueField",
      "kCGMouseEventDeltaX",
      "CGEventSetFlags",
    ]) {
      assert.ok(src.includes(sym), `missing ${sym}`);
    }
    assert.match(src, /fn_inject_mouse_move/);
    assert.match(src, /fn_inject_mouse_button/);
    assert.match(src, /fn_inject_mouse_wheel/);
    assert.match(src, /fn_inject_key/);
  });

  it("tracks pressed mouse button bitmask and emits dragged CGEvents during drags", () => {
    const moveFn = src.slice(
      src.indexOf("fn_inject_mouse_move("),
      src.indexOf("fn_inject_mouse_button("),
    );
    const btnFn = src.slice(
      src.indexOf("fn_inject_mouse_button("),
      src.indexOf("fn_inject_mouse_wheel("),
    );
    assert.match(src, /g_mac_pressed_buttons/);
    assert.match(btnFn, /g_mac_pressed_buttons\s*\|=/);
    assert.match(btnFn, /g_mac_pressed_buttons\s*&=\s*~/);
    assert.match(moveFn, /kCGEventLeftMouseDragged/);
    assert.match(moveFn, /kCGEventRightMouseDragged/);
    assert.match(moveFn, /kCGEventOtherMouseDragged/);
    assert.match(moveFn, /kCGMouseButtonLeft/);
    assert.match(moveFn, /kCGMouseButtonRight/);
    assert.match(moveFn, /kCGMouseButtonCenter/);
  });

  it("privacy curtain is a capture-excluded NSWindow on the main thread", () => {
    for (const sym of [
      "NSWindow",
      "NSScreenSaverWindowLevel",
      "setSharingType:NSWindowSharingNone",
      "NSWindowSharingNone",
      "dispatch_async(dispatch_get_main_queue()",
      "isMainThread",
    ]) {
      assert.ok(src.includes(sym), `missing ${sym}`);
    }
    // The borderless style mask: current AppKit spelling is
    // NSWindowStyleMaskBorderless; accept the legacy constant too.
    assert.ok(
      src.includes("NSWindowStyleMaskBorderless") || src.includes("NSBorderlessWindowMask"),
      "missing NSWindowStyleMaskBorderless/NSBorderlessWindowMask",
    );
  });

  it("host mute uses CoreAudio kAudioDevicePropertyMute with saved restore", () => {
    for (const sym of [
      "kAudioDevicePropertyMute",
      "kAudioObjectPropertyScopeOutput",
      "AudioObjectSetPropertyData",
      "g_mute_saved",
      "g_mute_saved_value",
    ]) {
      assert.ok(src.includes(sym), `missing ${sym}`);
    }
  });

  it("display modes enumerate/set/restore with a retained snapshot", () => {
    for (const sym of [
      "CGDisplayCopyAllDisplayModes",
      "CGDisplaySetDisplayMode",
      "CGDisplayCopyDisplayMode",
      "CGDisplayModeGetPixelWidth",
      "CGDisplayModeGetRefreshRate",
      "g_saved_modes",
    ]) {
      assert.ok(src.includes(sym), `missing ${sym}`);
    }
    assert.match(src, /fn_set_display_mode/);
    assert.match(src, /fn_restore_display_modes/);
  });

  it("implements ScreenCaptureKit 48 kHz stereo system audio capture with env cleanup hook", () => {
    for (const sym of [
      "<CoreMedia/CoreMedia.h>",
      "<ScreenCaptureKit/ScreenCaptureKit.h>",
      "SCStream",
      "SCStreamConfiguration",
      "SCContentFilter",
      "SCShareableContent",
      "SCStreamOutputTypeAudio",
      "capturesAudio = YES",
      "CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer",
      "CMAudioFormatDescriptionGetStreamBasicDescription",
      "YoyoSckAudioOutput",
      "mac_audio_ring_push",
      "mac_audio_ring_pop_frame",
      "mac_audio_env_cleanup",
      "napi_add_env_cleanup_hook",
      "fn_open_audio_capture",
      "fn_read_audio_frame",
      "fn_close_audio_capture",
      "screenRecordingPermission",
      "screenCaptureKitAvailable",
    ]) {
      assert.ok(src.includes(sym), `missing ${sym}`);
    }
  });

  it("uses ScreenCaptureKit SCScreenshotManager on macOS 14+ for display and window capture with CoreGraphics fallback only on older macOS", () => {
    for (const sym of [
      "SCScreenshotManager",
      "captureImageWithFilter:",
      "initWithDesktopIndependentWindow:",
      "sck_grab_display_image",
      "sck_grab_window_image",
      "NSClassFromString(@\"SCScreenshotManager\")",
      "@available(macOS 14.0, *)",
    ]) {
      assert.ok(src.includes(sym), `missing ${sym}`);
    }
    const grabFrameFn = src.slice(
      src.indexOf("fn_grab_frame_rgba("),
      src.indexOf("fn_close_capture("),
    );
    assert.match(grabFrameFn, /if\s*\(@available\(macOS 14\.0,\s*\*\)\)\s*\{[\s\S]*?sck_grab_display_image/);
    assert.match(grabFrameFn, /else[\s\S]*?dyn_cg_display_create_image/);

    const grabWinFn = src.slice(
      src.indexOf("fn_grab_window_rgba("),
      src.indexOf("current_mouse_location("),
    );
    assert.match(grabWinFn, /if\s*\(@available\(macOS 14\.0,\s*\*\)\)\s*\{[\s\S]*?sck_grab_window_image/);
    assert.match(grabWinFn, /else[\s\S]*?dyn_cg_window_list_create_image/);
  });

  it("hardens MRC async completion lifetimes, atomic closed state, and audio sample/bounds checks", () => {
    assert.match(src, /#include <stdatomic\.h>/);
    assert.match(src, /atomic_bool\s+closed;/);
    assert.match(src, /typedef struct YoyoSckAsyncResult/);
    assert.match(src, /atomic_int\s+ref_count;/);
    assert.match(src, /yoyo_sck_result_create/);
    assert.match(src, /yoyo_sck_result_release/);

    // mac_audio_cleanup and fn_open_audio_capture must not release raw semaphores after timed waits.
    const cleanupFn = src.slice(
      src.indexOf("mac_audio_cleanup("),
      src.indexOf("mac_audio_env_cleanup("),
    );
    assert.match(cleanupFn, /atomic_exchange\(&ctx->closed,\s*true\)/);
    assert.match(cleanupFn, /yoyo_sck_result_create/);
    assert.match(cleanupFn, /yoyo_sck_result_release/);
    assert.doesNotMatch(cleanupFn, /dispatch_release\(sem\)/);

    const openAudioFn = src.slice(
      src.indexOf("fn_open_audio_capture("),
      src.indexOf("fn_read_audio_frame("),
    );
    assert.match(openAudioFn, /yoyo_sck_result_create/);
    assert.match(openAudioFn, /yoyo_sck_result_release/);
    assert.doesNotMatch(openAudioFn, /dispatch_release\(contentSem\)/);
    assert.doesNotMatch(openAudioFn, /dispatch_release\(startSem\)/);

    // didOutputSampleBuffer validates sample rate and mDataByteSize bounds.
    const audioCb = src.slice(
      src.indexOf("didOutputSampleBuffer:"),
      src.indexOf("didStopWithError:"),
    );
    assert.match(audioCb, /asbd->mSampleRate/);
    assert.match(audioCb, /mDataByteSize/);
    assert.match(audioCb, /atomic_load\(&ctx->closed\)/);
  });

  it("exports the full required N-API surface", () => {
    for (const name of [
      "probeCapabilities",
      "openCapture",
      "grabFrameRgba",
      "closeCapture",
      "listWindows",
      "grabWindowRgba",
      "injectMouseMove",
      "injectMouseButton",
      "injectMouseWheel",
      "injectKey",
      "setPrivacyCurtain",
      "setHostMute",
      "openAudioCapture",
      "readAudioFrame",
      "closeAudioCapture",
      "setDisplayMode",
      "restoreDisplayModes",
      "version",
    ]) {
      assert.ok(src.includes(`"${name}"`), `missing export ${name}`);
    }
  });

  it("is balanced: braces and parens match (catches truncation)", () => {
    const count = (ch: string) => src.split(ch).length - 1;
    assert.equal(count("{"), count("}"));
    assert.equal(count("("), count(")"));
    assert.equal(count("["), count("]"));
    assert.ok(src.length > 15000, `source suspiciously short: ${src.length} bytes`);
  });
});

describe("v12 native macOS build-macos.mjs contract", () => {
  it("invokes clang -ObjC with the required frameworks on darwin", () => {
    assert.match(buildSrc, /"-ObjC"/);
    assert.match(buildSrc, /"clang"/);
    assert.match(buildSrc, /"-undefined",\s*"dynamic_lookup"/);
    for (const fw of ["CoreGraphics", "CoreFoundation", "ApplicationServices", "AppKit", "CoreAudio", "AudioToolbox"]) {
      assert.ok(buildSrc.includes(`"${fw}"`), `missing framework ${fw}`);
    }
    assert.match(buildSrc, /WEAK_FRAMEWORKS/);
    assert.ok(buildSrc.includes('"ScreenCaptureKit"'), "weak-links ScreenCaptureKit");
    assert.ok(buildSrc.includes('"CoreMedia"'), "weak-links CoreMedia");
    assert.match(buildSrc, /"-weak_framework"/);
    assert.match(buildSrc, /yoyo_macos\.node/);
    assert.match(buildSrc, /mac_capture_hid\.m/);
    assert.match(buildSrc, /node_api\.h/);
  });

  it("auto-discovers node_api.h and cleanly skips on non-macOS", () => {
    assert.match(buildSrc, /process\.platform !== "darwin"/);
    assert.match(buildSrc, /findNodeIncludeDir/);
    assert.match(buildSrc, /process\.execPath/);
    assert.match(buildSrc, /NODE_INCLUDE_DIR/);
    assert.match(buildSrc, /skipping/);
  });

  it("runs cleanly (exit 0) on this host and produces nothing on Linux", () => {
    const out = execFileSync("node", [BUILD_MJS], { encoding: "utf8" });
    if (!isDarwin) {
      assert.match(out, /macOS-only/);
      assert.match(out, /skipping build/);
    } else {
      assert.match(out, /built|clang/);
    }
  });
});

describe("v12 native macOS TS wrapper contracts", () => {
  it("exports the required classes and helpers", () => {
    assert.equal(typeof NativeMacOsCapture, "function");
    assert.equal(typeof NativeMacOsAudioCapture, "function");
    assert.equal(typeof NativeMacOsInput, "function");
    assert.equal(typeof NativeMacOsPrivacy, "function");
    assert.equal(typeof isMacOsAddonAvailable, "function");
    assert.equal(typeof isMacOsAudioCaptureAvailable, "function");
    assert.equal(typeof getMacOsScreenRecordingPermission, "function");
    assert.equal(typeof loadMacOsAddon, "function");
    assert.equal(typeof probeMacOsCapabilities, "function");
    assert.equal(typeof setMacOsHostMute, "function");
    assert.equal(typeof setMacOsDisplayMode, "function");
    assert.equal(typeof restoreMacOsDisplayModes, "function");
    assert.match(tsSrc, /export class NativeMacOsCapture/);
    assert.match(tsSrc, /export class NativeMacOsInput/);
    assert.match(tsSrc, /export class NativeMacOsPrivacy/);
    assert.match(buildMacOsAddon(), /yoyo_macos\.node$/);
    assert.match(macOsAddonPath(), /yoyo_macos\.node$/);
  });

  it("fails safe cross-platform: probe reports honestly, classes throw macOS-only", () => {
    const caps = probeMacOsCapabilities();
    assert.equal(caps.platform, process.platform);
    assert.ok(Array.isArray(caps.displays));
    assert.equal(typeof caps.screenCaptureGranted, "boolean");
    assert.equal(typeof caps.accessibilityTrusted, "boolean");
    if (!isDarwin) {
      assert.equal(caps.version, "unavailable");
      assert.equal(caps.screenRecordingPermission, "unavailable");
      assert.equal(getMacOsScreenRecordingPermission(), "unavailable");
      assert.equal(isMacOsAddonAvailable(), false);
      assert.equal(isMacOsAudioCaptureAvailable(), false);
      assert.deepEqual(caps.displays, []);
      assert.throws(() => loadMacOsAddon(), /macOS-only/);
      assert.throws(() => new NativeMacOsCapture(), /macOS-only/);
      assert.throws(() => new NativeMacOsAudioCapture(), /macOS-only/);
      assert.throws(() => new NativeMacOsInput(), /macOS-only/);
      assert.throws(() => new NativeMacOsPrivacy(), /macOS-only/);
      assert.throws(() => setMacOsHostMute(true), /macOS-only/);
      assert.throws(() => setMacOsDisplayMode(0, 1920, 1080), /macOS-only/);
      assert.throws(() => restoreMacOsDisplayModes(), /macOS-only/);
    }
  });

  it("wrapper surface matches the addon exports", () => {
    for (const name of [
      "probeCapabilities",
      "openCapture",
      "grabFrameRgba",
      "closeCapture",
      "listWindows",
      "grabWindowRgba",
      "injectMouseMove",
      "injectMouseButton",
      "injectMouseWheel",
      "injectKey",
      "setPrivacyCurtain",
      "setHostMute",
      "openAudioCapture",
      "readAudioFrame",
      "closeAudioCapture",
      "setDisplayMode",
      "restoreDisplayModes",
    ]) {
      assert.ok(tsSrc.includes(name), `macos.ts missing ${name}`);
      assert.ok(src.includes(`"${name}"`), `mac_capture_hid.m missing ${name}`);
    }
  });
});

describe("v12 native macOS export validation", () => {
  async function withFakeMacOsAddon(
    exportsFactory: () => Record<string, unknown>,
    caseName: string,
    fn: (mod: typeof import("../packages/native-core/macos.ts"), getLoadCount: () => number) => void,
  ) {
    const tmpDir = mkdtempSync(join(tmpdir(), "yoyo-macos-validate-"));
    const addonFile = join(tmpDir, "yoyo_macos.node");
    writeFileSync(addonFile, "");

    const origPlatformDesc = Object.getOwnPropertyDescriptor(process, "platform");
    const origNativeDir = process.env.YOYO_NATIVE_DIR;
    const modExt = (Module as unknown as { _extensions: Record<string, (m: { exports: unknown }, f: string) => void> })._extensions;
    const origNodeExt = modExt[".node"];
    let loadCount = 0;

    try {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      process.env.YOYO_NATIVE_DIR = tmpDir;
      modExt[".node"] = (m: { exports: unknown }, filename: string) => {
        if (filename === addonFile) {
          loadCount += 1;
          m.exports = exportsFactory();
          return;
        }
        return origNodeExt(m, filename);
      };

      const freshUrl = `${pathToFileURL(MACOS_TS).href}?case=${encodeURIComponent(caseName)}-${Date.now()}`;
      const mod = await import(freshUrl) as typeof import("../packages/native-core/macos.ts");
      fn(mod, () => loadCount);
    } finally {
      modExt[".node"] = origNodeExt;
      if (origPlatformDesc) Object.defineProperty(process, "platform", origPlatformDesc);
      if (origNativeDir === undefined) delete process.env.YOYO_NATIVE_DIR;
      else process.env.YOYO_NATIVE_DIR = origNativeDir;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it("rejects decoy addon missing required exports, caches load error, and reports unavailable", async () => {
    await withFakeMacOsAddon(
      () => ({ diffTiles: () => [], version: "decoy" }),
      "decoy",
      (mod, getLoadCount) => {
        assert.equal(mod.isMacOsAddonAvailable(), false);
        assert.equal(getLoadCount(), 1, "decoy addon should be attempted once");
        assert.throws(
          () => mod.loadMacOsAddon(),
          /lacks required exports.*probeCapabilities.*openCapture.*grabFrameRgba.*injectMouseMove.*setPrivacyCurtain.*setHostMute/,
        );
        assert.equal(getLoadCount(), 1, "load error should be cached without re-requiring");
        assert.equal(mod.isMacOsAddonAvailable(), false);
      },
    );
  });

  it("rejects addon missing any single required export", async () => {
    const required = [
      "probeCapabilities",
      "openCapture",
      "grabFrameRgba",
      "injectMouseMove",
      "setPrivacyCurtain",
      "setHostMute",
    ];
    for (const missing of required) {
      await withFakeMacOsAddon(
        () => {
          const obj: Record<string, unknown> = {};
          for (const key of required) {
            if (key !== missing) obj[key] = () => ({});
          }
          return obj;
        },
        `missing-${missing}`,
        (mod) => {
          assert.equal(mod.isMacOsAddonAvailable(), false, `should reject when ${missing} is missing`);
          assert.throws(() => mod.loadMacOsAddon(), /lacks required exports/);
        },
      );
    }
  });

  it("accepts and caches an addon with all required exports", async () => {
    const stub = {
      version: "yoyo_macos/1.0-test",
      probeCapabilities: () => ({ platform: "darwin", version: "1.0", osVersion: "15", displays: [], mainDisplayId: 0, screenCaptureGranted: true, accessibilityTrusted: true, audioDefaultOutputDeviceId: 0, audioDefaultOutputDeviceName: "" }),
      openCapture: () => ({ displayId: 1, width: 100, height: 100, backingScaleFactor: 2 }),
      grabFrameRgba: () => ({ width: 100, height: 100, data: Buffer.alloc(40000), bytesPerLine: 400, api: "test" }),
      injectMouseMove: () => true,
      setPrivacyCurtain: () => true,
      setHostMute: () => ({ ok: true, deviceId: 1, muted: true, previousMuted: false }),
    };
    await withFakeMacOsAddon(
      () => stub,
      "valid",
      (mod, getLoadCount) => {
        assert.equal(mod.isMacOsAddonAvailable(), true);
        assert.equal(mod.loadMacOsAddon(), stub);
        assert.equal(getLoadCount(), 1, "valid addon should be cached after first load");
      },
    );
  });
});

describe("v12 native macOS live probes (darwin only)", () => {
  it("compiles and runs the real addon when on macOS", () => {
    if (!isDarwin) return; // live path exercised on macos-14 CI runners
    execFileSync("node", [BUILD_MJS], { stdio: "pipe" });
    assert.ok(existsSync(macOsAddonPath()), "yoyo_macos.node should exist after build");
    assert.equal(isMacOsAddonAvailable(), true);
    const caps = probeMacOsCapabilities();
    assert.ok(caps.displays.length >= 1, "at least one real display");
    for (const d of caps.displays) {
      assert.ok(d.displayId > 0);
      assert.ok(d.pixelWidth > 0 && d.pixelHeight > 0);
      assert.ok(d.backingScaleFactor >= 1);
    }
    const cap = new NativeMacOsCapture(caps.mainDisplayId);
    try {
      const frame = cap.grabFrameRgba();
      assert.equal(frame.data.length, frame.width * frame.height * 4);
      assert.equal(frame.bytesPerLine, frame.width * 4);
      const windows = cap.listWindows();
      assert.ok(Array.isArray(windows));
    } finally {
      cap.close();
    }
    assert.throws(() => cap.grabFrameRgba(), /closed/);
  });
});
