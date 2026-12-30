# Usage: source scripts/deps.sh; path=$(deps_fetch <dep> <version> <file> <sha256>); epoch=$(deps_tar_mtime <tar>)

DEPS_REPO=${DEPS_REPO:-phoenician-chat-org/deps-mirror}
DEPS_CACHE=${PHOENICIAN_DEPS_CACHE:-$HOME/.cache/phoenician-deps}

deps_sha256_is() {
  [ "$(sha256sum < "$1" | cut -c1-64)" = "$2" ]
}

deps_fetch() (
  set -euo pipefail
  dep=$1 version=$2 file=$3 sum=$4
  tag="$dep-$version"
  refuse() {
    echo "deps: $1: $dep $version $file sha256 $sum (mirror it with: node scripts/deps-mirror.mjs add $dep $version)" >&2
    exit 1
  }
  [[ $sum =~ ^[0-9a-f]{64}$ ]] || refuse "not a sha256"
  [[ $file =~ ^[A-Za-z0-9._+-]+$ && $file != .* ]] || refuse "not a plain file name"
  cached="$DEPS_CACHE/$sum/$file"
  if [ -f "$cached" ] && deps_sha256_is "$cached" "$sum"; then
    echo "$cached"
    exit 0
  fi
  mkdir -p "$DEPS_CACHE"
  tmp=$(mktemp -d "$DEPS_CACHE/.fetch.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  if gh auth status --hostname github.com >/dev/null 2>&1; then
    gh release download "$tag" --repo "$DEPS_REPO" --pattern "$file" --dir "$tmp" >&2 || refuse "gh release download $tag failed"
  else
    curl -fL --retry 3 --proto =https -o "$tmp/$file" "https://github.com/$DEPS_REPO/releases/download/$tag/$file" >&2 || refuse "download of $tag failed"
  fi
  [ -f "$tmp/$file" ] || refuse "release $tag has no such file"
  deps_sha256_is "$tmp/$file" "$sum" || refuse "sha256 mismatch"
  mkdir -p "$DEPS_CACHE/$sum"
  mv -f "$tmp/$file" "$cached"
  echo "$cached"
)

deps_tar_mtime() (
  set -euo pipefail
  first=$(TZ=UTC tar -tv --full-time -f "$1" | sed -n 1p)
  read -r _ _ _ day time _ <<< "$first"
  [ -n "$time" ] || { echo "deps: no entries in $1" >&2; exit 1; }
  TZ=UTC date -d "$day $time" +%s
)
