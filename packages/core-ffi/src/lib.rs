//! Native library for the generated Kotlin and Swift bindings.
//!
//! The exported records, enums and functions are `tachiai-core`'s own items,
//! built with its `uniffi` feature; this crate only links them into the
//! `tachiai_core_ffi` shared/static library. There is no mirror to maintain.

pub use tachiai_core::*;
