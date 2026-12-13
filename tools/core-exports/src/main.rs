//! Lists the binding crates' `#[export]` items and checks every binding has them.
//!
//! The list comes from the Rust source, not from UniFFI or wasm-bindgen
//! metadata, so a binding that silently loses its exports (#800) fails here.
//! Each exported function must also have a conformance vector suite, as the
//! suite's `function` or as its `text` function, which renders the suite's
//! `expected` values as English.
//!
//! Each crate is one UniFFI namespace (`--module NAME=SOURCE`), with its own
//! generated Kotlin and Swift file and its own JavaScript module.
//!
//! ```text
//! tachiai-core-exports --module tachiai_core=packages/core/src \
//!     --module tachiai_model=packages/model/src --conformance conformance \
//!     --output build/core/exports.json [--kotlin NAME=FILE]... [--swift NAME=FILE]... \
//!     [--typescript NAME=FILE]... [--swift-texts FILE]
//! ```
//!
//! `exports.json` lists, for each function, its module, binding name,
//! parameters with their kinds (`plain`, `bytes` or `opaque`), result kind
//! (`plain`, `bytes`, `opaque` or `void`) and thrown error type; and for each
//! type its module and kind (`record`, `enum`, `error` or `opaque`). The
//! Kotlin and JavaScript runners use it to convert vector values.
//!
//! `--swift-texts` writes the vectors' texts as Swift source, as Swift cannot
//! call a function or build a value by name ([`swift_texts`]).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde_json::{Value, json};
use syn::{Attribute, FnArg, Item, Pat, ReturnType, Type};

mod swift_texts;

#[derive(Default)]
struct Arguments {
    modules: Vec<(String, PathBuf)>,
    conformance: Option<PathBuf>,
    output: Option<PathBuf>,
    kotlin: Vec<(String, PathBuf)>,
    swift: Vec<(String, PathBuf)>,
    typescript: Vec<(String, PathBuf)>,
    swift_texts: Option<PathBuf>,
}

fn named(value: &str) -> Result<(String, PathBuf), String> {
    let (name, path) = value
        .split_once('=')
        .ok_or_else(|| format!("{value}: expected NAME=PATH"))?;
    Ok((name.to_owned(), PathBuf::from(path)))
}

