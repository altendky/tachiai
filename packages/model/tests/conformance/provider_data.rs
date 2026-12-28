//! The provider-data store (#1995) and its merge into saved streams.

use tachiai_model::provider_data::*;

crate::functions! {
    provider_data_new() -> opaque;
    provider_data_from_json(plain json) -> opaque or error;
    provider_data_load(plain json) -> opaque;
    provider_data_to_json(opaque store) -> plain or error;
    provider_data_merge(opaque store, plain reads, plain now_ms) -> opaque or error;
    provider_data_prune(opaque store, plain now_ms) -> opaque;
    provider_data_lookup(opaque store, plain instance, plain resource) -> plain;
    provider_data_records(opaque store) -> plain;
    provider_data_stale(plain record, plain field, plain now_ms) -> plain;
    stream_merge_provider_data(plain stream, plain record) -> plain;
    stream_list_merge_provider_data(plain list, opaque store) -> plain;
    provider_data_listed(plain entry, plain read_at_ms) -> plain;
    provider_data_refreshed(plain entry, plain unread, plain read_at_ms) -> plain;
    provider_data_replay_lengths(plain instance, plain lengths, plain read_at_ms) -> plain;
    provider_data_live_status(plain instance, plain resource, plain live, plain read_at_ms) -> plain;
}
