//! One attempt to send or receive a route configuration: the key exchange,
//! the confirmations, the sealed configuration and the acknowledgement.
//!
//! 1. Both sides send `TACHIAI-ROUTE`, version 1 and a symmetric SPAKE2
//!    message over Ed25519, with the code as the password and
//!    `tachiai route transfer 1` as the identity.
//! 2. HKDF-SHA256, salted with the transcript (the sender's first message,
//!    then the receiver's), derives a confirmation key and an encryption key
//!    for each direction from the shared secret.
//! 3. The receiver sends the HMAC-SHA256 of the transcript under its
//!    confirmation key. A sender that finds it wrong reports that the code
//!    did not match and sends nothing more.
//! 4. The sender sends its own confirmation, then the configuration sealed
//!    with ChaCha20-Poly1305 under its encryption key (nonce zero, the
//!    transcript as associated data; each key seals one message). A
//!    receiver that finds either wrong ends the attempt.
//! 5. The receiver sends an empty message sealed under its encryption key as
//!    the acknowledgement, and the sender reports the route sent.

use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};

use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit as _, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand_chacha::ChaCha20Rng;
use rand_chacha::rand_core::SeedableRng;
use sha2::Sha256;
use spake2::{Ed25519Group, Identity, Password, Spake2};

use super::code::normalized;
use super::{MESSAGE_MAX_BYTES, RouteTransferError};
use crate::export;

/// The start of each side's first message.
const MAGIC: &[u8] = b"TACHIAI-ROUTE";
/// The protocol version after the magic.
const VERSION: u8 = 1;
/// The SPAKE2 identity both sides use.
const IDENTITY: &[u8] = b"tachiai route transfer 1";
/// A symmetric SPAKE2 message over Ed25519: a side byte and a point.
const SPAKE2_BYTES: usize = 33;
/// A first message: the magic, the version and the SPAKE2 message.
const FIRST_BYTES: usize = MAGIC.len() + 1 + SPAKE2_BYTES;
/// An HMAC-SHA256 confirmation.
const CONFIRMATION_BYTES: usize = 32;
/// ChaCha20-Poly1305's tag.
const TAG_BYTES: usize = 16;
/// The random bytes a session starts from: a ChaCha20 generator's seed.
pub(super) const SEED_BYTES: usize = 32;
/// The longest configuration whose message fits a frame.
pub(super) const CONFIGURATION_MAX_BYTES: usize =
    MESSAGE_MAX_BYTES - CONFIRMATION_BYTES - TAG_BYTES;

/// The HKDF labels of the four keys.
const SENDER_CONFIRMATION: &[u8] = b"tachiai route transfer 1 sender confirmation";
const RECEIVER_CONFIRMATION: &[u8] = b"tachiai route transfer 1 receiver confirmation";
const SENDER_ENCRYPTION: &[u8] = b"tachiai route transfer 1 sender encryption";
const RECEIVER_ENCRYPTION: &[u8] = b"tachiai route transfer 1 receiver encryption";

/// Which side of a transfer a session is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteTransferRole {
    /// Sends a configuration: connects to the receiver.
    Sender,
    /// Shows the code and receives a configuration: listens.
    Receiver,
}

/// Where a session is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteTransferPhase {
    /// Waiting for the other side's key exchange message.
    Exchanging,
    /// The sender waits for the receiver's confirmation; the receiver waits
    /// for the sender's confirmation and the configuration.
    Confirming,
    /// The sender sent the configuration and waits for the acknowledgement.
    Acknowledging,
    /// The receiver opened the configuration
    /// ([`reveal_route_transfer_configuration`]).
    Received,
    /// The receiver acknowledged the configuration.
    Sent,
    /// The codes differ; the attempt is over.
    CodeMismatch,
    /// The attempt ended otherwise: an out-of-order call, a message that was
    /// not the expected one, or the host closed it.
    Closed,
}

/// A session's role and phase, and whether a message waits for
/// [`route_transfer_session_next`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteTransferSessionState {
    pub role: RouteTransferRole,
    pub phase: RouteTransferPhase,
    pub outgoing: bool,
}

