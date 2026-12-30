#!/usr/bin/env bash
# Usage: scripts/check-linux-packages.sh [DIST_DIR]
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
dist=$(cd "${1:-$root/dist}" && pwd)
version=$(node -p "require('$root/package.json').version")
tox="$root/lib/tox-phoenician"
simplex="$root/lib/simplex-phoenician"
libsimplex=lib/simplex-phoenician/build/libsimplex
legal=(LICENSE COPYRIGHT THIRD-PARTY-NOTICES.md NotoSansPhoenician-OFL.txt)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

check_modes() { node "$root/scripts/package-modes.mjs" "$1"; }

check_deb_replaces_open_install() {
  command -v fakeroot >/dev/null || { echo "deb: the upgrade check needs fakeroot (apt install fakeroot)"; exit 1; }
  local new=$1 old="$work/old" name=phoenician before target loose
  mkdir -p "$old/DEBIAN" "$old/opt/Phoenician/resources" "$old/etc"
  printf 'Package: %s\nVersion: 1.0.0\nArchitecture: amd64\nMaintainer: test\nDescription: test\n' "$name" >"$old/DEBIAN/control"
  echo /etc/phoenician-test >"$old/DEBIAN/conffiles"
  echo test >"$old/etc/phoenician-test"
  echo old >"$old/opt/Phoenician/resources/app.asar"
  chmod -R 0777 "$old/opt/Phoenician"
  dpkg-deb --root-owner-group -b "$old" "$work/old.deb" >/dev/null
  for before in upgrade remove purge; do
    target="$work/replace-$before"
    mkdir -p "$target/var/lib/dpkg/info" "$target/var/lib/dpkg/updates"
    touch "$target/var/lib/dpkg/status"
    dpkg_in "$target" --install "$work/old.deb"
    touch "$target/opt/Phoenician/resources/planted"
    [ "$before" = upgrade ] || dpkg_in "$target" "--$before" "$name"
    [ -e "$target/opt/Phoenician/resources/planted" ] || { echo "deb: the $before test lost its planted file too early"; exit 1; }
    dpkg_in "$target" --unpack "$new"
    loose=$(find "$target/opt" -perm /022 ! -type l)
    [ -z "$loose" ] || { echo "deb: after 1.0.0 and $before, other users can write to:"; echo "$loose"; exit 1; }
    [ ! -e "$target/opt/Phoenician/resources/planted" ] || { echo "deb: after 1.0.0 and $before, a planted file stays"; exit 1; }
    [ "$(readlink "$target/usr/bin/phoenician-chat")" = /opt/Phoenician/phoenician-chat ] || { echo "deb: after 1.0.0 and $before, the command link is missing"; exit 1; }
    ! dpkg-query --admindir="$target/var/lib/dpkg" -W -f '${db:Status-Status}' "$name" 2>/dev/null | grep -qx installed ||
      { echo "deb: after 1.0.0 and $before, $name is still installed"; exit 1; }
    [ "$(ls -A "$target/opt")" = Phoenician ] || { echo "deb: after 1.0.0 and $before, /opt holds leftovers"; exit 1; }
  done
  echo "deb over a world-writable 1.0.0 (upgrade, remove, purge): ok"
}

dpkg_in() {
  local target=$1
  shift
  PATH="$PATH:/usr/sbin:/sbin" fakeroot dpkg --root="$target" --force-not-root --force-script-chrootless --force-depends --log=/dev/null "$@" >/dev/null 2>"$work/dpkg.log" ||
    { echo "deb: dpkg $1 failed:"; cat "$work/dpkg.log"; exit 1; }
}

check_appimage_directory_modes() {
  command -v unsquashfs >/dev/null || { echo "AppImage directory modes: not checked (no unsquashfs)"; return; }
  unsquashfs -lls -o "$("$1" --appimage-offset)" "$1" | grep -E '^[-dl][-rwxsStT]{9} ' | check_modes "AppImage image"
}

step() { printf '\n== %s\n' "$*"; }

