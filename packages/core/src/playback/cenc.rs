//! Clear Key fMP4 media as clear media, in memory, for a player without
//! Clear Key such as AVPlayer (#1733). The `cenc` scheme of ISO/IEC 23001-7
//! encrypts each sample, or each subsample's protected bytes, with AES-128 in
//! counter mode; these rules read an initialization segment's protection and
//! decrypt a media segment's samples with the one key a Clear Key licence
//! gives.
//!
//! Nothing changes size or moves: a sample entry takes back its original
//! format and every box that describes protection becomes `free` of the same
//! size, so every offset in the segment still holds. The key and the clear
//! media stay with the caller, for playback only; nothing here keeps or logs
//! them, and an error names only what was refused.

use aes::Aes128;
use ctr::cipher::{KeyIvInit, StreamCipher};

use crate::export;

/// AES-128-CTR whose block counter is the low 64 bits of the counter block,
/// big-endian and wrapping, as `cenc` counts.
type Cipher = ctr::Ctr64BE<Aes128>;

/// The largest initialization segment and media segment, in bytes.
const MAX_INIT: usize = 1024 * 1024;
const MAX_SEGMENT: usize = 64 * 1024 * 1024;
/// The most boxes one input may hold, the most tracks, and the most samples
/// one media segment may describe (or entries one sample group description
/// may hold).
const MAX_BOXES: usize = 65_536;
const MAX_TRACKS: usize = 16;
const MAX_SAMPLES: usize = 65_536;
const KEY_BYTES: usize = 16;

const FREE: [u8; 4] = *b"free";
/// The PIFF sample encryption box's extended type, the `senc` of older
/// packagers.
const PIFF_SENC: [u8; 16] = [
    0xa2, 0x39, 0x4f, 0x52, 0x5a, 0x9b, 0x4f, 0x14, 0xa2, 0x44, 0x6c, 0x42, 0x7c, 0x64, 0x8d, 0xf4,
];

/// The `cenc` rules' size bounds, in bytes, for a host that checks a segment
/// before it asks them.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CencLimits {
    /// The largest initialization segment.
    pub init_bytes: i32,
    /// The largest media segment.
    pub segment_bytes: i32,
}

/// The `cenc` rules' size bounds.
#[export]
pub fn cenc_limits() -> CencLimits {
    CencLimits {
        init_bytes: MAX_INIT as i32,
        segment_bytes: MAX_SEGMENT as i32,
    }
}

/// Why a segment was refused. No variant carries a value from the input.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CencError {
    /// Larger than [`CencLimits`], or with more boxes, tracks or samples
    /// than the rules read.
    Oversized,
    /// Not a well-formed fMP4 segment: a box past its container, a field
    /// past its box, sizes or counts that disagree, or a sample outside the
    /// media data.
    Malformed,
    /// Well formed, but protected otherwise than these rules decrypt:
    /// another scheme (such as `cbcs`), a pattern or constant IV, more than
    /// one key ID, a sample group that changes the key or IV, or an explicit
    /// base data offset.
    Unsupported,
    /// The key is not 16 bytes.
    InvalidKey,
    /// The tracks are not as [`cenc_init_segment_tracks`] gives them.
    InvalidTracks,
    /// Protected samples of a track the tracks do not name.
    UnknownTrack,
}

/// A protected track of an initialization segment: what decrypting its
/// fragments needs.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CencTrack {
    /// The track's `track_ID`.
    pub track_id: u32,
    /// The default key ID as a lowercase UUID (`8-4-4-4-12`), as a DASH
    /// manifest's `cenc:default_KID` names it.
    pub key_id: String,
    /// The bytes of each sample's IV: 8 or 16.
    pub iv_size: u32,
    /// The default sample size of the track's `trex`, which fragments may
    /// rely on; 0 when it has none.
    pub default_sample_size: u32,
}

/// One box: its type, and where it, its body and its end are.
#[derive(Debug, Clone, Copy)]
struct Mp4Box {
    kind: [u8; 4],
    start: usize,
    body: usize,
    end: usize,
}

impl Mp4Box {
    /// Where the box's type is, to rename it.
    fn type_at(&self) -> usize {
        self.start + 4
    }
}

/// Reads boxes, counting them against [`MAX_BOXES`] and the samples they
/// describe against [`MAX_SAMPLES`].
struct Boxes<'a> {
    data: &'a [u8],
    read: usize,
    samples: usize,
}