/// What a received message means for the host.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteTransferProgress {
    /// Send the message [`route_transfer_session_next`] gives, then wait for
    /// the next one.
    Reply,
    /// Wait for the next message.
    Wait,
    /// The codes differ: the attempt is over. A sender says "The code didn't
    /// match"; a receiver shows a new code.
    CodeMismatch,
    /// The receiver has the configuration: send the acknowledgement
    /// [`route_transfer_session_next`] gives and open the import preview
    /// with [`reveal_route_transfer_configuration`].
    Received,
    /// The receiver acknowledged the configuration: the sender says "Sent."
    Sent,
}

/// One attempt to send or receive a configuration. It holds the code's key
/// exchange, the derived keys and the configuration, so it prints no
/// fields. A clone (which a binding may make to hand the handle over by
/// value) continues the same session.
#[export(opaque)]
#[derive(Clone)]
pub struct RouteTransferSession {
    state: Arc<Mutex<Session>>,
}

impl fmt::Debug for RouteTransferSession {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RouteTransferSession")
            .finish_non_exhaustive()
    }
}

pub(super) struct Session {
    role: RouteTransferRole,
    /// The message the host has not taken yet.
    outgoing: Option<Vec<u8>>,
    phase: Phase,
    /// The key exchange completed, so the other side could test the code
    /// against the receiver's confirmation: an attempt that then fails
    /// costs the receiver a wrong code.
    tested: bool,
}

enum Phase {
    Exchanging {
        spake: Spake2<Ed25519Group>,
        /// This side's first message, for the transcript.
        own: Vec<u8>,
        /// The sender's configuration.
        configuration: Option<String>,
    },
    Confirming {
        keys: Keys,
        configuration: Option<String>,
    },
    Acknowledging {
        keys: Keys,
    },
    Received {
        configuration: String,
    },
    Sent,
    CodeMismatch,
    Closed,
}

struct Keys {
    transcript: Vec<u8>,
    sender_confirmation: [u8; 32],
    receiver_confirmation: [u8; 32],
    sender_encryption: [u8; 32],
    receiver_encryption: [u8; 32],
}

/// A sender's session for one attempt: the typed or scanned code (any form
/// [`route_transfer_code_normalize`](super::route_transfer_code_normalize)
/// accepts), the configuration text exactly as given and
/// [`RouteTransferLimits::seed_bytes`](super::RouteTransferLimits) fresh
/// random bytes from the host. Its first message waits for
/// [`route_transfer_session_next`]. Refused for a code that is not one, a
/// seed of another length or a configuration longer than
/// [`RouteTransferLimits::configuration_max_bytes`](super::RouteTransferLimits).
#[export]
pub fn route_transfer_sender_start(
    code: String,
    configuration: String,
    seed: Vec<u8>,
) -> Result<Arc<RouteTransferSession>, RouteTransferError> {
    if configuration.len() > CONFIGURATION_MAX_BYTES {
        return Err(RouteTransferError::Refused);
    }
    start(RouteTransferRole::Sender, &code, Some(configuration), &seed)
}

pub(super) fn start(
    role: RouteTransferRole,
    code: &str,
    configuration: Option<String>,
    seed: &[u8],
) -> Result<Arc<RouteTransferSession>, RouteTransferError> {
    let code = normalized(code).ok_or(RouteTransferError::Refused)?;
    let seed = <[u8; SEED_BYTES]>::try_from(seed).map_err(|_| RouteTransferError::Refused)?;
    let (spake, message) = Spake2::<Ed25519Group>::start_symmetric_with_rng(
        &Password::new(code.as_bytes()),
        &Identity::new(IDENTITY),
        ChaCha20Rng::from_seed(seed),
    );
    let mut own = Vec::with_capacity(FIRST_BYTES);
    own.extend_from_slice(MAGIC);
    own.push(VERSION);
    own.extend_from_slice(&message);
    Ok(Arc::new(RouteTransferSession {
        state: Arc::new(Mutex::new(Session {
            role,
            outgoing: Some(own.clone()),
            tested: false,
            phase: Phase::Exchanging {
                spake,
                own,
                configuration,
            },
        })),
    }))
}

/// Takes the message waiting to be sent: the first message after the start,
/// then each reply a [`RouteTransferProgress`] asks for. The host frames it
/// with [`route_transfer_frame`](super::route_transfer_frame). When no
/// message waits the session closes.
#[export]
pub fn route_transfer_session_next(
    session: &RouteTransferSession,
) -> Result<Vec<u8>, RouteTransferError> {
    let mut state = session.lock();
    match state.outgoing.take() {
        Some(message) => Ok(message),
        None => Err(state.close()),
    }
}

