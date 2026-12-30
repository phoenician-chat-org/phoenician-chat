#!/usr/bin/env bash
# Usage: android/scripts/build-native.sh [arm64-v8a]  (after build-node.sh or libnode.sh fetch, fetch-libsimplex.sh and fetch-tor.sh: both addons, libsimplex, tor and the engine's bridge; PHOENICIAN_WITHOUT_TOR=1 builds without the built-in Tor)

APP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENGINE_ANDROID="$APP_ROOT/lib/phoenician-chat-engine/android"
source "$ENGINE_ANDROID/scripts/toolchain.sh"
source "$APP_ROOT/scripts/build-paths.sh"

ABI="${1:-arm64-v8a}"
[ "$ABI" = arm64-v8a ] || { echo "SimpleX publishes Android libraries for arm64-v8a only" >&2; exit 2; }
abi_vars "$ABI"
setup_ndk
toolchain_env

NODE_ROOT="$APP_ROOT/android/build/node/$ABI"
[ -f "$NODE_ROOT/lib/libnode.so" ] || { echo "no $NODE_ROOT/lib/libnode.so: run android/scripts/build-node.sh $ABI" >&2; exit 1; }
LIBSIMPLEX_DIR="$APP_ROOT/android/build/libsimplex/$ABI"
[ -f "$LIBSIMPLEX_DIR/libsimplex.so" ] || { echo "no $LIBSIMPLEX_DIR/libsimplex.so: run android/scripts/fetch-libsimplex.sh" >&2; exit 1; }
TOR_DIR="$APP_ROOT/android/build/tor/$ABI"
if [ -z "${PHOENICIAN_WITHOUT_TOR:-}" ]; then
  for lib in libTor.so libLyrebird.so; do
    [ -f "$TOR_DIR/$lib" ] || { echo "no $TOR_DIR/$lib: run android/scripts/fetch-tor.sh (or set PHOENICIAN_WITHOUT_TOR=1)" >&2; exit 1; }
  done
fi
rm -rf "$ENGINE_ANDROID/build/node/$ABI"
mkdir -p "$ENGINE_ANDROID/build/node"
cp -a "$NODE_ROOT" "$ENGINE_ANDROID/build/node/"

WORK="$CACHE/phoenician-chat-app-native-$ABI"
PREFIX="$WORK/prefix"
rm -rf "$WORK" "$CACHE/bridge-$ABI"
mkdir -p "$WORK"
map_build_paths "$CACHE=/cache" "$NDK=/ndk" "$APP_ROOT=/phoenician-chat-app"

fetch libsodium "$SODIUM_VERSION" "libsodium-$SODIUM_VERSION.tar.gz" "$SODIUM_SHA256"
mkdir -p "$WORK/libsodium"
tar xzf "$CACHE/dl/libsodium-$SODIUM_VERSION.tar.gz" -C "$WORK/libsodium" --strip-components=1
(cd "$WORK/libsodium" &&
  CFLAGS="-O2 -fPIC $CFLAGS" ./configure --prefix="$PREFIX" --host="$TARGET" --with-sysroot="$TOOLCHAIN/sysroot" \
    --disable-shared --enable-static --disable-pie &&
  make -j"$(nproc)" install)

CMAKE_ANDROID=(
  -DCMAKE_TOOLCHAIN_FILE="$NDK/build/cmake/android.toolchain.cmake"
  -DANDROID_ABI="$ABI"
  -DANDROID_PLATFORM="android-$ANDROID_API"
  -DCMAKE_BUILD_TYPE=Release
  -DCMAKE_C_FLAGS="$CFLAGS"
  # One C++ runtime per process: a static copy would interpose on libnode's (std::bad_cast).
  -DANDROID_STL=c++_shared
)

PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig" PKG_CONFIG_SYSROOT_DIR="" \
cmake -S "$APP_ROOT/lib/tox-phoenician/native" -B "$WORK/tox-addon" "${CMAKE_ANDROID[@]}" \
  -DCMAKE_FIND_ROOT_PATH="$PREFIX" \
  -DNODE_API_INCLUDE_DIR="$NODE_ROOT/include/node" \
  -DSODIUM_STATIC="$PREFIX/lib/libsodium.a" \
  -DNODE_LIBRARY="$NODE_ROOT/lib/libnode.so" \
  -DTOX_ADDON_OUTPUT_DIR="$WORK/out"
PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig" cmake --build "$WORK/tox-addon" -j"$(nproc)"

cmake -S "$APP_ROOT/lib/simplex-phoenician/native" -B "$WORK/simplex-addon" "${CMAKE_ANDROID[@]}" \
  -DNODE_API_INCLUDE_DIR="$NODE_ROOT/include/node" \
  -DNODE_LIBRARY="$NODE_ROOT/lib/libnode.so" \
  -DLIBSIMPLEX_DIR="$LIBSIMPLEX_DIR" \
  -DSIMPLEX_ADDON_OUTPUT_DIR="$WORK/out"
cmake --build "$WORK/simplex-addon" -j"$(nproc)"

bash "$ENGINE_ANDROID/scripts/build-bridge.sh" "$ABI"

ADDONS="$APP_ROOT/android/build/native-libs/$ABI"
rm -rf "$ADDONS"
mkdir -p "$ADDONS"
"$TOOLCHAIN/bin/llvm-strip" --strip-unneeded -o "$ADDONS/libtoxaddon.so" "$WORK/out/tox.node"
"$TOOLCHAIN/bin/llvm-strip" --strip-unneeded -o "$ADDONS/libsimplexaddon.so" "$WORK/out/simplex.node"
refuse_build_paths "$ADDONS/libtoxaddon.so" "$ADDONS/libsimplexaddon.so"
cp "$LIBSIMPLEX_DIR/libsimplex.so" "$ADDONS/"
if [ -z "${PHOENICIAN_WITHOUT_TOR:-}" ]; then cp "$TOR_DIR/libTor.so" "$TOR_DIR/libLyrebird.so" "$ADDONS/"; fi
ls -la "$ADDONS"

DEV="$APP_ROOT/android/build/devtools/$ABI"
rm -rf "$DEV"
mkdir -p "$DEV/lib"
cp "$ENGINE_ANDROID/build/devtools/$ABI/node" "$DEV/node"
cp "$ENGINE_ANDROID/app/src/main/jniLibs/$ABI/"*.so "$ADDONS/"*.so "$DEV/lib/"
