import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertNoUnbundledNativeCoreRefs,
  bundleRuntime,
} from "../scripts/bundle-runtime.mjs";
import {
  SyntheticCapture,
  createCapture,
  isNativeX11CaptureAvailable,
} from "../packages/agent/src/capture.ts";
import {
  SyntheticInput,
  createInput,
  isNativeX11InputAvailable,
} from "../packages/agent/src/input.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const NATIVE_BUILD_DIR = join(ROOT, "packages", "native-core", "build");

function captureConsoleLogs(fn: () => void): string[] {
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(" "));
  };
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return logs;
}

describe("v20 inline native-core bridges: post-bundle assertion", () => {
  it("rejects unbundled ../../native-core/ and native-core/*.ts loader calls", () => {
    const badSamples = [
      'const mod = req("../../native-core/x11-hid.ts");',
      'const mod = require("../../native-core/win32.ts");',
      'const mod = await import("../../native-core/macos.ts");',
      'import { NativeWin32Capture } from "../../native-core/win32.ts";',
    ];
    for (const sample of badSamples) {
      assert.throws(
        () => assertNoUnbundledNativeCoreRefs(sample, "agent/index.mjs"),
        /unbundled native-core\/\*\.ts reference/i,
        `expected assertion to reject: ${sample}`,
      );
    }
  });

  it("allows esbuild comments, module wrapper keys, and diagnostic messages", () => {
    const goodBundle = [
      "// packages/native-core/win32.ts",
      'var init_win32 = __esm({ "packages/native-core/win32.ts"() {} });',
      "// packages/native-core/macos.ts",
      'const msg = "yoyo_macos.node is macOS-only; see packages/native-core/macos.ts";',
      "// packages/native-core/x11-hid.ts",
      'const envP = process.env.YOYO_NATIVE_DIR ? join(process.env.YOYO_NATIVE_DIR, "yoyo_x11_hid.node") : null;',
    ].join("\n");
    assert.doesNotThrow(() => assertNoUnbundledNativeCoreRefs(goodBundle, "agent/index.mjs"));
  });
});

describe("v20 inline native-core bridges: source-mode static imports & fallback logging", () => {
  it("exposes native X11 availability without eager foreign binary loading", () => {
    assert.equal(isNativeX11CaptureAvailable(), true);
    assert.equal(isNativeX11InputAvailable(), true);
  });

  it("logs once per subsystem and falls back cleanly on non-matching platform requests", () => {
    if (process.platform === "win32") return;
    const capLogs = captureConsoleLogs(() => {
      const c1 = createCapture("win32");
      const c2 = createCapture("win32");
      assert.ok(c1 instanceof SyntheticCapture);
      assert.ok(c2 instanceof SyntheticCapture);
      c1.close();
      c2.close();
    });
    const win32CapWarnings = capLogs.filter((l) => l.includes("[capture] native Win32 capture unavailable"));
    assert.ok(
      win32CapWarnings.length <= 1,
      `expected at most one deduped warning, got ${win32CapWarnings.length}: ${win32CapWarnings.join(" | ")}`,
    );

    const inpLogs = captureConsoleLogs(() => {
      const i1 = createInput("win32");
      const i2 = createInput("win32");
      assert.ok(i1 instanceof SyntheticInput);
      assert.ok(i2 instanceof SyntheticInput);
      i1.close();
      i2.close();
    });
    const win32InpWarnings = inpLogs.filter((l) => l.includes("[input]") && l.includes("win32"));
    assert.ok(
      win32InpWarnings.length <= 1,
      `expected at most one deduped warning, got ${win32InpWarnings.length}: ${win32InpWarnings.join(" | ")}`,
    );
  });
});

