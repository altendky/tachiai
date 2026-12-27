#!/usr/bin/env bash
set -euo pipefail

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$task_root"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$task_root/build/core/target}"
# The shared translator's C++ sources and the text recognizer's ONNX Runtime
# (#1751), which the workspace builds.
uv run --no-project scripts/fetch-bergamot-sources.py
uv run --no-project scripts/fetch-onnxruntime.py
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
# The workspace enables the core's binding features; also test it as a plain
# Rust library, as another Rust application would use it. Both run the shared
# conformance vectors.
cargo test --locked --workspace
cargo test --locked -p tachiai-core
# The workspace unifies the desktop text engine's `load-dynamic` into the text
# recognizer; test it alone too, linking the pinned static ONNX Runtime as the
# Apple library does.
cargo test --locked -p tachiai-ocr
# The Apple library links the translator and the text recognizer together:
# Bergamot's protobuf-lite and ONNX Runtime's protobuf must not clash.
cargo build --locked -p tachiai-core-ffi --features translator,ocr
# Each build checks that every #[export] item reaches its generated bindings.
bash scripts/build-core-bindings.sh
bash scripts/build-web-core.sh
# Reachability and the conformance vectors through the browser and Node modules.
node --test packages/core-web/tests/*.test.mjs
