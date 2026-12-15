//! AVPlayer's clocks as a [`TimingSample`] (#1606), as Android reads Media3's
//! and the web the browser's.
//!
//! Evidence: Apple's documentation and SDK headers, and AVPlayer in the iOS
//! and tvOS Simulators playing a live playlist of this repository's
//! (`AVFeedPlayerTests`, #1604): its seekable range starts at the oldest
//! segment and ends at the live point, and its duration stays indefinite
//! also after the playlist ended. No device has been observed.

use super::{PlaybackSpeed, TimingSample, playback_speed};
use crate::export;

/// `AVPlayerItem.status`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AvPlayerItemStatus {
    Unknown,
    ReadyToPlay,
    Failed,
}

/// `AVPlayer.timeControlStatus`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AvPlayerControlStatus {
    Paused,
    WaitingToPlay,
    Playing,
}

/// A `CMTimeRange` on the item's timeline, in seconds.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AvPlayerRange {
    pub start_s: f64,
    pub end_s: f64,
}

/// How far a live item's live point runs ahead of the device's clock, carried
/// from one reading of the item to the next (#1731). AVPlayer moves the end of
/// the seekable range only as it reads the playlist again, in steps of whole
/// segments, while the footage goes on with the clock.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AvPlayerLiveEdge {
    /// The least the seekable range's end was seen ahead of the device's
    /// clock, just before the playlist was read again: its seconds less the
    /// clock's.
    pub lead_s: f64,
}

/// One reading of an AVPlayer and its current item, as AVFoundation gives it.
///
/// Times are `CMTimeGetSeconds` of the property, so an indefinite or invalid
/// time is not a finite number (or `None`). `current_date_ms` is
/// `AVPlayerItem.currentDate()` since the Unix epoch, which the playlist's
/// `EXT-X-PROGRAM-DATE-TIME` gives, and `now_wall_ms` the device's clock.
/// `seeking` is a seek the host asked for and AVPlayer has not completed;
/// `ended` that the item played to its end. `live_edge` is what
/// [`av_player_live_edge`] gave for the item's previous reading.
#[export]
#[derive(Debug, Clone, PartialEq)]
pub struct AvPlayerReading {
    pub status: AvPlayerItemStatus,
    pub control: AvPlayerControlStatus,
    pub current_time_s: Option<f64>,
    pub duration_s: Option<f64>,
    pub seekable: Vec<AvPlayerRange>,
    pub loaded: Vec<AvPlayerRange>,
    pub current_date_ms: Option<i64>,
    pub now_wall_ms: i64,
    pub likely_to_keep_up: bool,
    pub buffer_full: bool,
    /// `AVPlayer.rate` (0 while paused) and `AVPlayer.defaultRate`.
    pub rate: f64,
    pub default_rate: f64,
    pub seeking: bool,
    pub ended: bool,
    pub live_edge: Option<AvPlayerLiveEdge>,
}

/// The most milliseconds a double counts exactly.
const MAX_MS: f64 = 9_007_199_254_740_991.0;

/// Whole milliseconds, unless the time is indefinite, invalid or beyond what
/// counts exactly.
fn milliseconds(seconds: f64) -> Option<i64> {
    let value = (seconds * 1000.0).round();
    #[expect(
        clippy::cast_possible_truncation,
        reason = "a whole number within the exact range"
    )]
    (value.is_finite() && value.abs() <= MAX_MS).then_some(value as i64)
}

fn finite(range: &AvPlayerRange) -> bool {
    range.start_s.is_finite() && range.end_s.is_finite() && range.start_s <= range.end_s
}

impl AvPlayerReading {
    /// An item whose duration is known is a replay; a live one's is
    /// indefinite.
    fn duration(&self) -> Option<f64> {
        self.duration_s
            .filter(|duration| duration.is_finite() && *duration > 0.0)
    }

    /// The whole span that can be sought, over any gaps in it.
    fn span(&self) -> Option<AvPlayerRange> {
        self.seekable
            .iter()
            .filter(|range| finite(range))
            .copied()
            .reduce(|span, range| AvPlayerRange {
                start_s: span.start_s.min(range.start_s),
                end_s: span.end_s.max(range.end_s),
            })
    }

    /// A live playhead before the oldest point that can be sought. An empty
    /// range is no window to fall behind: AVPlayer gives one, at the end of
    /// what it knew, once the playlist stays refused.
    pub(crate) fn behind_live_window(&self) -> bool {
        self.duration().is_none()
            && self
                .current_time_s
                .zip(self.span())
                .is_some_and(|(time, span)| time < span.start_s && span.start_s < span.end_s)
    }

    /// The live item's seekable end ahead of the clock, at its least yet.
    fn lead(&self) -> Option<f64> {
        let ready = self.status == AvPlayerItemStatus::ReadyToPlay;
        let end = self
            .span()
            .filter(|_| ready && self.duration().is_none())?
            .end_s;
        #[expect(clippy::cast_precision_loss, reason = "a clock in milliseconds")]
        let lead = end - self.now_wall_ms as f64 / 1000.0;
        Some(
            self.live_edge
                .map(|edge| edge.lead_s)
                .filter(|previous| previous.is_finite())
                .map_or(lead, |previous| previous.min(lead)),
        )
    }

