/**
 * v5 RelayPool selector tests: EWMA RTT scoring, least-RTT + load-aware
 * selection, manual pinning with failover, circuit breaker lifecycle,
 * preferredRegion affinity and listNodes() snapshots.
 *
 * Run via npm test (glob pattern) under Node 22+ type-stripping.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RelayPool,
  type RelayNodeConfig,
} from "../packages/server/src/relay-selector.ts";

const NODES: RelayNodeConfig[] = [
  { id: "tokyo-1", region: "ap-tokyo", host: "tokyo.example:8443", protocol: "wss" },
  { id: "shanghai-1", region: "cn-shanghai", host: "shanghai.example:8443", protocol: "wss" },
  { id: "uswest-1", region: "us-west", host: "uswest.example:8443", protocol: "quic" },
];

function buildPool(): RelayPool {
  return new RelayPool({ nodes: NODES });
}

test("least-RTT wins across regions (Tokyo 45 vs Shanghai 12 vs US-West 140)", () => {
  const pool = buildPool();
  pool.recordProbe("tokyo-1", 45, true);
  pool.recordProbe("shanghai-1", 12, true);
  pool.recordProbe("uswest-1", 140, true);

  const picked = pool.select();
  assert.ok(picked);
  assert.equal(picked!.id, "shanghai-1");

  // RTT is EWMA-smoothed: the first sample seeds rttMs exactly.
  assert.equal(pool.listNodes().find((n) => n.id === "shanghai-1")!.rttMs, 12);
});

test("EWMA smoothing (alpha=0.3) blends subsequent samples", () => {
  const pool = new RelayPool({ nodes: [{ id: "a", region: "r", host: "h", protocol: "ws" }] });
  pool.recordProbe("a", 100, true);
  assert.equal(pool.listNodes()[0]!.rttMs, 100);
  pool.recordProbe("a", 200, true);
  // 0.7 * 100 + 0.3 * 200 = 130
  assert.equal(pool.listNodes()[0]!.rttMs, 130);
});

test("load-aware tie-breaking: heavily loaded low-RTT node loses to a milder node", () => {
  const pool = new RelayPool({
    nodes: [
      { id: "fast", region: "r1", host: "fast.h", protocol: "wss", capacity: 100 },
      { id: "mid", region: "r2", host: "mid.h", protocol: "wss", capacity: 100 },
    ],
  });
  pool.recordProbe("fast", 10, true); // score 10 * (1 + 0)   = 10
  pool.recordProbe("mid", 20, true); //  score 20 * (1 + 0)   = 20

  assert.equal(pool.select()!.id, "fast");

  // fast becomes loaded: 10 * (1 + 0.9) = 19 < 20, still wins.
  pool.setLoad("fast", 90);
  assert.equal(pool.select()!.id, "fast");

  // fast saturates: 10 * (1 + 1) = 20 == mid's 20; nudge mid genuinely
  // better with one EWMA sample: 0.7*20 + 0.3*15 = 18.5 < 20.
  pool.setLoad("fast", 100);
  pool.recordProbe("mid", 15, true);
  assert.equal(pool.select()!.id, "mid");
});

test("preferredId pins manually and fails over gracefully when its circuit opens", () => {
  const pool = new RelayPool({
    nodes: NODES,
    circuitFailureThreshold: 2,
    circuitCooldownMs: 1000,
  });
  pool.recordProbe("tokyo-1", 45, true);
  pool.recordProbe("shanghai-1", 12, true);
  pool.recordProbe("uswest-1", 140, true);

  // Auto selection picks shanghai, but the user pinned tokyo.
  assert.equal(pool.select({ preferredId: "tokyo-1" })!.id, "tokyo-1");
  assert.equal(pool.select()!.id, "shanghai-1");

  // Unknown pin falls back to auto selection.
  assert.equal(pool.select({ preferredId: "nope" })!.id, "shanghai-1");

  // Tokyo degrades: one failure keeps the pin (circuit still closed)...
  const now = 10_000;
  pool.recordProbe("tokyo-1", 0, false, now);
  assert.equal(pool.select({ preferredId: "tokyo-1", now })!.id, "tokyo-1");
  // ...two consecutive failures open the circuit -> graceful failover.
  pool.recordProbe("tokyo-1", 0, false, now);
  assert.equal(pool.select({ preferredId: "tokyo-1", now })!.id, "shanghai-1");

  // Cooldown elapses -> half-open -> recovery on a successful probe.
  pool.recordProbe("tokyo-1", 20, true, now + 1500);
  assert.equal(pool.select({ preferredId: "tokyo-1", now: now + 1500 })!.id, "tokyo-1");
});

test("circuit breaker opens after threshold failures and half-opens after cooldown", () => {
  const pool = new RelayPool({
    nodes: [{ id: "solo", region: "r", host: "h", protocol: "ws" }],
    circuitFailureThreshold: 3,
    circuitCooldownMs: 30_000,
  });
  const now = () => Date.now();

  pool.recordProbe("solo", 10, true, now());
  pool.recordProbe("solo", 0, false, now());
  let s = pool.listNodes()[0]!;
  assert.equal(s.consecutiveFailures, 1);
  assert.equal(s.circuitOpenUntil, 0); // below threshold: circuit still closed

  pool.recordProbe("solo", 0, false, now());
  s = pool.listNodes()[0]!;
  assert.equal(s.consecutiveFailures, 2);
  assert.equal(s.circuitOpenUntil, 0);

  pool.recordProbe("solo", 0, false, now());
  s = pool.listNodes()[0]!;
  assert.equal(s.consecutiveFailures, 3);
  assert.ok(s.circuitOpenUntil > now()); // opened for the cooldown window

  // While open, a lone degraded node is only reachable via the least-failed
  // fallback; add a healthy peer to prove the open circuit is skipped.
  const withPeer = new RelayPool({
    nodes: [
      { id: "bad", region: "r1", host: "bad.h", protocol: "ws" },
      { id: "good", region: "r2", host: "good.h", protocol: "wss" },
    ],
    circuitFailureThreshold: 1,
    circuitCooldownMs: 60_000,
  });
  withPeer.recordProbe("bad", 5, true, now());
  withPeer.recordProbe("good", 8, true, now());
  withPeer.recordProbe("bad", 0, false, now()); // bad's circuit opens immediately
  assert.equal(withPeer.select()!.id, "good");

  // Cooldown expiry half-opens: selectable again, counters reset.
  const halfOpen = pool.select({ now: now() + 60_000 });
  assert.ok(halfOpen);
  assert.equal(halfOpen!.id, "solo");
  s = pool.listNodes()[0]!;
  assert.equal(s.consecutiveFailures, 0);
  assert.equal(s.circuitOpenUntil, 0);
  assert.equal(s.healthy, true);

  // A success after recovery EWMA-smooths from the last known RTT.
  pool.recordProbe("solo", 50, true, now());
  s = pool.listNodes()[0]!;
  assert.equal(s.healthy, true);
  assert.ok(Math.abs(s.rttMs - 22) < 1e-9); // 0.7*10 + 0.3*50
});

test("preferredRegion affinity bonus reorders an otherwise-close race", () => {
  const pool = new RelayPool({
    nodes: [
      { id: "a", region: "alpha", host: "a.h", protocol: "wss" },
      { id: "b", region: "beta", host: "b.h", protocol: "wss" },
    ],
  });
  pool.recordProbe("a", 100, true);
  pool.recordProbe("b", 90, true); // b wins on raw RTT

  assert.equal(pool.select()!.id, "b");

  // Bonus: a's score becomes 100 * 0.8 = 80 < 90 -> a wins with affinity.
  assert.equal(pool.select({ preferredRegion: "alpha" })!.id, "a");
});

test("empty pool selects null; removeNode prunes; listNodes is a clean snapshot", () => {
  const pool = new RelayPool();
  assert.equal(pool.select(), null);
  assert.deepEqual(pool.listNodes(), []);

  const p2 = new RelayPool({ nodes: [{ id: "x", region: "rx", host: "x.h", protocol: "ws" }] });
  assert.equal(p2.removeNode("x"), true);
  assert.equal(p2.removeNode("x"), false);
  assert.equal(p2.listNodes().length, 0);

  const p3 = buildPool();
  p3.recordProbe("tokyo-1", 45, true, 5000);
  const snapshot = p3.listNodes(5000);
  assert.equal(snapshot.length, 3);
  const tokyo = snapshot.find((n) => n.id === "tokyo-1")!;
  assert.deepEqual(Object.keys(tokyo).sort(), [
    "activeSessions",
    "capacity",
    "circuitOpenUntil",
    "consecutiveFailures",
    "healthy",
    "host",
    "id",
    "lastCheckedAt",
    "protocol",
    "region",
    "rttMs",
    "weight",
  ]);
  assert.equal(tokyo.lastCheckedAt, 5000);
  assert.equal(tokyo.healthy, true);
  // JSON-serializable for /api/v1/echo_server.
  const round = JSON.parse(JSON.stringify(snapshot));
  assert.equal(round.length, 3);
  assert.equal(round[0]!.id, "tokyo-1"); // insertion order preserved
});
