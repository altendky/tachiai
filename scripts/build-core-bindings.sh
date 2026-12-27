#!/usr/bin/env bash
# Generate the Kotlin and Swift bindings and check that every export reaches
# them, from the host's library, which this builds, or from the one already
# built at the path given (a static library of any target will do).
set -euo pipefail

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$task_root"
uv run --no-project "$task_root/scripts/check-build-toolchain.py" rust
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$task_root/build/core/target}"
task_tools=(-p tachiai-core-bindgen -p tachiai-core-exports)
if [ "$#" -gt 0 ]; then
  task_library="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
  cargo build --locked --release "${task_tools[@]}"
else
  case "$(uname -s)" in
    Linux) task_host=libtachiai_core_ffi.so ;;
    Darwin) task_host=libtachiai_core_ffi.dylib ;;
    *) printf '%s\n' 'Native binding generation currently requires Linux or macOS' >&2; exit 1 ;;
  esac
  cargo build --locked --release -p tachiai-core-ffi "${task_tools[@]}"
  task_library="$CARGO_TARGET_DIR/release/$task_host"
  mkdir -p build/core/native/host
  cp "$task_library" "build/core/native/host/$task_host"
fi
# Regenerate from scratch: a stale file from an earlier namespace would be
# compiled beside the current bindings.
rm -rf build/core/bindings/kotlin build/core/bindings/swift
mkdir -p build/core/bindings/kotlin build/core/bindings/swift
for task_language in kotlin swift; do
  "$CARGO_TARGET_DIR/release/tachiai-core-bindgen" generate \
    --library "$task_library" \
    --language "$task_language" --out-dir "build/core/bindings/$task_language" --no-format
done
# Every #[export] item of each crate (one UniFFI namespace each) must reach
# both bindings and have conformance vectors; the listing also drives the
# Kotlin reachability test. The vectors' texts are written as Swift for the
# Apple host's tests.
"$CARGO_TARGET_DIR/release/tachiai-core-exports" \
  --module tachiai_core=packages/core/src --module tachiai_model=packages/model/src \
  --conformance conformance --output build/core/exports.json \
  --kotlin tachiai_core=build/core/bindings/kotlin/net/fstab/tachiai/core/tachiai_core.kt \
  --kotlin tachiai_model=build/core/bindings/kotlin/net/fstab/tachiai/model/tachiai_model.kt \
  --swift tachiai_core=build/core/bindings/swift/TachiaiCore.swift \
  --swift tachiai_model=build/core/bindings/swift/TachiaiModel.swift \
  --swift-texts build/core/bindings/swift-texts/TextVectors.swift
# The Rust crates in the native library, for the ABIs the Android app ships.
uv run packages/core-ffi/collect-licenses.py --platform aarch64-linux-android --platform x86_64-linux-android \
  --package tachiai-core-ffi
