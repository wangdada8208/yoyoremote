# Export & encryption notes — NEEDS COUNSEL REVIEW

> Engineering inventory for counsel. Not legal advice; export law varies by
> origin/destination and product classification.

## Cryptography in use (inventory to confirm at release)

- TLS (signalling/API), WebRTC DTLS-SRTP for media — standard library/browser crypto.
- End-to-end encryption for session content where enabled (zero-knowledge claim
  must match the actual key management — verify before marketing it).
- Password hashing / token generation / TOTP (RFC 6238) — standard algorithms.
- Native addons: any custom crypto must be inventoried with algorithm + purpose.

Action: generate a final crypto inventory (algorithm, library, source, purpose,
export classification) at release freeze and have counsel classify it.

## Export-control considerations

- **US (EAR)**: encryption items may need classification (ECCN 5D002 etc.),
  license exceptions (ENC), and annual/semi-annual reporting for certain
  mass-market products. Public-domain / open-source availability does not
  automatically remove obligations for hosted services.
- **EU**: dual-use Regulation 2021/821 — crypto may be controlled depending on
  functionality; intra-EU and open-source provisions differ.
- **China**: commercial encryption rules (《商用密码管理条例》), import/export and
  MLPS considerations if distributed/operated in mainland China.
- **Other**: sanctions/embargoed destinations; app-store export-compliance
  questionnaires (Apple ITSAppUsesNonExemptEncryption, Google Play encryption
  declaration).

## Practical steps

- [ ] Classify each crypto component; record ECCN/licence-exception position.
- [ ] Keep crypto *implementation* in standard libraries; avoid bespoke crypto.
- [ ] Prepare store declarations consistent with actual features.
- [ ] Geo/sanctions screening for hosted relay availability. [COUNSEL]
- [ ] Reassess on any change: new algorithms, key exchange, "zero-knowledge" claims.

## Patents (codecs) cross-reference

Codec patent pools (H.264/H.265/AV1) are export-adjacent risk, not export
control per se — see `THIRD_PARTY_LICENSES.md` and `LAUNCH-LEGAL-CHECKLIST.md`.
