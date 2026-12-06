//! Decoders for the platforms' legacy formats and `migrate_from_*` helpers
//! that return canonical documents. Platforms run them inside their own
//! locks and follow the design's write, verify, then delete procedure.

pub mod android_grants;
pub mod android_keys;
pub mod android_routes;
pub mod android_setup;
pub mod desktop_grants;
pub mod java_data;
pub mod web_grants;
pub mod web_pair_offsets;
pub mod web_replay_positions;
pub mod web_routes;
pub mod web_setup;
