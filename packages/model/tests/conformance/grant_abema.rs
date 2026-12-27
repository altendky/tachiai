//! ABEMA grant records and bearer decoding.

use tachiai_model::grant::abema::*;

crate::functions! {
    decode_abema_bearer(plain bearer, plain user_id, plain now_ms) -> plain or error;
    abema_grant_empty(plain instance) -> opaque or error;
    abema_grant_from_storage_bytes(bytes bytes, plain instance) -> opaque or error;
    abema_grant_to_storage_bytes(opaque grant) -> bytes or error;
    abema_grant_info(opaque grant) -> plain;
    abema_grant_replace(opaque grant, plain user_id, plain bearer, plain now_ms) -> opaque or error;
    abema_grant_replace_device(opaque grant, plain user_id, plain bearer, plain device_id, plain cookie, plain now_ms) -> opaque or error;
    abema_grant_is_successor(opaque previous, opaque next) -> plain;
    abema_grant_forget(opaque grant) -> opaque;
    reveal_abema_bearer(opaque grant) -> plain;
    reveal_abema_user_id(opaque grant) -> plain;
    reveal_abema_device_id(opaque grant) -> plain;
    reveal_abema_device_cookie(opaque grant) -> plain;
}
