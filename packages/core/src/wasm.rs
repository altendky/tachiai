//! Plain-object marshalling for the `#[export]` WebAssembly wrappers.
//!
//! Integers cross as JavaScript `number`s. Arguments must be safe integers
//! (`Number.isSafeInteger`); a result outside that range throws `RangeError`
//! rather than losing precision. `None` is returned as `null`; an absent
//! argument may be `null` or `undefined`. Error messages name the function and
//! parameter but never quote the rejected value.

use serde::{Serialize, de::DeserializeOwned};
use wasm_bindgen::JsValue;

pub fn argument<T: DeserializeOwned>(
    value: JsValue,
    function: &str,
    parameter: &str,
) -> Result<T, JsValue> {
    serde_wasm_bindgen::from_value(value).map_err(|_| {
        js_sys::TypeError::new(&format!(
            "{function}: `{parameter}` does not match its declared type"
        ))
        .into()
    })
}

pub fn result<T: Serialize>(value: &T, function: &str) -> Result<JsValue, JsValue> {
    let serializer = serde_wasm_bindgen::Serializer::new()
        .serialize_missing_as_null(true)
        .serialize_maps_as_objects(true);
    value.serialize(&serializer).map_err(|_| {
        js_sys::RangeError::new(&format!(
            "{function}: the result cannot be represented exactly in JavaScript"
        ))
        .into()
    })
}
