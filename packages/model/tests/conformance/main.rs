//! Runs the model's conformance vectors (`conformance/model/`) against Rust.
//!
//! The Kotlin and TypeScript runners execute the same files through their
//! generated bindings. Beyond the core's vector format:
//!
//! - bytes (`Vec<u8>`) are written `{"utf8": "text"}` or `{"hex": "00ff"}`;
//!   results use `utf8` when the bytes are valid UTF-8 and `hex` otherwise;
//! - an opaque argument (`&Handle`) is written as the call producing it,
//!   `{"$call": "function", "input": {…}}`, which must succeed;
//! - an opaque result is compared through the suite's `view` function;
//! - a fallible function's result is `{"ok": value}` or `{"error": value}`;
//! - no output or error may contain a canary secret (`CANARY`), except
//!   `reveal_*` results and bytes, which are expected to hold secrets.
//!
//! Each area lists its functions in its own module with [`functions!`].

use std::any::Any;
use std::collections::BTreeSet;
use std::fmt::Debug;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};

/// JavaScript bindings carry integers as `number`; vectors must fit exactly.
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
const CANARY: &str = "CANARY";

pub trait OpaqueValue: Any + Debug + Send + Sync {
    fn as_any(&self) -> &dyn Any;
}

impl<T: Any + Debug + Send + Sync> OpaqueValue for T {
    fn as_any(&self) -> &dyn Any {
        self
    }
}

pub enum Inner {
    Json(Value),
    Bytes(Vec<u8>),
    Opaque(Arc<dyn OpaqueValue>),
}

/// One function result: `Err` holds a fallible function's error value.
pub struct Outcome {
    pub fallible: bool,
    pub value: Result<Inner, Value>,
    /// The `Debug` text of the result or error, for the canary check.
    pub debug: String,
}

pub struct Call<'a> {
    input: &'a Map<String, Value>,
    used: BTreeSet<String>,
    /// For a suite's `view`: the opaque result it is applied to.
    viewed: Option<Arc<dyn OpaqueValue>>,
}

impl<'a> Call<'a> {
    pub fn new(input: &'a Map<String, Value>, viewed: Option<Arc<dyn OpaqueValue>>) -> Self {
        Self {
            input,
            used: BTreeSet::new(),
            viewed,
        }
    }

    fn value(&mut self, parameter: &str) -> Result<&'a Value, String> {
        let name = camel_case(parameter);
        let value = self
            .input
            .get(&name)
            .ok_or_else(|| format!("missing argument `{name}` (write null for None)"))?;
        self.used.insert(name);
        Ok(value)
    }

    pub fn plain<T: DeserializeOwned + Serialize>(&mut self, parameter: &str) -> Result<T, String> {
        let value = self.value(parameter)?;
        let parsed: T = serde_json::from_value(value.clone())
            .map_err(|error| format!("argument `{parameter}`: {error}"))?;
        let canonical = serde_json::to_value(&parsed).map_err(|error| error.to_string())?;
        if &canonical != value {
            return Err(format!(
                "argument `{parameter}` is not in canonical form; expected {canonical}"
            ));
        }
        Ok(parsed)
    }

    pub fn bytes(&mut self, parameter: &str) -> Result<Vec<u8>, String> {
        bytes_from_json(self.value(parameter)?)
            .map_err(|error| format!("argument `{parameter}`: {error}"))
    }

    pub fn opaque(&mut self, parameter: &str) -> Result<Arc<dyn OpaqueValue>, String> {
        if let Some(viewed) = self.viewed.take() {
            return Ok(viewed);
        }
        let value = self.value(parameter)?;
        match evaluate_call(value)? {
            Outcome {
                value: Ok(Inner::Opaque(handle)),
                ..
            } => Ok(handle),
            Outcome {
                value: Err(error), ..
            } => Err(format!(
                "argument `{parameter}`: its call failed with {error}"
            )),
            _ => Err(format!("argument `{parameter}`: its call is not opaque")),
        }
    }

    pub fn finish(self) -> Result<(), String> {
        match self.input.keys().find(|key| !self.used.contains(*key)) {
            Some(unknown) => Err(format!("unknown argument `{unknown}`")),
            None => Ok(()),
        }
    }
}

pub fn opaque_ref<T: Any>(handle: &Arc<dyn OpaqueValue>) -> Result<&T, String> {
    (**handle)
        .as_any()
        .downcast_ref::<T>()
        .ok_or_else(|| "an opaque argument has the wrong type".to_owned())
}

fn evaluate_call(value: &Value) -> Result<Outcome, String> {
    let Some(object) = value.as_object() else {
        return Err("an opaque argument is written {\"$call\": …, \"input\": {…}}".to_owned());
    };
    let (Some(Value::String(function)), Some(Value::Object(input)), 2) =
        (object.get("$call"), object.get("input"), object.len())
    else {
        return Err("an opaque argument is written {\"$call\": …, \"input\": {…}}".to_owned());
    };
    invoke(function, input, None)
}

