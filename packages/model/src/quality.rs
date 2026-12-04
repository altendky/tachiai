//! A stream's quality preference: Auto (`None`) or a requested track.
//!
//! Rules from Android (`A/platform/media/NativeQualityPreference.kt`,
//! `NativePlayerQuality.kt`). An unknown well-formed codec token is kept as
//! unsupported.

use crate::error::{ModelError, Reason, field};
use crate::export;
use crate::id::is_token;
use crate::json::{ExtraField, Json, ObjectReader, ObjectWriter};

pub const MAX_BITRATE_BPS: i64 = 1_000_000_000;
pub const MAX_DIMENSION: i64 = 16_384;
pub const MAX_CHANNEL_COUNT: i64 = 64;
pub const MAX_SAMPLE_RATE_HZ: i64 = 768_000;

#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoCodec {
    Avc,
    Hevc,
    Av1,
    Vp8,
    Vp9,
    Unsupported { token: String },
}

#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AudioCodec {
    Aac,
    Opus,
    Vorbis,
    Ac3,
    Eac3,
    Mp3,
    Unsupported { token: String },
}

impl VideoCodec {
    pub fn token(&self) -> &str {
        match self {
            VideoCodec::Avc => "avc",
            VideoCodec::Hevc => "hevc",
            VideoCodec::Av1 => "av1",
            VideoCodec::Vp8 => "vp8",
            VideoCodec::Vp9 => "vp9",
            VideoCodec::Unsupported { token } => token,
        }
    }

    pub fn from_token(token: &str) -> Option<Self> {
        Some(match token {
            "avc" => VideoCodec::Avc,
            "hevc" => VideoCodec::Hevc,
            "av1" => VideoCodec::Av1,
            "vp8" => VideoCodec::Vp8,
            "vp9" => VideoCodec::Vp9,
            _ if is_token(token) => VideoCodec::Unsupported {
                token: token.to_owned(),
            },
            _ => return None,
        })
    }
}

impl AudioCodec {
    pub fn token(&self) -> &str {
        match self {
            AudioCodec::Aac => "aac",
            AudioCodec::Opus => "opus",
            AudioCodec::Vorbis => "vorbis",
            AudioCodec::Ac3 => "ac3",
            AudioCodec::Eac3 => "eac3",
            AudioCodec::Mp3 => "mp3",
            AudioCodec::Unsupported { token } => token,
        }
    }

    pub fn from_token(token: &str) -> Option<Self> {
        Some(match token {
            "aac" => AudioCodec::Aac,
            "opus" => AudioCodec::Opus,
            "vorbis" => AudioCodec::Vorbis,
            "ac3" => AudioCodec::Ac3,
            "eac3" => AudioCodec::Eac3,
            "mp3" => AudioCodec::Mp3,
            _ if is_token(token) => AudioCodec::Unsupported {
                token: token.to_owned(),
            },
            _ => return None,
        })
    }
}

/// A requested video track.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoRequest {
    pub codec: VideoCodec,
    /// `1..=1_000_000_000`, or `None` when the track states no bitrate.
    pub bitrate_bps: Option<i64>,
    /// `1..=16384`.
    pub width: i64,
    /// `1..=16384`.
    pub height: i64,
}

/// A requested audio track.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioRequest {
    pub codec: AudioCodec,
    pub bitrate_bps: Option<i64>,
    /// `1..=64`.
    pub channel_count: i64,
    /// `1..=768000`.
    pub sample_rate_hz: i64,
}

/// `None` is Auto for that track kind.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct QualityPreference {
    pub video: Option<VideoRequest>,
    pub audio: Option<AudioRequest>,
}

fn range(value: i64, max: i64, path: String) -> Result<(), ModelError> {
    if (1..=max).contains(&value) {
        Ok(())
    } else {
        Err(ModelError::new(path, Reason::OutOfRange))
    }
}

fn check_bitrate(value: Option<i64>, path: &str) -> Result<(), ModelError> {
    value.map_or(Ok(()), |bitrate| {
        range(bitrate, MAX_BITRATE_BPS, field(path, "bitrateBps"))
    })
}

impl VideoRequest {
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if let VideoCodec::Unsupported { token } = &self.codec
            && VideoCodec::from_token(token).as_ref() != Some(&self.codec)
        {
            return Err(ModelError::new(field(path, "codec"), Reason::Pattern));
        }
        check_bitrate(self.bitrate_bps, path)?;
        range(self.width, MAX_DIMENSION, field(path, "width"))?;
        range(self.height, MAX_DIMENSION, field(path, "height"))
    }
}

