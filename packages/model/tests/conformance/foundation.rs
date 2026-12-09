//! Limits, text and identifiers.

use tachiai_model::id::*;
use tachiai_model::limits::*;
use tachiai_model::text::*;

crate::functions! {
    model_limits() -> plain;
    document_byte_limits() -> plain;
    utf16_length(plain value) -> plain;
    text_problem(plain value, plain max) -> plain;
    is_canonical_uuid(plain value) -> plain;
}
