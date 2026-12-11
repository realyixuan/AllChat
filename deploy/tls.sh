#!/usr/bin/env bash
# Creates a local CA + server certificate for the client node and (optionally)
# trusts the CA, so https://<lan-ip>:9443 stops showing "your connection is not
# private". Browsers require HTTPS for desktop notifications, so this replaces a
# self-signed certificate with one issued by a CA the machine trusts.
#
#   sudo ./deploy/tls.sh                       # use this host's LAN IP
#   sudo ./deploy/tls.sh --ip 192.168.31.144 --port 9443
#   ./deploy/tls.sh --no-trust --out /tmp/tls  # just generate files
#
# Files: <out>/ca.pem, ca-key.pem, server-cert.pem, server-key.pem
# Re-running keeps an existing CA (so clients stay trusted) and only re-issues
# the server certificate.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/data/tls"
IP=""
PORT="9443"
TRUST=1
FORCE=0
DAYS_CA=3650
DAYS_CERT=825

usage() {
  cat <<'EOF'
Usage: deploy/tls.sh [--ip ADDR] [--port N] [--out DIR] [--no-trust] [--force]

  --ip ADDR   LAN address to put in the certificate (default: detect)
  --port N    HTTPS port, recorded for the printed instruction (default 9443)
  --out DIR   Where to write the PEM files (default ./data/tls)
  --no-trust  Do not install the CA into the system / browser stores
  --force     Recreate the CA even if one exists
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ip) IP="${2:?--ip needs a value}"; shift 2 ;;
    --ip=*) IP="${1#*=}"; shift ;;
    --port) PORT="${2:?--port needs a value}"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --out) OUT="${2:?--out needs a value}"; shift 2 ;;
    --out=*) OUT="${1#*=}"; shift ;;
    --no-trust) TRUST=0; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }

if [[ -z "$IP" ]]; then
  IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
fi
[[ -n "$IP" ]] || { echo "could not detect a LAN IP; pass --ip" >&2; exit 1; }

mkdir -p "$OUT"
chmod 700 "$OUT"

if [[ $FORCE -eq 1 || ! -f "$OUT/ca.pem" || ! -f "$OUT/ca-key.pem" ]]; then
  echo "==> Creating local CA"
  openssl req -x509 -newkey rsa:4096 -sha256 -days "$DAYS_CA" -nodes \
    -keyout "$OUT/ca-key.pem" -out "$OUT/ca.pem" \
    -subj "/CN=AllChat Local CA/O=AllChat" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" >/dev/null 2>&1
else
  echo "==> Reusing existing CA ($OUT/ca.pem)"
fi

EXT="$(mktemp)"
trap 'rm -f "$EXT" "$OUT/server.csr"' EXIT
cat > "$EXT" <<EOF
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:${IP},IP:127.0.0.1,DNS:localhost,DNS:$(hostname -s 2>/dev/null || echo localhost)
EOF

echo "==> Issuing server certificate for ${IP}"
openssl req -newkey rsa:2048 -nodes -keyout "$OUT/server-key.pem" -out "$OUT/server.csr" \
  -subj "/CN=${IP}/O=AllChat" >/dev/null 2>&1
openssl x509 -req -in "$OUT/server.csr" -CA "$OUT/ca.pem" -CAkey "$OUT/ca-key.pem" \
  -CAcreateserial -out "$OUT/server-cert.pem" -days "$DAYS_CERT" -sha256 \
  -extfile "$EXT" >/dev/null 2>&1
chmod 600 "$OUT"/*.pem

if [[ $TRUST -eq 1 ]]; then
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "warning: not root; skipping the system trust store (run the install step with sudo)" >&2
  else
    echo "==> Trusting the CA system-wide"
    install -m 0644 "$OUT/ca.pem" /usr/local/share/ca-certificates/allchat-local-ca.crt
    update-ca-certificates >/dev/null 2>&1 || true
  fi

  if command -v certutil >/dev/null 2>&1; then
    echo "==> Trusting the CA for Chromium/Chrome"
    for db in "$HOME/.pki/nssdb" "$HOME/snap/chromium/current/.pki/nssdb"; do
      if [[ -d "$db" ]]; then
        certutil -d "sql:$db" -A -t "C,," -n "AllChat Local CA" -i "$OUT/ca.pem" 2>/dev/null || true
        echo "    $db"
      fi
    done
  else
    echo "note: install libnss3-tools to trust the CA inside Chromium automatically" >&2
  fi
fi

cat <<EOF

Done. Point the client node at the new certificate:

  python -m client --relay http://127.0.0.1:8899 --port 8900 \\
    --tls-cert "$OUT/server-cert.pem" --tls-key "$OUT/server-key.pem" --tls-port ${PORT}

Restart the browser completely, then open https://${IP}:${PORT} — no warning.

Undo trusting the CA:
  sudo rm /usr/local/share/ca-certificates/allchat-local-ca.crt && sudo update-ca-certificates
  certutil -d sql:\$HOME/.pki/nssdb -D -n "AllChat Local CA"
EOF