check_bundle() {
  local where=$1 dir=$2
  local unresolved
  unresolved=$(cd "$dir/$libsimplex" && LD_LIBRARY_PATH='' ldd libsimplex.so | grep -E 'not found' || true)
  [ -z "$unresolved" ] || { echo "$where: unresolved libraries:"; echo "$unresolved"; exit 1; }
  cmp -s "$root/$libsimplex/SOURCE" "$dir/$libsimplex/SOURCE" || { echo "$where: libsimplex/SOURCE missing or different"; exit 1; }
  [ "$(find "$dir/$libsimplex" -maxdepth 1 -type f | wc -l)" -eq "$(find "$root/$libsimplex" -maxdepth 1 -type f | wc -l)" ] || { echo "$where: libsimplex/ is incomplete"; exit 1; }
  echo "libsimplex bundle: ok"
}

check_tor() {
  local where=$1 dir=$2/build/tor f unresolved
  for f in tor lyrebird; do
    [ -x "$dir/$f" ] || { echo "$where: build/tor/$f missing or not executable"; exit 1; }
  done
  for f in tor lyrebird libcrypto.so.3 libssl.so.3 libevent-2.1.so.7 SOURCE; do
    cmp -s "$root/build/tor/$f" "$dir/$f" || { echo "$where: build/tor/$f missing or different from the fetched bundle"; exit 1; }
  done
  for f in tor.txt openssl.txt libevent.txt lyrebird.txt; do
    cmp -s "$root/build/tor/docs/$f" "$dir/docs/$f" || { echo "$where: build/tor/docs/$f missing or different"; exit 1; }
  done
  unresolved=$(cd "$dir" && LD_LIBRARY_PATH=. ldd tor | grep -E 'not found' || true)
  [ -z "$unresolved" ] || { echo "$where: tor has unresolved libraries:"; echo "$unresolved"; exit 1; }
  node "$root/scripts/tor-verify-config.mjs" "$dir" "$work/tor-config-$where"
  echo "tor bundle: ok"
}

check_install_marker() {
  local where=$1 app=$2 want=$3 got
  mkdir "$work/package-json-$where"
  (cd "$work/package-json-$where" && "$asar" extract-file "$app/resources/app.asar" package.json)
  got=$(node -p "require('$work/package-json-$where/package.json').phoenicianInstall ?? 'none'")
  [ "$got" = "$want" ] || { echo "$where: phoenicianInstall is $got, not $want"; exit 1; }
  echo "install marker ($want): ok"
}

check_deb_apt_source() {
  local package=$1 keyring=./usr/share/keyrings/phoenician-chat.asc script template
  dpkg-deb -c "$package" | grep -E "^-rw-r--r-- (root|0)/(root|0) .* $keyring\$" >/dev/null || { echo "deb: $keyring is missing, or not root's with mode 0644"; exit 1; }
  dpkg-deb --fsys-tarfile "$package" | tar -xO "$keyring" | cmp -s - "$root/keys/apt-repo.asc" || { echo "deb: $keyring differs from keys/apt-repo.asc"; exit 1; }
  for script in postinst:after-install postrm:after-remove; do
    template="$root/packaging/deb/${script#*:}.tpl"
    sed -e 's/${executable}/phoenician-chat/g' -e 's/${sanitizedProductName}/Phoenician/g' "$template" |
      cmp -s - <(dpkg-deb -I "$package" "${script%:*}") || { echo "deb: the ${script%:*} that handles the apt source is not $template"; exit 1; }
  done
  echo "deb apt keyring and maintainer scripts: ok"
}

