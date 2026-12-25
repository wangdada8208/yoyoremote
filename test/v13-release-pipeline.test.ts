/**
 * v13 Release Pipeline tests:
 *   - scripts/bundle-runtime.mjs `--dry-run` plan (entries, native copies)
 *   - scripts/gen-icons.mjs output (PNG/ICO magic bytes, sizes, --dry-run)
 *   - apps/desktop-shell/electron-builder.yml schema (v13 additions)
 *   - .github/workflows/release-desktop.yml schema (v13 additions)
 *   - main.cjs `--smoke` support + update-feed wiring (honest when unset)
 *   - entitlements.mac.plist + docs/release/*.md presence
 *
 * Run via: TMPDIR=/tmp node --test test/v13-release-pipeline.test.ts
 * No Electron download, no electron-builder run, no real signing.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type AnyObj = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DESKTOP_DIR = join(ROOT, "apps", "desktop-shell");
const BUILD_DIR = join(DESKTOP_DIR, "build");
const read = (p: string) => readFileSync(p, "utf8");
const exists = (p: string) => existsSync(p);

function runNodeJson(scriptPath: string, args: string[] = []): AnyObj {
  const out = execFileSync(process.execPath, [scriptPath, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
  return JSON.parse(out);
}

/* PNG: 8-byte signature, then IHDR width/height at offsets 16/20. */
function pngSize(buf: Buffer): { w: number; h: number } {
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG signature");
  assert.equal(buf.toString("ascii", 12, 16), "IHDR", "first chunk is IHDR");
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

/* ------------------------------------------------------------------ */
/* gen-icons                                                           */
/* ------------------------------------------------------------------ */

describe("v13 gen-icons: generated brand icons", () => {
  it("committed icons have valid PNG/ICO magic bytes and sizes", () => {
    const iconPng = readFileSync(join(BUILD_DIR, "icon.png"));
    assert.deepEqual(pngSize(iconPng), { w: 1024, h: 1024 }, "icon.png is 1024x1024");
    assert.deepEqual(pngSize(readFileSync(join(BUILD_DIR, "icon.icns.png"))), { w: 1024, h: 1024 });
    assert.deepEqual(pngSize(readFileSync(join(BUILD_DIR, "tray-icon.png"))), { w: 32, h: 32 });
    assert.deepEqual(pngSize(readFileSync(join(BUILD_DIR, "tray-icon@2x.png"))), { w: 64, h: 64 });

    const ico = readFileSync(join(BUILD_DIR, "icon.ico"));
    assert.equal(ico.readUInt16LE(0), 0, "ICO reserved");
    assert.equal(ico.readUInt16LE(2), 1, "ICO type icon");
    const count = ico.readUInt16LE(4);
    assert.equal(count, 7, "ICO has 7 entries (16,24,32,48,64,128,256)");
    const sizes: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const o = 6 + i * 16;
      const w = ico[o] || 256;
      const bytes = ico.readUInt32LE(o + 8);
      const off = ico.readUInt32LE(o + 12);
      sizes.push(w);
      assert.deepEqual([...ico.subarray(off, off + 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `ICO entry ${w} is PNG-compressed`);
      assert.deepEqual(pngSize(ico.subarray(off, off + bytes)), { w, h: ico[o + 1] || 256 });
    }
    assert.deepEqual(sizes.sort((a, b) => a - b), [16, 24, 32, 48, 64, 128, 256]);

    const svg = read(join(BUILD_DIR, "icon.svg"));
    assert.ok(svg.includes("<svg"), "icon.svg vector source present");
    assert.ok(!/uu|netese/i.test(svg), "no third-party branding in the mark");
  });

  it("gen-icons.mjs --dry-run prints a JSON plan and writes nothing", () => {
    const before = statSync(join(BUILD_DIR, "icon.png")).mtimeMs;
    const plan = runNodeJson(join(ROOT, "scripts", "gen-icons.mjs"), ["--dry-run"]);
    assert.equal(plan.script, "gen-icons");
    assert.equal(plan.dryRun, true);
    assert.ok(plan.files.some((f: string) => f.includes("icon.ico")), plan.files.join(", "));
    assert.ok(plan.files.some((f: string) => f.includes("icon.png")), plan.files.join(", "));
    assert.equal(statSync(join(BUILD_DIR, "icon.png")).mtimeMs, before, "dry-run must not regenerate");
  });

  it("gen-icons.mjs has zero external dependencies (node: builtins only + zlib)", () => {
    const src = read(join(ROOT, "scripts", "gen-icons.mjs"));
    const imports = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
    assert.ok(imports.length > 0);
    for (const spec of imports) assert.ok(spec.startsWith("node:"), `builtin import only: ${spec}`);
    assert.ok(src.includes("node:zlib"), "PNG writer uses node:zlib");
  });
});

/* ------------------------------------------------------------------ */
/* bundle-runtime                                                      */
/* ------------------------------------------------------------------ */

describe("v13 bundle-runtime: packaging plan", () => {
  it("--dry-run describes agent, server, and desktop helper ESM bundles and native copies", () => {
    const plan = runNodeJson(join(ROOT, "scripts", "bundle-runtime.mjs"), ["--dry-run"]);
    assert.equal(plan.script, "bundle-runtime");
    assert.equal(plan.dryRun, true);
    assert.equal(plan.entries.length, 4);
    const byRole = Object.fromEntries(plan.entries.map((e: AnyObj) => [e.role, e]));
    const expectedEntries = [
      {
        role: "agent",
        entrySuffix: join("packages", "agent", "src", "index.ts"),
        outfileSuffix: join("runtime", "agent", "index.mjs"),
      },
      {
        role: "server",
        entrySuffix: join("packages", "server", "src", "index.ts"),
        outfileSuffix: join("runtime", "server", "index.mjs"),
      },
      {
        role: "autostart",
        entrySuffix: join("packages", "desktop", "src", "autostart.ts"),
        outfileSuffix: join("runtime", "desktop", "autostart.mjs"),
      },
      {
        role: "tcc-permissions",
        entrySuffix: join("packages", "desktop", "src", "tcc-permissions.ts"),
        outfileSuffix: join("runtime", "desktop", "tcc-permissions.mjs"),
      },
    ];
    for (const spec of expectedEntries) {
      const e = byRole[spec.role];
      assert.ok(e, `plan has ${spec.role} entry`);
      assert.equal(e.entryExists, true, `${spec.role} entry exists`);
      assert.ok(e.entry.endsWith(spec.entrySuffix), e.entry);
      assert.ok(e.outfile.endsWith(spec.outfileSuffix), e.outfile);
      assert.equal(e.format, "esm");
      assert.equal(e.platform, "node");
      assert.deepEqual(e.external, ["*.node"], "*.node addons stay external");
    }
    const nativeNames = plan.nativeCopies.map((c: AnyObj) => c.name).sort();
    assert.deepEqual(nativeNames, ["yoyo_macos.node", "yoyo_native.node", "yoyo_opus.node", "yoyo_win32.node", "yoyo_x11_hid.node"]);
    for (const c of plan.nativeCopies) assert.ok(c.to.endsWith(join("runtime", "native", c.name)), c.to);
    assert.equal(plan.defines["process.env.YOYO_BUNDLED_RUNTIME"] ? '"1"' : "", '"1"');
  });

  it("bundle-runtime.mjs is cross-platform (no shell commands, no cp)", () => {
    const src = read(join(ROOT, "scripts", "bundle-runtime.mjs"));
    assert.ok(!/\bcp\s+-/.test(src) && !src.includes("execSync(\"cp"), "no cp shell-out");
    assert.ok(!src.includes("child_process"), "no child_process shell-outs");
    assert.ok(src.includes("*.node"), "native addons marked external");
    assert.ok(src.includes("esbuild"), "uses esbuild");
    assert.ok(src.includes("--dry-run"), "supports --dry-run");
  });
});

/* ------------------------------------------------------------------ */
/* electron-builder.yml (v13 additions; v12 schema covered by v12 test) */
/* ------------------------------------------------------------------ */

describe("v13 electron-builder.yml: runtime, icons, update feed", () => {
  const yml = read(join(DESKTOP_DIR, "electron-builder.yml"));

  it("ships runtime/agent+server bundles and controller via extraResources", () => {
    assert.ok(!yml.includes("\t"), "YAML must not contain tabs");
    assert.ok(yml.includes("from: runtime/"), "runtime/ shipped");
    assert.ok(yml.includes("to: runtime/"), "runtime/ target");
    assert.ok(yml.includes("to: runtime/native/"), "native addons mirrored into runtime/native");
    assert.ok(yml.includes("from: ../controller/") && yml.includes("to: controller/"));
  });

  it("points each platform at the generated icons", () => {
    assert.ok(yml.includes("icon: build/icon.ico"), "Windows icon.ico");
    assert.ok(yml.includes("icon: build/icon.png"), "macOS/Linux icon.png");
  });

  it("keeps publish disabled by default with a documented generic feed", () => {
    assert.ok(yml.includes("publish: null"), "publish disabled by default (v12 contract)");
    assert.ok(yml.includes("YOYO_UPDATE_URL"), "runtime feed URL documented");
    assert.ok(yml.includes("provider: generic"), "generic provider documented");
  });

  it("documents optional env-driven signing", () => {
    for (const needle of ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID", "notarize"]) {
      assert.ok(yml.includes(needle), `mentions ${needle}`);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Release workflow (v13 additions)                                    */
/* ------------------------------------------------------------------ */

describe("v13 release workflow: bundle, icons, signing, smoke, draft release", () => {
  const wf = read(join(ROOT, ".github", "workflows", "release-desktop.yml"));

  it("runs npm ci, gen-icons and bundle-runtime in every matrix job", () => {
    for (const needle of [
      "npm ci",
      "node scripts/gen-icons.mjs",
      "node scripts/bundle-runtime.mjs",
      "iconutil -c icns",
      "plutil -lint apps/desktop-shell/entitlements.mac.plist",
    ]) {
      assert.ok(wf.includes(needle), `workflow contains: ${needle}`);
    }
  });

  it("passes optional signing secrets and warns when unsigned", () => {
    for (const needle of [
      "CSC_LINK: ${{ secrets.CSC_LINK }}",
      "CSC_KEY_PASSWORD: ${{ secrets.CSC_KEY_PASSWORD }}",
      "APPLE_ID: ${{ secrets.APPLE_ID }}",
      "APPLE_APP_SPECIFIC_PASSWORD: ${{ secrets.APPLE_APP_SPECIFIC_PASSWORD }}",
      "APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}",
      "unsigned build",
    ]) {
      assert.ok(wf.includes(needle), `workflow contains: ${needle}`);
    }
  });

  it("smoke-launches the packaged app and drafts the GitHub Release", () => {
    assert.ok(wf.includes("--smoke"), "smoke step present");
    assert.ok(wf.includes("xvfb-run"), "headless Linux smoke");
    assert.ok(wf.includes("draft: true"), "draft GitHub Release on v* tags");
    assert.ok(wf.includes("startsWith(github.ref, 'refs/tags/v')"));
  });
});

/* ------------------------------------------------------------------ */
/* main.cjs: --smoke + update wiring                                    */
/* ------------------------------------------------------------------ */

describe("v13 main.cjs: smoke mode and update feed", () => {
  const MAIN_PATH = join(DESKTOP_DIR, "main.cjs");
  const src = read(MAIN_PATH);
  const req = createRequire(MAIN_PATH);
  // Load with a minimal electron stub so the module initializes without Electron.
  const electronStub: AnyObj = { app: {}, process: { versions: {} } };
  const origLoad = (req as AnyObj).extensions?.[".cjs"];
  void origLoad;
  let mod: AnyObj;
  if (existsSync(join(ROOT, "apps", "desktop-shell", "node_modules", "electron"))) {
    mod = req(MAIN_PATH);
  } else {
    // Fallback: evaluate the source with `electron` stubbed (same trick as v12 test).
    const cjs = read(MAIN_PATH);
    const m: AnyObj = { exports: {} };
    const fakeRequire: AnyObj = (id: string) => (id === "electron" ? electronStub : req(id));
    fakeRequire.main = undefined;
    new Function("exports", "require", "module", "__filename", "__dirname", cjs)(
      m.exports, fakeRequire, m, MAIN_PATH, DESKTOP_DIR,
    );
    mod = m.exports;
  }

  it("exposes the --smoke flag helpers", () => {
    assert.equal(mod.SMOKE_FLAG, "--smoke");
    assert.equal(mod.hasSmokeFlag(["electron", ".", "--smoke"]), true);
    assert.equal(mod.hasSmokeFlag(["electron", "."]), false);
    assert.equal(mod.hasSmokeFlag(null), false);
    assert.equal(mod.smokeHealthUrl(8787), "http://127.0.0.1:8787/api/health");
    assert.equal(typeof mod.runSmoke, "function");
    assert.equal(typeof mod.pollHealth, "function");
  });

  it("auto-boot branch handles --smoke before creating any window", () => {
    const boot = src.slice(src.indexOf("require.main === module"));
    assert.ok(boot.indexOf("hasSmokeFlag") >= 0 && boot.indexOf("hasSmokeFlag") < boot.indexOf("createDesktopShell"), "--smoke is checked before window creation");
    assert.ok(src.includes("/api/health"), "smoke polls /api/health");
    assert.ok(src.includes("process.exit(0)"), "smoke exits 0 on success");
  });

  it("resolves bundled runtime and desktop helper entries only when packaged (dev unchanged)", () => {
    const bundled = mod.resolveBundledRuntimeEntries({ resourcesPath: "/opt/YoYoRemote/resources" });
    assert.ok(bundled.agentEntry.endsWith(join("runtime", "agent", "index.mjs")), bundled.agentEntry);
    assert.ok(bundled.serverEntry.endsWith(join("runtime", "server", "index.mjs")), bundled.serverEntry);
    assert.deepEqual({ ...mod.resolveBundledRuntimeEntries({}) }, { agentEntry: null, serverEntry: null });

    const desktopBundled = mod.resolveBundledDesktopModules({ resourcesPath: "/opt/YoYoRemote/resources" });
    assert.ok(desktopBundled.autostartEntry.endsWith(join("runtime", "desktop", "autostart.mjs")), desktopBundled.autostartEntry);
    assert.ok(desktopBundled.permissionsEntry.endsWith(join("runtime", "desktop", "tcc-permissions.mjs")), desktopBundled.permissionsEntry);
    assert.deepEqual({ ...mod.resolveBundledDesktopModules({}) }, { autostartEntry: null, permissionsEntry: null });

    // Dev (no resourcesPath): AgentProcessManager still points at repo TS entries.
    const mgr = new mod.AgentProcessManager({ env: {}, logger: { log() {}, error() {}, warn() {} } });
    assert.ok(mgr.agentEntry.endsWith(join("packages", "agent", "src", "index.ts")), mgr.agentEntry);
    assert.ok(mgr.serverEntry.endsWith(join("packages", "server", "src", "index.ts")), mgr.serverEntry);
    const childEnv = mod.buildChildEnv({ env: {}, resourcesPath: "/opt/YoYoRemote/resources" });
    assert.ok(childEnv.YOYO_WEB_ROOT.endsWith(join("resources", "controller")), childEnv.YOYO_WEB_ROOT);
    assert.ok(childEnv.YOYO_NATIVE_DIR.endsWith(join("runtime", "native")), childEnv.YOYO_NATIVE_DIR);
  });

  it("runSmoke verifies bundled desktop helper modules when resourcesPath is provided", async () => {
    const emptyResources = mkdtempSync(join(tmpdir(), "yoyo-smoke-missing-"));
    const fakeManager = { _env: {}, startAll() {}, async stopAll() {} };
    const okFetch = async () => ({ status: 200, json: async () => ({ ok: true, service: "yoyoremote" }) });
    try {
      await assert.rejects(
        () => mod.runSmoke({ resourcesPath: emptyResources, agentManager: fakeManager, fetchImpl: okFetch }),
        /missing bundled desktop/,
      );
    } finally {
      rmSync(emptyResources, { recursive: true, force: true });
    }

    const tmpResources = mkdtempSync(join(tmpdir(), "yoyo-smoke-ok-"));
    try {
      const { bundleRuntime } = await import("../scripts/bundle-runtime.mjs");
      await bundleRuntime({ outDir: join(tmpResources, "runtime"), skipNative: true });
      const res = await mod.runSmoke({
        resourcesPath: tmpResources,
        agentManager: fakeManager,
        fetchImpl: okFetch,
        deadlineMs: 2000,
        intervalMs: 10,
      });
      assert.equal(res.ok, true);
      assert.equal(res.desktopModules?.autostart, true);
      assert.equal(res.desktopModules?.permissions, true);
    } finally {
      rmSync(tmpResources, { recursive: true, force: true });
    }
  });

  it("update feed config is honest when YOYO_UPDATE_URL is unset", () => {
    assert.deepEqual({ ...mod.buildUpdateFeedConfig({ env: {} }) }, { configured: false, provider: "generic", url: "", channel: "latest" });
    const on = mod.buildUpdateFeedConfig({ env: { YOYO_UPDATE_URL: "https://updates.example.com/yoyoremote/" } });
    assert.equal(on.configured, true);
    assert.equal(on.url, "https://updates.example.com/yoyoremote/");
    assert.ok(src.includes("electron-updater"), "electron-updater wired");
    assert.ok(src.includes("no-update-feed-configured"), "honest no-feed reason preserved");
  });

  it("pollHealth succeeds on {ok:true} and fails on timeout (fake fetch)", async () => {
    const okFetch = async () => ({ status: 200, json: async () => ({ ok: true, service: "yoyoremote" }) });
    const res = await mod.pollHealth("http://127.0.0.1:9/api/health", { fetchImpl: okFetch, deadlineMs: 2000, intervalMs: 10 });
    assert.equal(res.ok, true);
    const badFetch = async () => ({ status: 503, json: async () => ({}) });
    await assert.rejects(
      () => mod.pollHealth("http://127.0.0.1:9/api/health", { fetchImpl: badFetch, deadlineMs: 60, intervalMs: 10 }),
      /503/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* Entitlements + docs + package.json                                  */
/* ------------------------------------------------------------------ */

describe("v13 entitlements, docs and manifest", () => {
  it("committed entitlements.mac.plist covers hardened-runtime needs", () => {
    const plist = read(join(DESKTOP_DIR, "entitlements.mac.plist"));
    for (const needle of [
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-library-validation",
      "com.apple.security.network.client",
      "com.apple.security.network.server",
      "com.apple.security.device.audio-input",
    ]) {
      assert.ok(plist.includes(needle), `entitlements contain ${needle}`);
    }
    const builder = read(join(DESKTOP_DIR, "electron-builder.yml"));
    assert.ok(builder.includes("NSScreenCaptureDescription"), "screen-capture usage string");
  });

  it("docs/release/RELEASE.md and SIGNING.md exist and cover the pipeline", () => {
    const release = read(join(ROOT, "docs", "release", "RELEASE.md"));
    const signing = read(join(ROOT, "docs", "release", "SIGNING.md"));
    for (const needle of ["dist:win", "dist:mac", "dist:linux", "--smoke", "YOYO_UPDATE_URL", "bundle-runtime", "gen-icons"]) {
      assert.ok(release.includes(needle), `RELEASE.md mentions ${needle}`);
    }
    for (const needle of ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID", "notar"]) {
      assert.ok(signing.includes(needle), `SIGNING.md mentions ${needle}`);
    }
  });

  it("desktop-shell package.json wires esbuild/electron-updater and scripts", () => {
    const pkg = JSON.parse(read(join(DESKTOP_DIR, "package.json")));
    assert.match(pkg.devDependencies.esbuild, /^\^?\d+\.\d+\.\d+$/, "esbuild pinned");
    assert.match(pkg.dependencies["electron-updater"], /^\^?\d+\.\d+\.\d+$/, "electron-updater pinned in runtime dependencies");
    assert.equal(pkg.devDependencies["electron-updater"], undefined, "electron-updater removed from devDependencies");
    assert.ok(pkg.scripts["bundle:runtime"].includes("bundle-runtime.mjs"));
    assert.ok(pkg.scripts["gen:icons"].includes("gen-icons.mjs"));
    assert.ok(pkg.scripts.smoke.includes("--smoke"));
    // v12 contract preserved:
    for (const s of ["dist:win", "dist:mac", "dist:linux"]) assert.ok(pkg.scripts[s].includes("--publish never"), s);
  });
});

/* ------------------------------------------------------------------ */
/* Native dir redirect (packages/agent/src/index.ts)                   */
/* ------------------------------------------------------------------ */

describe("v13 agent installNativeDirRedirect: Module._resolveFilename patching", () => {
  it("patches Module._resolveFilename idempotently and redirects every KNOWN_NATIVE_ADDONS entry", () => {
    const nativeDir = mkdtempSync(join(tmpdir(), "yoyo-native-redirect-"));
    const knownAddons = [
      "yoyo_native.node",
      "yoyo_opus.node",
      "yoyo_x11_hid.node",
      "yoyo_win32.node",
      "yoyo_macos.node",
    ];
    try {
      // Create 4 of the 5 addons so we also test fallback when an addon is absent.
      for (const name of knownAddons.slice(0, 4)) {
        writeFileSync(join(nativeDir, name), "");
      }

      const script = `
        import { Module, createRequire } from "node:module";
        const mod = await import("./packages/agent/src/index.ts");
        const req = createRequire(import.meta.url);
        const fnAfterInit = Module._resolveFilename;
        const flagged = Boolean(fnAfterInit && fnAfterInit.__yoyoNativeDirRedirect);
        // Repeated call must remain idempotent.
        mod.installNativeDirRedirect(process.env.YOYO_NATIVE_DIR);
        const idempotent = Module._resolveFilename === fnAfterInit;
        const resolved = {};
        for (const name of ${JSON.stringify(knownAddons.slice(0, 4))}) {
          resolved[name] = req.resolve("/nonexistent/build/" + name);
        }
        let missingThrew = false;
        try {
          req.resolve("/nonexistent/build/yoyo_macos.node");
        } catch {
          missingThrew = true;
        }
        // Normal module resolution still works.
        const normalResolved = req.resolve("./package.json");
        console.log(JSON.stringify({ flagged, idempotent, resolved, missingThrew, normalResolved }));
        process.exit(0);
      `;

      const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: ROOT,
        env: { ...process.env, YOYO_NATIVE_DIR: nativeDir },
        encoding: "utf8",
        timeout: 30_000,
      });
      const jsonLine = out.trim().split(/\r?\n/).pop() ?? "";
      const res = JSON.parse(jsonLine) as {
        flagged: boolean;
        idempotent: boolean;
        resolved: Record<string, string>;
        missingThrew: boolean;
        normalResolved: string;
      };

      assert.equal(res.flagged, true, "Module._resolveFilename should carry __yoyoNativeDirRedirect");
      assert.equal(res.idempotent, true, "repeated installNativeDirRedirect calls should be idempotent");
      for (const name of knownAddons.slice(0, 4)) {
        assert.equal(res.resolved[name], join(nativeDir, name), `redirects ${name} to YOYO_NATIVE_DIR`);
      }
      assert.equal(res.missingThrew, true, "falls back to original resolver when addon is absent in YOYO_NATIVE_DIR");
      assert.ok(res.normalResolved.endsWith("package.json"), "normal resolution remains intact");
    } finally {
      rmSync(nativeDir, { recursive: true, force: true });
    }
  });

  it("leaves Module._resolveFilename untouched when YOYO_NATIVE_DIR is unset", () => {
    const script = `
      import { Module } from "node:module";
      await import("./packages/agent/src/index.ts");
      console.log(JSON.stringify({ flagged: Boolean(Module._resolveFilename && Module._resolveFilename.__yoyoNativeDirRedirect) }));
      process.exit(0);
    `;
    const env = { ...process.env };
    delete env.YOYO_NATIVE_DIR;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: ROOT,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
    const jsonLine = out.trim().split(/\r?\n/).pop() ?? "";
    const res = JSON.parse(jsonLine) as { flagged: boolean };
    assert.equal(res.flagged, false, "should not patch Module._resolveFilename when YOYO_NATIVE_DIR is unset");
  });
});