impl<'a> Boxes<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            read: 0,
            samples: 0,
        }
    }

    /// Counts `count` more samples.
    fn count_samples(&mut self, count: usize) -> Result<(), CencError> {
        self.samples = self.samples.saturating_add(count);
        if self.samples > MAX_SAMPLES {
            return Err(CencError::Oversized);
        }
        Ok(())
    }

    /// The boxes filling `from..to` exactly. A size of 0 extends a box to
    /// `to`; a size of 1 is followed by a 64-bit size.
    fn children(&mut self, from: usize, to: usize) -> Result<Vec<Mp4Box>, CencError> {
        let mut found = Vec::new();
        let mut at = from;
        while at < to {
            self.read += 1;
            if self.read > MAX_BOXES {
                return Err(CencError::Oversized);
            }
            let mut field = Fields::new(self.data, at, to);
            let short = field.u32()?;
            let kind = field.kind()?;
            let size = match short {
                0 => to - at,
                1 => usize::try_from(field.u64()?).map_err(|_| CencError::Malformed)?,
                size => usize::try_from(size).map_err(|_| CencError::Malformed)?,
            };
            if kind == *b"uuid" {
                field.bytes(16)?;
            }
            let body = field.at;
            if size < body - at || size > to - at {
                return Err(CencError::Malformed);
            }
            found.push(Mp4Box {
                kind,
                start: at,
                body,
                end: at + size,
            });
            at += size;
        }
        Ok(found)
    }

    fn children_of(&mut self, parent: &Mp4Box) -> Result<Vec<Mp4Box>, CencError> {
        self.children(parent.body, parent.end)
    }

    /// A box's 16-byte extended type, when it is a `uuid` box.
    fn extended_type(&self, found: &Mp4Box) -> Option<&'a [u8]> {
        (found.kind == *b"uuid").then(|| &self.data[found.body - 16..found.body])
    }
}

/// The only box of `kind` among `boxes`: none or several are malformed.
fn only(boxes: &[Mp4Box], kind: &[u8; 4]) -> Result<Mp4Box, CencError> {
    let mut matching = boxes.iter().filter(|found| found.kind == *kind);
    match (matching.next(), matching.next()) {
        (Some(found), None) => Ok(*found),
        _ => Err(CencError::Malformed),
    }
}

fn all<'b>(boxes: &'b [Mp4Box], kind: &'b [u8; 4]) -> impl Iterator<Item = &'b Mp4Box> {
    boxes.iter().filter(move |found| found.kind == *kind)
}

/// Big-endian fields read within `at..end`; reading past `end` is malformed.
struct Fields<'a> {
    data: &'a [u8],
    at: usize,
    end: usize,
}

impl<'a> Fields<'a> {
    fn new(data: &'a [u8], at: usize, end: usize) -> Self {
        Self { data, at, end }
    }

    fn of(data: &'a [u8], found: &Mp4Box) -> Self {
        Self::new(data, found.body, found.end)
    }

    fn bytes(&mut self, count: usize) -> Result<&'a [u8], CencError> {
        let end = self.at.checked_add(count).ok_or(CencError::Malformed)?;
        if end > self.end {
            return Err(CencError::Malformed);
        }
        let bytes = &self.data[self.at..end];
        self.at = end;
        Ok(bytes)
    }

    fn array<const N: usize>(&mut self) -> Result<[u8; N], CencError> {
        self.bytes(N)?.try_into().map_err(|_| CencError::Malformed)
    }

    fn u8(&mut self) -> Result<u8, CencError> {
        Ok(self.array::<1>()?[0])
    }

    fn u16(&mut self) -> Result<u16, CencError> {
        Ok(u16::from_be_bytes(self.array()?))
    }

    fn u32(&mut self) -> Result<u32, CencError> {
        Ok(u32::from_be_bytes(self.array()?))
    }

    fn u64(&mut self) -> Result<u64, CencError> {
        Ok(u64::from_be_bytes(self.array()?))
    }

    fn kind(&mut self) -> Result<[u8; 4], CencError> {
        self.array()
    }

    /// A full box's version and flags.
    fn version_flags(&mut self) -> Result<(u8, u32), CencError> {
        let word = self.u32()?;
        Ok(((word >> 24) as u8, word & 0x00ff_ffff))
    }

    fn remaining(&self) -> usize {
        self.end - self.at
    }

    /// Nothing may follow the fields read.
    fn finish(&self) -> Result<(), CencError> {
        if self.at == self.end {
            Ok(())
        } else {
            Err(CencError::Malformed)
        }
    }
}

