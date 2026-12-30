#!/usr/bin/env bash
# Usage: scripts/check-deb-old-purge.sh NEW_DEB   (after NEW_DEB replaced the 1.0.x package phoenician, does purging that one leave NEW_DEB's command link and AppArmor profile alone; needs npm ci, works in a temporary root)
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
new=$(realpath "$1")
templates="$root/node_modules/app-builder-lib/templates/linux"
old_name=phoenician
command=phoenician-chat
product=Phoenician

fail() { echo "deb: $*" >&2; exit 1; }
for tool in fakeroot dpkg dpkg-deb dpkg-query update-alternatives; do
  command -v "$tool" >/dev/null || fail "the purge check needs $tool"
done
[ -d "$templates" ] || fail "the purge check needs electron-builder's templates: run npm ci"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
target="$work/root"
stubs="$work/stubs"
calls="$work/calls"
link="$target/usr/bin/$command"
profile="$target/etc/apparmor.d/$command-desktop"
old_profile="$target/etc/apparmor.d/$command"

confine_to_target() {
  local script=$1 escaped
  sed -E "s#(^|[^A-Za-z0-9_./-])/(etc|opt|usr|var)\b#\1$target/\2#g" "$script" >"$script.confined"
  escaped=$(sed "s#$target/##g" "$script.confined" | grep -vE '^[[:space:]]*#' | grep -E '(^|[^A-Za-z0-9_.])/(bin|boot|etc|home|lib|opt|root|run|sbin|srv|sys|tmp|usr|var)\b' || true)
  [ -z "$escaped" ] || fail "$(basename "$script") would act outside the test root: $escaped"
  mv "$script.confined" "$script"
  chmod 0755 "$script"
}

electron_builder_script() {
  sed -e "s/\${executable}/$command/g" -e "s/\${sanitizedProductName}/$product/g" "$templates/$1" >"$2"
  ! grep -F '${executable}' "$2" && ! grep -F '${sanitizedProductName}' "$2" || fail "$1 has unfilled macros"
  confine_to_target "$2"
}

stub() {
  printf '#!/bin/sh\necho "%s $*" >>"%s"\n%s\n' "$1" "$calls" "${2:-}" >"$stubs/$1"
  chmod 0755 "$stubs/$1"
}

with_stubs() { env -u DPKG_ROOT PATH="$stubs:$PATH:/usr/sbin:/sbin" fakeroot "$@" >"$work/log" 2>&1 || { cat "$work/log" >&2; fail "failed: ${*: -2}"; }; }

in_target() { with_stubs dpkg --root="$target" --force-not-root --force-script-chrootless --force-depends --log=/dev/null "$@"; }

old_status() { dpkg-query --admindir="$target/var/lib/dpkg" -W -f '${db:Status-Status}' "$old_name" 2>/dev/null || true; }

mkdir -p "$stubs" "$target"/var/lib/dpkg/{info,updates,alternatives} "$target"/etc/{alternatives,apparmor.d} "$target/usr/bin"
touch "$target/var/lib/dpkg/status"
stub update-alternatives "unset DPKG_ROOT
exec '$(command -v update-alternatives)' --altdir '$target/etc/alternatives' --admindir '$target/var/lib/dpkg/alternatives' --log /dev/null \"\$@\""
for tool in apparmor_status apparmor_parser update-mime-database update-desktop-database unshare; do stub "$tool"; done

old="$work/old"
mkdir -p "$old/DEBIAN" "$old/opt/$product/resources"
printf 'Package: %s\nVersion: 1.0.1\nArchitecture: amd64\nMaintainer: test\nDescription: test\n' "$old_name" >"$old/DEBIAN/control"
touch "$old/opt/$product/$command" "$old/opt/$product/chrome-sandbox"
echo 'old profile' >"$old/opt/$product/resources/apparmor-profile"
electron_builder_script after-install.tpl "$old/DEBIAN/postinst"
electron_builder_script after-remove.tpl "$old/DEBIAN/postrm"
chmod -R u=rwX,go=rX "$old"
dpkg-deb --root-owner-group -b "$old" "$work/old.deb" >/dev/null

in_target --install "$work/old.deb"
[ "$(readlink "$link")" = "$target/etc/alternatives/$command" ] && [ -f "$old_profile" ] ||
  fail "the 1.0.x stand-in did not install its command link and AppArmor profile"

in_target --unpack "$new"
[ "$(old_status)" = config-files ] || fail "after the move, $old_name is '$(old_status)', so a purge would not run its postrm"
dpkg-deb -I "$new" postinst >"$work/postinst"
confine_to_target "$work/postinst"
with_stubs "$work/postinst" configure ''
[ -L "$link" ] || fail "after the move, the command link is missing"
[ -f "$profile" ] || fail "after the move, the AppArmor profile $command-desktop is missing"
[ ! -e "$old_profile" ] || fail "after the move, the 1.0.x AppArmor profile is still there"

link_target=$(readlink "$link")
cp "$profile" "$work/profile"
: >"$calls"
in_target --purge "$old_name"
grep "^update-alternatives --remove $command " "$calls" >/dev/null || fail "the purge did not run the 1.0.x postrm"
[ -z "$(old_status)" ] || [ "$(old_status)" = not-installed ] || fail "the purge left $old_name as '$(old_status)'"
[ "$(readlink "$link")" = "$link_target" ] || fail "purging $old_name took the command link"
cmp -s "$profile" "$work/profile" || fail "purging $old_name took the AppArmor profile"
! grep -F "$command-desktop" "$calls" || fail "purging $old_name unloaded the AppArmor profile"
echo "deb after purging the 1.0.x package: command link and AppArmor profile stay: ok"
