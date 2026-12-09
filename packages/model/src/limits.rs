//! Every numeric limit of the model, as named constants.
//!
//! Bindings read them through [`model_limits`]. Byte limits for whole
//! documents are next to each document type (`MAX_*_DOCUMENT_BYTES`), sized by
//! a unit test that builds the largest valid document of that type.

use crate::export;

pub const MAX_PROVIDER_INSTANCES: u32 = 16;
/// The core route engine's limit, which the model's setup documents keep.
pub const MAX_PROVIDER_ROUTES: u32 = tachiai_core::MAX_PROVIDER_ROUTES as u32;
pub const MAX_PREVIOUS_ROUTES: u32 = 32;
pub const MAX_ROUTE_PROFILES: u32 = 8;
pub const MAX_STREAMS_PER_PROVIDER: u32 = 32;
pub const MAX_DISCOVERY_RESULTS: u32 = 500;
pub const MAX_TEXT_SETTINGS_ENTRIES: u32 = 64;
pub const MAX_PAIR_OFFSET_RECORDS: u32 = 64;
/// The core's pair-offset and replay-position limits, which the model's
/// documents keep.
pub const MAX_PAIR_OFFSET_MS: i64 = tachiai_core::MAX_PAIR_OFFSET_MS;
pub const MAX_REPLAY_POSITIONS: u32 = tachiai_core::MAX_REPLAY_POSITION_RECORDS as u32;
pub const MAX_REPLAY_POSITION_MS: i64 = tachiai_core::MAX_REPLAY_POSITION_MS;
/// One route import and one stored route configuration, in UTF-8 bytes.
pub const ROUTE_IMPORT_LIMIT: u32 = 8192;
/// One public-link input, in UTF-16 code units.
pub const MAX_LINK_INPUT: u32 = 2048;

/// Provider default and custom names, and route name snapshots.
pub const MAX_PROVIDER_NAME: u32 = 64;
/// Stream and episode titles, and every catalog entry's title.
pub const MAX_STREAM_TITLE: u32 = 160;
/// A catalog's own labels: collection and child-group titles and action
/// labels.
pub const MAX_CATALOG_LABEL: u32 = 64;
/// Saved route profile names: the core's limit, which its failures' route
/// titles keep.
pub const MAX_ROUTE_NAME: u32 = tachiai_core::MAX_ROUTE_NAME;
/// Sync device names.
pub const MAX_DEVICE_NAME: u32 = 64;

/// `Number.MAX_SAFE_INTEGER`: the largest epoch or duration in milliseconds.
pub const MAX_MS: i64 = 9_007_199_254_740_991;
/// The largest scheduled start, in epoch milliseconds.
pub const MAX_SCHEDULED_START_MS: i64 = 99_999_999_999_000;
/// Listed and replay lengths, in seconds.
pub const MAX_CATALOG_DURATION_SECONDS: i64 = 604_800;

/// Unknown fields kept per object, and the encoded size of each.
pub const MAX_EXTRA_FIELDS: u32 = 16;
pub const MAX_EXTRA_FIELD_BYTES: u32 = 16 * 1024;

/// Every model limit, for bindings that cannot read Rust constants.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelLimits {
    pub max_provider_instances: u32,
    pub max_provider_routes: u32,
    pub max_previous_routes: u32,
    pub max_route_profiles: u32,
    pub max_streams_per_provider: u32,
    pub max_discovery_results: u32,
    pub max_text_settings_entries: u32,
    pub max_pair_offset_records: u32,
    pub max_pair_offset_ms: i64,
    pub max_replay_positions: u32,
    pub max_replay_position_ms: i64,
    pub route_import_limit: u32,
    pub max_link_input: u32,
    pub max_provider_name: u32,
    pub max_stream_title: u32,
    pub max_catalog_label: u32,
    pub max_route_name: u32,
    pub max_device_name: u32,
    pub max_ms: i64,
    pub max_scheduled_start_ms: i64,
    pub max_catalog_duration_seconds: i64,
    pub max_extra_fields: u32,
    pub max_extra_field_bytes: u32,
}

/// The model's limits.
#[export]
pub fn model_limits() -> ModelLimits {
    ModelLimits {
        max_provider_instances: MAX_PROVIDER_INSTANCES,
        max_provider_routes: MAX_PROVIDER_ROUTES,
        max_previous_routes: MAX_PREVIOUS_ROUTES,
        max_route_profiles: MAX_ROUTE_PROFILES,
        max_streams_per_provider: MAX_STREAMS_PER_PROVIDER,
        max_discovery_results: MAX_DISCOVERY_RESULTS,
        max_text_settings_entries: MAX_TEXT_SETTINGS_ENTRIES,
        max_pair_offset_records: MAX_PAIR_OFFSET_RECORDS,
        max_pair_offset_ms: MAX_PAIR_OFFSET_MS,
        max_replay_positions: MAX_REPLAY_POSITIONS,
        max_replay_position_ms: MAX_REPLAY_POSITION_MS,
        route_import_limit: ROUTE_IMPORT_LIMIT,
        max_link_input: MAX_LINK_INPUT,
        max_provider_name: MAX_PROVIDER_NAME,
        max_stream_title: MAX_STREAM_TITLE,
        max_catalog_label: MAX_CATALOG_LABEL,
        max_route_name: MAX_ROUTE_NAME,
        max_device_name: MAX_DEVICE_NAME,
        max_ms: MAX_MS,
        max_scheduled_start_ms: MAX_SCHEDULED_START_MS,
        max_catalog_duration_seconds: MAX_CATALOG_DURATION_SECONDS,
        max_extra_fields: MAX_EXTRA_FIELDS,
        max_extra_field_bytes: MAX_EXTRA_FIELD_BYTES,
    }
}
