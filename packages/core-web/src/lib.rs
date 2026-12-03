//! WebAssembly module for browsers and Node.
//!
//! The exported records, enums and functions are `tachiai-core`'s own items,
//! built with its `wasm` feature; this crate only links them into the
//! `tachiai_core_web` module. The data model is a separate module
//! (`tachiai-model-web`), so loading the playback core never loads it. There
//! is no mirror to maintain.

pub use tachiai_core::*;
