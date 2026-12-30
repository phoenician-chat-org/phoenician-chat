#!/usr/bin/env bash
# Usage: scripts/package-upstream-source.sh [DIST_DIR]   (the source of the bundled libsimplex: simplex-chat + its pinned git dependencies, from the deps-mirror releases in scripts/upstream-sources.txt)
set -euo pipefail

NOT_IN_LIBSIMPLEX=(website blog images media-logos fastlane apps/ios apps/multiplatform)

root=$(cd "$(dirname "$0")/.." && pwd)
dist=${1:-$root/dist}
source "$root/lib/phoenician-chat-engine/scripts/deps.sh"
source "$root/scripts/libsimplex-pin.sh"
name="simplex-chat-$SIMPLEX_TAG-source"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$dist" "$work/out/$name/deps"

fail() {
  echo "package-upstream-source: $1" >&2
  exit 1
}

folder_of() {
  printf %s "$1" | sed -E 's#^https://github\.com/##; s#\.git$##; s#/#-#'
}

mapfile -t lines < <(sed 's/\r$//' "$root/scripts/upstream-sources.txt" | grep -v '^[[:space:]]*$')
[ ${#lines[@]} -gt 0 ] || fail "scripts/upstream-sources.txt is empty"
read -r first_dep upstream first_commit first_sum _ <<<"${lines[0]}"
[ "$first_dep" = simplex-chat ] && [ "$first_commit" = "$SIMPLEX_COMMIT" ] ||
  fail "the first line of scripts/upstream-sources.txt must be simplex-chat at $SIMPLEX_COMMIT (scripts/libsimplex-pin.sh)"

simplex_tar=$(deps_fetch src-simplex-chat "$SIMPLEX_COMMIT" "simplex-chat-$SIMPLEX_COMMIT.tar" "$first_sum")
excludes=()
for p in "${NOT_IN_LIBSIMPLEX[@]}"; do excludes+=("--exclude=$p"); done
tar -x -C "$work/out/$name" --anchored "${excludes[@]}" -f "$simplex_tar"

derived=$(awk '/^source-repository-package/{loc="";tag=""} /^ *location:/{loc=$2} /^ *tag:/{tag=$2; print loc, tag}' \
  "$work/out/$name/cabal.project" | LC_ALL=C sort -u)
listed=$(for line in "${lines[@]:1}"; do
  read -r _ url commit _ <<<"$line"
  printf '%s %s\n' "$url" "$commit"
done | LC_ALL=C sort -u)
if [ "$derived" != "$listed" ]; then
  echo "package-upstream-source: cabal.project at $SIMPLEX_COMMIT and scripts/upstream-sources.txt name different dependencies (< cabal.project, > the file):" >&2
  diff <(printf '%s\n' "$derived") <(printf '%s\n' "$listed") | grep '^[<>]' >&2 || true
  exit 1
fi

manifest="$work/out/$name/deps/SOURCES"
printf 'simplex-chat %s %s %s\n' "$SIMPLEX_TAG" "$upstream" "$SIMPLEX_COMMIT" >"$manifest"
for line in "${lines[@]:1}"; do
  read -r dep url commit sum _ <<<"$line"
  folder=$(folder_of "$url")
  [ "$dep" = "${folder,,}" ] || fail "$dep in scripts/upstream-sources.txt should be ${folder,,}, from $url"
  dep_tar=$(deps_fetch "src-$dep" "$commit" "$dep-$commit.tar" "$sum")
  mkdir -p "$work/out/$name/deps/$folder"
  tar -x -C "$work/out/$name/deps/$folder" -f "$dep_tar"
  printf '%s %s %s\n' "$folder" "$url" "$commit" >>"$manifest"
done

epoch=$(deps_tar_mtime "$simplex_tar")
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$epoch" -C "$work/out" -cf - "$name" | gzip -9 -n >"$dist/$name.tar.gz"
echo "$name.tar.gz ($(du -h "$dist/$name.tar.gz" | cut -f1), $(wc -l <"$manifest") repositories)"
