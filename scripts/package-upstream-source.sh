#!/usr/bin/env bash
# Usage: scripts/package-upstream-source.sh [DIST_DIR]   (simplex-phoenician's script: the source of the bundled libsimplex, simplex-chat + its pinned git dependencies)
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
exec bash "$root/lib/simplex-phoenician/scripts/package-upstream-source.sh" "${1:-$root/dist}"
