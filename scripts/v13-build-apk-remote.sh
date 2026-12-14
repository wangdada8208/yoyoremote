#!/usr/bin/env bash
# YoYoRemote v13 — build the Android debug APK on the Instabox VM.
#
# Drives the existing `yoyoremote-test` Instabox box (never creates, deletes
# or stops boxes; never touches any other box): installs/verifies OpenJDK 17+
# and the Android SDK under /data/android-sdk on the VM, syncs
# apps/mobile-android, runs `npx cap add android` + `cap sync`, patches the
# manifest/icon, builds assembleDebug, verifies the APK (aapt2 badging,
# apksigner, zip integrity), and pulls it to dist/android/yoyoremote-debug.apk.
#
# Usage:
#   bash scripts/v13-build-apk-remote.sh --dry-run   # print the plan, call nothing
#   bash scripts/v13-build-apk-remote.sh             # build + pull the debug APK
#
# Env:
#   INSTABOX_BOX   box name (default: yoyoremote-test; the only supported box)
#   XDG_CONFIG_HOME  honoured by npx/instabox for the saved sign-in
#
# Exit codes: 0 ok, 1 build/verify failure, 2 bad usage.
set -euo pipefail

BOX="${INSTABOX_BOX:-yoyoremote-test}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REMOTE_DIR="/data/workspace/yoyoremote"
SDK_DIR="/data/android-sdk"
CMDLINE_TOOLS_URL="https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
OUT_APK="${REPO_ROOT}/dist/android/yoyoremote-debug.apk"

MODE="build"
for arg in "$@"; do
  case "${arg}" in
    --dry-run) MODE="dry-run" ;;
    -h|--help)
      echo "Usage: bash scripts/v13-build-apk-remote.sh [--dry-run]"
      echo "  --dry-run  print the remote plan; no instabox call is made"
      echo "  (default)  sync apps/mobile-android to box '${BOX}', build the"
      echo "             debug APK there, verify it, pull to dist/android/"
      exit 0
      ;;
    *)
      echo "v13-build-apk-remote.sh: unknown argument: ${arg}" >&2
      exit 2
      ;;
  esac
done

insta() {
  XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-/data/antigravity-acp-official/.config}" \
    npx --yes instabox@latest "$@"
}

REMOTE_SETUP='set -e
export ANDROID_HOME=/data/android-sdk
export ANDROID_SDK_ROOT=/data/android-sdk
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
# --- JDK 17+ (Capacitor 7 / AGP 8 need 17; newer LTS also works) ---
if ! command -v java >/dev/null 2>&1; then
  if [ "$(id -u)" = "0" ]; then S=""; else S="sudo -n"; fi
  $S apt-get update -qq && $S apt-get install -y -qq openjdk-17-jdk-headless
fi
java -version
JAVA_MAJOR=$(java -version 2>&1 | head -1 | sed -E "s/.*\"([0-9]+).*/\1/")
if [ "$JAVA_MAJOR" -lt 17 ]; then echo "Java $JAVA_MAJOR < 17" >&2; exit 1; fi
# --- Android command-line tools + SDK packages under /data (15GB free there) ---
if [ ! -x "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" ]; then
  mkdir -p "$ANDROID_HOME/cmdline-tools"
  curl -fsSL -o /tmp/cmdline-tools.zip "'"$CMDLINE_TOOLS_URL"'"
  python3 -c "import zipfile; zipfile.ZipFile(\"/tmp/cmdline-tools.zip\").extractall(\"/tmp/cmdline-tools-x\")"
  mkdir -p "$ANDROID_HOME/cmdline-tools/latest"
  cp -R /tmp/cmdline-tools-x/cmdline-tools/. "$ANDROID_HOME/cmdline-tools/latest/"
  chmod +x "$ANDROID_HOME/cmdline-tools/latest/bin/"* || true
fi
chmod +x "$ANDROID_HOME/cmdline-tools/latest/bin/"* || true
yes | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$ANDROID_HOME" --licenses >/dev/null 2>&1 || true
"$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$ANDROID_HOME" "platform-tools" "platforms;android-34" "build-tools;34.0.0"
echo "[remote] SDK ready: $(ls $ANDROID_HOME/platforms)"
'

