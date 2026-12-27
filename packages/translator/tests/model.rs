//! Translates with a real Firefox model (#1751). The models are not in the
//! repository: point `TACHIAI_TRANSLATOR_MODELS` at a directory holding
//! Mozilla's Japanese-to-English files (`model.jaen.intgemm.alphas.bin`,
//! `lex.50.50.jaen.s2t.bin`, `vocab.jaen.spm`) and run
//! `cargo test --release -p tachiai-translator -- --ignored`.

use std::path::PathBuf;

use tachiai_translator::{TextTranslator, TextTranslatorError, TextTranslatorFiles};

fn files() -> TextTranslatorFiles {
    let directory = PathBuf::from(
        std::env::var_os("TACHIAI_TRANSLATOR_MODELS")
            .expect("TACHIAI_TRANSLATOR_MODELS names the model directory"),
    );
    let path = |name: &str| directory.join(name).to_string_lossy().into_owned();
    TextTranslatorFiles {
        model: path("model.jaen.intgemm.alphas.bin"),
        shortlist: path("lex.50.50.jaen.s2t.bin"),
        source_vocabulary: path("vocab.jaen.spm"),
        target_vocabulary: path("vocab.jaen.spm"),
    }
}

#[test]
#[ignore = "needs a downloaded model (TACHIAI_TRANSLATOR_MODELS)"]
fn translates_japanese_to_english() {
    let translator = TextTranslator::new(files()).expect("the model loads");
    let texts = vec![
        "大相撲チャンネル".to_owned(),
        String::new(),
        "ABEMAは好きな時間に好きな場所で話題の動画を無料で楽しめる新しい未来のテレビ。".to_owned(),
        "London".to_owned(),
    ];
    let started = std::time::Instant::now();
    let translated = translator
        .translate(texts.clone())
        .expect("the batch translates");
    eprintln!("{} texts in {:?}", texts.len(), started.elapsed());
    assert_eq!(translated.len(), texts.len());
    assert!(translated[0].contains("Sumo"), "{translated:?}");
    assert!(translated[1].is_empty(), "{translated:?}");
    assert!(translated[2].contains("TV"), "{translated:?}");
    assert_eq!(
        translator.translate(Vec::new()).unwrap(),
        Vec::<String>::new()
    );
    translator.unload();
    assert_eq!(
        translator.translate(texts),
        Err(TextTranslatorError::Unloaded)
    );
}

/// Two models at once in one process, as the desktop's text engine holds
/// when it translates through English (#950): each loads and translates.
#[test]
#[ignore = "needs a downloaded model (TACHIAI_TRANSLATOR_MODELS)"]
fn two_models_load_and_translate_together() {
    let first = TextTranslator::new(files()).expect("the first model loads");
    let second = TextTranslator::new(files()).expect("the second model loads");
    let texts = vec!["大相撲チャンネル".to_owned()];
    assert!(first.translate(texts.clone()).unwrap()[0].contains("Sumo"));
    assert!(second.translate(texts.clone()).unwrap()[0].contains("Sumo"));
    first.unload();
    assert!(second.translate(texts).unwrap()[0].contains("Sumo"));
}
