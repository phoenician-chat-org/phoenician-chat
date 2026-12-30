#!/usr/bin/env bash
# Usage: android/scripts/build-bridge.sh [arm64-v8a|x86_64]  (after libnode.sh fetch or build-node.sh; the brand's addons go in -PbrandNativeLibs)

source "$(dirname "${BASH_SOURCE[0]}")/toolchain.sh"

ABI="${1:-arm64-v8a}"
abi_vars "$ABI"
setup_ndk
toolchain_env

NODE_ROOT="$REPO_ROOT/android/build/node/$ABI"
[ -f "$NODE_ROOT/lib/libnode.so" ] || { echo "no $NODE_ROOT/lib/libnode.so: run android/scripts/libnode.sh fetch $ABI" >&2; exit 1; }

WORK="$CACHE/bridge-$ABI"
rm -rf "$WORK"
mkdir -p "$WORK"

PREFIX_MAP="-ffile-prefix-map=$CACHE=/cache -ffile-prefix-map=$REPO_ROOT=/phoenician-chat-engine -ffile-prefix-map=$NDK=/ndk"

CMAKE_ANDROID=(
  -DCMAKE_TOOLCHAIN_FILE="$NDK/build/cmake/android.toolchain.cmake"
  -DANDROID_ABI="$ABI"
  -DANDROID_PLATFORM="android-$ANDROID_API"
  -DCMAKE_BUILD_TYPE=Release
  -DCMAKE_CXX_FLAGS="$PREFIX_MAP"
  # One C++ runtime per process: a static copy would interpose on libnode's (std::bad_cast).
  -DANDROID_STL=c++_shared
)

cmake -S "$REPO_ROOT/android/native" -B "$WORK/bridge" "${CMAKE_ANDROID[@]}" -DNODE_ROOT="$NODE_ROOT"
cmake --build "$WORK/bridge" -j"$(nproc)"

JNI="$REPO_ROOT/android/app/src/main/jniLibs/$ABI"
rm -rf "$JNI"
mkdir -p "$JNI"
cp "$NODE_ROOT/lib/libnode.so" "$JNI/"
"$TOOLCHAIN/bin/llvm-strip" --strip-unneeded -o "$JNI/libphoenicianbridge.so" "$WORK/bridge/libphoenicianbridge.so"
if grep -qaF "$REPO_ROOT/" "$JNI/libphoenicianbridge.so"; then echo "build-bridge: libphoenicianbridge.so holds the build path $REPO_ROOT" >&2; exit 1; fi
# libnode may need the NDK's shared C++ runtime.
if "$TOOLCHAIN/bin/llvm-readelf" -d "$JNI/libnode.so" | grep -q 'libc++_shared.so'; then
  cp "$TOOLCHAIN/sysroot/usr/lib/$TARGET/libc++_shared.so" "$JNI/"
fi
ls -la "$JNI"

# Dev only: outside jniLibs, so never in the APK.
DEV="$REPO_ROOT/android/build/devtools/$ABI"
mkdir -p "$DEV"
"$TOOLCHAIN/bin/llvm-strip" --strip-unneeded -o "$DEV/node" "$WORK/bridge/node"
