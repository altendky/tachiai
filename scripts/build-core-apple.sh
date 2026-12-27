#!/usr/bin/env bash
# Build the shared native library for Apple targets as an XCFramework, in one
# Swift package with the generated bindings it matches. Pass Rust target
# triples to build only those slices; by default every iOS and tvOS device and
# Simulator slice.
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

uv run --no-project "$task_root/scripts/check-build-toolchain.py" rust
# The Apple library links the shared translator (#1751), compiled from the
# pinned Bergamot sources, and the shared text recognizer, which links the
# pinned prebuilt ONNX Runtime (none for tvOS, whose recognizer is unsupported),
# and the page without a browser for ABEMA's scripts (#1980), QuickJS-ng.
uv run --no-project "$task_root/scripts/fetch-bergamot-sources.py"
uv run --no-project "$task_root/scripts/fetch-onnxruntime.py" "${task_targets[@]}"
for task_target in "${task_targets[@]}"; do
  rustup target add "$task_target"
  cargo build --locked --release -p tachiai-core-ffi --features translator,ocr,script-page --target "$task_target"
done

# The Swift sources and the export check, as on Linux, from a library built
# above instead of one more for the host.
bash scripts/build-core-bindings.sh "$CARGO_TARGET_DIR/${task_targets[0]}/release/libtachiai_core_ffi.a"

task_output=build/core/apple
task_package="$task_output/TachiaiCore"
rm -rf "$task_output"
mkdir -p "$task_output/headers" "$task_package"/Sources/{TachiaiCore,TachiaiTextVectors}
cp packages/core-ffi/apple/Package.swift "$task_package/"
cp build/core/bindings/swift/TachiaiCore.swift build/core/bindings/swift/TachiaiModel.swift \
  build/core/bindings/swift/TachiaiTranslator.swift build/core/bindings/swift/TachiaiOcr.swift \
  build/core/bindings/swift/TachiaiScriptPage.swift "$task_package/Sources/TachiaiCore/"
cp build/core/bindings/swift-texts/TextVectors.swift "$task_package/Sources/TachiaiTextVectors/"
cp build/core/bindings/swift/TachiaiCoreFFI.h build/core/bindings/swift/TachiaiModelFFI.h \
  build/core/bindings/swift/TachiaiTranslatorFFI.h build/core/bindings/swift/TachiaiOcrFFI.h \
  build/core/bindings/swift/TachiaiScriptPageFFI.h "$task_output/headers/"
cat build/core/bindings/swift/TachiaiCoreFFI.modulemap build/core/bindings/swift/TachiaiModelFFI.modulemap \
  build/core/bindings/swift/TachiaiTranslatorFFI.modulemap build/core/bindings/swift/TachiaiOcrFFI.modulemap \
  build/core/bindings/swift/TachiaiScriptPageFFI.modulemap > "$task_output/headers/module.modulemap"

task_libraries=()
for task_target in "${task_targets[@]}"; do
  task_libraries+=(-library "$CARGO_TARGET_DIR/$task_target/release/libtachiai_core_ffi.a" -headers "$task_output/headers")
done
xcodebuild -create-xcframework "${task_libraries[@]}" -output "$task_package/TachiaiCoreFFI.xcframework"

# The notices for what these slices link; the apps bundle the tree as
# tachiai-core-licenses/, the asset path Android ships.
task_platforms=()
for task_target in "${task_targets[@]}"; do
  task_platforms+=(--platform "$task_target")
done
uv run packages/core-ffi/collect-licenses.py "${task_platforms[@]}" --package tachiai-core-ffi --translator --ocr --script-page \
  --output "$task_output/licenses"
