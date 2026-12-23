#!/usr/bin/env bash
# Check the sources the way CI does. Stop at the first failure.
#
# Usage: scripts/check.sh [--quick]
#   --quick  skip clippy and tests (used when packaging a release)
#
# A missing tool (npm, msgfmt, shellcheck, systemd-analyze) prints a warning and the step is
# skipped; with CI=true a missing tool is an error.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

QUICK=0
for a in "$@"; do
    case "$a" in
        --quick) QUICK=1 ;;
        *) echo "unknown argument: $a" >&2; exit 2 ;;
    esac
done

step() { printf '\n== %s\n' "$*"; }

# Called from the else branch of a step: an error with CI=true, a warning otherwise.
missing() {
    if [ "${CI:-}" = true ]; then
        echo "missing $1" >&2
        exit 1
    fi
    echo "warning: missing $1, skipping the step" >&2
}

step "cargo fmt"
cargo fmt --all --check

if [ "$QUICK" = 0 ]; then
    step "cargo clippy"
    cargo clippy --workspace --all-targets -- -D warnings

    step "cargo test"
    cargo test --workspace
fi

step "extension: npm run ci"
if command -v npm >/dev/null 2>&1; then
    (cd extension && npm run ci)
else
    missing npm
fi

step "generated schema is up to date"
if command -v npm >/dev/null 2>&1; then
    (cd extension && npm run gen:schema)
    if ! git diff --exit-code -- extension/data/schemas; then
        echo "error: generated files are stale; run 'npm run gen:schema' in extension/ and commit the result" >&2
        exit 1
    fi
else
    missing npm
fi

step "versions"
scripts/version.sh

step "gettext catalogs"
if command -v msgfmt >/dev/null 2>&1; then
    for po in po/*.po; do msgfmt --check --output-file=/dev/null "$po"; done
    scripts/update-po.sh --check
else
    missing msgfmt
fi

step "shellcheck"
if command -v shellcheck >/dev/null 2>&1; then
    shellcheck -S warning scripts/*.sh
else
    missing shellcheck
fi

step "systemd-analyze verify"
if command -v systemd-analyze >/dev/null 2>&1; then
    # The shipped unit starts /usr/bin/stowage, which exists only once the package is installed.
    # Point a copy at /usr/bin/true so that verify still checks everything else in the unit, and
    # keep to the named unit so that no desktop-session units have to be present.
    dir=$(mktemp -d)
    trap 'rm -rf "$dir"' EXIT
    sed 's|^ExecStart=.*|ExecStart=/usr/bin/true|' packaging/systemd/stowage.service > "$dir/stowage.service"
    systemd-analyze --user verify --recursive-errors=no "$dir/stowage.service"
else
    missing systemd-analyze
fi

echo "== done"
