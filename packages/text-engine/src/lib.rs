//! The desktop app's text engine process (#950): the shared Bergamot
//! translator (`tachiai-translator`) and text recognizer (`tachiai-ocr`,
//! PaddleOCR through ONNX Runtime) behind framed messages on its standard
//! input and output, so that the engines' memory is freed when the process
//! ends and a native crash ends only this process.
//!
//! The Electron main process starts it, names the model files to load
//! (which it downloaded and checked through the core's rules), asks it to
//! translate or to recognize a picture's text and to unload, and ends it.
//! This process has no network code, writes no files and logs nothing: text,
//! pictures, recognized text and translations pass through in memory only,
//! and failures are kinds without text or paths.
//!
//! # Messages
//!
//! Every message is a frame: its body's length as a little-endian `u32`,
//! then the body. Within a body, integers are little-endian `u32` and a
//! string is its UTF-8 length then its bytes. A request's body is its `id`,
//! one operation byte and the operation's fields:
//!
//! - `1` load: the model's key, then the model, shortlist, source vocabulary
//!   and target vocabulary paths;
//! - `2` translate: the model's key, a count, then that many texts;
//! - `3` unload: the model's key;
//! - `4` load the recognizer: the detection and recognition model paths,
//!   the threads, and a byte, 1 to read only Japanese characters;
//! - `5` recognize: the picture's width, height and row length in bytes, a
//!   byte for its pixels' order (`0` BGRA, `1` RGBA), then its pixels as a
//!   length and bytes;
//! - `6` unload the recognizer.
//!
//! Each request gets one answer, in order: the request's `id`, a status
//! byte ([`Status`]) and, for a translation that succeeded, a count and the
//! translations in the texts' order. A recognition that succeeded is
//! followed by a count and its lines in reading order, each its text, its
//! box's left, top, width and height (`i32`), a byte, 1 when it reads top to
//! bottom, then a count and its characters, each its text and box.

use std::collections::HashMap;
use std::io::{self, Read, Write};

pub use tachiai_ocr::{
    TextRecognizerCharacter, TextRecognizerFrame, TextRecognizerLine, TextRecognizerModels,
    TextRecognizerOptions, TextRecognizerPixelFormat,
};
pub use tachiai_translator::TextTranslatorFiles;

/// The largest frame either side sends: a batch of provider texts is far
/// smaller, and a picture of at most 1920 by 1920 pixels is about 15 MB. A
/// larger length cannot be a frame of this protocol.
pub const FRAME_MAX_BYTES: usize = 64 * 1024 * 1024;

const OP_LOAD: u8 = 1;
const OP_TRANSLATE: u8 = 2;
const OP_UNLOAD: u8 = 3;
const OP_RECOGNIZER_LOAD: u8 = 4;
const OP_RECOGNIZE: u8 = 5;
const OP_RECOGNIZER_UNLOAD: u8 = 6;

/// An answer's status byte.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Status {
    Ok = 0,
    /// The model could not be loaded from its files.
    ModelLoad = 1,
    /// The batch could not be translated.
    Translate = 2,
    /// No model is loaded under the key.
    NotLoaded = 3,
    /// The request could not be read.
    Malformed = 4,
    /// The picture's text could not be recognized.
    Recognize = 5,
    /// This build cannot recognize text: ONNX Runtime could not be loaded.
    Unsupported = 6,
}

/// One request, as read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Request {
    Load {
        key: String,
        files: TextTranslatorFiles,
    },
    Translate {
        key: String,
        texts: Vec<String>,
    },
    Unload {
        key: String,
    },
    RecognizerLoad {
        models: TextRecognizerModels,
        options: TextRecognizerOptions,
    },
    Recognize {
        frame: TextRecognizerFrame,
    },
    RecognizerUnload,
}

/// A request's answer after its status.
#[derive(Debug, Clone, PartialEq)]
pub enum Answer {
    None,
    Translations(Vec<String>),
    Lines(Vec<TextRecognizerLine>),
}

/// A loaded model.
pub trait Model {
    /// Translates each text in order; the error is a kind only.
    fn translate(&self, texts: Vec<String>) -> Result<Vec<String>, Status>;
}

/// A loaded text recognizer.
pub trait Recognizer {
    /// The lines of text in `frame`; the error is a kind only.
    fn recognize(&self, frame: TextRecognizerFrame) -> Result<Vec<TextRecognizerLine>, Status>;
}

