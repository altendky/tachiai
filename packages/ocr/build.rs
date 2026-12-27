//! Links the pinned static ONNX Runtime (#1751) that
//! `scripts/fetch-onnxruntime.py` unpacks into `build/onnxruntime/<target>`
//! (or `TACHIAI_ONNXRUNTIME`, a directory of such target directories).
//!
//! `ort-sys` is built with `disable-linking`, so nothing is downloaded while
//! building; this script names the library and what it needs instead. tvOS has
//! no prebuilt library: there the crate compiles without ONNX Runtime. With
//! the `load-dynamic` feature (the desktop text engine, #950) nothing is
//! linked either: ONNX Runtime's shared library is loaded at run time.

use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let pins_path = manifest.join("onnxruntime-binaries.json");
    println!("cargo:rerun-if-changed={}", pins_path.display());
    println!("cargo:rerun-if-env-changed=TACHIAI_ONNXRUNTIME");
    let target = env::var("TARGET").expect("TARGET");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("tvos")
        || env::var_os("CARGO_FEATURE_LOAD_DYNAMIC").is_some()
    {
        return;
    }
    let root = env::var_os("TACHIAI_ONNXRUNTIME")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest.join("../../build/onnxruntime"));
    let directory = root.join(&target);
    let stamp = directory.join(".tachiai-onnxruntime.json");
    println!("cargo:rerun-if-changed={}", stamp.display());
    let pins = fs::read_to_string(&pins_path).expect("onnxruntime-binaries.json");
    if fs::read_to_string(&stamp).ok().as_deref() != Some(pins.as_str()) {
        panic!(
            "The pinned ONNX Runtime for {target} is missing or out of date in {}. Run \
             `uv run --no-project scripts/fetch-onnxruntime.py {target}` from the repository root.",
            directory.display()
        );
    }
    println!("cargo:rustc-link-search=native={}", directory.display());
    println!("cargo:rustc-link-lib=static=onnxruntime");
    if target.contains("apple") {
        // The Apple builds include ONNX Runtime's Core ML provider, which is
        // not used but referenced.
        println!("cargo:rustc-link-lib=c++");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=CoreML");
    } else {
        println!("cargo:rustc-link-lib=stdc++");
    }
}
