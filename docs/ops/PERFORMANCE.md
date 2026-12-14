# Performance methodology & capacity planning (v13)

This document replaces loopback-only performance claims with reproducible
measurements. Every number cited for launch must come from running one of
the three harnesses below on hardware representative of production (a VPS or
the Linux test VM), not from a developer laptop sharing cores with an editor.

| Tool | Question it answers | Plane measured |
|---|---|---|
| `scripts/v13-load-test.mjs` | How many agents × controllers can the relay hub fan out to, at what latency, before it drops frames or balloons RSS? | Server relay (WS fan-out, rooms, backpressure) |
| `scripts/v13-netem-e2e.mjs` | Does real WebRTC survive WAN impairment, and when does it fall back to TURN relay / WS relay? | End-to-end media path (ICE/DTLS/SCTP + WS fallback) |
| `scripts/v13-soak.mjs` | Does the server leak memory/FDs over a long session? | Server lifetime behaviour |
| `scripts/v11-real-chromium-e2e.mjs` | Does the full real stack (X11 capture → ffmpeg H.264 → werift WebRTC → Chromium decode) work at all? | Baseline correctness (unchanged by v13) |

> [!IMPORTANT]
> Run load/netem/soak on the Linux VM or a VPS. They spawn real servers and
> (for netem) reconfigure the loopback qdisc. Never run them on a production
> host, and never run `v13-netem-e2e.mjs` without root/`sudo -n` — it refuses
> to start without them and always tears its `tc` rules down afterwards.

## 1. Load test — relay capacity

`v13-load-test.mjs` spawns the real server on an ephemeral port with a
throwaway data dir, then connects protocol-level synthetic clients — no real
agent processes. Fake agents perform the exact `/ws/agent` hello the real
agent performs (`packages/agent/src/index.ts`), answer `room.request` with
`room.ready`, stream YRM1 `VIDEO_H264` frames at a configurable fps/size with
a send timestamp embedded in the payload, and ack inputs. Fake controllers
perform the `/ws/controller` login with a real account token, join the room
(first viewer creates it, the rest `joinExisting` as viewers — the hub's
multi-viewer path), and consume frames while sending periodic `input`
messages. Latency is therefore *one-way relay latency on a single clock*
(agent stamp → controller receipt), which is the number the hub controls.

```bash
# on the Linux VM / VPS, from the repo root
node scripts/v13-load-test.mjs \
  --agents 50 --controllers 200 --fps 30 --frame-bytes 65536 \
  --ramp 10 --duration 30 \
  --json-out /tmp/v13-load.json
```

Useful variations:

- **Find the knee:** repeat with `--agents 10/25/50/100` and
  `--controllers 40/100/200/400`; record p99 + RSS growth per row into the
  capacity table (§4). The knee is where p99 crosses 150 ms or dropped-frame
  rate crosses 1%.
- **Attach instead of spawn:** `--base-url http://127.0.0.1:8787` measures a
  server you started yourself (e.g. under `systemd`, or with a watched RSS).
- **Frame size:** `--frame-bytes 262144` approximates a 1080p H.264 keyframe
  burst; the default 64 KiB approximates a typical inter frame. Both matter:
  fan-out cost scales with bytes × viewers.

### SLA gates (exit code)

Exit `0` only if every gate passes (override any threshold on the CLI):

| Gate | Default | Flag |
|---|---|---|
| Relay latency p99 | < 150 ms at 50 agents / 200 controllers | `--p99-ms` |
| Connect + auth success rate | ≥ 0.99 | `--min-connect-rate` |
| Dropped frames (seq gaps seen by controllers) | ≤ 1% | `--max-drop-rate` |
| Server crashes | 0 | `--max-crashes` |
| Server RSS growth after ramp | < 20% | `--rss-growth-pct` |

Exit `1` = a gate failed. Exit `2` = setup error (server never healthy,
account bootstrap failed, bad args). The JSON report (`--json` /
`--json-out`) carries every raw number behind the gates: latency
percentiles, input RTT percentiles, frames sent/received/dropped, the
server's own `/api/metrics` relay counters, RSS baseline/end/max, CPU %
peak/avg (from `/proc/<pid>/stat` jiffies), FD count, client event-loop lag
p99 (so a saturated *test client* is distinguishable from a saturated
server), and the worst health-check RTT seen during the run.

