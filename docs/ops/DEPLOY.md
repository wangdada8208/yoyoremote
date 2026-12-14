# DEPLOY — YoYoRemote v13 on a single VPS in ~15 minutes

Supported paths, in order of preference:

1. **Docker Compose** (`deploy/docker/docker-compose.yml`) — server + coturn + Caddy TLS. Recommended.
2. **systemd** (`deploy/systemd/yoyoremote.service`) — same Node process under systemd, Caddy/coturn as distro services.
3. **Kubernetes** (`deploy/k8s/base.yaml`) — starting point only; see caveats there.

> Repo-root `Dockerfile` + `docker-compose.yml` still work for a server-only quickstart (no TLS/TURN sidecars). Everything below is the hardened v13 path.

## 0. Prerequisites

- VPS with a public IPv4 (2 vCPU / 2 GB RAM / 20 GB disk is plenty to start; TURN bandwidth sizing: [TURN.md](TURN.md)).
- Docker Engine + Compose v2, `openssl`, `curl`.
- A DNS **A record** for your hostname pointing at the VPS (e.g. `remote.example.com` → VPS IP). Caddy cannot issue a certificate until DNS resolves and ports 80/443 are reachable.

## 1. DNS, ports, firewall

| Port | Proto | Service | Public? |
|---|---|---|---|
| 80 | TCP | Caddy (ACME + HTTPS redirect) | ✅ |
| 443 | TCP+UDP | Caddy HTTPS (+ HTTP/3) | ✅ |
| 3478 | UDP+TCP | coturn TURN/STUN | ✅ |
| 49152–49252 | UDP | coturn relay range (`TURN_RELAY_MIN/MAX_PORT`) | ✅ |
| 8787 | TCP | Node server | ❌ never publish (loopback/bridge only) |
| 9090 | TCP | Prometheus (observability profile) | ❌ internal only |

Firewall (ufw example — adapt the relay range if you change it):

```bash
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw allow 3478/udp
ufw allow 3478/tcp
ufw allow 49152:49252/udp
ufw enable
```

Cloud security groups need the same rules. **UDP 3478 and the relay range are the #1 forgotten gotcha** — signaling works without them, but NATed clients silently lose relay (symmetric-NAT) sessions.

## 2. Configure secrets

```bash
git clone <your-fork> yoyoremote && cd yoyoremote
cp deploy/env/.env.example deploy/env/.env && chmod 600 deploy/env/.env
$EDITOR deploy/env/.env
```

Set at minimum:

- `DOMAIN=remote.example.com`
- `YOYO_TURN_SECRET=$(openssl rand -hex 32)` — shared verbatim with coturn. Empty = ephemeral secret (credentials break on restart and coturn rejects them).
- Optionally `YOYO_METRICS_TOKEN=$(openssl rand -hex 32)`, `YOYO_LOG_LEVEL=info`.

`deploy/env/.env.example` documents **every** variable `packages/server` and `packages/agent` read, with defaults.

## 3. Launch

```bash
docker compose -f deploy/docker/docker-compose.yml up -d --build
docker compose -f deploy/docker/docker-compose.yml ps
curl -fsS https://$DOMAIN/healthz        # v13 liveness (once wired)
curl -fsS https://$DOMAIN/api/health     # legacy health (always works today)
```

Caddy obtains the TLS certificate automatically on first start. WebSocket upgrade (`wss://…/ws/agent`, `/ws/controller`) passes through the proxy untouched.

Verify TURN:

```bash
# From anywhere: STUN binding response should arrive on UDP 3478
# (e.g. with `turnutils_stunclient` from coturn, or any WebRTC test page
# showing `srflx` candidates via stun:<your-domain>:3478)
```

## 4. systemd path (no Docker)

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin yoyo
sudo install -d -o yoyo -g yoyo /opt/yoyoremote /var/lib/yoyoremote
sudo -u yoyo git clone <your-fork> /opt/yoyoremote   # or rsync the tree in
sudo install -d /etc/yoyoremote
sudo cp deploy/env/.env.example /etc/yoyoremote/server.env && sudo chmod 600 /etc/yoyoremote/server.env
sudoedit /etc/yoyoremote/server.env                 # DOMAIN-equivalents, YOYO_TURN_SECRET, YOYO_DATA_DIR=/var/lib/yoyoremote
sudo cp deploy/systemd/yoyoremote.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now yoyoremote
```

Install Caddy and coturn from your distro, point them at `deploy/caddy/Caddyfile` (replace `{$DOMAIN}` with your hostname; the `server:8787` upstream becomes `127.0.0.1:8787`) and `deploy/coturn/turnserver.conf` (pass `--static-auth-secret` from the same env file via a systemd override/environment file). The unit is hardened (`ProtectSystem=strict`, read-only FS except `/var/lib/yoyoremote`, no capabilities, `SIGTERM` drain).

## 5. First agents + verification checklist

```bash
# On each agent host:
node packages/agent/src/index.ts --server wss://remote.example.com --user alice --pass '<strong-pass>'
```

- [ ] `https://$DOMAIN/` loads the controller UI with a valid cert.
- [ ] Agent connects (device shows online); controller↔agent session starts.
- [ ] A symmetric-NAT client (phone on carrier NAT is a good test) connects via relay — check `turn:` candidates in the WebRTC stats.
- [ ] `curl -fsS https://$DOMAIN/readyz` → `ok:true` (store check green).
- [ ] From a non-private IP: `curl -i https://$DOMAIN/metrics` → **403** (edge block) even before token auth.
- [ ] Logs are single-line JSON with secrets redacted (`docker compose logs server | head`).

## 6. Updating

```bash
docker compose -f deploy/docker/docker-compose.yml pull   # or rebuild: up -d --build
docker compose -f deploy/docker/docker-compose.yml up -d   # rolling recreate; WS drain via SIGTERM (1012)
```

Back up the `yoyo_data` volume first ([RUNBOOK.md](RUNBOOK.md#backup--restore)).
