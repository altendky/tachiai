//! The canonical JSON codec.
//!
//! Documents are parsed into [`Json`], a tree that keeps object field order,
//! refuses duplicate keys and keeps fractional numbers apart so that field
//! readers can refuse them. Writers produce compact JSON with known fields in
//! declaration order, then preserved unknown fields sorted by name.
//!
//! Unknown fields are kept in the nearest entity record's `extra` list as
//! [`ExtraField`]s: `path` is the object's path relative to the entity (`""`
//! for the entity itself, for example `quality.video`), `name` the field name
//! and `json` its canonical value.

use std::collections::BTreeSet;
use std::fmt;

use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};

use crate::error::{ModelError, Reason, field, index};
use crate::export;
use crate::limits::{MAX_EXTRA_FIELD_BYTES, MAX_EXTRA_FIELDS, MAX_MS};

/// A parsed JSON value.
#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    /// Every integer serde_json reads (`i64` or `u64`).
    Int(i128),
    /// A number with a fraction or exponent; refused by every field reader.
    Float,
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

struct DuplicateKey;

impl fmt::Display for DuplicateKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("duplicate key")
    }
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct JsonVisitor;
        impl<'de> Visitor<'de> for JsonVisitor {
            type Value = Json;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON")
            }
            fn visit_unit<E>(self) -> Result<Json, E> {
                Ok(Json::Null)
            }
            fn visit_bool<E>(self, value: bool) -> Result<Json, E> {
                Ok(Json::Bool(value))
            }
            fn visit_i64<E>(self, value: i64) -> Result<Json, E> {
                Ok(Json::Int(value.into()))
            }
            fn visit_u64<E>(self, value: u64) -> Result<Json, E> {
                Ok(Json::Int(value.into()))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Json, E> {
                Ok(Json::Float)
            }
            fn visit_str<E>(self, value: &str) -> Result<Json, E> {
                Ok(Json::String(value.to_owned()))
            }
            fn visit_string<E>(self, value: String) -> Result<Json, E> {
                Ok(Json::String(value))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Json, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    items.push(item);
                }
                Ok(Json::Array(items))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
                let mut fields: Vec<(String, Json)> = Vec::new();
                let mut seen = BTreeSet::new();
                while let Some(key) = map.next_key::<String>()? {
                    if !seen.insert(key.clone()) {
                        return Err(de::Error::custom(DuplicateKey));
                    }
                    let value = map.next_value()?;
                    fields.push((key, value));
                }
                Ok(Json::Object(fields))
            }
        }
        deserializer.deserialize_any(JsonVisitor)
    }
}

/// Strict parse: UTF-8 without a byte-order mark, one value, no duplicate keys.
pub fn parse(bytes: &[u8]) -> Option<Json> {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    serde_json::from_str(text).ok()
}

/// Compact canonical text. Floats never reach a writer: readers refuse them.
pub fn write(value: &Json, out: &mut Vec<u8>) {
    match value {
        Json::Null | Json::Float => out.extend_from_slice(b"null"),
        Json::Bool(true) => out.extend_from_slice(b"true"),
        Json::Bool(false) => out.extend_from_slice(b"false"),
        Json::Int(number) => out.extend_from_slice(number.to_string().as_bytes()),
        Json::String(text) => {
            serde_json::to_writer(&mut *out, text).expect("strings always serialize")
        }
        Json::Array(items) => {
            out.push(b'[');
            for (position, item) in items.iter().enumerate() {
                if position > 0 {
                    out.push(b',');
                }
                write(item, out);
            }
            out.push(b']');
        }
        Json::Object(fields) => {
            out.push(b'{');
            for (position, (name, item)) in fields.iter().enumerate() {
                if position > 0 {
                    out.push(b',');
                }
                serde_json::to_writer(&mut *out, name).expect("strings always serialize");
                out.push(b':');
                write(item, out);
            }
            out.push(b'}');
        }
    }
}

pub fn to_bytes(value: &Json) -> Vec<u8> {
    let mut out = Vec::new();
    write(value, &mut out);
    out
}

/// Overwrites every string in `value` with zeros before it is dropped, for
/// trees that held secrets.
pub fn wipe(value: &mut Json) {
    match value {
        Json::String(text) => zeroize::Zeroize::zeroize(text),
        Json::Array(items) => items.iter_mut().for_each(wipe),
        Json::Object(fields) => fields.iter_mut().for_each(|(_, item)| wipe(item)),
        _ => {}
    }
}

/// Nesting depth (a scalar is 0) and node count, for bounded provider JSON.
pub fn shape(value: &Json) -> (usize, usize) {
    match value {
        Json::Array(items) => items.iter().fold((0, 1), |(depth, nodes), item| {
            let (item_depth, item_nodes) = shape(item);
            (depth.max(item_depth + 1), nodes + item_nodes)
        }),
        Json::Object(fields) => fields.iter().fold((0, 1), |(depth, nodes), (_, item)| {
            let (item_depth, item_nodes) = shape(item);
            (depth.max(item_depth + 1), nodes + item_nodes)
        }),
        _ => (0, 1),
    }
}