    /// The live point on the item's timeline: the clock with the least lead
    /// the seekable range's end had over it, so never past that end.
    fn live_point(&self, span: AvPlayerRange) -> f64 {
        #[expect(clippy::cast_precision_loss, reason = "a clock in milliseconds")]
        let now = self.now_wall_ms as f64 / 1000.0;
        self.lead()
            .map_or(span.end_s, |lead| (now + lead).min(span.end_s))
    }

    /// Where the footage loaded around the playhead ends.
    fn loaded_until(&self, time: f64) -> Option<f64> {
        self.loaded
            .iter()
            .filter(|range| finite(range) && range.start_s <= time && time <= range.end_s)
            .map(|range| range.end_s)
            .reduce(f64::max)
    }
}

/// What to carry to the item's next reading: `None` until it is a ready live
/// item with a seekable range, and for another item.
#[export]
pub fn av_player_live_edge(reading: AvPlayerReading) -> Option<AvPlayerLiveEdge> {
    reading.lead().map(|lead_s| AvPlayerLiveEdge { lead_s })
}

/// An AVPlayer reading as the core's neutral sample, or `None` until its item
/// is ready to play and after it failed.
///
/// A live window is what can be sought: its positions count from the oldest
/// such point and its duration reaches the live point, where an item starts:
/// the seekable range ends there, `configuredTimeOffsetFromLive` before the
/// newest content, so that end is also its default position. The range grows
/// only as the playlist is read again, a segment at a time, while the footage
/// goes on, so the live point moves on with the clock as Media3's does
/// (#1731): it keeps the least lead over the device's clock the range's end
/// had (`live_edge`), just before a reading of the playlist moved it on, so
/// it never passes that end. A playhead past it is at the live point with the
/// window reaching it (#1623).
/// As Media3 does, the window's start and the live offset come from the
/// playlist's program date-time, and are unknown without one. AVPlayer
/// aims at no offset on that clock, so a sample gives no target live offset.
/// It is ready when it could play at its position: not seeking, waiting or
/// ended. Its speed is the rate it plays, or would play, at. AVPlayer reports
/// no advertisement stitched into a playlist.
#[export]
pub fn av_player_sample(reading: AvPlayerReading) -> Option<TimingSample> {
    use AvPlayerControlStatus as C;
    if reading.status != AvPlayerItemStatus::ReadyToPlay {
        return None;
    }
    let (duration, span) = (reading.duration(), reading.span());
    let live = duration.is_none();
    let origin = if live {
        span.map(|span| span.start_s)
    } else {
        Some(0.0)
    };
    let relative = |time: f64| origin.and_then(|origin| milliseconds(time - origin));
    let time = reading.current_time_s.filter(|time| time.is_finite());
    let position_ms = time.and_then(relative);
    let live_point_ms = span
        .filter(|_| live)
        .and_then(|span| relative(reading.live_point(span)));
    let duration_ms = duration.map_or_else(
        || live_point_ms.map(|end| position_ms.map_or(end, |position| end.max(position))),
        milliseconds,
    );
    let window_start_ms = reading
        .current_date_ms
        .zip(position_ms)
        .and_then(|(date, position)| date.checked_sub(position))
        .filter(|start| *start >= 0);
    let live_offset_ms = reading
        .current_date_ms
        .filter(|date| live && *date >= 0)
        .and_then(|date| reading.now_wall_ms.checked_sub(date));
    let ready = !reading.seeking
        && !reading.ended
        && match reading.control {
            C::Playing => true,
            C::WaitingToPlay => false,
            C::Paused => reading.likely_to_keep_up || reading.buffer_full,
        };
    let speed: PlaybackSpeed = playback_speed(if reading.rate == 0.0 {
        reading.default_rate
    } else {
        reading.rate
    });
    Some(TimingSample {
        position_ms,
        duration_ms,
        buffered_ms: time
            .and_then(|time| reading.loaded_until(time))
            .and_then(relative)
            .or(position_ms),
        live_offset_ms,
        target_live_offset_ms: None,
        window_start_ms,
        default_position_ms: live_point_ms,
        live,
        dynamic: live,
        seekable: span.is_some(),
        can_seek_default: live && span.is_some(),
        playing_ad: false,
        ready,
        play_requested: reading.control != C::Paused,
        playing: ready && reading.control == C::Playing,
        speed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // CMTimeGetSeconds gives these for indefinite and invalid times; JSON
    // vectors cannot hold them.
    const UNKNOWN: [f64; 3] = [f64::NAN, f64::INFINITY, f64::NEG_INFINITY];

    fn reading() -> AvPlayerReading {
        AvPlayerReading {
            status: AvPlayerItemStatus::ReadyToPlay,
            control: AvPlayerControlStatus::Playing,
            current_time_s: Some(130.0),
            duration_s: Some(f64::NAN),
            seekable: vec![AvPlayerRange {
                start_s: 100.0,
                end_s: 160.0,
            }],
            loaded: Vec::new(),
            current_date_ms: None,
            now_wall_ms: 1_800_000_000_000,
            likely_to_keep_up: true,
            buffer_full: false,
            rate: 1.0,
            default_rate: 1.0,
            seeking: false,
            ended: false,
            live_edge: None,
        }
    }

    #[test]
    fn an_indefinite_duration_is_a_live_window() {
        for unknown in UNKNOWN {
            let sample = av_player_sample(AvPlayerReading {
                duration_s: Some(unknown),
                ..reading()
            })
            .unwrap();
            assert!(sample.live);
            assert_eq!(sample.position_ms, Some(30_000));
            assert_eq!(sample.duration_ms, Some(60_000));
            assert_eq!(sample.default_position_ms, Some(60_000));
        }
    }

    #[test]
    fn times_that_are_not_numbers_are_unknown() {
        for unknown in UNKNOWN {
            let range = AvPlayerRange {
                start_s: unknown,
                end_s: 160.0,
            };
            let reading = AvPlayerReading {
                current_time_s: Some(unknown),
                seekable: vec![range],
                loaded: vec![range],
                current_date_ms: Some(1_799_999_990_000),
                ..reading()
            };
            assert!(!reading.behind_live_window());
            let sample = av_player_sample(reading).unwrap();
            assert_eq!(sample.position_ms, None);
            assert_eq!(sample.duration_ms, None);
            assert_eq!(sample.buffered_ms, None);
            assert_eq!(sample.window_start_ms, None);
            assert!(!sample.seekable && !sample.can_seek_default);
        }
        assert_eq!(milliseconds(1e300), None);
    }

    /// Plays on from `start_s` every half second while the playlist gains
    /// footage as `end_at` says, and gives how far behind the live point the
    /// bar reads each time and whether its thumb is at the bar's end.
    fn play_on(seconds: i64, start_s: f64, end_at: impl Fn(f64) -> f64) -> Vec<(i64, bool)> {
        use crate::timing::{behind_live_point_ms, live_skip_range};
        let mut edge = None;
        let mut bar = Vec::new();
        for tick in 0..=seconds * 2 {
            #[expect(clippy::cast_precision_loss, reason = "a small count")]
            let elapsed = tick as f64 / 2.0;
            let end = end_at(elapsed);
            let reading = AvPlayerReading {
                current_time_s: Some(start_s + elapsed),
                seekable: vec![AvPlayerRange {
                    start_s: end - 90.0,
                    end_s: end,
                }],
                current_date_ms: Some(1_799_999_900_000 + tick * 500),
                now_wall_ms: 1_800_000_000_000 + tick * 500,
                live_edge: edge,
                ..reading()
            };
            edge = av_player_live_edge(reading.clone());
            let sample = av_player_sample(reading).unwrap();
            let range = live_skip_range(sample).unwrap();
            bar.push((
                behind_live_point_ms(sample).unwrap(),
                range.position_ms.clamp(0, range.live_ms) == range.live_ms,
            ));
        }
        bar
    }

    /// A 6 s segment at each reading of the playlist, every 6 s.
    fn every_six(elapsed: f64) -> f64 {
        160.0 + 6.0 * (elapsed / 6.0).floor()
    }

    #[test]
    fn a_feed_at_live_stays_at_the_bar_s_end() {
        // It no longer passes the range's end and falls back when the
        // playlist is read again (#1731).
        let bar = play_on(30, 160.0, every_six);
        assert!(bar.iter().all(|(_, end)| *end), "{bar:?}");
        // A reading that found nothing new, then two segments.
        let bar = play_on(30, 160.0, |elapsed| {
            let reads = (elapsed / 6.0).floor();
            160.0 + 6.0 * if reads == 2.0 { 1.0 } else { reads }
        });
        assert!(bar.iter().all(|(_, end)| *end), "{bar:?}");
    }

    #[test]
    fn a_feed_behind_live_never_falls_further_behind_while_it_plays() {
        let bar = play_on(30, 130.0, every_six);
        assert!(bar.windows(2).all(|pair| pair[1].0 <= pair[0].0), "{bar:?}");
        // Once the playlist has been read again, it stays where it is.
        assert!(
            bar[12..].iter().all(|(behind, _)| *behind == 24_500),
            "{bar:?}"
        );
    }

    #[test]
    fn a_live_point_never_passes_the_range_s_end() {
        // A playlist that stops growing.
        let bar = play_on(20, 130.0, |_| 160.0);
        assert_eq!(bar.last().unwrap().0, 10_000);
        let mut behind = 30_000;
        for (at, _) in bar {
            assert_eq!(at, behind);
            behind -= 500;
        }
    }

    #[test]
    fn a_reading_without_an_edge_is_at_the_range_s_end() {
        let reading = AvPlayerReading {
            live_edge: Some(AvPlayerLiveEdge { lead_s: f64::NAN }),
            ..reading()
        };
        assert_eq!(
            av_player_sample(reading.clone())
                .unwrap()
                .default_position_ms,
            Some(60_000)
        );
        assert_eq!(
            av_player_live_edge(AvPlayerReading {
                duration_s: Some(600.0),
                ..reading
            }),
            None
        );
    }
}
