# YoYoRemote — Security Posture (v13)

This document summarizes the v13 security baseline for operators and
contributors. Detail lives in [AUDIT-v13.md](./AUDIT-v13.md) (findings),
[THREAT-MODEL.md](./THREAT-MODEL.md), [HARDENING.md](./HARDENING.md), and
[PENTEST-CHECKLIST.md](./PENTEST-CHECKLIST.md). For reporting a vulnerability,
see the root [SECURITY.md](../../SECURITY.md).

## What v13 ships

- **Self-audit** (`AUDIT-v13.md`): 33 findings (4 Critical, 12 High, 10 Medium,
  7 Low) across server REST/WS, agent engines, controller web app, and TURN,
  each with severity, `file:line`, a repro idea, and an exact patch for the
  wiring wave. This is a self-audit, **not** a substitute for an external
  penetration test.
- **Hardening primitives** (`packages/server/src/v13-security.ts`, zero
  dependencies): `LoginLockout`, `generateAssistCode` + `CodeAttemptLimiter`,
  `buildSecurityHeaders`/`contentSecurityPolicy`, `corsHeaders`,
  `WsRateGuard`, `TokenRegistry`, `safeJoinPath`, `escapeHtml`,
  `sanitizeText`, `safeDataImageUrl`, `safeEqual`. Covered by
  `test/v13-security.test.ts`.
- **Offline scanner** (`scripts/v13-security-scan.mjs`): secret/entropy scan,
  `npm audit` summary, dangerous-pattern grep, and an optional `--url` probe
  of your own running server. Exits non-zero on HIGH findings.

## Top risks to close first (from the audit)

1. **V13-01/V13-02 (Critical)** — unauthenticated `/api/metrics` and global
   audit export; `GET /api/v1/assist/info/:deviceId` leaks the device code
   and temporary PIN and auto-registers devices.
2. **V13-03 (Critical)** — any logged-in user could set global security CIDR /
   watermark policy; there is no admin role yet.
3. **V13-04 (Critical)** — remote update path installs binaries by
   pusher-supplied URL + sha256 without the Ed25519 signature check that
   already exists in `v12-updater-doctor.ts`.
4. **V13-05/V13-06 (High)** — `Access-Control-Allow-Origin: *`, no security
   headers, login throttled only per-IP, default agent credentials in code.
5. **V13-13 (High)** — hub relays v11 control messages (power, WoL, macros,
   file-parallel, window capture, clipboard) to viewer-role sessions.

## Standing rules for contributors

- New endpoints: authenticate, then authorize per-device, then check role.
  Never return codes/PINs/tokens in "info" responses.
- Codes/tokens: CSPRNG only (`randomInt`/`randomBytes`); every code-entry
  endpoint uses `CodeAttemptLimiter` (global budget).
- WS: size/rate-guard frames before parsing (`WsRateGuard` + `maxPayload`).
- File paths: `safeJoinPath` only — no hand-rolled prefix checks.
- Remote strings: `escapeHtml`/`sanitizeText`; images via `safeDataImageUrl`.
  No `innerHTML` with remote data, no `eval`/`new Function`, no `shell:true`.
- Run `node scripts/v13-security-scan.mjs` before release; HIGH = block.

## Known limitations (honest)

- The primitives in `v13-security.ts` are **library code**: protection lands
  when the wiring wave applies the diffs in `AUDIT-v13.md` to `index.ts`,
  `hub.ts`, `auth.ts`, and the agent. Until then, several audit findings
  remain exploitable in a default deployment.
- Tokens live in controller `localStorage`; treat XSS in the controller
  origin as account compromise (CSP + encoding are the compensations).
- Transport is `ws://` by default for loopback/LAN use; internet-facing
  deployments must terminate TLS (see HARDENING.md).
- No external pentest has been performed yet. Budget for one before scaling
  beyond trusted networks — scope in PENTEST-CHECKLIST.md.
