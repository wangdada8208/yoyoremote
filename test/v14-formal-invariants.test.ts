/**
 * YoYoRemote v14 — formal invariant verification tests.
 *
 * Runs the exhaustive bounded-BFS models and the real-implementation
 * cross-checks from `formal/v14-invariants.ts`:
 *   Model 1  auth/token/session isolation      (I1, I2, I4a)
 *   Model 2  room lifecycle + anti-stuck keys  (I3, "不软锁")
 *   Model 3  chunked .yoyopart transfer + E2EE epoch monotonicity (I4b, "不复制")
 *   Cross    RoomManager, TokenRegistry/Auth, LoginLockout,
 *            CodeAttemptLimiter, WsRateGuard, AntiStuckKeyGuard,
 *            ParallelChunkedTransferEngine, E2eeRekeyCoordinator
 *
 * The last test is a live-socket RelayHub probe. It is RED by design
 * until Wave 2 fixes the hub-wiring I4a gap it exposes: RelayHub does
 * not carry the login token/session in ControllerState and REST logout
 * never evicts the bound controller WebSocket, so a revoked token's
 * bound session keeps delivering input. The abstract model and the
 * TokenRegistry/Auth cross-checks prove the invariant for every gate
 * that re-resolves the token; the probe shows the wiring does not.
 *
 * Run: TMPDIR=/tmp node --test test/v14-formal-invariants.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  runFormalVerification,
  runModel1,
  runModel2,
  runModel3,
  probeHubRevocationSurvival,
  type FormalVerificationResult,
} from "../formal/v14-invariants.ts";

let cached: FormalVerificationResult | null = null;
function aggregate(): FormalVerificationResult {
  if (!cached) cached = runFormalVerification();
  return cached;
}

test("model 1: auth/token/session isolation BFS proves I1, I2, I4a", () => {
  const m1 = runModel1();
  assert.ok(m1.states.size > 1000, `model 1 explored only ${m1.states.size} states`);
  assert.deepEqual(
    m1.counterexamples,
    [],
    `model 1 counterexamples: ${JSON.stringify(m1.counterexamples, null, 2)}`,
  );
});

test("model 2: room lifecycle + anti-stuck BFS proves I3 (zero soft-lock/stuck-key/orphan)", () => {
  const m2 = runModel2();
  assert.ok(m2.states.size > 50, `model 2 explored only ${m2.states.size} states`);
  assert.deepEqual(
    m2.counterexamples,
    [],
    `model 2 counterexamples: ${JSON.stringify(m2.counterexamples, null, 2)}`,
  );
  assert.equal(m2.allRecoverable, true, "some reachable state cannot reach clean idle");
  assert.ok(
    m2.maxRecoverySteps >= 1 && m2.maxRecoverySteps <= 4,
    `worst-case recovery bound ${m2.maxRecoverySteps} steps exceeds the bounded-recovery envelope`,
  );
});

test("model 3: chunked transfer + epoch BFS proves I4b (no duplicate/corrupt commit, monotonic epoch)", () => {
  const m3 = runModel3();
  assert.ok(m3.states.size > 50, `model 3 explored only ${m3.states.size} states`);
  assert.deepEqual(
    m3.counterexamples,
    [],
    `model 3 counterexamples: ${JSON.stringify(m3.counterexamples, null, 2)}`,
  );
});

test("aggregate: statesExplored > 5000, I1/I2/I3/I4a/I4b proved, zero sync counterexamples", () => {
  const r = aggregate();
  assert.ok(r.statesExplored > 5000, `statesExplored=${r.statesExplored} must exceed 5000`);
  assert.ok(r.transitionsChecked > r.statesExplored, "transitionsChecked must cover every explored state's actions");
  assert.deepEqual(r.invariantsProved, ["I1", "I2", "I3", "I4a", "I4b"]);
  assert.deepEqual(
    r.counterexamples,
    [],
    `counterexamples (abstract models + enumerated class cross-checks): ${JSON.stringify(r.counterexamples, null, 2)}`,
  );
});

test("real-implementation cross-checks agree with the models (RoomManager/TokenRegistry/lockouts/guards/triad/transfer/rekey)", () => {
  // aggregate() includes the deterministic transition sequences driven
  // against the actual classes; any divergence would appear here as a
  // labelled counterexample trace.
  const r = aggregate();
  const cross = r.counterexamples.filter((c) => c.model.startsWith("cross-check:"));
  assert.deepEqual(cross, [], `cross-check counterexamples: ${JSON.stringify(cross, null, 2)}`);
});

test("hub wiring I4a [known counterexample]: revoked token's bound WS must not deliver input", async () => {
  const probe = await probeHubRevocationSurvival();
  assert.equal(
    probe.survived,
    false,
    [
      "I4a hub-wiring counterexample (Wave 2 fix required):",
      ...probe.trace.map((s) => `  -> ${s}`),
      `  detail: ${probe.detail}`,
    ].join("\n"),
  );
});
