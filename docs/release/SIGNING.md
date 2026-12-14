# YoYoRemote Desktop — Code Signing (optional, env-driven)

Signing is **optional**. Every build works unsigned — CI stays green and
electron-builder prints a notice. Unsigned installers trigger OS
security prompts (Windows SmartScreen, macOS Gatekeeper) and cannot use
the auto-update feed reliably, so sign releases you distribute publicly.

All inputs are environment variables / GitHub Actions secrets. Nothing
secret is committed to the repo.

## Windows (Authenticode)

| Env var | Meaning |
|---|---|
| `CSC_LINK` | Path or URL to the code-signing certificate (.pfx/.p12), or a base64-encoded .pfx. electron-builder standard. |
| `CSC_KEY_PASSWORD` | Password for the certificate. |
| `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` | Aliases accepted by older electron-builder versions; prefer `CSC_*`. |

How to get a certificate:

1. Buy an **EV (Extended Validation) code-signing certificate** from a
   CA (DigiCert, Sectigo, SSL.com…). EV certs let reputation build
   immediately (no SmartScreen warning progression for new publishers);
   OV certs work too but may show SmartScreen until reputation accrues.
   Ballpark: ~US$200–400/yr.
2. Export the certificate + private key as a `.pfx` with its password.
3. In CI: store the base64-encoded .pfx in the repo secret `CSC_LINK`
   and the password in `CSC_KEY_PASSWORD`. electron-builder signs the
   NSIS installer automatically when `CSC_LINK` is present.
4. Verify locally: `signtool verify /pa YoYoRemote-Setup-*.exe` and
   right-click → Properties → Digital Signatures.

Note: modern EV certs are often issued on hardware tokens / cloud HSMs.
If your CA does not allow exporting a .pfx, use a signing service
(e.g. Azure Trusted Signing, SignPath) and adapt the CI step — the
workflow passes `CSC_*` through env only, so swapping the signer is a
`.github/workflows/release-desktop.yml` change, not an app change.

## macOS (Developer ID + notarization)

| Env var | Meaning |
|---|---|
| `CSC_LINK` | Developer ID Application certificate (.p12, base64 in CI) + `CSC_KEY_PASSWORD`. |
| `APPLE_ID` | Apple ID e-mail used for notarization. |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password for that Apple ID (appleid.apple.com → Sign-In and Security → App-Specific Passwords). |
| `APPLE_TEAM_ID` | 10-character Team ID from the Developer portal. |

How to get set up (~US$99/yr Apple Developer Program):

1. Enroll at developer.apple.com → Certificates, Identifiers & Profiles
   → create a **Developer ID Application** certificate.
2. Export it (.p12 + password) → repo secrets `CSC_LINK` /
   `CSC_KEY_PASSWORD`.
3. Create an app-specific password → secret
   `APPLE_APP_SPECIFIC_PASSWORD`; note your `APPLE_TEAM_ID`.
4. In `electron-builder.yml`, set under `mac:`:
   `identity: "Developer ID Application: …"` (or leave default identity
   discovery) and flip `notarize: false` → `notarize: true`.
   With all four env vars present, electron-builder signs, submits to
   Apple's notary service, staples the ticket, and produces the `.zip`
   needed for updates.
5. Verify: `spctl --assess --type execute-distribute YoYoRemote.app`,
   `xcrun stapler validate YoYoRemote.app`, and
   `codesign --verify --deep --strict`.

Hardened runtime is already enabled (`hardenedRuntime: true`) with the
committed `apps/desktop-shell/entitlements.mac.plist`:

- `com.apple.security.cs.allow-jit` and
  `…allow-unsigned-executable-memory` — Electron/V8 requirements.
- `com.apple.security.cs.disable-library-validation` — lets the locally
  compiled `.node` addons load.
- `com.apple.security.network.client` / `.server` — WebRTC/signaling +
  embedded local server sockets.
- `com.apple.security.device.audio-input` — microphone for voice.
  Screen Recording has no entitlement key; it is a TCC permission
  prompted via `NSScreenCaptureDescription` in `extendInfo`.

## Linux

AppImage/deb builds are not signed by electron-builder. Distribute
checksums (`SHA256SUMS`) with the release if integrity proof is needed.

## CI wiring (already in place)

`.github/workflows/release-desktop.yml` passes `CSC_LINK`,
`CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and
`APPLE_TEAM_ID` from repo secrets into the packaging step, and warns
(`::warning::unsigned build …`) when they are absent. To sign a release:

```sh
# GitHub repo → Settings → Secrets and variables → Actions
#   CSC_LINK, CSC_KEY_PASSWORD                 (Windows + macOS signing)
#   APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID   (notarization)
```

then tag `v*` (and, for notarization, flip `mac.notarize` to `true`).
