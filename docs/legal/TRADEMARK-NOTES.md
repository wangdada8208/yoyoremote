# Trademark notes — NEEDS COUNSEL REVIEW

> Engineering checklist, not legal advice. Trademark clearance requires counsel
> searches in each filing/launch jurisdiction.

## Our name: "YoYoRemote"

Availability checklist before launch:

- [ ] Trademark search: CNIPA (China), USPTO (US), EUIPO (EU), JPO/KIPO as relevant — classes incl. 9 (software), 42 (SaaS), 38 (telecoms/streaming).
- [ ] Domain availability: yoyoremote.com / .cn / .io and typosquat risk.
- [ ] App-store / package-registry name collisions (npm, mobile stores, Electron).
- [ ] Company/brand registries and social handles.
- [ ] Conflicts with existing "YoYo" marks (games, fintech, etc.) — assess likelihood of confusion for remote-desktop software specifically.
- [ ] If clear: consider filing (word + logo), and record ™/® usage rules.
- [ ] Chinese name decisions: avoid adopting any transliteration that collides with a competitor's Chinese mark; get counsel sign-off on any CN branding.

## Other parties' marks — do not use as our brand

Do not use in product UI, store listings, installer, ads, window/tray titles,
or filenames presented to users:

- Competitor product names and logos (including the reference product analysed
  during development — see `brand-audit-report.md` for the concrete hit list).
- Vendor/company names (e.g. the vendor behind the reference product) implying
  affiliation, endorsement, or "same product" claims.
- Binary/file names of third parties (viewers, helpers, engines, drivers) as if
  they were ours.

Nominative fair use (e.g. a factual comparison table in documentation naming a
competitor) is a legal question for counsel — do not assume it covers marketing
copy, SEO pages, or comparison claims in shipped UI. Default engineering rule:
**neutral replacements in all user-visible surfaces** (see `brand-fix-patches.md`).

## Internal references

Internal audit docs and code comments may reference third-party products for
evidence purposes. Those must stay out of shipped binaries' user-visible
strings (run `scripts/v13-brand-audit.mjs`; user-visible hits block release).

## Wire-protocol identifiers

Identifiers that leak into logs/events (e.g. custom-event prefixes) should be
renamed to YoYoRemote-owned names at a protocol-version boundary with a compat
plan — see the wire-protocol section of `brand-audit-report.md`.
