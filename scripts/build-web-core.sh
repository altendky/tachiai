#!/usr/bin/env bash
set -euo pipefail

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$task_root"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$task_root/build/core/target}"
# Two modules: the playback core, which the viewer loads, and the data model,
# loaded only where it is needed. Built separately: built together, Cargo
# would enable the core's wasm exports in the model's build too, and the
# model module, which uses a few core types and functions, would carry all of
# them.
cargo build --locked --release -p tachiai-core-web --target wasm32-unknown-unknown
cargo build --locked --release -p tachiai-model-web --target wasm32-unknown-unknown
cargo build --locked --release -p tachiai-core-exports
mkdir -p build/core/web build/core/node
for task_module in tachiai_core_web tachiai_model_web; do
  task_wasm="$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/$task_module.wasm"
  # Both builds keep the name section, so stack traces show Rust names.
  # Browsers: an ES module initialized with the wasm's URL or bytes.
  wasm-bindgen "$task_wasm" --target web \
    --out-dir build/core/web --out-name "$task_module"
  # Node, including Electron's main process: the same wasm as a CommonJS
  # module that loads its binary synchronously from a plain path beside it,
  # which also works inside an asar archive.
  wasm-bindgen "$task_wasm" --target nodejs \
    --out-dir build/core/node --out-name "$task_module"
done
# The marker keeps the Node modules CommonJS inside ES-module packages.
printf '{ "type": "commonjs" }\n' > build/core/node/package.json
"$CARGO_TARGET_DIR/release/tachiai-core-exports" \
  --module tachiai_core=packages/core/src --module tachiai_model=packages/model/src \
  --conformance conformance --output build/core/exports.json \
  --typescript tachiai_core=build/core/web/tachiai_core_web.d.ts \
  --typescript tachiai_core=build/core/node/tachiai_core_web.d.ts \
  --typescript tachiai_model=build/core/web/tachiai_model_web.d.ts \
  --typescript tachiai_model=build/core/node/tachiai_model_web.d.ts
# The Rust crates in the WebAssembly modules, which the browser interface and
# the desktop app (its interface and main process) ship.
uv run packages/core-ffi/collect-licenses.py --platform wasm32-unknown-unknown \
  --package tachiai-core-web --package tachiai-model-web
