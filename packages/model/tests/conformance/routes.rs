//! Saved route profiles: import, restore, the inventory and its migrations.

use tachiai_model::legacy::android_routes::*;
use tachiai_model::legacy::web_routes::*;
use tachiai_model::route::inventory::*;
use tachiai_model::route::*;

crate::functions! {
    admit_route_import(bytes bytes, plain offered) -> opaque or error;
    restore_route(plain kind, bytes configuration) -> opaque or error;
    parsed_route_info(opaque route) -> plain;
    reveal_route_configuration(opaque route) -> plain;
    reveal_route_transport(opaque route) -> plain or error;
    openconnect_route_parts(opaque route) -> plain;
    reveal_openconnect_key(opaque route) -> plain;
    route_kinds() -> plain;
    route_kind_token(plain kind) -> plain;
    route_kind_from_token(plain token) -> plain;
    route_kind_title(plain kind) -> plain;
    route_import_label_text(plain offered) -> plain;
    route_import_help_text(plain offered) -> plain;
    route_import_platform_help_text(plain offered, plain platform) -> plain;
    route_import_failure_text(plain category, plain detail, plain offered) -> plain;
    route_import_kind_refusal_text(bytes bytes, plain offered, plain platform) -> plain;
    route_import_unreadable_text() -> plain;
    route_kind_unavailable_text() -> plain;
    route_inventory_empty() -> opaque;
    route_inventory_from_storage_bytes(bytes bytes) -> opaque or error;
    route_inventory_to_storage_bytes(opaque inventory) -> bytes or error;
    route_inventory_summaries(opaque inventory) -> plain;
    route_inventory_add(opaque inventory, plain id, plain name, opaque route) -> opaque or error;
    route_inventory_remove(opaque inventory, plain id) -> opaque or error;
    route_inventory_route(opaque inventory, plain id) -> opaque or error;
    migrate_from_android_route_inventory(bytes plain) -> opaque or error;
    migrate_from_web_route_inventory(bytes plain) -> opaque or error;
}
