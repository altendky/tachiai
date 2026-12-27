//! The desktop app's text engine process (#950): answers the main process's
//! framed requests on standard input and output until its input ends. See
//! the library for the messages. It prints nothing else; the main process
//! discards its standard error.

use std::env;
use std::io::{self, BufReader, BufWriter};
use std::process::ExitCode;

use tachiai_text_engine::{Engine, Native};

fn main() -> ExitCode {
    // ONNX Runtime's shared library ships beside this program; the text
    // recognizer loads it on first use, and without it reports itself
    // unsupported while translation still works.
    if let Some(directory) = env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(ToOwned::to_owned))
    {
        tachiai_ocr::text_recognizer_runtime(directory.join(format!(
            "{}onnxruntime{}",
            env::consts::DLL_PREFIX,
            env::consts::DLL_SUFFIX
        )));
    }
    let mut input = BufReader::new(io::stdin().lock());
    let mut output = BufWriter::new(io::stdout().lock());
    match Engine::new(Native).serve(&mut input, &mut output) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}
