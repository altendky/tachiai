# Browser playback harness

This local diagnostic host is the first web implementation slice, tracked by
[#364](https://github.com/altendky/tachiai/issues/364). It plays controlled,
unprotected fixtures through Tachiai-owned video elements and Shaka Player,
with the production Rust/Wasm timing facade. A separate normal-app entry is
being built alongside the diagnostic pages; neither establishes provider support.

## App work in progress

`/harness/app.html` is the separate normal-app entry. Sources, Providers and
Routes follow the current phone flow. Public provider instances, stream
ordering, route references and A/B choices save in versioned IndexedDB;
explicitly empty setup remains empty. No grants, cookies or route secrets are
stored there. Each pair's remembered Timing offset is kept, as on Android, in a
separate encrypted IndexedDB record
([#897](https://github.com/altendky/tachiai/issues/897)).

The target is static hosting with data stored in the user's browser, without a
Tachiai runtime backend. Twitch's normal entry now has instance-bound saved
accounts, validated restoration, device activation/QR, reconnect, cancellation,
Check/Forget, public resource lookup, Following/live/search/video discovery and
independent feed players in the common viewer. As on Android, only Twitch's
stated expiry bounds a grant, and a passed expiry or Twitch's 401 refreshes the
pair; only a rejected or lost refresh requires reconnecting. Returning to Sources
closes players and keeps the remembered account.

Routes imports all five native configuration formats with preview and explicit
Save, an encrypted separate IndexedDB inventory, ordered provider assignment and
retained missing references after deletion. Import is not certificate, connection
or tunnel validation. **Full route transport remains required and unresolved**:
an ordinary page cannot directly run the imported raw-socket protocols. No
System-only product scope, local companion or installed browser application has
been selected. The app refuses an unavailable selected route.

ABEMA's selected-replay adapter now prepares a fresh browser guest/source and
uses verified static runtime files for the original opaque licensing caller.
Setup is bounded separately from viewing, which follows provider eligibility
expiry and owner retirement. Independent source identity, native CDM cleanup,
longer viewing and per-feed invalidation have owned regressions. Live playback,
ABEMA account connection, renewal and real provider API/media/DRM CORS remain
unverified or unavailable in the normal app. Route transport remains unresolved.
The existing Twitch Headerly media rules are tied to their configured origin;
they do not establish arbitrary-origin or ABEMA permission. The review app port
does not silently modify or extend those rules.

ABEMA's public bundles never run in the app origin. Its computation host and
replay player load from ABEMA's own frame origin: `abema.localhost` on the same
port for loopback servers, or `tachiai://abema` in the desktop app. The app
reaches them only through a message port and validates every reply
(`src/provider-frame-channel.ts`). Other origins have no isolated frame origin,
so ABEMA is unavailable there.

The trial coordinator, helper processes, fixed diagnostic catalogue and viewing
cutoff are not the app runtime. The
[account and route assessment](../../docs/src/project/web-accounts-and-routes.md#current-direction-static-hosting-and-browser-local-data)
records this direction separately from historical helper-based experiments.

After the asset setup below, run the development app with
`npm run dev --prefix apps/web -- --port 4204 --strictPort` and open
`http://127.0.0.1:4204/harness/app.html`. Run its owned UI regressions with
`npm run test:app --prefix apps/web`. Tests normally start their own server
on a free port, so runs from separate checkouts can overlap;
`TACHIAI_APP_PORT` chooses the port, and `TACHIAI_APP_EXISTING_SERVER=1`
reuses a server already known to be this app (on 4204 unless
`TACHIAI_APP_PORT` says otherwise).
They make no real provider requests or account connections. Account/API
responses are synthetic; the normal playback integration test intercepts every
provider-shaped media request and supplies repository-owned fixture bytes.
This tests app ownership/control wiring, not real provider CORS or support.

To prepare the unchanged ABEMA runtime from an explicitly supplied directory of
the five previously verified public files, run
`node apps/web/scripts/prepare-abema-app-runtime.mjs --from /path/to/public-runtime`.
It performs no download, refuses changed pins and publishes only generated
static assets plus a public capability manifest. Without those assets the app
does not offer ABEMA replay playback. Both source preparation and the child
player recheck the actual bytes before executing the pinned factories.
The app checks for them once an ABEMA source is configured, after its route is
reported, and retries a failed check up to three times, 30 s apart.

Release builds do not carry these files. The desktop app fetches the same five
pinned files at run time through ABEMA's route, verifies and caches them, and
serves the same names and manifest at `abema-app-runtime/` (see the
[desktop README](../desktop/README.md)); a build prepared with `--from` is
used instead when present and verified. A browser-hosted build without them
offers no ABEMA playback.

Vite resolves release Shaka imports to a generated logger-only derivative of
the pinned 5.3.6 distribution. The dependency hash and exact logging binding are
checked; SDK warnings cannot print signed playlist URLs. Parser, transport, DRM,
license notices and the isolated protected player's debug variant are retained.

## Build and run

Use the repository's pinned mise tools. Install the Wasm target, FFmpeg and an
ordinary Google Chrome executable. FFmpeg packages the existing owned A/B MP4
fixtures with stream copy and encodes a separate owned quality ladder from A.
No provider media is downloaded. If FFmpeg is not on PATH, set
`FFMPEG=/path/to/ffmpeg` for preparation.

Asset preparation also builds a separate, pinned FFmpeg 8.1 copy-only tool from
the upstream source archive for the owned encrypted fixture. The explicit
[Ubuntu source publication](https://launchpad.net/ubuntu/+source/ffmpeg/7:8.1-3ubuntu3)
supplies the original archive, verified byte-for-byte against the existing
upstream SHA-256; neither the version nor source pin changes. This avoids
repeated connection failures at the original release host. Its build helper
uses a C compiler, Make, curl, tar, xz, GNU coreutils and `flock`. Build output is
cached under `apps/web/build/tools/ffmpeg-8.1`. The encrypted generator accepts an explicit
`FFMPEG_ENCRYPTED` executable override and verifies actual per-fragment CENC
metadata. The ordinary `FFMPEG` selection continues to package clear fixtures.

From the repository root:

```sh
mise exec -- rustup target add wasm32-unknown-unknown
mise exec -- npm ci --ignore-scripts --prefix apps/web
mise exec -- npm run prepare:assets --prefix apps/web
mise exec -- npm run dev --prefix apps/web
```

Open the printed development URL with `/harness/`. Load a fixture, then press
Play. Muted is initially enabled. The fixture selector offers A/B in HLS/DASH;
its controls and observations are diagnostic interfaces, not a new product UX.

For the production build and tests:

```sh
mise exec -- npm run build --prefix apps/web
mise exec -- npm test --prefix apps/web
```

If Chrome or its system dependencies are missing, install the browser explicitly
with `npx playwright install --with-deps chrome` from `apps/web`. On a host with
those prerequisites, `mise run web` performs a clean dependency install,
asset preparation, type/build checks and browser tests. `mise run core` retains
the Rust/native-binding/actual JavaScript-Wasm checks.

The tests start their own production preview server on loopback port 4173 and
exercise the `/harness/` base path. They use a fresh browser context, not a user's
open browser/profile. They retain no screenshots, recordings or traces. Generated
bindings, fixtures, notices, distribution files and test output are ignored under
`build/`; dependencies use the committed npm lockfile. Upstream player and Rust
dependency notices accompany the generated site under `licenses/`.

## Boundaries

- `BrowserPlayer` owns one Shaka instance, media element and cancellable lifetime.
  `Harness` serializes cleanup and refuses stale results on replacement. A failed
  cleanup prevents new playback rather than silently admitting another session.
- Observations expose optional clocks/capabilities and public fixture identity.
  Live observations normalize the moving seek window; stale signed positions are
  retained. Unsupported or unknown clocks are not replaced by zero.
- Relative seeks use the generated Rust planner and free its objects. A requested
  or clamped plan is dispatched, then a bounded media `seeked` observation checks
  settlement. This does not establish inter-feed synchronization.
- Error payloads stay inside the player; application results use closed values.
  There are no provider credentials, authentication adapters, network brokers,
  routing changes, public URL import or provider media in this slice.
- A/B fixtures have one rendition; the separate DASH quality fixture has two
  video and two comparable audio renditions. All are ad-free. Timing/gain behavior
  does not establish provider quality, ad policy, DRM, live-window support or
  acoustic output. Actual live sources and their capability binding need their
  separate provider investigations.

See the [web evidence and next steps](../../docs/src/project/web-client.md).

## Controlled pair fixture

`/harness/pair.html` adds a separate provider-free controller milestone with
explicit A/B assignment and Watch, independent duplicate sessions, common
mix/mutes, retained primary/floating geometry, full-step relative timing and
individual retry. Watch requests playback as each feed becomes ready. The
existing single-player diagnostic page is retained. More → Quality adds the
common separate video/audio preferences, independent feed overrides and explicit
saved fixture defaults. Runtime requests remain separate from buffered-playhead
format observations. Defaults contain only closed fixture identity and bounded
numeric descriptors in a separate versioned IndexedDB record, without accounts,
grants, URLs or SDK identifiers.

This is not the full product picker/viewer or provider acceptance. Complete
orientation/settings controls and provider/account/route/quality integration
remain pending. See the [fixture scope and remaining acceptance](
../../docs/src/project/web-pair-fixture.md). Issue #368 remains open.

### Owned encrypted/clear pair

The separate `/harness/pair-owned-mixed.html` uses the same viewer and controls
with owned encrypted DASH and clear HLS. After asset preparation, run
`npm run dev:owned-mixed` and open that path on loopback port 4198. This server
provides one fixed synthetic license endpoint; the ordinary Vite preview does
not provide it. `npm run test:owned-mixed` starts its own server and runs both
mixed-viewer and child-owner regressions, without provider requests or captures.

An injectable player session keeps the encrypted SDK, media element and temporary
CDM session in a same-origin child document while the common viewer retains its
surface. The child must confirm session closure and MediaKeys detachment before
removal; uncertain cleanup prevents replacement. A single original lifetime of
at most 120 seconds includes loading and blocked Play retries. The fixture's
public synthetic key never represents provider content. Software gain, quality
and timing checks do not establish acoustic output, provider controls or an
ABEMA/Twitch pair. See the [mixed fixture scope](
../../docs/src/project/web-pair-fixture.md#owned-encrypted-dash-and-clear-hls).

## Twitch provider diagnostic

The separate opt-in [Twitch provider diagnostic](../../docs/src/project/web-twitch-proof.md)
uses this harness's pinned player, Wasm and fixture test pipeline without
broadening `BrowserPlayer`'s controlled-source contract. Its synthetic session
and Chrome tests are `npm run test:twitch:offline` and `npm run test:twitch:owned`.
Actual provider authorization/playback requires the documented explicit network
command and fresh user-controlled activation; it is not part of ordinary tests.

`/harness/twitch-pair-proof.html` adds a separate bounded two-player trial:
independent live/replay selections pinned before one fresh activation, two
serialized source preparations, independent video
owners and the common mix/geometry functions. It does not turn provider sources
into ad-free fixtures or enable provider seeking. Its synthetic/owned-only
regressions run with `npm run test:twitch:pair` on isolated port4196. See the
[paired diagnostic procedure](../../docs/src/project/web-twitch-proof.md#two-player-diagnostic)
before starting an actual trial.

## ABEMA no-license decoder diagnostic

The separate [bounded ABEMA diagnostic](../../docs/src/project/web-abema-playback.md)
reuses the pinned web pipeline and owned browser lifecycle while keeping the
controlled `BrowserPlayer` unchanged. Its opt-in Python entry creates a fresh
GLOBAL context and anonymous source, then attempts owned Shaka init/media decode
with encrypted-media disabled and no license transport. It is excluded from
ordinary tests. `npm run test:abema:local` tests owned fixtures and loopback
network boundaries on port 4186; browser-free Python/Node protocol tests are
listed in its guide. Actual provider decode acceptance remains pending.

The separate [local ABEMA route diagnostic](../../docs/src/project/web-abema-routing.md)
can give the exact replay metadata experiment one temporary userspace WireGuard
route for both backend preparation and browser MPD access. It is explicitly
opt-in, retains normal TLS/source guards, and performs no media or DRM operation.
It does not implement product route settings or select an installed companion.

The distinct `abema-route-eme.py --run-route-replay-eme` diagnostic can continue
a new exact replay setup into one initial opaque browser CDM exchange, then
close that same session. It has no player/media/renewal path. Read its
[separate contract and opt-in procedure](../../docs/src/project/web-abema-routing.md#separate-one-initial-exchange-eme-diagnostic)
before running it; the MPD-only command keeps its earlier boundary.

The further `abema-route-playback.py --run-route-replay-playback` command uses a
new fresh CUSTOM/CSAI replay, one temporary CDM exchange and a muted owned player
to observe bounded decoded frames. Its
[separate decoder contract](../../docs/src/project/web-abema-routing.md#separate-protected-replay-decoder-diagnostic)
retains the exact source/reference guards and explicit session cleanup. Run
`npm run test:abema:protected` for owned encrypted fixtures on port 4197; no
provider operation occurs in this suite. It does not implement product routes,
accounts, provider advertisement behavior or sustained playback.
