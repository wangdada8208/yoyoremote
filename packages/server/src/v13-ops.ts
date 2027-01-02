/**
 * YoYoRemote v13 — server operations module (zero external dependencies).
 *
 * One entry point, `createOps(opts)`, gives the wiring wave everything needed
 * to make the server deployable and observable without touching hub/index
 * internals:
 *
 *   const ops = createOps({
 *     store,                       // optional: { ping?, flush?, saveNow? }
 *     registerHealth: true,        // /healthz + /readyz factories (below)
 *   });
 *   // HTTP wiring example (node:http):
 *   //   if (pathname === "/healthz") return ops.handlers.healthz(req, res);
 *   //   if (pathname === "/readyz")  return ops.handlers.readyz(req, res);
 *   //   if (pathname === "/metrics") return ops.handlers.metrics(req, res);
 *   //   const requestId = ops.requestId(req, res);          // X-Request-Id
 *   //   if (!ops.limiter.checkRequest(req, res)) return;    // 429 when limited
 *   //   ops.shutdown.registerServer(server);
 *   //   ops.shutdown.trackSocket(ws, "agent");              // per WS socket
 *   //   ops.shutdown.install();                             // SIGINT/SIGTERM
 *
 * Env vars read (all optional; explicit opts always win over env):
 *   YOYO_LOG_LEVEL                 trace|debug|info|warn|error|fatal|silent (info)
 *   YOYO_SERVICE_NAME              service label in logs/metrics (yoyoremote)
 *   YOYO_VERSION                   version label (0.1.0)
 *   YOYO_METRICS_TOKEN             if set, /metrics requires `Authorization: Bearer <token>`
 *   YOYO_TRUSTED_PROXIES           comma-separated CIDRs allowed to send X-Forwarded-For
 *   YOYO_RATE_LIMIT_MAX            legacy compat: per-IP tokens per window (60)
 *   YOYO_RATE_LIMIT_WINDOW_MS      legacy compat: window for the above (60000)
 *   YOYO_OPS_RATE_IP_MAX           per-IP token-bucket capacity (else YOYO_RATE_LIMIT_MAX)
 *   YOYO_OPS_RATE_IP_PER_SEC       per-IP refill/sec (else MAX/(WINDOW_MS/1000))
 *   YOYO_OPS_RATE_USER_MAX         per-user token-bucket capacity (else IP default)
 *   YOYO_OPS_RATE_USER_PER_SEC     per-user refill/sec (else IP default)
 *   YOYO_SHUTDOWN_TIMEOUT_MS       hard shutdown deadline (10000)
 *   YOYO_SHUTDOWN_DRAIN_MS         WS drain grace before terminate (5000)
 *   YOYO_READY_TIMEOUT_MS          per-check readiness timeout (1000)
 *
 * The server's own vars (PORT, HOST, YOYO_DATA_DIR, YOYO_TURN_*, YOYO_STUN_*,
 * YOYO_REGION, ...) are intentionally NOT read here — index.ts/store.ts own
 * them. See deploy/env/.env.example for the exhaustive list.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { resolveClientIp } from "./v8-zero-trust.ts";

// ---------------------------------------------------------------------------
// Small shared types (structural — node:http req/res satisfy these)
// ---------------------------------------------------------------------------

export interface ReqLike {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string } | null;
  remoteAddress?: string;
  id?: string;
  userId?: string;
  user?: { username?: string; id?: string } | string;
  auth?: { userId?: string; username?: string };
}
export interface ResLike {
  setHeader(name: string, value: string): unknown;
  writeHead(status: number, headers?: Record<string, string>): unknown;
  end(data?: string): unknown;
  headersSent?: boolean;
  statusCode?: number;
}
export type HttpHandler = (req: ReqLike, res: ResLike) => void | Promise<void>;
export type EnvMap = Record<string, string | undefined>;
export interface StoreLike {
  ping?: () => unknown | Promise<unknown>;
  flush?: () => unknown | Promise<unknown>;
  saveNow?: () => void;
  persistent?: boolean;
}
export interface WsLike {
  readyState?: number;
  close(code?: number, reason?: string): void;
  terminate?: () => void;
  on?: (event: string, listener: () => void) => void;
  once?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
  removeListener?: (event: string, listener: () => void) => void;
}

const WS_OPEN = 1;
export const WS_CLOSE_GOING_AWAY = 1012;

// ---------------------------------------------------------------------------
// Env parsing (single place; exported so ops tooling/tests can reuse it)
// ---------------------------------------------------------------------------

export interface OpsEnv {
  service: string;
  version: string;
  logLevel: LogLevel;
  metricsToken?: string;
  trustedProxies: string[];
  rateIpMax: number;
  rateIpPerSec: number;
  rateUserMax: number;
  rateUserPerSec: number;
  shutdownTimeoutMs: number;
  shutdownDrainMs: number;
  readyTimeoutMs: number;
}

function envNum(env: EnvMap, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function envList(env: EnvMap, name: string): string[] {
  const raw = env[name];
  if (!raw) return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}
const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export function parseOpsEnv(env: EnvMap = process.env): OpsEnv {
  const ipMax = envNum(env, "YOYO_OPS_RATE_IP_MAX", envNum(env, "YOYO_RATE_LIMIT_MAX", 60));
  const windowMs = envNum(env, "YOYO_RATE_LIMIT_WINDOW_MS", 60_000);
  const ipPerSecDefault = ipMax / (windowMs / 1000);
  const rawLevel = (env.YOYO_LOG_LEVEL ?? "info").trim().toLowerCase();
  return {
    service: (env.YOYO_SERVICE_NAME ?? "yoyoremote").trim() || "yoyoremote",
    version: (env.YOYO_VERSION ?? "0.1.0").trim() || "0.1.0",
    logLevel: (LOG_LEVELS as readonly string[]).includes(rawLevel) ? (rawLevel as LogLevel) : "info",
    metricsToken: env.YOYO_METRICS_TOKEN?.trim() || undefined,
    trustedProxies: envList(env, "YOYO_TRUSTED_PROXIES"),
    rateIpMax: ipMax,
    rateIpPerSec: envNum(env, "YOYO_OPS_RATE_IP_PER_SEC", ipPerSecDefault),
    rateUserMax: envNum(env, "YOYO_OPS_RATE_USER_MAX", ipMax),
    rateUserPerSec: envNum(env, "YOYO_OPS_RATE_USER_PER_SEC", ipPerSecDefault),
    shutdownTimeoutMs: envNum(env, "YOYO_SHUTDOWN_TIMEOUT_MS", 10_000),
    shutdownDrainMs: envNum(env, "YOYO_SHUTDOWN_DRAIN_MS", 5_000),
    readyTimeoutMs: envNum(env, "YOYO_READY_TIMEOUT_MS", 1_000),
  };
}

/** Trusted-proxy aware client IP (same semantics as v8-zero-trust / ratelimit.ts). */
export function clientIp(req: ReqLike, trustedProxies: readonly string[] = []): string {
  const remote = req.socket?.remoteAddress ?? req.remoteAddress;
  return resolveClientIp(remote, req.headers?.["x-forwarded-for"], [...trustedProxies]);
}

// ---------------------------------------------------------------------------
// Prometheus metrics registry (text format 0.0.4, zero deps)
// ---------------------------------------------------------------------------

