import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CRASH_REDACTED,
  DeltaUpdateManager,
  HealthdRpcAuth,
  HostDaemon,
  HostSupervisorEngine,
  RemoteProcessManager,
  RedactedCrashReporter,
  SessionBroker,
  canonicalManifestPayload,
  computeBackoffMs,
  computeChunkHashes,
  generateDeltaSigningKeyPair,
  healthdSigningPayload,
  isProtectedSystemProcess,
  redactCrashString,
  redactCrashValue,
  signHealthdRequest,
  signManifestHmac,
  stableStringify,
  type DeltaManifest,
} from "../packages/agent/src/v8-host-daemon.ts";
import { computeSha256Hex } from "../packages/agent/src/updater.ts";
import { isProcListResMsg } from "../packages/protocol/src/v8-types.ts";

// ---------------------------------------------------------------------------
// Test doubles: deterministic scheduler + clock
// ---------------------------------------------------------------------------

interface ScheduledTask {
  fn: () => void;
  at: number;
  cancelled: boolean;
}

class FakeClock {
  t: number;
  tasks: ScheduledTask[] = [];
  constructor(start = 1_700_000_000_000) {
    this.t = start;
  }
  now = (): number => this.t;
  schedule = (fn: () => void, ms: number): ScheduledTask => {
    const task = { fn, at: this.t + ms, cancelled: false };
    this.tasks.push(task);
    return task;
  };
  cancel = (handle: unknown): void => {
    const task = handle as ScheduledTask;
    if (task) task.cancelled = true;
  };
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      const due = this.tasks
        .filter((task) => !task.cancelled && task.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.t = due.at;
      due.cancelled = true;
      due.fn();
    }
    this.t = target;
  }
  pending(): number {
    return this.tasks.filter((task) => !task.cancelled).length;
  }
}

function fakeChild(pid = 4242) {
  let exitCb: ((code: number | null, signal: string | null) => void) | undefined;
  const killed: string[] = [];
  return {
    pid,
    killed,
    handle: {
      pid,
      kill: (signal?: string) => {
        killed.push(signal ?? "TERM");
      },
      onExit: (cb: (code: number | null, signal: string | null) => void) => {
        exitCb = cb;
      },
    },
    exit(code: number | null, signal: string | null = null) {
      exitCb?.(code, signal);
    },
  };
}

function makeSupervisor(clock: FakeClock, overrides: Record<string, unknown> = {}) {
  return new HostSupervisorEngine({
    baseBackoffMs: 1000,
    maxBackoffMs: 8000,
    crashThreshold: 3,
    crashWindowMs: 60_000,
    cooldownMs: 30_000,
    healthyRunMs: 10_000,
    earlyExitMs: 5_000,
    plannedExitCodes: [0],
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
    ...overrides,
  } as never);
}

