# TURN — public relay sizing & bandwidth math (YoYoRemote v13)

YoYoRemote uses TURN only when direct WebRTC paths fail (symmetric NAT, strict firewalls). The broker (`packages/server/src/v9-ice-turn.ts`) mints REST-API credentials — `username = "<expiry>:<userId>"`, `credential = base64(HMAC-SHA1(YOYO_TURN_SECRET, username))`, TTL default **3600 s** (`YOYO_TURN_TTL_SEC`, clamp 1…604800) — and a **coturn** instance (or the embedded TURN server) verifies them. Media is DTLS-SRTP end-to-end; TURN sees ciphertext only, but it still pays the full bandwidth.

## Topology options

| Option | When | Notes |
|---|---|---|
| External coturn (compose default, `deploy/coturn/turnserver.conf`) | Production | Shares `YOYO_TURN_SECRET` via `--use-auth-secret`. Set `YOYO_TURN_URLS`/`YOYO_STUN_URLS` to your public hostname. |
| Embedded TURN (`YOYO_TURN_PORT=3479`) | Dev / tiny installs | In-process RFC 5766 server; same host bandwidth limits apply, plus process CPU. Prefer coturn publicly. |
| Embedded STUN only (`YOYO_STUN_PORT=3478`) | NATs are mostly at full-cone/restricted | No relay at all — symmetric-NAT pairs will fail to connect. Fine as a complement, not a replacement. |

## Bandwidth math (per relayed session)

Video dominates. Budget per session (one controller ↔ one agent, both directions counted once at the TURN host — traffic is forwarded, so count in+out on the host NIC):

| Quality | Video bitrate | + audio/control (~5%) | Host NIC (in+out) | Monthly volume @ 1 h/day |
|---|---|---|---|---|
| Saver (720p low fps) | 0.5 Mbit/s | ≈0.53 Mbit/s | ≈1.1 Mbit/s | ≈240 GB |
| HD (1080p30) | 2 Mbit/s | ≈2.1 Mbit/s | ≈4.2 Mbit/s | ≈950 GB |
| UHD/master (1440p/4K, 60 fps) | 8–15 Mbit/s | ≈8.4–15.8 Mbit/s | ≈17–32 Mbit/s | ≈3.8–7.1 TB |

Rules of thumb:

- **Only a fraction of sessions relay.** On the open internet typically 5–15% of pairs need TURN (both carrier-NAT phones, double-NAT home routers, corporate symmetric proxies). Size for your relayed fraction: `concurrent_relayed = concurrent_sessions × relay_fraction`.
- **Host egress ≈ 2 × bitrate × concurrent_relayed.** 20 concurrent HD relayed sessions ≈ 84 Mbit/s sustained egress. A 1 Gbit/s VPS port with a 2–4 TB/mo transfer allowance covers roughly: 10 HD sessions × 2 h/day ≈ 1.9 TB/mo.
- **Relay port range caps concurrency:** each allocation pins one relay port per peer. Default `49152–49252` (101 ports) ≈ ~100 concurrent allocations — matches `total-quota=2000`/`user-quota=12` headroom in `turnserver.conf` with room for churn; widen the range when you grow, and open the matching UDP range in the firewall.
- `max-bps=2000000` in the shipped config caps **per-allocation** throughput at 2 Mbit/s (HD default). Raise per quality tier (e.g. 16000000 for UHD) or UHD sessions will stutter even with spare port capacity.
- TTL trades churn vs. exposure: 3600 s (default) re-mints hourly — cheap. Shorter TTLs (300 s) don't save bandwidth; longer ones keep dead allocations pinned longer.

## Sizing a VPS

| Fleet | concurrent relayed @HD | Egress needed | Suggested VPS |
|---|---|---|---|
| Personal / team (<50 users) | ≤5 | ~25 Mbit/s | 1–2 vCPU, 2 GB, 1 TB/mo |
| Small org (50–500 users) | ≤25 | ~110 Mbit/s | 2–4 vCPU, 4 GB, 3–4 TB/mo |
| Public/multi-tenant | 100+ | ~450 Mbit/s+ | Dedicated TURN hosts per region, DNS-split `YOYO_TURN_URLS`, meter per-user quotas |

CPU is rarely the bottleneck (coturn forwarding is cheap); **transfer quota is**. Most VPS plans meter egress — that's your real bill.

## Hardening shipped in `turnserver.conf`

- `denied-peer-ip` for loopback/private/link-local/multicast/reserved ranges — a stolen credential can't turn your relay into an internal port scanner.
- `no-loopback-peers`, `no-multicast-peers`, `fingerprint`, `stale-nonce=600`.
- `total-quota=2000`, `user-quota=12`, `max-bps=2000000` — tune deliberately, monitor `yoyoremote_turn_*` (MONITORING.md).
- TLS (`turns:`) is optional: uncomment `cert=`/`pkey=`, listen on 5349, advertise `turns:<host>:5349` in `YOYO_TURN_URLS`. Credentials are HMACs and media is SRTP either way; TLS mainly hides metadata on carrier networks.

## Troubleshooting relay

- Works on LAN, fails remotely → firewall: `3478/udp` + relay range (see DEPLOY.md).
- ICE shows `turn:` candidates but allocation `403` → secret mismatch between server and coturn, or clock skew > TTL window on the coturn host (expiry is unix-time based).
- Relay connects then freezes under motion → `max-bps` too low for the quality tier, or host egress saturated.
