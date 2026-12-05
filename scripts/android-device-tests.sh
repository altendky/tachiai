#!/usr/bin/env bash
# Runs CI's Android device tests on the booted emulator (ci.yml,
# android-device). Environment: DEVICE (phone or tv), APKS, RESULTS and
# DEVICE_TEST_CLASSES.
#
# The emulator's adb transport can drop for a moment shortly after
# sys.boot_completed is set: a command then fails with "adb: failed to run
# abb_exec. Error: closed", "error: closed" or "device offline". Setup
# commands wait until the device is ready and stays ready, and retry a
# bounded number of times on those transport errors only. The
# instrumentation itself is never retried.
set -euo pipefail

: "${DEVICE:?}" "${APKS:?}" "${RESULTS:?}" "${DEVICE_TEST_CLASSES:?}"

READY_TIMEOUT_S=180
ATTEMPTS=4

# Whether the device answers, has finished booting and its package manager
# serves requests; otherwise names the check that failed. (The emulator runs
# with -no-boot-anim, so the boot animation's service never reports.)
not_ready=''
ready_once() {
  if [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" != 1 ]; then
    not_ready='sys.boot_completed is not 1'; return 1
  fi
  if ! adb shell cmd package path android 2>/dev/null | grep -q '^package:'; then
    not_ready='the package manager does not answer'; return 1
  fi
}

# Waits until the device is ready on three checks a second apart, so a
# transport that drops just after boot is waited out.
wait_ready() {
  local deadline=$((SECONDS + READY_TIMEOUT_S)) streak=0
  while [ "$streak" -lt 3 ]; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "Device not ready after ${READY_TIMEOUT_S}s: $not_ready." >&2
      return 1
    fi
    timeout 10 adb wait-for-device >/dev/null 2>&1 || true
    if ready_once; then streak=$((streak + 1)); else streak=0; fi
    sleep 1
  done
}

transport_error() {
  grep -qE 'failed to run abb_exec|error: closed|Error: closed|device offline|device .* not found|no devices/emulators found' <<<"$1"
}

# Runs an adb command, retrying only when its transport dropped.
adb_setup() {
  local attempt output status
  for attempt in $(seq 1 "$ATTEMPTS"); do
    status=0
    output=$(adb "$@" 2>&1) || status=$?
    printf '%s\n' "$output"
    if [ "$status" -eq 0 ]; then return 0; fi
    if ! transport_error "$output" || [ "$attempt" -eq "$ATTEMPTS" ]; then return "$status"; fi
    echo "adb transport error (attempt $attempt of $ATTEMPTS); waiting for the device again." >&2
    wait_ready
  done
}

wait_ready
adb_setup shell cmd uimode night yes
if [ "$DEVICE" = phone ]; then
  adb_setup shell cmd overlay enable-exclusive --user 0 --category com.android.internal.systemui.navbar.threebutton
fi
adb_setup install -r "$APKS/debug/app-debug.apk"
adb_setup install -r "$APKS/androidTest/debug/app-debug-androidTest.apk"

# The run passes only when the instrumentation reports OK.
adb shell am instrument -w -e class "$DEVICE_TEST_CLASSES" \
  net.fstab.tachiai.test/androidx.test.runner.AndroidJUnitRunner | tee "$RESULTS"
grep -q '^OK (' "$RESULTS"
