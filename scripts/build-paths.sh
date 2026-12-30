# Usage: source scripts/build-paths.sh; map_build_paths <dir>=<name>...; refuse_build_paths <file>...   (docs/DESIGN.md, "Build paths")

BUILD_PATHS=()

map_build_paths() {
  local pair dir name real flags=""
  for pair in "$@"; do
    dir=${pair%=*} name=${pair##*=}
    real=$(cd "$dir" && pwd -P)
    flags+=" -ffile-prefix-map=$dir=$name"
    BUILD_PATHS+=("$dir")
    if [ "$real" != "$dir" ]; then
      flags+=" -ffile-prefix-map=$real=$name"
      BUILD_PATHS+=("$real")
    fi
  done
  export CFLAGS="${flags# }" CXXFLAGS="${flags# }"
}

refuse_build_paths() {
  local file dir
  for file in "$@"; do
    [ -f "$file" ] || { echo "build-paths: no $file" >&2; return 1; }
    for dir in "${BUILD_PATHS[@]}"; do
      if grep -qaF -- "$dir/" "$file"; then
        echo "build-paths: $file holds the build path $dir" >&2
        return 1
      fi
    done
  done
}
