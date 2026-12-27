//! Compiles Mozilla's Bergamot translator and the C shim over it (#1751)
//! from the pinned sources that `scripts/fetch-bergamot-sources.py` unpacks
//! into `build/bergamot/source` (or `TACHIAI_BERGAMOT_SOURCE`).
//!
//! The sources are compiled directly, with the flags their CMake build uses
//! for the configuration Firefox ships (`USE_WASM_COMPATIBLE_SOURCE`: no BLAS,
//! single-threaded), so that one build script serves the host, Apple and later
//! other targets without CMake. On ARM, integer and float matrix products use
//! Ruy and SSE code goes through simd_utils' NEON mappings, as in Bergamot's
//! Android build; on x86-64, integer products use intgemm and float products
//! Ruy. PCRE2, for the sentence splitter, is built without its JIT, which iOS
//! does not allow.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// Bergamot's translator sources (`inference/src/translator`).
const TRANSLATOR: &[&str] = &[
    "aggregate_batching_pool.cpp",
    "annotation.cpp",
    "batch.cpp",
    "batching_pool.cpp",
    "byte_array_util.cpp",
    "html.cpp",
    "parser.cpp",
    "quality_estimator.cpp",
    "request.cpp",
    "response.cpp",
    "response_builder.cpp",
    "service.cpp",
    "text_processor.cpp",
    "translation_model.cpp",
    "xh_scanner.cpp",
];

/// Marian's sources for `USE_WASM_COMPATIBLE_SOURCE` (`marian-fork/src`).
const MARIAN: &[&str] = &[
    "3rd_party/cnpy/cnpy.cpp",
    "3rd_party/phf/phf.cc",
    "common/aliases.cpp",
    "common/binary.cpp",
    "common/cli_helper.cpp",
    "common/cli_wrapper.cpp",
    "common/config.cpp",
    "common/config_parser.cpp",
    "common/config_validator.cpp",
    "common/fastopt.cpp",
    "common/file_stream.cpp",
    "common/file_utils.cpp",
    "common/filesystem.cpp",
    "common/io.cpp",
    "common/logging.cpp",
    "common/options.cpp",
    "common/signal_handling.cpp",
    "common/types.cpp",
    "common/utils.cpp",
    "common/version.cpp",
    "data/alignment.cpp",
    "data/corpus.cpp",
    "data/corpus_base.cpp",
    "data/corpus_nbest.cpp",
    "data/default_vocab.cpp",
    "data/factored_vocab.cpp",
    "data/sentencepiece_vocab.cpp",
    "data/shortlist.cpp",
    "data/text_input.cpp",
    "data/vocab.cpp",
    "embedder/vector_collector.cpp",
    "graph/expression_graph.cpp",
    "graph/expression_operators.cpp",
    "graph/node.cpp",
    "graph/node_initializers.cpp",
    "graph/node_operators.cpp",
    "layers/convolution.cpp",
    "layers/generic.cpp",
    "layers/loss.cpp",
    "layers/weight.cpp",
    "models/encoder_decoder.cpp",
    "models/model_factory.cpp",
    "models/transformer_stub.cpp",
    "optimizers/clippers.cpp",
    "optimizers/optimizers.cpp",
    "rescorer/score_collector.cpp",
    "rnn/attention.cpp",
    "rnn/cells.cpp",
    "tensors/backend.cpp",
    "tensors/cpu/device.cpp",
    "tensors/cpu/integer_common.cpp",
    "tensors/cpu/prod.cpp",
    "tensors/cpu/tensor_operators.cpp",
    "tensors/cpu/topk.cpp",
    "tensors/cpu/wasm_intgemm_fallback.cpp",
    "tensors/rand.cpp",
    "tensors/tensor.cpp",
    "translator/beam_search.cpp",
    "translator/helpers.cpp",
    "translator/history.cpp",
    "translator/nth_element.cpp",
    "translator/output_collector.cpp",
    "translator/output_printer.cpp",
    "translator/scorers.cpp",
];