describe("v20 inline native-core bridges: bundled runtime verification", () => {
  it("bundleRuntime inlines all three native-core bridges with zero unbundled native-core/*.ts refs", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "yoyo-v20-bundle-"));
    try {
      await bundleRuntime({ outDir, skipNative: true });
      const agentPath = join(outDir, "agent", "index.mjs");
      assert.ok(existsSync(agentPath), "bundled agent/index.mjs exists");

      const src = readFileSync(agentPath, "utf8");
      assert.doesNotThrow(() => assertNoUnbundledNativeCoreRefs(src, "agent/index.mjs"));
      assert.ok(!src.includes("../../native-core/"), "zero ../../native-core/ references in bundled agent");

      // Verify all three bridge modules were actually inlined into the bundle
      assert.ok(src.includes("packages/native-core/x11-hid.ts"), "x11-hid.ts inlined");
      assert.ok(src.includes("packages/native-core/win32.ts"), "win32.ts inlined");
      assert.ok(src.includes("packages/native-core/macos.ts"), "macos.ts inlined");

      // Verify .node binaries remain external and resolved via YOYO_NATIVE_DIR
      assert.ok(src.includes("yoyo_x11_hid.node"), "x11 addon filename preserved");
      assert.ok(src.includes("yoyo_win32.node"), "win32 addon filename preserved");
      assert.ok(src.includes("yoyo_macos.node"), "macos addon filename preserved");
      assert.ok(src.includes("YOYO_NATIVE_DIR"), "YOYO_NATIVE_DIR lookup preserved");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("bundled capture/input modules log once when addon is missing and load real addon from YOYO_NATIVE_DIR", async () => {
    const esbuild = await import("esbuild");
    const workDir = mkdtempSync(join(tmpdir(), "yoyo-v20-isolated-"));
    const emptyNativeDir = mkdtempSync(join(tmpdir(), "yoyo-v20-empty-native-"));
    try {
      const capOut = join(workDir, "capture.mjs");
      const inpOut = join(workDir, "input.mjs");
      for (const [entry, outfile] of [
        [join(ROOT, "packages", "agent", "src", "capture.ts"), capOut],
        [join(ROOT, "packages", "agent", "src", "input.ts"), inpOut],
      ]) {
        await esbuild.build({
          entryPoints: [entry],
          outfile,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          banner: {
            js: 'import { createRequire as __yoyoCreateRequire } from "node:module"; const require = __yoyoCreateRequire(import.meta.url);',
          },
          external: ["*.node"],
          logLevel: "warning",
        });
        assertNoUnbundledNativeCoreRefs(readFileSync(outfile, "utf8"), outfile);
      }

      // 1. Missing .node addon in YOYO_NATIVE_DIR: logs diagnostic error once per subsystem and falls back cleanly
      const missingRes = await runNodeEval(
        `
        import {
          createCapture,
          NativeX11CaptureAdapter,
          SyntheticCapture,
          X11Capture,
        } from ${JSON.stringify(pathToFileURL(capOut).href)};
        import { createInput, SyntheticInput } from ${JSON.stringify(pathToFileURL(inpOut).href)};
        const logs = [];
        const orig = console.log;
        console.log = (...a) => logs.push(a.map(String).join(" "));
        const c1 = createCapture("x11");
        const c2 = createCapture("x11");
        const i1 = createInput("x11");
        const i2 = createInput("x11");
        console.log = orig;
        c1.close(); c2.close(); i1.close(); i2.close();
        process.stdout.write(JSON.stringify({
          c1Fallback: !(c1 instanceof NativeX11CaptureAdapter) && (c1 instanceof SyntheticCapture || c1 instanceof X11Capture),
          c2Fallback: !(c2 instanceof NativeX11CaptureAdapter) && (c2 instanceof SyntheticCapture || c2 instanceof X11Capture),
          i1Synthetic: i1 instanceof SyntheticInput,
          i2Synthetic: i2 instanceof SyntheticInput,
          logs,
        }));
        `,
        {
          ...process.env,
          YOYO_NATIVE_DIR: emptyNativeDir,
          DISPLAY: ":99.0",
          YOYO_INPUT_DRY: "0",
        },
      );
      assert.equal(missingRes.code, 0, `missing-addon subprocess failed: ${missingRes.stderr}`);
      const missingData = JSON.parse(missingRes.stdout) as {
        c1Fallback: boolean;
        c2Fallback: boolean;
        i1Synthetic: boolean;
        i2Synthetic: boolean;
        logs: string[];
      };
      assert.equal(missingData.c1Fallback, true, "capture falls back to X11Capture (ffmpeg) or SyntheticCapture");
      assert.equal(missingData.c2Fallback, true, "second capture falls back to X11Capture (ffmpeg) or SyntheticCapture");
      assert.equal(missingData.i1Synthetic, true, "input falls back to SyntheticInput");
      assert.equal(missingData.i2Synthetic, true, "second input falls back to SyntheticInput");

      const capLogs = missingData.logs.filter((l) => l.includes("[capture] native X11 capture unavailable"));
      const inpLogs = missingData.logs.filter((l) => l.includes("[input] native X11 input unavailable"));
      assert.equal(capLogs.length, 1, `capture failure logged exactly once: ${JSON.stringify(missingData.logs)}`);
      assert.equal(inpLogs.length, 1, `input failure logged exactly once: ${JSON.stringify(missingData.logs)}`);
      assert.ok(capLogs[0].includes("yoyo_x11_hid.node not found"), `capture log includes addon path/reason: ${capLogs[0]}`);
      assert.ok(inpLogs[0].includes("yoyo_x11_hid.node not found"), `input log includes addon path/reason: ${inpLogs[0]}`);

      // 2. Compiled yoyo_x11_hid.node present in YOYO_NATIVE_DIR: real native constructors load (and activate if DISPLAY is live)
      const builtX11 = join(NATIVE_BUILD_DIR, "yoyo_x11_hid.node");
      if (process.platform === "linux" && existsSync(builtX11) && process.env.DISPLAY) {
        const liveRes = await runNodeEval(
          `
          import { createCapture, NativeX11CaptureAdapter } from ${JSON.stringify(pathToFileURL(capOut).href)};
          import { createInput, NativeX11InputAdapter } from ${JSON.stringify(pathToFileURL(inpOut).href)};
          const cap = createCapture("x11");
          const inp = createInput("x11");
          const out = {
            capNative: cap instanceof NativeX11CaptureAdapter,
            capWidth: cap.width,
            capHeight: cap.height,
            inpNative: inp instanceof NativeX11InputAdapter,
          };
          cap.close();
          inp.close();
          process.stdout.write(JSON.stringify(out));
          `,
          {
            ...process.env,
            YOYO_NATIVE_DIR: NATIVE_BUILD_DIR,
            YOYO_INPUT_DRY: "0",
          },
        );
        assert.equal(liveRes.code, 0, `live-addon subprocess failed: ${liveRes.stderr}`);
        const liveData = JSON.parse(liveRes.stdout) as {
          capNative: boolean;
          capWidth: number;
          capHeight: number;
          inpNative: boolean;
        };
        assert.equal(liveData.capNative, true, "bundled capture loads real NativeX11CaptureAdapter from YOYO_NATIVE_DIR");
        assert.ok(liveData.capWidth > 0 && liveData.capHeight > 0, "real native capture reports display dimensions");
        assert.equal(liveData.inpNative, true, "bundled input loads real NativeX11InputAdapter from YOYO_NATIVE_DIR");
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(emptyNativeDir, { recursive: true, force: true });
    }
  });

  it("bundled agent/index.mjs starts cleanly without a matching .node binary and logs diagnostic fallbacks", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "yoyo-v20-agent-run-"));
    const emptyNativeDir = mkdtempSync(join(tmpdir(), "yoyo-v20-agent-empty-"));
    try {
      await bundleRuntime({ outDir, skipNative: true });
      const agentPath = join(outDir, "agent", "index.mjs");
      const { stdout, stderr } = await runBriefly(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `await import(${JSON.stringify(pathToFileURL(agentPath).href)});`,
          "--",
          "--server",
          "ws://127.0.0.1:1",
          "--user",
          "test",
          "--pass",
          "test",
          "--capture",
          "x11",
          "--input",
          "x11",
        ],
        {
          ...process.env,
          YOYO_NATIVE_DIR: emptyNativeDir,
          YOYO_CAPTURE: "x11",
          YOYO_INPUT: "x11",
          DISPLAY: ":99.0",
          YOYO_INPUT_DRY: "0",
        },
        1500,
      );
      const combined = `${stdout}\n${stderr}`;
      assert.ok(!combined.includes("MODULE_NOT_FOUND"), `bundled agent must not hit MODULE_NOT_FOUND:\n${combined}`);
      assert.ok(
        combined.includes("[capture] native X11 capture unavailable") &&
          combined.includes("yoyo_x11_hid.node not found"),
        `bundled agent should log capture addon failure:\n${combined}`,
      );
      assert.ok(
        combined.includes("[input] native X11 input unavailable") &&
          combined.includes("yoyo_x11_hid.node not found"),
        `bundled agent should log input addon failure:\n${combined}`,
      );
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(emptyNativeDir, { recursive: true, force: true });
    }
  });
});

function runNodeEval(
  code: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

function runBriefly(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  ms: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, ms);
    child.on("close", () => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr });
    });
  });
}
