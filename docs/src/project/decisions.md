# Decisions

## Settled

- The project name and application label are **Tachiai**.
- The name refers to the mutually timed start of a sumo bout.
- The first useful pairing is ABEMA Grand Sumo video with the `midnightsumo`
  Twitch channel.
- The product model is generic multi-stream presentation, not a hard-coded
  ABEMA/Twitch or sumo client.
- Both live and replay sources are in scope.
- On 2026-10-14 the user chose continuous live playback for a currently airing
  ABEMA broadcast selection: start its channel at the live edge and continue
  across later broadcasts. Keep the saved broadcast resource and preferences.
  Ended catch-up remains bound to the selected broadcast. Linear playback does
  not claim exact media occurrence coverage or require Chase authority.
- Product terminology is **route / provider / stream / feed**: a route is the
  network path (saved configuration is not proof of an active connection), a
  provider supplies selectable live/recorded streams, and a feed is an active
  instance of a stream. Duplicate stream selections create independent feeds.
  Routes and Providers have separate setup screens; provider default routes
  apply to all their streams. Per-feed overrides are a later optional control.
- User-adjustable relative timing is a central feature.
- The first useful viewing experience has two simultaneous feeds with an
  overall volume, relative mix/fade with fine-adjust arrows, and per-feed mute;
  separate per-feed volume sliders are not primary controls.
- A source picker selects both feeds and permits duplicate selections. Portrait
  stacks them without forced equal heights; landscape has a full-screen primary
  and movable floating secondary, tapped to swap roles.
- Joint Play/Pause is primary. Per-feed transport can be added later outside
  the initial primary control space.
- Native playback defaults to video Auto rather than a fixed 720p preference;
  audio preference is independent of pane size, primary role and mix volume.
  Auto retains player display/device constraints, not a verified TV capability.
- One feed is normally primary and the other secondary, with an easy swap that
  preserves both provider sessions and playback surfaces.
- Manual alignment controls are required in that two-feed experience.
- Android phone/tablet and Android TV are the first implementation family.
- On 2026-10-17 the user chose screen mirroring and full TV applications as the
  useful television models. Preserve Tachiai's complete multi-feed layout,
  audio mix and timing controls; single-feed handoff is outside the primary
  requirements. [Casting research](casting.md) separates this product decision
  from unverified platform, security and provider feasibility.
- iPhone/iPad, Windows, macOS, and Linux are desired later targets.
- Private sharing and sideloading are intended; Play Store publication and
  marketing are not current goals.
- Provider-controlled pages or explicitly scoped device-authorization flows
  handle login. Tachiai does not collect passwords; saved grants follow the
  documented [security boundaries](security-and-privacy.md).
