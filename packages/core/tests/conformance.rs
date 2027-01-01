//! Runs the shared conformance vectors in `conformance/` against the Rust core.
//!
//! The Kotlin (`apps/android/core`) and TypeScript (`packages/core-web/tests`)
//! runners execute the same files through their generated bindings. Arguments
//! must be written in canonical form (every field present, `null` for `None`),
//! so a misspelled or missing key fails here instead of silently meaning
//! `None` on one platform. Bytes (`Vec<u8>`) are written as the model's
//! vectors write them (`packages/model/tests/conformance/main.rs`), and so
//! are opaque handles: an argument is the call producing it,
//! `{"$call": "function", "input": {…}}`, and a suite whose function returns
//! one names a `view` function that renders it (as `{"ok": view}` or
//! `{"error": value}` when the function returns a `Result`).

use std::any::Any;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use tachiai_core::*;

/// JavaScript bindings carry integers as `number`; vectors must fit exactly.
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

struct Call<'a> {
    input: &'a Map<String, Value>,
    used: BTreeSet<String>,
}

impl<'a> Call<'a> {
    fn new(input: &'a Map<String, Value>) -> Self {
        Self {
            input,
            used: BTreeSet::new(),
        }
    }

    fn arg<T: DeserializeOwned + Serialize>(&mut self, parameter: &str) -> Result<T, String> {
        let name = camel_case(parameter);
        let value = self
            .input
            .get(&name)
            .ok_or_else(|| format!("missing argument `{name}` (write null for None)"))?;
        let parsed: T = serde_json::from_value(value.clone())
            .map_err(|error| format!("argument `{name}`: {error}"))?;
        let canonical = serde_json::to_value(&parsed).map_err(|error| error.to_string())?;
        if &canonical != value {
            return Err(format!(
                "argument `{name}` is not in canonical form; expected {canonical}"
            ));
        }
        self.used.insert(name);
        Ok(parsed)
    }

    /// A `Vec<u8>` argument: `{"utf8": "text"}` or `{"hex": "00ff"}`.
    fn bytes(&mut self, parameter: &str) -> Result<Vec<u8>, String> {
        let name = camel_case(parameter);
        let value = self
            .input
            .get(&name)
            .ok_or_else(|| format!("missing argument `{name}`"))?;
        let object = value.as_object().filter(|object| object.len() == 1);
        let bytes = match object.and_then(|object| object.iter().next()) {
            Some((key, Value::String(text))) if key == "utf8" => Some(text.as_bytes().to_vec()),
            Some((key, Value::String(text))) if key == "hex" => hex(text),
            _ => None,
        };
        let bytes = bytes.ok_or_else(|| {
            format!("argument `{name}`: bytes are written {{\"utf8\": …}} or {{\"hex\": …}}")
        })?;
        self.used.insert(name);
        Ok(bytes)
    }

    /// An opaque argument: `{"$call": "function", "input": {…}}`, a call of
    /// a function returning a handle.
    fn opaque(&mut self, parameter: &str) -> Result<Arc<dyn Any + Send + Sync>, String> {
        let name = camel_case(parameter);
        let value = self
            .input
            .get(&name)
            .ok_or_else(|| format!("missing argument `{name}`"))?;
        let written = value
            .as_object()
            .filter(|object| object.len() == 2)
            .and_then(|object| {
                Some((
                    object.get("$call")?.as_str()?,
                    object.get("input")?.as_object()?,
                ))
            });
        let (function, input) = written.ok_or_else(|| {
            format!("argument `{name}`: an opaque argument is written {{\"$call\": …, \"input\": {{…}}}}")
        })?;
        let handle =
            opaque_call(function, input).map_err(|error| format!("argument `{name}`: {error}"))?;
        self.used.insert(name);
        Ok(handle)
    }

    fn finish(self) -> Result<(), String> {
        match self.input.keys().find(|key| !self.used.contains(*key)) {
            Some(unknown) => Err(format!("unknown argument `{unknown}`")),
            None => Ok(()),
        }
    }
}

/// An opaque argument as the type its function takes.
fn opaque_ref<T: Any>(handle: &Arc<dyn Any + Send + Sync>) -> Result<&T, String> {
    handle
        .downcast_ref::<T>()
        .ok_or_else(|| "an opaque argument has the wrong type".to_owned())
}

/// The functions returning a handle, for opaque arguments and `view` suites.
fn opaque_call(
    function: &str,
    input: &Map<String, Value>,
) -> Result<Arc<dyn Any + Send + Sync>, String> {
    if let Some(made) = fallible_opaque_call(function, input) {
        return made?.map_err(|error| format!("its call failed with {error}"));
    }
    let mut call = Call::new(input);
    let handle: Arc<dyn Any + Send + Sync> = match function {
        "live_cache_index_new" => {
            live_cache_index_new(call.arg("max_bytes")?, call.arg("record_margin_ms")?)
        }
        "glossary_new" => glossary_new(call.arg("entries")?, call.arg("words")?),
        "glossary_from_batches" => glossary_from_batches(call.arg("batches")?),
        "glossary_select" => {
            let glossary = call.opaque("glossary")?;
            glossary_select(opaque_ref(&glossary)?, call.arg("names")?)
        }
        "sumo_glossary" => sumo_glossary(call.arg("lists")?),
        "translation_model_download_new" => translation_model_download_new(call.arg("file")?),
        "translator_state_new" => translator_state_new(call.arg("cache_entries")?),
        "frame_text_model_download_new" => frame_text_model_download_new(call.arg("file")?),
        "translation_model_lifecycle_new" => translation_model_lifecycle_new(),
        "frame_text_model_lifecycle_new" => frame_text_model_lifecycle_new(),
        other => return Err(format!("`{other}` returns no handle")),
    };
    call.finish()?;
    Ok(handle)
}

/// A handle, or the error its function returned.
type Made = Result<Arc<dyn Any + Send + Sync>, Value>;

fn made<T: Any + Send + Sync, E: Serialize>(result: Result<Arc<T>, E>) -> Result<Made, String> {
    match result {
        Ok(handle) => Ok(Ok(handle)),
        Err(error) => Ok(Err(output(error)?)),
    }
}

/// The functions returning `Result<Arc<T>, E>`, whose suites compare
/// `{"ok": view}` or `{"error": value}`; `None` for any other function.
fn fallible_opaque_call(
    function: &str,
    input: &Map<String, Value>,
) -> Option<Result<Made, String>> {
    if !FALLIBLE_OPAQUE_FUNCTIONS.contains(&function) {
        return None;
    }
    let mut call = Call::new(input);
    let result = (|| match function {
        "route_transfer_sender_start" => made(route_transfer_sender_start(
            call.arg("code")?,
            call.arg("configuration")?,
            call.bytes("seed")?,
        )),
        "route_transfer_receive_start" => made(route_transfer_receive_start(call.bytes("seed")?)),
        "route_transfer_receive_session" => {
            let receive = call.opaque("receive")?;
            made(route_transfer_receive_session(opaque_ref(&receive)?))
        }
        other => Err(format!("no conformance entry for function `{other}`")),
    })();
    Some(result.and_then(|made| call.finish().map(|()| made)))
}

/// The functions returning `Result<Arc<T>, E>`, which have vectors through
/// a `view`.
const FALLIBLE_OPAQUE_FUNCTIONS: &[&str] = &[
    "route_transfer_sender_start",
    "route_transfer_receive_start",
    "route_transfer_receive_session",
];

/// The functions rendering a handle for a suite's `view`.
fn view_of(view: &str, handle: &Arc<dyn Any + Send + Sync>) -> Result<Value, String> {
    match view {
        "live_cache_index_summary" => output(live_cache_index_summary(opaque_ref(handle)?)),
        "glossary_mismatches" => output(glossary_mismatches(opaque_ref(handle)?)),
        "translation_model_download_progress" => {
            output(translation_model_download_progress(opaque_ref(handle)?))
        }
        "translator_state_availability" => {
            output(translator_state_availability(opaque_ref(handle)?))
        }
        "frame_text_model_download_progress" => {
            output(frame_text_model_download_progress(opaque_ref(handle)?))
        }
        "translation_model_lifecycle_loaded" => {
            output(translation_model_lifecycle_loaded(opaque_ref(handle)?))
        }
        "frame_text_model_lifecycle_failed_at" => {
            output(frame_text_model_lifecycle_failed_at(opaque_ref(handle)?))
        }
        "route_transfer_session_state" => output(route_transfer_session_state(opaque_ref(handle)?)),
        "route_transfer_receive_state" => output(route_transfer_receive_state(opaque_ref(handle)?)),
        other => Err(format!("`{other}` is not a view")),
    }
}

/// The functions returning a handle, which have vectors through a `view`.
const OPAQUE_FUNCTIONS: &[&str] = &[
    "live_cache_index_new",
    "glossary_new",
    "glossary_from_batches",
    "glossary_select",
    "sumo_glossary",
    "translation_model_download_new",
    "translator_state_new",
    "frame_text_model_download_new",
    "translation_model_lifecycle_new",
    "frame_text_model_lifecycle_new",
];

fn output<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

/// Pairs of hex digits as bytes, or `None`.
fn hex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|start| u8::from_str_radix(text.get(start..start + 2)?, 16).ok())
        .collect()
}

/// A bytes result: `{"utf8": text}` when the bytes are valid UTF-8 and
/// `{"hex": "00ff"}` otherwise, as the Kotlin and JavaScript runners render it.
struct Bytes(Vec<u8>);

impl Serialize for Bytes {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match std::str::from_utf8(&self.0) {
            Ok(text) => serde_json::json!({ "utf8": text }),
            Err(_) => serde_json::json!({
                "hex": self.0.iter().map(|byte| format!("{byte:02x}")).collect::<String>()
            }),
        }
        .serialize(serializer)
    }
}

/// A fallible function's result: `{"ok": value}` or `{"error": value}`, as
/// the Kotlin and JavaScript runners compare a thrown error.
fn fallible<T: Serialize, E: Serialize>(result: Result<T, E>) -> Result<Value, String> {
    match result {
        Ok(value) => Ok(serde_json::json!({ "ok": output(value)? })),
        Err(error) => Ok(serde_json::json!({ "error": output(error)? })),
    }
}

