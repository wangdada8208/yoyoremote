#!/usr/bin/env bash
# YoYoRemote v12 — Capacitor Android APK wrapper build script.
#
# Syncs apps/controller (including v10 120Hz Gamepad/Gyro + v11 Touch
# Gamepad Studio + v12 Live Device Wall & Quick-Assist) into an Android
# Capacitor WebView project (www/) and, unless --dry-run is given, builds
# the debug APK with Gradle.
#
# Usage:
#   bash build-apk.sh --dry-run   # verify only: no Gradle, no install, no network
#   bash build-apk.sh             # sync + gradle assembleDebug
#   bash build-apk.sh --release   # sync + gradle assembleRelease
#
# Exit codes: 0 ok, 1 missing controller/required asset, 2 bad usage.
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
      echo "  --release  assembleRelease instead of assembleDebug"
      exit 0
      ;;
    *)
      echo "build-apk.sh: unknown argument: ${arg}" >&2
      exit 2
      ;;
  esac
done

echo "YoYoRemote v12 mobile-android build"
echo "  appId:       ${APP_ID}"
echo "  appName:     ${APP_NAME}"
echo "  controller:  ${CONTROLLER_DIR}"
echo "  webDir:      ${WEB_DIR}"
echo "  mode:        ${MODE}"
echo "  dry-run:     ${DRY_RUN}"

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

# --- Verify Capacitor config -------------------------------------------------
for cfg in "capacitor.config.json" "package.json"; do
  if [[ ! -f "${SCRIPT_DIR}/${cfg}" ]]; then
    echo "build-apk.sh: missing ${cfg} next to build-apk.sh" >&2
    exit 1
  fi
  echo "  [ok]      ${cfg}"
done

echo "Permissions (clean minimal set): INTERNET ACCESS_NETWORK_STATE RECORD_AUDIO VIBRATE WAKE_LOCK"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "DRY-RUN: would sync ${CONTROLLER_DIR} -> ${WEB_DIR} (cp -R, preserving v10/v11/v12 assets)"
  echo "DRY-RUN: would run: npx cap sync android"
  if [[ "${MODE}" == "release" ]]; then
    echo "DRY-RUN: would run: ./gradlew assembleRelease"
    echo "DRY-RUN: expected APK: android/app/build/outputs/apk/release/app-release.apk"
  else
    echo "DRY-RUN: would run: ./gradlew assembleDebug"
    echo "DRY-RUN: expected APK: android/app/build/outputs/apk/debug/app-debug.apk"
  fi
  echo "[dry-run] OK — YoYoRemote v12 Android wrapper verified (appId=${APP_ID}, mode=${MODE})"
  exit 0
fi

# --- Real build (not exercised in CI / tests) --------------------------------
mkdir -p "${WEB_DIR}"
# Sync the controller shell into the Capacitor webDir.
cp -R "${CONTROLLER_DIR}/." "${WEB_DIR}/"

if [[ ! -d "${ANDROID_DIR}" ]]; then
  echo "build-apk.sh: android/ project not found at ${ANDROID_DIR}." >&2
  echo "Run first: npx cap add android  (from apps/mobile-android)" >&2
  exit 1
fi

if command -v npx >/dev/null 2>&1; then
  (cd "${SCRIPT_DIR}" && npx cap sync android)
else
  echo "build-apk.sh: npx not found; skipping 'cap sync android'" >&2
fi

GRADLEW="${ANDROID_DIR}/gradlew"
if [[ ! -x "${GRADLEW}" ]]; then
  echo "build-apk.sh: gradlew not found/executable: ${GRADLEW}" >&2
  exit 1
fi

if [[ "${MODE}" == "release" ]]; then
  (cd "${ANDROID_DIR}" && ./gradlew assembleRelease)
  echo "APK: android/app/build/outputs/apk/release/app-release.apk"
else
  (cd "${ANDROID_DIR}" && ./gradlew assembleDebug)
  echo "APK: android/app/build/outputs/apk/debug/app-debug.apk"
fi
echo "[build-apk] OK — YoYoRemote v12 APK built"