/// Reads one message from the other side (a frame's contents). Take the
/// waiting message with [`route_transfer_session_next`] first. A message out
/// of order or not of the expected form, or any call after the attempt
/// ended, closes the session.
#[export]
pub fn route_transfer_session_receive(
    session: &RouteTransferSession,
    message: Vec<u8>,
) -> Result<RouteTransferProgress, RouteTransferError> {
    let mut state = session.lock();
    if state.outgoing.is_some() || message.len() > MESSAGE_MAX_BYTES {
        return Err(state.close());
    }
    let role = state.role;
    let phase = std::mem::replace(&mut state.phase, Phase::Closed);
    let step = match phase {
        Phase::Exchanging {
            spake,
            own,
            configuration,
        } => exchanged(role, spake, &own, &message, configuration),
        Phase::Confirming {
            keys,
            configuration: Some(configuration),
        } if role == RouteTransferRole::Sender => confirmed(keys, &message, &configuration),
        Phase::Confirming {
            keys,
            configuration: None,
        } if role == RouteTransferRole::Receiver => opened(&keys, &message),
        Phase::Acknowledging { keys } => acknowledged(&keys, &message),
        _ => None,
    };
    match step {
        Some(Step {
            phase,
            outgoing,
            progress,
        }) => {
            state.phase = phase;
            state.tested |= matches!(state.phase, Phase::Confirming { .. });
            state.outgoing = outgoing;
            Ok(progress)
        }
        None => Err(state.close()),
    }
}

/// A session's role and phase, and whether a message waits to be sent.
#[export]
pub fn route_transfer_session_state(session: &RouteTransferSession) -> RouteTransferSessionState {
    let state = session.lock();
    RouteTransferSessionState {
        role: state.role,
        phase: match state.phase {
            Phase::Exchanging { .. } => RouteTransferPhase::Exchanging,
            Phase::Confirming { .. } => RouteTransferPhase::Confirming,
            Phase::Acknowledging { .. } => RouteTransferPhase::Acknowledging,
            Phase::Received { .. } => RouteTransferPhase::Received,
            Phase::Sent => RouteTransferPhase::Sent,
            Phase::CodeMismatch => RouteTransferPhase::CodeMismatch,
            Phase::Closed => RouteTransferPhase::Closed,
        },
        outgoing: state.outgoing.is_some(),
    }
}

/// Ends the attempt (cancelled, timed out or the connection lost) and drops
/// its keys, its configuration and any waiting message. Closing an ended
/// session changes nothing. A receiver's session ends through its Receive
/// ([`route_transfer_receive_end`](super::route_transfer_receive_end)).
#[export]
pub fn route_transfer_session_close(session: &RouteTransferSession) -> RouteTransferSessionState {
    {
        let mut state = session.lock();
        if !matches!(state.phase, Phase::Sent | Phase::CodeMismatch) {
            state.close();
        }
        state.outgoing = None;
    }
    route_transfer_session_state(session)
}

/// The configuration a receiver received, exactly as the sender gave it,
/// for the import preview only: never log or keep it before the user saves.
/// On any other session, the session closes.
#[export]
pub fn reveal_route_transfer_configuration(
    session: &RouteTransferSession,
) -> Result<String, RouteTransferError> {
    let mut state = session.lock();
    match &state.phase {
        Phase::Received { configuration } => Ok(configuration.clone()),
        _ => Err(state.close()),
    }
}

impl RouteTransferSession {
    /// Whether `other` is the same session (or a clone of it).
    pub(super) fn same(&self, other: &RouteTransferSession) -> bool {
        Arc::ptr_eq(&self.state, &other.state)
    }

    /// Ends a receiver's attempt for its Receive and says how it went. A
    /// received configuration stays for the host to reveal; any other
    /// session closes.
    pub(super) fn end(&self) -> AttemptEnd {
        let mut state = self.lock();
        if matches!(state.phase, Phase::Received { .. }) {
            // The configuration (and the acknowledgement, if not yet
            // taken) stays for the host.
            return AttemptEnd::Received;
        }
        state.close();
        if state.tested {
            AttemptEnd::WrongCode
        } else {
            AttemptEnd::Untested
        }
    }

    fn lock(&self) -> MutexGuard<'_, Session> {
        // A panic while held leaves no partial step to protect; keep serving.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Session {
    /// Ends the session, dropping its secrets.
    fn close(&mut self) -> RouteTransferError {
        self.phase = Phase::Closed;
        self.outgoing = None;
        RouteTransferError::Closed
    }
}

