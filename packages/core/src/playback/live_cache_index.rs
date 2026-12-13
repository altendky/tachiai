//! A live feed's rewind-buffer index (#1497): what the format recorder
//! declared, which declared segments are cached or being recorded, and the
//! cache's selections over them, from Android's `NativeLiveSegmentCache.kt`.
//! The host keeps the bodies (never written, exported or logged) and the
//! recording queue; it gives each declared URI an id and tells the index
//! only what changed. The index never sees a URI.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use super::live_cache::{
    LiveCachedBody, LiveRendition, live_cache_byte_evictions, live_cache_horizon_ms,
    live_cache_record_due_ms, live_cache_rendition, live_recorded_rendition_pinned,
};
use crate::export;

/// Memory warnings leave a feed this much: about half a minute of Twitch's
/// highest quality, which is what its own playlist holds.
const LEAST_BYTES: i64 = 32 * 1024 * 1024;
/// How much of the stream passes without a memory warning before the byte cap
/// rises again.
const RECOVERY_MS: i64 = 5 * 60_000;

/// What the manifest or playlist declared a URI to be, under the host's id
/// for it. Times are on one content clock per feed (Unix ms for DASH). HLS
/// uses one period and adaptation, with each media playlist as a rendition.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LiveDeclaredSegment {
    pub id: i64,
    pub period_key: String,
    pub adaptation_index: i32,
    /// The player's track type.
    pub track: i32,
    pub representation_id: String,
    pub bandwidth: i32,
    /// Its start within the period (µs).
    pub start_us: i64,
    pub absolute_start_ms: i64,
    pub absolute_end_ms: i64,
    pub initialization: bool,
    /// The HLS media sequence number, shared by every rendition; negative
    /// for DASH.
    pub sequence: i64,
}

/// One change to the index, or one question about it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum LiveCacheOperation {
    /// A refresh: the segments it declares that are new or changed, and the
    /// ids declared before that it no longer lists. A recorder that declares
    /// one rendition per refresh (HLS) names it, so other renditions'
    /// declarations stay until they age out. `recording` is whether the cache
    /// can record (its player attached a transport).
    Publish {
        added: Vec<LiveDeclaredSegment>,
        departed: Vec<i64>,
        window_ms: i64,
        rendition: Option<String>,
        behind_live_ms: i64,
        recording: bool,
    },
    /// The host stored a body of `bytes` for a declared segment.
    Stored {
        id: i64,
        bytes: i64,
        behind_live_ms: i64,
    },
    /// The player itself asked for a declared segment.
    PlayerRequest { id: i64 },
    /// A recording the index asked for has finished, however it ended.
    RecordingDone { id: i64 },
    /// The system is short of memory: the oldest half of the bodies goes, and
    /// the byte cap halves, both to no less than 32 MiB. The cap doubles again
    /// with every 5 minutes of the stream without another warning.
    MemoryWarning { behind_live_ms: i64 },
    /// Whether a period the provider dropped may stay.
    PeriodRetainable { period_key: String },
    /// The period starts of the cached media of the rendition in use for an
    /// adaptation set.
    CachedStarts {
        period_key: String,
        adaptation_index: i32,
    },
    /// The rendition the player stays on for a track type (#711).
    RecordedRendition { track: i32, behind_live_ms: i64 },
}

/// What the host does after a change, by id: drop the bodies evicted (by
/// the history horizon or the byte cap), forget the ids no longer declared,
/// and record the segments named, in order.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct LiveCacheWork {
    pub evicted_by_horizon: Vec<i64>,
    pub evicted_by_bytes: Vec<i64>,
    pub forgotten: Vec<i64>,
    pub record: Vec<i64>,
}

/// The answer to one operation.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum LiveCacheOutcome {
    /// After a refresh or a memory warning.
    Work {
        work: LiveCacheWork,
    },
    /// After a stored body: whether the index kept it (a segment no longer
    /// declared, already cached, empty or over the byte cap is not), and
    /// what follows. A kept body may be evicted at once.
    Stored {
        kept: bool,
        work: LiveCacheWork,
    },
    /// A change with nothing to do.
    Done,
    Retainable {
        retainable: bool,
    },
    Starts {
        starts_us: Vec<i64>,
    },
    /// None near live, where adaptive selection is free.
    Rendition {
        rendition: Option<LiveRendition>,
    },
}

