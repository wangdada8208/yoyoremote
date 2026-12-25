#!/usr/bin/env node
/**
 * YoYoRemote v13 — bundle the agent + server runtime for the packaged
 * Electron shell.
 *
 * Output (under apps/desktop-shell/runtime/):
 *   agent/index.mjs              single-file ESM bundle of packages/agent/src/index.ts
 *   server/index.mjs             single-file ESM bundle of packages/server/src/index.ts
 *   desktop/autostart.mjs        single-file ESM bundle of packages/desktop/src/autostart.ts
 *   desktop/tcc-permissions.mjs  single-file ESM bundle of packages/desktop/src/tcc-permissions.ts
 *   native/*.node                copies of packages/native-core/build/*.node (+ any
 *                                Electron-ABI addons staged in native-addons/)
 *
 * The packaged app spawns `<resources>/runtime/agent/index.mjs` under
 * ELECTRON_RUN_AS_NODE (see AgentProcessManager in main.cjs), so the
 * bundles must not depend on Node's TypeScript type-stripping. esbuild
 * (devDependency of apps/desktop-shell) transpiles TS and inlines the
 * workspace packages + `ws` + `werift`.
 *
 * Native `.node` addons stay external: esbuild never inlines them, while
 * the `packages/native-core/{x11-hid,win32,macos}.ts` bridge modules are
 * statically imported and inlined into `runtime/agent/index.mjs`. Each
 * bridge lazily loads its `.node` addon from `$YOYO_NATIVE_DIR` at runtime
 * with platform guards and falls back cleanly when no addon is present.
 *
 * One behavioural fix is applied while bundling: packages/protocol's
 * codec-policy.ts does `readFileSync(new URL("./codec-policy.json",
 * import.meta.url))`. After bundling there is no sibling JSON file, so
 * the JSON contents are embedded as a virtual module and the URL is
 * rewritten to a `data:` URL (Buffer.from(..., 'base64') handled by
 * esbuild's `dataurl` loader at build time — here we embed base64 and
 * let the rewritten code decode it). See `embedCodecPolicyPlugin`.
 *
 * Cross-platform: only node:fs/node:path + esbuild's JS API. No shell
 * commands, no `cp`, no bash. Works on Windows, macOS and Linux.
 *
 * Usage:
 *   node scripts/bundle-runtime.mjs            # bundle for real
 *   node scripts/bundle-runtime.mjs --dry-run  # print the plan, do nothing
 *   node scripts/bundle-runtime.mjs --out <dir> --skip-native
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const DESKTOP_DIR = join(REPO_ROOT, 'apps', 'desktop-shell');

export const ENTRIES = Object.freeze([
  Object.freeze({
    role: 'agent',
    entry: join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts'),
    outfile: join('agent', 'index.mjs'),
  }),
  Object.freeze({
    role: 'server',
    entry: join(REPO_ROOT, 'packages', 'server', 'src', 'index.ts'),
    outfile: join('server', 'index.mjs'),
  }),
  Object.freeze({
    role: 'autostart',
    entry: join(REPO_ROOT, 'packages', 'desktop', 'src', 'autostart.ts'),
    outfile: join('desktop', 'autostart.mjs'),
  }),
  Object.freeze({
    role: 'tcc-permissions',
    entry: join(REPO_ROOT, 'packages', 'desktop', 'src', 'tcc-permissions.ts'),
    outfile: join('desktop', 'tcc-permissions.mjs'),
  }),
]);

/** Native addons of interest (basenames) — copied when present. */
export const NATIVE_ADDON_NAMES = Object.freeze([
  'yoyo_native.node',
  'yoyo_opus.node',
  'yoyo_win32.node',
  'yoyo_macos.node',
  'yoyo_x11_hid.node',
]);

/**
 * Dry-run plan (also the shape the v13 release test asserts):
 * every output path, its source entry, and the native addon copies —
 * including ones that do not exist yet on this machine (staged later,
 * e.g. Electron-ABI builds from CI), so the plan is stable.
 */