/// Plain or fallible output, by the line's optional `-> Result`, and bytes
/// by `-> Result bytes`.
macro_rules! outcome {
    ($result:expr) => {
        output($result)
    };
    ($result:expr, Result) => {
        fallible($result)
    };
    ($result:expr, Result bytes) => {
        fallible($result.map(Bytes))
    };
}

/// A parameter's value; `#[bytes]` marks a `Vec<u8>`.
macro_rules! argument {
    ($call:ident, $parameter:ident) => {
        $call.arg(stringify!($parameter))?
    };
    ($call:ident, $parameter:ident, bytes) => {
        $call.bytes(stringify!($parameter))?
    };
    ($call:ident, $parameter:ident, opaque) => {
        opaque_ref(&$call.opaque(stringify!($parameter))?)?
    };
}

/// One line per exported function: its name and parameter names (`#[bytes]`
/// before a `Vec<u8>` parameter, `#[opaque]` before a handle), and `-> Result` for a function that
/// returns one (`-> Result bytes` when it holds a `Vec<u8>`).
macro_rules! functions {
    ($($name:ident($($(#[$kind:ident])? $parameter:ident),*) $(-> $fallible:ident $($returns:ident)?)?;)*) => {
        const FUNCTIONS: &[&str] = &[$(stringify!($name)),*];

        fn invoke(function: &str, input: &Map<String, Value>) -> Result<Value, String> {
            match function {
                $(stringify!($name) => {
                    // Functions without parameters leave `call` unused.
                    #[allow(unused_mut)]
                    let mut call = Call::new(input);
                    let result = $name($(argument!(call, $parameter $(, $kind)?)),*);
                    call.finish()?;
                    outcome!(result $(, $fallible $($returns)?)?)
                })*
                other => Err(format!("no conformance entry for function `{other}`")),
            }
        }
    };
}

functions! {
    content_time_ms(context);
    event_mark_offset_ms(marked_a_ms, current_a_ms, marked_b_ms, current_b_ms);
    plan_absolute_seek(context, target_ms);
    plan_live_default(context);
    plan_relative_seek(context, delta_ms);
    command_seek_step(reissues, report);
    catalog_access_text(access);
    catalog_duration(seconds);
    catalog_entry_details_text(details);
    catalog_failure_notice(failure, retry_at_epoch_ms);
    collection_episodes_failure(failure);
    collection_episodes_apply(state, events);
    collection_episodes_footer(loading, failed, more, listed);
    catalog_limits();
    catalog_metadata_refresh_text(access);
    catalog_navigation_apply(state, events);
    catalog_notice_text(notice);
    catalog_page_apply(state, events);
    catalog_page_tail(state);
    replay_length_accepted(asked, found);
    replay_length_finish(outcome, current);
    replay_length_next(candidates);
    replay_length_limits();
    abema_catalog_labels();
    twitch_catalog_labels();
    twitch_catalog_denied_labels();
    twitch_catalog_access(state, failure);
    twitch_catalog_account_failure(state);
    abema_startup_read_failure(failure);
    twitch_startup_read_failure(state, failure);
    catalog_listing_kind(children, lookup, search);
    catalog_back_line(kind, place);
    catalog_child_heading_text(heading_prefix, title);
    catalog_retry_line(streams_unreadable, failure, capabilities_known, no_route);
    catalog_link_notice(already_configured, at_limit);
    catalog_add_refusal(already_configured, at_limit, other_provider);
    catalog_access_failure(access);
    catalog_listing_access(capabilities_known, access);
    catalog_retry_action(state);
    find_streams_start(setup);
    find_streams_next(state, event);
    catalog_search_input(text);
    catalog_collection_id_valid(id);
    catalog_child_group_id_valid(id);
    catalog_cursor_valid(cursor);
    twitch_unavailable_title(video, identity);
    twitch_unchecked_video_title(id);
    diagnostic_event_line(tag, event, fields);
    diagnostic_page_tags();
    diagnostic_limits();
    diagnostic_line(tag, fields);
    diagnostic_speed_ppm(rate);
    abema_sign_in_ended_unsaved_fields();
    operation_stats_limits();
    operation_stats_name_valid(kind, name);
    operation_stats_drain(window, now_ms, force);
    viewer_main_step_fields(step, ms);
    native_playback_liveness_tracker();
    native_playback_liveness_observe(tracker, sample);
    // A live feed's rewind recording and the player's tuning (#1375).
    hls_recorder_references(text);
    hls_recorder_rewrite(input);
    hls_recorder_report_due(previous, refresh, now_ms, last_logged_ms);
    hls_recorder_behind_live(previous, rendition, refresh);
    live_cache_limits();
    live_cache_available_bytes(available_bytes);
    dash_period_id(id);
    dash_period_key(id, start_ms);
    native_host_limits();
    live_cache_rendition(candidates, refreshed, active);
    live_recorded_format(formats, recorded);
    live_recorded_rendition_pinned(provider_window_ms, behind_live_ms);
    live_cache_record_due_ms(newest_end_ms, provider_window_ms, record_margin_ms);
    live_cache_horizon_ms(newest_end_ms, provider_window_ms, behind_live_ms);
    live_cache_byte_evictions(bodies, stored_bytes, max_bytes);
    live_cache_index_apply(#[opaque] index, operations);
    live_cache_index_summary(#[opaque] index);
    dash_retention_limits();
    dash_live_window_extension_ms(window_ms, behind_live_ms);
    dash_timeline_retention(input);
    dash_retained_periods(previous, server, retainable);
    dash_periods_out_of_sync(previous_starts_ms, first_start_ms, count);
    dash_segment_window(input);
    dash_segment_range(input);
    native_player_tuning();
    player_buffer_policy();
    hls_playlist_admission(text);
    hls_key_hosts(text, address);
    hls_playlist_references(text);
    hls_replace_references(text, addresses);
    hls_unused_tags(text, keys);
    hls_key_bytes();
    live_gateway_playlist(text, keys);
    live_gateway_listing(input);
    live_gateway_retry_ms(request, failure, failed_attempts);
    live_gateway_feed_failure(request, failure, live);
    live_gateway_speed_add(speed, bytes, elapsed_ms, now_ms);
    live_gateway_peak_bit_rate(input);
    live_gateway_stalled(input);
    live_gateway_stall_failure();
    live_gateway_silent_failure(silent, live);
    // A live DASH manifest served as HLS (#1733).
    dash_hls_plan(input);
    dash_hls_multivariant(plan, addresses);
    dash_hls_variant_bandwidths(plan);
    dash_hls_over_bandwidth(bytes, duration_us, declared);
    dash_hls_media_playlist(representation, playlist, base);
    dash_hls_refusal_failure(refusal);
    dash_hls_cenc_failure(error);
    dash_hls_init_key(tracks, licensed);
    quality_track_of_format(format);
    quality_codec_of_codecs(kind, codecs);
    quality_format_limits();
    native_diagnostic_age(now, began);
    native_video_counter_state();
    native_video_counters_observe(state, same_decoder, rendered, dropped, now);
    clear_key_limits();
    clear_key_request(body, expected_kids);
    clear_key_challenge(kid_uuids);
    reveal_clear_key_license(answer, request);
    clear_key_license_key(licence, kid_uuid) -> Result bytes;
    // cenc segments decrypted in memory for a player without Clear Key (#1733).
    cenc_limits();
    cenc_init_segment_tracks(#[bytes] init) -> Result;
    cenc_init_segment_clear(#[bytes] init) -> Result bytes;
    cenc_media_segment_decrypt(#[bytes] segment, tracks, #[bytes] key) -> Result bytes;
    feed_airing_apply(state, events);
    feed_auto_recovery_apply(state, events);
    feed_playback_sample(sample, ended, failed, now_ms);
    media_transport_evidence(record, stage, age_ms);
    feed_configuration_change(change);
    feed_ended_reason(player_ended, playing_ad, kind);
    feed_prepare_resumes(replay_slot, sample);
    feed_prepare_seek_failure(step, outcome, target_ms);
    feed_prepare_step(input);
    feed_session_event_failure(event);
    feed_waiting_lookup(waiting, provider);
    feed_failure_is_valid(failure);
    feed_failure_latch_apply(state, events);
    feed_failure_message(failure, viewer, checked_at_epoch_ms);
    feed_failure_rate_limited(failure);
    feed_failure_transient_while_waiting(failure);
    feed_recovery_action(failure);
    feed_retry_available(availability);
    feed_retry_plan(request);
    feed_retry_burst_cancelled(action);
    feed_failure_plan(input);
    feed_viewer_plan(input);
    feed_waiting_apply(state, events);
    feed_waiting_message(kind, start_epoch_ms, last_checked_epoch_ms, now_epoch_ms, program, not_open);
    feed_waiting_signal(failure, channel);
    provider_media_response_event(http_status);
    provider_media_failure_reason(event, http_status);
    av_player_failure(errors, reading);
    shaka_player_failure(sdk_category, sdk_code, behind_live_window);
    shaka_player_failure_evidence(sdk_category, sdk_code);
    media_request_limits();
    dash_admission_limits();
    dash_manifest_limits();
    dash_manifest_load(loads, dynamic, now_ms);
    dash_declared_files_allowed(urls);
    // What a DASH manifest's model may hold (#1375).
    dash_timeline_element(prior, duration);
    dash_segment_timeline(input);
    dash_duration_ms(text);
    dash_base_url_element(prior, inherited, resolved);
    dash_manifest_shape_allowed(periods, representations);
    dash_representation_base_urls_allowed(count);
    dash_location_allowed(manifest, location);
    dash_attribute_allowed(name, value);
    media_retry_limits();
    text_may_be_in_language(text, language);
    // Readings of Japanese names in the video (#1383).
    japanese_kana_only(text);
    japanese_short_kanji_only(text);
    japanese_kanji_only(text);
    romanize_kana(text);
    // Translate text in video (#1383).
    frame_text_notice_text(notice);
    frame_text_tuning();
    frame_text_enabled(feed, override_on);
    frame_text_run(feed, override_on, main_pane, surface_readable);
    frame_text_main_feed(selected, primary);
    frame_text_sample_size(width, height, long_edge);
    frame_text_detail_size(width, height, sample_width);
    frame_text_view_box(bounds, frame_width, frame_height, video);
    frame_text_clear_area(width, height, insets);
    frame_text_chip_place(target, chip_width, chip_height, clear);
    frame_text_chip_text_px(line_height, video_height, frame_height, minimum_px, maximum_px);
    frame_text_detail_crop(region, sample_width, detail_width, detail_height);
    frame_text_detail_box(crop, bounds);
    frame_text_unchanged(previous, next);
    frame_text_normalized(text);
    frame_text_same_box(a, b);
    frame_text_boxes_overlap(a, b);
    frame_text_position_check(previous_position_ms, previous_at_ms, position_ms, at_ms, was_playing, playing);
    frame_text_stream_position_ms(position_ms, window_start_ms, position_in_first_period_ms);
    frame_text_discontinuity_action(reason, same_item);
    frame_text_discontinuity_resets(action, check);
    frame_text_stability_start();
    frame_text_stability_clear(state);
    frame_text_stability_update(state, blocks, frame_height);
    frame_text_name_tuning();
    frame_text_names_start();
    frame_text_names_pair(state, blocks, romanize, frame_width, frame_height, detail_possible, detail_reads);
    // One feed's sampling, shared by Android and the iPhone (#1607).
    frame_text_signature(#[bytes] pixels, width, height, bytes_per_row, format);
    frame_text_recognized_blocks(lines);
    frame_text_recognized_lines(lines);
    frame_text_sampler_start();
    frame_text_sampler_clear(state);
    frame_text_sample(state, input);
    frame_text_requests_start();
    frame_text_requests_hold(state, held, cached);
    frame_text_requests_done(state, text, translated);
    frame_text_requests_cancelled(state, text);
    frame_text_chips(held, translations);
    frame_text_choice(feed, override_on, surface_readable);
    frame_text_toggle(feed, override_on);
    frame_text_chip_style();
    frame_text_sample_line(timing);
    frame_text_sample_failed_line();
    frame_text_translate_line(ms, translated);
    frame_text_pairing_line(stats, filtered_small);
    frame_text_state_line(run, sample_width, sample_height);
    frame_text_reset_line(cause);
    frame_text_position_jump_line(check, window_start_known);
    // Sign-in page translation (#1936).
    sign_in_translation_text(line);
    sign_in_text_tuning();
    sign_in_text_capture_size(width, height);
    sign_in_text_schedule_start();
    sign_in_text_schedule_event(schedule, event, now_ms);
    sign_in_text_schedule_due(schedule, now_ms);
    sign_in_text_schedule_captured(schedule, now_ms);
    sign_in_text_start();
    sign_in_text_read(state, input);
    sign_in_text_state_line(running);
    sign_in_text_read_line(unchanged, blocks, held, shown);
    sign_in_text_failed_line(failure);
    sign_in_text_translate_line(translated);
    sign_in_text_reset_line(event_kind);
    // The glossary of fixed English forms (#1752).
    glossary_mismatches(#[opaque] glossary);
    glossary_applies(#[opaque] glossary, names);
    glossary_airing(#[opaque] glossary, names, schedule, now_epoch_ms);
    glossary_merge(newer, older);
    sumo_terms_glossary();
    sumo_glossary_words();
    frame_text_glossary(#[opaque] glossary, held, romanize);
    provider_text_glossary(#[opaque] glossary, text, names, romanize);
    glossary_lists_recent(lists);
    glossary_lists_entries(lists);
    // The JSA's rikishi names for the sumo glossary (#1752).
    jsa_banzuke_requests();
    jsa_profile_url(rikishi_id);
    jsa_banzuke_parse(body);
    jsa_profile_name_parse(body);
    jsa_names_needed(lists, divisions);
    jsa_names_list(divisions, lists, profiles);
    sumo_names_recent(lists);
    // Checking for a new JSA names list while the app runs (#1752).
    jsa_names_update_limits();
    jsa_names_check_delay_ms(check, now_epoch_ms);
    jsa_names_check_record(check, now_epoch_ms, completed);
    jsa_names_profiles_wanted(lists, divisions);
    jsa_names_update(lists, divisions, profiles);
    jsa_names_store_encode(store);
    jsa_names_store_decode(text);
    jsa_names_check_start(lists);
    jsa_names_check_next(run);
    jsa_names_check_answer(run, answer);
    jsa_names_request_wait_ms(last_start_ms, now_ms);
    jsa_names_checked(store, outcome, now_epoch_ms);
    jsa_names_check_line(result, requests, elapsed_ms);
    jsa_names_error_line();
    // Translating provider text (#1383).
    translation_source_languages();
    translation_source_language_valid(tag);
    translation_source_language_label(tag);
    translation_limits();
    translation_wanted(text, source_language, target_language);
    translation_target_language(locale_tag);
    translation_source(source_language, detected, target_language);
    translation_keeps_original(text, translated);
    translation_model_retry_due(failed_at_ms, now_ms);
    translation_availability(unsupported_target, models);
    translation_settings_text(line);
    // The translator's cache, texts in flight and models (#950, #991).
    translator_state_apply(#[opaque] state, operations);
    translator_state_availability(#[opaque] state);
    translator_prepare_sources(sources, target);
    provider_text_translation_key(#[opaque] glossary, text, source_language, locale_tag, names);
    // The shared translator's models (#1751).
    translation_identify(text);
    translation_model_limits();
    translation_model_language(language);
    translation_model_target(locale_tag);
    translation_model_target_supported(records, target, low_memory) -> Result;
    translation_model_choice(records, source, target, low_memory) -> Result;
    translation_model_download_due(enabled, failed_at_ms, now_ms);
    translation_model_records_due(fetched_at_ms, now_ms);
    translation_model_installed_text(set);
    translation_model_installed(set, marker);
    translation_model_stale(sets, directories);
    translation_model_records_accepted(#[bytes] body);
    translation_model_fetch_allowed(file);
    translation_model_fetched_accepted(file, size);
    translation_model_engine_files(set);
    translation_model_download_push(#[opaque] download, #[bytes] bytes, last) -> Result bytes;
    translation_model_download_progress(#[opaque] download);
    // The shared text recognizer's models (#1751).
    frame_text_model_limits();
    frame_text_model_set();
    frame_text_model_download_due(enabled, failed_at_ms, now_ms);
    frame_text_model_installed_text(set);
    frame_text_model_installed(set, marker);
    frame_text_model_stale(set, entries);
    frame_text_model_redirect_allowed(set, from, to);
    frame_text_model_download_push(#[opaque] download, #[bytes] bytes, last) -> Result;
    frame_text_model_download_progress(#[opaque] download);
    frame_text_model_fetch_allowed(file);
    frame_text_model_engine_files(set);
    // The models' lifecycle on a device (#950, #991).
    translation_model_lifecycle_apply(#[opaque] state, operations);
    translation_model_lifecycle_loaded(#[opaque] state);
    frame_text_model_lifecycle_apply(#[opaque] state, operations);
    frame_text_model_lifecycle_failed_at(#[opaque] state);
    // Seek-preview tiles (#1383).
    scrub_sheet_geometry_valid(geometry);
    scrub_tile_at(geometry, position_ms, duration_ms);
    scrub_tile_bounds(geometry, column, row, image_width, image_height);
    scrub_sheets_to_fetch(geometry, position_ms, duration_ms);
    scrub_preview_limits();
    feed_failure_limits();
    feed_failure_reasons();
    failure_journal_vocabulary();
    failure_journal_limits();
    failure_journal_frames(elements);
    failure_journal_decode(text) -> Result;
    failure_journal_encode(records) -> Result;
    failure_journal_apply(records, observations, new_ids) -> Result;
    timing_failure_journal_limits();
    timing_failure_evidence_is_valid(evidence);
    timing_failure_journal_append(records, value);
    timing_failure_journal_encode(records) -> Result;
    timing_failure_journal_decode(text) -> Result;
    playback_health_journal_limits();
    playback_health_record_is_valid(record);
    playback_health_journal_append(records, value);
    playback_health_journal_encode(records) -> Result;
    playback_health_journal_decode(text) -> Result;
    media_retry_delay_ms(request, outcome, failed_attempts);
    media_retry_gave_up_reason(outcome);
    live_stream_missing(outcome, live);
    media_retry_table();
    media_response_admission(check);
    media_attempt_outcome(failure, http_status, bytes_loaded);
    playback_limits();
    feed_preparation_ms(provider);
    restart_relay_text(line);
    restart_relay_limits();
    restart_message_shown(now_ms, drawn_at_ms, ready_at_ms);
    picker_restore_failed_text();
    preparing_feeds_text(line);
    viewer_source_label(primary, provider, title);
    viewer_feed_label(feed, source_label);
    abema_setup_request_event(request);
    feed_failure_http_status(reason, http_status);
    playback_failure_reason(stage, reason);
    playback_failure_observation(stage, reason);
    provider_startup_failure_reason(provider, startup);
    twitch_preparation_failure_reason(step, http_status, access_reached);
    twitch_source_phase(previous, path);
    twitch_live_identity_confirmation(prepared_id, confirmed_id);
    twitch_gql_url();
    twitch_not_live_reason(availability);
    twitch_live_permission_codes(permission);
    twitch_preparation_retryable(recorded_reason, http_status, player_code);
    provider_startup_feed_failure(provider, startup, route);
    // Feed failure mapping and recovery evidence (#1498).
    authorization_lost_reason(provider);
    abema_bootstrap_feed_failure(input);
    abema_helper_failure_input(phase, http_status, failure, start_at_epoch_seconds);
    abema_helper_state(status);
    media_failure_replaces_fatal_evidence(http_status, transport);
    playback_intent_holds_recovery(intent);
    audio_output_action(event, intent);
    abema_readiness_failure_category(readiness);
    failure_journal_transport_category(transport);
    failure_journal_media_category(failure);
    failure_journal_startup_category(startup);
    failure_journal_abema_account_category(failure);
    failure_journal_abema_bootstrap_category(refusal);
    failure_journal_abema_channel_category(failure);
    failure_journal_abema_helper_category(failure);
    failure_journal_abema_metadata_category(result);
    failure_journal_twitch_auth_category(failure);
    failure_journal_twitch_helix_category(failure);
    failure_journal_twitch_network_category(failure);
    failure_journal_twitch_store_category(failure);
    twitch_network_failure(transport);
    feed_waiting_jitter_scale();
    viewer_retry_intent_apply(state, events);
    waiting_remaining(remaining_ms);
    chromium_transport_evidence(error);
    transport_error_record(kind);
    url_error_kind(code);
    url_session_call_phase(times);
    url_session_connect_status(code, times);
    transport_record_evidence(record);
    route_connect_answer(status);
    routed_request_failure(input);
    routed_connection_limits();
    routed_timeout_ms(requested_ms);
    routed_request_header_valid(name, value);
    routed_request_method(method, output);
    provider_startup_rejection(read);
    route_engine_apply(capabilities, state, steps);
    route_engine_run(capabilities, steps);
    route_for(state, query);
    route_feed_moving(run, feed);
    route_host_class(host);
    route_host_list_valid(hosts);
    route_host_match(hosts, host);
    route_pane_notice(from, trying, change);
    route_pool(instance);
    route_pool_repin(instance, choice, configuration);
    route_pool_resolve(pool, expected_proof);
    route_provider_hosts(provider);
    route_purpose_hosts(purpose);
    route_recovery_pass_apply(state, events);
    route_startup_status(progress);
    route_startup_status_final(status);
    route_setup_url(service);
    external_open_allowed(url);
    route_sidecar_record(line);
    route_dispatch_limits();
    route_transport_limits();
    route_credential_valid(value);
    route_run_limits();
    page_run_event(text);
    route_status_line(route, switching, exhausted, trying);
    route_switch_group(slots, failed);
    route_switch_wanted(decision, failure, transport, configured_routes);
    route_transport_feed_failure(failure, transport);
    route_transport_retryable(evidence);
    route_walk_order(configured, skip);
    routed_request_limits();
    route_startup_limits();
    route_startup_terminal_phase(reason);
    route_startup_stop_replaces(current, next);
    shared_route_compatible(configurations);
    route_configuration_names();
    route_engine_timings();
    route_engine_lease(held, configuration, job);
    route_open_url_valid(url);
    route_open_allowed(purpose, url);
    route_purpose_isolated(purpose);
    route_purpose_progressing(purpose);
    route_refusal_line(report);
    startup_rejection_retryable(rejection);
    twitch_catalog_feed_failure_reason(failure, transport);
    // Picker (#991 phase 3).
    picker_assignments_apply(state, events);
    picker_text(line);
    provider_inline_name(primary, provider);
    android_text(line);
    configured_stream_display_title(resource, title);
    catalog_title_is_tachiai(resource, title, link_title);
    frame_text_block(texts, bounds, lines);
    frame_text_romanizes(target_language);
    viewer_control_word_text(word);
    picker_legacy_twitch_live(instance, stream, resource);
    configured_legacy_id(instance_id, source);
    picker_choice_encode(choice);
    picker_choice_decode(encoded);
    picker_legacy_choice_encode(choice);
    picker_legacy_choice_decode(encoded);
    picker_collection_episodes(resource);
    picker_playback(resource);
    picker_playback_kind(playback);
    picker_selection(assignments, streams, instances, capabilities);
    picker_status(failure, setup_loaded, setup_ready, playback_available);
    picker_playback_provider(playback);
    picker_feed_playback(resource, collection);
    picker_messages(setup, playback, choices);
    picker_playback_block(recovery_code, stopping, saving);
    picker_recovery_body(message, code, restart_failed);
    picker_recovery_closing_body(message, code);
    picker_stream_row(resource, episodes_listed, chosen, live, availability);
    collection_episodes_lines(loading, loaded, empty, status, failure);
    picker_live_apply(state, events);
    picker_live_visible(state);
    picker_live_status_text(status);
    picker_live_lookup(lookup);
    playback_notice_text(notice);
    playback_stopped_text(notice, cleanup_failed);
    viewer_stop_notice(stop, playback_retiring);
    viewer_diagnostic_line(diagnostic);
    configured_feed_source_name(provider, kind, resource_kind);
    viewer_route_switch_fields(diagnostic, slots);
    configured_stream_removed(instance_id, stream_id, instances);
    watch_background(phase);
    watch_navigation(destination, phase);
    cleanup_recovery(route_cleanup_unconfirmed, playback_cleanup_unconfirmed);
    cleanup_recovery_code(recovery);
    cleanup_recovery_policy();
    // Settings screens (#1317).
    route_settings_text(line);
    route_settings_platform_text(line, platform);
    route_setup_offered(platform);
    route_display_name(choice, saved_name);
    settings_text(line);
    // Timing (#991 phase 3).
    behind_live_ms(live_offset_ms, duration_ms, position_ms);
    av_player_sample(reading);
    av_player_live_edge(reading);
    behind_live_point_ms(sample);
    behind_live_position(behind_ms);
    buffered_continuation_clock(original, held);
    can_continue_buffered(held_clock_ms, sample);
    compare_timeline_evidence(saved, current);
    configured_live_start_ms(duration_ms, default_position_ms, target_offset_ms);
    delay_build_adjust(input);
    delay_build_anchor(held, peer);
    delay_build_countdown(remaining_ms);
    delay_build_pane_text(remaining_ms);
    delay_build_next(state, event);
    delay_build_need_ms(movement_ms, peer_advance_ms, held_advance_ms);
    delay_build_plan(a, b, delta_ms);
    delay_build_poll(input);
    delay_build_progress(anchor, movement_ms, held, peer);
    delay_build_reanchor_target_ms(duration_ms, reanchors);
    delay_build_recorded_ms(position_ms, movement_ms);
    delay_build_remaining_ms(movement_ms, peer_advance_ms, held_advance_ms);
    delay_build_restore_shift_ms(anchor, held, peer);
    delay_build_restored_view(state, feeds);
    delay_build_resumed(held, resume_clock_ms);
    event_mark_notice(marked_a, marked_b, busy, offset_ms, alignment);
    event_marks_apply(state, events);
    held_ready(sample);
    live_catch_up_next(state, event);
    live_catch_up_plan(feeds, side);
    live_delay_exceeded(sample, movement_ms);
    live_delay_ms(sample);
    live_delay_room_ms(sample);
    live_forward_exceeded(sample, movement_ms);
    live_forward_room_ms(sample);
    live_notice(plan, pair);
    live_plan(feeds);
    live_rewind_span_ms(provider_window_ms, behind_live_ms);
    live_skip_range(sample);
    mark_alignment(offset_ms, outcome);
    mark_dispatch(adjustment_ms, outcome, attempted);
    mark_receipt(last, adjustment_ms);
    mark_receipt_check(receipt, current, busy, settlement);
    marked_alignment_plan(a, b, delta_ms);
    full_step_available(selected, other, movement_ms);
    nudge_delay_limited(a, b, delta_ms);
    oldest_resume_notice(plan, pair);
    oldest_resume_plan(feeds);
    outside_live_window(sample);
    pair_move_next(state, event);
    timing_step_next(state, event);
    pair_offset_clock_point(sample, now_ms);
    pair_offset_deviation_apply(state, events);
    pair_offset_deviation_defaults();
    pair_offset_deviation_exhausted(state);
    pair_offset_deviation_start(config);
    pair_offset_drift_apply(state, events);
    pair_offset_identity(a, b);
    pair_offset_orient(preference, reversed);
    pair_offset_orient_offset(offset_ms, reversed);
    pair_offset_requested_delta_ms(origin, delta_ms);
    timing_step_withdraws_play(origin);
    pair_offset_restore_delta_ms(saved_a, saved_b, a, b);
    pair_offset_restores_after_resume(resumed, feeds);
    pair_offset_restore_step(input);
    pair_offset_run_apply(state, events);
    pair_offset_run_readback(state, session, owner, bound, timeline);
    pair_offset_run_start(pair);
    pair_offset_resume_baseline_ms(resumed, a, b);
    pair_offset_retry_apply(state, events);
    pair_offset_session_apply(state, events);
    pair_offset_session_is_current(state, instance);
    pair_offset_session_start(preference);
    pair_offset_session_view(state);
    pair_offset_timeline_check(saved, a, b, a_timeline, b_timeline);
    pair_skip_plan(feeds, delta_ms);
    play_next(state, event);
    play_plan(feeds, check_live_window);
    playback_speed(rate);
    playback_clock(ms, total_ms);
    relative_nudge_plan(a, b, delta_ms);
    remembered_replay_position_ms(sample);
    replay_position_key(resource);
    replay_position_keys(slots);
    replay_position_saver_apply(state, events);
    replay_position_saver_start(start_ms, interval_ms);
    replay_resume_load_apply(state, events);
    replay_resume_load_start(target_ms, started_at_ms);
    replay_resume_notice(resumed, pair);
    replay_resume_target_ms(retrying, retry_position_ms, saved_position_ms);
    replay_resume_seek_ms(target_ms, duration_ms);
    rejoin_ready(replacement, peer);
    rejoin_waits(peer, peer_buffering);
    replay_start_plan(feeds);
    settle_expired(elapsed_ms);
    settle_tolerance_ms(movement_ms);
    skip_amount(delta_ms);
    skip_plan_drift(initial, fresh);
    skip_refusal(plan, forward, pair, live);
    skip_settle_tolerance_ms(targets);
    skip_target_settled(sample, target, tolerance_ms);
    stale_live_resume(position_ms, buffered_ms, duration_ms, play_requested, playing_ad, played_since_seek);
    start_over_moves_only_replays(feeds);
    start_over_notice(plan, target_ms, duration_ms, pair);
    target_settled(sample, target_clock_ms, live_clock, tolerance_ms);
    timing_constants();
    timing_settlement(last, delta_ms);
    timing_target_problem(sample, target_clock_ms, live_clock, tolerance_ms, allow_buffered_expired);
    transaction_resume_next(state, event);
    transport_position(position_ms, span_ms, live);
    valid_pair_offset_key(candidate);
    valid_replay_position_key(candidate);
    viewer_hidden_key(key, skippable);
    viewer_media_command(command, admitted, desired_playing, playing_requested);
    viewer_media_skip_ms(key);
    viewer_media_state(playing, desired_playing, playing_requested);
    viewer_scrub_assistive_step_ms(duration_ms);
    viewer_scrub_step_ms(held_ms, duration_ms);
    viewer_tap_apply(state, events);
    // Account schedules (#991 phase 3).
    abema_account_base_status(foreground, saved);
    abema_account_checking_text();
    abema_sign_in_unavailable_text();
    account_actions_pending_text(checking);
    abema_account_compact(status, progress, busy, ready);
    abema_account_controls(status, progress, busy, ready, enabled, pending, pending_elapsed_ms);
    abema_account_detail_text(status, progress);
    abema_account_failure_status(failure);
    abema_account_help_text(status, progress);
    abema_account_observed_status(status, usable);
    abema_account_session_start();
    abema_account_session_step(state, event);
    abema_account_unopened_status(instance_valid);
    abema_account_foreground_action(returned_grant, sign_in, forgetting);
    abema_account_expiry_wait_ms(expires_wall_ms, now_wall_ms, maximum_wait_ms);
    abema_account_in_foreground(app_shown, sign_in_shown);
    abema_sign_in_return(grant_captured, automatic_renewal);
    abema_sign_in_offers_finish(grant_captured, busy, foreground, before_deadline);
    abema_account_maintenance_allowed(activity);
    abema_sign_in_replacement(waiting, waiting_renewal);
    abema_account_action_start(activity, action);
    abema_account_action_end(still_busy, shown);
    abema_sign_in_finish_text(line);
    abema_account_progress_text(progress);
    abema_account_readiness_text(readiness);
    provider_cleanup_notice(wait);
    provider_cleanup_restart_failed_text();
    licenses_text(line);
    app_shell_text(line);
    desktop_update_text(line);
    license_source();
    corresponding_source_url(release_number, commit);
    license_file(path);
    license_label(path);
    license_groups(files);
    browser_pane_status_text(status);
    browser_user_agent(identity, default_user_agent);
    browser_permission_granted(requested, origin_allowed);
    abema_account_status_text(status);
    abema_account_wall_usable(accepted_wall_ms, expires_wall_ms, last_wall_ms, now_wall_ms);
    abema_approval_text(line);
    desktop_startup_failure_text(failure);
    abema_approval_profile(supported, interactive, instance, homes, slots);
    abema_approval_profile_name(instance);
    abema_approval_profile_removal(instance, supported, homes, remaining, slots);
    abema_approval_profiles_decode(#[bytes] document) -> Result;
    abema_approval_profiles_encode(homes) -> Result bytes;
    abema_approval_slot_key(slot);
    abema_readiness_apply(config, memo, events);
    abema_renewal_admission_apply(config, state, events);
    abema_renewal_admission_config();
    abema_readiness_config();
    abema_account_limits();
    abema_readiness_cooldown_ms(config, temporary, cleanup_refused);
    abema_readiness_evidence(memo, instance, matching);
    abema_joined_renewal_outcome(completion);
    abema_renewal_consume(plan, generation, wall_ms);
    abema_renewal_defer(plan, disposition);
    abema_renewal_completion(status, retired);
    abema_renewal_due_times(generation);
    abema_renewal_due_wall_ms(generation);
    abema_renewal_failure_result(failure);
    abema_renewal_candidate_verdict(step);
    abema_renewal_method(device_session);
    abema_device_renewal_retryable(renewal);
    abema_device_renewal_session(renewal, session_kept);
    abema_device_renewal_undone(step);
    abema_renewal_ledger_decode(#[bytes] document) -> Result;
    abema_renewal_ledger_encode(records) -> Result bytes;
    abema_renewal_ledger_limits();
    abema_renewal_lead_reached(expires_wall_ms, now_wall_ms, lead_ms);
    abema_renewal_plan_valid(plan);
    abema_renewal_policy();
    abema_renewal_recovered(plan);
    abema_renewal_readiness_status(result);
    abema_readiness_screen(status);
    abema_renewal_reconcile(plan, generation);
    abema_renewal_retry_apply(config, state, events);
    abema_renewal_retired(result, cleanup_confirmed, owner_cancelled);
    abema_renewal_retry_reason(outcome, owner_cancelled, clock_refused, admission_refused);
    abema_renewal_settle(plan, attempt, disposition, wall_ms, retry_safe);
    abema_renewal_timer_result(status, current);
    abema_renewal_timer_retries(result);
    abema_renewal_timer_wait_ms(remaining_ms, maximum_wait_ms);
    abema_renewal_verdict(outcome, attempt_current, transport_retryable);
    twitch_account_policy();
    twitch_account_checks_after_cancel(operation);
    twitch_account_controls(ready, saved, can_forget, operation);
    twitch_account_preparation_step(state, failure);
    twitch_activation_qr();
    twitch_sign_in_shows_activation(progress);
    twitch_activation_offers_open(television);
    twitch_account_shows_failure(state);
    twitch_account_status(route_usable, state);
    twitch_account_status_text(status);
    twitch_account_notice_text(notice);
    twitch_admission_deadline_ms(began_ms);
    twitch_auth_failure_reconnects(failure);
    twitch_auth_failure_text(failure);
    twitch_device_acceptance(poll_started_ms, token_lifetime_ms);
    twitch_refresh_acceptance(began_ms, requested_ms, token_lifetime_ms);
    twitch_validated_expiry(token_deadline_ms, validation_started_ms, validation_lifetime_ms, now_ms, now_wall_ms);
    twitch_expiry_tightens(saved_expires_at_wall_ms, validated_expires_at_wall_ms);
    twitch_device_challenge(expires_in, interval);
    twitch_device_code_failure(status);
    twitch_device_deadline_ms(requested_at_ms, expires_ms);
    twitch_device_next_interval_ms(interval_ms, expires_ms, backoff);
    twitch_device_poll(status, error, message);
    twitch_device_poll_failure(poll);
    twitch_device_wait(deadline_ms, now_ms, interval_ms);
    twitch_forget_notice(cleared, revocation_confirmed);
    twitch_grant_user_valid(value);
    twitch_lifetime_shape(field);
    twitch_request_limits(request);
    twitch_sign_in_failure_text(failure);
    twitch_sign_in_apply(state, events);
    twitch_upkeep_apply(state, events);
    twitch_sign_in_revokes(token_issued, token_saved);
    twitch_sign_in_outcome_text(failure);
    twitch_sign_in_progress_text(progress);
    abema_device_sign_in_progress_text(progress);
    abema_account_device_help_text(status, progress, device, one_time, web_view, one_time_password);
    abema_one_time_sign_in_text(line);
    abema_one_time_sign_in_progress_text(progress);
    twitch_maintenance_due_ms(validated_ms, deadline_ms);
    twitch_maintenance_attempted(attempted, same_pair, previous_deadline_ms, deadline_ms);
    twitch_maintenance_retry_at_ms(now_ms);
    twitch_token_response(response);
    twitch_validation_deadline_ms(started_ms, provider_deadline_ms);
    twitch_validation_plan(saved_at_wall_ms, expires_at_wall_ms, now_wall_ms, unauthorized, allow_refresh);
    twitch_validation_proof(validated_ms, deadline_ms, now_ms);
    twitch_validation_response(response);
    twitch_validation_status(status, allow_refresh);
    twitch_session_outcome(event);
    twitch_validation_answer(status, body, expected_user_id);
    reveal_twitch_token_answer(status, body);
    reveal_twitch_device_challenge(status, body);
    twitch_device_poll_fields(status, body);
    // Provider responses (#991).
    abema_channels(body_text) -> Result;
    abema_playback_window(text, expected_uri, require_expiry, wall_ms);
    reveal_abema_subscription_chase_ids(body, expected_user_id, now_ms);
    abema_subscription_profile(body, expected_user_id, now_ms);
    abema_token_body_valid(body, client_id, device_code);
    reveal_abema_validation_context_value(text, deadline_elapsed_ms, now_elapsed_ms, field) -> Result;
    abema_verification_uri_valid(text);
    reveal_abema_guest_value(body, field) -> Result;
    abema_guest_profile_user_id(body) -> Result;
    abema_challenge_body_valid(body, client_id);
    abema_challenge_uri_valid(text);
    abema_device_challenge_expires_in(body) -> Result;
    reveal_abema_device_challenge_value(body, field) -> Result;
    abema_device_token_refusal(body);
    abema_device_link_next(requested_ms, expires_in, now_ms, unanswered);
    abema_device_link_answer(status, body, guest_id, now_ms);
    reveal_abema_device_link_value(body, guest_id, now_ms, field) -> Result;
    abema_device_link_same_device(guest_bearer, guest_id, approved, now_ms);
    abema_device_link_renewal_url();
    abema_device_link_renewal_body(approved, guest_id, now_ms) -> Result;
    abema_device_link_cookies(set_cookie);
    reveal_abema_device_link_cookie_header(set_cookie);
    abema_device_link_renewal(status, body, approved, guest_id, now_ms);
    abema_session_answer_cookies(answer, set_cookie);
    abema_one_time_sign_in_field_valid(field, value);
    reveal_abema_one_time_password_login_body(user_id, password) -> Result;
    abema_one_time_sign_in_answer(status, body, guest_id, now_ms);
    abema_one_time_sign_in_check(status, body, set_cookie, guest_id, guest_bearer, now_ms);
    abema_one_time_sign_in_account_failure(failure);
    reveal_abema_device_token_value(body, field) -> Result;
    abema_device_poll(status, refusal);
    abema_device_sign_in_apply(state, events);
    abema_sign_in_methods(television, web_view, one_time_password);
    abema_sign_in_choices(main_line, television, web_view, one_time_password);
    abema_one_time_sign_in_account_progress(progress);
    abema_device_sign_in_account_progress(progress);
    abema_device_sign_in_shows_activation(progress);
    abema_device_grant_check(body, guest_id, guest_bearer, now_ms);
    abema_device_sign_in_grant_check(body, set_cookie, guest_id, guest_bearer, now_ms);
    reveal_abema_device_grant_device_id(body, guest_id, now_ms) -> Result;
    reveal_abema_device_session_cookie(answer, set_cookie, previous);
    reveal_abema_set_cookie_headers(joined);
    abema_device_renewal_url();
    reveal_abema_device_renewal_body(device_id) -> Result;
    abema_device_renewal_answer(status, body, user_id, device_id, now_ms);
    reveal_abema_device_renewal_bearer(body, user_id, device_id, now_ms) -> Result;
    abema_replay_length_projection(text, request);
    abema_schedule_projection(text, channel_id);
    abema_search_projection(text, module_page);
    abema_series_projection(text);
    abema_slot_binding_mode(text, channel_id, slot_id, allow_linear);
    abema_slot_binding_uri(text, channel_id, slot_id, allow_linear);
    abema_source_binding_uri(text, owner, expected_id);
    abema_account_content_type(value);
    abema_approval_navigation_allowed(url);
    abema_cdn_host(host);
    abema_timeline_geometry();
    abema_timeline_limits();
    abema_timeline_prefix(raw, kind, id);
    abema_timeline_sheet_url(prefix, index);
    abema_timeline_sprite_allowed(prefix, url);
    abema_timeline_sprite_possible(url);
    abema_timeline_answer_prefix(body_text, kind, id);
    abema_declared_media_verdict(url, manifest);
    abema_hls_request_verdict(url, playlist, key);
    abema_license_allowed(url, method, binding, media_token);
    abema_license_request_admissible(url, method);
    abema_media_source_verdict(url, source, media_token);
    abema_replay_source_bound(url, advertised, episode_id, media_token, manifest_query);
    abema_replay_stream_allowed(stream);
    abema_replay_delivery_argument(playable);
    abema_replay_stream_delivery(stream, playable);
    abema_replay_delivery_source_bound(delivery, url, advertised, episode_id, media_token, manifest_query);
    abema_approval_policy();
    abema_approval_region_reply(status, allow_origins);
    abema_approval_region_request_allowed(url, header_names, origins);
    abema_approval_request_allowed(url, method, main_frame);
    abema_approval_resource_allowed(url, method);
    abema_approval_trusted_email_page(url);
    abema_automatic_commit_delay_ms(automatic, now_elapsed_ms, deadline_elapsed_ms);
    abema_automatic_return_fatal_resource(main_frame, url, method, trusted, captured_user_id);
    abema_email_registration_id(url);
    abema_email_request_origins_allowed(origins);
    abema_email_request_pattern();
    abema_email_page_pattern();
    abema_approval_resource_filters();
    reveal_abema_email_candidate_bearer(url, method, authorizations);
    abema_bearer_device_id(bearer, user_id, expires_at_ms, now_ms) -> Result;
    abema_bearer_expiry_ms(bearer, user_id, now_ms) -> Result;
    abema_email_registration(status, body) -> Result;
    abema_account_value_valid(kind, value);
    abema_account_bytes();
    abema_account_profile_check(profile, user_id, guest_id);
    abema_account_email_check(registration);
    abema_account_check_failure(check, inconclusive_temporary);
    abema_profile_answer(status);
    abema_profile_user_id(body) -> Result;
    abema_dash_classification(status, body);
    abema_dash_format_classification(status, body);
    abema_first_hls_variant(body);
    abema_hls_classification(status, body);
    abema_request_initialization(document);
    abema_manifest_transitions(expected_kids);
    abema_manifest_transition(transitions, document);
    abema_manifest_declares_no_protection(document);
    abema_common_pssh_hex(kids);
    abema_news_playback_urls(body_text, format) -> Result;
    abema_collection_continuation_valid(value);
    abema_collection_url(collection, next);
    abema_collection_response(status);
    abema_collection_proof_access(response);
    abema_collection_first_page_access(status, page_valid);
    abema_catalog_access(checking, saved, expired, status, list);
    abema_collection_of(collection_id);
    abema_collection_browse_refusal(search, parent);
    abema_collection_plan(status, retry_at_ms, now_wall_ms);
    // ABEMA account, admission, catalog and CDN rules (#1553).
    abema_viewer_checks();
    abema_viewer_check_rejection(failure);
    abema_viewer_startup_failure(failure, transport, route_revoked);
    abema_viewer_startup_start(saved, now_wall_ms);
    abema_playback_account_start(saved, now_wall_ms, last_wall_ms);
    abema_admission_checks(held_account);
    abema_admission_feed_failure(refusal, time_bounded, held_account);
    abema_account_feed_failure(failure);
    abema_bundle_feed_failure(failure);
    abema_channel_not_airing(document);
    abema_channel_browse_refusal(collection_id, parent);
    abema_metadata_catalog_failure(failure);
    abema_cdn_review(url, stage, now_ms);
    abema_cdn_review_limits();
    abema_cdn_review_journal_encode(records);
    abema_cdn_review_journal_decode(text);
    abema_approval_stall_kind(main_frame, host);
    abema_approval_instruction_line(automatic_return, email);
    abema_collection_entries_valid(collection, entries);
    abema_collection_title_valid(value);
    abema_history(body_text) -> Result;
    abema_json_check(body_text);
    abema_json_content_type(value);
    abema_my_list(body_text) -> Result;
    abema_request_url(request);
    abema_request_operation(url);
    abema_request_url_valid(url);
    abema_timetable(body_text, channel_id) -> Result;
    abema_search_modules(body_text, module_id) -> Result;
    abema_series_structure(body_text, series_id, season_id, group_id) -> Result;
    abema_series_sections(body_text) -> Result;
    abema_series_contents(body_text) -> Result;
    abema_series_chain_step(chain);
    abema_series_limits();
    abema_series_child_valid(series_id, id);
    abema_viewing_types_valid(viewing_types);
    abema_series_parent(resource);
    abema_series_request(parent, group, saved);
    abema_series_answers(request, answer);
    abema_series_step(request, answer, seen);
    abema_replay_length_runs_start(resources);
    abema_replay_length_runs_apply(runs, event);
    abema_search_intent(kind, identity);
    abema_lookup_route(input, imported_channel, metadata_available);
    abema_response_bytes(operation);
    abema_live_channel(body_text, channel_id) -> Result;
    abema_region(page_text) -> Result;
    abema_slot_plan(body_text, channel_id, slot_id, access, chase_authority_ids, now_ms) -> Result;
    abema_replay_eligibility(body_text, episode_id, configured, now_ms) -> Result;
    abema_replay_length_slot(body_text, channel_id, slot_id, now_ms);
    abema_manifest_seconds(text);
    abema_replay_length_manifest(value, slot_id, media_token);
    abema_replay_length_manifest_any(value);
    reveal_abema_media_token(body_text);
    reveal_abema_bootstrap_media_token(body_text) -> Result;
    abema_bootstrap_region(page_text) -> Result;
    abema_bootstrap_channel(body_text, channel_id, configured, open) -> Result;
    abema_bootstrap_slot(body_text, channel_id, slot_id, continuous, account, now_ms) -> Result;
    abema_account_slot_plan(body_text, channel_id, slot_id, continuous, account, now_ms) -> Result;
    abema_bootstrap_program(body_text, episode_id, configured, now_ms) -> Result;
    abema_bootstrap_episode_source(url, episode_id, media_token);
    abema_bootstrap_delivery_episode_source(delivery, url, episode_id, media_token);
    abema_bootstrap_channel_source(url, channel_id, media_token, modern, device_type_id);
    abema_bootstrap_slot_source(url, slot_id, media_token);
    abema_bootstrap_limits();
    abema_app_version();
    abema_sample_ids();
    abema_preparation_limits();
    abema_start_step_note(step, elapsed_ms);
    abema_start_prepared_note(elapsed_ms);
    abema_start_request_note(step, timing);
    abema_identity_valid(kind, id);
    abema_title_valid(text, kind);
    abema_bootstrap_csp(run);
    abema_bootstrap_context_channels_url(answer_text);
    abema_bootstrap_page_url();
    abema_free_window_open(expires_at_ms, prepared_at_ms, now_ms);
    abema_device_type_id_valid(value);
    abema_modern_channels_url(division, device_type_id);
    abema_bootstrap_program_url(episode_id);
    abema_license_url(content, media_token);
    abema_bootstrap_request_allowed(url, main_frame, method, run);
    abema_bootstrap_refusal_category(url, main_frame, method);
    abema_bootstrap_phase_refusal(error, diagnostic);
    abema_slot_receipt(run, expires_at_ms, wall, elapsed);
    abema_slot_receipt_check(receipt, same_scope, wall, elapsed);
    abema_slot_mode_select(mode, selected, continuous);
    abema_slot_chase_current(mode, candidate_current);
    abema_slot_needs_premium(mode, continuous);
    abema_slot_premium_current(mode, premium_current);
    abema_slot_account_start(profile, chase_ids, run, continuous, wall, elapsed);
    abema_slot_authority_check(authority, same_scope, wall, elapsed);
    abema_slot_authority_select(authority, selected, same_scope, wall, elapsed);
    abema_slot_available_until(authority, source_expires_at_ms);
    abema_program_metadata(body_text, episode_id) -> Result;
    abema_slot_metadata(body_text, channel_id, slot_id) -> Result;
    abema_refreshed_unread(metadata);
    abema_request_limits();
    abema_response_limits();
    abema_retry_at_ms(retry_after, now_wall_ms);
    abema_public_bundles();
    abema_public_bundle_limits();
    abema_public_bundle_response(expected_bytes, status, content_type, content_length, content_encoding);
    abema_metadata_runtime();
    abema_metadata_operation_rules(operation);
    abema_metadata_refusal(operation, failure);
    abema_metadata_csp(scope);
    abema_injected_scripts_csp(policy);
    abema_metadata_route_purpose(operation);
    abema_metadata_request(scope, url, main_frame, method);
    abema_metadata_admission_start(scope);
    abema_metadata_admit(scope, state, url, main_frame, method, preflight);
    abema_discovery_limits();
    abema_channel_airing(slots, now_epoch_ms);
    abema_live_playlist_usable(url, slot, content_id);
    twitch_following_order(channels);
    twitch_following_start(user_id);
    twitch_following_step(state, answer);
    twitch_continue_watching(body, expected_user_id, now_epoch_ms) -> Result;
    twitch_continue_watching_limits();
    twitch_continue_watching_policy();
    twitch_continue_watching_proof(step, status);
    twitch_continue_watching_first(prove);
    twitch_continue_watching_next(step, status);
    twitch_continue_watching_failure(network_failed);
    twitch_answer_accepted(content_type, declared_length, actual_length);
    twitch_continue_watching_request();
    reveal_twitch_helix_headers(access_token);
    reveal_twitch_gql_headers(request, access_token);
    twitch_seek_previews_request(video_id);
    twitch_seek_previews_url(status, body, video_id);
    twitch_seek_preview_limits();
    twitch_storyboard(info_url, body, video_id);
    twitch_storyboard_sprite_allowed(info_url, video_id, url);
    twitch_helix_following(status, body) -> Result;
    twitch_helix_limits();
    twitch_helix_retry_at_ms(reset_header, now_wall_ms);
    twitch_helix_schedule_start(status, body, broadcaster_id, now_epoch_ms) -> Result;
    twitch_helix_search(status, body) -> Result;
    twitch_helix_streams(status, body) -> Result;
    twitch_helix_users(status, body) -> Result;
    twitch_helix_videos(status, body) -> Result;
    twitch_playback_access_answer(kind, body);
    twitch_playback_access_limits();
    twitch_playback_access_request(kind, resource);
    twitch_playback_resource_valid(kind, resource);
    reveal_twitch_playback_uri(kind, resource, body);
    twitch_media_admitted(kind, url);
    twitch_media_possible(url);
    twitch_replay_media_admitted(url, places);
    twitch_replay_places(places, playlist_url, text);
    twitch_live_target_offset_ms();
    twitch_low_latency_playlist(text);
    twitch_manifest_rejection(status, body);
    twitch_public_id_valid(value);
    twitch_public_login_valid(value);
    catalog_retry_at_ms(retry_at_ms, now_wall_ms);
    catalog_retry_gate_blocks(deadline, now_wall_ms);
    catalog_retry_gate_deadline(previous, retry_at_ms, now_wall_ms);
    catalog_search_query(search);
    provider_http_redirect(http_status, has_location);
    twitch_helix_cursor_step(visited, next);
    twitch_catalog_scope(collection, search, parent);
    twitch_continuation_issue(continuations, continuation);
    twitch_continuation_take(continuations, handle, scope, owner);
    twitch_listing_distinct(keys);
    twitch_search_availability(live);
    twitch_helix_exact_user(page, key);
    twitch_helix_exact_video(page, id);
    twitch_helix_live_check(page, user_id, login);
    twitch_helix_operation(query);
    twitch_helix_status_plan(operation, status, retry_at_ms, retries, now_wall_ms);
    twitch_helix_url(query);
    twitch_helix_url_valid(url);
    twitch_helix_videos_owned(page, broadcaster_id);
    twitch_live_ids_step(ids, state, page);
    twitch_live_batches(ids);
    abema_channel_lookup_id(input, imported_channel_id);
    abema_channel_page(offset, total);
    abema_schedule_page(offset, total);
    abema_search_request(position);
    abema_search_step(position, groups);
    abema_channel_search(channels, search);
    abema_channel_status_plan(status, retry_at_ms, now_wall_ms);
    abema_metadata_read_failure(read, http_status);
    abema_metadata_category_failure(read, category);
    twitch_access_token_valid(token);
    access_probe_target_allowed(endpoint, url);
    access_probe_request_allowed(endpoint, url, client_id, token, body_bytes, inspect_twitch_errors, blank_twitch_client_header);
    access_probe_readable_status(endpoint, status, inspect_twitch_errors);
    twitch_activation_link(verification_uri, user_code);
    twitch_device_code_valid(device_code);
    twitch_device_form();
    reveal_twitch_device_token_form(device_code);
    twitch_oauth_url(endpoint);
    twitch_oauth_reads_body(endpoint, status);
    twitch_api_request_admitted(method, url);
    twitch_refresh_token_valid(token);
    reveal_twitch_refresh_form(refresh_token);
    reveal_twitch_revoke_form(access_token);
    twitch_user_code_valid(user_code);
    reveal_twitch_validate_authorization(access_token);
    // The viewer's panes and controls (#991).
    feed_pane(input);
    pair_offset_readback_view(readback);
    viewer_mix_valid(mix);
    viewer_mix_gains(mix, paired);
    viewer_mix_default();
    viewer_mix_nudge(mix, delta);
    viewer_mix_centre(mix);
    two_feed_bounds(input);
    floating_default();
    floating_from_drag(left, top, travel_x, travel_y);
    feed_tap_action(landscape, paired, tapped_primary);
    feed_drag_started(dx, dy, slop);
    viewer_panel_space(panel);
    viewer_side_sheet(width, landscape, panel_open, density);
    viewer_sheet_width(width, landscape, panel_open, density, horizontal_padding);
    viewer_sheet_cap(height, top_bar_height, bottom_bar_height);
    viewer_overlay_plan(input);
    viewer_pane_insets(pane, clear_top, clear_right, clear_bottom);
    viewer_notice_timing();
    viewer_notice_place(stage_width, top_bar_height, density);
    scrub_preview_size(width, density, horizontal_padding, vertical_padding);
    scrub_preview_place(size, bar, row_top, thumb_x, density);
    viewer_notices_next(state, event);
    quality_request_valid(kind, request);
    quality_resolve(input);
    quality_fits_display(width, height, display_width, display_height, turns);
    quality_readback(kind, stream_default, feed_override);
    quality_choices(readback, control);
    quality_field(input);
    quality_details(input);
    av_player_quality(reading);
    quality_sdk_default_text(requested, message);
    quality_sdk_default_details_text(kind, requested);
    skip_hold_refusal(plan);
    marked_alignment_refusal(plan, delta_ms);
    relative_nudge_refusal(outcome, delay_limited);
    pair_adjustment(paired, valid, requested_ms);
    viewer_status_text(status);
    viewer_transport_next(state, event);
    viewer_transport_settling(state, elapsed_ms, busy, buffering);
    viewer_transport_shown_ms(state, holding, scrubbing_ms, position_ms);
    viewer_navigation(input);
    viewer_scrub_next(state, bar, event);
    viewer_transport_mode(paired, ready_a, ready_b);
    viewer_transport_offer(mode);
    viewer_transport_mode_status(mode, playing);
    viewer_transport_playing(mode);
    viewer_controls(input);
    viewer_back_step(input);
    viewer_back_action(viewer_handled, viewer_open, viewer_shown, starting);
    viewer_timing_steps_ms();
    viewer_text(line);
    viewer_status_line_text(status, volume_failed);
    viewer_status_details_text(details);
    scrub_target_text(position);
    skip_flash_text(amount, position);
    viewer_interaction();
    viewer_controls_auto_hide(input);
    // Sending a route to another device (#2041).
    route_transfer_limits();
    route_transfer_discovery();
    route_transfer_code_generate(#[bytes] random);
    route_transfer_code_normalize(text);
    route_transfer_qr_text(code, host, port);
    route_transfer_qr_parse(text);
    route_transfer_frame(#[bytes] message) -> Result bytes;
    route_transfer_frame_scan(#[bytes] buffer);
    route_transfer_session_next(#[opaque] session) -> Result bytes;
    route_transfer_session_receive(#[opaque] session, #[bytes] message) -> Result;
    route_transfer_session_state(#[opaque] session);
    route_transfer_session_close(#[opaque] session);
    reveal_route_transfer_configuration(#[opaque] session) -> Result;
    reveal_route_transfer_code(#[opaque] receive) -> Result;
    route_transfer_receive_state(#[opaque] receive);
    route_transfer_receive_accepts(#[opaque] receive);
    route_transfer_receive_end(#[opaque] receive, #[opaque] session) -> Result;
    route_transfer_receive_renew_code(#[opaque] receive) -> Result;
    route_transfer_receive_close(#[opaque] receive);
}

fn camel_case(snake: &str) -> String {
    let mut result = String::new();
    let mut upper = false;
    for character in snake.chars() {
        if character == '_' {
            upper = !result.is_empty();
        } else if upper {
            result.extend(character.to_uppercase());
            upper = false;
        } else {
            result.push(character);
        }
    }
    result
}

/// A suite's `text` function renders each case's `expected` value, or its
/// field named by the suite's `textOf`, as English; `null` or a missing field
/// has no text. Further parameters are host-supplied text, given as
/// `{parameter}`, as the vectors write it.
macro_rules! texts {
    ($($name:ident($value:ty $(, $host:ident)*);)*) => {
        const TEXT_FUNCTIONS: &[&str] = &[$(stringify!($name)),*];

        fn text_of(function: &str, expected: &Value) -> Result<Option<String>, String> {
            match function {
                $(stringify!($name) => {
                    if expected.is_null() {
                        return Ok(None);
                    }
                    let value: $value = serde_json::from_value(expected.clone())
                        .map_err(|error| format!("`expected` for {function}: {error}"))?;
                    Ok($name(value $(, format!("{{{}}}", camel_case(stringify!($host))))*).english())
                })*
                other => Err(format!("no text entry for function `{other}`")),
            }
        }
    };
}

texts! {
    abema_account_compact_text(AbemaAccountCompact);
    abema_account_status_text(AbemaAccountStatus);
    catalog_duration_text(CatalogDuration);
    catalog_failure_text(CatalogFailureNotice);
    catalog_page_end_text(CatalogPageEnd);
    collection_episodes_failure_text(CollectionEpisodesFailure);
    collection_episodes_footer_text(CollectionEpisodesFooter);
    feed_failure_text(FeedFailureMessage);
    feed_recovery_action_text(FeedRecoveryAction);
    feed_waiting_text(FeedWaitingMessage, title);
    waiting_remaining_text(WaitingRemaining);
    route_notice_text(RouteNotice);
    route_startup_status_text(RouteStartupStatus);
    route_status_line_text(RouteStatusLine);
    picker_selection_failure_text(PickerSelectionFailure);
    picker_status_lines(PickerStatus);
    playback_notice_text(PlaybackNotice);
    cleanup_recovery_text(CleanupRecovery);
    twitch_forget_notice_text(TwitchForgetNotice);
    twitch_sign_in_failure_text(TwitchSignInFailure);
    countdown_clock_text(CountdownClock);
    event_mark_notice_text(EventMarkNotice);
    live_notice_text(LiveNotice);
    oldest_resume_notice_text(OldestResumeNotice);
    pair_offset_message_text(PairOffsetMessage);
    playback_clock_text(PlaybackClock);
    replay_resume_notice_text(ReplayResumeNotice);
    skip_amount_text(SkipAmount);
    skip_refusal_text(SkipRefusal);
    start_over_notice_text(StartOverNotice);
    transport_position_description(TransportPosition);
    transport_position_text(TransportPosition);
    feed_pane_text(FeedPaneMessage, title, account);
    feed_pane_action_text(FeedPaneAction);
    viewer_notice_text(ViewerNotice);
    pair_offset_readback_text(Vec<PairOffsetReadbackLine>, host);
    pair_offset_toggle_state_text(PairOffsetToggleState);
    pair_offset_toggle_text(PairOffsetToggle);
    quality_track_text(QualityTrack);
    quality_request_text(QualityRequest);
    quality_scope_text(QualityScope);
    quality_choices_text(Vec<QualityChoice>);
    quality_field_choose_text(QualityField);
    quality_field_readback_text(QualityField);
    quality_field_capability_text(QualityField);
    quality_message_text(QualityMessage);
    quality_details_text(QualityDetails);
    skip_hold_refusal_text(SkipHoldRefusal);
    viewer_status_text(ViewerStatus);
    pair_adjustment_text(PairAdjustment);
    viewer_transport_notice_text(ViewerTransportNotice);
}

const DAY_MS: i64 = 86_400_000;

/// Renders a `Text` with the vectors' fixed formats: times as tokens
/// (`{time:N}`, `{timeSeconds:N}`, `{weekday:N}`, `{date:N}`, `{dateTime:N}`), the local day in UTC and a
/// full stop before tenths.
fn render(text: &Text) -> String {
    let mut rendered = String::new();
    for part in &text.parts {
        match part {
            TextPart::Literal { text } => rendered.push_str(text),
            TextPart::Time { epoch_ms } => rendered.push_str(&format!("{{time:{epoch_ms}}}")),
            TextPart::TimeWithSeconds { epoch_ms } => {
                rendered.push_str(&format!("{{timeSeconds:{epoch_ms}}}"))
            }
            TextPart::Weekday { epoch_ms } => rendered.push_str(&format!("{{weekday:{epoch_ms}}}")),
            TextPart::DateTime { epoch_ms } => {
                rendered.push_str(&format!("{{dateTime:{epoch_ms}}}"))
            }
            TextPart::Tenths { tenths } => {
                rendered.push_str(&format!("{}.{}", tenths / 10, tenths % 10))
            }
            TextPart::LocalDay {
                epoch_ms,
                now_epoch_ms,
                same_day,
                other_day,
            } => {
                let same = epoch_ms.div_euclid(DAY_MS) == now_epoch_ms.div_euclid(DAY_MS);
                for part in if same { same_day } else { other_day } {
                    match part {
                        TextDayPart::Literal { text } => rendered.push_str(text),
                        TextDayPart::Time { epoch_ms } => {
                            rendered.push_str(&format!("{{time:{epoch_ms}}}"))
                        }
                        TextDayPart::Weekday { epoch_ms } => {
                            rendered.push_str(&format!("{{weekday:{epoch_ms}}}"))
                        }
                        TextDayPart::Date { epoch_ms } => {
                            rendered.push_str(&format!("{{date:{epoch_ms}}}"))
                        }
                    }
                }
            }
        }
    }
    rendered
}

/// A text function's result as the vectors' `text`: lines join with a line
/// break, and no text is `null`.
trait English {
    fn english(self) -> Option<String>;
}

impl English for Text {
    fn english(self) -> Option<String> {
        Some(render(&self))
    }
}

impl English for Option<Text> {
    fn english(self) -> Option<String> {
        self.map(|text| render(&text))
    }
}

impl English for Vec<Text> {
    fn english(self) -> Option<String> {
        (!self.is_empty()).then(|| self.iter().map(render).collect::<Vec<_>>().join("\n"))
    }
}

fn vector_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../conformance")
        .canonicalize()
        .expect("the repository's conformance directory")
}

fn vector_files(directory: &Path, found: &mut Vec<PathBuf>) {
    let mut entries: Vec<_> = fs::read_dir(directory)
        .unwrap_or_else(|error| panic!("{}: {error}", directory.display()))
        .map(|entry| entry.unwrap().path())
        .collect();
    entries.sort();
    for path in entries {
        // `tachiai-model` runs its own vectors (`packages/model/tests`).
        if path == vector_root().join("model") {
            continue;
        }
        if path.is_dir() {
            vector_files(&path, found);
        } else if path
            .extension()
            .is_some_and(|extension| extension == "json")
        {
            found.push(path);
        }
    }
}

fn check_safe_integers(value: &Value, location: &str) -> Result<(), String> {
    match value {
        Value::Number(number) => {
            let safe = match (number.as_i64(), number.as_u64()) {
                (Some(signed), _) => (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&signed),
                (None, Some(_)) => false,
                (None, None) => true,
            };
            if safe {
                Ok(())
            } else {
                Err(format!(
                    "{location}: {number} is outside the JavaScript safe-integer range"
                ))
            }
        }
        Value::Array(items) => items.iter().enumerate().try_for_each(|(index, item)| {
            check_safe_integers(item, &format!("{location}[{index}]"))
        }),
        Value::Object(fields) => fields
            .iter()
            .try_for_each(|(key, item)| check_safe_integers(item, &format!("{location}.{key}"))),
        _ => Ok(()),
    }
}

struct Suite {
    path: PathBuf,
    function: String,
    /// The function that renders `expected` as each case's `text`.
    text: Option<String>,
    /// The field of `expected` that `text` renders, if not all of it.
    text_of: Option<String>,
    /// For a function returning a handle: the function rendering it.
    view: Option<String>,
    cases: Vec<Value>,
}

fn load_suites() -> Vec<Suite> {
    let mut paths = Vec::new();
    vector_files(&vector_root(), &mut paths);
    assert!(!paths.is_empty(), "no conformance vectors found");
    paths
        .into_iter()
        .map(|path| {
            let text = fs::read_to_string(&path).unwrap();
            let suite: Value = serde_json::from_str(&text)
                .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
            let Value::Object(mut fields) = suite else {
                panic!("{}: a suite is a JSON object", path.display());
            };
            for key in fields.keys() {
                assert!(
                    ["function", "description", "text", "textOf", "view", "cases"]
                        .contains(&key.as_str()),
                    "{}: unknown suite field `{key}`",
                    path.display()
                );
            }
            let Some(Value::String(function)) = fields.remove("function") else {
                panic!("{}: `function` names the Rust function", path.display());
            };
            let text = match fields.remove("text") {
                None => None,
                Some(Value::String(text)) => Some(text),
                Some(_) => panic!("{}: `text` names a text function", path.display()),
            };
            let text_of = match fields.remove("textOf") {
                None => None,
                Some(Value::String(field)) if text.is_some() => Some(field),
                Some(_) => panic!(
                    "{}: `textOf` names a field of `expected` for the suite's `text`",
                    path.display()
                ),
            };
            let view = match fields.remove("view") {
                None => None,
                Some(Value::String(view)) => Some(view),
                Some(_) => panic!("{}: `view` names a view function", path.display()),
            };
            let Some(Value::Array(cases)) = fields.remove("cases") else {
                panic!("{}: `cases` is an array", path.display());
            };
            assert!(!cases.is_empty(), "{}: no cases", path.display());
            Suite {
                path,
                function,
                text,
                text_of,
                view,
                cases,
            }
        })
        .collect()
}

#[test]
fn every_vector_matches_the_core() {
    let mut failures = Vec::new();
    let mut count = 0;
    for suite in load_suites() {
        let file = suite.path.display().to_string();
        let mut names = BTreeSet::new();
        for case in &suite.cases {
            count += 1;
            let Value::Object(case) = case else {
                failures.push(format!("{file}: a case is an object"));
                continue;
            };
            let name = match case.get("name") {
                Some(Value::String(name)) => name.clone(),
                _ => {
                    failures.push(format!("{file}: every case needs a `name`"));
                    continue;
                }
            };
            let location = format!("{file}: {name}");
            if !names.insert(name.clone()) {
                failures.push(format!("{location}: duplicate case name"));
            }
            if let Some(unknown) = case
                .keys()
                .find(|key| !["name", "input", "expected", "text"].contains(&key.as_str()))
            {
                failures.push(format!("{location}: unknown case field `{unknown}`"));
            }
            // English for a structured message: the suite's text function
            // renders `expected`.
            match (&suite.text, case.get("text")) {
                (None, None) => {}
                (None, Some(_)) => failures.push(format!(
                    "{location}: `text` needs the suite's text function"
                )),
                (Some(_), None) => failures.push(format!("{location}: no `text`")),
                (Some(_), Some(text)) if !text.is_string() && !text.is_null() => {
                    failures.push(format!("{location}: `text` is a string or null"))
                }
                (Some(function), Some(text)) => {
                    let expected = case.get("expected").unwrap_or(&Value::Null);
                    let value = match &suite.text_of {
                        None => expected,
                        Some(field) => expected.get(field).unwrap_or(&Value::Null),
                    };
                    match text_of(function, value) {
                        Ok(english) if english.as_deref() == text.as_str() => {}
                        Ok(english) => failures.push(format!(
                            "{location}: text expected {text}, got {}",
                            english.map_or("null".to_owned(), |english| format!("{english:?}"))
                        )),
                        Err(error) => failures.push(format!("{location}: {error}")),
                    }
                }
            }
            if let Err(error) = check_safe_integers(&Value::Object(case.clone()), &location) {
                failures.push(error);
            }
            let (Some(Value::Object(input)), Some(expected)) =
                (case.get("input"), case.get("expected"))
            else {
                failures.push(format!(
                    "{location}: `input` must be an object of named arguments and `expected` present"
                ));
                continue;
            };
            let actual = match &suite.view {
                None => invoke(&suite.function, input),
                Some(view) => match fallible_opaque_call(&suite.function, input) {
                    Some(made) => made.and_then(|made| match made {
                        Ok(handle) => {
                            view_of(view, &handle).map(|viewed| serde_json::json!({ "ok": viewed }))
                        }
                        Err(error) => Ok(serde_json::json!({ "error": error })),
                    }),
                    None => opaque_call(&suite.function, input)
                        .and_then(|handle| view_of(view, &handle)),
                },
            };
            match actual {
                Ok(actual) if &actual == expected => {}
                Ok(actual) => {
                    failures.push(format!("{location}: expected {expected}, got {actual}"))
                }
                Err(error) => failures.push(format!("{location}: {error}")),
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {count} conformance cases failed:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn every_runner_entry_has_vectors() {
    let covered: BTreeSet<_> = load_suites()
        .into_iter()
        .map(|suite| suite.function)
        .collect();
    let missing: Vec<_> = FUNCTIONS
        .iter()
        .chain(OPAQUE_FUNCTIONS)
        .chain(FALLIBLE_OPAQUE_FUNCTIONS)
        .filter(|function| !covered.contains(**function))
        .collect();
    assert!(missing.is_empty(), "no vectors for {missing:?}");
}

#[test]
fn every_text_entry_renders_a_suite() {
    let named: BTreeSet<_> = load_suites()
        .into_iter()
        .filter_map(|suite| suite.text)
        .collect();
    let missing: Vec<_> = TEXT_FUNCTIONS
        .iter()
        .filter(|function| !named.contains(**function))
        .collect();
    assert!(
        missing.is_empty(),
        "no suite renders its text with {missing:?}"
    );
}