/// Counts and sizes, for closed diagnostics and the conformance view.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LiveCacheSummary {
    pub declared: i32,
    pub cached: i32,
    pub stored_bytes: i64,
    pub in_flight: i32,
}

/// The index of one live feed's rewind buffer.
#[export(opaque)]
#[derive(Debug)]
pub struct LiveCacheIndex {
    state: Mutex<IndexState>,
}

#[derive(Debug, Clone)]
struct Entry {
    segment: LiveDeclaredSegment,
    /// Its body's size and arrival, when cached.
    stored: Option<(i64, u64)>,
}

#[derive(Debug, Clone)]
struct IndexState {
    max_bytes: i64,
    /// The cap without memory warnings.
    full_bytes: i64,
    /// The newest media's end when the cap last fell or rose again.
    changed_ms: i64,
    record_margin_ms: i64,
    /// By id: the host's ids rise, so this is declaration order.
    entries: BTreeMap<i64, Entry>,
    /// Recordings in flight. An id stays here until its recording is done,
    /// even when its declaration leaves meanwhile.
    in_flight: BTreeSet<i64>,
    /// The rendition the player is using, per track type.
    active: HashMap<i32, LiveRendition>,
    /// HLS: the rendition whose playlist the player refreshed last, per
    /// track type. That is the one it follows, even while it plays
    /// stand-ins recorded in another.
    refreshed: HashMap<i32, String>,
    newest_end_ms: Option<i64>,
    /// The start of the newest media the byte cap has no room for. It and
    /// older media is not recorded, which would fetch it at every refresh only
    /// to drop it again.
    no_room_ms: Option<i64>,
    window_ms: i64,
    stored_bytes: i64,
    arrivals: u64,
}

/// An empty index whose bodies are bounded by `max_bytes`, recording each
/// segment `record_margin_ms` before it would leave the provider's window
/// (`live_cache_limits` gives the usual values).
#[export]
pub fn live_cache_index_new(max_bytes: i64, record_margin_ms: i64) -> Arc<LiveCacheIndex> {
    Arc::new(LiveCacheIndex {
        state: Mutex::new(IndexState {
            max_bytes,
            full_bytes: max_bytes,
            changed_ms: 0,
            record_margin_ms,
            entries: BTreeMap::new(),
            in_flight: BTreeSet::new(),
            active: HashMap::new(),
            refreshed: HashMap::new(),
            newest_end_ms: None,
            no_room_ms: None,
            window_ms: 0,
            stored_bytes: 0,
            arrivals: 0,
        }),
    })
}

/// Applies operations in order, answering each.
#[export]
pub fn live_cache_index_apply(
    index: &LiveCacheIndex,
    operations: Vec<LiveCacheOperation>,
) -> Vec<LiveCacheOutcome> {
    let mut state = index.lock();
    operations
        .into_iter()
        .map(|operation| state.apply(operation))
        .collect()
}

/// The index's counts and stored size.
#[export]
pub fn live_cache_index_summary(index: &LiveCacheIndex) -> LiveCacheSummary {
    let state = index.lock();
    let count = |count: usize| i32::try_from(count).unwrap_or(i32::MAX);
    LiveCacheSummary {
        declared: count(state.entries.len()),
        cached: count(
            state
                .entries
                .values()
                .filter(|entry| entry.stored.is_some())
                .count(),
        ),
        stored_bytes: state.stored_bytes,
        in_flight: count(state.in_flight.len()),
    }
}

/// A copy with the same contents (a binding hands a new handle over by
/// value).
impl Clone for LiveCacheIndex {
    fn clone(&self) -> Self {
        Self {
            state: Mutex::new(self.lock().clone()),
        }
    }
}

