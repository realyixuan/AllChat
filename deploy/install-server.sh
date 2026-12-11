#!/usr/bin/env bash
# Installs the AllChat relay (the message-switching server) as a systemd service.
#
#   sudo ./deploy/install-server.sh --port 8899
#
# The relay owns chat state and routing. It binds 0.0.0.0 so client nodes and
# browsers on the LAN can reach it.
set -euo pipefail

SERVICE_NAME="allchat-server"
SERVICE_DESCRIPTION="AllChat relay (message switching)"
DEFAULT_PORT="8899"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# shellcheck source=install-common.sh
source "${SOURCE_DIR}/deploy/install-common.sh"

main() {
  parse_common_args "$@"

  DATA_DIR="${DATA_DIR:-/var/lib/allchat}"
  EXEC_START="${PREFIX}/.venv/bin/python -m allchat relay"
  EXTRA_ENV=("DATA_DIR=${DATA_DIR}")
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
  copy_project "$SOURCE_DIR"
  install_dependencies

  step "Preparing data directory ${DATA_DIR}"
  install -d -m 0750 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"

  EXEC_START="${PREFIX}/.venv/bin/python -m allchat relay"
  write_unit
  enable_service
  show_status

  say ""
  say "Point client nodes at this relay:"
  say "  sudo ./deploy/install-client.sh --relay http://<this-host>:${PORT}"
}

main "$@"