check_electron_app() {
  local where=$1 app=$2
  local unexpected fuses want unpacked electron_run run status
  for f in "${legal[@]}" LICENSE.electron.txt LICENSES.chromium.html; do
    [ -f "$app/$f" ] || { echo "$where: $f missing"; exit 1; }
  done
  for f in "${legal[@]}"; do
    cmp -s "$root/$f" "$app/$f" || { echo "$where: $f differs from the checkout"; exit 1; }
  done
  echo "license and notices: ok"

  engine='lib/phoenician-chat-engine'
  core='lib/phoenician-chat-engine/lib/phoenician-core'
  driver_dirs='lib/(tox|simplex)-phoenician'
  unexpected=$("$asar" list "$app/resources/app.asar" | grep -Ev "^/(build|lib|$engine|$engine/lib|$core|$driver_dirs|$driver_dirs/(lib|build)|$driver_dirs/$engine|$driver_dirs/$engine/lib|$driver_dirs/$core)\$|^/(desktop|src|$engine/(desktop|src)|$core/(js|node|css|fonts)|$driver_dirs/src|$driver_dirs/$core/(js|node)|$driver_dirs/build/(tox|simplex)\\.node|$driver_dirs/build/libsimplex|build/tor|package\\.json|LICENSE)(/|\$)" || true)
  if [ -n "$unexpected" ]; then
    echo "unexpected files in app.asar:"; echo "$unexpected"; exit 1
  fi
  "$asar" list "$app/resources/app.asar" | grep -x "/LICENSE" >/dev/null || { echo "app.asar has no LICENSE for the About window"; exit 1; }
  echo "app.asar file list: ok"

  fuses=$(npx --no-install @electron/fuses read --app "$app/phoenician-chat")
  for want in 'RunAsNode is Disabled' 'EnableNodeOptionsEnvironmentVariable is Disabled' \
              'EnableNodeCliInspectArguments is Disabled' 'OnlyLoadAppFromAsar is Enabled' \
              'GrantFileProtocolExtraPrivileges is Disabled'; do
    grep -qF "$want" <<<"$fuses" || { echo "fuse check failed: want '$want'"; echo "$fuses"; exit 1; }
  done
  echo "fuses: ok"

  unpacked="$app/resources/app.asar.unpacked"
  check_bundle "$where" "$unpacked"
  check_tor "$where" "$unpacked"
  node "$tox/scripts/smoke-package.mjs" --addon "$unpacked/lib/tox-phoenician/build/tox.node"
  node "$simplex/scripts/smoke-package.mjs" --addon "$unpacked/lib/simplex-phoenician/build/simplex.node"
  electron_run=(timeout 120 "$root/node_modules/.bin/electron" "$simplex/scripts/smoke-electron.mjs" "$unpacked/lib/simplex-phoenician/build/simplex.node")
  if [ -z "${DISPLAY:-}" ]; then electron_run=(xvfb-run -a "${electron_run[@]}"); fi
  "${electron_run[@]}" >"$work/electron-$where.log" 2>&1 || { echo "libsimplex failed inside Electron:"; cat "$work/electron-$where.log"; exit 1; }
  grep '^smoke-electron:' "$work/electron-$where.log"

  run=(timeout 20 "$app/phoenician-chat" "--data-dir=$work/data-$where")
  if [ -z "${DISPLAY:-}" ]; then run=(xvfb-run -a "${run[@]}"); fi
  set +e
  "${run[@]}" >"$work/app-$where.log" 2>&1
  status=$?
  set -e
  if [ "$status" -ne 124 ]; then
    echo "the app exited early (status $status):"; cat "$work/app-$where.log"; exit 1
  fi
  [ -d "$work/data-$where/slots" ] || { echo "the app ran but created no profile store"; cat "$work/app-$where.log"; exit 1; }
  echo "launch: still running after 20 s, data dir initialised: ok"
}

tarball="$dist/phoenician-chat-app-terminal-$version-linux-x64.tar.gz"
step "Terminal: $(basename "$tarball")"
tar -tvzf "$tarball" | check_modes Terminal
mkdir "$work/terminal"
tar -C "$work/terminal" -xzf "$tarball"
terminal="$work/terminal/phoenician-chat-app-terminal-$version-linux-x64"
"$terminal/phoenician-chat" --help >/dev/null 2>&1 || { echo "launcher --help failed"; "$terminal/phoenician-chat" --help; exit 1; }
echo "launcher --help: ok"
for f in "${legal[@]}"; do
  cmp -s "$root/$f" "$terminal/$f" || { echo "Terminal: $f missing or different"; exit 1; }
