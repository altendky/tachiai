//! Typed setup and account records for Tachiai applications.
//!
//! One model, one canonical serialized form and one set of validation rules
//! for every platform ([design](../../docs/src/project/core-data-model.md)).
//! Platforms keep their storage locations, locks and encryption; the model
//! parses, validates and serializes. It never reads files, encrypts, logs or
//! sends.
//!
//! Every exported item carries `#[export]` (`tachiai-core-macros`): exported
//! records are the binding form (plain fields, validated by the functions that
//! take them), documents use the canonical codec in [`json`], and records that
//! hold a [`secret::Secret`] are opaque handles in every binding.

pub(crate) use tachiai_core_macros::export;

#[cfg(feature = "uniffi")]
uniffi::setup_scaffolding!();

#[cfg(feature = "wasm")]
mod wasm;

pub mod document;
pub mod encoding;
pub mod error;
pub mod grant;
pub mod id;
pub mod json;
pub mod keys;
pub mod legacy;
pub mod limits;
pub mod link;
pub mod pair_offset;
pub mod provider;
pub mod provider_data;
pub mod quality;
pub mod replay_position;
pub mod resource;
pub mod route;
pub mod secret;
pub mod selection;
pub mod setup;
pub mod sign_in_settings;
pub mod stream;
pub mod text;
pub mod text_settings;

pub use error::{DocumentError, MigrationError, ModelError, Reason, RecordError};
pub use json::ExtraField;
pub use resource::{Intent, PlaybackKind, Resource, Service};
pub use secret::Secret;
