import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(ROOT, "apps/controller/manifest.webmanifest");
const CAP_CONFIG = join(ROOT, "apps/mobile-android/capacitor.config.json");
const PKG = join(ROOT, "apps/mobile-android/package.json");
const BUILD_SH = join(ROOT, "apps/mobile-android/build-apk.sh");

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}
function readUtf8(path: string): string {
  return readFileSync(path, "utf8");
}
function run(cmd: string, args: string[]) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000, cwd: ROOT });
  return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

const PERMISSIONS = [
  "INTERNET",
  "ACCESS_NETWORK_STATE",
  "RECORD_AUDIO",
  "VIBRATE",
  "WAKE_LOCK",
];

describe("v12 PWA manifest (manifest.webmanifest)", () => {
  it("exists and is valid JSON with installable identity", () => {
    assert.ok(existsSync(MANIFEST), "manifest.webmanifest should exist");
    const m = readJson(MANIFEST);
    assert.equal(m.name, "YoYoRemote");
    assert.equal(m.short_name, "YoYoRemote");
    assert.ok(typeof m.description === "string" && m.description.length > 20);
    assert.equal(m.display, "fullscreen");
    assert.equal(m.orientation, "any");
    assert.equal(m.theme_color, "#0b0f19");
    assert.equal(m.background_color, "#0b0f19");
    assert.ok(typeof m.start_url === "string" && m.start_url.length > 0);
    assert.ok(typeof m.scope === "string" && m.scope.length > 0);
    assert.equal(m.id, "/");
    assert.ok(Array.isArray(m.display_override));
    assert.ok(m.display_override.includes("standalone"));
  });

  it("declares inline SVG + PNG icons covering any/maskable and 192/512 install sizes", () => {
    const m = readJson(MANIFEST);
    assert.ok(Array.isArray(m.icons) && m.icons.length >= 3);
    const purposes = m.icons.map((i: any) => i.purpose);
    assert.ok(purposes.includes("any"));
    assert.ok(purposes.includes("maskable"));
    const types = m.icons.map((i: any) => i.type);
    assert.ok(types.includes("image/svg+xml"));
    assert.ok(types.includes("image/png"));
    const sizes = m.icons.flatMap((i: any) => String(i.sizes).split(/\s+/));
    assert.ok(sizes.includes("192x192"), "should declare a 192x192 icon");
    assert.ok(sizes.includes("512x512"), "should declare a 512x512 icon");
    for (const icon of m.icons) {
      assert.ok(typeof icon.src === "string" && icon.src.length > 0);
      assert.ok(icon.src.startsWith("data:") || icon.src.startsWith("/"));
      if (icon.type === "image/png") {
        const buf = Buffer.from(icon.src.split(",")[1], "base64");
        assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const w = buf.readUInt32BE(16);
        const h = buf.readUInt32BE(20);
        const [sw, sh] = String(icon.sizes).split("x").map(Number);
        assert.equal(w, sw);
        assert.equal(h, sh);
      }
      if (icon.type === "image/svg+xml" && icon.src.startsWith("data:")) {
        const payload = icon.src.split(",")[1] ?? "";
        const svg = icon.src.includes(";base64")
          ? Buffer.from(payload, "base64").toString("utf8")
          : decodeURIComponent(payload);
        assert.match(svg, /<svg/);
      }
    }
  });

  it("provides Quick-Assist and Device Wall shortcuts", () => {
    const m = readJson(MANIFEST);
    assert.ok(Array.isArray(m.shortcuts) && m.shortcuts.length >= 2);
    const urls = m.shortcuts.map((s: any) => s.url);
    const names = m.shortcuts.map((s: any) => `${s.name} ${s.short_name} ${s.description}`);
    assert.ok(urls.some((u: string) => u.includes("assist")), "shortcut for Quick-Assist");
    assert.ok(urls.some((u: string) => u.includes("wall") || u.includes("devices")), "shortcut for Device Wall");
    assert.ok(names.join(" ").toLowerCase().includes("assist"));
    assert.ok(names.join(" ").toLowerCase().includes("wall") || names.includes("设备列表"));
    for (const s of m.shortcuts) {
      assert.ok(s.name && s.short_name && s.url);
    }
  });
});

