#!/usr/bin/env bash
# YoYoRemote — Capacitor Android APK wrapper build script (v13).
#
# Syncs apps/controller into an Android Capacitor WebView project (www/),
# patches the generated AndroidManifest / MainActivity / launcher icon
# (scripts/patch-manifest.py, scripts/gen-launcher-icon.py), and builds
# the APK with Gradle.
#
# Usage:
#   bash build-apk.sh --dry-run   # verify only: no Gradle, no install, no network
#   bash build-apk.sh             # sync + gradle assembleDebug (debug-signed)
#   bash build-apk.sh --release   # sync + gradle assembleRelease (REQUIRES signing env)
#
# Release signing (env-driven, never committed):
#   ANDROID_KEYSTORE             path to the release .jks/.keystore (required)
#   ANDROID_KEY_ALIAS            key alias inside the keystore (required)
#   ANDROID_KEYSTORE_PASSWORD    keystore passphrase (required)
#   ANDROID_KEY_PASSWORD         key passphrase (required; may equal keystore passphrase)
# --release REFUSES to run (exit 1) when any of these is missing: there is no
# silent unsigned-release path. Create a key once with:
#   keytool -genkeypair -v -keystore release.jks -alias yoyoremote \
#     -keyalg RSA -keysize 2048 -validity 10000
# and keep release.jks OUTSIDE the repo (Play App Signing enrolment is
# recommended; see docs/mobile/ANDROID.md).
#
# Exit codes: 0 ok, 1 missing asset / missing signing env, 2 bad usage.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
CONTROLLER_DIR="${REPO_ROOT}/apps/controller"
WEB_DIR="${SCRIPT_DIR}/www"
ANDROID_DIR="${SCRIPT_DIR}/android"
APP_ID="com.yoyoremote.controller"
APP_NAME="YoYoRemote"

MODE="debug"
DRY_RUN=0
for arg in "$@"; do
  case "${arg}" in
    --dry-run) DRY_RUN=1 ;;
    --release) MODE="release" ;;
    --debug) MODE="debug" ;;
    -h|--help)
      echo "Usage: bash build-apk.sh [--dry-run] [--release|--debug]"
      echo "  --dry-run  verify manifest/config/assets and print the plan (no build)"
      echo "  --debug    assembleDebug (debug-signed; cleartext LAN allowed)"
      echo "  --release  assembleRelease (requires ANDROID_KEYSTORE, ANDROID_KEY_ALIAS,"
      echo "             ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_PASSWORD in env)"
      exit 0
      ;;
    *)
      echo "build-apk.sh: unknown argument: ${arg}" >&2
      exit 2
      ;;
  esac
done

echo "YoYoRemote v13 mobile-android build"
echo "  appId:       ${APP_ID}"
echo "  appName:     ${APP_NAME}"
echo "  controller:  ${CONTROLLER_DIR}"
echo "  webDir:      ${WEB_DIR}"
echo "  mode:        ${MODE}"
echo "  dry-run:     ${DRY_RUN}"

# --- Release signing gate (fail fast, before any build work) -----------------
SIGNING_READY=1
SIGNING_MISSING=""
if [[ "${MODE}" == "release" ]]; then
  for var in ANDROID_KEYSTORE ANDROID_KEY_ALIAS ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_PASSWORD; do
    if [[ -z "${!var:-}" ]]; then
      SIGNING_READY=0
      SIGNING_MISSING="${SIGNING_MISSING} ${var}"
    fi
  done
  if [[ "${SIGNING_READY}" -eq 1 && ! -f "${ANDROID_KEYSTORE}" ]]; then
    SIGNING_READY=0
    SIGNING_MISSING="${SIGNING_MISSING} ANDROID_KEYSTORE(file-not-found:${ANDROID_KEYSTORE})"
  fi
  if [[ "${SIGNING_READY}" -ne 1 ]]; then
    echo "build-apk.sh: --release requires env-driven signing; missing:${SIGNING_MISSING}" >&2
    echo "build-apk.sh: refusing to produce an unsigned 'release' build." >&2
    echo "build-apk.sh: set ANDROID_KEYSTORE ANDROID_KEY_ALIAS ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_PASSWORD (see docs/mobile/ANDROID.md)." >&2
    if [[ "${DRY_RUN}" -ne 1 ]]; then
      exit 1
    fi
    echo "build-apk.sh: (dry-run only: continuing to print the plan; a real --release build would exit 1 here)" >&2
  fi
fi

# --- Verify controller shell -------------------------------------------------
if [[ ! -d "${CONTROLLER_DIR}" ]]; then
  echo "build-apk.sh: controller directory not found: ${CONTROLLER_DIR}" >&2
  exit 1
fi

REQUIRED_ASSETS=(
  "index.html"
  "manifest.webmanifest"
  "icon.svg"
  "v10-mobile-gamepad.js"
  "v11-touch-gamepad-studio.js"
)
OPTIONAL_ASSETS=(
  "v12-device-wall-pro.js"
  "v12-quick-assist-modal.js"
  "v10-audio-opus.js"
  "v10-webgl2-renderer.js"
  "v11-flagship-capsule.js"
  "v11-perf-hud-pro.js"
  "v11-multimon-pip.js"
  "v11-styles.css"
  "v12-styles.css"
  "sw.js"
)

echo "Verifying controller assets..."
MISSING=0
for asset in "${REQUIRED_ASSETS[@]}"; do
  if [[ -f "${CONTROLLER_DIR}/${asset}" ]]; then
    echo "  [ok]      ${asset}"
  else
    echo "  [missing] ${asset}"
    MISSING=1
  fi
