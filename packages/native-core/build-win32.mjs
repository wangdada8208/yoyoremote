#!/usr/bin/env node
// Build the YoYoRemote Win32 native addon (`build/yoyo_win32.node`) from
// `src/win_capture_hid.c` — real DXGI Desktop Duplication capture with a
// seamless GDI BitBlt/GetDIBits fallback, SendInput/SendSAS injection,
// WDA_EXCLUDEFROMCAPTURE privacy curtain, WASAPI host mute, PrintWindow
// single-window capture and ChangeDisplaySettingsExW display modes.
//
// Compiler discovery (Windows only):
//   1. MSVC `cl.exe` (via PATH, or vswhere -> VsDevCmd environment), linked
//      against the official `node.lib` import library with delay-load for
//      dxgi.dll/d3d11.dll so the addon still loads on Session-0/RDP hosts.
//   2. MinGW-w64 `gcc.exe` (via PATH or `CC`), which links the Win32 import
//      libraries directly; N-API symbols resolve from the host process.
//
// Node-API headers + `node.lib` are discovered from the running Node
// install (`<prefix>/include/node`, `node.lib` beside the exe) and from the
// node-gyp cache (`%LOCALAPPDATA%/node-gyp/<version>/...`), overridable via
// NODE_INCLUDE_DIR / NODE_LIB env vars.
//
// On non-Windows hosts the script prints a clear skip notice and exits 0 so
// cross-platform CI stays clean (the TS wrapper in win32.ts then reports
// the addon as unavailable). `--dry-run` prints the resolved build plan as
// JSON without invoking a compiler — handy for verifying discovery in CI.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // packages/native-core
export const WIN32_SOURCE = join(here, "src", "win_capture_hid.c");
export const WIN32_OUT_DIR = join(here, "build");
export const WIN32_OUT_FILE = join(WIN32_OUT_DIR, "yoyo_win32.node");

function warn(msg) {
  console.warn(`[@yoyoremote/native-core/win32] ${msg}`);
}
function log(msg) {
  console.log(`[@yoyoremote/native-core/win32] ${msg}`);
}

/** Return true when strict CI mode is requested (--strict or CI=true/1). */
export function isStrictMode(argv = process.argv, env = process.env) {
  return argv.includes("--strict") || env.CI === "true" || env.CI === "1";
}

/** Candidate directories that may contain `node_api.h`. */
export function candidateIncludeDirs(env = process.env, execPath = process.execPath) {
  const dirs = [];
  if (env.NODE_INCLUDE_DIR) dirs.push(env.NODE_INCLUDE_DIR);
  dirs.push(join(dirname(dirname(execPath)), "include", "node"));
  const version = process.versions?.node;
  if (version) {
    if (env.LOCALAPPDATA) {
      dirs.push(join(env.LOCALAPPDATA, "node-gyp", "Cache", version, "include", "node"));
      dirs.push(join(env.LOCALAPPDATA, "node-gyp", version, "include", "node"));
    }
    dirs.push(join(homedir(), ".cache", "node-gyp", version, "include", "node"));
    dirs.push(join(homedir(), "AppData", "Local", "node-gyp", "Cache", version, "include", "node"));
    dirs.push(join(homedir(), "AppData", "Local", "node-gyp", version, "include", "node"));
  }
  return [...new Set(dirs)];
}

/** First directory (from candidates) that actually contains node_api.h. */
export function findNodeApiHeader(env = process.env, execPath = process.execPath) {
  for (const dir of candidateIncludeDirs(env, execPath)) {
    if (existsSync(join(dir, "node_api.h"))) return dir;
  }
  return null;
}

