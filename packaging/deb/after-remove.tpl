#!/bin/sh

case "$1" in
  remove|purge) ;;
  *) exit 0 ;;
esac

rm -f '/etc/apt/sources.list.d/phoenician-chat.sources'

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}-desktop'

if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_DEST"
fi