REMOTE_BUILD='set -e
export ANDROID_HOME=/data/android-sdk
export ANDROID_SDK_ROOT=/data/android-sdk
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
cd /data/workspace/yoyoremote/apps/mobile-android
chmod +x build-apk.sh scripts/*.py || true
npm install --no-audit --no-fund
# cap add android requires www/index.html to exist first: seed www/ from
# the controller shell (build-apk.sh re-syncs it authoritatively later).
rm -rf www
cp -R /data/workspace/yoyoremote/apps/controller www
if [ ! -f android/app/src/main/assets/capacitor.plugins.json ]; then rm -rf android; npx cap add android; fi
./build-apk.sh
APK=android/app/build/outputs/apk/debug/app-debug.apk
ls -lh "$APK"
"$ANDROID_HOME/build-tools/34.0.0/aapt2" dump badging "$APK" > /tmp/badging.txt; head -n 20 /tmp/badging.txt
"$ANDROID_HOME/build-tools/34.0.0/apksigner" verify --verbose "$APK"
python3 -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); bad=z.testzip(); print(\"zip integrity:\", \"OK\" if bad is None else bad); sys.exit(1 if bad else 0)" "$APK"
mkdir -p /data/workspace/yoyoremote/dist/android
cp "$APK" /data/workspace/yoyoremote/dist/android/yoyoremote-debug.apk
echo "[remote] APK staged at /data/workspace/yoyoremote/dist/android/yoyoremote-debug.apk"
'

if [[ "${MODE}" == "dry-run" ]]; then
  echo "YoYoRemote v13 remote APK build — DRY RUN (no instabox call will be made)"
  echo "  box:        ${BOX} (existing box only; never created/deleted/stopped)"
  echo "  remote dir: ${REMOTE_DIR}"
  echo "  sdk:        ${SDK_DIR} (platform-tools, platforms;android-34, build-tools;34.0.0)"
  echo "  java:       OpenJDK 17+ (installed on the VM only if missing/too old)"
  echo "DRY-RUN: would run: instabox cp -r apps/mobile-android/. ${BOX}:${REMOTE_DIR}/apps/mobile-android/ -p"
  echo "DRY-RUN: would run: instabox exec ${BOX} --cwd ${REMOTE_DIR} --timeout 600 -- '<install JDK17 if needed + Android cmdline-tools + sdkmanager licenses/packages>'"
  echo "DRY-RUN: would run: instabox exec --background ${BOX} --cwd ${REMOTE_DIR} -- '<npm install; npx cap add android (if needed); ./build-apk.sh (assembleDebug)>'"
  echo "DRY-RUN: would run: instabox jobs wait ${BOX} <job>"
  echo "DRY-RUN: would run: instabox pull ${BOX} ${REMOTE_DIR}/dist/android/yoyoremote-debug.apk ${OUT_APK}"
  echo "DRY-RUN: would verify locally: aapt2 dump badging, apksigner verify, zip integrity, size"
  echo "[dry-run] OK — v13 remote APK plan verified (box=${BOX})"
  exit 0
fi

echo "YoYoRemote v13 remote APK build"
echo "  box:   ${BOX}"
echo "  out:   ${OUT_APK}"

# Sync the (small) mobile-android scaffold: sources + scripts, no node_modules,
# no www/, no android build outputs (the VM keeps its generated android/).
echo "[1/4] Syncing apps/mobile-android to ${BOX}:${REMOTE_DIR}/apps/mobile-android ..."
insta cp -r "${REPO_ROOT}/apps/mobile-android/package.json" "${BOX}:${REMOTE_DIR}/apps/mobile-android/package.json" -p
insta cp -r "${REPO_ROOT}/apps/mobile-android/capacitor.config.json" "${BOX}:${REMOTE_DIR}/apps/mobile-android/capacitor.config.json" -p
insta cp -r "${REPO_ROOT}/apps/mobile-android/build-apk.sh" "${BOX}:${REMOTE_DIR}/apps/mobile-android/build-apk.sh" -p
insta cp --all -r -p "${REPO_ROOT}/apps/mobile-android/scripts" "${BOX}:${REMOTE_DIR}/apps/mobile-android/scripts"

echo "[2/4] Installing/verifying JDK + Android SDK on ${BOX} (${SDK_DIR}) ..."
insta exec "${BOX}" --cwd "${REMOTE_DIR}" --timeout 600 -- "${REMOTE_SETUP}"

echo "[3/4] Building debug APK on ${BOX} (background job; npm + Gradle) ..."
JOB_ID="$(insta exec --background "${BOX}" --cwd "${REMOTE_DIR}" -- "${REMOTE_BUILD}" | tail -n 1)"
echo "  job: ${JOB_ID}"
insta jobs wait "${BOX}" "${JOB_ID}" --timeout 30m
insta jobs logs "${BOX}" "${JOB_ID}" | tail -n 60

echo "[4/4] Pulling APK to ${OUT_APK} ..."
mkdir -p "${REPO_ROOT}/dist/android"
insta pull "${BOX}" "${REMOTE_DIR}/dist/android/yoyoremote-debug.apk" "${OUT_APK}"
ls -lh "${OUT_APK}"
echo "[v13-build-apk-remote] OK — debug APK at ${OUT_APK}"
