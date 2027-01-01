//! One open Receive screen: its code, one attempt at a time and the cap on
//! wrong codes. There is no wait between tries; the cap and a new code after
//! each wrong one are the limit.

use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};

use rand_chacha::ChaCha20Rng;
use rand_chacha::rand_core::{RngCore, SeedableRng};

use super::RouteTransferError;
use super::code::{CODE_RANDOM_BYTES, route_transfer_code_generate};
use super::session::{AttemptEnd, RouteTransferRole, RouteTransferSession, SEED_BYTES, start};
use crate::export;

/// The wrong codes one Receive allows before it stops listening.
pub(super) const MAX_WRONG_CODES: i32 = 5;

/// Where a Receive is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteTransferReceivePhase {
    /// Showing a code and listening.
    Listening,
    /// Too many wrong codes: stop listening and show "Too many wrong codes.
    /// Select Receive from another device to try again."
    Exhausted,
    /// A configuration arrived: reveal it from its session.
    Done,
    /// The host closed the Receive.
    Closed,
}

/// A Receive's phase and what its screen shows.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteTransferReceiveState {
    pub phase: RouteTransferReceivePhase,
    /// A connection is being checked: refuse any other until its attempt
    /// ends ([`route_transfer_receive_accepts`]).
    pub checking: bool,
    /// The last try's code did not match and the code shown is new: show
    /// "The code didn't match. Use the new code below." until the next try.
    pub code_mismatched: bool,
    /// The wrong codes so far, at most
    /// [`RouteTransferLimits::max_wrong_codes`](super::RouteTransferLimits).
    pub wrong_codes: i32,
}

/// One open Receive screen. It holds the code and its random generator, so
/// it prints no fields. A clone (which a binding may make to hand the
/// handle over by value) continues the same Receive.
#[export(opaque)]
#[derive(Clone)]
pub struct RouteTransferReceive {
    state: Arc<Mutex<Receive>>,
}

impl fmt::Debug for RouteTransferReceive {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RouteTransferReceive")
            .finish_non_exhaustive()
    }
}

struct Receive {
    random: ChaCha20Rng,
    phase: RouteTransferReceivePhase,
    /// The code shown while listening.
    code: Option<String>,
    /// The attempt being checked.
    live: Option<RouteTransferSession>,
    code_mismatched: bool,
    wrong_codes: i32,
}

/// Opens a Receive from
/// [`RouteTransferLimits::seed_bytes`](super::RouteTransferLimits) fresh
/// random bytes from the host, which give its codes and its sessions'
/// seeds. It shows its first code at once. Refused for a seed of another
/// length.
#[export]
pub fn route_transfer_receive_start(
    seed: Vec<u8>,
) -> Result<Arc<RouteTransferReceive>, RouteTransferError> {
    let seed = <[u8; SEED_BYTES]>::try_from(seed).map_err(|_| RouteTransferError::Refused)?;
    let mut receive = Receive {
        random: ChaCha20Rng::from_seed(seed),
        phase: RouteTransferReceivePhase::Listening,
        code: None,
        live: None,
        code_mismatched: false,
        wrong_codes: 0,
    };
    receive.new_code();
    Ok(Arc::new(RouteTransferReceive {
        state: Arc::new(Mutex::new(receive)),
    }))
}

/// The code to show, in upper case, and for the QR text
/// ([`route_transfer_qr_text`](super::route_transfer_qr_text)). It is a
/// one-time password: never log it. Closed once the Receive stopped
/// listening.
#[export]
pub fn reveal_route_transfer_code(
    receive: &RouteTransferReceive,
) -> Result<String, RouteTransferError> {
    receive
        .lock()
        .code
        .clone()
        .ok_or(RouteTransferError::Closed)
}

/// A Receive's phase and what its screen shows.
#[export]
pub fn route_transfer_receive_state(receive: &RouteTransferReceive) -> RouteTransferReceiveState {
    receive.lock().state()
}

/// Whether the host accepts an incoming connection now: only while
/// listening and no other connection is being checked. Close any other
/// connection at once.
#[export]
pub fn route_transfer_receive_accepts(receive: &RouteTransferReceive) -> bool {
    receive.lock().accepts()
}

