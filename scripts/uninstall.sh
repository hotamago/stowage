#!/usr/bin/env bash
# Remove the user install of Stowage: the service, the binary, the unit, the D-Bus service file and
# the GNOME Shell extension.
#
# Usage: scripts/uninstall.sh [--purge]
#   --purge  delete the clipboard history in ~/.local/share/stowage as well
#
# Running it more than once is safe.
set -euo pipefail

PURGE=0
for a in "$@"; do
    case "$a" in
        --purge) PURGE=1 ;;
        -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
        *) echo "unknown argument: $a" >&2; exit 2 ;;
    esac
done

BIN_DIR=$HOME/.local/bin
DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
DBUS_DIR=$DATA_HOME/dbus-1/services
DATA_DIR=$DATA_HOME/stowage
EXT_DIR=$DATA_HOME/gnome-shell/extensions/stowage@hotamago.github.io

echo "== stop the service and disable the extension"
systemctl --user stop stowage.service >/dev/null 2>&1 || true
if command -v gnome-extensions >/dev/null 2>&1; then
    gnome-extensions disable stowage@hotamago.github.io >/dev/null 2>&1 || true
fi

echo "== remove the binary, the unit, the D-Bus service file and the extension"
rm -f "$BIN_DIR/stowage"
rm -f "$UNIT_DIR/stowage.service"
rm -f "$DBUS_DIR/io.github.hotamago.Stowage.service"
rm -rf "$EXT_DIR"
systemctl --user daemon-reload >/dev/null 2>&1 || true

if [ "$PURGE" = 1 ]; then
    echo "== --purge: remove the clipboard history in $DATA_DIR"
    rm -rf "$DATA_DIR"
fi

echo "== done"
if [ "$PURGE" = 1 ]; then
    echo "Stowage and its clipboard history are removed."
else
    echo "The clipboard history is kept in $DATA_DIR; add --purge to delete it."
fi