/// yaml-cpp, which reads the decoder options (`marian-fork/src/3rd_party/yaml-cpp`).
const YAML: &[&str] = &[
    "binary_renamed.cpp",
    "contrib/graphbuilder.cpp",
    "contrib/graphbuilderadapter.cpp",
    "convert.cpp",
    "directives.cpp",
    "emit.cpp",
    "emitfromevents.cpp",
    "emitter.cpp",
    "emitterstate.cpp",
    "emitterutils.cpp",
    "exceptions.cpp",
    "exp.cpp",
    "memory.cpp",
    "node_data.cpp",
    "nodebuilder.cpp",
    "nodeevents.cpp",
    "null.cpp",
    "ostream_wrapper.cpp",
    "parse.cpp",
    "parser.cpp",
    "regex_yaml.cpp",
    "scanner.cpp",
    "scanscalar.cpp",
    "scantag.cpp",
    "scantoken.cpp",
    "simplekey.cpp",
    "singledocparser.cpp",
    "stream.cpp",
    "tag.cpp",
    "yaml-node.cpp",
];

/// pathie-cpp, Marian's paths (`marian-fork/src/3rd_party/pathie-cpp/src`).
const PATHIE: &[&str] = &[
    "entry_iterator.cpp",
    "errors.cpp",
    "path.cpp",
    "pathie.cpp",
    "pathie_ifstream.cpp",
    "pathie_ofstream.cpp",
    "temp.cpp",
];

/// SentencePiece's library without its trainer (`sentencepiece`).
const SENTENCEPIECE: &[&str] = &[
    "src/bpe_model.cc",
    "src/builtin_pb/sentencepiece.pb.cc",
    "src/builtin_pb/sentencepiece_model.pb.cc",
    "src/case_encoder.cc",
    "src/char_model.cc",
    "src/error.cc",
    "src/filesystem.cc",
    "src/init.cc",
    "src/model_factory.cc",
    "src/model_interface.cc",
    "src/normalizer.cc",
    "src/sentencepiece_processor.cc",
    "src/unigram_model.cc",
    "src/util.cc",
    "src/word_model.cc",
    "third_party/absl/flags/flag.cc",
    "third_party/absl/strings/string_view.cc",
    "third_party/protobuf-lite/arena.cc",
    "third_party/protobuf-lite/arenastring.cc",
    "third_party/protobuf-lite/bytestream.cc",
    "third_party/protobuf-lite/coded_stream.cc",
    "third_party/protobuf-lite/common.cc",
    "third_party/protobuf-lite/extension_set.cc",
    "third_party/protobuf-lite/generated_message_table_driven_lite.cc",
    "third_party/protobuf-lite/generated_message_util.cc",
    "third_party/protobuf-lite/implicit_weak_message.cc",
    "third_party/protobuf-lite/int128.cc",
    "third_party/protobuf-lite/io_win32.cc",
    "third_party/protobuf-lite/message_lite.cc",
    "third_party/protobuf-lite/repeated_field.cc",
    "third_party/protobuf-lite/status.cc",
    "third_party/protobuf-lite/statusor.cc",
    "third_party/protobuf-lite/stringpiece.cc",
    "third_party/protobuf-lite/stringprintf.cc",
    "third_party/protobuf-lite/structurally_valid.cc",
    "third_party/protobuf-lite/strutil.cc",
    "third_party/protobuf-lite/time.cc",
    "third_party/protobuf-lite/wire_format_lite.cc",
    "third_party/protobuf-lite/zero_copy_stream.cc",
    "third_party/protobuf-lite/zero_copy_stream_impl_lite.cc",
];

/// Ruy's portable sources plus its ARM or x86 kernels (`ruy/ruy`). Without
/// cpuinfo, Ruy uses its plain NEON kernels on ARM and its portable C++ ones
/// on x86.
const RUY: &[&str] = &[
    "allocator.cc",
    "apply_multiplier.cc",
    "block_map.cc",
    "blocking_counter.cc",
    "context.cc",
    "context_get_ctx.cc",
    "cpuinfo.cc",
    "ctx.cc",
    "denormal.cc",
    "frontend.cc",
    "have_built_path_for_avx.cc",
    "have_built_path_for_avx2_fma.cc",
    "have_built_path_for_avx512.cc",
    "kernel_arm32.cc",
    "kernel_arm64.cc",
    "kernel_avx.cc",
    "kernel_avx2_fma.cc",
    "kernel_avx512.cc",
    "pack_arm.cc",
    "pack_avx.cc",
    "pack_avx2_fma.cc",
    "pack_avx512.cc",
    "prepacked_cache.cc",
    "prepare_packed_matrices.cc",
    "profiler/instrumentation.cc",
    "system_aligned_alloc.cc",
    "thread_pool.cc",
    "trmul.cc",
    "tune.cc",
    "wait.cc",
];

