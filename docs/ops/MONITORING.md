# MONITORING — Prometheus, Grafana, alerts (YoYoRemote v13)

Metrics are Prometheus text format (0.0.4), zero-dependency, from
`packages/server/src/v13-ops.ts`:

- `GET /metrics` — v13 registry (Bearer `YOYO_METRICS_TOKEN` when set; Caddy restricts the edge path to private sources).
- `GET /api/metrics?format=prometheus` — legacy hub metrics (still served by `index.ts`).

Scrape **both** during migration; the v13 set supersedes the legacy names where they overlap (it re-exports the legacy families).

## Prometheus scrape config

Canonical file: `deploy/prometheus/prometheus.yml` (mounted by the `observability` compose profile). Bare-metal equivalent:

```yaml
global:
  scrape_interval: 15s
  evaluation_interval: 15s

scrape_configs:
  - job_name: yoyoremote
    metrics_path: /metrics
    # authorization: { type: Bearer, credentials: "<YOYO_METRICS_TOKEN>" }  # when set
    static_configs:
      - targets: ["server:8787"]        # compose DNS name; bare-metal: ["127.0.0.1:8787"]

  - job_name: yoyoremote-legacy
    metrics_path: /api/metrics
    params: { format: ["prometheus"] }
    static_configs:
      - targets: ["server:8787"]
```

Launch with observability: `docker compose -f deploy/docker/docker-compose.yml --profile observability up -d` (Prometheus listens on the internal network only — `expose`, not `ports`).

## Key metrics

| Metric | Type | Meaning |
|---|---|---|
| `yoyoremote_ws_connections{role}` | gauge | Open WS by role (`agent`/`controller`) |
| `yoyoremote_ws_connections_total{role}` | counter | Accepted connections (restart detector) |
| `yoyoremote_devices_online` / `yoyoremote_online_agents` | gauge | Devices/agents online |
| `yoyoremote_sessions_active`, `yoyoremote_active_rooms` | gauge | Live sessions/rooms |
| `yoyoremote_frames_relayed_total`, `yoyoremote_bytes_relayed_total{direction}` | counter | Relay throughput |
| `yoyoremote_relay_dropped_frames_total` | counter | Backpressure drops |
| `yoyoremote_auth_failures_total{kind}` | counter | login/register/ws/token failures |
| `yoyoremote_turn_allocations_total/active`, `yoyoremote_turn_bytes_total{direction}`, `yoyoremote_turn_errors_total` | counter/gauge | coturn-facing health (wired from broker events) |
| `yoyoremote_ratelimit_rejected_total{scope}` + `yoyoremote_ratelimit_tracked_keys` | counter/gauge | Rate limiter pressure |
| `yoyoremote_http_requests_total{method,route,status}`, `yoyoremote_http_request_duration_seconds{method,route}` | counter/histogram | HTTP RED (`route` must stay templated — never label by raw URL) |
| `yoyoremote_process_rss_bytes`, `yoyoremote_process_heap_used_bytes`, `yoyoremote_process_uptime_seconds` | gauge | Process headroom (refreshed per scrape) |
| `yoyoremote_event_loop_lag_seconds` histogram + `yoyoremote_event_loop_lag_max_seconds` | histogram/gauge | Event-loop stalls |

## Alert rules (copy into Prometheus `rule_files`)

```yaml
groups:
  - name: yoyoremote
    rules:
      - alert: YoYoRemoteDown
        expr: up{job=~"yoyoremote.*"} == 0
        for: 2m
        labels: { severity: critical }
        annotations: { summary: "YoYoRemote server unreachable for 2m" }

      - alert: YoYoRemoteReadinessFailing
        expr: probe_http_status_code{job="yoyoremote-healthz"} != 200  # blackbox probe of /readyz
        for: 3m
        labels: { severity: critical }
        annotations: { summary: "/readyz failing — store or draining problem" }

      - alert: YoYoRemoteHighErrorRate        # needs http_requests_total wired per-route
        expr: |
          sum(rate(yoyoremote_http_requests_total{status=~"5.."}[5m]))
          / clamp_min(sum(rate(yoyoremote_http_requests_total[5m])), 1) > 0.05
        for: 5m
        labels: { severity: warning }
        annotations: { summary: ">5% HTTP 5xx over 5m" }

      - alert: YoYoRemoteAuthFailureSpike
        expr: sum(rate(yoyoremote_auth_failures_total[5m])) > 0.5
        labels: { severity: warning }
        annotations: { summary: "Sustained auth failures — possible credential stuffing" }

      - alert: YoYoRemoteRateLimitStorm
        expr: sum(rate(yoyoremote_ratelimit_rejected_total[5m])) > 2
        for: 5m
        labels: { severity: warning }
        annotations: { summary: "Rate limiter rejecting >2 req/s — check for abuse or NAT pile-up" }

      - alert: YoYoRemoteEventLoopLag
        expr: yoyoremote_event_loop_lag_max_seconds > 0.5
        for: 5m
        labels: { severity: warning }
        annotations: { summary: "Event-loop lag p-max >500ms — CPU saturation or blocking work" }

      - alert: YoYoRemoteProcessMemoryHigh
        expr: yoyoremote_process_rss_bytes > 900_000_000
        for: 10m
        labels: { severity: warning }
        annotations: { summary: "RSS >900MiB (container limit is 1Gi) — check connection leaks" }

      - alert: YoYoRemoteRestartLoop
        expr: increase(yoyoremote_process_uptime_seconds{job="yoyoremote"}[0m] == 0 or vector(0)) > 3
        # simpler equivalent once scraped:  changes(process_start_time_seconds[15m]) > 3
        for: 5m
        labels: { severity: critical }
        annotations: { summary: "Server restarting repeatedly" }
```

