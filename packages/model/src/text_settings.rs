//! Per-instance provider-text settings. Local: never synced, except that
//! sync exports each language as its provider's `sourceLanguage`.
//!
//! Follows Android (`A/presentation/ProviderTextTranslation.kt`,
//! `A/feature/connections/ProviderTextTranslationStore.kt`).

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, RecordError, field, index};
use crate::export;
use crate::id::is_uuid;
use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};
use crate::limits::MAX_TEXT_SETTINGS_ENTRIES;
use crate::resource::Service;

pub const TEXT_SETTINGS: DocumentType = DocumentType {
    format: "tachiai-text-settings",
    major: 1,
    minor: 0,
    max_bytes: MAX_TEXT_SETTINGS_DOCUMENT_BYTES,
};
/// Sized by `tests::largest_documents`.
pub const MAX_TEXT_SETTINGS_DOCUMENT_BYTES: usize = 16 * 1024;
/// The longest kept language tag.
pub const MAX_LANGUAGE_TAG: usize = 35;

/// The languages and the two switch sets, as read from a document body.
pub type TextSettingsBody = (Vec<LanguageChoice>, Vec<String>, Vec<String>);

/// A provider's source language: `auto` detects each string.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceLanguage {
    Auto,
    Ja,
    En,
    Ko,
    Zh,
    Es,
    Pt,
    Fr,
    De,
    It,
    Ru,
    Th,
    Vi,
    Id,
    /// Another well-formed BCP 47 tag, kept but not offered.
    Unsupported {
        tag: String,
    },
}

const LANGUAGES: [(SourceLanguage, &str); 14] = [
    (SourceLanguage::Auto, "auto"),
    (SourceLanguage::Ja, "ja"),
    (SourceLanguage::En, "en"),
    (SourceLanguage::Ko, "ko"),
    (SourceLanguage::Zh, "zh"),
    (SourceLanguage::Es, "es"),
    (SourceLanguage::Pt, "pt"),
    (SourceLanguage::Fr, "fr"),
    (SourceLanguage::De, "de"),
    (SourceLanguage::It, "it"),
    (SourceLanguage::Ru, "ru"),
    (SourceLanguage::Th, "th"),
    (SourceLanguage::Vi, "vi"),
    (SourceLanguage::Id, "id"),
];

/// A BCP 47-like tag, as sync accepts: a 2–8 letter primary subtag, then
/// 1–8 alphanumeric subtags, at most 35 characters in all.
pub fn is_language_tag(value: &str) -> bool {
    if value.len() > MAX_LANGUAGE_TAG {
        return false;
    }
    let mut parts = value.split('-');
    let primary = parts.next().unwrap_or_default();
    (2..=8).contains(&primary.len())
        && primary.bytes().all(|byte| byte.is_ascii_alphabetic())
        && parts.all(|part| {
            (1..=8).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
}

impl SourceLanguage {
    pub fn tag(&self) -> &str {
        match self {
            SourceLanguage::Unsupported { tag } => tag,
            known => LANGUAGES
                .iter()
                .find(|(language, _)| language == known)
                .map(|(_, tag)| *tag)
                .expect("every known language has a tag"),
        }
    }

    /// The known language, an unsupported well-formed tag, or `None`.
    pub fn from_tag(tag: &str) -> Option<Self> {
        if let Some((language, _)) = LANGUAGES.iter().find(|(_, known)| *known == tag) {
            return Some(language.clone());
        }
        is_language_tag(tag).then(|| SourceLanguage::Unsupported {
            tag: tag.to_owned(),
        })
    }

    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        match self {
            SourceLanguage::Unsupported { tag }
                if SourceLanguage::from_tag(tag).as_ref() != Some(self) =>
            {
                Err(ModelError::new(path, Reason::Pattern))
            }
            _ => Ok(()),
        }
    }

    /// The service default: ABEMA `ja` (kanji-only text is otherwise
    /// detected as Chinese), Twitch `auto`.
    pub fn default_for(service: &Service) -> SourceLanguage {
        match service {
            Service::Abema => SourceLanguage::Ja,
            _ => SourceLanguage::Auto,
        }
    }
}

/// One instance's explicit source language.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LanguageChoice {
    pub instance: String,
    pub language: SourceLanguage,
}

/// Explicit per-instance choices; an absent entry uses the service default.
///
/// In canonical JSON `languages` is an object from instance ID to tag. Every
/// list is kept sorted by instance ID.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ProviderTextSettings {
    pub languages: Vec<LanguageChoice>,
    /// Instances whose "Translate text in video" default is on.
    pub frame_text: Vec<String>,
    /// Instances whose "Translate provider text" is on.
    pub provider_text: Vec<String>,
    pub schema_minor: u32,
    pub extra: Vec<ExtraField>,
}

fn check_set(ids: &[String], path: &str) -> Result<(), ModelError> {
    if ids.len() > MAX_TEXT_SETTINGS_ENTRIES as usize {
        return Err(ModelError::new(
            path,
            Reason::TooMany {
                max: MAX_TEXT_SETTINGS_ENTRIES,
            },
        ));
    }
    for (position, id) in ids.iter().enumerate() {
        if !is_uuid(id) {
            return Err(ModelError::new(index(path, position), Reason::Pattern));
        }
        if ids[..position].contains(id) {
            return Err(ModelError::new(index(path, position), Reason::Duplicate));
        }
    }
    Ok(())
}

