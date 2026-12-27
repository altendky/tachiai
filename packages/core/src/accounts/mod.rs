//! Account schedules: when saved provider grants are renewed, validated or
//! refreshed, how device authorization paces its polls, and what each
//! provider answer or attempt result means (#991 phase 3). Ported from
//! Android's ABEMA renewal and Twitch account code.
//!
//! Decisions only. Hosts own the clocks, timers, jobs, browsers, HTTP,
//! storage and encryption, and carry out the returned plans. No token,
//! cookie, device code or account identifier enters these functions: hosts
//! pass the metadata a decision needs (lifetimes, status codes, error codes,
//! timestamps, and whether a secret is well formed).

mod abema;
mod abema_admission;
mod abema_device_sign_in;
mod abema_ledger;
mod abema_playback;
mod abema_profiles;
mod abema_readiness;
mod abema_session;
mod abema_viewer_startup;
mod device_sign_in;
mod twitch;
mod twitch_device;
mod twitch_requests;
mod twitch_section;
mod twitch_session;
mod twitch_sign_in;
mod twitch_upkeep;

pub use abema::*;
pub use abema_admission::*;
pub use abema_device_sign_in::*;
pub use abema_ledger::*;
pub use abema_playback::*;
pub use abema_profiles::*;
pub use abema_readiness::*;
pub use abema_session::*;
pub use abema_viewer_startup::*;
pub use twitch::*;
pub(crate) use twitch::{CATALOG_SCOPE, SMART_TV_CLIENT_ID};
pub use twitch_device::*;
pub use twitch_requests::*;
pub use twitch_section::*;
pub use twitch_session::*;
pub use twitch_sign_in::*;
pub use twitch_upkeep::*;