impl LiveCacheIndex {
    fn lock(&self) -> MutexGuard<'_, IndexState> {
        // A panic while held leaves no partial rule to protect; keep serving.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl IndexState {
    fn apply(&mut self, operation: LiveCacheOperation) -> LiveCacheOutcome {
        match operation {
            LiveCacheOperation::Publish {
                added,
                departed,
                window_ms,
                rendition,
                behind_live_ms,
                recording,
            } => LiveCacheOutcome::Work {
                work: self.publish(
                    added,
                    departed,
                    window_ms,
                    rendition,
                    behind_live_ms,
                    recording,
                ),
            },
            LiveCacheOperation::Stored {
                id,
                bytes,
                behind_live_ms,
            } => self.stored(id, bytes, behind_live_ms),
            LiveCacheOperation::PlayerRequest { id } => {
                if let Some(entry) = self.entries.get(&id) {
                    let segment = &entry.segment;
                    self.active.insert(
                        segment.track,
                        LiveRendition {
                            id: segment.representation_id.clone(),
                            bandwidth: segment.bandwidth,
                        },
                    );
                }
                LiveCacheOutcome::Done
            }
            LiveCacheOperation::RecordingDone { id } => {
                self.in_flight.remove(&id);
                LiveCacheOutcome::Done
            }
            LiveCacheOperation::MemoryWarning { behind_live_ms } => {
                let least = LEAST_BYTES.min(self.full_bytes);
                self.max_bytes = (self.max_bytes / 2).max(least);
                self.changed_ms = self.newest_end_ms.unwrap_or(0);
                let kept = (self.stored_bytes / 2).clamp(least, self.max_bytes);
                LiveCacheOutcome::Work {
                    work: self.evict(behind_live_ms, kept),
                }
            }
            LiveCacheOperation::PeriodRetainable { period_key } => LiveCacheOutcome::Retainable {
                retainable: self.period_retainable(&period_key),
            },
            LiveCacheOperation::CachedStarts {
                period_key,
                adaptation_index,
            } => LiveCacheOutcome::Starts {
                starts_us: self.cached_starts_us(&period_key, adaptation_index),
            },
            LiveCacheOperation::RecordedRendition {
                track,
                behind_live_ms,
            } => LiveCacheOutcome::Rendition {
                rendition: if live_recorded_rendition_pinned(self.window_ms, behind_live_ms) {
                    self.active.get(&track).cloned()
                } else {
                    None
                },
            },
        }
    }

    fn publish(
        &mut self,
        added: Vec<LiveDeclaredSegment>,
        departed: Vec<i64>,
        window_ms: i64,
        rendition: Option<String>,
        behind_live_ms: i64,
        recording: bool,
    ) -> LiveCacheWork {
        self.window_ms = window_ms.max(0);
        let departed: HashSet<i64> = departed.into_iter().collect();
        // The rendition refreshed: its track, from a segment this refresh
        // lists (one declared before and not departed, or one added).
        if let Some(rendition) = &rendition {
            let listed = self
                .entries
                .values()
                .map(|entry| &entry.segment)
                .filter(|segment| !departed.contains(&segment.id))
                .chain(added.iter())
                .find(|segment| segment.representation_id == *rendition);
            if let Some(segment) = listed {
                self.refreshed.insert(segment.track, rendition.clone());
            }
        }
        let mut forgotten = Vec::new();
        for id in &departed {
            let leaves = self.entries.get(id).is_some_and(|entry| {
                entry.stored.is_none()
                    && rendition
                        .as_ref()
                        .is_none_or(|rendition| entry.segment.representation_id == *rendition)
            });
            if leaves {
                self.entries.remove(id);
                forgotten.push(*id);
            }
        }
        forgotten.sort_unstable();
        for segment in added {
            if !segment.initialization {
                self.newest_end_ms = Some(
                    self.newest_end_ms
                        .map_or(segment.absolute_end_ms, |newest| {
                            newest.max(segment.absolute_end_ms)
                        }),
                );
            }
            match self.entries.get_mut(&segment.id) {
                Some(entry) => entry.segment = segment,
                None => {
                    self.entries.insert(
                        segment.id,
                        Entry {
                            segment,
                            stored: None,
                        },
                    );
                }
            }
        }
        self.recover();
        let mut work = self.evict(behind_live_ms, self.max_bytes);
        work.forgotten.splice(0..0, forgotten);
        if recording {
            work.record = self.recordable();
        }
        work
    }

