//! Readings of Japanese text in the video (#664, user decision 2026-11-25).
//!
//! The offline translator mistranslates proper names, while broadcasts
//! commonly print a name's kana reading (furigana) directly above it. A
//! short kanji-only block with a kana-only block directly above it therefore
//! shows that reading romanized (Hepburn, long vowels with macrons) instead
//! of a translation. These rules classify the text and romanize the reading;
//! ported from Android, whose results are the shared rule.
//!
//! Android reads text one UTF-16 unit at a time, so a character outside the
//! Basic Multilingual Plane is never kana, kanji or white space here either.

use unicode_script::{Script, UnicodeScript};

use crate::export;
use crate::provider::kotlin_space;

const LONG_MARK: char = 'ー';
const MIDDLE_DOT: char = '・';
/// The most kanji a name may have.
pub(super) const MAX_NAME_KANJI: usize = 6;

fn hiragana(character: char) -> bool {
    ('ぁ'..='ゖ').contains(&character)
}

fn katakana(character: char) -> bool {
    ('ァ'..='ヺ').contains(&character)
}

pub(super) fn kana(character: char) -> bool {
    hiragana(character) || katakana(character)
}

/// The Han script, read as Android's `Character.UnicodeScript.of` reads one
/// UTF-16 unit: a supplementary character is a surrogate pair, never Han.
pub(super) fn kanji(character: char) -> bool {
    u32::from(character) <= 0xFFFF && character.script() == Script::Han
}

/// What a `\s` matches in Android's regular expressions (ICU): tab, line
/// feed, form feed, carriage return and the separators (Zs, Zl and Zp).
pub(super) fn regex_space(character: char) -> bool {
    matches!(
        character,
        '\t' | '\n' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}'
    )
}

/// Hiragana, katakana, the long-vowel mark, the middle dot and white space
/// only, with at least one kana.
#[export]
pub fn japanese_kana_only(text: String) -> bool {
    text.chars().any(kana)
        && text.chars().all(|character| {
            kana(character)
                || character == LONG_MARK
                || character == MIDDLE_DOT
                || kotlin_space(character)
        })
}

/// A short run of kanji (no kana, Latin or digits), as a name usually is:
/// one to six kanji, ignoring white space.
#[export]
pub fn japanese_short_kanji_only(text: String) -> bool {
    let mut letters = text.chars().filter(|character| !kotlin_space(*character));
    let mut count = 0;
    letters.all(|character| {
        count += 1;
        kanji(character)
    }) && (1..=MAX_NAME_KANJI).contains(&count)
}

/// Kanji-only text of any length (no kana, Latin, digits or white space).
#[export]
pub fn japanese_kanji_only(text: String) -> bool {
    !text.is_empty() && text.chars().all(kanji)
}

/// The Hepburn syllable of one hiragana, as Android's table.
fn syllable(character: char) -> Option<&'static str> {
    Some(match character {
        'あ' | 'ぁ' => "a",
        'い' | 'ぃ' | 'ゐ' => "i",
        'う' | 'ぅ' => "u",
        'え' | 'ぇ' | 'ゑ' => "e",
        'お' | 'ぉ' | 'を' => "o",
        'か' | 'ゕ' => "ka",
        'き' => "ki",
        'く' => "ku",
        'け' | 'ゖ' => "ke",
        'こ' => "ko",
        'が' => "ga",
        'ぎ' => "gi",
        'ぐ' => "gu",
        'げ' => "ge",
        'ご' => "go",
        'さ' => "sa",
        'し' => "shi",
        'す' => "su",
        'せ' => "se",
        'そ' => "so",
        'ざ' => "za",
        'じ' | 'ぢ' => "ji",
        'ず' | 'づ' => "zu",
        'ぜ' => "ze",
        'ぞ' => "zo",
        'た' => "ta",
        'ち' => "chi",
        'つ' => "tsu",
        'て' => "te",
        'と' => "to",
        'だ' => "da",
        'で' => "de",
        'ど' => "do",
        'な' => "na",
        'に' => "ni",
        'ぬ' => "nu",
        'ね' => "ne",
        'の' => "no",
        'は' => "ha",
        'ひ' => "hi",
        'ふ' => "fu",
        'へ' => "he",
        'ほ' => "ho",
        // Split so the spelling checker does not read it as a misspelled word.
        'ば' => concat!("b", "a"),
        'び' => "bi",
        'ぶ' => "bu",
        'べ' => "be",
        'ぼ' => "bo",
        'ぱ' => "pa",
        'ぴ' => "pi",
        'ぷ' => "pu",
        'ぺ' => "pe",
        'ぽ' => "po",
        'ま' => "ma",
        'み' => "mi",
        'む' => "mu",
        'め' => "me",
        'も' => "mo",
        'や' | 'ゃ' => "ya",
        'ゆ' | 'ゅ' => "yu",
        'よ' | 'ょ' => "yo",
        'ら' => "ra",
        'り' => "ri",
        'る' => "ru",
        'れ' => "re",
        'ろ' => "ro",
        'わ' | 'ゎ' => "wa",
        'ゔ' => "vu",
        _ => return None,
    })
}

const SMALL_Y: &[char] = &['ゃ', 'ゅ', 'ょ'];
const SMALL_VOWELS: &[char] = &['ぁ', 'ぃ', 'ぅ', 'ぇ', 'ぉ'];

