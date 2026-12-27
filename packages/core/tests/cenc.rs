//! `cenc` segments decrypted in memory (#1733), on synthetic fMP4 built here
//! with a made-up key and key ID. No provider media or key is used.

use aes::Aes128;
use ctr::cipher::{KeyIvInit, StreamCipher};
use tachiai_core::{
    CencError, CencTrack, cenc_init_segment_clear, cenc_init_segment_tracks, cenc_limits,
    cenc_media_segment_decrypt,
};

const KEY: [u8; 16] = *b"made-up test key";
const KID: [u8; 16] = [
    0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
];
const KID_TEXT: &str = "fedcba98-7654-3210-0011-223344556677";

fn boxed(kind: &[u8; 4], parts: &[&[u8]]) -> Vec<u8> {
    let body: Vec<u8> = parts.concat();
    let mut out = u32::try_from(8 + body.len())
        .unwrap()
        .to_be_bytes()
        .to_vec();
    out.extend_from_slice(kind);
    out.extend(body);
    out
}

fn full(kind: &[u8; 4], version: u8, flags: u32, parts: &[&[u8]]) -> Vec<u8> {
    let word = (u32::from(version) << 24 | flags).to_be_bytes();
    let mut all: Vec<&[u8]> = vec![&word];
    all.extend_from_slice(parts);
    boxed(kind, &all)
}

fn be32(value: u32) -> [u8; 4] {
    value.to_be_bytes()
}

/// An initialization segment's protection, varied by the tests.
#[derive(Clone)]
struct InitSpec {
    audio: bool,
    track_id: u32,
    scheme: [u8; 4],
    tenc_version: u8,
    pattern: u8,
    protected: u8,
    iv_size: u8,
    constant_iv: Vec<u8>,
    trex_size: u32,
    /// A `seig` group description in the sample table, with this key ID.
    stbl_seig: Option<[u8; 16]>,
    encrypted: bool,
}

impl Default for InitSpec {
    fn default() -> Self {
        Self {
            audio: false,
            track_id: 1,
            scheme: *b"cenc",
            tenc_version: 0,
            pattern: 0,
            protected: 1,
            iv_size: 8,
            constant_iv: Vec::new(),
            trex_size: 0,
            stbl_seig: None,
            encrypted: true,
        }
    }
}

fn seig_sgpd(kid: &[u8; 16], iv_size: u8, kind: &[u8; 4]) -> Vec<u8> {
    let entry = [&[0, 0, 1, iv_size][..], kid].concat();
    full(kind, 1, 0, &[b"seig", &be32(20), &be32(1), &entry])
}

fn seig_sbgp(kind: &[u8; 4], count: u32) -> Vec<u8> {
    full(kind, 0, 0, &[b"seig", &be32(1), &be32(count), &be32(1)])
}