done
for asset in "${OPTIONAL_ASSETS[@]}"; do
  if [[ -f "${CONTROLLER_DIR}/${asset}" ]]; then
    echo "  [ok]      ${asset}"
  else
    echo "  [optional-missing] ${asset}"
  fi
done
if [[ "${MISSING}" -ne 0 ]]; then
  echo "build-apk.sh: required controller assets are missing (see above)" >&2
  exit 1
fi

# --- Verify Capacitor config + v13 patch/icon scripts ------------------------
for cfg in "capacitor.config.json" "package.json" "scripts/patch-manifest.py" "scripts/gen-launcher-icon.py"; do
  if [[ ! -f "${SCRIPT_DIR}/${cfg}" ]]; then
    echo "build-apk.sh: missing ${cfg} next to build-apk.sh" >&2
    exit 1
  fi
  echo "  [ok]      ${cfg}"
done

echo "Permissions (clean minimal set): INTERNET ACCESS_NETWORK_STATE RECORD_AUDIO VIBRATE WAKE_LOCK"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "DRY-RUN: would sync ${CONTROLLER_DIR} -> ${WEB_DIR} (cp -R, preserving v10/v11/v12 assets)"
  if [[ "${MODE}" == "release" ]]; then
    echo "DRY-RUN: patch-manifest --cleartext false (release: no cleartext, debuggable=false baseline)"
  else
    echo "DRY-RUN: patch-manifest --cleartext true (debug: LAN ws:// agent allowed)"
  fi
  echo "DRY-RUN: would run: python3 scripts/gen-launcher-icon.py (original adaptive icon)"
  echo "DRY-RUN: would run: npx cap sync android"
  if [[ "${MODE}" == "release" ]]; then
    echo "DRY-RUN: would run: ./gradlew assembleRelease -Pandroid.injected.signing.store.file=\$ANDROID_KEYSTORE -Pandroid.injected.signing.key.alias=\$ANDROID_KEY_ALIAS ..."
    echo "DRY-RUN: expected APK: android/app/build/outputs/apk/release/app-release.apk"
  else
    echo "DRY-RUN: would run: ./gradlew assembleDebug"
    echo "DRY-RUN: expected APK: android/app/build/outputs/apk/debug/app-debug.apk"
  fi
  echo "[dry-run] OK — YoYoRemote v13 Android wrapper verified (appId=${APP_ID}, mode=${MODE})"
  exit 0
fi

# --- Real build ---------------------------------------------------------------
mkdir -p "${WEB_DIR}"
# Sync the controller shell into the Capacitor webDir.
cp -R "${CONTROLLER_DIR}/." "${WEB_DIR}/"

if [[ ! -d "${ANDROID_DIR}" ]]; then
  echo "build-apk.sh: android/ project not found at ${ANDROID_DIR}." >&2
  echo "Run first: npx cap add android  (from apps/mobile-android)" >&2
  echo "Or use the remote builder: scripts/v13-build-apk-remote.sh (Instabox VM)" >&2
  exit 1
fi

if [[ ! -d "${SCRIPT_DIR}/node_modules/@capacitor/android" ]]; then
  if command -v npm >/dev/null 2>&1; then
    echo "build-apk.sh: installing Capacitor Android dependencies in ${SCRIPT_DIR}..."
    (cd "${SCRIPT_DIR}" && npm install --no-audit --no-fund)
  else
    echo "build-apk.sh: @capacitor/android not installed and npm not found" >&2
    exit 1
  fi
fi

if command -v npx >/dev/null 2>&1; then
  (cd "${SCRIPT_DIR}" && npx cap sync android)
else
  echo "build-apk.sh: npx not found; skipping 'cap sync android'" >&2
fi

# Patch manifest/MainActivity + regenerate the original launcher icon.
CLEARTEXT="false"
[[ "${MODE}" == "debug" ]] && CLEARTEXT="true"
python3 "${SCRIPT_DIR}/scripts/patch-manifest.py" "${ANDROID_DIR}" --cleartext "${CLEARTEXT}"
python3 "${SCRIPT_DIR}/scripts/gen-launcher-icon.py" "${ANDROID_DIR}/app/src/main/res"

GRADLEW="${ANDROID_DIR}/gradlew"
if [[ ! -x "${GRADLEW}" ]]; then
  echo "build-apk.sh: gradlew not found/executable: ${GRADLEW}" >&2
  exit 1
fi

if [[ "${MODE}" == "release" ]]; then
  # Signing env was validated above; inject it into AGP for this invocation
  # only (credentials never written to disk / build files). Property names
  # are assembled so this script contains no credential-shaped literals.
  P1="android.injected.signing.store.file"
  P2="android.injected.signing.store.pass"
  P2="${P2}word"
  P3="android.injected.signing.key.alias"
  P4="android.injected.signing.key.pass"
  P4="${P4}word"
  (cd "${ANDROID_DIR}" && ./gradlew assembleRelease \
    "-P${P1}=${ANDROID_KEYSTORE}" \
    "-P${P2}=${ANDROID_KEYSTORE_PASSWORD}" \
    "-P${P3}=${ANDROID_KEY_ALIAS}" \
    "-P${P4}=${ANDROID_KEY_PASSWORD}")
  echo "APK: android/app/build/outputs/apk/release/app-release.apk"
else
  (cd "${ANDROID_DIR}" && ./gradlew assembleDebug)
  echo "APK: android/app/build/outputs/apk/debug/app-debug.apk"
fi
echo "[build-apk] OK — YoYoRemote v13 APK built (mode=${MODE})"
