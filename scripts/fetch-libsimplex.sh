#!/usr/bin/env bash
# Usage: scripts/fetch-libsimplex.sh   (the SimpleX driver's pinned script -> lib/simplex-phoenician/build/libsimplex; the .deb comes from the deps-mirror through the engine's scripts/deps.sh cache)
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
exec bash "$root/lib/simplex-phoenician/scripts/fetch-libsimplex.sh" "$root/lib/simplex-phoenician/build/libsimplex"
