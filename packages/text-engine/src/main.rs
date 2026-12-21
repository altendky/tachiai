//! The desktop app's text engine process (#950): answers the main process's
//! framed requests on standard input and output until its input ends. See
//! the library for the messages. It prints nothing else; the main process
//! discards its standard error.

use std::io::{self, BufReader, BufWriter};
use std::process::ExitCode;

use tachiai_text_engine::{Bergamot, Engine};

fn main() -> ExitCode {
    let mut input = BufReader::new(io::stdin().lock());
    let mut output = BufWriter::new(io::stdout().lock());
    match Engine::new(Bergamot).serve(&mut input, &mut output) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}
