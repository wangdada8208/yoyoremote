/**
 * v13 cross-platform smoke test.
 *
 * Runs `scripts/v13-xplat-smoke.mjs` (real server + real agent +
 * headless controller, no Chromium/Xvfb needed) and asserts exit 0
 * plus the key checklist lines. On Linux the child env clears DISPLAY
 * so the agent deterministically exercises the synthetic capture/input
 * fallback instead of whatever X server this host happens to point at;
 * on Windows/macOS `--capture auto --input auto` tries the native
 * addon when built, exactly as in the standalone script.
 *
 * The smoke script has its own 75 s watchdog, so this test stays well
 * under the 90 s budget; a hard kill timer here is only a backstop.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SMOKE = join(root, "scripts", "v13-xplat-smoke.mjs");

function killSmokeTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 8000 });
    } else {
      try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    }
  } catch { /* best effort */ }
}

describe("v13 cross-platform smoke (real server + agent, headless controller)", () => {
  it(
    "exits 0 with the full PASS checklist and JSON metrics",
    { timeout: 90_000 },
    async () => {
      const env = { ...process.env };
      if (process.platform === "linux") env.DISPLAY = ""; // force synthetic fallback, deterministic on this host
      delete env.YOYO_CAPTURE;
      delete env.YOYO_INPUT;

      const proc = spawn(process.execPath, [SMOKE], {
        cwd: root,
        detached: process.platform !== "win32",
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let out = "";
      proc.stdout?.on("data", (d) => { out += d.toString(); });
      proc.stderr?.on("data", (d) => { out += d.toString(); });

      const hardKill = setTimeout(() => killSmokeTree(proc.pid), 85_000);
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        proc.once("error", () => resolve({ code: -1, signal: null }));
        proc.once("exit", (code, signal) => resolve({ code, signal }));
      });
      clearTimeout(hardKill);

      assert.equal(result.code, 0, `smoke exited code=${result.code} signal=${result.signal}\n--- output tail ---\n${out.slice(-4000)}`);

      for (const line of [
        "PASS health.flags",
        "PASS auth.register_login",
        "PASS device.online",
        "PASS room.join",
        "PASS video.frames",
        "PASS input.mouse_move",
        "PASS v11.media.color.config",
        "PASS v11.privacy.curtain",
        "PASS v11.session.window.list",
        "PASS wol.validation",
        "PASS shutdown.clean",
        "XPLAT-SMOKE PASS",
      ]) {
        assert.ok(out.includes(line), `missing checklist line: ${line}\n--- output tail ---\n${out.slice(-3000)}`);
      }

      // Frame line must report a codec/size/fps and a known frame source.
      const videoLine = out.split("\n").find((l) => l.startsWith("PASS video.frames")) ?? "";
      assert.match(videoLine, /codec=\S+/, `video line missing codec: ${videoLine}`);
      assert.match(videoLine, /size=\d+x\d+/, `video line missing size: ${videoLine}`);
      assert.match(videoLine, /fps=[\d.]+/, `video line missing fps: ${videoLine}`);
      assert.match(
        videoLine,
        /source=(native-win32|native-macos|native-x11|synthetic)/,
        `video line missing frame source: ${videoLine}`,
      );

      // One-line JSON metrics must parse and carry the frame summary.
      const metricsLine = out.split("\n").find((l) => l.startsWith("METRICS ")) ?? "";
      assert.ok(metricsLine, "missing METRICS line");
      const metrics = JSON.parse(metricsLine.slice("METRICS ".length)) as Record<string, unknown>;
      const video = metrics.video as Record<string, unknown> | undefined;
      assert.ok(video, "metrics.video missing");
      assert.ok((video.frames as number) >= 10, `expected >=10 frames, got ${video.frames}`);
      assert.ok((video.fps as number) >= 2, `expected fps >= 2, got ${video.fps}`);
      assert.ok(
        ["native-win32", "native-macos", "native-x11", "synthetic"].includes(String(video.frameSource)),
        `unexpected frameSource: ${video.frameSource}`,
      );
      assert.equal(metrics.platform, process.platform);
    },
  );
});