## Grafana dashboard (importable JSON)

Import via Dashboards → New → Import. UID `yoyoremote-v13`. Panels: WS connections by role, devices online, sessions, relay-fps + Mbit/s (`rate(...bytes...)*8`), dropped frames, auth failures, TURN allocations active/errors, rate-limit rejections, HTTP p95 by route, event-loop lag max, RSS/heap, uptime.

```json
{
  "title": "YoYoRemote v13",
  "uid": "yoyoremote-v13",
  "schemaVersion": 39,
  "version": 1,
  "refresh": "30s",
  "time": { "from": "now-6h", "to": "now" },
  "panels": [
    { "id": 1, "type": "timeseries", "title": "WebSocket connections by role",
      "targets": [{ "expr": "yoyoremote_ws_connections", "legendFormat": "{{role}}" }],
      "gridPos": { "x": 0, "y": 0, "w": 8, "h": 8 } },
    { "id": 2, "type": "timeseries", "title": "Devices online / sessions active",
      "targets": [
        { "expr": "yoyoremote_devices_online", "legendFormat": "devices" },
        { "expr": "yoyoremote_sessions_active", "legendFormat": "sessions" },
        { "expr": "yoyoremote_active_rooms", "legendFormat": "rooms" }
      ],
      "gridPos": { "x": 8, "y": 0, "w": 8, "h": 8 } },
    { "id": 3, "type": "timeseries", "title": "Relay throughput (Mbit/s)",
      "targets": [{ "expr": "sum(rate(yoyoremote_bytes_relayed_total[1m])) * 8 / 1e6", "legendFormat": "relay" }],
      "gridPos": { "x": 16, "y": 0, "w": 8, "h": 8 } },
    { "id": 4, "type": "timeseries", "title": "Frames relayed/s + dropped/s",
      "targets": [
        { "expr": "rate(yoyoremote_frames_relayed_total[1m])", "legendFormat": "relayed" },
        { "expr": "rate(yoyoremote_relay_dropped_frames_total[1m])", "legendFormat": "dropped" }
      ],
      "gridPos": { "x": 0, "y": 8, "w": 8, "h": 8 } },
    { "id": 5, "type": "timeseries", "title": "Auth failures/s by kind",
      "targets": [{ "expr": "rate(yoyoremote_auth_failures_total[5m])", "legendFormat": "{{kind}}" }],
      "gridPos": { "x": 8, "y": 8, "w": 8, "h": 8 } },
    { "id": 6, "type": "timeseries", "title": "TURN allocations active + errors/s",
      "targets": [
        { "expr": "yoyoremote_turn_allocations_active", "legendFormat": "active" },
        { "expr": "rate(yoyoremote_turn_errors_total[1m])", "legendFormat": "errors/s" }
      ],
      "gridPos": { "x": 16, "y": 8, "w": 8, "h": 8 } },
    { "id": 7, "type": "timeseries", "title": "Rate-limit rejections/s by scope",
      "targets": [{ "expr": "rate(yoyoremote_ratelimit_rejected_total[1m])", "legendFormat": "{{scope}}" }],
      "gridPos": { "x": 0, "y": 16, "w": 8, "h": 8 } },
    { "id": 8, "type": "timeseries", "title": "HTTP p95 latency by route (s)",
      "targets": [{ "expr": "histogram_quantile(0.95, sum(rate(yoyoremote_http_request_duration_seconds_bucket[5m])) by (le, route))", "legendFormat": "{{route}}" }],
      "gridPos": { "x": 8, "y": 16, "w": 8, "h": 8 } },
    { "id": 9, "type": "timeseries", "title": "Event-loop lag max (s) + RSS (MiB)",
      "targets": [
        { "expr": "yoyoremote_event_loop_lag_max_seconds", "legendFormat": "lag" },
        { "expr": "yoyoremote_process_rss_bytes / 1048576", "legendFormat": "rss MiB" }
      ],
      "gridPos": { "x": 16, "y": 16, "w": 8, "h": 8 } }
  ]
}
```

## Logging

`createOps().log` emits one JSON object per line (`ts`, `level`, `levelNum`, `service`, `msg`, `requestId` when threaded). Rotate via the compose `json-file` limits (10m × 5) or your collector. Token/pass/secret/Authorization fields are redacted at emission — see `redact()` in `v13-ops.ts`.