/// How an attempt that the host ended went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum AttemptEnd {
    /// The configuration arrived.
    Received,
    /// The other side could test the code and did not send a configuration
    /// under it: a wrong code, whether the receiver saw the mismatch or the
    /// sender stopped, as a sender does when the receiver's confirmation
    /// shows the codes differ.
    WrongCode,
    /// It ended before the key exchange: the other side learned nothing
    /// about the code, which stays.
    Untested,
}

/// A received message's result: the next phase, a reply and what the host
/// does.
struct Step {
    phase: Phase,
    outgoing: Option<Vec<u8>>,
    progress: RouteTransferProgress,
}

/// The other side's first message: the shared secret and the keys.
fn exchanged(
    role: RouteTransferRole,
    spake: Spake2<Ed25519Group>,
    own: &[u8],
    message: &[u8],
    configuration: Option<String>,
) -> Option<Step> {
    let spake_message = message
        .strip_prefix(MAGIC)?
        .strip_prefix(&[VERSION])
        .filter(|rest| rest.len() == SPAKE2_BYTES)?;
    // A reflected message would agree with itself.
    if message == own {
        return None;
    }
    let shared = spake.finish(spake_message).ok()?;
    let transcript = match role {
        RouteTransferRole::Sender => [own, message].concat(),
        RouteTransferRole::Receiver => [message, own].concat(),
    };
    let keys = keys(&shared, transcript)?;
    Some(match role {
        RouteTransferRole::Sender => Step {
            phase: Phase::Confirming {
                keys,
                configuration,
            },
            outgoing: None,
            progress: RouteTransferProgress::Wait,
        },
        RouteTransferRole::Receiver => {
            let confirmation = confirmation(&keys.receiver_confirmation, &keys.transcript)?;
            Step {
                phase: Phase::Confirming {
                    keys,
                    configuration: None,
                },
                outgoing: Some(confirmation),
                progress: RouteTransferProgress::Reply,
            }
        }
    })
}

/// The sender reads the receiver's confirmation and seals the configuration.
fn confirmed(keys: Keys, message: &[u8], configuration: &str) -> Option<Step> {
    if message.len() != CONFIRMATION_BYTES {
        return None;
    }
    if !confirms(&keys.receiver_confirmation, &keys.transcript, message)? {
        return Some(Step {
            phase: Phase::CodeMismatch,
            outgoing: None,
            progress: RouteTransferProgress::CodeMismatch,
        });
    }
    let mut reply = confirmation(&keys.sender_confirmation, &keys.transcript)?;
    reply.extend(seal(
        &keys.sender_encryption,
        &keys.transcript,
        configuration.as_bytes(),
    )?);
    Some(Step {
        phase: Phase::Acknowledging { keys },
        outgoing: Some(reply),
        progress: RouteTransferProgress::Reply,
    })
}

/// The receiver checks the sender's confirmation and opens the
/// configuration.
fn opened(keys: &Keys, message: &[u8]) -> Option<Step> {
    let (confirmation, sealed) = message.split_at_checked(CONFIRMATION_BYTES)?;
    if sealed.len() < TAG_BYTES {
        return None;
    }
    let configuration = if confirms(&keys.sender_confirmation, &keys.transcript, confirmation)? {
        open(&keys.sender_encryption, &keys.transcript, sealed)
    } else {
        None
    };
    let Some(configuration) = configuration else {
        return Some(Step {
            phase: Phase::CodeMismatch,
            outgoing: None,
            progress: RouteTransferProgress::CodeMismatch,
        });
    };
    let configuration = String::from_utf8(configuration).ok()?;
    Some(Step {
        phase: Phase::Received { configuration },
        outgoing: Some(seal(&keys.receiver_encryption, &keys.transcript, &[])?),
        progress: RouteTransferProgress::Received,
    })
}

/// The sender opens the receiver's acknowledgement.
fn acknowledged(keys: &Keys, message: &[u8]) -> Option<Step> {
    open(&keys.receiver_encryption, &keys.transcript, message)
        .filter(|plaintext| plaintext.is_empty())
        .map(|_| Step {
            phase: Phase::Sent,
            outgoing: None,
            progress: RouteTransferProgress::Sent,
        })
}