pub fn bytes_from_json(value: &Value) -> Result<Vec<u8>, String> {
    let object = value.as_object().filter(|object| object.len() == 1);
    match object.and_then(|object| object.iter().next()) {
        Some((key, Value::String(text))) if key == "utf8" => Ok(text.as_bytes().to_vec()),
        Some((key, Value::String(text))) if key == "hex" => {
            if !text.len().is_multiple_of(2) {
                return Err("odd hex length".to_owned());
            }
            (0..text.len())
                .step_by(2)
                .map(|start| {
                    u8::from_str_radix(&text[start..start + 2], 16)
                        .map_err(|_| "invalid hex".to_owned())
                })
                .collect()
        }
        _ => Err("bytes are written {\"utf8\": …} or {\"hex\": …}".to_owned()),
    }
}

pub fn bytes_to_json(bytes: &[u8]) -> Value {
    match std::str::from_utf8(bytes) {
        Ok(text) => json!({ "utf8": text }),
        Err(_) => {
            json!({ "hex": bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>() })
        }
    }
}

pub fn plain<T: Serialize + Debug>(value: T) -> (Inner, String) {
    let debug = format!("{value:?}");
    (
        Inner::Json(serde_json::to_value(value).expect("results serialize")),
        debug,
    )
}

pub fn bytes(value: Vec<u8>) -> (Inner, String) {
    (Inner::Bytes(value), String::new())
}

pub fn opaque<T: OpaqueValue>(value: Arc<T>) -> (Inner, String) {
    let debug = format!("{value:?}");
    (Inner::Opaque(value), debug)
}

pub fn infallible((inner, debug): (Inner, String)) -> Outcome {
    Outcome {
        fallible: false,
        value: Ok(inner),
        debug,
    }
}

pub fn fallible<T, E: Serialize + Debug>(
    result: Result<T, E>,
    convert: impl FnOnce(T) -> (Inner, String),
) -> Outcome {
    match result {
        Ok(value) => {
            let (inner, debug) = convert(value);
            Outcome {
                fallible: true,
                value: Ok(inner),
                debug,
            }
        }
        Err(error) => Outcome {
            fallible: true,
            debug: format!("{error:?} {error:#?}"),
            value: Err(serde_json::to_value(&error).expect("errors serialize")),
        },
    }
}

/// One area's functions: `name(kind parameter, …) -> kind`, where a kind is
/// `plain`, `bytes` or `opaque`; a function returning `Result` is written
/// `-> kind or error`.
#[macro_export]
macro_rules! functions {
    ($($name:ident($($kind:ident $parameter:ident),*) -> $result:ident $(or $fallible:ident)?;)*) => {
        pub const FUNCTIONS: &[&str] = &[$(stringify!($name)),*];

        #[allow(unused_mut, unused_variables)]
        pub fn invoke(
            function: &str,
            input: &serde_json::Map<String, serde_json::Value>,
            viewed: Option<std::sync::Arc<dyn $crate::OpaqueValue>>,
        ) -> Option<Result<$crate::Outcome, String>> {
            match function {
                $(stringify!($name) => Some((|| {
                    let mut call = $crate::Call::new(input, viewed);
                    $(let $parameter = $crate::argument!(call, $kind, $parameter);)*
                    let result = $name($($crate::pass!($kind, $parameter)),*);
                    call.finish()?;
                    Ok($crate::result!(result, $result $(, $fallible)?))
                })()),)*
                _ => None,
            }
        }
    };
}

#[macro_export]
macro_rules! argument {
    ($call:ident, plain, $parameter:ident) => {
        $call.plain(stringify!($parameter))?
    };
    ($call:ident, bytes, $parameter:ident) => {
        $call.bytes(stringify!($parameter))?
    };
    ($call:ident, opaque, $parameter:ident) => {
        $call.opaque(stringify!($parameter))?
    };
}

#[macro_export]
macro_rules! pass {
    (opaque, $parameter:ident) => {
        $crate::opaque_ref(&$parameter)?
    };
    ($kind:ident, $parameter:ident) => {
        $parameter
    };
}

#[macro_export]
macro_rules! result {
    ($result:ident, $kind:ident, error) => {
        $crate::fallible($result, $crate::$kind)
    };
    ($result:ident, $kind:ident) => {
        $crate::infallible($crate::$kind($result))
    };
}

mod foundation;
mod grant_abema;
mod grant_migrations;
mod grant_twitch;
mod keys;
mod links;
mod provider_data;
mod resource;
mod routes;
mod setup;

