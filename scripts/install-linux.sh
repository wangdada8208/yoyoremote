#!/usr/bin/env bash
# =============================================================================
# YoYoRemote v9 - Linux one-click installer (systemd + uinput udev rule)
#
# Installs the YoYoRemote agent (+ optional relay server) as a systemd
# service, the tray/CLI launchers as symlinks on PATH, an XDG autostart
# entry, and (for --system) the /dev/uinput udev rule the input backend needs.
#
#   scripts/install-linux.sh [--user|--system] [--server]
#                            [--server-url URL] [--uninstall] [--purge]
#                            [--dry-run]
#
#   --user       per-user install into ~/.local (default, no root needed)
#   --system     system-wide install into /usr/local + /etc (needs root)
#   --server     also install the YoYoRemote relay server unit
#   --uninstall  disable units and remove units/symlinks/udev rule
#   --purge      with --uninstall: also remove config + payload (default: keep)
#   --dry-run    print every command/file that would be written; change nothing
#
# Clean-room note: service management is done with the OS-native `systemctl`
# CLI only. No third-party native helper plugins are bundled or loaded.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)"

SCOPE="user"
UNINSTALL=0
DRY_RUN=0
SERVER=0
PURGE=0
SERVER_URL=""

usage() {
  cat <<'EOF'
Usage: install-linux.sh [--user|--system] [--server] [--server-url URL]
                        [--uninstall] [--purge] [--dry-run] [--help]

  --user        Install for the current user (~/.local, systemd --user). Default.
  --system      Install system-wide (/usr/local/lib/yoyoremote, /etc/systemd/system). Needs root.
  --server      Also install the yoyoremote-server systemd unit (relay server).
  --server-url  Relay server URL written to agent.env (e.g. ws://host:8787).
  --uninstall   Disable and remove the YoYoRemote systemd units, symlinks and udev rule.
  --purge       With --uninstall, also delete config and payload directories.
  --dry-run     Print the full plan (commands + file contents); make no changes.
  -h, --help    Show this help.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --user) SCOPE="user" ;;
    --system) SCOPE="system" ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --server) SERVER=1 ;;
    --server-url)
      shift
      if [ $# -eq 0 ]; then echo "error: --server-url needs a value" >&2; exit 2; fi
      SERVER_URL="$1" ;;
    --server-url=*) SERVER_URL="${1#--server-url=}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

log() { printf '%s\n' "$*"; }

# run CMD... : in dry-run mode print instead of executing.
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    printf '+ %s\n' "$*"
    "$@"
  fi
}

# write_file PATH CONTENT : create parent dir and write CONTENT (+ newline),
# or print both in dry-run mode.
write_file() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] write %s\n' "$1"
    printf '%s\n' "$2"
  else
    mkdir -p "$(dirname -- "$1")"
    printf '%s\n' "$2" > "$1"
    log "wrote $1"
  fi
}

require_root() {
  if [ "$DRY_RUN" -eq 1 ]; then return 0; fi
  if [ "$(id -u)" -ne 0 ]; then
    echo "error: --system needs root. Re-run with sudo, or use --user." >&2
    exit 1
  fi
}

# --- Paths -------------------------------------------------------------------
HOME_DIR="${HOME:-}"
if [ "$SCOPE" = "system" ]; then
  INSTALL_DIR="/usr/local/lib/yoyoremote"
  BIN_DIR="/usr/local/bin"
  CONFIG_DIR="/etc/yoyoremote"
  SYSTEMD_DIR="/etc/systemd/system"
  SCOPE_FLAG=""
  UNIT_TARGET="multi-user.target"
else
  INSTALL_DIR="${HOME_DIR}/.local/lib/yoyoremote"
  BIN_DIR="${HOME_DIR}/.local/bin"
  CONFIG_DIR="${HOME_DIR}/.config/yoyoremote"
  SYSTEMD_DIR="${HOME_DIR}/.config/systemd/user"
  SCOPE_FLAG="--user"
  UNIT_TARGET="default.target"
fi

AGENT_UNIT="yoyoremote-agent.service"
TRAY_UNIT="yoyoremote-tray.service"
SERVER_UNIT="yoyoremote-server.service"
UDEV_RULE_PATH="/etc/udev/rules.d/99-yoyoremote-uinput.rules"
NODE_BIN="$(command -v node || echo /usr/bin/node)"

UDEV_CONTENT='KERNEL=="uinput", SUBSYSTEM=="misc", GROUP="input", MODE="0660", TAG+="systemd"'

