//! Native library for the generated Kotlin and Swift bindings.
//!
//! The exported records, enums and functions are `tachiai-core`'s and
//! `tachiai-model`'s own items, built with their `uniffi` features; this crate
//! only links them into the `tachiai_core_ffi` shared/static library. Each
//! crate is its own UniFFI namespace (`net.fstab.tachiai.core` and
//! `net.fstab.tachiai.model` in Kotlin). There is no mirror to maintain.
//! With the `translator` feature, the Apple build also links
//! `tachiai-translator`, the shared translator (`TachiaiTranslator` in Swift),
//! and with `ocr`, `tachiai-ocr`, the shared text recognizer (`TachiaiOcr`).

pub use tachiai_core::*;
pub use tachiai_model;
#[cfg(feature = "ocr")]
pub use tachiai_ocr;
#[cfg(feature = "translator")]
pub use tachiai_translator;
