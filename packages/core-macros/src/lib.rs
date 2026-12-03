//! `#[export]`: the single binding declaration for `tachiai-core` items.
//!
//! One attribute on a core struct, enum or function supplies every binding:
//!
//! - always: `serde` derives with the canonical JSON form (camelCase fields;
//!   fieldless enums as camelCase strings; data-carrying enums as objects
//!   tagged by `kind`);
//! - feature `uniffi`: UniFFI `Record`/`Enum` derives and `uniffi::export`, for
//!   the generated Kotlin and Swift bindings;
//! - feature `wasm`: `tsify` TypeScript declarations for types and, for each
//!   function, a wasm-bindgen export that exchanges plain JavaScript objects
//!   through `serde-wasm-bindgen`, with real TypeScript parameter and return
//!   types.
//!
//! Two variants mark special types:
//!
//! - `#[export(error)]` on an enum makes it a thrown error: UniFFI `Error`
//!   (a Kotlin exception named `…Exception`, a Swift `Error`) and, in
//!   JavaScript, an `Error` whose `name` is the type name and whose `detail`
//!   is the canonical value. Its canonical form is always tagged by `kind`.
//!   The attribute also implements `Display` (`Type.variant`, never a field
//!   value) and `std::error::Error`.
//! - `#[export(opaque)]` on a struct makes it a handle without a serialized
//!   form: a UniFFI object (a Kotlin/Swift class that prints no fields) and a
//!   wasm-bindgen class. Use it for values that must not be printed or copied
//!   into plain records, such as records holding secrets.
//!
//! Exported functions may also take `Vec<u8>` (Kotlin `ByteArray`, Swift
//! `Data`, JavaScript `Uint8Array`), take an opaque value by reference
//! (`&Handle`), return `Arc<Handle>`, and return `Result<T, E>` with an
//! `#[export(error)]` type `E`.
//!
//! The generated code refers to `crate::wasm` (the crate's marshalling helpers)
//! and to UniFFI's per-crate scaffolding, so the macro is for Tachiai's binding
//! crates (`tachiai-core`, `tachiai-model`), each of which provides both.

use proc_macro::TokenStream;
use proc_macro2::{Span, TokenStream as TokenStream2};
use quote::{format_ident, quote};
use syn::{
    Error, Fields, FnArg, GenericArgument, Item, ItemEnum, ItemFn, ItemStruct, Pat, PathArguments,
    ReturnType, Type, Visibility, parse_macro_input, spanned::Spanned,
};

/// Export a core struct, enum or function to every binding.
#[proc_macro_attribute]
pub fn export(attribute: TokenStream, item: TokenStream) -> TokenStream {
    let variant = match attribute.to_string().as_str() {
        "" => Variant::Plain,
        "error" => Variant::Error,
        "opaque" => Variant::Opaque,
        _ => {
            return Error::new(
                Span::call_site(),
                "#[export] takes no argument, `error` or `opaque`",
            )
            .to_compile_error()
            .into();
        }
    };
    let result = match (variant, parse_macro_input!(item as Item)) {
        (Variant::Plain, Item::Struct(item)) => export_struct(item),
        (Variant::Opaque, Item::Struct(item)) => export_opaque(item),
        (Variant::Plain, Item::Enum(item)) => export_enum(item, false),
        (Variant::Error, Item::Enum(item)) => export_enum(item, true),
        (Variant::Plain, Item::Fn(item)) => export_fn(item),
        (Variant::Plain, other) => Err(Error::new(
            other.span(),
            "#[export] applies to a struct, enum or function",
        )),
        (Variant::Error, other) => Err(Error::new(
            other.span(),
            "#[export(error)] applies to an enum",
        )),
        (Variant::Opaque, other) => Err(Error::new(
            other.span(),
            "#[export(opaque)] applies to a struct",
        )),
    };
    result.unwrap_or_else(Error::into_compile_error).into()
}

#[derive(Clone, Copy)]
enum Variant {
    Plain,
    Error,
    Opaque,
}

fn require_public(visibility: &Visibility, span: Span) -> syn::Result<()> {
    match visibility {
        Visibility::Public(_) => Ok(()),
        _ => Err(Error::new(span, "exported items must be `pub`")),
    }
}