# --- Unit / wrapper content generators ---------------------------------------
agent_unit() {
  local server_args=""
  if [ -n "$SERVER_URL" ]; then server_args=" --server ${SERVER_URL}"; fi
  cat <<EOF
[Unit]
Description=YoYoRemote agent (v9 remote desktop endpoint)
Documentation=https://github.com/yoyoremote/yoyoremote
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
ExecStart=${NODE_BIN} ${INSTALL_DIR}/packages/agent/src/index.ts${server_args}
EnvironmentFile=-${CONFIG_DIR}/agent.env
Restart=on-failure
RestartSec=5
StartLimitBurst=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=${UNIT_TARGET}
EOF
}

tray_unit() {
  cat <<EOF
[Unit]
Description=YoYoRemote tray (v9)
After=network-online.target

[Service]
Type=simple
ExecStart=${INSTALL_DIR}/bin/yoyo-tray --auto-run
Restart=on-failure
RestartSec=5

[Install]
WantedBy=${UNIT_TARGET}
EOF
}

server_unit() {
  cat <<EOF
[Unit]
Description=YoYoRemote relay server (v9)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
ExecStart=${NODE_BIN} ${INSTALL_DIR}/packages/server/src/index.ts
EnvironmentFile=-${CONFIG_DIR}/server.env
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
}

# Wrappers locate the payload relative to themselves, so they stay valid
# whichever prefix (user ~/.local or system /usr/local) was chosen.
agent_wrapper() {
  cat <<'EOF'
#!/usr/bin/env bash
BIN_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ROOT="$(CDPATH= cd -- "${BIN_DIR}/.." && pwd)"
exec /usr/bin/env node "${ROOT}/packages/agent/src/index.ts" "$@"
EOF
}

cli_wrapper() {
  cat <<'EOF'
#!/usr/bin/env bash
BIN_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ROOT="$(CDPATH= cd -- "${BIN_DIR}/.." && pwd)"
exec /usr/bin/env node "${ROOT}/packages/cli/src/index.ts" "$@"
EOF
}

tray_wrapper() {
  cat <<'EOF'
#!/usr/bin/env bash
BIN_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ROOT="$(CDPATH= cd -- "${BIN_DIR}/.." && pwd)"
if [ -f "${ROOT}/packages/desktop/src/tray.ts" ]; then
  exec /usr/bin/env node "${ROOT}/packages/desktop/src/tray.ts" "$@"
fi
echo "YoYoRemote tray helper not present in this payload; starting agent headless." >&2
exec /usr/bin/env node "${ROOT}/packages/agent/src/index.ts" "$@"
EOF
}

desktop_entry() {
  cat <<EOF
[Desktop Entry]
Type=Application
Name=YoYoRemote
Comment=YoYoRemote remote desktop (v9)
Exec=${BIN_DIR}/yoyo-tray --auto-run
Icon=yoyoremote
Terminal=false
Categories=Network;RemoteAccess;
StartupNotify=true
X-StatusNotifier=true
EOF
}

# --- Uninstall ---------------------------------------------------------------
if [ "$UNINSTALL" -eq 1 ]; then
  if [ "$SCOPE" = "system" ]; then require_root; fi
  log "YoYoRemote v9 Linux uninstall plan (scope=${SCOPE}, purge=${PURGE})"
  # shellcheck disable=SC2086 # SCOPE_FLAG is intentionally empty or "--user"
  run systemctl $SCOPE_FLAG disable --now "$AGENT_UNIT" "$TRAY_UNIT" "$SERVER_UNIT" || true
  run rm -f "${SYSTEMD_DIR}/${AGENT_UNIT}" "${SYSTEMD_DIR}/${TRAY_UNIT}" "${SYSTEMD_DIR}/${SERVER_UNIT}"
  run rm -f "${HOME_DIR}/.config/autostart/yoyoremote-tray.desktop"
  run rm -f "${BIN_DIR}/yoyo-agent" "${BIN_DIR}/yoyo-cli" "${BIN_DIR}/yoyo-tray"
  if [ "$SCOPE" = "system" ]; then
    run rm -f "$UDEV_RULE_PATH"
    run udevadm control --reload-rules
  fi
  # shellcheck disable=SC2086
  run systemctl $SCOPE_FLAG daemon-reload
  if [ "$PURGE" -eq 1 ]; then
    run rm -rf "$CONFIG_DIR"
    run rm -rf "$INSTALL_DIR"
    log "purged config and payload"
  else
    log "kept user data in ${CONFIG_DIR} (re-run with --purge to remove it)"
  fi
  log "YoYoRemote uninstall plan complete."
  exit 0
fi

# --- Install -----------------------------------------------------------------
if [ "$SCOPE" = "system" ]; then require_root; fi

