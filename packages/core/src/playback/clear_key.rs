//! The Clear Key licence exchange's request and response shapes (#1373), one
//! definition for every platform. Ported from Android: the request grammar of
//! `ClearKeyRequestProbe.kt` and the response normalization of
//! `native-bootstrap.js` and `isolate-exchange.js`.
//!
//! The exchange itself stays with the host: one opaque initial exchange with
//! a fresh native CDM. These rules read the challenge and the helper's answer
//! in memory only. Nothing here keeps, logs or returns anything but closed
//! metadata, except [`reveal_clear_key_license`], whose answer is the key
//! material the same CDM receives, and [`clear_key_license_key`], one key of
//! it for a host that decrypts in memory itself (#1733).

use crate::export;

/// The longest challenge, and the longest licence answer, in bytes.
const MAX_REQUEST: usize = 16 * 1024;
const MAX_RESPONSE: usize = 64 * 1024;
/// The most key IDs a challenge may name.
const MAX_KIDS: usize = 16;
/// An unpadded base64url key ID or key: 16 bytes.
const KEY_TEXT: usize = 22;

/// The licence exchange's size bounds, in bytes (#1497), for a host that
/// checks a challenge or an answer before it asks the rules below.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ClearKeyLimits {
    /// The longest challenge: a longer one is
    /// [`ClearKeyRequestShape::Oversized`].
    pub request_bytes: i32,
    /// The longest licence answer a helper may return, and the longest
    /// standard licence a CDM receives.
    pub response_bytes: i32,
}

/// The licence exchange's size bounds.
#[export]
pub fn clear_key_limits() -> ClearKeyLimits {
    ClearKeyLimits {
        request_bytes: MAX_REQUEST as i32,
        response_bytes: MAX_RESPONSE as i32,
    }
}

/// The challenge's form.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ClearKeyRequestShape {
    /// The standard `{"kids":[…]}` request, optionally naming
    /// `"type":"temporary"`.
    StandardKidsJson,
    Empty,
    /// Anything else, including text that is not UTF-8.
    Other,
    /// Longer than 16 KiB.
    Oversized,
}

/// The session type a standard challenge names.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ClearKeySessionType {
    Temporary,
    /// No `type` field.
    Absent,
    /// Not a standard challenge.
    Unavailable,
}

/// Whether a standard challenge names exactly the manifest's key IDs.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ClearKeyKidMatch {
    SameSet,
    DifferentSet,
    /// Not a standard challenge.
    Unavailable,
}

/// Closed metadata about a Clear Key challenge: no key IDs, body or URL.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ClearKeyRequest {
    pub shape: ClearKeyRequestShape,
    /// The challenge's size in bytes; -1 when oversized, 0 when its encoding
    /// is not standard base64.
    pub bytes: i32,
    /// How many key IDs a standard challenge names; otherwise 0.
    pub kid_count: i32,
    pub session_type: ClearKeySessionType,
    pub kid_match: ClearKeyKidMatch,
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_digit(byte: u8, alphabet: &[u8; 64]) -> Option<u32> {
    alphabet
        .iter()
        .position(|digit| *digit == byte)
        .and_then(|at| u32::try_from(at).ok())
}

fn base64_encode(bytes: &[u8], alphabet: &[u8; 64], padded: bool) -> String {
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let word = chunk.iter().enumerate().fold(0u32, |word, (at, byte)| {
            word | u32::from(*byte) << (16 - 8 * at)
        });
        for position in 0..=chunk.len() {
            out.push(char::from(
                alphabet[(word >> (18 - 6 * position) & 63) as usize],
            ));
        }
        if padded {
            for _ in chunk.len()..3 {
                out.push('=');
            }
        }
    }
    out
}

