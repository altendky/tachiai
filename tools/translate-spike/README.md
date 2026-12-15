# Translation and OCR spike (#1751)

Throwaway measurement code for
[#1751](https://github.com/altendky/tachiai/issues/1751): Mozilla's Bergamot
translator (Japanese to English) and PaddleOCR models through ONNX Runtime,
both called from Rust on a Linux x86_64 host. It is not part of the app, the
shared core or the root Cargo workspace, and nothing depends on it. Results
are on the issue.

Models, test frames and the Bergamot build live outside the repository.

## Bergamot

CMake and Ninja come from the repository's `mise.toml`. Build `inference/` of [mozilla/translations](https://github.com/mozilla/translations)
with the sources Firefox uses (no BLAS, intgemm on x86):

```sh
cmake -S translations/inference -B build/bergamot -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DUSE_WASM_COMPATIBLE_SOURCE=ON -DCOMPILE_WASM=OFF \
  -DGIT_SUBMODULE=OFF -DUSE_DOXYGEN=OFF -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
  -DCMAKE_POLICY_VERSION_MINIMUM=3.5
ninja -C build/bergamot -j2
```

Only these submodules are needed: `inference/3rd_party/ssplit-cpp` and, under
`inference/marian-fork/src/3rd_party`, `sentencepiece`, `intgemm`, `ruy`,
`simd_utils` and `onnxjs`. ssplit links the system's static `libpcre2-8`.

```sh
BERGAMOT_SRC=.../translations/inference BERGAMOT_BUILD=.../build/bergamot \
  cargo build --release --no-default-features --features bergamot --bin translate
translate --set set.json --config model/config.yml [--workers N] --out out.json
```

`set.json` is a list of `{"id", "ja"}`; the configuration is a Bergamot YAML
naming the model, vocabulary and shortlist files.

For Android arm64, the same sources cross-build with the NDK's toolchain file
(`ANDROID_ABI=arm64-v8a`) after these changes:

- `-DBUILD_ARCH=armv8-a`, since the default `native` adds host x86 flags.
- `-DUSE_ONNX_SGEMM=OFF`, so float GEMM uses Ruy; marian's `SSE` macro
  breaks Eigen in onnxjs.
- `-DCMAKE_CXX_FLAGS="-DARM -DFMA -DSSE"`, which marian defines only for its
  own directory.
- `-DSSPLIT_USE_INTERNAL_PCRE2=ON` with `CMAKE_POLICY_VERSION_MINIMUM=3.5` in
  the environment, for the bundled PCRE2.
- In SentencePiece's `trainer_interface.cc`, make `kAnyType` `const` rather
  than `constexpr`; recent Clang rejects it.

## OCR

PP-OCRv5 detection and recognition as ONNX, from RapidOCR's conversions
(ModelScope `RapidAI/RapidOCR`), with the matching character dictionary.

```sh
cargo build --release --no-default-features --features ocr --bin ocr
ocr --det det.onnx --rec rec.onnx --dict dict.txt --manifest frames.json \
  [--threads N] [--det-limit 960] [--charset chars.txt] --out out.json
```

The two binaries are built separately: linked into one binary, ONNX
Runtime's bundled protobuf and SentencePiece's protobuf-lite define the same
symbols.