/// PCRE2's 8-bit library (`pcre2/src`), with the generated character tables.
const PCRE2: &[&str] = &[
    "pcre2_auto_possess.c",
    "pcre2_chkdint.c",
    "pcre2_compile.c",
    "pcre2_compile_cgroup.c",
    "pcre2_compile_class.c",
    "pcre2_config.c",
    "pcre2_context.c",
    "pcre2_convert.c",
    "pcre2_dfa_match.c",
    "pcre2_error.c",
    "pcre2_extuni.c",
    "pcre2_find_bracket.c",
    "pcre2_jit_compile.c",
    "pcre2_maketables.c",
    "pcre2_match.c",
    "pcre2_match_data.c",
    "pcre2_match_next.c",
    "pcre2_newline.c",
    "pcre2_ord2utf.c",
    "pcre2_pattern_info.c",
    "pcre2_script_run.c",
    "pcre2_serialize.c",
    "pcre2_string_utils.c",
    "pcre2_study.c",
    "pcre2_substitute.c",
    "pcre2_substring.c",
    "pcre2_tables.c",
    "pcre2_ucd.c",
    "pcre2_valid_utf.c",
    "pcre2_xclass.c",
];

/// The target's matrix-product configuration.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Arch {
    /// Ruy for integer and float products, simd_utils for SSE code.
    Arm,
    /// intgemm for integer products, Ruy for float ones.
    X86,
}

struct Paths {
    inference: PathBuf,
    marian: PathBuf,
    third_party: PathBuf,
    pcre2: PathBuf,
    generated: PathBuf,
}

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let pins_path = manifest.join("bergamot-sources.json");
    println!("cargo:rerun-if-changed={}", pins_path.display());
    println!("cargo:rerun-if-changed=shim/translator.cpp");
    println!("cargo:rerun-if-env-changed=TACHIAI_BERGAMOT_SOURCE");
    let source = env::var_os("TACHIAI_BERGAMOT_SOURCE")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest.join("../../build/bergamot/source"));
    let stamp = source.join(".tachiai-sources.json");
    println!("cargo:rerun-if-changed={}", stamp.display());
    let pins = fs::read_to_string(&pins_path).expect("bergamot-sources.json");
    if fs::read_to_string(&stamp).ok().as_deref() != Some(pins.as_str()) {
        panic!(
            "The pinned Bergamot sources are missing or out of date in {}. Run \
             `uv run --no-project scripts/fetch-bergamot-sources.py` from the repository root.",
            source.display()
        );
    }

    let arch = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => Arch::Arm,
        Ok("x86_64") => Arch::X86,
        other => panic!("The translator is not built for {other:?}"),
    };
    let inference = source.join("translations/inference");
    let marian = inference.join("marian-fork/src");
    let paths = Paths {
        third_party: marian.join("3rd_party"),
        pcre2: source.join("pcre2/src"),
        generated: out.join("generated"),
        inference,
        marian,
    };
    generate(&paths);
    windows_headers(&out);

    pcre2(&paths);
    ssplit(&paths);
    sentencepiece(&paths, arch);
    third_party(
        &paths,
        arch,
        "tachiai_bergamot_yaml",
        &paths.third_party.join("yaml-cpp"),
        YAML,
        &[],
    );
    // Pathie's UTF-8 file streams, which Marian does not use, build on
    // Windows only against GCC's C++ library; the desktop's Windows build
    // (#950) uses LLVM's, so they are left out there.
    let pathie: Vec<&str> = if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        PATHIE
            .iter()
            .copied()
            .filter(|file| !matches!(*file, "pathie_ifstream.cpp" | "pathie_ofstream.cpp"))
            .collect()
    } else {
        PATHIE.to_vec()
    };
    third_party(
        &paths,
        arch,
        "tachiai_bergamot_pathie",
        &paths.third_party.join("pathie-cpp/src"),
        &pathie,
        &[paths.third_party.join("pathie-cpp/include")],
    );
    ruy(&paths, arch);
    if arch == Arch::X86 {
        intgemm(&paths);
    }
    marian_library(&paths, arch);
    translator(&paths, arch);
    // The system libraries Pathie needs that an executable (the desktop
    // text engine, #950) does not link by default. The Apple apps' package
    // links iconv for their library itself.
    match env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("macos") => println!("cargo:rustc-link-lib=iconv"),
        // Pathie's Windows paths: the shell's path and known-folder
        // functions and the user name.
        Ok("windows") => {
            for library in ["shlwapi", "shell32", "ole32", "advapi32"] {
                println!("cargo:rustc-link-lib={library}");
            }
        }
        _ => {}
    }
}

