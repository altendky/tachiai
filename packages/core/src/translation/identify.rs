//! Which language a provider text is in, for the Auto Source language
//! (#643, #1751): language identification for hosts whose translator has
//! none of its own, such as the shared Bergamot translator. Android keeps
//! ML Kit's language identification.
//!
//! The text passes through in memory only.

use crate::export;

use super::translation_limits;

/// whatlang's languages (ISO 639-3) as the plain BCP-47 language subtags the
/// translation rules use: the two-letter code where there is one, as Java's
/// `Locale.getLanguage()` and ML Kit name them (Norwegian Bokmål is `no`,
/// Mandarin `zh`).
fn tag(language: whatlang::Lang) -> &'static str {
    use whatlang::Lang as L;
    match language {
        L::Epo => "eo",
        L::Eng => "en",
        L::Rus => "ru",
        L::Cmn => "zh",
        L::Spa => "es",
        L::Por => "pt",
        L::Ita => "it",
        L::Ben => "bn",
        L::Fra => "fr",
        L::Deu => "de",
        L::Ukr => "uk",
        L::Kat => "ka",
        L::Ara => "ar",
        L::Hin => "hi",
        L::Jpn => "ja",
        L::Heb => "he",
        L::Yid => "yi",
        L::Pol => "pl",
        L::Amh => "am",
        L::Jav => "jv",
        L::Kor => "ko",
        L::Nob => "no",
        L::Dan => "da",
        L::Swe => "sv",
        L::Fin => "fi",
        L::Tur => "tr",
        L::Nld => "nl",
        L::Hun => "hu",
        L::Ces => "cs",
        L::Ell => "el",
        L::Bul => "bg",
        L::Bel => "be",
        L::Mar => "mr",
        L::Kan => "kn",
        L::Ron => "ro",
        L::Slv => "sl",
        L::Hrv => "hr",
        L::Srp => "sr",
        L::Mkd => "mk",
        L::Lit => "lt",
        L::Lav => "lv",
        L::Est => "et",
        L::Tam => "ta",
        L::Vie => "vi",
        L::Urd => "ur",
        L::Tha => "th",
        L::Guj => "gu",
        L::Uzb => "uz",
        L::Pan => "pa",
        L::Aze => "az",
        L::Ind => "id",
        L::Tel => "te",
        L::Pes => "fa",
        L::Mal => "ml",
        L::Ori => "or",
        L::Mya => "my",
        L::Nep => "ne",
        L::Sin => "si",
        L::Khm => "km",
        L::Tuk => "tk",
        L::Aka => "ak",
        L::Zul => "zu",
        L::Sna => "sn",
        L::Afr => "af",
        L::Lat => "la",
        L::Slk => "sk",
        L::Cat => "ca",
        L::Tgl => "tl",
        L::Hye => "hy",
        L::Cym => "cy",
    }
}

/// The language a text is in, as a plain BCP-47 language subtag, or None
/// when it is unclear: no letters, or a confidence below the translation
/// limits' `identification_confidence` (the threshold Android gives ML
/// Kit). Kana make a text Japanese; Han characters alone are Chinese, as
/// with ML Kit, which is why a fixed Source language exists.
#[export]
pub fn translation_identify(text: String) -> Option<String> {
    let info = whatlang::detect(&text)?;
    (info.confidence() >= translation_limits().identification_confidence)
        .then(|| tag(info.lang()).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_language_has_a_plain_tag() {
        for language in whatlang::Lang::all() {
            let tag = tag(*language);
            assert!(
                matches!(tag.len(), 2..=3) && tag.bytes().all(|byte| byte.is_ascii_lowercase()),
                "{language:?}"
            );
        }
    }

    #[test]
    fn scripts_decide_where_they_can() {
        assert_eq!(
            translation_identify("大相撲を見る".into()).as_deref(),
            Some("ja")
        );
        assert_eq!(
            translation_identify("한국어 방송".into()).as_deref(),
            Some("ko")
        );
        assert_eq!(translation_identify("1234 !?".into()), None);
    }
}
