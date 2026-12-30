#!/usr/bin/env bash
# Usage: scripts/fetch-libsimplex.sh [DEST_DIR]   (default build/libsimplex; the pinned .deb comes from the deps-mirror through the engine's scripts/deps.sh cache)
set -euo pipefail

LIBS_IN_DEB=./opt/simplex/lib/app/resources
REQUIRED_EXPORTS=(chat_migrate_init chat_send_cmd_retry chat_recv_msg_wait chat_close_store)

root=$(cd "$(dirname "$0")/.." && pwd)
dest=${1:-$root/build/libsimplex}
source "$root/lib/phoenician-chat-engine/scripts/deps.sh"
source "$root/scripts/libsimplex-pin.sh"

for tool in ar tar readelf nm ldd sha256sum; do
  command -v "$tool" >/dev/null || { echo "fetch-libsimplex: $tool is required" >&2; exit 1; }
done

zstd_decompress() {
  if command -v zstd >/dev/null; then zstd -dc; else
    node -e "process.stdin.pipe(require('node:zlib').createZstdDecompress()).pipe(process.stdout)"
  fi
}

deb=$(deps_fetch simplex-chat "$SIMPLEX_TAG" "$LIBSIMPLEX_DEB" "$LIBSIMPLEX_DEB_SHA256")

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd "$work" && ar x "$deb" data.tar.zst)
zstd_decompress <"$work/data.tar.zst" |
  tar -x -C "$work" --no-same-owner --no-same-permissions \
    --wildcards --exclude "$LIBS_IN_DEB/vlc/*" "$LIBS_IN_DEB/*.so" "$LIBS_IN_DEB/*.so.*"
libs="$work/$LIBS_IN_DEB"
[ -f "$libs/libsimplex.so" ] || { echo "fetch-libsimplex: libsimplex.so not in $LIBSIMPLEX_DEB" >&2; exit 1; }

declare -A needed=()
queue=(libsimplex.so)
while [ ${#queue[@]} -gt 0 ]; do
  lib=${queue[0]}; queue=("${queue[@]:1}")
  [ -n "${needed[$lib]:-}" ] && continue
  needed[$lib]=1
  while read -r dep; do
    [ -f "$libs/$dep" ] && [ -z "${needed[$dep]:-}" ] && queue+=("$dep")
  done < <(readelf -d "$libs/$lib" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p')
done

rm -rf "$dest.tmp"
mkdir -p "$dest.tmp"
for lib in "${!needed[@]}"; do install -m 0644 "$libs/$lib" "$dest.tmp/$lib"; done

missing=$(cd "$dest.tmp" && LD_LIBRARY_PATH=. ldd libsimplex.so | grep 'not found' || true)
[ -z "$missing" ] || { echo "fetch-libsimplex: unresolved libraries:" >&2; echo "$missing" >&2; exit 1; }
for sym in "${REQUIRED_EXPORTS[@]}"; do
  nm -D --defined-only "$dest.tmp/libsimplex.so" | grep -w "$sym" >/dev/null || { echo "fetch-libsimplex: $sym not exported" >&2; exit 1; }
done
shopt -s nullglob
rts=("$dest.tmp"/libHSrts-*_thr-*.so)
if [ ${#rts[@]} -ne 1 ] || ! nm -D --defined-only "${rts[0]}" | grep -w hs_init_with_rtsopts >/dev/null; then
  echo "fetch-libsimplex: threaded RTS with hs_init_with_rtsopts not found" >&2; exit 1
fi

rm -rf "$dest"
mv "$dest.tmp" "$dest"
printf '%s %s\n' "$SIMPLEX_TAG" "$LIBSIMPLEX_DEB_SHA256" >"$dest/SOURCE"
echo "libsimplex $SIMPLEX_TAG: ${#needed[@]} libraries, $(du -sh "$dest" | cut -f1) in $dest"
