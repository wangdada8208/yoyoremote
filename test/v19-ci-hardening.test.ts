import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildWin32Addon,
  candidateIncludeDirs,
  isStrictMode as isWin32Strict,
  WIN32_SOURCE,
  WIN32_OUT_FILE,
} from "../packages/native-core/build-win32.mjs";
import {
  isStrictMode as isMacosStrict,
  main as runMacosBuild,
} from "../packages/native-core/build-macos.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

describe("native build scripts strict mode", () => {
  it("detects strict mode from --strict or CI=true/1", () => {
    assert.equal(isWin32Strict(["node", "build-win32.mjs", "--strict"], {}), true);
    assert.equal(isWin32Strict(["node", "build-win32.mjs"], { CI: "true" }), true);
    assert.equal(isWin32Strict(["node", "build-win32.mjs"], { CI: "1" }), true);
    assert.equal(isWin32Strict(["node", "build-win32.mjs"], {}), false);

    assert.equal(isMacosStrict(["node", "build-macos.mjs", "--strict"], {}), true);
    assert.equal(isMacosStrict(["node", "build-macos.mjs"], { CI: "true" }), true);
    assert.equal(isMacosStrict(["node", "build-macos.mjs"], { CI: "1" }), true);
    assert.equal(isMacosStrict(["node", "build-macos.mjs"], {}), false);
  });

  it("build-win32 skips gracefully on non-Windows even when strict=true", () => {
    const res = buildWin32Addon({ strict: true, platform: "linux", env: {} });
    assert.equal(res.status, "skipped");
  });

  it("build-win32 fails on Windows in strict mode when headers/compiler/spawn fail", () => {
    const basePlan = {
      platform: "win32",
      isWindows: true,
      includeDir: null as string | null,
      nodeLib: null as string | null,
      compiler: { kind: "msvc" as string | null, path: "cl.exe" as string | null },
      source: WIN32_SOURCE,
      outFile: WIN32_OUT_FILE,
      args: [],
      canBuild: false,
    };

    // Missing node_api.h: strict -> failed, non-strict -> skipped
    assert.equal(buildWin32Addon({ strict: true, plan: basePlan }).status, "failed");
    assert.equal(buildWin32Addon({ strict: false, plan: basePlan }).status, "skipped");

    // Missing compiler: strict -> failed, non-strict -> skipped
    const noCompilerPlan = { ...basePlan, includeDir: "/fake/include", compiler: { kind: null, path: null } };
    assert.equal(buildWin32Addon({ strict: true, plan: noCompilerPlan }).status, "failed");
    assert.equal(buildWin32Addon({ strict: false, plan: noCompilerPlan }).status, "skipped");

    // Spawn error: strict -> failed, non-strict -> skipped
    const readyPlan = { ...basePlan, includeDir: "/fake/include" };
    const spawnErr = () => ({ error: new Error("ENOENT"), status: null });
    assert.equal(buildWin32Addon({ strict: true, plan: readyPlan, spawn: spawnErr }).status, "failed");
    assert.equal(buildWin32Addon({ strict: false, plan: readyPlan, spawn: spawnErr }).status, "skipped");

    // Compiler non-zero exit: always failed
    const compileFail = () => ({ error: undefined, status: 2 });
    assert.equal(buildWin32Addon({ strict: true, plan: readyPlan, spawn: compileFail }).status, "failed");
  });

  it("build-win32 includes node-gyp Cache header directory for LOCALAPPDATA", () => {
    const dirs = candidateIncludeDirs({ LOCALAPPDATA: "C:\\Users\\ci\\AppData\\Local" });
    assert.ok(
      dirs.some((d: string) => d.includes("node-gyp") && d.includes("Cache") && d.endsWith(join("include", "node"))),
      `expected node-gyp Cache include path in ${JSON.stringify(dirs)}`,
    );
  });

  it("build-macos skips gracefully on non-macOS even when strict=true", () => {
    const rc = runMacosBuild({ strict: true, platform: "linux", env: {} });
    assert.equal(rc, 0);
  });

  it("build-macos fails on macOS in strict mode when headers missing or clang fails", () => {
    // Missing headers
    assert.equal(runMacosBuild({ strict: true, platform: "darwin", includeDir: "/nonexistent/node/inc" }), 1);
    assert.equal(runMacosBuild({ strict: false, platform: "darwin", includeDir: "/nonexistent/node/inc" }), 0);

    // Non-zero clang exit (use a real directory containing node_api.h via process.execPath if present, else source check)
    const rcMissingSrcStrict = runMacosBuild({
      strict: true,
      platform: "darwin",
      includeDir: dirname(WIN32_SOURCE), // doesn't have node_api.h -> still tests strict=1
      sourcePath: "/nonexistent/mac_capture_hid.m",
    });
    assert.equal(rcMissingSrcStrict, 1);

    // Spawn failure when headers exist (test with real Node include dir if installed)
    const nodeInc = join(dirname(dirname(process.execPath)), "include", "node");
    const spawnFail = () => ({ error: undefined, status: 1 });
    assert.equal(
      runMacosBuild({ strict: true, platform: "darwin", includeDir: nodeInc, spawn: spawnFail }),
      1,
    );
    assert.equal(
      runMacosBuild({ strict: false, platform: "darwin", includeDir: nodeInc, spawn: spawnFail }),
      0,
    );
  });
});

