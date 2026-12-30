#!/usr/bin/env bash
# Usage: android/scripts/libnode.sh key | pack <abi> | fetch <abi>   (the engine's libnode.sh over android/build/node; fetch takes the deps-mirror release libnode-<key>)

set -euo pipefail

APP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENGINE_ANDROID="$APP_ROOT/lib/phoenician-chat-engine/android"
ENGINE_LIBNODE=("bash" "$ENGINE_ANDROID/scripts/libnode.sh")
APP_NODE="$APP_ROOT/android/build/node"
ENGINE_NODE="$ENGINE_ANDROID/build/node"

copy_node() {
  rm -rf "${2:?}/$3"
  mkdir -p "$2"
  cp -a "$1/$3" "$2/"
}

case "${1:-}" in
  key)
    "${ENGINE_LIBNODE[@]}" key
    ;;
  fetch)
    "${ENGINE_LIBNODE[@]}" fetch "${2:-}"
    copy_node "$ENGINE_NODE" "$APP_NODE" "$2"
    ;;
  pack)
    [ -f "$APP_NODE/${2:-}/lib/libnode.so" ] && copy_node "$APP_NODE" "$ENGINE_NODE" "$2"
    line=$("${ENGINE_LIBNODE[@]}" pack "${2:-}")
    mkdir -p "$APP_ROOT/dist"
    mv "$APP_ROOT/lib/phoenician-chat-engine/dist/${line##* }" "$APP_ROOT/dist/"
    echo "$line"
    ;;
  *)
    sed -n '2p' "$0" >&2
    exit 2
    ;;
esac
