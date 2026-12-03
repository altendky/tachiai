# tachiai-model

Typed setup and account records for Tachiai applications: provider instances,
configured streams, viewer selection, text settings, saved route profiles,
pair offsets, replay positions and account grants, with one canonical JSON
form, one set of validation rules and migrations from each platform's legacy
formats. See the [data model design](../../docs/src/project/core-data-model.md).

The crate parses, validates and serializes. It never reads files, encrypts,
logs or sends anything; platforms keep their storage, locks and encryption.
Secrets are `Secret` values (redacted `Debug`, no `Display`, no serde, zeroized
on drop), and records holding them are opaque handles in every binding.

Every exported item carries `#[export]`, so the Kotlin/Swift (UniFFI namespace
`tachiai_model`, Kotlin package `net.fstab.tachiai.model`) and TypeScript
bindings come from the same definitions as `tachiai-core`'s. The TypeScript
bindings are their own WebAssembly module, `tachiai_model_web`
(`packages/model-web`), apart from the playback core's. Conformance
vectors are under `conformance/model/` and run in Rust
(`tests/conformance/`), Kotlin and JavaScript.
