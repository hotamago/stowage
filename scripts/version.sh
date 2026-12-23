#!/usr/bin/env bash
# Print the version, after checking that the daemon and the extension agree on it.
#
# Usage: scripts/version.sh [EXPECTED]   (a leading v is ignored, so a tag name works)
set -euo pipefail
cd "$(dirname "$0")/.."

field() { sed -n "s/^[[:space:]]*\"$2\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" "$1" | head -n1; }

cargo=$(sed -n '/^\[workspace\.package\]/,/^\[/s/^version[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' Cargo.toml)
metadata=$(field extension/data/metadata.json version-name)
package=$(field extension/package.json version)
expected=${1:-$cargo}
if [ -z "$cargo" ] || [ "$metadata" != "$cargo" ] || [ "$package" != "$cargo" ] || [ "${expected#v}" != "$cargo" ]; then
    echo "error: versions differ: Cargo.toml '$cargo', metadata.json '$metadata', package.json '$package', expected '$expected'" >&2
    exit 1
fi
echo "$cargo"
