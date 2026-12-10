import { test } from "node:test";
import assert from "node:assert/strict";
import { WEAKNET_PROFILES, WEAKNET_PROFILE_LIST, WeakNetChannelSimulator, InterleavedFecCodec, flatFecRecover, interleavedRecover, runWeakNetProfile, runFullWeakNetSuite, AdaptiveAbrV2, mulberry32, percentile } from "../packages/agent/src/v9-weaknet-harness.ts";

test("profiles: exact 5 with spec parameters", () => {
  assert.deepEqual(WEAKNET_PROFILE_LIST.map(p => p.id), ["p1_lan","p2_fiber","p3_lte","p4_congested_wifi","p5_burst_10pct"]);
  assert.equal(WEAKNET_PROFILES.p1_lan.oneWayDelayMs, 0.2); assert.equal(WEAKNET_PROFILES.p1_lan.baseLossPct, 0);
  assert.equal(WEAKNET_PROFILES.p2_fiber.oneWayDelayMs, 10); assert.equal(WEAKNET_PROFILES.p2_fiber.baseLossPct, 0.1);
  assert.equal(WEAKNET_PROFILES.p3_lte.oneWayDelayMs, 35); assert.equal(WEAKNET_PROFILES.p3_lte.rateKbps, 12000); assert.equal(WEAKNET_PROFILES.p3_lte.rateVariationPct, 30);
  assert.equal(WEAKNET_PROFILES.p4_congested_wifi.baseLossPct, 2.0); assert.ok(WEAKNET_PROFILES.p4_congested_wifi.bufferbloatQueueMs);
  const ge = WEAKNET_PROFILES.p5_burst_10pct.gilbertElliott!;
  assert.equal(ge.rawNetem, "gemodel 1% 99% 90% 40%"); assert.equal(ge.lossInBad, 0.90);
  // effective stationary: piB = pGB/(pGB+pBG); avg loss = piB*0.9+(1-piB)*0.001 ≈ 10%; mean burst = 1/pBG = 10
  const piB = ge.pGoodToBad / (ge.pGoodToBad + ge.pBadToGood);
  const avg = piB * ge.lossInBad + (1 - piB) * ge.lossInGood;
  assert.ok(Math.abs(avg - 0.10) < 0.005, `avg=${avg}`); assert.equal(1 / ge.pBadToGood, 10);
  // SLA gates from §2.2
  assert.equal(WEAKNET_PROFILES.p1_lan.sla.g2gP95Ms, 16); assert.equal(WEAKNET_PROFILES.p2_fiber.sla.g2gP95Ms, 35);
  assert.equal(WEAKNET_PROFILES.p5_burst_10pct.sla.fecPacketRecoveryMin, 0.50);
});

test("simulator: deterministic, P5 burst loss ≈10% with consecutive bursts, P1 lossless", () => {
  const run = (id: keyof typeof WEAKNET_PROFILES) => { const sim = new WeakNetChannelSimulator(WEAKNET_PROFILES[id], { seed: 42 }); const out = []; for (let i = 0; i < 20000; i++) out.push(sim.shape(i + 1, new Uint8Array(64), i * 16.7)); return { sim, out }; };
  const a = run("p5_burst_10pct"), b = run("p5_burst_10pct");
  assert.deepEqual(a.out.map(x => x.lost), b.out.map(x => x.lost), "seeded determinism");
  const st = a.sim.stats(); assert.ok(st.lossPct > 8 && st.lossPct < 12, `P5 loss=${st.lossPct}`);
  assert.ok(st.maxConsecutiveLoss >= 3, `burst st=${st.maxConsecutiveLoss}`);
  const lan = run("p1_lan"); assert.equal(lan.sim.stats().lost, 0);
  const fiber = run("p2_fiber"); assert.ok(fiber.sim.stats().lossPct < 0.5);
});

