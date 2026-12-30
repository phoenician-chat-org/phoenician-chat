#!/usr/bin/env bash
# Usage: scripts/build-native.sh   (npm run build:native: lib/tox-phoenician/build/tox.node and lib/simplex-phoenician/build/simplex.node, each as its driver repo builds it; after scripts/fetch-libsimplex.sh)
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
source "$root/scripts/build-paths.sh"

rm -rf "$root/build/native-tox" "$root/build/native-simplex"
map_build_paths "$root=/phoenician-chat-app"

cmake -S "$root/lib/tox-phoenician/native" -B "$root/build/native-tox" -DCMAKE_BUILD_TYPE=Release
cmake --build "$root/build/native-tox" -j

cmake -S "$root/lib/simplex-phoenician/native" -B "$root/build/native-simplex" -DCMAKE_BUILD_TYPE=Release
cmake --build "$root/build/native-simplex" -j

refuse_build_paths "$root/lib/tox-phoenician/build/tox.node" "$root/lib/simplex-phoenician/build/simplex.node"
