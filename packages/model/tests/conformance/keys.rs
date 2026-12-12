//! Pair offsets and replay positions, with their legacy migrations.

use tachiai_model::legacy::android_keys::*;
use tachiai_model::legacy::web_pair_offsets::*;
use tachiai_model::legacy::web_replay_positions::*;
use tachiai_model::pair_offset::*;
use tachiai_model::replay_position::*;

crate::functions! {
    pair_offset_feeds_identity(plain a, plain b) -> plain or error;
    pair_offset_legacy_web_identity(plain a, plain b) -> plain or error;
    pair_offsets_from_json(plain json) -> plain or error;
    pair_offsets_to_json(plain offsets) -> plain or error;
    pair_offsets_lookup(plain offsets, plain identity) -> plain;
    pair_offsets_put(plain offsets, plain identity, plain preference) -> plain or error;
    pair_offsets_forget(plain offsets, plain identity) -> plain;
    pair_offsets_adopt_legacy_key(plain offsets, plain identity, plain legacy) -> plain or error;
    pair_offset_preference_problem(plain preference) -> plain;
    is_stored_key(plain key) -> plain;
    replay_position_resource_key(plain provider, plain resource) -> plain or error;
    replay_positions_from_json(plain json) -> plain or error;
    replay_positions_read(plain json) -> plain;
    replay_positions_to_json(plain positions) -> plain or error;
    replay_positions_record(plain positions, plain updates) -> plain or error;
    replay_positions_forget(plain positions, plain keys) -> plain or error;
    replay_positions_lookup(plain positions, plain key) -> plain;
    replay_position_keys_problem(plain keys, plain duplicates) -> plain;
    replay_position_updates_problem(plain updates) -> plain;
    migrate_from_android_pair_offsets(bytes plain) -> plain or error;
    migrate_from_android_replay_positions(bytes plain) -> plain or error;
    migrate_from_web_pair_offsets(plain json) -> plain or error;
    migrate_from_web_replay_positions(plain json) -> plain or error;
}
