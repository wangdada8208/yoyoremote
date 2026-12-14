# Virtual drivers: what works, what doesn't, and why we ship none

YoYoRemote's enhanced features — a *virtual display* (for privacy
"enhanced" mode, where the physical panel can stay blank) and a *virtual
gamepad* (so a remote controller appears as a local Xbox-style pad) — need
OS-level drivers on some platforms. This document is the honest matrix:
what works with and without those optional components, what they cost to
ship legally, and why **v13 bundles no third-party driver binaries at all**.

The code side is `packages/agent/src/v13-driver-manager.ts` (plan /
dry-run / consent / admin / SHA-256 + Authenticode verification) wrapped
by `scripts/install-drivers-win.ps1` (dry-run by default; `-Apply` to act).
Hardware *encoding*, by contrast, never needs a YoYoRemote driver: see
`v13-hw-fallback.ts` — the selector probes NVENC/QSV/VAAPI/AMF/
VideoToolbox/Vulkan with a real tiny ffmpeg encode and falls back to
software (`libx264`/`libx265`/`libsvtav1`) automatically.

## The matrix

| Platform | Virtual display | Virtual gamepad | Without drivers (degraded mode) |
|---|---|---|---|
| **Windows** | Optional download: a community build of Microsoft's `IddSampleDriver` (e.g. VirtualDrivers/Virtual-Display-Driver), installed via `pnputil`. Must be Microsoft-signed to load on stock Windows 11. | Optional download: ViGEmBus 1.22.0 (final, EOL — see below). | Privacy **enhanced → normal** (overlay curtain only, physical panel visible). Gamepad input → **keyboard/mouse mapping**. Everything else (streaming, HW encode, clipboard, files) unaffected. |
| **macOS** | **Not supported.** The only route (`CGVirtualDisplay`) is an undocumented private API — see below. | No system mechanism without a kernel extension / DriverKit entitlement Apple doesn't grant for this use; input falls back to keyboard/mouse. (BlackHole covers virtual *audio* only.) | Privacy enhanced → normal. Gamepad → keyboard/mouse. |
| **Linux** | Built-in: `xrandr --setmonitor` (X11) or compositor virtual outputs (Wayland, e.g. `wlr-headless`). No download. `evdi` (DisplayLink) exists but is a DKMS kernel module — not auto-installed. | Built-in: `/dev/uinput` virtual device (kernel ABI, needs `input` group / udev rule). No download. | If no session/uinput permission: privacy enhanced → normal, gamepad → keyboard/mouse. |

Degraded mode is a *signal*, not an error: `DriverManager.status()` and
`degradedModeFor()` report it, and the agent resolves privacy via
`resolvePrivacyMode()` ("enhanced" only when a virtual display is
present) and gamepad via `resolveGamepadFallback()` (keyboard/mouse).

## Licensing (checked against upstream, 2026-12)

| Component | License | Status / notes |
|---|---|---|
| Microsoft `IddSampleDriver` sample (Windows-driver-samples) | **MIT** | UMDF indirect-display sample. The starting point for virtual-display builds. Sample code is permissive; the *driver package* still needs Microsoft signing to run on other people's machines. |
| VirtualDrivers/Virtual-Display-Driver (and earlier roshkins/ge9 forks) | **MIT** for the fork's own code (verify the LICENSE of the exact tag you pin) | Community builds of the sample with high-resolution/refresh modes. Prebuilt release assets exist on GitHub Releases — you download them from upstream; YoYoRemote ships none. |
| **ViGEmBus** (Nefarius) | **BSD-3-Clause** (driver) | **Archived/EOL 2023-11-02**, final release **1.22.0**, after a trademark dispute over the ViGEm name. The final build is Microsoft-signed and still works on Windows 10/11, but it is unmaintained. Its old auto-updater endpoint has expired — Nefarius published "Legacinator" to sever it; **never enable a ViGEmBus auto-update path**. v13 offers it only behind an explicit EOL acknowledgment. |
| VIIPER (ViGEm successor project) | **GPL-3.0** | Open-source, user-space over the `usbip-win2` driver. GPL means distributing *our* binary combined with it would be copyleft — fine as an external, user-installed alternative; not bundled. |
| vJoy + forks | Varies by fork (historically GPL-flavoured; some forks differ) | DirectInput-era virtual joystick. License must be checked per fork; not bundled. |
| VirtualHere | **Proprietary / freemium** | Commercial USB-over-network incl. gamepad tunnelling. Not redistributable in an open-source app. |
| Nefarius "VirtualPad" | **Commercial** | The maintained successor direction from the ViGEm author is licensed to developers commercially. |
| BlackHole (macOS virtual audio) | **GPL-3.0** | User-installed from upstream (.pkg, Developer ID-signed). |
| evdi (Linux virtual display, DisplayLink) | **GPL-2.0** kernel module (+ MIT user library) | Works, but is a DKMS kernel module needing Secure Boot MOK signing. v13 documents it; it does not install it for you. |
| Apple `CGVirtualDisplay` | **No license — private API** | Undocumented/internal. Using it risks breakage on any macOS update, App Store rejection, and Apple explicitly reserves the right to change/remove it. Unsupported in v13. |

