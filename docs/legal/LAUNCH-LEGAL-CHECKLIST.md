# Launch legal checklist — NEEDS COUNSEL REVIEW

> Engineering-side checklist gating launch. Nothing ships until counsel clears
> the items marked BLOCKER. This is not legal advice.

## BLOCKERS

- [ ] Brand audit: `node scripts/v13-brand-audit.mjs` exits 0 (zero user-visible hits). Patch list applied via `brand-fix-patches.md`.
- [ ] Wire-protocol identifiers renamed or consciously accepted with compat plan.
- [ ] Third-party licences: `THIRD_PARTY_LICENSES.md` reviewed; no GPL/AGPL/SSPL/unknown in shipped artifacts; MPL component (`mediabunny`) obligations understood.
- [ ] ffmpeg decision recorded: NOT bundled, or exact build config + licence compliance documented.
- [ ] Codec patent position (H.264/H.265/AV1 pools) assessed by counsel.
- [ ] "YoYoRemote" trademark clearance searches done in launch jurisdictions.
- [ ] Terms / Privacy / Acceptable Use finalised by counsel (templates in this folder) and published; privacy policy matches *actual* relay/P2P/logging behaviour.
- [ ] Crypto/export classification + store declarations done.
- [ ] Clean-room statement reviewed; internal audit docs disposition decided (public vs private archive).
- [ ] NOTICE + THIRD_PARTY_LICENSES.md shipped in every artifact (installer, store listing, container image).

## HIGH

- [ ] GDPR/PIPL roles, retention schedule, data-subject process implemented.
- [ ] Abuse reporting + relay/TURN anti-abuse enforcement live.
- [ ] Guest-assist consent UX reviewed (plain-language, revocable).
- [ ] Font/icon licences verified for bundled assets.
- [ ] Electron/Chromium + native addon (libopus dlopen) licence texts included.

## MEDIUM

- [ ] Accessibility/localisation of legal docs.
- [ ] Support email / legal contact published.
- [ ] Versioned legal docs (changelog when terms change).

## Evidence

- Brand: `docs/legal/brand-audit-report.md`, `docs/legal/brand-fix-patches.md`
- Licences: `THIRD_PARTY_LICENSES.md`, `NOTICE`
- Scripts: `scripts/v13-brand-audit.mjs`, `scripts/v13-license-scan.mjs`
- Test: `test/v13-legal.test.ts`