/// The initialization segment, or (`clear`) what it should become.
fn init(spec: &InitSpec, clear: bool) -> Vec<u8> {
    let format = if spec.audio { *b"mp4a" } else { *b"avc1" };
    let free = |kind: &'static [u8; 4]| if clear { b"free" } else { kind };
    let (kind, protection) = if spec.encrypted {
        let mut tenc_body = vec![0, spec.pattern, spec.protected, spec.iv_size];
        tenc_body.extend_from_slice(&KID);
        if !spec.constant_iv.is_empty() {
            tenc_body.push(spec.constant_iv.len() as u8);
            tenc_body.extend_from_slice(&spec.constant_iv);
        }
        let sinf = boxed(
            free(b"sinf"),
            &[
                &boxed(b"frma", &[&format]),
                &full(b"schm", 0, 0, &[&spec.scheme, &be32(0x10000)]),
                &boxed(
                    b"schi",
                    &[&full(b"tenc", spec.tenc_version, 0, &[&tenc_body])],
                ),
            ],
        );
        let kind = match (clear, spec.audio) {
            (true, _) => format,
            (false, true) => *b"enca",
            (false, false) => *b"encv",
        };
        (kind, sinf)
    } else {
        (format, Vec::new())
    };
    let entry = if spec.audio {
        let mut fixed = vec![0; 6];
        fixed.extend_from_slice(&1u16.to_be_bytes());
        fixed.extend_from_slice(&[0; 8]);
        fixed.extend_from_slice(&[0, 2, 0, 16, 0, 0, 0, 0]);
        fixed.extend_from_slice(&be32(48_000 << 16));
        assert_eq!(fixed.len(), 28);
        boxed(&kind, &[&fixed, &boxed(b"esds", &[&[0; 6]]), &protection])
    } else {
        let mut fixed = vec![0; 6];
        fixed.extend_from_slice(&1u16.to_be_bytes());
        fixed.extend_from_slice(&[0; 70]);
        boxed(
            &kind,
            &[&fixed, &boxed(b"avcC", &[&[1, 0x64, 0, 0x1f]]), &protection],
        )
    };
    let stsd = full(b"stsd", 0, 0, &[&be32(1), &entry]);
    let seig = spec
        .stbl_seig
        .map(|kid| {
            [
                seig_sgpd(&kid, spec.iv_size, free(b"sgpd")),
                seig_sbgp(free(b"sbgp"), 1),
            ]
            .concat()
        })
        .unwrap_or_default();
    let stbl = boxed(b"stbl", &[&stsd, &seig]);
    let minf = boxed(b"minf", &[&stbl]);
    let mdia = boxed(b"mdia", &[&full(b"mdhd", 0, 0, &[&[0; 20]]), &minf]);
    let tkhd = full(b"tkhd", 0, 7, &[&[0; 8], &be32(spec.track_id), &[0; 68]]);
    let trak = boxed(b"trak", &[&tkhd, &mdia]);
    let trex = full(
        b"trex",
        0,
        0,
        &[
            &be32(spec.track_id),
            &be32(1),
            &be32(0),
            &be32(spec.trex_size),
            &be32(0),
        ],
    );
    let pssh = if spec.encrypted {
        full(free(b"pssh"), 0, 0, &[&[0x10; 16], &be32(0)])
    } else {
        Vec::new()
    };
    let moov = boxed(
        b"moov",
        &[
            &full(b"mvhd", 0, 0, &[&[0; 96]]),
            &pssh,
            &trak,
            &boxed(b"mvex", &[&trex]),
        ],
    );
    [boxed(b"ftyp", &[b"iso6", &[0; 4], b"iso6dash"]), moov].concat()
}

fn track(track_id: u32, iv_size: u32, default_sample_size: u32) -> CencTrack {
    CencTrack {
        track_id,
        key_id: KID_TEXT.to_owned(),
        iv_size,
        default_sample_size,
    }
}

/// One sample: its clear bytes, IV and subsamples (clear, protected).
#[derive(Clone)]
struct SampleSpec {
    plain: Vec<u8>,
    iv: Vec<u8>,
    subsamples: Vec<(u16, u32)>,
}

fn sample(plain: impl IntoIterator<Item = u8>, iv: &[u8], subsamples: &[(u16, u32)]) -> SampleSpec {
    SampleSpec {
        plain: plain.into_iter().collect(),
        iv: iv.to_vec(),
        subsamples: subsamples.to_vec(),
    }
}

/// Where a fragment's sample sizes are written.
#[derive(Clone, Copy, PartialEq)]
enum Sizes {
    Trun,
    Tfhd,
    /// Only the init segment's `trex` gives them.
    Trex,
}

/// Where its auxiliary information is.
#[derive(Clone, Copy, PartialEq)]
enum Aux {
    Senc,
    Piff,
    /// `saiz` and `saio` pointing at the start of the `mdat`.
    SaizSaio,
}

#[derive(Clone)]
struct FragmentSpec {
    track_id: u32,
    samples: Vec<SampleSpec>,
    sizes: Sizes,
    aux: Aux,
    base_is_moof: bool,
    seig: bool,
    senc_flags: Option<u32>,
    /// Added to the run's data offset.
    shift: i32,
    /// Encrypted with this key.
    key: [u8; 16],
}

fn fragment(track_id: u32, samples: Vec<SampleSpec>) -> FragmentSpec {
    FragmentSpec {
        track_id,
        samples,
        sizes: Sizes::Trun,
        aux: Aux::Senc,
        base_is_moof: true,
        seig: false,
        senc_flags: None,
        shift: 0,
        key: KEY,
    }
}

const PIFF: [u8; 16] = [
    0xa2, 0x39, 0x4f, 0x52, 0x5a, 0x9b, 0x4f, 0x14, 0xa2, 0x44, 0x6c, 0x42, 0x7c, 0x64, 0x8d, 0xf4,
];

