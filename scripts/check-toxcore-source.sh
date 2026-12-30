#!/usr/bin/env bash
# Usage: scripts/check-toxcore-source.sh [DIST_DIR] [TOXCORE_DIR]   (is the c-toxcore source archive in DIST_DIR the code in TOXCORE_DIR, by default the one the Tox addon is built from: by commit in a git checkout, else file by file)
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
dist=$(cd "${1:-$root/dist}" && pwd)
toxcore=$(cd "${2:-$root/lib/tox-phoenician/lib/c-toxcore}" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() { echo "check-toxcore-source: $*" >&2; exit 1; }

shopt -s nullglob
archives=("$dist"/c-toxcore-*-source.tar.gz)
[ ${#archives[@]} -gt 0 ] || fail "no c-toxcore source archive in $dist: run npm run package:toxcore-source"
[ ${#archives[@]} -eq 1 ] || fail "more than one c-toxcore source archive in $dist"
archive=${archives[0]}
name=$(basename "$archive" .tar.gz)
tar -xzf "$archive" -C "$work" --no-same-owner
[ -f "$work/$name/SOURCES" ] || fail "$name.tar.gz has no $name/SOURCES"

entry=$(grep -E '^c-toxcore https://github\.com/TokTok/c-toxcore [^ ]+ [0-9a-f]{40}$' "$work/$name/SOURCES") || fail "SOURCES names no c-toxcore commit"
read -r _ _ tag commit <<<"$entry"
[ "$name" = "c-toxcore-$tag-source" ] || fail "$name.tar.gz holds $tag"
[ -f "$work/$name/third_party/cmp/cmp.c" ] || fail "$name.tar.gz lacks third_party/cmp"

if [ -e "$toxcore/.git" ]; then
  [ "$(git -C "$toxcore" rev-parse HEAD)" = "$commit" ] && [ "$(git -C "$toxcore" describe --tags --exact-match HEAD)" = "$tag" ] ||
    fail "$name.tar.gz is not the commit the Tox addon was built from"
  echo "c-toxcore source: $tag at $commit, the checkout's commit: ok"
else
  different=$(LC_ALL=C diff -rq "$toxcore" "$work/$name" 2>&1 | grep -vF "Only in $work/$name" || true)
  [ -z "$different" ] || fail "$name.tar.gz is not the code the Tox addon was built from:"$'\n'"$different"
  echo "c-toxcore source: $tag, the same files as $toxcore: ok"
fi
