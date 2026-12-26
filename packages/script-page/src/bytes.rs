//! Copies a typed array's bytes out of the engine. The engine's own accessor
//! is unsafe because running script could change the buffer while the slice
//! lives; here no script runs before the copy is made.
#![allow(unsafe_code)]

use rquickjs::TypedArray;

/// The bytes of `array`, or none for a detached one.
pub(crate) fn copy(array: &TypedArray<'_, u8>) -> Option<Vec<u8>> {
    // SAFETY: the slice is copied at once, with no JavaScript run meanwhile.
    unsafe { array.as_bytes() }.map(<[u8]>::to_vec)
}
