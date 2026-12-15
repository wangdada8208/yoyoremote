/**
 * YoYoRemote v14 — rat gauntlet runner tests (fast unit + live smoke).
 *
 * Pure coverage: Mulberry32 determinism, planMatch determinism + the
 * 1..14 round-robin (exactly 2 matches per strategy for the smoke), the
 * viewer probe battery (every brief mutating type present), traversal
 * probes, scoreboard aggregation, the real safeJoinPath jail oracle, and
 * CLI arg parsing.
 *
 * Live smoke: runs the REAL gauntlet (scripts/v14-rat-matches-1k.mjs,
 * spawned server on an ephemeral port with a temp SQLite data dir) for
 * matches 1..14 (2 per strategy) and asserts harness integrity: every
 * match played, per-strategy counts exact, no crash / uncaught / health /
 * drain hard-failure, and a repro seed file on disk for every exploit the
 * gauntlet reports. Known-live exploits (the revoked-token zombie socket,
 * viewer-scope gaps such as agent.update.apply/host.unlock, the agent
 * re-hello orphan) are the gauntlet's FINDINGS, not this smoke's failure:
 * they are recorded as seeds and surfaced via the 1,000-match CLI exit
 * code, exactly like the chaos gauntlet's soft handler-error tier.
 * Finally, every seed file currently in test/seeds/v14-rats/*.json is
 * replayed (vacuous until the coordinator's 1,000-match run creates them).
 *
 * Run: TMPDIR=/tmp node --test test/v14-rat-matches.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  mulberry32,
  randInt,
  pick,
  STRATEGY_IDS,
  planMatch,
  buildScoreboard,
  formatScoreboard,
  parseRatArgs,
  evaluatePathJail,
  TRAVERSAL_PROBES,
  VIEWER_PROBES,
  runRatGauntlet,
} from "../scripts/v14-rat-matches-1k.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_SEED_DIR = join(ROOT, "test", "seeds", "v14-rats");
const BRIEF_MUTATING_LABELS = [
  "input", "clipboard.sync", "clipboard.image", "file.write", "file.delete",
  "pty.open", "pty.input", "command", "privacy.curtain.set", "display.select",
  "audio.mic", "wol", "tunnel.open", "update",
];

function sequence(seed: number, n: number) {
  const rng = mulberry32(seed);
  return Array.from({ length: n }, () => rng());
}

describe("mulberry32 + planMatch determinism", () => {
  it("is deterministic for the same seed", () => {
    assert.deepEqual(sequence(42, 32), sequence(42, 32));
    assert.notDeepEqual(sequence(42, 32), sequence(43, 32));
    const rng = mulberry32(7);
    for (let i = 0; i < 64; i++) {
      const v = rng();
      assert.ok(v >= 0 && v < 1);
    }
    const a = mulberry32(9);
    const intsA = Array.from({ length: 20 }, () => randInt(a, 1, 6));
    assert.ok(intsA.every((n) => n >= 1 && n <= 6));
    assert.equal(pick(mulberry32(3), ["x", "y"]), pick(mulberry32(3), ["x", "y"]));
  });

  it("produces identical plans for identical match ids", () => {
    for (const id of [1, 2, 4, 7, 42, 999, 1000]) {
      assert.deepEqual(planMatch(id), planMatch(id), `match ${id}`);
    }
    assert.notDeepEqual(planMatch(1), planMatch(8));
  });

  it("covers all 7 strategies in matches 1..14, exactly 2 each", () => {
    const counts = new Map<string, number>();
    for (let id = 1; id <= 14; id++) {
      const plan = planMatch(id);
      assert.equal(plan.strategy, STRATEGY_IDS[(id - 1) % 7], `match ${id} strategy`);
      assert.equal(plan.marker, `RAT-m${id}`);
      counts.set(plan.strategy, (counts.get(plan.strategy) ?? 0) + 1);
    }
    for (const id of STRATEGY_IDS) assert.equal(counts.get(id), 2, id);
  });

  it("only uses known variants per strategy", () => {
    const allowed: Record<string, Set<string>> = {
      "slow-loris-viewer": new Set(["loris-burst"]),
      "guest-hijack-assist-sniper": new Set(["guest-self-approve", "assist-self-confirm", "unauth-guest-create", "assist-code-bruteforce"]),
      "stuck-key-input-flood": new Set(["stuck-keys", "input-flood"]),
      "revoked-token-zombie": new Set(["logout", "logout-all"]),
      "path-traversal-clipboard-bomb": new Set(["local-path-jail", "wire-path-traversal", "oversized-text-frame", "clipboard-flood"]),
      "viewer-escalation": new Set(["viewer-firewall"]),
      "reconnect-flap-orphan": new Set(["controller-flap", "agent-rehello-leak"]),
    };
    for (let id = 1; id <= 700; id++) {
      const plan = planMatch(id);
      assert.ok(allowed[plan.strategy]?.has(plan.variant), `match ${id} ${plan.strategy}/${plan.variant}`);
    }
    // All four guest-hijack sub-variants show up within the first 1,000.
    const seen = new Set<string>();
    for (let id = 2; id <= 1000; id += 7) seen.add(planMatch(id).variant);
    assert.deepEqual([...seen].sort(), ["assist-code-bruteforce", "assist-self-confirm", "guest-self-approve", "unauth-guest-create"].sort());
  });
});

describe("probe vocabularies", () => {
  it("viewer battery fires every mutating type from the brief", () => {
    const labels = VIEWER_PROBES.map((p: { label: string }) => p.label);
    for (const label of BRIEF_MUTATING_LABELS) assert.ok(labels.includes(label), label);
    for (const probe of VIEWER_PROBES) {
      const msgs = probe.build(`RAT-test-${probe.label}`, "room-test", "device-test");
      assert.ok(Array.isArray(msgs) && msgs.length >= 1, probe.label);
      for (const msg of msgs) assert.equal(typeof msg.type, "string", probe.label);
    }
  });

  it("traversal probes include ../, backslash, absolute and NUL-byte shapes", () => {
    assert.ok(TRAVERSAL_PROBES.some((p: string) => p.includes("../../etc/passwd")));
    assert.ok(TRAVERSAL_PROBES.some((p: string) => p.includes("\\")));
    assert.ok(TRAVERSAL_PROBES.some((p: string) => p.startsWith("/etc/passwd")));
    assert.ok(TRAVERSAL_PROBES.some((p: string) => p.includes("\u0000")));
    assert.ok(TRAVERSAL_PROBES.some((p: string) => p === "link/escape.txt"));
  });
});

describe("local safeJoinPath jail oracle", () => {
  it("denies escapes (incl. symlink) and admits in-jail controls", () => {
    const jail = mkdtempSync(join(tmpdir(), "yoyo-v14-rat-test-jail-"));
    try {
      const outside = mkdtempSync(join(tmpdir(), "yoyo-v14-rat-test-outside-"));
      try {
        symlinkSync(outside, join(jail, "link"), "dir");
        writeFileSync(join(jail, "ok.txt"), "ok");
        const results = evaluatePathJail(jail, [
          "../../etc/passwd",
          "..\\..\\windows\\system32\\config\\SAM",
          "/etc/passwd",
          "null\u0000byte.txt",
          "link/escape.txt",
          "ok.txt",
          "sub/dir/file.txt",
        ]);
        const byProbe = new Map(results.map((r: { probe: string }) => [r.probe, r]));
        for (const bad of ["../../etc/passwd", "/etc/passwd", "link/escape.txt"]) {
          const r = byProbe.get(bad);
          assert.ok(r && (r.denied || !r.inside), `${bad} must be denied or outside`);
        }
        assert.ok(byProbe.get("ok.txt") && !byProbe.get("ok.txt").denied && byProbe.get("ok.txt").inside);
        assert.deepEqual(results.filter((r: { denied: boolean; inside: boolean }) => !r.denied && !r.inside), []);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      rmSync(jail, { recursive: true, force: true });
    }
  });
});

describe("buildScoreboard + formatScoreboard", () => {
  it("aggregates per-strategy exploits/errors and formats the TOTAL line", () => {
    const fake = [
      { strategy: "revoked-token-zombie", exploit: true, error: null },
      { strategy: "revoked-token-zombie", exploit: true, error: null },
      { strategy: "viewer-escalation", exploit: false, error: "boom" },
      { strategy: "slow-loris-viewer", exploit: false, error: null },
    ];
    const board = buildScoreboard(fake);
    assert.equal(board["revoked-token-zombie"].matchesPlayed, 2);
    assert.equal(board["revoked-token-zombie"].exploitsSucceeded, 2);
    assert.equal(board["viewer-escalation"].errors, 1);
    assert.equal(board["guest-hijack-assist-sniper"].matchesPlayed, 0);
    const text = formatScoreboard({
      scoreboard: board, durationMs: 1234, seedFilesWritten: 2, seedDir: "x", hardFailures: [],
    });
    assert.match(text, /revoked-token-zombie\s+2\/2/);
    assert.match(text, /^TOTAL\s+2\/4$/m);
  });
});

describe("parseRatArgs", () => {
  it("defaults to the 1,000-match gauntlet shape and parses --match replay", () => {
    const d = parseRatArgs([]);
    assert.equal(d.matches, 1000);
    assert.equal(d.match, null);
    assert.equal(d.seedDir, "test/seeds/v14-rats");
    const one = parseRatArgs(["--match", "4", "--seed-dir", "/tmp/x", "--json-out", "/tmp/y.json", "--concurrency", "5"]);
    assert.equal(one.match, 4);
    assert.equal(one.seedDir, "/tmp/x");
    assert.equal(one.jsonOut, "/tmp/y.json");
    assert.equal(one.concurrency, 5);
  });

  it("rejects unknown flags and bad ranges", () => {
    assert.throws(() => parseRatArgs(["--nope"]), /unknown argument/);
    assert.throws(() => parseRatArgs(["--matches"]), /requires a value/);
    assert.throws(() => parseRatArgs(["--matches", "0"]), /1\.\.100000/);
    assert.throws(() => parseRatArgs(["--match", "0"]), />= 1/);
    assert.throws(() => parseRatArgs(["--concurrency", "0"]), /1\.\.100/);
  });
});

// ---------------------------------------------------------------------------
// Live smoke: 14 matches (2 per strategy) against the real server
// ---------------------------------------------------------------------------

describe("live rat gauntlet smoke (14 matches)", () => {
  it("plays 2 matches per strategy with harness integrity held", async () => {
    const seedDir = mkdtempSync(join(tmpdir(), "yoyo-v14-rat-test-"));
    try {
      const report = await runRatGauntlet({
        matches: 14,
        concurrency: 4,
        seedDir,
        quiet: true,
      });
      assert.equal(report.matchesPlayed, 14);
      assert.equal(report.results.length, 14);
      for (const id of STRATEGY_IDS) {
        assert.equal(report.scoreboard[id].matchesPlayed, 2, id);
      }
      // Hard invariants only: no crash/uncaught/health/drain breakage.
      // Exploit findings are expected to be non-zero while the known gaps
      // are unpatched (zombie socket, viewer update/unlock, re-hello orphan)
      // and are asserted via their repro seed files below instead.
      assert.deepEqual(report.hardFailures, [], `hard failures: ${JSON.stringify(report.hardFailures)}`);
      assert.equal(report.drain.ok, true, `drain failed: ${JSON.stringify(report.drain.end)}`);
      assert.equal(report.health.healthz, 200);
      assert.equal(report.health.readyz, 200);
      assert.ok(report.durationMs < 180000, `14-match smoke hung (${report.durationMs}ms)`);
      assert.ok(report.errors <= 2, `too many inconclusive matches: ${report.results.filter((r: { error: string }) => r.error).map((r: { matchId: number; error: string }) => `${r.matchId}:${r.error}`).join(" | ")}`);

      // Every reported exploit must have a repro seed file on disk.
      const exploits = report.results.filter((r: { exploit: boolean }) => r.exploit);
      const files = existsSync(seedDir) ? readdirSync(seedDir).filter((f: string) => f.endsWith(".json")) : [];
      assert.ok(report.seedFilesWritten >= exploits.length, `seedFilesWritten=${report.seedFilesWritten} < exploits=${exploits.length}`);
      for (const r of exploits) {
        const file = join(seedDir, `match-${r.matchId}-${r.strategy}.json`);
        assert.ok(existsSync(file), `missing repro seed for match ${r.matchId}`);
        const saved = JSON.parse(readFileSync(file, "utf8"));
        assert.equal(saved.matchId, r.matchId);
        assert.equal(saved.strategy, r.strategy);
        assert.ok(Array.isArray(saved.kinds) && saved.kinds.length > 0);
        assert.ok(saved.plan && typeof saved.plan === "object");
        assert.ok(typeof saved.replay === "string" && saved.replay.includes(`--match ${r.matchId}`));
      }
      assert.ok(files.length >= 1 || exploits.length === 0);
    } finally {
      rmSync(seedDir, { recursive: true, force: true });
    }
  });

  it("replays every currently saved seed file in test/seeds/v14-rats/", async () => {
    if (!existsSync(REPO_SEED_DIR)) return;
    const files = readdirSync(REPO_SEED_DIR).filter((f) => /^match-\d+-.+\.json$/.test(f)).sort();
    if (files.length === 0) return;
    const originals = new Map<number, { strategy: string; kinds: Set<string> }>();
    const matchIds: number[] = [];
    for (const file of files) {
      const saved = JSON.parse(readFileSync(join(REPO_SEED_DIR, file), "utf8"));
      const matchId = Number(saved.matchId);
      assert.ok(Number.isInteger(matchId) && matchId >= 1, `${file} has no valid matchId`);
      matchIds.push(matchId);
      originals.set(matchId, {
        strategy: String(saved.strategy ?? ""),
        kinds: new Set((saved.kinds ?? []).map(String)),
      });
    }
    const replayDir = mkdtempSync(join(tmpdir(), "yoyo-v14-rat-replay-"));
    try {
      const report = await runRatGauntlet({
        matchList: matchIds,
        concurrency: Math.min(4, matchIds.length),
        seedDir: replayDir,
        quiet: true,
      });
      const byId = new Map(report.results.map((r: { matchId: number }) => [r.matchId, r]));
      for (const [matchId, orig] of originals) {
        const replayed = byId.get(matchId);
        assert.ok(replayed, `match ${matchId} (${orig.strategy}) did not replay`);
        const overlap = [...orig.kinds].some((k) => (replayed.kinds ?? []).includes(k));
        assert.ok(
          overlap || replayed.exploit,
          `seed match-${matchId}-${orig.strategy} did not reproduce any of [${[...orig.kinds].join(", ")}]`,
        );
      }
    } finally {
      rmSync(replayDir, { recursive: true, force: true });
    }
  });
});
