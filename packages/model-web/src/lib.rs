//! WebAssembly module of the data model for browsers and Node.
//!
//! The exported records, enums and functions are `tachiai-model`'s own items,
//! built with its `wasm` feature; this crate only links them into the
//! `tachiai_model_web` module. It is separate from `tachiai_core_web`, so the
//! viewer, which needs only the playback core, never loads the model. There is
//! no mirror to maintain.

pub use tachiai_model;