export type MetricLabels = Record<string, string>;
type MetricType = "counter" | "gauge" | "histogram";

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
export const DEFAULT_HISTOGRAM_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
export const EVENT_LOOP_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1];

function assertMetricName(name: string): void {
  if (!METRIC_NAME_RE.test(name)) throw new Error(`invalid Prometheus metric name: ${name}`);
}
function labelsKey(labels: MetricLabels): string {
  return Object.keys(labels).sort().map((k) => `${k}=${labels[k]}`).join(",");
}
function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}
function escapeHelp(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}
function formatLabels(labels: MetricLabels, extra?: MetricLabels): string {
  const merged = { ...labels, ...(extra ?? {}) };
  const keys = Object.keys(merged).sort();
  if (keys.length === 0) return "";
  return `{${keys.map((k) => `${k}="${escapeLabelValue(String(merged[k]))}"`).join(",")}}`;
}
function formatValue(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "+Inf";
  if (v === -Infinity) return "-Inf";
  return String(v);
}

interface Series { labels: MetricLabels; value: number }
interface HistogramSeries { labels: MetricLabels; buckets: number[]; counts: number[]; sum: number; count: number }
interface Family {
  name: string; help: string; type: MetricType;
  series: Map<string, Series>;
  histograms: Map<string, HistogramSeries>;
  buckets: number[];
}

export class CounterHandle {
  private readonly reg: MetricsRegistry;
  private readonly name: string;
  private readonly labels: MetricLabels;
  constructor(reg: MetricsRegistry, name: string, labels: MetricLabels) {
    this.reg = reg; this.name = name; this.labels = labels;
  }
  inc(value = 1): void { this.reg.addCounter(this.name, this.labels, value); }
  get value(): number { return this.reg.counterValue(this.name, this.labels); }
}
export class GaugeHandle {
  private readonly reg: MetricsRegistry;
  private readonly name: string;
  private readonly labels: MetricLabels;
  constructor(reg: MetricsRegistry, name: string, labels: MetricLabels) {
    this.reg = reg; this.name = name; this.labels = labels;
  }
  set(value: number): void { this.reg.setGauge(this.name, this.labels, value); }
  inc(value = 1): void { this.reg.addCounterLike("gauge", this.name, this.labels, value); }
  dec(value = 1): void { this.reg.addCounterLike("gauge", this.name, this.labels, -value); }
  get value(): number { return this.reg.gaugeValue(this.name, this.labels); }
}
export class HistogramHandle {
  private readonly reg: MetricsRegistry;
  private readonly name: string;
  private readonly labels: MetricLabels;
  private readonly buckets?: number[];
  constructor(reg: MetricsRegistry, name: string, labels: MetricLabels, buckets?: number[]) {
    this.reg = reg; this.name = name; this.labels = labels; this.buckets = buckets;
  }
  observe(value: number): void { this.reg.observeHistogram(this.name, this.labels, value, this.buckets); }
  /** Start a timer; the returned fn records elapsed seconds and returns them. */
  startTimer(extraLabels?: MetricLabels): () => number {
    const start = performance.now();
    return () => {
      const secs = (performance.now() - start) / 1000;
      this.reg.observeHistogram(this.name, { ...this.labels, ...(extraLabels ?? {}) }, secs, this.buckets);
      return secs;
    };
  }
}

export class MetricsRegistry {
  private readonly families = new Map<string, Family>();
  private collectors: Array<() => void> = [];
  /** Ready-made YoYoRemote metric handles, populated by createOps(). */
  yoyo!: YoYoMetrics;

  private family(name: string, type: MetricType, help: string, buckets: number[] = DEFAULT_HISTOGRAM_BUCKETS): Family {
    assertMetricName(name);
    let f = this.families.get(name);
    if (!f) {
      f = { name, help, type, series: new Map(), histograms: new Map(), buckets: [...buckets].sort((a, b) => a - b) };
      this.families.set(name, f);
    }
    return f;
  }
  /** Register a family up front so HELP/TYPE render even before first sample. */
  register(name: string, type: MetricType, help: string, buckets?: number[]): void {
    this.family(name, type, help, buckets);
  }
  counter(name: string, labels: MetricLabels = {}, help?: string): CounterHandle {
    this.family(name, "counter", help ?? name);
    this.ensureSeries(name, "counter", labels);
    return new CounterHandle(this, name, labels);
  }
  gauge(name: string, labels: MetricLabels = {}, help?: string): GaugeHandle {
    this.family(name, "gauge", help ?? name);
    this.ensureSeries(name, "gauge", labels);
    return new GaugeHandle(this, name, labels);
  }
  histogram(name: string, labels: MetricLabels = {}, buckets: number[] = DEFAULT_HISTOGRAM_BUCKETS, help?: string): HistogramHandle {
    const b = Array.isArray(buckets) && buckets.length > 0 ? buckets : DEFAULT_HISTOGRAM_BUCKETS;
    this.family(name, "histogram", help ?? name, b);
    this.ensureHistogram(name, labels);
    return new HistogramHandle(this, name, labels, b);
  }
  private ensureSeries(name: string, type: MetricType, labels: MetricLabels): Series {
    const f = this.family(name, type, name);
    const key = labelsKey(labels);
    let s = f.series.get(key);
    if (!s) { s = { labels: { ...labels }, value: 0 }; f.series.set(key, s); }
    return s;
  }
  private ensureHistogram(name: string, labels: MetricLabels): HistogramSeries {
    const f = this.family(name, "histogram", name);
    const key = labelsKey(labels);
    let s = f.histograms.get(key);
    if (!s) {
      s = { labels: { ...labels }, buckets: f.buckets, counts: new Array(f.buckets.length).fill(0), sum: 0, count: 0 };
      f.histograms.set(key, s);
    }
    return s;
  }
  addCounter(name: string, labels: MetricLabels, value: number): void {
    if (!Number.isFinite(value)) throw new Error(`counter ${name}: non-finite increment`);
    this.ensureSeries(name, "counter", labels).value += value;
  }
  addCounterLike(type: MetricType, name: string, labels: MetricLabels, value: number): void {
    if (!Number.isFinite(value)) throw new Error(`gauge ${name}: non-finite delta`);
    this.ensureSeries(name, type, labels).value += value;
  }
  setGauge(name: string, labels: MetricLabels, value: number): void {
    if (!Number.isFinite(value)) throw new Error(`gauge ${name}: non-finite value`);
    this.ensureSeries(name, "gauge", labels).value = value;
  }
  observeHistogram(name: string, labels: MetricLabels, value: number, buckets?: number[]): void {
    if (!Number.isFinite(value)) throw new Error(`histogram ${name}: non-finite observation`);
    if (buckets) this.family(name, "histogram", name, buckets);
    const s = this.ensureHistogram(name, labels);
    s.sum += value; s.count += 1;
    for (let i = 0; i < s.buckets.length; i++) if (value <= s.buckets[i]) s.counts[i] += 1;
  }
  counterValue(name: string, labels: MetricLabels): number { return this.families.get(name)?.series.get(labelsKey(labels))?.value ?? 0; }
  gaugeValue(name: string, labels: MetricLabels): number { return this.counterValue(name, labels); }
  /** Direct one-shot helpers (convenient at call sites without handles). */
  incCounter(name: string, labels: MetricLabels = {}, value = 1): void { this.addCounter(name, labels, value); }
  setGaugeValue(name: string, labels: MetricLabels = {}, value = 0): void { this.setGauge(name, labels, value); }
  observe(name: string, labels: MetricLabels, value: number): void { this.observeHistogram(name, labels, value); }
  /** Collector run before every render (process RSS, event-loop lag, ...). */
  addCollector(fn: () => void): void { this.collectors.push(fn); }
  removeCollector(fn: () => void): void { this.collectors = this.collectors.filter((c) => c !== fn); }
  reset(): void { this.families.clear(); this.collectors = []; }
  snapshot(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const f of this.families.values()) {
      if (f.type === "histogram") {
        for (const h of f.histograms.values()) {
          const lkey = labelsKey(h.labels);
          const suffix = lkey ? `{${lkey}}` : "";
          out[`${f.name}_sum${suffix}`] = h.sum;
          out[`${f.name}_count${suffix}`] = h.count;
        }
      } else {
        for (const s of f.series.values()) out[f.name + (labelsKey(s.labels) ? `{${labelsKey(s.labels)}}` : "")] = s.value;
      }
    }
    return out;
  }
  render(): string {
    for (const c of [...this.collectors]) { try { c(); } catch { /* collectors must never break scrape */ } }
    const lines: string[] = [];
    const names = [...this.families.keys()].sort();
    for (const name of names) {
      const f = this.families.get(name)!;
      lines.push(`# HELP ${f.name} ${escapeHelp(f.help)}`, `# TYPE ${f.name} ${f.type}`);
      if (f.type === "histogram") {
        const rows = [...f.histograms.values()].sort((a, b) => labelsKey(a.labels).localeCompare(labelsKey(b.labels)));
        for (const h of rows) {
          for (let i = 0; i < h.buckets.length; i++) {
            lines.push(`${f.name}_bucket${formatLabels(h.labels, { le: String(h.buckets[i]) })} ${formatValue(h.counts[i])}`);
          }
          lines.push(`${f.name}_bucket${formatLabels(h.labels, { le: "+Inf" })} ${formatValue(h.count)}`);
          lines.push(`${f.name}_sum${formatLabels(h.labels)} ${formatValue(h.sum)}`);
          lines.push(`${f.name}_count${formatLabels(h.labels)} ${formatValue(h.count)}`);
        }
      } else {
        const rows = [...f.series.values()].sort((a, b) => labelsKey(a.labels).localeCompare(labelsKey(b.labels)));
        for (const s of rows) lines.push(`${f.name}${formatLabels(s.labels)} ${formatValue(s.value)}`);
      }
    }
    return lines.join("\n") + "\n";
  }
}

