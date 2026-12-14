/**
 * YoYoRemote v13 — mobile (Android/Capacitor) static-contract tests.
 *
 * Proves, without an Android SDK, emulator, or network:
 *   1. Config consistency: capacitor.config.json appId == package.json
 *      capacitor.appId == com.yoyoremote.controller; the declared minimal
 *      permission set matches in both files and in build-apk.sh.
 *   2. Manifest contract: scripts/patch-manifest.py declares exactly the
 *      five permissions, screenOrientation=sensor, immersive meta-data +
 *      MainActivity immersive flags, cleartext only via --cleartext, and
 *      WebView debugging gated on FLAG_DEBUGGABLE. When a generated
 *      android/ project is present (after a real VM build), the generated
 *      AndroidManifest.xml itself is checked too.
 *   3. build-apk.sh --dry-run succeeds and prints the plan; a real
 *      --release with signing env cleared refuses (exit 1) instead of
 *      producing an unsigned release silently.
 *   4. scripts/v13-build-apk-remote.sh --dry-run prints the Instabox plan
 *      for the yoyoremote-test box only and makes no instabox call.
 *   5. The original launcher-icon generator (stdlib zlib PNG writer) emits
 *      valid PNGs + adaptive-icon XML into a temp res/ tree.
 *   6. docs/mobile/ANDROID.md and IOS-PLAN.md cover signing, Play data
 *      safety / target SDK, and the honest iOS blockers.
 *
 * Run via: TMPDIR=/tmp node --test test/v13-mobile.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MOBILE = join(ROOT, "apps", "mobile-android");
const EXPECTED_PERMISSIONS = [
  "INTERNET",
  "ACCESS_NETWORK_STATE",
  "RECORD_AUDIO",
  "VIBRATE",
  "WAKE_LOCK",
];
const APP_ID = "com.yoyoremote.controller";

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function runShell(script: string, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync("bash", [script, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    timeout: 60_000,
  });
}

const capConfig = readJson(join(MOBILE, "capacitor.config.json"));
const pkg = readJson(join(MOBILE, "package.json"));
const buildApk = readFileSync(join(MOBILE, "build-apk.sh"), "utf8");
const patcher = readFileSync(join(MOBILE, "scripts", "patch-manifest.py"), "utf8");
const iconGen = readFileSync(join(MOBILE, "scripts", "gen-launcher-icon.py"), "utf8");
const remoteScript = readFileSync(join(ROOT, "scripts", "v13-build-apk-remote.sh"), "utf8");

describe("v13 mobile config consistency", () => {
  it("appId agrees across capacitor.config.json, package.json and build-apk.sh", () => {
    assert.equal(capConfig.appId, APP_ID);
    assert.equal(pkg.capacitor.appId, APP_ID);
    assert.ok(buildApk.includes(`APP_ID="${APP_ID}"`), "build-apk.sh APP_ID");
    assert.equal(capConfig.appName, pkg.capacitor.appName);
    assert.equal(capConfig.webDir, pkg.capacitor.webDir);
  });

  it("declares exactly the minimal permission set, identically everywhere", () => {
    assert.deepEqual([...capConfig.permissions].sort(), [...EXPECTED_PERMISSIONS].sort());
    assert.deepEqual([...pkg.capacitor.permissions].sort(), [...EXPECTED_PERMISSIONS].sort());
    for (const perm of EXPECTED_PERMISSIONS) {
      assert.ok(buildApk.includes(perm), `build-apk.sh mentions ${perm}`);
      assert.ok(patcher.includes(`android.permission.${perm}`), `patcher declares ${perm}`);
    }
    // No permission creep: no location/storage/camera/phone permissions.
    for (const banned of [
      "ACCESS_FINE_LOCATION",
      "READ_EXTERNAL_STORAGE",
      "CAMERA",
      "READ_CONTACTS",
      "FOREGROUND_SERVICE",
    ]) {
      assert.ok(!capConfig.permissions.includes(banned), `unexpected permission ${banned}`);
      assert.ok(!patcher.includes(`android.permission.${banned}`), `patcher must not declare ${banned}`);
    }
  });

  it("release-safe defaults: no WebView debugging in config, debuggable baseline false", () => {
    assert.equal(capConfig.android.webContentsDebuggingEnabled, false);
    assert.ok(patcher.includes('"android:debuggable", "false"'), "manifest debuggable=false baseline");
    assert.ok(patcher.includes("FLAG_DEBUGGABLE"), "WebView debugging gated on FLAG_DEBUGGABLE (debug builds only)");
    assert.ok(patcher.includes("setWebContentsDebuggingEnabled(true)"), "debug-only WebView inspection");
  });
});

describe("v13 manifest patcher contract", () => {
  it("sets sensor orientation + immersive fullscreen marker and code", () => {
    assert.ok(patcher.includes('"android:screenOrientation", "sensor"'));
    assert.ok(patcher.includes("yoyoremote.immersiveFullscreen"));
    assert.ok(patcher.includes("SYSTEM_UI_FLAG_IMMERSIVE_STICKY"));
    assert.ok(patcher.includes("SYSTEM_UI_FLAG_HIDE_NAVIGATION"));
  });

  it("cleartext is parameterised (debug true / release false), never hard-coded on", () => {
    assert.ok(patcher.includes("android:usesCleartextTraffic"));
    assert.ok(patcher.includes('"true" if cleartext else "false"'));
    assert.ok(buildApk.includes("--cleartext"), "build-apk.sh drives --cleartext by mode");
    assert.ok(buildApk.includes('CLEARTEXT="true"'), "debug build enables cleartext");
  });

  it("generated AndroidManifest (when a VM build has produced android/) honours the contract", () => {
    const manifestPath = join(MOBILE, "android", "app", "src", "main", "AndroidManifest.xml");
    if (!existsSync(manifestPath)) return; // scaffold-only checkout: patcher checks above suffice
    const manifest = readFileSync(manifestPath, "utf8");
    for (const perm of EXPECTED_PERMISSIONS) {
      assert.ok(manifest.includes(`android.permission.${perm}`), `manifest declares ${perm}`);
    }
    assert.ok(manifest.includes('android:screenOrientation="sensor"'), "sensor orientation");
    assert.ok(manifest.includes("yoyoremote.immersiveFullscreen"), "immersive meta-data");
    assert.ok(/android:usesCleartextTraffic="(true|false)"/.test(manifest), "cleartext attr present");
  });
});

describe("v13 build-apk.sh behaviour", () => {
  it("--dry-run verifies assets/config and prints the plan (exit 0)", () => {
    const res = runShell(join(MOBILE, "build-apk.sh"), ["--dry-run"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /DRY-RUN: would sync/);
    assert.match(res.stdout, /assembleDebug/);
    assert.match(res.stdout, /\[dry-run\] OK/);
    assert.match(res.stdout, new RegExp(APP_ID.replace(/\./g, "\\.")));
  });

  it("--dry-run --release warns about missing signing env but still only plans", () => {
    const res = runShell(join(MOBILE, "build-apk.sh"), ["--dry-run", "--release"], {
      ANDROID_KEYSTORE: "",
      ANDROID_KEY_ALIAS: "",
      ANDROID_KEYSTORE_PASSWORD: "",
      ANDROID_KEY_PASSWORD: "",
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /refusing to produce an unsigned 'release' build/);
    assert.match(res.stdout, /assembleRelease/);
  });

  it("real --release with signing env cleared refuses (exit 1) before building", () => {
    const res = runShell(join(MOBILE, "build-apk.sh"), ["--release"], {
      ANDROID_KEYSTORE: "",
      ANDROID_KEY_ALIAS: "",
      ANDROID_KEYSTORE_PASSWORD: "",
      ANDROID_KEY_PASSWORD: "",
    });
    assert.equal(res.status, 1, `stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /requires env-driven signing/);
    assert.match(res.stderr, /ANDROID_KEYSTORE/);
    assert.match(res.stderr, /refusing to produce an unsigned 'release' build/);
  });

  it("release signing is env-driven (all four vars named, keystore file checked)", () => {
    for (const v of ["ANDROID_KEYSTORE", "ANDROID_KEY_ALIAS", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_PASSWORD"]) {
      assert.ok(buildApk.includes(v), `build-apk.sh references ${v}`);
    }
    assert.ok(buildApk.includes("android.injected.signing.store.file"), "AGP injected store.file");
    assert.ok(buildApk.includes("android.injected.signing.key.alias"), "AGP injected key.alias");
  });

  it("unknown argument exits 2", () => {
    const res = runShell(join(MOBILE, "build-apk.sh"), ["--nope"]);
    assert.equal(res.status, 2);
  });
});

describe("v13 remote builder script", () => {
  it("--dry-run prints the yoyoremote-test plan and makes no instabox call", () => {
    const res = runShell(join(ROOT, "scripts", "v13-build-apk-remote.sh"), ["--dry-run"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /yoyoremote-test/);
    assert.match(res.stdout, /instabox exec/);
    assert.match(res.stdout, /\/data\/android-sdk/);
    assert.match(res.stdout, /platforms;android-34/);
    assert.match(res.stdout, /build-tools;34\.0\.0/);
    assert.match(res.stdout, /yoyoremote-debug\.apk/);
    assert.match(res.stdout, /\[dry-run\] OK/);
  });

  it("targets only the yoyoremote-test box (no create/delete/stop verbs)", () => {
    assert.ok(remoteScript.includes('INSTABOX_BOX:-yoyoremote-test'));
    assert.ok(!/instabox (create|rm|delete|stop|suspend)\b/.test(remoteScript), "must never manage boxes");
    assert.ok(remoteScript.includes("assembleDebug") || remoteScript.includes("build-apk.sh"));
    assert.ok(remoteScript.includes("apksigner"), "verifies signature on the VM");
    assert.ok(remoteScript.includes("aapt2"), "verifies badging on the VM");
  });
});

describe("v13 original launcher icon generator", () => {
  it("uses only stdlib zlib/struct and emits valid PNGs + adaptive-icon XML", () => {
    assert.ok(iconGen.includes("import zlib"), "zlib PNG writer");
    assert.ok(iconGen.includes("import struct"), "struct PNG writer");
    assert.ok(!/requests|urllib|PIL|Pillow/.test(iconGen), "no network/image-library dependency");
    const tmp = mkdtempSync(join(tmpdir(), "yoyo-icon-"));
    try {
      const resDir = join(tmp, "res");
      execFileSync("python3", [join(MOBILE, "scripts", "gen-launcher-icon.py"), resDir], { encoding: "utf8" });
      const png = readFileSync(join(resDir, "mipmap-mdpi", "ic_launcher.png"));
      assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG magic");
      // IHDR width/height at bytes 16..24 (big-endian): mdpi icon is 48x48.
      assert.equal(png.readUInt32BE(16), 48);
      assert.equal(png.readUInt32BE(20), 48);
      const fg = readFileSync(join(resDir, "mipmap-xxxhdpi", "ic_launcher_foreground.png"));
      assert.equal(fg.readUInt32BE(16), 432);
      const adaptive = readFileSync(join(resDir, "mipmap-anydpi-v26", "ic_launcher.xml"), "utf8");
      assert.match(adaptive, /<adaptive-icon/);
      assert.match(adaptive, /ic_launcher_background/);
      assert.match(adaptive, /ic_launcher_foreground/);
      const densities = readdirSync(resDir).filter((d) => d.startsWith("mipmap-"));
      assert.ok(densities.length >= 6, `legacy + adaptive densities present: ${densities.join(",")}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("v13 mobile docs", () => {
  const android = readFileSync(join(ROOT, "docs", "mobile", "ANDROID.md"), "utf8");
  const ios = readFileSync(join(ROOT, "docs", "mobile", "IOS-PLAN.md"), "utf8");

  it("ANDROID.md covers build, env signing, Play data-safety and target SDK", () => {
    for (const needle of [
      "v13-build-apk-remote.sh",
      "ANDROID_KEYSTORE",
      "refuses to run",
      "Data safety",
      "RECORD_AUDIO",
      "targetSdk",
      "Foreground services",
      "apksigner verify",
      "usesCleartextTraffic",
    ]) {
      assert.ok(android.includes(needle), `ANDROID.md mentions ${needle}`);
    }
  });

  it("IOS-PLAN.md is honest: Mac + Developer account required, ReplayKit limits, review risks", () => {
    for (const needle of [
      "not built, not submitted",
      "A Mac",
      "Apple Developer Program account",
      "ReplayKit",
      "does not allow\n  general remote control",
      "review",
      "NSMicrophoneUsageDescription",
    ]) {
      assert.ok(ios.includes(needle), `IOS-PLAN.md mentions ${needle}`);
    }
  });
});
