//! Sending a route to another device (#2041, design in
//! `docs/src/project/route-transfer.md`): the four-character code, the QR
//! text, the framing of the messages and the exchange itself, a symmetric
//! SPAKE2 key exchange with the code as the password, key confirmation and
//! the sealed configuration and acknowledgement, and the receiving screen's
//! cap of five wrong codes.
//!
//! The host opens the socket, advertises or browses the service, keeps the
//! timers and shows the screens; it supplies every random byte, so the core
//! needs no system randomness. The code, the keys and the configuration are
//! never logged: the session is an opaque handle that prints no fields, and
//! only [`reveal_route_transfer_configuration`] returns the configuration.

use crate::export;

mod code;
mod frame;
mod receive;
mod session;

pub use code::*;
pub use frame::*;
pub use receive::*;
pub use session::*;

/// How long a code is good for when no transfer uses it.
const CODE_LIFE_MS: i64 = 10 * 60_000;
/// The wait for each step once connected.
const STEP_TIMEOUT_MS: i64 = 15_000;
/// The longest message a frame carries.
pub(crate) const MESSAGE_MAX_BYTES: usize = 64 * 1024;
/// The DNS-SD service type a receiver advertises.
const SERVICE_TYPE: &str = "_tachiai-route._tcp";

/// The exchange's limits, for the host's timers and checks.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteTransferLimits {
    /// How long a receiver keeps one code when no transfer uses it; it then
    /// shows a new one. A code is also good for one attempt only.
    pub code_life_ms: i64,
    /// The wait for each message once connected (and for the connection).
    pub step_timeout_ms: i64,
    /// The longest message in one frame, after its 4-byte length.
    pub message_max_bytes: i32,
    /// The longest configuration a sender can send, in UTF-8 bytes.
    pub configuration_max_bytes: i32,
    /// The wrong codes one Receive allows: after the last it stops
    /// listening. There is no wait between tries.
    pub max_wrong_codes: i32,
    /// The random bytes a session or a Receive starts from.
    pub seed_bytes: i32,
    /// The random bytes to offer [`route_transfer_code_generate`]: enough
    /// that running out is practically impossible.
    pub code_random_bytes: i32,
}

/// The exchange's limits.
#[export]
pub fn route_transfer_limits() -> RouteTransferLimits {
    let count = |value: usize| i32::try_from(value).unwrap_or(i32::MAX);
    RouteTransferLimits {
        code_life_ms: CODE_LIFE_MS,
        step_timeout_ms: STEP_TIMEOUT_MS,
        message_max_bytes: count(MESSAGE_MAX_BYTES),
        configuration_max_bytes: count(session::CONFIGURATION_MAX_BYTES),
        max_wrong_codes: receive::MAX_WRONG_CODES,
        seed_bytes: count(session::SEED_BYTES),
        code_random_bytes: count(code::CODE_RANDOM_BYTES),
    }
}

/// How a receiver is found on the local network.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteTransferDiscovery {
    /// The DNS-SD service type, advertised over multicast DNS with a random
    /// instance name and no TXT data that depends on the code.
    pub service_type: String,
}

/// How a receiver is found on the local network.
#[export]
pub fn route_transfer_discovery() -> RouteTransferDiscovery {
    RouteTransferDiscovery {
        service_type: SERVICE_TYPE.to_owned(),
    }
}

/// Why a route transfer call refused. Neither variant carries a value of its
/// input.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteTransferError {
    /// An argument the call cannot use: a code that is not one, a seed of the
    /// wrong length, or a configuration or message too long for a frame.
    Refused,
    /// The session is over: it already ended, was called out of order or got
    /// a message that is not the one it expected. The connection closes; a
    /// new attempt starts a new session.
    Closed,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_follow_the_design() {
        assert_eq!(
            route_transfer_limits(),
            RouteTransferLimits {
                code_life_ms: 600_000,
                step_timeout_ms: 15_000,
                message_max_bytes: 65_536,
                configuration_max_bytes: 65_488,
                max_wrong_codes: 5,
                seed_bytes: 32,
                code_random_bytes: 16,
            }
        );
        assert_eq!(
            route_transfer_discovery().service_type,
            "_tachiai-route._tcp"
        );
    }
}
