#!/usr/bin/env bash
# Build the Go route bridge for the Apple apps as one XCFramework, for an
# iPhone and an Apple TV device and their arm64 Simulators, with the notices
# of what it links. It runs WireGuard, SOCKS5 and HTTP CONNECT; OpenVPN and
# OpenConnect need native libraries that are not built for iOS (#1640).
set -euo pipefail

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$(uname -s)" != Darwin ]; then
  printf '%s\n' 'The Apple route bridge requires macOS and Xcode' >&2
  exit 1
fi
uv run --no-project "$task_root/scripts/check-build-toolchain.py" go
task_output="$task_root/build/routebridge/apple"
task_slices="$task_output/slices"
task_tvos_module="$task_root/apps/apple/routebridge-tvos"
rm -rf "$task_output"
mkdir -p "$task_output/tools/tvos" "$task_output/licenses/routebridge-licenses" "$task_slices"
export GOTOOLCHAIN=local

# The iPhone slices, with stock gomobile at the version the bridge's go.mod
# and go.sum pin, like its other dependencies.
cd "$task_root/apps/android/routebridge"
GOBIN="$task_output/tools" go install golang.org/x/mobile/cmd/gomobile golang.org/x/mobile/cmd/gobind
# The app targets' deployment version (apps/apple/Tachiai.xcodeproj).
PATH="$task_output/tools:$PATH" "$task_output/tools/gomobile" bind -target=ios/arm64,iossimulator/arm64 -iosversion=17.0 -trimpath \
  -o "$task_slices/ios/Routebridge.xcframework" .

# The Apple TV slices, with SagerNet's gomobile fork: stock gomobile has no
# tvOS targets (golang/go#63190). Its own module pins the fork and requires
# the same bridge, whose dependencies resolve to the same versions; only the
# packaging differs (#2039). The fork finds gobind on PATH and builds in a
# build directory of the module it runs in.
cd "$task_tvos_module"
rm -rf "${task_tvos_module:?}/build"
GOBIN="$task_output/tools/tvos" go install github.com/sagernet/gomobile/cmd/gomobile github.com/sagernet/gomobile/cmd/gobind
PATH="$task_output/tools/tvos:$PATH" "$task_output/tools/tvos/gomobile" bind -target=tvos/arm64,tvossimulator/arm64 -tvosversion=17.0 -trimpath \
  -o "$task_slices/tvos/Routebridge.xcframework" net.fstab.tachiai/routebridge
rm -rf "${task_tvos_module:?}/build"

# One XCFramework of the four slices; Xcode picks each target's by platform.
task_frameworks=()
for task_platform in ios tvos; do
  task_found="$(find "$task_slices/$task_platform/Routebridge.xcframework" -mindepth 2 -maxdepth 2 -type d -name Routebridge.framework | sort)"
  if [ "$(printf '%s\n' "$task_found" | grep -c .)" -ne 2 ]; then
    printf 'Expected a device and a Simulator %s framework, found:\n%s\n' "$task_platform" "$task_found" >&2
    exit 1
  fi
  while IFS= read -r task_framework; do
    task_frameworks+=(-framework "$task_framework")
  done <<< "$task_found"
done
xcodebuild -create-xcframework "${task_frameworks[@]}" -output "$task_output/Routebridge.xcframework"
rm -rf "$task_slices"

# The app bundles the tree as routebridge-licenses/, the asset path Android
# ships; only the notices of what this build links. Tachiai's own are in the
# core's tree.
cd "$task_root/apps/android/routebridge"
cp licenses/{WIREGUARD-MIT,GVISOR-Apache-2.0,GO-BSD-3-Clause,BTREE-Apache-2.0}.txt \
  "$task_output/licenses/routebridge-licenses/"
