# Implementation difference ledger

This ledger records implemented system integration differences that support the
common UX. It does not approve user-visible exceptions; those belong in the
[UX variation register](ux-variations.md). A mechanism's visible product
consequences still need the explicit approval required by
[AGENTS.md](../../../AGENTS.md#common-ux-across-implementations).

## Android phone and TV

The initial October 18 audit uses
`d60ce4a3485305ae4681d8dca6b33cd8e48bb449`. Both targets use the same Android
application, Kotlin provider/player/storage code and Rust timing core.

| Area | Implemented difference | System purpose and boundary | Evidence |
| --- | --- | --- | --- |
| Foreground media integration | TV creates a foreground pair media session and sets the Activity's media controller; phone does not create that TV-specific session. Both use the existing guarded pair play/pause operations. Fast-forward/rewind keys reach the viewer's skip (replay or live) on both form factors through ordinary key dispatch (#655, #660); the TV session also routes them, and controller fast-forward/rewind commands, to that same skip. The TV session's reported state is the core's `viewer_media_state` (#2043), which the Apple apps' Now Playing also uses ([Other implementations](#other-implementations)). | Connect Android media-key delivery to the foreground TV viewer, with no second audio-focus owner or new background playback service. This records wiring, not approval of remote button UX. | [Activity][media-session] |
| Launcher integration | The same APK declares ordinary Android and Leanback launcher categories, with Leanback and touchscreen support marked optional. | Make the app discoverable through the platform's applicable launcher without requiring a touchscreen. This records manifest integration, not approval of different in-app navigation or visual design. | [Manifest][manifest] |
| Device-mode detection | TV adaptations use Android's Configuration UI mode; ordinary phone mode uses the shared default path. | Select the applicable system integration inside one application. Detection is not authorization for every UX branch it selects. | [Configuration detection][detection] |

Android implements [automatic route recovery](prototype-ux.md#automatic-route-recovery)
(#271) and the settings changes during playback decided on 2026-12-03 with the
shared core's route engine ([#991](https://github.com/altendky/tachiai/issues/991),
[shared Rust core](shared-rust-core.md#route-ownership)), one per process, and
its native route sessions: the cached viewer's process-owned run closes the
switched-away route session, a fresh provider startup scope validates the next
route, and ABEMA's process-wide WebView proxy override moves to the new route
before its feeds retry. The viewer notices a settings change by reading the
provider setup again every three seconds while it plays, and by any other
settings read in the process (a provider page's startup, a media request's
owner check); a stream removed from its provider's list is noticed by the same
check. Desktop and the browser build run the same engine
([below](#route-engine-on-web-and-desktop)): desktop in its main process,
over its saved routes, and the browser build on its page, where only a
configured System network can carry a provider. The iPhone/iPad app's part is
[below](#other-implementations).

Android carries out [sending a route to another device](route-transfer.md#android)
(#2041) with its own mechanisms around the shared core's exchange: a
`ServerSocket` on an ephemeral port and `NsdManager` registration while
Receive is open, `NsdManager` discovery and resolution (`ServiceInfoCallback`
from Android 14, `resolveService` before) for a typed code, plain sockets with
the core's 15-second step timeout, the device's Wi-Fi or Ethernet IPv4 address
from `ConnectivityManager` for the QR code, and CameraX frames decoded by ZXing
for Scan QR code. It declares Android 17's `ACCESS_LOCAL_NETWORK` and asks for
it when Receive opens or a send starts; `CAMERA`, with the camera features
optional, asked for only when Scan QR code is chosen; and
`CHANGE_WIFI_MULTICAST_STATE` for the multicast lock it holds during discovery
and advertising only before T extensions 7, where the system does not manage
multicast for the foreground app. The screens and their wording are the common
flow. The Apple apps' mechanisms are [below](#other-implementations).

Android native Twitch live playback requests Twitch's low-latency playlists,
plays the trailing prefetch hints as ordinary segments, and targets 6 s behind
the live edge
([approval](security-and-privacy.md#twitch-live-low-latency--2026-11-22)). It
changes how far behind live the Twitch feed plays, not the controls or flow. The
iPhone/iPad app does the same ([below](#other-implementations)); no equivalent
mechanism is established for the web viewer.

Android native live ABEMA and Twitch playback keeps an in-memory rewind buffer per feed,
sized to the feed's delay up to a 6:00 delay or 256 MB
([#618](prototype-ux.md#remembered-pair-offsets);
[limits](security-and-privacy.md#live-rewind-buffer--2026-11-21)). The
recorder is format specific: ABEMA's DASH manifest normalizer keeps retained
timeline entries, and Twitch's HLS playlist recorder keeps retained segments in
the live media playlist. The 6:00 delay limit, its refusal message and resuming a feed
paused past its oldest recorded point are the common UX the user approved on
2026-11-25. The iPhone/iPad app has the same buffer for Twitch and ABEMA, with
the same limits ([below](#other-implementations)). The web and desktop viewer
has it for live Twitch channels since
[#974](https://github.com/altendky/tachiai/issues/974), and for ABEMA's live
channels and broadcast slots, in ABEMA's provider frame, since #974's second
step. The mechanisms differ:

- **Where the bytes live.** Android keeps bodies in shared memory outside the
  Java heap; the web keeps them as byte arrays in the viewer page's memory
  (`live-rewind.ts`), never in IndexedDB, Cache Storage or a file. Both are
  bounded by the core's index (`live_cache_index_*`), which counts each
  body's bytes against the 256 MB cap. A live ABEMA feed's buffer is in its
  provider frame's memory, beside its player, and holds the segments as
  fetched, still encrypted; it goes with the frame's player.
- **The core in ABEMA's live frame.** Android's DASH normalizer runs on the
  core, and so does the web's (`dash-live-recorder.ts`): ABEMA's provider
  frame for a live channel or slot loads the core from its own origin, before
  any provider code runs, so its page allows WebAssembly
  (`'wasm-unsafe-eval'`) and the desktop serves that origin the core's
  files. The replay frame and the computation host still do not load it, and
  the rules the frames copy from the core stay copies.
- **Recorder and transport.** Android's HLS recorder rewrites the playlist in
  its data source and serves held bodies from its bounded data source; the
  web's (`hls-live-recorder.ts`) rewrites each admitted media playlist in the
  Twitch media plugin, and the plugin's route serves held segments from
  memory, marked as cached so Shaka leaves them out of its bandwidth
  estimate. Recordings go through the route's own admission, limits and
  retries, two at a time, as Android's recording queue. Both use the core's
  `hls_recorder_rewrite` and `live_cache_index_apply`. For ABEMA, the
  frame's DASH media plugin serves held segments from memory and records
  through the same admission, limits and retries as its player's requests;
  the license path and its one exchange are unchanged. Android's DASH
  normalizer and the web's both use the core's `dash_timeline_retention`
  and `dash_live_window_extension_ms`: they prepend the retained timeline
  entries and widen `timeShiftBufferDepth`.
- **The recorded rendition.** Android pins its adaptive selection to the
  rendition the buffer recorded (#711). The provider frame's player has
  adaptive selection off, so it never changes rendition and needs no pin.
- **Retained periods.** Both keep a period ABEMA's manifest dropped, such
  as an advertisement break the window has passed, while the buffer holds all
  of it (#722, on the web since
  [#1885](https://github.com/altendky/tachiai/issues/1885)), by the core's
  `dash_retained_periods` and the index's `PeriodRetainable`, so a live ABEMA
  feed rewinds across it. Android writes the kept periods back into the
  manifest Media3 reads. Shaka keeps a dropped period's segment references
  itself until the widened window passes them, so the web leaves the
  manifest as the provider sent it and goes on declaring the kept periods'
  segments to the buffer and starting the window with the first of them.
  Android also refuses a refresh whose periods are out of step with
  Media3's; Shaka has no such failure, so the web does not.
- **Distance behind live.** Android samples Media3's live offset on its poll;
  the web gives the core's `behind_live_ms` the feed's distance behind its
  seek range end, on each media event and each playlist refresh, so a paused
  feed's buffer grows with every refresh.
- **The window the player sees.** Shaka's live seek range for HLS is the
  listed segments' span, so the retained segments widen it as Media3's
  window widens. For DASH, Shaka keeps every segment reference it has seen
  until the widened window drops it, whether or not the buffer holds it, so
  the ABEMA frame starts the window at the later of Shaka's seek range start
  and the retained timelines' first entry, as Media3's window starts there.
- **A playing feed its window passes.** Both resume it where the core's
  `stale_live_resume` says (#895): once its position and loaded media both
  lie before the window, 5 s inside the oldest listed point (at most half the
  window), or at its live default if it fell behind again before it played
  since its last seek. Android asks on its poll and seeks Media3. Shaka moves
  such a playhead itself, as soon as the window passes it and to its own
  offsets, with no setting to leave it, so the web's Twitch player refuses
  media position changes it did not ask for while its playhead is behind the
  window (`stale-live-resume.ts`), asks the core on the core's player tick
  (`native_player_tuning`) and seeks itself; ABEMA's live frame does the
  same. A feed has played since its seek
  when a time update finds it playing, not seeking, with media to play, as
  Media3's `isPlaying`. Its live default is its Live action's, Shaka's live
  edge.
- **A playlist that jumps past the player.** After a stall, a provider's
  playlist can jump ahead with no overlap, past the segment the player would
  go on with, which the recorder never held (#1874). Both feeds then fail
  behind the live window, offering Go live and the core's automatic
  recovery. Media3 finds this itself on Android: the segment it asks for next
  is no longer listed (1002). Shaka places such a playlist's segments
  elsewhere on its timeline and stalls, so the web's recorder asks the core's
  `hls_recorder_behind_live` after each refresh and fails the feed itself.
- **Diagnostics.** Android writes `TachiaiLiveRewind` lines for the
  recorder's refreshes; the web keeps the same closed counts but writes no
  such line yet.

Building a delay longer than the recorded history (#618, user 2026-11-25)
runs the shared core's `delay_build_next` on both Android and the web and
desktop app (#973, [#1855](https://github.com/altendky/tachiai/issues/1855)):
the held player first seeks back into its recorded history, then is paused
while the other plays. The countdown comes from both players' clocks, Timing
steps adjust it, Pause, Play, a skip, Live and Back to live cancel it, and it
resumes with a seek. Android holds a Media3 player, and the resume's seek
also gives Media3's live speed control the delay as its target. The web
holds a browser player over its rewind buffer and seeks it through its
relative seek, as for a move; a browser player has no live speed control, so
that seek only places the feed. The web polls the build on its viewer tick,
where Android polls on its viewer refresh.

Android translates provider text
([#643](prototype-ux.md#provider-text-translation--643)) with Google ML Kit's
on-device Translation (`com.google.mlkit:translate` 17.0.3) and bundled
Language Identification (`com.google.mlkit:language-id` 17.0.6). Both are the
bundled variants, so they do not need Google Play services at runtime; their
Play services client libraries are linked. ML Kit's startup provider is removed,
so it initializes on the first translation after the user turns it on. The
datatransport Firelog backend registration is removed too, so ML Kit's
`FIREBASE_ML_SDK` diagnostics are refused before storage
([#751](https://github.com/altendky/tachiai/issues/751)). Models
download from `dl.google.com` through Android's DownloadManager. That download
uses the system network, not a provider's route, because it is not provider
traffic. Phone and TV share the same code and settings. The web app in a
browser has no provider text translation (UX-044); the desktop app's is
described below. Whether text may
be in a fixed source language written in its own script comes from the
shared core (`text_may_be_in_language`,
[#1357](https://github.com/altendky/tachiai/issues/1357)), by each
character's Unicode 18.0 Script property, the property Android read from its
own Unicode data before. Which text is sent to the translator, what a detected
language or an answer means, when a failed model download is retried, the
limits, the Source language labels and the settings' wording, including each
translator language's English name, come from the shared core too
([#1383](https://github.com/altendky/tachiai/issues/1383)); Android keeps ML
Kit's calls, its model state and the cache. On sumo programmes the shared
core applies the glossary to provider text before translation
(`provider_text_glossary`,
[#1771](https://github.com/altendky/tachiai/issues/1771)); Android passes
each text's stream names and uses the process-wide sumo glossary it builds
for text in the video.

The iPhone translates provider text
([#1751](https://github.com/altendky/tachiai/issues/1751)) with the shared
core's Bergamot translator (`TextTranslator`) and Firefox's translation
models, so that later implementations can share one translator in the core.
The same core rules choose the text, the Source language, the answers and
the settings' wording as on Android. Which model set serves a language pair,
through English when there is no direct one, how each file is fetched,
checked and stored, and which directories are stale come from the core
(`translation_model_*`); the iPhone uses the smaller models made for
Android. They are fetched only while a Translate provider text switch is on,
from `firefox.settings.services.mozilla.com` (the models list) and
`firefox-settings-attachments.cdn.mozilla.net` (the files), over the system
network, never a provider's route, without following redirects. They are kept
in the app's Application Support under `translation-models/`, outside backups.
At most two models are loaded at once.

Bergamot has no language identification, so the iPhone's Auto Source language
uses the core's (`translation_identify`), the `whatlang` crate (MIT), with the
same confidence threshold as ML Kit's identification on Android. It runs in
the core, so every implementation can share it, and it is deterministic, so
its conformance vectors pin its answers. Apple's `NLLanguageRecognizer` was
not used because it would keep a second detection rule in Swift. `whatlang`
answers fewer short texts than ML Kit: it reads kana as Japanese and Han
alone as Chinese, and leaves some short or closely related text (Norwegian
beside Danish, a short Arabic title) unclear, which keeps its original
(UX-039, approved on 2026-12-17).
A fixed Source language does not need identification.

The device language is iOS's first preferred language
(`Locale.preferredLanguages`), which the core maps to the models' tags
(`translation_model_target`: `zh-Hant` for Traditional Chinese, `nb` for
Norwegian) and a provider text's language to theirs
(`translation_model_language`). Chinese provider text is translated with the
Simplified Chinese models. Its sumo glossary has the names the app ships and
those its daily check of the Japan Sumo Association's list stored
([#1796](https://github.com/altendky/tachiai/issues/1796)), as Android's. The iPhone translates its
Find streams, configured streams, episodes and viewer labels as Android does;
it has no waiting pane with a schedule's airing title.

The desktop app translates provider text
([#950](https://github.com/altendky/tachiai/issues/950)) with the same
shared Bergamot translator, run in a process of its own, the text engine
(`packages/text-engine`, `tachiai-text-engine` beside the route sidecars),
so that a model's memory is freed when it exits and a native failure ends
only that process. Electron's main process starts it on first use, talks to
it over its standard input and output in length-prefixed frames, and ends
it after a minute without work; when it ends, the core's model lifecycle
(`EngineEnded`) forgets every loaded set and loads again when next needed.
The interface (`apps/web/src/app-provider-text.ts`) asks main through the
preload bridge (`window.tachiaiDesktop.translation`) and keeps the iPhone's
cache, in-flight and model state through the core (`translator_state_*`);
which text gets a translation, through the glossary on sumo programmes,
comes from the core's `provider_text_translation_key`. Main fetches,
checks and stores the models through the core's rules as the iPhone does,
with Electron's network stack in a session of its own (no cookies, cache or
credentials, the system proxy, redirects refused), only in packaged builds.
It uses Firefox desktop's larger "base" models rather than the iPhone's
smaller ones, and keeps them in the system's cache directory (Linux
`$XDG_CACHE_HOME/<app>`, macOS `~/Library/Caches/<app>`, Windows
`%LOCALAPPDATA%\<app>`), outside roaming profiles and backups. Auto uses
the core's `whatlang` as on the iPhone (UX-039). Its sumo glossary has the
names the app ships and those its daily check of the Japan Sumo
Association's list stored
([#1906](https://github.com/altendky/tachiai/issues/1906)), as Android's;
main checks and stores them, and the interface asks main for the stored
lists and builds the glossary with them again when main says they changed.
The desktop app translates Find streams, configured streams, episodes,
viewer labels and the waiting pane's airing title, with the stream names of
the feed's label choosing the glossary, as Android does.

Android translates text in the video
([#664](prototype-ux.md#text-in-the-video--664)) by copying the main feed's
`TextureView` picture into a reused bitmap with `TextureView.getBitmap`, then
recognizing text with ML Kit's bundled Japanese text recognition v2
(`com.google.mlkit:text-recognition-japanese` 16.0.1, about 4 MB per ABI) on
one worker thread and translating with the #643 engine. It works because the
native viewer renders into a `TextureView` and its feeds are clear or ClearKey
with a software CDM; a secure-decoder feed would be reported unavailable.
Phone and TV share the code, setting and More item. The controlled browser
fixture and the web client do not implement it; the iPhone's is described
below. A web version would need readable frames (for example a canvas copy of
a non-protected video element) and its own recognizer. The shared core
([#1383](https://github.com/altendky/tachiai/issues/1383)) decides when it
runs and what the viewer says about it, sizes the sample and maps its boxes,
compares frame signatures, holds stable text, pairs and romanizes names'
printed readings, applies the glossary
([#1752](https://github.com/altendky/tachiai/issues/1752)), decides which
names choose it (including a live channel's airing programme) and judges player
discontinuities; Android captures frames,
computes their signatures, recognizes text and translates it, and looks up a
live ABEMA channel's schedule. The core also decides when to check the JSA's
names list for the glossary, which pages to read, what each answer means, the
list built from them, what is stored and the Debug log's line; Android makes
the requests, stores the core's text and swaps its glossary. The iPhone does
the same for the glossary its provider text uses
([#1796](https://github.com/altendky/tachiai/issues/1796)): it checks while
the app is not in the background (`scenePhase`), where Android checks while
its activity is resumed, and stops a check before its next request when the app leaves, as
Android does. `URLSession` cannot time connecting apart from waiting for the
answer, so the longer of Android's two timeouts (15 s) applies to each, as for
the iPhone's Twitch requests. Its store is `jsa-names/jsa-names.json` in
Application Support, excluded from backups, where Android's is in its
no-backup storage; both replace it atomically under a lock file beside it,
which on the iPhone guards against a second check in its one process.
The desktop app does the same in Electron's main process
([#1906](https://github.com/altendky/tachiai/issues/1906),
`apps/desktop/src/jsa-names.ts`): it checks while its window is shown, the
desktop's foreground ([#1249](https://github.com/altendky/tachiai/issues/1249)),
and stops a check before its next request when the window is hidden or
minimized or the app quits. Its requests use Electron's network stack in a
session of their own, as its model downloads do (no cookies, cache or
credentials, the system proxy, redirects refused, no proxy sign-in), and
only packaged builds make them. Electron cannot time connecting apart from
waiting for the answer either, so the longer timeout (15 s) applies to each
wait, as on the iPhone. Its store is `jsa-names/jsa-names.json` in the
system's cache directory beside the translation models, outside roaming
profiles and backups; it is written beside and renamed over, and the app's
single-instance lock keeps one process, which checks one at a time, so it
needs no lock file. Only development builds print the check's line.

The iPhone translates text in the video
([#1607](https://github.com/altendky/tachiai/issues/1607) slice 9) with the
same rules from the core: since #1607 these also include the frame signature,
grouping recognized lines into blocks and words, each sample's steps
(`frame_text_sample`), which held texts wait for a translation, the chips, the
⋯ More item and its notice, the chip style and every `TachiaiFrameText` line,
which Android now uses too. Its mechanisms differ:

- **Pictures.** An `AVPlayerItemVideoOutput` on the main feed's current item
  copies the decoded picture as BGRA only while it runs; vImage scales it to
  the core's sample size, from the displayed video's size in pixels as
  Android's `TextureView` does. While a name's reading is sought the higher
  resolution picture is scaled from the same decoded picture, where Android
  draws the sample from its higher-resolution capture. Every feed reaches
  AVPlayer readable: Twitch is clear, ABEMA's live channels and slots are
  decrypted in memory by the app's gateway and its episodes use AES-128 HLS.
  No feed uses FairPlay.
- **Recognition.** The core's PaddleOCR (PP-OCRv5 mobile through ONNX Runtime,
  [#1751](https://github.com/altendky/tachiai/issues/1751)) with two threads,
  where Android uses ML Kit's bundled Japanese recognizer. Its models download
  from ModelScope when Text in video is turned on in a provider's settings or
  first runs, checked against hashes built into the app. PaddleOCR gives lines
  only: each character's box comes from the recognizer's CTC steps, and the
  core groups characters into words (runs of kanji, of kana with ー and ・,
  and of anything else, split at spaces) and lines into blocks (horizontal
  lines of similar height that continue one another), standing in for ML
  Kit's elements and blocks. ML Kit's own grouping is not published, so
  blocks may split or join differently, and PaddleOCR also reads vertical
  lines, each a block of its own whose line height is the column's width.
- **Translation.** The shared Bergamot engine, with a frame translator of its
  own cache (`cacheEntries`, 128) as on Android.
- **Jumps.** AVPlayer names no reason for a jump: its item's
  `timeJumpedNotification` counts as a seek and drops held text, logged as
  `RESET cause=DISCONTINUITY` without Android's Media3 `DISCONTINUITY` line.
  The position check reads the item's own clock, which a sliding live window
  does not move. No position is read until the item is ready to play, nor
  while it waits to play before it first plays.
- **Logs.** Debug builds only, through `os.Logger` (subsystem
  `net.fstab.tachiai`, category `translation`); release builds log nothing.
- **Airing programme.** A live ABEMA channel's schedule is read as a guest
  from ABEMA's timetable of that channel on the instance's route, as Android's
  schedule catalog does; the core chooses the programme and when to look
  again.

The iPhone translates a provider's sign-in page
([#1936](https://github.com/altendky/tachiai/issues/1936),
[boundary](security-and-privacy.md#sign-in-page-translation--2026-12-21))
from the Translate checkbox in its sign-in header, with the core's rules for
the checkbox's text, when to capture, which recognized text to translate,
the chips and every `TachiaiSignInText` line; the stored checkbox is the
model's `tachiai-sign-in-settings` document in the app's encrypted records.
Android and desktop have it too, with the same rules. The iPhone's
mechanisms:

- **Pictures.** `WKWebView.takeSnapshot` of the page's visible area, drawn
  as BGRA at the core's capture size with Core Graphics.
- **Events.** The navigation delegate's start, finish and failure are the
  core's load events; key-value observation of the page's scroll offset and
  zoom, and its host view's size, are its moves. No script in the page
  reports anything.
- **Recognition and translation.** The core's PaddleOCR, as for text in the
  video, and the shared Bergamot engine through a translator and cache of the
  page's own, dropped when the page closes or the checkbox is cleared.
- **Chips.** Text in the video's `FrameTextChips` view, above the web view
  and covering it, with no touches and hidden from accessibility.

Android translates its ABEMA sign-in page (`AbemaApprovalBrowserActivity`)
from the same checkbox, after the heading's title, with the same core rules;
the stored checkbox is the same document in its own encrypted record
(`model-sign-in-settings`), read in the page's approval process. Its
mechanisms:

- **Pictures.** The `WebView` draws its visible area into a bitmap at the
  core's capture size (the page's size in dp, as the iPhone's in points), a
  fresh bitmap for each capture, released once it is read. `PixelCopy` would
  also catch the chips over the page.
- **Events.** The `WebViewClient`'s page start and finish are the core's load
  events; its scale changes, the `WebView`'s scroll changes and its changes of
  size are its moves. No script in the page reports anything.
- **Recognition and translation.** ML Kit's bundled Japanese recognizer and
  ML Kit's translator, as for text in the video, through a translator and
  cache of the page's own, dropped when translation stops.
- **Pausing.** Translation stops while the page's screen is paused and
  starts again when it resumes, so nothing is captured out of sight.
- **Chips.** Text in the video's `FrameTextLayer`, above the `WebView` in the
  same frame, with no touches and hidden from accessibility.
- **Logs.** Debug builds only, under the `TachiaiSignInText` logcat tag.

Desktop's, in ABEMA's sign-in window (the only provider sign-in page desktop
shows), with the checkbox at the end of the window's own bar:

- **Pictures.** Electron's `webContents.capturePage()` of ABEMA's view (never
  the chips above it), resized to the core's capture size and drawn over
  white as BGRA, in main's memory.
- **Events.** The view's `did-start-loading` and `did-stop-loading` are the
  core's load events. Electron reports no scroll offset without a script in
  the page, so its moves are approximated from the view's own input events
  (wheel, scroll and pinch gestures, and the keys that scroll or move focus),
  its zoom changes and the window's size. A scroll the page makes by itself
  is seen at the next periodic capture.
- **Recognition and translation.** The core's PaddleOCR in the text engine
  process (`tachiai-text-engine`, #950), which loads Microsoft's official
  ONNX Runtime 1.31.0 shared library shipped beside it at run time (`ort`'s
  `load-dynamic`): the pinned static library needs a newer glibc than the
  Linux build's baseline. Its models download into the model cache with the
  core's pinned sizes and SHA-256, following ModelScope's one redirect to its
  CDN only as the core allows. Where the runtime cannot load (macOS before 14,
  or Windows without the Visual C++ runtime) recognition is unavailable and
  provider-text translation still works. Translation is the shared
  `ProviderTextTranslator` in main over the existing Bergamot engine, with a
  translator and cache of the page's own for each start. The Source language
  is the instance's as the app page last reported its text settings to main,
  else the service's default; the target is Electron's `app.getLocale()`.
- **Chips.** A transparent view of Tachiai's own static page, with its own
  in-memory profile, added above ABEMA's view only while chips show. Electron
  cannot let the pointer through a view, so the chips' page reports the
  pointer's input over it to main, which sends it to ABEMA's view with
  `sendInputEvent` and keeps the keyboard focus there; the pointer's shape
  follows the page's. The chips' text is measured in that page; the core
  places them.
- **Stored checkbox.** The model's `tachiai-sign-in-settings` document as a
  plain file in the profile (one boolean, not encrypted, never synced).

Android also has an internal, explicitly selected account-transport
[Network-binding prerequisite](source-network-routing.md#explicit-android-network-prerequisite).
It binds direct HTTPS and supported proxy/tunnel outer sockets to one supplied
Android `Network`, while loopback and WireGuard inner traffic keep their existing
ownership. Blocking platform work and accepted sockets retain independent
cleanup receipts. An internal optional renewal path now passes the same captured
capability and original deadline to native HTTP and the same-UID approval process;
only its private START carries a typed Network. Ordinary callers are unchanged;
this does not implement a scheduler or a different product UX. Actual Android
Parcelable/network acceptance remains unproved. There is no corresponding web
or Apple mechanism established by this implementation.

Android readiness also exposes an internal RAM-only owner lease before provider
dispatch. Only that exact lease controls activation/cancellation; observers share
status. Pending reservations expire at their original deadline and active work
keeps its existing lifetime. Actual cleanup receipts release ownership, while
unknown closure remains retained. The lease adds no user-facing flow;
the [owned admission boundary](source-network-routing.md#owned-renewal-admission)
records its scope.

The [expiry-based Android job](source-network-routing.md#expiry-based-android-renewal-job)
uses that lease on API 28 and newer, with a system-bound JobService, normal
network/boot permissions and ordinary-process-only reconciliation. A private
public-metadata ledger records consumption before activation and defers interrupted
or uncertain work. Each scheduled invocation has a fresh opaque key. The captured
JobParameters Network and original deadline remain mandatory; API 26/27 retains
foreground renewal. API 34 supplies a Network-change callback. These are internal
scheduling mechanisms with no new account screen or notification. Runtime and
physical-device acceptance remain separate from passing host fixtures; no web
or Apple equivalent is established here. Since #682, every in-flight renewal
also holds one unpersisted
[JobScheduler hold job](source-network-routing.md#renewal-stalls-in-frozen-processes--2026-11-24),
so Android's cached-app freezer doesn't stop it. This is internal as well.

A saved ABEMA grant with a TV sign-in's device session
([#1989](https://github.com/altendky/tachiai/issues/1989)) renews with one
native request (`POST https://abema.tv/api/auth/accessToken` with its saved
`user_session` cookie) instead of the approval browser, by the shared core's
`abema_renewal_method`. It runs in the ordinary process, without the browser
process or the hold job, and keeps the browser renewal's triggers, schedule,
gates and results; the renewed grant and newest cookie are saved before the
account checks. Only a TV's QR sign-in saves such a grant. The Apple host
([#2039](https://github.com/altendky/tachiai/issues/2039)) picks the same way
in `AbemaRenewals` and makes the same request in the app's process with no
page, so Apple TV, which has no WebKit, renews too; a grant without a device
session keeps the iPhone's hidden account page. Other implementations have no
device session and keep their browser renewal
([details](abema-metadata-runtime.md#renewal-with-a-tvs-device-session)).

Android TV's ABEMA sign-in by QR code
([#1989](https://github.com/altendky/tachiai/issues/1989), UX-052 in the
[UX variation register](ux-variations.md)) prepares a fresh guest and ABEMA's
device challenge in the isolated metadata runtime, which hands them to the
ordinary process over the same-UID bootstrap service that validation already
uses. The ordinary process then polls ABEMA's device token through the saved
route on its own thread, runs the email sign-in's account checks and saves the
account with its `user_session` cookie as a device session. The shared core
decides each step (`abema_device_sign_in_apply`) and what an approved answer
must hold (`abema_device_sign_in_grant_check`). Apple TV has the same
sign-in ([#2039](https://github.com/altendky/tachiai/issues/2039)): it prepares the
guest and challenge with the same `PREPARE_ACCOUNT_LINK` operation of
`metadata-runtime.js` in the core's QuickJS page in its own process, since
tvOS has no WebKit and the app has no isolated process, then polls, checks and
saves in that process on the instance's route. Foundation joins an answer's
`Set-Cookie` headers, which the core's `reveal_abema_set_cookie_headers`
splits again. Its account section draws the QR code with CoreImage's QR
generator, where Android uses ZXing, with the core's error correction and quiet
zone (`twitch_activation_qr`), and holds the remote's focus with SwiftUI's
`@FocusState` and a focusable status, where Android uses focus requesters; Back
cancels through `onExitCommand`, where Android has `BackHandler`. Its UI test
runs the sign-in with a made-up challenge and a poll that never answers, set in
the Debug-only `ProviderPages.test`.
No other implementation has a TV sign-in yet
([details](abema-metadata-runtime.md#tv-sign-in-by-qr-code)).

Android TV's ABEMA sign-in by ID and one-time password
([#2040](https://github.com/altendky/tachiai/issues/2040), UX-052) takes its
fresh guest from the same bootstrap service's account-validation operation
(`PREPARE_ACCOUNT_VALIDATION`, no device challenge), then sends the sign-in
once, checks and saves the account in the ordinary process as the QR sign-in
does; the shared core reads the answer (`abema_one_time_sign_in_check`). Its
dialog keeps the fields from autofill by marking the dialog's view not
important for autofill, and from keyboard learning by adding
`IME_FLAG_NO_PERSONALIZED_LEARNING` through Compose's text-input interceptor.
Apple TV has the same sign-in: its fresh guest comes from the same
`PREPARE_ACCOUNT_VALIDATION` operation of `metadata-runtime.js` in the core's
QuickJS page in its own process, as its QR sign-in's challenge does, and it
sends, checks and saves in that process on the instance's route. Its dialog is
a SwiftUI sheet with a `TextField` and a `SecureField`, autocorrection off for
the ID, holding the fields in view state only; its UI test answers the sign-in
with a made-up 404 set in the Debug-only `ProviderPages.test`
([details](abema-metadata-runtime.md#tv-sign-in-by-id-and-one-time-password)).

Android playback and the ABEMA guest and approval WebViews run in separate
processes. Their WireGuard routes lease
loopback listeners from the ordinary process's single device per key pair over
a same-UID Binder service, which the bound viewer keeps alive
([source routing](source-network-routing.md#subsequent-native-transport-implementation)). This is
an internal mechanism with no user-visible flow; a lost owner fails the route
into existing recovery. The renewal job's WireGuard routes use the same owner:
they join a held device, or else start one bound to the job's `Network` that an
ordinary lease retires rather than adopts (#275 stage 5). This is internal as
well.

Replay and live skip and scrub (#655, #660), Live, Back to live, Start over and
remembered replay positions run on both Android and the web viewer
([#956](https://github.com/altendky/tachiai/issues/956)), with the shared
core's plans, refusals, positions, steps, keys, taps and saver. The mechanisms
differ:

- **Seeks.** The move itself is the core's `pair_move_next` on both (#1299):
  a pair holds both feeds, plans again on the held feeds, seeks each planned
  window position in turn, accepts only the exact target and returns every
  feed already asked to its start point if one refuses; a single feed is
  sought at once. Android asks each Media3 player to seek to the position.
  A browser player has no absolute seek, so the web reads the feed's position
  and asks the player for the difference: the player plans that seek
  (`relativePlan`), and the target it plans and its synchronous dispatch are
  the reply the core verifies. Both then poll the held feeds with the core's
  settle steps until each is at its target, and resume them with the core's
  `transaction_resume_next`.
- **Live point.** Android's live point is the window's resolved target live
  offset (the default position when none is reported), with Media3's
  continuous live offset. A browser live window has neither, so the web's live
  point is its seek range end. Back to live is the core's `live_catch_up_next`
  on both (#1299). Its seek is each player's own live default: Media3's
  `seekToDefaultPosition` on Android, and Shaka's `goToLive` (the seek range
  end, which already allows the presentation delay) on the web, for the
  web's own players, Twitch and ABEMA's frame alike. No web player in use
  lacks such a position.
- **Admission.** The core's move, resume and catch-up steps ask whether the
  feeds' providers still admit their playback (#1328). Android asks each feed
  session's `canContinue`. The web asks each player: the app's Twitch player
  whether its playback grant is current and unexpired, ABEMA's frame whether
  its playback session is current, its owner unaborted and its clocks within
  the grant's deadline, the desktop provider runtime whether its owned session
  is current and its runtime admitted, and the app's routed feeds also whether
  the route engine's run still leases the feed without a failure. Owned media
  is always admitted. Play (the core's `play_next`, #1558) asks as it begins,
  before it retires a stale feed and right before the players. A browser has
  no audio focus, so the web answers that step at once.
- **Play's live window.** Both ask the core's `outside_live_window` after the
  oldest-point resume. Android's presentation owner fails each such feed
  through `failFeed`; the web's `pair.ts` marks the feed's attempt failed with
  `LiveWindowExpired`, which its failure plan then handles as any other.
- **Saved-offset statuses.** Android's offset commands go through
  `alignRelative`, which sets the pair's status. The web's `pair.ts` reports a
  restore's, the Offset control's and a recovery's Mark statuses through the
  status channel its moves use; the viewer words an Advance or Mark itself.
- **Audio focus.** The core's resume steps request audio focus. Android asks
  the shared focus owner; browsers have no audio-focus request, so the web
  reports focus granted. This is a mechanism difference with no visible
  flow of its own.
- **Which feeds can skip.** A feed the web cannot seek has no transport: the
  core's `viewer_navigation` gives none to a feed its player cannot seek, live
  or replay (#1376), and Android's players seek every replay. Owned media and the app's
  Twitch videos (VODs) seek on the web (user decisions, 2026-12-03,
  [Twitch](web-twitch-proof.md#app-twitch-video-seeking--2026-12-03)), and so
  do the app's ABEMA episode replays across their whole length and an ended
  ABEMA broadcast slot's static catch-up, as a replay, as Android's do
  ([#1855](https://github.com/altendky/tachiai/issues/1855)), and live
  Twitch channels and ABEMA's live channels and broadcast slots, over their
  window and rewind buffer (#974), as on Android. ABEMA's frame performs the
  seek the app plans with the core, as for a replay. Every feed the app
  plays therefore seeks once its player reports a window.
- **Readiness.** A browser feed is ready to hold, skip or save once its media
  can play and is not seeking, as for pair offsets. The web has no
  advertisement signal (#973), so it never holds or refuses a skip, scrub,
  Start over, resume, mark or Timing step for an advertisement. This applies
  to Twitch videos too. Android's only signal is Media3's `isPlayingAd`, which
  does not recognize Twitch's stitched ads, so for Twitch the two behave the
  same. The user decided on 2026-12-03 that this matches Android's bar, and
  that seeking past where an ad would play is normal seeking.
- **Resume.** Android seeks a reloaded replay before it prepares. The web
  seeks once the replay's media is ready, after the player's own start seek,
  and judges loading progress from the media element's buffered range with the
  core's stall and time limits; a feed without one (a provider frame) can only
  arrive or time out.
- **Storage.** The desktop app keeps remembered positions in the main process,
  encrypted with Electron `safeStorage` behind a bridge that reads only the
  asked items, as pair offsets are kept; the browser app in its own IndexedDB
  database, encrypted with AES-GCM and an origin-local nonextractable key. Both
  keep the shared model's replay-position document
  ([#991](https://github.com/altendky/tachiai/issues/991)), as Android does,
  and record and forget through its functions. The former schema-1 record
  migrates once: the document is written (checked to read back on desktop),
  and the former record is deleted with it. As on Android, an unreadable record
  reads as empty and the next save replaces it, and so does a former record
  the model cannot migrate.
- **Input.** Desktop keys play the TV remote's part: Left/Right while the
  overlay is hidden skip and flash the position, Enter reveals on Play/Pause,
  and the scrub bar takes Left/Right with the core's steps, Enter, Escape (as
  Back) and Up/Down. Media fast-forward/rewind keys and the system's seek
  forward/backward skip 10 s. The phone double tap is offered for touch input
  and, since the user's answer on 2026-12-03, for a mouse double click: both
  go through the core's tap rule, so while skipping is available a single tap
  or click toggles the controls after the double-tap interval. Up/Down/Enter
  revealing the hidden controls is approved as UX-021, and hiding the
  transport of a feed the web cannot seek as UX-022, in the
  [UX variation register](ux-variations.md).

Scrub previews (#673) follow Android in the desktop app
([#956](https://github.com/altendky/tachiai/issues/956)): while a scrub
target is chosen on an ABEMA replay or catch-up whose preparation named its
timeline thumbnails, or on a Twitch video, the target feed's tile shows
above the position row with Android's border, placed by the core's
`scrub_preview_size` and `scrub_preview_place` (a CSS pixel for a dp), and
it goes when the scrub commits or is abandoned. A feed without previews, a
failed request or a missing tile shows none and leaves scrubbing unchanged.
The request, address checks, sheet layouts and sprite allowlists, the tile
at a scrub position, its pixels in a decoded sheet, the sheets fetched
around it and the loading limits are the shared core's
([#991](https://github.com/altendky/tachiai/issues/991),
[#1383](https://github.com/altendky/tachiai/issues/1383),
[shared core](shared-rust-core.md#provider-responses)). The web reads an
ABEMA slot's or program's prefix from the answer its guest already fetched
(`abema_timeline_answer_prefix`), where Android's bootstrap reads it. The
mechanisms differ: the page's own `fetch` reads each file within Android's
limits and timeouts, without redirects, cookies or the HTTP cache, and the
desktop app's route dispatcher sends it over the provider's route; the
browser decodes a sheet to an `ImageBitmap` and checks the core's largest
sheet after decoding rather than before; and the memory cache counts each
sheet at the size of Android's 16-bit decode, so the same sheets stay
cached, although the browser holds them at 32 bits. Lines go to the
`TachiaiScrubPreview` tag, which the page may now write.

Neither image host grants CORS. The desktop app's main process relieves
ABEMA's sprites with a rule of their own (`abema-timeline-sprite`, by
`abema_timeline_sprite_possible`) and Twitch's storyboard and sheets with
its Twitch media rule, and the page's content security policy lists
ABEMA's image host ([approval](media-origin-approvals.md#scrub-preview-image-hosts--2026-11-24)).
The plain browser build cannot read either host, so it shows no scrub
previews (UX-045, approved on 2026-12-20 on [#956](https://github.com/altendky/tachiai/issues/956#issuecomment-7894297233); the plain browser
build is deferred as a whole, [#1907](https://github.com/altendky/tachiai/issues/1907)).

Android keeps its provider registry, each instance's stream list, the viewer
selection, the provider text settings and the saved route profiles as the
shared model's documents
([#991](https://github.com/altendky/tachiai/issues/991),
[core data model](core-data-model.md#canonical-serialization)) in new
encrypted slots (`model-provider-registry`, `model-stream-list-<instance>`,
`model-viewer-selection`, `model-text-settings`, `model-route-inventory`),
under the stores' existing locks. The model's helpers migrate each former binary record once, on its
first read, following the [migration procedure](core-data-model.md#procedure):
the document is written, read back and compared, and only then is the binary
record deleted. A binary record the model cannot migrate stays untouched and
its store reports it as unreadable; this includes a record holding a value the
shared rules refuse, such as a lone surrogate in a name. An undecodable
selected episode is dropped and its picker slot kept
([Q9](core-data-model.md#decisions-2026-12-03)). There is no path back to the
binary records ([Q5](core-data-model.md#decisions-2026-12-03)): an older build
installed afterwards starts without those settings. While no registry is
stored, the model also builds its read-only view from the legacy
`provider-setup` and `source-setup` records, which are never rewritten.
The list, registry and selection rules and changes are the model's; Android
converts to and from its own types, and an entry this version cannot show (an
unsupported service, intent, codec or language) stays in the document. The web
and desktop keep their setup the same way; see
[Normal browser application storage and ownership](#normal-browser-application-storage-and-ownership).
Their saved routes are the model's route inventory document too
([routes](#normal-browser-application-storage-and-ownership)), and so are
their pair offsets and replay positions; their ABEMA grants still use their
own storage formats.

Android's pair offsets and remembered replay positions are model documents too
(`model-pair-offsets`, `model-replay-positions`), migrated the same way from
the binary `pair-offsets` and `replay-positions` records. A full pair-offset
store holds its 64 records with their largest evidence
([Q3](core-data-model.md#decisions-2026-12-03)). A replay-position record the
model cannot migrate still reads as empty: it stays until the next save writes
the document, and the read after that deletes it.

Android keeps the provider-data store
([#1995](https://github.com/altendky/tachiai/issues/1995),
[core data model](core-data-model.md#provider-data)) as one model document in
its own encrypted slot, `model-provider-data`, under a file lock, as Manage
streams and the picker read providers from separate processes. Each read is
merged under that lock and the result saved into the instance's stream list
before the lock is released. Manage streams observes the store through a flow
and its rows on screen take the newer reads; the picker shows them from its
next setup read.

Desktop keeps the provider-data store as the same model document, unencrypted
like the setup it updates, under `provider-data` in the setup's IndexedDB store
(`tachiai-app-public` / `setup`), beside the setup bundle in the page's own
partition. One IndexedDB transaction covers each merge: it loads and prunes the
document, merges the reads, saves it and saves the store's newer reads into
the read instances' stream lists, so windows of the app never interleave
merges. Every provider read on desktop goes through it, as on Android: Find
streams' listings, lookups, Refresh metadata and replay lengths, and the
picker's Episodes pages, their replay lengths and Twitch live checks. Instead of
a flow, the rows observe the setup itself: a merge that changes a stream
commits the setup like any other change, so other windows read it again on the
setup's existing change message, and Manage streams in the same window takes
the changed setup at once, which moves its rows on screen through the core's
`streamsChanged` event. As on Android, the picker shows the newer reads from its
next setup read.

The iPhone and iPad app keeps the same document as an encrypted record
(`model-provider-data`) beside its other records in the App Group. The app and
its Share extension read providers in separate processes, so each merge holds
the records' lock (`records.lock`) from reading the store to writing the
instance's stream list. Merges within one process run one at a time, in the
order asked. Manage streams observes the store through an observable model
(`ProviderDataFile`, with Observation's `withObservationTracking`), where
Android uses a flow, and its rows on screen take the newer reads; the picker
shows them from its next setup read, as on Android.

Android's saved account grants are the shared model's grant records as well:
each Twitch catalog instance's in `model-twitch-grant-<instance>` and each
ABEMA account's in `model-abema-grant-<instance>`, migrated the same way from
`twitch-catalog-instance-<instance>-authorization` and `abema-account-<instance>`
with their generations kept exactly. Every change to a Twitch grant is one of
the model's transitions; the pair Android has already checked enters the model
through `twitch_token_grant`, and no login is stored. A record bound to another
Twitch client still migrates as such and still needs reconnecting. As
[Q4](core-data-model.md#decisions-2026-12-03) requires, Reconnect and Forget
leave the replaced access token in the record as its retiring token; Android
then asks Twitch to revoke it and clears it whether or not Twitch confirmed. A
refresh that is lost or rejected, or a pair Twitch rejects, keeps the old token
until the next Reconnect or Forget; a successful refresh drops it without a
revocation. A record that
cannot be read or that the model refuses is replaced without a revocation.
Local clearing without a route, such as removing the provider instance, drops
the token without a request. Encryption, keys and the pending-Forget markers
stay native.

The web and desktop keep each Twitch grant as the model's record too, with
their store's own write revision for compare-and-set: the browser under
`model-<instance>` in its IndexedDB store, desktop in its main process
(`model-twitch-grants/<instance>.bin`), migrated from their former records.
Their transitions are the model's, so Check saves only an earlier
Twitch-stated expiry, a pair Twitch rejects becomes a record that needs
reconnecting, and Reconnect and Forget revoke as on Android, clearing the
retiring token whether or not Twitch confirmed. The order of all of it is the
core's (`twitch_upkeep_apply`,
[#1605](https://github.com/altendky/tachiai/issues/1605)), which Android's
session and the iPhone's account also drive. Every platform keeps a sign-in in
the same cases
([user decisions, 2026-12-13](https://github.com/altendky/tachiai/issues/1618#issuecomment-7674281161)):
Reconnect replaces the old pair only with an accepted new one, a refresh that
has begun finishes although its caller cancels or leaves the app, and its 30
seconds count from taking the refresh lock until the new pair is accepted, with
a saved pair always kept. The mechanisms differ:

- **Reconnect** writes nothing on Android and the iPhone until Twitch accepted
  the new sign-in, whose pair then replaces the record in one write. The web and
  desktop first write the old record again, which takes its revision, and once
  more when the sign-in fails.
- **A refresh after leaving the app** runs on in Android's process until the
  system freezes or ends it, and on the iPhone in the background time iOS gives
  (`beginBackgroundTask`, tens of seconds). A refresh too slow for that is lost
  and needs reconnecting, which the user accepted.
- **A forgotten access token** stays in Android's cleared record until its
  revocation was attempted, so an interrupted Forget leaves it for the next
  Connect or Forget. The web and desktop store nothing of it and revoke it
  from memory: they show a cleared record as no account, which could not be
  forgotten again, and removing a provider instance forgets its account with
  it. Interrupted there, the token is gone without a revocation, which is
  never reported as confirmed.

A token an interrupted Reconnect left beside the new pair is revoked and
dropped by the next check, or dropped without a revocation if the pair needs a
refresh first.

As on Android, Connect
replaces a record the model cannot read; reads keep it. Unlike Android, they
keep the validated login for display.

A Connect that ends without keeping the access token Twitch issued to its
poll, because validation failed, the user cancelled or the save failed, asks
Twitch to revoke that token on every platform (the core's
`twitch_sign_in_revokes`, [#1245](https://github.com/altendky/tachiai/issues/1245)).
The request is best effort and its answer is not shown; the sign-in ends with
its own outcome. Android sends it after the Connect operation ends, on a job
Cancel does not stop; the web and desktop send it while restoring the
reserved record.

Android's own surfaces take their English from the core too
([#1496](https://github.com/altendky/tachiai/issues/1496)): screen sharing
setup and the developer menu's Android version notice (`android_text`), and
the ABEMA share flow (`settings_text`). A few developer-only lines stay
native: the provider browser pane's failure details (`BrowserPane.kt`, shown
inside the core's `browser_pane_status_text`) and a connection import's message for a file source it cannot read (`SOURCE` in
`ConnectionProfile.kt`, kept native by the model,
`packages/model/src/route/messages.rs`). No other platform has these
surfaces.

## Other implementations

The iPhone/iPad app, in `apps/apple` (its `README.md` describes the parts), has
the streams screen, the Routes page, the Providers list, a Twitch provider's
page with its account, Add link and Find streams, an ABEMA provider's page with
its account, Add link and Find streams, the viewer, and the Open-source licenses pages. There,
a listing opened from another is one more page of the system's navigation, so
that its Back and edge swipe return to the list first, as Android's Back does.
Its menu has no Developer tools, because those pages do not exist there yet.
ABEMA's account signs in, is checked and is forgotten as on
Android, is renewed automatically while the app is open, and episodes, live
channels and broadcast slots play with it, and the page lists what a guest
finds. Its viewer has no Setup pages. These are temporary gaps of
an unfinished app
([#1607](https://github.com/altendky/tachiai/issues/1607)), not approved UX
differences. Its menu also has no Screen sharing: the user chose to leave it
out on iPhone and iPad (UX-041,
[#1840](https://github.com/altendky/tachiai/issues/1840)). Stored records follow
Android's `AndroidPrivateSecretStore`, with each key as a Keychain item instead
of an Android Keystore key: the app itself can read it, where Android's never
leaves the Keystore. A write also refuses to replace a record whose key is gone.
The records are in the app's App Group, so that a Share extension can read
them ([#1841](https://github.com/altendky/tachiai/issues/1841)): the files in
the group's container and the keys in the group's Keychain access group, since
xtool's signing gives each target a Keychain group of its own. The app moves
them there once from its own Application Support and Keychain group, and keeps
them where they were while its signing has no group. Android's are in the
app's own storage. The app and its Share extension are two processes that
change the same records, so each change holds a lock on a file beside them
(`records.lock`) from its read to its write; Android's share entry runs in
the app's own process.

While its viewer is open, the status bar's time and icons are light over the
viewer's black, as Android paints the system bars black with light icons
([#1956](https://github.com/altendky/tachiai/issues/1956)). SwiftUI gives a
view no say over the status bar, so the viewer shows a window of its own
above the app's, which draws nothing, takes no touches and asks for light
content (`ViewerStatusBar`); Android sets its window's bar colours and icon
appearance.

While their viewer is open, the iPhone, iPad and Apple TV apps take
`MPRemoteCommandCenter`'s remote commands and publish to
`MPNowPlayingInfoCenter`, where Android TV creates a foreground
`MediaSession` and sets the Activity's media controller
([#2043](https://github.com/altendky/tachiai/issues/2043); UX-050, UX-056).
The Apple apps' commands go through the core's `viewer_media_command`, which
states the rules of Android TV's session (its `ForegroundPairMediaSession`
still applies them itself), both report the core's `viewer_media_state`, and
both act on both feeds: Play and Pause through the
viewer's own play and pause (`Watch.play` and `pause`, Android's `playPair` and
`pausePair`), Fast-forward and Rewind through its own skip (`remoteSkip` on
both). Android's session takes the key events themselves and acts on a key's
first press only; iOS and tvOS send no key events, so a Fast-forward or Rewind
key, or a held headset or car button, is taken as `seekForwardCommand` and
`seekBackwardCommand`, of which only `beginSeeking` skips, and Now Playing's
±10 s buttons are `skipForwardCommand` and `skipBackwardCommand`, whose
`preferredIntervals` are the core's 10 s. Android's `PlaybackState` carries
the state with an unknown position; Apple's Now Playing has no state of its
own on iOS and tvOS, so it is told only the playback rate, 1 while playing and
0 while buffering or paused, with no title, artwork, elapsed time or duration.
A command may arrive on any thread, so it is read there and handed to the main
actor. Commands are given up and Now Playing cleared when the viewer closes,
where Android releases its session. The audio session stays `.playback` with
`.moviePlayback` and no mixing, which Now Playing needs. Android phones and
tablets create no session.

The iPhone, iPad and Apple TV apps carry out
[sending a route to another device](route-transfer.md#apple) (#2041) with
Network.framework around the same core exchange: an `NWListener` on a port the
system picks, advertising the core's service type as a Bonjour service while
Receive is open, where Android has a `ServerSocket` and `NsdManager`; an
`NWBrowser` for a typed code, whose results `NWConnection` resolves as it
connects, where Android resolves each service first; the device's Wi-Fi or
wired Ethernet IPv4 address from `NWPathMonitor`'s interface types and
`getifaddrs`, where Android asks `ConnectivityManager`; and, on iPhone and
iPad, `AVCaptureMetadataOutput`'s QR code reader, where Android decodes CameraX
frames with ZXing. iOS has no local network permission to ask for before
using the network, as Android 17 does: its prompt appears on first use, from
the `NSLocalNetworkUsageDescription` and `NSBonjourServices` in the app's
Info.plist. While the prompt is up, and after a refusal, the listener or
browser waits with `kDNSServiceErr_PolicyDenied` and a connection with a path
unsatisfied for `localNetworkDenied`; Android asks first instead. The Apple
apps wait through that, showing the ordinary Waiting for a route… or
Sending…, and tell a refusal from the prompt by the app's activity: the
prompt makes the app inactive, so a wait that does not within 2 seconds, or
is still there 1 second after the app is active again, was refused, and only
then is the local network line shown. The discovery window and a
connection's step do not run while it waits. tvOS has no local network
privacy, so Apple TV never waits. The camera is asked for with
`AVCaptureDevice.requestAccess` when Scan QR code is chosen, as Android asks
for `CAMERA` then. Apple TV has no camera, so it has no Scan QR code, and no
file picker, so Send takes pasted text or a saved route (UX-053). Each panel
is a page of the system's navigation after Routes, as the import preview is.
The screens and their wording are the common flow.

The iPhone and iPad Share extension is Android's `AbemaShareActivity` and the
Manage streams it hands the item to, in one process of its own
([#1841](https://github.com/altendky/tachiai/issues/1841), UX-046). It starts
its own routes and ABEMA pages, reads the saved ABEMA account for My List and
History without renewing it, and writes only the chosen provider's streams
and the provider-data store.
Its failures are not written to the app's failure journal. Its ABEMA public
code and translation models, when provider text is on, are kept in the
extension's own caches and Application Support, apart from the app's. The app
reads the streams again when it comes to the front, as it does after any
return.

One process owns an instance's Twitch account there, so its checks, Connect and
Forget take turns in memory, where Android also locks a file against its other
processes. As on Android, a Forget's cleared record keeps its token until it is
revoked, and Cancel or leaving the app stops a check's request unless it has
begun a refresh. Callers who ask for the same account together make their checks
one after another here and share one check on Android; cancelling one never
fails another's. On both, a sign-in whose polls cannot reach Twitch goes on
polling at Twitch's interval for up to 30 seconds, but not past its code's
expiry (`TwitchSignInEvent::PollUnreached`).

Deleting a Twitch provider there also asks Twitch to revoke its token, as Forget
does, where Android only clears the saved account.

ABEMA's sign-in page there ([#1777](https://github.com/altendky/tachiai/issues/1777))
is a `WKWebView`, which cannot read request headers as Android's approval
browser does. On iOS 18.4 and later an app-owned WebExtension with no content
script observes only ABEMA's email request and sends its URL, method and
`Authorization` values to the app
([boundary](security-and-privacy.md#abema-sign-in-on-iphone-and-ipad--2026-12-16)).
The extension does not see the request's `Origin`, so where Android requires
none or ABEMA's account page (`abema_email_request_origins_allowed`), the
iPhone requires that the page showing is ABEMA's account page
(`abema_approval_trusted_email_page`), which Android also requires. The page's
loads are limited by a content rule list from the core's filters
(`abema_approval_resource_filters`), coarser than Android's per-request check
because it cannot see the method; the navigation delegate applies the core's
request rule to pages and frames. The region resources load in the page over
the route, where Android's browser fetches them itself, so the iPhone has no
"rejected this route's region" line. The instance's login is kept in its own
`WKWebsiteDataStore(forIdentifier:)`, as in Android's per-instance profile.
When the app returns from another app, the sign-in page's route is started
again and the page takes its new proxies, since the app closes route engines
iOS may have suspended. As on desktop, a closing page's grant is verified at
once.

On iPad, WebKit asks for desktop sites by default, with a Mac's user agent,
and ABEMA then serves its desktop site: on 2026-12-22, `https://abema.tv/account`
answered that user agent with its `app` script chunks, and Android WebView's
phone and tablet user agents, the iPhone's and the iPad's mobile one with its
`app-mobile` chunks. So the sign-in page, its renewals and the app's and the
Share extension's out-of-sight ABEMA pages ask for mobile content
(`WKWebpagePreferences.preferredContentMode = .mobile`), on iPhone too, where
it changes nothing
([#1956](https://github.com/altendky/tachiai/issues/1956)). The user agent is
WebKit's own iPad one; Android's ABEMA sign-in and page browsers also keep
their WebView's default.

A saved ABEMA account is renewed there as on Android
([#1777](https://github.com/altendky/tachiai/issues/1777)), by desktop's port
(`abema-account.ts`) of Android's timer, job, readiness and renewal
operation, with the shared core's rules. A renewal opens ABEMA's account page
out of sight with the sign-in page's browser, the instance's own website data,
its route, rules and extension; ABEMA's remembered login makes its email
request there, and its grant must decode, name the saved account, which the
profile and email checks confirm over the route, and expire later before it
replaces the saved grant (`abema_renewal_candidate_verdict`); a grant, Forget
or sign-in that changed first keeps it from being saved. Nothing is entered on
the page. As on desktop, the website data is per instance, so one renewal runs
per instance, an open sign-in page holds it, and the ledger's plan is kept in
an encrypted record (`model-abema-renewal-jobs`, the core's document). iOS
gives an app no closed-app execution like Android's job, so the timer and the
job run only while the app is open; a renewal in flight ends when the app
leaves the screen, and a plan that came due meanwhile runs when it returns. So
an account that expired while the app was closed shows the renewing line
before playback more often than on Android ([UX-040](ux-variations.md)).
Before the viewer opens, each ABEMA instance whose startup kept a route waits
for its readiness as Android's picker does, showing the renewing message while
a renewal runs, and the core's readiness message if one fails. The account
section renews an expired grant before its first check, as on Android. A
feed keeps playing after a renewal saved the same account's successor, as
Android's leases follow it. The extension needs iOS 18.4, so earlier systems
do not renew.

A saved ABEMA account plays there as on Android
([#1777](https://github.com/altendky/tachiai/issues/1777)). Before playback the
viewer reads its profile and then its email registration on each route it
tries (`abema_viewer_startup_start`, `abema_viewer_checks`), and holds the
route without a read for a guest or an expired account. Each episode or live
channel feed validates the account again (`abema_playback_account_start`),
then gives it, with the bearer's device (`abema_bearer_device_id`), to its
page through the page script's deferred account, as Android's feeds do. A
failed account fails the feed (`abema_account_feed_failure`) and never plays
as a guest. While a feed plays, each authorization re-check reads the saved
account again, and Forget, another sign-in or its expiry stops the feed with
the account message (`abema_admission_feed_failure` for a held account).
Behind the scenes, one process owns the account, so a viewer's feeds of the
same account share one validation in memory, where Android's service shares
it across processes. The startup's account reads carry no transport evidence,
so a route that cannot reach ABEMA is rejected as a temporary failure.

A broadcast slot plays with the account as on Android
([#1813](https://github.com/altendky/tachiai/issues/1813)). After the account
is validated, its profile is read once more on the instance's route before
the slot's readiness deadline, as Android's `AbemaBorrowedSlotProfile` reads
it, and the core reads its subscriptions (`abema_subscription_profile`) into
the slot's Premium and Chase receipts (`abema_slot_account_start`): a profile
that is refused, inconclusive or no longer the saved account's fails the feed
as not verified. The page is given the account with the slot's Premium and
Chase windows, the slot's read is given them (`abema_bootstrap_slot`), and its
source mode is selected and checked as Android's source binding does
(`abema_slot_authority_select`). Each authorization re-check then checks the
account, its Premium and its Chase in Android's order
(`abema_slot_authority_check`), and a catch-up ends with its Premium or Chase
(`abema_slot_available_until`). Like Android's picker, the app plays slots
continuously, so a slot on air plays its channel, and its Chase is never
selected. An airing slot's channel is read in ABEMA's modern channel context
with the account, as Android's page does: the page names ABEMA's division and
device type, and the core gives the modern channel list
(`abema_bootstrap_context_channels_url`). Behind the scenes, the iPhone decides
that context before the page opens, from whether the instance's saved account
would be validated (`abema_playback_account_start`), so the page's policy
allows the modern channel list and the device type request and has no guest;
Android decides it once the account step has given the account. If Forget
removes the saved account before it is validated, the slot is prepared again
in a guest's page, so it plays as a guest's, as on Android.

The ABEMA provider page's **My List** and **History** in Find streams there
([#1838](https://github.com/altendky/tachiai/issues/1838)) are the saved
account's, as Android's read-only collection adapter gives them
(`AbemaCollectionAccountBinding`, `AbemaAccountCollectionsCatalog`), with the
shared core's rules for their access, requests, pages and failures
(`abema_catalog_access`, `abema_collection_first_page_access`,
`abema_collection_plan`). Behind the scenes, the page's lists validate the
saved account once for both with a feed's validation (`AbemaAccountAccess`:
the profile, the email registration and the bearer's device), where Android's
shared account owner reads the profile and email registration. An expired
saved grant waits for the renewal's readiness (`AbemaRenewals`) up to the
renewal's own time limit, where Android's wait ends shortly before its
validation deadline. Each list's first page is read with the grant over the
instance's route (the account-collection route purpose, as Android's
`OwnedAbemaMyListTransport`), kept in memory for the first browse, and its
continuation kept with the page's other continuations. Leaving the page does
not stop a list's first read already sent; its answer is not shown. Only a
Debug build logs each list request's step and HTTP status.

Its routes ([#1640](https://github.com/altendky/tachiai/issues/1640)) run in the
same Go route bridge as Android's, linked into the app. It runs WireGuard,
SOCKS5 and HTTP CONNECT; OpenVPN and OpenConnect need native libraries that are
not built for iOS, so the model refuses their files, and the page says that the
kind is not supported on the device yet ([UX-036](ux-variations.md)). One process
owns the engines, where Android's playback process leases them from the main one. `route_engine_lease` decides when an engine is
shared, and one nobody uses is closed after `route_engine_timings`' wait. A file
opened or shared in another app is read in place; when that app can only hand
over a copy, the copy is deleted once its import ends, or else when Routes opens
or at the next launch, where Android reads a content URI and has no copy. An
import's preview is one more page of the system's navigation, so its Back and
edge swipe discard it and stay on Routes, as Android's system Back does.

The Apple TV app links the same Go route bridge
([#2039](https://github.com/altendky/tachiai/issues/2039)), in the same
`Routebridge.xcframework`, and TachiaiHost's route tests run it on the Apple TV
Simulator. Only its packaging differs. Stock gomobile has no tvOS targets
([golang/go#63190](https://github.com/golang/go/issues/63190)), so its slices
are bound with [SagerNet's gomobile fork](https://github.com/sagernet/gomobile)
(v0.1.13, commit `9f03b8f25789099c5c8abef4a02085da783ba923`), which adds the
`tvos` and `tvossimulator` targets to `gomobile bind`. The fork is pinned with
its checksums in its own module, `apps/apple/routebridge-tvos`, which keeps it
out of the bridge's `go.mod`; the iPhone and iPad slices stay on stock
gomobile. That module requires the bridge, and its dependencies, wireguard-go
and gVisor included, resolve to the versions the bridge's `go.mod` pins. The
Go runtime is the same toolchain, built with `GOOS=ios` against the Apple TV
SDK, and the generated Objective-C interface is the same; the generated Go
imports the fork's `bind/seq` instead of `golang.org/x/mobile`'s. The user
approved the fork, for the Apple TV slices only, on 2026-12-28
([#1979](https://github.com/altendky/tachiai/issues/1979)). This records the
build, not a TV UX.

The Apple TV Routes page is the iPhone's `RoutesPage` with tvOS's gates
([#2039](https://github.com/altendky/tachiai/issues/2039), UX-053). Its words
are the core's for `RouteTextPlatform::AppleTv`, which the app sets on tvOS
where the iPhone app sets `Iphone` or `Ipad`. The core's `route_setup_offered`
leaves out Set up Proton and Set up Windscribe there, and
`route_import_platform_help_text` adds their steps to the page's help. The page
and its preview use `headedPage` and `TelevisionHeading` (UX-054), whose ⓘ the
page focuses when it appears, since tvOS shows no Back for the focus to start
on. Each of its rows is a `.focusSection()`, so the remote reaches a row from
above or below, as Android TV's `tvFocusGroup` searches the whole direction.
The page keeps the control that last had the focus and gives it back when the
preview closes, once tvOS has brought the page to the front, or when a change
that disabled the controls ends, or gives it to the ⓘ when that control has
gone, as Android's `focusRestorer` and the group's re-entry do. Previewing a
configuration hands the focus to Paste / enter manually, which opened the
entry. Delete route? is UIKit's alert with Cancel as its preferred action, as
Android TV's dialog focuses its first button; its host view is there only while
it is asked, and since tvOS gives the focus to the page's first control as it
goes, Cancel gives it back to Delete. The hidden entry field leaves a change
without a line break to tvOS's keyboard, which shows the text on a screen of
its own, and reads the result from `editingChanged`; a change with one goes
through the same stand-in for line breaks as on iPhone. In the Apple TV
Simulator a line break typed on the keyboard never reaches the field: tvOS's
keyboard has no Return, and the UI test's typed line breaks are dropped before
the field sees them, so a WireGuard file cannot be typed there. Whether an
iPhone's keyboard delivers a pasted file's line breaks is not known; the
Simulator has no such keyboard. The model accepts a WireGuard file that
arrives on one line ([#2054](https://github.com/altendky/tachiai/issues/2054)).

The Apple TV app compiles the iPhone app's screens for tvOS
([#2039](https://github.com/altendky/tachiai/issues/2039)), with the same
TachiaiHost models, records, routes and gateway, and ABEMA's pages in the
core's QuickJS page. It leaves out what needs WebKit, the file picker, the
pasteboard, sliders, drags, orientation and the viewer's status-bar window.
Its reorder handle's Move earlier and Move later are tvOS's menu, without the
drag, and the viewer's ⋯ More is SwiftUI's menu where the iPhone uses UIKit's
button, so the viewer learns from the focus while it is open (below). Its Info.plist allows HTTP
to the device itself, for the gateway, as the iPhone's does. These are the
first screens; their TV versions follow. Twitch's sign-in leaves out Open
Twitch activation by the core's `twitch_activation_offers_open`, as Android TV
does, and moves the remote's focus to Cancel once the code shows with
SwiftUI's `@FocusState`, where Android requests it with a `FocusRequester`.
Its actions are a `focusSection()`, so that Down from the heading's ⓘ reaches
them, where tvOS's focus engine would follow the column of ⓘ buttons past them.
The QR code is CoreImage's, where Android draws ZXing's, with the core's
quiet zone and error correction (`twitch_activation_qr`). On Apple TV it is as
large as half the screen's height (540 of 1080 points), for Twitch's sign-in
and ABEMA's alike: Android TV caps its 320 dp at half its screen's height
(`screenHeightDp`), and that half, 270 of a 1080p TV's 540 dp, is the smaller.
Apple TV's points are not Android's dp, so the half is taken from the screen's
bounds instead of a fixed size; iPhone and iPad keep 320 points.

The Apple TV streams screen follows Android TV's picker with SwiftUI's focus
system in place of Compose's focus requesters and `tvFocusGroup`. Focus starts
on Routes through `.defaultFocus`; Android's further choices, Providers and
then the first assignment, are not needed because the Apple apps always offer
Routes. The screen keeps the control that last had the focus and gives it back
when a page closes, where Android's `focusRestorer` does that; after the
viewer it starts on Routes again, as Android's new focus group does. tvOS
moves the focus only to controls in line with it, where Compose searches the
whole direction, so the heading row, the actions and each stream's and
episode's row, the recovery line and the Episodes page's heading, tabs and
button below the episodes are `.focusSection()`s: Up from the actions reaches
⋯ at the row's other end, and Down from Routes reaches the first stream. When
the control with the focus goes, `.defaultFocus` gives it to Routes, or to
Back on an Episodes page that just opened, or to the series' Episodes button
once the page closed. The Episodes
page takes the focus to Back when it opens,
gives it to the series' Episodes button when it closes, and moves it from the
button below the episodes to the last episode's A when that button goes, as
Android TV does. The remote's Menu reaches the screen through `onExitCommand`,
where Android has `BackHandler` and the Activity's Back callback: while Watch
still checks the connections the core's `viewer_back_action` asks "Stop
playback?", then Menu closes the Episodes page, and otherwise tvOS leaves the
app. On Apple TV "Playback recovery required" and "Stop playback?" are UIKit's
alert with its preferred action, so Ignore and Keep watching have the focus
first, as Android TV's dialogs give it to their first button; SwiftUI's alert
cannot choose that on tvOS, which has no keyboard shortcuts. The iPhone keeps
SwiftUI's alert.

The Apple TV Providers page, a provider's page with its Manage streams and
Find streams, and the open-source licence pages follow Android TV's with the
same focus system ([#2039](https://github.com/altendky/tachiai/issues/2039)).
Each section's heading row, each provider, route, configured stream and listed
stream row, Add route, the buttons below the providers, the search row, a
listing's heading, the page-end Retry and the notice bar are
`.focusSection()`s, so the remote reaches each of them from above or below
where Compose's `tvFocusGroup` searches the whole direction; the tab rows were
already. On tvOS a button's label keeps tvOS's own colours for its platter,
focused or not, in place of the app's text colours, which tvOS would otherwise
leave unreadable on a focused platter. Find streams' and the Episodes page's
tabs are plain buttons, their own text and underline, which tvOS lifts onto its
platter when focused, where Android draws its outline. A notice's text is one focusable view
whose Down and Up, through `onMoveCommand`, scroll the `UITextView` by 80% of
its height, as Android's `onPreviewKeyEvent` does; it has the focus when the
page opens because it is the page's only focusable view, where Android asks
for it. Focused, it draws Android's outline itself, under tvOS's highlight
hover effect, which alone barely shows on so large a view. These pages hide
tvOS's navigation bar, which would stay over the scrolling content, and draw
their heading, the title and its ⓘ or Edit provider name, as the content's
first row, which scrolls away with it as Android's header item does; a
notice's heading stays above its text, which scrolls on its own. The heading's
ⓘ or Edit provider name has the focus when the page opens, through
`defaultFocus`, where Android TV's focus starts on its Back; Edit provider
name, which comes once the saved name is read, takes it then, once. As on Android TV, a disabled control cannot take the focus, and Back
from a page gives the focus back to what opened it, here by tvOS's navigation
stack where Android keeps the Providers screen's composition.

The Apple TV viewer takes the remote as Android TV's `NativePairViewer` does
([#2039](https://github.com/altendky/tachiai/issues/2039)), with the core's
rules: the controls are the core's with `television` set, which leaves out the
layout item; keys while the controls are hidden are `viewer_hidden_key`'s;
Menu unwinds the viewer by `viewer_back_step` and then asks "Stop playback?"
by `viewer_back_action`; and the scrub bar's steps are `viewer_scrub_next`'s.
Only the mechanisms differ. Android's viewer sees every key in
`dispatchKeyEvent`; tvOS gives SwiftUI no press's start or end, so a gesture
recognizer on the window, which never recognizes and so takes nothing from the
views, tells the viewer when an arrow or Select is pressed and released. While
the controls are hidden, the focus is on the video, a button that draws nothing
and is the only thing that can take it, where Android's viewer view takes it;
its Select reveals the controls, and the arrows are the recognizer's. Hidden
controls are disabled, so nothing in them takes the focus. The focus and its
memory are SwiftUI's `@FocusState`, set when the controls show, where Android
requests it on a view: Play/Pause for Select, otherwise the control that had
it last, never Stop, and while Play/Pause is disabled the first transport
control, then the top bar's. tvOS has no slider, so the scrub bar is a button
that draws its own track and thumb; Left and Right on it step at once, and
again while held after 500 ms and then every 50 ms, Android's key repeat,
which tvOS does not send; Select commits through the button's action. A
focused control keeps the controls shown through the core's `focusHeld`, as
Android's focus inside its overlay does. The Siri Remote's Play/Pause reaches
the viewer through `onPlayPauseCommand`, where Android TV's foreground media
session gets the remote's media keys; other remotes' Fast-forward and Rewind
keys arrive as the remote commands the viewer takes (#2043, above), and only a
Play/Pause press no view takes would be sent as one, so a press acts once. "Stop playback?" is the same UIKit alert as the
streams screen's, with Keep watching focused first, and closing it leaves
hidden controls hidden, as Android TV's dialog does; the iPhone's shows them
again. Android TV's remote has no touch surface; the Siri Remote's swipes
act as its arrows, one swipe as one press. While the controls are shown,
tvOS's focus engine moves the focus on a swipe as on an arrow; where it moves
nothing, which is every swipe while the controls are hidden and Left and Right
on the scrub bar, swipe recognizers on the window, enabled only then and
taking no touches from the views, pass each swipe on as a press and release
of its arrow. The viewer's controls lift and turn white when focused, tvOS's
focus (UX-030), where Android TV outlines them. The viewer fills the screen,
ignoring tvOS's safe area, as Android TV's fills its screen, and the core lays
out the feeds on the whole screen; the bars' scrims reach the edges while their
controls, an open panel, the scrub preview and a feed's message keep within
the safe area, 80 points from the sides and 60 from the top and bottom, which
the bars add to their padding. Apple TV's 1920 points across are
Android TV's pixels at 1080p, where a dp is 2 pixels, so the viewer passes
the core a density of 2, and its transport row and scrub preview take Android
TV's share of the screen; iPhone and iPad keep 1.

The Apple TV viewer's panels follow Android TV's `togglePanel`, `panelFocus`
and `pendingFocus` with SwiftUI's `@FocusState`. A panel's focus starts on its
Back, or on its control that had the focus last, and returns to Audio, Timing
or ⋯ More that opened it; Android requests the focus on its views. Each of
the panel's rows is a `.focusSection()`, so that Down from Back reaches the
volume, which is not in line with it, as Android's focus search does. tvOS
has no seek bar, so the volume and the balance are buttons that draw the scrub
bar's track; Left and Right step them by 5 (`ViewerModel.stepMix`), Android's
`AbsSeekBar` key increment for its 100, and again while held after 500 ms and
then every 50 ms, as the scrub bar's do. Where Android's seek bar keeps the
focus by consuming the key until it cannot step, the balance's nudges are
disabled, drawn as enabled, while the balance has the focus and can still step
toward them, as is a feed's recovery button, such as Play again, beside the
panel while the volume or the balance can still step left, so that tvOS's
focus engine does not move to them; held past the
end, the focus moves to the nudge, as Android's next key repeat moves it.
The balance is likewise disabled, drawn as enabled, while a feed's Mute has the
focus, so that Up reaches that side's nudge, where Android's focus search
takes the candidate whose centre is nearest and tvOS's would take the balance.
Select held on a nudge repeats after the core's `nudgeHoldMs`, every
`nudgeRepeatMs`, through the window's press recognizer, where Android uses
its long click; the release then presses nothing. A control that is disabled
while it has the focus, which tvOS's focus engine then moves, waits for it as
Android's `pendingFocus` does: the viewer gives it the focus back whenever it
is enabled again, until an arrow or a swipe moves the focus or Select presses
it, and holds the controls meanwhile. While it waits, the window's press
recognizer recognizes Select, which cancels the press for the focused view,
where Android's `dispatchKeyEvent` consumes the key. SwiftUI's menu does not
say when it is open, so the viewer counts ⋯ More's menu or Quality's choices as
open while the focus has left the viewer from them, which holds the controls,
and closed once a control of the viewer has it again, which shows them for
their full time, as Android's popup menu's dismissal does. ⋯ More's Floating
feed position and Floating feed size are SwiftUI submenus, where Android TV
has `PopupMenu` submenus, with the core's words; their corners and sizes are
`ViewerModel`'s. An open menu keeps the items it opened with until it closes,
as Android's popup menu, built as it opens, does: `ViewerModel` holds them,
since SwiftUI's menu, rebuilt while open, closes its open submenu (#2068).
A side panel keeps within tvOS's safe area, 80 points from
the screen's right edge, where Android TV's reaches it, and the viewer passes
the core a panel that much wider, so that the video it reserves space from and
the floating feed keep clear of it. The Status panel's text, which has no
control, scrolls as Android TV's `ScrollView.arrowScroll` does, by half of
what shows (`getMaxScrollAmount`) to its end, where tvOS's focus engine only
scrolls to what can take the focus: the panel has an unseen place for each
press (`ViewerModel.arrowScrollStops`), where Android's focus moves to the
scroll view itself, and the viewer moves the text so that the place with the
focus is in the middle of what shows, since SwiftUI's scroll view did not
scroll to them. The top bar is disabled, drawn as enabled, while one has the
focus, so that Up goes back through them, and from the first the window's
press recognizer gives Back the focus, which tvOS's focus engine does not
reach once it has moved out of sight with the text.

A provider's requests there use the route its instance names. `RouteClaim`
checks it with the core's route binding before and after each request. `ViewerRoutes` runs the
core's route engine from Watch until playback ends, where Android's startup
scopes and playback run are separate owners. Each feed starts the route for
itself, and the feeds share its engine. An attempt asks Twitch to validate the
saved account and changes nothing there, as Android's read-only attempt does. A
feed's requests go through the app's gateway, so a feed is moved by closing
its gateway and route and opening it again. The app starts new
engines whenever it returns to the foreground, because iOS may have closed their
sockets while it was away. As on Android,
a feed moves to the provider's next route once its automatic attempts on the
first are used up and its requests' evidence says that the route was
unavailable. `URLSession` does not say what a route's proxy answered, so a
connection lost while waiting for that counts as the route being unavailable
(`url_session_connect_status`). After Stop,
`PlaybackRecovery` waits for the routes of the viewer's feeds and raises
Android's recovery when their end is not confirmed. The core's cleanup limit
counts only time in which the app runs: iOS suspends it when the user leaves.
The dialog's Restart ends the process with `exit(0)`
([UX-037](ux-variations.md)), where Android starts itself again. Before that a
token refresh that has begun ends, because one that is cut off costs its
account, and the choices, the replays' positions and the journals are written.
Routes get one second to close.
A provider's page tries the routes in order and
keeps the one its account uses, as on Android. Once Twitch has validated the
account there, the page does not check it a second time, as Android does. When
none works, Retry in its lists tries them again, as on Android
([#1709](https://github.com/altendky/tachiai/issues/1709)). An
ABEMA page asks for the channels on each route, also as on Android, and the
answer is its first list.

Its lists of streams come from the same requests as Android's. Each request may
be repeated once after a service error, where Android repeats one for the whole
list. When Twitch refuses the account's token within a list read in several
requests, only that request is repeated with the new token, where Android reads
the list again from its beginning.

It reads ABEMA's lists with Android's page script (`metadata-runtime.js`) and
the same public code, in the core's page without a browser (`ScriptPage`,
[#1980](https://github.com/altendky/tachiai/issues/1980)) for each read, where
Android has a WebView process for them. The page runs the scripts in QuickJS-ng
on a thread of its own, with the browser objects they use (fetch, URL,
TextEncoder, timers, Web Crypto's HMAC, a minimal `Intl` and a console that
keeps nothing) written in JavaScript in the core. It loads nothing itself: the
scripts are the app's and the pinned public code. Its fetch is the app's, which
makes each request only where the core's content security policy
(`abema_metadata_csp`) names the address in `connect-src`, as WebKit reads it,
and follows a redirect only where the request allows one and the policy names
its address. The page names itself with a user agent of WebKit's form. All of a
read's requests take its provider's route (`abema_metadata_route_purpose`): the
app's session for the page has the route as its only way out, where Android
sets the proxy of the process. A debug build launched with
`TACHIAI_ABEMA_PAGES=web` reads them in a `WKWebView` instead, to compare the
two.

It plays a feed with AVPlayer, where Android uses Media3. The core reads
AVPlayer's clocks and errors (`av_player_sample`, `av_player_failure`).

AVPlayer makes its requests itself and gives the app no say in them, where
Media3 asks Android's own data source. So a Twitch feed goes through a
server inside the app, `LiveGateway`, on the loopback interface
([#1630](https://github.com/altendky/tachiai/issues/1630)). It makes each
request with Android's admission, limits, refused redirects, retries and
failures, lists the rewind buffer's history before the provider's playlist, and
keeps its segments in memory (`live_gateway_*`, `LiveCacheIndex`). AVPlayer
needs three things Media3 does not:

- A segment keeps its name when another quality's recording stands in for it,
  since AVPlayer refuses a playlist in which a sequence number's address
  changes.
- The target duration is the longest listed segment's, 2 s instead of Twitch's
  6 s, since AVPlayer stays three target durations behind the newest footage.
  On an iPhone it then played about 7 s behind live, where Android aims at 6 s.
- While recorded footage is played and for at most a minute after, the quality
  is limited to what the gateway's own transfers of the last 30 s carry
  (`live_gateway_peak_bit_rate`), since AVPlayer takes reads from memory for
  the network's speed. Media3 leaves them out of its measurement. Without enough
  recent transfers the last known speed stands in, until enough is measured
  anew or the player is back near live.
  Transfers still under way count once they have run 2 s, so a slow
  connection is limited before its first segment finishes
  ([#1649](https://github.com/altendky/tachiai/issues/1649)).
- When AVPlayer gives up on a provider that doesn't answer, it leaves the
  gateway's request before the gateway's own 15 s limit, so the gateway counts
  no failure. If a provider request still waiting, or left within the last
  10 s, had waited 5 s or more without any answer, the feed's failure names the
  provider's missing answer, as Android's player does
  (`live_gateway_silent_failure`, #1649). A later answer to the same kind of
  request clears what was left.

An ABEMA episode is prepared with Android's page script
(`native-bootstrap.js`), in the core's page without a browser as for the lists
([#1646](https://github.com/altendky/tachiai/issues/1646),
[#1980](https://github.com/altendky/tachiai/issues/1980)). That script signs
its guest in by itself, so the core admits that request
(`abema_bootstrap_request_allowed`) before the app starts the script; Android
starts it with the page and checks the request when the page sends it. AVPlayer plays no
DASH, so the app names the replay streams it plays when it starts the script
(`abema_replay_delivery_argument`): HLS with an ordinary key. Android leaves
that out and plays DASH with Clear Key. ABEMA's own code chooses among those,
and any other choice ends the preparation. The page never asks for a license:
AVPlayer asks for the key the playlist names, through the gateway, which
admits every address of an episode on its playlist's own host, and a key also
on ABEMA's license server (`abema_hls_request_verdict`).

A live channel is prepared with the same page script's channel steps, as
Android's do: ABEMA's selector is asked for DASH, and ABEMA's own helper
answers the standard Clear Key request with `ct=channel`
([#1733](https://github.com/altendky/tachiai/issues/1733)). AVPlayer plays
neither DASH nor Clear Key, so where Android's Media3 plays the manifest and
decrypts with the licence itself, the iPhone keeps the key in memory and its
gateway serves the stream as HLS: the core plans each manifest refresh
(`dash_hls_plan`) and writes the playlists (`dash_hls_multivariant`,
`dash_hls_media_playlist`), and the gateway decrypts each segment in memory
(`cenc_media_segment_decrypt`) before AVPlayer reads it
([security](security-and-privacy.md#abema-live-channels-on-iphone--2026-12-15)).
The gateway plans first the manifest that the preparation read, so ABEMA is
asked for it once, as Android's player asks; the preparation's own requests
and then the gateway's share their connections until the feed's route is
closed, as Android's route session keeps one connection pool, so the gateway's
first requests reuse the connection that read the manifest
([#1749](https://github.com/altendky/tachiai/issues/1749)).
Sound representations of one language are bitrate tiers there: only the
highest is offered, so the player shows no language choice between them,
where Media3 adapts among them. A refresh that keeps the key IDs plays on and
one that names another ends the feed, by Android's rule
(`abema_manifest_transition`), which also admits a clear period after the
protected start. Where Media3 plays each period in turn, the gateway's
playlists are fixed when the channel starts and go on through the periods
([#1743](https://github.com/altendky/tachiai/issues/1743)): each with the
period's nearest representation, after an HLS discontinuity and the period's
initialization, and a clear period's segments pass as they are. Each variant
declares twice the highest bandwidth it was served from as its `BANDWIDTH`,
its own as `AVERAGE-BANDWIDTH` (which names its quality, as before) and no
frame rate, since AVPlayer drops a variant whose segments exceed its
`BANDWIDTH` and a later period may differ (`dash_hls_variant_bandwidths`).
AVPlayer may still stop asking for media and wait without failing; where
Media3 fails, the gateway ends a live channel whose player waits and has asked
for nothing for three target durations while newer segments were listed, as
`LivePositionFailed`, which a live feed retries (`live_gateway_stalled`). A
live channel has the same rewind buffer as Twitch
([#1745](https://github.com/altendky/tachiai/issues/1745)): the plan declares
each window's segments and initializations to `LiveCacheIndex`, which records
them as for Android, and what left ABEMA's manifest stays listed while the
buffer holds it, with its numbers, discontinuities and initializations, ad
periods ABEMA dropped among them. Where Android's manifest keeps each
representation's own entries, a quality the buffer did not record lists the
recorded quality's segments, after that quality's initialization and without
a discontinuity, as Twitch's lists another quality's under its own names.
Segments are kept as ABEMA sent them and decrypted as AVPlayer asks for them.
The 6:00 building delay ([above](#android-phone-and-tv)) is not established
for it, as for Twitch.

A broadcast slot is prepared with the same page script's slot steps, as
Android's are ([#1747](https://github.com/altendky/tachiai/issues/1747)):
ABEMA's region page and its CDN check, then the slot, which the core reads for
a guest or, as above, for the account (`abema_bootstrap_slot`). A slot that has not begun is refused with its start, and one
on air plays its live channel, as above. A finished slot's
catch-up is chosen by ABEMA's selector (`abema_bootstrap_slot_source`) and its
key comes from ABEMA's helper with `ct=slot`, and the gateway serves it as for
a channel. Its manifest is expected to be a whole presentation (`static`),
which Media3 plays as a replay of known length: the core plans it once,
counting a template without a timeline by its duration, and writes a playlist
of the whole broadcast with `EXT-X-PLAYLIST-TYPE:VOD` and `EXT-X-ENDLIST`,
without dates. The gateway reads it once and keeps no rewind buffer for it;
AVPlayer seeks across it, and the feed's position and length come from
AVPlayer's clocks (`av_player_sample`). A catch-up that is still a live
manifest plays as live. Its seek previews are the slot's timeline pictures,
as Android's.

It keeps Android's three [journals](failure-diagnostics.md) with the core's
records, text and limits, in app-private storage that is not backed up, and
shows them nowhere, as Android does
([#1695](https://github.com/altendky/tachiai/issues/1695)). Less goes into them:

- The failure journal has the viewer's entries (a failed feed, the request or
  preparation behind it, an end of a player or route that is not confirmed, and
  a quality default that could not be saved) and those of Twitch accounts,
  lists, saved streams and providers, and routes that do not start
  ([#1699](https://github.com/altendky/tachiai/issues/1699)), with the core's
  categories. Ends of pages, lists and accounts are not in it, and no entry
  names places in the code, which an iOS error does not carry.
- A list that ABEMA's page refused a guest has an entry with the category of how
  its last request ended (`failure_journal_abema_metadata_category`). Android
  writes such a result only to its log. Both log it with the request's name and
  its HTTP status (`GUEST_SEARCH_HTTP_403`), and an episode's preparation with
  its phase and HTTP status.
- A failed connection has the core's transport category (`TRANSPORT_DNS`) also
  when the player made the request, where Android has the media one. Only the
  request that ended the feed is named, not one that a retry made good.
- A player's record has no suppression reason, error code or frame counts,
  since AVFoundation has no counterpart to Media3's.

Twitch also offers sound alone as a quality. Media3 never plays it beside
qualities with video, and AVPlayer might on a slow connection, so the gateway
leaves it out.

AVPlayer takes limits on the quality but no exact choice. So the gateway
gives it the chosen quality under every variant's address, and AVPlayer opens
the gateway's address again at the same footage, since it reads a replay's
playlist only once and keeps what it has loaded. Media3 1.11.1 also drops what
it has loaded when the choice changes, and loads again from the playing position
(`HlsSampleStreamWrapper.selectTracks`). The feed's session, route and rewind
buffer stay. How long the picture stands still on a phone has not been
compared.

The buffer of one feed is Android's 256 MB, or a quarter of the memory iOS
still grants the app if that is less. When iOS warns of low memory, the oldest
half goes and the limit halves, both to no less than 32 MiB; the limit doubles
again with every 5 minutes without another warning.

The gateway writes each playlist anew for AVPlayer, with the tags and attributes
the core knows and with its own addresses only (`hls_replace_references`).
Comments, unknown tags and date ranges are left out. An advertisement in the
stream is among its segments and plays as delivered. A Twitch playlist that asks
for a key ends the feed, and so does any that uses byte ranges, variables or
partial segments. Separate sound or subtitles are one more playlist of the
gateway, without rewind history. Beside separate sound or another picture, the
variants have none either, since the sound would not reach as far back.

An advertisement that the player would have to load itself (an interstitial:
`#EXT-X-DATERANGE` with `X-ASSET-URI`, `X-ASSET-LIST` or Apple's interstitial
or preload class) is not shown, and the stream plays on, as on Android. The
reason differs: Media3 only loads one through its
`HlsInterstitialsAdsLoader`, which the app does not use, while AVPlayer would
load it by itself, so the gateway leaves the mark out (user decision,
2026-12-14, [#1722](https://github.com/altendky/tachiai/issues/1722)). No
stream with interstitials has been seen yet.

A Twitch replay goes through the gateway too, which keeps none of it
([#1623](https://github.com/altendky/tachiai/issues/1623)). As on Android, it
may be requested only from Twitch's media hosts and the storage directories its
own playlists named (`twitch_replay_places`,
[#1658](https://github.com/altendky/tachiai/issues/1658)). Twitch is reported
to have used byte ranges for recordings of about September 2020, which the
gateway would refuse and Media3 can read
([#1682](https://github.com/altendky/tachiai/issues/1682)).

Losing the device's audio is an audio session
interruption, where Android loses audio focus. AirPlay takes the whole screen,
not one feed. Headphones unplugged or a Bluetooth device gone is a route change
(`oldDeviceUnavailable`) on iPhone and the becoming-noisy broadcast on Android
([#1659](https://github.com/altendky/tachiai/issues/1659)); both pause the pair
as the core's `audio_output_action` says. AVPlayer may pause its own feed first;
Media3's own handling stays off.

Both feeds of a pair load what they start with and then start at one time on the
device's clock (`JointStart`,
[#1637](https://github.com/altendky/tachiai/issues/1637)), 50 ms after the last
one has loaded. If one is not ready within the core's `joint_start_ms`, a second,
each starts by itself, as Android's two players always do.

A failed feed is retried and an offline channel is checked by the same core
rules ([#1651](https://github.com/altendky/tachiai/issues/1651)). What failed
comes from the gateway's and Twitch's requests: the code of `URLSession`'s error
(`url_error_kind`), where Android names exception classes, and how far the
request got from its metrics (`url_session_call_phase`). iOS tells a device
without a connection apart from a host that is not found; both count as the
latter, as on Android. AVPlayer counts no drawn frames, so a minute of good
playback, which makes every attempt available again, is judged by the feed's
clock alone.

Library choices, feasibility gaps and proposed adapters remain in the
[platform research](platforms.md) until implemented. Do not turn research
assumptions into implemented behavior or approved UX exceptions.

### Browser diagnostic infrastructure

The [web harness and controlled pair](web-client.md) are implemented diagnostic
infrastructure, rather than a complete web product. Each browser feed owns an
HTML video element and Shaka instance; Android owns a Media3 player. Browser
timing calls the generated Rust/Wasm facade, while Android uses the generated
native bindings. Both retain the same Rust seek rules, with media observation,
dispatch and settlement owned by their platform hosts.

These are factual playback mechanisms. Controlled-media tests establish neither
provider playback nor equivalent product coverage. The separate Twitch diagnostic
and ABEMA preparation/manifest experiments remain bounded investigations; their
account, route, DRM and lifecycle findings do not approve a web UX exception.

The separate Twitch browser diagnostic retains the native comparison's selected
OAuth client and empty GraphQL client header, while explicitly declaring the
verified `mediaplayer` backend and validating structured live source permission
before owned media creation. Native's legacy signature/value comparison is not
treated as that browser permission guard. Replay retains its existing field
selection. This is a bounded diagnostic contract difference with closed output,
not provider playback acceptance or a product UX change. See the
[source contract and limits](web-twitch-proof.md#verified-browser-backend-and-live-permission).
The separate [two-player diagnostic](web-twitch-proof.md#two-player-diagnostic)
shares one temporary account authorization across two fresh serialized source
preparations and independently owned Shaka/video sessions. Its realm-wide
transport binds each exact request object to one feed before asynchronous
dispatch, rather than replacing one global handler per player. Common gain and
geometry functions are reused; fixture seek/quality permissions are not inherited.
This is diagnostic wiring, not a complete connected-account viewer or UX exception.
Its independent A/B selections now pin either existing live or replay case before
authorization. Only a replay-owned request can admit the already known exact
replay CDN, enforced by the source guard, request filter and routed transport.
The page CSP names that one host without granting a live partner access. Owned
dual-decoder tests cover all four assignments; actual replay remains unverified.
Its optional browser-failure diagnostic also uses bounded ephemeral CDP network
IDs to correlate one observed numeric HTTP status with its first failed browser
network operation. Duplicate/ambiguous IDs or overflow suppress the status; IDs
are cleared on freeze and never output. This remains explicitly unattributed to
the selected source/manifest, does not change Fetch/security policy and adds no
product UX behavior.

The Twitch diagnostic can also pin an explicit unversioned live-manifest
comparison before authorization; its default remains the native comparison's v2
path. The alternative is limited to the one named live diagnostic case, changes
only that path and retains source/account binding, request/security policy and
cleanup. This is an explicit counterfactual with closed endpoint labels, not a
product endpoint selection, fallback or UX exception. Its
[scope and evidence](web-twitch-proof.md#explicit-unversioned-live-comparison)
remain separate from provider playback acceptance.

An explicitly selected Twitch native HTML diagnostic uses an owned browser
video element instead of Shaka/MSE. Its separate page pins the existing single
live case and either the default v2 or explicit unversioned endpoint before
authorization, validates the same account/source/permission
contract and bounds native descendants with CSP. Normal native cookie/redirect
semantics differ from the default MSE Fetch omit/redirect-error boundary; no
per-request Fetch enforcement or manual track-control parity is claimed.
Native timeline classification remains unknown and provider seek unsupported.
This is a bounded experiment, not an extension/companion choice or product UX
exception. See its [scope and evidence](web-twitch-proof.md#explicit-native-html-video-diagnostic).

The separate [ABEMA decoder diagnostic](web-abema-playback.md) now implements a
bounded fresh GLOBAL metadata/bootstrap entry and an owned Shaka DASH transport
whose exact SDK references admit init/media bytes. Its page disables encrypted
media; Android's verified native initial licensing path is not ported. Controlled
fixture decoding verifies this mechanism locally. Validated inline direct UTC
timing is parsed without a timing request; a fresh anonymous News source decoded
for about five seconds with confirmed cleanup. Protected sources, Sumo/replay,
sustained operation and acoustic output remain unverified. This adds no product
controls or platform UX exception.

The [local ABEMA route diagnostic](web-abema-routing.md) reuses the existing Go
userspace WireGuard transport in a bounded host command. A private immutable
loopback proxy descriptor reaches the exact replay's backend workers and owned
browser MPD request. Proxy-only CDP authentication and unchanged request
continuation preserve the normal browser CORS/TLS checks; Python authenticates
only CONNECT and ignores environment bypass settings. This is development
infrastructure with no product Routes/account or UX change. Owned fixtures verify
the mechanism; one fresh routed replay metadata trial returned a browser-readable
MPD200 with independent route/attempt cleanup. Actual Japan egress, full route
coverage and protected playback remain unproved.

The separate one-initial-exchange EME diagnostic uses a fresh browser temporary
ClearKey session rather than Android FrameworkMediaDrm. Its explicit standard
common-PSSH request feeds the original CDM message to the exact bound license
URI; the unchanged provider response helper and dash ClearKey serializer return
opaque bytes directly to that same browser session. This is a bounded diagnostic
contract, not automatic provider-player parity or a native-normalizer port. It
adds no media player, product setting, stored account, renewal or UX variation.
One fresh routed Chrome trial accepted the unchanged helper/serializer output
in the same temporary browser session and confirmed its closure. This is initial
exchange acceptance, without segment decoding or protected-playback acceptance.

The Clear Key challenge rule is the shared core's `clear_key_request`, from
Android's `ClearKeyRequestProbe.kt`
([#1373](https://github.com/altendky/tachiai/issues/1373)). Android calls the
core; the provider frame, which cannot compile the core, applies a copy tested
against its vectors (`abema-clear-key.ts`) and still requires the temporary
session type, which Android's rule leaves optional. Android checks the
licence its page or isolate normalized against the core's
`reveal_clear_key_license` before its CDM reads it; the provider frame's CDM
owner normalizes the helper's answer with a copy of that rule tested against
its vectors, so only the standard licence reaches either CDM (user decision,
2026-12-09, recorded on
[#1373](https://github.com/altendky/tachiai/issues/1373)).

The distinct [protected replay decoder diagnostic](web-abema-routing.md#separate-protected-replay-decoder-diagnostic)
adds muted Shaka 5.3.3 MSE decoding to a new fresh CUSTOM/CSAI source and one
initial temporary browser exchange. Its public stream model receives audited
standard CENC identifiers before SDK filtering; exact initialization/media
references retain the existing request admission. Standard EME method ownership
tracks the actual session/update/closure independently of SDK destruction.
Owned encrypted fixtures verify bounded decoding and refusal/retirement paths;
one fresh routed Chrome 156 trial also decoded 36 protected replay frames at
854 × 480 with 5,739 ms advancement and confirmed native/session/route cleanup.
These establish no acoustic, entitlement, ad-equivalence or sustained acceptance.
The no-license decoder and earlier EME command retain their separate limits.
This adds no product controls or platform UX exception.

<https://github.com/altendky/tachiai/blob/7c10e906ede38a0bfa88cb97b0f895a8c0c38148/apps/web/src/player.ts>

<https://github.com/altendky/tachiai/blob/7c10e906ede38a0bfa88cb97b0f895a8c0c38148/apps/web/src/pair.ts>

### Controlled encrypted/clear browser pair

The separate [owned encrypted/clear pair](web-pair-fixture.md#owned-encrypted-dash-and-clear-hls)
reuses the common viewer through an injectable player-session interface. Its
encrypted DASH SDK/media/CDM owner stays in a same-origin child document; the
parent retains the iframe surface and copies bounded observations. Clear HLS
keeps the existing parent video owner. Android keeps native Media3/DRM ownership.
Both browser adapters share the Rust seek planner and browser seek-settlement
rules. Direct synchronous child Play preserves the user-action call; confirmed
CDM closure and MediaKeys detachment precede iframe removal. Uncertain cleanup
blocks replacement. This is owned-only diagnostic wiring, with no provider route,
account, ad or UX exception. The original bounded protected decoder is unchanged.

Separate [mixed transport fixtures](web-abema-routing.md#separate-mixed-browser-transport-fixtures)
implement destination-based browser proxy selection: ABEMA retains the existing
authenticated route while the pinned Twitch case explicitly bypasses it for
its existing HTTPS/443 catalogue. This has no direct fallback or host-route edit.
A single development-only CDP owner can combine exact proxy authentication with
the existing scoped Headerly media Origin/ACAO rewrite, without reading media
bodies or altering status, cookies or TLS. Owned Chrome fixtures verify these
mechanisms; no actual mixed provider session or shipping architecture is selected.
Android retains its native per-provider routing and is unaffected. These helpers
add no product controls or UX exception.

### Bounded common provider viewer

The [bounded common provider viewer](web-provider-pair.md) connects narrow
provider adapters to the same picker/controller/layout/history. ABEMA uses an
isolated browser realm and explicit temporary-CDM/MediaKeys cleanup; Twitch
owns a per-feed Shaka/video session beneath one temporary presentation account.
Android retains its native player/CDM and encrypted configured-source storage.
The diagnostic's separate IndexedDB defaults accept only known public case IDs
and numeric preferences. Provider timing and manual quality remain explicitly
unsupported; owned fixture permissions are not inherited. A fixed private host
action prepares fresh ABEMA packets only after Twitch activation, under original
source/presentation deadlines. This establishes implemented diagnostic wiring,
not combined provider acceptance, a complete web client or a UX exception.

### Controlled browser fixture formats

The provider-free browser fixture now reports bounded audio/video format
observations in its existing Playback status. Android uses Media3 input-format
callbacks; the browser adapter enables Shaka 5.3.2's quality observer and projects
`mediaqualitychanged` metadata associated with buffered content at its polled
playhead. The browser explicitly identifies this `last-sdk-buffered-playhead` basis,
keeps it separate from requested/selected tracks and omits unsupported or unknown
numeric properties. A stream's RFC 6381 codecs string names its codec, and
each number is kept within the limits, by the shared core's rules
(`quality_codec_of_codecs`, `quality_format_limits`,
[#1495](https://github.com/altendky/tachiai/issues/1495)); Android reads a
MIME type with the same limits (`quality_track_of_format`). `formats.ts`
serves the page and the ABEMA provider frame, which cannot compile the core,
so it keeps a copy tested against the core's vectors and limits. Neither the
event nor selected tracks establish decoder or acoustic output. This mechanism adds no Quality controls, saved preferences,
provider requests or approved UX exception. Its
[fixture scope and limits](web-pair-fixture.md#buffered-format-observations)
remain distinct from product/provider acceptance.

### Controlled browser quality preferences

The controlled pair now uses the common More → Quality labels, defaults and
override/save/reset behavior. Its browser policy delegates to Shaka's configured
ABR manager after SDK content/support filtering, retaining exact comparable audio
while video adapts. Android uses Media3 track-selection overrides and bandwidth
meters. The shared core resolves the request on both (#991): Android
passes the selected group's supported tracks within its track-selection
limits; the browser passes the SDK's tracks that fit its limits, marking those
outside its audio-first eligible variants as not selectable. Both distinguish numeric requests from observed formats; browser format
events retain the buffered-playhead qualification above.

Browser fixture defaults use a separate bounded/versioned IndexedDB record with
transactional per-kind writes and cross-tab/focus refresh. Android configured
streams use its encrypted configured-source store. The browser record accepts
only public fixture identity and numeric preferences; it stores no grants or
provider metadata and establishes no account-storage or hosting decision.
These mechanisms preserve the common scopes without adding a UX exception.

### Controlled browser Fit and control dock

The browser fixture follows the native Fit toggle, stage reservations,
floating avoidance and responsive panel formulas using CSS logical pixels
and measured DOM toolbar/content heights. Android uses its View measurement in
dp; the implemented Fit/reservation rules keep the same panel threshold,
minimum targets, capped scroll body and normalized floating position. As on
Android, only the floating feed drags, once a press moves past the slop on
either axis; a press on the main pane that moves still taps
([#1495](https://github.com/altendky/tachiai/issues/1495)). Each player
starts at the core's default mix for one feed (`viewer_mix_default`) until
the viewer applies its mix; the ABEMA provider frame, which cannot compile
the core, starts at a copy tested against it (`starting-volume.ts`). Since
[#656 step 1](prototype-ux.md#playback-overlay--656-step-1), only an open Timing
or Quality panel reserves space on both; basic controls and Audio/Status float
over the video. Both split the controls into a top bar and a bottom transport
around the panel and keep the floating feed below the top bar
([#972](https://github.com/altendky/tachiai/issues/972)). Android rotates the
phone for its layout choice; the browser has no orientation to set, so its ⋯
layout choice picks the landscape or portrait calculation for that Watch.
Each Watch opens in the landscape / PiP layout whatever the window's shape,
as Android's phone viewer does (user answer on 2026-12-03). The browser's
owned diagnostic header stays outside its measured usable viewer. This adds no
fullscreen/orientation-lock mechanism, provider behavior or platform-specific
UX exception.

### Single-feed viewer

With one selected feed ([#888](https://github.com/altendky/tachiai/issues/888)),
Android's viewer adds only the selected feed's view and removes the pair-only
controls from its layouts. The browser viewer keeps both slots' DOM panes and
controllers, hides the empty slot's pane, mute and quality fields and the
pair-only controls, never opens a player for that slot, and narrows its
toolbar grid to the five remaining buttons. Both give the selected feed the
whole stage and overall gain directly. This adds no UX exception.

### Viewer transport controller

Android's viewer and the web viewer both keep the core's
`ViewerTransportState` and ask `viewer_transport_next` what a skip, Live or
Start over press does while their own move settles. Each host reads its own
players for the inputs. On Android, “settling” is the pair's hold, or a moved
feed still buffering, within the settle limit. On the web it is the pair's
`skipping` observation. On Android, “busy” is the pair's playback hold without
a building delay. On the web it is a Timing or offset run, or the pair's move
hold, also without a building delay. Both pass a single live feed's side for Back to live when there is no
position row (#1299).

Both render the core's `viewer_controls` (#1304). Android passes its
`playbackBusy` as playback busy and its pair's hold as pair busy. The web
passes its Timing or offset run or move hold as both, and also counts a
quality save as pair busy, because its pair refuses a Timing step or Mark
during one; its steps then show dimmed and ignore presses. Both pass the side
a building delay holds. Its attached feeds are those
`viewer_transport_mode` counts.

Both ask the core's `viewer_transport_mode` which controller runs the
transport (UX-027). Android counts the members attached to its
`PrototypePlaybackController`, which a feed joins once prepared and leaves when
it fails. The web counts a feed whose player is ready and that has not failed
or begun waiting. Android sets the status a change of mode leaves as it attaches
or detaches a member. The web sets it when it observes the change, and treats
Play that it runs itself as a feed joins (that feed's own start, or a saved
offset's restore) as Android's `playReadyFeeds`.

### Command seeks under Shaka's gap jumper

A browser fires a seek's `seeking` event in a later task than the
`currentTime` change. Until Shaka sees that event, its gap jumper still holds
the previous seek's state. A segment append or its timer can then move a seek
into unbuffered media on to the next buffered range, which happens most often
when a queued skip runs right after Live's seek settles (#1251). The web's
`seekTo` (`player-commands.ts`), used by the owned-media, Twitch and ABEMA
protected players, listens for Shaka's `gapjumped` event while a command seek
is pending. It asks the core's `command_seek_step` whether to seek the same
target again. Android's Media3 lands a seek into unbuffered media where asked
and has no such step. Both end at the requested position, so the visible
result is the same.

ABEMA's provider frame cannot compile the core, so for an episode replay the
app plans the seek with the core (`plan_relative_seek`) and the frame
performs it (#1855). The frame's snapshots can trail its playhead by a few
hundred milliseconds, more than a Timing step, so the app first asks the
frame for its observation at that moment and plans on that. It sends the
target and the core's tolerance; the frame refuses one outside its
presentation and seeks with the core's `command_seek_step` written out as a
table (`commandSeekTable`), as its retry rule is. Android's Media3 player
plans and seeks in one place. The seek adds no license request: the replay's
one license exchange covers every key its manifest declares.

### Media kept behind the playhead

The web and desktop Twitch player and the ABEMA provider frame's player buffer
ahead by the core's `player_buffer_policy`, as Android's Media3 load control
does (#1497). Media already played is a separate setting. Media3's load
control keeps no back buffer of its own. Shaka keeps its default 30 s
(`bufferBehind`), so a seek back within that media plays it without fetching
it again. This changes no control or flow; the lead recorded it as a mechanism
on 2026-12-10.

### Feed failure reasons and waiting in the browser viewer

The browser viewer ([#971](https://github.com/altendky/tachiai/issues/971))
shows Android's feed failure reasons with their exact pane text and recovery
actions, and waits for live shows with Android's checks, timings and text
([#587](prototype-ux.md#waiting-for-live-shows--november-20-2026)). Since
[#991](https://github.com/altendky/tachiai/issues/991) these decisions come
from the [shared core](shared-rust-core.md#feed-failures), as on Android: the
failure latch (which observed cause a feed reports), recovery actions,
structured messages and the waiting state. The web keeps its English table and
local time formatting, checked against the core's text vectors. Each provider
adapter sets the reason on its closed failure classification; a failure
without one falls back to Android's reason for its step. The mechanisms
differ:

- A browser cannot tell a TLS failure from another failed request, so both
  are a network failure. Shaka's error codes are not Android's player codes:
  a Shaka error passes only a neutral category to the core (network errors as
  I/O categories, a live playhead behind the seek range as behind the live
  window, which offers Go live), the pane shows no player number, and a Shaka
  DRM error is the license failure. The core makes this mapping too
  (`shaka_player_failure`, #1372). Android's player number is Media3's own
  error code, kept only within Media3's 1000 to 9999 range
  (`TwitchNativeEventDispatcher`, #1560): a code space of that player, not a
  core rule, which another native player would map from its own errors.
- As on Android, a Twitch feed records each refused media request before its
  player's own failure, and the core's latch decides which one the pane and
  Status panel report. A feed stops recording when it fails; other sessions
  report their one failure.
- A Twitch channel is offline when its exact user lookup succeeds and its
  stream list is empty; a missing user is the missing stream. Android's
  first check of a waiting period tells the two apart with a separate status
  request (user, streams and schedule). The web's live check already tells
  them apart, so on that first check it reads only the offline channel's
  Helix schedule, once, through the instance's account and route, and the
  pane counts down to the earliest published start, as on Android. Which
  check may read it is the core's `feed_waiting_lookup`, and the core reads
  the answer (`twitch_helix_schedule_start`); a schedule read that fails
  leaves the start unknown, as Android's failed status request does.
- Waiting checks run on a one-second ticker in the pair controller, with the
  core's state as a plain record. The viewer requests a screen wake lock while
  open, as Android's keep-screen-on flag does, where the browser grants one.
  The desktop app refuses the page's wake lock and holds an Electron
  `powerSaveBlocker` instead ([desktop application](#desktop-application)).
- A Watch whose route walk selects no route still opens the viewer, as on
  Android ([#955](https://github.com/altendky/tachiai/issues/955)): the feed
  shows the route engine's failure, naming its route or the closed reason
  its startup selected none. A desktop route attempt does not read the
  provider ([route engine](#route-engine-on-web-and-desktop)), so a
  provider's own refusal reaches the feed from the feed's own requests.
- A feed has ended when its own player reaches the end of its media
  ([#553](https://github.com/altendky/tachiai/issues/553)): the core's
  `feed_ended_reason` for the feed's playback kind (the picker's, as
  Android's slot kind), so a replay shows "This replay has ended." with Play
  again and a live channel waits for its next show. Android reads Media3's
  ended state on its viewer tick; the web reads the media element's end
  (`HTMLMediaElement.ended`), the Twitch player's own and the ABEMA frame's
  in its observation, and closes the feed's player, as Android closes an
  ended feed. The web has no advertisement signal, so no end is an
  advertisement's.
- An ABEMA live channel or slot whose first manifest is refused for playback
  is "not airing" by the core's `abema_channel_not_airing`
  ([#1553](https://github.com/altendky/tachiai/issues/1553)), as Android
  decides it. Android calls the core where it reads that manifest. ABEMA's
  player frame calls it on the core it loads for a live source's rewind
  buffer (#974) and sends the app only the answer, over its port before the
  failure it causes. The manifest stays in the frame and is never logged or
  kept.
- A waiting ABEMA channel's scheduled program
  ([#560](https://github.com/altendky/tachiai/issues/560)) comes from the
  same channel-filtered timetable read as Find streams' Schedule, through a
  fresh metadata guest over the instance's route, as Android's
  `AbemaScheduleCatalog.airing`. The core picks the program now and next
  (`abema_channel_airing`) and decides when to look again
  (`feed_airing_apply`). Android translates the program's title with its
  provider text (#1771); the web app in a browser has no provider text
  translation (UX-044), and the desktop app does not translate this title
  yet (#950), so both show it as ABEMA gives it.
- A retried feed rejoins a partner requested playing by Android's rules
  ([#1495](https://github.com/altendky/tachiai/issues/1495)): it waits while
  the partner buffers, outside an advertisement (the shared core's
  `rejoin_waits`, as Android's `playReadyFeeds`), then plays only once its
  own media is ready and the core's `rejoin_ready` holds, as Android's
  `rejoin`; otherwise it stays paused, the partner plays on and Play is
  refused. A browser feed has no separate buffering state: a prepared
  partner that is requested playing but not playing counts as buffering.
  The web looks again every move poll rather than on the partner's change,
  and waits up to the core's restore-ready limit for the replacement's media,
  where Android plays only a prepared feed. Web samples report no
  advertisement, so the advertisement conditions never apply there.
- Media manifest and segment requests use the shared core's limits
  ([#1263](https://github.com/altendky/tachiai/issues/1263)). Android's
  player limits connecting (5 s) and each wait for bytes (10 s). A browser
  sees neither, so the ABEMA and Twitch web players limit the wait for the
  response headers (15 s, connecting plus one read) and a stall in the body
  (10 s, one read). Neither has an overall limit. Shaka's own connection,
  stall and overall timers are off for these requests. A request that runs
  out failed without an answer, which is a network failure on both
  platforms. A media request refused with an HTTP status other than 200 or
  206 is Android's HTTP rejection with that status (404 is a missing stream).
  ABEMA's player frame reports either outcome to the app in its diagnostic,
  and the app classifies it through the core.
- A configured route adds the shared core's routed limits
  (`routed_request_limits`, [#1263](https://github.com/altendky/tachiai/issues/1263)).
  On Android these come from OkHttp through the route's local proxy: a 30 s
  call timeout on every routed request except a media segment, and 30 s for a
  media segment until its answer is accepted. The desktop route sidecar is a
  CONNECT proxy. It carries end-to-end TLS, so it cannot see or time single
  requests: it bounds the CONNECT exchange (15 s), the dial (30 s) and an idle
  tunnel (5 min). The desktop page therefore applies the routed limits itself
  while its provider's current route is not the System network. A manifest,
  playlist or initialization segment ends 30 s after it starts, and a media
  segment's headers wait at most 30 s, within the 15 s header limit every
  request already has. Shaka gives its scheme plugin only the basic request
  type, so the Twitch player takes the advanced type (initialization or media
  segment) from its request filter. The plain web build has no routes and so
  neither limit, as Android on the System network.
- What one DASH manifest may declare comes from the shared core
  (`dash_admission_limits`, [#1276](https://github.com/altendky/tachiai/issues/1276)):
  segments of one representation (24 h of 2 s segments), distinct files of
  the manifest (8 h of 2 s segments in 12 representations) and their URLs'
  characters. Both players count each file once, however many segment
  references repeat it, and refuse a manifest over a limit before any of its
  media is requested. Android keeps the declared files as URL text. ABEMA's
  player frame also binds each file to the stream and byte range it serves
  and counts those uses up to twice the files, as Android bounds the URLs it
  generates. The frame has no core, so the app sends the limits with the
  others.
- The bounds on one DASH manifest's document and its loads come from the
  shared core too (`dash_manifest_limits`, #1276): bytes and elements (the
  structure plus one uncompressed timeline entry for each file the admission
  limits admit, so an 8 h replay written out in full still fits), depth with
  the root at 1, attributes per element without namespace declarations,
  periods, representations, base URLs, key IDs, and loads (a replay's
  manifest seven times, its one load and that load's retries, a live one's
  60 times in any minute). Android checks
  the document in its ABEMA preflight and parser and every manifest read
  (including the replay-length helper), and counts loads when each manifest
  request opens; the browser checks the document in its policy's audit and
  counts loads when it admits each manifest request and each retry of it.
- Which protected ABEMA manifests play comes from the shared core
  (`abema_request_initialization`, `abema_manifest_transition`,
  [#1375](https://github.com/altendky/tachiai/issues/1375)). A replay's every
  manifest declares the bound key IDs. A live source's first manifest must
  declare them. Each refresh keeps them and only the first manifest's
  protection shapes and DRM markers, or declares no protection at all: a
  clear period, which plays. Android calls the core. ABEMA's player frame
  has no core and uses a copy tested against the core's vectors
  (`abema-manifest-audit.ts`). It still never reads a licence URL or payload
  from the manifest. Its stream checks and licence request are its own.
- The most bytes one media response may carry comes from the shared core
  (`media_request_limits`, [#1357](https://github.com/altendky/tachiai/issues/1357)):
  a segment 32 MiB, and a DASH manifest or an HLS playlist the DASH
  manifest's bytes. Both refuse a response once its requested byte range,
  its declared length or the bytes received are more than its kind's limit;
  a declared range is not bounded when the manifest is admitted. Android's
  data source checks the range and length when the response opens and the
  bytes as it reads; the browser checks them when the answer arrives and as
  its body is read.
- Which failed media requests are tried again comes from the shared core
  (`media_retry_delay_ms` and `media_retry_limits`,
  [#1279](https://github.com/altendky/tachiai/issues/1279)): a manifest,
  playlist or segment of ABEMA's or Twitch's with no answer (a transport
  failure, or the media request limits running out before any of its body)
  or answered 408, 429 or 5xx, and a stale live manifest, up to six times,
  after 0, 1, 2, 3, 4 and 5 s. A license, a partial body, Tachiai's own
  refusal, any other status and a cancellation are not retried. Each attempt
  has its own media request limits; the waits count toward neither. When
  the rule gives up, the feed fails at once on both. When the last attempt
  had no usable answer (none, or part of its body), the feed reports the
  core's reason for that request (`media_retry_gave_up_reason`: a network
  failure, "Playback connection interrupted."), which the player failure it
  causes does not replace (the failure latch's `RememberMediaGaveUp`), for
  ABEMA and Twitch on both (user decision on 2026-12-08,
  [#1346](https://github.com/altendky/tachiai/issues/1346)). Before, Android
  reported that player failure (player error 2000), as the browser's Twitch
  player did. When every attempt was answered with a status the rule retries,
  the same function gives the provider's refusal, which the feed reports
  with the last answer's status ("The provider rejected a playback request.
  HTTP 503."), as the browser's ABEMA frame already did (user decision on
  2026-12-08, [#1348](https://github.com/altendky/tachiai/issues/1348)).
  Before, Android and the browser's Twitch player reported the player
  failure there too. A live channel's 404, on a playlist or a segment, says
  "The stream could not be found. A live channel may be offline. HTTP 404."
  everywhere (`live_stream_missing`, user decisions on 2026-12-13,
  [#1639](https://github.com/altendky/tachiai/issues/1639) for Android and the
  iPhone, [#1661](https://github.com/altendky/tachiai/issues/1661) for Twitch
  in the browser and the desktop app, where ABEMA's said it already).
  Recovery takes it as the player failure it was before
  (`PlayerFailureCategory::LiveStreamMissing`). A replay's 404 keeps the player
  failure's text on Android and the iPhone and, for Twitch, in the browser and
  the desktop app. Android's players take the rule as Media3's load error
  policy (`CoreMediaRetryPolicy`), which
  ends the feed itself rather than when a renderer runs out of data. The
  browser's request plugins (ABEMA's policy and Twitch's transport) retry
  inside the request, so Shaka still makes one attempt; Twitch reports only
  the last attempt's refusal. ABEMA's frame has no core, so the app sends it
  the rule as a table of retried outcomes, status ranges and waits. A
  provider's redirect is no answer on both (#1237), so both retry it the
  same way. The desktop app grants its Twitch and ABEMA media requests'
  answers at any status (#1185, #1279), so it reads the same statuses as
  Android. The plain browser build has no such grant: an answer whose
  provider omits CORS headers (possibly an error status from ABEMA's or
  Twitch's CDN; not observed) reads there as no answer and is retried
  instead of failing with its status; the user accepted this as UX-029 in
  the [UX variation register](ux-variations.md). The plain web
  player keeps one attempt. The user
  approved this rule for all platforms on 2026-12-07
  ([decision on #1279](https://github.com/altendky/tachiai/issues/1279#issuecomment-7471716840)),
  including its visible changes on Android (no retry of 403, 404 and other
  statuses, at most six retries, no resumed partial body, and failing at
  once when the retries run out) and the slower failure on web and desktop,
  where the retries mean a failure can take about 15 s longer to show.

The decisions around a failed feed are the shared core's on both
([#1308](https://github.com/altendky/tachiai/issues/1308)): when Retry is
offered (`feed_retry_available`), what the pane's action, a waiting check or
the route engine's retry does (`feed_retry_plan`) and what a failure does
besides its pane (`feed_failure_plan`). Since #1308 the web forgets a
replay's remembered position only for Play again, as Android does, where it
used to forget it for Go live and every waiting check too, and a retried
live feed starts at its live point instead of its previous position. The
user's Retry after every route failed goes to the route engine as before;
a waiting check or an automatic attempt no longer does. A retried feed's old
player gets the plan's cleanup deadline on both, and an automatic retry
restores the pair's offset only if it was applied when the feed failed. The
mechanisms differ:

- Android closes a failed feed at once and learns there whether its
  cleanup was confirmed (`feed_viewer_plan`); the web keeps the failed
  player until the feed is retried or the viewer stops, and stops the viewer
  when that cleanup fails, so it shows no `CleanupFailed` pane first.
- Once every feed failed with no action left, none waits and no route
  switch runs, the route engine releases the run's routes on that feed
  failure, on both, and its feeds name no route in Status. Android also
  stops its route run there and ends its cached cleanup
  (`feed_viewer_plan`); the web keeps its run until the viewer closes. Nothing
  can use it: no feed can retry or wait, and another viewer does not reuse a
  released run's routes.
- The web's automatic retry burst runs in its route engine host and does
  not carry the offset choice to the viewer; the viewer gives the core's
  retry intent the same inputs Android does. The actions that end it are
  the core's on both (`feed_retry_burst_cancelled`, #1315); browsers have no
  audio focus to lose, so on the web only Play, Pause and the timing actions
  end it.

- A live feed's I/O failure near a DASH period boundary is retried by the
  core's rule on both ([#722](https://github.com/altendky/tachiai/issues/722)).
  Android's player records its failure (Media3's code and whether it was a
  source error) and when its timeline's periods changed in number or its
  position moved into another period other than by a seek. The web's ABEMA
  player frame records the same two boundaries from its live manifest's
  periods and its media element's playhead, and its player's first error as
  Shaka's category and code. Only these numbers cross the frame's port. The
  app reads them with the core (`shaka_player_failure` for the failure's
  category, `shaka_player_failure_evidence` for the player's own record: a
  Shaka network error is a source error, and Shaka has no stale-manifest
  failure of Media3's kind), and the page sends them with the feed's failure
  to the retry burst, which the desktop main process checks with
  `page_run_event`. With that record the failure also names its player
  category to the burst and the route engine, as Android's does. Twitch
  feeds have no period boundaries and send no player record, so their
  failures reach both as before.

Provider redirects (#1237) fail the same way on both, by different
mechanisms. The web's provider fetches use `redirect: 'error'`, so the
browser fails a redirect before the page sees it or its status. Android's
native transports read the status and the shared core's
`provider_http_redirect` (the Fetch standard's redirect statuses with a
`Location`) fails the request there as one without an answer. Neither
follows a redirect or shows its status.

### Controlled browser session history

The fixture projects the common Back layers into owned browser history entries;
Android dispatches Back inside its Activity/view hierarchy. A tab-scoped registry
contains only nonsecret navigation descriptors. Active player ownership remains
in memory, and a history entry cannot start playback. Retirement invalidates that
ownership synchronously before cleanup; pagehide does not initiate a traversal,
and restored pages keep the cleanup barrier. The separate
[approved web retirement policy](ux-variations.md#approved-exceptions) defines
Forward/reload/BFCache behavior. These mechanisms do not change provider account,
route, media or licensing behavior.

The implementation treats [history traversal](https://html.spec.whatwg.org/multipage/nav-history-apis.html#the-history-interface)
as asynchronous and keeps cleanup admission across the
[browser's frozen-page lifecycle](https://web.dev/articles/bfcache).

### Normal browser application storage and ownership

The separate `/harness/app.html` entry keeps its public setup (provider
instances, their stream lists with each stream's numeric quality preferences,
and the A/B choices) as the shared model's setup bundle
([#991](https://github.com/altendky/tachiai/issues/991)): the bundle's
canonical JSON text in one origin-local IndexedDB record
(`tachiai-app-public` / `setup` / `bundle`), which the desktop page holds in
its own partition. Each change is the model's function Android uses (create,
rename, reorder and remove instances; set routes; add, refresh, remove and
reorder streams; set quality and A/B choices), and every write empties a stale
A/B choice. The page shows what it can and leaves an entry it cannot show in
the bundle, as Android does. The former `config` record and the separate
`tachiai-app-quality` record migrate once, on the first read, following the
[migration procedure](core-data-model.md#procedure): the bundle is checked to
read back as itself and is written in the same transaction that deletes the
former setup, and the former quality record (a separate database) is deleted
after that commits. A former record the model cannot migrate stays untouched
and the setup reads as unreadable
([Q9](core-data-model.md#decisions-2026-12-03)); there is no path back
([Q5](core-data-model.md#decisions-2026-12-03)), so an older build opened
afterwards starts without its setup. Saved routes carry no name snapshot yet.
Instance-bound Twitch grants live in a separate private database, with exact
client/user/scope checks, durable revision comparison and any provider-stated
expiry. Like native Android, the browser adds no local lifetime cap of its own
([2026-12-02 decision](twitch-catalog-authorization.md#provider-limited-lifetime--2026-12-02))
and drops the former seven-day deadline from older records when read. As on
native Android, a passed provider expiry or Twitch's 401 (from validation or a
Helix request) refreshes the pair with the public-client refresh, and only a
rejected, mismatched, late or lost refresh requires reconnecting; see
[web and desktop refresh](twitch-catalog-authorization.md#web-and-desktop-refresh--2026-12-02).
The mechanism differs: the durable refresh marker is a field of the same
IndexedDB record, and Android's process-local registry is replaced by an
in-page flight shared per stored pair plus a per-instance Web Lock, so tabs and
windows of one origin share one refresh and a user arriving during it waits
for its result. The browser validates the saved pair on each restoration, check
and request rather than on Android's foreground hourly schedule. Its device
challenge, poll pacing and answers, token and validation answers and the
authorization endpoints' limits are the shared core's account schedules, as
on Android (#991). A Connect or Reconnect is the core's sign-in machine
(`twitch_sign_in_apply`, #1372), which Android's device flow also follows: it
pauses while the app is away (a hidden tab or a page left for another, or
desktop's hidden or minimized window) and goes on when the page returns,
stopping a poll or validation in flight and sending it again rather than
failing, and never polling a granted code again. A device code request the
departure stops fails as Android's does. Leaving the page no longer cancels
the sign-in. The page ticks the machine each second; Android waits for each
step's own time. A fetch cannot tell connecting from waiting for Twitch's
answer, so Android's 10-second connect and 15-second read timeouts become 25
seconds for the answer to begin and 15 seconds for each later read, within
the same 30-second budget. Its Helix and GraphQL requests take Android's
limits from the core the same way (`twitch_request_limits`, #1372): Helix
as the authorization endpoints, and GraphQL 20 seconds for the answer to
begin and 10 for each later read, with no overall budget. Native
Android uses its encrypted no-backup stores and Keystore. Browser origin storage is not an OS keystore;
separating databases does not protect against compromised same-origin script.
No Tachiai server account store is used or selected.

Saved routes are the shared model's route inventory document
([#991](https://github.com/altendky/tachiai/issues/991)), as on Android
(`model-route-inventory`): its canonical storage bytes, encrypted with AES-GCM
and an origin-local nonextractable IndexedDB key (`tachiai-route-profiles` /
`profiles` / `model-inventory`). Adding and removing a route are the model's
functions, with Android's bounds: eight routes of up to 8 KiB each, with no
smaller total (the former web store also refused an inventory over 8192
bytes in all). The shared model's import checks (Android's rules, including
WireGuard's admit rules), explicit preview/Save and revision comparison
precede publication of credential-free route summaries. A route of a kind
this version does not run stays in the document and is not listed, as on
Android. The former schema-1 `inventory` record migrates once, as the setup
does: the document is checked to read back as itself and is written, under the
same key, in the transaction that deletes the former record; a former record
the model cannot migrate stays untouched and saved routes are unavailable.
Desktop keeps the same document in the main process (`route-inventory.bin`,
encrypted with `safeStorage`); its former `route-profiles.bin` is deleted only
after the new file is written and read back. The key remains usable by trusted
same-origin code. This implements configuration storage, not a tunnel or browser route
transport. The [route transport requirement](web-accounts-and-routes.md#browser-route-transport-remains-a-requirement)
remains unresolved; the native raw-socket backends are not inherited by a page.

The normal browser viewer mounts the shared controller/renderer per explicit
Watch and releases listeners, history ownership and quality subscriptions on
confirmed retirement. Each feed owns its media requests/player; a failed cleanup
blocks replacement. Ordinary Sources preserves the saved account. Public
provider deletion keeps an already-captured viewer account until release, then
forgets the deleted instance's Twitch account
([#924](https://github.com/altendky/tachiai/issues/924)); see
[Desktop application](#desktop-application). When a configured transport is
unavailable, local clearing does not send revocation over an unconfigured
direct connection.

The picker follows Android's selection, Watch and startup states
([#967](https://github.com/altendky/tachiai/issues/967)); the mechanisms
differ. Both take the A/B transitions, selection, episode resolution, Watch
and its status lines from the shared core's picker
([#991](https://github.com/altendky/tachiai/issues/991)). A/B choices are part of the public setup record rather than a
separate selection store, so a removed choice is emptied in the same write
that removes its item, and an older record's stale choice when it is read.
While Watch starts, the picker shows the shared route engine's startup
status lines (Android's `providerStartupStatus`) as it walks each selected
instance's routes; see [Route engine on web and desktop](#route-engine-on-web-and-desktop).
ABEMA plays as a guest in a browser, so the account renewal message
of Android's startup does not occur there; desktop shows it while Watch
waits for a saved ABEMA account's renewal
([#1856](https://github.com/altendky/tachiai/issues/1856)). Recovery's Restart relaunches the desktop
app through its main process (`app.relaunch`, then the normal quit, which
stops routes first) and reloads the page in a browser; Android restarts its
own process. In development web builds Developer tools opens the playback
harness page, where Android's debug builds open their native access probe.

Normal ABEMA replay uses verified generated static assets and an isolated
network-denied computation worker for unchanged public source factories. Its
owned child executes the original opaque license caller beside the browser CDM;
no Python/Go/CDP preparation service is part of this app path. The selected
resource and provider expiry are independently checked before replacing the
bounded setup lifetime with a viewing lifetime. Diagnostic contracts retain
their fixed cases and budgets. This mechanism does not establish actual provider
CORS, account authorization, renewal or route transport support.

The web build verifies the exact installed Shaka 5.4.0 release bytes before
generating a logger-only derivative under the dependency cache. It removes the
SDK's unconditional console binding, retaining its original empty logger
functions, media/parser/DRM behavior and upstream notices. All release imports
resolve to that one SDK instance. The isolated ABEMA child retains the separate
debug SDK and its existing no-log boundary. Parent/global console functions are
not replaced. Owned tests demonstrate the original HLS playlist-URL sink and its
absence in the generated SDK with the same sentinel input.

### Twitch Continue watching on web and desktop

Web and desktop list Twitch's Continue watching tab as Android does
([#1501](https://github.com/altendky/tachiai/issues/1501)). Its label, collection
ID, sentinel proof, thirty-second bound, request and answer are the shared
core's ([shared core](shared-rust-core.md)). As on Android, Find streams' tabs
wait for the proof when it loads an instance, and a proof that failed runs again
at the next load. Behind the scenes, the requests go through the account's own
GraphQL request with the account's client ID. Android's per-instance admission
poisoning and cleanup receipts have no web counterpart: a page cannot leave an
HTTP request it no longer owns. The order of the proof's requests, the answer's
content type and the failure mapping are the core's too
([#1552](https://github.com/altendky/tachiai/issues/1552)). A browser reports
the declared length of the encoded body rather than of the body it decodes,
and its own transport already refuses a body of another length, so the web
passes no declared length to the core's answer rule.

### Twitch listing continuations on web and desktop

Web and desktop scope, hand out and take Twitch listing continuations by the
shared core's rules, as Android does
([#1552](https://github.com/altendky/tachiai/issues/1552)): a random handle in
place of Twitch's cursor, used once by the listing that received it, with the
oldest forgotten past the core's limit. Behind the scenes, Android binds each
continuation to its instance and grant generation. The web keeps them per
account and forgets them when access is lost, so it passes no owner.

### Find streams session on web and desktop

Web and desktop host the same Find streams session as Android
([#1555](https://github.com/altendky/tachiai/issues/1555),
[shared core](shared-rust-core.md#catalog-paging)), so listings, Back steps,
kept tabs, rebuilds, Retry, replay lengths, Add link and the configured
streams' writes follow Android's rules. Behind the scenes the configured
streams come from the saved setup instead of a separate read, and the session
is told again when they change on another screen (`StreamsChanged`); Android's
controller reads them when it loads. The capability read is answered once the
accounts have checked each list's access, and when the accounts change a list's
access afterwards the session loads again. Web and desktop do not tell the
session when no route works (`NoRoute`), so only Android's and the iPhone's
Retry looks for a route
([#1709](https://github.com/altendky/tachiai/issues/1709)). Without accounts, only Add link uses
the session, with the shared model's link parsers.

### ABEMA media URL rules on web and desktop

The web app checks ABEMA's selected manifests, licenses and declared media
with the shared core's rules ([#991](https://github.com/altendky/tachiai/issues/991),
[shared core](shared-rust-core.md)), as Android does. The ABEMA provider frame
runs the provider's pinned runtime and its policy does not allow compiling
WebAssembly, so it keeps a TypeScript copy of the same rules
(`abema-protected-binding.ts`) that a test runs against every core vector.
The desktop matches route hosts with the core's tables; Android's Go route
bridge keeps its own matcher, tested against the same vectors. Desktop main's
CORS rules admit the player frame's media by the core's CDN family and its
license by the core's license rule, bound to the content the URL names
([#1373](https://github.com/altendky/tachiai/issues/1373)), which the core
reads from the URL's `ct` and `cid`
([#1494](https://github.com/altendky/tachiai/issues/1494)), and the guest's
profile and media token by the core's request grammar, in Android's form.

The app page's guest also builds its ABEMA requests and reads the program,
channel list, region page and slot with the core
([#1300](https://github.com/altendky/tachiai/issues/1300)), and its guest
login, profile and media token with the core's grammar, reading the profile
with the core as Android's runtime does
([#1374](https://github.com/altendky/tachiai/issues/1374)), following
Android's `native-bootstrap.js`; desktop main's CORS rules for those requests
match the core's request grammar. Since the 2026-12-08 decision on #1300
Android reads those answers with the core too: its bootstrap page fetches
them and `AbemaBootstrapDriver.kt` reads them with the core's bootstrap
functions, which keep Android's closed refusals. The guest passes its capabilities to the
slot plan (continuous broadcast playback, no Premium and no Chase authority).

A replay chooses its stream and binds its selected manifest by Android's
rules on every platform (user decision, 2026-12-09, recorded on
[#1373](https://github.com/altendky/tachiai/issues/1373)): the core's
`abema_replay_stream_allowed` and `abema_replay_source_bound`, with the
provider's manifest-query pairs. The provider's runtimes, which cannot call
the core, filter the gateway's streams the same way first (Android's
`native-bootstrap.js`, the web's `abema-app-worker.ts`). The web's player
packet keeps checks that exist only because the app page hands that packet
to a separate provider frame: a 32-digit nonce, a deadline at most 120
seconds after the packet's clock sample, and the license URL expanded from
the gateway's template. Android's native host selects and plays in one
process and has no such hand-off; these checks do not change which replays
play.

The provider frame also reviews the origin of each declared file it refuses
with its copy of the core's CDN review, as Android's `reviewCdn` does
([#1553](https://github.com/altendky/tachiai/issues/1553)): an origin outside
the approved family is pending approval, and the feed fails as Android's
MEDIA_APPROVAL_REQUIRED, whatever else failed. Two mechanisms differ without
changing what the viewer shows. Android also reviews the selected manifest,
but only after its source binding accepted it on the approved family, so that
review never pends; the web refuses a source outside the family in the same
place, before any review. Android records each review in its app-private
`abema-cdn-review.tsv` journal for a developer audit; the web and desktop
keep no journal.

### ABEMA DASH manifest model on web

The web player applies the DASH model rules Android applies while Media3
builds its model ([#1375](https://github.com/altendky/tachiai/issues/1375)):
the core's `dash_timeline_element`, `dash_segment_timeline`,
`dash_base_url_element`, `dash_manifest_shape_allowed`,
`dash_representation_base_urls_allowed`, `dash_location_allowed` and
`dash_attribute_allowed`. The provider frame cannot compile the core, so
`abema-dash-model.ts` copies them, tested against the core's vectors. The mechanisms differ where the players do
(user decision, 2026-12-10, recorded on #1375):

- **Shaka parses a manifest written out from the audit's.** Shaka's XML
  reader is not an XML parser: it skips characters before an attribute's name
  (so `_r` is its `r`), finds namespaced attributes through one global prefix
  table (so an XLink attribute can hide behind a rebound prefix), and reads
  entities, CDATA and processing instructions its own way. After the audit,
  `abema-dash-policy.ts` writes the audited document out for Shaka
  ([#1487](https://github.com/altendky/tachiai/issues/1487)): elements,
  attributes whose names start with a letter, and text, each as the audit read
  it. Prefixed names are kept only where Media3 reads them by their written
  names (`cenc:default_KID`, `cenc:pssh`, `scte214:supplementalCodecs` and
  `scte214:supplementalProfiles`), with the namespaces Shaka finds them by
  declared on the root.
- **Ignored features are removed.** Media3 never reads `UTCTiming` (it uses
  the device clock), XLink attributes, `ContentSteering`, `PatchLocation`,
  XInclude elements, `SegmentTemplate@index`, timeline `Pattern`s,
  `RepresentationIndex` or chunk counts (`k`), and makes no request for a
  callback event (`urn:mpeg:dash:event:callback:2015`, #1487). Shaka would
  act on each, fetch more or expand timelines without the audit's bound, so
  they are left out of the manifest Shaka parses. Both players then play the same manifests
  without those requests.
- **Open-ended timeline entries are written out.** Shaka expands an `S` with
  a negative `r` from its own inputs (another period end, presentation time
  offset and timescale), which the audit's bound does not cover. The page
  writes each as the elements Media3 makes of it (`r` set to that count less
  one), and removes one Media3 makes none of, giving the next entry its start.
- **A single-file index is read during publication.** Android declares a
  `SegmentBase` representation's index with its files. Shaka reads the index
  while the page builds the stream's declared files, so the page admits, in the
  window of the stream being indexed, at most that index and, for WebM, its
  initialization, each an explicit byte range of a file the provider's media
  rule admits. Each read must then turn out to be that stream's own: its file's
  index, or its initialization's exact range (#1487).
- **Each player declares its own window.** Android declares the segments its
  retention keeps; the web declares those in Shaka's availability window. The
  file and segment limits are the same.
- **Elements are matched by their written names.** Media3's parser is not
  namespace-aware, so the web walks the model by qualified tag name too: a
  prefixed DASH element is not read by either player.
- **Numbers are read by the core's grammar.** Android reads segment timeline
  numbers and period durations with Java's parsers; the core (and so the web)
  accepts only ASCII digits and refuses hexadecimal floating-point durations,
  so a manifest using either is refused on the web where Android may play it.

### Viewer time bounds on web and desktop

Android's viewer times four steps with the shared core's `playback_limits`
([#1498](https://github.com/altendky/tachiai/issues/1498)). Web and desktop
re-check authorization at the same interval
([#1543](https://github.com/altendky/tachiai/issues/1543)), and desktop uses
the same bound for the route install. The other steps exist only in
Android's mechanisms:

- **Authorization check.** Every 5 s (`authorization_poll_ms`), one check at
  a time, Android re-checks each playing feed's session: Twitch reads its
  saved grant again from protected storage, and ABEMA checks its account,
  premium and chase admission. Web and desktop run the same re-check for
  each Twitch account with a feed playing: they read its saved grant again
  (IndexedDB in the browser, the main process on desktop), and a replaced or
  unreadable grant retires the account's feeds, as a store notification of
  the change does. Between re-checks, each viewer tick (200 ms,
  `viewer_tick_ms`) a Twitch feed's player checks that its login is still
  current, as Android's tick asks each session whether it can continue. An
  invalidation (signing out, a replaced login, its stated expiry) retires
  the feed at once. ABEMA plays as a guest on the web, so there is no ABEMA
  account to check there. Desktop main checks each ABEMA feed's account
  lease at the same cadence; see
  [ABEMA account playback on desktop](#abema-account-playback-on-desktop).
- **Route install.** Android installs ABEMA's route as the process-wide
  WebView proxy override, and fails ABEMA's feeds if it isn't applied within
  3 s (`route_install_ms`). Desktop main points the app session at its
  dispatcher once, then moves a provider to its route by pushing the
  dispatcher a new table. The session proxy and each table's
  acknowledgement both have the same bound:
  - A proxy install that outlasts it stops the dispatcher and puts the
    session back to the system network, as a failed install does.
  - A table that isn't acknowledged in time leaves the dispatcher untrusted,
    as a refused one does.

  A saved route's sidecar start waits the core's 40 s ready bound
  (`route_transport_limits`), above the route bridge's 35 s startup bound. That start is Android's route session start,
  not the install. The browser runs only the System network, so it installs
  no route. The iPhone app installs none either: each feed's pages and
  requests take its own route, so it tells the core at once that the route is
  applied.
- **First live position.** Android's Media3 player seeks a live feed to its
  default position once the feed is ready. If no valid live position
  follows within 8 s (`live_catch_up_ms`), the feed fails with
  `LIVE_POSITION_FAILED`. Shaka loads a live stream at its default position
  when it opens, so the web takes no separate seek. Its deadline runs from
  that open instead: a live feed whose position isn't inside its window
  (`outside_live_window`) within the same 8 s fails with
  `LIVE_POSITION_FAILED` (#1557).
- **Original player pause.** Android pauses a provider's original player
  before native playback. If it hasn't paused within 3 s
  (`original_pause_ms`), the feed fails with `ORIGINAL_PLAYER_NOT_PAUSED`.
  Web and desktop feeds play only in the app's own players, so there is no
  provider player to pause.

### Sustained playback check on web and desktop

Every platform samples each feed's player for its retry burst every 1 s
(`health_sample_ms`) and looks at its feeds every 200 ms tick
(`viewer_tick_ms`), from the shared core's `playback_limits`
([#1543](https://github.com/altendky/tachiai/issues/1543)). Android asks the
burst on every tick whether playback has been sustained for a minute. On web
and desktop the route engine's feed observation carries the sample and that
question together, so they ask it with each sample, and can notice sustained
playback up to 1 s later.

### Route engine on web and desktop

The web and desktop apps run the shared core's route ownership engine
([core route ownership](core-route-ownership.md), #991): the desktop in its
main process on the core's Node build, with one route per provider for the
whole app (per-service routing, [UX-014](ux-variations.md)); the browser
build on its page, per instance. The rules are the engine's; these
mechanisms are each platform's own.

- **Settings.** The page reports every provider instance's ordered routes,
  which desktop main accepts within the data model's limits (`model_limits`:
  16 instances, 8 routes each), as Android's. Desktop main derives an opaque key for each saved route's configuration,
  an HMAC with a secret that lives only for that run of the app, and marks
  kinds the build cannot run ([UX-016](ux-variations.md)), which the walk
  skips like a missing profile (D4). A browser runs no saved route, so its
  walk can only select a configured System network, wherever it is listed.
  Main also reads the saved routes again when the store changes, so a
  deleted route reaches a playing feed at once.
- **Walks and attempts.** Watch walks each selected instance's routes in
  turn and the picker shows each status line. A desktop attempt does not
  read the provider: main starts the saved route's sidecar and asks it for a
  tunnel to one of the provider's hosts, closing it at once. An established
  tunnel admits the route; a refused or failed one is the route's connect
  failure, so the walk moves on. A System network attempt is admitted
  without a request. A provider's own refusal (sign-in, region,
  entitlement) is therefore left to the feed, which reports it with its own
  message; Android's attempt reads the account and stops the walk there. A
  desktop provider that has no route yet (its first account, catalog or
  runtime request after launch or a settings change) walks the same way
  in main. With per-service routing a Watch walks again from the top unless
  a playing viewer holds the provider's route (D5).
- **Startup failures.** A walk that finds no route opens the viewer, where
  the feed names its route or its startup refusal with no recovery action,
  as on Android (#955).
- **Connection status.** A provider's Connection line is the core's startup
  status (`route_startup_status`) in Android's words. Android's provider
  details walk reads the provider on each route (Twitch validates the saved
  grant read-only, ABEMA reads its first Channels page): a read that works
  shows `Using X`; a Twitch grant that is missing, past its stated expiry or
  refused holds the route, `Using X · sign-in`; a rejection with DNS,
  connect or pre-TLS timeout evidence (`startup_rejection_retryable`) tries
  the next route and, after the last, reads `All configured routes failed`;
  any other rejection reads `Connection stopped` at whatever route it
  happened. Later account or catalog failures leave the line alone. Here the
  engine's walk does not read the provider, so the instance's account check
  or first ABEMA read over the route the engine chose stands in for the
  attempt, with the same outcomes: its rejection is the core's
  (`provider_startup_rejection`) from the same neutral read as Android's,
  so a failed request without transport evidence is unknown, not transport,
  and an unreadable ABEMA answer is unknown, not malformed. On desktop,
  main hears every app-session request's network error
  (`webRequest.onErrorOccurred`, the session's one error listener, shared
  with the CORS rule) and keeps each provider's
  recent errors as `chromium_transport_evidence`. A failed read asks main
  for its provider's error since the read began and gets only that
  evidence, never a URL. When the core says the route was unavailable, main
  walks on from the instance's next route, skipping that route and those
  before it; the line follows main's walk, and once the walk moves the
  provider the instance reads again over the new route. While no route
  carries a desktop provider, the line is main's latest walk for that
  provider: its progress for the instance it walked, and its end without a
  route for every instance. A browser instance without a configured System
  network has nothing it could run, so its walk is exhausted (D4). A
  browser's `fetch` exposes no reason for a network failure, so there a
  failed read always reads `Connection stopped`
  ([UX-020](ux-variations.md)).
- **Playback.** The viewer reports each feed's ready, failure, player
  observations, pause and stream removal, and carries out the
  engine's effects: a switch's retired feeds stop their requests and show
  the switch's pane with a disabled "Retrying…", its retry plays them again, "Now
  using …" is the viewer's brief notice (an owner announcement, as Android's
  `announce`), and Status's per-feed `A route: …` line (#732) is the engine's
  route line. Each feed's automatic retry burst
  runs on the feed engine's rules (`feed_auto_recovery_apply`) beside the
  route engine, in desktop main or on the page. As Android's player samples,
  the viewer reports each observation of a feed's player (a `feedObserved`
  run event: whether it is ready and playing as asked, its own clock and
  whether it is live), from which the core judges whether it played in the
  last five seconds and a minute of sustained progress; that resets the
  burst's count (its rolling history stays) and ends the route recovery
  pass, as Android's `processRouteNotices` (#1381). The run reports each
  feed's move and burst with its route line, for the pane's automatic attempt
  and what recovery does next; the user's Retry or a waiting check cancels
  the burst (a `manualRetry` run event), as Android's `requestFeedRetry`.
  Play, Pause and the timing actions after which the core's
  `feed_retry_burst_cancelled` says so end every feed's burst (a
  `burstsCancelled` run event, #1315), as Android's
  `cancelRetryPlaybackIntent`; leaving the viewer, also for the background,
  ends them with its run.
  Desktop main accepts a reported failure only as the core decodes it
  (`feed_failure_is_valid`: its closed reason, a status of 100 to 599 and a
  scheduled start only on a show that isn't live yet), without route names,
  startup refusals or player details, which are the engine's.
- **Transport evidence (D6).** Desktop's evidence for a feed failure is the
  provider's latest Chromium network error, mapped by
  `chromium_transport_evidence`: the dispatcher's refusal of a route that is
  starting or failed, and a route's own refusal of a tunnel, reach Chromium
  as `ERR_TUNNEL_CONNECTION_FAILED`, a connect failure. Main's own refusal of
  a provider whose route failed (which Chromium reports as blocked by the
  client) counts as the route refusing. The browser build has no such
  evidence, so it never switches routes automatically; with only System
  network runnable it has nowhere to switch to.
- **Transports.** A saved route's sidecar runs while the engine holds it or
  an attempt uses it, and is keyed by its configuration, so one saved route
  that both providers use runs once; its sidecar admits both providers'
  hosts, and the dispatcher sends it only those of the providers it
  carries. A released route's sidecar stops beside main's serial queue,
  once the dispatcher's table no longer names it, so other routes' sidecars
  start without waiting for it; a new sidecar for the same configuration
  (the same tunnel identity) starts only after the old one has exited.
  Until a playback route's sidecar has exited, main reports the route still
  stopping and the picker keeps Watch unavailable with Android's "The
  previous route is still stopping. Please wait." A route that only a walk
  or a provider read used does not hold Watch back. Android gates on its
  playback route sessions and cached viewer cleanup; the user-facing gate
  is the same. The browser has no transports, so only its viewer's own
  cleanup holds Watch back. A playback route's stop still running after the
  shared core's cleanup timeout (20 s), or one that fails, leaves route
  cleanup unconfirmed in main until the app restarts, and the picker raises
  Android's `ROUTE_CLEANUP_UNCONFIRMED` "Playback recovery required" with
  the core's category, code and message; a later exit does not clear it.
  Android times its cached viewer's whole cleanup from when the viewer
  ends, and fails a route session's close at once; main times each sidecar
  stop from when it begins, after the table push and the sidecar's own
  start it waits for, and reports such a stop to the route
  engine as unconfirmed, as Android reports a failed close. Quitting, as
  Restart does, waits for the routes to stop for at most that timeout; the
  process's exit then kills what is left, where Android's Restart ends its
  process.
- **Bindings.** Account and catalog operations are admitted over a binding
  to the instance's candidate for the provider's route (R4), refused for
  good once that instance's routes change; main's ABEMA sign-in and renewal
  see the provider's route identity change instead, also when only another
  ABEMA instance's routes change.

### Diagnostic lines

Android writes its diagnostic lines to logcat. Desktop and the web app write
lines for the same events in Android's wording (#1206, user decision,
2026-12-06), formatted by the shared core's `diagnostic_line` from a closed
tag, closed keys and closed values, with anything else written `REDACTED`.
Desktop appends them, with a UTC time, to `logs/diagnostics.log` in its profile
directory, keeping at most three files of under 1 MiB each
(`diagnostics.1.log`, `diagnostics.2.log`); the app page sends only structured
events to main through its preload bridge. The web app writes them to the
browser console with `console.info`. Neither uploads or sends them. Neither
writes hosts or paths, which Android writes only for a refused route
connection. The events, fields and redaction are listed in the
[desktop README](../../../apps/desktop/README.md).
ABEMA's license exchange runs inside its provider frame on desktop and web,
so their lines carry the key session's state, not the license request's HTTP
status. A failed ABEMA feed's line also names the step ABEMA's
network-denied provider worker refused in (`worker`, such as `SOURCE`,
[#1221](https://github.com/altendky/tachiai/issues/1221)), where Android's
line names its last module; Android has no such worker. Android formats some
of its lines with the core too (#1316): its WebView page lines
(`TachiaiPage`), native release and transport lines (`TachiaiNativeRelease`,
`TachiaiNativeTransport`), startup cleanup lines (`TachiaiStartupCleanup`),
failure journal markers (`TachiaiFailure`), ABEMA approval browser lines
(`TachiaiAbemaApproval`) and the viewer's failed-feed line. Since #1320 it
also formats its counter lines, stall lines, renewal lines
(`TachiaiAbemaRenewal`), viewer lines (`TachiaiPrototype`,
`TachiaiPairOffset`, `TachiaiViewerMain`), cached ABEMA lines
(`TachiaiCachedAbema`), Twitch playback and account lines
(`TachiaiPrototypeTwitch`, `TachiaiTwitchAuth`), live rewind lines
(`TachiaiLiveRewind`) and ABEMA metadata runtime categories with the core.
Since #1330 its ABEMA account markers (`TachiaiAbemaAccount`), frame text
lines (`TachiaiFrameText`), route engine events (`TachiaiRouteEngine`),
developer probes, browser popup, settings and resource lines, scrub preview
lines and ABEMA preparation markers use the core too, and since #1320 so do
the route refusal lines under `TachiaiRouteEngine`, and since #1380 the
debug-only experiment lines in `apps/android/app/src/debug`. Only the
inspection build's `TachiaiInspect` lines, which name a validated host, are
still built by hand
([shared core](shared-rust-core.md#diagnostic-lines)). There is no
user-visible difference.

### Desktop application

`apps/desktop` is the Electron desktop application. It reuses the interface
code built from `apps/web` and serves it from a secure `tachiai://app`
scheme, so origin-local storage stays stable across restarts without a local
server. For an exact list of provider requests (Twitch media, and ABEMA
setup and metadata) its main process removes the request Origin, including on
the CORS preflight, and grants the app origin on the response, at any
status, so a provider's 403, 404 or 429 reaches the app with its status and
gets Android's outcome rather than a network failure (#1185). ABEMA's media
(its manifests and segments on the `*-abematv.akamaized.net` CDN family) is
admitted the same way, but only from ABEMA's frame origin and granted to
that origin, so the frame reads the media's error status as Android's
player does and the shared retry rule sees the same answer (#1279). For ABEMA's
channel list it also exposes `Content-Encoding`, so the catalog skips its
`Content-Length` check for the gzip body ABEMA sends. A browser page
can only get that from an extension or DevTools interception, and the ABEMA
setup requests were refused outright. ABEMA's frames load from
`tachiai://abema`, which serves only those frame pages and their files. The
loopback browser builds use `abema.localhost` on the same port for the same
separation. The license server refuses `tachiai://abema`, so the license
JSON POST, from that frame origin only, gets the same Origin removal, with the
grant naming the frame origin
([#1256](https://github.com/altendky/tachiai/issues/1256)). Android sends the
same POST from its helper page at ABEMA's own origin, which the server
accepts. ABEMA's five pinned public runtime files are not shipped: like
Android, the main process fetches each from its pinned `abema.tv` URL through
ABEMA's route, without cookies or redirects, verifies its exact size and
SHA-256, and keeps it in a cache that is re-verified on every load (#886).
Android caches four files under its cache directory and hands them to its
WebView host; desktop adds the `dash.js` player bundle, caches under the
profile directory and serves the verified files and capability manifest at
`abema-app-runtime/`, where only `tachiai://abema` gets them as script. Activation and provider links open in
the default browser when the core's `external_open_allowed` allows them
([#1500](https://github.com/altendky/tachiai/issues/1500)); it reads the link
as a WHATWG `URL` does and allows only Twitch's and ABEMA's page hosts and the
route setup pages' hosts. Android opens its links with intents. Pages get no Node access; the app's own top frame gets
one narrow preload for saved routes and update checks. Provider frames get
browser permissions by Android's rule, the core's `browser_permission_granted`
(#1500): protected media (Electron's `mediaKeySystem`) only, for a provider
frame's origin, and only when it is all that is asked. The app's own page keeps
its own grants, which involve no provider: fullscreen, media keys and, for the
Status panel's **Copy** button
([#908](https://github.com/altendky/tachiai/issues/908)), clipboard writes. The
app origin alone may write to the clipboard; it cannot read it, and provider frames
get neither. Android copies through its `ClipboardManager`.
The Open-source licenses screen reads the web build's notices from
`licenses/index.json`, which the web build generates. Desktop adds the
package's own notices, which live outside the web root, at
`licenses/desktop/`: the main process lists `native-licenses`,
`desktop-licenses` (the npm packages in `app.asar` and the packaging
components, which the packaging writes after packing each app) and Electron's
license files from disk on each request and serves only listed files, as
plain text, at the app origin. Android enumerates its license asset
directories instead.

Like Android, the desktop app shows no menu bar
([#975](https://github.com/altendky/tachiai/issues/975)): on Linux and Windows
it removes Electron's default menus, and text fields still cut, copy and paste
through Chromium's own editing keys. macOS always shows an app menu at the top
of the screen, outside the window, and its text fields copy and paste only
through Edit menu items, so the macOS build keeps the standard app menu
(About, Hide, Quit), Edit menu and Window menu (Command-W, Command-M) and
nothing else. The viewer keeps the
display awake while it is open, also while every feed waits, as Android sets
`FLAG_KEEP_SCREEN_ON`: the page asks the main process through one more
preload bridge, and main holds an Electron `powerSaveBlocker`
(`prevent-display-sleep`) for that window until the viewer closes or the
window's page, renderer or window ends. Electron refuses the page's Screen
Wake Lock. Media keys and the system's media controls play and pause the pair
through its transport by `navigator.mediaSession` handlers in the app page, as
Android TV's foreground media session routes them to the pair; Stop does
nothing on either, seek forward and backward skip 10 s through the viewer's
skip ([#956](https://github.com/altendky/tachiai/issues/956)), and a seek to a
position does nothing, since a pair has no shared timeline. While only ABEMA's
frames play, the key still reaches the app page's handlers, since those frames
set none, and the pair pauses and plays through its transport. Chromium also
pauses the frames' videos itself as the pair pauses them, and never resumes
them itself, so the pair's state and the videos stay together. This was checked
on Linux with the system's Play/Pause (MPRIS) on an owned ABEMA and ABEMA pair
in Chrome ([#975](https://github.com/altendky/tachiai/issues/975)).

Leaving the foreground ends Watch as Android's does
([#1249](https://github.com/altendky/tachiai/issues/1249), the user's decision
of 2026-12-06, “Match Android fully”). Android's `onPause` and the app page
ask the core's `watch_background` what happens. A start still checking
connections and walking routes is abandoned, and the core clears the picker's
startup line so the picker returns to its idle state
([#1262](https://github.com/altendky/tachiai/issues/1262), the user's decision
of 2026-12-06, on Android too: Android's `onResume` shows the picker again
without it). A **Stop playback?** asked during the start stays open through
the return. Its **Stop** then returns to the picker without a line, as
Android's `stopToPicker` does (also when asked during an ordinary start): the
core's `playback_stopped_text` gives no “Playback stopped.” for a user's own
Stop (the user's decision of 2026-12-10 on
[#1496](https://github.com/altendky/tachiai/issues/1496); the web showed it
before). **Keep watching** only closes it. An open viewer, including one still preparing its
feeds, stops as Stop stops it: its replay positions are saved, and its
players, DRM sessions, routes, media session and keep-awake (main's
`powerSaveBlocker`, or a browser's Screen Wake Lock) are released. The picker
then shows “Playback stopped while the app was in the background.” Returning
starts nothing again; the picker's live status
([#1223](https://github.com/altendky/tachiai/issues/1223)) counts the picker
visible only while the app is in the foreground, so the return checks it again
as Android's resume does. Desktop's background is its window hidden or
minimized, through the same `app-lifecycle.ts` signal as the ABEMA accounts
(below); the web app's is a hidden tab. A covered desktop window is not in the
background. The mechanisms differ: Android disposes the viewer synchronously
in `onPause` and sets the picker's line in `onResume`, while the app page's
stop is asynchronous and sets the line when the viewer's cleanup ends, which
can be while the window is still hidden. Android also pauses when it opens
another of its activities over the picker, such as Providers, Connections or
Open-source licenses; the app page's matching screens replace the picker
instead, so leaving the picker for a screen while Watch starts asks the core's
`watch_navigation`: Providers, Routes (Android's Connections) and Open-source
licenses take Android's pause (`watch_background`), which abandons the start
and clears the picker's line, while Episodes and its return to the streams are
part of Android's picker, so the start goes on and the viewer closes Episodes
when it opens. While Watch starts the app page does not follow browser
history, so Episodes' Back returns to the streams in place.

Saved routes live in the main process, encrypted with Electron `safeStorage`;
the page receives only their summaries. Without a real OS keyring (Linux's
fixed-key fallback) saved routes are unavailable rather than stored weakly.
Which route carries a provider is decided by the shared route engine in the
main process ([Route engine on web and desktop](#route-engine-on-web-and-desktop)):
all of the provider's hosts, including discovery and account requests, go
only through the route it chose. The app session's single proxy is a
loopback route-dispatcher process. It sends each routed provider's hosts to
its route's route-sidecar process, refuses them while the route is unknown,
starting or failed, and sends everything else direct, as it sends a provider
on a configured System network. Each process gets fresh loopback proxy
credentials. A route carries its provider's hosts for the whole app
([UX-014](ux-variations.md)); provider instances whose first routes differ
refuse that provider's traffic.

Twitch grants live in the main process, encrypted with `safeStorage` with the
same keyring checks as saved routes, as Android keeps them in Keystore-protected
storage ([#975](https://github.com/altendky/tachiai/issues/975)). Main keeps the
browser store's record, revision compare-and-set, refresh marker and Forget
record, one file per provider instance; the page still makes every Twitch
request and refreshes through the browser code described above. Records an
earlier build kept in the app origin's IndexedDB move to main once and are then
deleted there. Unlike the browser app, which keeps a former record the shared
model refuses ([Q9](core-data-model.md#decisions-2026-12-03)), desktop deletes
such a record, in IndexedDB or in main's former file, and the account reads as
not connected (user decision,
[#1858](https://github.com/altendky/tachiai/issues/1858)); nothing is revoked
for it, and a storage or read failure deletes nothing. Without a real OS
keyring, Twitch accounts are unavailable; see
[desktop Twitch grant storage](security-and-privacy.md#desktop-twitch-grant-storage--975).

Route changes during playback follow the engine's rules for every platform
(R12, user decisions 2026-12-03): an unchanged route keeps playing, a
playing route that was deleted or taken off the list moves its feeds, and a
removed provider or stream stops its feeds. Which streams were removed is the
shared core's `configured_stream_removed`, with Android's rule on every platform
(user decision on [#1381](https://github.com/altendky/tachiai/issues/1381),
2026-12-09): only a stream deleted from its provider's readable list stops its
feed, a stream whose link was edited keeps playing what it already has, and a
setup that cannot be read is ignored. The playback hold of PR #980,
which deferred such changes until the feeds stopped, is gone. Desktop saves
no route edits (an edit is a new route), so the edited-route case only
arises from the store's other changes. A route-sidecar that exits fails its
provider closed; playback on it recovers through automatic route recovery,
and a provider no playback holds walks its routes again when it is next
needed.

A saved WireGuard route's public key, shown beside it as on Android, is
derived by the shared model in the main process and sent with the summary; its
private key stays in main. The page derives the key for an import preview,
whose configuration it already holds, with the model's browser module, as the
browser's own route store does for its summaries. Android derives it with the
same model through its Kotlin bindings.

Public links (ABEMA and Twitch) and route import and restore on the web and
desktop use the shared data model (`packages/model`) rather than TypeScript
ports. The page loads the model's own WebAssembly module, `tachiai_model_web`,
on first use (reading the setup, adding or looking up a link, importing a
route, or reading saved routes); playback itself uses the playback core. Desktop
main loads the module's Node build from its app archive when it first reads
saved routes. Before a string reaches the model, the page refuses one that is
not well-formed UTF-16, which the binding would otherwise alter, and it frees
each parsed route's handle once it has read the summary and configuration.
Android imports and restores routes with the same model through its Kotlin
bindings; its Kotlin route parsers are gone. Each Android route kind keeps
only its native backend start, and an OpenConnect backend takes its server,
bootstrap address, certificates and key from the model's parts of the parsed
route rather than reparsing the text. The Go route transports, on Android and
in the desktop sidecar, likewise take the model's canonical values for a saved
route (`reveal_route_transport`, #1499) and no longer parse WireGuard, SOCKS5,
HTTP CONNECT or OpenConnect text themselves. Their timeouts, header and connection
limits and refusal summaries are the core's `route_transport_limits` (#1560): the desktop passes them to its
route-sidecar and route-dispatcher in the configuration line and waits on
those processes with them (except a route table's acknowledgement, which has
the route install bound; see
[Viewer time bounds on web and desktop](#viewer-time-bounds-on-web-and-desktop)),
while Android's Go bridge runs with the same values
as its defaults, which its tests pin to the core's vector. Their local proxy
credentials follow the core's `route_credential_valid`, whose vectors the Go
bridge's pattern runs. Android parses public links with the
same model too; like the page, it refuses a string that is not well-formed
UTF-16 before it reaches the binding, and its Kotlin link parsers are gone. It
therefore now follows the decided rules
([core data model](core-data-model.md#decisions-2026-12-03), Q2): surrounding
Unicode white space, a trailing tab or line feed included, is trimmed, and
both parsers accept an upper-case scheme. A refused route import shows the
model's `route_import_failure_text`, Android's wording, on every platform, and
the kinds' titles, the import field's label and the Routes help are the
model's too (drift 28), naming the kinds the host offers. The desktop's message
for a kind its build does not run (UX-016) stays its own wording, now the
model's `route_kind_unavailable_text`; the iPhone app's is its
`route_import_kind_refusal_text` (UX-036). A failed save on the web or desktop
shows Android's save failure whatever the store's category (#1379; a refused
name showed its own message before). A file that cannot
be read, or a preview that fails unexpectedly, shows Android's "Could not read
the configuration…" (`route_import_unreadable_text`).

Guest ABEMA live channels and broadcast slots
([#885](https://github.com/altendky/tachiai/issues/885)) follow Android's
guest legacy channel path and its slot checks (`native-bootstrap.js`), split
across the desktop owners: the app page reads the channel list, the public
region page, its CDN check and the slot, while the network-denied worker runs
only the unchanged legacy selector (`21470.tw`) and names the ClearKey
endpoint (`78307.rC`). The selector's module graph imports the guest
application-key helper (`2833`), which Android evaluates in the same page whose
guest login calls it. The live worker instead gets an inert stand-in whose
exports refuse, so that helper never runs during selection
([#1221](https://github.com/altendky/tachiai/issues/1221)). The licence goes through the same browser ClearKey owner
and unchanged response helper as desktop episodes, with `ct=channel` or
`ct=slot`. Android's Media3 parser replaces a live manifest's `UTCTiming` with
the device clock; desktop removes a live manifest's top-level standard
`UTCTiming` elements before its manifest audit, so Shaka also uses the device
clock, and admits live manifest refreshes at up to 60 a minute instead of the
replay's three fetches. A channel has no provider viewing window on either.

The picker's collection Episodes page
([#550](https://github.com/altendky/tachiai/issues/550)) reads a saved ABEMA
series or season through the same three content-list requests as Android's
series operation (#622), newest first, one page per fresh anonymous guest
(guest login and profile, without a media token). The app page makes them
with the guest bearer, as it does its other ABEMA metadata, and desktop main
grants CORS only to those three requests as the shared core builds them.
The core builds the requests and reads the answers as Android's metadata
runtime does ([#1300](https://github.com/altendky/tachiai/issues/1300)); the
web asks newest first only. Android runs each page in
its metadata runtime, account-bound when an account is saved, and first runs
the account readiness check (#581); the web lists as a guest, as its ABEMA
playback prepares. A browser has no saved ABEMA account and so no account
check; desktop runs Android's check before a first page or Retry
([#966](https://github.com/altendky/tachiai/issues/966)), with the renewing
line while it waits and the readiness message in place of the listing if it
fails, though its pages are still read as a guest. Both page the listing by the
shared core's rules (`collection_episodes_apply`) and show its footer
(`collection_episodes_footer`). Both check the parent and read each page by
the core's series rules (`abema_series_request`, `abema_series_step`,
[#1493](https://github.com/altendky/tachiai/issues/1493)), and a rate limit
ABEMA states no time for retries after the core's fallback
(`catalog_retry_at_ms`) on both. Each page, schedule or search read and
replay-length run must finish within the core's metadata run time
(`abema_request_limits().metadata_run_ms`, 45 s) of its start on both, or it
fails as temporary and a late answer is dropped: Android's metadata runtime
deadline, and on the web the guest's lifetime
([#1494](https://github.com/altendky/tachiai/issues/1494)). A chosen episode is saved in
the public setup's A/B choice as an optional `episode` (collection and child
identities and the title); a choice without one keeps its two-field form.

Broadcast replay lengths
([#1333](https://github.com/altendky/tachiai/issues/1333)) follow Android's
`ReplayLengths` (#672) by the shared core's rules (`replay_length_next`,
`replay_length_accepted`, `replay_length_finish`) in the picker's Episodes
and Find streams' Browse episodes, and Android's #713 for configured
broadcasts: the same session cache, tries, page of 20, three runs (planned by
`abema_replay_length_runs_start` and `abema_replay_length_runs_apply`, #1493),
five reads at a time and 16-second window, and the same saved
`replayLengthSeconds` (`stream_list_record_replay_lengths`). Android reads each run in its metadata runtime; the
web reads it from a fresh guest in the app page with the guest bearer and
media token, and the provider frame's single-use worker runs the pinned
selector with the slot's playback object, as Android's runtime does. The core
reads the slot answer, checks the selected manifest and reads its length as
that runtime does (`abema_replay_length_slot`,
`abema_replay_length_manifest`, `abema_manifest_seconds`). Android's
metadata runtime now applies the same core functions: since the user's
2026-12-08 decision on #1300 its page is a fetch wrapper and Kotlin hands the
slot answer, the selector's choice and the manifest to the core
([#1340](https://github.com/altendky/tachiai/issues/1340)).
Android writes saved lengths through its configured-source store; the web
through its setup store, without a write when no length is new.

ABEMA account connection by email sign-in
([#882](https://github.com/altendky/tachiai/issues/882)) ports Android's
approval browser to the Electron main process. Android's WebView runs in a
separate process with its own profile and observes ABEMA's own email request
in `shouldInterceptRequest`; desktop opens a separate window, with Android's
heading, Return to Tachiai and status line in a Tachiai-owned bar above
ABEMA's view, which has its own persistent session per provider instance and
observes the same request with `session.webRequest.onBeforeSendHeaders`, under
the same page, Origin, method, URL and JWT rules. Android performs ABEMA's
region request itself and hands the page an empty response; desktop lets the
browser send it over the route with its headers reduced to the same `Accept`
and Origin, refuses the same redirects and CORS grants, and drops its cookies.
ABEMA's file inputs still open the system file chooser on desktop, because
Electron offers no way to refuse them without injecting script; Android
answers the chooser with no file. Both follow the core's approval policy for
**Sign in again**'s reset, which fails the sign-in when it has not finished
within its deadline, and check the sign-in's attempt at the policy's owner
interval; desktop also ends a sign-in as soon as its route is replaced, from
its route events ([#1553](https://github.com/altendky/tachiai/issues/1553)).
Android's route preparation wait and lease cleanup margins have no desktop
counterpart, as the window does not lease a route.
The window's session uses the app session's route
dispatcher rather than a per-window route, so ABEMA's routed hosts include the
sign-in pages' (`auth.abema.tv` and `*.abema-tv.com`). Saved grants are
the shared model's ABEMA grant record
([#991](https://github.com/altendky/tachiai/issues/991)), one file per
instance (`model-abema-grants/<id>.bin`), encrypted with `safeStorage`, with
the same keyring checks as saved routes, instead of Android Keystore AES-GCM.
As on Android, a replacement goes through the model, which refuses an expired
bearer, a clock set back before the saved grant's acceptance and a grant that
disagrees with its decoded bearer, and numbers the next generation. The
former schema-1 files migrate once, as saved routes do, keeping their
generation; a former file the model cannot migrate stays untouched and the
account reports a storage failure. Forget deletes the files where Android
writes the record with no account; both read as no account. Desktop renews the saved grant as
Android does ([#969](https://github.com/altendky/tachiai/issues/969)); its
differences are recorded below. Android's **Finish
connection** dialog is offered for a captured grant that nothing verifies
automatically (the core's `abema_sign_in_offers_finish`, its text from
`abema_sign_in_finish_text`). On Android that includes a grant that reaches
the app process without the browser returning with it; on desktop the main
process both observes the grant and sees the window close, so that case
cannot occur there, and desktop offers the dialog when leaving the
foreground interrupts a returned grant's verification, as Android does
([#1249](https://github.com/altendky/tachiai/issues/1249)). Deleting an ABEMA instance on either platform ends its
sign-ins and deletes its saved grant
([#893](https://github.com/altendky/tachiai/issues/893)). Android uses its
Forget path: the grant's leases and in-flight saves or renewals lose their
store revision at once, its renewal jobs and timer stop, its pending sign-in
handoffs are dropped and the cleared record is written on the account worker.
Desktop clears the instance's own sign-in profile at once. Android marks the
instance's own approval WebView profile (below) for deletion; the approval
process deletes it with `ProfileStore.deleteProfile` before its next browser,
while no browser uses it, and refuses a browser for a deleted instance rather
than recreate its profile. Android's shared approval profile keeps the
remembered login of every instance that has not moved to its own, so Android
clears it only when no remaining instance uses it (every remaining instance
has moved, or none remains; without WebView profiles, only when none remains,
as before): a durable marker makes the approval process clear it, with
**Sign in again**'s reset but without its status line, before its next sign-in
page loads. The shared core's `abema_approval_profile_removal` decides these
steps. Automatic renewal never resets a profile, and a WebView without the
complete-deletion API keeps the marker and loads as before. The grant is not
yet used for desktop playback.

Android ABEMA sign-in profiles
([#1467](https://github.com/altendky/tachiai/issues/1467)): where the WebView
supports `MULTI_PROFILE`, each ABEMA instance's approval browser uses its own
androidx.webkit `Profile`, `abema-<instanceId>`, set with
`WebViewCompat.setProfile` before anything else touches the browser, with that
profile's cookie jar and storage; **Sign in again** clears only that profile.
No cookie or other browser data is copied or read between profiles. Each
profile has its own `ServiceWorkerController`, so the approval process installs
its request interception on the browser's profile and a refusal on every other
profile's, with network loads blocked until that browser resumes, and blocks
them all again when it closes; route and request admission therefore cover
every profile. An interactive sign-in always uses the instance's own profile;
once its grant is saved the main process records the instance as moved, with
its approval slot (below; `no_backup/abema-approval-profiles-v1.bin`, the
shared core's document, read as "none moved" when absent). Instances signed in before this kept the shared
profile, so their renewals keep using it, without a forced reconnect, until
their next interactive sign-in moves them; new instances sign in within their
own profile from the start. The shared core's `abema_approval_profile` makes
this choice; the approval process refuses an own-profile request its WebView
cannot honor. Where the WebView lacks `MULTI_PROFILE`, every instance uses the
shared profile as before, and its visible limit remains: with several ABEMA
instances signed in to different accounts, only the account signed in last
can renew automatically, and another instance's renewal asks the user to
choose its account. Desktop already keeps one sign-in profile per instance.

Android ABEMA approval slots
([#1483](https://github.com/altendky/tachiai/issues/1483)): a WebView's proxy
override (the instance's route) is process-wide, so an approval process holds
one browser. The manifest declares two approval processes, the slots (the
user's decision on #1483: each extra browser costs about 75–100 MB plus its
renderer on a 2 GiB TV, and a real ABEMA page about 250–370 MB), each with its
own WebView data directory, browser Activity and renewal Service: slot 0 is the
original `:abema_approval_browser` process and
`app_webview_abema-provider-approval` directory, and slot 1 adds
`:abema_approval_browser_1` with the directory suffixed `-1`.
A profile cannot move between data directories, and browser data is never
copied, so each instance's own profile stays in the slot where its first
interactive sign-in created it, its home; that sign-in picks the slot home to
the fewest instances, and the record keeps the slot (version 2; #1467's
version 1 records, with one process, read as every instance in slot 0). Its
renewals and later sign-ins run there. The shared profile is slot 0's, so
instances that have not moved, and every instance on a WebView without
`MULTI_PROFILE`, use slot 0. Each slot's process sets its own data directory,
keeps the full route and request admission and the service-worker coverage
above, refuses a request for another slot, leases routes from the main process
like slot 0, and deletes a removed instance's profile from its own directory
(deletion marks are per slot, and every slot is marked, since an unfinished
sign-in may have created the profile outside its home). Nothing else is shared
between slots except the app's normal storage. The shared core's
`abema_approval_profile` and `abema_approval_profile_removal` decide the slot,
the home and these steps. A sign-in whose record cannot be read uses the
shared profile in slot 0 without moving the instance, so it never creates a
second own profile outside an unread home. Slots still lease routes from the
main process's route engines, which hold one engine per conflict identity: a
foreground renewal's lease would retire a renewal job's job-bound engine for
that route, and two configurations sharing one WireGuard key pair refuse each
other. So renewals over one route also take turns, whatever their slots: the
readiness memo keys each renewal by its route's conflict identity, or its
configuration for a route without one (the system route has none), as well as
its slot. A pending reset of the shared profile (#893) runs at
the next interactive sign-in in slot 0.

Desktop ABEMA account renewal
([#969](https://github.com/altendky/tachiai/issues/969)) ports Android's
renewal operation, readiness retry loop, timer and renewal-job schedule to the
Electron main process (`apps/desktop/src/abema-account.ts`). Since #991 its
schedule and classification rules are the shared core's account schedules,
which Android also runs, called through the core's Node build: early attempts
15, 10 and 5 minutes before natural expiry (none before half the grant's
lifetime), then natural expiry and, after a retry-safe failure, two more 2 and
10 minutes apart; the timer's retries 30 seconds and 2 minutes after its
attempt; what each result means for the plan; and the readiness retry loop,
which relaunches a temporary failure or a cancellation the caller did not ask
for after 2, 5 and 15 seconds, within 90 seconds of the failure and while 20
seconds of the caller's deadline remain. A check that finds the grant expired
renews it first through that loop. One renewal per saved grant and route,
which callers join; a 90-second operation limit; the candidate must be ABEMA's
own email request's grant from a trusted `abema.tv` page, decode to a later
expiry, pass the profile and registered-email checks over ABEMA's route and
belong to the saved account (a different registered account asks the user to
choose it); then it replaces the grant atomically in the same `safeStorage`
store unless the grant, route or Forget changed first. Failures never delete
the grant: an expired one still shows **Reconnect needed**, and every
ambiguous result stays a temporary failure.

The mechanisms differ. Android's browser is a WebView in an unattached
Service; desktop's is a window that is never shown, holding a
`WebContentsView` in the instance's own persistent sign-in profile, with the
same request policy, route attachment and email observation as the sign-in
window, no bar, background throttling off and audio muted. The automatic
return is the same: the first trusted grant closes the browser at once; a
main-frame network or HTTP error, a region rejection, a TLS error, a lost
renderer or route, or a page that has not committed (Electron's main-frame
`did-navigate`, for Android's `onPageCommitVisible`) 30 seconds after it
started ends the attempt. The shared core's readiness memo allows one
renewal at a time per sign-in profile key (#1374). Android passes the
renewal's approval slot (`abema_approval_slot_key`,
[#1483](https://github.com/altendky/tachiai/issues/1483)): each slot's process
holds one browser, so renewals of instances in different slots run at the
same time, while renewals in one slot, including every instance still on the
shared profile, run one after another, and a manual approval holds its slot's
browser. Desktop profiles are per instance and desktop passes the instance as
the key, so it allows one renewal per instance, and a sign-in for that instance ends its renewal, which
the timer then postpones until the sign-in ends. Android's renewal job wakes a process
that is not running; desktop has no closed-app execution, so both the timer
and the job run in the main process while the app runs. The job's plan is
kept, as Android's job ledger keeps it, in an encrypted `safeStorage` file of
public scheduling metadata (`abema-renewal-jobs.bin`), so a restart continues
the plan without repeating spent attempts, and a plan that was running when
the app stopped is interrupted, as after Android's process death. Its
plaintext is the shared core's ledger document, Android's file byte for byte,
as base64 text because `safeStorage` encrypts text (#1374). The document
names each plan's renewal job for Android's `JobScheduler`; desktop gives a
plan a fresh schedule UUID and the lowest free job ID in the core's range
when its instance is first stored, and keeps both while the instance has a
plan. Desktop's former schema-1 JSON plaintext is migrated on its first read
with every plan unchanged; a former file that cannot be migrated is left as
it was. A failed
ledger read or write stops automatic renewal for that run of the app, as it
disables Android's jobs and timer; a check still renews. After natural expiry
the plan retries only a failure with transport evidence that ABEMA was
unavailable; Android classifies its route transport's evidence, while desktop
counts a renewal's profile or email request over the route failing before
ABEMA answered, and has no evidence when the hidden browser fails. As on
Android (#1553), a job joins only another caller's renewal still in flight
for the same grant and route, adopting the result it publishes; a remembered
result, or another renewal holding the profile, defers the plan. A renewal
uses ABEMA's single app route
rather than a captured job `Network`, so the timer and the job wait, 30
seconds at a time, while a sign-in holds the browser, the page has not
reported its routes or ABEMA instances ask for different ones; Android's job
waits for its network constraint instead. Desktop's renewal admission is
the core's (`abema_renewal_admission_apply`, #1553) keyed per instance, as
Android's coordinator and retry loop use it: it decides the saved grant's
facts in Android's order, joins a renewal in flight for the same grant and
route, replays a remembered result for the cooldown, lets the retry loop
relaunch a temporary failure, and waits while another renewal still holds
the instance's profile, on Electron's monotonic clock (`performance.now()`).
Desktop has no tentative publication for an observer to join and no
quarantined instance. Closing an Electron window is synchronous in main, so every
desktop renewal's cleanup is confirmed: Android's unconfirmed-cleanup result
and its closed-constant diagnostics are not ported, and desktop logs nothing
about a renewal. As Android's session does (also from the core), desktop
stops using a saved grant whose wall clock reads before the latest time it
was validated or accepted: a connected account then needs reconnection until
the clock passes that time again. A renewed grant keeps the account connected and My List's access
follows it, as Android's leases follow a direct same-account successor.

Android shows **Checking account connection…** and then **Renewing the
remembered ABEMA account…** on the provider page, Watch, Episodes and viewer
feeds while their readiness check runs. On desktop the check made when the
provider's settings open renews an expired grant first, as Android's readiness
check does before the account section mounts; while it renews, the provider
page shows Android's lines from before the section mounts (the core's
`account_actions_pending_text` and the renewal message) and hides the streams,
and the section's own **Reading…** and **Checking…** follow. Desktop reads the
saved grant in main before it renews, so it has no separate **Checking account
connection…** phase. As on Android, **Check connection** does not renew an
expired grant: the account needs reconnection
([#1245](https://github.com/altendky/tachiai/issues/1245)). Watch, an
Episodes page and an ABEMA feed's retry run the same readiness check, with
the renewing line, since desktop playback uses the saved grant
([#1856](https://github.com/altendky/tachiai/issues/1856)). My List does not
renew on access (Android's account access for catalogues joins or starts a
renewal): it reports reconnection until the timer, the account section or
one of those checks renews the grant.

Android pauses the ABEMA account while the app is in the background
(`setForeground`): the account reads **Paused**, a check in progress ends,
validation and My List access are dropped, and a sign-in handed to the
browser keeps waiting. On returning, the core's
`abema_account_foreground_action` decides between finishing a returned
sign-in, checking the account again and doing nothing during a sign-in or
Forget ([#1245](https://github.com/altendky/tachiai/issues/1245)). When the
sign-in page returns, the core's `abema_sign_in_return` verifies a captured
grant in the foreground and otherwise ends the sign-in at once with the
status unchanged ([#1249](https://github.com/altendky/tachiai/issues/1249)).

Desktop maps its own events onto the same ones (#1249). The user's rule is
that the app is in the background while its window is hidden or minimized; a
window that is only covered by others is not. The signals differ by mechanism.
In a browser tab `app-lifecycle.ts` uses the page's visibility
(`visibilitychange`), the only signal there, so a tab that the browser reports
hidden is in the background. In the desktop app it uses only the window state
main reports (`window-lifecycle.ts`), never the page's visibility: Chromium
reports a minimized or hidden window as a hidden page only on some platforms
and window managers (under X11 without a window manager a hidden window stayed
visible to the page), and on others also a fully covered one (macOS window
occlusion; Windows native occlusion, the `CalculateNativeWinOcclusion`
feature). On macOS Electron's `isVisible` and its window `show` and `hide`
events also follow occlusion, so main there uses the window being minimized or
the app being hidden (`app.isHidden`, as Command-H does) instead, read again
on AppKit's `NSApplicationDidHideNotification` and
`NSApplicationDidUnhideNotification` because the window's events can come
before the app counts itself hidden, or not at all
([#1292](https://github.com/altendky/tachiai/issues/1292)); a window hidden by
`BrowserWindow.hide` alone is not recognised there, which the app never does.
This macOS path has run only in the macOS CI tests. So that Chromium cannot
otherwise throttle the page or pause its media when the window is covered, the
app window sets `backgroundThrottling: false`: Electron then never marks the
page hidden, covering macOS and Windows occlusion alike with one per-window
setting. Disabling `CalculateNativeWinOcclusion` instead would apply to every
window of the process and only on Windows, leaving macOS. The page is
therefore not throttled while the window is hidden or minimized either;
playback stops then by the rule above, and the sign-in polls of the Twitch
account section pause on the same signal. The page passes that signal to
main's accounts through the account bridge. Android's sign-in browser takes
the app to the background; desktop's sign-in is a separate window, so main
treats the accounts as in the background while a sign-in window is open (the
core's `abema_account_in_foreground`), whether or not the page is shown. Main
counts each return to the foreground in the account's state; the shown
provider page asks for the check on each return, as Android's section checks
on resume. A grant verification that the background interrupts ends, and its
grant waits for **Finish connection**, as on Android (above).

Both re-read the account's status when its saved grant
expires (the core's `abema_account_expiry_wait_ms`); Android rechecks at
least every 5 minutes, because its timer counts uptime and stops while the
device sleeps, while desktop waits up to the longest Node timer.

The desktop app's **My List** in Find streams (#882) ports Android's read-only
collection adapter and its access rules (`AbemaCollectionAccountBinding`,
`AbemaAccountCollectionsCatalog`, `AbemaMyListProjection`). Android's catalog
proves access when Manage streams opens, through its shared account owner;
desktop has no separate Manage streams screen, so main reads the first page
after each successful validation of the saved account, which opening the
provider's settings starts, and keeps it for the first browse, as Android's
binding keeps its seed. Main sends Android's request with the saved bearer
over ABEMA's route through the instance's sign-in profile, as it sends the
account checks, and the page receives only entries and single-use
continuation tokens over the account bridge. Desktop browses Channels and My
List through an imported ABEMA route as well as System network; the browser
build still browses ABEMA only on System network and has no My List.

A Twitch instance with an imported route uses it on desktop
([#968](https://github.com/altendky/tachiai/issues/968)) as Android does
(`AndroidTwitchProviderCatalog`): its account's activation, polling,
validation and revocation, its Following, Live channels, search and link
lookup, and its playback all go over Twitch's route, with no System network
fallback. The page's requests reach Twitch's hosts through the app session's
route dispatcher like ABEMA's; the account waits for the route before its
first check, and each request is admitted over a binding to the instance's
route first (R4): it is refused, not sent, while the route does not carry
Twitch, and for good once the instance's routes change, after which the next
request binds again. Android binds each connection to the instance's route
instead. The Connection section shows **Connected ·** and the route's name,
as it shows **Connected · System network**. The browser build has no route
transport, so there an instance with only imported routes still reads "The
selected route is unavailable in this browser."; on desktop an instance with
no route asks "Choose a route to use this provider.", as Android does.

Deleting a Twitch instance on either platform clears its saved authorization
through Forget ([#924](https://github.com/altendky/tachiai/issues/924)).
Android invalidates the instance's catalog grant store at once, so a device
authorization, save or refresh still in flight cannot publish its grant, and
drops the store's cached admission summary. It revokes the instance's catalog
maintenance, so its refresh timer and connection requests stop admitting
without rereading the registry, and writes the cleared record as a tracked
Forget write on an IO worker. A failed clear is reported to the failure
diagnostics and its pending-clear marker keeps the record unreadable, as after
a failed Forget. As Forget does, Android sends no request and leaves the
record's Keystore key in place. On desktop the app page runs the instance's
Forget when it is deleted: it ends a pending activation, clears the record in
the private database and revokes the grant at Twitch over the instance's first
route: System network, or a saved route that still carries Twitch. Deleting the
only instance on a saved route moves Twitch off that route first, so its
revocation is refused rather than sent direct and the record is cleared
locally. A viewer already running with the deleted
instance's account keeps it until that viewer is released, and the account is
forgotten then.

The desktop and browser apps remember each pair's Timing offset
([#897](https://github.com/altendky/tachiai/issues/897)) with Android's
`PairOffsetIdentity` key (the same fields, length-prefixed encoding, canonical
A/B orientation and SHA-256), now derived by the shared model with Android's
playback kinds ([#991](https://github.com/altendky/tachiai/issues/991)). The
web formerly keyed an ABEMA broadcast slot as live; a record saved under that
former key moves to the shared key when the pair is next opened. They also share
Android's 64-pair limit, offset bound, enabled
state and correspondence. As on Android, a 65th pair, an out-of-range offset
or an unreadable record is refused, and nothing is reset or evicted. The store
differs by platform; each keeps the shared model's pair-offset document
([#991](https://github.com/altendky/tachiai/issues/991)) and saves through
its functions, so a full store holds 64 pairs with their largest evidence
([Q3](core-data-model.md#decisions-2026-12-03)). Android keeps it in its
Keystore-encrypted private store. Desktop keeps it in the main process
(`model-pair-offsets.bin`), encrypted with `safeStorage` with the same keyring
checks as saved routes, and the page reads or saves one pair's record at a
time through the preload. The browser app, without that bridge, keeps it in
its own IndexedDB database (`model-pairs`), encrypted with AES-GCM and an
origin-local nonextractable key as saved routes are. Their former schema-1
records migrate once, as saved routes do: the document is checked to read
back as itself and is written before the former record is deleted, and a
former record the model cannot migrate stays untouched and is refused. The
former web and desktop records refused a new pair once their JSON passed 64
KiB. That is origin storage, not an OS keystore: trusted
same-origin code can still use the key. A browser write replaces the record
only if no other tab changed it since it was read. A Twitch stream the web
app stores by login (`channel`) rather than Android's `broadcaster` id has a
different key, so records are not portable between platforms.

The web viewer applies a saved, toggled or retry offset with the core's
marked-alignment plan, as Android does, which can split a movement across
both feeds (#973). As on Android, a restore holds both feeds while Play stays
requested, and the feed that completes the pair starts only after the saved
offset is loaded and restored. A feed counts as ready, as Media3's
`STATE_READY` does on Android, once its media element can play
(`HAVE_FUTURE_DATA`) and is not seeking; a feed in a provider frame uses
the frame's reported state. A replay's Retry resumes its previous
position by the same rule: the web viewer seeks once the reloaded feed is
ready, after the player's own start seek, and fails the Retry if it is not
ready within 10 seconds, where Android seeks a reloaded replay before it
prepares and waits until it is ready there (#939). A retried live feed
starts at its live point on both (#1308). After a feed retry the
web viewer reapplies the
last playing relationship, else the saved seconds offset, as Android does
without consistent timestamps. It samples a live feed's distance behind its window
end, since its observations carry no continuous live offset, and it has no
playback-speed or advertisement check. The web viewer has no timeline
evidence, so it never creates a
correspondence or restores marked timestamps: a Mark's alignment is saved as
the seconds offset alone, as an Advance is. Android's Offset state
description is exposed as `aria-description`.

Both platforms recover a settled, enabled offset after a feed moved on its own
with the shared core's deviation guard (`pair_offset_deviation_apply`, #973),
restore it through the same marked alignment and show "Alignment restored
after a feed moved on its own; it remains an estimate." The guard's inputs
differ. The web samples both feeds whenever a player reports a change
(`timeupdate` and similar events, a few times a second while playing), where
Android samples on its viewer poll. A browser live feed reports only its
distance behind its window end, never a continuous live offset, so the web
always applies the 10 s threshold to a live feed; a replay's position is
exact on both. The web reports no advertisements, so a feed is never
excluded for one. Its playback intent revision is the viewer's play
generation (every Play, Pause and timing hold), and its settlement revision
counts each finished Timing adjustment and transport move, standing in for
Android's playback intent and timing settlement revisions. Android stops the
guard while its activity is in the background and playback is held. The
app's viewer on the web and desktop stops in the background as Android's does
([#1249](https://github.com/altendky/tachiai/issues/1249)), so its guard stops
with it. The web does not log the recovery, where Android logs
`timing=OFFSET_RECOVERY`.

Timing's Advance and Mark (#973) take their plans, the marks and the Mark
line from the shared core on both platforms (`relative_nudge_plan`,
`marked_alignment_plan`, `event_marks_apply`, `event_mark_notice`), and each
step is the core's `timing_step_next` (#1377). The mechanisms differ. The web
seeks each target through its player's relative seek from where the feed is,
as it does for a move, where Android seeks each Media3 player to its window
target. Both then poll the held feeds with the core's settle steps and play
again, if both feeds were playing, through the core's
`transaction_resume_next` with each target's proof and the untouched feed's
buffered continuation (#1328). A browser feed reports no
timeline evidence, so its marks carry no continuity witness. A step that
needs more recorded history than a live feed holds builds the delay on both
(#618, [above](#android-phone-and-tv)). Without an advertisement signal a
mark or step on the web is never refused for an advertisement. Android's Mark state descriptions are exposed as
`aria-description`, and its selected Mark as `aria-pressed`.

Every desktop build runs WireGuard, HTTP CONNECT and SOCKS5 in the pure-Go
route-sidecar. Linux, macOS and Windows builds also ship route-sidecar-native, linked
with the same pinned OpenVPN3 and OpenConnect sources and patches as Android
(Linux in a pinned glibc 2.28 container, macOS for macOS 12 and newer, Windows
cross-built with a pinned llvm-mingw);
OpenConnect and its GnuTLS chain are replaceable shared libraries beside it,
as on Android they are separate `.so` files. Linux passes credentials to
OpenConnect as sealed memory files like Android; macOS and Windows, without
them, through the adapter's locked memory (patch 0012). On Windows the packets
use an owner-only message-mode pipe instead of a datagram socket pair.
OpenConnect reports the real client OS to the gateway (`linux-64`,
`mac-intel`, `win`) where Android reports `android`, and desktop OpenVPN
reports no gateway hardware address, as Android's does not. A build without
the native sidecar refuses OpenVPN and OpenConnect at import
([UX-016](ux-variations.md), #862).

Desktop installers (electron-builder: NSIS on Windows, DMG on macOS, and on
Linux an AppImage, a deb and an rpm) are published in the same `prerelease-N` GitHub releases as the
Android APK, built from the same commit with the same `0.1.0-pre.N` version.
They are not signed yet; macOS builds carry only an ad hoc signature. Packaged
builds bundle the interface build and the route processes as resources and
turn off Electron's Node entry points (fuses). Update checks run only when the
user chooses **Check for updates** ([UX-015](ux-variations.md)). The main
process reads electron-updater metadata from the newest release, on the
system network rather than a provider route, and on Windows and in the
AppImage downloads and installs the update. macOS opens the release page
instead, because it installs updates only into a signed app. The deb and rpm
subscribe the system to Tachiai's signed APT and DNF repository on GitHub
Pages, which `main` rebuilds from each newest pre-release, so their updates
come from the system's package manager and the app only reports a newer
version ([#873](https://github.com/altendky/tachiai/issues/873)). Android has
no in-app update; it updates by installing a newer APK. An installed desktop
build refuses to start without Chromium's sandbox, so the AppImage does not
start where user namespaces are restricted, as on Ubuntu 24.04 and newer (user
decision, 2026-11-30; [#865](https://github.com/altendky/tachiai/issues/865)),
and its message recommends the deb or rpm. The deb and rpm install an AppArmor
profile that allows only the installed app to create user namespaces, so the
sandbox works there.

[media-session]: https://github.com/altendky/tachiai/blob/d60ce4a3485305ae4681d8dca6b33cd8e48bb449/apps/android/app/src/main/kotlin/net/fstab/tachiai/feature/presentation/PrototypeActivity.kt#L888-L900
[manifest]: https://github.com/altendky/tachiai/blob/d60ce4a3485305ae4681d8dca6b33cd8e48bb449/apps/android/app/src/main/AndroidManifest.xml#L9-L33
[detection]: https://github.com/altendky/tachiai/blob/d60ce4a3485305ae4681d8dca6b33cd8e48bb449/apps/android/app/src/main/kotlin/net/fstab/tachiai/feature/presentation/TelevisionPresentation.kt#L23-L26

### ABEMA account playback on desktop

Desktop plays ABEMA with the saved account as Android does
([#1856](https://github.com/altendky/tachiai/issues/1856)): live channels,
broadcast slots and episodes. The user approved on 2026-12-20, on #1856, that
the app page and ABEMA's provider frame may hold the account's user ID, the
bearer's device ID and a media token for each feed, in memory and only for
playback. The bearer stays in the Electron main process
(`apps/desktop/src/abema-playback-account.ts`), which makes every request that
needs it over ABEMA's route, as the account section's checks are made, and
hands the page only an opaque lease for the feed with those three values.
Nothing of them is stored or logged; the page passes them only to ABEMA's own
playback requests, as it passes a guest's.

The rules are the shared core's, run in main through its Node build. Before
the viewer opens, Watch runs Android's readiness for each selected ABEMA
instance whose route walk chose a route: an expired account is renewed first,
with **Renewing the remembered ABEMA account…** on the picker, and one that is
not ready stops Watch with the core's readiness message
(`abema_account_readiness_text`, through `abema_readiness_screen`). A feed's
retry runs it too, with **Checking account connection…** and the renewing line
in the feed's pane, and a failure shows the readiness message there
(`ABEMA_ACCOUNT_UNAVAILABLE`). Each feed then validates the account
(`abema_playback_account_start`, the profile and email checks of
`abema_viewer_checks`), takes the bearer's device (`abema_bearer_device_id`)
and asks for its media token with the bearer; a failed account fails the feed
(`abema_account_feed_failure`) and never plays as a guest. An episode's
program is read with the bearer, and main passes that answer to the page and
its worker, which read the account's eligibility and stream choice from it as
they do a guest's. It holds no credential and is neither stored nor logged; the
user approved passing it on 2026-12-20 ([#1856](https://github.com/altendky/tachiai/issues/1856#issuecomment-7893860825)). A broadcast slot reads the account's profile
again for its subscriptions (`abema_subscription_profile`,
`abema_slot_account_start`), is read with the bearer and planned with them
(`abema_account_slot_plan`, the slot rules of `abema_bootstrap_slot` without
its page), and its source mode is selected (`abema_slot_authority_select`);
a catch-up ends with its Premium (`abema_slot_available_until`). The page's
provider runtime then prepares the source and license as it does a guest's.

While a feed plays, main checks its lease every 5 seconds
(`authorization_poll_ms`): the saved account must still be the one the feed
holds, or a renewal's same-account successor, usable by the clock
(`abema_account_wall_usable`), and a slot's Premium must still hold
(`abema_slot_authority_check`). Forget, another sign-in, the expiry or a lapsed
Premium ends the lease, and the feed fails with Android's account message.
Desktop renews the saved account only while the app is open, so an account
that expired while it was closed shows the renewing line at Watch more often
than on Android (UX-040).
A feed's lease ends with its attempt, and a page that reloads or closes drops
its leases.

Behind the scenes, an airing slot plays through the existing legacy channel
path with the account (the guest's channel list and channel selection),
where Android's page reads ABEMA's modern channel context with the account.
What plays and what the user sees are the same. Desktop's route walk still
does not read the account on each route it tries (see
[Route engine on web and desktop](#route-engine-on-web-and-desktop)); the
feed's own validation reads it on the route the walk chose.
