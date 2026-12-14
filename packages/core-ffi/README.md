# Native bindings

This crate links `tachiai-core`, built with its `uniffi` feature, into the
`tachiai_core_ffi` shared and static library. The UniFFI records, enums and
functions are the core's own `#[export]` items; this crate has no code of its
own and no mirror types. Kotlin and Swift receive typed snapshots, optional
signed millisecond values and target-bearing plan variants. There is no JSON
command protocol or platform-specific sentinel in this API. The binding
configuration is `packages/core/uniffi.toml`.

`bash scripts/build-core-bindings.sh` builds the host shared library and generates
Kotlin and Swift source bindings with the locked runtime/generator version.
Generated sources are in `build/core/bindings/{kotlin,swift}` and are rebuilt
alongside the library; the build then checks that every `#[export]` item is
present in both (`tools/core-exports`). The Android library module at `apps/android/core` packages
the Kotlin bindings, native ABIs and JNA dependency for application reuse.

Swift sources, a C FFI header and module map can be generated on Linux. On
macOS, `bash scripts/build-core-apple.sh` builds iOS and tvOS device and
Simulator static libraries and packages them with the matching bindings as the
Swift package `build/core/apple/TachiaiCore` (manifest in `apple/`), which
`apps/apple` uses. The bindings come from the first of those libraries, so no
host library is built there. Simulator UI tests and
unsigned device builds are not evidence of behavior on physical devices.

The `0.1.0` API is evolving. Keep generated bindings and native libraries from
the same build; UniFFI's compatibility/checksum validation remains enabled.
Android application identifiers, saved configuration and historical class names
are handled by the application adapter and are not library compatibility rules.