/// Loads models: Bergamot and the text recognizer in the process, fakes in
/// tests.
pub trait Loader {
    fn load(&mut self, files: &TextTranslatorFiles) -> Result<Box<dyn Model>, Status>;
    fn load_recognizer(
        &mut self,
        models: &TextRecognizerModels,
        options: TextRecognizerOptions,
    ) -> Result<Box<dyn Recognizer>, Status>;
}

/// The shared Bergamot translator and text recognizer.
#[derive(Debug, Default)]
pub struct Native;

struct BergamotModel(std::sync::Arc<tachiai_translator::TextTranslator>);

impl Model for BergamotModel {
    fn translate(&self, texts: Vec<String>) -> Result<Vec<String>, Status> {
        self.0.translate(texts).map_err(|_| Status::Translate)
    }
}

impl Drop for BergamotModel {
    fn drop(&mut self) {
        self.0.unload();
    }
}

struct OcrRecognizer(std::sync::Arc<tachiai_ocr::TextRecognizer>);

impl Recognizer for OcrRecognizer {
    fn recognize(&self, frame: TextRecognizerFrame) -> Result<Vec<TextRecognizerLine>, Status> {
        self.0
            .recognize(frame)
            .map(|result| result.lines)
            .map_err(|error| match error {
                tachiai_ocr::TextRecognizerError::Frame => Status::Malformed,
                _ => Status::Recognize,
            })
    }
}

impl Drop for OcrRecognizer {
    fn drop(&mut self) {
        self.0.unload();
    }
}

impl Loader for Native {
    fn load(&mut self, files: &TextTranslatorFiles) -> Result<Box<dyn Model>, Status> {
        tachiai_translator::TextTranslator::new(files.clone())
            .map(|translator| Box::new(BergamotModel(translator)) as Box<dyn Model>)
            .map_err(|_| Status::ModelLoad)
    }

    fn load_recognizer(
        &mut self,
        models: &TextRecognizerModels,
        options: TextRecognizerOptions,
    ) -> Result<Box<dyn Recognizer>, Status> {
        tachiai_ocr::TextRecognizer::new(models.clone(), options)
            .map(|recognizer| Box::new(OcrRecognizer(recognizer)) as Box<dyn Recognizer>)
            .map_err(|error| match error {
                tachiai_ocr::TextRecognizerError::Unsupported => Status::Unsupported,
                _ => Status::ModelLoad,
            })
    }
}

/// The loaded models by key, and how requests change them.
pub struct Engine<L: Loader> {
    loader: L,
    models: HashMap<String, Box<dyn Model>>,
    recognizer: Option<Box<dyn Recognizer>>,
}

impl<L: Loader> Engine<L> {
    pub fn new(loader: L) -> Self {
        Self {
            loader,
            models: HashMap::new(),
            recognizer: None,
        }
    }

    /// The keys of the loaded models, in no order.
    pub fn loaded(&self) -> Vec<&str> {
        self.models.keys().map(String::as_str).collect()
    }

    /// Whether the text recognizer is loaded.
    pub fn recognizer_loaded(&self) -> bool {
        self.recognizer.is_some()
    }

    /// Answers one request: the status, and the translations or lines of a
    /// translation or recognition that succeeded.
    pub fn handle(&mut self, request: Request) -> (Status, Answer) {
        match request {
            Request::Load { key, files } => {
                // A reload replaces the model only once the new one loaded.
                match self.loader.load(&files) {
                    Ok(model) => {
                        self.models.insert(key, model);
                        (Status::Ok, Answer::None)
                    }
                    Err(status) => (status, Answer::None),
                }
            }
            Request::Translate { key, texts } => match self.models.get(&key) {
                None => (Status::NotLoaded, Answer::None),
                Some(model) => match model.translate(texts) {
                    Ok(translations) => (Status::Ok, Answer::Translations(translations)),
                    Err(status) => (status, Answer::None),
                },
            },
            Request::Unload { key } => {
                self.models.remove(&key);
                (Status::Ok, Answer::None)
            }
            Request::RecognizerLoad { models, options } => {
                // As a model's reload, the loaded one stays until the new one loaded.
                match self.loader.load_recognizer(&models, options) {
                    Ok(recognizer) => {
                        self.recognizer = Some(recognizer);
                        (Status::Ok, Answer::None)
                    }
                    Err(status) => (status, Answer::None),
                }
            }
            Request::Recognize { frame } => match &self.recognizer {
                None => (Status::NotLoaded, Answer::None),
                Some(recognizer) => match recognizer.recognize(frame) {
                    Ok(lines) => (Status::Ok, Answer::Lines(lines)),
                    Err(status) => (status, Answer::None),
                },
            },
            Request::RecognizerUnload => {
                self.recognizer = None;
                (Status::Ok, Answer::None)
            }
        }
    }

