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
//! The generated code refers to `crate::wasm`, so this macro is only for use
//! inside `tachiai-core`.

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
    if !attribute.is_empty() {
        return Error::new(Span::call_site(), "#[export] takes no arguments")
            .to_compile_error()
            .into();
    }
    let result = match parse_macro_input!(item as Item) {
        Item::Struct(item) => export_struct(item),
        Item::Enum(item) => export_enum(item),
        Item::Fn(item) => export_fn(item),
        other => Err(Error::new(
            other.span(),
            "#[export] applies to a struct, enum or function",
        )),
    };
    result.unwrap_or_else(Error::into_compile_error).into()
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

fn export_enum(item: ItemEnum) -> syn::Result<TokenStream2> {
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
    let representation = if fieldless {
        quote! { #[serde(rename_all = "camelCase")] }
    } else {
        quote! { #[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")] }
    };
    Ok(quote! {
        #[derive(::serde::Serialize, ::serde::Deserialize)]
        #representation
        #[cfg_attr(feature = "uniffi", derive(::uniffi::Enum))]
        #[cfg_attr(feature = "wasm", derive(::tsify::Tsify), tsify(missing_as_null, hashmap_as_object))]
        #item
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
        let typescript = typescript_type(&typed.ty, Position::Parameter)?;
        parameters.push(quote! {
            #[wasm_bindgen(unchecked_param_type = #typescript)] #identifier: ::wasm_bindgen::JsValue
        });
        conversions.push(quote! {
            let #identifier = crate::wasm::argument(#identifier, #js_name, #js_parameter)?;
        });
        arguments.push(identifier);
    }
    let return_type = match &signature.output {
        ReturnType::Default => "void".to_owned(),
        ReturnType::Type(_, output) => typescript_type(output, Position::Return)?,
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
                crate::wasm::result(&#name(#(#arguments),*), #js_name)
            }
        };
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
