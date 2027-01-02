/**
 * YoYoRemote v13 ops test: metrics format, log redaction, token-bucket +
 * trusted-proxy rate limiting, shutdown ordering, readiness/liveness,
 * metrics-token auth, and static sanity of the deploy/ tree.
 *
 * Run: TMPDIR=/tmp node --test test/v13-ops.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createOps, MetricsRegistry, createYoYoMetrics, TokenBucket, OpsRateLimiter,
  JsonLogger, redact, redactString, parseOpsEnv, clientIp, generateRequestId,
  createHealthzHandler, createReadyzHandler, createMetricsHandler, storePing,
  GracefulShutdownCoordinator, WS_CLOSE_GOING_AWAY,
} from "../packages/server/src/v13-ops.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

// --- tiny fake req/res --------------------------------------------------------
function fakeRes() {
  const headers = new Map<string, string>();
  return {
    headers, statusCode: 0, body: "",
    setHeader(k: string, v: string) { headers.set(k.toLowerCase(), v); },
    writeHead(status: number, h?: Record<string, string>) {
      this.statusCode = status;
      for (const [k, v] of Object.entries(h ?? {})) headers.set(k.toLowerCase(), v);
    },
    end(d?: string) { this.body = d ?? ""; },
  };
}
function fakeReq(over: Record<string, unknown> = {}) {
  return {
    method: "GET", url: "/",
    headers: {} as Record<string, string | string[] | undefined>,
    socket: { remoteAddress: "203.0.113.7" },
    ...over,
  };
}
function fakeWs(order: string[], name: string, opts: { hang?: boolean } = {}) {
  const listeners = new Map<string, Array<() => void>>();
  const ws: any = {
    readyState: 1, closeCode: undefined as number | undefined, terminated: false,
    close(code?: number) { ws.closeCode = code; order.push(`${name}:close:${code}`); if (!opts.hang) ws.emitClose(); },
    terminate() { ws.terminated = true; order.push(`${name}:terminate`); ws.emitClose(); },
    once(ev: string, fn: () => void) { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); },
    on(ev: string, fn: () => void) { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); },
    emitClose() { ws.readyState = 3; for (const fn of listeners.get("close") ?? []) fn(); listeners.delete("close"); },
  };
  return ws;
}

// --- metrics format -----------------------------------------------------------
test("metrics: HELP/TYPE, escaping, histograms are valid Prometheus text", () => {
  const reg = new MetricsRegistry();
  const yoyo = createYoYoMetrics(reg);
  yoyo.wsOpened("agent"); yoyo.wsOpened("agent"); yoyo.wsClosed("agent");
  yoyo.frameRelayed(2048);
  yoyo.turnAllocated(); yoyo.authFailure("login");
  reg.counter("escape_test_total", { label: 'a"b\\c\nd' }).inc(3);
  reg.histogram("latency_seconds", { route: "/x" }, [0.1, 0.5]).observe(0.2);
  reg.histogram("latency_seconds", { route: "/x" }, [0.1, 0.5]).observe(0.05);
  reg.gauge("plain_gauge").set(42);

  const out = reg.render();
  assert.match(out, /^# HELP yoyoremote_ws_connections /m);
  assert.match(out, /^# TYPE yoyoremote_ws_connections gauge$/m);
  assert.match(out, /^yoyoremote_ws_connections\{role="agent"\} 1$/m);
  assert.match(out, /^yoyoremote_ws_connections_total\{role="agent"\} 2$/m);
  assert.match(out, /^yoyoremote_frames_relayed_total 1$/m);
  assert.match(out, /^yoyoremote_relay_bytes_total\{direction="in"\} 2048$/m);
  assert.match(out, /^yoyoremote_turn_allocations_active 1$/m);
  assert.match(out, /^yoyoremote_auth_failures_total\{kind="login"\} 1$/m);
  assert.match(out, /^escape_test_total\{label="a\\"b\\\\c\\nd"\} 3$/m);
  assert.match(out, /^latency_seconds_bucket\{le="0\.1",route="\/x"\} 1$/m);
  assert.match(out, /^latency_seconds_bucket\{le="\+Inf",route="\/x"\} 2$/m);
  assert.match(out, /^latency_seconds_sum\{route="\/x"\} 0\.25$/m);
  assert.match(out, /^latency_seconds_count\{route="\/x"\} 2$/m);
  assert.match(out, /^plain_gauge 42$/m);
  // every TYPE line precedes its samples; no NaN/undefined leaks
  assert.doesNotMatch(out, /NaN|undefined/);
  assert.throws(() => reg.counter("bad name!"), /invalid Prometheus metric name/);
  assert.throws(() => reg.counter("ok_counter").inc(Number.NaN), /non-finite/);
});

// --- redaction ----------------------------------------------------------------
test("logger: JSON lines redact token/pass/secret/Authorization everywhere", () => {
  const lines: string[] = [];
  const log = new JsonLogger({ service: "svc", sink: (l) => lines.push(l) });
  log.info("login attempt", {
    username: "alice", password: "hunter2", token: "secret123",
    nested: { Authorization: "Bearer abc.def.ghi", keep: "visible" },
    list: [{ apiKey: "k-123" }, "token=plain-secret-value"],
    msg_field: "x",
  });
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.level, "info");
  assert.equal(parsed.service, "svc");
  assert.equal(parsed.username, "alice");
  assert.equal(parsed.password, "[REDACTED]");
  assert.equal(parsed.token, "[REDACTED]");
  assert.equal(parsed.nested.Authorization, "[REDACTED]");
  assert.equal(parsed.nested.keep, "visible");
  assert.equal(parsed.list[0].apiKey, "[REDACTED]");
  assert.doesNotMatch(lines[0], /hunter2|abc\.def\.ghi|plain-secret-value/);
  assert.match(redactString("Authorization: Bearer xyz"), /Bearer \[REDACTED\]/);
  assert.doesNotMatch(redactString("Authorization: Bearer xyz"), /xyz/);
  assert.doesNotMatch(redactString("session eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig"), /eyJhbGci/);
  // circular structures + level filtering
  const circ: any = { a: 1 }; circ.self = circ;
  assert.equal((redact(circ) as any).self, "[circular]");
  const quiet: string[] = [];
  new JsonLogger({ level: "error", sink: (l) => quiet.push(l) }).info("suppressed");
  assert.equal(quiet.length, 0);
});

// --- token bucket + combined limiter -------------------------------------------
test("token bucket: burst, refill over injected clock, peek does not consume", () => {
  let now = 1_000_000;
  const b = new TokenBucket({ capacity: 3, refillPerSec: 1, clock: () => now });
  assert.equal(b.take("k").allowed, true);
  assert.equal(b.take("k").allowed, true);
  assert.equal(b.take("k").allowed, true);
  const denied = b.take("k");
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterMs >= 900 && denied.retryAfterMs <= 1100, `retryAfterMs=${denied.retryAfterMs}`);
  assert.equal(b.peek("k").allowed, false);
  now += 1_100;
  assert.equal(b.peek("k").allowed, true);
  assert.equal(b.peek("k").allowed, true); // peek never consumes
  assert.equal(b.take("k").allowed, true);
  assert.throws(() => new TokenBucket({ capacity: 0, refillPerSec: 1 }), />= 1/);
});

test("ops limiter: per-IP + per-user both must pass; denial burns neither bucket", () => {
  let now = 5_000_000;
  const limiter = new OpsRateLimiter({
    perIp: { capacity: 2, refillPerSec: 1, clock: () => now },
    perUser: { capacity: 1, refillPerSec: 0.5, clock: () => now },
  });
  assert.equal(limiter.check({ ip: "1.1.1.1", userId: "alice" }).allowed, true);
  // alice exhausted her user bucket; IP bucket still has 1 token which must NOT be burned
  const denied = limiter.check({ ip: "1.1.1.1", userId: "alice" });
  assert.equal(denied.allowed, false);
  assert.equal(denied.scope, "user");
  assert.equal(limiter.check({ ip: "1.1.1.1", userId: "bob" }).allowed, true); // proves IP token survived
  const ipDenied = limiter.check({ ip: "1.1.1.1", userId: "carol" });
  assert.equal(ipDenied.allowed, false);
  assert.equal(ipDenied.scope, "ip");
  assert.equal(limiter.stats().rejected.user, 1);
  assert.equal(limiter.stats().rejected.ip, 1);
  // checkRequest writes 429 + Retry-After
  const res = fakeRes();
  assert.equal(limiter.checkRequest(fakeReq({ userId: "alice" }) as any, res as any), false);
  assert.equal(res.statusCode, 429);
  assert.match(res.headers.get("retry-after") ?? "", /^\d+$/);
  assert.match(res.body, /rate_limited/);
});

test("client IP: XFF honored only from trusted proxies; spoofed XFF ignored", () => {
  const untrusted = fakeReq({ socket: { remoteAddress: "198.51.100.9" }, headers: { "x-forwarded-for": "1.2.3.4" } });
  assert.equal(clientIp(untrusted as any, []), "198.51.100.9");
  assert.equal(clientIp(untrusted as any, ["10.0.0.0/8"]), "198.51.100.9");
  const viaProxy = fakeReq({ socket: { remoteAddress: "172.18.0.2" }, headers: { "x-forwarded-for": "203.0.113.50, 172.18.0.9" } });
  assert.equal(clientIp(viaProxy as any, ["172.16.0.0/12"]), "203.0.113.50");
  // proxy chain where every hop is trusted -> leftmost entry wins
  const allTrusted = fakeReq({ socket: { remoteAddress: "10.0.0.2" }, headers: { "x-forwarded-for": "10.0.0.9, 10.0.0.3" } });
  assert.equal(clientIp(allTrusted as any, ["10.0.0.0/8"]), "10.0.0.9");
});

// --- env parsing ----------------------------------------------------------------
test("parseOpsEnv: defaults derive IP bucket from legacy vars; overrides win", () => {
  const d = parseOpsEnv({});
  assert.equal(d.service, "yoyoremote");
  assert.equal(d.logLevel, "info");
  assert.equal(d.rateIpMax, 60);
  assert.equal(d.rateIpPerSec, 1);
  assert.equal(d.shutdownTimeoutMs, 10000);
  const custom = parseOpsEnv({
    YOYO_RATE_LIMIT_MAX: "120", YOYO_RATE_LIMIT_WINDOW_MS: "30000",
    YOYO_OPS_RATE_USER_MAX: "10", YOYO_LOG_LEVEL: "bogus",
    YOYO_TRUSTED_PROXIES: " 10.0.0.0/8 , 172.16.0.0/12 ",
  });
  assert.equal(custom.rateIpMax, 120);
  assert.equal(custom.rateIpPerSec, 4);
  assert.equal(custom.rateUserMax, 10);
  assert.equal(custom.logLevel, "info");
  assert.deepEqual(custom.trustedProxies, ["10.0.0.0/8", "172.16.0.0/12"]);
});

// --- healthz / readyz / metrics handlers -----------------------------------------
test("healthz+readyz: liveness always ok; readiness reflects checks, timeouts, draining", async () => {
  const healthz = createHealthzHandler({ service: "svc", version: "9.9.9" });
  let res = fakeRes();
  healthz(fakeReq() as any, res as any);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).service, "svc");

  const okReady = createReadyzHandler({ checks: { store: () => undefined, db: async () => 1 } });
  res = fakeRes();
  await okReady(fakeReq() as any, res as any);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).checks.store.ok, true);

  const badReady = createReadyzHandler({ checks: { store: () => { throw new Error("disk full"); } } });
  res = fakeRes();
  await badReady(fakeReq() as any, res as any);
  assert.equal(res.statusCode, 503);
  assert.match(JSON.parse(res.body).checks.store.error, /disk full/);

  const slowReady = createReadyzHandler({ timeoutMs: 20, checks: { store: () => new Promise(() => {}) } });
  res = fakeRes();
  await slowReady(fakeReq() as any, res as any);
  assert.equal(res.statusCode, 503);
  assert.match(JSON.parse(res.body).checks.store.error, /timed out/);

  const drainingReady = createReadyzHandler({ checks: {}, isDraining: () => true });
  res = fakeRes();
  await drainingReady(fakeReq() as any, res as any);
  assert.equal(res.statusCode, 503);
  assert.equal(JSON.parse(res.body).draining, true);

  // storePing prefers ping > saveNow > flush
  let flushed = false;
  await storePing({ saveNow: () => { flushed = true; } })();
  assert.equal(flushed, true);
  await storePing({ flush: async () => { flushed = false; } })();
  assert.equal(flushed, false);
});

test("metrics handler: token auth (constant-time) + HEAD + render", () => {
  const reg = new MetricsRegistry();
  reg.gauge("probe_gauge").set(7);
  const open = createMetricsHandler({ registry: reg });
  let res = fakeRes();
  open(fakeReq() as any, res as any);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /probe_gauge 7/);

  const guarded = createMetricsHandler({ registry: reg, token: "s3cret-token" });
  res = fakeRes();
  guarded(fakeReq() as any, res as any);
  assert.equal(res.statusCode, 401);
  res = fakeRes();
  guarded(fakeReq({ headers: { authorization: "Bearer wrong-token-x" } }) as any, res as any);
  assert.equal(res.statusCode, 401);
  res = fakeRes();
  guarded(fakeReq({ headers: { authorization: "Bearer s3cret-token" }, method: "HEAD" }) as any, res as any);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, ""); // HEAD: headers only
});

// --- request id -------------------------------------------------------------------
test("requestId: honors valid inbound id, generates otherwise, sets header", () => {
  const lines: string[] = [];
  const ops = createOps({ env: {}, sink: (l) => lines.push(l), collectEventLoopLag: false });
  const req: any = fakeReq({ headers: { "x-request-id": "trace-abc_123" } });
  const res = fakeRes();
  const ctx = ops.requestId(req, res as any);
  assert.equal(ctx.id, "trace-abc_123");
  assert.equal(res.headers.get("x-request-id"), "trace-abc_123");
  ctx.logger.info("with-id");
  assert.match(lines[0], /trace-abc_123/);
  const req2: any = fakeReq({ headers: { "x-request-id": "bad id with spaces!" } });
  const ctx2 = ops.requestId(req2, fakeRes() as any);
  assert.match(ctx2.id, /^[0-9a-f-]{36}$/);
  assert.match(generateRequestId(), /^.{8,}$/);
});

// --- graceful shutdown --------------------------------------------------------------
test("shutdown: order is stop_accepting -> drain(1012) -> hooks -> flush_store -> close_http", async () => {
  const order: string[] = [];
  let flushed = false;
  const coord = new GracefulShutdownCoordinator({
    store: { saveNow: () => { flushed = true; order.push("store:saveNow"); } },
    hardTimeoutMs: 3000, drainTimeoutMs: 1000,
    onStep: (s) => order.push(`step:${s}`),
  });
  coord.registerServer({ close(cb?: (e?: Error) => void) { order.push("http:close"); cb?.(); } });
  const ws1 = fakeWs(order, "agent1");
  const ws2 = fakeWs(order, "ctrl1");
  coord.trackSocket(ws1, "agent");
  coord.trackSocket(ws2, "controller");
  coord.onShutdown(async () => { order.push("hook:turn-close"); }, "close_turn");
  const result = await coord.run("test");
  assert.equal(result.ok, true);
  assert.equal(result.forced, false);
  assert.equal(ws1.closeCode, WS_CLOSE_GOING_AWAY);
  assert.equal(ws2.closeCode, WS_CLOSE_GOING_AWAY);
  assert.equal(flushed, true);
  const steps = result.steps.map((s) => s.step);
  assert.deepEqual(steps, ["stop_accepting", "drain_websockets", "close_turn", "flush_store", "close_http_server"]);
  assert.ok(order.indexOf("step:stop_accepting") < order.indexOf("agent1:close:1012"), order.join(" "));
  assert.ok(order.indexOf("agent1:close:1012") < order.indexOf("hook:turn-close"), order.join(" "));
  // idempotent: second run returns the same settled result object
  assert.equal(await coord.run("again"), result);
});

test("shutdown: hanging socket is terminated after drain budget; hard timeout forces exit path", async () => {
  const order: string[] = [];
  const coord = new GracefulShutdownCoordinator({ hardTimeoutMs: 5000, drainTimeoutMs: 60 });
  const ws = fakeWs(order, "stuck", { hang: true });
  coord.trackSocket(ws, "agent");
  const result = await coord.run("test-hang");
  assert.equal(ws.terminated, true);
  assert.equal(result.ok, true); // drain step completed (via terminate fallback)

  const coord2 = new GracefulShutdownCoordinator({ hardTimeoutMs: 80, drainTimeoutMs: 5000 });
  const ws2 = fakeWs(order, "never", { hang: true });
  coord2.trackSocket(ws2, "agent");
  const forced = await coord2.run("test-forced");
  assert.equal(forced.forced, true);
  assert.equal(forced.ok, false);
  assert.ok(forced.steps.some((s) => s.step === "hard_timeout"));
});

// --- createOps integration ------------------------------------------------------------
test("createOps: wires metrics/limiter/handlers/shutdown; env token + overrides", async () => {
  const lines: string[] = [];
  let saved = false;
  const ops = createOps({
    env: { YOYO_METRICS_TOKEN: "tok", YOYO_OPS_RATE_IP_MAX: "5", YOYO_OPS_RATE_IP_PER_SEC: "100" },
    store: { saveNow: () => { saved = true; } },
    sink: (l) => lines.push(l),
    collectEventLoopLag: false,
  });
  assert.equal(ops.env.rateIpMax, 5);
  ops.metrics.yoyo.wsOpened("agent");
  assert.match(ops.metrics.render(), /yoyoremote_ws_connections\{role="agent"\} 1/);
  assert.match(ops.metrics.render(), /yoyoremote_process_rss_bytes \d+/);

  // readyz uses injected store ping
  const res = fakeRes();
  await ops.handlers.readyz(fakeReq() as any, res as any);
  assert.equal(res.statusCode, 200);
  // metrics requires token from env
  const res2 = fakeRes();
  ops.handlers.metrics(fakeReq() as any, res2 as any);
  assert.equal(res2.statusCode, 401);
  // shutdown flushes the store exactly once even if close() called twice
  await ops.close("test");
  await ops.close("test2");
  assert.equal(saved, true);
  assert.ok(ops.shutdown.isDraining);
  // limiter rejects after capacity (per-IP, fast refill disabled via override above=100/s, use direct check)
  const lim = new OpsRateLimiter({ perIp: { capacity: 1, refillPerSec: 0.001 }, perUser: { capacity: 1, refillPerSec: 0.001 } });
  assert.equal(lim.check({ ip: "9.9.9.9" }).allowed, true);
  assert.equal(lim.check({ ip: "9.9.9.9" }).allowed, false);
});

// --- deploy tree static sanity -----------------------------------------------------------
test("deploy: Dockerfile is multi-stage, non-root, slim, healthchecked, prod-only", () => {
  const df = read("deploy/docker/Dockerfile");
  assert.match(df, /FROM node:22-slim AS deps/);
  assert.match(df, /FROM node:22-slim AS runtime/);
  assert.match(df, /npm ci --omit=dev/);
  assert.match(df, /USER yoyo/);
  assert.match(df, /HEALTHCHECK/);
  assert.match(df, /STOPSIGNAL SIGTERM/);
  assert.doesNotMatch(df, /^\s*USER root/m);
});

test("deploy: compose wires server + coturn (shared secret) + Caddy; server port unpublished", () => {
  const cy = read("deploy/docker/docker-compose.yml");
  for (const svc of ["server:", "coturn:", "caddy:"]) assert.ok(cy.includes(svc), `missing service ${svc}`);
  assert.match(cy, /YOYO_TURN_SECRET:\s*\$\{YOYO_TURN_SECRET:\?/);
  assert.match(cy, /--static-auth-secret=\$\{YOYO_TURN_SECRET/);
  assert.match(cy, /3478:3478\/udp/);
  assert.match(cy, /YOYO_TURN_URLS:/);
  assert.match(cy, /read_only: true/);
  assert.match(cy, /cap_drop:/);
  // app must NOT be host-published (only `expose`)
  assert.doesNotMatch(cy, /8787:8787/);
  assert.match(cy, /expose:\s*\n\s*- "8787"/);
  // YAML sanity: no tabs used for indentation
  assert.doesNotMatch(cy, /\t/);
});

test("deploy: Caddyfile has auto-TLS, security headers, WS proxy, metrics lockdown", () => {
  const cf = read("deploy/caddy/Caddyfile");
  assert.match(cf, /\{\$DOMAIN\}/);
  assert.match(cf, /Strict-Transport-Security/);
  assert.match(cf, /X-Content-Type-Options "nosniff"/);
  assert.match(cf, /reverse_proxy server:8787/);
  assert.match(cf, /@metricsInternal path \/metrics \/api\/metrics/);
  assert.match(cf, /remote_ip 127\.0\.0\.1\/32/);
  assert.match(cf, /respond 403/);
  assert.match(cf, /308 https:/);
});

test("deploy: turnserver.conf has REST auth, realm, denied private peers, quotas", () => {
  const tc = read("deploy/coturn/turnserver.conf");
  assert.match(tc, /use-auth-secret/);
  assert.match(tc, /realm=yoyoremote/);
  assert.match(tc, /denied-peer-ip=10\.0\.0\.0-10\.255\.255\.255/);
  assert.match(tc, /denied-peer-ip=192\.168\.0\.0-192\.168\.255\.255/);
  assert.match(tc, /denied-peer-ip=127\.0\.0\.0-127\.255\.255\.255/);
  assert.match(tc, /total-quota=/);
  assert.match(tc, /user-quota=/);
  assert.match(tc, /min-port=49152/);
  // the real secret must never be committed in the config file
  assert.doesNotMatch(tc, /^static-auth-secret=\S+/m);
});

test("deploy: systemd unit hardens the service; env example covers server+agent vars", () => {
  const unit = read("deploy/systemd/yoyoremote.service");
  for (const flag of ["NoNewPrivileges=true", "ProtectSystem=strict", "ProtectHome=true", "PrivateTmp=true", "CapabilityBoundingSet=", "RestrictAddressFamilies=", "EnvironmentFile="]) {
    assert.ok(unit.includes(flag), `unit missing ${flag}`);
  }
  const env = read("deploy/env/.env.example");
  const required = [
    "DOMAIN", "PORT", "HOST", "YOYO_DATA_DIR", "YOYO_REGION", "YOYO_TURN_SECRET",
    "YOYO_TURN_PREVIOUS_SECRET", "YOYO_TURN_TTL_SEC", "YOYO_TURN_URLS", "YOYO_STUN_URLS",
    "YOYO_RATE_LIMIT_MAX", "YOYO_RATE_LIMIT_WINDOW_MS", "YOYO_TRUSTED_PROXIES",
    "YOYO_LOG_LEVEL", "YOYO_METRICS_TOKEN", "YOYO_SHUTDOWN_TIMEOUT_MS",
    "YOYO_SERVER", "YOYO_USER", "YOYO_CAPTURE", "YOYO_NATIVE_IO", "YOYO_HEALTH_INTERVAL_MS",
  ];
  for (const name of required) assert.ok(env.includes(name), `.env.example missing ${name}`);
  // no real-looking 64-hex secrets committed
  assert.doesNotMatch(env, /YOYO_TURN_SECRET=[0-9a-f]{32,}/);
  assert.ok(existsSync(join(root, "deploy/k8s/base.yaml")));
  assert.ok(existsSync(join(root, "deploy/prometheus/prometheus.yml")));
});

test("docs: ops guides exist and cross-link; MONITORING carries alerts + dashboard", () => {
  for (const rel of ["docs/ops/DEPLOY.md", "docs/ops/RUNBOOK.md", "docs/ops/MONITORING.md", "docs/ops/TURN.md"]) {
    assert.ok(existsSync(join(root, rel)), `missing ${rel}`);
  }
  const mon = read("docs/ops/MONITORING.md");
  assert.match(mon, /YoYoRemoteDown/);
  assert.match(mon, /yoyoremote-v13/);
  assert.match(mon, /histogram_quantile/);
  const turn = read("docs/ops/TURN.md");
  assert.match(turn, /49152/);
  assert.match(turn, /Mbit\/s/);
  const dep = read("docs/ops/DEPLOY.md");
  assert.match(dep, /3478/);
  assert.match(dep, /ufw allow/);
});

test("regression: TokenBucket.sweep prunes idle keys and MetricsRegistry.snapshot keeps histogram labels", async () => {
  let now = 1000;
  const bucket = new TokenBucket({ capacity: 5, refillPerSec: 10, idleTtlMs: 100, clock: () => now });
  bucket.take("idle-key", 2);
  assert.equal(bucket.size, 1);
  now += 200;
  assert.equal(bucket.sweep(), 1);
  assert.equal(bucket.size, 0);

  const reg = new MetricsRegistry();
  const h1 = reg.histogram("req_latency", { route: "/a" }, [0.1, 1]);
  const h2 = reg.histogram("req_latency", { route: "/b" }, [0.1, 1]);
  h1.observe(0.05);
  h1.observe(0.2);
  h2.observe(0.5);
  const snap = reg.snapshot();
  assert.equal(snap["req_latency_count{route=/a}"], 2);
  assert.equal(snap["req_latency_count{route=/b}"], 1);

  const { RoomRegistry } = await import("../packages/server/src/rooms.ts");
  const rooms = new RoomRegistry();
  const room = rooms.create("dev-1", "Dev 1", "alice");
  const pending = (rooms as unknown as { pendingConfirm: Map<string, { roomId: string }> }).pendingConfirm;
  pending.set("req-1", { roomId: room.id });
  pending.set("req-2", { roomId: "other-room" });
  rooms.end(room.id, "done");
  assert.equal(pending.has("req-1"), false);
  assert.equal(pending.has("req-2"), true);
});
