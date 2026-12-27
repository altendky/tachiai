#!/usr/bin/env bash
# Builds the desktop text engine (#950): the process the desktop app
# translates and recognizes text with, linking the shared translator
# (packages/translator, Mozilla's Bergamot compiled from the pinned sources)
# and text recognizer (packages/ocr), for one desktop target. The recognizer
# loads ONNX Runtime's shared library at run time: Microsoft's pinned release
# library (packages/ocr/onnxruntime-binaries.json `shared`) ships beside the
# engine, and without it the engine still translates.
#
#   scripts/build-desktop-text-engine.sh linux-x86_64|darwin-arm64|windows-x86_64
#
# As scripts/build-desktop-natives.sh builds the route sidecar: linux-x86_64
# in the pinned manylinux_2_28 container (glibc 2.28 and newer), with this
# repository's Rust toolchain from the host mounted read-only; darwin-arm64 on
# macOS itself, for macOS 12 and newer; windows-x86_64 cross-built on Linux
# with the pinned llvm-mingw toolchain, its C++ runtime linked statically.
#
# Output, in apps/desktop/build/text-engine/<target>/:
#   tachiai-text-engine[.exe]
#   libonnxruntime.so | libonnxruntime.dylib | onnxruntime.dll
#   licenses/                  the Rust dependencies', Bergamot's components'
#                              and ONNX Runtime's notices (tachiai-core-licenses/)
set -Eeuo pipefail
trap 'echo "build-desktop-text-engine.sh: failed at line $LINENO: $BASH_COMMAND" >&2' ERR

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
task_target="${1:?Pass a target: linux-x86_64, darwin-arm64 or windows-x86_64}"
task_image='quay.io/pypa/manylinux_2_28_x86_64@sha256:d086f64cddcace250ef0f0073583c51b8298159303290a730c9f59bd91edfd2c'
case "$task_target" in
  linux-x86_64) task_triple=x86_64-unknown-linux-gnu task_exe='' ;;
  darwin-arm64)
    [[ "$(uname -s)-$(uname -m)" == Darwin-arm64 ]] || { echo "darwin-arm64 builds on Apple silicon macOS" >&2; exit 2; }
    task_triple=aarch64-apple-darwin task_exe='' ;;
  windows-x86_64)
    [[ "$(uname -s)-$(uname -m)" == Linux-x86_64 ]] || { echo "windows-x86_64 cross-builds on x86_64 Linux" >&2; exit 2; }
    task_triple=x86_64-pc-windows-gnullvm task_exe=.exe ;;
  *) echo "Unsupported target: $task_target" >&2; exit 2 ;;
esac
task_work="$task_root/apps/desktop/build/text-engine-work/$task_target"
task_out="$task_root/apps/desktop/build/text-engine/$task_target"
task_jobs="${TACHIAI_NATIVE_JOBS:-4}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$task_root/build/core/target}"
export CARGO_BUILD_JOBS="$task_jobs"

cd "$task_root"
task_inside="${2:-}"
if [[ "$task_inside" != --inside ]]; then
  # The pinned sources, fetched and checked on the host (the container only
  # compiles), and ONNX Runtime's pinned shared library with its notices.
  uv run --no-project scripts/fetch-bergamot-sources.py
  uv run --no-project scripts/fetch-onnxruntime.py --shared "$task_target"
