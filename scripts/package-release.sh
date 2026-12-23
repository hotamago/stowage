#!/usr/bin/env bash
# Build the release files in dist/: the Debian package, the GNOME Shell extension zip, a binary
# tarball with the install and uninstall scripts, and SHA256SUMS.
#
# Usage: scripts/package-release.sh [VERSION]
#   VERSION defaults to the version in Cargo.toml; a different VERSION is refused so that a
#   release tag always matches the build.
set -euo pipefail
umask 022

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

VERSION=$(scripts/version.sh "$@")

echo "== build release"
cargo build --release -p stowage --locked

echo "== build extension"
(cd extension && npm run build)

if [ ! -f extension/dist/metadata.json ]; then
    echo "error: extension/dist is missing after the build" >&2
    exit 1
fi

DIST=$ROOT/dist
rm -rf "$DIST"
mkdir -p "$DIST"

NAME=stowage-$VERSION
STAGE=$DIST/$NAME
mkdir -p "$STAGE/bin" "$STAGE/scripts"

echo "== collect the tarball contents"
install -m755 target/release/stowage "$STAGE/bin/stowage"
cp -a extension/dist "$STAGE/extension"
cp -a packaging "$STAGE/packaging"
install -m755 scripts/install.sh scripts/uninstall.sh "$STAGE/scripts/"
install -m644 LICENSE README.md "$STAGE/"

echo "== tar"
tar -C "$DIST" -czf "$DIST/$NAME-x86_64-linux.tar.gz" "$NAME"
rm -rf "$STAGE"

echo "== extension zip"
# Everything the shell needs at run time; the compiled schema is left out because GNOME Shell
# compiles it from the XML when the extension is installed.
(cd extension/dist && zip -qrX "$DIST/stowage@hotamago.github.io.shell-extension.zip" . -x schemas/gschemas.compiled)

echo "== .deb"
"$ROOT/scripts/package-deb.sh" "$VERSION"

ARCH=$(dpkg --print-architecture 2>/dev/null || true)
ARCH=${ARCH:-amd64}
FILES=(
    "$NAME-x86_64-linux.tar.gz"
    "stowage@hotamago.github.io.shell-extension.zip"
    "stowage_${VERSION}_${ARCH}.deb"
)

echo "== SHA256SUMS"
(cd "$DIST" && sha256sum "${FILES[@]}" > SHA256SUMS)

echo "== done: $DIST"
ls -lh "$DIST"