/// Refuses fractional numbers anywhere inside `value`.
pub fn check_integers(value: &Json, path: &str) -> Result<(), ModelError> {
    match value {
        Json::Float => Err(ModelError::new(path, Reason::NotInteger)),
        Json::Array(items) => items
            .iter()
            .enumerate()
            .try_for_each(|(position, item)| check_integers(item, &index(path, position))),
        Json::Object(fields) => fields
            .iter()
            .try_for_each(|(_, item)| check_integers(item, path)),
        _ => Ok(()),
    }
}

/// An unknown field kept for a newer version and written back unchanged.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtraField {
    /// The object's path relative to its entity record; `""` is the entity.
    pub path: String,
    pub name: String,
    /// The value as canonical compact JSON.
    pub json: String,
}

/// Reads one JSON object's fields by name.
pub struct ObjectReader {
    fields: Vec<(String, Json)>,
    path: String,
}

impl ObjectReader {
    /// `value` must be an object; `path` is its absolute path for errors.
    pub fn new(value: Json, path: &str) -> Result<Self, ModelError> {
        match value {
            Json::Object(fields) => Ok(Self {
                fields,
                path: path.to_owned(),
            }),
            _ => Err(ModelError::new(path, Reason::WrongType)),
        }
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    /// The absolute path of a field.
    pub fn at(&self, name: &str) -> String {
        field(&self.path, name)
    }

    pub fn error(&self, name: &str, reason: Reason) -> ModelError {
        ModelError::new(self.at(name), reason)
    }

    /// Removes and returns a field; `null` is returned as `Some(Json::Null)`.
    pub fn take(&mut self, name: &str) -> Option<Json> {
        let position = self.fields.iter().position(|(key, _)| key == name)?;
        Some(self.fields.remove(position).1)
    }

    /// A present, non-null field.
    pub fn required(&mut self, name: &str) -> Result<Json, ModelError> {
        match self.take(name) {
            None | Some(Json::Null) => Err(self.error(name, Reason::Missing)),
            Some(value) => Ok(value),
        }
    }

    /// An optional field: absent and `null` are both `None`.
    pub fn optional(&mut self, name: &str) -> Option<Json> {
        match self.take(name) {
            None | Some(Json::Null) => None,
            Some(value) => Some(value),
        }
    }

    pub fn string(&mut self, name: &str) -> Result<String, ModelError> {
        let value = self.required(name)?;
        as_string(value, &self.at(name))
    }

    pub fn optional_string(&mut self, name: &str) -> Result<Option<String>, ModelError> {
        let path = self.at(name);
        self.optional(name)
            .map(|value| as_string(value, &path))
            .transpose()
    }

    pub fn bool(&mut self, name: &str) -> Result<bool, ModelError> {
        let value = self.required(name)?;
        as_bool(value, &self.at(name))
    }

    pub fn optional_bool(&mut self, name: &str) -> Result<Option<bool>, ModelError> {
        let path = self.at(name);
        self.optional(name)
            .map(|value| as_bool(value, &path))
            .transpose()
    }

    /// An integer in `min..=max`.
    pub fn int(&mut self, name: &str, min: i64, max: i64) -> Result<i64, ModelError> {
        let value = self.required(name)?;
        as_int(value, &self.at(name), min, max)
    }

    pub fn optional_int(
        &mut self,
        name: &str,
        min: i64,
        max: i64,
    ) -> Result<Option<i64>, ModelError> {
        let path = self.at(name);
        self.optional(name)
            .map(|value| as_int(value, &path, min, max))
            .transpose()
    }

    /// Epoch or duration milliseconds, `0..=2^53-1`.
    pub fn ms(&mut self, name: &str) -> Result<i64, ModelError> {
        self.int(name, 0, MAX_MS)
    }

    pub fn array(&mut self, name: &str) -> Result<Vec<Json>, ModelError> {
        let value = self.required(name)?;
        as_array(value, &self.at(name))
    }

    /// Keeps the remaining fields as unknown fields of the object at
    /// `relative` (its path inside the entity record).
    pub fn finish(self, extra: &mut Vec<ExtraField>, relative: &str) -> Result<(), ModelError> {
        if self.fields.len() > MAX_EXTRA_FIELDS as usize {
            return Err(ModelError::new(
                self.path,
                Reason::TooMany {
                    max: MAX_EXTRA_FIELDS,
                },
            ));
        }
        for (name, value) in self.fields {
            check_integers(&value, &self.path)?;
            let text = to_bytes(&value);
            if text.len() > MAX_EXTRA_FIELD_BYTES as usize {
                return Err(ModelError::new(self.path, Reason::TooLarge));
            }
            extra.push(ExtraField {
                path: relative.to_owned(),
                name,
                json: String::from_utf8(text).expect("canonical JSON is UTF-8"),
            });
        }
        Ok(())
    }

    /// Refuses any remaining field (for objects that preserve nothing).
    pub fn finish_closed(self) -> Result<(), ModelError> {
        match self.fields.first() {
            None => Ok(()),
            Some(_) => Err(ModelError::new(self.path, Reason::Pattern)),
        }
    }
}

pub fn as_string(value: Json, path: &str) -> Result<String, ModelError> {
    match value {
        Json::String(text) => Ok(text),
        _ => Err(ModelError::new(path, Reason::WrongType)),
    }
}

pub fn as_bool(value: Json, path: &str) -> Result<bool, ModelError> {
    match value {
        Json::Bool(flag) => Ok(flag),
        _ => Err(ModelError::new(path, Reason::WrongType)),
    }
}

pub fn as_int(value: Json, path: &str, min: i64, max: i64) -> Result<i64, ModelError> {
    match value {
        Json::Int(number) if (i128::from(min)..=i128::from(max)).contains(&number) => {
            Ok(number as i64)
        }
        Json::Int(_) => Err(ModelError::new(path, Reason::OutOfRange)),
        Json::Float => Err(ModelError::new(path, Reason::NotInteger)),
        _ => Err(ModelError::new(path, Reason::WrongType)),
    }
}

pub fn as_array(value: Json, path: &str) -> Result<Vec<Json>, ModelError> {
    match value {
        Json::Array(items) => Ok(items),
        _ => Err(ModelError::new(path, Reason::WrongType)),
    }
}

/// Builds one JSON object.
#[derive(Default)]
pub struct ObjectWriter {
    fields: Vec<(String, Json)>,
}

impl ObjectWriter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn field(mut self, name: &str, value: Json) -> Self {
        self.fields.push((name.to_owned(), value));
        self
    }

