#!/usr/bin/env bash
# Builds libnode.so (Node as a shared library) for Android from the pinned
# Node source, plus the headers the JNI glue and the N-API addons compile
# against. nodejs-mobile is stuck on Node 18; this repo needs 22+.
#
#   android/scripts/build-node.sh [arm64-v8a|x86_64]
#
# Output: android/build/node/<abi>/{lib/libnode.so,include/,LICENSE,VERSION}.
# Takes hours on 8 cores: every run starts from a fresh source tree, and no
# build path stays in libnode.so (docs/DESIGN.md, "A reproducible libnode").
# What android-configure does, plus --shared and a smaller feature set (no
# npm, no inspector, no ICU: nothing here formats or collates locale text;
# localeCompare on ASCII slot ids behaves the same without it). OpenSSL
# stays: Web Crypto needs it; its assembly is on for arm64 only
# (docs/DESIGN.md).

source "$(dirname "${BASH_SOURCE[0]}")/toolchain.sh"

ABI="${1:-arm64-v8a}"
abi_vars "$ABI"
setup_ndk
toolchain_env

fetch node "$NODE_VERSION" "node-v$NODE_VERSION.tar.xz" "$NODE_SHA256"

SRC="$CACHE/node-v$NODE_VERSION-$ABI"
rm -rf "$SRC"
mkdir -p "$SRC"
tar xf "$CACHE/dl/node-v$NODE_VERSION.tar.xz" -C "$SRC" --strip-components=1
# What android-patches/trap-handler.h.patch means to do (it no longer
# applies to Node 24's V8): no WebAssembly trap handler on Android. When
# cross-compiling arm64 on an x64 host, V8 would otherwise pick its
# simulator branch. Replaces the whole platform #if chain; fails if V8
# changed shape.
python3 -I - "$SRC/deps/v8/src/trap-handler/trap-handler.h" <<'PY'
import re, sys
path = sys.argv[1]
src = open(path).read()
pattern = re.compile(r'// X64 on Linux, Windows, MacOS, FreeBSD\.\n#if .*?\n#else\n#define V8_TRAP_HANDLER_SUPPORTED false\n#endif\n', re.S)
out, n = pattern.subn('#define V8_TRAP_HANDLER_SUPPORTED false\n', src, count=1)
if n != 1:
    sys.exit('trap-handler.h: platform block not found; update build-node.sh')
open(path, 'w').write(out)
PY
# Without this an arm64 asm build mixes x86_64 or 32-bit configs: docs/DESIGN.md.
python3 -I - "$SRC/deps/openssl" <<'PY'
import glob, os, re, sys
root = sys.argv[1]
arm64 = re.compile(r"""'target_arch=="arm64" and OS in (?:"linux openharmony"|\("linux", "openharmony"\))'""")
gypis = []
for path in sorted(glob.glob(os.path.join(root, 'openssl*_asm*.gypi'))):
    src = open(path).read()
    out, n = arm64.subn("""'target_arch=="arm64" and OS in ("linux", "android", "openharmony")'""", src)
    if n:
        open(path, 'w').write(out)
        gypis.append(os.path.basename(path))
if 'openssl_asm.gypi' not in gypis:
    sys.exit('openssl_asm.gypi: arm64 linux branch not found; update build-node.sh')
branch = re.compile(r'(#elif defined\(OPENSSL_LINUX\) && defined\(__aarch64__\)\n# include "(\./archs/linux-aarch64/asm/[^"]+)"\n)')
headers = sorted(glob.glob(os.path.join(root, 'config', '*_asm.h')))
for path in headers:
    src = open(path).read()
    out, n = branch.subn(r'\1#elif defined(__ANDROID__) && defined(__aarch64__)\n# include "\2"\n', src)
    if n != 1:
        sys.exit(f'{os.path.basename(path)}: linux-aarch64 asm branch not found; update build-node.sh')
    open(path, 'w').write(out)
if len(headers) < 30:
    sys.exit('openssl config: fewer asm headers than expected; update build-node.sh')
PY

python3 -I - "$SRC/deps/openssl/openssl.gyp" <<'PY'
import sys
path = sys.argv[1]
src = open(path).read()
old = "'modules_dir': '<(PRODUCT_DIR_ABS_CSTR)/"
n = src.count(old)
if n != 3:
    sys.exit(f'openssl.gyp: {n} modules_dir lines, expected 3; update build-node.sh')
open(path, 'w').write(src.replace(old, "'modules_dir': '/build-cache/out/Release/"))
PY
cd "$SRC"
export PATH="$PATH:$TOOLCHAIN/bin"
export GYP_DEFINES="target_arch=$NODE_CPU v8_target_arch=$NODE_CPU android_target_arch=$NODE_CPU host_os=linux OS=android android_ndk_path=$NDK"
# V8's build-time tools (torque, mksnapshot, ...) run on this machine. Left
# unset, gyp builds them with $CXX - the Android clang - and they fail
# (bionic has no backtrace() below API 33).
export CC_host="${CC_host:-gcc}" CXX_host="${CXX_host:-g++}" AR_host="${AR_host:-ar}" LINK_host="${LINK_host:-g++}"
BUILD_PATHS=("$CACHE" "$NDK" "$REPO_ROOT")
PREFIX_MAP="-ffile-prefix-map=$CACHE=/build-cache -ffile-prefix-map=$NDK=/android-ndk -ffile-prefix-map=$REPO_ROOT=/engine"
export CFLAGS="$PREFIX_MAP" CXXFLAGS="$PREFIX_MAP" ASFLAGS="$PREFIX_MAP"
OPENSSL_ASM=()
[ "$NODE_CPU" = arm64 ] || OPENSSL_ASM=(--openssl-no-asm)
./configure \
  --dest-cpu="$NODE_CPU" --dest-os=android --cross-compiling \
  "${OPENSSL_ASM[@]}" \
  --shared \
  --with-intl=none \
  --without-npm --without-corepack --without-inspector
# zlib's cpu_features.c calls android_getCpuFeatures() (NDK cpufeatures):
# Node puts the header on the include path but never builds the source, so
# every target link that pulls in zlib fails. Compile it and link the
# object into target binaries (LDFLAGS is target-only; hosts use LDFLAGS_host).
CPUFEATURES="$SRC/cpu-features.o"
"$CC" -O2 -fPIC $PREFIX_MAP -c "$NDK/sources/android/cpufeatures/cpu-features.c" -o "$CPUFEATURES"
export LDFLAGS="$CPUFEATURES"
make -j"$(nproc)"

OUT="$REPO_ROOT/android/build/node/$ABI"
rm -rf "$OUT"
mkdir -p "$OUT/lib" "$OUT/include/node"
"$TOOLCHAIN/bin/llvm-strip" --strip-unneeded -o "$OUT/lib/libnode.so" out/Release/libnode.so
for path in "${BUILD_PATHS[@]}"; do
  if [ "$(grep -c -F -- "$path" "$OUT/lib/libnode.so" || true)" != 0 ]; then
    rm -rf "$OUT"
    echo "libnode.so still holds the build path $path: extend PREFIX_MAP in build-node.sh" >&2
    exit 1
  fi
done
cp LICENSE "$OUT/LICENSE"
cp src/node.h src/node_api.h src/node_api_types.h src/js_native_api.h src/js_native_api_types.h \
   src/node_version.h src/node_buffer.h "$OUT/include/node/"
cp -r deps/v8/include/. "$OUT/include/node/"
cp -r deps/uv/include/. "$OUT/include/node/"
echo "$NODE_VERSION" > "$OUT/VERSION"
ls -la "$OUT/lib"