/// The files CMake would configure: Marian's version and build information,
/// intgemm's compiler support and the PCRE2 configuration and tables.
fn generate(paths: &Paths) {
    let common = paths.generated.join("common");
    fs::create_dir_all(&common).expect("generated/common");
    let version =
        fs::read_to_string(paths.inference.join("marian-fork/VERSION")).expect("marian VERSION");
    let version = version.trim();
    let numbers: Vec<&str> = version.trim_start_matches('v').split('.').collect();
    let [major, minor, patch] = numbers[..] else {
        panic!("Unexpected Marian version {version}");
    };
    write(
        &common.join("project_version.h"),
        &format!(
            "#pragma once\n#define PROJECT_VERSION_FULL \"{version}\"\n#define PROJECT_VERSION \"{version}\"\n\
             #define PROJECT_VERSION_MAJOR {major}\n#define PROJECT_VERSION_MINOR {minor}\n\
             #define PROJECT_VERSION_PATCH {patch}\n"
        ),
    );
    write(
        &common.join("git_revision.h"),
        "#define GIT_REVISION \"\"\n",
    );
    write(
        &common.join("build_info.cpp"),
        "#include \"common/build_info.h\"\n\
         std::string marian::cmakeBuildOptions() { return \"\"; }\n\
         std::string marian::cmakeBuildOptionsAdvanced() { return \"\"; }\n",
    );
    let intgemm = paths.generated.join("intgemm");
    fs::create_dir_all(&intgemm).expect("generated/intgemm");
    write(
        &intgemm.join("intgemm_config.h"),
        "#pragma once\n#define INTGEMM_COMPILER_SUPPORTS_AVX2\n#define INTGEMM_COMPILER_SUPPORTS_AVX512BW\n\
         #define INTGEMM_COMPILER_SUPPORTS_AVX512VNNI\n",
    );
    let sentencepiece = paths.generated.join("sentencepiece");
    fs::create_dir_all(&sentencepiece).expect("generated/sentencepiece");
    write(
        &sentencepiece.join("config.h"),
        "#ifndef CONFIG_H_\n#define CONFIG_H_\n#define VERSION \"0.1.94\"\n#define PACKAGE \"sentencepiece\"\n\
         #define PACKAGE_STRING \"sentencepiece\"\n#endif\n",
    );
    let pcre2 = paths.generated.join("pcre2");
    fs::create_dir_all(&pcre2).expect("generated/pcre2");
    copy(
        &paths.pcre2.join("config.h.generic"),
        &pcre2.join("config.h"),
    );
    copy(&paths.pcre2.join("pcre2.h.generic"), &pcre2.join("pcre2.h"));
    copy(
        &paths.pcre2.join("pcre2_chartables.c.dist"),
        &pcre2.join("pcre2_chartables.c"),
    );
}

/// Windows only: the sources name `Windows.h` and `WinBase.h` as MSVC's
/// headers are spelled; a cross build's mingw-w64 headers are lowercase on a
/// case-sensitive file system, so these forward to them (#950).
fn windows_headers(out: &Path) {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let headers = out.join("windows-headers");
    fs::create_dir_all(&headers).expect("windows-headers");
    write(&headers.join("Windows.h"), "#include <windows.h>\n");
    write(&headers.join("WinBase.h"), "#include <winbase.h>\n");
}

fn write(path: &Path, contents: &str) {
    if fs::read_to_string(path).ok().as_deref() != Some(contents) {
        fs::write(path, contents).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    }
}

fn copy(from: &Path, to: &Path) {
    let contents =
        fs::read_to_string(from).unwrap_or_else(|error| panic!("{}: {error}", from.display()));
    write(to, &contents);
}

