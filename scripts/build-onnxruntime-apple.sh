#!/usr/bin/env bash
# Build ONNX Runtime from source as one static library for one Apple TV slice
# and package it as scripts/fetch-onnxruntime.py reads pyke's archives (#2052).
# Neither Microsoft nor pyke publishes a tvOS build. The text recognizer's iOS
# archives are pyke's (packages/ocr/onnxruntime-binaries.json); this follows
# the recipe that built them, from pyke's ort-artifacts at the commit their
# attestations name: its patches, its CMake project that bundles every static
# library ONNX Runtime links into one, and its options (Release, Ninja, Core ML
# provider on, KleidiAI on, unit tests off, client package build), with the
# tvOS toolchain file and the app's tvOS deployment target instead of iOS's.
#
# Usage: build-onnxruntime-apple.sh aarch64-apple-tvos|aarch64-apple-tvos-sim
#
# Writes build/onnxruntime-apple/output/<target>/: <target>.tar.lzma2, ONNX
# Runtime's LICENSE and ThirdPartyNotices.txt, and build-info.txt. The sources
# are full clones under build/onnxruntime-apple/sources, reused by later runs.
# Used by .github/workflows/onnxruntime-tvos.yml; requires macOS with Xcode.
set -euo pipefail

task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$(uname -s)" != Darwin ]; then
  printf '%s\n' 'Building ONNX Runtime for Apple platforms requires macOS and Xcode' >&2
  exit 1
fi
task_usage='Usage: build-onnxruntime-apple.sh aarch64-apple-tvos|aarch64-apple-tvos-sim'
if [ "$#" -ne 1 ]; then
  printf '%s\n' "$task_usage" >&2
  exit 2
fi
task_target="$1"
# The SDK and the Mach-O platform its objects must carry (otool prints the
# number or the name).
case "$task_target" in
  aarch64-apple-tvos)
    task_sysroot=appletvos
    task_platform='^(3|TVOS)$'
    ;;
  aarch64-apple-tvos-sim)
    task_sysroot=appletvsimulator
    task_platform='^(8|TVOSSIMULATOR)$'
    ;;
  *)
    printf '%s\n' "$task_usage" >&2
    exit 2
    ;;
esac

# ONNX Runtime's release, as the iOS archives and onnxruntime-binaries.json's
# texts pin it.
task_version=1.31.0
task_commit=402979ac1bef89dcd55add41eaa7277c407599eb
# pyke's ort-artifacts commit that built the pinned iOS archives (run
# 37966578599), and the CMake that recipe installs on macOS.
task_recipe_commit=21aba54b631138d759126017d72938437a050533
task_cmake_version=3.31.6
task_ninja_version=1.13.0
# The app targets' tvOS deployment version (apps/apple/Tachiai.xcodeproj,
# scripts/build-core-apple.sh).
task_deploy_target=17.0

task_work="$task_root/build/onnxruntime-apple"
task_onnxruntime="$task_work/sources/onnxruntime"
task_recipe="$task_work/sources/ort-artifacts"
task_build="$task_work/build/$task_target"
task_output="$task_work/output/$task_target"

# A full clone (never shallow or partial) at the pinned commit, reset and
# cleaned so that patches apply to the release as published.
task_checkout() {
  local url="$1" directory="$2" ref="$3" commit="$4"
  if [ -d "$directory/.git" ]; then
    git -C "$directory" fetch --tags origin
  else
    git clone --no-checkout "$url" "$directory"
  fi
  if [ "$(git -C "$directory" rev-parse --is-shallow-repository)" != false ]; then
    printf '%s is a shallow clone; remove it and run again\n' "$directory" >&2
    exit 1
  fi
  local resolved
  resolved="$(git -C "$directory" rev-parse --verify "$ref^{commit}")"
  if [ "$resolved" != "$commit" ]; then
    printf '%s: %s is %s, expected %s\n' "$url" "$ref" "$resolved" "$commit" >&2
    exit 1
  fi
  git -C "$directory" -c advice.detachedHead=false checkout --force "$commit"
  git -C "$directory" clean -fdxq
}