/// Standard padded base64, in its one canonical encoding (the form Android's
/// `Base64.NO_WRAP` and the browser's `btoa` write).
fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for chunk in bytes.chunks(4) {
        let padding = chunk.iter().rev().take_while(|byte| **byte == b'=').count();
        if padding > 2 {
            return None;
        }
        let mut word = 0u32;
        for (at, byte) in chunk[..4 - padding].iter().enumerate() {
            word |= base64_digit(*byte, BASE64)? << (18 - 6 * at);
        }
        out.extend_from_slice(&word.to_be_bytes()[1..4 - padding]);
    }
    (base64_encode(&out, BASE64, true) == text).then_some(out)
}

/// A JSON whitespace run (not the broader Unicode white space).
fn gap(text: &[u8], at: &mut usize) {
    while text
        .get(*at)
        .is_some_and(|byte| matches!(byte, b' ' | b'\t' | b'\r' | b'\n'))
    {
        *at += 1;
    }
}

fn literal(text: &[u8], at: &mut usize, expected: &[u8]) -> Option<()> {
    text.get(*at..)?
        .starts_with(expected)
        .then(|| *at += expected.len())
}

/// A canonical unpadded base64url key ID of 16 bytes: 21 digits, then a last
/// one whose low four bits are zero.
fn canonical_kid(kid: &[u8]) -> bool {
    kid.len() == KEY_TEXT
        && kid
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        && matches!(kid[KEY_TEXT - 1], b'A' | b'Q' | b'g' | b'w')
}

/// `"kids" : [ "kid" , … ]`, 1 to 16 canonical key IDs without escapes.
fn kids_field(text: &[u8], at: &mut usize) -> Option<Vec<String>> {
    literal(text, at, b"\"kids\"")?;
    gap(text, at);
    literal(text, at, b":")?;
    gap(text, at);
    literal(text, at, b"[")?;
    let mut kids = Vec::new();
    loop {
        gap(text, at);
        literal(text, at, b"\"")?;
        let kid = text.get(*at..*at + KEY_TEXT)?;
        if !canonical_kid(kid) || kids.len() == MAX_KIDS {
            return None;
        }
        kids.push(String::from_utf8(kid.to_vec()).ok()?);
        *at += KEY_TEXT;
        literal(text, at, b"\"")?;
        gap(text, at);
        if literal(text, at, b",").is_none() {
            break;
        }
    }
    literal(text, at, b"]")?;
    Some(kids)
}

fn type_field(text: &[u8], at: &mut usize) -> Option<()> {
    literal(text, at, b"\"type\"")?;
    gap(text, at);
    literal(text, at, b":")?;
    gap(text, at);
    literal(text, at, b"\"temporary\"")
}

/// The standard challenge's key IDs and whether it names its type:
/// `{kids}`, `{kids, type}` or `{type, kids}`, with JSON white space only.
fn standard_request(text: &[u8]) -> Option<(Vec<String>, bool)> {
    let mut at = 0;
    gap(text, &mut at);
    literal(text, &mut at, b"{")?;
    gap(text, &mut at);
    let (kids, temporary) = if type_field(text, &mut at).is_some() {
        gap(text, &mut at);
        literal(text, &mut at, b",")?;
        gap(text, &mut at);
        (kids_field(text, &mut at)?, true)
    } else {
        let kids = kids_field(text, &mut at)?;
        gap(text, &mut at);
        let temporary = literal(text, &mut at, b",").is_some();
        if temporary {
            gap(text, &mut at);
            type_field(text, &mut at)?;
        }
        (kids, temporary)
    };
    gap(text, &mut at);
    literal(text, &mut at, b"}")?;
    gap(text, &mut at);
    (at == text.len()).then_some((kids, temporary))
}

