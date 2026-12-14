#!/usr/bin/env bash
# Build the Go route bridge for the iPhone and iPad app as an XCFramework for
# a device and the arm64 Simulator, with the notices of what it links. It runs
# WireGuard, SOCKS5 and HTTP CONNECT; OpenVPN and OpenConnect need native
# libraries that are not built for iOS (#1640).
set -euo pipefail

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$(uname -s)" != Darwin ]; then
  printf '%s\n' 'The Apple route bridge requires macOS and Xcode' >&2
  exit 1
fi
uv run --no-project "$task_root/scripts/check-build-toolchain.py" go
task_output="$task_root/build/routebridge/apple"
rm -rf "$task_output"
mkdir -p "$task_output/tools" "$task_output/licenses/routebridge-licenses"
export GOTOOLCHAIN=local
export GOBIN="$task_output/tools"
export PATH="$GOBIN:$PATH"
cd "$task_root/apps/android/routebridge"
# The versions go.mod and go.sum pin, like the bridge's own dependencies.
go install golang.org/x/mobile/cmd/gomobile golang.org/x/mobile/cmd/gobind
# The app target's deployment version (apps/apple/Tachiai.xcodeproj).
gomobile bind -target=ios/arm64,iossimulator/arm64 -iosversion=17.0 -trimpath \
  -o "$task_output/Routebridge.xcframework" . ./resumepeer

# The app bundles the tree as routebridge-licenses/, the asset path Android
# ships; only the notices of what this build links. Tachiai's own are in the
# core's tree.
cp licenses/{WIREGUARD-MIT,GVISOR-Apache-2.0,GO-BSD-3-Clause,BTREE-Apache-2.0}.txt \
  "$task_output/licenses/routebridge-licenses/"