/// `cenc` encryption by this test's own reading of ISO/IEC 23001-7.
fn encrypt(key: &[u8; 16], sample: &SampleSpec) -> Vec<u8> {
    let mut counter = [0u8; 16];
    counter[..sample.iv.len()].copy_from_slice(&sample.iv);
    let mut cipher = ctr::Ctr64BE::<Aes128>::new_from_slices(key, &counter).unwrap();
    let mut out = sample.plain.clone();
    if sample.subsamples.is_empty() {
        cipher.apply_keystream(&mut out);
        return out;
    }
    let mut at = 0;
    for (clear, protected) in &sample.subsamples {
        at += usize::from(*clear);
        let end = at + *protected as usize;
        cipher.apply_keystream(&mut out[at..end]);
        at = end;
    }
    out
}

fn aux_entry(sample: &SampleSpec, subsamples: bool) -> Vec<u8> {
    let mut out = sample.iv.clone();
    if subsamples {
        out.extend_from_slice(&(sample.subsamples.len() as u16).to_be_bytes());
        for (clear, protected) in &sample.subsamples {
            out.extend_from_slice(&clear.to_be_bytes());
            out.extend_from_slice(&protected.to_be_bytes());
        }
    }
    out
}

/// A segment's `moof` and `mdat`, or (`clear`) what they should become.
fn moof_mdat(spec: &FragmentSpec, clear: bool) -> Vec<u8> {
    let free = |kind: &'static [u8; 4]| if clear { b"free" } else { kind };
    let subsamples = spec
        .samples
        .iter()
        .any(|sample| !sample.subsamples.is_empty());
    let entries: Vec<Vec<u8>> = spec
        .samples
        .iter()
        .map(|sample| aux_entry(sample, subsamples))
        .collect();
    let payload: Vec<u8> = spec
        .samples
        .iter()
        .flat_map(|sample| {
            if clear {
                sample.plain.clone()
            } else {
                encrypt(&spec.key, sample)
            }
        })
        .collect();
    let prefix = if spec.aux == Aux::SaizSaio {
        entries.concat()
    } else {
        Vec::new()
    };
    let count = spec.samples.len() as u32;
    let build = |data_offset: i32, aux_offset: u32| {
        let same_size = spec
            .samples
            .first()
            .map_or(0, |sample| sample.plain.len() as u32);
        let mut tfhd_flags = if spec.base_is_moof { 0x02_0000 } else { 0 };
        let mut tfhd_fields = be32(spec.track_id).to_vec();
        if spec.sizes == Sizes::Tfhd {
            tfhd_flags |= 0x10;
            tfhd_fields.extend_from_slice(&be32(same_size));
        }
        let tfhd = full(b"tfhd", 0, tfhd_flags, &[&tfhd_fields]);
        let mut trun_flags = 0x101;
        if spec.sizes == Sizes::Trun {
            trun_flags |= 0x200;
        }
        let mut runs = be32(count).to_vec();
        runs.extend_from_slice(&data_offset.to_be_bytes());
        for sample in &spec.samples {
            runs.extend_from_slice(&be32(3000));
            if spec.sizes == Sizes::Trun {
                runs.extend_from_slice(&be32(sample.plain.len() as u32));
            }
        }
        let trun = full(b"trun", 0, trun_flags, &[&runs]);
        let senc_flags = spec.senc_flags.unwrap_or(if subsamples { 2 } else { 0 });
        let aux = match spec.aux {
            Aux::Senc => full(
                free(b"senc"),
                0,
                senc_flags,
                &[&be32(count), &entries.concat()],
            ),
            Aux::Piff => {
                let body = [
                    &PIFF[..],
                    &be32(senc_flags),
                    &be32(count),
                    &entries.concat(),
                ]
                .concat();
                boxed(free(b"uuid"), &[&body])
            }
            Aux::SaizSaio => {
                let sizes: Vec<u8> = entries.iter().map(|entry| entry.len() as u8).collect();
                [
                    full(free(b"saiz"), 0, 0, &[&[0], &be32(count), &sizes]),
                    full(free(b"saio"), 0, 0, &[&be32(1), &be32(aux_offset)]),
                ]
                .concat()
            }
        };
        let seig = if spec.seig {
            [
                seig_sbgp(free(b"sbgp"), count),
                seig_sgpd(&KID, 8, free(b"sgpd")),
            ]
            .concat()
        } else {
            Vec::new()
        };
        let traf = boxed(
            b"traf",
            &[
                &tfhd,
                &full(b"tfdt", 1, 0, &[&9000u64.to_be_bytes()]),
                &trun,
                &aux,
                &seig,
            ],
        );
        boxed(
            b"moof",
            &[
                &full(b"mfhd", 0, 0, &[&be32(1)]),
                &full(free(b"pssh"), 0, 0, &[&[0x10; 16], &be32(0)]),
                &traf,
            ],
        )
    };
    let size = build(0, 0).len();
    let body_at = size + 8;
    let moof = build((body_at + prefix.len()) as i32 + spec.shift, body_at as u32);
    [moof, boxed(b"mdat", &[&prefix, &payload])].concat()
}