/// A protected track's default encryption: its IV size and key ID.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Protection {
    iv_size: u8,
    key_id: [u8; 16],
}

/// Renames to apply: where a box's type is, and the type it takes.
type Renames = Vec<(usize, [u8; 4])>;

fn rename(renames: &mut Renames, found: &Mp4Box, kind: [u8; 4]) {
    renames.push((found.type_at(), kind));
}

fn apply(data: &mut [u8], renames: &Renames) {
    for (at, kind) in renames {
        data[*at..*at + 4].copy_from_slice(kind);
    }
}

/// A sample entry's original format: four printable ASCII characters that
/// are not themselves a protected or free entry.
fn original_format(kind: [u8; 4]) -> Result<[u8; 4], CencError> {
    let printable = kind.iter().all(|byte| (0x20..0x7f).contains(byte));
    let protected = kind.starts_with(b"enc") || kind == FREE;
    if printable && !protected {
        Ok(kind)
    } else {
        Err(CencError::Malformed)
    }
}

/// A `tenc` box's default protection; only `cenc`'s own (no pattern, a
/// per-sample IV of 8 or 16 bytes, protected by default) is supported.
fn track_encryption(data: &[u8], tenc: &Mp4Box) -> Result<Protection, CencError> {
    let mut field = Fields::of(data, tenc);
    let (version, _) = field.version_flags()?;
    if version > 1 {
        return Err(CencError::Unsupported);
    }
    field.u8()?;
    let pattern = field.u8()?;
    let protected = field.u8()?;
    let iv_size = field.u8()?;
    let key_id = field.array::<16>()?;
    if version == 1 && pattern != 0 {
        return Err(CencError::Unsupported);
    }
    match (protected, iv_size) {
        (1, 8 | 16) => {}
        // A constant IV (`cbcs`) or samples clear by default.
        (0 | 1, 0) | (0, 8 | 16) => return Err(CencError::Unsupported),
        _ => return Err(CencError::Malformed),
    }
    field.finish()?;
    Ok(Protection { iv_size, key_id })
}

/// A sample entry's `sinf`: its original format and default protection,
/// which must be the `cenc` scheme.
fn scheme_information(
    boxes: &mut Boxes,
    sinf: &Mp4Box,
) -> Result<([u8; 4], Protection), CencError> {
    let data = boxes.data;
    let children = boxes.children_of(sinf)?;
    let mut format = Fields::of(data, &only(&children, b"frma")?);
    let format = original_format(format.kind()?)?;
    let mut scheme = Fields::of(data, &only(&children, b"schm")?);
    scheme.version_flags()?;
    if scheme.kind()? != *b"cenc" {
        return Err(CencError::Unsupported);
    }
    let schi = only(&children, b"schi")?;
    let tenc = only(&boxes.children_of(&schi)?, b"tenc")?;
    Ok((format, track_encryption(data, &tenc)?))
}

/// Where a protected sample entry's child boxes start, after its fixed
/// fields: a visual entry's 78 bytes or a version 0 audio entry's 28.
fn entry_children_at(data: &[u8], entry: &Mp4Box) -> Result<usize, CencError> {
    let fixed = match &entry.kind {
        b"encv" => 78,
        b"enca" => {
            let mut field = Fields::of(data, entry);
            field.bytes(8)?;
            if field.u16()? != 0 {
                return Err(CencError::Unsupported);
            }
            28
        }
        _ => return Err(CencError::Unsupported),
    };
    let at = entry.body + fixed;
    if at > entry.end {
        return Err(CencError::Malformed);
    }
    Ok(at)
}

/// Whether a sample group box (`sbgp` or `sgpd`) groups by `seig`, the
/// sample encryption groups.
fn groups_encryption(data: &[u8], group: &Mp4Box) -> Result<bool, CencError> {
    let mut field = Fields::of(data, group);
    field.version_flags()?;
    Ok(field.kind()? == *b"seig")
}

