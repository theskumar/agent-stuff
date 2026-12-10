#!/usr/bin/env bash
# Run figma-pp-cli with the token read from the macOS keychain (service figma-pat).
# The token never touches disk or argv: it lives only in this process's environment.
#
# Usage: figma-cli.sh <figma-pp-cli args...>
set -euo pipefail
if [ -z "${FIGMA_ACCESS_TOKEN:-}" ]; then
  FIGMA_ACCESS_TOKEN="$(security find-generic-password -a "$USER" -s figma-pat -w 2>/dev/null)" \
    || { echo "figma-cli: no figma-pat in keychain. See the figma skill's Auth section." >&2; exit 4; }
  export FIGMA_ACCESS_TOKEN
fi
exec figma-pp-cli "$@"