test("interleaved FEC recovers burst that flat FEC cannot", () => {
  const pkts = Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, data: new TextEncoder().encode(`frame-${i + 1}-payload-data`) }));
  // 4 consecutive burst losses (seq 11-14): flat K=10 group [11..20] has 4 losses -> 0; interleaved D=4 spreads 1/subgroup -> all recovered
  const lost = new Set([11, 12, 13, 14]);
  const flat = flatFecRecover(pkts, lost, { groupSize: 10 }).recovered;
  assert.equal([...lost].filter(s => flat.has(s)).length, 0, "flat recovers none of burst");
  const rec = interleavedRecover(pkts, lost, { depth: 4, groupSize: 10 });
  for (const s of lost) { assert.ok(rec.has(s), `seq ${s}`); assert.equal(new TextDecoder().decode(rec.get(s)), `frame-${s}-payload-data`); }
  // single loss baseline still works flat
  const one = flatFecRecover(pkts, new Set([15]), { groupSize: 10 }).recovered; assert.ok(one.has(15));
});

test("adaptive K shrinks as loss rises", () => {
  const c = new InterleavedFecCodec({ interleaveDepth: 4, groupSize: 10 });
  assert.equal(c.currentK, 10); c.updateLossRate(0.001); assert.equal(c.currentK, 10);
  for (let i = 0; i < 5; i++) c.updateLossRate(0.10);
  assert.ok(c.currentK <= 5, `K=${c.currentK}`); assert.ok(c.currentK >= 4);
});

test("ABR wrapper converges fast without oscillation (step-down then up)", () => {
  const abr = new AdaptiveAbrV2({ initialBitrateKbps: 500, sustainableHintKbps: 5000 });
  let convergedAt: number | null = null; let prev = 500; let reversals = 0; let lastDir = 0;
  for (let i = 0; i < 40; i++) { // 250ms cadence
    const st = abr.feed({ lossRate: 0, oneWayDelayMs: 35, rttMs: 70, nowMs: i * 250, queueDelayMs: 2 });
    const d = st.bitrateKbps - prev; const dir = d > 0 ? 1 : d < 0 ? -1 : 0;
    if (dir && lastDir && dir !== lastDir) reversals++; if (dir) lastDir = dir;
    prev = st.bitrateKbps;
    if (convergedAt === null && st.bitrateKbps >= 4000 && st.bitrateKbps <= 6000) convergedAt = i * 250;
  }
  assert.ok(convergedAt !== null && convergedAt <= 3000, `conv=${convergedAt}`);
  assert.equal(reversals, 0);
});

test("full suite: all 5 profiles PASS every SLA gate (seed 42)", () => {
  const suite = runFullWeakNetSuite({ seed: 42, frames: 1200 });
  for (const r of suite.profiles) {
    const failed = r.gates.filter(g => !g.pass);
    assert.deepEqual(failed, [], `${r.profile}: ${JSON.stringify({ g2g50: r.g2gP50Ms, g2g95: r.g2gP95Ms, fec: r.fecPacketRecoveryPct, sing: r.fecSingletonRecoveryPct, resid: r.residualLossPct, q95: r.queueDelayP95Ms, abr: r.abrConvergenceMs, finalKbps: r.abrFinalKbps, fo: r.failoverP95Ms, ratio: r.renderedRatio, freeze: r.maxFreezeMs, lossPct: r.simStats.lossPct, fecAcct: r.fec, trace: r.abrTrace.slice(0, 14) })}`);
    assert.equal(r.corruptRendered, 0);
    assert.ok(r.failoverP95Ms <= 50);
  }
  assert.equal(suite.verdict, "PASS");
});

test("P5 interleaved beats flat on packet recovery", () => {
  const il = runWeakNetProfile(WEAKNET_PROFILES.p5_burst_10pct, { seed: 42, frames: 1200 });
  const fl = runWeakNetProfile(WEAKNET_PROFILES.p5_burst_10pct, { seed: 42, frames: 1200, useInterleave: false });
  assert.ok(il.fecPacketRecoveryPct > fl.fecPacketRecoveryPct, `il=${il.fecPacketRecoveryPct} fl=${fl.fecPacketRecoveryPct}`);
  assert.ok(il.fecPacketRecoveryPct >= 50);
});

test("determinism: same seed identical metrics", () => {
  const a = runWeakNetProfile(WEAKNET_PROFILES.p3_lte, { seed: 7, frames: 300 });
  const b = runWeakNetProfile(WEAKNET_PROFILES.p3_lte, { seed: 7, frames: 300 });
  assert.equal(a.g2gP95Ms, b.g2gP95Ms); assert.equal(a.fecPacketRecoveryPct, b.fecPacketRecoveryPct); assert.equal(a.abrFinalKbps, b.abrFinalKbps);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
});
