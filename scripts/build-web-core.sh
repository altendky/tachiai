#!/usr/bin/env bash
set -euo pipefail

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$task_root"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$task_root/build/core/target}"
cargo build --locked --release -p tachiai-core-web --target wasm32-unknown-unknown
cargo build --locked --release -p tachiai-core-exports
task_wasm="$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/tachiai_core_web.wasm"
mkdir -p build/core/web build/core/node
# Browsers: an ES module initialized with the wasm's URL or bytes. The name
# section (function names for stack traces) is most of the file, so pages get
# it without; the Node build below keeps it for desktop main's traces.
wasm-bindgen "$task_wasm" --target web --remove-name-section --out-dir build/core/web --out-name tachiai_core_web
# Node, including Electron's main process: the same wasm as a CommonJS module
# that loads its binary synchronously from a plain path beside it, which also
# works inside an asar archive. The marker keeps it CommonJS inside ES-module
# packages.
wasm-bindgen "$task_wasm" --target nodejs --out-dir build/core/node --out-name tachiai_core_web
printf '{ "type": "commonjs" }\n' > build/core/node/package.json
"$CARGO_TARGET_DIR/release/tachiai-core-exports" \
  --source packages/core/src --conformance conformance --output build/core/exports.json \
  --typescript build/core/web/tachiai_core_web.d.ts --typescript build/core/node/tachiai_core_web.d.ts
uv run packages/core-ffi/collect-licenses.py
