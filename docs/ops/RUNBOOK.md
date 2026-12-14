# RUNBOOK — YoYoRemote v13 operations

## Backup / restore

All durable state is one file: `<YOYO_DATA_DIR>/store.json` (accounts, devices, guest invites, audit log; atomic tmp+rename writes). QR tickets are memory-only by design and are never backed up.

```bash
# Compose:
docker compose -f deploy/docker/docker-compose.yml exec server sh -c 'cat /data/store.json' > store.json.bak
# — or snapshot the volume:
docker run --rm -v yoyoremote-v13_yoyo_data:/data -v "$PWD":/backup busybox tar czf /backup/yoyo-data.tgz -C /data .
```

- **Schedule:** nightly `store.json` copy + pre-upgrade snapshot. Retention 7–30 days.
- **Restore:** stop the server, replace `store.json` (or unpack the tar into the volume), start. A corrupt `store.json` is auto-renamed to `store.json.corrupt.<ts>` and the store starts empty — check for that file if "all accounts vanished" after a crash.
- **systemd path:** back up `/var/lib/yoyoremote/store.json` the same way (`systemctl stop yoyoremote` first if you need a point-in-time copy mid-write).

## Rotate secrets

| Secret | Where | Rotation |
|---|---|---|
| `YOYO_TURN_SECRET` | server env **and** coturn `--static-auth-secret` (compose injects both from `deploy/env/.env`) | Set `YOYO_TURN_PREVIOUS_SECRET=<old>` + `YOYO_TURN_SECRET=<new>` (old credentials, TTL ≤ 3600 s, keep verifying), restart server + coturn, wait one TTL, then drop `YOYO_TURN_PREVIOUS_SECRET` and restart again. |
| `YOYO_METRICS_TOKEN` | server env (`/metrics` Bearer) | Change + restart server; update Prometheus `authorization` block. No overlap support — brief auth gap is fine (Caddy already restricts `/metrics` to private sources). |
| TLS cert | Caddy volume `caddy_data` | Automatic (ACME renews). Never hand-edit. |
| Agent/account passphrases | user accounts | Users change via the normal account flow; the store holds scrypt hashes only. |

Generate: `openssl rand -hex 32`. Never commit a filled `.env`.

## Scale

What scales cheaply vs. what doesn't (v13 architecture):

- **Vertical (default):** one server process handles ~1000 WS connections (relay pool capacity) and is mostly I/O-bound. Raise `mem_limit`/CPU in compose first. TURN bandwidth, not CPU, is usually the first wall — see [TURN.md](TURN.md).
- **coturn:** run more coturn instances behind DNS round-robin / multiple `YOYO_TURN_URLS` entries; credentials are stateless HMAC, so any coturn with the shared secret works.
- **Server replicas:** ⚠️ hub state (rooms, WS registry) is in-process. Naive multi-replica behind a LB breaks device↔controller pairing unless sessions are sticky **and** the store is shared. Treat multi-instance server HA as a redesign (shared store + pub/sub relay), not a flag — replicas: 1 in `deploy/k8s/base.yaml` is deliberate.
- **Rate limits:** tune `YOYO_OPS_RATE_IP_MAX/PER_SEC`, `YOYO_OPS_RATE_USER_*` (see `.env.example`); legacy `YOYO_RATE_LIMIT_*` still drives the built-in auth limiter.

## Common failures

| Symptom | Likely cause | Fix |
|---|---|---|
| Cert never issued; site down | DNS not propagated, or 80/443 blocked | Check `dig +short $DOMAIN`, cloud SG/ufw, `docker compose logs caddy` |
| Signaling OK, video never starts for some clients | UDP 3478 / relay range blocked; or `YOYO_TURN_URLS` points at a hostname that doesn't resolve publicly | Open `3478/udp` + `49152:49252/udp`; verify `turn:` candidates in RTC stats |
| TURN auth fails (`401`/`403` allocations) | `YOYO_TURN_SECRET` ≠ coturn `--static-auth-secret`, or server restarted with ephemeral secret (env unset) | Both must come from the same `.env` value; check startup logs |
| All clients dropped at once | Deploy/restart (expected: WS close `1012` going-away + auto-reconnect) — or crash | Check `docker compose ps`/restart count; graceful shutdown drains for `YOYO_SHUTDOWN_DRAIN_MS` (5 s) then hard-kills at `YOYO_SHUTDOWN_TIMEOUT_MS` (10 s) |
| `/readyz` 503 | Store check failing timeout, or draining | Read the `checks` payload; check disk space/permissions on `/data` |
| `/metrics` 403 from office IP | Caddy private-source allowlist (`remote_ip` private ranges) | Scrape from inside the Docker network (Prometheus service does); widen only deliberately |
| `/metrics` 401 | `YOYO_METRICS_TOKEN` set but scraper has no Bearer | Add `authorization: {type: Bearer, credentials: …}` in Prometheus config |
| Rate-limit 429s (true positives) | `YOYO_RATE_LIMIT_MAX` / ops buckets too tight behind NAT (many users, one IP) | Raise per-user bucket; per-IP is shared behind carrier NAT — prefer user-scoped limits for authenticated routes |
| Logs contain a secret | Log the field *name*, not value — the v13 logger redacts token/pass/secret/Authorization keys, but free-text pastes can slip | Fix the call site; treat the leaked value as compromised and rotate it |

## Routine checks (weekly)

- `curl -fsS https://$DOMAIN/readyz` and `/api/health` green.
- Disk: `store.json` size + volume usage; log rotation (`max-size 10m × 5` in compose).
- Cert expiry: Caddy auto-renews ~30 days before expiry; alert on `probe_ssl_earliest_cert_expiry` if you scrape blackbox (see MONITORING.md).
- Backup restore drill (at least once per quarter): restore `store.json` to a scratch container and confirm accounts/devices load.
