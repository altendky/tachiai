//! Plain-object marshalling for the `#[export]` WebAssembly wrappers.
//!
//! The same contract as `tachiai-core`'s: integers cross as safe-integer
//! `number`s, `None` is `null` (arguments may be `undefined`), and messages
//! name the function and parameter without quoting the value. In addition:
//!
//! - `Vec<u8>` crosses as a `Uint8Array` in both directions;
//! - an `Err` is thrown as an `Error` whose `name` is the error type and whose
//!   `detail` is the error's canonical value (errors never hold input values).

use serde::{Serialize, de::DeserializeOwned};
use wasm_bindgen::prelude::wasm_bindgen;
use wasm_bindgen::{JsCast, JsValue};

// The core's types that model records and functions use. Their declarations
// and functions are `tachiai_core_web`'s, generated beside this module.
#[wasm_bindgen(typescript_custom_section)]
const CORE_TYPES: &str = r#"import type { CatalogBroadcastTimes, HlsTimelineSample, PairOffsetCorrespondence, PairOffsetIdentity, PairOffsetPreference, PlaybackKind, Text, TimelineEvidence } from "./tachiai_core_web";"#;

pub fn argument<T: DeserializeOwned>(
    value: JsValue,
    function: &str,
    parameter: &str,
) -> Result<T, JsValue> {
    serde_wasm_bindgen::from_value(value).map_err(|_| mismatch(function, parameter))
}

fn mismatch(function: &str, parameter: &str) -> JsValue {
    js_sys::TypeError::new(&format!(
        "{function}: `{parameter}` does not match its declared type"
    ))
    .into()
}

fn serializer() -> serde_wasm_bindgen::Serializer {
    serde_wasm_bindgen::Serializer::new()
        .serialize_missing_as_null(true)
        .serialize_maps_as_objects(true)
}

pub fn result<T: Serialize>(value: &T, function: &str) -> Result<JsValue, JsValue> {
    value.serialize(&serializer()).map_err(|_| {
        js_sys::RangeError::new(&format!(
            "{function}: the result cannot be represented exactly in JavaScript"
        ))
        .into()
    })
}

/// A `Uint8Array` argument, copied into Rust.
pub fn bytes_argument(value: JsValue, function: &str, parameter: &str) -> Result<Vec<u8>, JsValue> {
    value
        .dyn_into::<js_sys::Uint8Array>()
        .map(|array| array.to_vec())
        .map_err(|_| mismatch(function, parameter))
}

/// Bytes as a new `Uint8Array`.
pub fn bytes_result(value: &[u8]) -> JsValue {
    js_sys::Uint8Array::from(value).into()
}

/// The thrown form of an `#[export(error)]` value.
pub fn error<E: Serialize>(error: &E, type_name: &str, function: &str) -> JsValue {
    let thrown = js_sys::Error::new(&format!("{function}: {type_name}"));
    thrown.set_name(type_name);
    // An error value is always representable; fall back to `undefined` rather
    // than replacing the error.
    let detail = error.serialize(&serializer()).unwrap_or(JsValue::UNDEFINED);
    let _ = js_sys::Reflect::set(&thrown, &JsValue::from_str("detail"), &detail);
    thrown.into()
}
