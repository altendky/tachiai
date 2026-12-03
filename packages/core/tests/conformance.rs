//! Runs the shared conformance vectors in `conformance/` against the Rust core.
//!
//! The Kotlin (`apps/android/core`) and TypeScript (`packages/core-web/tests`)
//! runners execute the same files through their generated bindings. Arguments
//! must be written in canonical form (every field present, `null` for `None`),
//! so a misspelled or missing key fails here instead of silently meaning
//! `None` on one platform.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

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

    fn finish(self) -> Result<(), String> {
        match self.input.keys().find(|key| !self.used.contains(*key)) {
            Some(unknown) => Err(format!("unknown argument `{unknown}`")),
            None => Ok(()),
        }
    }
}

fn output<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

/// One line per exported function: its name and parameter names.
macro_rules! functions {
    ($($name:ident($($parameter:ident),*);)*) => {
        const FUNCTIONS: &[&str] = &[$(stringify!($name)),*];

        fn invoke(function: &str, input: &Map<String, Value>) -> Result<Value, String> {
            match function {
                $(stringify!($name) => {
                    let mut call = Call::new(input);
                    let result = $name($(call.arg(stringify!($parameter))?),*);
                    call.finish()?;
                    output(result)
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
    feed_airing_apply(state, events);
    feed_auto_recovery_apply(state, events);
    feed_configuration_change(change);
    feed_ended_reason(player_ended, playing_ad, kind);
    feed_failure_is_valid(failure);
    feed_failure_latch_apply(state, events);
    feed_failure_message(failure, viewer, checked_at_epoch_ms);
    feed_failure_rate_limited(failure);
    feed_failure_transient_while_waiting(failure);
    feed_recovery_action(failure);
    feed_waiting_apply(state, events);
    feed_waiting_message(kind, start_epoch_ms, last_checked_epoch_ms, now_epoch_ms, program, not_open);
    feed_waiting_signal(failure, channel);
    provider_startup_failure_reason(provider, startup);
    provider_startup_feed_failure(provider, startup, route);
    viewer_retry_intent_apply(state, events);
    waiting_remaining(remaining_ms);
    chromium_transport_evidence(error);
    route_engine_apply(capabilities, state, steps);
    route_engine_run(capabilities, steps);
    route_for(state, query);
    route_pane_notice(from, trying, change);
    route_pool(instance);
    route_pool_resolve(pool, expected_proof);
    route_recovery_pass_apply(state, events);
    route_startup_status(progress);
    route_status_line(route, switching, exhausted, trying);
    route_switch_group(slots, failed);
    route_switch_wanted(decision, failure, transport, configured_routes);
    route_transport_feed_failure(failure, transport);
    route_transport_retryable(evidence);
    route_walk_order(configured, skip);
    startup_rejection_retryable(rejection);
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
                    ["function", "description", "cases"].contains(&key.as_str()),
                    "{}: unknown suite field `{key}`",
                    path.display()
                );
            }
            let Some(Value::String(function)) = fields.remove("function") else {
                panic!("{}: `function` names the Rust function", path.display());
            };
            let Some(Value::Array(cases)) = fields.remove("cases") else {
                panic!("{}: `cases` is an array", path.display());
            };
            assert!(!cases.is_empty(), "{}: no cases", path.display());
            Suite {
                path,
                function,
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
            // English for a structured message, checked by the platforms'
            // own text tables; the core has no text.
            if case
                .get("text")
                .is_some_and(|text| !text.is_string() && !text.is_null())
            {
                failures.push(format!("{location}: `text` is a string or null"));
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
            match invoke(&suite.function, input) {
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
        .filter(|function| !covered.contains(**function))
        .collect();
    assert!(missing.is_empty(), "no vectors for {missing:?}");
}
