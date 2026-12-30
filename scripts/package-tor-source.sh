#!/usr/bin/env bash
# Usage: scripts/package-tor-source.sh [DIST_DIR]   (the source of the bundled tor: tor, the libraries built into it and the Tor Project's build recipe, at the pins in scripts/tor-pin.sh, from the deps-mirror)
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
source "$root/lib/phoenician-chat-engine/scripts/deps.sh"
source "$root/scripts/tor-pin.sh"
dist=${1:-$root/dist}
name="tor-expert-bundle-$TOR_BROWSER_VERSION-source"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$dist" "$work/out/$name"

for tool in tar gzip sha256sum; do
  command -v "$tool" >/dev/null || { echo "package-tor-source: $tool is required" >&2; exit 1; }
done

manifest="$work/out/$name/SOURCES"
printf 'Tor Expert Bundle %s, built by the Tor Project from tor-browser-build at %s\n' "$TOR_BROWSER_VERSION" "$TOR_BUILD_TAG" >"$manifest"

epoch=
for entry in "${TOR_SOURCES[@]}"; do
  read -r dep url ref commit sum <<<"$entry"
  src_tar=$(deps_fetch "src-$dep" "$commit" "$dep-$commit.tar" "$sum")
  mkdir -p "$work/out/$name/$dep"
  tar -x -C "$work/out/$name/$dep" -f "$src_tar"
  printf '%s %s %s %s\n' "$dep" "$url" "$ref" "$commit" >>"$manifest"
  [ "$dep" != tor ] || epoch=$(deps_tar_mtime "$src_tar")
done
[ -n "$epoch" ] || { echo "package-tor-source: TOR_SOURCES has no tor entry" >&2; exit 1; }

openssl_tar=$(deps_fetch openssl "$TOR_OPENSSL_VERSION" "$TOR_OPENSSL_FILE" "$TOR_OPENSSL_SHA256")
mkdir -p "$work/out/$name/openssl"
tar -xzf "$openssl_tar" -C "$work/out/$name/openssl" --strip-components=1 --no-same-owner
printf 'openssl %s sha256:%s\n' "$TOR_OPENSSL_URL" "$TOR_OPENSSL_SHA256" >>"$manifest"

tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$epoch" -C "$work/out" -cf - "$name" | gzip -9 -n >"$dist/$name.tar.gz"
echo "$name.tar.gz ($(du -h "$dist/$name.tar.gz" | cut -f1), $(($(wc -l <"$manifest") - 1)) sources)"
