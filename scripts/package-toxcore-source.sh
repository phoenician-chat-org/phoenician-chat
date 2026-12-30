#!/usr/bin/env bash
# Usage: scripts/package-toxcore-source.sh [DIST_DIR]   (the source of the c-toxcore built into the Tox addon, with its cmp submodule, at the pinned tag; TOXCORE_DIR overrides the checkout)
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
toxcore=${TOXCORE_DIR:-$root/lib/tox-phoenician/lib/c-toxcore}
toxcore_url=https://github.com/TokTok/c-toxcore
dist=${1:-$root/dist}

for tool in git tar gzip; do
  command -v "$tool" >/dev/null || { echo "package-toxcore-source: $tool is required" >&2; exit 1; }
done

fail() { echo "package-toxcore-source: $*" >&2; exit 1; }
[ -e "$toxcore/.git" ] || fail "$toxcore is not a git checkout (git submodule update --init --recursive; from an unpacked source archive, set TOXCORE_DIR to a clone as BUILDING.md says)"
[ -e "$toxcore/third_party/cmp/.git" ] || fail "$toxcore/third_party/cmp is not checked out (git submodule update --init --recursive)"
tag=$(git -C "$toxcore" describe --tags --exact-match HEAD 2>/dev/null) || fail "$toxcore is not checked out at a tag"
[ -z "$(git -C "$toxcore" -c core.filemode=false -c core.autocrlf=true status --porcelain)" ] || fail "$toxcore has changes that are not committed"
commit=$(git -C "$toxcore" rev-parse HEAD)
cmp_commit=$(git -C "$toxcore" rev-parse HEAD:third_party/cmp)
cmp_url=$(git -C "$toxcore" config -f .gitmodules submodule.third_party/cmp.url)
cmp_ref=$(git -C "$toxcore/third_party/cmp" describe --tags --always "$cmp_commit")
epoch=$(git -C "$toxcore" log -1 --format=%ct "$commit")

name="c-toxcore-$tag-source"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$dist" "$work/out"

git -C "$toxcore" archive --format=tar --prefix="$name/" "$commit" | tar -x -C "$work/out"
git -C "$toxcore/third_party/cmp" archive --format=tar --prefix="$name/third_party/cmp/" "$cmp_commit" | tar -x -C "$work/out"
printf 'c-toxcore %s %s %s\ncmp %s %s %s\n' "$toxcore_url" "$tag" "$commit" "$cmp_url" "$cmp_ref" "$cmp_commit" >"$work/out/$name/SOURCES"

tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$epoch" -C "$work/out" -cf - "$name" | gzip -9 -n >"$dist/$name.tar.gz"
echo "$name.tar.gz ($(du -h "$dist/$name.tar.gz" | cut -f1))"