/// The session for an accepted connection, under the current code. Refused
/// while another attempt is being checked; closed once the Receive stopped
/// listening. End it with [`route_transfer_receive_end`] however it ends.
#[export]
pub fn route_transfer_receive_session(
    receive: &RouteTransferReceive,
) -> Result<Arc<RouteTransferSession>, RouteTransferError> {
    let mut receive = receive.lock();
    if receive.phase != RouteTransferReceivePhase::Listening {
        return Err(RouteTransferError::Closed);
    }
    if receive.live.is_some() {
        return Err(RouteTransferError::Refused);
    }
    let code = receive.code.clone().ok_or(RouteTransferError::Closed)?;
    let mut seed = [0; SEED_BYTES];
    receive.random.fill_bytes(&mut seed);
    let session = start(RouteTransferRole::Receiver, &code, None, &seed)?;
    receive.live = Some(RouteTransferSession::clone(&session));
    receive.code_mismatched = false;
    Ok(session)
}

/// Records how the attempt being checked ended, whatever ended it: its
/// configuration received, the code mismatched, a message refused, the
/// connection lost or a step timed out. An attempt whose key exchange
/// completed and that received nothing is a wrong code: the Receive shows a
/// new code at once, or after the fifth stops listening. One that ended
/// before the exchange keeps the code. A received configuration stays in
/// its session for [`reveal_route_transfer_configuration`](super::reveal_route_transfer_configuration);
/// every other session closes. Refused for a session that is not this
/// Receive's attempt being checked.
#[export]
pub fn route_transfer_receive_end(
    receive: &RouteTransferReceive,
    session: &RouteTransferSession,
) -> Result<RouteTransferReceiveState, RouteTransferError> {
    let mut receive = receive.lock();
    if !receive.live.as_ref().is_some_and(|live| live.same(session)) {
        return Err(RouteTransferError::Refused);
    }
    receive.live = None;
    match session.end() {
        AttemptEnd::Received => {
            receive.phase = RouteTransferReceivePhase::Done;
            receive.code = None;
        }
        AttemptEnd::WrongCode => {
            receive.wrong_codes += 1;
            if receive.wrong_codes >= MAX_WRONG_CODES {
                receive.phase = RouteTransferReceivePhase::Exhausted;
                receive.code = None;
            } else {
                receive.new_code();
                receive.code_mismatched = true;
            }
        }
        AttemptEnd::Untested => {}
    }
    Ok(receive.state())
}

/// A new code when the current one has been shown for
/// [`RouteTransferLimits::code_life_ms`](super::RouteTransferLimits); not a
/// wrong code. Refused while an attempt is being checked; closed once the
/// Receive stopped listening.
#[export]
pub fn route_transfer_receive_renew_code(
    receive: &RouteTransferReceive,
) -> Result<RouteTransferReceiveState, RouteTransferError> {
    let mut receive = receive.lock();
    if receive.phase != RouteTransferReceivePhase::Listening {
        return Err(RouteTransferError::Closed);
    }
    if receive.live.is_some() {
        return Err(RouteTransferError::Refused);
    }
    receive.new_code();
    receive.code_mismatched = false;
    Ok(receive.state())
}

/// Closes the Receive (cancelled or the screen left): drops its code and
/// closes the attempt being checked. A finished Receive stays as it is.
#[export]
pub fn route_transfer_receive_close(receive: &RouteTransferReceive) -> RouteTransferReceiveState {
    let mut receive = receive.lock();
    if let Some(live) = receive.live.take() {
        super::route_transfer_session_close(&live);
    }
    if receive.phase == RouteTransferReceivePhase::Listening {
        receive.phase = RouteTransferReceivePhase::Closed;
    }
    receive.code = None;
    receive.state()
}

impl RouteTransferReceive {
    fn lock(&self) -> MutexGuard<'_, Receive> {
        // A panic while held leaves no partial step to protect; keep serving.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Receive {
    fn state(&self) -> RouteTransferReceiveState {
        RouteTransferReceiveState {
            phase: self.phase,
            checking: self.live.is_some(),
            code_mismatched: self.code_mismatched,
            wrong_codes: self.wrong_codes,
        }
    }

    fn accepts(&self) -> bool {
        self.phase == RouteTransferReceivePhase::Listening && self.live.is_none()
    }

