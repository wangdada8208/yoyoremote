/**
 * YoYoRemote v14 — Buildable Capacitor Android Gradle project, native
 * MediaCodec/HID plugins, CI workflows, iOS scaffold stub, and web
 * controller Capacitor bridge + desktop fallback tests.
 *
 * Run via: TMPDIR=/tmp node --test test/v14-android-native-streaming.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MOBILE = join(ROOT, "apps", "mobile-android");
const ANDROID = join(MOBILE, "android");
const JAVA_DIR = join(
  ANDROID,
  "app",
  "src",
  "main",
  "java",
  "com",
  "yoyoremote",
  "controller"
);

function loadUmd(filePath: string): any {
  const src = readFileSync(filePath, "utf8");
  const mod = { exports: {} as any };
  const fn = vm.runInThisContext(`(function(exports, module) {\n${src}\n})`, {
    filename: filePath,
  });
  fn(mod.exports, mod);
  return mod.exports;
}

const webcodecs = loadUmd(join(ROOT, "apps", "controller", "v9-webcodecs.js"));
const mobileGamepad = loadUmd(join(ROOT, "apps", "controller", "v10-mobile-gamepad.js"));

describe("v14 Capacitor Android Gradle project structure", () => {
  it("commits complete Gradle wrapper and project files targeting Android SDK 35", () => {
    const requiredFiles = [
      "gradlew",
      "gradlew.bat",
      "gradle/wrapper/gradle-wrapper.properties",
      "gradle/wrapper/gradle-wrapper.jar",
      "settings.gradle",
      "capacitor.settings.gradle",
      "build.gradle",
      "variables.gradle",
      "gradle.properties",
      "app/build.gradle",
      "app/capacitor.build.gradle",
      "app/proguard-rules.pro",
      "app/src/main/AndroidManifest.xml",
      "app/src/main/res/values/strings.xml",
      "app/src/main/res/values/styles.xml",
      "app/src/main/res/xml/file_paths.xml",
      "app/src/main/res/layout/activity_main.xml",
    ];
    for (const rel of requiredFiles) {
      assert.ok(existsSync(join(ANDROID, rel)), `missing ${rel}`);
    }
    // gradlew must be executable
    accessSync(join(ANDROID, "gradlew"), fsConstants.X_OK);

    const vars = readFileSync(join(ANDROID, "variables.gradle"), "utf8");
    assert.match(vars, /compileSdkVersion\s*=\s*35/);
    assert.match(vars, /targetSdkVersion\s*=\s*35/);

    const wrapperProps = readFileSync(
      join(ANDROID, "gradle/wrapper/gradle-wrapper.properties"),
      "utf8"
    );
    assert.match(wrapperProps, /distributionUrl=https\\:\/\/services\.gradle\.org\/distributions\/gradle-8\./);

    const appGradle = readFileSync(join(ANDROID, "app/build.gradle"), "utf8");
    assert.ok(appGradle.includes('applicationId "com.yoyoremote.controller"'));
    assert.ok(appGradle.includes("JavaVersion.VERSION_17"));
  });

  it("AndroidManifest.xml baseline enforces 5 permissions, debuggable=false, cleartext=false", () => {
    const manifest = readFileSync(
      join(ANDROID, "app/src/main/AndroidManifest.xml"),
      "utf8"
    );
    const expected = [
      "INTERNET",
      "ACCESS_NETWORK_STATE",
      "RECORD_AUDIO",
      "VIBRATE",
      "WAKE_LOCK",
    ];
    for (const perm of expected) {
      assert.ok(manifest.includes(`android.permission.${perm}`), `missing ${perm}`);
    }
    const permMatches = manifest.match(/<uses-permission\b[^>]*>/g) ?? [];
    assert.equal(permMatches.length, 5, `expected exactly 5 permissions, got ${permMatches.length}`);
    assert.ok(manifest.includes('android:debuggable="false"'));
    assert.ok(manifest.includes('android:usesCleartextTraffic="false"'));
  });

  it("patch-manifest.py is idempotent and preserves native plugin registration in MainActivity.java", () => {
    const tmp = mkdtempSync(join(tmpdir(), "yoyo-android-patch-"));
    try {
      const dst = join(tmp, "android");
      cpSync(ANDROID, dst, { recursive: true });
      const patchScript = join(MOBILE, "scripts", "patch-manifest.py");

      const r1 = spawnSync("python3", [patchScript, dst, "--cleartext", "false"], {
        encoding: "utf8",
      });
      assert.equal(r1.status, 0, r1.stderr);
      const manifest1 = readFileSync(join(dst, "app/src/main/AndroidManifest.xml"), "utf8");
      const mainAct1 = readFileSync(
        join(dst, "app/src/main/java/com/yoyoremote/controller/MainActivity.java"),
        "utf8"
      );

      // Run a second time: must be strictly idempotent.
      const r2 = spawnSync("python3", [patchScript, dst, "--cleartext", "false"], {
        encoding: "utf8",
      });
      assert.equal(r2.status, 0, r2.stderr);
      const manifest2 = readFileSync(join(dst, "app/src/main/AndroidManifest.xml"), "utf8");
      const mainAct2 = readFileSync(
        join(dst, "app/src/main/java/com/yoyoremote/controller/MainActivity.java"),
        "utf8"
      );
      assert.equal(manifest2, manifest1);
      assert.equal(mainAct2, mainAct1);
      assert.ok(mainAct2.includes("registerPlugin(YoYoNativeMediaPlugin.class)"));
      assert.ok(mainAct2.includes("registerPlugin(YoYoNativeHidPlugin.class)"));
      assert.ok(manifest2.includes('android:usesCleartextTraffic="false"'));
      assert.ok(manifest2.includes('android:debuggable="false"'));

      // Debug mode flips cleartext to true without touching debuggable baseline.
      const r3 = spawnSync("python3", [patchScript, dst, "--cleartext", "true"], {
        encoding: "utf8",
      });
      assert.equal(r3.status, 0, r3.stderr);
      const manifestDebug = readFileSync(join(dst, "app/src/main/AndroidManifest.xml"), "utf8");
      assert.ok(manifestDebug.includes('android:usesCleartextTraffic="true"'));
      assert.ok(manifestDebug.includes('android:debuggable="false"'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("build-apk.sh --release fails fast with exit 1 when signing env is absent", () => {
    const res = spawnSync("bash", [join(MOBILE, "build-apk.sh"), "--release"], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        ANDROID_KEYSTORE: "",
        ANDROID_KEY_ALIAS: "",
        ANDROID_KEYSTORE_PASSWORD: "",
        ANDROID_KEY_PASSWORD: "",
      },
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /requires env-driven signing/);
  });
});

describe("v14 Native Capacitor Media & HID Java plugins", () => {
  it("MainActivity registers YoYoNativeMediaPlugin and YoYoNativeHidPlugin and preserves guards", () => {
    const src = readFileSync(join(JAVA_DIR, "MainActivity.java"), "utf8");
    assert.ok(src.includes("registerPlugin(YoYoNativeMediaPlugin.class)"));
    assert.ok(src.includes("registerPlugin(YoYoNativeHidPlugin.class)"));
    assert.ok(src.includes("dispatchGenericMotionEvent"));
    assert.ok(src.includes("dispatchKeyEvent"));
    assert.ok(src.includes("SYSTEM_UI_FLAG_IMMERSIVE_STICKY"));
    assert.ok(src.includes("FLAG_DEBUGGABLE"));
    assert.ok(src.includes("setWebContentsDebuggingEnabled(true)"));
  });

  it("YoYoNativeMediaPlugin implements MediaCodec + SurfaceView for H.264/H.265/AV1", () => {
    const src = readFileSync(join(JAVA_DIR, "YoYoNativeMediaPlugin.java"), "utf8");
    assert.ok(src.includes('@CapacitorPlugin(name = "YoYoNativeMedia")'));
    assert.ok(src.includes("MediaCodec"));
    assert.ok(src.includes("SurfaceView"));
    assert.ok(src.includes("MIMETYPE_VIDEO_AVC"));
    assert.ok(src.includes("MIMETYPE_VIDEO_HEVC"));
    assert.ok(src.includes("MIMETYPE_VIDEO_AV1"));
    assert.ok(src.includes("Color.TRANSPARENT"));
    for (const method of ["isSupported", "configure", "decodeFrame", "reset", "destroy", "getStats"]) {
      assert.ok(src.includes(`void ${method}(PluginCall`), `missing @PluginMethod ${method}`);
    }
  });

  it("YoYoNativeHidPlugin implements MotionEvent, KeyEvent, SensorManager gyro, and VibratorManager rumble", () => {
    const src = readFileSync(join(JAVA_DIR, "YoYoNativeHidPlugin.java"), "utf8");
    assert.ok(src.includes('@CapacitorPlugin(name = "YoYoNativeHid")'));
    assert.ok(src.includes("MotionEvent"));
    assert.ok(src.includes("KeyEvent"));
    assert.ok(src.includes("SensorManager"));
    assert.ok(src.includes("Sensor.TYPE_GYROSCOPE"));
    assert.ok(src.includes("VibratorManager"));
    for (const method of ["isSupported", "startCapture", "stopCapture", "startGyro", "stopGyro", "rumble"]) {
      assert.ok(src.includes(`void ${method}(PluginCall`), `missing @PluginMethod ${method}`);
    }
  });
});

describe("v14 GitHub Actions Android workflow & iOS scaffold stub", () => {
  it("build-android.yml sets up JDK 21, Android SDK 35, builds & verifies APK, runs tests, and uploads artifacts", () => {
    const yml = readFileSync(join(ROOT, ".github/workflows/build-android.yml"), "utf8");
    assert.ok(yml.includes('java-version: "21"'));
    assert.ok(yml.includes("android-actions/setup-android@v4"));
    assert.ok(yml.includes("platforms;android-35"));
    assert.ok(yml.includes("build-tools;35.0.0"));
    assert.ok(yml.includes("bash apps/mobile-android/build-apk.sh"));
    assert.ok(yml.includes("aapt2"));
    assert.ok(yml.includes("dump badging"));
    assert.ok(yml.includes("apksigner"));
    assert.ok(yml.includes("verify"));
    assert.ok(yml.includes("test/v13-mobile.test.ts"));
    assert.ok(yml.includes("actions/upload-artifact@v4"));
    assert.ok(yml.includes("ANDROID_KEYSTORE_BASE64"));
  });

  it("ios-scaffold-stub.yml is manual-only and disabled by default; IOS-PLAN.md has scaffold checklist", () => {
    const yml = readFileSync(join(ROOT, ".github/workflows/ios-scaffold-stub.yml"), "utf8");
    assert.ok(yml.includes("workflow_dispatch:"));
    assert.ok(!yml.includes("\n  push:"), "iOS stub must not trigger on push");
    assert.ok(!yml.includes("\n  pull_request:"), "iOS stub must not trigger on pull_request");
    assert.ok(yml.includes("default: false"));
    assert.ok(yml.includes("inputs.enable_ios_build == true"));

    const iosPlan = readFileSync(join(ROOT, "docs/mobile/IOS-PLAN.md"), "utf8");
    assert.ok(iosPlan.includes("Capacitor iOS workspace scaffold checklist"));
    assert.ok(iosPlan.includes("YoYoNativeMedia"));
    assert.ok(iosPlan.includes("YoYoNativeHid"));
    assert.ok(iosPlan.includes("ios-scaffold-stub.yml"));
  });
});

describe("v14 controller bridge hooks (v9-webcodecs.js & v10-mobile-gamepad.js)", () => {
  it("controller JS files pass node --check with zero-build UMD compatibility", () => {
    for (const file of ["v9-webcodecs.js", "v10-mobile-gamepad.js"]) {
      const res = spawnSync(process.execPath, ["--check", join(ROOT, "apps/controller", file)], {
        encoding: "utf8",
      });
      assert.equal(res.status, 0, `${file} syntax error: ${res.stderr}`);
    }
  });

  it("v9-webcodecs.js detects Capacitor YoYoNativeMedia and delegates configure/decode/reset/destroy", async () => {
    const calls: any[] = [];
    const listeners: Record<string, Function[]> = {};
    const mockPlugin = {
      configure(opts: any) {
        calls.push({ op: "configure", opts });
        return Promise.resolve({ ok: true });
      },
      decodeFrame(opts: any) {
        calls.push({ op: "decodeFrame", opts });
        return Promise.resolve({ queued: true, decodeMs: 2.5 });
      },
      reset() {
        calls.push({ op: "reset" });
        return Promise.resolve({ ok: true });
      },
      destroy() {
        calls.push({ op: "destroy" });
        return Promise.resolve({ ok: true });
      },
      addListener(name: string, fn: Function) {
        (listeners[name] ||= []).push(fn);
        return { remove() { calls.push({ op: "removeListener", name }); } };
      },
    };

    const prevCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { YoYoNativeMedia: mockPlugin },
    };
    try {
      assert.equal(webcodecs.detectCapacitorNativeMedia(), mockPlugin);

      const frames: any[] = [];
      const plis: any[] = [];
      const pipe = new webcodecs.WebCodecsPipeline({
        VideoDecoder: null, // browser WebCodecs absent; native bridge must still work
        onFrame: (f: any) => frames.push(f),
        onNeedKeyframe: (reason: string, info: any) => plis.push({ reason, info }),
      });

      assert.equal(pipe.usingNativeMedia, true);
      assert.equal(pipe.available, true);
      assert.equal(pipe.configure({ codec: "h265", width: 1920, height: 1080 }), true);
      assert.equal(pipe.configured, true);
      assert.equal(calls[0].op, "configure");
      assert.equal(calls[0].opts.codec, "h265");
      assert.equal(calls[0].opts.frameType, 9);

      // Delta before keyframe is gated and triggers PLI
      const deltaOk = pipe.decode({
        type: 9,
        flags: 0,
        seq: 1,
        timestampMs: 16,
        payload: new Uint8Array([0, 0, 1, 2, 3]),
      });
      assert.equal(deltaOk, false);
      assert.equal(plis.length, 1);

      // Keyframe passes through as base64 to native decodeFrame
      const keyPayload = new Uint8Array([0, 0, 0, 1, 0x26, 0x01, 0xaa, 0xbb]);
      const keyOk = pipe.decode({
        type: 9,
        flags: webcodecs.FrameFlags.KEYFRAME,
        seq: 2,
        timestampMs: 33,
        payload: keyPayload,
      });
      assert.equal(keyOk, true);
      await new Promise((r) => setTimeout(r, 10));
      const decodeCall = calls.find((c) => c.op === "decodeFrame");
      assert.ok(decodeCall);
      assert.equal(decodeCall.opts.codec, "h265");
      assert.equal(decodeCall.opts.frameType, 9);
      assert.equal(decodeCall.opts.keyframe, true);
      assert.equal(
        Buffer.from(decodeCall.opts.data, "base64").toString("hex"),
        Buffer.from(keyPayload).toString("hex")
      );
      assert.equal(frames.length, 1);
      assert.equal(pipe.getStats().usingNativeMedia, true);

      pipe.reset();
      pipe.destroy();
      assert.ok(calls.some((c) => c.op === "reset"));
      assert.ok(calls.some((c) => c.op === "destroy"));
      assert.ok(calls.some((c) => c.op === "removeListener"));
    } finally {
      if (prevCap === undefined) delete (globalThis as any).Capacitor;
      else (globalThis as any).Capacitor = prevCap;
    }
  });

  it("v9-webcodecs.js falls back cleanly on desktop web (no Capacitor)", () => {
    const prevCap = (globalThis as any).Capacitor;
    delete (globalThis as any).Capacitor;
    try {
      assert.equal(webcodecs.detectCapacitorNativeMedia(), null);
      const pipe = new webcodecs.WebCodecsPipeline({ VideoDecoder: null });
      assert.equal(pipe.usingNativeMedia, false);
      assert.equal(pipe.available, false);
      assert.equal(pipe.getStats().usingNativeMedia, false);
      assert.doesNotThrow(() => pipe.destroy());
    } finally {
      if (prevCap !== undefined) (globalThis as any).Capacitor = prevCap;
    }
  });

  it("v10-mobile-gamepad.js detects Capacitor YoYoNativeHid for gamepad, gyro, and rumble", () => {
    const calls: any[] = [];
    const listeners: Record<string, Function[]> = {};
    const mockHid = {
      startCapture() { calls.push({ op: "startCapture" }); },
      stopCapture() { calls.push({ op: "stopCapture" }); },
      startGyro(opts: any) { calls.push({ op: "startGyro", opts }); },
      stopGyro() { calls.push({ op: "stopGyro" }); },
      rumble(opts: any) { calls.push({ op: "rumble", opts }); return Promise.resolve({ ok: true }); },
      addListener(name: string, fn: Function) {
        (listeners[name] ||= []).push(fn);
        return { remove() { calls.push({ op: "removeListener", name }); } };
      },
    };

    const prevCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { YoYoNativeHid: mockHid },
    };
    try {
      assert.equal(mobileGamepad.detectCapacitorNativeHid(), mockHid);

      // GamepadBridgeV10 native path
      const emittedPads: any[] = [];
      const padBridge = new mobileGamepad.GamepadBridgeV10({
        roomId: "r-native",
        onGamepadState: (m: any) => emittedPads.push(m),
      });
      assert.equal(padBridge.usingNativeHid, true);
      assert.equal(padBridge.available, true);
      assert.equal(padBridge.start(), true);
      assert.ok(calls.some((c) => c.op === "startCapture"));

      // Simulate native MotionEvent/KeyEvent snapshot
      listeners.gamepadState[0]({
        padIndex: 0,
        id: "Xbox Wireless Controller",
        connected: true,
        axes: [0.5, 0, 0, 0],
        buttons: [{ pressed: true, value: 1 }],
      });
      assert.equal(emittedPads.length, 1);
      assert.equal(emittedPads[0].type, "gamepad.state");
      assert.equal(emittedPads[0].namedButtons.cross, true);

      // Dual-rumble routes to native VibratorManager
      const rumbled = padBridge.handleRumble({
        padIndex: 0,
        durationMs: 180,
        strongMagnitude: 0.8,
        weakMagnitude: 0.4,
      });
      assert.equal(rumbled, true);
      const rumbleCall = calls.find((c) => c.op === "rumble");
      assert.ok(rumbleCall);
      assert.equal(rumbleCall.opts.durationMs, 180);
      assert.equal(rumbleCall.opts.strongMagnitude, 0.8);

      padBridge.stop();
      assert.ok(calls.some((c) => c.op === "stopCapture"));

      // GyroAimControllerV10 native path
      const aimEvents: any[] = [];
      const gyro = new mobileGamepad.GyroAimControllerV10({
        sensitivity: 4,
        deadzoneDeg: 0.5,
        onAim: (e: any) => aimEvents.push(e),
      });
      assert.equal(gyro.usingNativeHid, true);
      assert.equal(gyro.attach(), true);
      assert.ok(calls.some((c) => c.op === "startGyro"));

      listeners.gyroData[0]({ dYaw: 2.5, dPitch: -1.5, timestampMs: 100 });
      assert.equal(aimEvents.length, 1);
      assert.equal(aimEvents[0].type, "gyro.aim");
      assert.equal(aimEvents[0].dx, 8); // (2.5 - 0.5) * 4
      assert.equal(aimEvents[0].dy, -4); // -(1.5 - 0.5) * 4

      gyro.detach();
      assert.ok(calls.some((c) => c.op === "stopGyro"));
    } finally {
      if (prevCap === undefined) delete (globalThis as any).Capacitor;
      else (globalThis as any).Capacitor = prevCap;
    }
  });

  it("v10-mobile-gamepad.js falls back cleanly on desktop web (no Capacitor)", () => {
    const prevCap = (globalThis as any).Capacitor;
    delete (globalThis as any).Capacitor;
    try {
      assert.equal(mobileGamepad.detectCapacitorNativeHid(), null);
      const padBridge = new mobileGamepad.GamepadBridgeV10({ navigator: {} });
      assert.equal(padBridge.usingNativeHid, false);
      assert.equal(padBridge.getStats().usingNativeHid, false);
      const gyro = new mobileGamepad.GyroAimControllerV10({});
      assert.equal(gyro.usingNativeHid, false);
      assert.equal(gyro.getStats().usingNativeHid, false);
    } finally {
      if (prevCap !== undefined) (globalThis as any).Capacitor = prevCap;
    }
  });
});

describe("v14 Android native video backdrop, chunked base64, buffer guards, and LAN network security", () => {
  it("style.css defines yoyo-native-surface-active transparency rules while keeping HUD backgrounds opaque/translucent", () => {
    const styleCss = readFileSync(join(ROOT, "apps/controller/style.css"), "utf8");
    const v6Css = readFileSync(join(ROOT, "apps/controller/v6-uu.css"), "utf8");

    assert.ok(styleCss.includes("html.yoyo-native-surface-active"), "missing html transparency selector");
    assert.ok(styleCss.includes("html.yoyo-native-surface-active body"), "missing body transparency selector");
    assert.ok(styleCss.includes("html.yoyo-native-surface-active #view-session"), "missing #view-session transparency selector");
    assert.ok(styleCss.includes("html.yoyo-native-surface-active .canvas-wrap"), "missing .canvas-wrap transparency selector");
    assert.ok(styleCss.includes("html.yoyo-native-surface-active #remote-canvas"), "missing #remote-canvas transparency selector");
    assert.match(
      styleCss,
      /html\.yoyo-native-surface-active[\s\S]*?background:\s*transparent;/,
      "yoyo-native-surface-active must set background: transparent"
    );

    // Non-session defaults and HUD panels retain their backgrounds
    assert.match(styleCss, /--bg:\s*#0d1117;/);
    assert.match(styleCss, /\.session-bar\s*\{[^}]*background:\s*var\(--bg-soft\)/);
    assert.match(styleCss, /\.toolbar\s*\{[^}]*background:\s*rgba\(/);
    assert.match(styleCss, /\.stats-panel\s*\{[^}]*background:\s*rgba\(/);
    assert.match(styleCss, /\.pad-btn\s*\{[^}]*background:\s*rgba\(/);
    assert.match(v6Css, /\.vkb-panel\s*\{[^}]*background:\s*var\(--uu-glass-strong\)/);
  });

  it("WebCodecsPipeline toggles yoyo-native-surface-active on document.documentElement across configure, destroy, rejection, and fallback", async () => {
    const makeMockDoc = () => {
      const classes = new Set<string>();
      return {
        documentElement: {
          classList: {
            add(c: string) { classes.add(c); },
            remove(c: string) { classes.delete(c); },
            contains(c: string) { return classes.has(c); },
          },
        },
      };
    };

    const mockDoc = makeMockDoc();
    const cls = webcodecs.NATIVE_SURFACE_CLASS;
    assert.equal(cls, "yoyo-native-surface-active");

    // 1. Successful native configure adds class; destroy removes it.
    const okPlugin = {
      configure: () => Promise.resolve({ ok: true }),
      decodeFrame: () => Promise.resolve({ queued: true }),
      destroy: () => Promise.resolve({ ok: true }),
    };
    const pipe = new webcodecs.WebCodecsPipeline({
      nativeMedia: okPlugin,
      VideoDecoder: null,
      document: mockDoc,
    });
    assert.equal(mockDoc.documentElement.classList.contains(cls), false);
    assert.equal(pipe.configure({ codec: "h264", width: 1920, height: 1080 }), true);
    assert.equal(mockDoc.documentElement.classList.contains(cls), true);
    pipe.destroy();
    assert.equal(mockDoc.documentElement.classList.contains(cls), false);

    // 2. Native configure synchronous throw + fallback to browser VideoDecoder removes class.
    mockDoc.documentElement.classList.add(cls);
    const throwingPlugin = {
      configure() { throw new Error("native codec unavailable"); },
      decodeFrame: () => Promise.resolve({ queued: false }),
    };
    class FallbackVideoDecoder {
      configure() {}
      decode() {}
      reset() {}
      close() {}
    }
    const fallbackPipe = new webcodecs.WebCodecsPipeline({
      nativeMedia: throwingPlugin,
      VideoDecoder: FallbackVideoDecoder,
      document: mockDoc,
    });
    assert.equal(fallbackPipe.configure({ codec: "h264", width: 1280, height: 720 }), true);
    assert.equal(mockDoc.documentElement.classList.contains(cls), false);
    fallbackPipe.destroy();

    // 3. Native configure async rejection removes class.
    const rejectingPlugin = {
      configure: () => Promise.reject(new Error("surface lost")),
      decodeFrame: () => Promise.resolve({ queued: false }),
    };
    const rejectPipe = new webcodecs.WebCodecsPipeline({
      nativeMedia: rejectingPlugin,
      VideoDecoder: null,
      document: mockDoc,
    });
    assert.equal(rejectPipe.configure({ codec: "h265", width: 1920, height: 1080 }), true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mockDoc.documentElement.classList.contains(cls), false);
    rejectPipe.destroy();

    // 4. Desktop browser WebCodecs (no nativeMedia) never adds class.
    const desktopPipe = new webcodecs.WebCodecsPipeline({
      nativeMedia: null,
      VideoDecoder: FallbackVideoDecoder,
      document: mockDoc,
    });
    assert.equal(desktopPipe.configure({ codec: "h264", width: 1280, height: 720 }), true);
    assert.equal(mockDoc.documentElement.classList.contains(cls), false);
    desktopPipe.destroy();
  });

  it("uint8ToBase64 (btoa and pure-JS fallback) matches Buffer base64 across empty, small, boundary, and multi-MB buffers", () => {
    const makePattern = (len: number) => {
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) buf[i] = (i * 31 + 17) & 0xff;
      return buf;
    };

    const lengths = [0, 1, 2, 3, 4, 5, 17, 255, 256, 32765, 32766, 32767, 32768, 65533, 2 * 1024 * 1024 + 524289];
    for (const len of lengths) {
      const input = makePattern(len);
      const expected = Buffer.from(input).toString("base64");
      assert.equal(webcodecs.uint8ToBase64(input), expected, `btoa path mismatch at len=${len}`);
      assert.equal(webcodecs.uint8ToBase64PureJs(input), expected, `pure-JS path mismatch at len=${len}`);
    }

    // Verify subarray with non-zero byteOffset and ArrayBuffer input.
    const backing = makePattern(100);
    const slice = backing.subarray(7, 73);
    assert.equal(webcodecs.uint8ToBase64(slice), Buffer.from(slice).toString("base64"));
    assert.equal(webcodecs.uint8ToBase64(backing.buffer), Buffer.from(backing).toString("base64"));

    // Verify uint8ToBase64 falls back cleanly when globalThis.btoa is absent.
    const prevBtoa = (globalThis as any).btoa;
    (globalThis as any).btoa = undefined;
    try {
      const sample = makePattern(50000);
      assert.equal(webcodecs.uint8ToBase64(sample), Buffer.from(sample).toString("base64"));
    } finally {
      (globalThis as any).btoa = prevBtoa;
    }
  });

  it("YoYoNativeMediaPlugin.java guards inputBuffer overflow with KEY_MAX_INPUT_SIZE reconfiguration and bounded PLI", () => {
    const src = readFileSync(join(JAVA_DIR, "YoYoNativeMediaPlugin.java"), "utf8");
    assert.ok(src.includes("payload.length > inputBuffer.remaining()"), "missing buffer remaining check");
    assert.ok(src.includes("MediaFormat.KEY_MAX_INPUT_SIZE"), "missing KEY_MAX_INPUT_SIZE reconfiguration");
    assert.ok(src.includes("MAX_OVERSIZE_RECOVERY_ATTEMPTS"), "missing bounded recovery attempts");
    assert.ok(src.includes("oversizeRecoveryKeyframeSent"), "missing single bounded keyframe guard");
    assert.ok(src.includes("queueInputBuffer(inIndex, 0, 0, timestampUs, 0)"), "missing clean input buffer release");
    assert.ok(src.includes('emitNeedKeyframe("input-buffer-overflow"'), "missing overflow recovery PLI");
    assert.ok(src.indexOf("payload.length > inputBuffer.remaining()") < src.indexOf("inputBuffer.put(payload)"),
      "bounds check must run before inputBuffer.put(payload)");
  });

  it("network_security_config.xml and patch-manifest.py attach scoped LAN cleartext while keeping public TLS and debuggable=false", () => {
    const xmlPath = join(ANDROID, "app/src/main/res/xml/network_security_config.xml");
    assert.ok(existsSync(xmlPath), "network_security_config.xml must exist");
    const xml = readFileSync(xmlPath, "utf8");

    // Validate well-formed XML via Python stdlib ElementTree
    const parseRes = spawnSync(
      "python3",
      ["-c", "import sys, xml.etree.ElementTree as ET; ET.parse(sys.argv[1])", xmlPath],
      { encoding: "utf8" }
    );
    assert.equal(parseRes.status, 0, `invalid XML: ${parseRes.stderr}`);
    assert.match(xml, /<base-config\s+cleartextTrafficPermitted="false">/);
    assert.match(xml, /<domain-config\s+cleartextTrafficPermitted="true">/);
    for (const domain of ["localhost", "127.0.0.1", "10.0.2.2", "local", "lan", "home.arpa"]) {
      assert.ok(xml.includes(`>${domain}</domain>`), `missing LAN domain ${domain}`);
    }

    // Committed AndroidManifest.xml references network_security_config
    const committedManifest = readFileSync(join(ANDROID, "app/src/main/AndroidManifest.xml"), "utf8");
    assert.ok(
      committedManifest.includes('android:networkSecurityConfig="@xml/network_security_config"'),
      "committed AndroidManifest.xml missing networkSecurityConfig"
    );
    assert.ok(committedManifest.includes('android:debuggable="false"'));

    // patch-manifest.py recreates missing network_security_config.xml and attaches attribute idempotently
    const tmp = mkdtempSync(join(tmpdir(), "yoyo-nsc-patch-"));
    try {
      const dst = join(tmp, "android");
      cpSync(ANDROID, dst, { recursive: true });
      const dstXml = join(dst, "app/src/main/res/xml/network_security_config.xml");
      rmSync(dstXml);
      assert.equal(existsSync(dstXml), false);

      const patchScript = join(MOBILE, "scripts", "patch-manifest.py");
      const r1 = spawnSync("python3", [patchScript, dst, "--cleartext", "false"], { encoding: "utf8" });
      assert.equal(r1.status, 0, r1.stderr);
      assert.equal(existsSync(dstXml), true, "patch-manifest.py must create missing network_security_config.xml");

      const patchedManifest = readFileSync(join(dst, "app/src/main/AndroidManifest.xml"), "utf8");
      assert.ok(patchedManifest.includes('android:networkSecurityConfig="@xml/network_security_config"'));
      assert.ok(patchedManifest.includes('android:debuggable="false"'));
      assert.ok(patchedManifest.includes('android:usesCleartextTraffic="false"'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