/// A compilation with the settings every library shares: no warnings (these
/// are upstream sources), the profile's optimization raised to at least -O2
/// (an unoptimized decoder is unusably slow even for tests) and size-friendly
/// sections.
fn base(cpp: bool) -> cc::Build {
    let mut build = cc::Build::new();
    build
        .cpp(cpp)
        .warnings(false)
        .cargo_warnings(false)
        .flag_if_supported("-w");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        build.include(PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("windows-headers"));
    }
    let profile_opt = env::var("OPT_LEVEL").unwrap_or_default();
    if !matches!(profile_opt.as_str(), "2" | "3" | "s" | "z") {
        build.opt_level(2);
    }
    build.define("NDEBUG", None);
    build
}

/// Marian's definitions for every library it builds.
fn marian_definitions(build: &mut cc::Build, arch: Arch) {
    build
        .define("COMPILE_CPU", "1")
        .define("USE_SENTENCEPIECE", None)
        .define("USE_SSE2", None)
        .define("WASM_COMPATIBLE_SOURCE", None)
        .define("_USE_INTERNAL_STRING_VIEW", None)
        .define("USE_RUY_SGEMM", "1")
        // SentencePiece's bundled protobuf-lite in a namespace of its own,
        // so that it neither clashes with nor merges into the different
        // protobuf ONNX Runtime links into the same library (the text
        // recognizer, #1751). `google` appears in these sources only as
        // that namespace, besides comments and include paths, which the
        // preprocessor does not replace.
        .define("google", "tachiai_bergamot_google")
        .flag_if_supported("-fno-strict-aliasing");
    match arch {
        Arch::Arm => {
            build
                .define("ARM", None)
                .define("FMA", None)
                .define("SSE", None)
                .flag("-flax-vector-conversions");
        }
        Arch::X86 => {
            build.define("USE_INTGEMM", "1");
        }
    }
}

fn pcre2(paths: &Paths) {
    let mut build = base(false);
    build
        .include(paths.generated.join("pcre2"))
        .include(&paths.pcre2)
        .define("HAVE_CONFIG_H", None)
        .define("PCRE2_CODE_UNIT_WIDTH", "8")
        .define("PCRE2_STATIC", None)
        .define("SUPPORT_PCRE2_8", None)
        .define("SUPPORT_UNICODE", None)
        .define("HAVE_ASSERT_H", None)
        .define("HAVE_INTTYPES_H", None)
        .define("HAVE_LIMITS_H", None)
        .define("HAVE_STDINT_H", None)
        .define("HAVE_STDLIB_H", None)
        .define("HAVE_STRING_H", None)
        .file(paths.generated.join("pcre2/pcre2_chartables.c"));
    for file in PCRE2 {
        build.file(paths.pcre2.join(file));
    }
    build.compile("tachiai_bergamot_pcre2");
}

fn ssplit(paths: &Paths) {
    let ssplit = paths.inference.join("3rd_party/ssplit-cpp/src/ssplit");
    let mut build = base(true);
    build
        .std("c++17")
        .include(paths.generated.join("pcre2"))
        .include(&ssplit)
        .define("PCRE2_STATIC", None)
        .file(ssplit.join("regex.cpp"))
        .file(ssplit.join("ssplit.cpp"));
    build.compile("tachiai_bergamot_ssplit");
}

fn sentencepiece(paths: &Paths, arch: Arch) {
    let root = paths.third_party.join("sentencepiece");
    let mut build = base(true);
    marian_definitions(&mut build, arch);
    build
        .std("c++11")
        .define("HAVE_PTHREAD", "1")
        .include(paths.generated.join("sentencepiece"))
        .include(&paths.marian)
        .include(&paths.third_party)
        .include(&root)
        .include(root.join("third_party/protobuf-lite"))
        .include(root.join("src/builtin_pb"));
    for file in SENTENCEPIECE {
        build.file(root.join(file));
    }
    build.compile("tachiai_bergamot_sentencepiece");
}

fn third_party(
    paths: &Paths,
    arch: Arch,
    name: &str,
    root: &Path,
    files: &[&str],
    includes: &[PathBuf],
) {
    let mut build = base(true);
    marian_definitions(&mut build, arch);
    build
        .std("c++11")
        .include(&paths.marian)
        .include(&paths.third_party)
        .include(root);
    if let Some(parent) = root.parent() {
        build.include(parent);
    }
    for include in includes {
        build.include(include);
    }
    for file in files {
        build.file(root.join(file));
    }
    build.compile(name);
}