/// Every area's function table.
const AREAS: &[(Dispatch, &[&str])] = &[
    (foundation::invoke, foundation::FUNCTIONS),
    (grant_abema::invoke, grant_abema::FUNCTIONS),
    (grant_twitch::invoke, grant_twitch::FUNCTIONS),
    (grant_migrations::invoke, grant_migrations::FUNCTIONS),
    (keys::invoke, keys::FUNCTIONS),
    (links::invoke, links::FUNCTIONS),
    (provider_data::invoke, provider_data::FUNCTIONS),
    (resource::invoke, resource::FUNCTIONS),
    (routes::invoke, routes::FUNCTIONS),
    (setup::invoke, setup::FUNCTIONS),
];

type Dispatch =
    fn(&str, &Map<String, Value>, Option<Arc<dyn OpaqueValue>>) -> Option<Result<Outcome, String>>;

pub fn invoke(
    function: &str,
    input: &Map<String, Value>,
    viewed: Option<Arc<dyn OpaqueValue>>,
) -> Result<Outcome, String> {
    AREAS
        .iter()
        .find_map(|(dispatch, _)| dispatch(function, input, viewed.clone()))
        .unwrap_or_else(|| Err(format!("no conformance entry for function `{function}`")))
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
        .join("../../conformance/model")
        .canonicalize()
        .expect("the repository's model conformance directory")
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
                (None, None) => false,
            };
            if safe {
                Ok(())
            } else {
                Err(format!(
                    "{location}: {number} is not a JavaScript safe integer"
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
                    ["function", "description", "view", "cases"].contains(&key.as_str()),
                    "{}: unknown suite field `{key}`",
                    path.display()
                );
            }
            let Some(Value::String(function)) = fields.remove("function") else {
                panic!("{}: `function` names the Rust function", path.display());
            };
            let view = match fields.remove("view") {
                None => None,
                Some(Value::String(view)) => Some(view),
                Some(_) => panic!("{}: `view` names a function", path.display()),
            };
            let Some(Value::Array(cases)) = fields.remove("cases") else {
                panic!("{}: `cases` is an array", path.display());
            };
            assert!(!cases.is_empty(), "{}: no cases", path.display());
            Suite {
                path,
                function,
                view,
                cases,
            }
        })
        .collect()
}

/// The comparable JSON of an inner value, applying `view` to opaque values.
fn render(inner: Inner, view: Option<&str>, debug: &mut String) -> Result<Value, String> {
    match inner {
        Inner::Json(value) => Ok(value),
        Inner::Bytes(bytes) => Ok(bytes_to_json(&bytes)),
        Inner::Opaque(handle) => {
            let view = view.ok_or("an opaque result needs the suite's `view`")?;
            let viewed = invoke(view, &Map::new(), Some(handle))?;
            debug.push_str(&viewed.debug);
            match viewed.value {
                Ok(Inner::Json(value)) if !viewed.fallible => Ok(value),
                _ => Err(format!("view `{view}` must return a plain value")),
            }
        }
    }
}

#[test]
fn every_vector_matches_the_model() {
    let mut failures = Vec::new();
    let mut count = 0;
    for suite in load_suites() {
        let file = suite.path.display().to_string();
        let mut names = BTreeSet::new();
        let reveals = suite.function.starts_with("reveal_");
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
                .find(|key| !["name", "input", "expected"].contains(&key.as_str()))
            {
                failures.push(format!("{location}: unknown case field `{unknown}`"));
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
            let outcome = match invoke(&suite.function, input, None) {
                Ok(outcome) => outcome,
                Err(error) => {
                    failures.push(format!("{location}: {error}"));
                    continue;
                }
            };
            let mut debug = outcome.debug;
            let is_bytes = matches!(outcome.value, Ok(Inner::Bytes(_)));
            let actual = match outcome.value {
                Ok(inner) => match render(inner, suite.view.as_deref(), &mut debug) {
                    Ok(value) if outcome.fallible => json!({ "ok": value }),
                    Ok(value) => value,
                    Err(error) => {
                        failures.push(format!("{location}: {error}"));
                        continue;
                    }
                },
                Err(error) => json!({ "error": error }),
            };
            if &actual != expected {
                failures.push(format!("{location}: expected {expected}, got {actual}"));
            }
            let leaks = !reveals
                && (debug.contains(CANARY) || (!is_bytes && actual.to_string().contains(CANARY)));
            if leaks {
                failures.push(format!("{location}: a canary secret reached the output"));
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
        .flat_map(|suite| [Some(suite.function), suite.view])
        .flatten()
        .collect();
    let missing: Vec<_> = AREAS
        .iter()
        .flat_map(|(_, functions)| functions.iter())
        .filter(|function| !covered.contains(**function))
        .collect();
    assert!(missing.is_empty(), "no vectors for {missing:?}");
}
