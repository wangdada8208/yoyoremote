/**
 * YoYoRemote v9 — Weak-Network & Glass-to-Glass SLA Benchmark.
 *
 * Runs the full 5-profile WAN suite (LAN, Fiber, 4G LTE, Congested WiFi,
 * 10% Gilbert-Elliott Burst Loss) via `runFullWeakNetSuite()` from
 * `packages/agent/src/v9-weaknet-harness.ts`, plus a flat-FEC baseline run
 * on P5 to quantify the interleaved (GF(2) multi-parity) FEC lift.
 *
 * Usage:
 *   node scripts/v9-weaknet-bench.ts [--json] [--seed N] [--frames N] [--fps N]
 *
 * Exit code: 0 iff ALL 5 WAN profiles pass EVERY SLA gate, 1 otherwise.
 *            (--json output is still printed on failure for CI parsing.)
 */
import {
  WEAKNET_PROFILES,
  runFullWeakNetSuite,
  runWeakNetProfile,
  type ProfileRunResult,
} from "../packages/agent/src/v9-weaknet-harness.ts";

// --- CLI --------------------------------------------------------------------
const argv = process.argv.slice(2);
const num = (flag: string, dflt: number): number => {
  const i = argv.indexOf(flag);
  const v = i >= 0 ? argv[i + 1] : undefined;
  const n = v !== undefined ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
const JSON_OUT = argv.includes("--json");
const SEED = num("--seed", 42);
const FRAMES = num("--frames", 1200);
const FPS = num("--fps", 60);

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(
    "Usage: node scripts/v9-weaknet-bench.ts [--json] [--seed N] [--frames N] [--fps N]\n" +
      "  --json        machine-readable JSON output (for CI)\n" +
      "  --seed N      simulator seed (default 42)\n" +
      "  --frames N    frames per profile (default 1200)\n" +
      "  --fps N       frame rate (default 60)\n" +
      "Exit 0 iff all 5 profiles pass every SLA gate.",
  );
  process.exit(0);
}

// --- run --------------------------------------------------------------------
const suite = runFullWeakNetSuite({ seed: SEED, frames: FRAMES, fps: FPS });

// Flat (non-interleaved) baseline on P5 for the interleaved/GF(2) lift.
const p5 = WEAKNET_PROFILES.p5_burst_10pct;
const flatP5 = runWeakNetProfile(p5, { seed: SEED, frames: FRAMES, fps: FPS, useInterleave: false });
const interleavedP5 = suite.profiles.find((r) => r.profile === "p5_burst_10pct")!;
const fecLiftPts = interleavedP5.fecPacketRecoveryPct - flatP5.fecPacketRecoveryPct;
const fecLiftRelPct =
  flatP5.fecPacketRecoveryPct > 0
    ? ((interleavedP5.fecPacketRecoveryPct - flatP5.fecPacketRecoveryPct) / flatP5.fecPacketRecoveryPct) * 100
    : interleavedP5.fecPacketRecoveryPct > 0
      ? Infinity
      : 0;

// --- helpers ----------------------------------------------------------------
const f1 = (n: number) => n.toFixed(1);
const f2 = (n: number) => n.toFixed(2);
const fmtMs = (n: number | null) => (n === null ? "n/a" : f1(n));
const pad = (s: string, w: number, align: "l" | "r" = "l") =>
  align === "r" ? s.padStart(w) : s.padEnd(w);

interface ProfileSummary {
  profile: string;
  label: string;
  g2gP50Ms: number;
  g2gP95Ms: number;
  fecPacketRecoveryPct: number;
  fecSingletonRecoveryPct: number;
  residualLossPct: number;
  queueDelayP95Ms: number;
  abrConvergenceMs: number | null;
  failoverP95Ms: number;
  renderedRatio: number;
  maxFreezeMs: number;
  inputEchoP95Ms: number;
  pass: boolean;
  failedGates: Array<{ id: string; metric: string; threshold: string; measured: number | string }>;
}

function summarize(r: ProfileRunResult): ProfileSummary {
  return {
    profile: r.profile,
    label: WEAKNET_PROFILES[r.profile].label,
    g2gP50Ms: r.g2gP50Ms,
    g2gP95Ms: r.g2gP95Ms,
    fecPacketRecoveryPct: r.fecPacketRecoveryPct,
    fecSingletonRecoveryPct: r.fecSingletonRecoveryPct,
    residualLossPct: r.residualLossPct,
    queueDelayP95Ms: r.queueDelayP95Ms,
    abrConvergenceMs: r.abrConvergenceMs,
    failoverP95Ms: r.failoverP95Ms,
    renderedRatio: r.renderedRatio,
    maxFreezeMs: r.maxFreezeMs,
    inputEchoP95Ms: r.inputEchoP95Ms,
    pass: r.pass,
    failedGates: r.gates
      .filter((g) => !g.pass)
      .map((g) => ({ id: g.id, metric: g.metric, threshold: g.threshold, measured: g.measured })),
  };
}

const summaries = suite.profiles.map(summarize);
const allPass = suite.verdict === "PASS" && summaries.every((s) => s.pass);

