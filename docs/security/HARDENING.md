# YoYoRemote — Operator Hardening Guide (v13)

Companion to [AUDIT-v13.md](./AUDIT-v13.md) and [SECURITY.md](./SECURITY.md).
Items marked **[wiring]** land when the v13 wiring wave applies the audit
diffs; items marked **[operator]** are configuration you control today.

## 1. Transport and exposure

- **[operator]** Do not expose the server (`PORT`, default 8787) directly to
  the internet over plaintext HTTP/`ws://`. Terminate TLS in front of it
  (reverse proxy) or bind to loopback/VPN. The app defaults are designed for
  loopback/LAN.
- **[operator]** Put strict headers in front once the wiring lands:
  `buildSecurityHeaders()` emits CSP, HSTS, `nosniff`, `Referrer-Policy:
  no-referrer`, and a restrictive `Permissions-Policy` (microphone,
  display-capture, gamepad, keyboard-map = `self`; camera/payment/usb/serial/
  bluetooth = none). Behind TLS, prefer
  `contentSecurityPolicy({ upgradeInsecureRequests: true })`.
- **[operator]** Restrict TURN/STUN ports (`YOYO_TURN_PORT`, `YOYO_STUN_PORT`)
  with host firewall rules to the networks your controllers/agents use.

## 2. Secrets and credentials

- **[operator]** Set a long random `YOYO_TURN_SECRET` (≥32 bytes). For
  rotation, set `YOYO_TURN_PREVIOUS_SECRET` during overlap, then remove it.
  Never commit either value; the scanner flags private keys and token-like
  assignments, but prevention beats detection.
- **[operator]** Set `YOYO_METRICS_TOKEN` if you enable metrics scraping, and
  restrict `/api/metrics` at the proxy until V13-01 is wired (auth required).
- **[operator]** Change every default credential. The agent shipped with
  default account credentials in code (V13-06) — rotate them, and prefer
  per-device tokens once V13-19 wiring lands.
- **[operator]** `YOYO_TRUSTED_PROXIES` must list **only** your actual reverse
  proxies. A wrong entry lets any client spoof `X-Forwarded-For` and poison
  IP-based lockouts (compounds V13-03).
- **[operator]** Store files under `YOYO_DATA_DIR` must be `0600` (store) /
  `0700` (directory), owned by the service user. `store.json` has historically
  contained plaintext device tokens (V13-30) — treat backups as secrets.

## 3. Access control settings

- **[wiring]** Admin-only surface: global CIDR policy
  (`POST /api/v1/security/cidr`), watermark policy, and the global audit
  export must require an admin role (proposed `YOYO_ADMIN_USERS` list until a
  role system lands — see AUDIT V13-03). Until wired, do not create
  untrusted accounts on an internet-facing instance.
- **[operator]** Viewer/sharing accounts: assume viewer role enforcement on
  v11 relayed commands (power, WoL, macros, window capture, file-parallel,
  clipboard) is incomplete until V13-13 closes. Share view-only access only
  with people you would trust to power-cycle the host.
- **[operator]** `YOYO_ALLOW_LIVE_POWER=1` enables real power actions
  (otherwise dry-run). Leave it unset unless required; same for
  `YOYO_ALLOW_LOCAL_UPDATE_HTTP` — keep unsigned/HTTP update paths disabled,
  and verify the Ed25519 updater wiring (V13-04) before enabling remote
  updates at all.
- **[wiring]** Login hardening: `LoginLockout` (per-user 5 / per-IP 20,
  exponential backoff 1s→15min) at REST login, agent WS hello, and WS
  controller login; `CodeAttemptLimiter` (per-IP 10 + global 300/min) at
  quick-assist connect/join and guest-code entry. Until wired, front the
  server with proxy rate limiting on `/api/login` and assist endpoints.

## 4. Browser/controller

- **[operator]** The controller stores its bearer token in `localStorage`
  (V13-12). Use dedicated browser profiles for fleet administration, keep
  extensions minimal, and log out everywhere (`TokenRegistry.revokeAllForUser`
  once wired) after suspected compromise.
- **[wiring]** CORS: replace `Access-Control-Allow-Origin: *` with
  `corsHeaders(origin, { allowedOrigins })` — exact origins or
  single-label wildcards (`https://*.example.com`); never `*` with
  credentials. Headers builder above replaces the current header-less
  responses (V13-05).
- **[operator]** Serve the controller only from the server origin; the CSP
  (`script-src 'self'`) assumes no third-party scripts. Do not inject
  analytics/tag managers into the app origin.

## 5. Agent hosts

- **[operator]** Run agents as a dedicated, least-privilege OS user. A
  compromised agent session is host-level control by design; OS permissions
  are the blast-radius limiter.
- **[wiring]** Agent handlers must enforce `viewOnly` themselves (last line
  of defense) for power/WoL/macro/window/clipboard/file mutations (V13-13).
- **[operator]** Keep the agent's file-manager roots narrow; the jails are
  good (symlink-aware) but a root is still a root.
- **[operator]** Disable the PTY feature on hosts that do not need it; where
  enabled, prefer a shell allowlist (AUDIT positive-note hardening).

## 6. Logging, monitoring, updates

- **[operator]** Ship the audit log off-box; protect
  `/api/v1/security/audit/export` (admin-only after V13-01 wiring; network-
  restrict it until then).
- **[operator]** Alert on: login failure bursts, assist-code attempt budget
  exhaustion, WS connection floods, TURN allocation spikes.
- **[operator]** Patch cadence: run `node scripts/v13-security-scan.mjs`
  (includes `npm audit --omit=dev`) before every upgrade and monthly
  otherwise. HIGH findings block release.
- **[operator]** Backups of `YOYO_DATA_DIR` are credential-equivalent:
  encrypt at rest, restrict access, test restore on an isolated host.

## 7. Pre-launch checklist (internet-facing)

- [ ] TLS terminated; `http://`/`ws://` refused or redirected at the proxy
- [ ] `YOYO_TURN_SECRET` set (rotated), `YOYO_TRUSTED_PROXIES` exact
- [ ] `YOYO_METRICS_TOKEN` set; metrics/audit-export network-restricted
- [ ] No default credentials remain on any account/agent
- [ ] `YOYO_ALLOW_LIVE_POWER` and `YOYO_ALLOW_LOCAL_UPDATE_HTTP` unset
- [ ] Store dir perms `0700`/`0600`; backups encrypted
- [ ] Proxy rate limits on login + assist endpoints (until wiring lands)
- [ ] Scanner run clean of HIGH (post-tuning baseline: see AUDIT-v13.md)
- [ ] External pentest scheduled (PENTEST-CHECKLIST.md)