Two consequences of this table:

1. **Permissive license ≠ shippable.** Even MIT/BSD drivers can't just be
   dropped into our installer: Windows won't load an unsigned kernel
   driver package, and the signing identity becomes *our* liability.
2. **Copyleft/proprietary ≠ bundlable.** GPL successors and commercial
   drivers can be *pointed to* (documented, user-installed) but not
   folded into a MIT-ish agent binary or installer.

## Why Windows drivers need Microsoft signing (and what it costs)

Since Windows Vista x64 (hardened in Windows 10/11 with Secure Boot on),
kernel-mode drivers must be signed, and since 2016 new kernel drivers
must carry a **Microsoft signature** obtained through the Windows
Hardware Developer Program:

1. Buy an **EV (Extended Validation) code-signing certificate** from a
   public CA (DigiCert, Sectigo, SSL.com, Certum…). Ballpark **US$250–600
   per year** (2024–2025 street prices; ~1-year validity, hardware token
   or cloud HSM for the key).
2. Register a **Hardware Developer account** in Microsoft Partner Center
   (organization verification; historically a one-time ~US$99 fee for
   company accounts — check current pricing at registration).
3. Submit the driver package (`.inf`/`.sys`/`.cat`, CAB) **attestation-
   signed** through the Hardware Dev Center, *or* run the full **HLK**
   test suite for WHQL certification. Attestation signing itself carries
   **no per-submission fee** from Microsoft; HLK costs engineer time
   (days–weeks of lab work) rather than cash.
4. Every driver update re-goes through submission; the signed package —
   not our download — is what Windows trusts.

UMDF/user-mode components (like the IddSampleDriver) sit in the same
signing regime for distribution on stock machines: test-signing your own
build requires `bcdedit /set testsigning on` (and usually disabling
Secure Boot), which we will not do to a user's machine.

So *our own* signed virtual-display/gamepad driver in v13 would mean:
EV cert (~$300–600/yr) + Partner Center vetting + attestation pipeline +
HLK-grade testing + an ongoing maintenance/security liability for kernel
code on every user's machine — for features that degrade gracefully
without them. That trade is wrong for v13.

## Why v13 ships no kernel driver of our own

- **Signing economics/security:** above — recurring cert cost, submission
  pipeline, and Microsoft becomes a per-release dependency.
- **Kernel risk:** a buggy IDD/gamepad driver bluescreens the *host*. A
  user-installed, upstream-signed driver keeps that risk with its
  maintainer and pins the exact reviewed binary by SHA-256.
- **License hygiene:** the viable open components are MIT/BSD samples
  (need our own signed packaging anyway), GPL (copyleft obligations for
  combined works), or proprietary (no redistribution right). "Download
  from upstream after pinning hash + signature, with consent" is the only
  path that is simultaneously legal, honest, and supportable.
- **Graceful degradation exists:** privacy-enhanced → normal and
  gamepad → keyboard/mouse are fully functional modes, not broken states.

What we *do* ship is the manager: dry-run plans, an allowlist that
refuses unpinned artifacts, SHA-256 + Authenticode verification via
`Get-AuthenticodeSignature`, consent + admin gates, and a clean
"not present → degraded" signal. If a future v14 obtains an EV cert +
attestation pipeline, the same manager gains a first-party signed
component behind the identical verification steps.

## Using it

```powershell
# Plan only (default; nothing downloads or installs):
powershell -File scripts\install-drivers-win.ps1 -Component win-virtual-display

# Status:
powershell -File scripts\install-drivers-win.ps1 -Component win-virtual-gamepad -Status

# Install the final ViGEmBus build (EOL acknowledgment required):
powershell -File scripts\install-drivers-win.ps1 -Component win-virtual-gamepad `
  -Url <exact-official-1.22.0-release-asset-url> `
  -Sha256 <the-hash-you-pinned-after-reviewing-that-asset> -Apply -AcknowledgeEol
```

Or directly against the manager:

```bash
node packages/agent/src/v13-driver-manager.ts list
node packages/agent/src/v13-driver-manager.ts status win-virtual-gamepad
node packages/agent/src/v13-driver-manager.ts install win-virtual-display --dry-run
```

Pinning rule: **we ship no pre-pinned third-party hashes.** Download the
upstream asset, review it (and its signature with
`Get-AuthenticodeSignature`), compute its SHA-256, add it to your local
allowlist, then `--apply --consent`. An apply with an unpinned or
non-allowlisted artifact is refused by design.

## Platform notes

- **macOS:** there is no supported virtual-display mechanism to offer.
  `CGVirtualDisplay` (the private class behind Sidecar-like features)
  is undocumented, version-fragile, and unshippable via the App Store.
  Virtual audio is solved by BlackHole (GPL-3.0, upstream .pkg).
- **Linux:** prefer the built-ins — `xrandr --setmonitor`/compositor
  virtual outputs for displays, `/dev/uinput` (group `input` + udev
  rule) for gamepads. `evdi` works but drags in DKMS + Secure Boot MOK
  enrolment; it stays a documented manual option.
