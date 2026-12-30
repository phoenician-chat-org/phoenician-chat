# Usage: source scripts/tor-pin.sh   (sourced by scripts/fetch-tor.sh, android/scripts/fetch-tor.sh and scripts/package-tor-source.sh; bump: BUILDING.md, "Bundled tor")

TOR_BROWSER_VERSION=16.0.4
TOR_LINUX_SHA256=a5ac5838df392c793e98170ff86b4de01d85e9ac11a6471e5c8b6b60c83fc6c7
TOR_ANDROID_SHA256=b2f633359e1484912cd4edf5ea1290aebb0a9f3f1993f4efcf73cb8fe3e9b9b0
TOR_KEY_FPR=EF6E286DDA85EA2A4BA7DE684E2C6E8793298290

TOR_LINUX_ASSET="tor-expert-bundle-linux-x86_64-$TOR_BROWSER_VERSION.tar.gz"
TOR_ANDROID_ASSET="tor-expert-bundle-android-aarch64-$TOR_BROWSER_VERSION.tar.gz"
TOR_DIST="https://dist.torproject.org/torbrowser/$TOR_BROWSER_VERSION"
TOR_PIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOR_KEY_FILE="$TOR_PIN_ROOT/keys/tor-browser-developers.asc"
TOR_LICENSE_DOCS=(tor.txt openssl.txt libevent.txt lyrebird.txt)

# tor_verify_signature <asset> <dir>: downloads the asset and its .asc into <dir>, prints the SHA-256 to pin.
tor_verify_signature() {
  local asset="$1" dir="$2" keyring status
  for tool in curl gpg gpgv sha256sum; do
    command -v "$tool" >/dev/null || { echo "fetch-tor: $tool is required" >&2; return 1; }
  done
  mkdir -p "$dir"
  curl -fL --retry 3 -o "$dir/$asset" "$TOR_DIST/$asset"
  curl -fL --retry 3 -o "$dir/$asset.asc" "$TOR_DIST/$asset.asc"
  keyring="$dir/tor-browser-developers.gpg"
  gpg --batch --yes --dearmor -o "$keyring" "$TOR_KEY_FILE"
  status=$(gpgv --keyring "$keyring" --status-fd 1 "$dir/$asset.asc" "$dir/$asset" 2>/dev/null) || {
    echo "fetch-tor: $asset is not signed by a key in keys/tor-browser-developers.asc" >&2; return 1
  }
  echo "$status" | awk -v fpr="$TOR_KEY_FPR" '$2 == "VALIDSIG" && $NF == fpr { ok = 1 } END { exit !ok }' || {
    echo "fetch-tor: the signature on $asset is not from $TOR_KEY_FPR" >&2; return 1
  }
  echo "$asset: good signature from $TOR_KEY_FPR"
  sha256sum "$dir/$asset" | cut -d' ' -f1
}

# tor_check_bridges <pt_config.json>
tor_check_bridges() {
  node --input-type=module - "$1" "$TOR_PIN_ROOT/src/tor/bridges.js" <<'JS'
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const [config, module] = process.argv.slice(2);
const { BUILT_IN_BRIDGES } = await import(pathToFileURL(module).href);
const { bridges } = JSON.parse(fs.readFileSync(config, 'utf8'));
for (const kind of Object.keys(BUILT_IN_BRIDGES)) {
  if (JSON.stringify(BUILT_IN_BRIDGES[kind]) !== JSON.stringify(bridges[kind])) {
    console.error(`fetch-tor: src/tor/bridges.js ${kind} lines differ from the bundle's pt_config.json`);
    process.exit(1);
  }
}
JS
}

# tor_join_licenses <docs dir> <out file> <name>...
tor_join_licenses() {
  local docs="$1" out="$2" name
  shift 2
  : >"$out"
  for name in "$@"; do
    [ -f "$docs/$name" ] || { echo "fetch-tor: docs/$name not in the bundle" >&2; return 1; }
    printf '===== %s (Tor Expert Bundle %s) =====\n\n' "$name" "$TOR_BROWSER_VERSION" >>"$out"
    cat "$docs/$name" >>"$out"
    printf '\n\n' >>"$out"
  done
}

TOR_BUILD_TAG="tbb-$TOR_BROWSER_VERSION-build1"
TOR_OPENSSL_VERSION=3.5.10
TOR_OPENSSL_FILE="openssl-$TOR_OPENSSL_VERSION.tar.gz"
TOR_OPENSSL_URL="https://github.com/openssl/openssl/releases/download/openssl-$TOR_OPENSSL_VERSION/$TOR_OPENSSL_FILE"
TOR_OPENSSL_SHA256=809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03
# name url ref commit sha256: the sources the bundle was built from, as pinned by tor-browser-build at TOR_BUILD_TAG, and the sha256 of the deps-mirror's <name>-<commit>.tar
TOR_SOURCES=(
  "tor https://gitlab.torproject.org/tpo/core/tor.git tor-0.4.9.18 5c3821948ec0b73c670decad8cfbd07302c56d25 80d995a0a2aed0224e3df2b79b3417ebef09de4c1d7151bd26c2ac9bee712474"
  "libevent https://github.com/libevent/libevent.git release-2.1.13-stable 79ddfb460847999b807cba76d04e73891f29c6ee db51ba83e7b55be04c4e49e2497f872bde679b947bb800898cdb4f7d978a7cc4"
  "zlib https://github.com/madler/zlib.git v1.4 99623ef7097352da7993ba614161fd6a311e046e c312884491310b367498cb504d8e1c07812edeabc13175ff2163e326ab553d9a"
  "zstd https://github.com/facebook/zstd.git v1.6.0 916e8e70b33317d469a41ee837e47317807815c8 716a71a0b1bec22568307fb551dff409c288503bbf1b857727d8dba8230b3a12"
  "tor-browser-build https://gitlab.torproject.org/tpo/applications/tor-browser-build.git $TOR_BUILD_TAG 5127bbe64dd531145c1fdd8fa1d40b9e1ef2deca cd146a8bbb0cffed34aa59c77139d86d51784bcf26407c9862e01b3b8aaf269d"
)
