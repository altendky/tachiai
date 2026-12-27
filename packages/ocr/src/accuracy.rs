//! Character accuracy of recognized text against known text, for checks on
//! synthetic pictures (#1751): 1 − character error rate, after folding
//! full-width ASCII forms and the ideographic space to their plain forms and
//! dropping white space, as the spike scored it.

/// A text's characters as compared.
fn folded(text: &str) -> Vec<char> {
    text.chars()
        .map(|character| match character {
            '\u{FF01}'..='\u{FF5E}' => {
                char::from_u32(character as u32 - 0xFF01 + 0x21).unwrap_or(character)
            }
            '\u{3000}' => ' ',
            other => other,
        })
        .filter(|character| !character.is_whitespace())
        .collect()
}

/// The edit distance between two character sequences.
fn edits(a: &[char], b: &[char]) -> usize {
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    let mut current = vec![0; b.len() + 1];
    for (i, left) in a.iter().enumerate() {
        current[0] = i + 1;
        for (j, right) in b.iter().enumerate() {
            let substitution = previous[j] + usize::from(left != right);
            current[j + 1] = substitution.min(previous[j + 1] + 1).min(current[j] + 1);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[b.len()]
}

/// 1 − (edits from the expected to the recognized text ÷ the expected
/// length), at least 0; 1 when both are empty.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn text_character_accuracy(expected: String, recognized: String) -> f64 {
    let (expected, recognized) = (folded(&expected), folded(&recognized));
    if expected.is_empty() {
        return if recognized.is_empty() { 1.0 } else { 0.0 };
    }
    (1.0 - edits(&expected, &recognized) as f64 / expected.len() as f64).max(0.0)
}

/// How well a frame's known lines were read.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TextLinesAccuracy {
    /// The mean character accuracy over the known lines.
    pub accuracy: f64,
    /// Known lines read exactly.
    pub exact: u32,
    pub expected: u32,
}

/// Scores each known line against its best match among the lines read, or
/// two neighbouring lines joined (a line the detector split), as the #1751
/// spike scored frames.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn text_lines_accuracy(expected: Vec<String>, recognized: Vec<String>) -> TextLinesAccuracy {
    let mut candidates = recognized.clone();
    candidates.extend(
        recognized
            .windows(2)
            .map(|pair| format!("{}{}", pair[0], pair[1])),
    );
    let mut total = 0.0;
    let mut exact = 0;
    for line in &expected {
        let best = candidates
            .iter()
            .map(|candidate| text_character_accuracy(line.clone(), candidate.clone()))
            .fold(0.0, f64::max);
        total += best;
        exact += u32::from(best == 1.0);
    }
    TextLinesAccuracy {
        accuracy: if expected.is_empty() {
            1.0
        } else {
            total / expected.len() as f64
        },
        exact,
        expected: expected.len() as u32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines() {
        let strings = |items: &[&str]| items.iter().map(|item| item.to_string()).collect();
        let score = text_lines_accuracy(
            strings(&["横綱", "大の里", "前頭七枚目"]),
            strings(&["前頭七枚日", "横綱", "大の", "里"]),
        );
        assert_eq!(score.exact, 2);
        assert_eq!(score.expected, 3);
        assert!((score.accuracy - (1.0 + 1.0 + 0.8) / 3.0).abs() < 1e-9);
    }

    #[test]
    fn scores() {
        let score = |a: &str, b: &str| text_character_accuracy(a.into(), b.into());
        assert_eq!(score("大の里", "大の里"), 1.0);
        assert_eq!(score("横綱 大の里", "横綱大の里"), 1.0);
        assert_eq!(score("ＶＳ１５", "VS15"), 1.0);
        assert_eq!(score("力士", "カ士"), 0.5);
        assert_eq!(score("大の里", ""), 0.0);
        assert_eq!(score("大の里", "大の里大の里大の里"), 0.0);
        assert_eq!(score("", ""), 1.0);
        assert!((score("豊昇龍", "豊昇竜") - 2.0 / 3.0).abs() < 1e-9);
    }
}