log "YoYoRemote v9 Linux installer (scope=${SCOPE}, server=${SERVER}, dry-run=${DRY_RUN})"
log "  install dir : ${INSTALL_DIR}"
log "  bin dir     : ${BIN_DIR} (yoyo-cli / yoyo-tray / yoyo-agent symlinks)"
log "  systemd dir : ${SYSTEMD_DIR} (${AGENT_UNIT}, ${TRAY_UNIT}$( [ "$SERVER" -eq 1 ] && printf ', %s' "$SERVER_UNIT"))"
log "  config dir  : ${CONFIG_DIR}"

# Payload (idempotent per-package copy; re-running upgrades in place).
run mkdir -p "${INSTALL_DIR}/packages" "${INSTALL_DIR}/bin" "$BIN_DIR" "$CONFIG_DIR" "$SYSTEMD_DIR"
for pkg in agent cli protocol server; do
  if [ -d "${REPO_ROOT}/packages/${pkg}" ]; then
    run mkdir -p "${INSTALL_DIR}/packages/${pkg}"
    run cp -R "${REPO_ROOT}/packages/${pkg}/." "${INSTALL_DIR}/packages/${pkg}/"
  else
    log "warning: payload package packages/${pkg} not found under ${REPO_ROOT}; skipping"
  fi
done
if [ -d "${REPO_ROOT}/packages/desktop" ]; then
  run mkdir -p "${INSTALL_DIR}/packages/desktop"
  run cp -R "${REPO_ROOT}/packages/desktop/." "${INSTALL_DIR}/packages/desktop/"
fi

# Launchers + PATH symlinks.
write_file "${INSTALL_DIR}/bin/yoyo-agent" "$(agent_wrapper)"
write_file "${INSTALL_DIR}/bin/yoyo-cli" "$(cli_wrapper)"
write_file "${INSTALL_DIR}/bin/yoyo-tray" "$(tray_wrapper)"
run chmod +x "${INSTALL_DIR}/bin/yoyo-agent" "${INSTALL_DIR}/bin/yoyo-cli" "${INSTALL_DIR}/bin/yoyo-tray"
run ln -sfn "${INSTALL_DIR}/bin/yoyo-agent" "${BIN_DIR}/yoyo-agent"
run ln -sfn "${INSTALL_DIR}/bin/yoyo-cli" "${BIN_DIR}/yoyo-cli"
run ln -sfn "${INSTALL_DIR}/bin/yoyo-tray" "${BIN_DIR}/yoyo-tray"

# Optional relay-server endpoint for the agent.
if [ -n "$SERVER_URL" ]; then
  write_file "${CONFIG_DIR}/agent.env" "YOYO_SERVER_URL=${SERVER_URL}"
fi

# systemd units (agent, tray, optional server) + enable.
write_file "${SYSTEMD_DIR}/${AGENT_UNIT}" "$(agent_unit)"
write_file "${SYSTEMD_DIR}/${TRAY_UNIT}" "$(tray_unit)"
if [ "$SERVER" -eq 1 ]; then
  write_file "${SYSTEMD_DIR}/${SERVER_UNIT}" "$(server_unit)"
fi
# shellcheck disable=SC2086 # SCOPE_FLAG is intentionally empty or "--user"
run systemctl $SCOPE_FLAG daemon-reload
if [ "$SERVER" -eq 1 ]; then
  # shellcheck disable=SC2086
  run systemctl $SCOPE_FLAG enable --now "$AGENT_UNIT" "$TRAY_UNIT" "$SERVER_UNIT"
else
  # shellcheck disable=SC2086
  run systemctl $SCOPE_FLAG enable --now "$AGENT_UNIT" "$TRAY_UNIT"
fi

# XDG autostart fallback (non-systemd desktops) + desktop entry.
write_file "${HOME_DIR}/.config/autostart/yoyoremote-tray.desktop" "$(desktop_entry)"
if [ "$SCOPE" = "system" ]; then
  write_file "/usr/share/applications/com.yoyoremote.tray.desktop" "$(desktop_entry)"
fi

# uinput permissions for the input backend.
if [ "$SCOPE" = "system" ]; then
  write_file "$UDEV_RULE_PATH" "$UDEV_CONTENT"
  run udevadm control --reload-rules
  run udevadm trigger
  log "note: add your login user to the input group if /dev/uinput stays denied:"
  log "  sudo usermod -aG input \$USER   (then log out and back in)"
else
  log "note: /dev/uinput udev rule (${UDEV_RULE_PATH}) requires a system install:"
  log "  ${UDEV_CONTENT}"
  log "  re-run with --system (sudo) to install it, and ensure your user is in the input group:"
  log "  sudo usermod -aG input \$USER"
fi

log "Done. Verify with: systemctl ${SCOPE_FLAG} status ${AGENT_UNIT}"
log "Logs: journalctl ${SCOPE_FLAG} -u ${AGENT_UNIT} -f"
if [ "$DRY_RUN" -eq 1 ]; then log "[dry-run] no changes were made."; fi