/// A key ID's UUID (`8-4-4-4-12` hex digits, either case) as the unpadded
/// base64url text a challenge names it by.
fn uuid_kid(uuid: &str) -> Option<String> {
    let groups: Vec<&str> = uuid.split('-').collect();
    let lengths: Vec<usize> = groups.iter().map(|group| group.len()).collect();
    if lengths != [8, 4, 4, 4, 12] {
        return None;
    }
    let hex: String = groups.concat();
    let bytes = (0..16)
        .map(|at| u8::from_str_radix(hex.get(2 * at..2 * at + 2)?, 16).ok())
        .collect::<Option<Vec<u8>>>()?;
    hex.bytes()
        .all(|byte| byte.is_ascii_hexdigit())
        .then(|| base64_encode(&bytes, BASE64_URL, false))
}

const BASE64_URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// The standard Clear Key challenge a CDM sends for a manifest's key IDs
/// (each a `cenc:default_KID` UUID, either case), as standard base64:
/// `{"kids":[…],"type":"temporary"}`, in the IDs' order (#1733). For a host
/// whose player has no Clear Key CDM. `None` for no ID, more than 16, one
/// that is not a UUID, or the same ID twice.
#[export]
pub fn clear_key_challenge(kid_uuids: Vec<String>) -> Option<String> {
    if kid_uuids.is_empty() || kid_uuids.len() > MAX_KIDS {
        return None;
    }
    let kids = kid_uuids
        .iter()
        .map(|uuid| uuid_kid(uuid))
        .collect::<Option<Vec<String>>>()?;
    let mut unique = kids.clone();
    unique.sort();
    unique.dedup();
    if unique.len() != kids.len() {
        return None;
    }
    let listed = kids
        .iter()
        .map(|kid| format!("\"{kid}\""))
        .collect::<Vec<_>>()
        .join(",");
    let body = format!("{{\"kids\":[{listed}],\"type\":\"temporary\"}}");
    Some(base64_encode(body.as_bytes(), BASE64, true))
}

fn request_of(body: &[u8], expected_kids: &[String]) -> ClearKeyRequest {
    let closed = |shape, bytes| ClearKeyRequest {
        shape,
        bytes,
        kid_count: 0,
        session_type: ClearKeySessionType::Unavailable,
        kid_match: ClearKeyKidMatch::Unavailable,
    };
    if body.is_empty() {
        return closed(ClearKeyRequestShape::Empty, 0);
    }
    if body.len() > MAX_REQUEST {
        return closed(ClearKeyRequestShape::Oversized, -1);
    }
    let size = i32::try_from(body.len()).unwrap_or(i32::MAX);
    let Some((kids, temporary)) = std::str::from_utf8(body)
        .ok()
        .and_then(|text| standard_request(text.as_bytes()))
    else {
        return closed(ClearKeyRequestShape::Other, size);
    };
    let mut unique = kids.clone();
    unique.sort();
    unique.dedup();
    if unique.len() != kids.len() {
        return closed(ClearKeyRequestShape::Other, size);
    }
    let mut expected: Vec<Option<String>> =
        expected_kids.iter().map(|uuid| uuid_kid(uuid)).collect();
    expected.sort();
    expected.dedup();
    let same = expected.iter().all(Option::is_some)
        && expected.len() == unique.len()
        && expected.iter().flatten().eq(unique.iter());
    ClearKeyRequest {
        shape: ClearKeyRequestShape::StandardKidsJson,
        bytes: size,
        kid_count: i32::try_from(kids.len()).unwrap_or(0),
        session_type: if temporary {
            ClearKeySessionType::Temporary
        } else {
            ClearKeySessionType::Absent
        },
        kid_match: if same {
            ClearKeyKidMatch::SameSet
        } else {
            ClearKeyKidMatch::DifferentSet
        },
    }
}

