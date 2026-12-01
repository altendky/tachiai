#!/bin/bash

# electron-builder 26.18.1's after-remove.tpl, run only for a real removal,
# followed by removing the package repository subscription (#873).
# tests/packaging.test.mjs checks that the stock part still matches the
# installed electron-builder.
#
# Upgrades run the old package's removal script too: rpm runs it after the
# new package's install script (with $1 of 1 or more), deb with "upgrade".
# Without this guard an rpm upgrade would remove the link, AppArmor profile
# and repository subscription the new package had just installed.
case "$1" in
  upgrade | failed-upgrade | abort-install | abort-upgrade | disappear | [1-9]*) exit 0 ;;
esac

# Delete the link to the binary
# update-alternatives --remove <name> <path>: 'path' must be the registered alternative binary,
# not the generic symlink — see https://man7.org/linux/man-pages/man1/update-alternatives.1.html
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'

# Remove and unload apparmor profile.
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  # Unload the profile from the running kernel before deleting the file so the
  # policy is not left enforced until the next reboot.  Mirror the chroot guard
  # used in the after-install script — live AppArmor operations are not
  # meaningful inside a chroot.
  # https://wiki.debian.org/AppArmor/HowToUse
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_DEST"
fi

# Tachiai's package repository subscription, written by the install script.
rm -f '/etc/apt/sources.list.d/${executable}.sources' '/etc/yum.repos.d/${executable}.repo' '/etc/zypp/repos.d/${executable}.repo'
