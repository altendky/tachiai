//! Migrations of the platforms' legacy grant records.

use tachiai_model::legacy::android_grants::*;
use tachiai_model::legacy::desktop_grants::*;
use tachiai_model::legacy::web_grants::*;

crate::functions! {
    migrate_from_android_twitch_grant(bytes plain, plain instance) -> opaque or error;
    migrate_from_android_abema_grant(bytes plain, plain instance) -> opaque or error;
    migrate_from_web_twitch_grant(bytes record, plain instance, plain cleared_generation) -> opaque or error;
    migrate_from_desktop_abema_grant(bytes plain, plain instance) -> opaque or error;
}