/// What a Clear Key challenge is (Android's `clearKeyRequestMetadata`): its
/// bytes, as standard base64, against the manifest's key IDs as UUIDs. A
/// standard challenge is 1 to 16 KiB of UTF-8 holding exactly
/// `{"kids":[…]}`, `{"kids":[…],"type":"temporary"}` or
/// `{"type":"temporary","kids":[…]}`, with JSON white space only and 1 to 16
/// distinct canonical unpadded base64url key IDs without escapes.
#[export]
pub fn clear_key_request(body: String, expected_kids: Vec<String>) -> ClearKeyRequest {
    match base64_decode(&body) {
        Some(bytes) => request_of(&bytes, &expected_kids),
        None => ClearKeyRequest {
            shape: ClearKeyRequestShape::Other,
            bytes: 0,
            kid_count: 0,
            session_type: ClearKeySessionType::Unavailable,
            kid_match: ClearKeyKidMatch::Unavailable,
        },
    }
}

/// One key of a helper's answer: its key ID and key with trailing `=`
/// removed, each 22 base64url digits.
fn answer_key(key: &serde_json::Value) -> Option<(String, String)> {
    let text = |name: &str| {
        let value = key.as_object()?.get(name)?.as_str()?.trim_end_matches('=');
        (value.len() == KEY_TEXT
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')))
        .then(|| value.to_owned())
    };
    Some((text("kid")?, text("k")?))
}

/// The standard Clear Key licence (`{"keys":[{"kty":"oct","k":…,"kid":…},
/// …],"type":"temporary"}`) of a licence helper's answer, for the CDM that
/// sent `request`; both are standard base64. The answer is 1 to 64 KiB of
/// UTF-8 JSON (a leading byte order mark is dropped, as a browser's decoder
/// drops it) whose `keys` holds 1 to 16 objects, each with a string `kid`
/// and `k` that are 22 base64url digits once trailing `=` is removed. Their
/// key IDs must be distinct and exactly the challenge's; other fields are
/// dropped. `None` when anything is refused, or when `request` is not a
/// standard challenge. Ported from `native-bootstrap.js` and
/// `isolate-exchange.js`; the licence goes only to the same fresh CDM.
#[export]
pub fn reveal_clear_key_license(answer: String, request: String) -> Option<String> {
    let challenge = base64_decode(&request)?;
    if challenge.is_empty() || challenge.len() > MAX_REQUEST {
        return None;
    }
    let (kids, _) = standard_request(std::str::from_utf8(&challenge).ok()?.as_bytes())?;
    let bytes = base64_decode(&answer)?;
    if bytes.is_empty() || bytes.len() > MAX_RESPONSE {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?;
    let value: serde_json::Value =
        serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text)).ok()?;
    let answers = value.as_object()?.get("keys")?.as_array()?;
    if answers.is_empty() || answers.len() > MAX_KIDS {
        return None;
    }
    let keys = answers.iter().map(answer_key).collect::<Option<Vec<_>>>()?;
    let mut seen: Vec<&String> = keys.iter().map(|(kid, _)| kid).collect();
    seen.sort();
    seen.dedup();
    if seen.len() != keys.len()
        || keys.len() != kids.len()
        || keys.iter().any(|(kid, _)| !kids.contains(kid))
    {
        return None;
    }
    let listed = keys
        .iter()
        .map(|(kid, k)| format!(r#"{{"kty":"oct","k":"{k}","kid":"{kid}"}}"#))
        .collect::<Vec<_>>()
        .join(",");
    let licence = format!(r#"{{"keys":[{listed}],"type":"temporary"}}"#);
    (licence.len() <= MAX_RESPONSE).then_some(licence)
}

/// Why [`clear_key_license_key`] gives no key. Neither variant carries a
/// value of its input.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ClearKeyKeyError {
    /// The licence is not one [`reveal_clear_key_license`] writes, or the key
    /// ID is not a UUID.
    Malformed,
    /// The licence has no key for the key ID.
    NotLicensed,
}

/// The 16-byte key a licence from [`reveal_clear_key_license`] holds for a
/// key ID (a `cenc:default_KID` UUID, either case), for a host whose player
/// has no Clear Key CDM and that decrypts the media in memory itself
/// (#1733). The key is for playback only: never log, keep or send it.
#[export]
pub fn clear_key_license_key(
    licence: String,
    kid_uuid: String,
) -> Result<Vec<u8>, ClearKeyKeyError> {
    let malformed = ClearKeyKeyError::Malformed;
    let kid = uuid_kid(&kid_uuid).ok_or(malformed)?;
    if licence.len() > MAX_RESPONSE {
        return Err(malformed);
    }
    let value: serde_json::Value = serde_json::from_str(&licence).map_err(|_| malformed)?;
    let keys = value
        .as_object()
        .and_then(|licence| licence.get("keys"))
        .and_then(serde_json::Value::as_array)
        .filter(|keys| (1..=MAX_KIDS).contains(&keys.len()))
        .ok_or(malformed)?;
    let keys = keys
        .iter()
        .map(answer_key)
        .collect::<Option<Vec<_>>>()
        .ok_or(malformed)?;
    let (_, key) = keys
        .iter()
        .find(|(listed, _)| *listed == kid)
        .ok_or(ClearKeyKeyError::NotLicensed)?;
    key_bytes(key).ok_or(malformed)
}

/// An unpadded base64url key of 22 digits as its 16 bytes; the last digit's
/// low bits, beyond the key, are not read.
fn key_bytes(text: &str) -> Option<Vec<u8>> {
    let mut bits = 0u32;
    let mut held = 0;
    let mut out = Vec::with_capacity(16);
    for byte in text.bytes() {
        bits = bits << 6 | base64_digit(byte, BASE64_URL)?;
        held += 6;
        if held >= 8 {
            held -= 8;
            out.push(u8::try_from(bits >> held).ok()?);
            bits &= (1 << held) - 1;
        }
    }
    (out.len() == 16).then_some(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_challenge_is_the_standard_request_for_its_key_ids() {
        let uuids = vec![
            "0123abcd-4567-89ef-0123-456789ABCDEF".to_owned(),
            "fedcba98-7654-3210-fedc-ba9876543210".to_owned(),
        ];
        let challenge = super::clear_key_challenge(uuids.clone()).unwrap();
        let request = super::clear_key_request(challenge.clone(), uuids);
        assert_eq!(request.shape, super::ClearKeyRequestShape::StandardKidsJson);
        assert_eq!(request.session_type, super::ClearKeySessionType::Temporary);
        assert_eq!(request.kid_match, super::ClearKeyKidMatch::SameSet);
        assert_eq!(request.kid_count, 2);
        let body = String::from_utf8(super::base64_decode(&challenge).unwrap()).unwrap();
        assert_eq!(
            body,
            r#"{"kids":["ASOrzUVnie8BI0VniavN7w","_ty6mHZUMhD-3LqYdlQyEA"],"type":"temporary"}"#
        );
    }

    #[test]
    fn a_challenge_needs_distinct_uuids() {
        let one = "0123abcd-4567-89ef-0123-456789abcdef".to_owned();
        assert_eq!(super::clear_key_challenge(Vec::new()), None);
        assert_eq!(
            super::clear_key_challenge(vec![one.clone(), one.to_uppercase()]),
            None
        );
        assert_eq!(
            super::clear_key_challenge(vec!["0123abcd456789ef0123456789abcdef".to_owned()]),
            None
        );
        assert_eq!(super::clear_key_challenge(vec![one; 17]), None);
    }

    use super::{BASE64, base64_decode, base64_encode};

    #[test]
    fn base64_round_trips_only_canonical_text() {
        for bytes in [&b""[..], b"a", b"ab", b"abc", b"abcd", &[0xff, 0x00, 0x7f]] {
            let text = base64_encode(bytes, BASE64, true);
            assert_eq!(base64_decode(&text).as_deref(), Some(bytes));
        }
        for text in ["YQ", "YR==", "YQ=", "Y===", "YWJj\n", "YW Jj", "YQ==YQ=="] {
            assert_eq!(base64_decode(text), None, "{text}");
        }
    }
}
