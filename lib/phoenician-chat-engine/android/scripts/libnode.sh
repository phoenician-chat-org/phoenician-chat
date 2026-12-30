#!/usr/bin/env bash
# Usage:
#   android/scripts/libnode.sh key            print <key>: a hash of toolchain.sh + build-node.sh
#   android/scripts/libnode.sh pack <abi>     android/build/node/<abi> -> dist/libnode-<abi>-<key>.tar.gz (prints its sha256 line)
#   android/scripts/libnode.sh fetch <abi>    deps-mirror release libnode-<key> (scripts/deps.sh), verified against libnode.sha256, unpacked

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SUMS="$REPO_ROOT/android/libnode.sha256"
OUT="$REPO_ROOT/android/build/node"

key() {
  cat "$REPO_ROOT/android/scripts/toolchain.sh" "$REPO_ROOT/android/scripts/build-node.sh" \
    | sed 's/\r$//' | sha256sum | cut -c1-16
}

abi_ok() {
  case "${1:-}" in arm64-v8a|x86_64) ;; *) echo "ABI must be arm64-v8a or x86_64" >&2; exit 2 ;; esac
}

case "${1:-}" in
  key)
    key
    ;;
  pack)
    abi_ok "${2:-}"
    abi=$2 k=$(key)
    [ -f "$OUT/$abi/lib/libnode.so" ] || { echo "no $OUT/$abi/lib/libnode.so: run build-node.sh $abi" >&2; exit 1; }
    [ -f "$OUT/$abi/LICENSE" ] || { echo "no $OUT/$abi/LICENSE: run build-node.sh $abi" >&2; exit 1; }
    mkdir -p "$REPO_ROOT/dist"
    file="libnode-$abi-$k.tar.gz"
    tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C "$OUT" -cf - "$abi" \
      | gzip -9 -n > "$REPO_ROOT/dist/$file"
    (cd "$REPO_ROOT/dist" && sha256sum "$file")
    ;;
  fetch)
    abi_ok "${2:-}"
    abi=$2 k=$(key)
    file="libnode-$abi-$k.tar.gz"
    line=$(grep -E "^[0-9a-f]{64}  $file\$" "$SUMS" || true)
    [ -n "$line" ] || { echo "android/libnode.sha256 has no entry for $file: the toolchain changed, rebuild libnode (see this script's header)" >&2; exit 1; }
    source "$REPO_ROOT/scripts/deps.sh"
    tarball=$(deps_fetch libnode "$k" "$file" "${line%%  *}")
    rm -rf "${OUT:?}/$abi"
    mkdir -p "$OUT"
    tar -xzf "$tarball" -C "$OUT"
    echo "libnode $(cat "$OUT/$abi/VERSION") for $abi from $DEPS_REPO release libnode-$k"
    ;;
  *)
    sed -n '2,13p' "$0" >&2
    exit 2
    ;;
esac
