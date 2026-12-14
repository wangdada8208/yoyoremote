# YoYoRemote on Android (v13)

The Android app is the `apps/controller` web shell (v10 gamepad/gyro, v11
touch gamepad studio, v12 device wall/quick-assist, v13 controller shell)
wrapped in a Capacitor WebView. Package id: `com.yoyoremote.controller`.
There is no native UI layer beyond a patched `MainActivity`: stale
immersive-fullscreen flags and debug-only WebView inspection are added by
`apps/mobile-android/scripts/patch-manifest.py`, and the launcher icon is
generated from original code by `scripts/gen-launcher-icon.py` (stdlib PNG
writer; adaptive icon + legacy mipmaps; no third-party art).

## Build

### Remote (supported path — Instabox VM)

Android tooling is **not** installed on developer laptops in this project
(host RAM is tight). The supported build runs on the existing Instabox box
`yoyoremote-test` (Debian 13, 4 vCPU / 8 GiB, Node 22, OpenJDK 21 present;
the script installs OpenJDK 17 only if Java is missing or older than 17):

```sh
bash scripts/v13-build-apk-remote.sh --dry-run   # print the plan, call nothing
bash scripts/v13-build-apk-remote.sh             # build + pull the APK
# -> dist/android/yoyoremote-debug.apk
```

What it does on the VM (all under `/data`, whose disk has the free space):

1. `sdkmanager` command-line tools into `/data/android-sdk`, accept all
   licenses non-interactively, install `platform-tools`,
   `platforms;android-34`, `build-tools;34.0.0`. (The Capacitor 7
   template declares compileSdk/targetSdk 35; with licenses pre-accepted
   AGP auto-downloads `platforms;android-35` on first build — v13 debug
   badging therefore reports targetSdkVersion 35.)
2. Sync `apps/mobile-android` sources, `npm install`, `npx cap add android`
   (only if `android/` is absent), then `bash build-apk.sh`.
3. `build-apk.sh` syncs `apps/controller` → `www/`, runs
   `npx cap sync android`, patches the manifest/icon, and runs
   `./gradlew assembleDebug`.
4. Verify on the VM: `aapt2 dump badging`, `apksigner verify` (debug
   keystore), zip integrity of the APK, size.
5. Pull the APK to `dist/android/yoyoremote-debug.apk` locally.

No emulator run is part of this build (out of scope for v13). Install the
debug APK on a phone with `adb install dist/android/yoyoremote-debug.apk`.

### Local / CI (with a JDK 17+ and the Android SDK already present)

```sh
cd apps/mobile-android
bash build-apk.sh --dry-run   # verify assets/config, print plan (no network)
bash build-apk.sh             # needs android/ (npx cap add android) + SDK
```

## Manifest contract (patched, idempotent)

`scripts/patch-manifest.py` rewrites the Capacitor-generated project:

| Item | Debug APK | Release APK |
|---|---|---|
| `INTERNET`, `ACCESS_NETWORK_STATE`, `RECORD_AUDIO`, `VIBRATE`, `WAKE_LOCK` | yes | yes |
| `android:usesCleartextTraffic` | `true` (LAN `ws://` agent) | `false` |
| `android:debuggable` (manifest baseline) | `false`, flipped to `true` by the Gradle debug build type only | `false` |
| WebView remote inspection | enabled iff `FLAG_DEBUGGABLE` (debug build type) | never |
| MainActivity `android:screenOrientation` | `sensor` | `sensor` |
| Immersive fullscreen | sticky system-UI flags in `MainActivity.onCreate` + `yoyoremote.immersiveFullscreen` meta-data | same |

Permissions rationale: network for the WebRTC/signalling session;
`RECORD_AUDIO` for the optional microphone path (runtime permission,
requested by `getUserMedia` only when the user starts audio — denying it
must degrade to video+input only); `VIBRATE` for gamepad haptics;
`WAKE_LOCK` to keep the screen on during a session. No location, contacts,
storage, camera, or foreground-service permission is declared by the
controller shell today: the WebView holds the session while foregrounded.