impl AudioRequest {
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if let AudioCodec::Unsupported { token } = &self.codec
            && AudioCodec::from_token(token).as_ref() != Some(&self.codec)
        {
            return Err(ModelError::new(field(path, "codec"), Reason::Pattern));
        }
        check_bitrate(self.bitrate_bps, path)?;
        range(
            self.channel_count,
            MAX_CHANNEL_COUNT,
            field(path, "channelCount"),
        )?;
        range(
            self.sample_rate_hz,
            MAX_SAMPLE_RATE_HZ,
            field(path, "sampleRateHz"),
        )
    }
}

impl QualityPreference {
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if let Some(video) = &self.video {
            video.check(&field(path, "video"))?;
        }
        if let Some(audio) = &self.audio {
            audio.check(&field(path, "audio"))?;
        }
        Ok(())
    }

    /// Whether either track names a codec this version does not support.
    pub fn is_unsupported(&self) -> bool {
        matches!(
            self.video,
            Some(VideoRequest {
                codec: VideoCodec::Unsupported { .. },
                ..
            })
        ) || matches!(
            self.audio,
            Some(AudioRequest {
                codec: AudioCodec::Unsupported { .. },
                ..
            })
        )
    }

    /// The canonical object; unknown fields come from `extra` at `relative`
    /// (`relative.video`, `relative.audio` for the tracks).
    pub fn to_json(
        &self,
        extra: &[ExtraField],
        relative: &str,
        path: &str,
    ) -> Result<Json, ModelError> {
        let video = match &self.video {
            None => Json::Null,
            Some(video) => ObjectWriter::new()
                .string("codec", video.codec.token())
                .optional_int("bitrateBps", video.bitrate_bps)
                .int("width", video.width)
                .int("height", video.height)
                .finish(extra, &field(relative, "video"), &field(path, "video"))?,
        };
        let audio = match &self.audio {
            None => Json::Null,
            Some(audio) => ObjectWriter::new()
                .string("codec", audio.codec.token())
                .optional_int("bitrateBps", audio.bitrate_bps)
                .int("channelCount", audio.channel_count)
                .int("sampleRateHz", audio.sample_rate_hz)
                .finish(extra, &field(relative, "audio"), &field(path, "audio"))?,
        };
        ObjectWriter::new()
            .field("video", video)
            .field("audio", audio)
            .finish(extra, relative, path)
    }

    pub fn read(
        value: Json,
        path: &str,
        extra: &mut Vec<ExtraField>,
        relative: &str,
    ) -> Result<Self, ModelError> {
        let mut reader = ObjectReader::new(value, path)?;
        let video = match reader.optional("video") {
            None => None,
            Some(value) => {
                let at = reader.at("video");
                let mut track = ObjectReader::new(value, &at)?;
                let codec_text = track.string("codec")?;
                let codec = VideoCodec::from_token(&codec_text)
                    .ok_or_else(|| track.error("codec", Reason::Pattern))?;
                let bitrate_bps = track.optional_int("bitrateBps", 1, MAX_BITRATE_BPS)?;
                let width = track.int("width", 1, MAX_DIMENSION)?;
                let height = track.int("height", 1, MAX_DIMENSION)?;
                track.finish(extra, &field(relative, "video"))?;
                Some(VideoRequest {
                    codec,
                    bitrate_bps,
                    width,
                    height,
                })
            }
        };
        let audio = match reader.optional("audio") {
            None => None,
            Some(value) => {
                let at = reader.at("audio");
                let mut track = ObjectReader::new(value, &at)?;
                let codec_text = track.string("codec")?;
                let codec = AudioCodec::from_token(&codec_text)
                    .ok_or_else(|| track.error("codec", Reason::Pattern))?;
                let bitrate_bps = track.optional_int("bitrateBps", 1, MAX_BITRATE_BPS)?;
                let channel_count = track.int("channelCount", 1, MAX_CHANNEL_COUNT)?;
                let sample_rate_hz = track.int("sampleRateHz", 1, MAX_SAMPLE_RATE_HZ)?;
                track.finish(extra, &field(relative, "audio"))?;
                Some(AudioRequest {
                    codec,
                    bitrate_bps,
                    channel_count,
                    sample_rate_hz,
                })
            }
        };
        reader.finish(extra, relative)?;
        Ok(Self { video, audio })
    }
}

/// Why a quality preference is invalid, or `None`.
#[export]
pub fn quality_preference_problem(quality: QualityPreference) -> Option<ModelError> {
    quality.check("").err()
}
