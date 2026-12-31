# Project

Tachiai is a personal multi-stream presentation application. It places two or
more independently delivered video streams into one viewing layout and lets
the viewer adjust their relative timing.

The motivating case is watching ABEMA's Grand Sumo video while listening to or
watching the `midnightsumo` Twitch commentary. The architecture must not encode
that pairing as the product model: other live/live, live/replay, and
replay/replay combinations should fit the same stream-pane and alignment
concepts.

## Current status

As of 2026-10-17, the source picker, provider settings and native two-feed viewer
are the primary Android application in ordinary debug and release builds.
Configured routes, provider accounts and playback belong to that application.
Historical experiments remain developer-only, and the local inspection variant
retains its separate debugging policy. The primary flow uses native Twitch and
cached ABEMA preparation; the older full-page ABEMA startup remains a developer
comparison. Existing `Prototype` class and file names may remain compatibility
identities. The [application flow](prototype-ux.md),
[native evidence](native-access-experiments.md) and
[preliminary viewer](preliminary-native-viewer.md) record implementation and
device conditions. Native video/audio and timing primitives have passed bounded
Pixel 6 tests; promoting the application does not establish provider support,
release readiness or broader device compatibility. The latest cached ABEMA runs
rendered duplicate live and replay sources without a full provider page; those
runs have no fresh acoustic
confirmation.

### Historical browser milestones

The September 28 scaffold and browser investigations remain useful comparisons.
One Pixel 6 experiment established that
Twitch's original top-level mobile web player can play and fill Tachiai's
landscape browser surface after a provider-specific focus correction. A
follow-up briefly rendered and independently controlled two same-channel Twitch
players and swapped their keyed primary/secondary surfaces. The native ABEMA
app played a current free replay, but its separate PiP surface and Android
audio-focus behavior do not satisfy Tachiai's embedded two-feed model. An
unsupported Windows Chrome-like identity later played that replay inside
Tachiai and created an Android audio track. Two separate WebViews subsequently
rendered both providers concurrently, but their independent Chromium audio-focus
delegates paused one another. A debug-only alternative kept ABEMA top-level and
inserted Twitch's official player as a child frame in the same WebView. Both
videos advanced and the user heard both audio tracks concurrently in a bounded
Pixel 6 test. This settles the local audio-focus feasibility question, not the
product integration: sustained decoding, supported ABEMA operation, login
persistence, timing adjustment, and the durability and policy acceptability of
the composition across devices and player transitions remain unverified.

The initial [web playback harness](web-client.md) implements controlled HLS/DASH
playback and shared Rust/Wasm timing integration. The complete web client and its
provider/account/route integration remain separate work.