> Release cleartext note: with `usesCleartextTraffic=false` a release build
> cannot open `ws://`/`http://` to a LAN agent. Before a Play release over
> LAN agents, move agent signalling/media to `wss://` (or a TURN/TLS relay)
> or ship a scoped `networkSecurityConfig` for RFC-1918 hosts with an
> explicit Play data-safety justification. Do not ship the debug cleartext
> setting in release.

## Signing a release

```sh
keytool -genkeypair -v -keystore release.jks -alias yoyoremote \
  -keyalg RSA -keysize 2048 -validity 10000   # once; keep release.jks OUTSIDE the repo
export ANDROID_KEYSTORE=/path/to/release.jks
export ANDROID_KEY_ALIAS=yoyoremote
export ANDROID_KEYSTORE_PASSWORD='…'   # passphrase, env only
export ANDROID_KEY_PASSWORD='…'        # passphrase, env only
bash build-apk.sh --release            # assembleRelease, AGP injected signing
```

`--release` **refuses to run** (exit 1, before any build work) when any of
the four env vars is missing or the keystore file does not exist — there is
no silent unsigned-release path. Credentials are passed to Gradle as
`-Pandroid.injected.signing.*` for that invocation only and are never
written to build files. `--dry-run --release` prints the plan and warns,
but does not build. Enrol in **Play App Signing** so Google holds the
distribution key and the upload key can be rotated if lost.

## Google Play Console checklist

- **Target SDK policy:** Google requires new apps/updates to target a recent
  API level (34+ for 2024–2025 submissions; check the current deadline in
  Console before submitting — the scaffold targets `android-34`).
  `compileSdk`/`targetSdk` come from the Capacitor 7 template; bump them
  deliberately, then re-run the aapt2 badging check (targetSdkVersion line).
- **Data safety form (screen / audio / clipboard):** declare exactly what
  the session touches — remote-desktop frames and input events the user
  initiates, optional microphone audio when the user enables it, and the
  clipboard contents only when the user pastes/copies through the app.
  Mark collection as *user-initiated*, *not shared with third parties*,
  encrypted in transit (TLS/WSS relay) where applicable, and deletable
  (session data is not retained server-side). Update the form whenever a
  feature starts collecting a new data type.
- **Foreground services:** none are declared today. If a future release
  adds keep-alive/background transfer, declare the foreground-service type
  (`mediaProjection`, `microphone`, or `dataSync` as applicable), add the
  matching `FOREGROUND_SERVICE_*` permission, show the persistent
  notification, and complete the Play foreground-service declaration —
  mediaProjection/microphone types get extra review scrutiny.
- **Permissions declarations:** `RECORD_AUDIO` needs a prominent-disclosure
  rationale in Console; expect questions because the core use is remote
  control. Keep the runtime request tied to the user pressing the audio
  button.
- **Remote-access policy:** Play restricts apps whose primary purpose is
  remote access to another device. Submit with a clear console message:
  YoYoRemote is the *controller* the device owner installed to their own
  agent, with explicit pairing consent on the controlled device; it does
  not silently access device data. Expect manual review.
- **Content rating / target audience:** complete the IARC questionnaire
  (remote-control utility; no violence/UGC features; no ads in the shell).
- **Release track:** start with Internal testing → closed track; verify the
  debug→release upgrade path (same package id, release signing key) on a
  real device before promoting.

## Verification (every build)

```sh
aapt2 dump badging app-debug.apk   # package name/version/sdkVersions/permissions
apksigner verify --verbose app.apk # signature scheme + signer
python3 -c "import zipfile;zipfile.ZipFile('app.apk').testzip()"  # None == intact
```

Keep the printed badging output with the release notes; the v13 mobile
test (`test/v13-mobile.test.ts`) asserts the static config/manifest-script
contract locally without needing the SDK.
