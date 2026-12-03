//! Decoders for the platforms' legacy formats and `migrate_from_*` helpers
//! that return canonical documents. Platforms run them inside their own
//! locks and follow the design's write, verify, then delete procedure.

pub mod java_data;