fn export_struct(item: ItemStruct) -> syn::Result<TokenStream2> {
    require_public(&item.vis, item.ident.span())?;
    if !item.generics.params.is_empty() {
        return Err(Error::new(
            item.generics.span(),
            "exported types cannot be generic",
        ));
    }
    let Fields::Named(fields) = &item.fields else {
        return Err(Error::new(
            item.ident.span(),
            "exported structs need named fields",
        ));
    };
    for field in &fields.named {
        require_public(&field.vis, field.span())?;
    }
    Ok(quote! {
        #[derive(::serde::Serialize, ::serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        #[cfg_attr(feature = "uniffi", derive(::uniffi::Record))]
        #[cfg_attr(feature = "wasm", derive(::tsify::Tsify), tsify(missing_as_null, hashmap_as_object))]
        #item
    })
}

fn export_opaque(item: ItemStruct) -> syn::Result<TokenStream2> {
    require_public(&item.vis, item.ident.span())?;
    if !item.generics.params.is_empty() {
        return Err(Error::new(
            item.generics.span(),
            "exported types cannot be generic",
        ));
    }
    if item
        .fields
        .iter()
        .any(|field| !matches!(field.vis, Visibility::Inherited | Visibility::Restricted(_)))
    {
        return Err(Error::new(
            item.ident.span(),
            "opaque types keep their fields private to the crate",
        ));
    }
    Ok(quote! {
        #[cfg_attr(feature = "uniffi", derive(::uniffi::Object))]
        #[cfg_attr(feature = "wasm", ::wasm_bindgen::prelude::wasm_bindgen)]
        #item
    })
}

