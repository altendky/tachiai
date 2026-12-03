//! WebAssembly module for browsers and Node.
//!
//! The exported records, enums and functions are `tachiai-core`'s and
//! `tachiai-model`'s own items, built with their `wasm` features; this crate
//! only links them into the `tachiai_core_web` module. There is no mirror to
//! maintain.

pub use tachiai_core::*;
pub use tachiai_model;
