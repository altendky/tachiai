//! Native library for the generated Kotlin and Swift bindings.
//!
//! The exported records, enums and functions are `tachiai-core`'s and
//! `tachiai-model`'s own items, built with their `uniffi` features; this crate
//! only links them into the `tachiai_core_ffi` shared/static library. Each
//! crate is its own UniFFI namespace (`net.fstab.tachiai.core` and
//! `net.fstab.tachiai.model` in Kotlin). There is no mirror to maintain.
//! With the `translator` feature, the Apple build also links
//! `tachiai-translator`, the shared translator (`TachiaiTranslator` in Swift),
//! with `ocr`, `tachiai-ocr`, the shared text recognizer (`TachiaiOcr`), and
//! with `script-page`, `tachiai-script-page`, a page without a browser for
//! ABEMA's scripts (`TachiaiScriptPage`).

pub use tachiai_core::*;
pub use tachiai_model;
#[cfg(feature = "ocr")]
pub use tachiai_ocr;
#[cfg(feature = "script-page")]
pub use tachiai_script_page;
#[cfg(feature = "translator")]
pub use tachiai_translator;
