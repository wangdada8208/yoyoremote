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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

export function findNodeIncludeDir() {
  const candidates = [
    process.env.NODE_INCLUDE_DIR ?? "",
    join(dirname(dirname(process.execPath)), "include", "node"),
    join(homedir(), ".cache", "node-gyp", process.version, "include", "node"),
    "/opt/homebrew/include/node",
    "/usr/local/include/node",
    "/usr/include/node",
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, "node_api.h"))) return dir;
  }
  return candidates[1];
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

export function main() {
  if (process.platform !== "darwin") {
    console.log(
      `[@yoyoremote/native-core] yoyo_macos.node is macOS-only (platform=${process.platform}); skipping build.`,
    );
    return 0;
  }
  const includeDir = findNodeIncludeDir();
  if (!existsSync(join(includeDir, "node_api.h"))) {
    warn(`Node-API headers not found under ${includeDir}; skipping macOS build.`);
    return 0;
  }
  if (!existsSync(source)) {
    warn(`macOS source missing at ${source}; skipping macOS build.`);
    return 0;
  }
  mkdirSync(outDir, { recursive: true });
  const clang = process.env.CC || "clang";
  const args = buildArgs(includeDir);
  console.log(`[@yoyoremote/native-core] ${clang} ${args.join(" ")}`);
  const res = spawnSync(clang, args, { stdio: "inherit" });
  if (res.error) {
    warn(`failed to spawn ${clang} (${res.error.message}); skipping macOS build.`);
    return 0;
  }
  if (res.status !== 0) {
    warn(`clang exited with status ${res.status}; skipping macOS build.`);
    return 0;
  }
  console.log(`[@yoyoremote/native-core] built ${outFile}`);
  return 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) process.exit(main());
