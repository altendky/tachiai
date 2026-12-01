#!/usr/bin/env bash
# Tests the desktop deb and rpm (#873) on an Ubuntu CI runner, which this
# script changes: it turns on Ubuntu's AppArmor user namespace restriction
# (the default on Ubuntu 24.04 and newer), installs, upgrades and purges the
# deb, and runs Docker. Not for a developer machine.
#
#   linux-packages.sh <installers> <upgrade-installers>
#
# <installers> holds tachiai-linux-amd64.deb, tachiai-linux-x86_64.rpm and
# linux-unpacked/; <upgrade-installers> holds the same packages at a newer
# version.
#
# - Without the deb, the restriction stops Chromium's sandbox: the unpacked
#   build fails to start. This shows the restriction is really on.
# - The deb installs and loads its AppArmor profile, survives an upgrade, and
#   runs with the namespace sandbox: the renderer is in another user namespace
#   and chrome-sandbox is not setuid. Purging removes the link and profile.
# - The rpm installs, upgrades and is removed in a Fedora container.
set -euo pipefail

installers=$(realpath "$1")
upgrade=$(realpath "$2")
deb=tachiai-linux-amd64.deb
rpm=tachiai-linux-x86_64.rpm
fedora_image='docker.io/library/fedora:45@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c'
profile=/etc/apparmor.d/tachiai
work=$(mktemp -d)
app_pid=

stop_app() {
  if [[ -n "$app_pid" ]]; then
    kill -TERM -- "-$app_pid" 2>/dev/null || true
    for _ in $(seq 50); do kill -0 -- "-$app_pid" 2>/dev/null || break; sleep 0.2; done
    kill -KILL -- "-$app_pid" 2>/dev/null || true
    app_pid=
  fi
}
cleanup() { stop_app; rm -rf "${work:?}"; }
trap cleanup EXIT

fail() { printf 'linux-packages: %s\n' "$*" >&2; exit 1; }

profile_loaded() { sudo grep -q '^tachiai (unconfined)$' /sys/kernel/security/apparmor/profiles; }

echo '== Restricting unprivileged user namespaces'
sudo sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=1
if unshare --user --map-root-user true 2>/dev/null; then
  fail 'unshare still works: the AppArmor restriction is not in effect'
fi

echo '== Without the package, the sandbox cannot start'
set +e
timeout 60 xvfb-run -a "$installers/linux-unpacked/tachiai" > "$work/unpacked.log" 2>&1
status=$?
set -e
if [[ $status -eq 0 || $status -eq 124 ]] || ! grep -qi sandbox "$work/unpacked.log"; then
  cat "$work/unpacked.log" >&2
  fail "the unpacked build did not fail on the sandbox (exit $status)"
fi

echo '== Installing and upgrading the deb'
sudo apt-get install --yes --no-install-recommends "$installers/$deb" > /dev/null
old=$(dpkg-query -W -f '${Version}' tachiai)
sudo apt-get install --yes --no-install-recommends "$upgrade/$deb" > /dev/null
new=$(dpkg-query -W -f '${Version}' tachiai)
[[ "$new" != "$old" ]] || fail "the upgrade left version $old installed"
sudo test -f "$profile" || fail "$profile is missing after the upgrade"
profile_loaded || fail 'the AppArmor profile is not loaded after the upgrade'
[[ "$(readlink -f /usr/bin/tachiai)" == /opt/Tachiai/tachiai ]] || fail '/usr/bin/tachiai is missing after the upgrade'
# Setuid would mean the helper sandbox, not the namespaces the profile allows.
[[ "$(stat -c %a /opt/Tachiai/chrome-sandbox)" == 755 ]] || fail 'chrome-sandbox is setuid'

echo '== The installed app runs with the namespace sandbox'
setsid xvfb-run -a /usr/bin/tachiai > "$work/app.log" 2>&1 &
app_pid=$!
main= renderer=
for _ in $(seq 120); do
  # The browser runs as /usr/bin/tachiai; its children re-execute /opt/Tachiai/tachiai.
  for pid in $(pgrep -f '^(/opt/Tachiai|/usr/bin)/tachiai( |$)' || true); do
    args=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null) || continue
    case "$args" in
      *--type=renderer*) renderer=$pid ;;
      *--type=*) ;;
      *) main=$pid ;;
    esac
  done
  [[ -n "$main" && -n "$renderer" ]] && break
  sleep 0.5
done
if [[ -z "$main" || -z "$renderer" ]]; then
  cat "$work/app.log" >&2
  fail 'the installed app did not start a renderer'
fi
label=$(cat "/proc/$main/attr/current")
[[ "$label" == 'tachiai (unconfined)' ]] || fail "the app runs under AppArmor label '$label', not its profile"
# A sandboxed renderer is not dumpable, so reading its namespace needs root.
if [[ "$(sudo readlink "/proc/$main/ns/user")" == "$(sudo readlink "/proc/$renderer/ns/user")" ]]; then
  fail 'the renderer shares the browser process user namespace'
fi
stop_app

echo '== Purging the deb'
sudo apt-get purge --yes tachiai > /dev/null
sudo test ! -e "$profile" || fail "$profile remains after purge"
if profile_loaded; then fail 'the AppArmor profile is still loaded after purge'; fi
[[ ! -e /usr/bin/tachiai ]] || fail '/usr/bin/tachiai remains after purge'

echo '== Installing, upgrading and removing the rpm (Fedora)'
docker run --rm -v "$installers:/old:ro" -v "$upgrade:/new:ro" "$fedora_image" bash -euo pipefail -c "
  dnf install --assumeyes --quiet /old/$rpm > /dev/null
  old=\$(rpm -q tachiai)
  dnf install --assumeyes --quiet /new/$rpm > /dev/null
  new=\$(rpm -q tachiai)
  [[ \"\$new\" != \"\$old\" ]] || { echo \"the upgrade left \$old installed\" >&2; exit 1; }
  [[ \"\$(readlink -f /usr/bin/tachiai)\" == /opt/Tachiai/tachiai ]] || { echo '/usr/bin/tachiai is missing after the upgrade' >&2; exit 1; }
  test -f /usr/share/applications/tachiai.desktop
  dnf remove --assumeyes --quiet tachiai > /dev/null
  [[ ! -e /usr/bin/tachiai ]] || { echo '/usr/bin/tachiai remains after removal' >&2; exit 1; }
"
echo 'linux-packages: ok'