fn parse_arguments() -> Result<Arguments, String> {
    let mut parsed = Arguments::default();
    let mut arguments = std::env::args().skip(1);
    while let Some(flag) = arguments.next() {
        let value = arguments
            .next()
            .ok_or_else(|| format!("{flag} needs a value"))?;
        match flag.as_str() {
            "--module" => parsed.modules.push(named(&value)?),
            "--conformance" => parsed.conformance = Some(PathBuf::from(value)),
            "--output" => parsed.output = Some(PathBuf::from(value)),
            "--kotlin" => parsed.kotlin.push(named(&value)?),
            "--swift" => parsed.swift.push(named(&value)?),
            "--typescript" => parsed.typescript.push(named(&value)?),
            "--swift-texts" => parsed.swift_texts = Some(PathBuf::from(value)),
            _ => return Err(format!("unknown argument {flag}")),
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

/// The `#[export]` attribute's argument (`""`, `"error"` or `"opaque"`), if any.
fn export_variant(attributes: &[Attribute]) -> Option<String> {
    attributes
        .iter()
        .find(|attribute| attribute.path().is_ident("export"))
        .map(|attribute| match &attribute.meta {
            syn::Meta::List(list) => list.tokens.to_string(),
            _ => String::new(),
        })
}

struct Function {
    module: String,
    /// Binding (camelCase) parameter names and their kinds.
    parameters: Vec<(String, &'static str)>,
    /// The first parameter's type: a text function's value.
    value: Option<Type>,
    returns: &'static str,
    throws: Option<String>,
}

struct TypeExport {
    module: String,
    kind: &'static str,
    item: Item,
}

#[derive(Default)]
struct Exports {
    functions: BTreeMap<String, Function>,
    types: BTreeMap<String, TypeExport>,
}

fn generic_argument<'a>(ty: &'a Type, wrapper: &str, position: usize) -> Option<&'a Type> {
    let Type::Path(path) = ty else { return None };
    let segment = path.path.segments.last()?;
    if segment.ident != wrapper {
        return None;
    }
    let syn::PathArguments::AngleBracketed(arguments) = &segment.arguments else {
        return None;
    };
    match arguments.args.iter().nth(position) {
        Some(syn::GenericArgument::Type(inner)) => Some(inner),
        _ => None,
    }
}

/// How a top-level value crosses the bindings, as `#[export]` decides it.
fn value_kind(ty: &Type) -> &'static str {
    if matches!(ty, Type::Reference(_)) || generic_argument(ty, "Arc", 0).is_some() {
        "opaque"
    } else if generic_argument(ty, "Vec", 0)
        .is_some_and(|inner| matches!(inner, Type::Path(path) if path.path.is_ident("u8")))
    {
        "bytes"
    } else {
        "plain"
    }
}

fn type_name(ty: &Type) -> Option<String> {
    match ty {
        Type::Path(path) => path
            .path
            .segments
            .last()
            .map(|segment| segment.ident.to_string()),
        _ => None,
    }
}

fn collect(items: &[Item], module: &str, exports: &mut Exports, errors: &mut Vec<String>) {
    for item in items {
        let name = match item {
            Item::Fn(item) => item.sig.ident.to_string(),
            Item::Struct(item) => item.ident.to_string(),
            Item::Enum(item) => item.ident.to_string(),
            Item::Mod(item) => {
                if let Some((_, items)) = &item.content {
                    collect(items, module, exports, errors);
                }
                continue;
            }
            _ => continue,
        };
        let attributes = match item {
            Item::Fn(item) => &item.attrs,
            Item::Struct(item) => &item.attrs,
            Item::Enum(item) => &item.attrs,
            _ => continue,
        };
        let Some(variant) = export_variant(attributes) else {
            continue;
        };
        let duplicate = match item {
            Item::Fn(item) => {
                let (returns, throws) = match &item.sig.output {
                    ReturnType::Default => ("void", None),
                    ReturnType::Type(_, output) => match (
                        generic_argument(output, "Result", 0),
                        generic_argument(output, "Result", 1),
                    ) {
                        (Some(success), Some(error)) => (value_kind(success), type_name(error)),
                        _ => (value_kind(output), None),
                    },
                };
                let function = Function {
                    module: module.to_owned(),
                    parameters: parameters(&item.sig.inputs),
                    value: item.sig.inputs.first().and_then(|input| match input {
                        FnArg::Typed(typed) => Some(typed.ty.as_ref().clone()),
                        FnArg::Receiver(_) => None,
                    }),
                    returns,
                    throws,
                };
                exports.functions.insert(name.clone(), function).is_some()
            }
            _ => {
                let kind = match (item, variant.as_str()) {
                    (_, "opaque") => "opaque",
                    (_, "error") => "error",
                    (Item::Enum(_), _) => "enum",
                    _ => "record",
                };
                let export = TypeExport {
                    module: module.to_owned(),
                    kind,
                    item: item.clone(),
                };
                exports.types.insert(name.clone(), export).is_some()
            }
        };
        if duplicate {
            errors.push(format!("`{name}` is exported twice"));
        }
    }
}

/// Binding (camelCase) parameter names and kinds; `#[export]` rejects other patterns.
fn parameters(
    inputs: &syn::punctuated::Punctuated<FnArg, syn::token::Comma>,
) -> Vec<(String, &'static str)> {
    inputs
        .iter()
        .filter_map(|input| match input {
            FnArg::Typed(typed) => match typed.pat.as_ref() {
                Pat::Ident(pattern) => Some((
                    camel_case(pattern.ident.to_string().trim_start_matches("r#")),
                    value_kind(&typed.ty),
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

/// Checks one generated file for the exports of `module`.
///
/// `type_patterns` gives, for a type kind and its name, the token sequences
/// that declare it.
fn check_binding(
    path: &Path,
    exports: &Exports,
    module: &str,
    function_pattern: impl Fn(&str) -> Vec<String>,
    type_patterns: impl Fn(&str, &str) -> Vec<Vec<String>>,
    errors: &mut Vec<String>,
) -> Result<String, String> {
    let text = fs::read_to_string(path).map_err(|error| format!("{}: {error}", path.display()))?;
    let found = tokens(&text);
    for (function, export) in &exports.functions {
        if export.module != module {
            continue;
        }
        let pattern = function_pattern(&camel_case(function));
        let pattern: Vec<&str> = pattern.iter().map(String::as_str).collect();
        if !declares(&found, &pattern) {
            errors.push(format!(
                "{}: exported function `{function}` is missing",
                path.display()
            ));
        }
    }
    for (name, export) in &exports.types {
        if export.module != module {
            continue;
        }
        let present = type_patterns(export.kind, name).iter().any(|pattern| {
            let pattern: Vec<&str> = pattern.iter().map(String::as_str).collect();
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

fn words(text: &[&str]) -> Vec<String> {
    text.iter().map(|word| (*word).to_owned()).collect()
}

/// UniFFI's Kotlin name for an error type: `…Error` becomes `…Exception`.
fn kotlin_type_name(kind: &str, name: &str) -> String {
    match (kind, name.strip_suffix("Error")) {
        ("error", Some(stem)) => format!("{stem}Exception"),
        _ => name.to_owned(),
    }
}

fn run() -> Result<Vec<String>, String> {
    let arguments = parse_arguments()?;
    if arguments.modules.is_empty() {
        return Err("at least one --module is required".to_owned());
    }
    let conformance = arguments.conformance.ok_or("--conformance is required")?;
    let mut errors = Vec::new();

    let mut exports = Exports::default();
    for (module, source) in &arguments.modules {
        let mut sources = Vec::new();
        files(source, "rs", &mut sources)?;
        let before = exports.functions.len();
        for path in &sources {
            let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
            let file =
                syn::parse_file(&text).map_err(|error| format!("{}: {error}", path.display()))?;
            collect(&file.items, module, &mut exports, &mut errors);
        }
        if exports.functions.len() == before {
            errors.push(format!("no #[export] functions under {}", source.display()));
        }
    }

    let mut suites = Vec::new();
    files(&conformance, "json", &mut suites)?;
    let mut covered = BTreeSet::new();
    let mut texts = Vec::new();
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
        // A suite's `text` function renders its `expected` values as English.
        match suite.get("text") {
            None => {}
            Some(Value::String(function)) if exports.functions.contains_key(function) => {
                covered.insert(function.clone());
                texts.push((path, suite));
            }
            Some(Value::String(function)) => errors.push(format!(
                "{}: text function `{function}` is not an exported function",
                path.display()
            )),
            Some(_) => errors.push(format!("{}: `text` names a text function", path.display())),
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
            "functions": exports.functions.iter().map(|(rust, function)| json!({
                "rust": rust,
                "binding": camel_case(rust),
                "module": function.module,
                "parameters": function.parameters.iter().map(|(name, _)| name).collect::<Vec<_>>(),
                "parameterKinds": function.parameters.iter().map(|(_, kind)| kind).collect::<Vec<_>>(),
                "returns": function.returns,
                "throws": function.throws,
            })).collect::<Vec<_>>(),
            "types": exports.types.iter().map(|(name, export)| json!({
                "name": name,
                "module": export.module,
                "kind": export.kind,
            })).collect::<Vec<_>>(),
        });
        if let Some(parent) = output.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        fs::write(output, format!("{listing:#}\n")).map_err(|error| error.to_string())?;
    }

    if let Some(output) = &arguments.swift_texts {
        let source = swift_texts::source(&conformance, &texts, &exports)?;
        if let Some(parent) = output.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        fs::write(output, source).map_err(|error| error.to_string())?;
    }

    for (module, path) in &arguments.kotlin {
        check_binding(
            path,
            &exports,
            module,
            |name| vec!["fun".to_owned(), format!("`{name}`")],
            |kind, name| vec![vec!["class".to_owned(), kotlin_type_name(kind, name)]],
            &mut errors,
        )?;
    }
    for (module, path) in &arguments.swift {
        check_binding(
            path,
            &exports,
            module,
            |name| vec!["public".to_owned(), "func".to_owned(), name.to_owned()],
            |kind, name| {
                let prefixes: &[&[&str]] = match kind {
                    "opaque" => &[&["open", "class"]],
                    _ => &[&["public", "struct"], &["public", "enum"]],
                };
                prefixes
                    .iter()
                    .map(|prefix| {
                        let mut pattern = words(prefix);
                        pattern.push(name.to_owned());
                        pattern
                    })
                    .collect()
            },
            &mut errors,
        )?;
    }
    for (module, path) in &arguments.typescript {
        let text = check_binding(
            path,
            &exports,
            module,
            |name| vec!["export".to_owned(), "function".to_owned(), name.to_owned()],
            |kind, name| {
                let prefixes: &[&[&str]] = match kind {
                    "opaque" => &[&["export", "class"]],
                    _ => &[&["export", "interface"], &["export", "type"]],
                };
                prefixes
                    .iter()
                    .map(|prefix| {
                        let mut pattern = words(prefix);
                        pattern.push(name.to_owned());
                        pattern
                    })
                    .collect()
            },
            &mut errors,
        )?;
        // Anything else exported is a leftover hand-written binding or
        // another module's function.
        let expected: BTreeSet<_> = exports
            .functions
            .iter()
            .filter(|(_, function)| function.module == *module)
            .map(|(name, _)| camel_case(name))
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