fn segment(fragments: &[FragmentSpec], clear: bool) -> Vec<u8> {
    let mut out = boxed(b"styp", &[b"msdh", &[0; 4], b"msdh"]);
    for spec in fragments {
        out.extend(moof_mdat(spec, clear));
    }
    out
}

fn decrypts(fragments: &[FragmentSpec], tracks: &[CencTrack]) {
    let encrypted = segment(fragments, false);
    let expected = segment(fragments, true);
    assert_eq!(encrypted.len(), expected.len());
    assert_ne!(encrypted, expected);
    let clear = cenc_media_segment_decrypt(encrypted, tracks.to_vec(), KEY.to_vec()).unwrap();
    assert_eq!(clear, expected);
}

fn refused(segment: Vec<u8>, tracks: &[CencTrack]) -> CencError {
    cenc_media_segment_decrypt(segment, tracks.to_vec(), KEY.to_vec()).unwrap_err()
}

fn full_samples() -> Vec<SampleSpec> {
    vec![
        sample(0..40, &[1, 2, 3, 4, 5, 6, 7, 8], &[]),
        sample(40..57, &[9, 9, 9, 9, 9, 9, 9, 9], &[]),
        sample([], &[7; 8], &[]),
        sample(57..60, &[0xff; 8], &[]),
    ]
}

fn subsample_samples() -> Vec<SampleSpec> {
    vec![
        sample(0..60, &[0xa0; 16], &[(5, 20), (3, 0), (0, 17), (15, 0)]),
        sample(60..100, &[0xb0; 16], &[(7, 33)]),
        sample(100..110, &[0xc0; 16], &[(10, 0)]),
    ]
}

#[test]
fn limits_are_one_mebibyte_and_sixty_four() {
    let limits = cenc_limits();
    assert_eq!(limits.init_bytes, 1 << 20);
    assert_eq!(limits.segment_bytes, 64 << 20);
}

#[test]
fn video_init_names_its_track_and_clears_in_place() {
    let spec = InitSpec::default();
    let tracks = cenc_init_segment_tracks(init(&spec, false)).unwrap();
    assert_eq!(tracks, vec![track(1, 8, 0)]);
    let clear = cenc_init_segment_clear(init(&spec, false)).unwrap();
    assert_eq!(clear, init(&spec, true));
}

#[test]
fn audio_init_with_sixteen_byte_ivs_and_trex_size() {
    let spec = InitSpec {
        audio: true,
        track_id: 3,
        iv_size: 16,
        trex_size: 1024,
        tenc_version: 1,
        ..InitSpec::default()
    };
    let tracks = cenc_init_segment_tracks(init(&spec, false)).unwrap();
    assert_eq!(tracks, vec![track(3, 16, 1024)]);
    assert_eq!(
        cenc_init_segment_clear(init(&spec, false)).unwrap(),
        init(&spec, true)
    );
}

#[test]
fn clear_init_is_unchanged_and_lists_nothing() {
    let spec = InitSpec {
        encrypted: false,
        ..InitSpec::default()
    };
    let data = init(&spec, false);
    assert_eq!(cenc_init_segment_tracks(data.clone()).unwrap(), vec![]);
    assert_eq!(cenc_init_segment_clear(data.clone()).unwrap(), data);
}

