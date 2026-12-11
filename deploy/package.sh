#!/usr/bin/env bash
# Builds a source tarball and a Debian package for AllChat.
#
#   ./deploy/package.sh                      # version from package.json
#   ./deploy/package.sh --version 1.2.3      # explicit version
#   ./deploy/package.sh --outdir dist
#
# The .deb installs the source under /opt/allchat, systemd units, /usr/bin
# wrappers and /etc/default files. It depends on the distro's python3-fastapi,
# python3-uvicorn, python3-httpx and python3-websockets, so no venv or network
# access is needed at install time.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION=""
OUTDIR="$ROOT/dist"
ARCH=""

usage() {
  cat <<'EOF'
Usage: deploy/package.sh [--version X] [--outdir DIR] [--arch ARCH]

  --version  Package version (default: package.json version)
  --outdir   Output directory (default: ./dist)
  --arch     Debian architecture (default: dpkg --print-architecture)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="${2:?--version needs a value}"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --outdir) OUTDIR="${2:?--outdir needs a value}"; shift 2 ;;
    --outdir=*) OUTDIR="${1#*=}"; shift ;;
    --arch) ARCH="${2:?--arch needs a value}"; shift 2 ;;
    --arch=*) ARCH="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$VERSION" ]]; then
  VERSION="$(python3 -c 'import json,pathlib;print(json.loads(pathlib.Path("package.json").read_text())["version"])')"
fi
[[ "$VERSION" =~ ^[0-9][0-9A-Za-z.+~-]*$ ]] || { echo "invalid version: $VERSION" >&2; exit 1; }

if [[ -z "$ARCH" ]]; then
  ARCH="$(dpkg --print-architecture)"
fi

command -v dpkg-deb >/dev/null || { echo "dpkg-deb is required to build the .deb" >&2; exit 1; }

mkdir -p "$OUTDIR"
ABS_OUT="$(cd "$OUTDIR" && pwd)"
TARBALL="$ABS_OUT/allchat-$VERSION.tar.gz"
DEB="$ABS_OUT/allchat_${VERSION}_${ARCH}.deb"

# ---------------------------------------------------------------------------
# 1. Source tarball
# ---------------------------------------------------------------------------
step() { printf '\n==> %s\n' "$*"; }

step "Building source tarball $TARBALL"
if git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1 && git -C "$ROOT" diff --quiet --ignore-submodules HEAD 2>/dev/null; then
  git -C "$ROOT" archive --format=tar.gz --prefix="allchat-$VERSION/" -o "$TARBALL" HEAD
else
  tar -C "$ROOT" \
    --exclude='.git' --exclude='.venv' --exclude='node_modules' --exclude='data' \
    --exclude='.artifacts' --exclude='dist' --exclude='__pycache__' \
    --exclude='*.pyc' --exclude='*.log' \
    --transform "s,^\.,allchat-$VERSION," \
    -czf "$TARBALL" .
fi

# ---------------------------------------------------------------------------
# 2. Debian package
# ---------------------------------------------------------------------------
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/opt/allchat"
mkdir -p "$APP" "$STAGE/DEBIAN" "$STAGE/lib/systemd/system" "$STAGE/etc/default" \
         "$STAGE/usr/bin" "$STAGE/usr/share/doc/allchat" "$STAGE/var/lib/allchat"

step "Staging files"
for item in server client shared web tools requirements.txt DEPLOY.md README.md PROJECT.md LICENSE; do
  cp -a "$ROOT/$item" "$APP/"
done
find "$APP" -name '__pycache__' -type d -prune -exec rm -rf {} +
find "$APP" -name '*.pyc' -delete

# The artifact must report the version it was built as, even if the source tree
# has not been bumped yet (CI builds straight from a tag).
sed -i "s/^__version__ = .*/__version__ = \"$VERSION\"/" "$APP/shared/__init__.py"

install -m 0644 "$ROOT/deploy/deb/allchat-server.service" "$STAGE/lib/systemd/system/"
install -m 0644 "$ROOT/deploy/deb/allchat-client.service" "$STAGE/lib/systemd/system/"
install -m 0644 "$ROOT/deploy/deb/allchat-server.default" "$STAGE/etc/default/allchat-server"
install -m 0644 "$ROOT/deploy/deb/allchat-client.default" "$STAGE/etc/default/allchat-client"

cat > "$STAGE/usr/bin/allchat-server" <<'EOF'
#!/bin/sh
export PYTHONPATH=/opt/allchat
exec /usr/bin/python3 -m server "$@"
EOF
cat > "$STAGE/usr/bin/allchat-client" <<'EOF'
#!/bin/sh
export PYTHONPATH=/opt/allchat
exec /usr/bin/python3 -m client "$@"
EOF
chmod 0755 "$STAGE/usr/bin/allchat-server" "$STAGE/usr/bin/allchat-client"

cat > "$STAGE/usr/share/doc/allchat/copyright" <<EOF
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: AllChat
Source: https://github.com/realyixuan/AllChat

Files: *
Copyright: AllChat contributors
License: see LICENSE in /opt/allchat/LICENSE
EOF

install -m 0755 "$ROOT/deploy/deb/postinst" "$STAGE/DEBIAN/postinst"
install -m 0755 "$ROOT/deploy/deb/prerm" "$STAGE/DEBIAN/prerm"
install -m 0755 "$ROOT/deploy/deb/postrm" "$STAGE/DEBIAN/postrm"

INSTALLED_SIZE="$(du -sk "$STAGE" | cut -f1)"
sed -e "s/@VERSION@/$VERSION/g" -e "s/@ARCH@/$ARCH/g" -e "s/@SIZE@/$INSTALLED_SIZE/g" \
  "$ROOT/deploy/deb/control.in" > "$STAGE/DEBIAN/control"
chmod 0644 "$STAGE/DEBIAN/control"

step "Building $DEB"
dpkg-deb --root-owner-group -Zxz --build "$STAGE" "$DEB" >/dev/null

step "Done"
ls -lh "$TARBALL" "$DEB" | awk '{print "  " $9 "  " $5}'