describe("HostSupervisorEngine: lifecycle, backoff & cooldown", () => {
  it("walks stopped -> starting -> running and exposes a snapshot", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    const child = fakeChild(1001);
    sup.registerChild("agent", () => child.handle);

    assert.equal(sup.getState("agent"), "stopped");
    const snap = sup.start("agent");
    assert.equal(snap.state, "running");
    assert.equal(snap.pid, 1001);
    assert.equal(snap.uptimeMs, 0);

    // Idempotent start while running.
    assert.equal(sup.start("agent").state, "running");

    const transitions = sup.getEvents().map((e) => `${e.from}->${e.to}`);
    assert.ok(transitions.includes("stopped->starting"));
    assert.ok(transitions.includes("starting->running"));

    clock.advance(2500);
    assert.equal(sup.getSnapshot("agent").uptimeMs, 2500);
  });

  it("computes exponential backoff capped at max (3s x 2^n <= 120s defaults)", () => {
    assert.equal(computeBackoffMs(0), 3000);
    assert.equal(computeBackoffMs(1), 6000);
    assert.equal(computeBackoffMs(2), 12_000);
    assert.equal(computeBackoffMs(3), 24_000);
    assert.equal(computeBackoffMs(10), 120_000);
    assert.equal(computeBackoffMs(0, { baseBackoffMs: 1000, maxBackoffMs: 8000 }), 1000);
    assert.equal(computeBackoffMs(4, { baseBackoffMs: 1000, maxBackoffMs: 8000 }), 8000);
  });

  it("schedules early-exit restarts with growing backoff", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    const children: Array<ReturnType<typeof fakeChild>> = [];
    sup.registerChild("agent", () => {
      const c = fakeChild(2000 + children.length);
      children.push(c);
      return c.handle;
    });
    sup.start("agent");

    // Crash #1 (early exit, uptime 100ms): degraded + retry in 1000ms.
    clock.advance(100);
    children[0]!.exit(1);
    let snap = sup.getSnapshot("agent");
    assert.equal(snap.state, "degraded");
    assert.equal(snap.lastExitReason, "early_exit");
    assert.equal(snap.nextRetryAt, clock.t + 1000);
    assert.equal(snap.restartCount, 1);

    clock.advance(999);
    assert.equal(sup.getState("agent"), "degraded"); // not yet
    clock.advance(1);
    assert.equal(sup.getState("agent"), "running"); // relaunched
    assert.equal(children.length, 2);

    // Crash #2: backoff doubles to 2000ms.
    clock.advance(100);
    children[1]!.exit(2);
    snap = sup.getSnapshot("agent");
    assert.equal(snap.state, "degraded");
    assert.equal(snap.nextRetryAt, clock.t + 2000);

    sup.stop("agent");
  });

  it("opens the circuit breaker after crashThreshold crashes in the window, then cools down and restarts", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    const children: Array<ReturnType<typeof fakeChild>> = [];
    sup.registerChild("agent", () => {
      const c = fakeChild(3000 + children.length);
      children.push(c);
      return c.handle;
    });
    sup.start("agent");

    children[0]!.exit(1);
    clock.advance(1000); // backoff retry -> child 2
    assert.equal(sup.getState("agent"), "running");
    children[1]!.exit(1);
    clock.advance(2000); // backoff retry -> child 3
    assert.equal(sup.getState("agent"), "running");
    children[2]!.exit(1); // 3rd crash within 60s window -> cooldown

    let snap = sup.getSnapshot("agent");
    assert.equal(snap.state, "cooldown");
    assert.equal(snap.crashesInWindow, 3);
    assert.equal(snap.cooldownUntil, clock.t + 30_000);

    // Start is refused during cooldown.
    assert.equal(sup.start("agent").state, "cooldown");

    clock.advance(29_999);
    assert.equal(sup.getState("agent"), "cooldown");
    clock.advance(1); // cooldown expires -> stopped -> starting -> running
    snap = sup.getSnapshot("agent");
    assert.equal(snap.state, "running");
    assert.equal(snap.crashesInWindow, 0);
    assert.equal(children.length, 4);

    const reasons = sup.getEvents().map((e) => e.reason);
    assert.ok(reasons.includes("crash_threshold"));
    assert.ok(reasons.includes("cooldown_expired"));
  });

  it("does not trip the breaker for crashes spread beyond the sliding window", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    const children: Array<ReturnType<typeof fakeChild>> = [];
    sup.registerChild("agent", () => {
      const c = fakeChild(4000 + children.length);
      children.push(c);
      return c.handle;
    });
    sup.start("agent");

    // Two quick crashes, then let the window slide past before the third.
    children[0]!.exit(1);
    clock.advance(1000);
    children[1]!.exit(1);
    clock.advance(2000);
    assert.equal(sup.getState("agent"), "running");
    clock.advance(61_000); // window (60s) expired for the first two crashes
    // Child has now run 61s > healthyRunMs (10s): counters also reset.
    children[2]!.exit(1);
    const snap = sup.getSnapshot("agent");
    assert.equal(snap.state, "degraded"); // backoff path, not cooldown
    assert.equal(snap.crashesInWindow, 1);
  });

  it("resets backoff/crash counters after a healthy run", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    const children: Array<ReturnType<typeof fakeChild>> = [];
    sup.registerChild("agent", () => {
      const c = fakeChild(5000 + children.length);
      children.push(c);
      return c.handle;
    });
    sup.start("agent");
    children[0]!.exit(1); // crash 1, backoff 1000
    clock.advance(1000);
    children[1]!.exit(1); // crash 2, backoff 2000
    clock.advance(2000);
    assert.equal(sup.getState("agent"), "running");
    clock.advance(11_000); // healthy run > 10s
    children[2]!.exit(1); // long run exit -> counters reset, fresh 1000ms backoff
    const snap = sup.getSnapshot("agent");
    assert.equal(snap.state, "degraded");
    assert.equal(snap.nextRetryAt, clock.t + 1000);
    assert.equal(snap.crashesInWindow, 1);
  });

  it("treats planned exits (exit code 0 / explicit stop) as clean stops with no retry", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    const child = fakeChild(6001);
    sup.registerChild("agent", () => child.handle);
    sup.start("agent");
    child.exit(0);
    const snap = sup.getSnapshot("agent");
    assert.equal(snap.state, "stopped");
    assert.equal(snap.lastExitReason, "planned");
    assert.equal(clock.pending(), 0);
    clock.advance(100_000);
    assert.equal(sup.getState("agent"), "stopped");
  });

  it("stop() is idempotent, clears timers, and kills the child once", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    const child = fakeChild(6002);
    sup.registerChild("agent", () => child.handle);
    sup.start("agent");
    child.exit(1); // degraded with a pending retry timer
    assert.equal(sup.getState("agent"), "degraded");
    assert.equal(clock.pending(), 1);

    const first = sup.stop("agent");
    const second = sup.stop("agent");
    assert.equal(first.state, "stopped");
    assert.equal(second.state, "stopped");
    assert.equal(clock.pending(), 0);
    clock.advance(100_000);
    assert.equal(sup.getState("agent"), "stopped");
  });

  it("forceRestart bypasses cooldown and resets counters", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    const children: Array<ReturnType<typeof fakeChild>> = [];
    sup.registerChild("agent", () => {
      const c = fakeChild(7000 + children.length);
      children.push(c);
      return c.handle;
    });
    sup.start("agent");
    children[0]!.exit(1);
    clock.advance(1000);
    children[1]!.exit(1);
    clock.advance(2000);
    children[2]!.exit(1);
    assert.equal(sup.getState("agent"), "cooldown");

    const snap = sup.forceRestart("agent");
    assert.equal(snap.state, "running");
    assert.equal(snap.crashesInWindow, 0);
    assert.equal(snap.backoffAttempt, 0);
  });

  it("markDegraded/markRunning move running <-> degraded without exiting", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    const child = fakeChild(8001);
    sup.registerChild("agent", () => child.handle);
    sup.start("agent");
    assert.equal(sup.markDegraded("agent").state, "degraded");
    assert.equal(sup.markRunning("agent").state, "running");
  });

  it("handleExit works without a factory callback (polling supervisors)", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    sup.registerChild("healthd", () => ({ pid: 9001 }));
    sup.start("healthd");
    const snap = sup.handleExit("healthd", { code: 3, signal: null });
    assert.equal(snap.state, "degraded");
    assert.equal(snap.lastExitCode, 3);
    clock.advance(1000);
    assert.equal(sup.getState("healthd"), "running");
  });

  it("spawn failure degrades into backoff instead of throwing", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    let attempts = 0;
    sup.registerChild("agent", () => {
      attempts += 1;
      if (attempts === 1) throw new Error("ENOENT: binary missing");
      return fakeChild(8100).handle;
    });
    const snap = sup.start("agent");
    assert.equal(snap.state, "degraded");
    assert.equal(snap.lastExitReason, "spawn_failed");
    assert.match(snap.lastError ?? "", /ENOENT/);
    clock.advance(1000);
    assert.equal(sup.getState("agent"), "running");
  });

  it("stopAll stops every registered child", () => {
    const clock = new FakeClock();
    const sup = makeSupervisor(clock);
    sup.registerChild("agent", () => fakeChild(8201).handle);
    sup.registerChild("healthd", () => fakeChild(8202).handle);
    sup.start("agent");
    sup.start("healthd");
    const snaps = sup.stopAll();
    assert.equal(snaps.length, 2);
    assert.ok(snaps.every((s) => s.state === "stopped"));
  });
});