#[test]
fn sample_table_encryption_groups_repeating_the_default_go() {
    let spec = InitSpec {
        stbl_seig: Some(KID),
        ..InitSpec::default()
    };
    assert_eq!(
        cenc_init_segment_clear(init(&spec, false)).unwrap(),
        init(&spec, true)
    );
    let other = InitSpec {
        stbl_seig: Some([0x42; 16]),
        ..InitSpec::default()
    };
    assert_eq!(
        cenc_init_segment_tracks(init(&other, false)),
        Err(CencError::Unsupported)
    );
}

#[test]
fn other_schemes_patterns_and_constant_ivs_are_unsupported() {
    for spec in [
        InitSpec {
            scheme: *b"cbcs",
            ..InitSpec::default()
        },
        InitSpec {
            scheme: *b"cens",
            ..InitSpec::default()
        },
        InitSpec {
            tenc_version: 1,
            pattern: 0x19,
            ..InitSpec::default()
        },
        InitSpec {
            iv_size: 0,
            constant_iv: vec![1; 16],
            ..InitSpec::default()
        },
        InitSpec {
            protected: 0,
            ..InitSpec::default()
        },
    ] {
        let data = init(&spec, false);
        assert_eq!(
            cenc_init_segment_tracks(data.clone()),
            Err(CencError::Unsupported)
        );
        assert_eq!(cenc_init_segment_clear(data), Err(CencError::Unsupported));
    }
}

#[test]
fn malformed_init_segments_are_refused() {
    let good = init(&InitSpec::default(), false);
    // Truncated, so the last box runs past the end.
    for cut in [1, 4, 100] {
        assert_eq!(
            cenc_init_segment_tracks(good[..good.len() - cut].to_vec()),
            Err(CencError::Malformed)
        );
    }
    // A size smaller than a header.
    let mut small = good.clone();
    small[..4].copy_from_slice(&be32(4));
    assert_eq!(cenc_init_segment_tracks(small), Err(CencError::Malformed));
    // A 64-bit size past the end.
    let mut large = good.clone();
    large.extend_from_slice(&[0, 0, 0, 1, b'f', b'r', b'e', b'e', 0, 0, 0, 0, 0, 0, 0, 99]);
    assert_eq!(cenc_init_segment_tracks(large), Err(CencError::Malformed));
    // No movie box.
    assert_eq!(
        cenc_init_segment_tracks(boxed(b"ftyp", &[b"iso6"])),
        Err(CencError::Malformed)
    );
    assert_eq!(
        cenc_init_segment_tracks(Vec::new()),
        Err(CencError::Malformed)
    );
    // A tenc box a byte shorter than its fields.
    let spec = InitSpec::default();
    let data = init(&spec, false);
    let at = box_at(&data, b"tenc");
    let mut short = data.clone();
    let size = u32::from_be_bytes(short[at..at + 4].try_into().unwrap());
    short[at..at + 4].copy_from_slice(&be32(size - 1));
    assert_eq!(cenc_init_segment_tracks(short), Err(CencError::Malformed));
}

#[test]
fn oversized_init_and_segment_are_refused() {
    let mut data = init(&InitSpec::default(), false);
    data.extend(boxed(b"free", &[&vec![0; 1 << 20]]));
    assert_eq!(cenc_init_segment_tracks(data), Err(CencError::Oversized));
    let mut segment = segment(&[fragment(1, full_samples())], false);
    segment.extend(boxed(b"free", &[&vec![0; 64 << 20]]));
    assert_eq!(refused(segment, &[track(1, 8, 0)]), CencError::Oversized);
}

#[test]
fn too_many_samples_are_refused() {
    // Runs without per-sample fields describe samples at no cost in bytes.
    let traf = |count: u32| {
        boxed(
            b"traf",
            &[
                &full(b"tfhd", 0, 0x02_0010, &[&be32(9), &be32(0)]),
                &full(b"trun", 0, 0, &[&be32(count)]),
            ],
        )
    };
    let moof = |count: u32| boxed(b"moof", &[&traf(count), &traf(count)]);
    let tracks = vec![track(1, 8, 0)];
    let fits = [moof(32_768), boxed(b"mdat", &[])].concat();
    assert!(cenc_media_segment_decrypt(fits, tracks.clone(), KEY.to_vec()).is_ok());
    let over = [moof(32_768), moof(1), boxed(b"mdat", &[])].concat();
    assert_eq!(
        cenc_media_segment_decrypt(over, tracks, KEY.to_vec()),
        Err(CencError::Oversized)
    );
}