fn keys(shared: &[u8], transcript: Vec<u8>) -> Option<Keys> {
    let hkdf = Hkdf::<Sha256>::new(Some(&transcript), shared);
    let key = |label: &[u8]| {
        let mut key = [0; 32];
        hkdf.expand(label, &mut key).ok().map(|()| key)
    };
    Some(Keys {
        sender_confirmation: key(SENDER_CONFIRMATION)?,
        receiver_confirmation: key(RECEIVER_CONFIRMATION)?,
        sender_encryption: key(SENDER_ENCRYPTION)?,
        receiver_encryption: key(RECEIVER_ENCRYPTION)?,
        transcript,
    })
}

fn mac(key: &[u8; 32], transcript: &[u8]) -> Option<Hmac<Sha256>> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).ok()?;
    mac.update(transcript);
    Some(mac)
}

fn confirmation(key: &[u8; 32], transcript: &[u8]) -> Option<Vec<u8>> {
    Some(mac(key, transcript)?.finalize().into_bytes().to_vec())
}

/// Whether `tag` confirms the transcript, compared in constant time.
fn confirms(key: &[u8; 32], transcript: &[u8], tag: &[u8]) -> Option<bool> {
    Some(mac(key, transcript)?.verify_slice(tag).is_ok())
}

fn seal(key: &[u8; 32], transcript: &[u8], plaintext: &[u8]) -> Option<Vec<u8>> {
    ChaCha20Poly1305::new_from_slice(key)
        .ok()?
        .encrypt(
            &Nonce::default(),
            Payload {
                msg: plaintext,
                aad: transcript,
            },
        )
        .ok()
}