describe("HealthdRpcAuth: HMAC loopback auth + replay window", () => {
  const SECRET = "per-boot-secret-0123456789abcdef";

  function makeAuth(clock: FakeClock) {
    return new HealthdRpcAuth({ secret: SECRET, now: clock.now, windowMs: 30_000 });
  }

  function signed(clock: FakeClock, auth: HealthdRpcAuth, overrides: Partial<Parameters<typeof auth.sign>[0]> & { timestamp?: number; nonce?: string } = {}) {
    const body = overrides.body ?? JSON.stringify({ main_loop: "ok" });
    const method = overrides.method ?? "/healthd/report";
    const timestamp = overrides.timestamp ?? clock.t;
    const nonce = overrides.nonce ?? auth.newNonce();
    const signature = signHealthdRequest(SECRET, { method, body, timestamp, nonce });
    return { method, body, timestamp, nonce, signature };
  }

  it("accepts a correctly signed /healthd/report inside the ±30s window", () => {
    const clock = new FakeClock();
    const auth = makeAuth(clock);
    const req = signed(clock, auth);
    const res = auth.verify(req);
    assert.equal(res.ok, true);
    assert.equal(res.method, "report");
  });

  it("accepts /healthd/config and bare method names", () => {
    const clock = new FakeClock();
    const auth = makeAuth(clock);
    const cfg = signed(clock, auth, { method: "/healthd/config", body: "" });
    assert.equal(auth.verify(cfg).ok, true);
    const bare = signed(clock, auth, { method: "report" });
    assert.equal(auth.verify(bare).ok, true);
  });

  it("rejects a tampered body (signature binds the body hash)", () => {
    const clock = new FakeClock();
    const auth = makeAuth(clock);
    const req = signed(clock, auth);
    const forged = { ...req, body: JSON.stringify({ main_loop: "pwned", streamer: "ok" }) };
    const res = auth.verify(forged);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "invalid_signature");
  });

  it("rejects wrong-secret signatures and constant-time-compares the digest", () => {
    const clock = new FakeClock();
    const auth = makeAuth(clock);
    const req = signed(clock, auth);
    const bad = { ...req, signature: signHealthdRequest("wrong-secret", req) };
    assert.equal(auth.verify(bad).reason, "invalid_signature");
    // Short / malformed signatures never throw.
    assert.equal(auth.verify({ ...req, signature: "abcd" }).ok, false);
    assert.equal(auth.verify({ ...req, signature: "" }).reason, "missing_signature");
  });

  it("rejects timestamps outside the ±30s replay window (both directions)", () => {
    const clock = new FakeClock();
    const auth = makeAuth(clock);
    const stale = signed(clock, auth, { timestamp: clock.t - 30_001 });
    assert.equal(auth.verify(stale).reason, "stale_timestamp");
    const future = signed(clock, auth, { timestamp: clock.t + 30_001 });
    assert.equal(auth.verify(future).reason, "stale_timestamp");
    const edgePast = signed(clock, auth, { timestamp: clock.t - 30_000 });
    assert.equal(auth.verify(edgePast).ok, true);
    const edgeFuture = signed(clock, auth, { timestamp: clock.t + 30_000 });
    assert.equal(auth.verify(edgeFuture).ok, true);
  });

  it("rejects replayed nonces even with a fresh valid signature", () => {
    const clock = new FakeClock();
    const auth = makeAuth(clock);
    const nonce = "deadbeefcafe1234";
    const first = signed(clock, auth, { nonce });
    assert.equal(auth.verify(first).ok, true);
    // Exact replay.
    assert.equal(auth.verify(first).reason, "replayed_nonce");
    // Same nonce, re-signed at a later time — still a replay.
    clock.advance(1000);
    const second = signed(clock, auth, { nonce });
    assert.equal(auth.verify(second).reason, "replayed_nonce");
    // Nonce becomes reusable after its TTL expires.
    clock.advance(31_000);
    const third = signed(clock, auth, { nonce });
    assert.equal(auth.verify(third).ok, true);
  });

  it("does not burn a nonce on a failed signature (attacker cannot DoS the legit client)", () => {
    const clock = new FakeClock();
    const auth = makeAuth(clock);
    const req = signed(clock, auth);
    const bad = { ...req, signature: "0".repeat(64) };
    assert.equal(auth.verify(bad).ok, false);
    assert.equal(auth.verify(req).ok, true);
  });

  it("rejects unknown methods and missing nonces", () => {
    const clock = new FakeClock();
    const auth = makeAuth(clock);
    const req = signed(clock, auth, { method: "/healthd/evil" });
    assert.equal(auth.verify(req).reason, "unauthorized_method");
    const noNonce = signed(clock, auth, { nonce: "" });
    assert.equal(auth.verify(noNonce).reason, "missing_nonce");
  });

  it("enforces the peer image allowlist when configured", () => {
    const clock = new FakeClock();
    const auth = new HealthdRpcAuth({
      secret: SECRET,
      now: clock.now,
      allowedPeerImagePaths: ["/usr/bin/yoyo-healthd"],
    });
    const good = signed(clock, auth);
    assert.equal(auth.verify({ ...good, peerImagePath: "/usr/bin/yoyo-healthd" }).ok, true);
    const good2 = signed(clock, auth);
    assert.equal(auth.verify({ ...good2, peerImagePath: "/tmp/evil" }).reason, "peer_not_found");
    const good3 = signed(clock, auth);
    assert.equal(auth.verify(good3).reason, "peer_not_found");
  });

  it("sign() helper round-trips through verify() and binds method/timestamp/nonce/body", () => {
    const clock = new FakeClock();
    const auth = makeAuth(clock);
    const s = auth.sign({ method: "/healthd/report", body: "{}" });
    assert.equal(auth.verify({ method: "/healthd/report", body: "{}", ...s }).ok, true);
    // Payload format is pinned (interoperability contract).
    assert.equal(
      healthdSigningPayload("/healthd/report", 1_700_000_000_000, "n1", "body"),
      `yoyo-healthd-v8|/healthd/report|1700000000000|n1|${computeSha256Hex(Buffer.from("body"))}`,
    );
  });

  it("requires a non-empty secret", () => {
    assert.throws(() => new HealthdRpcAuth({ secret: "" }), /secret/);
  });
});

