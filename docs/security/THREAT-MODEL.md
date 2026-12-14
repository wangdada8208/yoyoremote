# YoYoRemote — Threat Model (v13)

Status: v13 self-audit baseline. Companion documents: [AUDIT-v13.md](./AUDIT-v13.md)
(findings V13-01…V13-33 with file:line and patches), [SECURITY.md](./SECURITY.md)
(operator posture), [HARDENING.md](./HARDENING.md), [PENTEST-CHECKLIST.md](./PENTEST-CHECKLIST.md),
and the root [SECURITY.md](../../SECURITY.md) disclosure policy.

## 1. Scope and assets

YoYoRemote is a self-hosted remote-access system: a relay **server** brokers
control/video/file sessions between a browser/PWA **controller** and **agent**
hosts, with embedded STUN/TURN for media traversal.

| Asset | Why it matters | Primary location |
|---|---|---|
| Account credentials (scrypt hashes/salts) | Full fleet compromise if cracked/leaked | server store |
| Session/bearer tokens | Authentication equivalence | server memory (`auth.ts`), controller `localStorage` |
| Device pairing codes, quick-assist 9-digit codes, temporary PINs | Entry points to a host desktop | server store / guest-assist engine |
| Agent device tokens | Agent impersonation to the hub | server store (`store.json`), agent config |
| TURN shared secret + issued credentials | Free relay abuse, bandwidth theft | server env, v10 TURN server |
| Host desktop pixels, keystrokes, clipboard, files | The data the product exists to move — highest-value asset | agent <-> controller media/data channels |
| Host integrity (arbitrary command execution surface) | A trusted agent session is effectively remote code execution on the host | agent engines (input, PTY, file, power, updater) |
| Availability of relay | Denial of service removes the product | server HTTP/WS, TURN allocator |
| Audit log | Forensics; tampering hides intrusion | server zero-trust audit export |

## 2. Actors

- **Operator/admin** — runs the server, provisions accounts/devices. Trusted,
  but their browsers/tokens can be stolen.
- **Controller user** — logged-in user driving hosts. May be *viewer-only* on
  some devices (sharing), full-control on others. Authorization is per-device.
- **Guest (quick-assist / invitee)** — unauthenticated or lightly authenticated
  party entering a 9-digit code or QR ticket to reach one host. Lowest trust
  that still reaches the hub.
- **Agent host** — endpoint software on a user's machine. Trusted to protect
  the host, but a compromised agent is a compromised host; the server must not
  blindly trust agent-supplied strings (names, thumbnails, clipboard) either.
- **Internet attacker** — unauthenticated, distributed, patient. Can enumerate
  codes, spray logins, flood WS/HTTP, and probe every public endpoint.
- **Malicious/compromised device owner** — a legitimate account attempting
  privilege escalation to other users' devices or to admin-only functions
  (V13-03, V13-09, V13-13 in the audit).

## 3. Trust boundaries and data-flow diagram

```mermaid
flowchart LR
    subgraph Internet["Untrusted zone"]
        IA["Internet attacker"]
        GU["Guest / invitee browser"]
    end
    subgraph UserZone["Operator zone"]
        CB["Controller browser / PWA (app.js)"]
        AG["Agent host (desktop engines)"]
    end
    subgraph ServerZone["Relay server zone (trusted)"]
        HTTP["HTTP REST + static"]
        HUB["WebSocket hub"]
        TURN["Embedded STUN / TURN"]
        STORE["Account / device store"]
    end
    IA -->|"HTTP / WS (no auth, flood, spray)"| HTTP
    IA -->|"code guessing"| HUB
    GU -->|"assist code / QR ticket"| HUB
    CB -->|"HTTPS? REST + bearer token"| HTTP
    CB -->|"WSS? control + media signaling"| HUB
    CB -->|"WebRTC media (DTLS-SRTP)"| AG
    AG -->|"WS hello (device token / account creds)"| HUB
    HTTP --> STORE
    HUB --> STORE
    TURN -->|"credential issuance"| HTTP
    CB -->|"TURN allocate (issued creds)"| TURN
    AG -->|"TURN allocate (issued creds)"| TURN
```

Boundaries that must enforce authentication **and** per-device authorization:

1. **Internet → server HTTP/WS.** Everything here is hostile until proven
   otherwise. Historical failures: unauthenticated metrics/audit-export
   (V13-01), assist-info code leak (V13-02), unthrottled WS hello (V13-06).
2. **Controller → agent (via hub relay).** Relayed control messages are
   capabilities. A viewer-role session must not be able to send power, WoL,
   macro, window-capture, or file-write commands (V13-13).
3. **Guest → hub.** Guest identity is a guessable room id today (V13-08);
   confirmation must be bound to an unguessable, single-use approval.
4. **Server → agent commands.** The agent executes host-affecting actions;
   any server-side bug that lets an attacker reach an agent handler is host
   compromise. Agent-side role checks are the last line, not optional.
5. **Browser storage.** Tokens in `localStorage` are readable by any XSS in
   the controller origin (V13-12). CSP + output encoding are compensating.

## 4. STRIDE per component

### 4.1 Server HTTP REST (`packages/server/src/index.ts`)

| Threat | Example (audit ref) | Mitigation |
|---|---|---|
| Spoofing | Login spray; no per-user lockout (V13-06) | `LoginLockout` (per-user + per-IP, exp. backoff) |
| Tampering | Any user sets global CIDR/watermark (V13-03) | Admin role check before wiring |
| Repudiation | Audit export lacked actor filter (V13-01) | Admin + actor-scoped export |
| Info disclosure | Unauth `/api/metrics`, assist info leaks code+PIN (V13-01/02) | Require auth; never serialize secrets in info responses |
| DoS | No body/rate bounds beyond shared limiter | `WsRateGuard` analogue for HTTP + `LoginLockout` |
| Elevation | Viewer → device-owner APIs via missing checks (V13-13 REST twins) | Per-route device ACL helper |

