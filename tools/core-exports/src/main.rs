//! Lists `tachiai-core`'s `#[export]` items and checks every binding has them.
//!
//! The list comes from the Rust source, not from UniFFI or wasm-bindgen
//! metadata, so a binding that silently loses its exports (#800) fails here.
//! Each exported function must also have a conformance vector suite.
//!
//! ```text
//! tachiai-core-exports --source packages/core/src --conformance conformance \
//!     --output build/core/exports.json [--kotlin FILE] [--swift FILE] [--typescript FILE]...
//! ```

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde_json::{Value, json};
use syn::{Attribute, FnArg, Item, Pat};

#[derive(Default)]
struct Arguments {
    source: Option<PathBuf>,
    conformance: Option<PathBuf>,
    output: Option<PathBuf>,
    kotlin: Vec<PathBuf>,
    swift: Vec<PathBuf>,
    typescript: Vec<PathBuf>,
}

fn parse_arguments() -> Result<Arguments, String> {
    let mut parsed = Arguments::default();
    let mut arguments = std::env::args_os().skip(1);
    while let Some(flag) = arguments.next() {
        let value = arguments
            .next()
            .map(PathBuf::from)
            .ok_or_else(|| format!("{} needs a value", flag.to_string_lossy()))?;
        match flag.to_str() {
            Some("--source") => parsed.source = Some(value),
            Some("--conformance") => parsed.conformance = Some(value),
            Some("--output") => parsed.output = Some(value),
            Some("--kotlin") => parsed.kotlin.push(value),
            Some("--swift") => parsed.swift.push(value),
            Some("--typescript") => parsed.typescript.push(value),
            _ => return Err(format!("unknown argument {}", flag.to_string_lossy())),
        }
    }
    Ok(parsed)
}

fn files(directory: &Path, extension: &str, found: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries =
        fs::read_dir(directory).map_err(|error| format!("{}: {error}", directory.display()))?;
    let mut paths: Vec<_> = entries
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<Result<_, _>>()
        .map_err(|error| error.to_string())?;
    paths.sort();
    for path in paths {
        if path.is_dir() {
            files(&path, extension, found)?;
        } else if path.extension().is_some_and(|value| value == extension) {
            found.push(path);
        }
    }
    Ok(())
}

fn is_export(attributes: &[Attribute]) -> bool {
    attributes
        .iter()
        .any(|attribute| attribute.path().is_ident("export"))
}

#[derive(Default)]
struct Exports {
    /// Function name to its parameter names, in order.
    functions: BTreeMap<String, Vec<String>>,
    types: BTreeSet<String>,
}

fn collect(items: &[Item], exports: &mut Exports, errors: &mut Vec<String>) {
    for item in items {
        let (attributes, name, parameters) = match item {
            Item::Fn(item) => (
                &item.attrs,
                item.sig.ident.to_string(),
                Some(parameters(&item.sig.inputs)),
            ),
            Item::Struct(item) => (&item.attrs, item.ident.to_string(), None),
            Item::Enum(item) => (&item.attrs, item.ident.to_string(), None),
            Item::Mod(item) => {
                if let Some((_, items)) = &item.content {
                    collect(items, exports, errors);
                }
                continue;
            }
            _ => continue,
        };
        if !is_export(attributes) {
            continue;
        }
        let duplicate = match parameters {
            Some(parameters) => exports.functions.insert(name.clone(), parameters).is_some(),
            None => !exports.types.insert(name.clone()),
        };
        if duplicate {
            errors.push(format!("`{name}` is exported twice"));
        }
    }
}

/// Binding (camelCase) parameter names; `#[export]` rejects other patterns.
fn parameters(inputs: &syn::punctuated::Punctuated<FnArg, syn::token::Comma>) -> Vec<String> {
    inputs
        .iter()
        .filter_map(|input| match input {
            FnArg::Typed(typed) => match typed.pat.as_ref() {
                Pat::Ident(pattern) => Some(camel_case(
                    pattern.ident.to_string().trim_start_matches("r#"),
                )),
                _ => None,
            },
            FnArg::Receiver(_) => None,
        })
        .collect()
}

fn camel_case(snake: &str) -> String {
    let mut result = String::new();
    let mut upper = false;
    for character in snake.chars() {
        if character == '_' {
            upper = !result.is_empty();
        } else if upper {
            result.extend(character.to_uppercase());
            upper = false;
        } else {
            result.push(character);
        }
    }
    result
}

fn tokens(text: &str) -> Vec<&str> {
    text.split(|character: char| {
        !(character.is_alphanumeric() || character == '_' || character == '`')
    })
    .filter(|token| !token.is_empty())
    .collect()
}

fn declares(tokens: &[&str], pattern: &[&str]) -> bool {
    tokens
        .windows(pattern.len())
        .any(|window| window == pattern)
}