describe("RedactedCrashReporter: PII redaction & bounded bundles", () => {
  const SECRETS = {
    email: "alice.dev+ops@example-corp.com",
    ipv4: "203.0.113.87",
    password: "hunter2-super-secret",
    token: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
    jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    pem: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC...\n-----END PRIVATE KEY-----",
    bearer: "Bearer abcdef1234567890ABCDEF1234567890",
  };

  it("redacts emails, IPs, passwords, tokens, JWTs and PEM keys in strings", () => {
    const line = `login failed user=${SECRETS.email} from ${SECRETS.ipv4} password=${SECRETS.password} token=${SECRETS.token} ${SECRETS.pem}`;
    const out = redactCrashString(line);
    for (const secret of [SECRETS.email, SECRETS.ipv4, SECRETS.password, SECRETS.token, SECRETS.pem]) {
      assert.ok(!out.includes(secret), `secret leaked: ${secret.slice(0, 24)}...`);
    }
    assert.ok(out.includes(CRASH_REDACTED));

    const bearerOut = redactCrashString(`Authorization: ${SECRETS.bearer}`);
    assert.ok(!bearerOut.includes("abcdef1234567890ABCDEF1234567890"));

    const jwtOut = redactCrashString(`session=${SECRETS.jwt}`);
    assert.ok(!jwtOut.includes("eyJhbGciOiJIUzI1NiJ9"));

    const urlOut = redactCrashString("connecting to https://admin:s3cr3tpass@db.internal.example:5432");
    assert.ok(!urlOut.includes("s3cr3tpass"));
    assert.ok(urlOut.includes("db.internal.example"));
  });

  it("redacts sensitive object keys wholesale, at any depth", () => {
    const out = redactCrashValue({
      user: "bob",
      password: SECRETS.password,
      nested: { api_key: "AKIA1234567890", Authorization: SECRETS.bearer, keep: "visible" },
      list: [{ token: SECRETS.token }, { note: `mail ${SECRETS.email} here` }],
      private_key: SECRETS.pem,
      session: "sess-xyz",
    }) as Record<string, unknown>;
    const serialized = JSON.stringify(out);
    for (const secret of [SECRETS.password, "AKIA1234567890", SECRETS.token, SECRETS.email, SECRETS.pem, "sess-xyz"]) {
      assert.ok(!serialized.includes(secret), `leaked: ${secret.slice(0, 20)}`);
    }
    assert.equal(out["user"], "bob");
    const nested = out["nested"] as Record<string, unknown>;
    assert.equal(nested["keep"], "visible");
    assert.equal(nested["api_key"], CRASH_REDACTED);
  });

  it("capture() builds a redacted, digest-stamped bundle and trims breadcrumbs", () => {
    const reporter = new RedactedCrashReporter({ maxBundles: 3, maxBreadcrumbs: 2, now: () => 1_700_000_000_000 });
    const err = new Error(`boom for ${SECRETS.email}`);
    const bundle = reporter.capture({
      component: "yoyo-agent",
      error: err,
      breadcrumbs: ["start", `auth ok ${SECRETS.bearer}`, "crash here"],
      context: { password: SECRETS.password, region: "kr-seoul-1", ip: SECRETS.ipv4 },
      exitCode: 1,
    });
    assert.equal(bundle.redacted, true);
    assert.match(bundle.digest, /^[0-9a-f]{64}$/);
    assert.ok(!bundle.message.includes(SECRETS.email));
    assert.ok(!JSON.stringify(bundle.context).includes(SECRETS.password));
    assert.ok(!JSON.stringify(bundle.context).includes(SECRETS.ipv4));
    assert.equal(bundle.breadcrumbs.length, 2); // capped to the last 2
    assert.ok(!bundle.breadcrumbs.join(" ").includes("abcdef1234567890"));
    assert.equal(bundle.exitCode, 1);
  });

  it("keeps only maxBundles in memory (oldest pruned)", () => {
    const reporter = new RedactedCrashReporter({ maxBundles: 2 });
    reporter.capture({ message: "one" });
    reporter.capture({ message: "two" });
    reporter.capture({ message: "three" });
    assert.equal(reporter.getBundles().length, 2);
    assert.equal(reporter.getBundles()[1]!.message, "three");
  });

  it("persists bounded, owner-only crash files and prunes old ones", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-crash-"));
    try {
      let seq = 0;
      const reporter = new RedactedCrashReporter({ dir, maxBundles: 2, idFactory: () => `c${seq++}` });
      for (let i = 0; i < 4; i++) {
        const { path: file } = await reporter.report({ message: `crash ${i} ${SECRETS.email}` });
        assert.ok(file);
        const body = await fsp.readFile(file!, "utf8");
        assert.ok(!body.includes(SECRETS.email));
        const parsed = JSON.parse(body) as Record<string, unknown>;
        assert.equal(parsed["redacted"], true);
        if (process.platform !== "win32") {
          const stat = await fsp.stat(file!);
          assert.equal(stat.mode & 0o077, 0, "crash file must be owner-only (0600)");
        }
      }
      const files = (await fsp.readdir(dir)).filter((f) => f.startsWith("crash-"));
      assert.equal(files.length, 2);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("caps oversized bundles (stack/context truncation)", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-crash-big-"));
    try {
      const reporter = new RedactedCrashReporter({ dir, maxBytesPerBundle: 4096 });
      const { path: file, bundle } = await reporter.report({
        message: "big crash",
        stack: "x".repeat(50_000),
        breadcrumbs: Array.from({ length: 50 }, (_, i) => `crumb-${i}-${"y".repeat(500)}`),
        context: { blob: "z".repeat(20_000) },
      });
      const body = await fsp.readFile(file!, "utf8");
      assert.ok(Buffer.byteLength(body, "utf8") <= 4096 + 64);
      assert.equal(bundle.redacted, true);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("reportError bridges uncaught exceptions without swallowing context", () => {
    const reporter = new RedactedCrashReporter({});
    const bundle = reporter.reportError(new TypeError(`bad ${SECRETS.ipv4}`), { component: "yoyo-healthd" });
    assert.equal(bundle.component, "yoyo-healthd");
    assert.equal(bundle.errorName, "TypeError");
    assert.ok(!bundle.message.includes(SECRETS.ipv4));
    assert.equal(bundle.exitCode, 1);
  });
});

describe("RemoteProcessManager: listing & protected-PID kill guard", () => {
  const TABLE = [
    { pid: 1, name: "init", ppid: 0 },
    { pid: 4242, name: "node", ppid: 1, cpuPct: 12.5, memMb: 240, user: "seoul" },
    { pid: 7777, name: "bash", ppid: 4242 },
    { pid: 31337, name: "lsass.exe" },
    { pid: 2222, name: "yoyo-agent" },
    { pid: 3333, name: "yoyo-healthd" },
    { pid: 8888, name: "vim", ppid: 7777 },
  ];

  function makeManager(killedRef: Array<{ pid: number; signal: string }>) {
    return new RemoteProcessManager({
      lister: { list: () => TABLE.map((p) => ({ ...p })) },
      killer: (pid, signal) => {
        killedRef.push({ pid, signal });
      },
      selfPid: 4242,
      protectedPids: [2222, 3333],
      now: () => 1_700_000_000_000,
    });
  }

  it("answers proc.list.req with a valid proc.list.res (sorted, filtered)", () => {
    const killed: Array<{ pid: number; signal: string }> = [];
    const mgr = makeManager(killed);
    const res = mgr.handleListReq({ v: 1, type: "proc.list.req", roomId: "room-1" });
    assert.equal(isProcListResMsg(res), true);
    assert.equal(res.roomId, "room-1");
    assert.equal(res.processes.length, TABLE.length);
    assert.deepEqual(
      res.processes.map((p) => p.pid),
      [...TABLE.map((p) => p.pid)].sort((a, b) => a - b),
    );
    const filtered = mgr.handleListReq({ v: 1, type: "proc.list.req", roomId: "room-1", filter: "bash" });
    assert.deepEqual(filtered.processes.map((p) => p.pid), [7777]);
    const byPid = mgr.handleListReq({ v: 1, type: "proc.list.req", roomId: "room-1", filter: "4242" });
    assert.deepEqual(byPid.processes.map((p) => p.pid), [4242]);
  });

  it("kills an ordinary user process with the requested signal", () => {
    const killed: Array<{ pid: number; signal: string }> = [];
    const mgr = makeManager(killed);
    const res = mgr.handleKill({ v: 1, type: "proc.kill", roomId: "room-1", pid: 7777, signal: "TERM" });
    assert.equal(res.ok, true);
    assert.deepEqual(killed, [{ pid: 7777, signal: "TERM" }]);
    // A killed PID is evicted from the cache, so a repeat kill is not_found.
    const again = mgr.handleKill({ v: 1, type: "proc.kill", roomId: "room-1", pid: 7777, force: true });
    assert.equal(again.ok, false);
    assert.equal(again.reason, "not_found");
    // force:true upgrades the default TERM to KILL (on a still-live process).
    const res2 = mgr.handleKill({ v: 1, type: "proc.kill", roomId: "room-1", pid: 8888, force: true });
    assert.equal(res2.ok, true);
    assert.equal(res2.signal, "KILL");
    assert.deepEqual(killed, [
      { pid: 7777, signal: "TERM" },
      { pid: 8888, signal: "KILL" },
    ]);
  });

  it("refuses PID <= 1, self PID, protected components and OS system processes", () => {
    const killed: Array<{ pid: number; signal: string }> = [];
    const mgr = makeManager(killed);
    mgr.listProcesses(); // prime cache like a prior list.req

    assert.equal(mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: 1 }).reason, "protected_pid");
    assert.equal(mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: 0 }).reason, "protected_pid");
    assert.equal(mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: -5 }).reason, "protected_pid");
    assert.equal(mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: 4242 }).reason, "self_pid");
    assert.equal(mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: 2222 }).reason, "protected_component");
    assert.equal(mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: 3333 }).reason, "protected_component");
    assert.equal(mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: 31337 }).reason, "system_process");
    assert.equal(killed.length, 0);
  });

  it("refuses unknown PIDs and invalid signals", () => {
    const killed: Array<{ pid: number; signal: string }> = [];
    const mgr = makeManager(killed);
    assert.equal(mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: 999_999 }).reason, "not_found");
    const bad = mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: 7777, signal: "STOP" as never });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "invalid_signal");
    assert.equal(killed.length, 0);
  });

  it("classifies protected OS images by basename (both Windows & POSIX)", () => {
    assert.equal(isProtectedSystemProcess("lsass.exe"), true);
    assert.equal(isProtectedSystemProcess("C:\\Windows\\System32\\csrss.exe"), true);
    assert.equal(isProtectedSystemProcess("systemd"), true);
    assert.equal(isProtectedSystemProcess("/usr/lib/systemd/systemd"), true);
    assert.equal(isProtectedSystemProcess("launchd"), true);
    assert.equal(isProtectedSystemProcess("node"), false);
    assert.equal(isProtectedSystemProcess("yoyo-agent"), false);
  });

  it("maps killer EPERM to permission_denied", () => {
    const mgr = new RemoteProcessManager({
      lister: { list: () => [{ pid: 5555, name: "owned-by-root" }] },
      killer: () => {
        const err = new Error("kill EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
      selfPid: 4242,
    });
    const res = mgr.handleKill({ v: 1, type: "proc.kill", roomId: "r", pid: 5555 });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "permission_denied");
  });

  it("default lister returns the real process table containing self", () => {
    const mgr = new RemoteProcessManager({ selfPid: process.pid });
    const res = mgr.handleListReq({ v: 1, type: "proc.list.req", roomId: "r" });
    assert.equal(isProcListResMsg(res), true);
    assert.ok(res.processes.some((p) => p.pid === process.pid));
    assert.ok(res.processes.every((p) => p.name.length > 0));
  });
});

