#!/usr/bin/env node
// Build the YoYoRemote macOS native addon:
//   clang -ObjC -O3 -fPIC -shared -undefined dynamic_lookup \
//     -I<node-include> src/mac_capture_hid.m -o build/yoyo_macos.node \
//     -framework CoreGraphics -framework CoreFoundation \
//     -framework ApplicationServices -framework AppKit \
//     -framework CoreAudio -framework AudioToolbox
//
// Node include dir auto-discovery (first with node_api.h wins):
//   1. $NODE_INCLUDE_DIR
//   2. join(dirname(dirname(process.execPath)), "include", "node")
//   3. ~/.cache/node-gyp/<version>/include/node
//   4. /opt/homebrew/include/node, /usr/local/include/node,
//      /usr/include/node
//
// On non-macOS this cleanly skips (exit 0) so cross-platform install
// hooks never hard-fail; the TS wrapper in macos.ts then reports the
// addon as unavailable.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";

export const FRAMEWORKS = [
  "CoreGraphics",
  "CoreFoundation",
  "ApplicationServices",
  "AppKit",
  "CoreAudio",
  "AudioToolbox",
];

/** Frameworks linked weakly so yoyo_macos.node still loads on macOS < 13. */
export const WEAK_FRAMEWORKS = [
  "ScreenCaptureKit",
  "CoreMedia",
];

const here = dirname(fileURLToPath(import.meta.url)); // packages/native-core
const outDir = join(here, "build");
const outFile = join(outDir, "yoyo_macos.node");
const source = join(here, "src", "mac_capture_hid.m");

function warn(msg) {
  console.warn(`[@yoyoremote/native-core] ${msg}`);
}

/** Return true when strict CI mode is requested (--strict or CI=true/1). */
export function isStrictMode(argv = process.argv, env = process.env) {
  return argv.includes("--strict") || env.CI === "true" || env.CI === "1";
}

export function findNodeIncludeDir(env = process.env, execPath = process.execPath) {
  const nodeVer = process.versions?.node ?? process.version.replace(/^v/, "");
  const candidates = [
    env.NODE_INCLUDE_DIR ?? "",
    join(dirname(dirname(execPath)), "include", "node"),
    join(homedir(), "Library", "Caches", "node-gyp", nodeVer, "include", "node"),
    join(homedir(), ".cache", "node-gyp", nodeVer, "include", "node"),
    join(homedir(), ".cache", "node-gyp", process.version, "include", "node"),
    "/opt/homebrew/include/node",
    "/usr/local/include/node",
    "/usr/include/node",
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, "node_api.h"))) return dir;
  }
  return candidates[1] ?? candidates[0] ?? "";
}

export function buildArgs(includeDir) {
  return [
    "-ObjC",
    "-O3",
    "-fPIC",
    "-shared",
    "-undefined",
    "dynamic_lookup",
    `-I${includeDir}`,
    source,
    "-o",
    outFile,
    ...FRAMEWORKS.flatMap((f) => ["-framework", f]),
    ...WEAK_FRAMEWORKS.flatMap((f) => ["-weak_framework", f]),
  ];
}

export function main({
  strict = isStrictMode(),
  platform,
  env = process.env,
  execPath = process.execPath,
  spawn = spawnSync,
  includeDir: includeDirOverride,
  sourcePath = source,
} = {}) {
  const effectivePlatform = platform ?? process.platform;
  if (platform !== undefined ? platform !== "darwin" : process.platform !== "darwin") {
    console.log(
      `[@yoyoremote/native-core] yoyo_macos.node is macOS-only (platform=${effectivePlatform}); skipping build.`,
    );
    return 0;
  }
  const includeDir = includeDirOverride ?? findNodeIncludeDir(env, execPath);
  if (!includeDir || !existsSync(join(includeDir, "node_api.h"))) {
    warn(`Node-API headers not found under ${includeDir || "<none>"}; ${strict ? "failing (strict mode)" : "skipping macOS build"}.`);
    return strict ? 1 : 0;
  }
  if (!existsSync(sourcePath)) {
    warn(`macOS source missing at ${sourcePath}; ${strict ? "failing (strict mode)" : "skipping macOS build"}.`);
    return strict ? 1 : 0;
  }
  mkdirSync(outDir, { recursive: true });
  const clang = env.CC || "clang";
  const args = buildArgs(includeDir);
  console.log(`[@yoyoremote/native-core] ${clang} ${args.join(" ")}`);
  const res = spawn(clang, args, { stdio: "inherit" });
  if (res.error) {
    warn(`failed to spawn ${clang} (${res.error.message}); ${strict ? "failing (strict mode)" : "skipping macOS build"}.`);
    return strict ? 1 : 0;
  }
  if (res.status !== 0) {
    warn(`clang exited with status ${res.status}; ${strict ? "failing (strict mode)" : "skipping macOS build"}.`);
    return strict ? 1 : 0;
  }
  console.log(`[@yoyoremote/native-core] built ${outFile}`);
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) process.exit(main());
