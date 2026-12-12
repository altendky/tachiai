//! Services and resource identity.

use tachiai_model::resource::*;

crate::functions! {
    resource_problem(plain resource) -> plain;
    playback_kind(plain resource) -> plain;
    service_from_token(plain token) -> plain;
    is_resource_kind(plain value) -> plain;
    is_resource_identity(plain value) -> plain;
}