    pub fn string(self, name: &str, value: &str) -> Self {
        self.field(name, Json::String(value.to_owned()))
    }

    pub fn optional_string(self, name: &str, value: Option<&str>) -> Self {
        self.field(
            name,
            value.map_or(Json::Null, |text| Json::String(text.to_owned())),
        )
    }

    pub fn int(self, name: &str, value: i64) -> Self {
        self.field(name, Json::Int(value.into()))
    }

    pub fn optional_int(self, name: &str, value: Option<i64>) -> Self {
        self.field(
            name,
            value.map_or(Json::Null, |number| Json::Int(number.into())),
        )
    }

    pub fn bool(self, name: &str, value: bool) -> Self {
        self.field(name, Json::Bool(value))
    }

    /// Appends the unknown fields kept for `relative`, sorted by name.
    ///
    /// `path` is the object's absolute path, for errors: an unknown field
    /// must not repeat a known one, and its value must be canonical JSON.
    pub fn finish(
        mut self,
        extra: &[ExtraField],
        relative: &str,
        path: &str,
    ) -> Result<Json, ModelError> {
        let mut kept: Vec<&ExtraField> = extra
            .iter()
            .filter(|field| field.path == relative)
            .collect();
        kept.sort_by(|a, b| a.name.cmp(&b.name));
        if kept.len() > MAX_EXTRA_FIELDS as usize {
            return Err(ModelError::new(
                path,
                Reason::TooMany {
                    max: MAX_EXTRA_FIELDS,
                },
            ));
        }
        for field in kept {
            let duplicate = self.fields.iter().any(|(name, _)| *name == field.name);
            let value = parse(field.json.as_bytes())
                .ok_or_else(|| ModelError::new(path, Reason::Pattern))?;
            check_integers(&value, path)?;
            if duplicate {
                return Err(ModelError::new(path, Reason::Duplicate));
            }
            if field.json.len() > MAX_EXTRA_FIELD_BYTES as usize {
                return Err(ModelError::new(path, Reason::TooLarge));
            }
            self.fields.push((field.name.clone(), value));
        }
        Ok(Json::Object(self.fields))
    }

    /// The object without unknown fields.
    pub fn build(self) -> Json {
        Json::Object(self.fields)
    }
}

/// Checks that every unknown field's `path` is one the entity can hold.
pub fn check_extra_paths(
    extra: &[ExtraField],
    allowed: &[&str],
    path: &str,
) -> Result<(), ModelError> {
    match extra
        .iter()
        .position(|field| !allowed.contains(&field.path.as_str()))
    {
        None => Ok(()),
        Some(position) => Err(ModelError::new(
            index(&field(path, "extra"), position),
            Reason::Pattern,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_parse() {
        assert!(parse(br#"{"a":1,"a":2}"#).is_none());
        assert!(parse(b"\xEF\xBB\xBF{}").is_none());
        assert!(parse(b"{} {}").is_none());
        assert_eq!(parse(b"1.0"), Some(Json::Float));
        assert_eq!(parse(b"1e3"), Some(Json::Float));
        assert_eq!(
            parse(br#"{"b":[1,-2,true,null],"a":"x\u0000"}"#).map(|v| to_bytes(&v)),
            Some(br#"{"b":[1,-2,true,null],"a":"x\u0000"}"#.to_vec())
        );
        assert_eq!(
            parse(b"18446744073709551615"),
            Some(Json::Int(18_446_744_073_709_551_615))
        );
    }
}