/** Locate the MSVC import library for the Node-API symbols. */
export function findNodeLib(env = process.env, execPath = process.execPath, includeDir = null) {
  const candidates = [];
  const archDir = process.arch === "arm64" ? "arm64" : process.arch === "ia32" ? "x86" : "x64";
  if (env.NODE_LIB) candidates.push(env.NODE_LIB);
  const exeDir = dirname(execPath);
  candidates.push(join(exeDir, "node.lib"));
  candidates.push(join(exeDir, "lib", "node.lib"));
  if (includeDir) {
    candidates.push(join(dirname(dirname(includeDir)), "node.lib"));
    candidates.push(join(includeDir, "..", "..", archDir, "node.lib"));
    candidates.push(join(includeDir, "..", "..", "x64", "node.lib"));
  }
  const version = process.versions?.node;
  if (version) {
    if (env.LOCALAPPDATA) {
      candidates.push(join(env.LOCALAPPDATA, "node-gyp", "Cache", version, archDir, "node.lib"));
      candidates.push(join(env.LOCALAPPDATA, "node-gyp", "Cache", version, "x64", "node.lib"));
      candidates.push(join(env.LOCALAPPDATA, "node-gyp", version, archDir, "node.lib"));
      candidates.push(join(env.LOCALAPPDATA, "node-gyp", version, "x64", "node.lib"));
      candidates.push(join(env.LOCALAPPDATA, "node-gyp", version, "include", "node", "node.lib"));
    }
    candidates.push(join(homedir(), "AppData", "Local", "node-gyp", "Cache", version, archDir, "node.lib"));
    candidates.push(join(homedir(), ".cache", "node-gyp", version, archDir, "node.lib"));
    candidates.push(join(homedir(), ".cache", "node-gyp", version, "x64", "node.lib"));
  }
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

function whereFirst(cmd) {
  const res = spawnSync(process.platform === "win32" ? "where.exe" : "which", [cmd], { encoding: "utf8" });
  if (res.status !== 0 || !res.stdout) return null;
  const line = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return line || null;
}

/** Discover VS installation via vswhere (enterprise/community/professional). */
export function findVisualStudio() {
  const vswhere = join(
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    "Microsoft Visual Studio", "Installer", "vswhere.exe",
  );
  if (!existsSync(vswhere)) return null;
  const res = spawnSync(
    vswhere,
    ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
     "-property", "installationPath"],
    { encoding: "utf8" },
  );
  const root = (res.stdout || "").trim().split(/\r?\n/)[0];
  return root || null;
}

/**
 * Discover a C compiler: prefer MSVC cl.exe (PATH or VS install), else
 * MinGW gcc.exe (PATH or CC). Returns {kind: "msvc"|"mingw"|null, path}.
 */
export function findCompiler(env = process.env) {
  if (env.CC) {
    const isCl = /(^|[\\/])cl(\.exe)?$/i.test(env.CC);
    return { kind: isCl ? "msvc" : "mingw", path: env.CC };
  }
  const cl = whereFirst("cl.exe") || whereFirst("cl");
  if (cl) return { kind: "msvc", path: cl };
  const vs = findVisualStudio();
  if (vs) {
    const toolsDir = join(vs, "VC", "Tools", "MSVC");
    if (existsSync(toolsDir)) {
      const found = findNewestCl(toolsDir);
      if (found) return { kind: "msvc", path: found };
    }
  }
  const gcc = whereFirst("gcc.exe") || whereFirst("gcc");
  if (gcc) return { kind: "mingw", path: gcc };
  return { kind: null, path: null };
}

