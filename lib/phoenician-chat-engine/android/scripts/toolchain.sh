# Shared by the Android build scripts (sourced, not run). Pins every
# third-party input by version and SHA-256, takes them from the deps-mirror
# (scripts/deps.sh) into a cache outside the repository (compiling on WSL's
# /mnt is slow), and extracts the NDK.
#
#   ANDROID_BUILD_CACHE  cache dir (default ~/.cache/tox-phoenician-android)
#   ANDROID_NDK_HOME     use this NDK instead of downloading the pinned one
#
# Linux (or WSL2) only, like the rest of the native build.

set -euo pipefail

NODE_VERSION=24.22.3
NODE_SHA256=48ca3aa8a9b02133356922ef4fc80200e00598c80a4ef446f7c39a459222593d
NDK_VERSION=r28c
NDK_SHA256=dfb20d396df28ca02a8c708314b814a4d961dc9074f9a161932746f815aa552f
SODIUM_VERSION=1.0.20
SODIUM_SHA256=ebb65ef6ca439333c2bb41a0c1990587288da07f6c7fd07cb3a18cc18d30ce19
# Node requires API 24+; 28 (Android 9) keeps the app on reasonably
# patched devices. Keep in sync with minSdk in android/app/build.gradle.kts.
ANDROID_API=28

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$REPO_ROOT/scripts/deps.sh"
CACHE="${ANDROID_BUILD_CACHE:-$HOME/.cache/tox-phoenician-android}"
mkdir -p "$CACHE/dl"

# abi_vars <abi>: TARGET (clang triple), NODE_CPU (Node's --dest-cpu).
abi_vars() {
  case "$1" in
    arm64-v8a) TARGET=aarch64-linux-android; NODE_CPU=arm64 ;;
    x86_64) TARGET=x86_64-linux-android; NODE_CPU=x64 ;;
    *) echo "unsupported ABI '$1' (arm64-v8a or x86_64)" >&2; exit 2 ;;
  esac
}

# fetch <dep> <version> <file> <sha256>: $CACHE/dl/<file>, from the deps-mirror
fetch() {
  local path
  path=$(deps_fetch "$1" "$2" "$3" "$4")
  ln -sf "$path" "$CACHE/dl/$3"
}

# fetch_upstream <url> <file> <sha256>: only for the NDK, which the mirror doesn't hold
fetch_upstream() {
  local url="$1" file="$CACHE/dl/$2" sum="$3"
  if [ ! -f "$file" ]; then
    curl -fL --retry 3 -o "$file.part" "$url"
    mv "$file.part" "$file"
  fi
  echo "$sum  $file" | sha256sum -c --quiet - || { echo "checksum mismatch: $file" >&2; exit 1; }
}

# Sets NDK (and extracts the pinned one if ANDROID_NDK_HOME isn't set).
# Python's zipfile, because WSL images often lack unzip; it restores the
# executable bits and symlinks zipfile itself would drop.
setup_ndk() {
  if [ -n "${ANDROID_NDK_HOME:-}" ]; then NDK="$ANDROID_NDK_HOME"; return; fi
  NDK="$CACHE/android-ndk-$NDK_VERSION"
  [ -x "$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ] && return
  fetch_upstream "https://dl.google.com/android/repository/android-ndk-$NDK_VERSION-linux.zip" \
    "android-ndk-$NDK_VERSION-linux.zip" "$NDK_SHA256"
  python3 -I - "$CACHE/dl/android-ndk-$NDK_VERSION-linux.zip" "$CACHE" <<'PY'
import os, stat, sys, zipfile
src, dest = sys.argv[1], os.path.realpath(sys.argv[2])
with zipfile.ZipFile(src) as z:
    for info in z.infolist():
        path = os.path.realpath(os.path.join(dest, info.filename))
        if not path.startswith(dest + os.sep):
            sys.exit(f'refusing {info.filename}')
        mode = info.external_attr >> 16
        if info.is_dir():
            os.makedirs(path, exist_ok=True)
            continue
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if stat.S_ISLNK(mode):
            if os.path.lexists(path):
                os.remove(path)
            os.symlink(z.read(info).decode(), path)
            continue
        with z.open(info) as f, open(path, 'wb') as out:
            out.write(f.read())
        os.chmod(path, (mode & 0o777) or 0o644)
PY
}

toolchain_env() {
  TOOLCHAIN="$NDK/toolchains/llvm/prebuilt/linux-x86_64"
  CC="$TOOLCHAIN/bin/$TARGET$ANDROID_API-clang"
  CXX="$TOOLCHAIN/bin/$TARGET$ANDROID_API-clang++"
  export CC CXX
}