describe("SessionBroker: spawn-in-session & honest SAS", () => {
  it("lists sessions and resolves the active console session", () => {
    const broker = new SessionBroker({
      platform: "linux",
      sessions: [
        { sessionId: 1, user: "seoul", state: "active", isConsole: true },
        { sessionId: 2, user: "guest", state: "locked" },
      ],
      activeConsoleSessionId: 1,
    });
    assert.equal(broker.listSessions().length, 2);
    assert.equal(broker.activeConsole()?.sessionId, 1);
  });

  it("spawns via the injected spawner and audits allowed + denied attempts", () => {
    const spawned: unknown[] = [];
    const broker = new SessionBroker({
      platform: "linux",
      sessions: [{ sessionId: 7, state: "active", isConsole: true }],
      spawner: (spec) => {
        spawned.push(spec);
        return { pid: 12345 };
      },
    });
    const ok = broker.spawnIn({ argv: ["gnome-system-monitor"] });
    assert.equal(ok.ok, true);
    assert.equal(ok.pid, 12345);
    assert.equal(ok.sessionId, 7);
    assert.equal(spawned.length, 1);

    assert.equal(broker.spawnIn({ sessionId: 99, argv: ["x"] }).ok, false);
    assert.equal(broker.spawnIn({ argv: [] }).ok, false);
    assert.equal(broker.getAuditLog().length, 3);
    assert.equal(broker.getAuditLog()[0]!.ok, true);
  });

  it("is honest about SAS: unavailable off Windows hostd, never a faked chord", () => {
    const linux = new SessionBroker({ platform: "linux" });
    const res = linux.sendSAS();
    assert.equal(res.ok, false);
    assert.equal(res.code, "SAS_UNAVAILABLE");
    assert.equal(linux.sasAvailability().available, false);

    const mac = new SessionBroker({ platform: "darwin" });
    assert.equal(mac.sendSAS().code, "SAS_UNAVAILABLE");
    assert.match(mac.sasAvailability().message, /CGSecureEventTap/);

    const win = new SessionBroker({ platform: "win32" });
    assert.equal(win.sasAvailability().available, true);
    assert.equal(win.sasAvailability().via, "via-hostd");
    // Portable engine has no host injection wired -> still honest.
    assert.equal(win.sendSAS().code, "SAS_UNAVAILABLE");
  });

  it("rejects winlogon-uiaccess mode off Windows", () => {
    const broker = new SessionBroker({ platform: "linux", spawner: () => ({ pid: 1 }) });
    const res = broker.spawnIn({ argv: ["x"], mode: "winlogon-uiaccess" });
    assert.equal(res.ok, false);
    assert.match(res.message, /SAS_UNAVAILABLE|only on Windows/);
  });
});

