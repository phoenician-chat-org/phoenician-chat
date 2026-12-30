#!/bin/sh

if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}' || true
fi
if [ "$(readlink '/usr/bin/${executable}')" != '/opt/${sanitizedProductName}/${executable}' ]; then
    ln -sfn '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}' || exit 1
fi

if ! { [ -L /proc/self/ns/user ] && unshare --user true; }; then
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

APT_SOURCE='/etc/apt/sources.list.d/phoenician-chat.sources'
if [ -d '/etc/apt/sources.list.d' ] && ! [ -e "$APT_SOURCE" ] && ! [ -L "$APT_SOURCE" ]; then
  { cat > "$APT_SOURCE.dpkg-new" <<'EOF' && chmod 0644 "$APT_SOURCE.dpkg-new" && sync "$APT_SOURCE.dpkg-new" && mv -f "$APT_SOURCE.dpkg-new" "$APT_SOURCE"; } || rm -f "$APT_SOURCE.dpkg-new"
Types: deb
URIs: https://phoenician.chat/downloads/apt
Suites: stable
Components: main
Architectures: amd64
Signed-By: /usr/share/keyrings/phoenician-chat.asc
EOF
fi

OLD_APPARMOR_PROFILE='/etc/apparmor.d/${executable}'
if [ -f "$OLD_APPARMOR_PROFILE" ]; then
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$OLD_APPARMOR_PROFILE" || true
    fi
  fi
  rm -f "$OLD_APPARMOR_PROFILE"
fi

if apparmor_status --enabled > /dev/null 2>&1; then
  APPARMOR_PROFILE_SOURCE='/opt/${sanitizedProductName}/resources/apparmor-profile'
  APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}-desktop'
  if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"

    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
    fi
  else
    echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
  fi
fi