fi
task_cargo=(cargo build --locked --release -p tachiai-text-engine --target "$task_triple")
case "$task_target" in
  linux-x86_64)
    if [[ "$task_inside" != --inside ]]; then
      sysroot="$(rustc --print sysroot)"
      cargo_home="${CARGO_HOME:-$HOME/.cargo}"
      mkdir -p "$cargo_home/registry" "$cargo_home/git" "$CARGO_TARGET_DIR"
      # Cargo's downloads come through the host, so the build in the
      # container runs offline.
      cargo fetch --locked --target "$task_triple"
      docker run --rm --memory "${TACHIAI_NATIVE_MEMORY:-8g}" \
        --volume "$task_root:/src" --volume "$sysroot:/opt/rust:ro" \
        --volume "$cargo_home/registry:/cache/cargo/registry" --volume "$cargo_home/git:/cache/cargo/git" \
        --volume "$CARGO_TARGET_DIR:/cache/target" \
        --env HOME=/tmp --env CARGO_HOME=/cache/cargo --env CARGO_TARGET_DIR=/cache/target \
        --env TACHIAI_NATIVE_JOBS="$task_jobs" --env PATH="/opt/rust/bin:/usr/local/bin:/usr/bin:/bin" \
        --user "$(id -u):$(id -g)" --workdir /src "$task_image" \
        bash -c 'PATH="$(ls -d /opt/rh/gcc-toolset-*/root/usr/bin | sort -V | tail -n 1):$PATH" exec bash scripts/build-desktop-text-engine.sh "$0" --inside' "$task_target"
      task_toolchain="$(cat "$task_out/licenses/BUILD-TOOLCHAIN.txt")"
    else
      test "$(ldd --version | head -n 1 | awk '{print $NF}')" = 2.28
      "${task_cargo[@]}" --offline
    fi ;;
  darwin-arm64)
    export MACOSX_DEPLOYMENT_TARGET=12.0
    rustup target add "$task_triple"
    "${task_cargo[@]}"
    task_toolchain="macOS $MACOSX_DEPLOYMENT_TARGET"$'\n'"$(c++ --version | head -n 1)"$'\n'"$(xcrun --show-sdk-version)" ;;
  windows-x86_64)
    rustup target add "$task_triple"
    # The toolchain scripts/build-desktop-natives.sh pins, for the same runtime.
    task_mingw=llvm-mingw-20261104-ucrt-ubuntu-22.04-x86_64
    task_mingw_sha=919380403de87dca3c581c2053230cd298af5e891286628ba0613b7fed370926
    mkdir -p "$task_work"
    if [[ ! -x "$task_work/$task_mingw/bin/x86_64-w64-mingw32-clang" ]]; then
      curl --disable --fail --location --proto '=https' --tlsv1.2 --silent --show-error \
        "https://github.com/mstorsjo/llvm-mingw/releases/download/20261104/$task_mingw.tar.xz" --output "$task_work/$task_mingw.tar.xz"
      printf '%s  %s\n' "$task_mingw_sha" "$task_work/$task_mingw.tar.xz" | sha256sum --check --status
      tar -xJf "$task_work/$task_mingw.tar.xz" -C "$task_work"
      rm "${task_work:?}/${task_mingw:?}.tar.xz"
    fi
    export PATH="$task_work/$task_mingw/bin:$PATH"
    export CC_x86_64_pc_windows_gnullvm=x86_64-w64-mingw32-clang CXX_x86_64_pc_windows_gnullvm=x86_64-w64-mingw32-clang++
    export AR_x86_64_pc_windows_gnullvm=llvm-ar CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER=x86_64-w64-mingw32-clang
    # libc++, libunwind and winpthreads linked in, so no toolchain DLL ships:
    # the translator's C++ library as a static library from the toolchain.
    export CXXSTDLIB_x86_64_pc_windows_gnullvm=static=c++
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_RUSTFLAGS="-C target-feature=+crt-static -C link-arg=-static -L native=$task_work/$task_mingw/x86_64-w64-mingw32/lib"
    "${task_cargo[@]}"
    task_toolchain="$task_mingw $task_mingw_sha"$'\n'"$(x86_64-w64-mingw32-clang --version | head -n 1)" ;;
esac
task_binary="$task_out/tachiai-text-engine$task_exe"

if [[ "$task_inside" == --inside || "$task_target" != linux-x86_64 ]]; then
  rm -rf "$task_out"
  mkdir -p "$task_out/licenses"
  cp "$CARGO_TARGET_DIR/$task_triple/release/tachiai-text-engine$task_exe" "$task_out/"
fi

# --- Checks -----------------------------------------------------------------
case "$task_target" in
  linux-x86_64)
    if [[ "$task_inside" == --inside ]]; then
      # Nothing outside glibc and the C++ runtime of every glibc 2.28 system.
      ldd "$task_binary" | awk '
        / => / { if ($1 !~ /^(libc|libm|libpthread|libdl|librt|libgcc_s|libstdc\+\+|ld-linux-x86-64)\.so/) { print "Unexpected library: " $0; bad = 1 } }
        /not found/ { print "Missing library: " $0; bad = 1 }
        END { exit bad }'
      printf '%s\n' "$task_image"$'\n'"$(c++ --version | head -n 1)" > "$task_out/licenses/BUILD-TOOLCHAIN.txt"
      exit 0
    fi ;;
esac
# ONNX Runtime's library beside the engine, which loads it from there.
task_runtime_name="$(python3 -c 'import json, sys
print(next(entry["name"] for entry in json.load(open(sys.argv[1]))["shared"] if entry["target"] == sys.argv[2]))' \
  "$task_root/packages/ocr/onnxruntime-binaries.json" "$task_target")"