fn export_enum(item: ItemEnum, error: bool) -> syn::Result<TokenStream2> {
    require_public(&item.vis, item.ident.span())?;
    if !item.generics.params.is_empty() {
        return Err(Error::new(
            item.generics.span(),
            "exported types cannot be generic",
        ));
    }
    let mut fieldless = true;
    for variant in &item.variants {
        match &variant.fields {
            Fields::Unit => {}
            Fields::Named(_) => fieldless = false,
            Fields::Unnamed(_) => {
                return Err(Error::new(
                    variant.span(),
                    "exported enum variants need named fields, so every binding can name them",
                ));
            }
        }
    }
    // Errors are always tagged, as the Kotlin and Swift exceptions are classes.
    let representation = if fieldless && !error {
        quote! { #[serde(rename_all = "camelCase")] }
    } else {
        quote! { #[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")] }
    };
    let uniffi = if error {
        quote! { #[cfg_attr(feature = "uniffi", derive(::uniffi::Error))] }
    } else {
        quote! { #[cfg_attr(feature = "uniffi", derive(::uniffi::Enum))] }
    };
    // An error's text names only its type and variant, never a field value.
    let display = error.then(|| {
        let name = &item.ident;
        let arms = item.variants.iter().map(|variant| {
            let variant_name = &variant.ident;
            let text = format!("{name}.{}", camel_case_upper(&variant_name.to_string()));
            quote! { Self::#variant_name { .. } => #text }
        });
        quote! {
            impl ::core::fmt::Display for #name {
                fn fmt(&self, f: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result {
                    f.write_str(match self { #(#arms),* })
                }
            }
            impl ::std::error::Error for #name {}
        }
    });
    Ok(quote! {
        #[derive(::serde::Serialize, ::serde::Deserialize)]
        #representation
        #uniffi
        #[cfg_attr(feature = "wasm", derive(::tsify::Tsify), tsify(missing_as_null, hashmap_as_object))]
        #item
        #display
    })
}

fn export_fn(item: ItemFn) -> syn::Result<TokenStream2> {
    let signature = &item.sig;
    require_public(&item.vis, signature.ident.span())?;
    if signature.asyncness.is_some()
        || signature.unsafety.is_some()
        || signature.abi.is_some()
        || signature.variadic.is_some()
        || !signature.generics.params.is_empty()
    {
        return Err(Error::new(
            signature.span(),
            "exported functions must be plain, synchronous and non-generic",
        ));
    }

    let name = &signature.ident;
    let js_name = camel_case(&name.to_string());
    let wrapper = format_ident!("__tachiai_wasm_{}", name);
    let mut parameters = Vec::new();
    let mut conversions = Vec::new();
    let mut arguments = Vec::new();
    for input in &signature.inputs {
        let FnArg::Typed(typed) = input else {
            return Err(Error::new(
                input.span(),
                "exported functions take no `self`",
            ));
        };
        let Pat::Ident(pattern) = typed.pat.as_ref() else {
            return Err(Error::new(
                typed.pat.span(),
                "exported parameters must be plain names",
            ));
        };
        let rust_name = pattern.ident.to_string();
        let js_parameter = camel_case(rust_name.trim_start_matches("r#"));
        let identifier = format_ident!("{}", js_parameter);
        match value_kind(&typed.ty)? {
            ValueKind::Opaque(handle) => {
                // wasm-bindgen passes its class by reference; UniFFI lifts `&T` too.
                parameters.push(quote! { #identifier: &#handle });
                arguments.push(quote! { #identifier });
            }
            ValueKind::Bytes => {
                parameters.push(quote! {
                    #[wasm_bindgen(unchecked_param_type = "Uint8Array")] #identifier: ::wasm_bindgen::JsValue
                });
                conversions.push(quote! {
                    let #identifier = crate::wasm::bytes_argument(#identifier, #js_name, #js_parameter)?;
                });
                arguments.push(quote! { #identifier });
            }
            ValueKind::Plain => {
                let typescript = typescript_type(&typed.ty, Position::Parameter)?;
                parameters.push(quote! {
                    #[wasm_bindgen(unchecked_param_type = #typescript)] #identifier: ::wasm_bindgen::JsValue
                });
                conversions.push(quote! {
                    let #identifier = crate::wasm::argument(#identifier, #js_name, #js_parameter)?;
                });
                arguments.push(quote! { #identifier });
            }
        }
    }
    let call = quote! { #name(#(#arguments),*) };
    let (return_type, body) = match &signature.output {
        ReturnType::Default => (
            "void".to_owned(),
            quote! { crate::wasm::result(&#call, #js_name) },
        ),
        ReturnType::Type(_, output) => match result_types(output) {
            Some((success, error)) => {
                let (typescript, convert) = return_conversion(success, &js_name)?;
                let error_name = type_name(error)?;
                (
                    typescript,
                    quote! {
                        match #call {
                            ::core::result::Result::Ok(value) => #convert,
                            ::core::result::Result::Err(error) => ::core::result::Result::Err(
                                crate::wasm::error(&error, #error_name, #js_name),
                            ),
                        }
                    },
                )
            }
            None => {
                let (typescript, convert) = return_conversion(output, &js_name)?;
                (typescript, quote! { { let value = #call; #convert } })
            }
        },
    };
    let documentation = item
        .attrs
        .iter()
        .filter(|attribute| attribute.path().is_ident("doc"));

    Ok(quote! {
        #[cfg_attr(feature = "uniffi", ::uniffi::export)]
        #item

        #[cfg(feature = "wasm")]
        const _: () = {
            #(#documentation)*
            #[::wasm_bindgen::prelude::wasm_bindgen(js_name = #js_name, unchecked_return_type = #return_type)]
            #[allow(non_snake_case)]
            pub fn #wrapper(#(#parameters),*) -> ::core::result::Result<::wasm_bindgen::JsValue, ::wasm_bindgen::JsValue> {
                #(#conversions)*
                #body
            }
        };
    })
}

/// How a top-level parameter or result crosses the wasm boundary.
enum ValueKind<'a> {
    /// Serialized to a plain JavaScript value.
    Plain,
    /// `Vec<u8>` as a `Uint8Array`.
    Bytes,
    /// An `#[export(opaque)]` handle: `&T` as a parameter, `Arc<T>` as a result.
    Opaque(&'a Type),
}

fn single_argument<'a>(ty: &'a Type, wrapper: &str) -> Option<&'a Type> {
    let Type::Path(path) = ty else { return None };
    let segment = path.path.segments.last()?;
    if path.qself.is_some() || segment.ident != wrapper {
        return None;
    }
    let PathArguments::AngleBracketed(arguments) = &segment.arguments else {
        return None;
    };
    match (arguments.args.len(), arguments.args.first()) {
        (1, Some(GenericArgument::Type(inner))) => Some(inner),
        _ => None,
    }
}

fn is_bytes(ty: &Type) -> bool {
    single_argument(ty, "Vec").is_some_and(|inner| {
        matches!(inner, Type::Path(path) if path.qself.is_none() && path.path.is_ident("u8"))
    })
}

fn value_kind(ty: &Type) -> syn::Result<ValueKind<'_>> {
    if let Type::Reference(reference) = ty {
        if reference.mutability.is_some() || reference.lifetime.is_some() {
            return Err(Error::new(
                ty.span(),
                "opaque parameters are shared references without lifetimes",
            ));
        }
        type_name(&reference.elem)?;
        return Ok(ValueKind::Opaque(&reference.elem));
    }
    if is_bytes(ty) {
        return Ok(ValueKind::Bytes);
    }
    if let Some(inner) = single_argument(ty, "Arc") {
        type_name(inner)?;
        return Ok(ValueKind::Opaque(inner));
    }
    Ok(ValueKind::Plain)
}

/// `Result<T, E>`'s two types.
fn result_types(ty: &Type) -> Option<(&Type, &Type)> {
    let Type::Path(path) = ty else { return None };
    let segment = path.path.segments.last()?;
    if path.qself.is_some() || segment.ident != "Result" {
        return None;
    }
    let PathArguments::AngleBracketed(arguments) = &segment.arguments else {
        return None;
    };
    match (
        arguments.args.len(),
        arguments.args.first(),
        arguments.args.last(),
    ) {
        (2, Some(GenericArgument::Type(success)), Some(GenericArgument::Type(error))) => {
            Some((success, error))
        }
        _ => None,
    }
}

/// The plain name of an exported type (`Handle`, not a path or generic).
fn type_name(ty: &Type) -> syn::Result<String> {
    match ty {
        Type::Path(path)
            if path.qself.is_none()
                && path.path.segments.len() == 1
                && path.path.segments[0].arguments.is_empty() =>
        {
            Ok(path.path.segments[0].ident.to_string())
        }
        _ => Err(Error::new(
            ty.span(),
            "expected the plain name of an #[export] type",
        )),
    }
}

/// The TypeScript result type and the expression converting `value` to a `JsValue`.
fn return_conversion(ty: &Type, js_name: &str) -> syn::Result<(String, TokenStream2)> {
    Ok(match value_kind(ty)? {
        ValueKind::Opaque(handle) => {
            if matches!(ty, Type::Reference(_)) {
                return Err(Error::new(ty.span(), "return opaque values as `Arc<T>`"));
            }
            (
                type_name(handle)?,
                quote! {
                    ::core::result::Result::Ok(::wasm_bindgen::JsValue::from(
                        ::std::sync::Arc::unwrap_or_clone(value),
                    ))
                },
            )
        }
        ValueKind::Bytes => (
            "Uint8Array".to_owned(),
            quote! { ::core::result::Result::Ok(crate::wasm::bytes_result(&value)) },
        ),
        ValueKind::Plain => (
            typescript_type(ty, Position::Return)?,
            quote! { crate::wasm::result(&value, #js_name) },
        ),
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Position {
    Parameter,
    Return,
    Nested,
}

/// The TypeScript form of a value serialized by `crate::wasm`.
fn typescript_type(ty: &Type, position: Position) -> syn::Result<String> {
    let unsupported = || {
        Error::new(
            ty.span(),
            "unsupported exported type: use an owned integer, float, bool, String, \
             Option<T>, Vec<T> or another #[export] type",
        )
    };
    let Type::Path(path) = ty else {
        return Err(unsupported());
    };
    if path.qself.is_some() || path.path.segments.len() != 1 {
        return Err(unsupported());
    }
    let segment = &path.path.segments[0];
    let name = segment.ident.to_string();
    let inner = || -> syn::Result<&Type> {
        let PathArguments::AngleBracketed(arguments) = &segment.arguments else {
            return Err(unsupported());
        };
        match arguments.args.first() {
            Some(GenericArgument::Type(inner)) if arguments.args.len() == 1 => Ok(inner),
            _ => Err(unsupported()),
        }
    };
    if !matches!(name.as_str(), "Option" | "Vec") && !segment.arguments.is_empty() {
        return Err(unsupported());
    }
    Ok(match name.as_str() {
        "i8" | "i16" | "i32" | "i64" | "u8" | "u16" | "u32" | "u64" | "f32" | "f64" => {
            "number".to_owned()
        }
        "bool" => "boolean".to_owned(),
        "String" => "string".to_owned(),
        "Option" => {
            let inner = typescript_type(inner()?, Position::Nested)?;
            match position {
                // Absent arguments may be `undefined`; results use `null`.
                Position::Parameter => format!("{inner} | null | undefined"),
                Position::Return => format!("{inner} | null"),
                Position::Nested => format!("({inner} | null)"),
            }
        }
        "Vec" => format!("{}[]", typescript_type(inner()?, Position::Nested)?),
        "Result" | "HashMap" | "BTreeMap" | "Box" | "Rc" | "Arc" | "usize" | "isize" => {
            return Err(unsupported());
        }
        _ => name,
    })
}

/// `UpperCamel` to `lowerCamel`, as serde's `camelCase` renames variants.
fn camel_case_upper(name: &str) -> String {
    let mut characters = name.chars();
    characters
        .next()
        .map(|first| first.to_lowercase().chain(characters).collect())
        .unwrap_or_default()
}

/// Lower camel case, as UniFFI's Kotlin/Swift names and serde's `camelCase`.
fn camel_case(snake: &str) -> String {
    let mut result = String::with_capacity(snake.len());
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
