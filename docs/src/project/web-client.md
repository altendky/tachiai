# Web client implementation

The application target is static hosting with browser-local application data
and no Tachiai runtime backend. The [app work in progress](../../../apps/web/README.md#app-work-in-progress)
stores public setup and separate instance-bound Twitch accounts in IndexedDB.
Its normal entry integrates Twitch authorization, catalogue and the common
viewer; route import/storage are implemented separately from unresolved route
transport. ABEMA selected replay uses a fresh browser-native guest/source and
verified static runtime; real provider request/DRM/CORS acceptance remains open.
Local helper-based experiments are not proof of the static deployment. The [current hosting direction](web-accounts-and-routes.md#current-direction-static-hosting-and-browser-local-data)
supersedes the historical backend candidates below.

The normal application is `/harness/app.html`, separate from the proof pages.
It retains public provider/item identities, ordering, A/B selections and numeric
quality defaults across reloads. Restoring settings never starts playback.
Watch accepts one or two selected feeds, as Android's picker does, and a single
feed plays alone ([#888](https://github.com/altendky/tachiai/issues/888)).
Native-style route import previews all five formats and saves private encrypted
profiles only after explicit Save. Deletion leaves missing selected references
for repair. Twitch grants remain in a different private origin-local store;
ordinary Sources/Stop does not revoke them. Explicit Forget clears the local
account and attempts provider revocation only through an available configured
transport. Local-only clearing reports unconfirmed remote revocation.

Owned Chrome tests cover app management, actual controlled-video playback through
the normal Twitch adapter, independent duplicates, account persistence/expiry/
reconnect/Forget races, route parsing/encryption/conflicts, browser Back/Forward,
and cleanup blocking. Their provider-shaped responses and media are synthetic
or repository-owned. They do not add a fresh real-provider playback, acoustic,
route-egress or extension-free acceptance result.

When a feed shows Playback failed., the viewer's existing Status panel adds a
`failures` entry per feed ([#887](https://github.com/altendky/tachiai/issues/887)).
It holds only closed values: `stage` (`account`, `identity`, `stream`, `gql`,
`permission`, `media`, `timeout`, `cleanup`, `cancelled` or `unknown`), the
`phase` in progress (a Twitch source request, an ABEMA guest step, `media` or
`setup`), a numeric `httpStatus`, a `gqlErrors` boolean, the closed account
reason, the Twitch live-permission status/reason and the Twitch media snapshot
(checkpoint, refusal, request kind, method and SDK category/code). A timeout of
the shared source-plus-load deadline names its phase. One serializer copies only
these fields, so URLs, tokens, identities, error messages and provider response
text never reach the panel.

ABEMA replay scope binds the configured provider/item ID and expected episode
through independent metadata, source, parent-frame and child-CDM checks.
The normal mode retains a bounded setup deadline, then derives viewing lifetime
from verified provider eligibility and its owner. Per-response/concurrency bounds
remain, while the diagnostic cumulative request/byte quotas and two-minute
viewing cap do not apply. The unchanged opaque response caller executes only
after static byte/SRI verification in the owned child. This currently admits the
free CUSTOM/CSAI replay contract, not live playback, paid/account handoff,
advertisement equivalence, renewal or established browser support.

The first implemented slice is a local browser playback harness in `apps/web`,
tracked by [#364](https://github.com/altendky/tachiai/issues/364) under the
[web client tracker, #363](https://github.com/altendky/tachiai/issues/363).
It uses TypeScript, Vite and Shaka Player with the existing Rust/Wasm timing
facade. This controlled-media slice is integration infrastructure, not a complete
web application or provider acceptance.

The [harness README](../../../apps/web/README.md) provides clean-checkout build,
development and production-test commands. Generated assets are served under a
non-root `/harness/` base path, including the matching JavaScript/Wasm pair and
dependency notices. Tests exercise the production build with ordinary Chrome.

The [controlled two-feed fixture](web-pair-fixture.md) adds independent A/B
assignment, retained layout, joint transport, shared mix and relative timing.
Its diagnostic milestone is implemented under #368; full product and provider
acceptance remain open.

The separate [ABEMA diagnostic](web-abema-playback.md#first-decoded-provider-observation)
has decoded anonymous GLOBAL News live for about five seconds in the owned
browser player, after local backend source preparation and without an embed,
extension or media relay. Sumo, replay, protected playback, sustained operation
and acoustic output remain unverified. A separate bounded
[Twitch live trial](web-twitch-proof.md#ordinary-browser-live-evidence) now has
owned webpage video and user-confirmed audio through a scoped Headerly rule,
including a Shields-up comparison. A later duplicate-live trial decoded both
Twitch feeds concurrently with user-confirmed audio and confirmed cleanup;
a subsequent [live/replay trial](web-twitch-proof.md#livereplay-observation-november-1-2026-utc)
also confirmed each audible contribution and the fade with two scoped Headerly
rules. Full provider and paired-viewer acceptance remain separate work.

## Implemented boundary

One adapter owns each video element, Shaka player, observations, transport/gain/
quality commands and disposal. The harness serializes cleanup before admitting a
replacement and refuses retired callbacks. Shared Rust plans relative seeks;
the browser host dispatches them and checks observed settlement. Clocks are
checked integer milliseconds with unknown values left absent. The browser
carries out source-specific requests, sign-in and DRM exchanges; the core
builds provider requests and reads their answers where it has the rules, as
all logic moves into it ([#991](https://github.com/altendky/tachiai/issues/991)).

The original A/B HLS and DASH fixtures are packaged locally, using FFmpeg stream copy, from
the repository's [owned controlled media](controlled-mirroring-fixture.md).
Their committed hashes are checked before packaging. They have no provider
sessions, advertisements or protected content. The diagnostic controls are not
an alternate web product design.
A separate [controlled quality ladder](web-pair-fixture.md#controlled-quality-preferences)
encodes owned A media into two video and two comparable audio renditions for
the pair's common Quality preferences and observed-format checks.

## Verification scope

On October 25, 2026, all eight production-build browser tests passed on this Linux
host with Google Chrome 156.0.8078.47. Both local HLS and DASH decoded 640×360
frames, advanced playback and completed paused relative seeks. The trial used
fresh test contexts, no provider account and only loopback fixture requests;
region and acoustic output were not measured. The shared Rust/native/browser
checks also passed. These observations establish only this bounded host trial.

The browser suite checks actual controlled-media decoding/advancement, user-action
play, pause, observed seek settlement through the real Wasm planner, gain/mute and
quality requests, load failure, replacement during preparation, stale events and
stop/disposal. Clock-conversion checks cover signed values and refusal of unknown
or inexact inputs. The existing Rust/native/browser binding suite remains the
shared-rules check. These checks do not establish audible output or provider
integration, and generic CI/Chrome success does not establish other engines.

## Remaining work

- [#365](https://github.com/altendky/tachiai/issues/365): Twitch account-bound HLS
  playback through Tachiai-owned media, including browser request/session rules.
- [#366](https://github.com/altendky/tachiai/issues/366): ABEMA browser CDM,
  source/session/entitlement binding and opaque licensing behavior. The initial
  [bootstrap investigation](web-abema-feasibility.md) records direct-origin
  restrictions and bounded anonymous backend viability, not ABEMA playback support.
- [#367](https://github.com/altendky/tachiai/issues/367): account persistence,
  full route coverage and whether an extension or companion is needed. The
  [account/route assessment](web-accounts-and-routes.md) records the request matrix,
  extension-free backend candidate and decisions needed before retention/deployment.
- [#368](https://github.com/altendky/tachiai/issues/368): the common picker and
  two-feed viewer, followed by combined provider and acoustic acceptance.

Provider work may produce a reproducible blocker rather than a working session;
record that outcome separately from support. No extension, native companion,
hosted media relay or browser-specific product UX has been selected here.
