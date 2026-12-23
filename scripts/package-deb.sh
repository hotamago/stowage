#!/usr/bin/env bash
# Build the Debian package: dist/stowage_<version>_<arch>.deb.
#
# Usage: scripts/package-deb.sh [VERSION]
#   VERSION defaults to the version in Cargo.toml; a different VERSION is refused so that the
#   package always matches the sources.
set -euo pipefail
umask 022

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

VERSION=$(scripts/version.sh "$@")

ARCH=$(dpkg --print-architecture 2>/dev/null || true)
ARCH=${ARCH:-amd64}

if [ ! -x target/release/stowage ]; then
    echo "== build release"
    cargo build --release -p stowage --locked
fi
if [ ! -f extension/dist/metadata.json ]; then
    echo "error: extension/dist is missing; run 'cd extension && npm ci && npm run build' first" >&2
    exit 1
fi

DIST=$ROOT/dist
mkdir -p "$DIST"
WORK=$(mktemp -d -t stowage-deb.XXXXXX)
trap 'rm -rf "$WORK"' EXIT

PKG=$WORK/pkg
EXT_DIR=$PKG/usr/share/gnome-shell/extensions/stowage@hotamago.github.io

echo "== build the package tree"
install -Dm755 target/release/stowage "$PKG/usr/bin/stowage"
install -Dm644 packaging/systemd/stowage.service "$PKG/usr/lib/systemd/user/stowage.service"
install -Dm644 packaging/dbus/io.github.hotamago.Stowage.service \
    "$PKG/usr/share/dbus-1/services/io.github.hotamago.Stowage.service"
mkdir -p "$EXT_DIR"
cp -a extension/dist/. "$EXT_DIR/"
install -Dm644 LICENSE "$PKG/usr/share/doc/stowage/copyright"

DATE=$(LC_ALL=C date -R)
cat > "$PKG/usr/share/doc/stowage/changelog" <<EOF
stowage ($VERSION) unstable; urgency=medium

  * Release $VERSION.

 -- hotamago <hotamago@users.noreply.github.com>  $DATE
EOF
gzip -9n "$PKG/usr/share/doc/stowage/changelog"

chmod -R u=rwX,go=rX "$PKG/usr"

mkdir -p "$PKG/DEBIAN"
cat > "$PKG/DEBIAN/control" <<EOF
Package: stowage
Version: $VERSION
Section: utils
Priority: optional
Architecture: $ARCH
Maintainer: hotamago <hotamago@users.noreply.github.com>
Homepage: https://github.com/hotamago/stowage
Depends: libc6 (>= 2.39), gnome-shell (>= 50~)
Description: Clipboard history for GNOME Shell
 Fast clipboard history for GNOME Shell 50: text, rich text, links,
 colors, images and files, with search, pins and a private mode.
EOF

# The only maintainer script: tell the user how to enable the extension.
cat > "$PKG/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if [ "$1" = "configure" ]; then
    echo "Stowage is installed. The extension needs one logout and login, then:"
    echo "  gnome-extensions enable stowage@hotamago.github.io"
fi
exit 0
EOF
chmod 755 "$PKG/DEBIAN/postinst"

OUT="$DIST/stowage_${VERSION}_${ARCH}.deb"
rm -f "$OUT"
dpkg-deb --build --root-owner-group "$PKG" "$OUT"
echo "== done: $OUT"
ls -lh "$OUT"