/// A `seig` sample group description: every entry must repeat the track's
/// default protection, so that the groups change nothing and may go.
fn check_encryption_groups(
    data: &[u8],
    sgpd: &Mp4Box,
    protection: &Protection,
) -> Result<(), CencError> {
    let mut field = Fields::of(data, sgpd);
    let (version, _) = field.version_flags()?;
    field.kind()?;
    if version > 2 {
        return Err(CencError::Unsupported);
    }
    let default_length = if version == 1 { field.u32()? } else { 0 };
    if version >= 2 {
        field.u32()?;
    }
    let count = field.u32()?;
    if !usize::try_from(count).is_ok_and(|count| count <= MAX_SAMPLES) {
        return Err(CencError::Oversized);
    }
    for _ in 0..count {
        let length = match (version, default_length) {
            (1, 0) => field.u32()?,
            (1, length) => length,
            _ => 20,
        };
        let length = usize::try_from(length).map_err(|_| CencError::Malformed)?;
        let mut entry = Fields::new(data, field.at, field.at.saturating_add(length));
        field.bytes(length)?;
        entry.u8()?;
        let pattern = entry.u8()?;
        let protected = entry.u8()?;
        let iv_size = entry.u8()?;
        let key_id = entry.array::<16>()?;
        let same = pattern == 0
            && protected == 1
            && iv_size == protection.iv_size
            && key_id == protection.key_id;
        if !same {
            return Err(CencError::Unsupported);
        }
        entry.finish()?;
    }
    field.finish()
}

/// Renames a container's `seig` sample groups to `free` after checking that
/// they repeat `protection`.
fn clear_encryption_groups(
    data: &[u8],
    children: &[Mp4Box],
    protection: &Protection,
    renames: &mut Renames,
) -> Result<(), CencError> {
    for sgpd in all(children, b"sgpd") {
        if groups_encryption(data, sgpd)? {
            check_encryption_groups(data, sgpd, protection)?;
            rename(renames, sgpd, FREE);
        }
    }
    for sbgp in all(children, b"sbgp") {
        if groups_encryption(data, sbgp)? {
            rename(renames, sbgp, FREE);
        }
    }
    Ok(())
}

/// The key ID as a lowercase UUID.
fn uuid_text(key_id: &[u8; 16]) -> String {
    let hex: String = key_id.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// A UUID's 16 bytes, from `8-4-4-4-12` hex digits of either case.
fn uuid_bytes(text: &str) -> Option<[u8; 16]> {
    let groups: Vec<&str> = text.split('-').collect();
    if groups.iter().map(|group| group.len()).collect::<Vec<_>>() != [8, 4, 4, 4, 12] {
        return None;
    }
    let hex = groups.concat();
    if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let mut bytes = [0; 16];
    for (at, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[2 * at..2 * at + 2], 16).ok()?;
    }
    Some(bytes)
}

/// An initialization segment's renames and protected tracks.
fn read_init(data: &[u8]) -> Result<(Renames, Vec<CencTrack>), CencError> {
    if data.len() > MAX_INIT {
        return Err(CencError::Oversized);
    }
    let mut boxes = Boxes::new(data);
    let top = boxes.children(0, data.len())?;
    let moov = only(&top, b"moov")?;
    let mut renames = Renames::new();
    for pssh in all(&top, b"pssh") {
        rename(&mut renames, pssh, FREE);
    }
    let movie = boxes.children_of(&moov)?;
    for pssh in all(&movie, b"pssh") {
        rename(&mut renames, pssh, FREE);
    }
    let mut extends = Vec::new();
    for mvex in all(&movie, b"mvex") {
        for trex in all(&boxes.children_of(mvex)?, b"trex") {
            let mut field = Fields::of(data, trex);
            field.version_flags()?;
            let track_id = field.u32()?;
            field.bytes(8)?;
            let size = field.u32()?;
            field.u32()?;
            extends.push((track_id, size));
        }
    }
    if all(&movie, b"trak").count() > MAX_TRACKS {
        return Err(CencError::Oversized);
    }
    let mut ids = Vec::new();
    let mut tracks = Vec::new();
    for trak in all(&movie, b"trak") {
        let track = boxes.children_of(trak)?;
        let mut header = Fields::of(data, &only(&track, b"tkhd")?);
        let (version, _) = header.version_flags()?;
        header.bytes(if version == 1 { 16 } else { 8 })?;
        let track_id = header.u32()?;
        if track_id == 0 || ids.contains(&track_id) {
            return Err(CencError::Malformed);
        }
        ids.push(track_id);
        let media = boxes.children_of(&only(&track, b"mdia")?)?;
        let information = boxes.children_of(&only(&media, b"minf")?)?;
        let table = boxes.children_of(&only(&information, b"stbl")?)?;
        let stsd = only(&table, b"stsd")?;
        let mut description = Fields::of(data, &stsd);
        description.version_flags()?;
        let count = description.u32()?;
        let entries = boxes.children(description.at, stsd.end)?;
        if usize::try_from(count).ok() != Some(entries.len()) {
            return Err(CencError::Malformed);
        }
        let mut protection: Option<Protection> = None;
        for entry in &entries {
            if !entry.kind.starts_with(b"enc") {
                continue;
            }
            let at = entry_children_at(data, entry)?;
            let inner = boxes.children(at, entry.end)?;
            if all(&inner, b"sinf").count() > 1 {
                return Err(CencError::Unsupported);
            }
            let sinf = only(&inner, b"sinf")?;
            let (format, found) = scheme_information(&mut boxes, &sinf)?;
            if protection.is_some_and(|known| known != found) {
                return Err(CencError::Unsupported);
            }
            protection = Some(found);
            rename(&mut renames, entry, format);
            rename(&mut renames, &sinf, FREE);
        }
        if let Some(protection) = protection {
            clear_encryption_groups(data, &table, &protection, &mut renames)?;
            tracks.push(CencTrack {
                track_id,
                key_id: uuid_text(&protection.key_id),
                iv_size: u32::from(protection.iv_size),
                default_sample_size: extends
                    .iter()
                    .find(|(id, _)| *id == track_id)
                    .map_or(0, |(_, size)| *size),
            });
        }
    }
    Ok((renames, tracks))
}

