#!/usr/bin/env bash
# =============================================================================
# YoYoRemote v9 - macOS one-click installer (launchd LaunchAgent + TCC guide)
#
#   scripts/install-macos.sh [--server] [--server-url URL] [--prefix DIR]
#                            [--uninstall] [--purge] [--dry-run]
#
#   --server      install the agent with the relay server URL baked in
#   --server-url  relay server URL (e.g. ws://host:8787)
#   --prefix DIR  payload install directory (default /usr/local/lib/yoyoremote)
#   --uninstall   bootout the agent and remove the LaunchAgent plist
#   --purge       with --uninstall: also remove payload, config and logs
#   --dry-run     print the full plan; change nothing
#
# Clean-room note: service management uses the OS-native `launchctl` CLI only.
# No third-party native helper plugins are bundled or loaded.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)"
PLIST_TEMPLATE="${REPO_ROOT}/deploy/com.yoyoremote.agent.plist"

UNINSTALL=0
DRY_RUN=0
SERVER=0
PURGE=0
SERVER_URL=""
PREFIX="/usr/local/lib/yoyoremote"

LABEL="com.yoyoremote.agent"
PLIST_NAME="com.yoyoremote.agent.plist"
BIN_DIR="/usr/local/bin"

usage() {
  cat <<'EOF'
Usage: install-macos.sh [--server] [--server-url URL] [--prefix DIR]
                        [--uninstall] [--purge] [--dry-run] [--help]

  --server       Install with a relay server URL (see --server-url).
  --server-url   Relay server URL, e.g. ws://host:8787 (implies --server).
  --prefix DIR   Payload directory (default /usr/local/lib/yoyoremote).
  --uninstall    Boot out the LaunchAgent and remove its plist + symlinks.
  --purge        With --uninstall, also delete payload/config/logs under the prefix.
  --dry-run      Print the plan (commands + generated plist); make no changes.
  -h, --help     Show this help.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --server) SERVER=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --server-url)
      shift
      if [ $# -eq 0 ]; then echo "error: --server-url needs a value" >&2; exit 2; fi
      SERVER_URL="$1"; SERVER=1 ;;
    --server-url=*) SERVER_URL="${1#--server-url=}"; SERVER=1 ;;
    --prefix)
      shift
      if [ $# -eq 0 ]; then echo "error: --prefix needs a value" >&2; exit 2; fi
      PREFIX="$1" ;;
    --prefix=*) PREFIX="${1#--prefix=}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

log() { printf '%s\n' "$*"; }

run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    printf '+ %s\n' "$*"
    "$@"
  fi
}

write_file() {
  # write_file PATH CONTENT
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] write %s\n' "$1"
    printf '%s\n' "$2"
  else
    mkdir -p "$(dirname -- "$1")"
    printf '%s\n' "$2" > "$1"
    log "wrote $1"
  fi
}

USER_AGENTS_DIR="${HOME}/Library/LaunchAgents"
TARGET_PLIST="${USER_AGENTS_DIR}/${PLIST_NAME}"
LOG_DIR="${HOME}/Library/Logs/YoYoRemote"
CONFIG_DIR="${HOME}/.config/yoyoremote"
NODE_BIN="$(command -v node || echo /opt/homebrew/bin/node)"
UID_NUM="$(id -u)"
GUI_DOMAIN="gui/${UID_NUM}"

xml_escape() {
  # Minimal XML escaping for values interpolated into the plist.
  printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g'
}

render_plist() {
  local label_esc node_esc prefix_esc out_path err_path server_args=""
  label_esc="$(xml_escape "$LABEL")"
  node_esc="$(xml_escape "$NODE_BIN")"
  prefix_esc="$(xml_escape "$PREFIX")"
  out_path="$(xml_escape "${LOG_DIR}/agent.out.log")"
  err_path="$(xml_escape "${LOG_DIR}/agent.err.log")"
  if [ "$SERVER" -eq 1 ] && [ -n "$SERVER_URL" ]; then
    server_args="
		<string>--server</string>
		<string>$(xml_escape "${SERVER_URL}")</string>"
  fi
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${label_esc}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${node_esc}</string>
		<string>${prefix_esc}/packages/agent/src/index.ts</string>${server_args}
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ThrottleInterval</key>
	<integer>5</integer>
	<key>WorkingDirectory</key>
	<string>${prefix_esc}</string>
	<key>StandardOutPath</key>
	<string>${out_path}</string>
	<key>StandardErrorPath</key>
	<string>${err_path}</string>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
	</dict>
</dict>
</plist>
EOF
}

agent_wrapper() {
  cat <<EOF
#!/usr/bin/env bash
# YoYoRemote v9 agent launcher (installed by scripts/install-macos.sh).
exec "${NODE_BIN}" "${PREFIX}/packages/agent/src/index.ts" "\$@"
EOF
}

cli_wrapper() {
  cat <<EOF
#!/usr/bin/env bash
# YoYoRemote v9 CLI launcher (installed by scripts/install-macos.sh).
exec "${NODE_BIN}" "${PREFIX}/packages/cli/src/index.ts" "\$@"
EOF
}

