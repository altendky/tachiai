//! The sign-in page's settings (#1936). Local: each device keeps its own,
//! never synced.
//!
//! The sign-in header's Translate checkbox is off the first time, when no
//! document is stored, and after that each device remembers its last state
//! (user decision on #950, 2026-12-21).

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError};
use crate::export;
use crate::json::{self, ExtraField};

pub const SIGN_IN_SETTINGS: DocumentType = DocumentType {
    format: "tachiai-sign-in-settings",
    major: 1,
    minor: 0,
    max_bytes: MAX_SIGN_IN_SETTINGS_DOCUMENT_BYTES,
};
/// Room for the switch and the unknown fields a later version may add.
pub const MAX_SIGN_IN_SETTINGS_DOCUMENT_BYTES: usize = 4 * 1024;

/// The sign-in page's settings.
///
/// ```json
/// { "translate": true }
/// ```
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SignInSettings {
    /// The header's Translate checkbox is checked. Absent means off.
    pub translate: bool,
    pub schema_minor: u32,
    pub extra: Vec<ExtraField>,
}

impl SignInSettings {
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        json::check_extra_paths(&self.extra, &[""], path)
    }

    pub fn from_json(bytes: &[u8]) -> Result<Self, DocumentError> {
        let envelope = SIGN_IN_SETTINGS.read(bytes)?;
        let mut reader = envelope.reader;
        let translate = reader.optional_bool("translate")?.unwrap_or(false);
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let settings = Self {
            translate,
            schema_minor: envelope.stored_minor,
            extra,
        };
        settings.check("")?;
        Ok(settings)
    }

    pub fn to_json(&self) -> Result<Vec<u8>, DocumentError> {
        self.check("")?;
        let writer = SIGN_IN_SETTINGS
            .writer(self.schema_minor)
            .bool("translate", self.translate);
        SIGN_IN_SETTINGS.finish(writer, &self.extra)
    }
}

/// The settings before any is stored: Translate is off the first time.
#[export]
pub fn sign_in_settings_new() -> SignInSettings {
    SignInSettings::default()
}

#[export]
pub fn sign_in_settings_from_json(json: Vec<u8>) -> Result<SignInSettings, DocumentError> {
    SignInSettings::from_json(&json)
}

#[export]
pub fn sign_in_settings_to_json(settings: SignInSettings) -> Result<Vec<u8>, DocumentError> {
    settings.to_json()
}

/// The settings with the Translate checkbox as the user left it, which the
/// device remembers from now on.
#[export]
pub fn sign_in_settings_set_translate(settings: SignInSettings, on: bool) -> SignInSettings {
    SignInSettings {
        translate: on,
        ..settings
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_until_turned_on_and_remembered() {
        let first = sign_in_settings_new();
        assert!(!first.translate);
        let on = sign_in_settings_set_translate(first, true);
        let json = sign_in_settings_to_json(on.clone()).unwrap();
        assert_eq!(
            String::from_utf8(json.clone()).unwrap(),
            r#"{"format":"tachiai-sign-in-settings","schema":{"major":1,"minor":0},"translate":true}"#
        );
        assert_eq!(sign_in_settings_from_json(json).unwrap(), on);
    }

    #[test]
    fn a_newer_document_keeps_what_it_does_not_know() {
        let stored =
            br#"{"format":"tachiai-sign-in-settings","schema":{"major":1,"minor":2},"later":[1]}"#;
        let read = sign_in_settings_from_json(stored.to_vec()).unwrap();
        assert!(!read.translate);
        let written = sign_in_settings_to_json(sign_in_settings_set_translate(read, true)).unwrap();
        assert_eq!(
            String::from_utf8(written).unwrap(),
            r#"{"format":"tachiai-sign-in-settings","schema":{"major":1,"minor":2},"translate":true,"later":[1]}"#
        );
    }

    #[test]
    fn a_wrong_value_is_refused() {
        let stored = br#"{"format":"tachiai-sign-in-settings","schema":{"major":1,"minor":0},"translate":"yes"}"#;
        assert!(sign_in_settings_from_json(stored.to_vec()).is_err());
    }
}
