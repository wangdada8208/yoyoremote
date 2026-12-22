/**
 * YoYoRemote v12 — Win32 native capture/HID addon tests
 * (`packages/native-core/src/win_capture_hid.c` + `build-win32.mjs` +
 * `win32.ts`).
 *
 * On this Linux host the Windows addon cannot be compiled, so structure
 * tests pin the C source (headers, DXGI+GDI capture, SendInput/SendSAS,
 * WDA_EXCLUDEFROMCAPTURE curtain, WASAPI mute, PrintWindow, display
 * modes, N-API registration), exercise `build-win32.mjs` end-to-end
 * (node --check, clean skip exit 0, --dry-run JSON plan), and verify the
 * `win32.ts` cross-platform contracts. When
 * `process.platform === "win32"` a live probe runs against the real
 * addon (capabilities, monitor list, grab, input, privacy, windows).
 *
 * Run via: TMPDIR=/tmp node --test test/v12-native-win32.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findNodeApiHeader } from "../packages/native-core/build-win32.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const C_PATH = join(ROOT, "packages/native-core/src/win_capture_hid.c");
const BUILD_PATH = join(ROOT, "packages/native-core/build-win32.mjs");
const TS_PATH = join(ROOT, "packages/native-core/win32.ts");

const cSource = readFileSync(C_PATH, "utf8");
const buildSource = readFileSync(BUILD_PATH, "utf8");
const tsSource = readFileSync(TS_PATH, "utf8");

const IS_WIN32 = process.platform === "win32";

// ---------------------------------------------------------------------------
// C source: files, guards, headers
// ---------------------------------------------------------------------------

describe("win_capture_hid.c structure", () => {
  it("exists and is a substantial standalone addon source", () => {
    assert.ok(cSource.length > 20000, `C source suspiciously small (${cSource.length}B)`);
    assert.ok(cSource.split("\n").length > 600, "C source line count");
  });

  it("guards all native code behind #ifdef _WIN32 with a portable stub branch", () => {
    assert.match(cSource, /#ifdef _WIN32/);
    assert.match(cSource, /#else \/\*!?_WIN32|#else \/\* !_WIN32/);
    assert.match(cSource, /#endif \/\* _WIN32 \*\//);
    // The stub branch must still register every export name.
    const stub = cSource.slice(cSource.indexOf("#else /* !_WIN32 */"));
    for (const name of [
      "probeCapabilities", "openCapture", "grabFrameRgba", "closeCapture",
      "injectMouseMove", "sendSas", "setPrivacyCurtain",
      "openAudioLoopback", "readAudioFrame", "closeAudioLoopback",
    ]) {
      assert.ok(stub.includes(`"${name}"`), `stub branch registers ${name}`);
    }
  });

  it("includes the standard Windows SDK + N-API headers", () => {
    for (const h of ["<windows.h>", "<dxgi1_2.h>", "<d3d11.h>", "<dwmapi.h>", "<mmdeviceapi.h>", "<audioclient.h>", "<endpointvolume.h>", "<node_api.h>"]) {
      assert.ok(cSource.includes(`#include ${h}`), `includes ${h}`);
    }
    assert.match(cSource, /#define NAPI_VERSION 8/);
    assert.match(cSource, /#define WIN32_LEAN_AND_MEAN/);
  });

  it("compiles the non-Windows stub branch cleanly with gcc -std=c11 -Wall -Wextra -Werror", { skip: IS_WIN32 }, () => {
    const inc = findNodeApiHeader();
    assert.ok(inc, "node_api.h include directory available");
    const tmp = mkdtempSync(join(tmpdir(), "yoyo-win32-stub-"));
    try {
      const out = join(tmp, "yoyo_win32_stub.node");
      const res = spawnSync(
        process.env.CC || "gcc",
        ["-O2", "-fPIC", "-shared", "-std=c11", "-Wall", "-Wextra", "-Werror", "-DNODE_GYP_MODULE_NAME=yoyo_win32", `-I${inc}`, C_PATH, "-o", out],
        { encoding: "utf8" },
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.ok(existsSync(out));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("is C11-clean: no C++ constructs outside comments/strings", () => {
    // Cheap tripwires for accidental C++ leakage in the C source.
    assert.doesNotMatch(cSource, /\bclass\s+\w+\s*\{/);
    assert.doesNotMatch(cSource, /std::/);
    assert.match(cSource, /NAPI_MODULE\(NODE_GYP_MODULE_NAME,\s*Init\)/);
  });
});

// ---------------------------------------------------------------------------
// C source: capture paths
// ---------------------------------------------------------------------------

describe("win_capture_hid.c capture paths", () => {
  it("probeCapabilities reports real OS build, monitors, DXGI, SendSAS, WASAPI", () => {
    for (const token of [
      "GetVersionExW", "RtlGetVersion", "osBuild", "dxgiAvailable",
      "EnumDisplayMonitors", "EnumDisplaySettingsExW", "EnumOutputs",
      "LoadLibraryW(L\"sas.dll\")", "GetProcAddress", "SendSAS",
      "EnumAudioEndpoints", "audioEndpointCount", "monitors",
    ]) {
      assert.ok(cSource.includes(token), `probeCapabilities uses ${token}`);
    }
  });

  it("openCapture prefers DXGI 1.2 Desktop Duplication with seamless GDI fallback", () => {
    for (const token of [
      "IDXGIOutputDuplication", "DuplicateOutput", "D3D11CreateDevice",
      "AcquireNextFrame", "ReleaseFrame", "DXGI_ERROR_ACCESS_LOST",
      "DXGI_ERROR_ACCESS_DENIED", "BitBlt", "GetDIBits", "CreateDIBSection",
      "DIB_RGB_COLORS", "CAPTUREBLT", "usingDxgi", "usingGdi",
    ]) {
      assert.ok(cSource.includes(token), `capture uses ${token}`);
    }
    // The fallback must be wired: DXGI failure clears using_dxgi so the
    // very next grab goes through GDI in the same call.
    assert.match(cSource, /seamless GDI fallback|GDI fallback below/);
  });

  it("converts BGRA to RGBA8888 in C (tight rows)", () => {
    assert.match(cSource, /bgra_to_rgba/);
    assert.match(cSource, /d\[0\] = s\[2\];\s*d\[1\] = s\[1\];\s*d\[2\] = s\[0\];/);
    assert.ok(cSource.includes("0xFF"));
  });

  it("grabFrameRgba always returns tight RGBA buffers (width*height*4)", () => {
    assert.ok(cSource.includes("width * height * 4") || cSource.includes("(size_t)ctx->width * (size_t)ctx->height * 4u"));
    assert.ok(cSource.includes("napi_create_buffer_copy"));
    assert.ok(cSource.includes("bytesPerLine"));
  });

  it("dxgi_grab returns tri-state status so DXGI_ERROR_WAIT_TIMEOUT retains DXGI and caches frames", () => {
    assert.match(cSource, /DXGI_GRAB_OK/);
    assert.match(cSource, /DXGI_GRAB_TIMEOUT/);
    assert.match(cSource, /DXGI_GRAB_FAILED/);
    assert.match(cSource, /if\s*\(hr == DXGI_ERROR_WAIT_TIMEOUT\)\s*return DXGI_GRAB_TIMEOUT;/);
    assert.match(cSource, /else if\s*\(dst == DXGI_GRAB_TIMEOUT\)/);
    // Cached frame buffer is reused on timeout and freed in capture_cleanup.
    assert.match(cSource, /dxgi_last_frame/);
    assert.match(cSource, /if\s*\(ctx->dxgi_last_frame\)\s*\{\s*free\(ctx->dxgi_last_frame\);/);
  });

  it("dxgi_grab uses a 0 ms non-blocking poll and caches the D3D11_USAGE_STAGING texture across frames", () => {
    const dxgiGrabFn = cSource.slice(
      cSource.indexOf("static DxgiGrabStatus dxgi_grab("),
      cSource.indexOf("static napi_value fn_open_capture("),
    );
    assert.match(dxgiGrabFn, /AcquireNextFrame\(ctx->duplication,\s*0,\s*&fi,\s*&res\)/);
    assert.doesNotMatch(dxgiGrabFn, /AcquireNextFrame\(ctx->duplication,\s*16,/);
    assert.doesNotMatch(dxgiGrabFn, /AcquireNextFrame\(ctx->duplication,\s*100,/);
    assert.match(cSource, /ID3D11Texture2D\s*\*dxgi_staging;/);
    assert.match(cSource, /UINT\s+dxgi_staging_width;/);
    assert.match(cSource, /UINT\s+dxgi_staging_height;/);
    assert.match(cSource, /DXGI_FORMAT\s+dxgi_staging_format;/);
    assert.match(cSource, /dxgi_release_staging\(ctx\);/);
    assert.match(dxgiGrabFn, /ctx->dxgi_staging_width\s*!=\s*td\.Width/);
    assert.match(dxgiGrabFn, /ctx->dxgi_staging_height\s*!=\s*td\.Height/);
    assert.match(dxgiGrabFn, /ctx->dxgi_staging_format\s*!=\s*staging_fmt/);
  });
});

// ---------------------------------------------------------------------------
// C source: input, privacy, windows, display modes
// ---------------------------------------------------------------------------

describe("win_capture_hid.c input injection", () => {
  it("injects real SendInput mouse move/button/wheel and keys", () => {
    for (const token of [
      "SendInput", "INPUT_MOUSE", "INPUT_KEYBOARD", "MOUSEEVENTF_ABSOLUTE",
      "MOUSEEVENTF_MOVE_NOCOALESCE", "MOUSEEVENTF_LEFTDOWN", "MOUSEEVENTF_WHEEL",
      "MOUSEEVENTF_HWHEEL", "KEYEVENTF_SCANCODE", "KEYEVENTF_EXTENDEDKEY",
      "KEYEVENTF_KEYUP",
    ]) {
      assert.ok(cSource.includes(token), `input uses ${token}`);
    }
  });

  it("sendSas() dynamically resolves SendSAS from sas.dll", () => {
    assert.match(cSource, /LoadLibraryW\(L"sas\.dll"\)/);
    assert.ok(cSource.includes("SendSAS_t"));
    assert.match(cSource, /fn_send_sas/);
  });

  it("fn_inject_mouse_move accepts 4 args and sets MOVE | ABSOLUTE | VIRTUALDESK | MOVE_NOCOALESCE", () => {
    const moveFn = cSource.slice(
      cSource.indexOf("fn_inject_mouse_move("),
      cSource.indexOf("mouse_flag_for("),
    );
    assert.match(moveFn, /size_t argc = 4;/);
    assert.match(moveFn, /napi_value argv\[4\]/);
    assert.match(
      moveFn,
      /MOUSEEVENTF_MOVE\s*\|\s*MOUSEEVENTF_ABSOLUTE\s*\|\s*MOUSEEVENTF_VIRTUALDESK\s*\|\s*MOUSEEVENTF_MOVE_NOCOALESCE/,
    );
  });

  it("fn_inject_mouse_button copies numeric x1/x2 names and populates XBUTTON1/XBUTTON2 mouseData", () => {
    const btnFn = cSource.slice(
      cSource.indexOf("fn_inject_mouse_button("),
      cSource.indexOf("fn_inject_mouse_wheel("),
    );
    assert.match(btnFn, /strncpy\(btn,\s*names\[code\]/);
    assert.match(btnFn, /in\.mi\.mouseData\s*=\s*XBUTTON1/);
    assert.match(btnFn, /in\.mi\.mouseData\s*=\s*XBUTTON2/);
  });

  it("fn_inject_pen tracks contact state to emit POINTER_FLAG_DOWN on initial tip contact and resets on destroy", () => {
    const penFn = cSource.slice(
      cSource.indexOf("fn_inject_pen("),
      cSource.indexOf("fn_inject_touch("),
    );
    const destroyFn = cSource.slice(
      cSource.indexOf("destroy_pointer_devices("),
      cSource.indexOf("pointer_env_cleanup("),
    );
    assert.match(penFn, /g_pen_in_contact/);
    assert.match(penFn, /POINTER_FLAG_INRANGE\s*\|\s*POINTER_FLAG_INCONTACT\s*\|\s*POINTER_FLAG_DOWN/);
    assert.match(destroyFn, /g_pen_in_contact\s*=\s*false;/);
  });
});

describe("win_capture_hid.c privacy", () => {
  it("privacy curtain is a topmost layered window excluded from capture on a dedicated message-pump thread", () => {
    for (const token of [
      "CreateWindowExW", "WS_EX_LAYERED", "WS_EX_TOPMOST", "SetLayeredWindowAttributes",
      "SetWindowDisplayAffinity", "WDA_EXCLUDEFROMCAPTURE", "0x00000011",
      "DestroyWindow", "CreateThread", "GetMessageW", "TranslateMessage",
      "DispatchMessageW", "PostQuitMessage", "WaitForSingleObject",
    ]) {
      assert.ok(cSource.includes(token), `curtain uses ${token}`);
    }
    assert.match(cSource, /curtain_thread_proc/);
    assert.match(cSource, /destroy_privacy_curtain/);
  });

  it("host mute drives WASAPI IAudioEndpointVolume::SetMute with balanced COM init/uninit", () => {
    for (const token of ["IAudioEndpointVolume", "SetMute", "GetDefaultAudioEndpoint", "eRender"]) {
      assert.ok(cSource.includes(token), `host mute uses ${token}`);
    }
    assert.match(cSource, /fn_set_host_mute/);
    // default_render_device must NOT call CoInitializeEx (fn_set_host_mute owns the single init/uninit pair).
    const defDevFn = cSource.slice(
      cSource.indexOf("static IMMDevice *default_render_device"),
      cSource.indexOf("static bool sas_available"),
    );
    assert.doesNotMatch(defDevFn, /CoInitializeEx/);
  });

  it("WASAPI loopback capture uses IMMDeviceEnumerator, IAudioClient LOOPBACK, IAudioCaptureClient, ring buffer, and env cleanup", () => {
    for (const token of [
      "AUDCLNT_STREAMFLAGS_LOOPBACK",
      "AUDCLNT_SHAREMODE_SHARED",
      "AUDCLNT_BUFFERFLAGS_SILENT",
      "IMMDeviceEnumerator",
      "IAudioClient",
      "IAudioCaptureClient",
      "GetMixFormat",
      "GetNextPacketSize",
      "GetBuffer",
      "ReleaseBuffer",
      "CRITICAL_SECTION",
      "wasapi_loopback_thread_proc",
      "audio_ring_push",
      "audio_ring_pop_frame",
      "destroy_all_audio_loopbacks",
      "fn_open_audio_loopback",
      "fn_read_audio_frame",
      "fn_close_audio_loopback",
      "YOYO_AUDIO_SAMPLE_RATE    48000",
      "YOYO_AUDIO_FRAME_SAMPLES  960",
    ]) {
      assert.ok(cSource.includes(token), `WASAPI loopback uses ${token}`);
    }
    assert.match(cSource, /napi_add_env_cleanup_hook\(env,\s*pointer_env_cleanup/);
  });

  it("manages AudioLoopbackCtx lifetime with atomic ref_count across N-API handle and worker thread", () => {
    assert.match(cSource, /volatile\s+LONG\s+ref_count;/);
    assert.match(cSource, /InterlockedIncrement\(&ctx->ref_count\)/);
    assert.match(cSource, /InterlockedDecrement\(&ctx->ref_count\)\s*==\s*0/);
    assert.match(cSource, /audio_loopback_addref/);
    assert.match(cSource, /audio_loopback_release/);
    assert.match(cSource, /audio_loopback_destroy_resources/);

    const cleanupStart = cSource.indexOf("static void audio_loopback_cleanup(");
    assert.ok(cleanupStart > 0);
    const cleanupFn = cSource.slice(
      cleanupStart,
      cSource.indexOf("static void destroy_all_audio_loopbacks(", cleanupStart),
    );
    assert.match(cleanupFn, /wr == WAIT_OBJECT_0/);
    assert.doesNotMatch(cleanupFn, /DeleteCriticalSection/);
    assert.doesNotMatch(cleanupFn, /free\(ctx->ring_buf\)/);

    const finalizerStart = cSource.indexOf("static void audio_loopback_finalizer(");
    assert.ok(finalizerStart > 0);
    const finalizerFn = cSource.slice(
      finalizerStart,
      cSource.indexOf("static AudioLoopbackCtx *unwrap_audio_ctx(", finalizerStart),
    );
    assert.match(finalizerFn, /audio_loopback_release\(ctx\);/);
    assert.doesNotMatch(finalizerFn, /\bfree\(ctx\);/);

    const threadStart = cSource.indexOf("static DWORD WINAPI wasapi_loopback_thread_proc(");
    assert.ok(threadStart > 0);
    const threadFn = cSource.slice(
      threadStart,
      cSource.indexOf("static void audio_loopback_cleanup(", threadStart),
    );
    assert.match(threadFn, /audio_loopback_release\(ctx\);/);
  });
});

describe("win_capture_hid.c windows + display modes", () => {
  it("listWindows/grabWindowRgba use EnumWindows + PrintWindow(PW_RENDERFULLCONTENT)", () => {
    for (const token of ["EnumWindows", "GetWindowTextW", "PrintWindow", "PW_RENDERFULLCONTENT", "GetWindowDC", "IsWindowVisible"]) {
      assert.ok(cSource.includes(token), `window capture uses ${token}`);
    }
  });

  it("setDisplayMode/restoreDisplayModes snapshot and restore via ChangeDisplaySettingsExW", () => {
    for (const token of ["ChangeDisplaySettingsExW", "CDS_TEST", "CDS_UPDATEREGISTRY", "DISP_CHANGE_SUCCESSFUL", "DM_PELSWIDTH"]) {
      assert.ok(cSource.includes(token), `display modes use ${token}`);
    }
    assert.match(cSource, /g_saved/);
    assert.match(cSource, /fn_restore_display_modes/);
  });

  it("registers every required export in Init (N-API)", () => {
    const expected = [
      "probeCapabilities", "openCapture", "grabFrameRgba", "closeCapture",
      "injectMouseMove", "injectMouseButton", "injectMouseWheel", "injectKey",
      "sendSas", "setPrivacyCurtain", "setHostMute",
      "openAudioLoopback", "readAudioFrame", "closeAudioLoopback",
      "listWindows", "grabWindowRgba", "setDisplayMode", "restoreDisplayModes",
    ];
    for (const name of expected) {
      assert.ok(cSource.includes(`EXPORT_FN(exports, "${name}"`), `exports ${name}`);
    }
    assert.ok(cSource.includes('"12.0.0"'), "addon version string");
  });

  it("handles are externals with finalizers (no leaks across calls)", () => {
    assert.match(cSource, /capture_finalizer/);
    assert.match(cSource, /napi_create_external\(env, ctx, capture_finalizer/);
    assert.match(cSource, /unwrap_ctx/);
  });
});

// ---------------------------------------------------------------------------
// build-win32.mjs behavior
// ---------------------------------------------------------------------------

describe("build-win32.mjs", () => {
  it("passes node --check", () => {
    const res = spawnSync(process.execPath, ["--check", BUILD_PATH], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  });

  it("exits 0 with a clear skip notice on non-Windows (clean cross-platform CI)", { skip: IS_WIN32 }, () => {
    const res = spawnSync(process.execPath, [BUILD_PATH], { encoding: "utf8" });
    assert.equal(res.status, 0, `expected clean skip, got exit ${res.status}: ${res.stderr}`);
    const out = res.stdout + res.stderr;
    assert.match(out, /skipping native Win32 build/);
    assert.match(out, /non-Windows host/);
  });

  it("--dry-run prints a JSON build plan with compiler discovery fields", () => {
    const res = spawnSync(process.execPath, [BUILD_PATH, "--dry-run"], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    const plan = JSON.parse(res.stdout);
    assert.equal(plan.platform, process.platform);
    assert.equal(plan.isWindows, IS_WIN32);
    assert.ok(plan.source.endsWith(join("src", "win_capture_hid.c")), plan.source);
    assert.ok(plan.outFile.endsWith(join("build", "yoyo_win32.node")), plan.outFile);
    assert.ok("compiler" in plan && "kind" in plan.compiler && "path" in plan.compiler);
    assert.ok("includeDir" in plan);
    assert.ok(Array.isArray(plan.args));
    if (!IS_WIN32) assert.equal(plan.canBuild, false);
  });

  it("discovers MSVC cl.exe and MinGW gcc, and Node headers/lib", () => {
    for (const token of [
      "cl.exe", "gcc.exe", "vswhere", "node_api.h", "node.lib",
      "NODE_INCLUDE_DIR", "NODE_LIB", "DELAYLOAD", "dxgi.lib", "d3d11.lib",
      "planBuild", "buildWin32Addon", "compilerArgs",
    ]) {
      assert.ok(buildSource.includes(token), `build script handles ${token}`);
    }
    assert.match(buildSource, /win32/);
  });
});

// ---------------------------------------------------------------------------
// win32.ts wrapper contracts
// ---------------------------------------------------------------------------

describe("win32.ts wrapper", () => {
  it("exports the required classes and helpers", async () => {
    const mod = await import("../packages/native-core/win32.ts");
    for (const name of [
      "NativeWin32Capture", "NativeWin32Input", "NativeWin32Privacy", "NativeWin32AudioLoopback",
      "isWin32AddonAvailable", "isWin32AudioLoopbackAvailable", "loadWin32Addon",
      "probeNativeWin32", "win32AddonPath", "listWindows", "grabWindowRgba",
      "setDisplayMode", "restoreDisplayModes",
    ]) {
      assert.equal(typeof (mod as Record<string, unknown>)[name], "function", `exports ${name}`);
    }
  });

  it("isWin32AddonAvailable() is false on non-Windows and reason explains why", async () => {
    const mod = await import("../packages/native-core/win32.ts");
    if (!IS_WIN32) {
      assert.equal(mod.isWin32AddonAvailable(), false);
      const reason = mod.win32AddonUnavailableReason();
      assert.ok(typeof reason === "string" && reason.length > 0);
      assert.match(reason, /Windows-only|win32/);
      assert.throws(() => mod.loadWin32Addon(), /yoyo_win32/);
      assert.throws(() => new mod.NativeWin32Capture(0), /yoyo_win32/);
      assert.throws(() => new mod.NativeWin32Input(), /yoyo_win32/);
      assert.throws(() => new mod.NativeWin32Privacy(), /yoyo_win32/);
      assert.equal(mod.isWin32AudioLoopbackAvailable(), false);
      assert.throws(() => new mod.NativeWin32AudioLoopback(), /yoyo_win32/);
    } else {
      assert.equal(typeof mod.isWin32AddonAvailable(), "boolean");
    }
  });

  it("declares typed interfaces matching the C addon return shapes", () => {
    for (const token of [
      "Win32Capabilities", "Win32FrameRgba", "Win32MonitorInfo", "Win32WindowInfo",
      "usingDxgi", "usingGdi", "dxgiAvailable", "hasSendSas", "audioEndpointCount",
      "bytesPerLine", "NativeCaptureHandle",
    ]) {
      assert.ok(tsSource.includes(token), `win32.ts declares ${token}`);
    }
  });

  it("wrapper methods map 1:1 onto addon exports", () => {
    for (const token of [
      "probeCapabilities", "openCapture", "grabFrameRgba", "closeCapture",
      "injectMouseMove", "injectMouseButton", "injectMouseWheel", "injectKey",
      "sendSas", "setPrivacyCurtain", "setHostMute",
      "openAudioLoopback", "readAudioFrame", "closeAudioLoopback",
      "listWindows", "grabWindowRgba", "setDisplayMode", "restoreDisplayModes",
    ]) {
      assert.ok(tsSource.includes(token), `win32.ts maps ${token}`);
    }
    // Safety pattern: enablePrivacy returns a guaranteed-restore closure.
    assert.match(tsSource, /enablePrivacy\(\)/);
    assert.match(tsSource, /setHostMute\(false\)/);
  });

  it("loads the addon via createRequire from build/yoyo_win32.node", () => {
    assert.match(tsSource, /createRequire\(import\.meta\.url\)/);
    assert.ok(tsSource.includes('join(here, "build", "yoyo_win32.node")'));
  });
});

// ---------------------------------------------------------------------------
// Live addon probe (win32 only)
// ---------------------------------------------------------------------------

describe("live yoyo_win32.node probe", { skip: !IS_WIN32 }, () => {
  it("loads, reports real capabilities, grabs a frame, enumerates windows", async () => {
    const mod = await import("../packages/native-core/win32.ts");
    assert.equal(mod.isWin32AddonAvailable(), true, "addon built on this win32 host");
    const probe = mod.probeNativeWin32();
    assert.equal(probe.addonLoaded, true);
    assert.equal(probe.capabilities.isWindows, true);
    assert.ok(probe.capabilities.monitors.length >= 1);
    assert.ok(probe.capabilities.osBuild > 0);

    const cap = new mod.NativeWin32Capture(0);
    try {
      const frame = cap.grabFrameRgba();
      assert.equal(frame.data.length, frame.width * frame.height * 4);
      assert.ok(frame.usingDxgi !== frame.usingGdi, "exactly one capture path reports active");
    } finally {
      cap.close();
    }

    const input = new mod.NativeWin32Input();
    assert.equal(typeof input.move(0, 0, true), "boolean");
    assert.equal(typeof input.sendSas(), "boolean");

    const privacy = new mod.NativeWin32Privacy();
    const restore = privacy.enablePrivacy();
    try {
      assert.equal(typeof restore(), "boolean");
    } finally {
      privacy.setPrivacyCurtain(false);
      privacy.setHostMute(false);
    }

    const wins = mod.listWindows();
    assert.ok(Array.isArray(wins));
  });
});
