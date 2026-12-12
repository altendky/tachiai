#!/usr/bin/env bash
# Builds the Go route bridge and the spike's synthetic peer (#1563) as
# build/Routespike.xcframework for an iPhone and the arm64 Simulator, then
# reports what each transport needs and what the bridge adds in size.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
export GOTOOLCHAIN=local
mkdir -p build/tools
export GOBIN="$PWD/build/tools" PATH="$PWD/build/tools:$PATH"
go install golang.org/x/mobile/cmd/gomobile golang.org/x/mobile/cmd/gobind
rm -rf build/Routespike.xcframework
gomobile bind -target=ios/arm64,iossimulator/arm64 -iosversion=17.0 -trimpath \
  -o build/Routespike.xcframework net.fstab.tachiai/routebridge net.fstab.tachiai/routespike
du -sh build/Routespike.xcframework/*/

# Evidence only: nothing below may fail the build.
set +e
sdk="$(xcrun --sdk iphoneos --show-sdk-path)"
clang="$(xcrun --sdk iphoneos --find clang)"
export GOOS=ios GOARCH=arm64 CGO_ENABLED=1 CC="$clang"
export CGO_CFLAGS="-isysroot $sdk -miphoneos-version-min=17.0 -arch arm64"
export CGO_CXXFLAGS="$CGO_CFLAGS" CGO_LDFLAGS="$CGO_CFLAGS"
echo '--- linked size: the route process with the pure Go transports, for an iPhone'
(cd ../../android/routebridge && go build -trimpath -o "$OLDPWD/build/route-plain" ./cmd/route-sidecar &&
  go build -trimpath -ldflags='-s -w' -o "$OLDPWD/build/route-stripped" ./cmd/route-sidecar)
ls -l build/route-plain build/route-stripped
for tag in openvpn_validation openconnect_validation; do
  echo "--- $tag for an iPhone"
  (cd ../../android/routebridge && go build -tags="$tag" . 2>&1 | tail -n 8)
done
echo '--- AVFoundation headers that mention a proxy'
grep -il proxy "$sdk"/System/Library/Frameworks/AVFoundation.framework/Headers/*.h
echo '--- end'
exit 0