/// The protected tracks of an fMP4 initialization segment, as decrypting
/// its media segments with [`cenc_media_segment_decrypt`] needs them. Every
/// protected sample entry (`encv`, `enca`) must use the `cenc` scheme with a
/// per-sample IV of 8 or 16 bytes and no pattern, one `sinf` and one
/// default protection per track; `seig` sample groups may only repeat it.
/// Tracks without protection are not listed.
#[export]
pub fn cenc_init_segment_tracks(init: Vec<u8>) -> Result<Vec<CencTrack>, CencError> {
    read_init(&init).map(|(_, tracks)| tracks)
}

/// The initialization segment describing clear media, of the same length:
/// each protected sample entry takes back its original format (`frma`), and
/// its `sinf`, every `pssh` and the `seig` sample groups become `free`.
/// Refused as [`cenc_init_segment_tracks`] refuses it.
#[export]
pub fn cenc_init_segment_clear(init: Vec<u8>) -> Result<Vec<u8>, CencError> {
    let (renames, _) = read_init(&init)?;
    let mut clear = init;
    apply(&mut clear, &renames);
    Ok(clear)
}

/// A track named by the caller, with its key ID read.
struct KnownTrack {
    track_id: u32,
    protection: Protection,
    default_sample_size: u32,
}

fn known_tracks(tracks: &[CencTrack]) -> Result<Vec<KnownTrack>, CencError> {
    if tracks.len() > MAX_TRACKS {
        return Err(CencError::InvalidTracks);
    }
    let mut known: Vec<KnownTrack> = Vec::with_capacity(tracks.len());
    for track in tracks {
        let iv_size = match track.iv_size {
            8 => 8,
            16 => 16,
            _ => return Err(CencError::InvalidTracks),
        };
        let key_id = uuid_bytes(&track.key_id).ok_or(CencError::InvalidTracks)?;
        if track.track_id == 0 || known.iter().any(|other| other.track_id == track.track_id) {
            return Err(CencError::InvalidTracks);
        }
        if known
            .first()
            .is_some_and(|first| first.protection.key_id != key_id)
        {
            return Err(CencError::Unsupported);
        }
        known.push(KnownTrack {
            track_id: track.track_id,
            protection: Protection { iv_size, key_id },
            default_sample_size: track.default_sample_size,
        });
    }
    Ok(known)
}

/// One protected sample: where it is, its counter block and its subsamples
/// (clear and protected byte counts) in [`Plan::subsamples`].
struct Sample {
    start: usize,
    size: usize,
    counter: [u8; 16],
    subsamples: std::ops::Range<usize>,
}

/// What decrypting a media segment does.
#[derive(Default)]
struct Plan {
    renames: Renames,
    samples: Vec<Sample>,
    subsamples: Vec<(usize, usize)>,
}

/// A sample's place in the segment.
struct Place {
    start: usize,
    size: usize,
}