- On 2026-12-26 the user decided that TVs sign in to ABEMA the way ABEMA's TV
  apps do, by QR code with the other options beside it ("I mean that sort of
  stuff with options would be good and seems like we should do it across
  tvs?"), and that the user may type a provider's one-time code
  into Tachiai ("I think we can let the user enter the code yeah?"). Tachiai
  still never takes passwords: "these codes obviously make sense. But I don't
  want to be holding passwords"
  ([#1989](https://github.com/altendky/tachiai/issues/1989)).
- On 2026-12-26 the TV's ABEMA sign-in was settled as ABEMA's QR code, approved
  in ABEMA's phone app, with ABEMA's email page as the second option; ABEMA ID
  with a one-time code and the emailed code
  [come later](https://github.com/altendky/tachiai/issues/1989#issuecomment-8104801424).
  Tachiai never accepts passwords
  ([clarification](https://github.com/altendky/tachiai/issues/1989#issuecomment-8104852161)).
  The TV keeps the approved answer's `user_session` cookie with the saved account
  in protected storage, sent only on ABEMA's renewal
  ([decision](https://github.com/altendky/tachiai/issues/1989#issuecomment-8112277264)).
- On 2026-12-02 the user decided that Tachiai does not impose its own short
  lifetime limits, such as the former seven-day cap, on the Twitch connection:
  "let the provider limit such things. and let's refresh when we can".
  A saved Twitch grant ends only when Twitch rejects it or a provider-stated
  expiry passes, and Tachiai refreshes it whenever it can rather than requiring
  reconnection. See the
  [provider-limited lifetime](twitch-catalog-authorization.md#provider-limited-lifetime--2026-12-02).
- The original playback approach kept supported provider web players intact;
  those comparisons remain available.
- Focus mode should reshape the page around the original player rather than
  extract or copy decoded video.
- Launching ABEMA as a separate native app or system picture-in-picture window
  is a diagnostic fallback, not the two-feed Tachiai architecture. Tachiai must
  own both presentation surfaces well enough to size, swap, align, and mix
  them.
- Recorded web limitations justified user-approved, bounded debug native
  experiments. Their existence does not settle provider support, release
  architecture or permission to broaden authentication/licensing protocols.
- On 2026-10-10 the user separately approved general ABEMA and Twitch access,
  using undocumented endpoints when a needed operation has no documented API.
  Actual user-configured selections may replace experiments once functional;
  preserve accounts, routes and saved items. This does not establish provider
  support or bypass entitlement, security and technical verification. The
  [current integration scope](security-and-privacy.md#general-provider-integration-approval--2026-10-10)
  records the authority and protections.
- Current native Twitch discovery/playback requires login. Signed-out native
  access is deferred to non-agent
  [issue #144](https://github.com/altendky/tachiai/issues/144), independently of
  the connected integration.
- Provider history discovery means reading provider-owned viewing history and
  explicitly adding selected items. Tachiai usage tracking/local viewing logs
  are not authorized; a provider-export import remains a possible fallback
  requiring a format/privacy and UX decision.
- On 2026-11-26 the user approved automatic route recovery during active
  playback for all implementations
  ([#271](https://github.com/altendky/tachiai/issues/271)). After a feed's
  automatic retry burst on its route is exhausted by classified route
  availability failures, every feed of that provider on the route moves to the
  next working configured route, walking from the top and skipping only routes
  that failed in that pass. One pass with no working route stops with Retry;
  there is no endless cycling or System-network fallback. Authentication,
  entitlement, provider denials, TLS, DRM and unsafe cleanup never change
  routes. The [application flow](prototype-ux.md#automatic-route-recovery)
  records the behavior. The same day the user also approved, for all
  implementations, a per-feed route line in the viewer's Status panel (for
  example `A route: Tokyo 2`, or `System network`) that follows each automatic
  switch and Retry after exhaustion
  ([#732](https://github.com/altendky/tachiai/pull/732)).
- On 2026-12-08 the user decided that all logic moves into the shared Rust
  core before any Apple work starts: "i want all logic in the shared core
  before apple work" ([#991](https://github.com/altendky/tachiai/issues/991)).
  Apple platform work waits until it does.
- On 2026-12-08 the user also decided that the core is the application and
  native code (Kotlin, TypeScript, Swift) only a wrapper for rendering,
  platform calls and I/O: "i have zero concern about information going into
  the rust core. it is the application. the native code is just wrapper"
  ([#1300](https://github.com/altendky/tachiai/issues/1300)). Hosts pass in
  the bodies, URLs and tokens the core needs. This retires the earlier rules
  that limited what reaches the core or kept decisions in native or page code
  ([#1384](https://github.com/altendky/tachiai/issues/1384)). Still forbidden:
  logging, persisting or sending off the device any URL, token, cookie or
  protected media; native JavaScript bridges to provider content; login-page
  script injection, TLS bypass and key extraction.
- Playback and timing capabilities remain optional and source-dependent.
- Alignment claims distinguish requested delay from measured media-clock
  synchronization.
- The Android application ID is `net.fstab.tachiai`.
- Source code and documentation are dual-licensed under MIT or Apache-2.0.

## Provisional

- Android uses Kotlin, Jetpack Compose, and one Gradle application module.
- Android phone and TV ship from one project, with adaptive layouts and
  television-specific launcher and D-pad behavior; TV playback is not verified.
- The current debug [Prototype flow](prototype-ux.md) uses native players and
  four fixed live/replay source entries with independent slot ownership. Cached
  ABEMA preparation loads four verified runtime-only public bundles, fresh guest
  and source setup, unchanged provider selectors/helper and a fresh native CDM
  with one initial exchange, without a full provider page. This remains an
  unsupported experiment with conservative free-replay and network gates.
- Exact mix curve/defaults, floating size and control-hide timing are
  provisional. Native timing acts within advertised capabilities and a bounded
  live rewind buffer (a 6:00 delay or 256 MB per feed,
  [#618](https://github.com/altendky/tachiai/issues/618)), not an unlimited
  live buffer or an automatic content-matching guarantee.
- Android's historical mixed-audio browser candidate uses one
  WebView/WebContents with ABEMA top-level and Twitch's official player in a
  cross-origin child frame.
  This produced two advancing videos and user-confirmed mixed audio in one
  bounded Pixel 6 run. Provider policy, independent control, sustained use,
  other WebView versions, and Android TV remain unverified, so the topology is
  not settled.
- Historical browser adapters use packaged JavaScript and CSS on exact
  allowlisted playback pages.
- Browser Twitch commands remain bound to the channel selected for their pane even when
  Twitch uses an explicitly recognized canonical host. ABEMA currently allows
  navigation from a selected title or listing to another exact-origin playback
  route, where commands reacquire that route's visible original media element.
- Twitch's top-level mobile channel page is a proven Android diagnostic
  fallback. Full-size playback of the original Twitch player was observed in
  Tachiai on one Pixel 6 after an exact-route, provider-specific focus
  correction. Native play, pause, mute, sound, and volume-property commands
  controlled the original media element, and two same-channel players decoded
  concurrently in a keyed 60/40 primary/secondary layout. A later mixed-provider
  run confirmed simultaneous Twitch and ABEMA motion and audible output from
  either pane individually. It also showed that the two Chromium audio-focus
  delegates pause one another when the other pane starts audible playback, so
  a separate-browser-surface choice does not satisfy mixed audio on the tested
  Pixel 6. The same-WebContents probe avoided that focus conflict, so the
  focused top-level Twitch page remains a historical diagnostic, not the native
  Prototype topology. Selector durability, sustained advertisement behavior,
  other WebView versions, and Android TV remain unverified.
- ABEMA's ordinary first-party web page remains the only discovered in-process
  provider-supported candidate. No public official ABEMA embed or playback SDK
  was found. A Windows Chrome-like identity produced bounded replay video and
  an Android audio track in Tachiai on one Pixel 6. The historical two-feed web
  comparison selects that identity as an explicitly unsupported experiment,
  not as a settled product solution. Default and mobile Chrome-like identities
  exposed no playable video in the same run.
- Provider adapter assets may become the first shared cross-platform package.
- The earlier browser UI supports two keyed panes while the model represents a
  list. Its diagnostic layout uses a 60/40 landscape split because a 2:1 split was
  too narrow for the secondary Twitch page on the tested Pixel 6. Compact
  two-pane rendering is temporarily permitted in debug builds below provider
  minimum dimensions to measure concurrency; release builds retain the size
  gate, and this is not a final layout decision. The two-pane browser layout
  was removed in [#1561](https://github.com/altendky/tachiai/issues/1561) after
  its last two-pane caller was retired; the remaining debug ABEMA browser
  diagnostic shows one pane.
- Android currently uses minimum API 26, compile API 37.2, and target API 37,
  pending evidence from the actual target devices.
- **Matta!** may label a realignment interaction, paired with descriptive
  accessibility text.
- Provider text translation ([#643](https://github.com/altendky/tachiai/issues/643))
  uses Google ML Kit on-device translation on every Android device, including
  Android TV (user decision, 2026-11-23). This is despite the
  [translation guidelines](https://developers.google.com/ml-kit/language/translation/translation-terms),
  which say the API "may not be used in any applications for any embedded
  devices such as cars, TVs" without Google's written permission. ML Kit also
  sends usage metrics (not the text) to Google, with no opt-out. Mozilla's
  on-device Bergamot engine is the alternative if this needs to change; it would
  be an implementation difference, not a UX change.
- **Translate provider text** is a per-provider switch in each provider's
  details, off by default, replacing the global switch
  ([#765](https://github.com/altendky/tachiai/issues/765), user decision,
  2026-11-26, all implementations). The old global value is not migrated.
- Text in the video ([#664](https://github.com/altendky/tachiai/issues/664))
  is translated in a chip that replaces its stable source block, only on the
  main pane, behind a per-provider default that is off and a temporary
  in-stream override (user decision, 2026-11-25). Cadence and the final design
  remain open until the SHIELD and phone measurements.

- Behavior is defined once in the shared Rust core; each platform keeps only
  its native UI and effects (user decision, 2026-12-03,
  [#991](https://github.com/altendky/tachiai/issues/991)). The user said this
  is what they intended from the beginning. Data models, decision engines and
  user-visible strings move into the core in phases, with conformance vectors
  run on every platform; where platforms disagree today, Android's rule is the
  shared one, and the common UX approval rules are unchanged. The bindings
  (UniFFI for Kotlin/Swift, wasm-bindgen with TypeScript types for web and
  Electron) come from one definition per item
  ([shared Rust core](shared-rust-core.md)).

## Deferred

- Kotlin Multiplatform.
- Electron, CEF, Tauri, or another desktop wrapper choice.
- Audio fingerprinting or automatic content matching.
- Project accounts, cloud synchronization, and a project-operated backend.
- Chat and broader Twitch account features.
- Recording, downloading, or retransmitting provider content.