#[test]
fn too_many_boxes_are_refused() {
    let mut data = init(&InitSpec::default(), false);
    for _ in 0..70_000 {
        data.extend(boxed(b"free", &[]));
    }
    assert_eq!(cenc_init_segment_tracks(data), Err(CencError::Oversized));
}

#[test]
fn whole_samples_with_eight_byte_ivs() {
    decrypts(&[fragment(1, full_samples())], &[track(1, 8, 0)]);
}

#[test]
fn subsamples_with_sixteen_byte_ivs() {
    decrypts(&[fragment(2, subsample_samples())], &[track(2, 16, 0)]);
}

#[test]
fn subsamples_with_eight_byte_ivs_in_piff_boxes() {
    let samples = vec![
        sample(0..48, &[1; 8], &[(16, 32)]),
        sample(48..64, &[2; 8], &[(1, 15)]),
    ];
    decrypts(
        &[FragmentSpec {
            aux: Aux::Piff,
            ..fragment(1, samples)
        }],
        &[track(1, 8, 0)],
    );
}

#[test]
fn senc_is_read_before_a_piff_box_beside_it() {
    let spec = fragment(1, full_samples());
    let insert = |clear: bool| {
        let mut data = segment(std::slice::from_ref(&spec), clear);
        // A PIFF box of garbage after senc, inside traf and moof.
        let piff = boxed(if clear { b"free" } else { b"uuid" }, &[&PIFF, &[0xee; 12]]);
        let at = box_at(&data, b"mdat");
        data.splice(at..at, piff.clone());
        for container in [b"traf", b"moof"] {
            let at = box_at(&data, container);
            let size = u32::from_be_bytes(data[at..at + 4].try_into().unwrap());
            data[at..at + 4].copy_from_slice(&be32(size + piff.len() as u32));
        }
        let at = box_at(&data, b"trun") + 16;
        let offset = u32::from_be_bytes(data[at..at + 4].try_into().unwrap());
        data[at..at + 4].copy_from_slice(&be32(offset + piff.len() as u32));
        data
    };
    let clear = cenc_media_segment_decrypt(insert(false), vec![track(1, 8, 0)], KEY.to_vec());
    assert_eq!(clear, Ok(insert(true)));
}

#[test]
fn auxiliary_information_from_saiz_and_saio() {
    decrypts(
        &[FragmentSpec {
            aux: Aux::SaizSaio,
            ..fragment(2, subsample_samples())
        }],
        &[track(2, 16, 0)],
    );
    decrypts(
        &[FragmentSpec {
            aux: Aux::SaizSaio,
            ..fragment(1, full_samples())
        }],
        &[track(1, 8, 0)],
    );
}

#[test]
fn sample_sizes_from_tfhd_or_trex() {
    let same = vec![sample(0..32, &[3; 8], &[]), sample(32..64, &[4; 8], &[])];
    decrypts(
        &[FragmentSpec {
            sizes: Sizes::Tfhd,
            ..fragment(1, same.clone())
        }],
        &[track(1, 8, 0)],
    );
    decrypts(
        &[FragmentSpec {
            sizes: Sizes::Trex,
            ..fragment(1, same.clone())
        }],
        &[track(1, 8, 32)],
    );
    // Without a size anywhere the samples cannot be found.
    let segment = segment(
        &[FragmentSpec {
            sizes: Sizes::Trex,
            ..fragment(1, same)
        }],
        false,
    );
    assert_eq!(refused(segment, &[track(1, 8, 0)]), CencError::Malformed);
}

#[test]
fn base_without_default_base_is_moof_and_two_fragments() {
    decrypts(
        &[
            FragmentSpec {
                base_is_moof: false,
                ..fragment(1, full_samples())
            },
            fragment(1, vec![sample(0..20, &[5; 8], &[])]),
        ],
        &[track(1, 8, 0)],
    );
}

#[test]
fn fragment_encryption_groups_repeating_the_default_go() {
    decrypts(
        &[FragmentSpec {
            seig: true,
            ..fragment(1, full_samples())
        }],
        &[track(1, 8, 0)],
    );
}

