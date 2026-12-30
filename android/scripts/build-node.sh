#!/usr/bin/env bash
# Usage: android/scripts/build-node.sh [arm64-v8a]  (the engine's build-node.sh, about an hour; output in android/build/node/<abi>)

set -euo pipefail

APP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENGINE_ANDROID="$APP_ROOT/lib/phoenician-chat-engine/android"
ABI="${1:-arm64-v8a}"

bash "$ENGINE_ANDROID/scripts/build-node.sh" "$ABI"
rm -rf "$APP_ROOT/android/build/node/$ABI"
mkdir -p "$APP_ROOT/android/build/node"
cp -a "$ENGINE_ANDROID/build/node/$ABI" "$APP_ROOT/android/build/node/"