describe("CI & release workflow hardening contracts", () => {
  it("tsconfig.json is configured for Node 22 ESM typechecking without emit", () => {
    const tsconfig = JSON.parse(readFileSync(join(repoRoot, "tsconfig.json"), "utf8"));
    assert.equal(tsconfig.compilerOptions.noEmit, true);
    assert.equal(tsconfig.compilerOptions.allowImportingTsExtensions, true);
    assert.equal(tsconfig.compilerOptions.erasableSyntaxOnly, true);
    assert.equal(tsconfig.compilerOptions.module, "NodeNext");
    assert.equal(tsconfig.compilerOptions.moduleResolution, "NodeNext");
  });

  it("package.json exposes typecheck and bundle:runtime:check scripts", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    assert.equal(pkg.scripts.typecheck, "tsc --noEmit");
    assert.ok(pkg.scripts["bundle:runtime:check"]?.includes("bundle-runtime.mjs"));
    assert.ok(pkg.scripts["bundle:runtime:check"]?.includes("--skip-native"));
    assert.ok(pkg.devDependencies.typescript);
    assert.ok(pkg.devDependencies["@types/node"]);
  });

  it("ci.yml runs typecheck, runtime bundle check, and Windows/macOS native-compile matrix", () => {
    const yml = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    assert.ok(yml.includes("npm run typecheck"));
    assert.ok(yml.includes("npm run bundle:runtime:check"));
    assert.ok(!yml.includes("electron-builder"), "PR CI must not invoke electron-builder");
    assert.ok(yml.includes("native-compile:"));
    assert.ok(yml.includes("windows-latest"));
    assert.ok(yml.includes("macos-15"));
    assert.ok(yml.includes("build:native:win32"));
    assert.ok(yml.includes("build:native:macos"));
    assert.ok(yml.includes("--strict"));
    assert.ok(yml.includes("packages/native-core/build/yoyo_win32.node"));
    assert.ok(yml.includes("packages/native-core/build/yoyo_macos.node"));
  });

  it("release-desktop.yml runs --smoke on macOS instead of skipping matrix.platform != 'mac'", () => {
    const yml = readFileSync(join(repoRoot, ".github", "workflows", "release-desktop.yml"), "utf8");
    assert.ok(!yml.includes("if: matrix.platform != 'mac'"), "macOS smoke check must not be unconditionally skipped");
    assert.ok(yml.includes(".app/Contents/MacOS/YoYoRemote"));
    assert.ok(yml.includes("arch -x86_64"));
    assert.ok(yml.includes('echo "smoke OK ($PLATFORM)"'));
  });
});
