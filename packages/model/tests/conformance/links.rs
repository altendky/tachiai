//! Public links.

use tachiai_model::link::abema::*;
use tachiai_model::link::twitch::*;
use tachiai_model::link::*;

crate::functions! {
    parse_abema_link(plain input) -> plain or error;
    abema_link_title(plain resource) -> plain;
    parse_twitch_input(plain input) -> plain or error;
    link_input(plain input) -> plain;
}