> [!NOTE]
> The harness raises the server's auth rate limit via env
> (`YOYO_RATE_LIMIT_MAX`) because 200 same-IP logins would otherwise trip
> the anti-abuse cap. That is a test-harness accommodation, not a production
> recommendation — production rate limits stay as configured.

## 2. Netem E2E — impairment & fallback behaviour

`v13-netem-e2e.mjs` applies a `tc netem` profile on loopback, runs the real
Chromium E2E (`v11-real-chromium-e2e.mjs`, real Xvfb + real agent + real
Chromium controller) as a child, parses its metrics JSON, tears the qdisc
down, and repeats per profile. A profile *falling back* to `turn_relay` or
`ws_relay` under impairment is a **result to record**, not a wrapper failure:
the wrapper exits `0` when every profile executed, and non-zero under
`--strict` only if a profile did not reach the expected transport.

Profiles:

| Name | Delay | Jitter | Loss | Rate | Intended to prove |
|---|---|---|---|---|---|
| `lan` | 1 ms | — | — | — | baseline: p2p_direct on loopback |
| `4g` | 40 ms | ±10 ms | 0.5% | — | mobile broadband still goes direct |
| `wifi` | 80 ms | ±30 ms | 2% | — | congested Wi-Fi: FEC/NACK headroom |
| `lossy10` | 60 ms | — | 10% | — | severe loss: does media survive at all? |
| `3g` | 150 ms | — | 1% | 2 Mbit/s | slow-link: bitrate ABR + relay decision |

```bash
# needs: Linux, root or passwordless sudo, iproute2 installed
node scripts/v13-netem-e2e.mjs --profiles all --scope udp \
  --json-out /tmp/v13-netem.json --log-dir /tmp/v13-netem-logs

# forced TURN-relay variant (child gets YOYO_REAL_E2E_RELAY=1):
node scripts/v13-netem-e2e.mjs --profiles 3g,wifi --relay 1 --scope udp
```

`--scope udp` (default) is the recommended mode: an HTB root where only UDP
to ephemeral ports and the STUN/TURN port 3478 traverses the impaired netem
class, while TCP signalling/delivery rides an unimpaired class. `--scope
all` puts the whole loopback device under netem — harsher, and it also
impairs ICE consent checks, so expect timeouts and `ws_relay` fallback on
the bad profiles; use it to document the cliff edge, not as the headline
number. `--dry-run` prints every `tc` command without executing (no root
required).

> [!WARNING]
> Netem on `lo` affects the E2E's own server↔agent↔browser loopback traffic,
> including the CDP channel to headless Chromium. Under `--scope all` with
> heavy loss the harness may fail for harness reasons rather than media
> reasons — that is exactly what `--scope udp` exists to avoid. Whichever
> scope you publish numbers for, name it next to the numbers.

Per-profile evidence recorded: outcome (`p2p_direct` / `turn_relay` /
`ws_relay` / `unknown`), `p2pFramesReceived`, `decodedVideoFrames`,
handshake ms, E2E pass/fail counts, exit code, timeout flag. Full child logs
land in `--log-dir` when set.

## 3. Soak — leak detection

```bash
node scripts/v13-soak.mjs --minutes 30 \
  --csv-out /tmp/v13-soak.csv --json-out /tmp/v13-soak.json
```

Five synthetic agents + twenty controllers stream continuously while the
harness samples server RSS (from `/proc/<pid>/status`), FD count, CPU
jiffies and `/api/metrics` gauges every 10 s. The verdict fits a
least-squares line to RSS-over-time:

- **leak** (exit 1): slope > 1 MiB/min **and** R² ≥ 0.5 **and** net growth
  > 5% of baseline — all three, so a single GC step cannot fail the run.
- **suspect**: growing, but the fit or growth is inconclusive — reported,
  does not fail (investigate if it repeats).
- **ok**: none of the above. A server crash at any point always fails.

`--minutes 0` soaks until `SIGINT`. Thresholds are flags
(`--slope-bytes-per-min`, `--min-r2`, `--min-growth-pct`).

## 4. Capacity planning

Fill this table from §1 runs on **production-representative hardware**
(record CPU model/cores, RAM, NIC before the table — a "50 agents" claim
without the box it ran on is marketing, not engineering). Re-run after any
change to `packages/server/src/hub.ts` fan-out or backpressure policy.