task_runtime="$task_out/$task_runtime_name"
cp "$task_root/build/onnxruntime/shared/$task_target/$task_runtime_name" "$task_runtime"
case "$task_target" in
  linux-x86_64)
    # Microsoft builds it for glibc 2.28 too: nothing outside glibc and the C++ runtime.
    readelf -d "$task_runtime" | awk '
      /\(NEEDED\)/ { name = $NF; gsub(/[][]/, "", name)
        if (name !~ /^(libc|libm|libpthread|libdl|librt|libgcc_s|libstdc\+\+|ld-linux-x86-64)\.so/) { print "Unexpected library: " name; bad = 1 } }
      END { exit bad }' ;;
  darwin-arm64)
    otool -L "$task_runtime" | awk 'NR > 1 && $1 !~ /^(\/usr\/lib\/|\/System\/Library\/Frameworks\/|@rpath\/libonnxruntime)/ { print "Unexpected library: " $1; bad = 1 } END { exit bad }'
    # Apple silicon loads only signed code: Microsoft's signature, or else an ad hoc one.
    codesign --verify "$task_runtime" 2>/dev/null || codesign --force --sign - "$task_runtime" ;;
  windows-x86_64)
    # Windows' own DLLs and the Visual C++ runtime, which Microsoft's build
    # uses; where that runtime is missing the recognizer is unavailable and
    # the engine still translates.
    for task_name in $(llvm-objdump -p "$task_runtime" | sed -n 's/^ *DLL Name: //p'); do
      case "${task_name,,}" in
        kernel32.dll|advapi32.dll|dbghelp.dll|setupapi.dll|dxgi.dll|msvcp140.dll|msvcp140_1.dll|vcruntime140.dll|vcruntime140_1.dll|api-ms-win-*) ;;
        *) echo "Unexpected DLL in $task_runtime: $task_name" >&2; exit 1 ;;
      esac
    done ;;
esac
case "$task_target" in
  darwin-arm64)
    otool -L "$task_binary" | awk 'NR > 1 && $1 !~ /^\/usr\/lib\// { print "Unexpected library: " $1; bad = 1 } END { exit bad }'
    codesign --force --sign - "$task_binary"
    codesign --verify "$task_binary" ;;
  windows-x86_64)
    # Only Windows' own DLLs; no toolchain runtime.
    for task_name in $(llvm-objdump -p "$task_binary" | sed -n 's/^ *DLL Name: //p'); do
      case "${task_name,,}" in
        kernel32.dll|advapi32.dll|ws2_32.dll|bcrypt.dll|bcryptprimitives.dll|ntdll.dll|userenv.dll|shell32.dll|ole32.dll|user32.dll|shlwapi.dll|api-ms-win-*|ucrtbase.dll) ;;
        *) echo "Unexpected DLL in $task_binary: $task_name" >&2; exit 1 ;;
      esac
    done ;;
esac
# The Windows build runs in the Windows desktop job.
if [[ "$task_target" != windows-x86_64 ]]; then
  python3 "$task_root/scripts/tests/desktop-text-engine-smoke.py" "$task_binary"
fi

# --- Licenses -----------------------------------------------------------------
# The Rust dependencies it links with the Rust standard library's notices,
# Bergamot's components and ONNX Runtime's, as the core's other builds ship them.
uv run packages/core-ffi/collect-licenses.py --platform "$task_triple" --package tachiai-text-engine --translator \
  --ocr-shared "$task_target" --output "$task_out/licenses"
if [[ "$task_target" == windows-x86_64 ]]; then
  # The toolchain's runtime, linked statically, as the native route build names it.
  task_mingw_root="$task_work/$task_mingw"
  mkdir -p "$task_out/licenses/toolchain"
  cp "$task_mingw_root/LICENSE.TXT" "$task_out/licenses/toolchain/LLVM-LICENSE.TXT"
  cp "$task_mingw_root"/x86_64-w64-mingw32/share/mingw32/COPYING* "$task_out/licenses/toolchain/"
  printf '%s\n' "The Windows text engine is cross-compiled with $task_mingw. LLVM's libc++, libc++abi," \
    "libunwind and compiler-rt builtins (Apache-2.0 WITH LLVM-exception, LLVM-LICENSE.TXT) and" \
    "mingw-w64's C runtime and winpthreads (the COPYING files) are linked into it statically." \
    > "$task_out/licenses/toolchain/README.txt"
fi
printf '%s\n' "$(rustc --version)" "$task_toolchain" > "$task_out/licenses/BUILD-TOOLCHAIN.txt"
(cd "$task_out" && { sha256sum "tachiai-text-engine$task_exe" "$task_runtime_name" 2>/dev/null ||
  shasum -a 256 "tachiai-text-engine$task_exe" "$task_runtime_name"; }) \
  > "$task_out/licenses/ARTIFACTS.sha256"
printf 'Desktop text engine for %s: %s\n' "$task_target" "$task_out"
