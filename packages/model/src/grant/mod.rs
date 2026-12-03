//! Account grant records. Both hold secrets, so both are opaque handles in
//! the bindings and serialize only to storage bytes.

pub mod abema;
pub mod twitch;