fn ruy(paths: &Paths, arch: Arch) {
    let root = paths.third_party.join("ruy");
    let mut build = base(true);
    marian_definitions(&mut build, arch);
    build.std("c++14").include(&root);
    for file in RUY {
        build.file(root.join("ruy").join(file));
    }
    build.compile("tachiai_bergamot_ruy");
}

fn intgemm(paths: &Paths) {
    let root = paths.third_party.join("intgemm");
    let mut build = base(true);
    marian_definitions(&mut build, Arch::X86);
    build
        .std("c++11")
        .define("INTGEMM_CPUID_ENVIRONMENT", None)
        .include(&paths.generated)
        .include(&root)
        .file(root.join("intgemm/intgemm.cc"));
    build.compile("tachiai_bergamot_intgemm");
}

/// Include paths of Marian and the translator: the generated files first.
fn marian_includes(build: &mut cc::Build, paths: &Paths) {
    let sentencepiece = paths.third_party.join("sentencepiece");
    build
        .include(&paths.generated)
        .include(&paths.marian)
        .include(&paths.third_party)
        .include(&sentencepiece)
        .include(sentencepiece.join("third_party/protobuf-lite"))
        .include(paths.third_party.join("ruy"))
        .include(paths.third_party.join("intgemm"));
}

fn marian_library(paths: &Paths, arch: Arch) {
    let mut build = base(true);
    marian_definitions(&mut build, arch);
    marian_includes(&mut build, paths);
    build
        .std("gnu++11")
        .file(paths.generated.join("common/build_info.cpp"));
    for file in MARIAN {
        build.file(paths.marian.join(file));
    }
    build.compile("tachiai_bergamot_marian");
}

/// Bergamot's translator and the shim, which the Rust side calls.
fn translator(paths: &Paths, arch: Arch) {
    let mut build = base(true);
    marian_definitions(&mut build, arch);
    marian_includes(&mut build, paths);
    let sources = translator_sources(paths);
    if sources != paths.inference.join("src/translator") {
        build.include(sources.parent().expect("the translator sources' parent"));
    }
    build
        .std("gnu++17")
        .include(&paths.inference)
        .include(paths.inference.join("src"))
        .include(paths.inference.join("3rd_party/ssplit-cpp/src/ssplit"))
        .include(paths.generated.join("pcre2"))
        .define("PCRE2_STATIC", None)
        .file("shim/translator.cpp");
    for file in TRANSLATOR {
        build.file(sources.join(file));
    }
    build.compile("tachiai_bergamot_translator");
}

/// The directory of Bergamot's translator sources to compile. On Windows,
/// a copy whose `aligned.h` takes Windows' aligned allocation on any
/// Windows compiler rather than only on Microsoft's: upstream gives
/// MinGW `posix_memalign`, which Windows lacks (#950). Elsewhere the
/// pinned sources as they are.
fn translator_sources(paths: &Paths) -> PathBuf {
    let original = paths.inference.join("src/translator");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return original;
    }
    let copy = paths.generated.join("windows/translator");
    fs::create_dir_all(&copy).expect("the Windows translator sources");
    for entry in fs::read_dir(&original).expect("the translator sources") {
        let entry = entry.expect("a translator source");
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !(name.ends_with(".cpp") || name.ends_with(".h")) {
            continue;
        }
        let mut text =
            fs::read_to_string(entry.path()).unwrap_or_else(|error| panic!("{name}: {error}"));
        if name == "aligned.h" {
            let windows = [
                (
                    "#ifdef _MSC_VER\n      mem_ = static_cast<T*>(_aligned_malloc",
                    "#ifdef _WIN32\n      mem_ = static_cast<T*>(_aligned_malloc",
                ),
                (
                    "#ifdef _MSC_VER\n      _aligned_free(mem_);",
                    "#ifdef _WIN32\n      _aligned_free(mem_);",
                ),
                (
                    "#include <new>\n",
                    "#include <new>\n#ifdef _WIN32\n#include <malloc.h>\n#endif\n",
                ),
            ];
            for (from, to) in windows {
                assert!(text.contains(from), "aligned.h no longer has {from:?}");
                text = text.replacen(from, to, 1);
            }
        }
        write(&copy.join(&*name), &text);
    }
    copy
}
