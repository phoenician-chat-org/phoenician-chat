#!/usr/bin/env bash
# Usage: scripts/fetch-tor.sh [--verify-signature] [DEST_DIR]   (default build/tor; the pinned bundle comes from the deps-mirror through the engine's scripts/deps.sh cache; --verify-signature checks it at the Tor Project, in build/download)
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
source "$root/lib/phoenician-chat-engine/scripts/deps.sh"
source "$root/scripts/tor-pin.sh"

TOR_NEEDED=(libz.so.1 libm.so.6 libevent-2.1.so.7 libssl.so.3 libcrypto.so.3 libpthread.so.0 libdl.so.2 libc.so.6)
LYREBIRD_NEEDED=(libresolv.so.2 libpthread.so.0 libc.so.6)
BUNDLED_LIBS=(libcrypto.so.3 libssl.so.3 libevent-2.1.so.7)

if [ "${1:-}" = --verify-signature ]; then
  tor_verify_signature "$TOR_LINUX_ASSET" "$root/build/download/tor-verify"
  exit 0
fi
dest=${1:-$root/build/tor}

for tool in tar readelf ldd sha256sum node; do
  command -v "$tool" >/dev/null || { echo "fetch-tor: $tool is required" >&2; exit 1; }
done

archive=$(deps_fetch tor "$TOR_BROWSER_VERSION" "$TOR_LINUX_ASSET" "$TOR_LINUX_SHA256")

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$archive" -C "$work" --no-same-owner --no-same-permissions \
  tor/tor "${BUNDLED_LIBS[@]/#/tor/}" tor/pluggable_transports/lyrebird tor/pluggable_transports/pt_config.json docs

check_needed() {
  local file="$1" dep
  shift
  while read -r dep; do
    printf '%s\n' "$@" | grep -qx "$dep" || { echo "fetch-tor: $(basename "$file") needs unexpected library $dep" >&2; exit 1; }
  done < <(readelf -d "$file" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p')
}
check_needed "$work/tor/tor" "${TOR_NEEDED[@]}"
check_needed "$work/tor/pluggable_transports/lyrebird" "${LYREBIRD_NEEDED[@]}"
tor_check_bridges "$work/tor/pluggable_transports/pt_config.json"

rm -rf "$dest.tmp"
mkdir -p "$dest.tmp/docs"
install -m 0755 "$work/tor/tor" "$work/tor/pluggable_transports/lyrebird" "$dest.tmp/"
for lib in "${BUNDLED_LIBS[@]}"; do install -m 0644 "$work/tor/$lib" "$dest.tmp/$lib"; done
for doc in "${TOR_LICENSE_DOCS[@]}"; do install -m 0644 "$work/docs/$doc" "$dest.tmp/docs/$doc"; done

missing=$(cd "$dest.tmp" && LD_LIBRARY_PATH=. ldd tor | grep 'not found' || true)
[ -z "$missing" ] || { echo "fetch-tor: unresolved libraries:" >&2; echo "$missing" >&2; exit 1; }

rm -rf "$dest"
mv "$dest.tmp" "$dest"
printf '%s %s\n' "$TOR_BROWSER_VERSION" "$TOR_LINUX_SHA256" >"$dest/SOURCE"
echo "tor (Tor Browser $TOR_BROWSER_VERSION): $(du -sh "$dest" | cut -f1) in $dest"