/// A track fragment header's fields that place samples.
struct FragmentHeader {
    track_id: u32,
    default_sample_size: Option<u32>,
    base_is_moof: bool,
}

fn fragment_header(data: &[u8], tfhd: &Mp4Box) -> Result<FragmentHeader, CencError> {
    let mut field = Fields::of(data, tfhd);
    let (_, flags) = field.version_flags()?;
    let track_id = field.u32()?;
    if flags & 0x01 != 0 {
        // An explicit base data offset counts from the start of a file, not
        // of this segment.
        return Err(CencError::Unsupported);
    }
    if flags & 0x02 != 0 {
        field.u32()?;
    }
    if flags & 0x08 != 0 {
        field.u32()?;
    }
    let default_sample_size = if flags & 0x10 != 0 {
        Some(field.u32()?)
    } else {
        None
    };
    if flags & 0x20 != 0 {
        field.u32()?;
    }
    field.finish()?;
    Ok(FragmentHeader {
        track_id,
        default_sample_size,
        base_is_moof: flags & 0x02_0000 != 0,
    })
}

fn offset(base: usize, delta: i64) -> Result<usize, CencError> {
    i64::try_from(base)
        .ok()
        .and_then(|base| base.checked_add(delta))
        .and_then(|at| usize::try_from(at).ok())
        .ok_or(CencError::Malformed)
}

/// The samples of a track fragment's runs, in order, from its base data
/// offset, and where its data ends. `None` sizes are unknown (a clear track
/// whose sizes come from an init segment the caller did not describe).
fn fragment_samples(
    boxes: &mut Boxes,
    runs: &[Mp4Box],
    base: usize,
    default_size: Option<u32>,
) -> Result<(Vec<Option<Place>>, Option<usize>), CencError> {
    let data = boxes.data;
    let mut places = Vec::new();
    let mut next = Some(base);
    for (index, trun) in runs.iter().enumerate() {
        let mut field = Fields::of(data, trun);
        let (_, flags) = field.version_flags()?;
        let count = usize::try_from(field.u32()?).map_err(|_| CencError::Oversized)?;
        boxes.count_samples(count)?;
        let start = if flags & 0x01 != 0 {
            Some(offset(base, i64::from(field.u32()? as i32))?)
        } else if index == 0 {
            Some(base)
        } else {
            next
        };
        if flags & 0x04 != 0 {
            field.u32()?;
        }
        let fields = [0x100, 0x200, 0x400, 0x800]
            .iter()
            .filter(|flag| flags & **flag != 0)
            .count();
        if field.remaining() != count.saturating_mul(4 * fields) {
            return Err(CencError::Malformed);
        }
        next = start;
        for _ in 0..count {
            if flags & 0x100 != 0 {
                field.u32()?;
            }
            let size = if flags & 0x200 != 0 {
                Some(field.u32()?)
            } else {
                default_size
            };
            if flags & 0x400 != 0 {
                field.u32()?;
            }
            if flags & 0x800 != 0 {
                field.u32()?;
            }
            let place = match (next, size) {
                (Some(start), Some(size)) => {
                    let size = usize::try_from(size).map_err(|_| CencError::Malformed)?;
                    next = Some(start.checked_add(size).ok_or(CencError::Malformed)?);
                    Some(Place { start, size })
                }
                _ => {
                    next = None;
                    None
                }
            };
            places.push(place);
        }
    }
    Ok((places, next))
}

/// A sample's counter block and its subsamples in [`Plan::subsamples`].
type Auxiliary = ([u8; 16], std::ops::Range<usize>);

/// One sample's auxiliary information: its IV and subsamples, from `field`
/// with `subsamples` saying whether they are written.
fn auxiliary(
    field: &mut Fields,
    iv_size: u8,
    subsamples: bool,
    plan: &mut Plan,
) -> Result<Auxiliary, CencError> {
    let mut counter = [0; 16];
    let iv = field.bytes(usize::from(iv_size))?;
    counter[..iv.len()].copy_from_slice(iv);
    let first = plan.subsamples.len();
    if subsamples {
        let count = field.u16()?;
        for _ in 0..count {
            let clear = usize::from(field.u16()?);
            let protected = usize::try_from(field.u32()?).map_err(|_| CencError::Malformed)?;
            plan.subsamples.push((clear, protected));
        }
    }
    Ok((counter, first..plan.subsamples.len()))
}