fn check_binding(
    path: &Path,
    exports: &Exports,
    function_pattern: impl Fn(&str) -> Vec<String>,
    type_patterns: &[&[&str]],
    errors: &mut Vec<String>,
) -> Result<String, String> {
    let text = fs::read_to_string(path).map_err(|error| format!("{}: {error}", path.display()))?;
    let found = tokens(&text);
    for function in exports.functions.keys() {
        let pattern = function_pattern(&camel_case(function));
        let pattern: Vec<&str> = pattern.iter().map(String::as_str).collect();
        if !declares(&found, &pattern) {
            errors.push(format!(
                "{}: exported function `{function}` is missing",
                path.display()
            ));
        }
    }
    for name in &exports.types {
        let present = type_patterns.iter().any(|prefix| {
            let mut pattern = prefix.to_vec();
            pattern.push(name);
            declares(&found, &pattern)
        });
        if !present {
            errors.push(format!(
                "{}: exported type `{name}` is missing",
                path.display()
            ));
        }
    }
    Ok(text)
}

fn run() -> Result<Vec<String>, String> {
    let arguments = parse_arguments()?;
    let source = arguments.source.ok_or("--source is required")?;
    let conformance = arguments.conformance.ok_or("--conformance is required")?;
    let mut errors = Vec::new();

    let mut sources = Vec::new();
    files(&source, "rs", &mut sources)?;
    let mut exports = Exports::default();
    for path in &sources {
        let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
        let file =
            syn::parse_file(&text).map_err(|error| format!("{}: {error}", path.display()))?;
        collect(&file.items, &mut exports, &mut errors);
    }
    if exports.functions.is_empty() {
        errors.push(format!("no #[export] functions under {}", source.display()));
    }

    let mut suites = Vec::new();
    files(&conformance, "json", &mut suites)?;
    let mut covered = BTreeSet::new();
    for path in &suites {
        let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
        let suite: Value =
            serde_json::from_str(&text).map_err(|error| format!("{}: {error}", path.display()))?;
        match suite.get("function").and_then(Value::as_str) {
            Some(function) if exports.functions.contains_key(function) => {
                covered.insert(function.to_owned());
            }
            Some(function) => errors.push(format!(
                "{}: `{function}` is not an exported function",
                path.display()
            )),
            None => errors.push(format!("{}: missing `function`", path.display())),
        }
    }
    for function in exports
        .functions
        .keys()
        .filter(|name| !covered.contains(*name))
    {
        errors.push(format!(
            "exported function `{function}` has no conformance vectors in {}",
            conformance.display()
        ));
    }

    if let Some(output) = &arguments.output {
        let listing = json!({
            "functions": exports.functions.iter().map(|(rust, parameters)| json!({
                "rust": rust,
                "binding": camel_case(rust),
                "parameters": parameters,
            })).collect::<Vec<_>>(),
            "types": exports.types,
        });
        if let Some(parent) = output.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        fs::write(output, format!("{listing:#}\n")).map_err(|error| error.to_string())?;
    }

    for path in &arguments.kotlin {
        check_binding(
            path,
            &exports,
            |name| vec!["fun".to_owned(), format!("`{name}`")],
            &[&["class"]],
            &mut errors,
        )?;
    }
    for path in &arguments.swift {
        check_binding(
            path,
            &exports,
            |name| vec!["public".to_owned(), "func".to_owned(), name.to_owned()],
            &[&["public", "struct"], &["public", "enum"]],
            &mut errors,
        )?;
    }
    for path in &arguments.typescript {
        let text = check_binding(
            path,
            &exports,
            |name| vec!["export".to_owned(), "function".to_owned(), name.to_owned()],
            &[&["export", "interface"], &["export", "type"]],
            &mut errors,
        )?;
        // Anything else exported is a leftover hand-written binding.
        let expected: BTreeSet<_> = exports
            .functions
            .keys()
            .map(|name| camel_case(name))
            .collect();
        let found = tokens(&text);
        for window in found.windows(3) {
            if window[..2] == ["export", "function"]
                && window[2] != "initSync"
                && !expected.contains(window[2])
            {
                errors.push(format!(
                    "{}: `{}` is exported without #[export]",
                    path.display(),
                    window[2]
                ));
            }
        }
    }
    if errors.is_empty() {
        println!(
            "{} exported functions and {} types reach every checked binding",
            exports.functions.len(),
            exports.types.len()
        );
    }
    Ok(errors)
}

fn main() -> ExitCode {
    match run() {
        Ok(errors) if errors.is_empty() => ExitCode::SUCCESS,
        Ok(errors) => {
            for error in errors {
                eprintln!("error: {error}");
            }
            ExitCode::FAILURE
        }
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}