    fn stored(&mut self, id: i64, bytes: i64, behind_live_ms: i64) -> LiveCacheOutcome {
        let max_bytes = self.max_bytes;
        let Some(entry) = self
            .entries
            .get_mut(&id)
            .filter(|entry| entry.stored.is_none() && bytes > 0 && bytes <= max_bytes)
        else {
            if bytes > max_bytes {
                self.no_room(id);
            }
            return LiveCacheOutcome::Stored {
                kept: false,
                work: LiveCacheWork::default(),
            };
        };
        entry.stored = Some((bytes, self.arrivals));
        self.arrivals += 1;
        self.stored_bytes = self.stored_bytes.saturating_add(bytes);
        LiveCacheOutcome::Stored {
            kept: true,
            work: self.evict(behind_live_ms, max_bytes),
        }
    }

    /// Raises the byte cap that memory warnings lowered.
    fn recover(&mut self) {
        let newest = self.newest_end_ms.unwrap_or(0);
        if self.max_bytes < self.full_bytes && newest.saturating_sub(self.changed_ms) >= RECOVERY_MS
        {
            self.max_bytes = self.max_bytes.saturating_mul(2).min(self.full_bytes);
            self.changed_ms = newest;
        }
    }

    fn no_room(&mut self, id: i64) {
        if let Some(entry) = self
            .entries
            .get(&id)
            .filter(|entry| entry.stored.is_none() && !entry.segment.initialization)
        {
            self.no_room_ms = self.no_room_ms.max(Some(entry.segment.absolute_start_ms));
        }
    }

    /// Cached ids by arrival.
    fn cached(&self) -> Vec<i64> {
        let mut cached: Vec<(u64, i64)> = self
            .entries
            .iter()
            .filter_map(|(id, entry)| entry.stored.map(|(_, arrival)| (arrival, *id)))
            .collect();
        cached.sort_unstable();
        cached.into_iter().map(|(_, id)| id).collect()
    }

    fn drop_body(&mut self, id: i64) {
        if let Some((bytes, _)) = self
            .entries
            .get_mut(&id)
            .and_then(|entry| entry.stored.take())
        {
            self.stored_bytes = self.stored_bytes.saturating_sub(bytes);
        }
    }

    /// Media that ended before the history horizon leaves, then the oldest
    /// media by content time over `max_bytes` (#618). Initialization
    /// segments are small and needed by every retained media segment of
    /// their rendition, so they stay. Declarations past the horizon without
    /// a body are forgotten.
    fn evict(&mut self, behind_live_ms: i64, max_bytes: i64) -> LiveCacheWork {
        let horizon = live_cache_horizon_ms(self.newest_end_ms, self.window_ms, behind_live_ms)
            .unwrap_or(i64::MIN);
        let mut work = LiveCacheWork::default();
        for id in self.cached() {
            let past = self.entries.get(&id).is_some_and(|entry| {
                !entry.segment.initialization && entry.segment.absolute_end_ms < horizon
            });
            if past {
                self.drop_body(id);
                work.evicted_by_horizon.push(id);
            }
        }
        if self.stored_bytes > max_bytes {
            let cached = self.cached();
            let bodies = cached
                .iter()
                .map(|id| {
                    let entry = &self.entries[id];
                    LiveCachedBody {
                        bytes: entry.stored.map_or(0, |(bytes, _)| bytes),
                        media_start_ms: (!entry.segment.initialization)
                            .then_some(entry.segment.absolute_start_ms),
                    }
                })
                .collect();
            for index in live_cache_byte_evictions(bodies, self.stored_bytes, max_bytes) {
                if let Some(id) = usize::try_from(index)
                    .ok()
                    .and_then(|index| cached.get(index))
                {
                    self.drop_body(*id);
                    self.no_room(*id);
                    work.evicted_by_bytes.push(*id);
                }
            }
        }
        self.entries.retain(|id, entry| {
            let kept = entry.stored.is_some()
                || entry.segment.initialization
                || entry.segment.absolute_end_ms >= horizon;
            if !kept {
                work.forgotten.push(*id);
            }
            kept
        });
        work
    }