### 4.2 WebSocket hub (`packages/server/src/hub.ts`)

| Threat | Example | Mitigation |
|---|---|---|
| Spoofing | `room.confirm.reply` self-approval with guessed guestId (V13-08); `guest.create` without owner check (V13-09) | Unguessable approval capability; owner check on create (REST twin already correct) |
| Tampering | Guest upgrades own control mode (V13-20) | Server-side mode from session state only |
| Info disclosure | Unauth sockets reach V2/V8 fallthrough handlers (V13-10) | Reject all non-hello messages pre-auth, uniformly |
| DoS | No `maxPayload`, no per-socket rate (V13-15) | WS `maxPayload` + `WsRateGuard.accept()` before `JSON.parse` |
| Elevation | Relayed `host.*`/`clip.*`/`file.parallel.*` without role recheck (V13-13) | Hub-side role gate mirroring agent-side `viewOnly` |

### 4.3 Agent host (`packages/agent/src/`)

| Threat | Example | Mitigation |
|---|---|---|
| Spoofing | Agent reconnect replays account password; device token unused (V13-19) | Device-token auth; rotate on compromise |
| Tampering | `sh -c` template probes (`audio.ts`, `capabilities.ts`) | Argv-only spawns; allowlist tool names (scanner flags them) |
| Info disclosure | File-manager jail escapes via symlinks | `safeJoinPath` (lexical + realpath check) as the single jail |
| DoS / destruction | Power/WoL handlers reachable by viewers (V13-13/16) | `viewOnly` gate in every mutating handler; WoL target allowlist |
| Elevation | Updater installs unsigned binaries (V13-04) | Ed25519 `verifySignature` wiring (`v12-updater-doctor`) before install |

### 4.4 Controller web app (`apps/controller/`)

| Threat | Example | Mitigation |
|---|---|---|
| XSS | `innerHTML` sinks (today: only `=""` clears — verified) | `escapeHtml`/`sanitizeText` for all remote strings; keep textContent discipline |
| Spoofing | Token in `localStorage` (V13-12) | Short-lived tokens (`TokenRegistry`), rotation, CSP |
| Tampering | Inline-script serveJoin page | CSP nonce (`contentSecurityPolicy({nonce})`) or externalize script |
| Info disclosure | Clipboard HTML rendered | `safeDataImageUrl` (raster-only, no SVG) + text-only clipboard path |

### 4.5 TURN/STUN (`v9-ice-turn.ts`, `v10-turn-server.ts`)

| Threat | Example | Mitigation |
|---|---|---|
| Spoofing/abuse | Long client-chosen TTL (≤7d), optional room scope (V13-17) | Server-capped TTL (≤1h guidance), mandatory room/user scope |
| Tampering | — | Nonce + long-term credential mechanism verified in audit (keep) |
| DoS | Allocation flooding | Per-identity allocation caps (operator hardening) |

### 4.6 Store & persistence (`store.ts`, `v13-store.ts`)

| Threat | Example | Mitigation |
|---|---|---|
| Info disclosure | Plaintext device tokens in `store.json` (V13-30) | Hash tokens at rest (`TokenRegistry` pattern); `0600` file perms |
| Tampering | CSV export formula injection (V13-31) | Prefix `'`/`=`/etc. cells on export |
| Spoofing | Weak password minimum 4 (V13-17) | Raise minimum, breach-list check (operator guidance) |
| Info disclosure | Timing oracle on verify (V13-18) | Constant-work verify path |

## 5. Security invariants (must never regress)

1. No endpoint returns secrets (codes, PINs, tokens) to unauthenticated or
   under-privileged callers — including "info" endpoints. (V13-01, V13-02)
2. Every mutating route checks **authentication, then per-device/shared
   authorization, then role (viewer vs controller)** — in that order, server
   side, regardless of what the client UI hides. (V13-13)
3. Codes and tokens come from a CSPRNG (`randomInt`/`randomBytes`), never
   `Math.random`. (V13-11)
4. Every code-entry endpoint draws from a **global** attempt budget, not only
   per-IP, so distributed guessing is futile. (`CodeAttemptLimiter`)
5. WS frames are size- and rate-bounded **before** parsing. (`WsRateGuard`)
6. File access goes through one jail helper with symlink-escape checks.
   (`safeJoinPath`)
7. Remote strings are encoded on output (`escapeHtml`, `sanitizeText`,
   `safeDataImageUrl`), never concatenated into HTML. (V13-05 companion)
8. Tokens are hashed at rest, revocable, and rotatable. (`TokenRegistry`)
9. Updates are signature-verified before install. (V13-04)
10. The scanner (`scripts/v13-security-scan.mjs`) stays green on HIGH for
    shipped code; new HIGH findings block release.

## 6. Assumptions and out-of-scope

- TLS termination (where used) is operator-managed; the app speaks `ws://`
  by default on loopback/LAN deployments — plaintext transport on untrusted
  networks is an operator misconfiguration, documented in HARDENING.md.
- The host OS account running the agent is trusted; a local attacker who can
  already run code as that user is out of scope.
- Third-party dependencies are covered by `npm audit` in the scanner, not by
  this model.
- This is a **self-audit**, not an external penetration test. See
  PENTEST-CHECKLIST.md for the external scope that closes the remaining gap.