fn open(key: &[u8; 32], transcript: &[u8], sealed: &[u8]) -> Option<Vec<u8>> {
    ChaCha20Poly1305::new_from_slice(key)
        .ok()?
        .decrypt(
            &Nonce::default(),
            Payload {
                msg: sealed,
                aad: transcript,
            },
        )
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIGURATION: &str = "[Interface]\nPrivateKey = CANARY-key=\nAddress = 10.0.0.2/32\n\n[Peer]\nEndpoint = 203.0.113.5:51820\n";

    fn seed(byte: u8) -> Vec<u8> {
        vec![byte; SEED_BYTES]
    }

    fn sender(code: &str) -> Arc<RouteTransferSession> {
        route_transfer_sender_start(code.into(), CONFIGURATION.into(), seed(1)).unwrap()
    }

    fn receiver(code: &str) -> Arc<RouteTransferSession> {
        start(RouteTransferRole::Receiver, code, None, &seed(2)).unwrap()
    }

    fn next(session: &RouteTransferSession) -> Vec<u8> {
        route_transfer_session_next(session).unwrap()
    }

    fn receive(
        session: &RouteTransferSession,
        message: Vec<u8>,
    ) -> Result<RouteTransferProgress, RouteTransferError> {
        route_transfer_session_receive(session, message)
    }

    fn phase(session: &RouteTransferSession) -> RouteTransferPhase {
        route_transfer_session_state(session).phase
    }

    /// Both first messages exchanged; returns the receiver's confirmation.
    fn exchange(sender: &RouteTransferSession, receiver: &RouteTransferSession) -> Vec<u8> {
        let sender_first = next(sender);
        let receiver_first = next(receiver);
        assert_eq!(
            receive(sender, receiver_first),
            Ok(RouteTransferProgress::Wait)
        );
        assert_eq!(
            receive(receiver, sender_first),
            Ok(RouteTransferProgress::Reply)
        );
        next(receiver)
    }

    #[test]
    fn a_configuration_arrives_intact() {
        // Typed forms of the same code agree.
        let sender = sender("ab-3x");
        let receiver = receiver("AB3X");
        let receiver_confirmation = exchange(&sender, &receiver);
        assert_eq!(receiver_confirmation.len(), CONFIRMATION_BYTES);
        assert_eq!(phase(&sender), RouteTransferPhase::Confirming);
        assert_eq!(
            receive(&sender, receiver_confirmation),
            Ok(RouteTransferProgress::Reply)
        );
        let sealed = next(&sender);
        assert_eq!(
            sealed.len(),
            CONFIRMATION_BYTES + CONFIGURATION.len() + TAG_BYTES
        );
        assert!(!sealed.windows(6).any(|window| window == b"CANARY"));
        assert_eq!(phase(&sender), RouteTransferPhase::Acknowledging);
        assert_eq!(
            receive(&receiver, sealed),
            Ok(RouteTransferProgress::Received)
        );
        assert_eq!(
            reveal_route_transfer_configuration(&receiver),
            Ok(CONFIGURATION.to_owned())
        );
        let acknowledgement = next(&receiver);
        assert_eq!(acknowledgement.len(), TAG_BYTES);
        assert_eq!(
            receive(&sender, acknowledgement),
            Ok(RouteTransferProgress::Sent)
        );
        assert_eq!(
            route_transfer_session_state(&sender),
            RouteTransferSessionState {
                role: RouteTransferRole::Sender,
                phase: RouteTransferPhase::Sent,
                outgoing: false,
            }
        );
        assert_eq!(
            route_transfer_session_state(&receiver),
            RouteTransferSessionState {
                role: RouteTransferRole::Receiver,
                phase: RouteTransferPhase::Received,
                outgoing: false,
            }
        );
        // The configuration stays revealable until the host closes the
        // session.
        assert_eq!(
            reveal_route_transfer_configuration(&receiver),
            Ok(CONFIGURATION.to_owned())
        );
        route_transfer_session_close(&receiver);
        assert_eq!(phase(&receiver), RouteTransferPhase::Closed);
        assert_eq!(
            reveal_route_transfer_configuration(&receiver),
            Err(RouteTransferError::Closed)
        );
        route_transfer_session_close(&sender);
        assert_eq!(phase(&sender), RouteTransferPhase::Sent);
    }

    #[test]
    fn an_empty_and_the_longest_configuration_arrive() {
        for configuration in [String::new(), "é".repeat(CONFIGURATION_MAX_BYTES / 2)] {
            let sender =
                route_transfer_sender_start("AB3X".into(), configuration.clone(), seed(1)).unwrap();
            let receiver = receiver("AB3X");
            let confirmation = exchange(&sender, &receiver);
            receive(&sender, confirmation).unwrap();
            let sealed = next(&sender);
            assert!(sealed.len() <= MESSAGE_MAX_BYTES);
            assert!(crate::route_transfer_frame(sealed.clone()).is_ok());
            assert_eq!(
                receive(&receiver, sealed),
                Ok(RouteTransferProgress::Received)
            );
            assert_eq!(
                reveal_route_transfer_configuration(&receiver),
                Ok(configuration)
            );
        }
    }

    #[test]
    fn starting_refuses_bad_arguments() {
        let refused = Err(RouteTransferError::Refused);
        assert_eq!(
            start(RouteTransferRole::Receiver, "AB0X", None, &seed(2)).map(|_| ()),
            refused
        );
        assert_eq!(
            start(RouteTransferRole::Receiver, "AB3X", None, &[2; 31]).map(|_| ()),
            refused
        );
        assert_eq!(
            start(RouteTransferRole::Receiver, "AB3X", None, &[2; 33]).map(|_| ()),
            refused
        );
        assert_eq!(
            route_transfer_sender_start(
                "AB3X".into(),
                "x".repeat(CONFIGURATION_MAX_BYTES + 1),
                seed(1)
            )
            .map(|_| ()),
            refused
        );
    }

    #[test]
    fn a_wrong_code_is_a_mismatch_on_both_sides() {
        let sender = sender("AB3X");
        let receiver = receiver("AB3Y");
        let receiver_confirmation = exchange(&sender, &receiver);
        assert_eq!(
            receive(&sender, receiver_confirmation),
            Ok(RouteTransferProgress::CodeMismatch)
        );
        assert_eq!(phase(&sender), RouteTransferPhase::CodeMismatch);
        // The sender sends nothing more.
        assert_eq!(
            route_transfer_session_next(&sender),
            Err(RouteTransferError::Closed)
        );
        assert_eq!(phase(&sender), RouteTransferPhase::Closed);

        // A sender that went on anyway (or someone guessing the code) is a
        // mismatch for the receiver too: its second message, made with the
        // code it guessed, is refused.
        let guessed = {
            let guesser = sender_with_code("AB3Y");
            let accomplice = receiver_with_code("AB3Y");
            let confirmation = exchange(&guesser, &accomplice);
            receive(&guesser, confirmation).unwrap();
            next(&guesser)
        };
        let receiver = receiver_with_code("AB3X");
        let guesser = sender_with_code("AB3Y");
        next(&receiver);
        assert_eq!(
            receive(&receiver, next(&guesser)),
            Ok(RouteTransferProgress::Reply)
        );
        next(&receiver);
        assert_eq!(
            receive(&receiver, guessed),
            Ok(RouteTransferProgress::CodeMismatch)
        );
        assert_eq!(phase(&receiver), RouteTransferPhase::CodeMismatch);
        assert_eq!(
            reveal_route_transfer_configuration(&receiver),
            Err(RouteTransferError::Closed)
        );
    }

    fn sender_with_code(code: &str) -> Arc<RouteTransferSession> {
        route_transfer_sender_start(code.into(), CONFIGURATION.into(), seed(1)).unwrap()
    }

    fn receiver_with_code(code: &str) -> Arc<RouteTransferSession> {
        start(RouteTransferRole::Receiver, code, None, &seed(2)).unwrap()
    }

    #[test]
    fn tampering_is_refused() {
        // The receiver's confirmation: a mismatch for the sender.
        let sender = sender("AB3X");
        let receiver = receiver("AB3X");
        let mut confirmation = exchange(&sender, &receiver);
        confirmation[0] ^= 1;
        assert_eq!(
            receive(&sender, confirmation),
            Ok(RouteTransferProgress::CodeMismatch)
        );

        // The sender's confirmation or its sealed configuration: a mismatch
        // for the receiver.
        for index in [0, CONFIRMATION_BYTES, CONFIRMATION_BYTES + 5] {
            let sender = sender_with_code("AB3X");
            let receiver = receiver_with_code("AB3X");
            let confirmation = exchange(&sender, &receiver);
            receive(&sender, confirmation).unwrap();
            let mut sealed = next(&sender);
            let last = sealed.len() - 1;
            sealed[index.min(last)] ^= 0x80;
            assert_eq!(
                receive(&receiver, sealed),
                Ok(RouteTransferProgress::CodeMismatch),
                "{index}"
            );
        }

        // A truncated tag.
        let sender = sender_with_code("AB3X");
        let receiver = receiver_with_code("AB3X");
        let confirmation = exchange(&sender, &receiver);
        receive(&sender, confirmation).unwrap();
        let mut sealed = next(&sender);
        sealed.pop();
        assert_eq!(
            receive(&receiver, sealed),
            Ok(RouteTransferProgress::CodeMismatch)
        );

        // The acknowledgement: the session closes.
        let sender = sender_with_code("AB3X");
        let receiver = receiver_with_code("AB3X");
        let confirmation = exchange(&sender, &receiver);
        receive(&sender, confirmation).unwrap();
        receive(&receiver, next(&sender)).unwrap();
        let mut acknowledgement = next(&receiver);
        acknowledgement[3] ^= 1;
        assert_eq!(
            receive(&sender, acknowledgement),
            Err(RouteTransferError::Closed)
        );
        assert_eq!(phase(&sender), RouteTransferPhase::Closed);
    }

    #[test]
    fn malformed_first_messages_close_the_session() {
        let valid = next(&sender("AB3X"));
        let mut wrong_magic = valid.clone();
        wrong_magic[0] = b't';
        let mut wrong_version = valid.clone();
        wrong_version[MAGIC.len()] = 2;
        let mut wrong_side = valid.clone();
        wrong_side[MAGIC.len() + 1] = b'A';
        // About half of all y coordinates have no point on the curve: the
        // first such small one.
        let not_a_point = (2..=u8::MAX)
            .map(|y| {
                let mut message = valid.clone();
                message[MAGIC.len() + 2..].fill(0);
                message[MAGIC.len() + 2] = y;
                message
            })
            .find(|message| {
                let receiver = receiver("AB3X");
                next(&receiver);
                receive(&receiver, message.clone()).is_err()
            })
            .expect("a y coordinate off the curve");
        for message in [
            vec![],
            valid[..FIRST_BYTES - 1].to_vec(),
            [valid.as_slice(), &[0]].concat(),
            wrong_magic,
            wrong_version,
            wrong_side,
            not_a_point,
        ] {
            let receiver = receiver("AB3X");
            next(&receiver);
            assert_eq!(receive(&receiver, message), Err(RouteTransferError::Closed));
            assert_eq!(phase(&receiver), RouteTransferPhase::Closed);
            assert_eq!(
                route_transfer_session_next(&receiver),
                Err(RouteTransferError::Closed)
            );
        }
        // A receiver's own message reflected back.
        let receiver = receiver("AB3X");
        let own = next(&receiver);
        assert_eq!(receive(&receiver, own), Err(RouteTransferError::Closed));
    }

    #[test]
    fn out_of_order_calls_close_the_session() {
        // Receiving before taking the first message.
        let receiver = receiver("AB3X");
        let sender = sender("AB3X");
        assert_eq!(
            receive(&receiver, next(&sender)),
            Err(RouteTransferError::Closed)
        );
        assert_eq!(phase(&receiver), RouteTransferPhase::Closed);

        // Taking a message when none waits.
        let receiver = receiver_with_code("AB3X");
        next(&receiver);
        assert_eq!(
            route_transfer_session_next(&receiver),
            Err(RouteTransferError::Closed)
        );

        // Revealing before anything arrived.
        let receiver = receiver_with_code("AB3X");
        assert_eq!(
            reveal_route_transfer_configuration(&receiver),
            Err(RouteTransferError::Closed)
        );
        assert_eq!(phase(&receiver), RouteTransferPhase::Closed);

        // A confirmation where the first message belongs.
        let sender = sender_with_code("AB3X");
        next(&sender);
        assert_eq!(
            receive(&sender, vec![0; CONFIRMATION_BYTES]),
            Err(RouteTransferError::Closed)
        );

        // A first message again after the exchange.
        let sender = sender_with_code("AB3X");
        let receiver = receiver_with_code("AB3X");
        let receiver_first = {
            let first = next(&receiver);
            next(&sender);
            first
        };
        receive(&sender, receiver_first.clone()).unwrap();
        assert_eq!(
            receive(&sender, receiver_first),
            Err(RouteTransferError::Closed)
        );

        // Anything after the end.
        let sender = sender_with_code("AB3X");
        let receiver = receiver_with_code("AB3X");
        let confirmation = exchange(&sender, &receiver);
        receive(&sender, confirmation).unwrap();
        receive(&receiver, next(&sender)).unwrap();
        receive(&sender, next(&receiver)).unwrap();
        assert_eq!(
            receive(&sender, vec![0; TAG_BYTES]),
            Err(RouteTransferError::Closed)
        );
        assert_eq!(
            receive(&receiver, vec![0; TAG_BYTES]),
            Err(RouteTransferError::Closed)
        );
        assert_eq!(phase(&receiver), RouteTransferPhase::Closed);

        // A closed session stays closed.
        let receiver = receiver_with_code("AB3X");
        route_transfer_session_close(&receiver);
        assert_eq!(
            route_transfer_session_state(&receiver),
            RouteTransferSessionState {
                role: RouteTransferRole::Receiver,
                phase: RouteTransferPhase::Closed,
                outgoing: false,
            }
        );
        assert_eq!(
            route_transfer_session_next(&receiver),
            Err(RouteTransferError::Closed)
        );
    }

    #[test]
    fn fixed_seeds_reproduce_every_message() {
        let run = || {
            let sender = sender("AB3X");
            let receiver = receiver("AB3X");
            let first = (next(&sender), next(&receiver));
            receive(&sender, first.1.clone()).unwrap();
            receive(&receiver, first.0.clone()).unwrap();
            let confirmation = next(&receiver);
            receive(&sender, confirmation.clone()).unwrap();
            let sealed = next(&sender);
            receive(&receiver, sealed.clone()).unwrap();
            let acknowledgement = next(&receiver);
            (first, confirmation, sealed, acknowledgement)
        };
        let (first, confirmation, sealed, acknowledgement) = run();
        assert_eq!(
            run(),
            (first.clone(), confirmation, sealed, acknowledgement)
        );
        assert!(first.0.starts_with(b"TACHIAI-ROUTE\x01S"));
        assert_eq!(first.0.len(), FIRST_BYTES);
        // Another seed, another message.
        let other = route_transfer_sender_start("AB3X".into(), String::new(), seed(9)).unwrap();
        assert_ne!(next(&other), first.0);
    }

    #[test]
    fn handles_print_no_secrets() {
        let sender = sender("AB3X");
        let printed = format!("{sender:?} {:?}", route_transfer_session_state(&sender));
        assert!(!printed.contains("CANARY"));
        assert!(!printed.contains("AB3X"));
        assert_eq!(format!("{sender:?}"), "RouteTransferSession { .. }");
    }
}