Android phone/tablet is the implemented baseline. The same application now has
an Android TV/Google TV presentation with remote controls and bounded TV-emulator
local-media acceptance, recorded in the [TV implementation review](android-tv-interface-review.md).
Provider accounts, routes/DRM, physical decoding and HDMI audio on a real TV remain
unverified. The available NVIDIA Shield still needs a named device investigation.
The [cross-platform landscape](platforms.md) compares
Android TV, iOS/iPadOS, Apple TV/tvOS and desktop web, including available
interfaces/libraries, shared Rust boundaries, gaps and validation priorities.
Its [distribution comparison](platform-distribution.md) includes installation
outside official stores; research does not establish working ports.
A SwiftUI project in `apps/apple` links the [shared Rust core](shared-rust-core.md)
on iOS and tvOS. CI runs its unit and UI tests on iPhone and Apple TV Simulators and
builds unsigned device apps. The iPhone and iPad app connects Twitch accounts,
finds their streams or adds them by link, and plays one or two of them. The
Apple TV app has the iPhone's providers and playback with Android TV's screens
and remote input, and tvOS's own controls
([#2039](https://github.com/altendky/tachiai/issues/2039)).
It has run only in CI's Apple TV Simulator and has no Text in video yet. CI
uploads its device build unsigned, to re-sign locally
([#2061](https://github.com/altendky/tachiai/issues/2061)); re-signing and
installing it on an Apple TV are not verified.

## Product direction

Keep a common UX across implementations. The always-loaded
[agent guidance](../../../AGENTS.md#common-ux-across-implementations) requires
direct discussion and explicit user approval before platform-specific UX
deviations. The [UX variation register](ux-variations.md) records concrete
exceptions and their approval evidence; the separate
[implementation difference ledger](implementation-differences.md) records
system integration mechanisms. Existing unconfirmed variations are not
retroactively approved by being documented.

The agreed preliminary interaction model is:

- Select one or two sources, including two copies of the same source, then explicitly
  open the viewer. Sources are each provider instance's saved configured items;
  there are no built-in entries or first-run default pair. Each pane shows
  preparation or a safe error while available feeds play. Sources returns to the
  picker; richer channel selection remains future work.
- One selected feed fills the video stage, with no unused or floating second
  pane. Portrait with two selections stacks the feeds without forcing equal heights. Landscape uses a
  full-screen primary and movable floating secondary; tapping the secondary
  swaps roles without replacing either session.
- Joint Play/Pause is primary; individual transport controls are not yet in
  the primary control space.
- Overall volume and a relative mix/fade control, with fine-adjust arrows,
  complement per-feed mute. Separate per-feed volume sliders are not the UX.
- Relative timing names the feeds and uses their optional advance/delay
  capabilities. A requested shift is not measured common-event synchronization.
- More → Quality offers separate video/audio preferences: saved stream defaults
  and independent feed overrides for the current session. Supported manual
  requests and actual consumed formats are shown separately; Auto retains the
  audio-first selection policy and device constraints.

The [application flow](prototype-ux.md) records the current implementation.
Exact fade curves, defaults, floating size and control-hide timing remain
provisional. Current native playback adapters are included in ordinary builds;
historical diagnostic entry points remain developer-only.
The cached playback path's [media-origin approvals](media-origin-approvals.md)
record user-approved CDN boundaries and the review process for new origins.

[Per-source network routing research](source-network-routing.md) compares future
proxy/VPN options and setup profiles. Its original assessment is historical;
the current implementation adds session-owned proxy and userspace VPN
routes, with supported configurations and staged verification recorded in the
[connection importer](connection-import.md).
Different simultaneous routes for duplicate ABEMA feeds remain unimplemented.
The [connection importer](connection-import.md) adds guided Proton export and
Share/Open/file-picker handoffs into encrypted saved profiles, without activating
any route or changing playback. Separate Routes and Providers screens manage
profiles and assign provider defaults for all their streams/feeds; ambiguous
earlier per-stream route settings require explicit review. Obsolete four-stream
settings require an explicit stream-settings reset rather than migration; saved
routes and provider configuration are retained. The cached native viewer connects
the selected route before provider preparation; unsupported or failed routes
never silently fall back. System network retains existing playback.

The historical web-first approach keeps provider-controlled web players intact
inside embedded browser content and remains available for comparison:

- ABEMA remains the top-level site in an Android WebView.
- That mixed-audio candidate places Twitch's supported player embed in
  a child frame of that same WebView so Chromium treats both media elements as
  one media-session/audio-focus group. The prior separate-WebView layout
  remains useful diagnostic evidence. Neither is the default native Prototype
  flow.
- Provider login stays inside provider-controlled pages and browser storage.
- Focus mode reshapes a page around its original player instead of copying
  decoded video or initially reproducing private playback APIs.
- Alignment begins as explicit user control and degrades according to the
  controls each source exposes.

Recorded browser limitations led to explicitly approved, bounded native
experiments. The cached ABEMA path downloads and verifies public runtime bundles
instead of packaging them, creates a fresh anonymous session, delegates the
unchanged opaque helper exchange and uses a fresh native CDM. It does not
establish supported authentication, complete provider advertisement behavior,
renewal or unrestricted content access. See the
[security boundaries](security-and-privacy.md) and
[open questions](open-questions.md) before expanding these experiments.

## Repository direction

[Language assistance for provider account pages](provider-page-language-assistance.md)
compares translation and bilingual guidance for the ABEMA email flow. It is
research for discussion; no translation feature or authentication-boundary
change has been selected.

[Safe failure diagnostics](failure-diagnostics.md) describes bounded local
evidence for debug playback/route failures and targeted collection without
provider secrets or unrestricted error dumps.

The [persistent Android development device](android-development.md) defines
reproducible local emulator setup and safe lifecycle/install commands. Its
private app state remains local, outside the repository; emulator setup is not
evidence of provider playback or physical-device parity.

The intended layout follows the documentation-first and platform-shell
conventions used by sibling projects such as Dose Goose:

```text
apps/
  android/
  apple/                  # iPhone/iPad and Apple TV SwiftUI apps linking the core
packages/
  core/                   # platform-independent Rust rules, one definition per export
  core-macros/            # the #[export] attribute that generates every binding
  core-ffi/               # native library for the generated Kotlin/Swift interface
  core-web/               # browser/Node Wasm module of the playback core
  model-web/              # browser/Node Wasm module of the data model
  web-adapters/           # possible shared provider-page code
conformance/              # shared input/expected vectors run by every binding
docs/src/project/
```

The [shared Rust core](shared-rust-core.md) extracts the first concrete portable
rules: playback timing and seek planning. Its independent Rust, native-binding
and browser-binding packages retain platform playback, authentication, routing
and UI behind host adapters. This does not establish iOS or desktop provider
support; those integration reviews and device tests remain separate.
The [core route ownership engine](core-route-ownership.md) designs the next
extraction: route selection, holds and automatic route recovery as one Rust
state machine that Android, desktop and the web drive.