/** Ready-made YoYoRemote metrics. Names mirror the legacy /api/metrics where one existed. */
export interface YoYoMetrics {
  wsConnections: GaugeHandle;
  wsConnectionsTotal: CounterHandle;
  httpRequestsTotal: CounterHandle;
  httpRequestDurationSeconds: HistogramHandle;
  wsMessagesTotal: CounterHandle;
  framesRelayedTotal: CounterHandle;
  bytesRelayedTotal: CounterHandle;
  framesDroppedTotal: CounterHandle;
  authFailuresTotal: CounterHandle;
  devicesOnline: GaugeHandle;
  sessionsActive: GaugeHandle;
  roomsActive: GaugeHandle;
  onlineAgents: GaugeHandle;
  connectedControllers: GaugeHandle;
  turnAllocationsTotal: CounterHandle;
  turnAllocationsActive: GaugeHandle;
  turnBytesTotal: CounterHandle;
  turnErrorsTotal: CounterHandle;
  rateLimitRejectedTotal: CounterHandle;
  rateLimitTrackedKeys: GaugeHandle;
  tunnelsActive: GaugeHandle;
  processRssBytes: GaugeHandle;
  processUptimeSeconds: GaugeHandle;
  eventLoopLagSeconds: HistogramHandle;
  eventLoopLagMaxSeconds: GaugeHandle;
  wsOpened(role?: string): void;
  wsClosed(role?: string): void;
  frameRelayed(bytes: number, labels?: MetricLabels): void;
  authFailure(kind?: string): void;
  turnAllocated(): void;
  turnReleased(): void;
  setDevicesOnline(n: number): void;
  setSessionsActive(n: number): void;
}

