#!/usr/bin/env bash
# Runs a command against its own virtual X display, so Electron and headed
# browser tests never open windows on the desktop. Xvfb comes from PATH (for
# example an OS package) or from this repository's mise tools.
# TACHIAI_HEADED=1 runs the command on the current display instead. Other
# operating systems have no X display to replace, so the command runs as is.
set -euo pipefail

if [[ $# -eq 0 ]]; then
  echo "usage: $0 command [args...]" >&2
  exit 2
fi
if [[ ${TACHIAI_HEADED:-} == 1 || $(uname -s) != Linux ]]; then
  exec "$@"
fi

xvfb=$(command -v Xvfb || mise which Xvfb 2>/dev/null || true)
if [[ -z $xvfb ]]; then
  echo "Xvfb not found: run 'mise install', install it from the OS, or set TACHIAI_HEADED=1." >&2
  exit 1
fi

state=$(mktemp -d "${TMPDIR:-/tmp}/tachiai-xvfb.XXXXXXXXXX")
pid=
cleanup() {
  if [[ -n $pid ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$state"
}
trap cleanup EXIT

# -displayfd picks a free display and writes its number once it is ready.
"$xvfb" -displayfd 3 -screen 0 1280x800x24 -nolisten tcp 3>"$state/display" 2>"$state/log" &
pid=$!
for _ in $(seq 100); do
  [[ -s $state/display ]] && break
  if ! kill -0 "$pid" 2>/dev/null; then
    cat "$state/log" >&2
    echo "Xvfb exited before it was ready." >&2
    exit 1
  fi
  sleep 0.1
done
if [[ ! -s $state/display ]]; then
  echo "Xvfb did not report a display." >&2
  exit 1
fi
display=$(tr -d '[:space:]' <"$state/display")

status=0
# Electron picks Wayland from XDG_SESSION_TYPE even without WAYLAND_DISPLAY.
env -u WAYLAND_DISPLAY -u XDG_SESSION_TYPE -u ELECTRON_OZONE_PLATFORM_HINT DISPLAY=":$display" "$@" || status=$?
exit "$status"
