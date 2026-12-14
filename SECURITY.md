# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately — **do not open a public
issue, pull request, or discussion with proof-of-concept details.**

- Contact: `security@TODO.example` *(replace with the monitored security
  mailbox before public release)*
- Include: affected version/commit, component (server / agent / controller /
  TURN), impact, step-by-step reproduction, and suggested fix if you have one.
- Encryption: PGP available on request (send a short plaintext first so we
  can reply with our key).

We will:

1. Acknowledge receipt within **3 business days**.
2. Confirm or dispute the issue within **10 business days**, with severity.
3. Develop and release a fix, or agree a mitigation timeline with you.
4. Credit you in the release notes unless you prefer anonymity.

Please give us a reasonable window (90 days from first report) to patch
before any public disclosure. Coordinated disclosure helps every operator.

## Supported versions

| Version | Supported |
|---|---|
| v13.x (current) | Yes — security fixes land here first |
| v12.x | Best effort for critical fixes only |
| Older | No — upgrade to a supported release |

## Scope notes for researchers

- Test only against deployments you own or are authorized to test
  (staging clones preferred). See
  [docs/security/PENTEST-CHECKLIST.md](./docs/security/PENTEST-CHECKLIST.md).
- Do not access, modify, or delete other users' devices/data; proof by
  minimal reproduction on your own instance is sufficient.
- Do not run denial-of-service tests against shared infrastructure.

## What we already track

See [docs/security/AUDIT-v13.md](./docs/security/AUDIT-v13.md) for the v13
self-audit findings and their remediation status, and
[docs/security/HARDENING.md](./docs/security/HARDENING.md) for operator
hardening guidance. If your report duplicates a known finding in an
unfixed version, we still want to hear that it is exploitable in the wild.
