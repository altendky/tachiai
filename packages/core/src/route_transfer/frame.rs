//! The frames on the connection: a 4-byte big-endian length, then that many
//! bytes of one message, at most 64 KiB.

use super::{MESSAGE_MAX_BYTES, RouteTransferError};
use crate::export;

/// The length prefix's size.
const PREFIX_BYTES: usize = 4;

/// One message framed for the connection: its length as 4 big-endian bytes,
/// then the message. Refused when the message is longer than
/// [`RouteTransferLimits::message_max_bytes`](super::RouteTransferLimits).
#[export]
pub fn route_transfer_frame(message: Vec<u8>) -> Result<Vec<u8>, RouteTransferError> {
    if message.len() > MESSAGE_MAX_BYTES {
        return Err(RouteTransferError::Refused);
    }
    let length = u32::try_from(message.len()).map_err(|_| RouteTransferError::Refused)?;
    let mut frame = Vec::with_capacity(PREFIX_BYTES + message.len());
    frame.extend_from_slice(&length.to_be_bytes());
    frame.extend_from_slice(&message);
    Ok(frame)
}

/// What the start of the bytes read so far holds.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteTransferFrameScan {
    /// Not a whole frame yet: read at least `needed` more bytes.
    Incomplete { needed: i32 },
    /// A whole frame: the message is the `length` bytes after the 4-byte
    /// prefix, and the frame ends `4 + length` bytes in. Any bytes after it
    /// belong to the next frame.
    Complete { length: i32 },
    /// The prefix declares a message longer than the limit: close the
    /// connection.
    Oversized,
}

/// Scans the bytes read so far (from the end of the previous frame) for one
/// frame, so the host reads until a whole message has arrived without
/// buffering more than one message's worth.
#[export]
pub fn route_transfer_frame_scan(buffer: Vec<u8>) -> RouteTransferFrameScan {
    let count = |value: usize| i32::try_from(value).unwrap_or(i32::MAX);
    let Some(prefix) = buffer.first_chunk::<PREFIX_BYTES>() else {
        return RouteTransferFrameScan::Incomplete {
            needed: count(PREFIX_BYTES - buffer.len()),
        };
    };
    let length = u32::from_be_bytes(*prefix);
    let Some(length) = usize::try_from(length)
        .ok()
        .filter(|length| *length <= MESSAGE_MAX_BYTES)
    else {
        return RouteTransferFrameScan::Oversized;
    };
    let available = buffer.len() - PREFIX_BYTES;
    if available < length {
        RouteTransferFrameScan::Incomplete {
            needed: count(length - available),
        }
    } else {
        RouteTransferFrameScan::Complete {
            length: count(length),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_carry_a_big_endian_length() {
        assert_eq!(route_transfer_frame(vec![]), Ok(vec![0, 0, 0, 0]));
        assert_eq!(
            route_transfer_frame(b"abc".to_vec()),
            Ok(vec![0, 0, 0, 3, b'a', b'b', b'c'])
        );
        let longest = route_transfer_frame(vec![7; MESSAGE_MAX_BYTES]).unwrap();
        assert_eq!(longest[..4], [0, 1, 0, 0]);
        assert_eq!(longest.len(), 4 + MESSAGE_MAX_BYTES);
        assert_eq!(
            route_transfer_frame(vec![7; MESSAGE_MAX_BYTES + 1]),
            Err(RouteTransferError::Refused)
        );
    }

    #[test]
    fn scanning_reads_one_frame_at_a_time() {
        use RouteTransferFrameScan::*;
        assert_eq!(route_transfer_frame_scan(vec![]), Incomplete { needed: 4 });
        assert_eq!(
            route_transfer_frame_scan(vec![0, 0]),
            Incomplete { needed: 2 }
        );
        assert_eq!(
            route_transfer_frame_scan(vec![0, 0, 0, 0]),
            Complete { length: 0 }
        );
        assert_eq!(
            route_transfer_frame_scan(vec![0, 0, 0, 3, 1]),
            Incomplete { needed: 2 }
        );
        assert_eq!(
            route_transfer_frame_scan(vec![0, 0, 0, 3, 1, 2, 3, 0, 0]),
            Complete { length: 3 }
        );
        assert_eq!(
            route_transfer_frame_scan(vec![0, 1, 0, 0]),
            Incomplete { needed: 65_536 }
        );
        assert_eq!(route_transfer_frame_scan(vec![0, 1, 0, 1]), Oversized);
        assert_eq!(
            route_transfer_frame_scan(vec![255, 255, 255, 255]),
            Oversized
        );
    }

    #[test]
    fn a_framed_message_scans_whole() {
        let frame = route_transfer_frame(vec![9; 300]).unwrap();
        assert_eq!(
            route_transfer_frame_scan(frame.clone()),
            RouteTransferFrameScan::Complete { length: 300 }
        );
        assert_eq!(
            route_transfer_frame_scan(frame[..100].to_vec()),
            RouteTransferFrameScan::Incomplete { needed: 204 }
        );
    }
}
