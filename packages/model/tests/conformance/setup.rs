//! Provider registry, stream lists, quality, viewer selection, text
//! settings, the setup bundle and their legacy migrations.

use tachiai_model::legacy::android_setup::*;
use tachiai_model::legacy::web_setup::*;
use tachiai_model::provider::*;
use tachiai_model::quality::*;
use tachiai_model::selection::*;
use tachiai_model::setup::*;
use tachiai_model::stream::*;
use tachiai_model::text_settings::*;

crate::functions! {
    provider_registry_from_json(bytes json) -> plain or error;
    provider_registry_to_json(plain registry) -> bytes or error;
    provider_registry_problem(plain registry) -> plain;
    provider_registry_uncommitted_default() -> plain;
    provider_registry_next_default_name(plain registry, plain service) -> plain;
    provider_registry_create(plain registry, plain service, plain id) -> plain or error;
    provider_registry_add(plain registry, plain instance) -> plain or error;
    provider_registry_rename(plain registry, plain id, plain custom_name) -> plain or error;
    provider_registry_set_routes(plain registry, plain id, plain routes) -> plain or error;
    provider_registry_remove(plain registry, plain id) -> plain or error;
    provider_registry_reorder(plain registry, plain order) -> plain or error;
    route_pool_problem(plain routes) -> plain;
    quality_preference_problem(plain quality) -> plain;
    stream_list_from_json(bytes json, plain instance, plain provider) -> plain or error;
    stream_list_to_json(plain list) -> bytes or error;
    stream_list_new(plain instance, plain provider) -> plain or error;
    stream_list_problem(plain list) -> plain;
    stream_list_add(plain list, plain stream) -> plain or error;
    stream_list_remove(plain list, plain id) -> plain or error;
    stream_list_reorder(plain list, plain order) -> plain or error;
    stream_list_move(plain list, plain id, plain delta) -> plain or error;
    stream_list_refresh(plain list, plain entry) -> plain or error;
    stream_list_set_quality(plain list, plain id, plain quality) -> plain or error;
    stream_lists_id_problem(plain lists) -> plain;
    viewer_selection_from_json(bytes json) -> plain or error;
    viewer_selection_to_json(plain selection) -> bytes or error;
    viewer_selection_problem(plain selection) -> plain;
    viewer_selection_assign(plain selection, plain slot, plain stream, plain instance, plain checked) -> plain;
    viewer_selection_assign_episode(plain selection, plain slot, plain stream, plain instance, plain episode, plain checked) -> plain;
    viewer_selection_resolved_in(plain selection, plain registry, plain lists) -> plain;
    decode_android_episode_choice(plain encoded) -> plain;
    text_settings_from_json(bytes json) -> plain or error;
    text_settings_to_json(plain settings) -> bytes or error;
    text_settings_problem(plain settings) -> plain;
    text_settings_language(plain settings, plain instance, plain service) -> plain;
    text_settings_set_language(plain settings, plain instance, plain service, plain language, plain existing) -> plain or error;
    text_settings_set_frame_text(plain settings, plain instance, plain on, plain existing) -> plain or error;
    text_settings_set_provider_text(plain settings, plain instance, plain on, plain existing) -> plain or error;
    text_settings_without_instance(plain settings, plain instance) -> plain;
    source_language_from_tag(plain tag) -> plain;
    source_language_tag(plain language) -> plain;
    source_language_default(plain service) -> plain;
    setup_bundle_from_json(bytes json) -> plain or error;
    setup_bundle_to_json(plain bundle) -> bytes or error;
    setup_bundle_problem(plain bundle) -> plain;
    setup_bundle_uncommitted_default() -> plain;
    migrate_from_android_provider_instances(bytes plain) -> plain or error;
    migrate_from_android_legacy_setups(bytes provider_setup, bytes source_setup) -> plain or error;
    migrate_from_android_stream_list(bytes plain, plain instance, plain provider) -> plain or error;
    migrate_from_android_viewer_selection(bytes plain) -> plain or error;
    migrate_from_android_text_settings(bytes plain) -> plain or error;
    migrate_from_web_app_config(plain config, plain quality) -> plain or error;
}