    /// Replaces the code with a different one.
    fn new_code(&mut self) {
        loop {
            let mut random = [0; CODE_RANDOM_BYTES];
            self.random.fill_bytes(&mut random);
            if let Some(code) = route_transfer_code_generate(random.to_vec())
                && self.code.as_ref() != Some(&code)
            {
                self.code = Some(code);
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::*;
    use super::*;

    const CONFIGURATION: &str = "[Interface]\nPrivateKey = CANARY-key=\n";

    fn receive() -> Arc<RouteTransferReceive> {
        route_transfer_receive_start(vec![7; SEED_BYTES]).unwrap()
    }

    fn code(receive: &RouteTransferReceive) -> String {
        reveal_route_transfer_code(receive).unwrap()
    }

    /// One sender's attempt with `code` against the Receive, as far as a
    /// sender goes; returns how the Receive recorded it.
    fn attempt(receive: &RouteTransferReceive, code: &str) -> RouteTransferReceiveState {
        assert!(route_transfer_receive_accepts(receive));
        let session = route_transfer_receive_session(receive).unwrap();
        assert!(!route_transfer_receive_accepts(receive));
        let sender =
            route_transfer_sender_start(code.into(), CONFIGURATION.into(), vec![1; SEED_BYTES])
                .unwrap();
        let sender_first = route_transfer_session_next(&sender).unwrap();
        let receiver_first = route_transfer_session_next(&session).unwrap();
        route_transfer_session_receive(&sender, receiver_first).unwrap();
        route_transfer_session_receive(&session, sender_first).unwrap();
        let confirmation = route_transfer_session_next(&session).unwrap();
        if route_transfer_session_receive(&sender, confirmation).unwrap()
            == RouteTransferProgress::Reply
        {
            let sealed = route_transfer_session_next(&sender).unwrap();
            route_transfer_session_receive(&session, sealed).unwrap();
            let acknowledgement = route_transfer_session_next(&session).unwrap();
            route_transfer_session_receive(&sender, acknowledgement).unwrap();
        }
        // A sender that found a mismatch just stops: the connection ends.
        route_transfer_receive_end(receive, &session).unwrap()
    }

    #[test]
    fn the_right_code_is_done() {
        let receive = receive();
        let shown = code(&receive);
        let session = {
            let session = route_transfer_receive_session(&receive).unwrap();
            let sender = route_transfer_sender_start(
                shown.to_lowercase(),
                CONFIGURATION.into(),
                vec![1; SEED_BYTES],
            )
            .unwrap();
            let sender_first = route_transfer_session_next(&sender).unwrap();
            route_transfer_session_receive(&sender, route_transfer_session_next(&session).unwrap())
                .unwrap();
            route_transfer_session_receive(&session, sender_first).unwrap();
            route_transfer_session_receive(&sender, route_transfer_session_next(&session).unwrap())
                .unwrap();
            assert_eq!(
                route_transfer_session_receive(
                    &session,
                    route_transfer_session_next(&sender).unwrap()
                ),
                Ok(RouteTransferProgress::Received)
            );
            route_transfer_session_next(&session).unwrap();
            session
        };
        assert_eq!(
            route_transfer_receive_end(&receive, &session),
            Ok(RouteTransferReceiveState {
                phase: RouteTransferReceivePhase::Done,
                checking: false,
                code_mismatched: false,
                wrong_codes: 0,
            })
        );
        assert_eq!(
            reveal_route_transfer_configuration(&session),
            Ok(CONFIGURATION.to_owned())
        );
        assert!(!route_transfer_receive_accepts(&receive));
        assert_eq!(
            reveal_route_transfer_code(&receive),
            Err(RouteTransferError::Closed)
        );
        assert_eq!(
            route_transfer_receive_session(&receive).map(|_| ()),
            Err(RouteTransferError::Closed)
        );
    }

    #[test]
    fn each_wrong_code_brings_a_new_code_until_five() {
        let receive = receive();
        let mut previous = code(&receive);
        for wrong in 1..MAX_WRONG_CODES {
            let guess = if previous == "2222" { "3333" } else { "2222" };
            let state = attempt(&receive, guess);
            assert_eq!(
                state,
                RouteTransferReceiveState {
                    phase: RouteTransferReceivePhase::Listening,
                    checking: false,
                    code_mismatched: true,
                    wrong_codes: wrong,
                }
            );
            let shown = code(&receive);
            assert_ne!(shown, previous);
            previous = shown;
        }
        // No wait: the next try is accepted at once, and the fifth wrong code
        // ends the Receive.
        let state = attempt(&receive, if previous == "2222" { "3333" } else { "2222" });
        assert_eq!(
            state,
            RouteTransferReceiveState {
                phase: RouteTransferReceivePhase::Exhausted,
                checking: false,
                code_mismatched: false,
                wrong_codes: MAX_WRONG_CODES,
            }
        );
        assert!(!route_transfer_receive_accepts(&receive));
        assert_eq!(
            reveal_route_transfer_code(&receive),
            Err(RouteTransferError::Closed)
        );
        assert_eq!(
            route_transfer_receive_session(&receive).map(|_| ()),
            Err(RouteTransferError::Closed)
        );
        assert_eq!(
            route_transfer_receive_renew_code(&receive),
            Err(RouteTransferError::Closed)
        );
    }

    #[test]
    fn the_right_code_after_wrong_ones_is_done() {
        let receive = receive();
        attempt(
            &receive,
            if code(&receive) == "2222" {
                "3333"
            } else {
                "2222"
            },
        );
        let state = attempt(&receive, &code(&receive));
        assert_eq!(state.phase, RouteTransferReceivePhase::Done);
        assert_eq!(state.wrong_codes, 1);
    }

    #[test]
    fn the_mismatch_note_clears_at_the_next_try() {
        let receive = receive();
        attempt(
            &receive,
            if code(&receive) == "2222" {
                "3333"
            } else {
                "2222"
            },
        );
        assert!(route_transfer_receive_state(&receive).code_mismatched);
        let session = route_transfer_receive_session(&receive).unwrap();
        assert!(!route_transfer_receive_state(&receive).code_mismatched);
        route_transfer_receive_end(&receive, &session).unwrap();
    }

    #[test]
    fn one_connection_is_checked_at_a_time() {
        let receive = receive();
        let session = route_transfer_receive_session(&receive).unwrap();
        assert!(!route_transfer_receive_accepts(&receive));
        assert!(route_transfer_receive_state(&receive).checking);
        assert_eq!(
            route_transfer_receive_session(&receive).map(|_| ()),
            Err(RouteTransferError::Refused)
        );
        assert_eq!(
            route_transfer_receive_renew_code(&receive),
            Err(RouteTransferError::Refused)
        );
        // Another Receive's session is not this one's attempt.
        let other = super::super::route_transfer_receive_start(vec![8; SEED_BYTES]).unwrap();
        let foreign = route_transfer_receive_session(&other).unwrap();
        assert_eq!(
            route_transfer_receive_end(&receive, &foreign),
            Err(RouteTransferError::Refused)
        );
        // An attempt that ended before the key exchange keeps the code.
        let shown = code(&receive);
        assert_eq!(
            route_transfer_receive_end(&receive, &session),
            Ok(RouteTransferReceiveState {
                phase: RouteTransferReceivePhase::Listening,
                checking: false,
                code_mismatched: false,
                wrong_codes: 0,
            })
        );
        assert_eq!(code(&receive), shown);
        assert!(route_transfer_receive_accepts(&receive));
        assert_eq!(
            route_transfer_session_state(&session).phase,
            RouteTransferPhase::Closed
        );
        // Ending it twice is refused.
        assert_eq!(
            route_transfer_receive_end(&receive, &session),
            Err(RouteTransferError::Refused)
        );
    }

    #[test]
    fn an_attempt_lost_after_the_exchange_is_a_wrong_code() {
        // The sender learned enough to test the code, then went away.
        let receive = receive();
        let shown = code(&receive);
        let session = route_transfer_receive_session(&receive).unwrap();
        let sender =
            route_transfer_sender_start("2222".into(), String::new(), vec![1; SEED_BYTES]).unwrap();
        route_transfer_session_next(&session).unwrap();
        route_transfer_session_receive(&session, route_transfer_session_next(&sender).unwrap())
            .unwrap();
        let state = route_transfer_receive_end(&receive, &session).unwrap();
        assert_eq!(state.wrong_codes, 1);
        assert!(state.code_mismatched);
        assert_ne!(code(&receive), shown);
    }

    #[test]
    fn renewing_and_closing() {
        let receive = receive();
        let shown = code(&receive);
        let state = route_transfer_receive_renew_code(&receive).unwrap();
        assert_eq!(state.wrong_codes, 0);
        assert_ne!(code(&receive), shown);
        let session = route_transfer_receive_session(&receive).unwrap();
        assert_eq!(
            route_transfer_receive_close(&receive),
            RouteTransferReceiveState {
                phase: RouteTransferReceivePhase::Closed,
                checking: false,
                code_mismatched: false,
                wrong_codes: 0,
            }
        );
        assert_eq!(
            route_transfer_session_state(&session).phase,
            RouteTransferPhase::Closed
        );
        assert_eq!(
            reveal_route_transfer_code(&receive),
            Err(RouteTransferError::Closed)
        );
        assert!(!route_transfer_receive_accepts(&receive));
    }

    #[test]
    fn seeds_are_checked_and_reproduce_codes() {
        assert_eq!(
            route_transfer_receive_start(vec![7; 31]).map(|_| ()),
            Err(RouteTransferError::Refused)
        );
        assert_eq!(code(&receive()), code(&receive()));
        let other = route_transfer_receive_start(vec![9; SEED_BYTES]).unwrap();
        assert_eq!(normalized_len(&code(&other)), 4);
        assert_eq!(format!("{:?}", receive()), "RouteTransferReceive { .. }");
    }

    fn normalized_len(code: &str) -> usize {
        route_transfer_code_normalize(code.into()).map_or(0, |code| code.len())
    }
}