#[test]
fn a_clear_track_not_named_stays_as_it_is() {
    let plain = boxed(
        b"moof",
        &[
            &full(b"mfhd", 0, 0, &[&be32(1)]),
            &boxed(
                b"traf",
                &[
                    &full(b"tfhd", 0, 0x02_0000, &[&be32(9)]),
                    &full(b"trun", 0, 0x201, &[&be32(1), &be32(0x50), &be32(4)]),
                ],
            ),
        ],
    );
    let data = [plain, boxed(b"mdat", &[b"abcd"])].concat();
    let clear = cenc_media_segment_decrypt(data.clone(), vec![track(1, 8, 0)], KEY.to_vec());
    assert_eq!(clear, Ok(data));
}

#[test]
fn the_key_and_tracks_are_checked() {
    let data = segment(&[fragment(1, full_samples())], false);
    let tracks = [track(1, 8, 0)];
    for key in [vec![], vec![0; 15], vec![0; 17], vec![0; 32]] {
        assert_eq!(
            cenc_media_segment_decrypt(data.clone(), tracks.to_vec(), key),
            Err(CencError::InvalidKey)
        );
    }
    let invalid = [
        vec![track(1, 12, 0)],
        vec![track(1, 0, 0)],
        vec![track(0, 8, 0)],
        vec![track(1, 8, 0), track(1, 8, 0)],
        vec![CencTrack {
            key_id: "fedcba98765432100011223344556677".to_owned(),
            ..track(1, 8, 0)
        }],
        vec![CencTrack {
            key_id: "fedcba98-7654-3210-0011-22334455667g".to_owned(),
            ..track(1, 8, 0)
        }],
        (1..=17).map(|id| track(id, 8, 0)).collect(),
    ];
    for tracks in invalid {
        assert_eq!(
            cenc_media_segment_decrypt(data.clone(), tracks, KEY.to_vec()),
            Err(CencError::InvalidTracks)
        );
    }
    // Upper-case key IDs are the same key ID.
    let upper = CencTrack {
        key_id: KID_TEXT.to_uppercase(),
        ..track(1, 8, 0)
    };
    assert!(cenc_media_segment_decrypt(data.clone(), vec![upper], KEY.to_vec()).is_ok());
    // One key cannot serve two key IDs.
    let two = vec![
        track(1, 8, 0),
        CencTrack {
            track_id: 2,
            key_id: "00000000-0000-0000-0000-000000000001".to_owned(),
            ..track(1, 8, 0)
        },
    ];
    assert_eq!(
        cenc_media_segment_decrypt(data, two, KEY.to_vec()),
        Err(CencError::Unsupported)
    );
}

#[test]
fn protected_fragments_of_unnamed_tracks_are_refused() {
    let data = segment(&[fragment(1, full_samples())], false);
    assert_eq!(
        refused(data.clone(), &[track(2, 8, 0)]),
        CencError::UnknownTrack
    );
    assert_eq!(refused(data, &[]), CencError::UnknownTrack);
}

#[test]
fn malformed_media_segments_are_refused() {
    let tracks = [track(1, 8, 0)];
    // A sample past the mdat, or starting inside the moof.
    for shift in [1, -1, 1000, -1000] {
        let data = segment(
            &[FragmentSpec {
                shift,
                ..fragment(1, full_samples())
            }],
            false,
        );
        assert_eq!(refused(data, &tracks), CencError::Malformed, "{shift}");
    }
    // IV size disagreeing with senc's length.
    let data = segment(&[fragment(1, full_samples())], false);
    assert_eq!(
        refused(data.clone(), &[track(1, 16, 0)]),
        CencError::Malformed
    );
    // Truncated.
    assert_eq!(
        refused(data[..data.len() - 1].to_vec(), &tracks),
        CencError::Malformed
    );
    // Subsamples not adding up to the sample.
    let wrong = vec![sample(0..30, &[1; 8], &[(5, 20)])];
    let data = segment(&[fragment(1, wrong)], false);
    assert_eq!(refused(data, &tracks), CencError::Malformed);
    // senc's sample count disagreeing with the run's.
    let data = segment(&[fragment(1, full_samples())], false);
    let at = box_at(&data, b"senc") + 12;
    let mut miscounted = data.clone();
    miscounted[at..at + 4].copy_from_slice(&be32(3));
    assert_eq!(refused(miscounted, &tracks), CencError::Malformed);
    // A second fragment whose sample is the first fragment's.
    let first = fragment(1, vec![sample(0..16, &[1; 8], &[])]);
    let moof_size = moof_mdat(&first, false).len() - 8 - 16;
    let second = FragmentSpec {
        shift: -(moof_size as i32 + 8) - 16,
        ..first.clone()
    };
    let data = segment(&[first, second], false);
    assert_eq!(refused(data, &tracks), CencError::Malformed);
}

