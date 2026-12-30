#!/usr/bin/env bash
# Usage: android/scripts/fetch-libsimplex.sh   (-> android/build/libsimplex/arm64-v8a/libsimplex.so; the pin is the SimpleX driver's, lib/simplex-phoenician/scripts/libsimplex-pin.sh)

APP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$APP_ROOT/lib/phoenician-chat-engine/android/scripts/toolchain.sh"
source "$APP_ROOT/lib/simplex-phoenician/scripts/libsimplex-pin.sh"

LIB_IN_APK=lib/arm64-v8a/libsimplex.so
REQUIRED_EXPORTS=(chat_migrate_init chat_send_cmd_retry chat_recv_msg_wait chat_close_store hs_init_with_rtsopts)
SYSTEM_LIBS=(libc.so libm.so libdl.so)
MIN_PAGE_ALIGN=16384

abi_vars arm64-v8a
setup_ndk
toolchain_env
READELF="$TOOLCHAIN/bin/llvm-readelf"
NM="$TOOLCHAIN/bin/llvm-nm"

fetch simplex-chat "$SIMPLEX_TAG" "$LIBSIMPLEX_APK" "$LIBSIMPLEX_APK_SHA256"

dest="$APP_ROOT/android/build/libsimplex/arm64-v8a"
rm -rf "$dest.tmp"
mkdir -p "$dest.tmp"
python3 -I - "$CACHE/dl/$LIBSIMPLEX_APK" "$LIB_IN_APK" "$dest.tmp/libsimplex.so" <<'PY'
import shutil, sys, zipfile
apk, member, out = sys.argv[1:]
with zipfile.ZipFile(apk) as z, z.open(member) as src, open(out, 'wb') as dst:
    shutil.copyfileobj(src, dst)
PY
lib="$dest.tmp/libsimplex.so"

while read -r dep; do
  printf '%s\n' "${SYSTEM_LIBS[@]}" | grep -qx "$dep" || { echo "fetch-libsimplex: unexpected dependency $dep" >&2; exit 1; }
done < <("$READELF" -d "$lib" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p')
for sym in "${REQUIRED_EXPORTS[@]}"; do
  "$NM" -D --defined-only "$lib" | grep -w "$sym" >/dev/null || { echo "fetch-libsimplex: $sym not exported" >&2; exit 1; }
done
while read -r align; do
  [ $((align)) -ge $MIN_PAGE_ALIGN ] || { echo "fetch-libsimplex: LOAD segment aligned to $align, under 16 KB" >&2; exit 1; }
done < <("$READELF" -lW "$lib" | awk '$1 == "LOAD" { print $NF }')

rm -rf "$dest"
mv "$dest.tmp" "$dest"
printf '%s %s\n' "$SIMPLEX_TAG" "$LIBSIMPLEX_APK_SHA256" >"$dest/SOURCE"
echo "libsimplex $SIMPLEX_TAG for arm64-v8a: $(du -sh "$dest/libsimplex.so" | cut -f1) in $dest"