done
echo "license and notices: ok"
check_bundle Terminal "$terminal"
check_tor Terminal "$terminal"
node "$tox/scripts/smoke-package.mjs" --addon "$terminal/lib/tox-phoenician/build/tox.node" --js-root "$terminal/lib/tox-phoenician"
node "$simplex/scripts/smoke-package.mjs" --addon "$terminal/lib/simplex-phoenician/build/simplex.node" --js-root "$terminal/lib/simplex-phoenician"

appimage="$dist/phoenician-chat-app-$version-x86_64.AppImage"
step "AppImage: $(basename "$appimage")"
(cd "$work" && "$appimage" --appimage-extract >/dev/null)
app="$work/squashfs-root"
find "$app" -printf '%M %P\n' | check_modes AppImage
check_appimage_directory_modes "$appimage"
asar="$root/node_modules/.bin/asar"

entry="$app/phoenician-chat.desktop"
[ -f "$entry" ] || { echo "AppImage: phoenician-chat.desktop missing"; exit 1; }
exec_line=$(grep -m1 '^Exec=' "$entry" || true)
[ -n "$exec_line" ] || { echo "AppImage: phoenician-chat.desktop has no Exec line"; exit 1; }
case "$exec_line" in
  *--no-sandbox*) echo "AppImage: the desktop entry turns the sandbox off: $exec_line"; exit 1 ;;
esac
echo "desktop entry without --no-sandbox: ok"

check_electron_app AppImage "$app"
check_install_marker AppImage "$app" none

deb=$(ls "$dist"/phoenician-chat-app-*-amd64.deb 2>/dev/null | head -1 || true)
if [ -n "$deb" ]; then
  step "deb: $(basename "$deb")"
  [ "$(basename "$deb")" = "phoenician-chat-app-$version-amd64.deb" ] || { echo "deb: named for another version"; exit 1; }
  [ "$(dpkg-deb -f "$deb" Package)" = phoenician-chat ] || { echo "deb: the package is not named phoenician-chat"; exit 1; }
  for want in Conflicts Replaces; do
    [ "$(dpkg-deb -f "$deb" "$want")" = 'phoenician (<< 1.1.0)' ] || { echo "deb: $want is '$(dpkg-deb -f "$deb" "$want")'"; exit 1; }
  done
  [ -z "$(dpkg-deb -f "$deb" Provides)" ] || { echo "deb: it provides $(dpkg-deb -f "$deb" Provides)"; exit 1; }
  [ "$(dpkg-deb -f "$deb" Architecture)" = amd64 ] || { echo "deb: not amd64"; exit 1; }
  [ "$(dpkg-deb -f "$deb" Version)" = "$version" ] || { echo "deb: version $(dpkg-deb -f "$deb" Version), not $version"; exit 1; }
  dpkg-deb -c "$deb" | check_modes deb
  listing=$(dpkg-deb -c "$deb" | awk '{print $NF}')
  opt=./opt/Phoenician
  for want in "$opt/resources/app.asar" "$opt/resources/app.asar.unpacked/lib/tox-phoenician/build/tox.node" \
              "$opt/resources/app.asar.unpacked/lib/simplex-phoenician/build/simplex.node" \
              "$opt/resources/app.asar.unpacked/$libsimplex/libsimplex.so" "$opt/resources/app.asar.unpacked/build/tor/tor" \
              "$opt/resources/apparmor-profile" ./usr/share/applications/phoenician-chat.desktop \
              ./usr/share/icons/hicolor/512x512/apps/phoenician-chat.png ./usr/share/metainfo/chat.phoenician.app.metainfo.xml; do
    grep -qxF "$want" <<<"$listing" || { echo "deb: $want missing"; exit 1; }
  done
  dpkg-deb -c "$deb" | grep '^l.* \./usr/bin/phoenician-chat -> /opt/Phoenician/phoenician-chat$' >/dev/null ||
    { echo "deb: /usr/bin/phoenician-chat is not a packaged link to the app"; exit 1; }
  echo "deb file list and command link: ok"
  check_deb_apt_source "$deb"
  description=$(dpkg-deb -f "$deb" Description)
  synopsis=$(head -1 <<<"$description")
  extended=$(tail -n +2 <<<"$description" | sed 's/^ //')
  [ -n "$synopsis" ] || { echo "deb: the Description has no synopsis line"; exit 1; }
  [ -n "$extended" ] && [ "$extended" != "$synopsis" ] || { echo "deb: the long description is empty or repeats the synopsis"; exit 1; }
  echo "deb description, synopsis and long text: ok"
  grep -q 'userns,' <(dpkg-deb --fsys-tarfile "$deb" | tar -xO "$opt/resources/apparmor-profile") || { echo "deb: the AppArmor profile does not allow userns"; exit 1; }
  echo "AppArmor profile: ok"
  dpkg-deb -I "$deb" preinst | cmp -s - "$root/scripts/deb-preinst.sh" || { echo "deb: the preinst that clears a world-writable install is missing or different"; exit 1; }
  check_deb_replaces_open_install "$deb"
  bash "$root/scripts/check-deb-old-purge.sh" "$deb"
  mkdir "$work/deb"
  dpkg-deb -x "$deb" "$work/deb"
  deb_entry="$work/deb/usr/share/applications/phoenician-chat.desktop"
  grep -qx 'Exec=/opt/Phoenician/phoenician-chat %U' "$deb_entry" || { echo "deb: unexpected Exec line: $(grep -m1 '^Exec=' "$deb_entry")"; exit 1; }
  echo "deb desktop entry without --no-sandbox: ok"
  if command -v appstreamcli >/dev/null; then
    appstreamcli validate-tree --no-net "$work/deb" || { echo "deb: AppStream metainfo does not validate"; exit 1; }
    echo "deb AppStream metainfo: ok"
  else
    echo "deb AppStream metainfo: not validated (no appstreamcli)"
  fi
  check_electron_app deb "$work/deb/opt/Phoenician"
  check_install_marker deb "$work/deb/opt/Phoenician" apt