export function createYoYoMetrics(reg: MetricsRegistry, service = "yoyoremote"): YoYoMetrics {
  void service;
  const wsConnections = reg.gauge("yoyoremote_ws_connections", { role: "unknown" }, "WebSocket connections currently open, by role.");
  const wsConnectionsTotal = reg.counter("yoyoremote_ws_connections_total", { role: "unknown" }, "Total WebSocket connections accepted, by role.");
  const httpRequestsTotal = reg.counter("yoyoremote_http_requests_total", { method: "GET", route: "/", status: "200" }, "HTTP requests served. route MUST be a templated path (no IDs) to bound cardinality.");
  const httpRequestDurationSeconds = reg.histogram("yoyoremote_http_request_duration_seconds", { method: "GET", route: "/" }, DEFAULT_HISTOGRAM_BUCKETS, "HTTP request duration in seconds.");
  const wsMessagesTotal = reg.counter("yoyoremote_ws_messages_total", { role: "unknown", direction: "in" }, "WebSocket messages relayed, by role and direction.");
  const framesRelayedTotal = reg.counter("yoyoremote_frames_relayed_total", {}, "Video frames relayed through the hub.");
  const bytesRelayedTotal = reg.counter("yoyoremote_bytes_relayed_total", { direction: "in" }, "Bytes relayed through the hub, by direction.");
  const framesDroppedTotal = reg.counter("yoyoremote_relay_dropped_frames_total", {}, "Frames dropped by relay backpressure (legacy name kept).");
  const authFailuresTotal = reg.counter("yoyoremote_auth_failures_total", { kind: "login" }, "Authentication failures, by kind (login|register|ws|token).");
  const devicesOnline = reg.gauge("yoyoremote_devices_online", {}, "Devices currently online.");
  const sessionsActive = reg.gauge("yoyoremote_sessions_active", {}, "Remote-control sessions currently active.");
  const roomsActive = reg.gauge("yoyoremote_active_rooms", {}, "Active rooms (legacy name kept).");
  const onlineAgents = reg.gauge("yoyoremote_online_agents", {}, "Online agents (legacy name kept; mirrors devicesOnline).");
  const connectedControllers = reg.gauge("yoyoremote_connected_controllers", {}, "Connected controllers (legacy name kept).");
  const turnAllocationsTotal = reg.counter("yoyoremote_turn_allocations_total", {}, "TURN allocations granted.");
  const turnAllocationsActive = reg.gauge("yoyoremote_turn_allocations_active", {}, "TURN allocations currently active.");
  const turnBytesTotal = reg.counter("yoyoremote_turn_bytes_total", { direction: "in" }, "TURN relayed bytes, by direction.");
  const turnErrorsTotal = reg.counter("yoyoremote_turn_errors_total", {}, "TURN allocation/relay errors.");
  const rateLimitRejectedTotal = reg.counter("yoyoremote_ratelimit_rejected_total", { scope: "ip" }, "Requests rejected by the rate limiter (legacy name kept).");
  const rateLimitTrackedKeys = reg.gauge("yoyoremote_ratelimit_tracked_keys", {}, "Rate-limiter keys currently tracked.");
  const tunnelsActive = reg.gauge("yoyoremote_active_tunnels", {}, "Active tunnels (legacy name kept).");
  const processRssBytes = reg.gauge("yoyoremote_process_rss_bytes", {}, "Process resident set size in bytes (updated at scrape).");
  const processUptimeSeconds = reg.gauge("yoyoremote_process_uptime_seconds", {}, "Process uptime in seconds (updated at scrape).");
  const eventLoopLagSeconds = reg.histogram("yoyoremote_event_loop_lag_seconds", {}, EVENT_LOOP_BUCKETS, "Event-loop delay histogram in seconds (updated at scrape).");
  const eventLoopLagMaxSeconds = reg.gauge("yoyoremote_event_loop_lag_max_seconds", {}, "Max event-loop delay since last scrape, in seconds.");
  const yoyo: YoYoMetrics = {
    wsConnections, wsConnectionsTotal, httpRequestsTotal, httpRequestDurationSeconds, wsMessagesTotal,
    framesRelayedTotal, bytesRelayedTotal, framesDroppedTotal, authFailuresTotal, devicesOnline,
    sessionsActive, roomsActive, onlineAgents, connectedControllers, turnAllocationsTotal,
    turnAllocationsActive, turnBytesTotal, turnErrorsTotal, rateLimitRejectedTotal,
    rateLimitTrackedKeys, tunnelsActive, processRssBytes, processUptimeSeconds,
    eventLoopLagSeconds, eventLoopLagMaxSeconds,
    wsOpened(role = "unknown") {
      reg.gauge("yoyoremote_ws_connections", { role }).inc();
      reg.counter("yoyoremote_ws_connections_total", { role }).inc();
    },
    wsClosed(role = "unknown") { reg.gauge("yoyoremote_ws_connections", { role }).dec(); },
    frameRelayed(bytes: number, labels: MetricLabels = {}) {
      reg.counter("yoyoremote_frames_relayed_total", labels).inc();
      reg.counter("yoyoremote_relay_frames_total", labels).inc();
      if (bytes > 0) {
        reg.counter("yoyoremote_bytes_relayed_total", { direction: "in" }).inc(bytes);
        reg.counter("yoyoremote_relay_bytes_total", { direction: "in" }).inc(bytes);
      }
    },
    authFailure(kind = "login") { reg.counter("yoyoremote_auth_failures_total", { kind }).inc(); },
    turnAllocated() {
      reg.counter("yoyoremote_turn_allocations_total").inc();
      reg.gauge("yoyoremote_turn_allocations_active").inc();
    },
    turnReleased() { reg.gauge("yoyoremote_turn_allocations_active").dec(); },
    setDevicesOnline(n: number) {
      reg.setGauge("yoyoremote_devices_online", {}, n);
      reg.setGauge("yoyoremote_online_agents", {}, n);
    },
    setSessionsActive(n: number) { reg.setGauge("yoyoremote_sessions_active", {}, n); },
  };
  // Legacy tunnel/frame counter families so old dashboards keep working.
  reg.register("yoyoremote_relay_frames_total", "counter", "Frames relayed (legacy name kept).");
  reg.register("yoyoremote_relay_bytes_total", "counter", "Bytes relayed (legacy name kept).");
  reg.register("yoyoremote_tunnel_bytes_total", "counter", "Tunnel bytes (legacy name kept).");
  reg.register("yoyoremote_tunnel_frames_total", "counter", "Tunnel frames (legacy name kept).");
  return yoyo;
}

// ---------------------------------------------------------------------------
// Structured JSON logger with secret redaction
// ---------------------------------------------------------------------------

export type LogFields = Record<string, unknown>;
export type LogSink = (line: string) => void;
const LEVEL_NUM: Record<LogLevel, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: 70 };
const SECRET_KEY_RE = /(access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|password|passwd|pwd|secret|authorization|cookie|set-cookie|api[_-]?key|apikey|pairing[_-]?code|credential|private[_-]?key|client[_-]?secret)/i;
const REDACTED = "[REDACTED]";

/**
 * String-level secret scrubbing for free-text fields (log messages, detail
 * strings). Order matters: `Authorization: Bearer <jwt>` must collapse to a
 * single redaction, so the full-header form is handled before the generic
 * `key=value` form.
 */
export function redactString(text: string): string {
  return text
    .replace(/\bauthorization\s*[:=]\s*bearer\s+\S+/gi, `Authorization: Bearer ${REDACTED}`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    .replace(/((?:token|password|passwd|secret|authorization|api[_-]?key)\s*[:=]\s*)(?!Bearer\b)("[^\"]*"|'[^']*'|[^\s&,;\"']+)/gi, `$1${REDACTED}`)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, REDACTED);
}

export function redact(value: unknown, depth = 0, seen = new Set<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return value;
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message), stack: value.stack ? redactString(value.stack) : undefined };
  }
  if (typeof value !== "object") return String(value);
  if (depth > 6) return "[truncated]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? REDACTED : redact(v, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export class JsonLogger {
  readonly level: LogLevel;
  private readonly opts: { service?: string; level?: LogLevel; sink?: LogSink; bindings?: LogFields; now?: () => number };
  constructor(
    opts: { service?: string; level?: LogLevel; sink?: LogSink; bindings?: LogFields; now?: () => number } = {},
  ) {
    this.opts = opts;
    this.level = opts.level ?? "info";
  }
  child(bindings: LogFields): JsonLogger {
    return new JsonLogger({ ...this.opts, bindings: { ...(this.opts.bindings ?? {}), ...bindings } });
  }
  private emit(level: LogLevel, msg: string, fields?: LogFields): void {
    if (LEVEL_NUM[level] < LEVEL_NUM[this.level] || this.level === "silent") return;
    const base: LogFields = {
      ts: new Date(this.opts.now ? this.opts.now() : Date.now()).toISOString(),
      level,
      levelNum: LEVEL_NUM[level],
      service: this.opts.service ?? "yoyoremote",
      msg: redactString(String(msg)),
      ...(this.opts.bindings ?? {}),
    };
    const clean = redact({ ...base, ...(fields ?? {}) }) as LogFields;
    // Bindings/fields must not be able to spoof level/ts/service identity keys silently — keep emitted ones authoritative.
    clean.ts = base.ts; clean.level = base.level; clean.service = base.service; clean.msg = base.msg;
    const line = JSON.stringify(clean);
    try {
      if (this.opts.sink) this.opts.sink(line);
      else console.log(line);
    } catch { /* logging must never crash the host */ }
  }
  private split(args: unknown[]): { msg: string; fields?: LogFields } {
    if (args.length === 0) return { msg: "" };
    const [a, b] = args;
    if (typeof a === "string") return { msg: a, fields: b && typeof b === "object" ? (b as LogFields) : undefined };
    if (a && typeof a === "object") {
      const fields = { ...(a as LogFields) };
      const msg = typeof fields.msg === "string" ? fields.msg : typeof b === "string" ? b : "";
      delete fields.msg;
      return { msg, fields };
    }
    return { msg: String(a) };
  }
  trace(...args: unknown[]): void { const s = this.split(args); this.emit("trace", s.msg, s.fields); }
  debug(...args: unknown[]): void { const s = this.split(args); this.emit("debug", s.msg, s.fields); }
  info(...args: unknown[]): void { const s = this.split(args); this.emit("info", s.msg, s.fields); }
  warn(...args: unknown[]): void { const s = this.split(args); this.emit("warn", s.msg, s.fields); }
  error(...args: unknown[]): void { const s = this.split(args); this.emit("error", s.msg, s.fields); }
  fatal(...args: unknown[]): void { const s = this.split(args); this.emit("fatal", s.msg, s.fields); }
}