// --- output -----------------------------------------------------------------
if (JSON_OUT) {
  console.log(
    JSON.stringify(
      {
        benchmark: "v9-weaknet-sla",
        seed: SEED,
        frames: FRAMES,
        fps: FPS,
        verdict: suite.verdict,
        pass: allPass,
        profiles: summaries,
        p5FecComparison: {
          profile: "p5_burst_10pct",
          label: p5.label,
          interleavedFecPacketRecoveryPct: interleavedP5.fecPacketRecoveryPct,
          flatFecPacketRecoveryPct: flatP5.fecPacketRecoveryPct,
          liftPercentagePoints: fecLiftPts,
          liftRelativePct: Number.isFinite(fecLiftRelPct) ? fecLiftRelPct : null,
          interleavedPass: interleavedP5.pass,
          flatPass: flatP5.pass,
        },
        gates: suite.gates,
      },
      null,
      2,
    ),
  );
} else {
  const headers = ["Profile", "G2G p50", "G2G p95", "FEC rec.", "Residual", "Queue p95", "ABR conv.", "Failover p95", "Verdict"];
  const widths = [30, 9, 9, 10, 10, 10, 11, 13, 8];
  const row = (cells: string[]) =>
    "| " + cells.map((c, i) => pad(c, widths[i]!, i === 0 ? "l" : "r")).join(" | ") + " |";
  const sep = "|" + widths.map((w) => "-".repeat(w + 2)).join("|") + "|";

  console.log("YoYoRemote v9 — Weak-Network & Glass-to-Glass SLA Benchmark");
  console.log(`seed=${SEED} frames/profile=${FRAMES} fps=${FPS} profiles=5 (LAN, Fiber, 4G LTE, Congested WiFi, 10% Gilbert-Elliott Burst Loss)\n`);

  console.log(row(headers));
  console.log(sep);
  for (const s of summaries) {
    console.log(
      row([
        s.label,
        `${f1(s.g2gP50Ms)}ms`,
        `${f1(s.g2gP95Ms)}ms`,
        `${f1(s.fecPacketRecoveryPct)}%`,
        `${f2(s.residualLossPct)}%`,
        `${f1(s.queueDelayP95Ms)}ms`,
        s.abrConvergenceMs === null ? "n/a" : `${f1(s.abrConvergenceMs)}ms`,
        `${f1(s.failoverP95Ms)}ms`,
        s.pass ? "PASS" : "FAIL",
      ]),
    );
  }
  console.log(sep);
  console.log();

  // P5 flat vs interleaved FEC detail (required lift callout).
  console.log("P5 FEC comparison — flat vs GF(2) interleaved (10% Gilbert-Elliott Burst Loss):");
  console.log(`  interleaved FEC packet recovery : ${f1(interleavedP5.fecPacketRecoveryPct)}%  (singleton ${f1(interleavedP5.fecSingletonRecoveryPct)}%, residual ${f2(interleavedP5.residualLossPct)}%)`);
  console.log(`  flat FEC packet recovery        : ${f1(flatP5.fecPacketRecoveryPct)}%  (singleton ${f1(flatP5.fecSingletonRecoveryPct)}%, residual ${f2(flatP5.residualLossPct)}%)`);
  console.log(
    `  interleaved lift                : +${f1(fecLiftPts)} pts` +
      (Number.isFinite(fecLiftRelPct) ? ` (+${f1(fecLiftRelPct)}% relative)` : " (flat = 0%)") +
      `  [interleaved ${interleavedP5.pass ? "PASS" : "FAIL"} vs flat ${flatP5.pass ? "PASS" : "FAIL"}]`,
  );
  console.log();

  // Per-profile detail + failed gates.
  console.log("Per-profile detail:");
  for (const s of summaries) {
    console.log(
      `  ${s.label}: rendered=${f2(s.renderedRatio * 100)}% maxFreeze=${f1(s.maxFreezeMs)}ms ` +
        `inputEchoP95=${f1(s.inputEchoP95Ms)}ms fecSingleton=${f1(s.fecSingletonRecoveryPct)}% verdict=${s.pass ? "PASS" : "FAIL"}`,
    );
    for (const g of s.failedGates) {
      console.log(`    ✗ ${g.id} (${g.metric}): measured=${g.measured} threshold=${g.threshold}`);
    }
  }
  const globalFailed = suite.gates.filter((g) => !g.pass);
  if (globalFailed.length) {
    console.log("\nFailed gates:");
    for (const g of globalFailed) {
      console.log(`  ✗ [${g.profile}] ${g.id} (${g.metric}): measured=${g.measured} threshold=${g.threshold}`);
    }
  }
  console.log();
  console.log(
    allPass
      ? `BENCHMARK PASSED ✅ — all 5 WAN profiles pass every SLA gate (${suite.gates.filter((g) => g.pass).length}/${suite.gates.length} gates)`
      : `BENCHMARK FAILED ❌ — verdict=${suite.verdict} (${suite.gates.filter((g) => g.pass).length}/${suite.gates.length} gates pass)`,
  );
}

process.exit(allPass ? 0 : 1);
