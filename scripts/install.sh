#!/usr/bin/env bash
# Install Stowage for the current user: the binary, the systemd --user unit, the D-Bus service file
# and the GNOME Shell extension.
#
# Usage: scripts/install.sh [--no-build]
#   --no-build  use the binary and the extension that were built already (the release tarball
#               contains them; run this script from the unpacked directory)
#
# The history itself is kept in ~/.local/share/stowage.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)

BUILD=1
for a in "$@"; do
    case "$a" in
        --no-build) BUILD=0 ;;
        -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
        *) echo "unknown argument: $a" >&2; exit 2 ;;
    esac
done

if [ "$(id -u)" = 0 ]; then
    echo "error: run this as your own user, not as root" >&2
    exit 1
fi

BIN_DIR=$HOME/.local/bin
DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
DBUS_DIR=$DATA_HOME/dbus-1/services
EXT_DIR=$DATA_HOME/gnome-shell/extensions/stowage@hotamago.github.io

echo "== build"
if [ "$BUILD" = 1 ] && [ -f "$ROOT/Cargo.toml" ]; then
    cargo build --release -p stowage --locked
    if [ ! -d "$ROOT/extension/node_modules" ]; then
        (cd "$ROOT/extension" && npm ci)
    fi
    (cd "$ROOT/extension" && npm run build)
else
    echo "using the files that were built already"
fi

if [ -x "$ROOT/bin/stowage" ]; then
    BIN=$ROOT/bin/stowage
elif [ -x "$ROOT/target/release/stowage" ]; then
    BIN=$ROOT/target/release/stowage
else
    echo "error: no stowage binary found; run without --no-build to build it" >&2
    exit 1
fi

if [ -f "$ROOT/extension/dist/metadata.json" ]; then
    EXT_SRC=$ROOT/extension/dist
elif [ -f "$ROOT/extension/metadata.json" ]; then
    EXT_SRC=$ROOT/extension
else
    echo "error: no built extension found; run 'cd extension && npm ci && npm run build'" >&2
    exit 1
fi

echo "== install the binary into $BIN_DIR"
install -Dm755 "$BIN" "$BIN_DIR/stowage"

echo "== install the systemd --user unit and the D-Bus service file"
install -Dm644 "$ROOT/packaging/systemd/stowage.service" "$UNIT_DIR/stowage.service"
sed -i "s|^ExecStart=.*|ExecStart=$BIN_DIR/stowage run|" "$UNIT_DIR/stowage.service"
install -Dm644 "$ROOT/packaging/dbus/io.github.hotamago.Stowage.service" "$DBUS_DIR/io.github.hotamago.Stowage.service"
sed -i "s|^Exec=.*|Exec=$BIN_DIR/stowage run|" "$DBUS_DIR/io.github.hotamago.Stowage.service"

echo "== install the extension into $EXT_DIR"
# Copy next to the destination and rename, so a failed copy never leaves a half-installed extension.
tmp="$EXT_DIR.new.$$"
rm -rf "$tmp"
mkdir -p "$tmp"
trap 'rm -rf "$tmp"' EXIT
cp -a "$EXT_SRC/." "$tmp/"
rm -rf "$EXT_DIR"
mv "$tmp" "$EXT_DIR"

echo "== reload systemd and restart the service if it is running"
systemctl --user daemon-reload
systemctl --user try-restart stowage.service

cat <<EOF

Installed. Two steps are left:
  1. Log out and back in once (Wayland does not load new extensions while the session runs), then:
       gnome-extensions enable stowage@hotamago.github.io
  2. To bring over the history of the Clipboard Indicator extension:
       stowage import

The service starts on demand through D-Bus. The history is kept in $DATA_HOME/stowage.
To remove everything again: scripts/uninstall.sh [--purge].
EOF
