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
