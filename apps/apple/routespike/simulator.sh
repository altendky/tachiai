#!/usr/bin/env bash
# Runs the route spike's follow-up cases, then its by-ear case, on a booted
# Simulator and prints the readout, which carries states and counts only.
set -euo pipefail
udid="$1"
app="$(find "$HOME/Library/Developer/Xcode/DerivedData" -path '*Debug-iphonesimulator/Tachiai-iOS.app' -maxdepth 6 -type d | head -n 1)"
xcrun simctl install "$udid" "$app"
log="$(mktemp)"
for case in followup ear; do
  echo "##### $case"
  xcrun simctl launch --console --terminate-running-process "$udid" net.fstab.tachiai.ios \
    -tachiaiSpike route -tachiaiSpikeRouteCase "$case" > "$log" 2>&1 &
  launch=$!
  for _ in $(seq 1 1200); do
    if grep -qE 'matrix done|ear done|ear: failed' "$log" || ! kill -0 "$launch" 2> /dev/null; then break; fi
    sleep 1
  done
  grep 'TachiaiSpike route' "$log" | sed 's/^.*TachiaiSpike route //' || tail -n 50 "$log"
  xcrun simctl terminate "$udid" net.fstab.tachiai.ios || true
  wait "$launch" || true
done