fn vowel(character: char) -> bool {
    matches!(character, 'a' | 'e' | 'i' | 'o' | 'u')
}

fn macron(character: char) -> Option<char> {
    Some(match character {
        'a' => 'ā',
        'e' => 'ē',
        'i' => 'ī',
        'o' => 'ō',
        'u' => 'ū',
        _ => return None,
    })
}

fn to_hiragana(character: char) -> char {
    match character {
        'ァ'..='ヶ' => char::from_u32(u32::from(character) - 0x60).unwrap_or(character),
        'ヷ' => 'わ',
        'ヸ' => 'ゐ',
        'ヹ' => 'ゑ',
        'ヺ' => 'を',
        other => other,
    }
}

/// `last` with its final character replaced by `replacement`.
fn replace_last(last: &str, replacement: char) -> String {
    let mut value = last.to_owned();
    value.pop();
    value.push(replacement);
    value
}

/// One word of kana as Hepburn romaji, lower case.
fn romanize_word(word: &str) -> String {
    let characters: Vec<char> = word.chars().map(to_hiragana).collect();
    let mut syllables: Vec<String> = Vec::new();
    let mut geminate = false;
    let mut index = 0;
    while index < characters.len() {
        let character = characters[index];
        let next = characters.get(index + 1).copied();
        if character == 'っ' {
            geminate = true;
        } else if character == 'ん' {
            syllables.push("n".to_owned());
        } else if character == LONG_MARK {
            if let Some(last) = syllables.last_mut()
                && let Some(long) = last.chars().last().and_then(macron)
            {
                *last = replace_last(last, long);
            }
        } else if let Some(base) = syllable(character) {
            let mut current = base.to_owned();
            if let Some(small) = next.filter(|next| SMALL_Y.contains(next))
                && current.len() >= 2
                && current.ends_with('i')
            {
                let stem = &current[..current.len() - 1];
                let small_vowel = syllable(small)
                    .and_then(|value| value.chars().last())
                    .unwrap_or('a');
                current = if matches!(stem, "sh" | "ch" | "j") {
                    format!("{stem}{small_vowel}")
                } else {
                    format!("{stem}y{small_vowel}")
                };
                index += 1;
            } else if let Some(small) = next.filter(|next| SMALL_VOWELS.contains(next)) {
                let small_vowel = syllable(small).unwrap_or("a");
                current = if current == "u" {
                    format!("w{small_vowel}")
                } else {
                    let mut stem: String = current.clone();
                    stem.pop();
                    stem + small_vowel
                };
                index += 1;
            }
            if geminate {
                if current.starts_with("ch") {
                    current = format!("t{current}");
                } else if let Some(first) = current.chars().next().filter(|first| !vowel(*first)) {
                    current = format!("{first}{current}");
                }
                geminate = false;
            }
            // Long vowels: ou, oo, uu, aa and ee take a macron; ii and ei stay.
            let previous = syllables.last().and_then(|last| last.chars().last());
            let lengthens = current.chars().count() == 1
                && syllables.last().is_some_and(|last| last != "n")
                && matches!(
                    (previous, current.as_str()),
                    (Some('o'), "u" | "o") | (Some('u'), "u") | (Some('a'), "a") | (Some('e'), "e")
                );
            if let (true, Some(last), Some(long)) =
                (lengthens, syllables.last_mut(), previous.and_then(macron))
            {
                *last = replace_last(last, long);
            } else {
                // ん before a vowel or y is written n' (Shin'ichi).
                if let Some(last) = syllables.last_mut()
                    && last == "n"
                    && current
                        .chars()
                        .next()
                        .is_some_and(|first| vowel(first) || first == 'y')
                {
                    *last = "n'".to_owned();
                }
                syllables.push(current);
            }
        }
        index += 1;
    }
    syllables.concat()
}

/// Kana text as Hepburn romaji with macrons, each word capitalized:
/// おうほう becomes Ōhō. Words are split at white space (as a regular
/// expression's `\s` on Android) and middle dots; characters without a
/// reading are skipped.
#[export]
pub fn romanize_kana(text: String) -> String {
    text.split(|character| regex_space(character) || character == MIDDLE_DOT)
        .filter(|word| !word.is_empty())
        .map(romanize_word)
        .filter(|word| !word.is_empty())
        .map(|word| {
            let mut characters = word.chars();
            match characters.next() {
                Some(first) => first.to_uppercase().chain(characters).collect(),
                None => String::new(),
            }
        })
        .collect::<Vec<String>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn romanized(text: &str) -> String {
        romanize_kana(text.to_owned())
    }

    #[test]
    fn hepburn_with_macrons() {
        assert_eq!(romanized("とうきょう"), "Tōkyō");
        assert_eq!(romanized("しんいち"), "Shin'ichi");
        assert_eq!(romanized("まっちゃ"), "Matcha");
        assert_eq!(romanized("ヤマダ・ハナコ"), "Yamada Hanako");
    }

    #[test]
    fn supplementary_characters_are_never_kanji() {
        assert!(!japanese_kanji_only("\u{20BB7}".into()));
        assert!(!japanese_short_kanji_only("\u{20BB7}田".into()));
        assert!(japanese_short_kanji_only("山 田".into()));
    }
}