| Agents × controllers | fps × frame size | p50 (ms) | p99 (ms) | Drop % | Server RSS (MiB) | RSS growth % | CPU % (peak) | Frames/s per core | Verdict |
|---|---|---|---|---|---|---|---|---|---|
| 1 × 4 | 30 × 64 KiB |  |  |  |  |  |  |  |  |
| 10 × 40 | 30 × 64 KiB |  |  |  |  |  |  |  |  |
| 25 × 100 | 30 × 64 KiB |  |  |  |  |  |  |  |  |
| 50 × 200 | 30 × 64 KiB |  |  |  |  |  |  |  |  |
| 50 × 200 | 30 × 256 KiB |  |  |  |  |  |  |  |  |
| 100 × 400 | 30 × 64 KiB |  |  |  |  |  |  |  |  |

Derived quantities to compute from each row:

- **Relay throughput** = agents × fps × frame bytes (hotel: egress multiplies
  by viewers per room — budget NIC bandwidth for *fan-out*, not for ingress).
- **Frames/s per core** = (agents × fps) ÷ measured busy cores
  (CPU % ÷ 100). Use this — not a per-box agent count — to size a bigger VPS.
- **Bandwidth per session**: `fps × avg frame bytes × 8` bits/s per viewer,
  plus ~10% protocol overhead. At 30 fps × 64 KiB that is ≈ 15.7 Mbit/s per
  viewer on the relay path — which is why the WS relay is the fallback, not
  the primary path, and why sesssion bandwidth planning must account for the
  H.264 encoder's actual output (measure it; synthetic frames are
  incompressible worst-case bytes).

Codec/profile bandwidth reference (encoder output side, for session
planning — verify against real captures before quoting):

| Codec / profile | 720p30 typical | 1080p30 typical | 1080p60 typical |
|---|---|---|---|
| H.264 software | 1–3 Mbit/s | 3–6 Mbit/s | 6–12 Mbit/s |
| H.264 hardware (NVENC/QSV/VAAPI) | 1–3 Mbit/s | 3–6 Mbit/s | 6–12 Mbit/s |
| H.265 | 0.6–2 Mbit/s | 2–4 Mbit/s | 4–8 Mbit/s |
| AV1 | 0.4–1.5 Mbit/s | 1.5–3 Mbit/s | 3–6 Mbit/s |

## 5. Honest limits (what these tools do NOT prove)

- `v13-load-test` measures the **signalling/relay plane**: synthetic agents
  emit fixed-size frames with no encode cost, no capture cost, and perfect
  pacing. It says nothing about capture latency, encoder throughput, or
  decode jank on a real controller — that is the real-agent path
  (`v11-real-chromium-e2e`, `v10-native-bench`).
- One-way relay latency uses one machine's clock for both stamps. Across a
  real network it excludes WAN propagation; add the impairing profile's
  delay (or a wide-area test) for end-to-end claims.
- Backpressure behaviour is exercised only as far as `ws.bufferedAmount`
  grows on loopback-fast consumers. A throttled real viewer (slow phone)
  drops non-keyframes per hub policy — observe that in the Chromium E2E
  under netem, not here.
- Netem shapes UDP on loopback; it does not emulate NAT behaviour, symmetric
  RTP paths, IPv6, carrier-grade NAT, or TURN allocation races. ICE success
  on loopback under netem is necessary, not sufficient, for WAN P2P success.
- A 30-minute soak with a 1 MiB/min slope gate catches runaway leaks. Slow
  leaks (100 KiB/h) need an overnight run; the slope threshold is a flag
  precisely so long runs can tighten it.
- All numbers are hardware-bound. Publish the box (vCPU, RAM, kernel,
  Node version) next to every table, or do not publish the table.

## 6. Quick reference

```bash
# Unit tests for the pure helpers (any machine, no network, seconds):
TMPDIR=/tmp node --test test/v13-loadtools.test.ts

# Syntax-check the harnesses (any machine):
node --check scripts/v13-load-test.mjs
node --check scripts/v13-netem-e2e.mjs
node --check scripts/v13-soak.mjs

# On the Linux VM / VPS only:
node scripts/v13-load-test.mjs --agents 50 --controllers 200 --duration 30 --json-out /tmp/v13-load.json
node scripts/v13-netem-e2e.mjs --profiles all --scope udp --json-out /tmp/v13-netem.json
node scripts/v13-soak.mjs --minutes 30 --csv-out /tmp/v13-soak.csv --json-out /tmp/v13-soak.json
```