fi


source="$dist/phoenician-chat-app-$version-source.tar.gz"
step "Source: $(basename "$source"), the SimpleX Chat, tor and c-toxcore sources"
for required in lib/tox-phoenician/native/addon.c lib/tox-phoenician/lib/c-toxcore/LICENSE lib/simplex-phoenician/native/addon.c \
                lib/phoenician-chat-engine/src/engine/engine.js lib/phoenician-chat-engine/android/app/build.gradle.kts; do
  tar -tzf "$source" | grep -x "phoenician-chat-app-$version-source/$required" >/dev/null || { echo "source archive lacks $required"; exit 1; }
done
upstream=$(ls "$dist"/simplex-chat-v*-source.tar.gz)
tar -xzOf "$upstream" --wildcards '*/deps/SOURCES' | grep "^simplex-chat $(cut -d' ' -f1 "$root/$libsimplex/SOURCE") " >/dev/null ||
  { echo "the SimpleX Chat source is not the tag the bundled library came from"; exit 1; }
tor_source="$dist/tor-expert-bundle-$(cut -d' ' -f1 "$root/build/tor/SOURCE")-source.tar.gz"
[ -f "$tor_source" ] || { echo "no $(basename "$tor_source"): run npm run package:tor-source"; exit 1; }
tor_sources=$(tar -xzOf "$tor_source" --wildcards '*/SOURCES')
for dep in tor libevent zlib zstd tor-browser-build openssl; do
  grep -q "^$dep " <<<"$tor_sources" || { echo "the tor source archive lacks $dep"; exit 1; }
done
tar -tzf "$tor_source" | grep '/tor/src/ext/equix/src/equix\.c$' >/dev/null || { echo "the tor source archive lacks tor's Equi-X module"; exit 1; }
bash "$root/scripts/check-toxcore-source.sh" "$dist"
echo "source archives: ok"

step "all Linux package checks passed"
