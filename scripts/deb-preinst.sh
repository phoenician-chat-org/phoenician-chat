#!/bin/sh
# Usage: dpkg runs this as the .deb's preinst (docs/DESIGN.md, "File modes")
set -e

opt="${DPKG_ROOT:-}/opt"
app="$opt/Phoenician"

changeable_by_others() {
  [ -n "$(find "$1" \( ! -user root -o -perm /022 ! -type l \) -print -quit)" ]
}

case "$1" in
  install|upgrade)
    if [ -d "$app" ] && [ ! -L "$app" ] && changeable_by_others "$app"; then
      root_only=$(mktemp -d "$opt/.phoenician-old.XXXXXX")
      mv "$app" "$root_only/"
      rm -rf "$root_only" || echo "phoenician-chat: could not remove all of the old $app; the rest is in $root_only" >&2
    fi
    ;;
esac
