#!/usr/bin/env node
// Build the YoYoRemote native Node-API addon:
//   gcc -O3 -fPIC -shared -Wall -Wextra -I<node-include> \
//       src/simd_core.c src/addon.c -o build/yoyo_native.node
//
// Node include dir is derived from the running interpreter:
//   join(dirname(dirname(process.execPath)), "include", "node")
// matching `$(dirname $(dirname $(node -p process.execPath)))/include/node`.
//
// On failure (no gcc / no headers, e.g. another OS) the script warns
// and exits 0 so `npm run build` never hard-fails installs — the TS
// wrapper in index.ts then serves the byte-identical JS fallback.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // packages/native-core
const includeDir = join(dirname(dirname(process.execPath)), "include", "node");
const nodeApiHeader = join(includeDir, "node_api.h");
const outDir = join(here, "build");
const outFile = join(outDir, "yoyo_native.node");
const simdCore = join(here, "src", "simd_core.c");
const addon = join(here, "src", "addon.c");

function warn(msg) {
  console.warn(`[@yoyoremote/native-core] ${msg}`);
}

if (!existsSync(nodeApiHeader)) {
  warn(`Node-API headers not found at ${nodeApiHeader}; skipping native build (JS fallback will be used).`);
  process.exit(0);
}
if (!existsSync(simdCore) || !existsSync(addon)) {
  warn(`C sources missing (expected ${simdCore} and ${addon}); skipping native build.`);
  process.exit(0);
}

mkdirSync(outDir, { recursive: true });

const cc = process.env.CC || "gcc";
const tmpOut = `${outFile}.${process.pid}.${Date.now()}.tmp`;
const args = [
  "-O3",
  "-fPIC",
  "-shared",
  ...(process.platform === "darwin" ? ["-undefined", "dynamic_lookup"] : []),
  "-std=c11",
  "-Wall",
  "-Wextra",
  `-I${includeDir}`,
  simdCore,
  addon,
  "-o",
  tmpOut,
];
if (process.platform === "win32") {
  const nodeLib = process.env.NODE_LIB
    || [
      join(dirname(dirname(includeDir)), "x64", "node.lib"),
      join(dirname(process.execPath), "node.lib"),
    ].find((p) => existsSync(p));
  if (nodeLib) {
    args.push(`-L${dirname(nodeLib)}`, "-lnode");
  }
}

console.log(`[@yoyoremote/native-core] ${cc} ${args.join(" ")}`);
const res = spawnSync(cc, args, { stdio: "inherit" });
if (res.error) {
  try { rmSync(tmpOut, { force: true }); } catch {}
  warn(`failed to spawn ${cc} (${res.error.message}); skipping native build (JS fallback will be used).`);
  process.exit(0);
}
if (res.status !== 0) {
  try { rmSync(tmpOut, { force: true }); } catch {}
  warn(`compiler exited with status ${res.status}; skipping native build (JS fallback will be used).`);
  process.exit(0);
}
renameSync(tmpOut, outFile);
console.log(`[@yoyoremote/native-core] built ${outFile}`);
