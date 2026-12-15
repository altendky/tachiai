//! Compiles the C++ shim against an existing bergamot-translator build.
//!
//! BERGAMOT_SRC: the `inference` directory of github.com/mozilla/translations.
//! BERGAMOT_BUILD: its CMake build directory (USE_WASM_COMPATIBLE_SOURCE=ON).

fn main() {
    #[cfg(feature = "bergamot")]
    bergamot();
}

#[cfg(feature = "bergamot")]
fn bergamot() {
    use std::path::PathBuf;
    let src = PathBuf::from(std::env::var("BERGAMOT_SRC").expect("BERGAMOT_SRC"));
    let build = PathBuf::from(std::env::var("BERGAMOT_BUILD").expect("BERGAMOT_BUILD"));
    println!("cargo:rerun-if-changed=shim/bergamot_shim.cpp");
    println!("cargo:rerun-if-env-changed=BERGAMOT_SRC");
    println!("cargo:rerun-if-env-changed=BERGAMOT_BUILD");
    let marian = src.join("marian-fork/src");
    let third = marian.join("3rd_party");
    let mut shim = cc::Build::new();
    shim.cpp(true)
        .std("gnu++17")
        .opt_level(3)
        .define("USE_SSE2", None)
        .define("WASM_COMPATIBLE_SOURCE", None)
        .define("NDEBUG", None)
        .include(&src)
        .include(src.join("src"))
        .include(&marian)
        .include(&third)
        .include(third.join("sentencepiece"))
        .include(third.join("sentencepiece/third_party/protobuf-lite"))
        .include(third.join("intgemm"))
        .include(third.join("ruy"))
        .include(build.join("marian-fork/src/3rd_party/intgemm"))
        .include(build.join("marian-fork/src/3rd_party"))
        .include(build.join("local/include"))
        .include(third.join("onnxjs/src/wasm-ops"))
        .include(third.join("onnxjs/deps/eigen"))
        .include(src.join("3rd_party/ssplit-cpp/src/ssplit"))
        .flag("-w")
        .file("shim/bergamot_shim.cpp")
        .compile("bergamot_shim");
    for (dir, lib) in [
        ("src/translator", "bergamot-translator-source"),
        (".", "marian"),
        (
            "marian-fork/src/3rd_party/sentencepiece/src",
            "sentencepiece_train",
        ),
        (
            "marian-fork/src/3rd_party/sentencepiece/src",
            "sentencepiece",
        ),
        ("marian-fork/src/3rd_party/intgemm", "intgemm"),
        (
            "marian-fork/src/3rd_party/onnxjs/src/wasm-ops",
            "onnx-sgemm",
        ),
        (".", "ssplit"),
    ] {
        println!(
            "cargo:rustc-link-search=native={}",
            build.join(dir).display()
        );
        println!("cargo:rustc-link-lib=static={lib}");
    }
    // ssplit's regular expressions; static so the binary needs no libpcre2.
    println!("cargo:rustc-link-search=native=/usr/lib/x86_64-linux-gnu");
    println!("cargo:rustc-link-lib=static=pcre2-8");
    println!("cargo:rustc-link-lib=dylib=stdc++");
    println!("cargo:rustc-link-lib=dylib=dl");
}
