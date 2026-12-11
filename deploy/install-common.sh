#!/usr/bin/env bash
# Shared helpers for the AllChat installers. Sourced, never executed directly.

set -euo pipefail

# ---------------------------------------------------------------------------
# Defaults (each installer overrides what it needs before calling main)
# ---------------------------------------------------------------------------

SERVICE_NAME="${SERVICE_NAME:-}"
SERVICE_DESCRIPTION="${SERVICE_DESCRIPTION:-}"
EXEC_START="${EXEC_START:-}"
DEFAULT_PORT="${DEFAULT_PORT:-}"
if ! declare -p EXTRA_ENV >/dev/null 2>&1; then EXTRA_ENV=(); fi

PREFIX="${PREFIX:-/opt/allchat}"
SERVICE_USER="${SERVICE_USER:-allchat}"
PORT="${PORT:-}"
RELAY_URL="${RELAY_URL:-}"
CLIENT_TOKEN="${CLIENT_TOKEN:-}"
DRY_RUN=0
UNINSTALL=0
PURGE=0

if [[ -t 1 ]]; then
  C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'; C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'; C_RESET=$'\033[0m'
else
  C_BOLD=""; C_DIM=""; C_GREEN=""; C_YELLOW=""; C_RED=""; C_RESET=""
fi

say() { printf '%s\n' "$*"; }
step() { printf '\n%s==>%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%s warning:%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die() { printf '%s error:%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

usage_common() {
  cat <<'EOF'
  --prefix DIR     Install root (default /opt/allchat)
  --user NAME      Service account (default allchat)
  --port N         Listen port
  --relay URL      Relay base URL (client only)
  --token SECRET   Shared client token (relay: require it, client: present it)
  --dry-run        Print the systemd unit and exit without touching the system
  --uninstall      Stop and remove the service and its unit file
  --purge          With --uninstall, also delete the install root and data
  -h, --help       Show this help
EOF
}

parse_common_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --prefix) PREFIX="${2:?--prefix needs a value}"; shift 2 ;;
      --prefix=*) PREFIX="${1#*=}"; shift ;;
      --user) SERVICE_USER="${2:?--user needs a value}"; shift 2 ;;
      --user=*) SERVICE_USER="${1#*=}"; shift ;;
      --port) PORT="${2:?--port needs a value}"; shift 2 ;;
      --port=*) PORT="${1#*=}"; shift ;;
      --relay) RELAY_URL="${2:?--relay needs a value}"; shift 2 ;;
      --relay=*) RELAY_URL="${1#*=}"; shift ;;
      --token) CLIENT_TOKEN="${2:?--token needs a value}"; shift 2 ;;
      --token=*) CLIENT_TOKEN="${1#*=}"; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      --uninstall) UNINSTALL=1; shift ;;
      --purge) PURGE=1; shift ;;
      -h|--help) usage_common; exit 0 ;;
      *) die "unknown argument: $1" ;;
    esac
  done

  PORT="${PORT:-$DEFAULT_PORT}"
  [[ "$PORT" =~ ^[0-9]+$ ]] || die "port must be a number, got '$PORT'"
}

# ---------------------------------------------------------------------------
# Preconditions
# ---------------------------------------------------------------------------

require_root() {
  if [[ $DRY_RUN -eq 1 ]]; then return 0; fi
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    die "run as root (sudo $0 ...)"
  fi
}

require_python() {
  command -v python3 >/dev/null 2>&1 || die "python3 is not installed (need Python >= 3.10)"
  PYTHON_BIN="$(command -v python3)"
  if ! "$PYTHON_BIN" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'; then
    die "Python >= 3.10 required, found $("$PYTHON_BIN" --version 2>&1)"
  fi
  "$PYTHON_BIN" -c 'import venv' 2>/dev/null || die "python3-venv is missing; install it and re-run"
}

require_systemd() {
  if [[ $DRY_RUN -eq 1 ]]; then return 0; fi
  command -v systemctl >/dev/null 2>&1 || die "systemctl not found; this installer targets systemd Linux"
}

# ---------------------------------------------------------------------------
# Unit rendering
# ---------------------------------------------------------------------------

render_unit() {
  local env_lines=""
  local line
  for line in "${EXTRA_ENV[@]}"; do
    env_lines+="Environment=${line}"$'\n'
  done

  cat <<EOF
[Unit]
Description=${SERVICE_DESCRIPTION}
Documentation=file://${PREFIX}/DEPLOY.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${PREFIX}
${env_lines}Environment=PORT=${PORT}
Environment=HOST=0.0.0.0
Environment=PYTHONUNBUFFERED=1
ExecStart=${EXEC_START}
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF
}

unit_path() {
  printf '/etc/systemd/system/%s.service' "$SERVICE_NAME"
}

# ---------------------------------------------------------------------------
# Install / uninstall
# ---------------------------------------------------------------------------

copy_project() {
  local source_dir="$1"
  step "Installing ${SERVICE_NAME} into ${PREFIX}"
  install -d -m 0755 "$PREFIX"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete \
      --exclude '.git' --exclude '.artifacts' --exclude 'node_modules' \
      --exclude 'data' --exclude '*.log' --exclude '.DS_Store' \
      "${source_dir}/" "${PREFIX}/"
  else
    tar -C "$source_dir" \
      --exclude='.git' --exclude='.artifacts' --exclude='node_modules' \
      --exclude='data' --exclude='*.log' \
      -cf - . | tar -C "$PREFIX" -xf -
  fi
}

install_dependencies() {
  step "Creating virtualenv and installing dependencies"
  ( cd "$PREFIX" \
    && "$PYTHON_BIN" -m venv .venv \
    && .venv/bin/python -m pip install --quiet --upgrade pip \
    && .venv/bin/python -m pip install --quiet -r requirements.txt )
}

ensure_service_user() {
  if id -u "$SERVICE_USER" >/dev/null 2>&1; then
    return 0
  fi
  step "Creating service account ${SERVICE_USER}"
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  else
    die "useradd not found; create the '${SERVICE_USER}' user and re-run"
  fi
}

write_unit() {
  local unit
  unit="$(unit_path)"
  step "Writing ${unit}"
  render_unit > "$unit"
  chmod 0644 "$unit"
  systemctl daemon-reload
}

enable_service() {
  step "Enabling ${SERVICE_NAME}"
  systemctl enable --now "${SERVICE_NAME}.service"
}

show_status() {
  local unit
  unit="$(unit_path)"
  printf '\n%s%s installed.%s\n' "$C_GREEN" "$SERVICE_NAME" "$C_RESET"
  systemctl --no-pager --lines=0 status "${SERVICE_NAME}.service" || true
  printf '\n  unit:    %s\n' "$unit"
  printf '  logs:    journalctl -u %s -f\n' "$SERVICE_NAME"
  printf '  restart: systemctl restart %s\n' "$SERVICE_NAME"
}

do_uninstall() {
  step "Stopping ${SERVICE_NAME}"
  systemctl disable --now "${SERVICE_NAME}.service" 2>/dev/null || true
  local unit
  unit="$(unit_path)"
  if [[ -f "$unit" ]]; then
    step "Removing ${unit}"
    rm -f "$unit"
    systemctl daemon-reload
  fi
  if [[ $PURGE -eq 1 ]]; then
    step "Purging ${PREFIX}"
    rm -rf "$PREFIX"
    warn "service account '${SERVICE_USER}' and any data directory were left in place"
  fi
  say "${SERVICE_NAME} removed."
}