    /// The rendition recorded for an adaptation set of a period: the same
    /// rendition in another period, or the closest bandwidth.
    fn rendition(&self, period_key: &str, adaptation_index: i32) -> Option<String> {
        let mut candidates = self
            .entries
            .values()
            .map(|entry| &entry.segment)
            .filter(|segment| {
                segment.period_key == period_key && segment.adaptation_index == adaptation_index
            })
            .peekable();
        let track = candidates.peek()?.track;
        live_cache_rendition(
            candidates
                .map(|segment| LiveRendition {
                    id: segment.representation_id.clone(),
                    bandwidth: segment.bandwidth,
                })
                .collect(),
            self.refreshed.get(&track).cloned(),
            self.active.get(&track).cloned(),
        )
    }

    /// The segments to record now, oldest first, marked in flight: of the
    /// recorded rendition, neither cached nor in flight, an initialization
    /// segment or one due (#618) that the byte cap has room for.
    fn recordable(&mut self) -> Vec<i64> {
        let Some(newest_end_ms) = self.newest_end_ms else {
            return Vec::new();
        };
        let due = live_cache_record_due_ms(newest_end_ms, self.window_ms, self.record_margin_ms);
        // HLS renditions share media sequence numbers, and the playlist lists
        // a segment recorded in any rendition. One recording per sequence:
        // while adaptive selection alternates between variants, recording
        // each one's copy would double the work and let both fall behind.
        let covered: HashSet<i64> = self
            .entries
            .iter()
            .filter(|(id, entry)| {
                entry.segment.sequence >= 0
                    && (entry.stored.is_some() || self.in_flight.contains(id))
            })
            .map(|(_, entry)| entry.segment.sequence)
            .collect();
        let mut renditions: HashMap<(&str, i32), Option<String>> = HashMap::new();
        let mut record: Vec<(i64, i64)> = Vec::new();
        for (id, entry) in &self.entries {
            let segment = &entry.segment;
            if entry.stored.is_some()
                || self.in_flight.contains(id)
                || (segment.sequence >= 0 && covered.contains(&segment.sequence))
                || !(segment.initialization
                    || segment.absolute_end_ms <= due
                        && self
                            .no_room_ms
                            .is_none_or(|start| segment.absolute_start_ms > start))
            {
                continue;
            }
            let recorded = renditions
                .entry((segment.period_key.as_str(), segment.adaptation_index))
                .or_insert_with(|| self.rendition(&segment.period_key, segment.adaptation_index));
            if recorded.as_deref() == Some(segment.representation_id.as_str()) {
                record.push((segment.absolute_start_ms, *id));
            }
        }
        record.sort_by_key(|(start, _)| *start);
        let record: Vec<i64> = record.into_iter().map(|(_, id)| id).collect();
        self.in_flight.extend(record.iter().copied());
        record
    }

    /// A period the provider dropped stays only while everything the player
    /// would need from it is cached: in each of its adaptation sets, every
    /// declared segment of the recorded rendition.
    fn period_retainable(&self, period_key: &str) -> bool {
        let adaptations: BTreeSet<i32> = self
            .entries
            .values()
            .map(|entry| &entry.segment)
            .filter(|segment| segment.period_key == period_key && !segment.initialization)
            .map(|segment| segment.adaptation_index)
            .collect();
        !adaptations.is_empty()
            && adaptations.into_iter().all(|adaptation| {
                let Some(rendition) = self.rendition(period_key, adaptation) else {
                    return false;
                };
                let mut needed = self
                    .entries
                    .values()
                    .filter(|entry| {
                        entry.segment.period_key == period_key
                            && entry.segment.adaptation_index == adaptation
                            && entry.segment.representation_id == rendition
                    })
                    .peekable();
                needed.peek().is_some() && needed.all(|entry| entry.stored.is_some())
            })
    }

    /// The manifest keeps only these past the provider's window.
    fn cached_starts_us(&self, period_key: &str, adaptation_index: i32) -> Vec<i64> {
        let Some(rendition) = self.rendition(period_key, adaptation_index) else {
            return Vec::new();
        };
        let starts: BTreeSet<i64> = self
            .entries
            .values()
            .filter(|entry| {
                let segment = &entry.segment;
                entry.stored.is_some()
                    && !segment.initialization
                    && segment.period_key == period_key
                    && segment.adaptation_index == adaptation_index
                    && segment.representation_id == rendition
            })
            .map(|entry| entry.segment.start_us)
            .collect();
        starts.into_iter().collect()
    }
}