// ---------------------------------------------------------------------------
// Delta updater helpers
// ---------------------------------------------------------------------------

function hmacManifest(files: Record<string, string>, extra: Partial<DeltaManifest> = {}): { manifest: DeltaManifest; secret: string } {
  const secret = "delta-hmac-secret-v8";
  const entries = Object.entries(files).map(([p, content]) => {
    const bytes = Buffer.from(content);
    return { path: p, sha256: computeSha256Hex(bytes), size: bytes.byteLength };
  });
  const manifest: DeltaManifest = { version: "8.1.0", channel: "stable", files: entries, ...extra };
  manifest.signature = signManifestHmac(secret, manifest);
  return { manifest, secret };
}

async function seedCurrentTree(workDir: string, files: Record<string, string>): Promise<void> {
  const current = path.join(workDir, "current");
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(current, rel);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, content);
  }
}

describe("DeltaUpdateManager: signed-manifest verification", () => {
  it("verifies an HMAC-signed manifest and rejects tampering", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-hmac-"));
    try {
      const { manifest, secret } = hmacManifest({ "agent/main.txt": "hello-v8" });
      const mgr = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", hmacSecret: secret });
      assert.equal(mgr.verifyManifest(manifest).ok, true);

      const tampered: DeltaManifest = {
        ...manifest,
        files: manifest.files.map((f) => ({ ...f, sha256: "0".repeat(64) })),
      };
      const res = mgr.verifyManifest(tampered);
      assert.equal(res.ok, false);
      assert.equal(res.reason, "signature_invalid");

      const unsigned: DeltaManifest = { ...manifest, signature: undefined };
      assert.equal(mgr.verifyManifest(unsigned).reason, "signature_missing");
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("verifies an Ed25519-signed manifest (PEM and DER public keys)", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-ed-"));
    try {
      const { privateKeyPem, publicKeyPem, publicKeyDerBase64 } = generateDeltaSigningKeyPair();
      const priv = crypto.createPrivateKey(privateKeyPem);
      const bytes = Buffer.from("ed25519-signed-payload");
      const manifest: DeltaManifest = {
        version: "8.1.0",
        files: [{ path: "bin/agent", sha256: computeSha256Hex(bytes), size: bytes.byteLength }],
      };
      manifest.signature = crypto.sign(null, Buffer.from(canonicalManifestPayload(manifest), "utf8"), priv).toString("base64");

      const byPem = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", publicKey: publicKeyPem });
      assert.equal(byPem.verifyManifest(manifest).ok, true, byPem.verifyManifest(manifest).message);
      const byDer = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", publicKey: publicKeyDerBase64 });
      assert.equal(byDer.verifyManifest(manifest).ok, true);

      const forged: DeltaManifest = { ...manifest, version: "8.2.0" };
      assert.equal(byPem.verifyManifest(forged).ok, false);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("canonical payload is key-order independent (stableStringify)", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-canon-"));
    try {
      const { manifest, secret } = hmacManifest({ "a.txt": "AAA" });
      const reordered = JSON.parse(
        `{"files":${JSON.stringify(manifest.files)},"channel":"stable","version":"8.1.0","signature":"${manifest.signature}"}`,
      ) as DeltaManifest;
      const mgr = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", hmacSecret: secret });
      assert.equal(mgr.verifyManifest(reordered).ok, true);
      assert.equal(stableStringify({ b: 1, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":1}');
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("refuses manifests with no verifier configured (v8 signatures are mandatory)", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-none-"));
    try {
      const { manifest } = hmacManifest({ "a.txt": "AAA" });
      const mgr = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0" });
      const res = mgr.verifyManifest(manifest);
      assert.equal(res.ok, false);
      assert.equal(res.reason, "no_verifier_configured");
      const applied = await mgr.apply({ manifest, files: { "a.txt": Buffer.from("AAA") } });
      assert.equal(applied.ok, false);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("rejects unsafe paths, duplicate paths and malformed hashes", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-path-"));
    try {
      const secret = "s3cr3t";
      const mk = (files: DeltaManifest["files"]): DeltaManifest => {
        const m: DeltaManifest = { version: "8.1.0", files };
        m.signature = signManifestHmac(secret, m);
        return m;
      };
      const mgr = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", hmacSecret: secret });
      const goodHash = computeSha256Hex(Buffer.from("x"));
      assert.equal(mgr.verifyManifest(mk([{ path: "../escape.txt", sha256: goodHash }])).reason, "unsafe_path");
      assert.equal(mgr.verifyManifest(mk([{ path: "/abs.txt", sha256: goodHash }])).reason, "unsafe_path");
      assert.equal(
        mgr.verifyManifest(mk([{ path: "a.txt", sha256: goodHash }, { path: "a.txt", sha256: goodHash }])).reason,
        "duplicate_path",
      );
      assert.equal(mgr.verifyManifest(mk([{ path: "a.txt", sha256: "xyz" }])).reason, "invalid_file_hash");
      assert.equal(mgr.verifyManifest(mk([])).reason, "invalid_files");
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("verifyFileBytes checks whole-file SHA-256 and per-chunk hashes", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-file-"));
    try {
      const bytes = Buffer.from("0123456789ABCDEF");
      const file = {
        path: "data.bin",
        sha256: computeSha256Hex(bytes),
        size: bytes.byteLength,
        chunks: computeChunkHashes(bytes, 4),
      };
      const mgr = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", hmacSecret: "x" });
      assert.equal(mgr.verifyFileBytes(file, bytes).ok, true);
      const tampered = Buffer.from(bytes);
      tampered[9] = 0x21;
      assert.equal(mgr.verifyFileBytes(file, tampered).ok, false);
      const badChunk = { ...file, chunks: file.chunks!.map((c, i) => (i === 1 ? { ...c, sha256: "0".repeat(64) } : c)) };
      assert.equal(mgr.verifyFileBytes(badChunk, bytes).ok, false);
      assert.match(mgr.verifyFileBytes(badChunk, bytes).message, /chunk 1/);
      assert.equal(computeChunkHashes(bytes, 4).length, 4);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });
});

describe("DeltaUpdateManager: staged apply, failure quota & rollback", () => {
  it("applies a verified manifest atomically (old tree kept as backup)", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-apply-"));
    try {
      await seedCurrentTree(workDir, { "agent/main.txt": "v8.0.0-binary", "agent/lib.txt": "lib-800" });
      const { manifest, secret } = hmacManifest({ "agent/main.txt": "v8.1.0-binary", "agent/new.txt": "brand-new" });
      const statuses: string[] = [];
      const mgr = new DeltaUpdateManager({
        workDir,
        currentVersion: "8.0.0",
        hmacSecret: secret,
        onStatus: (s) => statuses.push(s.stage),
      });
      const res = await mgr.apply({
        manifest,
        files: { "agent/main.txt": Buffer.from("v8.1.0-binary"), "agent/new.txt": Buffer.from("brand-new") },
      });
      assert.equal(res.ok, true, res.message);
      assert.equal(res.stage, "verified");
      assert.equal(res.manifestVerified, true);
      assert.equal(mgr.getCurrentVersion(), "8.1.0");
      assert.equal(await fsp.readFile(path.join(workDir, "current", "agent", "main.txt"), "utf8"), "v8.1.0-binary");
      assert.equal(await fsp.readFile(path.join(workDir, "current", "agent", "new.txt"), "utf8"), "brand-new");
      // Unchanged files carried over from the staged copy of the old tree.
      assert.equal(await fsp.readFile(path.join(workDir, "current", "agent", "lib.txt"), "utf8"), "lib-800");
      // Previous tree retained whole for rollback.
      assert.equal(await fsp.readFile(path.join(workDir, "backup", "agent", "main.txt"), "utf8"), "v8.0.0-binary");
      assert.ok(statuses.includes("verifying") && statuses.includes("staging") && statuses.includes("verified"));
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("rejects a corrupted file payload without touching the current tree", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-corrupt-"));
    try {
      await seedCurrentTree(workDir, { "agent/main.txt": "good-8.0.0" });
      const { manifest, secret } = hmacManifest({ "agent/main.txt": "good-8.1.0" });
      const mgr = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", hmacSecret: secret });
      const res = await mgr.apply({ manifest, files: { "agent/main.txt": Buffer.from("evil-bytes") } });
      assert.equal(res.ok, false);
      assert.match(res.message, /SHA-256 mismatch|size mismatch/);
      assert.equal(await fsp.readFile(path.join(workDir, "current", "agent", "main.txt"), "utf8"), "good-8.0.0");
      assert.equal(mgr.getCurrentVersion(), "8.0.0");
      assert.equal(mgr.getFailureCount(), 1);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("automatically rolls back the whole tree when the post-update health check fails", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-rb-"));
    try {
      await seedCurrentTree(workDir, { "agent/main.txt": "stable-8.0.0" });
      const { manifest, secret } = hmacManifest({ "agent/main.txt": "crashing-8.1.0" });
      const mgr = new DeltaUpdateManager({
        workDir,
        currentVersion: "8.0.0",
        hmacSecret: secret,
        verifyInstalled: async () => false,
      });
      const res = await mgr.apply({ manifest, files: { "agent/main.txt": Buffer.from("crashing-8.1.0") } });
      assert.equal(res.ok, false);
      assert.equal(res.stage, "rolled_back");
      assert.equal(res.rolledBack, true);
      assert.equal(mgr.getCurrentVersion(), "8.0.0");
      assert.equal(await fsp.readFile(path.join(workDir, "current", "agent", "main.txt"), "utf8"), "stable-8.0.0");
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("halts after 3 failed attempts (failure quota) until the operator resets it", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-quota-"));
    try {
      await seedCurrentTree(workDir, { "a.txt": "v800" });
      const { manifest, secret } = hmacManifest({ "a.txt": "v810" });
      const mgr = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", hmacSecret: secret, maxFailedAttempts: 3 });
      const corrupt = { manifest, files: { "a.txt": Buffer.from("corrupt!!") } };

      assert.equal((await mgr.apply(corrupt)).ok, false);
      assert.equal((await mgr.apply(corrupt)).ok, false);
      const third = await mgr.apply(corrupt);
      assert.equal(third.ok, false);
      assert.equal(third.failureCount, 3);
      assert.equal(third.halted, true);
      assert.equal(mgr.isHalted(), true);

      // Even a perfectly good payload is refused while halted.
      const refused = await mgr.apply({ manifest, files: { "a.txt": Buffer.from("v810") } });
      assert.equal(refused.ok, false);
      assert.match(refused.message, /halted/);

      // Halt + quota survive a restart (persisted update-state.json).
      const mgr2 = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", hmacSecret: secret, maxFailedAttempts: 3 });
      assert.equal(mgr2.isHalted(), true);
      assert.equal(mgr2.getFailureCount(), 3);

      await mgr.resetFailureQuota();
      assert.equal(mgr.isHalted(), false);
      assert.equal(mgr.getFailureCount(), 0);

      const ok = await mgr.apply({ manifest, files: { "a.txt": Buffer.from("v810") } });
      assert.equal(ok.ok, true, ok.message);
      assert.equal(mgr.getCurrentVersion(), "8.1.0");
      assert.equal(mgr.getFailureCount(), 0);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("rejects downgrades and enforces minVersion floors", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-ver-"));
    try {
      const secret = "ver-secret";
      const mkManifest = (version: string, extra: Partial<DeltaManifest> = {}): DeltaManifest => {
        const bytes = Buffer.from("payload");
        const m: DeltaManifest = {
          version,
          files: [{ path: "a.txt", sha256: computeSha256Hex(bytes), size: bytes.byteLength }],
          ...extra,
        };
        m.signature = signManifestHmac(secret, m);
        return m;
      };
      const mgr = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", hmacSecret: secret });
      const down = await mgr.apply({ manifest: mkManifest("7.9.0"), files: { "a.txt": Buffer.from("payload") } });
      assert.equal(down.ok, false);
      assert.match(down.message, /not newer/);

      const floored = mkManifest("9.0.0", { minVersion: "8.5.0" });
      assert.equal(mgr.verifyManifest(floored).ok, false);
      assert.equal(mgr.verifyManifest(floored).reason, "min_version_not_met");
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("applies a delta patch onto the staged copy and verifies the result", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-patch-"));
    try {
      await seedCurrentTree(workDir, { "agent/main.txt": "base-8.0.0", "agent/keep.txt": "keep-me" });
      const patch = Buffer.from("PATCH-BYTES-8.0.0-to-8.1.0");
      const patchedMain = Buffer.from("base-8.0.0+patch");
      const manifest: DeltaManifest = {
        version: "8.1.0",
        files: [{ path: "agent/main.txt", sha256: computeSha256Hex(patchedMain), size: patchedMain.byteLength }],
        delta: { fromVersion: "8.0.0", algo: "bsdiff+zstd", patchSha256: computeSha256Hex(patch) },
      };
      const secret = "delta-secret";
      manifest.signature = signManifestHmac(secret, manifest);

      const mgr = new DeltaUpdateManager({
        workDir,
        currentVersion: "8.0.0",
        hmacSecret: secret,
        deltaApplier: async ({ stagingDir }) => {
          await fsp.writeFile(path.join(stagingDir, "agent", "main.txt"), patchedMain);
        },
      });
      const res = await mgr.apply({ manifest, patchBytes: patch });
      assert.equal(res.ok, true, res.message);
      assert.equal(await fsp.readFile(path.join(workDir, "current", "agent", "main.txt"), "utf8"), "base-8.0.0+patch");
      assert.equal(await fsp.readFile(path.join(workDir, "current", "agent", "keep.txt"), "utf8"), "keep-me");
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("rejects a delta patch whose hash does not match the manifest", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-patchbad-"));
    try {
      await seedCurrentTree(workDir, { "agent/main.txt": "base-8.0.0" });
      const manifest: DeltaManifest = {
        version: "8.1.0",
        files: [{ path: "agent/main.txt", sha256: computeSha256Hex(Buffer.from("anything")) }],
        delta: { fromVersion: "8.0.0", patchSha256: computeSha256Hex(Buffer.from("the-real-patch")) },
      };
      const secret = "delta-secret";
      manifest.signature = signManifestHmac(secret, manifest);
      const mgr = new DeltaUpdateManager({
        workDir,
        currentVersion: "8.0.0",
        hmacSecret: secret,
        deltaApplier: async () => {},
      });
      const res = await mgr.apply({ manifest, patchBytes: Buffer.from("forged-patch") });
      assert.equal(res.ok, false);
      assert.match(res.message, /patch SHA-256 mismatch/);
      assert.equal(await fsp.readFile(path.join(workDir, "current", "agent", "main.txt"), "utf8"), "base-8.0.0");
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("defers while sessions are active when deferWhenBusy is set", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-defer-"));
    try {
      const { manifest, secret } = hmacManifest({ "a.txt": "v810" });
      const mgr = new DeltaUpdateManager({ workDir, currentVersion: "8.0.0", hmacSecret: secret, deferWhenBusy: true });
      const deferred = await mgr.apply({ manifest, files: { "a.txt": Buffer.from("v810") } }, { activeSessions: 2 });
      assert.equal(deferred.ok, true);
      assert.equal(deferred.deferred, true);
      assert.equal(mgr.getCurrentVersion(), "8.0.0");
      const applied = await mgr.apply({ manifest, files: { "a.txt": Buffer.from("v810") } }, { activeSessions: 0 });
      assert.equal(applied.ok, true, applied.message);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("downloads via fetcher against downloadBaseUrl and allows only https (or opted-in local http)", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-delta-fetch-"));
    try {
      const { manifest, secret } = hmacManifest({ "a.txt": "fetched-810" });
      const seen: string[] = [];
      const mgr = new DeltaUpdateManager({
        workDir,
        currentVersion: "8.0.0",
        hmacSecret: secret,
        fetcher: async (url) => {
          seen.push(url);
          return Buffer.from("fetched-810");
        },
      });
      const res = await mgr.apply({ manifest, downloadBaseUrl: "https://releases.example/v8/" });
      assert.equal(res.ok, true, res.message);
      assert.deepEqual(seen, ["https://releases.example/v8/a.txt"]);

      const mgr2 = new DeltaUpdateManager({
        workDir,
        currentVersion: "8.1.0",
        hmacSecret: secret,
        fetcher: async () => Buffer.from("fetched-810"),
      });
      const bad = await mgr2.apply({ manifest: { ...manifest, version: "8.2.0", signature: signManifestHmac(secret, { ...manifest, version: "8.2.0" }) }, downloadBaseUrl: "http://evil.example/" });
      assert.equal(bad.ok, false);
      assert.match(bad.message, /disallowed/);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });
});

describe("HostDaemon facade", () => {
  it("wires supervisor, healthd, crash reporter, processes and sessions together", () => {
    const clock = new FakeClock();
    const daemon = new HostDaemon({
      supervisor: { now: clock.now, schedule: clock.schedule, cancel: clock.cancel },
      healthd: { secret: "facade-secret", now: clock.now },
      crash: {},
      processManager: {
        lister: { list: () => [{ pid: 4321, name: "node" }] },
        killer: () => {},
        selfPid: 4242,
      },
      sessionBroker: { platform: "linux" },
    });
    assert.ok(daemon.supervisor instanceof HostSupervisorEngine);
    assert.ok(daemon.healthd instanceof HealthdRpcAuth);
    assert.ok(daemon.crash instanceof RedactedCrashReporter);
    assert.ok(daemon.processes instanceof RemoteProcessManager);
    assert.ok(daemon.sessions instanceof SessionBroker);
    assert.equal(daemon.processes.handleListReq({ v: 1, type: "proc.list.req", roomId: "r" }).processes.length, 1);
  });
});
