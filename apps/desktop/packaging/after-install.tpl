#!/bin/bash

# electron-builder 26.18.1's after-install.tpl, followed by Tachiai's package
# repository subscription (#873). tests/packaging.test.mjs checks that the
# stock part still matches the installed electron-builder.

if type update-alternatives >/dev/null 2>&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi

# Check if user namespaces are supported by the kernel and working with a quick test:
if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # Use SUID chrome-sandbox only on systems without user namespaces:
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

# Install apparmor profile. (Ubuntu 24+)
# First check if the version of AppArmor running on the device supports our profile.
# This is in order to keep backwards compatibility with Ubuntu 22.04 which does not support abi/4.0.
# In that case, we just skip installing the profile since the app runs fine without it on 22.04.
#
# Those apparmor_parser flags are akin to performing a dry run of loading a profile.
# https://wiki.debian.org/AppArmor/HowToUse#Dumping_profiles
#
# Unfortunately, at the moment AppArmor doesn't have a good story for backwards compatibility.
# https://askubuntu.com/questions/1517272/writing-a-backwards-compatible-apparmor-profile
if apparmor_status --enabled > /dev/null 2>&1; then
  APPARMOR_PROFILE_SOURCE='/opt/${sanitizedProductName}/resources/apparmor-profile'
  APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}'
  if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"

    # Updating the current AppArmor profile is not possible and probably not meaningful in a chroot'ed environment.
    # Use cases are for example environments where images for clients are maintained.
    # There, AppArmor might correctly be installed, but live updating makes no sense.
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      # Extra flags taken from dh_apparmor:
      # > By using '-W -T' we ensure that any abstraction updates are also pulled in.
      # https://wiki.debian.org/AppArmor/Contribute/FirstTimeProfileImport
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
    fi
  else
    echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
  fi
fi

# Tachiai's package repository (#873): subscribe this system to the signed
# APT or DNF repository, so updates arrive through its software updates. The
# package ships the repository's address and public key; the file written here
# is rewritten on every install and upgrade and removed with the package.
REPOSITORY_DIR='/opt/${sanitizedProductName}/resources/package-repository'
REPOSITORY_KEY="$REPOSITORY_DIR/tachiai-archive-keyring.asc"
if [ -f "$REPOSITORY_DIR/url" ] && [ -f "$REPOSITORY_KEY" ]; then
  REPOSITORY_URL="$(head -n 1 "$REPOSITORY_DIR/url")"
  case "$(cat '/opt/${sanitizedProductName}/resources/package-type' 2>/dev/null)" in
    deb)
      if [ -d /etc/apt/sources.list.d ]; then
        cat > '/etc/apt/sources.list.d/${executable}.sources' <<EOF
# Tachiai's package repository. The tachiai package writes this file and
# removes it when the package is removed.
Types: deb
URIs: $REPOSITORY_URL/apt
Suites: prerelease
Components: main
Architectures: amd64
Signed-By: $REPOSITORY_KEY
EOF
      fi
      ;;
    rpm)
      if [ -d /etc/yum.repos.d ]; then
        cat > '/etc/yum.repos.d/${executable}.repo' <<EOF
# Tachiai's package repository. The tachiai package writes this file and
# removes it when the package is removed.
[${executable}]
name=Tachiai
baseurl=$REPOSITORY_URL/rpm
enabled=1
skip_if_unavailable=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=file://$REPOSITORY_KEY
EOF
      fi
      if [ -d /etc/zypp/repos.d ]; then
        cat > '/etc/zypp/repos.d/${executable}.repo' <<EOF
# Tachiai's package repository. The tachiai package writes this file and
# removes it when the package is removed.
[${executable}]
name=Tachiai
type=rpm-md
baseurl=$REPOSITORY_URL/rpm
enabled=1
autorefresh=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=file://$REPOSITORY_KEY
EOF
      fi
      ;;
  esac
fi
