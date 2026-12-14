# Clean-room statement — NEEDS COUNSEL REVIEW

> Engineering-side statement. Not legal advice. Have counsel confirm wording before publication.

## What this project is

YoYoRemote is an independent remote-desktop implementation. Interoperability analysis of a reference product was performed locally by project contributors; this document records the boundaries they were instructed to observe.

## What was analyzed locally

- Static, read-only inspection of files already present on contributor machines
  (file names, strings, metadata, resource layout) — see `docs/re-deep-audit-*.md`
  and the evidence folder policy below.
- Public documentation and on-device/runtime behaviour observable without
  defeating any technical protection.
- The project's own code, protocol design, and test fixtures.

## What was NOT done

- **No execution of vendor binaries** for the purpose of extracting proprietary
  code. (If a contributor ran a vendor app in a sandbox for black-box
  observation, that run is not relied on as a source of copied code.)
- **No contact with vendor servers** — no account creation on vendor services,
  no calls to vendor relays/APIs, no credential use.
- **No keys or secrets** — no decryption keys, certificates, tokens, or
  signing material of any third party were sought, extracted, or used.
- **No circumvention** of access controls, DRM, obfuscation protections, or
  network restrictions.
- **No copying** of vendor source code, assets, icons, strings tables, or
  documentation text into this codebase. Behavioural parity was reimplemented
  from functional descriptions (clean-room reimplementation).

## Evidence-folder policy

- `.re/` (local reverse-engineering evidence) is **git-ignored and never
  committed / never shipped**. It holds local notes only.
- Evidence notes must describe *behaviour and interfaces*, not reproduce
  proprietary code or assets. Quoted strings are limited to the minimum needed
  to identify a wire format and are paraphrased in shipped code/comments.
- `docs/re-deep-audit-*.md` are internal audit trails. They are **excluded from
  the brand audit's must-fix set** but must not be linked from shipped UI,
  installers, or store listings that imply endorsement or affiliation.
- Before any release build, run `node scripts/v13-brand-audit.mjs` and resolve
  all `user-visible` hits (see `brand-audit-report.md`).

## Separation of roles (recommended)

- Analysts who read evidence notes should write functional specs, not code
  copied from evidence.
- Implementers should work from the spec + this project's tests.
- Keep a decision log (`docs/legal/` is a good home) for contested features.

## Counsel actions

- [ ] Confirm clean-room procedure matches applicable law in each dev jurisdiction.
- [ ] Confirm no contributor is bound by a conflicting NDA/employment duty.
- [ ] Decide whether internal audit docs stay in the public repo or move to a private archive at launch.