#[test]
fn unsupported_fragments_are_refused() {
    let tracks = [track(1, 8, 0)];
    // senc overriding the track's protection.
    let data = segment(
        &[FragmentSpec {
            senc_flags: Some(1),
            ..fragment(1, full_samples())
        }],
        false,
    );
    assert_eq!(refused(data, &tracks), CencError::Unsupported);
    // An explicit base data offset.
    let mut data = segment(&[fragment(1, full_samples())], false);
    let at = box_at(&data, b"tfhd") + 8;
    data[at + 3] |= 0x01;
    assert_eq!(refused(data, &tracks), CencError::Unsupported);
}

#[test]
fn nist_ctr_aes128_vector() {
    // NIST SP 800-38A, F.5.1 CTR-AES128: the samples hold its ciphertext,
    // and a 16-byte IV is its initial counter block.
    let key: [u8; 16] = hex("2b7e151628aed2a6abf7158809cf4f3c").try_into().unwrap();
    let iv = hex("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff");
    let plain = hex(concat!(
        "6bc1bee22e409f96e93d7e117393172a",
        "ae2d8a571e03ac9c9eb76fac45af8e51",
        "30c81c46a35ce411e5fbc1191a0a52ef",
        "f69f2445df4f9b17ad2b417be66c3710"
    ));
    let cipher = hex(concat!(
        "874d6191b620e3261bef6864990db6ce",
        "9806f66b7970fdff8617187bb9fffdff",
        "5ae4df3edbd5d35e5b4f09020db03eab",
        "1e031dda2fbe03d1792170a0f3009cee"
    ));
    let spec = fragment(2, vec![sample(plain.clone(), &iv, &[])]);
    let clear = segment(std::slice::from_ref(&spec), true);
    let mut encrypted = segment(std::slice::from_ref(&spec), false);
    let at = encrypted.len() - cipher.len();
    encrypted[at..].copy_from_slice(&cipher);
    assert_eq!(
        cenc_media_segment_decrypt(encrypted, vec![track(2, 16, 0)], key.to_vec()),
        Ok(clear)
    );
}

#[test]
fn a_sixteen_byte_counter_wraps_within_its_low_64_bits() {
    use aes::cipher::{BlockCipherEncrypt, KeyInit};
    let iv = [[0x5a; 8], [0xff; 8]].concat();
    let spec = fragment(2, vec![sample(vec![0; 32], &iv, &[])]);
    // Zeros in the samples: decrypting them gives the keystream.
    let mut data = segment(std::slice::from_ref(&spec), false);
    let payload = data.len() - 32;
    data[payload..].fill(0);
    let keystream = cenc_media_segment_decrypt(data, vec![track(2, 16, 0)], KEY.to_vec()).unwrap();
    let keystream = &keystream[payload..];
    let aes = Aes128::new_from_slice(&KEY).unwrap();
    let mut first = aes::Block::default();
    first.copy_from_slice(&iv);
    aes.encrypt_block(&mut first);
    let mut second = aes::Block::default();
    second[..8].copy_from_slice(&[0x5a; 8]);
    aes.encrypt_block(&mut second);
    assert_eq!(&keystream[..16], &first[..]);
    assert_eq!(&keystream[16..], &second[..]);
}

#[test]
fn a_wrong_key_gives_other_bytes_of_the_same_length() {
    let fragments = [FragmentSpec {
        key: *b"some other key!!",
        ..fragment(1, full_samples())
    }];
    let encrypted = segment(&fragments, false);
    let clear =
        cenc_media_segment_decrypt(encrypted.clone(), vec![track(1, 8, 0)], KEY.to_vec()).unwrap();
    assert_eq!(clear.len(), encrypted.len());
    assert_ne!(clear, segment(&fragments, true));
}

/// Where the first box of `kind` starts.
fn box_at(data: &[u8], kind: &[u8; 4]) -> usize {
    data.windows(4).position(|window| window == kind).unwrap() - 4
}

fn hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}
