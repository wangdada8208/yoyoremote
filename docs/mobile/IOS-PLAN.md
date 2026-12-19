# YoYoRemote on iOS — honest plan (not shipped in v13)

**Status: not built, not submitted.** v13 ships Android only. An iOS build
needs things this project does not currently have, and the review path for a
remote-control app is genuinely hard. This document records the plan and
the blockers so nobody promises an App Store date casually.

## Hard requirements

- **A Mac.** Capacitor's iOS platform (`npx cap add ios`) generates an Xcode
  project that can only be compiled, code-signed, and archived with Xcode
  on macOS (Xcode 15+ for Capacitor 7). The Linux Instabox VM used for the
  Android APK cannot build iOS binaries; there is no supported workaround.
  Options: a team member's Mac, a leased macOS CI runner (e.g. a hosted
  Mac mini runner), or a macOS cloud box — each is a procurement decision,
  not a script change.
- **An Apple Developer Program account** (US$99/year) for on-device/TestFlight
  distribution, and App Store Connect enrolment. Ad-hoc sideloading is not a
  distribution path for users.
- **Signing assets** managed in Xcode (automatic signing with a developer
  team, provisioning profiles, certificates) — all outside git.

## Capacitor iOS plan (once the above exist)

1. On the Mac with the repo checked out:
   `cd apps/mobile-android && npm install && npx cap add ios && npx cap sync ios`
   (the same `capacitor.config.json` appId `com.yoyoremote.controller`
   maps to the iOS bundle id; keep them identical).
2. Reuse the web shell unchanged: WebKit/WKWebView runs `apps/controller`
   (WebRTC, WebCodecs where available, Gamepad API). iOS Safari/WKWebView
   historically lags Chrome on WebCodecs and some gamepad features —
   feature-detect and degrade to the MJPEG/WebGL path rather than assume.
3. Microphone: declare `NSMicrophoneUsageDescription`; request at runtime
   only when the user starts audio (same rule as Android). Camera is not
   used — do not declare it.
4. Background behaviour: WKWebView sessions are suspended when the app is
   backgrounded/locked. There is no Android-style wake lock. A future
   keep-alive would need a declared background mode (`audio`/`voip`), each
   with App Store justification strings; plan for sessions to drop on lock
   and reconnect statefully instead.
5. TestFlight first: internal testing on real iPhones/iPads (not only the
   simulator — gyroscope/gamepad paths need hardware), then external
   testing with Beta App Review.

## ReplayKit and screen sharing — asymmetric by design

- **Controller side (this app):** no ReplayKit capture is needed. The phone
  is the *viewer/controller*; video arrives over WebRTC and is rendered in
  the WebView. This is the easy direction and is what the Android app does.
- **Controlled side (iPhone as the remote desktop):** Apple does not allow
  general remote control of an iOS device. ReplayKit screen capture plus a
  Broadcast Upload Extension can *stream* an iOS screen out (with the
  system broadcast UI and recording indicators), but injecting touch/keyboard
  input into another app is not available to third-party apps. Any "control
  my iPhone from my PC" feature is therefore out of scope on iOS, permanently,
  until Apple changes the platform rules. The honest product line is:
  iOS is a controller/viewer client only.

## App Store review risks (remote-control category)

Expect heightened scrutiny under several guidelines; budget review cycles
accordingly (including possible rejections and manual follow-ups):

- **Guideline 2.5.x / private APIs:** keep to public WebKit/Capacitor APIs;
  no private selector tricks for input injection or background execution.
- **Guideline 4.0 / spam & 2.3.1:** the app must not look like a thin
  wrapper — the controller shell must be a complete experience in the
  WebView (Capacitor apps are reviewed on their content, and a blank
  WebView is a common rejection).
- **Remote-desktop precedent:** Apple has historically required remote
  desktop/control apps to show a clear consent/connection flow and to not
  facilitate access to devices the user does not own. The pairing/consent
  UX on the controlled device, plus review notes explaining the model,
  are part of the submission, not afterthoughts.
- **Guideline 5.2.3 / data access:** screen frames, audio, and clipboard
  flowing through the app will trigger privacy questions. The App Privacy
  labels must match Android's Play data-safety declarations (see
  `docs/mobile/ANDROID.md`), and `NSMicrophoneUsageDescription` copy must
  state the user-initiated purpose.
- **Guideline 3.1.1:** no purchase-flow violations — YoYoRemote must not
  steer users to external payment for digital features inside the app.
- **Kids/family categories:** do not enrol in Made for Kids; the content
  rating questionnaire should reflect a utility/remote-access app.

## What would unblock v14 iOS

1. A named owner with a Mac + Apple Developer account.
2. A TestFlight build of the unmodified controller shell on a real device,
   with WebCodecs/gamepad fallbacks verified.
3. Review-notes and consent-flow copy drafted (mirroring the Android
   data-safety answers).
4. Only then: `cap add ios`, archive, TestFlight, and a first submission
   with generous schedule buffer for remote-control review questions.

Until (1)–(3) exist, iOS support should be described externally as
"Android first; iOS planned" — never as available or imminent.

## Capacitor iOS workspace scaffold checklist

When a Mac and Apple Developer account are provisioned, use the following
checklist to bring up the iOS target reusing the exact same `apps/controller/`
web shell, `capacitor.config.json`, and native plugin JS interface:

- [ ] **Shared identity & web shell**: Keep bundle identifier
  `com.yoyoremote.controller` and `webDir: "www"` synced from
  `apps/controller/` (matching Android's `capacitor.config.json`).
- [ ] **Capacitor iOS bootstrap**: Install `@capacitor/ios@^7.0.0`, run
  `npx cap add ios && npx cap sync ios`, and commit `ios/App/App.xcodeproj`
  and `ios/App/Podfile` (never commit `.p12`, `.mobileprovision`, or API keys).
- [ ] **Info.plist minimal permissions**:
  - Declare `NSMicrophoneUsageDescription` (user-initiated microphone audio only).
  - Declare `GCSupportedGameControllers` for MFi / DualSense / Xbox controllers.
  - Do **not** declare `NSCameraUsageDescription`, location, or photo library keys.
- [ ] **Native plugin interface parity** (matching `apps/controller/v9-webcodecs.js`
  and `apps/controller/v10-mobile-gamepad.js`):
  - `YoYoNativeMedia`: implement Swift `@objc(YoYoNativeMediaPlugin)` backed by
    VideoToolbox (`VTDecompressionSession`) + `AVSampleBufferDisplayLayer`
    positioned behind the transparent `WKWebView` for YRM1 H.264 (4), H.265 (9),
    and AV1 (10, A17 Pro+ hardware decode).
  - `YoYoNativeHid`: implement Swift `@objc(YoYoNativeHidPlugin)` backed by
    `GCController` (gamepad buttons/axes), `CoreMotion` (`CMMotionManager`
    gyroscope), and `CoreHaptics` (`CHHapticEngine` dual-rumble).
- [ ] **Manual CI stub**: Enable `.github/workflows/ios-scaffold-stub.yml` via
  `workflow_dispatch` with `enable_ios_build=true` (disabled by default so no
  macOS runner minutes are consumed until signing secrets are ready).
- [ ] **Device & TestFlight validation**: Verify hardware decode, Bluetooth
  gamepad, gyroscope aiming, and graceful fallback to WebCodecs/WebGL2 on a
  physical iPhone/iPad via TestFlight before App Store review submission.