impl ProviderTextSettings {
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        let languages = field(path, "languages");
        if self.languages.len() > MAX_TEXT_SETTINGS_ENTRIES as usize {
            return Err(ModelError::new(
                languages,
                Reason::TooMany {
                    max: MAX_TEXT_SETTINGS_ENTRIES,
                },
            ));
        }
        for (position, choice) in self.languages.iter().enumerate() {
            let at = index(&languages, position);
            if !is_uuid(&choice.instance) {
                return Err(ModelError::new(field(&at, "instance"), Reason::Pattern));
            }
            if self.languages[..position]
                .iter()
                .any(|other| other.instance == choice.instance)
            {
                return Err(ModelError::new(field(&at, "instance"), Reason::Duplicate));
            }
            choice.language.check(&field(&at, "language"))?;
        }
        check_set(&self.frame_text, &field(path, "frameText"))?;
        check_set(&self.provider_text, &field(path, "providerText"))?;
        json::check_extra_paths(&self.extra, &[""], path)
    }

    /// Sorts every list by instance ID, the canonical order.
    pub fn normalized(mut self) -> Self {
        self.languages.sort_by(|a, b| a.instance.cmp(&b.instance));
        self.frame_text.sort();
        self.provider_text.sort();
        self
    }

    /// The instance's effective language.
    pub fn language(&self, instance: &str, service: &Service) -> SourceLanguage {
        self.languages
            .iter()
            .find(|choice| choice.instance == instance)
            .map(|choice| choice.language.clone())
            .unwrap_or_else(|| SourceLanguage::default_for(service))
    }

    /// Sets an instance's language, pruning entries for instances not in
    /// `existing`; choosing the service default removes the entry.
    pub fn with_language(
        &self,
        instance: &str,
        service: &Service,
        language: SourceLanguage,
        existing: &[String],
    ) -> Result<Self, ModelError> {
        let mut next = self.clone();
        next.languages
            .retain(|choice| existing.contains(&choice.instance) && choice.instance != instance);
        if language != SourceLanguage::default_for(service) {
            next.languages.push(LanguageChoice {
                instance: instance.to_owned(),
                language,
            });
        }
        let next = next.normalized();
        next.check("")?;
        Ok(next)
    }

    fn with_switch(set: &[String], instance: &str, on: bool, existing: &[String]) -> Vec<String> {
        let mut next: Vec<String> = set
            .iter()
            .filter(|id| existing.contains(id) && id.as_str() != instance)
            .cloned()
            .collect();
        if on {
            next.push(instance.to_owned());
        }
        next
    }

    pub fn with_frame_text(
        &self,
        instance: &str,
        on: bool,
        existing: &[String],
    ) -> Result<Self, ModelError> {
        let next = Self {
            frame_text: Self::with_switch(&self.frame_text, instance, on, existing),
            ..self.clone()
        }
        .normalized();
        next.check("")?;
        Ok(next)
    }

    pub fn with_provider_text(
        &self,
        instance: &str,
        on: bool,
        existing: &[String],
    ) -> Result<Self, ModelError> {
        let next = Self {
            provider_text: Self::with_switch(&self.provider_text, instance, on, existing),
            ..self.clone()
        }
        .normalized();
        next.check("")?;
        Ok(next)
    }

    /// Settings without any choice for a removed instance.
    pub fn without_instance(&self, instance: &str) -> Self {
        let mut next = self.clone();
        next.languages.retain(|choice| choice.instance != instance);
        next.frame_text.retain(|id| id != instance);
        next.provider_text.retain(|id| id != instance);
        next
    }

    pub fn body(&self, writer: ObjectWriter) -> ObjectWriter {
        let sorted = self.clone().normalized();
        let languages = sorted
            .languages
            .iter()
            .map(|choice| {
                (
                    choice.instance.clone(),
                    Json::String(choice.language.tag().to_owned()),
                )
            })
            .collect();
        let set =
            |ids: &[String]| Json::Array(ids.iter().map(|id| Json::String(id.clone())).collect());
        writer
            .field("languages", Json::Object(languages))
            .field("frameText", set(&sorted.frame_text))
            .field("providerText", set(&sorted.provider_text))
    }

    pub fn read_body(reader: &mut ObjectReader) -> Result<TextSettingsBody, ModelError> {
        let path = reader.at("languages");
        let languages = match reader.optional("languages") {
            None => Vec::new(),
            Some(Json::Object(fields)) => {
                if fields.len() > MAX_TEXT_SETTINGS_ENTRIES as usize {
                    return Err(ModelError::new(
                        path,
                        Reason::TooMany {
                            max: MAX_TEXT_SETTINGS_ENTRIES,
                        },
                    ));
                }
                let mut languages = Vec::with_capacity(fields.len());
                for (position, (instance, value)) in fields.into_iter().enumerate() {
                    // Instance IDs are not secret, but errors name entries by position.
                    let at = index(&path, position);
                    let tag = json::as_string(value, &at)?;
                    let language = SourceLanguage::from_tag(&tag)
                        .ok_or_else(|| ModelError::new(at.clone(), Reason::Pattern))?;
                    languages.push(LanguageChoice { instance, language });
                }
                languages
            }
            Some(_) => return Err(ModelError::new(path, Reason::WrongType)),
        };
        let mut set = |name: &str| -> Result<Vec<String>, ModelError> {
            let path = reader.at(name);
            match reader.optional(name) {
                None => Ok(Vec::new()),
                Some(value) => json::as_array(value, &path)?
                    .into_iter()
                    .enumerate()
                    .map(|(position, item)| json::as_string(item, &index(&path, position)))
                    .collect(),
            }
        };
        let frame_text = set("frameText")?;
        let provider_text = set("providerText")?;
        Ok((languages, frame_text, provider_text))
    }

    pub fn from_json(bytes: &[u8]) -> Result<Self, DocumentError> {
        let envelope = TEXT_SETTINGS.read(bytes)?;
        let mut reader = envelope.reader;
        let (languages, frame_text, provider_text) = Self::read_body(&mut reader)?;
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let settings = Self {
            languages,
            frame_text,
            provider_text,
            schema_minor: envelope.stored_minor,
            extra,
        };
        settings.check("")?;
        Ok(settings.normalized())
    }

    pub fn to_json(&self) -> Result<Vec<u8>, DocumentError> {
        self.check("")?;
        let writer = self.body(TEXT_SETTINGS.writer(self.schema_minor));
        TEXT_SETTINGS.finish(writer, &self.extra)
    }
}

