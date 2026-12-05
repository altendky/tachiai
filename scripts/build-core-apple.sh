#!/usr/bin/env bash
# Build the shared native library for Apple targets as an XCFramework, with
# the generated Swift bindings it matches. Pass Rust target triples to build
# only those slices; by default every iOS and tvOS device and Simulator slice.
set -euo pipefail

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$task_root"
if [ "$(uname -s)" != Darwin ]; then
  printf '%s\n' 'Apple library packaging requires macOS and Xcode' >&2
  exit 1
fi
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$task_root/build/core/target}"
# The app targets' deployment versions (apps/apple/Tachiai.xcodeproj).
export IPHONEOS_DEPLOYMENT_TARGET=17.0
export TVOS_DEPLOYMENT_TARGET=17.0

if [ "$#" -gt 0 ]; then
  task_targets=("$@")
else
  task_targets=(aarch64-apple-ios aarch64-apple-ios-sim aarch64-apple-tvos aarch64-apple-tvos-sim)
fi

# The host library, the Swift sources and the export check, as on Linux.
bash scripts/build-core-bindings.sh

task_output=build/core/apple
rm -rf "$task_output"
mkdir -p "$task_output/headers"
cp build/core/bindings/swift/TachiaiCoreFFI.h build/core/bindings/swift/TachiaiModelFFI.h "$task_output/headers/"
cat build/core/bindings/swift/TachiaiCoreFFI.modulemap build/core/bindings/swift/TachiaiModelFFI.modulemap \
  > "$task_output/headers/module.modulemap"

task_libraries=()
for task_target in "${task_targets[@]}"; do
  rustup target add "$task_target"
  cargo build --locked --release -p tachiai-core-ffi --target "$task_target"
  task_libraries+=(-library "$CARGO_TARGET_DIR/$task_target/release/libtachiai_core_ffi.a" -headers "$task_output/headers")
done
xcodebuild -create-xcframework "${task_libraries[@]}" -output "$task_output/TachiaiCoreFFI.xcframework"

# The notices for what these slices link; the apps bundle the tree as
# tachiai-core-licenses/, the asset path Android ships.
task_platforms=()
for task_target in "${task_targets[@]}"; do
  task_platforms+=(--platform "$task_target")
done
uv run packages/core-ffi/collect-licenses.py "${task_platforms[@]}" --package tachiai-core-ffi --output "$task_output/licenses"