function findNewestCl(toolsDir) {
  // Synchronous shallow walk: <tools>/<version>/bin/Hostx64/x64/cl.exe,
  // picking the lexicographically newest toolset directory.
  let versions = [];
  try { versions = readdirSync(toolsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return null; }
  for (let i = versions.length - 1; i >= 0; i--) {
    const cl = join(toolsDir, versions[i], "bin", "Hostx64", process.arch === "arm64" ? "arm64" : "x64", "cl.exe");
    if (existsSync(cl)) return cl;
    const clFallback = join(toolsDir, versions[i], "bin", "Hostx64", "x64", "cl.exe");
    if (existsSync(clFallback)) return clFallback;
  }
  return null;
}
export { findNewestCl };

/** Build the argv for the chosen compiler kind. */
export function compilerArgs(kind, { includeDir, nodeLib, source, outFile }) {
  if (kind === "msvc") {
    const args = [
      "/nologo", "/O2", "/MD", "/TC", "/std:c11", "/W3",
      "/DWIN32", "/D_WINDOWS", "/DNODE_GYP_MODULE_NAME=yoyo_win32",
      `/I${includeDir}`, source, "/LD",
      `/Fe:${outFile}`,
      "/link",
    ];
    if (nodeLib) args.push(`/LIBPATH:${dirname(nodeLib)}`, "node.lib");
    args.push(
      "user32.lib", "gdi32.lib", "ole32.lib", "uuid.lib",
      "dxgi.lib", "d3d11.lib", "dwmapi.lib",
      "/DELAYLOAD:dxgi.dll", "/DELAYLOAD:d3d11.dll", "delayimp.lib",
    );
    return args;
  }
  // MinGW-w64 gcc: link Win32 import libs directly. The Node-API symbols
  // are resolved from the host node process at load time (standard N-API
  // MinGW practice when no MinGW import lib for node is present); if a
  // libnode is discovered, link it too.
  const args = [
    "-O2", "-std=c11", "-Wall", "-Wextra", "-shared",
    "-DWIN32", "-DNODE_GYP_MODULE_NAME=yoyo_win32",
    `-I${includeDir}`, source, "-o", outFile,
    "-luser32", "-lgdi32", "-lole32", "-luuid", "-ldxgi", "-ld3d11", "-ldwmapi",
  ];
  if (nodeLib) args.push(`-L${dirname(nodeLib)}`, "-lnode");
  return args;
}

/**
 * Resolve the full build plan without compiling.
 * @returns {{platform:string, isWindows:boolean, includeDir:string|null,
 *   nodeLib:string|null, compiler:{kind:string|null,path:string|null},
 *   source:string, outFile:string, args:string[], canBuild:boolean}}
 */
export function planBuild(env = process.env, platform = process.platform, execPath = process.execPath) {
  const isWindows = platform === "win32";
  const includeDir = findNodeApiHeader(env, execPath);
  const compiler = findCompiler(env);
  const nodeLib = findNodeLib(env, execPath, includeDir);
  const canBuild = isWindows && Boolean(includeDir) && Boolean(compiler.kind) && existsSync(WIN32_SOURCE);
  const args = compiler.kind && includeDir
    ? compilerArgs(compiler.kind, { includeDir, nodeLib, source: WIN32_SOURCE, outFile: WIN32_OUT_FILE })
    : [];
  return {
    platform,
    isWindows,
    includeDir,
    nodeLib,
    compiler,
    source: WIN32_SOURCE,
    outFile: WIN32_OUT_FILE,
    args,
    canBuild,
  };
}

/**
 * Build yoyo_win32.node. On non-Windows hosts this always skips gracefully
 * (even in strict/CI mode). On Windows hosts, missing prerequisites or spawn
 * errors skip in local mode and fail in strict mode (--strict or CI=true).
 * @returns {{status:"built"|"skipped"|"failed", reason?:string, plan:object}}
 */
export function buildWin32Addon({
  dryRun = false,
  strict = isStrictMode(),
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  spawn = spawnSync,
  plan: planOverride,
} = {}) {
  const plan = planOverride ?? planBuild(env, platform, execPath);
  if (!plan.isWindows) {
    return { status: "skipped", reason: `non-Windows host (${plan.platform}); yoyo_win32.node builds on win32 only`, plan };
  }
  if (dryRun) return { status: "skipped", reason: "dry-run: compiler not invoked", plan };
  const failOrSkip = strict ? "failed" : "skipped";
  if (!existsSync(plan.source)) {
    return { status: failOrSkip, reason: `C source missing at ${plan.source}`, plan };
  }
  if (!plan.includeDir) {
    return { status: failOrSkip, reason: "node_api.h not found (set NODE_INCLUDE_DIR or install via node-gyp)", plan };
  }
  if (!plan.compiler.kind) {
    return { status: failOrSkip, reason: "no MSVC cl.exe or MinGW gcc.exe found on PATH (set CC)", plan };
  }

  mkdirSync(WIN32_OUT_DIR, { recursive: true });
  const cmd = plan.compiler.path;
  log(`${cmd} ${plan.args.join(" ")}`);
  const res = spawn(cmd, plan.args, { stdio: "inherit", shell: false });
  if (res.error) {
    warn(`failed to spawn ${cmd} (${res.error.message}); ${strict ? "failing (strict mode)" : "skipping (win32 capture will be unavailable)"}.`);
    return { status: failOrSkip, reason: `spawn failed: ${res.error.message}`, plan };
  }
  if (res.status !== 0) {
    warn(`compiler exited with status ${res.status}; yoyo_win32.node not built.`);
    return { status: "failed", reason: `compiler exit ${res.status}`, plan };
  }
  log(`built ${plan.outFile}`);
  return { status: "built", plan };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const dryRun = process.argv.includes("--dry-run") || process.argv.includes("--dry_run");
  if (dryRun) {
    console.log(JSON.stringify(planBuild(), null, 2));
    process.exit(0);
  }
  const strict = isStrictMode(process.argv, process.env);
  const result = buildWin32Addon({ strict });
  if (result.status === "skipped") {
    log(`skipping native Win32 build: ${result.reason}`);
    process.exit(0);
  }
  if (result.status === "failed") {
    warn(`native Win32 build failed: ${result.reason}`);
    process.exit(1);
  }
  process.exit(0);
}