/// The auxiliary information of a fragment's `count` samples, from its
/// `senc` (or PIFF's equivalent) or else its `saiz` and `saio`.
fn fragment_auxiliary(
    boxes: &Boxes,
    children: &[Mp4Box],
    base: usize,
    count: usize,
    iv_size: u8,
    plan: &mut Plan,
) -> Result<Vec<Auxiliary>, CencError> {
    let data = boxes.data;
    // Some packagers write PIFF's box beside `senc`, with the same entries.
    let senc: Vec<&Mp4Box> = all(children, b"senc").collect();
    let piff: Vec<&Mp4Box> = children
        .iter()
        .filter(|found| boxes.extended_type(found) == Some(&PIFF_SENC[..]))
        .collect();
    let encryption = if senc.is_empty() { piff } else { senc };
    let mut found = Vec::with_capacity(count);
    match encryption[..] {
        [senc] => {
            let mut field = Fields::of(data, senc);
            let (_, flags) = field.version_flags()?;
            if flags & !0x02 != 0 {
                return Err(CencError::Unsupported);
            }
            if usize::try_from(field.u32()?).ok() != Some(count) {
                return Err(CencError::Malformed);
            }
            for _ in 0..count {
                found.push(auxiliary(&mut field, iv_size, flags & 0x02 != 0, plan)?);
            }
            field.finish()?;
        }
        [] => {
            let saiz = only(children, b"saiz")?;
            let saio = only(children, b"saio")?;
            let mut sizes = Fields::of(data, &saiz);
            let (_, flags) = sizes.version_flags()?;
            if flags & 0x01 != 0 && (sizes.kind()? != *b"cenc" || sizes.u32()? != 0) {
                return Err(CencError::Unsupported);
            }
            let default_size = sizes.u8()?;
            if usize::try_from(sizes.u32()?).ok() != Some(count) {
                return Err(CencError::Malformed);
            }
            let mut offsets = Fields::of(data, &saio);
            let (version, flags) = offsets.version_flags()?;
            if flags & 0x01 != 0 && (offsets.kind()? != *b"cenc" || offsets.u32()? != 0) {
                return Err(CencError::Unsupported);
            }
            if offsets.u32()? != 1 {
                return Err(CencError::Unsupported);
            }
            let start = if version == 0 {
                i64::from(offsets.u32()?)
            } else {
                i64::try_from(offsets.u64()?).map_err(|_| CencError::Malformed)?
            };
            offsets.finish()?;
            let mut at = offset(base, start)?;
            for _ in 0..count {
                let size = if default_size == 0 {
                    sizes.u8()?
                } else {
                    default_size
                };
                let end = at
                    .checked_add(usize::from(size))
                    .ok_or(CencError::Malformed)?;
                if end > data.len() {
                    return Err(CencError::Malformed);
                }
                let mut field = Fields::new(data, at, end);
                let subsamples = usize::from(size) > usize::from(iv_size);
                found.push(auxiliary(&mut field, iv_size, subsamples, plan)?);
                field.finish()?;
                at = end;
            }
            sizes.finish()?;
        }
        _ => return Err(CencError::Malformed),
    }
    Ok(found)
}

/// Whether a fragment box describes protection.
fn describes_protection(boxes: &Boxes, found: &Mp4Box) -> bool {
    matches!(&found.kind, b"senc" | b"saiz" | b"saio")
        || boxes.extended_type(found) == Some(&PIFF_SENC[..])
}

