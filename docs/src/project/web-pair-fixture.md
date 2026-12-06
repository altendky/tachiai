# Controlled two-feed browser fixture

This is a provider-free controller milestone under
[#368](https://github.com/altendky/tachiai/issues/368), which remains open.
The diagnostic page at `/harness/pair.html` uses the existing owned HLS/DASH
fixtures, two independent Shaka players and the production Rust/Wasm timing
facade. It is not the published product client or an approved permanent web UX.

## Implemented scope

Use the single controlled-source list's independent A/B checkboxes to assign
each feed, including duplicates, then explicitly
Watch. Watch requests playback as each selected feed becomes ready. No extra
Play step is assumed; an autoplay refusal remains a closed `blocked` result.
If all current attempts have settled with a refusal and neither feed is playing,
the joint control returns to Play and becomes visible for a user retry, including
when a delayed refusal arrives after controls have hidden. A blocked
feed does not clear the intent of a still-preparing feed or a playing partner.
Each slot owns its own player and lifetime. The other ready feed can play while
one selected fixture is unavailable. Watch also accepts a single selected feed,
A or B, which then plays alone full-stage with overall volume and without the
pair-only Timing, mix, Swap or floating-feed controls, as on Android
([#888](https://github.com/altendky/tachiai/issues/888)).

The controller follows the Android viewer's current pure presentation rules:

- Initial overall volume is 50%, balance is centred and neither feed is muted.
  The centre-unity mix retains the favoured feed's overall gain while attenuating
  its partner. Muting does not move balance or redistribute gain; unmuting
  restores that feed's contribution. Mix arrows move one percentage point.
- A starts as landscape primary. The secondary starts at the top right, at
  32% of available width capped by 65% of available height. Dragging, tapping
  to swap and viewport changes update geometry without replacing media elements
  or players. Portrait always places A above B, fitted using observed ratios.
- Joint Play/Pause controls ready feeds. Relative timing provides the common
  Advance A/B 0.1/0.25/0.5/1/5-second steps. Each operation holds both and leaves
  them paused, uses the existing Rust planner, prefers the named feed forward,
  and considers the partner backward only before dispatch. Short clamping is
  refused; an uncertain dispatch or settlement never tries the opposite feed.
- A 100 ms request has a 50 ms settlement tolerance; larger full steps use at
  most 100 ms. A `seeked` event at an unchanged clock cannot settle 100 ms.
  Requested adjustment is recorded when the selected seek dispatch is accepted,
  before settlement; failed or timed-out settlement retains that request ledger.
  It is not measured inter-stream synchronization.
- Retry replaces only the failed slot after confirmed disposal, retains its
  selected fixture and the partner, restores a known replay position where a
  full seek is available, and preserves mix, mute and geometry. Recovery marks
  the previous timing anchor invalid. Current Play intent is rechecked against
  the new slot; a retired session's asynchronous result cannot own its successor.
- Stop and hidden/page-retirement signals dispose both slots. Uncertain
  cleanup blocks a replacement presentation. A late load, play or seek completion
  cannot publish an old presentation's state into its successor.

The viewer uses the common [playback overlay](prototype-ux.md#playback-overlay--656-step-1)
([#972](https://github.com/altendky/tachiai/issues/972)): a top bar with
**‹ Stop**, **Audio**, **Timing** (pair only) and **⋯**, and **Play/Pause** at
the bottom, both on black bands at 60%, with no Hide or Sources button and no
A/B chips on the panes. Play/Pause is disabled until a feed is ready. ⋯ holds
Playback status, Quality, the layout choice (**Landscape / PiP layout** or
**Portrait / stacked layout**; **Landscape layout** or **Portrait layout** for
one feed), Swap primary feed (pair only) and **Stop both** (**Stop playback**
for one feed). Header Back, Escape and browser Back unwind menu, panel and
controls in that order; the next one, ‹ Stop and ⋯ Stop ask "Stop playback?"
with **Keep watching** focused, and Escape or Back on that question keeps
watching. A playing viewer without a panel or menu hides its controls after
four idle seconds, unless a control has keyboard focus or a disabled one waits
to get it back; a panel or pause keeps them. With the controls hidden, an arrow
key or Enter reveals them without acting: Enter on Play/Pause, the others on the
last focused bar control, never Stop. Enter on a feed pane's shown Retry acts.

Status is plain text: the play status, the requested adjustment, one route
line per selected feed (`A route: System network`, or the route's name) and
each feed's quality, then its note; Copy copies all of it. A change shows as a
brief notice below the top bar for 3 s, then fades in 300 ms: a new play or
timing status, including Advance results and refusals, or a feed becoming
unavailable or ready. The opening state is not announced, and no notice appears
while Status is open. Screen-reader names use the feed labels, such as
"Mute A · Fixture A · DASH", and pane messages start with their feed's label.
It does not advertise fake Providers, Routes or other unimplemented operations.

### Responsive controls and Fit video

Each adjustment panel has the common Back to playback controls action. Timing
and Quality, the panels that keep their own space natively, also show the
**Fit video: on/off** toggle; Audio and Status float over the video. Fit starts on for each new Watch, survives panel
changes and retry, and changes geometry without playback commands or replacing
players. Landscape with an open panel uses a right side sheet below the top bar
at usable widths of at least 640 CSS logical pixels. Its width follows the native formula:
the smaller of 360 and the larger of 45% (rounded down) or six 48-pixel toolbar
targets plus 16 pixels of padding. Thus the minimum takes precedence at 640/641;
it is not a strict 45% cap. Narrow landscape and portrait use a bottom sheet
above the transport. Panel content sizes naturally within a 60%-height scroll
cap and the space between the bars. The diagnostic header remains outside the
measured usable viewer; no fullscreen or orientation-lock behavior is implied.
Each Watch opens in the landscape / PiP layout whatever the window's shape, as
Android's phone viewer does (user answer on 2026-12-03); ⋯ chooses the other
layout for that Watch.

As in the native [playback overlay](prototype-ux.md#playback-overlay--656-step-1),
the bars alone never reserve space, and hidden controls reserve nothing.
With Timing or Quality open, Fit on reserves the sheet in landscape; off allows
the primary video underneath. Portrait always reserves that sheet. Audio and
Status never reserve. The floating feed stays below the visible top bar and
clear of the transport and any open sheet, using the same normalized position
within its unobscured range; a pane's message and recovery button are inset the
same way. Resizing, panel changes, Fit and hiding retain media elements,
players, transport intent, mix/mutes and quality state. TV-specific placement
rules are not implemented by this slice.

Controlled browser regressions cover the 639/640/641 threshold, wide and narrow
landscape, portrait, large-text scrolling/48-pixel targets, Fit on/off, panel
changes, hide/reveal and drag avoidance. They retain actual independent media
elements/player objects, advancing playback, requested quality and mix state,
with no toggle-induced play/pause/seek calls. Retry retains Fit; a new Watch
restores on. Pure layout vectors supplement the real browser checks. These are
owned media/software observations, not physical display or provider acceptance.

### Browser history and retired viewers

Browser traversal follows the common Back order without replacing either player
while dismissing controls. Back past the hidden controls asks "Stop playback?"
as a layer of its own, so Back on it keeps watching; its Stop stops the
presentation, and Back from Sources can leave the fixture through ordinary
document history. Opening another panel
through More does not leave an older panel underneath it in the Back sequence.
Automatic Hide and the header/Escape actions keep the same navigation layers.

Under the explicitly approved [web history policy](ux-variations.md#approved-exceptions),
Forward into a stopped viewer, reload, or BFCache return after retirement shows
Sources. Playback needs a fresh Watch. An old entry cannot create a player or
restore its callbacks. The tab registry contains only nonsecret ownership and
closed control-layer descriptors, with no selected sources, media URLs, grants,
quality or mix state. It identifies owned entries without guessing a global
history index from the document's history length.

Retirement invalidates the presentation before awaiting cleanup. Hidden/pagehide
handling does not initiate a history traversal; restored pages retain the
cleanup admission barrier. Uncertain cleanup still prevents a fresh Watch.
History writes or traversals that cannot be prepared produce a useful refusal
and keep Watch unavailable. Provider diagnostic pages retain their separate
lifecycle and authorization handling.

Controlled browser regressions use actual Back/Forward through two prior owned
pages, verify player retention while closing layers, and cover direct entry,
retired Forward, reload, unavailable tab storage, delayed cleanup and overlapping
application rewinds. A dedicated owned Chrome context removes Playwright's
BFCache-disabling default and requires an actual persisted pageshow with the
same document identity. Synthetic page events exercise separate retirement races;
they are not counted as genuine BFCache evidence. These checks establish bounded
Chrome behavior, not provider-session restoration or other-engine acceptance.

## Run and verification

### Owned encrypted DASH and clear HLS

`/harness/pair-owned-mixed.html` reuses this viewer, source assignment, controls
and history behavior with two closed owned choices: encrypted DASH and clear
HLS. Its player factory mounts either the existing video element or a same-origin
iframe surface. The encrypted player, temporary CDM session and media element
remain in the child document; no media element is adopted into the parent.
The standalone provider decoder keeps its earlier boundary.

The loopback fixture server admits only the fixed synthetic license operation.
The child uses the existing one-exchange protected player with the documented
public synthetic key and an exact fixture manifest. Its original lifetime is at
most 120 seconds, including child loading and blocked Play retries. Synchronous
joint Play reaches the native child media method within the user action.
Retirement closes the CDM session and detaches MediaKeys before the parent
removes the iframe. A lost document or unconfirmed closure retains the surface
and prevents replacement. The iframe adds no user-facing navigation layer.

Run `npm run test:owned-mixed` for the 17 owned-only browser regressions.
They cover simultaneous decoded frames and five seconds of media advancement,
one actual synthetic CDM exchange and confirmed closure, transport, software
gain/mute, shared Rust timing, quality, retained layout/Fit and browser Back.
Factory/load refusal produces a failed-feed message and independent retry while
the partner can play. Encrypted DASH exposes separate video/audio choices; clear HLS currently exposes
Auto where manual audio selection is unavailable. Missing format observations
remain unknown. Requests outside the loopback origin are blocked, and captures
are disabled. The eight child-owner cases also exercise deadlines, blocked Play,
held license retirement and sticky cleanup failure.

These are controlled-fixture results. This page supplies no provider account,
route or Twitch CORS handling; actual mixed-provider playback, acoustic output,
advertisements, provider seek/quality and renewal remain separate acceptance.

### Original clear fixtures

Use the [web harness build procedure](../../../apps/web/README.md), then visit
`/harness/pair.html`. The production build includes both diagnostic pages; the
existing single-player harness and its checks remain available at `/harness/`.

From `apps/web`:

```sh
npm run build
npm test
```

Browser regressions exercise actual controlled decoding and the generated Wasm,
duplicate-source independence, Watch playback, the common gain curve and mute
restoration, retained geometry, all timing steps, full-step refusal, one-dispatch
failure, independent retry, teardown and stale completion. Adversarial event and
cleanup fixtures supplement actual media tests; they are not provider evidence.
Tests use a fresh ordinary Chrome context and retain no screenshots, video or
traces. The 60-second fixtures contain H.264 video and AAC audio; fixture A has
a 440 Hz tone and fixture B an 880 Hz tone. Advancing clocks, decoded frames and
gain readback are distinct from acoustic confirmation.

### Buffered format observations

The existing Playback status includes independent `playheadFormats` for each
feed, separate from selected SDK track IDs and requested quality. The pinned
Shaka player enables `streaming.observeQualityChanges` and projects its
`mediaqualitychanged` events into bounded video dimensions/frame rate, audio
channel count/sample rate, declared bitrate and closed codec names. Unknown or
invalid numbers are omitted; unknown codecs become `OTHER`. No raw SDK format,
track/representation identifier, label, language, role, URL, token or DRM data
enters these new fields. Declared bitrate describes the stream's metadata; it is
not measured transfer throughput or a bandwidth estimate.

The `last-sdk-buffered-playhead` basis means Shaka observed a format associated with
buffered content at its polled playhead. These are the last such observations,
not decoder callbacks or proof of continuous consumption. They can lag, remain
unchanged while paused, or be absent when that playback path supplies no quality
events. Selected tracks are never substituted for missing observations.
The optional `observedAtPositionMs` is that event's bounded media-timeline
position, not a shared clock or a freshness guarantee. An unbuffered seek/gap
does not erase the last observation: Shaka need not emit a new event when the
same format becomes buffered again.
The local controlled HLS trial reports AAC and channel count but omits sample
rate and video bitrate; the CI HLS observation also omits channel count.
The DASH trial supplies these properties. Known fixture properties and an
aggregate HLS variant bitrate do not fill those gaps.
Independent decoded-frame checks establish video dimensions separately; neither
mechanism establishes decoded audio, audible output or acoustic quality.
Failure, disposal and replacement clear observations, and retired SDK callbacks
cannot repopulate a failed/disposed session or its successor. Mix/mute, pane
movement and swaps retain the observations with their original player.

### Controlled quality preferences

More → Quality follows the existing common viewer flow, with separate Video and
Audio fields for each feed. **Use stream default** inherits that fixture's saved
preference; **Auto for this feed** explicitly overrides it for this session.
**Save stream default** saves only the effective preference for that fixture and
kind. **Reset stream default** restores that kind's Auto default while retaining
feed overrides. Duplicate copies share saved defaults and keep independent
overrides. Retry retains overrides; Stop, background disposal and a new
Watch clear them. Saving or timing work disables quality changes. Back/Escape
dismisses the panel through the existing common navigation order.

Preferences contain only a closed codec and bounded numeric bitrate, dimensions,
channel count and sample rate. Missing/ambiguous/unsupported manual descriptors
stay visible while the player uses Auto. Another language, role or camera group
is not a quality alternative. A single track exposes no separate ladder; coupled
audio/video sources do not gain independent choices merely because two fields
exist. Request acceptance and application refusal are separate from the existing
`last-sdk-buffered-playhead` observations. A committed default reports save/reset
success even if applying it to an active player is refused; that refusal is
reported separately, without claiming an actual format change.

The browser policy wraps the configured Shaka 5.3.2 ABR factory after SDK support
and content-group filtering. The original SDK owns bandwidth samples and video
adaptation; the policy only notes the last measured download, which Status
reports in Android's form (an initial estimate until a download is measured). With video present, Audio Auto retains one highest declared-bitrate
audio stream within the SDK-comparable group; audio-only Auto retains adaptation.
Manual preferences restrict that admitted set. Video Auto retains the SDK's
physical-screen restriction; manual video choices retain physical-screen bounds.
Pane size, primary/floating role, mix and mute never rank quality. During an
explicit preference update the wrapper holds the SDK manager's synchronous
enable-time suggestion until the explicit buffer-clearing dispatch, so that an
earlier no-clear suggestion cannot swallow the request. Neither players nor
media elements are recreated for a preference change.

Shaka's audio-track chooser groups comparable bitrates together rather than
selecting exact bitrate identities. The wrapper therefore operates on admitted
variants and retains their private runtime stream references; those references,
SDK IDs, labels, languages, roles, URLs and raw objects never enter preferences
or the new quality readback. Quality shows readable observed numeric summaries,
with unknown properties left as "?", under Android's label "Actual Video" or
"Actual Audio" (the format buffered at the playhead); the explicit SDK basis
and position remain in Playback status. The older single-player diagnostic Track-ID control
remains a separate whole-variant diagnostic interface.

`prepare-quality-fixture.mjs` derives a separate 24-second DASH ladder from the
hash-verified owned A input: AVC 320×180/180 kb/s and 640×360/800 kb/s, with
comparable mono AAC 32/128 kb/s at 48 kHz. One-second aligned video segments and
separate audio/video adaptation sets provide real switching media. Generated
provenance records source hash, encoder version and declared packaging properties;
actual encoded bytes can differ across FFmpeg builds. Existing A/B media stays
unchanged. Tests check the four real representations, new buffered audio events
and independent decoded-frame dimensions in both directions. An immediate manual
request can coexist with the old observed format until new media reaches the
playhead; selected tracks never substitute for that observation.

Auto downshift/recovery tests inject **synthetic transfer-lifecycle samples** into
the original SDK EWMA, then verify actual owned buffered formats and decoded
video while audio stays fixed. This establishes SDK policy and player-meter
isolation under controlled inputs, not measured network throughput, acoustic
quality or provider adaptation. Other regressions exercise real concurrent
IndexedDB transactions, duplicate scopes, explicit Auto versus inheritance,
per-kind save/reset, reload, failed/corrupt storage, other content groups,
unavailable/ambiguous descriptors, and delayed callbacks/retirement. Synthetic
callbacks and delayed store contracts are identified separately from real media.

On October 27, 2026, the complete 98-case main browser suite passed locally on
Linux with Chrome 156.0.8078.47 in fresh automated contexts (HeadlessChrome UA
marker and WebDriver both true), no provider account and owned loopback media.
New buffered audio observations reported 128 → 32 → 128 kb/s, while independent
frame callbacks verified 180 → 360 → 180 video heights. This is controlled software
evidence, not a headed/normal-user browser, physical display, acoustic or provider
acceptance result. Multi-rendition HLS and other browser engines were not tested.

Saved defaults use a bounded versioned, fixture-only IndexedDB record. Each
per-kind update is a read/write transaction; values are adopted only after
commit. A corrupt/unreadable record blocks setup without overwriting it; failed
writes preserve the previous record. Cross-tab notifications trigger fresh reads,
with focus refresh if notification is unavailable. Notification failure after
commit cannot turn a durable save into a false save failure. A late retired save
can refresh only current defaults through a new read, without restoring retired
overrides, playback owners or success feedback. This public diagnostic record
stores no provider grant, account, route, URL or SDK identity and does not claim
Android encrypted-storage equivalence or select product hosting/account storage.

## Remaining acceptance

Manual orientation, complete product picker/settings/navigation,
provider accounts/routes and other full-client
features remain pending. This fixture neither removes those requirements nor
approves a platform-specific substitute. Any concrete UX deviation still needs
the explicit discussion required by the common design instructions.

Controlled DASH preference/switching evidence establishes only the mechanism
above. Multi-rendition HLS, actual-provider quality/format/decoder behavior and
broader browser/device acceptance remain unverified. This does not complete
provider Quality acceptance or promise independent choices for coupled streams.

Actual ABEMA/Twitch live/live, live/replay and replay/replay combinations,
provider-bound duplicate sessions, DRM, complete route coverage, entitlement,
renewal and sustained two-feed playback remain separate gates. Synthetic
retirement events establish controller cleanup dispatch, not every operating
system/browser background or process-loss outcome. No acoustic output, physical
device, provider content, account state or region was tested by this fixture.
