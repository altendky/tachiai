#!/usr/bin/env bash
# The local desktop inspection build (#1207). Builds the unpackaged desktop
# app from this checkout and runs it on the user's own Tachiai profile, so
# saved routes and accounts decrypt, with DevTools and Chromium's remote
# debugging on 127.0.0.1. Never shipped: packaged builds ignore the switch.
# See apps/desktop/README.md (Local inspection build) and the approval in
# docs/src/project/security-and-privacy.md.
#
#   apps/desktop/scripts/inspect.sh [--port PORT] [--no-build] [--check]
#                                   [--profile DIR]
#
# --port     remote debugging port (default 9222), always on 127.0.0.1
# --no-build run the existing build
# --check    only run the start checks, then exit
# --profile  a scratch profile directory instead of the user's profile
set -euo pipefail

desktop="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repository="$(cd "$desktop/../.." && pwd)"
installed=/opt/Tachiai/tachiai
port=9222
build=1
check_only=0
profile=

fail() { echo "inspect: $*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case $1 in
    --port) port=${2:?--port needs a value}; shift 2 ;;
    --no-build) build=0; shift ;;
    --check) check_only=1; shift ;;
    --profile) profile=${2:?--profile needs a directory}; shift 2 ;;
    *) echo "usage: $0 [--port PORT] [--no-build] [--check] [--profile DIR]" >&2; exit 2 ;;
  esac
done

[[ $(uname -s) == Linux ]] || fail "only Linux is supported so far."
# Like Android's inspect variant, never in CI.
[[ -z ${CI:-} && -z ${GITHUB_ACTIONS:-} ]] || fail "refused under CI."
[[ $port =~ ^[1-9][0-9]{3,4}$ && $port -le 65535 ]] || fail "--port must be a port from 1024 to 65535."
# The installed app's profile: Electron's appData plus the product name.
real_profile="${XDG_CONFIG_HOME:-$HOME/.config}/Tachiai"
profile=${profile:-$real_profile}
mkdir -p "$profile"
profile="$(cd "$profile" && pwd)"

# Refuses while the installed app runs, while any process holds the
# profile's lock, or while something listens on the port.
checks() {
  local process exe lock owner host pid
  for process in /proc/[0-9]*; do
    exe=$(readlink "$process/exe" 2>/dev/null) || continue
    [[ $exe == "$installed" || $exe == "$installed (deleted)" ]] &&
      fail "the installed Tachiai is running (pid ${process#/proc/}). Quit it first."
  done
  lock="$profile/SingletonLock"
  if [[ -L $lock ]]; then
    owner=$(readlink "$lock")
    host=${owner%-*}
    pid=${owner##*-}
    if [[ $host != "$(hostname)" ]]; then
      fail "$lock names another host ($host). Quit Tachiai there first."
    elif [[ $pid =~ ^[0-9]+$ && -d /proc/$pid ]]; then
      fail "a Tachiai process (pid $pid) holds $profile. Quit it first."
    fi
  fi
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    fail "something already listens on 127.0.0.1:$port. Choose another --port."
  fi
}

checks
echo "inspect: no Tachiai holds $profile and port $port is free."
if [[ $check_only == 1 ]]; then exit 0; fi

if [[ $build == 1 ]]; then
  # As CI builds it: the interface (with the shared core), then the shell and
  # the route engine.
  [[ -d $repository/apps/web/node_modules ]] || npm ci --ignore-scripts --prefix "$repository/apps/web"
  npm run prepare:assets --prefix "$repository/apps/web"
  npm run build --prefix "$repository/apps/web"
  [[ -d $desktop/node_modules ]] || npm ci --prefix "$desktop"
  npm run build:sidecar --prefix "$desktop"
  npm run build --prefix "$desktop"
fi
# Electron downloads its binary on first use.
electron=$(realpath "$(cd "$desktop" && node -p "require('electron')")")
[[ -x $electron && -f $desktop/dist/main.js ]] || fail "no build found. Run without --no-build."

# Chromium's sandbox stays on. Where Ubuntu restricts user namespaces, this
# Electron needs either its setuid helper or an AppArmor profile like the one
# the deb installs for /opt/Tachiai/tachiai.
sandbox="$(dirname "$electron")/chrome-sandbox"
if [[ $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0) == 1 ]] &&
  [[ $(stat -c '%u %a' "$sandbox") != '0 4755' ]] &&
  ! grep -lsF "\"$electron\"" /etc/apparmor.d/* >/dev/null; then
  cat >&2 <<EOF
inspect: Chromium's sandbox cannot start here: this system restricts user
namespaces and $electron
has neither an AppArmor profile nor a setuid sandbox helper. Add a profile,
as the deb does for the installed app (see apps/desktop/README.md):

  printf '%s\n' 'abi <abi/4.0>,' 'include <tunables/global>' \\
    'profile tachiai-inspect "$electron" flags=(unconfined) {' '  userns,' '}' |
    sudo tee /etc/apparmor.d/tachiai-inspect >/dev/null
  sudo apparmor_parser --replace /etc/apparmor.d/tachiai-inspect

Never run it with --no-sandbox.
EOF
  exit 1
fi

# The app's identity is the installed app's (electron-builder.yml's
# extraMetadata): Electron names the profile directory and the OS keyring
# entry after productName. The staged package.json only points at this
# checkout's build; nothing tracked changes.
stage="$desktop/build/inspect"
mkdir -p "$stage"
version=$(cd "$desktop" && node -p "require('./package.json').version")
cat >"$stage/package.json" <<EOF
{
  "name": "tachiai",
  "productName": "Tachiai",
  "desktopName": "tachiai.desktop",
  "version": "$version-inspect",
  "private": true,
  "type": "module",
  "main": "../../dist/main.js"
}
EOF

# Time has passed while building.
checks

# Only this run's settings: no test or development override reaches the
# user's profile.
for name in $(compgen -e); do
  if [[ $name == TACHIAI_DESKTOP_* ]]; then unset "$name"; fi
done
unset ELECTRON_RUN_AS_NODE ELECTRON_DISABLE_SANDBOX ELECTRON_ENABLE_LOGGING NODE_OPTIONS
export TACHIAI_DESKTOP_INSPECT_PORT=$port
# Installed builds fetch ABEMA's pinned runtime files; so does this run.
export TACHIAI_DESKTOP_ABEMA_RUNTIME_FETCH=1
[[ $profile == "$real_profile" ]] || export TACHIAI_DESKTOP_USER_DATA=$profile
# Chromium writes the port it listens on into the profile; it goes when the
# run ends, also on Ctrl+C.
if [[ ! -e $profile/DevToolsActivePort ]]; then
  trap 'rm -f "$profile/DevToolsActivePort"' EXIT
fi
trap 'exit 130' INT TERM

cat <<EOF
inspect: starting Tachiai $version-inspect on $profile
inspect: DevTools: http://127.0.0.1:$port/json/list
inspect: watch with: node $desktop/scripts/inspect-watch.mjs --port $port
EOF
status=0
"$electron" "$stage" || status=$?
exit "$status"
