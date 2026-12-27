//! On-device text translation with Mozilla's Bergamot translator (#1751),
//! the engine of Firefox's translations, built from source by `build.rs`.
//!
//! One [`TextTranslator`] holds one direction's model (for example Japanese
//! to English) and translates batches of strings on the calling thread.
//! Which model files to fetch, how to check them and where they are kept are
//! the core's rules (`tachiai_core::translation_model_*`); the host downloads
//! and stores them and names the files here.
//!
//! Text passes through in memory only. Nothing here logs, keeps or writes
//! it: Bergamot's own cache and logger are off, and errors carry no text.

use std::ffi::{CString, c_char, c_int};
use std::fmt;
use std::path::Path;
use std::ptr::{self, NonNull};
use std::sync::{Arc, Mutex};

#[cfg(feature = "uniffi")]
uniffi::setup_scaffolding!();

/// The decoder options Firefox uses for these models, without file paths.
/// The vocabularies load from memory, but Marian's embedding layer still
/// reads a name per vocabulary (to recognize factored ones by suffix), and
/// indexing the missing list crashes natively; these names stand in.
const DECODER_OPTIONS: &str = "vocabs: [source.spm, target.spm]\n\
    beam-size: 1\n\
    normalize: 1.0\n\
    word-penalty: 0\n\
    max-length-break: 128\n\
    mini-batch-words: 1024\n\
    workspace: 128\n\
    max-length-factor: 2.0\n\
    skip-cost: true\n\
    cpu-threads: 0\n\
    quiet: true\n\
    quiet-translation: true\n";

/// The files of one direction's model, as paths on this device.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextTranslatorFiles {
    /// The model (`model.<pair>.intgemm.alphas.bin`).
    pub model: String,
    /// The lexical shortlist (`lex.50.50.<pair>.s2t.bin`).
    pub shortlist: String,
    /// The source vocabulary: the shared vocabulary (`vocab.<pair>.spm`) or
    /// `srcvocab.<pair>.spm`.
    pub source_vocabulary: String,
    /// The target vocabulary: the shared one again, or `trgvocab.<pair>.spm`.
    pub target_vocabulary: String,
}

/// Why the translator failed. It never carries text or paths.
#[cfg_attr(feature = "uniffi", derive(uniffi::Error))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextTranslatorError {
    /// The model could not be loaded from its files.
    ModelLoad,
    /// A batch could not be translated.
    Translate,
    /// The translator was unloaded.
    Unloaded,
}

impl fmt::Display for TextTranslatorError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::ModelLoad => "TextTranslatorError.modelLoad",
            Self::Translate => "TextTranslatorError.translate",
            Self::Unloaded => "TextTranslatorError.unloaded",
        })
    }
}

impl std::error::Error for TextTranslatorError {}

/// A loaded model. Calls are serialized; each blocks while it translates.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct TextTranslator {
    engine: Mutex<Option<ffi::Engine>>,
}

impl fmt::Debug for TextTranslator {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("TextTranslator")
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl TextTranslator {
    /// Loads a model from its files (about 100 ms and 80–100 MB for a
    /// Firefox model).
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(files: TextTranslatorFiles) -> Result<Arc<Self>, TextTranslatorError> {
        let options = format!(
            "{DECODER_OPTIONS}gemm-precision: {}\n",
            gemm_precision(&files.model)
        );
        let engine = ffi::Engine::load(&options, &files)?;
        Ok(Arc::new(Self {
            engine: Mutex::new(Some(engine)),
        }))
    }

    /// Translates each text on its own, in order. Bergamot splits a text into
    /// sentences and joins their translations.
    pub fn translate(&self, texts: Vec<String>) -> Result<Vec<String>, TextTranslatorError> {
        let guard = self
            .engine
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let engine = guard.as_ref().ok_or(TextTranslatorError::Unloaded)?;
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        engine.translate(&texts)
    }

    /// Frees the model now rather than when the last reference goes; later
    /// calls fail with `Unloaded`.
    pub fn unload(&self) {
        let mut guard = self
            .engine
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.take();
    }
}

/// The integer precision a model file was prepared for, from its name, as
/// Firefox chooses it: `…intgemm8.bin` is plain 8-bit, other models carry
/// their quantization factors (`…intgemm.alphas.bin`).
fn gemm_precision(model: &str) -> &'static str {
    let name = Path::new(model)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(model);
    if name.ends_with("intgemm8.bin") {
        "int8shiftAll"
    } else {
        "int8shiftAlphaAll"
    }
}

#[allow(unsafe_code)]
mod ffi {
    use super::*;

    #[repr(C)]
    struct Raw {
        _private: [u8; 0],
    }