tray_wrapper() {
  cat <<EOF
#!/usr/bin/env bash
# YoYoRemote v9 tray launcher (installed by scripts/install-macos.sh).
if [ -f "${PREFIX}/packages/desktop/src/tray.ts" ]; then
  exec "${NODE_BIN}" "${PREFIX}/packages/desktop/src/tray.ts" "\$@"
fi
echo "YoYoRemote tray helper not present in this payload; starting agent headless." >&2
exec "${NODE_BIN}" "${PREFIX}/packages/agent/src/index.ts" "\$@"
EOF
}

print_tcc_guide() {
  cat <<'EOF'

YoYoRemote macOS permissions (TCC) - required for capture + control:
  1. Screen Recording: System Settings > Privacy & Security > Screen Recording
     Enable YoYoRemote (and your terminal/Node if launched from a shell).
     Re-launch the agent afterwards; macOS applies the grant on next launch.
  2. Accessibility: System Settings > Privacy & Security > Accessibility
     Enable YoYoRemote so synthetic keyboard/mouse input is delivered.
  3. Microphone (only if audio capture is used): Privacy & Security > Microphone.
  Quick links:
     open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
     open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
  Tip: `tccutil reset ScreenCapture com.yoyoremote.agent` clears a stale grant.
EOF
}

# --- Uninstall ---------------------------------------------------------------
if [ "$UNINSTALL" -eq 1 ]; then
  log "YoYoRemote v9 macOS uninstall plan (label=${LABEL}, purge=${PURGE})"
  run launchctl bootout "${GUI_DOMAIN}/${LABEL}"
  run launchctl unload "$TARGET_PLIST"
  run rm -f "$TARGET_PLIST"
  run rm -f "${BIN_DIR}/yoyo-agent" "${BIN_DIR}/yoyo-cli" "${BIN_DIR}/yoyo-tray"
  if [ "$PURGE" -eq 1 ]; then
    run rm -rf "$PREFIX"
    run rm -rf "$CONFIG_DIR"
    run rm -rf "$LOG_DIR"
    log "purged payload, config and logs"
  else
    log "kept payload/config/logs (re-run with --purge to remove them)"
  fi
  log "YoYoRemote uninstall plan complete."
  exit 0
fi

# --- Install -----------------------------------------------------------------
log "YoYoRemote v9 macOS installer (prefix=${PREFIX}, server=${SERVER}, dry-run=${DRY_RUN})"
log "  launchagent : ${TARGET_PLIST} (${LABEL})"
log "  logs        : ${LOG_DIR}/{agent.out.log,agent.err.log}"
if [ -f "$PLIST_TEMPLATE" ]; then
  log "  plist base  : ${PLIST_TEMPLATE} (rendered with node=${NODE_BIN}, prefix=${PREFIX})"
else
  log "  warning: deploy plist template not found at ${PLIST_TEMPLATE}; generating from scratch"
fi

# Payload (idempotent per-package copy; symlinks under the prefix keep it relocatable).
run mkdir -p "${PREFIX}/packages" "${PREFIX}/bin" "$LOG_DIR" "$CONFIG_DIR" "$BIN_DIR" "$USER_AGENTS_DIR"
for pkg in agent cli protocol server; do
  if [ -d "${REPO_ROOT}/packages/${pkg}" ]; then
    run mkdir -p "${PREFIX}/packages/${pkg}"
    run cp -R "${REPO_ROOT}/packages/${pkg}/." "${PREFIX}/packages/${pkg}/"
  else
    log "warning: payload package packages/${pkg} not found under ${REPO_ROOT}; skipping"
  fi
done
if [ -d "${REPO_ROOT}/packages/desktop" ]; then
  run mkdir -p "${PREFIX}/packages/desktop"
  run cp -R "${REPO_ROOT}/packages/desktop/." "${PREFIX}/packages/desktop/"
fi

write_file "${PREFIX}/bin/yoyo-agent" "$(agent_wrapper)"
write_file "${PREFIX}/bin/yoyo-cli" "$(cli_wrapper)"
write_file "${PREFIX}/bin/yoyo-tray" "$(tray_wrapper)"
run chmod +x "${PREFIX}/bin/yoyo-agent" "${PREFIX}/bin/yoyo-cli" "${PREFIX}/bin/yoyo-tray"
run ln -sfn "${PREFIX}/bin/yoyo-agent" "${BIN_DIR}/yoyo-agent"
run ln -sfn "${PREFIX}/bin/yoyo-cli" "${BIN_DIR}/yoyo-cli"
run ln -sfn "${PREFIX}/bin/yoyo-tray" "${BIN_DIR}/yoyo-tray"

if [ -n "$SERVER_URL" ]; then
  write_file "${CONFIG_DIR}/agent.env" "YOYO_SERVER_URL=${SERVER_URL}"
fi

# LaunchAgent: replace stale registration, then bootstrap + kickstart.
write_file "$TARGET_PLIST" "$(render_plist)"
run launchctl bootout "${GUI_DOMAIN}/${LABEL}"
run plutil -lint "$TARGET_PLIST"
run launchctl bootstrap "$GUI_DOMAIN" "$TARGET_PLIST"
run launchctl kickstart -k "${GUI_DOMAIN}/${LABEL}"
run launchctl print "${GUI_DOMAIN}/${LABEL}"

print_tcc_guide
printf '\nDone. Logs: %s/agent.err.log\n' "$LOG_DIR"
if [ "$DRY_RUN" -eq 1 ]; then log "[dry-run] no changes were made."; fi