/// A movie fragment's renames and protected samples.
fn plan_fragment(
    boxes: &mut Boxes,
    moof: &Mp4Box,
    tracks: &[KnownTrack],
    plan: &mut Plan,
) -> Result<(), CencError> {
    let data = boxes.data;
    let fragment = boxes.children_of(moof)?;
    for pssh in all(&fragment, b"pssh") {
        rename(&mut plan.renames, pssh, FREE);
    }
    let mut previous_end = Some(moof.start);
    for traf in all(&fragment, b"traf") {
        let children = boxes.children_of(traf)?;
        let header = fragment_header(data, &only(&children, b"tfhd")?)?;
        let base = if header.base_is_moof {
            moof.start
        } else {
            previous_end.ok_or(CencError::Unsupported)?
        };
        let runs: Vec<Mp4Box> = all(&children, b"trun").copied().collect();
        let track = tracks
            .iter()
            .find(|track| track.track_id == header.track_id);
        let default_size = header.default_sample_size.or_else(|| {
            track
                .map(|track| track.default_sample_size)
                .filter(|size| *size != 0)
        });
        let (places, end) = fragment_samples(boxes, &runs, base, default_size)?;
        previous_end = end;
        let Some(track) = track else {
            let protected = children.iter().any(|found| {
                describes_protection(boxes, found)
                    || (matches!(&found.kind, b"sgpd" | b"sbgp")
                        && groups_encryption(data, found).unwrap_or(true))
            });
            if protected {
                return Err(CencError::UnknownTrack);
            }
            continue;
        };
        let protection = track.protection;
        clear_encryption_groups(data, &children, &protection, &mut plan.renames)?;
        for found in &children {
            if describes_protection(boxes, found) {
                rename(&mut plan.renames, found, FREE);
            }
        }
        if places.is_empty() {
            continue;
        }
        let information = fragment_auxiliary(
            boxes,
            &children,
            base,
            places.len(),
            protection.iv_size,
            plan,
        )?;
        for (place, (counter, subsamples)) in places.into_iter().zip(information) {
            let place = place.ok_or(CencError::Malformed)?;
            if !subsamples.is_empty() {
                let total = plan.subsamples[subsamples.clone()]
                    .iter()
                    .try_fold(0usize, |total, (clear, protected)| {
                        total.checked_add(*clear)?.checked_add(*protected)
                    });
                if total != Some(place.size) {
                    return Err(CencError::Malformed);
                }
            }
            plan.samples.push(Sample {
                start: place.start,
                size: place.size,
                counter,
                subsamples,
            });
        }
    }
    Ok(())
}

/// A media segment's renames and protected samples. Every sample must lie
/// inside a top-level `mdat` and no two may overlap.
fn plan_segment(data: &[u8], tracks: &[KnownTrack]) -> Result<Plan, CencError> {
    let mut boxes = Boxes::new(data);
    let top = boxes.children(0, data.len())?;
    let mut plan = Plan::default();
    for moof in all(&top, b"moof") {
        plan_fragment(&mut boxes, moof, tracks, &mut plan)?;
    }
    let media: Vec<&Mp4Box> = all(&top, b"mdat").collect();
    plan.samples.sort_by_key(|sample| sample.start);
    let mut previous_end = 0;
    for sample in &plan.samples {
        let end = sample.start + sample.size;
        let inside = media
            .iter()
            .any(|mdat| mdat.body <= sample.start && end <= mdat.end);
        if !inside || sample.start < previous_end {
            return Err(CencError::Malformed);
        }
        previous_end = end;
    }
    Ok(plan)
}

/// The media segment with its samples decrypted, of the same length: each
/// protected sample (or each subsample's protected bytes, continuing one
/// counter through the sample) is decrypted with AES-128-CTR from its IV,
/// and its `senc`, `saiz`, `saio`, `seig` sample groups and `pssh` become
/// `free`. `tracks` are [`cenc_init_segment_tracks`]' for the segment's
/// initialization segment, all with the one key ID whose 16-byte `key` this
/// is; fragments of other tracks must be clear and stay as they are.
#[export]
pub fn cenc_media_segment_decrypt(
    segment: Vec<u8>,
    tracks: Vec<CencTrack>,
    key: Vec<u8>,
) -> Result<Vec<u8>, CencError> {
    if key.len() != KEY_BYTES {
        return Err(CencError::InvalidKey);
    }
    let tracks = known_tracks(&tracks)?;
    if segment.len() > MAX_SEGMENT {
        return Err(CencError::Oversized);
    }
    let plan = plan_segment(&segment, &tracks)?;
    let mut clear = segment;
    apply(&mut clear, &plan.renames);
    for sample in &plan.samples {
        let mut cipher =
            Cipher::new_from_slices(&key, &sample.counter).map_err(|_| CencError::InvalidKey)?;
        let bytes = &mut clear[sample.start..sample.start + sample.size];
        let subsamples = &plan.subsamples[sample.subsamples.clone()];
        if subsamples.is_empty() {
            cipher
                .try_apply_keystream(bytes)
                .map_err(|_| CencError::Unsupported)?;
            continue;
        }
        let mut at = 0;
        for (clear_bytes, protected) in subsamples {
            at += clear_bytes;
            cipher
                .try_apply_keystream(&mut bytes[at..at + protected])
                .map_err(|_| CencError::Unsupported)?;
            at += protected;
        }
    }
    Ok(clear)
}