describe("v12 Capacitor Android wrapper config", () => {
  it("capacitor.config.json pins appId/appName/webDir and dark theme", () => {
    assert.ok(existsSync(CAP_CONFIG));
    const c = readJson(CAP_CONFIG);
    assert.equal(c.appId, "com.yoyoremote.controller");
    assert.match(c.appId, /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
    assert.equal(c.appName, "YoYoRemote");
    assert.equal(c.webDir, "www");
    assert.ok(c.android);
    assert.equal(c.android.backgroundColor, "#0b0f19");
  });

  it("declares exactly the clean minimal permission set", () => {
    const c = readJson(CAP_CONFIG);
    assert.deepEqual([...c.permissions].sort(), [...PERMISSIONS].sort());
    const pkg = readJson(PKG);
    assert.deepEqual([...pkg.capacitor.permissions].sort(), [...PERMISSIONS].sort());
  });

  it("package.json is a private Capacitor module with android/core deps and scripts", () => {
    assert.ok(existsSync(PKG));
    const pkg = readJson(PKG);
    assert.equal(pkg.name, "@yoyoremote/mobile-android");
    assert.equal(pkg.private, true);
    assert.match(pkg.version, /^1[23]\./);
    assert.ok(pkg.dependencies?.["@capacitor/android"]);
    assert.ok(pkg.dependencies?.["@capacitor/core"]);
    assert.ok(pkg.devDependencies?.["@capacitor/cli"]);
    assert.match(pkg.scripts?.["build:apk:dry-run"] ?? "", /dry-run/);
    assert.match(pkg.scripts?.["build:apk"] ?? "", /build-apk\.sh/);
    assert.equal(pkg.capacitor.appId, "com.yoyoremote.controller");
    assert.equal(pkg.capacitor.webDir, "www");
  });

  it("capacitor.config.json and package.json agree on identity", () => {
    const c = readJson(CAP_CONFIG);
    const pkg = readJson(PKG);
    assert.equal(c.appId, pkg.capacitor.appId);
    assert.equal(c.appName, pkg.capacitor.appName);
    assert.equal(c.webDir, pkg.capacitor.webDir);
  });
});

describe("v12 build-apk.sh", () => {
  it("exists, is bash -n clean, and documents --dry-run/--release", () => {
    assert.ok(existsSync(BUILD_SH));
    const src = readUtf8(BUILD_SH);
    assert.match(src, /set -euo pipefail/);
    for (const flag of ["--dry-run", "--release", "--debug"]) {
      assert.ok(src.includes(flag), `build-apk.sh should mention ${flag}`);
    }
    assert.ok(src.includes("com.yoyoremote.controller"));
    assert.ok(src.includes("apps/controller") || src.includes("CONTROLLER_DIR"));
    for (const p of PERMISSIONS) assert.ok(src.includes(p), `build-apk.sh should mention ${p}`);
    assert.ok(src.includes("cap sync android"));
    assert.ok(src.includes("assembleDebug"));
    assert.ok(src.includes("assembleRelease"));
    const chk = run("bash", ["-n", BUILD_SH]);
    assert.equal(chk.status, 0, `bash -n failed: ${chk.stderr}`);
  });

  it("references v10 gamepad, v11 touch studio, and v12 wall/assist assets", () => {
    const src = readUtf8(BUILD_SH);
    for (const asset of [
      "v10-mobile-gamepad.js",
      "v11-touch-gamepad-studio.js",
      "v12-device-wall-pro.js",
      "v12-quick-assist-modal.js",
      "manifest.webmanifest",
    ]) {
      assert.ok(src.includes(asset), `build-apk.sh should reference ${asset}`);
    }
  });

  it("--dry-run verifies the synced controller and exits 0 without building", () => {
    const res = run("bash", [BUILD_SH, "--dry-run"]);
    assert.equal(res.status, 0, `dry-run failed (stdout=${res.stdout} stderr=${res.stderr})`);
    const out = res.stdout + res.stderr;
    assert.match(out, /YoYoRemote/);
    assert.match(out, /com\.yoyoremote\.controller/);
    assert.match(out, /DRY-RUN/);
    assert.match(out, /cap sync android/);
    assert.match(out, /assembleDebug/);
    assert.match(out, /v10-mobile-gamepad\.js/);
    assert.match(out, /v11-touch-gamepad-studio\.js/);
    assert.match(out, /\[dry-run\] OK/);
  });

  it("--dry-run --release plans a release build", () => {
    const res = run("bash", [BUILD_SH, "--dry-run", "--release"]);
    assert.equal(res.status, 0, `dry-run --release failed: ${res.stdout} ${res.stderr}`);
    assert.match(res.stdout + res.stderr, /assembleRelease/);
  });

  it("rejects unknown flags with exit code 2", () => {
    const res = run("bash", [BUILD_SH, "--bogus-flag-xyz"]);
    assert.equal(res.status, 2);
    assert.match(res.stdout + res.stderr, /unknown argument/);
  });
});

describe("v12 manifest / Capacitor consistency", () => {
  it("manifest theme matches Capacitor background and names match", () => {
    const m = readJson(MANIFEST);
    const c = readJson(CAP_CONFIG);
    assert.equal(m.theme_color, c.android.backgroundColor);
    assert.equal(m.short_name, c.appName);
  });

  it("controller shell ships the v10/v11/v12 feature files the wrapper syncs", () => {
    for (const f of ["v10-mobile-gamepad.js", "v11-touch-gamepad-studio.js"]) {
      assert.ok(existsSync(join(ROOT, "apps/controller", f)), `${f} should exist in controller`);
    }
    // v12 wall/assist files are authored by a sibling slice; assert only if present.
    const wall = join(ROOT, "apps/controller/v12-device-wall-pro.js");
    const assist = join(ROOT, "apps/controller/v12-quick-assist-modal.js");
    if (existsSync(wall)) assert.ok(readUtf8(wall).length > 0);
    if (existsSync(assist)) assert.ok(readUtf8(assist).length > 0);
  });
});