    unsafe extern "C" {
        fn tachiai_translator_new(
            config: *const c_char,
            model: *const c_char,
            shortlist: *const c_char,
            source_vocabulary: *const c_char,
            target_vocabulary: *const c_char,
            status: *mut c_int,
        ) -> *mut Raw;
        fn tachiai_translator_translate(
            translator: *mut Raw,
            inputs: *const *const c_char,
            lengths: *const usize,
            count: usize,
            outputs: *mut *mut c_char,
            output_lengths: *mut usize,
        ) -> c_int;
        fn tachiai_translator_free_text(text: *mut c_char);
        fn tachiai_translator_free(translator: *mut Raw);
    }

    /// The shim's translator, owned.
    pub(super) struct Engine(NonNull<Raw>);

    // SAFETY: the shim's translator has no thread affinity; `TextTranslator`
    // keeps it behind a mutex, so one thread uses it at a time.
    unsafe impl Send for Engine {}

    fn c_string(text: &str) -> Result<CString, TextTranslatorError> {
        CString::new(text).map_err(|_| TextTranslatorError::ModelLoad)
    }

    impl Engine {
        pub(super) fn load(
            options: &str,
            files: &TextTranslatorFiles,
        ) -> Result<Self, TextTranslatorError> {
            let options = c_string(options)?;
            let model = c_string(&files.model)?;
            let shortlist = c_string(&files.shortlist)?;
            let source = c_string(&files.source_vocabulary)?;
            let target = c_string(&files.target_vocabulary)?;
            let mut status: c_int = 0;
            // SAFETY: every argument is a NUL-terminated string that outlives
            // the call, and `status` is a valid out pointer.
            let raw = unsafe {
                tachiai_translator_new(
                    options.as_ptr(),
                    model.as_ptr(),
                    shortlist.as_ptr(),
                    source.as_ptr(),
                    target.as_ptr(),
                    &mut status,
                )
            };
            NonNull::new(raw)
                .map(Self)
                .ok_or(TextTranslatorError::ModelLoad)
        }

        pub(super) fn translate(
            &self,
            texts: &[String],
        ) -> Result<Vec<String>, TextTranslatorError> {
            let inputs: Vec<*const c_char> =
                texts.iter().map(|text| text.as_ptr().cast()).collect();
            let lengths: Vec<usize> = texts.iter().map(String::len).collect();
            let mut outputs: Vec<*mut c_char> = vec![ptr::null_mut(); texts.len()];
            let mut output_lengths = vec![0usize; texts.len()];
            // SAFETY: the engine is live; each input points at `lengths[i]`
            // bytes that outlive the call, and the output arrays hold
            // `texts.len()` elements.
            let status = unsafe {
                tachiai_translator_translate(
                    self.0.as_ptr(),
                    inputs.as_ptr(),
                    lengths.as_ptr(),
                    texts.len(),
                    outputs.as_mut_ptr(),
                    output_lengths.as_mut_ptr(),
                )
            };
            if status != 0 {
                return Err(TextTranslatorError::Translate);
            }
            Ok(outputs
                .into_iter()
                .zip(output_lengths)
                .map(|(text, length)| {
                    // SAFETY: on success each output is a buffer from the
                    // shim's malloc holding `length` bytes, freed once here.
                    unsafe {
                        let bytes = std::slice::from_raw_parts(text.cast::<u8>(), length);
                        let owned = String::from_utf8_lossy(bytes).into_owned();
                        tachiai_translator_free_text(text);
                        owned
                    }
                })
                .collect())
        }
    }

    impl Drop for Engine {
        fn drop(&mut self) {
            // SAFETY: the pointer came from `tachiai_translator_new` and is
            // freed once.
            unsafe { tachiai_translator_free(self.0.as_ptr()) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn precision_follows_the_model_name() {
        assert_eq!(
            gemm_precision("/m/model.jaen.intgemm.alphas.bin"),
            "int8shiftAlphaAll"
        );
        assert_eq!(gemm_precision("model.enja.intgemm8.bin"), "int8shiftAll");
    }

    #[test]
    fn missing_files_fail_to_load() {
        let missing = TextTranslatorFiles {
            model: "/nonexistent/model.jaen.intgemm.alphas.bin".into(),
            shortlist: "/nonexistent/lex.50.50.jaen.s2t.bin".into(),
            source_vocabulary: "/nonexistent/vocab.jaen.spm".into(),
            target_vocabulary: "/nonexistent/vocab.jaen.spm".into(),
        };
        assert_eq!(
            TextTranslator::new(missing).unwrap_err(),
            TextTranslatorError::ModelLoad
        );
    }

    #[test]
    fn errors_name_only_their_kind() {
        assert_eq!(
            TextTranslatorError::Translate.to_string(),
            "TextTranslatorError.translate"
        );
    }
}