// ---------------------------------------------------------------------------
// Request-id propagation
// ---------------------------------------------------------------------------

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function generateRequestId(): string {
  try { return randomUUID(); } catch { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`; }
}
export function requestIdFromHeaders(headers: ReqLike["headers"]): string | undefined {
  const raw = headers?.["x-request-id"];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v && REQUEST_ID_RE.test(v.trim()) ? v.trim() : undefined;
}
export interface RequestIdContext { id: string; logger: JsonLogger }
export function attachRequestId(req: ReqLike, res: ResLike, log: JsonLogger): RequestIdContext {
  const id = (typeof req.id === "string" && REQUEST_ID_RE.test(req.id) ? req.id : undefined)
    ?? requestIdFromHeaders(req.headers) ?? generateRequestId();
  req.id = id;
  try { res.setHeader("x-request-id", id); } catch { /* fake res in tests */ }
  return { id, logger: log.child({ requestId: id }) };
}
export function requestIdMiddleware(log: JsonLogger): (req: ReqLike, res: ResLike, next?: () => void) => string {
  return (req, res, next) => {
    const { id } = attachRequestId(req, res, log);
    if (typeof next === "function") next();
    return id;
  };
}

// ---------------------------------------------------------------------------
// Token-bucket rate limiter (per-IP + per-user, trusted-proxy aware)
// ---------------------------------------------------------------------------

export interface TokenBucketOptions {
  capacity: number;
  refillPerSec: number;
  maxKeys?: number;
  idleTtlMs?: number;
  clock?: () => number;
}
export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  limit: number;
  retryAfterMs: number;
  resetAt: number;
  scope?: "ip" | "user";
}
interface Bucket { tokens: number; updatedAt: number }

export class TokenBucket {
  private readonly buckets = new Map<string, Bucket>();
  private readonly capacity: number;
  private readonly refillPerSec: number;
  private readonly maxKeys: number;
  private readonly idleTtlMs: number;
  private readonly clock: () => number;
  constructor(opts: TokenBucketOptions) {
    if (!Number.isFinite(opts.capacity) || opts.capacity < 1) throw new Error("TokenBucket: capacity must be >= 1");
    if (!Number.isFinite(opts.refillPerSec) || opts.refillPerSec <= 0) throw new Error("TokenBucket: refillPerSec must be > 0");
    this.capacity = opts.capacity;
    this.refillPerSec = opts.refillPerSec;
    this.maxKeys = opts.maxKeys ?? 10_000;
    this.idleTtlMs = opts.idleTtlMs ?? 10 * 60_000;
    this.clock = opts.clock ?? Date.now;
  }
  private refill(bucket: Bucket, now: number): void {
    const elapsedSec = Math.max(0, (now - bucket.updatedAt) / 1000);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSec);
    bucket.updatedAt = now;
  }
  private get(key: string, now: number): Bucket {
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(key, b);
      while (this.buckets.size > this.maxKeys) {
        let evicted = false;
        for (const k of this.buckets.keys()) { if (k === key) continue; this.buckets.delete(k); evicted = true; break; }
        if (!evicted) break;
      }
    } else {
      this.buckets.delete(key); this.buckets.set(key, b); // LRU refresh
    }
    this.refill(b, now);
    return b;
  }
  /** Check without consuming (creates the bucket at full capacity — harmless). */
  peek(key: string, cost = 1, now = this.clock()): RateLimitDecision {
    const b = this.get(key, now);
    const allowed = b.tokens >= cost;
    const deficit = Math.max(0, cost - b.tokens);
    const retryAfterMs = allowed ? 0 : Math.ceil((deficit / this.refillPerSec) * 1000);
    return {
      allowed,
      remaining: Math.max(0, Math.floor(b.tokens - (allowed ? cost : 0))),
      limit: this.capacity,
      retryAfterMs, resetAt: now + retryAfterMs,
    };
  }
  /** Consume `cost` tokens if available. Returns the decision (allowed => consumed). */
  take(key: string, cost = 1, now = this.clock()): RateLimitDecision {
    const b = this.get(key, now);
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { allowed: true, remaining: Math.floor(b.tokens), limit: this.capacity, retryAfterMs: 0, resetAt: now };
    }
    const deficit = cost - b.tokens;
    const retryAfterMs = Math.ceil((deficit / this.refillPerSec) * 1000);
    return { allowed: false, remaining: 0, limit: this.capacity, retryAfterMs, resetAt: now + retryAfterMs };
  }
  reset(key: string): void { this.buckets.delete(key); }
  sweep(now = this.clock()): number {
    let pruned = 0;
    for (const [k, b] of this.buckets) {
      const idleMs = now - b.updatedAt;
      this.refill(b, now);
      if (idleMs > this.idleTtlMs && b.tokens >= this.capacity) { this.buckets.delete(k); pruned++; }
    }
    return pruned;
  }
  get size(): number { return this.buckets.size; }
  stats(): { trackedKeys: number; capacity: number; refillPerSec: number } {
    return { trackedKeys: this.buckets.size, capacity: this.capacity, refillPerSec: this.refillPerSec };
  }
}

export interface OpsLimiterOptions {
  perIp?: Partial<TokenBucketOptions> & { capacity?: number; refillPerSec?: number };
  perUser?: Partial<TokenBucketOptions> & { capacity?: number; refillPerSec?: number };
  trustedProxies?: readonly string[];
  buckets?: { ip: TokenBucket; user: TokenBucket };
  metrics?: { rejected(scope: "ip" | "user"): void; trackedKeys(n: number): void };
  clock?: () => number;
}

export class OpsRateLimiter {
  readonly ip: TokenBucket;
  readonly user: TokenBucket;
  readonly trustedProxies: readonly string[];
  private readonly metrics?: OpsLimiterOptions["metrics"];
  private rejectedTotal = { ip: 0, user: 0 };
  constructor(opts: OpsLimiterOptions = {}) {
    if (opts.buckets) { this.ip = opts.buckets.ip; this.user = opts.buckets.user; }
    else {
      const clock = opts.clock;
      this.ip = new TokenBucket({ capacity: 60, refillPerSec: 1, ...(opts.clock ? { clock } : {}), ...(opts.perIp ?? {}) });
      this.user = new TokenBucket({ capacity: 60, refillPerSec: 1, ...(opts.clock ? { clock } : {}) , ...(opts.perUser ?? {}) });
    }
    this.trustedProxies = opts.trustedProxies ?? [];
    this.metrics = opts.metrics;
  }
  clientIp(req: ReqLike): string { return clientIp(req, this.trustedProxies); }
  private noteRejected(scope: "ip" | "user"): void {
    this.rejectedTotal[scope] += 1;
    this.metrics?.rejected(scope);
    this.metrics?.trackedKeys(this.ip.size + this.user.size);
  }
  /**
   * Check BOTH buckets atomically: tokens are consumed only when both pass,
   * so a user-limited request never burns the IP budget (and vice versa).
   */
  check(input: { ip?: string; userId?: string; cost?: number; now?: number }): RateLimitDecision {
    const cost = input.cost ?? 1;
    const now = input.now;
    const ipDecision = input.ip !== undefined ? this.ip.peek(input.ip, cost, now) : undefined;
    const userDecision = input.userId !== undefined ? this.user.peek(`user:${input.userId}`, cost, now) : undefined;
    if (ipDecision && !ipDecision.allowed) { this.noteRejected("ip"); return { ...ipDecision, scope: "ip" }; }
    if (userDecision && !userDecision.allowed) { this.noteRejected("user"); return { ...userDecision, scope: "user" }; }
    if (input.ip !== undefined) this.ip.take(input.ip, cost, now);
    if (input.userId !== undefined) this.user.take(`user:${input.userId}`, cost, now);
    const limiting = userDecision ?? ipDecision;
    return limiting
      ? { ...limiting, allowed: true, scope: userDecision ? "user" : "ip" }
      : { allowed: true, remaining: 0, limit: 0, retryAfterMs: 0, resetAt: now ?? Date.now() };
  }
  checkKey(key: string, scope: "ip" | "user" = "ip", cost = 1): RateLimitDecision {
    const d = scope === "ip" ? this.ip.take(key, cost) : this.user.take(`user:${key}`, cost);
    if (!d.allowed) this.noteRejected(scope);
    return { ...d, scope };
  }
  userIdOf(req: ReqLike): string | undefined {
    if (typeof req.userId === "string" && req.userId) return req.userId;
    if (typeof req.user === "string" && req.user) return req.user;
    if (req.user && typeof req.user === "object") return req.user.username ?? req.user.id;
    return req.auth?.userId ?? req.auth?.username;
  }
  /**
   * Node-http gate: returns true when allowed (headers set, next() called if
   * given); when limited, writes 429 JSON + Retry-After and returns false.
   * Per-user limiting only applies when an authenticated identity is present
   * on the request (never a spoofable header).
   */
  checkRequest(req: ReqLike, res: ResLike, opts: { getUserId?: (req: ReqLike) => string | undefined; cost?: number; onLimited?: (req: ReqLike, d: RateLimitDecision) => void } = {}): boolean {
    const userId = opts.getUserId ? opts.getUserId(req) : this.userIdOf(req);
    const d = this.check({ ip: this.clientIp(req), userId, cost: opts.cost ?? 1 });
    try {
      res.setHeader("X-RateLimit-Limit", String(d.limit));
      res.setHeader("X-RateLimit-Remaining", String(d.remaining));
      if (!d.allowed) res.setHeader("Retry-After", String(Math.max(1, Math.ceil(d.retryAfterMs / 1000))));
    } catch { /* non-standard res */ }
    if (d.allowed) return true;
    opts.onLimited?.(req, d);
    if (!res.headersSent) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": String(Math.max(1, Math.ceil(d.retryAfterMs / 1000))) });
      res.end(JSON.stringify({ ok: false, error: "rate_limited", scope: d.scope ?? "ip", retryAfterMs: d.retryAfterMs }));
    }
    return false;
  }
  /** Express-style adapter (also works with plain (req,res,next) triples). */
  middleware(opts: Parameters<OpsRateLimiter["checkRequest"]>[2] = {}): (req: ReqLike, res: ResLike, next?: () => void) => boolean {
    return (req, res, next) => {
      const ok = this.checkRequest(req, res, opts);
      if (ok && typeof next === "function") next();
      return ok;
    };
  }
  stats(): { ip: ReturnType<TokenBucket["stats"]>; user: ReturnType<TokenBucket["stats"]>; rejected: { ip: number; user: number } } {
    return { ip: this.ip.stats(), user: this.user.stats(), rejected: { ...this.rejectedTotal } };
  }
  sweep(now?: number): number { return this.ip.sweep(now) + this.user.sweep(now); }
}

// ---------------------------------------------------------------------------
// /healthz, /readyz, /metrics handler factories
// ---------------------------------------------------------------------------

export interface HealthzOptions { service?: string; version?: string; startedAt?: number }
export function createHealthzHandler(opts: HealthzOptions = {}): HttpHandler {
  const startedAt = opts.startedAt ?? Date.now();
  return (req, res) => {
    if (req.method && req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "GET, HEAD" });
      res.end(JSON.stringify({ ok: false, error: "method_not_allowed" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : JSON.stringify({
      ok: true, service: opts.service ?? "yoyoremote", version: opts.version ?? "0.1.0",
      uptimeMs: Date.now() - startedAt, timestamp: new Date().toISOString(),
    }));
  };
}

export type ReadinessCheck = () => unknown | Promise<unknown>;
export interface ReadyzOptions {
  checks?: Record<string, ReadinessCheck>;
  store?: StoreLike;
  timeoutMs?: number;
  service?: string;
  version?: string;
  isDraining?: () => boolean;
}
export function storePing(store: StoreLike): ReadinessCheck {
  if (typeof store.ping === "function") return () => store.ping!();
  if (typeof store.saveNow === "function") return () => { store.saveNow!(); };
  if (typeof store.flush === "function") return () => store.flush!();
  return () => undefined;
}
export function createReadyzHandler(opts: ReadyzOptions = {}): HttpHandler {
  const timeoutMs = opts.timeoutMs ?? 1000;
  const checks: Record<string, ReadinessCheck> = { ...(opts.checks ?? {}) };
  if (opts.store && !checks.store) checks.store = storePing(opts.store);
  return async (req, res) => {
    if (req.method && req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "GET, HEAD" });
      res.end(JSON.stringify({ ok: false, error: "method_not_allowed" }));
      return;
    }
    const results: Record<string, { ok: boolean; ms: number; error?: string }> = {};
    let allOk = true;
    if (opts.isDraining?.()) allOk = false;
    for (const [name, fn] of Object.entries(checks)) {
      const t0 = Date.now();
      try {
        const p = Promise.resolve().then(fn);
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`check timed out after ${timeoutMs}ms`)), timeoutMs);
        });
        try {
          await Promise.race([p, timeout]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        results[name] = { ok: true, ms: Date.now() - t0 };
      } catch (err) {
        allOk = false;
        results[name] = { ok: false, ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (opts.isDraining?.()) allOk = false;
    res.writeHead(allOk ? 200 : 503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : JSON.stringify({
      ok: allOk, service: opts.service ?? "yoyoremote", version: opts.version ?? "0.1.0",
      draining: Boolean(opts.isDraining?.()), checks: results, timestamp: new Date().toISOString(),
    }));
  };
}

function tokenMatches(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate); const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
export function createMetricsHandler(opts: { registry: MetricsRegistry; token?: string }): HttpHandler {
  return (req, res) => {
    if (req.method && req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" });
      res.end("method_not_allowed\n");
      return;
    }
    if (opts.token) {
      const auth = req.headers?.["authorization"];
      const bearer = typeof auth === "string" && auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : undefined;
      const headerToken = req.headers?.["x-metrics-token"];
      const candidate = bearer ?? (Array.isArray(headerToken) ? headerToken[0] : headerToken);
      if (!tokenMatches(candidate, opts.token)) {
        res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
    }
    const body = opts.registry.render();
    res.writeHead(200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };
}

// ---------------------------------------------------------------------------
// Graceful-shutdown coordinator (drain WS 1012 -> stop accepting -> flush)
// ---------------------------------------------------------------------------

export interface ShutdownStepRecord { step: string; ok: boolean; ms: number; error?: string }
export interface ShutdownResult { reason: string; ok: boolean; forced: boolean; durationMs: number; steps: ShutdownStepRecord[] }
export type ShutdownHook = () => unknown | Promise<unknown>;
export interface ShutdownOptions {
  log?: JsonLogger;
  metrics?: MetricsRegistry;
  store?: StoreLike;
  hardTimeoutMs?: number;
  drainTimeoutMs?: number;
  wsCloseCode?: number;
  wsCloseReason?: string;
  exit?: (code: number) => void;
  onStep?: (step: string) => void;
}

export class GracefulShutdownCoordinator {
  private server: { close(cb?: (err?: Error) => void): unknown } | null = null;
  private readonly sockets = new Set<WsLike>();
  private readonly socketRoles = new Map<WsLike, string>();
  private readonly hooks: Array<{ name: string; fn: ShutdownHook }> = [];
  private draining = false;
  private running: Promise<ShutdownResult> | null = null;
  private uninstallers: Array<() => void> = [];
  private readonly startedAt: number;

  private readonly opts: ShutdownOptions;
  constructor(opts: ShutdownOptions = {}) {
    this.opts = opts;
    this.startedAt = Date.now();
  }
  get isDraining(): boolean { return this.draining; }
  get connections(): number { return this.sockets.size; }
  registerServer(server: NonNullable<ShutdownOptions>["store"] extends never ? never : { close(cb?: (err?: Error) => void): unknown }): void {
    this.server = server as { close(cb?: (err?: Error) => void): unknown };
  }
  /** Track a WebSocket for draining; returns an untrack function. Idempotent per socket. */
  trackSocket(ws: WsLike, role = "unknown"): () => void {
    if (this.sockets.has(ws)) return () => this.untrackSocket(ws);
    this.sockets.add(ws);
    this.socketRoles.set(ws, role);
    this.opts.metrics?.yoyo?.wsOpened(role);
    const done = () => this.untrackSocket(ws);
    if (typeof ws.once === "function") ws.once("close", done);
    else if (typeof ws.on === "function") ws.on("close", done);
    return done;
  }
  untrackSocket(ws: WsLike): void {
    if (!this.sockets.delete(ws)) return;
    const role = this.socketRoles.get(ws) ?? "unknown";
    this.socketRoles.delete(ws);
    this.opts.metrics?.yoyo?.wsClosed(role);
  }
  onShutdown(fn: ShutdownHook, name?: string): void {
    this.hooks.push({ name: name ?? `hook_${this.hooks.length + 1}`, fn });
  }
  /** Register SIGINT/SIGTERM. Returns an uninstall function. */
  install(signals: string[] = ["SIGINT", "SIGTERM"]): () => void {
    const exit = this.opts.exit ?? ((code: number) => process.exit(code));
    for (const sig of signals) {
      const handler = () => {
        void this.run(sig).then((r) => exit(r.ok ? 0 : 1)).catch(() => exit(1));
      };
      process.on(sig as NodeJS.Signals, handler);
      this.uninstallers.push(() => { process.off(sig as NodeJS.Signals, handler); });
    }
    return () => this.uninstall();
  }
  uninstall(): void {
    for (const u of this.uninstallers) { try { u(); } catch { /* ignore */ } }
    this.uninstallers = [];
  }
  private async step(steps: ShutdownStepRecord[], name: string, fn: () => Promise<void>): Promise<void> {
    const t0 = Date.now();
    this.opts.onStep?.(name);
    try {
      await fn();
      steps.push({ step: name, ok: true, ms: Date.now() - t0 });
    } catch (err) {
      steps.push({ step: name, ok: false, ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
    }
  }
  private async drainSockets(steps: ShutdownStepRecord[]): Promise<void> {
    const code = this.opts.wsCloseCode ?? WS_CLOSE_GOING_AWAY;
    const reason = this.opts.wsCloseReason ?? "server shutting down";
    const timeoutMs = this.opts.drainTimeoutMs ?? 5_000;
    await this.step(steps, "drain_websockets", async () => {
      const targets = [...this.sockets];
      for (const ws of targets) {
        try {
          if (ws.readyState === undefined || ws.readyState === WS_OPEN) ws.close(code, reason);
        } catch { /* already closing */ }
      }
      if (targets.length === 0) return;
      const deadline = Date.now() + timeoutMs;
      while (this.sockets.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // Survivors get terminate() (ws) so server.close() cannot hang forever.
      for (const ws of [...this.sockets]) {
        try { if (typeof ws.terminate === "function") ws.terminate(); else ws.close(code, reason); } catch { /* ignore */ }
        this.untrackSocket(ws);
      }
    });
  }
  /** Idempotent: concurrent/repeat calls return the same promise. */
  run(reason = "shutdown"): Promise<ShutdownResult> {
    if (this.running) return this.running;
    this.running = this.execute(reason);
    return this.running;
  }
  /** Alias kept for wiring convenience (`ops.shutdown.shutdown()` reads well). */
  shutdown(reason = "shutdown"): Promise<ShutdownResult> { return this.run(reason); }
  private async execute(reason: string): Promise<ShutdownResult> {
    const t0 = Date.now();
    const steps: ShutdownStepRecord[] = [];
    const hardTimeoutMs = this.opts.hardTimeoutMs ?? 10_000;
    this.draining = true;
    this.opts.log?.warn("graceful shutdown started", { reason, hardTimeoutMs });
    const work = (async (): Promise<boolean> => {
      // 1) Stop accepting new HTTP connections first (existing WS stay up briefly).
      let serverClosed: Promise<void> | null = null;
      if (this.server) {
        serverClosed = new Promise<void>((resolve) => {
          try { this.server!.close(() => resolve()); } catch { resolve(); }
        });
      }
      await this.step(steps, "stop_accepting", async () => { /* close() initiated above */ });
      // 2) Drain WebSockets with close code 1012 (going away), grace, then terminate.
      await this.drainSockets(steps);
      // 3) Registered hooks in registration order (e.g. close TURN/STUN, flush queues).
      for (const h of this.hooks) {
        await this.step(steps, h.name, async () => { await h.fn(); });
      }
      // 4) Flush the store (explicit flush wins, else saveNow — Store has no async flush).
      await this.step(steps, "flush_store", async () => {
        const store = this.opts.store;
        if (!store) return;
        if (typeof store.flush === "function") await store.flush();
        else if (typeof store.saveNow === "function") store.saveNow();
        else if (typeof store.ping === "function") await store.ping();
      });
      // 5) Await HTTP server fully closed.
      if (serverClosed) await this.step(steps, "close_http_server", async () => { await serverClosed!; });
      return steps.every((s) => s.ok);
    })();
    let timer: NodeJS.Timeout | undefined;
    const hard = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), hardTimeoutMs);
    });
    const outcome = await Promise.race([work.then(() => "done" as const), hard]);
    if (timer) clearTimeout(timer);
    const forced = outcome === "timeout";
    if (forced) {
      steps.push({ step: "hard_timeout", ok: false, ms: hardTimeoutMs });
      this.opts.log?.error("graceful shutdown exceeded hard timeout", { reason, hardTimeoutMs });
      // Best-effort terminate any socket still tracked so the process can exit.
      for (const ws of [...this.sockets]) { try { ws.terminate?.(); } catch { /* ignore */ } this.untrackSocket(ws); }
    }
    const result: ShutdownResult = {
      reason, ok: !forced && steps.every((s) => s.ok), forced,
      durationMs: Date.now() - t0, steps,
    };
    this.opts.log?.info("graceful shutdown finished", { reason, ok: result.ok, forced, durationMs: result.durationMs });
    void this.startedAt;
    return result;
  }
}

// ---------------------------------------------------------------------------
// createOps — the single wiring entry point
// ---------------------------------------------------------------------------

export interface CreateOpsOptions {
  env?: EnvMap;
  service?: string;
  version?: string;
  startedAt?: number;
  store?: StoreLike;
  storePing?: ReadinessCheck;
  checks?: Record<string, ReadinessCheck>;
  logLevel?: LogLevel;
  sink?: LogSink;
  clock?: () => number;
  idGenerator?: () => string;
  trustedProxies?: readonly string[];
  rateLimit?: { perIp?: OpsLimiterOptions["perIp"]; perUser?: OpsLimiterOptions["perUser"] };
  shutdownTimeoutMs?: number;
  shutdownDrainMs?: number;
  readyTimeoutMs?: number;
  metricsToken?: string;
  collectProcessMetrics?: boolean;
  collectEventLoopLag?: boolean;
  exit?: (code: number) => void;
  onShutdownStep?: (step: string) => void;
}

export interface Ops {
  env: OpsEnv;
  metrics: MetricsRegistry;
  log: JsonLogger;
  logger: JsonLogger;
  limiter: OpsRateLimiter;
  handlers: {
    healthz: HttpHandler;
    readyz: HttpHandler;
    metrics: HttpHandler;
    requestId: (req: ReqLike, res: ResLike, next?: () => void) => string;
  };
  shutdown: GracefulShutdownCoordinator;
  requestId(req: ReqLike, res: ResLike): RequestIdContext;
  clientIp(req: ReqLike): string;
  redact<T>(value: T): T;
  close(reason?: string): Promise<ShutdownResult>;
}

export function createOps(opts: CreateOpsOptions = {}): Ops {
  const env = parseOpsEnv(opts.env ?? process.env);
  const service = opts.service ?? env.service;
  const version = opts.version ?? env.version;
  const startedAt = opts.startedAt ?? Date.now();
  const trustedProxies = opts.trustedProxies ?? env.trustedProxies;

  const metrics = new MetricsRegistry();
  const yoyo = createYoYoMetrics(metrics, service);
  metrics.yoyo = yoyo;

  const log = new JsonLogger({
    service,
    level: opts.logLevel ?? env.logLevel,
    ...(opts.sink ? { sink: opts.sink } : {}),
    ...(opts.clock ? { now: opts.clock } : {}),
  });

  // Process gauges refreshed at scrape time.
  if (opts.collectProcessMetrics !== false) {
    metrics.addCollector(() => {
      try {
        const mu = process.memoryUsage();
        metrics.setGauge("yoyoremote_process_rss_bytes", {}, mu.rss);
        metrics.setGauge("yoyoremote_process_heap_used_bytes", {}, mu.heapUsed);
        metrics.setGauge("yoyoremote_process_uptime_seconds", {}, process.uptime());
      } catch { /* ignore */ }
    });
    metrics.register("yoyoremote_process_heap_used_bytes", "gauge", "Process heap used in bytes (updated at scrape).");
  }

  // Event-loop lag histogram (disabled on shutdown so tests/processes exit cleanly).
  type EventLoopMonitorLike = { enable(): void; disable(): void; reset(): void; mean: number; max: number; unref?: () => void };
  let eventLoopMonitor: EventLoopMonitorLike | null = null;
  if (opts.collectEventLoopLag !== false) {
    try {
      const mon = monitorEventLoopDelay({ resolution: 20 }) as unknown as EventLoopMonitorLike;
      eventLoopMonitor = mon;
      mon.enable();
      mon.unref?.();
      metrics.addCollector(() => {
        if (!eventLoopMonitor) return;
        // Histogram mean/max are nanoseconds; convert to seconds.
        const meanSec = eventLoopMonitor.mean / 1e9;
        const maxSec = eventLoopMonitor.max / 1e9;
        if (meanSec > 0) metrics.observeHistogram("yoyoremote_event_loop_lag_seconds", {}, meanSec, EVENT_LOOP_BUCKETS);
        metrics.setGauge("yoyoremote_event_loop_lag_max_seconds", {}, maxSec);
        eventLoopMonitor!.reset();
      });
    } catch { eventLoopMonitor = null; }
  }

  const limiter = new OpsRateLimiter({
    trustedProxies,
    perIp: { capacity: env.rateIpMax, refillPerSec: env.rateIpPerSec, ...(opts.clock ? { clock: opts.clock } : {}), ...(opts.rateLimit?.perIp ?? {}) },
    perUser: { capacity: env.rateUserMax, refillPerSec: env.rateUserPerSec, ...(opts.clock ? { clock: opts.clock } : {}), ...(opts.rateLimit?.perUser ?? {}) },
    metrics: {
      rejected: (scope) => { metrics.incCounter("yoyoremote_ratelimit_rejected_total", { scope }); },
      trackedKeys: (n) => { metrics.setGauge("yoyoremote_ratelimit_tracked_keys", {}, n); },
    },
  });

  const shutdown = new GracefulShutdownCoordinator({
    log, metrics,
    ...(opts.store ? { store: opts.store } : {}),
    hardTimeoutMs: opts.shutdownTimeoutMs ?? env.shutdownTimeoutMs,
    drainTimeoutMs: opts.shutdownDrainMs ?? env.shutdownDrainMs,
    ...(opts.exit ? { exit: opts.exit } : {}),
    ...(opts.onShutdownStep ? { onStep: opts.onShutdownStep } : {}),
  });
  shutdown.onShutdown(() => {
    if (eventLoopMonitor) { try { eventLoopMonitor.disable(); } catch { /* ignore */ } eventLoopMonitor = null; }
  }, "stop_event_loop_monitor");

  const checks: Record<string, ReadinessCheck> = { ...(opts.checks ?? {}) };
  if (opts.storePing) checks.store = opts.storePing;
  else if (opts.store && !checks.store) checks.store = storePing(opts.store);

  const healthz = createHealthzHandler({ service, version, startedAt });
  const readyz = createReadyzHandler({
    checks, service, version,
    timeoutMs: opts.readyTimeoutMs ?? env.readyTimeoutMs,
    isDraining: () => shutdown.isDraining,
    ...(opts.store && !checks.store ? { store: opts.store } : {}),
  });
  const metricsHandler = createMetricsHandler({
    registry: metrics,
    token: opts.metricsToken ?? env.metricsToken ?? "",
  });
  const requestIdMw = requestIdMiddleware(log);
  const requestId = (req: ReqLike, res: ResLike): RequestIdContext => {
    if (opts.idGenerator && !requestIdFromHeaders(req.headers) && !req.id) req.id = opts.idGenerator();
    return attachRequestId(req, res, log);
  };

  return {
    env: { ...env, service, version, trustedProxies: [...trustedProxies] },
    metrics, log, logger: log, limiter,
    handlers: { healthz, readyz, metrics: metricsHandler, requestId: requestIdMw },
    shutdown,
    requestId,
    clientIp: (req) => clientIp(req, trustedProxies),
    redact: (v) => redact(v) as never,
    close: (reason) => shutdown.run(reason),
  };
}
