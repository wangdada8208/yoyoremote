/**
 * YoYoRemote v14 — chaos gauntlet runner tests (fast unit + live smoke).
 *
 * Pure-helper coverage: Mulberry32 determinism, bot-plan determinism,
 * chaos frame/JSON builders, stderr classification tiers, suspect-plan
 * attribution, local parser oracles (frame decoders + safeJoinPath jail),
 * and CLI arg parsing.
 *
 * Live smoke: runs the REAL gauntlet (scripts/v14-chaos-10k.mjs, spawned
 * server on an ephemeral port with a temp SQLite data dir) for seeds
 * 1..50 and asserts the HARD invariants — server never crashes, never
 * emits uncaughtException/unhandledRejection, never answers HTTP 5xx,
 * canary room never receives a foreign byte/message, /healthz + /readyz
 * stay 200 and sockets drain. On a healthy 4-core box the 50-seed bot
 * phase is designed to finish in <5s (server boot + scrypt bootstraps
 * dominate locally, so the test only asserts a generous anti-hang bound).
 * Caught "[hub] handler error" findings (e.g. a null JSON message making
 * the hub throw a TypeError it then logs) are reported as seed files but
 * are the full 10k gauntlet's gate, not this smoke's failure — the smoke
 * FAILS only on hard-invariant kinds or if a reported seed has no
 * repro file. Finally, every seed file currently present in
 * test/seeds/v14-chaos/*.json is replayed in one batched gauntlet run
 * (vacuous when the directory does not exist yet).
 *
 * Run: TMPDIR=/tmp node --test test/v14-chaos-runner.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  mulberry32,
  randInt,
  pick,
  planBot,
  buildChaosFrame,
  buildChaosJson,
  exerciseLocalParsers,
  classifyStderrChunk,
  planSuspectsForError,
  parseChaosArgs,
  runChaosGauntlet,
} from "../scripts/v14-chaos-10k.mjs";
import { decodeHeader, roomIdHash } from "../packages/protocol/src/frame.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_SEED_DIR = join(ROOT, "test", "seeds", "v14-chaos");
const CTX = { canaryRoomId: "room-canary-test", canaryDeviceId: "dev-canary-test", ownDeviceId: "dev-own-test" };
const HARD_FAILURE_KINDS = new Set([
  "server-crashed", "server-uncaught", "http-5xx", "canary-breach",
  "health-failed", "drain-failed", "local-parser-threw", "path-escape", "proto-pollution",
]);

function sequence(seed: number, n: number) {
  const rng = mulberry32(seed);
  return Array.from({ length: n }, () => rng());
}

// ---------------------------------------------------------------------------
// Mulberry32
// ---------------------------------------------------------------------------

describe("mulberry32", () => {
  it("is deterministic for the same seed", () => {
    assert.deepEqual(sequence(42, 32), sequence(42, 32));
    assert.deepEqual(sequence(1, 16), sequence(1, 16));
  });
  it("differs across seeds and stays in [0, 1)", () => {
    assert.notDeepEqual(sequence(42, 16), sequence(43, 16));
    for (const seed of [0, 1, 2, 9999, 10000, 0xffffffff]) {
      for (const v of sequence(seed, 64)) assert.ok(v >= 0 && v < 1, `seed ${seed} value ${v}`);
    }
  });
  it("randInt/pick helpers are reproducible under the same rng", () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    const intsA = Array.from({ length: 20 }, () => randInt(a, 1, 6));
    const intsB = Array.from({ length: 20 }, () => randInt(b, 1, 6));
    assert.deepEqual(intsA, intsB);
    assert.ok(intsA.every((n) => n >= 1 && n <= 6));
    const c = mulberry32(9);
    const d = mulberry32(9);
    assert.equal(pick(c, ["x", "y", "z"]), pick(d, ["x", "y", "z"]));
  });
});

// ---------------------------------------------------------------------------
// Deterministic bot plans + builders
// ---------------------------------------------------------------------------

describe("planBot determinism", () => {
  it("produces identical plans for identical (seed, ctx)", () => {
    for (const seed of [1, 2, 7, 42, 9999, 10000]) {
      assert.deepEqual(planBot(seed, CTX), planBot(seed, CTX), `seed ${seed}`);
    }
  });
  it("differs across seeds, stamps the marker, and bounds actions", () => {
    assert.notDeepEqual(planBot(1, CTX), planBot(2, CTX));
    for (let seed = 1; seed <= 50; seed++) {
      const plan = planBot(seed, CTX);
      assert.equal(plan.marker, `V14CHAOS-${seed}`);
      assert.ok(plan.actions.length >= 1 && plan.actions.length <= 4);
      for (const a of plan.actions) assert.ok(["binary", "json", "state", "http"].includes(a.kind));
    }
  });
  it("builds byte-identical frames for the same plan and forges the canary hash",
    () => {
      const runtime = {
        marker: "V14CHAOS-7",
        canaryRoomHash: roomIdHash(CTX.canaryRoomId),
        ownRoomHash: 12345,
        nowMs: 1700000000000,
      };
      const forged = planBot(7, CTX).actions.find((a: any) => a.kind === "binary" && a.variant === "forgedCanary");
      if (forged) {
        const buf = buildChaosFrame(forged, runtime);
        assert.deepEqual(buf, buildChaosFrame(forged, runtime));
        const header = decodeHeader(buf);
        assert.equal(header?.roomId, roomIdHash(CTX.canaryRoomId));
        assert.ok(buf.includes(Buffer.from("V14CHAOS-7")));
      } else {
        // Find any seed <= 200 with a forgedCanary action (deterministic search).
        let found = null;
        for (let s = 1; s <= 200 && !found; s++) {
          found = planBot(s, CTX).actions.find((a: any) => a.kind === "binary" && a.variant === "forgedCanary") ?? null;
          if (found) {
            const buf = buildChaosFrame(found, { ...runtime, marker: `V14CHAOS-${s}` });
            assert.equal(decodeHeader(buf)?.roomId, roomIdHash(CTX.canaryRoomId));
          }
        }
        assert.ok(found, "expected a forgedCanary variant within seeds 1..200");
      }
      // Truncated variants never exceed the header size.
      for (let s = 1; s <= 100; s++) {
        for (const a of planBot(s, CTX).actions) {
          if (a.kind !== "binary") continue;
          const buf = buildChaosFrame(a, runtime);
          if (a.frame.truncateTo !== null) assert.ok(buf.length <= a.frame.truncateTo, `seed ${s}`);
        }
      }
    });
  it("builds deterministic JSON incl. proto-pollution and deep-nest variants", () => {
    const runtime = { ...CTX, ownRoomId: "own-room", roomIdCanary: CTX.canaryRoomId, marker: "V14CHAOS-3", seed: 3, tokenB: "tok", userB: "u", passB: "p" };
    let sawProto = false;
    let sawDeep = false;
    for (let s = 1; s <= 200; s++) {
      for (const a of planBot(s, CTX).actions) {
        if (a.kind !== "json") continue;
        const one = buildChaosJson(a, { ...runtime, marker: `V14CHAOS-${s}`, seed: s });
        const two = buildChaosJson(a, { ...runtime, marker: `V14CHAOS-${s}`, seed: s });
        assert.deepEqual(one.buffer ?? one.text, two.buffer ?? two.text, `seed ${s} ${a.variant}`);
        if (a.variant === "protoTop" || a.variant === "ctorProto") {
          sawProto = true;
          assert.ok(one.text.includes("__proto__") || one.text.includes("constructor"));
        }
        if (a.variant === "deepNest") sawDeep = true;
      }
    }
    assert.ok(sawProto && sawDeep, "expected proto + deepNest variants within seeds 1..200");
    assert.equal(({} as Record<string, unknown>).polluted, undefined, "client Object.prototype must stay clean");
  });
});

// ---------------------------------------------------------------------------
// Local parser oracles + stderr tiers + args
// ---------------------------------------------------------------------------

describe("local parser oracles", () => {
  it("real frame decoders never throw and the path jail never escapes", () => {
    const runtime = { marker: "V14CHAOS-5", canaryRoomHash: roomIdHash(CTX.canaryRoomId), ownRoomHash: 99, nowMs: 123 };
    const buffers = [];
    for (let s = 1; s <= 150; s++) {
      for (const a of planBot(s, CTX).actions) {
        if (a.kind === "binary") buffers.push(buildChaosFrame(a, { ...runtime, marker: `V14CHAOS-${s}` }));
      }
    }
    buffers.push(Buffer.alloc(0), Buffer.from([0xff, 0xfe]), Buffer.alloc(31, 0x59));
    const local = exerciseLocalParsers(buffers);
    assert.deepEqual(local.throws, []);
    assert.deepEqual(local.escapes, []);
    assert.ok(local.denied > 0, "traversal probes must be denied by safeJoinPath");
  });
});

describe("classifyStderrChunk tiers", () => {
  it("flags uncaught/unhandled, keeps SyntaxError benign, surfaces TypeErrors", () => {
    assert.equal(classifyStderrChunk("x uncaughtException: boom").uncaught, true);
    assert.equal(classifyStderrChunk("UnhandledPromiseRejection").uncaught, true);
    const benign = classifyStderrChunk("[hub] handler error: SyntaxError: Unexpected token }");
    assert.equal(benign.uncaught, false);
    assert.equal(benign.benignSyntax, 1);
    assert.deepEqual(benign.unexpected, []);
    const bad = classifyStderrChunk("[hub] handler error: TypeError: Cannot read properties of null (reading 'type')");
    assert.equal(bad.unexpected.length, 1);
    assert.deepEqual(classifyStderrChunk("[hub] agent online: x\nnormal log").unexpected, []);
  });
  it("suspect attribution matches null-type errors only to nullMessage plans", () => {
    const withNull = { actions: [{ kind: "json", variant: "nullMessage" }] };
    const binaryOnly = { actions: [{ kind: "binary", variant: "forgedCanary" }] };
    const detail = "TypeError: Cannot read properties of null (reading 'type')";
    assert.equal(planSuspectsForError(withNull, detail), true);
    assert.equal(planSuspectsForError(binaryOnly, detail), false);
  });
});

describe("parseChaosArgs", () => {
  it("defaults to the 10k gauntlet shape and parses --seed replay", () => {
    const d = parseChaosArgs([]);
    assert.equal(d.seeds, 10000);
    assert.equal(d.concurrency, 20);
    const one = parseChaosArgs(["--seed", "4242", "--concurrency", "4", "--seed-dir", "/tmp/x", "--json-out", "/tmp/y.json"]);
    assert.equal(one.seed, 4242);
    assert.equal(one.concurrency, 4);
    assert.equal(one.seedDir, "/tmp/x");
    assert.equal(one.jsonOut, "/tmp/y.json");
  });
  it("rejects unknown flags and bad ranges", () => {
    assert.throws(() => parseChaosArgs(["--nope"]), /unknown argument/);
    assert.throws(() => parseChaosArgs(["--seeds"]), /requires a value/);
    assert.throws(() => parseChaosArgs(["--seeds", "0"]), /1\.\.1000000/);
    assert.throws(() => parseChaosArgs(["--seed", "0"]), />= 1/);
    assert.throws(() => parseChaosArgs(["--concurrency", "0"]), /1\.\.100/);
  });
});

// ---------------------------------------------------------------------------
// Live gauntlet smoke (50 seeds) + saved-seed replay
// ---------------------------------------------------------------------------

describe("live chaos gauntlet smoke", () => {
  it("runs seeds 1..50 against the real server with all hard invariants held", async () => {
    const seedDir = mkdtempSync(join(tmpdir(), "yoyo-v14-chaos-test-"));
    try {
      const report = await runChaosGauntlet({
        seeds: 50,
        concurrency: 5,
        seedDir,
        quiet: true,
      });
      assert.equal(report.seedsRun, 50);
      assert.equal(report.stats.bots, 50);
      assert.ok(report.stats.actions > 0);
      assert.equal(report.stats.http5xx, 0);
      assert.equal(report.stats.canaryBreaches, 0);
      assert.equal(report.drain.ok, true, `drain failed: ${report.drain.end?.onlineAgents}/${report.drain.end?.connectedControllers}/${report.drain.end?.activeRooms}`);
      assert.equal(report.health.healthz, 200);
      assert.equal(report.health.readyz, 200);
      assert.ok(report.durationMs < 60000, `50-seed smoke hung (${report.durationMs}ms)`);

      const hard = report.failures.filter((f: any) => HARD_FAILURE_KINDS.has(f.kind));
      assert.deepEqual(hard, [], `hard invariant failures: ${JSON.stringify(hard.slice(0, 5))}`);

      // Every reported per-seed failure must have a repro file on disk.
      const failedSeeds = [...new Set(report.failures.filter((f: any) => f.seed >= 1).map((f: any) => f.seed))];
      for (const seed of failedSeeds) {
        const file = join(seedDir, `seed-${seed}.json`);
        assert.ok(existsSync(file), `missing repro file for seed ${seed}`);
        const saved = JSON.parse(readFileSync(file, "utf8"));
        assert.equal(saved.seed, seed);
        assert.ok(Array.isArray(saved.plan.actions));
        assert.ok(saved.failures.length > 0);
      }
      // Soft findings (caught hub handler errors) are surfaced, not hidden:
      // if present they must be exactly the attributed, repro-backed kind.
      for (const f of report.failures) assert.equal(f.kind, "server-handler-error", `unexpected soft kind ${f.kind}`);
    } finally {
      rmSync(seedDir, { recursive: true, force: true });
    }
  });

  it("replays every currently saved seed file in test/seeds/v14-chaos/ cleanly (0 regressions)", async () => {
    if (!existsSync(REPO_SEED_DIR)) return;
    const files = readdirSync(REPO_SEED_DIR).filter((f) => /^seed-\d+\.json$/.test(f)).sort();
    if (files.length === 0) return;
    const seeds = [];
    for (const file of files) {
      const saved = JSON.parse(readFileSync(join(REPO_SEED_DIR, file), "utf8"));
      const seed = Number(saved.seed);
      assert.ok(Number.isInteger(seed) && seed >= 1, `${file} has no valid seed`);
      seeds.push(seed);
    }
    const replayDir = mkdtempSync(join(tmpdir(), "yoyo-v14-chaos-replay-"));
    try {
      const report = await runChaosGauntlet({
        seedsList: seeds,
        concurrency: Math.min(5, seeds.length),
        seedDir: replayDir,
        quiet: true,
      });
      assert.equal(
        report.failures.length,
        0,
        `regression: saved chaos seeds must pass with 0 failures (got ${JSON.stringify(report.failures.slice(0, 5))})`,
      );
    } finally {
      rmSync(replayDir, { recursive: true, force: true });
    }
  });
});
