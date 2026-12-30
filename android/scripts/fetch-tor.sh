#!/usr/bin/env bash
# Usage: android/scripts/fetch-tor.sh [--verify-signature]   (-> android/build/tor/arm64-v8a/{libTor.so,libLyrebird.so}, android/build/tor/TOR-BUNDLE-LICENSES.txt)

APP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$APP_ROOT/lib/phoenician-chat-engine/android/scripts/toolchain.sh"
source "$APP_ROOT/scripts/tor-pin.sh"

SYSTEM_LIBS=(libc.so libm.so libdl.so liblog.so)
MIN_PAGE_ALIGN=16384
INTERPRETER=/system/bin/linker64
ANDROID_LICENSE_DOCS=("${TOR_LICENSE_DOCS[@]}" zlib.txt zstd-bsd.txt)

if [ "${1:-}" = --verify-signature ]; then
  tor_verify_signature "$TOR_ANDROID_ASSET" "$CACHE/dl/tor-verify"
  exit 0
fi

abi_vars arm64-v8a
setup_ndk
toolchain_env
READELF="$TOOLCHAIN/bin/llvm-readelf"

fetch tor "$TOR_BROWSER_VERSION" "$TOR_ANDROID_ASSET" "$TOR_ANDROID_SHA256"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$CACHE/dl/$TOR_ANDROID_ASSET" -C "$work" --no-same-owner --no-same-permissions \
  tor/libTor.so tor/pluggable_transports/lyrebird tor/pluggable_transports/pt_config.json docs
tor_check_bridges "$work/tor/pluggable_transports/pt_config.json"

out="$APP_ROOT/android/build/tor"
dest="$out/arm64-v8a"
rm -rf "$out.tmp"
mkdir -p "$out.tmp/arm64-v8a"
install -m 0755 "$work/tor/libTor.so" "$out.tmp/arm64-v8a/libTor.so"
install -m 0755 "$work/tor/pluggable_transports/lyrebird" "$out.tmp/arm64-v8a/libLyrebird.so"
tor_join_licenses "$work/docs" "$out.tmp/TOR-BUNDLE-LICENSES.txt" "${ANDROID_LICENSE_DOCS[@]}"

for lib in "$out.tmp/arm64-v8a/libTor.so" "$out.tmp/arm64-v8a/libLyrebird.so"; do
  name=$(basename "$lib")
  while read -r dep; do
    printf '%s\n' "${SYSTEM_LIBS[@]}" | grep -qx "$dep" || { echo "fetch-tor: $name needs unexpected library $dep" >&2; exit 1; }
  done < <("$READELF" -d "$lib" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p')
  while read -r align; do
    [ $((align)) -ge $MIN_PAGE_ALIGN ] || { echo "fetch-tor: $name has a LOAD segment aligned to $align, under 16 KB" >&2; exit 1; }
  done < <("$READELF" -lW "$lib" | awk '$1 == "LOAD" { print $NF }')
  "$READELF" -h "$lib" | grep -E 'Type:[[:space:]]+DYN' >/dev/null || { echo "fetch-tor: $name is not position independent" >&2; exit 1; }
  "$READELF" -lW "$lib" | grep -F "Requesting program interpreter: $INTERPRETER" >/dev/null || { echo "fetch-tor: $name is not an executable for $INTERPRETER" >&2; exit 1; }
done

rm -rf "$out"
mv "$out.tmp" "$out"
printf '%s %s\n' "$TOR_BROWSER_VERSION" "$TOR_ANDROID_SHA256" >"$dest/SOURCE"
echo "tor (Tor Browser $TOR_BROWSER_VERSION) for arm64-v8a: $(du -sh "$dest" | cut -f1) in $dest"