export function buildPlan(opts = {}) {
  const outDir = opts.outDir || join(DESKTOP_DIR, 'runtime');
  const skipNative = opts.skipNative === true;
  const sources = [
    join(REPO_ROOT, 'packages', 'native-core', 'build'),
    join(DESKTOP_DIR, 'native-addons'),
  ];
  const nativeCopies = skipNative
    ? []
    : NATIVE_ADDON_NAMES.map((name) => ({
        name,
        from: sources.map((d) => join(d, name)),
        to: join(outDir, 'native', name),
        exists: sources.some((d) => existsSync(join(d, name))),
      }));
  return {
    script: 'bundle-runtime',
    dryRun: opts.dryRun === true,
    outDir,
    entries: ENTRIES.map((e) => ({
      role: e.role,
      entry: e.entry,
      entryExists: existsSync(e.entry),
      outfile: join(outDir, e.outfile),
      format: 'esm',
      platform: 'node',
      target: 'node22',
      external: ['*.node'],
    })),
    nativeCopies,
    defines: { 'process.env.YOYO_BUNDLED_RUNTIME': '"1"' },
  };
}

/**
 * esbuild plugin: embed packages/protocol/src/codec-policy.json.
 * `loadDefaultCodecPolicy()` reads it via `new URL("./codec-policy.json",
 * import.meta.url)`; in the single-file bundle that URL has no file
 * behind it, so the JSON is inlined as a `data:` URL and the call site
 * is rewritten to decode it. The plugin therefore:
 *  1. resolves the `codec-policy.json` URL literal to a virtual module
 *     exporting the base64 payload + a URL string, and
 *  2. rewrites `readFileSync(new URL("./codec-policy.json", ...), "utf8")`
 *     is left untouched — instead the virtual module is a real file
 *     written next to the bundle? No: simpler and fully self-contained —
 *     we replace the whole `loadDefaultCodecPolicy` module file with a
 *     version whose JSON is a string literal. That is done by loading
 *     codec-policy.json as `text` and injecting a banner-free shim via
 *     onLoad for the exact resolved path of codec-policy.ts.
 */
export function codecPolicyPlugin() {
  const policyJson = join(REPO_ROOT, 'packages', 'protocol', 'src', 'codec-policy.json');
  const policyTs = join(REPO_ROOT, 'packages', 'protocol', 'src', 'codec-policy.ts');
  const embedded = existsSync(policyJson) ? readFileSync(policyJson, 'utf8') : null;
  if (embedded === null) return null;
  return {
    name: 'yoyo-embed-codec-policy',
    setup(build) {
      build.onLoad({ filter: /codec-policy\.ts$/ }, (args) => {
        if (resolve(args.path) !== resolve(policyTs)) return null;
        const src = readFileSync(args.path, 'utf8');
        const needle = 'readFileSync(new URL("./codec-policy.json", import.meta.url), "utf8")';
        if (!src.includes(needle)) return null; // upstream shape changed; build would fail loudly elsewhere
        const replaced = src.replace(
          needle,
          `Buffer.from(${JSON.stringify(Buffer.from(embedded, 'utf8').toString('base64'))}, "base64").toString("utf8")`,
        );
        return { contents: replaced, loader: 'ts' };
      });
    },
  };
}