mkdir -p "$task_work/sources"
task_checkout https://github.com/microsoft/onnxruntime.git "$task_onnxruntime" "v$task_version" "$task_commit"
task_checkout https://github.com/pykeio/ort-artifacts.git "$task_recipe" "$task_recipe_commit" "$task_recipe_commit"
for task_patch in "$task_recipe"/src/patches/all/*.patch; do
  git -C "$task_onnxruntime" apply --ignore-whitespace --recount "$task_patch"
  printf 'Applied %s\n' "${task_patch##*/}"
done

# The recipe's CMake and Ninja, kept apart from whatever the runner has, in an
# environment whose Python (first on PATH) meets ONNX Runtime's CMake minimum.
uv venv --quiet --allow-existing --python '>=3.10' "$task_work/tools"
uv pip install --quiet --python "$task_work/tools/bin/python" \
  "cmake==$task_cmake_version" "ninja==$task_ninja_version"
export PATH="$task_work/tools/bin:$PATH"
# Archive members without build times.
export ZERO_AR_DATE=1

rm -rf "$task_build" "$task_output"
cmake -S "$task_recipe/src/static-build" -B "$task_build" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_CONFIGURATION_TYPES=Release \
  -DCMAKE_INSTALL_PREFIX="$task_build/install" \
  -DONNXRUNTIME_SOURCE_DIR="$task_onnxruntime" \
  --compile-no-warning-as-error \
  -DCMAKE_OSX_DEPLOYMENT_TARGET="$task_deploy_target" \
  -DCMAKE_TOOLCHAIN_FILE="$task_onnxruntime/cmake/onnxruntime_tvos.toolchain.cmake" \
  -DCMAKE_OSX_SYSROOT="$task_sysroot" \
  -Donnxruntime_USE_COREML=ON \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -Donnxruntime_BUILD_UNIT_TESTS=OFF \
  -Donnxruntime_USE_KLEIDIAI=ON \
  -Donnxruntime_CLIENT_PACKAGE_BUILD=ON
cmake --build "$task_build" --config Release --parallel "$(sysctl -n hw.ncpu)"
cmake --install "$task_build"
task_library="$task_build/install/lib/libonnxruntime.a"

# Every object is for this slice's platform and deployment target, and the
# C API's entry point is there.
task_commands="$(otool -l "$task_library")"
task_platforms="$(awk '$1 == "platform" { print $2 }' <<< "$task_commands")"
task_minimums="$(awk '$1 == "minos" { print $2 }' <<< "$task_commands")"
printf 'Objects by platform:\n%s\nObjects by minimum version:\n%s\n' \
  "$(sort <<< "$task_platforms" | uniq -c)" "$(sort <<< "$task_minimums" | uniq -c)"
if [ -z "$task_platforms" ] || grep -Ev "$task_platform" <<< "$task_platforms" > /dev/null; then
  printf '%s: objects are not all for %s\n' "$task_library" "$task_sysroot" >&2
  exit 1
fi
if grep -vx "$task_deploy_target" <<< "$task_minimums" > /dev/null; then
  printf '%s: objects are not all for tvOS %s\n' "$task_library" "$task_deploy_target" >&2
  exit 1
fi
if ! nm -gU "$task_library" 2> /dev/null \
  | awk '$2 == "T" && $3 == "_OrtGetApiBase" { found = 1 } END { exit !found }'; then
  printf '%s: OrtGetApiBase is missing\n' "$task_library" >&2
  exit 1
fi

mkdir -p "$task_output"
uv run --no-project "$task_root/scripts/package-onnxruntime.py" "$task_library" "$task_output/$task_target.tar.lzma2"
cp "$task_onnxruntime/LICENSE" "$task_onnxruntime/ThirdPartyNotices.txt" "$task_output/"
{
  printf 'onnxruntime %s %s\n' "$task_version" "$task_commit"
  printf 'recipe https://github.com/pykeio/ort-artifacts/tree/%s\n' "$task_recipe_commit"
  printf 'target %s (%s arm64, tvOS %s)\n' "$task_target" "$task_sysroot" "$task_deploy_target"
  printf 'xcode %s\n' "$(xcodebuild -version | paste -sd ' ' -)"
  printf 'sdk %s %s\n' "$task_sysroot" "$(xcrun --sdk "$task_sysroot" --show-sdk-version)"
  printf 'cmake %s\n' "$task_cmake_version"
  printf 'ninja %s\n' "$task_ninja_version"
} > "$task_output/build-info.txt"
cat "$task_output/build-info.txt"
