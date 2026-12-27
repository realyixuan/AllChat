#!/usr/bin/env bash
# Installs the AllChat client node as a systemd service.
#
#   sudo ./deploy/install-client.sh --relay http://chat.example.lan:8899 --port 8900
#
# The client node connects to the relay and serves the web UI on this host, so
# people chat in a browser against their own machine rather than the relay.
set -euo pipefail

SERVICE_NAME="allchat-client"
SERVICE_DESCRIPTION="AllChat client node (web UI + relay uplink)"
DEFAULT_PORT="8900"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# shellcheck source=install-common.sh
source "${SOURCE_DIR}/deploy/install-common.sh"

main() {
  parse_common_args "$@"

  RELAY_URL="${RELAY_URL:-${ALLCHAT_RELAY:-http://127.0.0.1:8899}}"
  CLIENT_DATA_DIR="${CLIENT_DATA_DIR:-/var/lib/allchat/client}"
  EXEC_START="${PREFIX}/.venv/bin/python -m client"
  EXTRA_ENV=("ALLCHAT_RELAY=${RELAY_URL}" "CLIENT_DATA_DIR=${CLIENT_DATA_DIR}")
  if [[ -n "$CLIENT_TOKEN" ]]; then
    EXTRA_ENV+=("ALLCHAT_CLIENT_TOKEN=${CLIENT_TOKEN}")
  fi

  require_root
  require_python
  require_systemd

  if [[ $DRY_RUN -eq 1 ]]; then
    render_unit
    return 0
  fi

  if [[ $UNINSTALL -eq 1 ]]; then
    do_uninstall
    return 0
  fi

  ensure_service_user
  step "Preparing client data directory ${CLIENT_DATA_DIR}"
  install -d -m 0750 -o "$SERVICE_USER" -g "$SERVICE_USER" "$CLIENT_DATA_DIR"
  copy_project "$SOURCE_DIR"
  install_dependencies

  EXEC_START="${PREFIX}/.venv/bin/python -m client"
  write_unit
  enable_service
  show_status

  say ""
  say "Open the web UI on this host:"
  say "  http://<this-host>:${PORT}"
}

main "$@"