async function loadEsbuild() {
  const candidates = [
    join(DESKTOP_DIR, 'node_modules', 'esbuild', 'lib', 'main.js'),
    join(REPO_ROOT, 'node_modules', 'esbuild', 'lib', 'main.js'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return import(pathToFileURL(c).href);
  }
  try {
    return await import('esbuild');
  } catch {
    throw new Error(
      'esbuild not found. Install desktop-shell devDependencies first: npm install --prefix apps/desktop-shell',
    );
  }
}

const UNBUNDLED_NATIVE_CORE_PATTERNS = [
  /["'](?:\.\.?\/)+native-core\/[^"']*["']/g,
  /\b(?:require|req|import)\s*\(\s*["'][^"']*native-core\/[^"']*\.ts["']\s*\)/g,
  /\bfrom\s+["'][^"']*native-core\/[^"']*\.ts["']/g,
];

/**
 * Post-bundle assertion: fail the build if a bundled runtime file still
 * contains unbundled references to `../../native-core/` or `native-core/*.ts`.
 * Ignores esbuild's own `// packages/native-core/*.ts` comments and
 * `"packages/native-core/*.ts"()` module wrapper keys.
 */
export function assertNoUnbundledNativeCoreRefs(source, label = 'bundle') {
  const matches = new Set();
  for (const pattern of UNBUNDLED_NATIVE_CORE_PATTERNS) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(source)) !== null) {
      matches.add(m[0]);
    }
  }
  if (matches.size > 0) {
    const sample = [...matches].slice(0, 8).join(', ');
    throw new Error(
      `[bundle-runtime] ${label} still contains unbundled native-core/*.ts reference(s): ${sample}`,
    );
  }
}

export async function bundleRuntime(opts = {}) {
  const outDir = opts.outDir || join(DESKTOP_DIR, 'runtime');
  const plan = buildPlan({ outDir, skipNative: opts.skipNative === true });
  if (opts.dryRun) return plan;

  const esbuild = await loadEsbuild();
  const plugin = codecPolicyPlugin();
  mkdirSync(outDir, { recursive: true });

  for (const entry of ENTRIES) {
    if (!existsSync(entry.entry)) throw new Error(`missing entry: ${entry.entry}`);
    const outfile = join(outDir, entry.outfile);
    mkdirSync(dirname(outfile), { recursive: true });
    await esbuild.build({
      entryPoints: [entry.entry],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      banner: {
        js: 'import { createRequire as __yoyoCreateRequire } from "node:module"; const require = __yoyoCreateRequire(import.meta.url);',
      },
      logLevel: 'warning',
      // Native addons are loaded lazily via createRequire at runtime and
      // must never be inlined or resolved at bundle time.
      external: ['*.node'],
      define: { 'process.env.YOYO_BUNDLED_RUNTIME': '"1"' },
      plugins: plugin ? [plugin] : [],
      // Static ES imports of `packages/native-core/{x11-hid,win32,macos}.ts`
      // are inlined into the bundle while `*.node` binaries stay external.
      mainFields: ['module', 'main'],
      conditions: ['node'],
    });
    const bundledSrc = readFileSync(outfile, 'utf8');
    assertNoUnbundledNativeCoreRefs(bundledSrc, entry.outfile);
    const bytes = Buffer.byteLength(bundledSrc, 'utf8');
    console.log(`[bundle-runtime] ${entry.role}: ${entry.entry} -> ${outfile} (${bytes} bytes)`);
  }

  // Native addons: copy whichever of the known names exist (Node-ABI
  // builds under packages/native-core/build, Electron-ABI builds staged
  // in apps/desktop-shell/native-addons/). Missing ones are fine — the
  // JS fallbacks cover them, and CI builds the rest on the target OS.
  if (!opts.skipNative) {
    const destDir = join(outDir, 'native');
    mkdirSync(destDir, { recursive: true });
    const sourceDirs = [join(DESKTOP_DIR, 'native-addons'), join(REPO_ROOT, 'packages', 'native-core', 'build')];
    for (const name of NATIVE_ADDON_NAMES) {
      const src = sourceDirs.map((d) => join(d, name)).find((p) => existsSync(p));
      if (src) {
        cpSync(src, join(destDir, name));
        console.log(`[bundle-runtime] native: ${src} -> ${join(destDir, name)}`);
      } else {
        console.log(`[bundle-runtime] native: ${name} not present (JS fallback will be used on this platform)`);
      }
    }
  }

  // Web root hint for the bundled server: it resolves apps/controller
  // relative to its own location. The packaged layout places the
  // controller next to runtime/ under resources/ (see
  // electron-builder.yml extraResources), and main.cjs exports
  // $YOYO_WEB_ROOT explicitly. Nothing to copy here.
  // Tray icons ride along in runtime/ so the packaged shell finds them
  // via process.resourcesPath (see createTray in main.cjs).
  for (const trayName of ['tray-icon.png', 'tray-icon@2x.png']) {
    const traySrc = join(DESKTOP_DIR, 'build', trayName);
    if (existsSync(traySrc)) cpSync(traySrc, join(outDir, trayName));
  }
  return plan;
}

const isMain = (() => {
  try {
    return !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const skipNative = args.includes('--skip-native');
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]) : join(DESKTOP_DIR, 'runtime');
  if (dryRun) {
    console.log(JSON.stringify(buildPlan({ outDir, dryRun: true, skipNative }), null, 2));
  } else {
    await bundleRuntime({ outDir, skipNative });
    console.log(`[bundle-runtime] done -> ${outDir}`);
  }
}
