//! Provider responses: what a provider's answer says, as neutral records
//! (#991). Ported from Android's provider adapters.
//!
//! Parsing and the catalog adapters' request rules only (the URLs they
//! request, what an answer's status means for the request, paging and the
//! checks of a page against its request). Hosts make the request, own its route, credentials, budget
//! and cancellation, and pass the answer's status and body (and, where a
//! rule needs one, a header or the clock). Each provider's knowledge stays in
//! its own module; nothing here is used by the generic engines. Results carry
//! only public metadata: no token, cookie or account secret is read from a
//! body, and errors never carry a value from it.

mod abema;
mod access_probe;
mod browser;
mod catalog;
mod external;
pub(crate) mod json;
mod redirect;
mod route_hosts;
mod scrub;
mod strict;
mod text;
pub(crate) mod time;
mod twitch;
pub(crate) mod url;
pub(crate) mod xml;

pub use abema::*;
pub use access_probe::*;
pub use browser::*;
pub use catalog::*;
pub use external::*;
pub use redirect::*;
pub use route_hosts::*;
pub use scrub::*;
pub use text::kotlin_space;
pub use twitch::*;
