# Shared Rust core

The Cargo workspace separates reusable product rules from application hosts.
The first extracted behavior is playback timing: absolute and relative seek
planning, live-default recovery planning and checked content-clock arithmetic.
It is used by the Android application's existing HLS and DASH hosts through a
separate Android library module, and by the web interface's owned-media seek
commands. The second is the [feed-failure engine](#feed-failures), which
Android uses for its feed failures, waiting, automatic feed recovery and ended
feeds. The core does not own players, accounts, routes, networking, secrets,
persistence or a user interface.

## Direction

On 2026-12-03 the user decided to grow the core so that behavior is defined
once and each platform keeps only its native UI and effects
([#991](https://github.com/altendky/tachiai/issues/991)). Phase 1, the binding
infrastructure described here, makes adding a shared type or function cheap and
safe; later phases move data models, decision engines and a shared text catalog
into the core. The principles for everything that moves in:

1. **Decisions and data in the core; effects stay native.** Players, DRM,
   WebViews, sockets, route processes, storage, keystore/`safeStorage`,
   lifecycle, rendering and input remain platform code. Platforms send events
   in and carry out the returned effects.
2. **Typed data models** with one canonical serialized form: stored documents
   use `tachiai-model`'s canonical JSON; values crossing the bindings use the
   serde form below. Each platform keeps its own storage location and
   encryption.
3. **Secrets are redacting typed values** inside the core: no `Display`, a
   `Debug` that prints only `Secret(<redacted>)` (decision Q6 of the
   [data model](core-data-model.md)), no serde, never inside error values,
   zeroized where possible. The core never
   logs, persists or sends them; encryption and storage stay native. Protected
   media and DRM keys never reach app code. Generated Kotlin data classes and
   Swift structs print every field (`toString`, `description`), so a secret
   is never a field of an exported record: records holding secrets cross the
   bindings as opaque handles, and named `reveal_*` functions return a value
   only for the native effect that needs it.
4. **Normalized inputs.** Platform specifics such as Media3 states and player
   codes, Shaka errors and Electron details are mapped to neutral categories
   before they reach the core.
5. **Structured messages.** The core returns a reason plus data (for example
   `{ kind, routeNames, atMs }`), never user-visible English. Text comes from
   one shared string catalog generated for each platform; local time
   formatting stays native.
6. **Approved differences are capability flags** passed in by the host, never
   per-platform branches inside the core.
7. **Conformance vectors**: shared input/expected JSON files run by the Rust
   tests and by the Kotlin and TypeScript suites through each binding.
8. **Common UX still applies.** Moving logic changes no approval rule. Where
   the platforms disagree today, the shared rule is Android's; any new visible
   difference still needs user approval.

## Packages and consumers

| Item | Purpose | Consumer |
| --- | --- | --- |
| `packages/core` / `tachiai-core` | Domain library: typed snapshots, plans and functions, each with one `#[export]` definition. Depends on `serde`; `uniffi` and `wasm` features add the bindings | Other Rust applications and the binding libraries |
| `packages/model` / `tachiai-model` | Typed setup and account records with one canonical JSON form, validation, public-link parsing, route profiles, grants and legacy migrations ([design](core-data-model.md)); its own UniFFI namespace | The binding libraries and `tachiai-sync` |
| `packages/core-macros` | The `#[export]` attribute that derives the serde form and generates the UniFFI and wasm-bindgen exports | `tachiai-core` and `tachiai-model` |
| `packages/core-ffi` | Links `tachiai-core` and `tachiai-model` with their `uniffi` features into the `tachiai_core_ffi` shared/static library | Generated Kotlin and Swift bindings |
| `packages/core-web` | Links `tachiai-core` with its `wasm` feature into the `tachiai_core_web` WebAssembly module, generated as a browser ES module and a Node CommonJS module | The web interface and Electron's main process |
| `packages/model-web` | Links `tachiai-model` with its `wasm` feature into a separate `tachiai_model_web` module, generated the same way, so loading the playback core never loads the model | Web and desktop setup code, as it moves to the model |
| `packages/sync` / `tachiai-sync` | Canonical setup sync schema and merge engine ([design](setup-sync.md)); validates fields with `tachiai-model`'s rules | Platform sync adapters, through bindings added with them |
| `tools/core-bindgen` | UniFFI generator pinned to the native runtime version | Local builds and CI |
| `tools/core-exports` | Lists the `#[export]` items from the Rust source and checks every generated binding and the vectors against it | Local builds and CI |
| `conformance/` | Shared input/expected vectors | Rust, Kotlin and TypeScript test runners |
| `apps/android/core` / `:core` | Reusable Android library containing Kotlin bindings and native runtime dependencies | Android applications, including `:app` |
| `apps/desktop/src/core.ts` | Loads the Node module in Electron's main process | Not called by product code yet |

The core has no Android, Media3, JVM or JavaScript dependency; UniFFI,
wasm-bindgen and tsify are optional and only enabled by the binding libraries.
There are no hand-written binding mirrors: the binding libraries contain no
code beyond re-exporting the core. The Rust consumer example and the
JavaScript tests illustrate use without Tachiai's Android app. The generated
Android library has its own namespace and no dependency on the app's
activities, Compose UI, saved configuration or provider code.

Generated bindings and libraries are one versioned unit. UniFFI's generated
compatibility checks remain enabled; there is no duplicate Kotlin algorithm or
silent fallback if the native library is missing or incompatible. This is an
initial `0.1` API, not a promise of stable Rust/native ABI or saved-data format.

### Dependencies

`serde` (with `derive`) is a normal dependency of `tachiai-core`. The data
models of phase 2 need one canonical serialized form shared by storage
migration, sync and the conformance vectors, and the web binding marshals
through serde, so the earlier "dependency-free" goal no longer applies. The
core still has no I/O, networking, platform or binding dependency in its
default build. New core dependencies are pinned exactly (`=x.y.z`), at least
two weeks old, with licenses compatible with MIT OR Apache-2.0; the binding
build retains their notices (`packages/core-ffi/collect-licenses.py`).

## Bindings from one definition

Each exported struct, enum and function in `tachiai-core` carries
`#[export]` (from `tachiai-core-macros`). The attribute adds:

- **Always:** `serde` derives in the canonical form: struct fields in
  camelCase; fieldless enums as camelCase strings; enums with data as objects
  tagged by `kind` (`{ "kind": "clamped", "targetMs": 0 }`), with camelCase
  fields. Absent values (`None`) are `null`.
- **Feature `uniffi`:** `uniffi::Record`/`uniffi::Enum` derives and
  `uniffi::export`, built with macro scaffolding
  ([#800](https://github.com/altendky/tachiai/issues/800)). `uniffi.toml` in
  `packages/core` keeps the Kotlin package `net.fstab.tachiai.core`, the Swift
  module `TachiaiCore` and the library name `tachiai_core_ffi`.
- **Feature `wasm`:** `tsify` TypeScript declarations for each type and, for
  each function, a wasm-bindgen export named in camelCase whose parameters and
  result are plain JavaScript values converted with `serde-wasm-bindgen`. The
  declarations give the real types, so `planAbsoluteSeek(context:
  SeekContext | null | undefined, targetMs: number): SeekPlan` and `SeekPlan`
  is a discriminated union. Results are plain objects: there is nothing to
  `free()`.

| Rust | Kotlin | Swift | TypeScript / JSON |
| --- | --- | --- | --- |
| `i64` (and other integers) | `Long` (`Int`, …) | `Int64` (…) | `number` |
| `bool`, `String`, `f64` | `Boolean`, `String`, `Double` | `Bool`, `String`, `Double` | `boolean`, `string`, `number` |
| `Option<T>` | `T?` | `T?` | `T \| null` (arguments may also be `undefined`) |
| `Vec<T>` | `List<T>` | `[T]` | `T[]` |
| `#[export] struct` | `data class` | `struct` | `interface` |
| `#[export] enum` (fieldless) | `enum class` | `enum` | string union |
| `#[export] enum` (with data) | `sealed class` | `enum` with associated values | union tagged by `kind` |

Integers cross into JavaScript as `number`. Every clock in Tachiai is
milliseconds well inside the safe-integer range, so the bindings refuse rather
than round: an argument that is not a safe integer (`Number.isSafeInteger`,
or an in-range `bigint`) throws `TypeError`, and a result outside the range
throws `RangeError`. Any argument of the wrong shape throws `TypeError` naming
the function and parameter; messages never quote the rejected value. Kotlin
and Swift keep the full signed 64-bit range.

`#[export]` accepts owned values of the types above and other `#[export]`
types, plus three kinds of top-level value that phase 2 needed:

| Rust | Kotlin | Swift | TypeScript |
| --- | --- | --- | --- |
| `Vec<u8>` parameter or result | `ByteArray` | `Data` | `Uint8Array` |
| `#[export(opaque)] struct`, taken as `&T` and returned as `Arc<T>` | class (`AutoCloseable`) | class | class with `free()` |
| `Result<T, E>` with an `#[export(error)] enum E` | throws `EException` (`…Error` becomes `…Exception`) | `throws` `E` | throws an `Error` whose `name` is `E` and whose `detail` is the canonical value |

- **Errors** (`#[export(error)]`) are always tagged by `kind` in their
  canonical form, so every binding sees the same classes. The attribute
  implements `Display` as `Type.variant`, never a field value, and errors
  carry no input values.
- **Opaque handles** (`#[export(opaque)]`) have no serialized form and print
  no fields in any binding: a Kotlin or Swift class wrapping a pointer, a
  JavaScript class holding only `__wbg_ptr`. Records that hold secrets cross
  the bindings this way (generated Kotlin data classes and Swift structs
  print every field, so a secret is never a record field). Their fields stay
  private to the crate. Release Kotlin handles with `close()` and JavaScript
  handles with `free()`; Kotlin also releases them on garbage collection.
- Each crate that uses `#[export]` provides `crate::wasm` (the marshalling
  helpers) and its own `uniffi::setup_scaffolding!()`, so it is its own UniFFI
  namespace: `tachiai-model` is generated as the Kotlin package
  `net.fstab.tachiai.model` and the Swift module `TachiaiModel`. Each crate is
  also its own JavaScript module (`tachiai_core_web`, `tachiai_model_web`).
  Exported function and type names must be unique across crates, as
  `exports.json` lists them by name.

Generics, `self`, `HashMap`, references other than opaque parameters, and
opaque values inside records, options or lists are refused at compile time
until a phase needs them; add each to the attribute together with its mapping
in all three bindings and the runners.

### Adding a type or function

1. Define it in `packages/core/src` with `#[export]` and documentation (the
   doc comments become Kotlin KDoc, Swift docs and TSDoc):

   ```rust
   #[export]
   #[derive(Debug, Clone, PartialEq, Eq)]
   pub struct FeedWindow {
       pub start_ms: i64,
       pub end_ms: Option<i64>,
   }

   /// Whether `at_ms` falls inside the window; an open window has no end.
   #[export]
   pub fn window_contains(window: FeedWindow, at_ms: i64) -> bool {
       at_ms >= window.start_ms && window.end_ms.is_none_or(|end| at_ms <= end)
   }
   ```

2. Add a vector suite, for example `conformance/feed/window-contains.json`
   (format below), and one line naming the function and its parameters in the
   `functions!` table of `packages/core/tests/conformance.rs`:
   `window_contains(window, at_ms);`. A model function goes under
   `conformance/model/` and into its area's table in
   `packages/model/tests/conformance/`, with each parameter's kind:
   `abema_grant_info(opaque grant) -> plain;`, or `-> opaque or error` for a
   function returning `Result<Arc<T>, E>`.
3. Run `mise run core`. The bindings now offer `windowContains(window, atMs)`
   in Kotlin (`net.fstab.tachiai.core`), Swift (`TachiaiCore`) and TypeScript
   (`window: FeedWindow`, a plain object), and every runner executes the new
   vectors. The Kotlin and TypeScript runners need no per-function code.
4. Call it from the platforms, after normalizing their inputs.

### Export checks

`tools/core-exports` lists the `#[export]` items by parsing each binding
crate's Rust source (`--module tachiai_core=packages/core/src --module
tachiai_model=packages/model/src`), writes `build/core/exports.json` and fails
the build when an item is missing from its crate's generated Kotlin, Swift or
TypeScript declarations, when a JavaScript module exports a function that is
not one of its crate's `#[export]` functions, or when an exported function has
no vector suite. The listing records each function's module, parameter kinds (`plain`,
`bytes`, `opaque`), result kind and thrown error type, and each type's kind
(`record`, `enum`, `error`, `opaque`); the Kotlin and JavaScript runners use it
to convert vector values. The list does not come from UniFFI or
wasm-bindgen metadata, so bindings that silently lose their exports, as in
[#800](https://github.com/altendky/tachiai/issues/800), fail. The Kotlin test
(`:core`) and the Node test (`packages/core-web/tests`) also check from
`exports.json` that every function is callable with the listed parameter names
and every type is loadable.

## Conformance vectors

Vectors are JSON files anywhere under `conformance/`, one function per file:

```json
{
  "function": "plan_relative_seek",
  "description": "What the suite covers.",
  "cases": [
    {
      "name": "delta 5000 from 20000",
      "input": { "context": { "positionMs": 20000, "durationMs": 60000, "...": "every field" }, "deltaMs": 5000 },
      "expected": { "kind": "requested", "targetMs": 25000 }
    }
  ]
}
```

- `function` is the Rust name. `input` holds the named arguments (camelCase);
  `expected` is the result in the canonical form.
- Inputs must be canonical: every field present and `null` for `None`. The
  Rust runner re-serializes each argument and rejects anything else, so a
  misspelled key cannot silently become `None` on one platform. Unknown suite
  or case fields, duplicate case names and empty suites fail.
- Every integer must be a JavaScript safe integer. Behavior at the signed
  64-bit limits stays in the Rust tests (`packages/core/tests`).
- Case names say what the case shows; the runners report the file and name of
  each failure.
- A function returning a structured message may give each case's exact
  English as `text` (a string, or `null` for no text). The core has no text,
  so the Rust and binding runners only check that `text` is a string or null;
  each platform's text test renders `expected` with its own table and compares.
  Times stay native, so text uses a token clock: `{time:N}` is epoch N as the
  device's short local time, `{timeSeconds:N}` with seconds, `{weekday:N}` its
  short weekday, and "another local day" compares UTC days. `{title}` is a
  title the host adds. Android's check is `FeedTextConformanceTest` in `:app`,
  which shares `:core`'s runner (`apps/android/core/src/conformance`). The
  shared text catalog (phase 4) replaces these tables.

The model's vectors (`conformance/model/`) add:

- **Bytes** are written `{"utf8": "text"}` or `{"hex": "00ff"}`; results use
  `utf8` when the bytes are valid UTF-8 and `hex` otherwise.
- **Opaque arguments** are written as the call that produces them,
  `{"$call": "function", "input": {…}}`, which must succeed.
- **Opaque results** are compared through the suite's `view` function (a
  suite field naming a function that takes the handle and returns a plain
  value).
- **Throwing functions** have the result `{"ok": value}` or
  `{"error": value}`, the error in its canonical form.
- **Canary secrets**: secret values in vectors contain `CANARY`. Every runner
  fails a case whose output, `Debug`/`toString` text or error text contains
  one, except `reveal_*` results and bytes, which are expected to hold them.

Runners: `packages/core/tests/conformance.rs` and
`packages/model/tests/conformance/` (Rust; each area of the model lists its
functions in its own `functions!` table), `ConformanceVectors` in
`apps/android/core/src/test` (Kotlin, through the JNA host library and
generated types, by reflection), and `packages/core-web/tests/conformance.mjs`
(the browser and Node modules of both crates under Node).

## Feed failures

`packages/core/src/feed` holds the feed-failure engine (#991 phase 3), ported
from Android's presentation rules with their tests turned into vectors under
`conformance/feed`:

| Area | Exports | Android adapter |
| --- | --- | --- |
| Reasons and records | `FeedFailureReason`, `FeedFailure`, `feed_failure_is_valid` | `PrototypeFailureReason` (same names, English text), `PrototypeFeedFailure` |
| Which cause wins | `feed_failure_latch_apply` | `PrototypeFeedFailureLatch` |
| Recovery actions | `feed_recovery_action` | `FeedRecovery.kt` (labels) |
| Messages | `feed_failure_message`, `feed_waiting_message`, `waiting_remaining` | `FeedCore.kt` renders them |
| Provider startup | `provider_startup_failure_reason`, `provider_startup_feed_failure` | `PrototypeFeedFailure.kt` |
| Waiting for live shows | `feed_waiting_signal`, `feed_failure_transient_while_waiting`, `feed_failure_rate_limited`, `feed_waiting_apply` | `FeedWaitingState` |
| Schedule lookups (#560) | `feed_airing_apply` | `FeedAiringLookup` (keeps titles) |
| Automatic feed recovery | `feed_auto_recovery_apply` | `FeedAutoRecoveryState` (maps Media3 diagnostics) |
| Ended feeds (#553) | `feed_ended_reason` | `FeedEnded.kt` |
| Retry intent | `viewer_retry_intent_apply` | `ViewerRetryIntentPolicy` |
| Configuration change (#993) | `feed_configuration_change` | Not called yet |

Stateful rules are records applied to a list of events
(`*_apply(state, events)`, `None` for a new state), returning the new state and
one outcome per event, so a host keeps its own state and threads. Identities the
host compares (player members, waiting checks, schedule lookups, recovery
requests) cross as host-unique ids. Inputs are normalized: player failures are
categories (`BehindLiveWindow`, `IoUnspecified`, the I/O connection
categories, `Other`, …) whose number is only shown, and media diagnostics are
neutral samples and transport, HTTP and player evidence. Waiting jitter is a
host sample from 0 to 1,000,000, adding at most a tenth of the interval.
Clock arithmetic wraps like Android's `Long` arithmetic, except that a recovery
deadline past the range fails closed.

`ProviderRemoved` ("This provider was removed.") and `StreamRemoved` ("This
stream was removed.") offer no action (user decision 2026-12-03), and an edited
or removed route enters automatic route recovery
([#993](https://github.com/altendky/tachiai/pull/993)); `feed_configuration_change`
gives those outcomes. Android does not yet detect a removed provider, stream or
route during playback, since its viewer reads the setup only before playback;
that detection, and the route recovery itself, belong to the route engine.

The web interface still uses its own port (`feed-failure.ts`,
`feed-waiting.ts`); the JavaScript runner already executes these vectors
through the browser and Node modules, ready for web to switch.

## Behavior and platform boundary

The core receives only explicit optional millisecond clocks and capabilities.
Signed window-relative positions can be stale or outside a moving live window.
Unknown values are absent, not Android unset-time constants. Plans are typed
variants: requested, clamped, unchanged, unavailable, unsupported, advertisement
blocked or outside the window. Only target-bearing variants carry a target.

Event-mark offset measurement compares each feed's progress from its own marked
event clock: `(current A - marked A) - (current B - marked B)`. A positive result
means A is ahead. The four clocks must be nonnegative; arithmetic overflow makes
the measurement unavailable. Unrelated feed clock origins are never compared.
The host owns ephemeral marks and validates their source/clock continuity;
pauses and seeks remain part of measured progress. A measurement does not seek
either player or establish acoustic synchronization.

A host still decides whether it may dispatch, executes the actual operation,
observes completion and applies existing lifetime/ownership checks. In
particular, a live-default plan must use the player's default-position command;
its observed target is not permission to use arbitrary seeking. Nothing in a
plan establishes acoustic synchronization or extends a media budget.

Android's existing timing snapshot retains buffered ranges, playback state and
other platform observations for its current callers. Its adapter sends only
the portable subset to Rust and translates the returned plan. Media3 state
numbers, `Prototype` identities, routes and provider session data do not enter
the shared API.

## Compatibility choices

The user requested that migration cost not determine the shared language, and
asked for compatibility-driven choices to be explicit.

| Choice | Reason | What could differ without compatibility concerns |
| --- | --- | --- |
| Keep current Kotlin wrapper entry points | Limit the first integration to replacing the rules behind existing callers | A later Android cleanup can use the generated model directly; the Rust API does not require the wrappers |
| Preserve current seek outcome precedence | Keep user-visible planning/refusal behavior comparable during phone acceptance | A fresh design could report clamping separately from an unchanged action, or choose a different reason when several refusals apply |
| Require a known current position for an absolute seek | Preserve the existing Android rule, including its unchanged-position check | A fresh design could permit a bounded absolute seek with an unknown current position, returning a requested/clamped plan without checking for no change |
| Preserve signed stale-window arithmetic | Existing recovery logic can observe a position outside the new live window; overflow and direction reversal must remain safe | A different host could normalize observations differently, but must not discard moving-window information without reviewing recovery semantics |
| Keep the generated Kotlin API (names, types, nullability) when moving to `#[export]` | Android callers needed no change; plans still arrive as `SeekPlan` sealed classes | Nothing: the generated shape follows from the Rust definition |
| Keep the web interface's internal `bigint` seek deltas and targets | Limit the binding migration to its one caller (`player-commands.ts`), which converts at the boundary | A later web cleanup can use `number` milliseconds throughout. Deltas beyond the safe-integer range are now refused at planning (`invalid`) rather than at dispatch, which already refused them |
| Keep API 26 and ARM64/x86-64 in Android packaging | Match current Android native support and in-place installation | These are Android build choices, not limitations on the Rust domain model |
| Keep current application ID, signer and stored records | Preserve the phone's configured providers, grants and routes | The Rust core neither reads nor defines those records; a different application can use its own storage and identity |

There is no old Rust API, binary consumer or Rust persistence format to emulate.
No obsolete Android naming or wire protocol is introduced solely to preserve
compatibility. Future core extractions should use normalized capabilities rather
than importing platform enums or provider/browser implementation details.

## Build and verification

Use the pinned Rust/tooling configuration through mise.

The binding build verifies the active Rust version against `rust-toolchain.toml`
and requires its pin to agree with `mise.toml`; a toolchain update therefore does
not require a second version literal in the build script. An unpinned or
mismatched compiler still fails before compilation.

Provision the check tools and Wasm target explicitly on a fresh machine: mise
selects the toolchain but does not necessarily install the components requested
by `rust-toolchain.toml`.
From the repository root:

```sh
mise exec -- rustup component add rustfmt clippy
mise exec -- rustup target add wasm32-unknown-unknown
mise run core
cargo run --locked -p tachiai-core --example seek
```

The core check runs formatting, Clippy, the Rust tests and conformance vectors
(with the binding features and as a plain library), native binding generation,
Wasm compilation for the browser and Node, the export checks and the JavaScript
binding tests (`node --test packages/core-web/tests/*.test.mjs`). Generated
outputs are under ignored `build/core/`: native host/Android libraries,
Kotlin/Swift sources, the browser (`web/`) and Node (`node/`) modules and
`exports.json`. The compiler and generators are pinned; Cargo.lock is committed.

The Node modules are CommonJS and load their wasm from a plain path beside
them, so they also work inside Electron's app archive. `apps/desktop` packages
them there
(`electron-builder.yml`) and `apps/desktop/tests/core.test.mjs` calls it from
main-process code; run `bash scripts/build-web-core.sh` before building the
desktop app. CI builds them once in the web job and hands them to the desktop
jobs.

### Size

The model is most of the shipped code, so the release build keeps it small
without changing behavior:

- `tachiai-model` is built with `opt-level = "z"` in one codegen unit
  (`Cargo.toml`). None of it is hot. The playback core keeps the default
  level, at which its own module is smaller.
- The model is its own WebAssembly module, so the viewer, which loads only
  `tachiai_core_web`, does not download it.
- wasm-bindgen removes the name section (`--remove-name-section`), a quarter
  of each module. Wasm stack traces then show function indexes rather than
  Rust names; rebuild without the flag to debug one.
- The Android libraries are linked with `-C strip=symbols`, keeping only the
  dynamic symbols that JNA needs; the Android Gradle plugin would otherwise
  package the static symbol table. The host library keeps its symbols, as
  UniFFI's generator reads the bindings' metadata from them.

Link-time optimization and `wasm-opt` were measured and left out: LTO saved
nothing over one codegen unit, and `wasm-opt -Oz` made the gzip-compressed
module larger. Panics still unwind on native targets, as UniFFI turns them
into exceptions.

Before building Android, provision its targets in the selected toolchain
(before mounting that toolchain read-only in a build container):

```sh
mise exec -- rustup target add aarch64-linux-android x86_64-linux-android
```

Then, in the documented Android SDK/NDK environment:

```sh
bash scripts/build-android-core.sh
bash scripts/build-android-routebridge.sh
cd apps/android
./gradlew --no-daemon test lint :app:assembleDebug :core:assembleRelease
```

The Android module also prepares its native inputs before compilation. JVM
tests load the host Rust library through the generated production bindings;
they do not substitute a second implementation. `:core:testDebugUnitTest` runs
the export reachability check and the conformance vectors through the Kotlin
binding. Provider-free instrumentation
tests exercise the same Android timing facade with the packaged device library.
Continue the [Android signing and deployment procedure](android-development.md).

`apps/android/core` configures a release Maven publication and source artifact
for other Android applications. Its native binaries and generated bindings must
be consumed together, along with the declared JNA dependency and license assets.
This does not publish an external package or establish an artifact registry.

Swift source/header/module-map generation can run on Linux, but actual Apple
target compilation, framework packaging and iOS execution need macOS/Xcode.
Wasm/JavaScript checks do not establish provider playback in a browser. The
library adds no new ABEMA/Twitch account, DRM, origin or route capability.

Required native dependency notices accompany the library; the application's
native source companion also includes the Rust workspace and rebuild inputs.
Rust and JNA native libraries must meet the application's ABI and 16 KiB page
requirements, as well as its existing APK certificate checks.

The user accepted the initial implementation after an in-place Pixel 6 phone
trial. Automated binding checks complement that acceptance; they do not
establish behavior on other platforms.