#[export]
pub fn text_settings_from_json(json: Vec<u8>) -> Result<ProviderTextSettings, DocumentError> {
    ProviderTextSettings::from_json(&json)
}

#[export]
pub fn text_settings_to_json(settings: ProviderTextSettings) -> Result<Vec<u8>, DocumentError> {
    settings.to_json()
}

#[export]
pub fn text_settings_problem(settings: ProviderTextSettings) -> Option<ModelError> {
    settings.check("").err()
}

/// The instance's effective source language (its choice or the service default).
#[export]
pub fn text_settings_language(
    settings: ProviderTextSettings,
    instance: String,
    service: Service,
) -> SourceLanguage {
    settings.language(&instance, &service)
}

/// Sets an instance's source language; entries for instances not in
/// `existing` are pruned and the service default removes the entry.
#[export]
pub fn text_settings_set_language(
    settings: ProviderTextSettings,
    instance: String,
    service: Service,
    language: SourceLanguage,
    existing: Vec<String>,
) -> Result<ProviderTextSettings, RecordError> {
    Ok(settings.with_language(&instance, &service, language, &existing)?)
}

/// Turns an instance's "Translate text in video" default on or off.
#[export]
pub fn text_settings_set_frame_text(
    settings: ProviderTextSettings,
    instance: String,
    on: bool,
    existing: Vec<String>,
) -> Result<ProviderTextSettings, RecordError> {
    Ok(settings.with_frame_text(&instance, on, &existing)?)
}

/// Turns an instance's "Translate provider text" on or off.
#[export]
pub fn text_settings_set_provider_text(
    settings: ProviderTextSettings,
    instance: String,
    on: bool,
    existing: Vec<String>,
) -> Result<ProviderTextSettings, RecordError> {
    Ok(settings.with_provider_text(&instance, on, &existing)?)
}

/// The settings without any choice for a removed instance.
#[export]
pub fn text_settings_without_instance(
    settings: ProviderTextSettings,
    instance: String,
) -> ProviderTextSettings {
    settings.without_instance(&instance)
}

/// Parses a language tag: known, unsupported but well formed, or `None`.
#[export]
pub fn source_language_from_tag(tag: String) -> Option<SourceLanguage> {
    SourceLanguage::from_tag(&tag)
}

/// A language's tag (`auto` to detect each string).
#[export]
pub fn source_language_tag(language: SourceLanguage) -> String {
    language.tag().to_owned()
}

/// The service's default language, for an instance without a choice:
/// ABEMA `ja`, Twitch `auto`.
#[export]
pub fn source_language_default(service: Service) -> SourceLanguage {
    SourceLanguage::default_for(&service)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shared core keeps its own Source language list for the
    /// translator's rules (#1383), because it cannot depend on the model.
    /// Both must offer the same choices in the same order.
    #[test]
    fn source_languages_match_the_cores() {
        let model: Vec<&str> = LANGUAGES.iter().map(|(_, tag)| *tag).collect();
        let core: Vec<String> = std::iter::once("auto".to_owned())
            .chain(
                tachiai_core::translation_source_languages()
                    .into_iter()
                    .map(|language| language.tag),
            )
            .collect();
        assert_eq!(model, core);
        for tag in &model {
            assert!(
                tachiai_core::translation_source_language_valid((*tag).to_owned()),
                "{tag}"
            );
        }
    }
}