    /// Answers each request from `input` on `output` until `input` ends,
    /// which ends the process's work. A frame too large to be one ends it
    /// with an error, as the stream cannot be followed after it.
    pub fn serve(&mut self, input: &mut impl Read, output: &mut impl Write) -> io::Result<()> {
        while let Some(body) = read_frame(input)? {
            let (id, answer) = match parse_request(&body) {
                Ok((id, request)) => (id, self.handle(request)),
                Err(id) => (id.unwrap_or(0), (Status::Malformed, Answer::None)),
            };
            write_frame(output, &answer_body(id, answer.0, &answer.1))?;
            output.flush()?;
        }
        Ok(())
    }
}

/// The next frame's body, or None when the input ended between frames.
pub fn read_frame(input: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut length = [0u8; 4];
    let mut read = 0;
    while read < length.len() {
        match input.read(&mut length[read..]) {
            Ok(0) if read == 0 => return Ok(None),
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(count) => read += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    let length = u32::from_le_bytes(length) as usize;
    if length > FRAME_MAX_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut body = vec![0u8; length];
    input.read_exact(&mut body)?;
    Ok(Some(body))
}

/// Writes one frame.
pub fn write_frame(output: &mut impl Write, body: &[u8]) -> io::Result<()> {
    let length = u32::try_from(body.len())
        .ok()
        .filter(|length| *length as usize <= FRAME_MAX_BYTES)
        .ok_or(io::ErrorKind::InvalidData)?;
    output.write_all(&length.to_le_bytes())?;
    output.write_all(body)
}

/// Reads a request's body: its id and request, or the id (when it was read)
/// of one that cannot be read.
pub fn parse_request(body: &[u8]) -> Result<(u32, Request), Option<u32>> {
    let mut reader = Reader(body);
    let id = reader.u32().ok_or(None)?;
    let request = (|| {
        let request = match reader.u8()? {
            OP_LOAD => Request::Load {
                key: reader.string()?,
                files: TextTranslatorFiles {
                    model: reader.string()?,
                    shortlist: reader.string()?,
                    source_vocabulary: reader.string()?,
                    target_vocabulary: reader.string()?,
                },
            },
            OP_TRANSLATE => {
                let key = reader.string()?;
                let count = reader.u32()? as usize;
                // Each text takes at least its length's four bytes.
                if count > reader.0.len() / 4 {
                    return None;
                }
                let mut texts = Vec::with_capacity(count);
                for _ in 0..count {
                    texts.push(reader.string()?);
                }
                Request::Translate { key, texts }
            }
            OP_UNLOAD => Request::Unload {
                key: reader.string()?,
            },
            OP_RECOGNIZER_LOAD => Request::RecognizerLoad {
                models: TextRecognizerModels {
                    detection: reader.string()?,
                    recognition: reader.string()?,
                },
                options: TextRecognizerOptions {
                    threads: reader.u32()?,
                    japanese_only: match reader.u8()? {
                        0 => false,
                        1 => true,
                        _ => return None,
                    },
                },
            },
            OP_RECOGNIZE => Request::Recognize {
                frame: TextRecognizerFrame {
                    width: reader.u32()?,
                    height: reader.u32()?,
                    bytes_per_row: reader.u32()?,
                    format: match reader.u8()? {
                        0 => TextRecognizerPixelFormat::Bgra,
                        1 => TextRecognizerPixelFormat::Rgba,
                        _ => return None,
                    },
                    pixels: reader.bytes()?.to_vec(),
                },
            },
            OP_RECOGNIZER_UNLOAD => Request::RecognizerUnload,
            _ => return None,
        };
        reader.0.is_empty().then_some(request)
    })();
    request.map(|request| (id, request)).ok_or(Some(id))
}

/// A request's body, as the main process writes it.
pub fn request_body(id: u32, request: &Request) -> Vec<u8> {
    let mut body = id.to_le_bytes().to_vec();
    match request {
        Request::Load { key, files } => {
            body.push(OP_LOAD);
            for text in [
                key,
                &files.model,
                &files.shortlist,
                &files.source_vocabulary,
                &files.target_vocabulary,
            ] {
                put_string(&mut body, text);
            }
        }
        Request::Translate { key, texts } => {
            body.push(OP_TRANSLATE);
            put_string(&mut body, key);
            put_count(&mut body, texts.len());
            for text in texts {
                put_string(&mut body, text);
            }
        }
        Request::Unload { key } => {
            body.push(OP_UNLOAD);
            put_string(&mut body, key);
        }
        Request::RecognizerLoad { models, options } => {
            body.push(OP_RECOGNIZER_LOAD);
            put_string(&mut body, &models.detection);
            put_string(&mut body, &models.recognition);
            body.extend_from_slice(&options.threads.to_le_bytes());
            body.push(u8::from(options.japanese_only));
        }
        Request::Recognize { frame } => {
            body.push(OP_RECOGNIZE);
            for value in [frame.width, frame.height, frame.bytes_per_row] {
                body.extend_from_slice(&value.to_le_bytes());
            }
            body.push(match frame.format {
                TextRecognizerPixelFormat::Bgra => 0,
                TextRecognizerPixelFormat::Rgba => 1,
            });
            put_count(&mut body, frame.pixels.len());
            body.extend_from_slice(&frame.pixels);
        }
        Request::RecognizerUnload => body.push(OP_RECOGNIZER_UNLOAD),
    }
    body
}

/// An answer's body.
pub fn answer_body(id: u32, status: Status, answer: &Answer) -> Vec<u8> {
    let mut body = id.to_le_bytes().to_vec();
    body.push(status as u8);
    match answer {
        Answer::None => {}
        Answer::Translations(translations) => {
            put_count(&mut body, translations.len());
            for text in translations {
                put_string(&mut body, text);
            }
        }
        Answer::Lines(lines) => {
            put_count(&mut body, lines.len());
            for line in lines {
                put_string(&mut body, &line.text);
                put_box(&mut body, [line.left, line.top, line.width, line.height]);
                body.push(u8::from(line.vertical));
                put_count(&mut body, line.characters.len());
                for character in &line.characters {
                    put_string(&mut body, &character.text);
                    put_box(
                        &mut body,
                        [
                            character.left,
                            character.top,
                            character.width,
                            character.height,
                        ],
                    );
                }
            }
        }
    }
    body
}

fn put_box(body: &mut Vec<u8>, values: [i32; 4]) {
    for value in values {
        body.extend_from_slice(&value.to_le_bytes());
    }
}

fn put_count(body: &mut Vec<u8>, count: usize) {
    // Frames are bounded far below u32::MAX.
    body.extend_from_slice(&u32::try_from(count).unwrap_or(u32::MAX).to_le_bytes());
}

fn put_string(body: &mut Vec<u8>, text: &str) {
    put_count(body, text.len());
    body.extend_from_slice(text.as_bytes());
}

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn take(&mut self, count: usize) -> Option<&[u8]> {
        if count > self.0.len() {
            return None;
        }
        let (taken, rest) = self.0.split_at(count);
        self.0 = rest;
        Some(taken)
    }

    fn u8(&mut self) -> Option<u8> {
        self.take(1).map(|bytes| bytes[0])
    }

    fn u32(&mut self) -> Option<u32> {
        self.take(4)
            .map(|bytes| u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn bytes(&mut self) -> Option<&[u8]> {
        let length = self.u32()? as usize;
        self.take(length)
    }

    fn string(&mut self) -> Option<String> {
        String::from_utf8(self.bytes()?.to_vec()).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Upper-cases text; a model whose path names `broken` fails to load
    /// and one named `failing` fails to translate.
    struct Fake;

    struct Upper(bool);

    impl Model for Upper {
        fn translate(&self, texts: Vec<String>) -> Result<Vec<String>, Status> {
            if self.0 {
                return Err(Status::Translate);
            }
            Ok(texts.into_iter().map(|text| text.to_uppercase()).collect())
        }
    }

    impl Loader for Fake {
        fn load(&mut self, files: &TextTranslatorFiles) -> Result<Box<dyn Model>, Status> {
            if files.model.contains("broken") {
                return Err(Status::ModelLoad);
            }
            Ok(Box::new(Upper(files.model.contains("failing"))))
        }

        fn load_recognizer(
            &mut self,
            models: &TextRecognizerModels,
            _options: TextRecognizerOptions,
        ) -> Result<Box<dyn Recognizer>, Status> {
            if models.detection.contains("no-runtime") {
                return Err(Status::Unsupported);
            }
            if models.detection.contains("broken") {
                return Err(Status::ModelLoad);
            }
            Ok(Box::new(Sizes))
        }
    }

    /// Reads one line naming the picture's size and first pixel; an empty
    /// picture fails.
    struct Sizes;

    impl Recognizer for Sizes {
        fn recognize(&self, frame: TextRecognizerFrame) -> Result<Vec<TextRecognizerLine>, Status> {
            let first = *frame.pixels.first().ok_or(Status::Recognize)?;
            Ok(vec![TextRecognizerLine {
                text: format!("{}x{} {first}", frame.width, frame.height),
                confidence: 1.0,
                corners: Vec::new(),
                left: 1,
                top: -2,
                width: 30,
                height: 40,
                vertical: frame.format == TextRecognizerPixelFormat::Rgba,
                characters: vec![TextRecognizerCharacter {
                    text: "字".to_owned(),
                    left: 1,
                    top: 2,
                    width: 3,
                    height: 4,
                }],
            }])
        }
    }

    fn files(model: &str) -> TextTranslatorFiles {
        TextTranslatorFiles {
            model: model.to_owned(),
            shortlist: "lex".to_owned(),
            source_vocabulary: "src".to_owned(),
            target_vocabulary: "trg".to_owned(),
        }
    }

    fn frames(requests: &[(u32, Request)]) -> Vec<u8> {
        let mut input = Vec::new();
        for (id, request) in requests {
            write_frame(&mut input, &request_body(*id, request)).unwrap();
        }
        input
    }

    /// An answer as read: its id, status byte and any translations.
    type Answered = (u32, u8, Option<Vec<String>>);

    fn answers(mut output: &[u8]) -> Vec<Answered> {
        let mut answers = Vec::new();
        while let Some(body) = read_frame(&mut output).unwrap() {
            let mut reader = Reader(&body);
            let id = reader.u32().unwrap();
            let status = reader.u8().unwrap();
            let texts = (!reader.0.is_empty()).then(|| {
                let count = reader.u32().unwrap();
                (0..count).map(|_| reader.string().unwrap()).collect()
            });
            assert!(reader.0.is_empty());
            answers.push((id, status, texts));
        }
        answers
    }

    fn serve(input: Vec<u8>) -> (Engine<Fake>, Vec<Answered>) {
        let mut engine = Engine::new(Fake);
        let mut output = Vec::new();
        engine.serve(&mut input.as_slice(), &mut output).unwrap();
        (engine, answers(&output))
    }

    fn translate(key: &str, texts: &[&str]) -> Request {
        Request::Translate {
            key: key.to_owned(),
            texts: texts.iter().map(|text| (*text).to_owned()).collect(),
        }
    }

    #[test]
    fn a_loaded_model_translates_in_order_until_unloaded() {
        let (engine, answers) = serve(frames(&[
            (
                1,
                Request::Load {
                    key: "ja-en".into(),
                    files: files("model"),
                },
            ),
            (2, translate("ja-en", &["a", "", "日本"])),
            (3, translate("ja-en", &[])),
            (
                4,
                Request::Unload {
                    key: "ja-en".into(),
                },
            ),
            (5, translate("ja-en", &["a"])),
        ]));
        assert_eq!(
            answers,
            vec![
                (1, 0, None),
                (
                    2,
                    0,
                    Some(vec!["A".to_owned(), String::new(), "日本".to_owned()])
                ),
                (3, 0, Some(Vec::new())),
                (4, 0, None),
                (5, Status::NotLoaded as u8, None),
            ]
        );
        assert!(engine.loaded().is_empty());
    }

    #[test]
    fn failures_are_kinds_only() {
        let (engine, answers) = serve(frames(&[
            (
                7,
                Request::Load {
                    key: "a".into(),
                    files: files("broken"),
                },
            ),
            (
                8,
                Request::Load {
                    key: "b".into(),
                    files: files("failing"),
                },
            ),
            (9, translate("b", &["secret"])),
            (10, translate("a", &["secret"])),
        ]));
        assert_eq!(
            answers,
            vec![
                (7, Status::ModelLoad as u8, None),
                (8, 0, None),
                (9, Status::Translate as u8, None),
                (10, Status::NotLoaded as u8, None),
            ]
        );
        assert_eq!(engine.loaded(), vec!["b"]);
    }

    #[test]
    fn a_failed_reload_keeps_the_loaded_model() {
        let (engine, answers) = serve(frames(&[
            (
                1,
                Request::Load {
                    key: "k".into(),
                    files: files("model"),
                },
            ),
            (
                2,
                Request::Load {
                    key: "k".into(),
                    files: files("broken"),
                },
            ),
            (3, translate("k", &["x"])),
        ]));
        assert_eq!(answers[1], (2, Status::ModelLoad as u8, None));
        assert_eq!(answers[2], (3, 0, Some(vec!["X".to_owned()])));
        assert_eq!(engine.loaded(), vec!["k"]);
    }

    #[test]
    fn an_unreadable_request_is_answered_and_the_next_served() {
        let mut input = Vec::new();
        // An unknown operation, with its id.
        write_frame(&mut input, &[5, 0, 0, 0, 99]).unwrap();
        // Too short for an id.
        write_frame(&mut input, &[1, 2]).unwrap();
        // A count larger than the body.
        let mut body = 6u32.to_le_bytes().to_vec();
        body.push(OP_TRANSLATE);
        put_string(&mut body, "k");
        body.extend_from_slice(&1_000_000u32.to_le_bytes());
        write_frame(&mut input, &body).unwrap();
        // Bytes left over after the request.
        let mut body = request_body(
            7,
            &Request::Unload {
                key: "k".to_owned(),
            },
        );
        body.push(0);
        write_frame(&mut input, &body).unwrap();
        // Invalid UTF-8.
        let mut body = 8u32.to_le_bytes().to_vec();
        body.push(OP_UNLOAD);
        body.extend_from_slice(&[1, 0, 0, 0, 0xff]);
        write_frame(&mut input, &body).unwrap();
        input.extend(frames(&[(
            9,
            Request::Unload {
                key: "k".to_owned(),
            },
        )]));
        let malformed = Status::Malformed as u8;
        assert_eq!(
            serve(input).1,
            vec![
                (5, malformed, None),
                (0, malformed, None),
                (6, malformed, None),
                (7, malformed, None),
                (8, malformed, None),
                (9, 0, None),
            ]
        );
    }

    #[test]
    fn an_oversized_or_cut_frame_ends_the_work() {
        let mut engine = Engine::new(Fake);
        let oversized = ((FRAME_MAX_BYTES as u32) + 1).to_le_bytes();
        let error = engine
            .serve(&mut oversized.as_slice(), &mut Vec::new())
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        let cut = [10u8, 0, 0, 0, 1];
        let error = engine
            .serve(&mut cut.as_slice(), &mut Vec::new())
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
        let half_length = [10u8, 0];
        let error = engine
            .serve(&mut half_length.as_slice(), &mut Vec::new())
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
    }

    fn frame_of(pixels: Vec<u8>, format: TextRecognizerPixelFormat) -> TextRecognizerFrame {
        TextRecognizerFrame {
            width: 2,
            height: 1,
            bytes_per_row: 8,
            format,
            pixels,
        }
    }

    fn recognizer(detection: &str) -> Request {
        Request::RecognizerLoad {
            models: TextRecognizerModels {
                detection: detection.to_owned(),
                recognition: "rec.onnx".to_owned(),
            },
            options: TextRecognizerOptions {
                threads: 2,
                japanese_only: true,
            },
        }
    }

    #[test]
    fn a_loaded_recognizer_reads_pictures_until_unloaded() {
        let mut engine = Engine::new(Fake);
        let picture = || Request::Recognize {
            frame: frame_of(vec![9; 8], TextRecognizerPixelFormat::Bgra),
        };
        assert_eq!(engine.handle(picture()), (Status::NotLoaded, Answer::None));
        assert_eq!(
            engine.handle(recognizer("no-runtime")),
            (Status::Unsupported, Answer::None)
        );
        assert_eq!(
            engine.handle(recognizer("broken")),
            (Status::ModelLoad, Answer::None)
        );
        assert!(!engine.recognizer_loaded());
        assert_eq!(engine.handle(recognizer("det.onnx")).0, Status::Ok);
        let (status, answer) = engine.handle(picture());
        assert_eq!(status, Status::Ok);
        let Answer::Lines(lines) = answer else {
            panic!("no lines")
        };
        assert_eq!(lines[0].text, "2x1 9");
        // A failed reload keeps the loaded recognizer.
        assert_eq!(engine.handle(recognizer("broken")).0, Status::ModelLoad);
        assert!(engine.recognizer_loaded());
        assert_eq!(
            engine.handle(Request::Recognize {
                frame: frame_of(Vec::new(), TextRecognizerPixelFormat::Bgra)
            }),
            (Status::Recognize, Answer::None)
        );
        assert_eq!(
            engine.handle(Request::RecognizerUnload),
            (Status::Ok, Answer::None)
        );
        assert_eq!(engine.handle(picture()), (Status::NotLoaded, Answer::None));
    }

    #[test]
    fn recognized_lines_are_framed_as_documented() {
        let mut engine = Engine::new(Fake);
        let mut output = Vec::new();
        let input = frames(&[
            (1, recognizer("det.onnx")),
            (
                2,
                Request::Recognize {
                    frame: frame_of(vec![7; 8], TextRecognizerPixelFormat::Rgba),
                },
            ),
        ]);
        engine.serve(&mut input.as_slice(), &mut output).unwrap();
        let mut output = output.as_slice();
        assert_eq!(read_frame(&mut output).unwrap().unwrap(), [1, 0, 0, 0, 0]);
        let body = read_frame(&mut output).unwrap().unwrap();
        let mut reader = Reader(&body);
        assert_eq!(
            (reader.u32(), reader.u8(), reader.u32()),
            (Some(2), Some(0), Some(1))
        );
        assert_eq!(reader.string().as_deref(), Some("2x1 7"));
        let mut boxed = || [(); 4].map(|()| reader.u32().unwrap() as i32);
        assert_eq!(boxed(), [1, -2, 30, 40]);
        assert_eq!((reader.u8(), reader.u32()), (Some(1), Some(1)));
        assert_eq!(reader.string().as_deref(), Some("字"));
        let mut boxed = || [(); 4].map(|()| reader.u32().unwrap() as i32);
        assert_eq!(boxed(), [1, 2, 3, 4]);
        assert!(reader.0.is_empty());
    }

    #[test]
    fn an_unreadable_picture_request_is_malformed() {
        // A pixel order other than BGRA or RGBA.
        let mut body = request_body(
            3,
            &Request::Recognize {
                frame: frame_of(vec![0; 8], TextRecognizerPixelFormat::Bgra),
            },
        );
        body[5 + 12] = 2;
        assert_eq!(parse_request(&body), Err(Some(3)));
        // Fewer pixel bytes than the length says.
        let mut body = request_body(
            4,
            &Request::Recognize {
                frame: frame_of(vec![0; 8], TextRecognizerPixelFormat::Bgra),
            },
        );
        body.pop();
        assert_eq!(parse_request(&body), Err(Some(4)));
        // A Japanese-only byte other than 0 or 1.
        let mut body = request_body(5, &recognizer("det.onnx"));
        *body.last_mut().unwrap() = 2;
        assert_eq!(parse_request(&body), Err(Some(5)));
    }

    #[test]
    fn requests_read_back_as_written() {
        for request in [
            recognizer("det.onnx"),
            Request::Recognize {
                frame: frame_of(
                    vec![1, 2, 3, 4, 5, 6, 7, 8],
                    TextRecognizerPixelFormat::Rgba,
                ),
            },
            Request::RecognizerUnload,
            Request::Load {
                key: "translation-models/ja-en/3.0-base".into(),
                files: files("model.jaen.intgemm.alphas.bin"),
            },
            translate("k", &["一", "", "two"]),
            Request::Unload { key: "k".into() },
        ] {
            assert_eq!(
                parse_request(&request_body(42, &request)),
                Ok((42, request))
            );
        }
    }
}
