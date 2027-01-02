# Security and privacy

Tachiai loads authenticated third-party pages and therefore handles sensitive
browser state even though it does not operate an account service.

The [connection importer](connection-import.md) separately handles
user-exported WireGuard keys, inline OpenVPN/OpenConnect certificates/private keys and
optional proxy credentials. It uses a
distinct encrypted no-backup record, explicit preview/save and bounded file
reads; it does not collect Proton account passwords, copy browser state or
activate a network route by importing or saving. The subsequently requested
[native transports](source-network-routing.md#subsequent-native-transport-implementation)
connect only at Open viewer: authenticated loopback CONNECT, explicit native
factories and a process-scoped proxy for cached ABEMA's unchanged Chromium
requests. WireGuard uses upstream netstack without an OS VPN takeover. Normal
TLS, reviewed destinations, no fallback and teardown guards remain mandatory.
OpenConnect uses an explicit CA and certificate-only HTTPS authentication;
redirects, forms/browser authentication and scripts are rejected. Sealed anonymous
credential FDs are read directly inside the patched library without plaintext
disk files. Temporary PEM read buffers are wiped; all upstream heap copies are
not proven wiped. Runtime cookies are never persisted.
Its limits and executed device verification are recorded
there rather than inferred from the earlier provider-grant experiments.
Provider default routes use a separate encrypted metadata slot: profile IDs and
display names, never copied keys/credentials. Conflicting earlier stream/feed
route settings require explicit review; unsupported or failed routes stop before provider
preparation instead of falling back to the system network.

The playback, ABEMA guest and approval-browser processes lease WireGuard routes
from the ordinary process over a non-exported, same-UID Binder service
([#275](https://github.com/altendky/tachiai/issues/275)). Route configuration
never crosses Binder: the request names the saved profile only by its route
configuration digest, and the owner re-reads that profile from its own store.
Allowed hosts are derived by the owner from a closed purpose name, never sent by
the client. Only the lease's random loopback proxy credentials cross, once, in
a strictly validated RAM-only message. A renewal job's request from the approval
process (#275 stage 5) also carries the job's Android `Network` and its
deadline, at most 90 seconds ahead. The owner uses them only to start a device
bound to that `Network` when none is held for the key; otherwise the job joins
the held device, whose outer traffic uses the default network. Destination
traffic still goes only through the tunnel. An ordinary lease retires a
job-bound device rather than adopting it. Owner death or unconfirmed cleanup
fails the route with no System or direct fallback, and TLS and entitlement
checks are unchanged.

## Route transfer — #2041

[Sending a route to another device](route-transfer.md) lets a route
configuration leave a device, only on the user's explicit Send to another
device and only to a Receive open on another device on the same local network. It
travels sealed (SPAKE2 with the one-time code, then ChaCha20-Poly1305) and is
dropped on the sender once sent; the receiver shows it only in the import
preview and keeps it only if the user saves it. Android listens only while its
Receive panel is open, asks for Android 17's local network permission then,
and asks for the camera only for Scan QR code. The iPhone, iPad and Apple TV
apps listen and advertise only while their Receive page is open; iOS asks for
local network access itself when first needed, and the iPhone and iPad ask
for the camera only for Scan QR code. The code, the QR text, the
configuration and the connection's bytes are never logged or kept.

## Android renewal scheduling metadata

The [expiry-based job](source-network-routing.md#expiry-based-android-renewal-job)
adds one intentional public-metadata AtomicFile under `noBackupFilesDir`:
`abema-renewal-jobs-v1.bin`, with only its `.bak`/`.new` atomic-write siblings.
Its maximum input is 16 KiB and its versioned decoder validates at most 16 entries,
opaque UUIDs, reserved job IDs, public generation/acceptance/expiry times, due
times, finite attempt counts and closed dispositions. It stores no account
identity, grant, cookie, password, owner proof, route configuration, Network or
diagnostic. It adds no cryptographic key or secret-store slot. Credential records
retain their existing encryption and adoption/revocation boundaries.

Consumption is durably recorded before provider activation. An interrupted
RUNNING record becomes deferred after process restart; unreadable/corrupt metadata
disables automatic dispatch rather than clearing the record. Public metadata is
not authorization: execution still rechecks protected account/source ownership,
entitlement and the originally supplied Network. Backup remains disabled.

Renewal preservation observations strictly decode this public file and report its
changes under the separate RENEWAL_SCHEDULE family. Its expected bookkeeping
changes do not relax exact private account/route/configuration preservation;
unknown files, lookalikes and oversized records retain their existing guards.

## Normal playback lifetime — 2026-10-17

The user requested removal of the primary viewer's experimental five-minute
session cutoff. Normal playback uses continuous foreground ownership rather than
a fixed observation window. Historical probes and bounded tests retain their
explicit limits. Preparation, IPC and individual network operations still have
finite deadlines; an acquired continuous ABEMA playback lease remains subject
to provider grant expiry, selected-account/route ownership and revocation.
Provider replay availability deadlines remain independently enforced after the
initial helper exchange. This changes local session duration, not entitlement,
DRM exchange/renewal, TLS policy or media-origin approvals.

## Provider text translation — #643

The user decided on 2026-11-22 to translate provider-supplied text for display
([#643](https://github.com/altendky/tachiai/issues/643)). Android uses ML Kit
on the device:

- Provider titles, group names and schedule titles are translated on the device.
  Text is not sent to a translation service.
- Nothing runs while every provider's **Translate provider text** switch is
  off; each is off by default
  ([#765](https://github.com/altendky/tachiai/issues/765) replaced the former
  global switch). Turning one on
  allows a one-time model download from Google (`dl.google.com`), about 30 MB
  per source language, through Android's DownloadManager on the system network.
  Provider routes are not used for it.
- ML Kit's [data disclosure](https://developers.google.com/ml-kit/android-data-disclosure)
  lists diagnostics it collects: device and app information, per-installation
  identifiers, latency, input and output sizes, the configured language pair and
  identified languages. It does not list the text. Its startup provider is
  removed, so ML Kit is not initialized until translation is on. Reading the
  linked libraries (ML Kit common 18.11.0, translate 17.0.3, language ID 17.0.6)
  for [#751](https://github.com/altendky/tachiai/issues/751) found three ways
  data leaves the app:
  - **`FIREBASE_ML_SDK` events** go through Google's datatransport to its
    Firelog backend. The manifest removes that backend's registration, so
    datatransport refuses each event before storing it. None is saved or
    uploaded.
  - **Google Play services telemetry** (API `mlkit:natural_language`): after a
    translation or language identification, a record with a method code,
    status and timings is handed to Play services, if installed.
  - **Firebase Installations and Remote Config requests** fetch translation
    rule updates. They carry a Firebase installation ID, the app ID, package
    and signing-certificate hash, app version, country, language, Android
    version and time zone.

  ML Kit has no supported switch for the last two; they are deferred to
  [#755](https://github.com/altendky/tachiai/issues/755). No network capture
  has confirmed what any of them sends.
- Translations are cached in memory only, keyed by source text and language
  pair, with no provider identity or account data. Tachiai never logs them.
  ML Kit's native translator writes the source text and its translation to the
  device's logcat at I and D levels, and has no supported switch to stop it. On
  2026-11-26 the user accepted this
  ([#751](https://github.com/altendky/tachiai/issues/751), see
  [protected media](#protected-media-handling--clarified-2026-11-23)).
  Replacing ML Kit is a later consideration in
  [#754](https://github.com/altendky/tachiai/issues/754).
- The stored preference holds only per-instance switches and Source language
  choices, in its own encrypted no-backup record. Removing a provider instance
  removes its values.
- Search, matching, saved items and identities keep the original text.

The iPhone uses the shared core's Bergamot translator with Firefox's models
([#1751](https://github.com/altendky/tachiai/issues/1751)), with the same
switches, defaults and stored record:

- Nothing is fetched while every provider's switch is off. Turning one on
  allows the models list to be read from Mozilla
  (`firefox.settings.services.mozilla.com`, again after a week) and a one-time
  download of each source language's models
  (`firefox-settings-attachments.cdn.mozilla.net`), tens of MB each, over the
  system network. Provider routes are not used for it, no cookie is sent or
  kept, and no redirect is followed. These requests carry no provider text;
  the models list is the same for every user, and each file is chosen by its
  language pair, which Mozilla's servers can see. The core checks each file's
  sizes and SHA-256 before it is used.
- The models are stored in the app's Application Support, outside backups. The
  translator and the language identification run in the app's process; neither
  sends anything. Translations are cached in memory only, as on Android.
- Debug builds log bare model states (a list or model fetched or failed);
  release builds log nothing about translation. No build logs a text, a
  translation, a language pair or an address.

For text in video, the iPhone is to use the core's PaddleOCR recognizer
([#1751](https://github.com/altendky/tachiai/issues/1751)); so far only a
Debug-only speed check on synthetic captions uses it:

- Its two models, the text finder and the reader, about 21 MB together and
  the same for every user, are downloaded once from ModelScope
  (`www.modelscope.cn`, RapidAI's RapidOCR repository at the pinned tag
  `v3.4.0`) over the system network, only while Translate text in video is
  on (or when the Debug speed check is launched), with no cookie sent or
  kept. ModelScope answers with one redirect to a signed, time-limited
  address on its download CDN (`cdn-lfs-cn-1.modelscope.cn`); the core allows
  exactly that redirect, from a model's own address to an `https` address on
  a `cdn-<name>.modelscope.cn` host, and refuses every other one. Only the
  model downloader's own session follows it: the translator and every other
  download, the app's shared no-redirect delegate and its transport settings
  are unchanged and keep refusing redirects. The redirect address carries a
  key and is never logged or kept. The core checks each file's size and
  SHA-256, built into the app, before it is used, so a model changes only
  with an app update. The user approved this origin and its CDN, with the
  checksums built in, on [2026-12-18](https://github.com/altendky/tachiai/issues/1751#issuecomment-7852852373).
- The models are stored in Application Support, outside backups. Recognition
  runs in the app's process on frames in memory; frames, crops and recognized
  text are not stored, logged or sent. ONNX Runtime's own logging and
  telemetry are off.
- Debug builds log bare model states and the speed check's numbers, never a
  text or an address.

ML Kit's usage terms limit TV use and ask for attribution. See
[open questions](open-questions.md#product).

## Text in the video — #664

Translating text in the video picture
([#664](https://github.com/altendky/tachiai/issues/664)) is transient
on-device processing during playback, allowed by the
[protected-media rule](#protected-media-handling--clarified-2026-11-23)
without a separate exception:

- **Off by default.** It runs only for the main feed when the provider's
  Translate text in video default or the viewer's temporary override is on.
  ML Kit text recognition is created only then.
- **Frames.** About every 2 s the main feed's displayed picture is copied from
  its `TextureView` into one reused in-memory bitmap of at most 960 × 540. The
  bitmap is read for a coarse luminance grid and by ML Kit's bundled Japanese
  text recognizer (`com.google.mlkit:text-recognition-japanese`) on the device.
  It is recycled when translation stops for that feed or the stream closes. No
  frame is written to disk, encoded, shared or sent.
- **Higher-resolution frames** of up to 1920 px wide are captured the same way,
  only while a steady name's small printed reading is sought. Small enlarged
  crops above the name are read and recycled at once. The larger frame is
  released when no reading is sought, when translation stops or when the
  stream closes.
- **Recognized text, translations and romanized name readings** are held in
  memory to show chips. Text is translated with the on-device translator, and
  readings and glossary forms are applied locally. They are cleared with the frame;
  the translation cache for them is a separate 128-entry in-memory cache.
- **Shipped rikishi names** ([#1752](https://github.com/altendky/tachiai/issues/1752)).
  The glossary's names come from a names-only copy of the Japan Sumo
  Association's banzuke built into the app: per rikishi only the JSA's
  rikishi id, the kanji shikona, its kana reading and the official romaji,
  per basho (user decision 2026-12-16). No other JSA content (pages,
  photos, profiles, records, ranks or stables) is stored or shipped. The copy
  is refreshed by a developer tool (`tools/jsa-names`) that fetches the
  public English banzuke and profile pages sequentially, at least a second
  apart, with a generic User-Agent and no account or cookies, and caches only
  the parsed names.
- **Checking for a new names list**
  ([#1752](https://github.com/altendky/tachiai/issues/1752#issuecomment-7776082932),
  user decision 2026-12-16). While the app runs, Android, the iPhone
  ([#1796](https://github.com/altendky/tachiai/issues/1796)) and the desktop
  app ([#1906](https://github.com/altendky/tachiai/issues/1906)) check the same
  public JSA pages themselves about once a day: the six English banzuke requests,
  then profile pages only for new or renamed rikishi, at most 120 per check.
  Requests go directly over the device's normal network to
  `https://www.sumo.or.jp`, not through a provider route, one at a time at
  least 1.5 s apart, with the core's generic User-Agent (no app, device,
  account or personal details), no cookies (with a process-wide cookie
  handler installed, Android makes no request; the iPhone's requests have no
  cookie storage, and the desktop's use a session of their own without
  cookies or credentials), no redirects or caches, small timeouts and at most 1 MiB per answer. Answers are read only by
  the core's parsers in memory; pages are never stored or logged. Only the
  names-only lists (rikishi id, kanji, kana, official romaji, basho) are
  stored, in the app's no-backup storage (on the iPhone, Application Support
  excluded from backups; on desktop, the system's cache directory), for at most the two most recent
  basho. The check's time and failure count are stored beside them. A failed
  check is quiet and backs off from 1 h to a day. Debug builds log only the
  check's result, request count and duration; never URLs, names or answers.
- **Logs** under `TachiaiFrameText` hold only numbers and states: capture,
  recognition and translation milliseconds, block counts, the sampling interval,
  the running state, reset causes, name-pairing geometry (counts, overlap and
  gap ratios in thousandths, pixel heights) and, for each discontinuity or position jump, the
  Media3 reason, period indexes and stream positions and deltas in
  milliseconds. Failures are logged without exception text. ML Kit's native
  translator writes recognized text and its translations to the device's
  logcat ([Provider text translation](#provider-text-translation--643)). The
  user accepted this on 2026-11-26 as the only exception to the protected-media
  rule's "not logged" condition
  ([#751](https://github.com/altendky/tachiai/issues/751)).
- **Unreadable frames.** A feed decoded through a secure path (for example a
  future Widevine feed) is reported as unavailable for this feed. Tachiai does
  not change surfaces, decoders or DRM to read it.
- **Settings.** The stored preference adds only the instance IDs whose default
  is on, in the same encrypted no-backup record.
- **ML Kit diagnostics.** Per ML Kit's
  [data disclosure](https://developers.google.com/ml-kit/android-data-disclosure),
  recognition, like translation, reports device and app information,
  per-installation identifiers, latency, API configuration such as image
  format and resolution, input and output sizes, event types and error codes.
  It does not list images or text. The setting's help says so. Recognition
  sends these as `FIREBASE_ML_SDK` events, which datatransport refuses without
  storing them, as for translation. Translation's other channels are described
  under [Provider text translation](#provider-text-translation--643). No network
  capture has confirmed what ML Kit sends.

## Twitch live low latency — 2026-11-22

On 2026-11-22 the user approved Twitch low latency for native live playback:

- **The request flag.** Live HLS requests ask for Twitch's low-latency playlists
  with the undocumented `fast_bread=true` usher parameter, as Twitch's web player
  does. Replay requests are unchanged.
- **Prefetch hints.** The Twitch adapter turns the playlist's trailing
  `#EXT-X-TWITCH-PREFETCH` hints into ordinary segments. Those are segments still
  being produced, so the player fetches them early. The segments come from the
  same allowlisted media hosts and go through the same bounded transport. A
  playlist of any other shape is left unchanged.
- **Live target.** The player targets 6 s behind the live edge, adjusting speed
  by at most 3 %.

There is still no ad suppression, integrity identity or proxy behavior, and ads
play as delivered.

## Live rewind buffer — 2026-11-21

On 2026-11-20 the user approved an app-owned rewind buffer for live feeds, so a
feed can be held further behind live than the provider's window
([#568](https://github.com/altendky/tachiai/issues/568)). On 2026-11-21 the user
confirmed it is an in-memory cache, does not need to stay encrypted, and keeps
2 minutes beyond the provider's window.

What is retained:

- **Scope.** Each live ABEMA DASH feed and, since 2026-11-25, each live Twitch
  HLS feed: the user decided the buffer is general across providers, with only
  the recorder provider specific
  ([#618](https://github.com/altendky/tachiai/issues/618)). Replays are not
  included.
- **Content.** The media bytes this feed's player fetched, plus segments of the
  rendition the player is using that the cache fetches before they leave the
  provider's window: 30 s before, or for a short window (Twitch's ~30 s) once
  a segment is a quarter of the window old. At most two recordings run at a
  time, and an HLS media sequence already recorded in any rendition is not
  recorded again. Every request goes through the same bounded, allowlisted,
  budgeted transport as the player.
  - A background recording that is refused or fails only narrows the window. It
    is not reported as the feed's failure; the playback budget is the exception.
    A segment that has left the manifest while its recording waited is not
    requested at all. Before this, such a refusal latched `MEDIA_BLOCKED` on a
    healthy feed, which then labeled its next failure and blocked automatic
    recovery.
  - Bytes are kept exactly as fetched: encrypted where the provider encrypts.
  - No decryption, key handling, license exchange or DRM-session change is
    added. The one-exchange license gate is unchanged.
- **Where.** Android shared memory outside the Java heap, mapped read-only for
  playback. Nothing is written to disk or app storage, exported, shared, logged,
  or included in diagnostics or crash reports.
- **How much and how long.** On 2026-11-25 the user replaced the fixed size
  with a floor plus growth, up to a cap
  ([#618](https://github.com/altendky/tachiai/issues/618)):
  - **Floor.** The provider's window plus 2 minutes, as before.
  - **Growth.** While the feed is held or offset further behind live, the
    buffer covers its current distance behind live plus 30 s. The size is
    recomputed on every manifest refresh and shrinks, oldest first, as soon as
    the delay drops.
  - **Cap.** A 6:00 delay (the buffer reaching 6:30 behind the newest media) or
    256 MB per feed, whichever comes first, evicting the oldest first. A delay
    request past 6:00 is refused.
  - **Start.** The provider's window already behind the starting point is
    recorded too, so history begins at about the full window.
  - It is discarded with the feed's player: on Stop, background, retry, failure
    and session end.
- **Manifest continuity.** The bounded manifest normalizer keeps timeline
  entries and periods the provider dropped, but only while the rendition in use
  has them cached. It widens the window to match, and the declared-media
  allowlist admits only those retained segments. While the feed plays older
  than the provider's window (or within 10 s of its start), adaptive selection
  stays on the recorded rendition
  ([#711](https://github.com/altendky/tachiai/issues/711)), so the player never
  asks for an older segment of a rendition that was not recorded.
- **Playlist continuity (Twitch).** The HLS recorder keeps segments Twitch
  dropped from a live media playlist in the playlist the player reads, with
  their original duration, date and discontinuity, only while their bodies are
  cached and contiguous with the provider's window. Only segments a playlist
  declared are kept or recorded, from the same allowlisted Twitch media hosts
  through the same bounded transport. Twitch segments are unencrypted and kept
  as fetched. The low-latency prefetch hints at the live edge are unchanged. A
  segment recorded in another rendition of the same feed stands in when the
  rendition in use has none, so an adaptive switch while held stays inside the
  recorded history. Recording follows the rendition whose playlist the player
  refreshes, and reads from the buffer are not counted as network bandwidth, so
  adaptive selection is not pushed toward an unrecorded rendition. Playlists of
  any other shape are left unchanged.
- **Web and desktop.** Since
  [#974](https://github.com/altendky/tachiai/issues/974), a live Twitch feed's
  buffer is byte arrays in the viewer page's own memory (the renderer's, on
  desktop), with the same limits and rules from the shared core. The player's
  media transport serves held segments from it and records through the same
  admitted, bounded Twitch media requests as the player's own; no new host is
  contacted. Nothing of it is written to storage (no IndexedDB, Cache Storage
  or file), exported, shared or logged, and it is dropped with the feed's
  player. A live ABEMA channel's or broadcast slot's buffer, since #974's
  second step, is in its provider frame's memory, beside its player: its
  segments as fetched and still encrypted, served to that player and
  recorded through the same admitted, bounded ABEMA media requests as its
  own, with the license path and its one exchange unchanged. Tachiai's code
  never decrypts them; only the frame's own CDM does, in playback. To run
  the buffer's rules on the core, and its channel-not-airing check (#1553),
  whose answer alone goes to the app, that frame's page allows WebAssembly
  (`'wasm-unsafe-eval'` in its content security policy) and loads the core
  from its own origin before any provider code runs; the desktop app serves
  that origin the core's files.
- **iPhone and iPad.** The buffer of a live Twitch feed, and since
  [#1745](https://github.com/altendky/tachiai/issues/1745) of a live ABEMA
  channel, is in the app's own memory, with the same limits or a quarter of the memory iOS still grants the
  app, if that is less. AVPlayer reads it from a server inside the app
  ([#1630](https://github.com/altendky/tachiai/issues/1630)) that listens on
  127.0.0.1 only and answers only requests under a random 256-bit path, which it
  never logs, so other apps cannot read it. App Transport Security allows plain
  HTTP to local addresses for this (`NSAllowsLocalNetworking`). The gateway's
  own requests to the provider are HTTPS only, admitted one by one and never
  redirected. AVPlayer is given no address of the provider's: each playlist is
  written anew from the tags the core knows, and one with any other address left
  in it ends the feed. So does a Twitch playlist that asks for a key. The gateway
  closes with the player. A replay goes through it as well, and nothing of it is
  kept ([#1623](https://github.com/altendky/tachiai/issues/1623)).

  The gateway also passes the AES-128 keys of ABEMA's episodes
  ([#1646](https://github.com/altendky/tachiai/issues/1646)). On 2026-12-13 the
  user approved that for ABEMA's encrypted HLS on iPhone, in memory and only
  while playing ([#1641](https://github.com/altendky/tachiai/issues/1641)). An
  episode's playlists and segments are asked for only on the host of the
  playlist ABEMA's own code chose, and its keys only there or on
  [ABEMA's license server](media-origin-approvals.md#iphone-episode-keys). A key is asked for
  through the feed's route each time AVPlayer asks, handed on and dropped: it is
  not stored, cached, counted or logged, and nothing is derived from it. Every
  other scheme, FairPlay among them, ends the feed.

  ABEMA's live channels and broadcast slots are DASH with `cenc` Clear Key
  protection, which AVPlayer plays neither of. The gateway serves them as HLS
  and decrypts their segments in memory
  ([#1733](https://github.com/altendky/tachiai/issues/1733),
  [#1747](https://github.com/altendky/tachiai/issues/1747));
  see [ABEMA live channels on iPhone](#abema-live-channels-on-iphone--2026-12-15).
  A live channel's segments are kept in memory for rewinding, as fetched and
  still encrypted, and decrypted only when served
  ([#1745](https://github.com/altendky/tachiai/issues/1745)); a broadcast
  slot's are not kept.

## ABEMA sign-in on iPhone and iPad — 2026-12-16

On 2026-12-16 the user approved how the iPhone and iPad app signs in to an
ABEMA account ([#1777](https://github.com/altendky/tachiai/issues/1777)),
chosen over waiting and over a device code on both platforms. The visible flow
is Android's: ABEMA's own account page, where the user signs in by email, and
the account Android's approval browser keeps. `WKWebView` cannot read a
request's headers, so an app-owned WebExtension observes the one request that
carries the account's grant, within these limits:

- **No page access.** The extension has no content scripts and injects nothing
  into ABEMA's pages, including the sign-in page. It only observes request
  headers. The app adds no script and no message handler to the page, and
  declares nothing externally connectable, so no script in the page can reach
  the extension or the app.
- **Narrow scope.** Its listener observes only the core's pattern of ABEMA's
  email-registration request (`abema_email_request_pattern`), and it reads only
  that request's `Authorization` values. WebKit gives an extension a page's
  request only when it may also access the page, so on 2026-12-16 the user
  also allowed host permission for `abema.tv`'s pages
  (`abema_email_page_pattern`), the page the app already trusts
  ([decision](https://github.com/altendky/tachiai/issues/1777#issuecomment-7792379534)).
  It has no scripting permission, so it still cannot read or change a page.
  It is unloaded when the sign-in page closes: on Return to Tachiai, Cancel,
  the deadline, or a failure.
- **One-way.** The request's URL, method and `Authorization` values go to the
  app over the extension's native messaging. Nothing goes from the app to the
  extension or the page. The app keeps a grant only when the page showing is
  ABEMA's account page (`abema_approval_trusted_email_page`) and the core reads
  one bearer of the account the URL names; the latest replaces any earlier one,
  as on Android.
- **Same grant as Android.** It is verified with ABEMA's profile and email
  checks over the instance's route, as on Android, and stored as the shared
  model's grant record in the app's encrypted records (Keychain key for this
  device only, usable after the first unlock). The page keeps ABEMA's login in
  the instance's own `WKWebsiteDataStore`. Neither is logged, exported or sent
  elsewhere; the device's log names only request steps, HTTP statuses,
  failure categories and the sign-in's steps, by fixed names.
- **Credentials.** Tachiai never sees or collects the password or the emailed
  code; the user types them into ABEMA's page.
- **Page rules.** The page uses the instance's route as its data store's
  proxy and ABEMA's real user agent. A content rule list blocks every load but
  the core's approval filters (`abema_approval_resource_filters`), and the
  navigation delegate applies the core's request rule to every page and frame.
  Downloads, other windows, camera and microphone are refused, and TLS errors
  are not bypassed.
- **Older iOS.** iOS versions before 18.4 cannot run the extension, so ABEMA
  sign-in is not offered there. This visible difference comes from the
  platform (UX-038); ABEMA's free content still plays.

Automatic renewal ([#1777](https://github.com/altendky/tachiai/issues/1777))
opens ABEMA's account page out of sight with the same extension, permissions
and data store as sign-in, and no new page access.

## ABEMA TV session cookie — 2026-12-26

ABEMA's TV sign-in returns a bearer that lasts under a day, with no refresh
token, and sets an `HttpOnly` `user_session` cookie that renews it
([#1989](https://github.com/altendky/tachiai/issues/1989)). On 2026-12-26 the
user decided that a TV may keep that cookie, within these limits:

- **Kept with the account.** The cookie and the bearer's device ID are saved in
  the shared model's grant record (its `deviceSession`, [data
  model](core-data-model.md#abema-grant)), in the saved account's protected
  storage on that TV, and are written in one replacement with the bearer they
  renew. Forget and an email sign-in remove them with the account.
- **Sent once per renewal.** They leave storage only for the renewal request,
  `POST https://abema.tv/api/auth/accessToken` with the device ID as its body,
  the cookie as its only `Cookie` header and no bearer, over the instance's
  route. They are revealed from the record for that one request as local
  strings and are not kept elsewhere. The answer's `Set-Cookie` headers stay in
  memory until the shared core picks the newest `user_session` cookie
  (`reveal_abema_device_session_cookie`), which is saved with the new bearer.
- **Never shown or moved.** The cookie, device ID, answer cookies and bearer are
  never logged, shown, put in diagnostics or a `toString`, exported, synced or
  sent to another device. Renewal diagnostics name only fixed phases, reasons
  and steps.
- **Saved before the checks.** Since ABEMA may replace the cookie with each
  renewal, the renewed bearer and newest cookie are saved as soon as ABEMA
  answers, before the account's profile and email checks. Only a check that
  ABEMA refused the renewed bearer for the account restores the previous
  record (`abema_device_renewal_undone`); an inconclusive check keeps it.
- **No browser.** A grant with a device session renews without the approval
  browser or its process; a grant without one keeps the browser renewal. The
  Apple host keeps the same limits
  ([#2039](https://github.com/altendky/tachiai/issues/2039)): its requests send
  no cookie but this one and keep none.

## Sign-in page translation — 2026-12-21

On 2026-12-21 the user approved translating a provider's sign-in page
([#1936](https://github.com/altendky/tachiai/issues/1936),
[approach](https://github.com/altendky/tachiai/issues/950#issuecomment-7918781526),
[default](https://github.com/altendky/tachiai/issues/950#issuecomment-7918803048)):
a Translate checkbox in Tachiai's own sign-in header, and translations drawn
over the page while it is checked. This approves capturing the rendered
sign-in page on the device for that purpose, within these limits:

- **Off by default.** The checkbox is off the first time. After that each
  device remembers its last state in a local settings record
  (`tachiai-sign-in-settings`, one boolean), which is never synced or
  exported. Nothing is captured while it is off.
- **Captures.** While it is checked, the page as shown is captured on the
  device: on the iPhone and iPad with WebKit's own `WKWebView` snapshot, on
  Android by the `WebView` drawing its visible area into a bitmap in memory,
  on desktop with Electron's capture of the page's own view. The
  shared core decides when: once the page has settled after loading,
  scrolling, zooming or a change of size, and about every 2 s while nothing
  moves, at most one capture a second (`sign_in_text_schedule_*`). A capture
  is at most 1920 pixels on its long edge. A capture can show the email being
  typed; the password shows as the page's own dots.
- **Memory only.** Captures, the text recognized in them and their
  translations are held in memory to draw the chips. They are never logged,
  written to disk, cached on disk, shared or sent off the device. Each page
  has its own in-memory translation cache, which goes with everything else
  when the page closes or the checkbox is cleared. Text is recognized with
  the platform's existing on-device recognizer (on the iPhone the core's
  PaddleOCR, on Android ML Kit's bundled Japanese recognizer, on desktop the
  core's PaddleOCR in the local text engine process, which receives the
  capture over its pipe and keeps nothing) and translated with the on-device translator into the
  provider-text target language, from the instance's Source language.
- **No page access.** Nothing is injected into the page: no script, user
  script, message handler or bridge is added, and the page's DOM is never
  read. The chips are a separate view above the page that takes no touches,
  so every tap reaches the page; they are hidden from accessibility, as text
  in the video's chips are. On desktop the chips are Tachiai's own static
  page in a view above the provider's, present only while chips show; it
  hands the pointer's input it receives to the provider's view as input
  there (no script runs in the provider's page), so every click still
  reaches the page.
- **Credentials.** Tachiai still never collects the password or the emailed
  code; the user types them into the provider's page.
- **Models.** The first use may download the recognizer's and translator's
  models, as turning on Text in video or Translate provider text does, from
  the same sources and with the same checks
  ([Provider text translation](#provider-text-translation--643),
  [Text in the video](#text-in-the-video--664)). On desktop the
  recognizer's models download from ModelScope into the translator's model
  cache over the translator models' own session; only for those files is
  ModelScope's one redirect to its CDN followed, as the core allows, and the
  redirect address is never logged or kept.
- **Logs.** Debug builds log only the core's closed `TachiaiSignInText`
  lines: the running state, whether recognition ran or was skipped, block
  and chip counts, the translation's result, and capture or recognition
  failures without error text. Never text, URLs, sizes or coordinates.
- **ML Kit's own log (Android).** ML Kit's native translator writes the text
  it translates, and its translation, to the device's logcat, as it does for
  text in the video ([#751](https://github.com/altendky/tachiai/issues/751)).
  With a fixed Source language, text without a character of that language's
  script, such as a typed email address under Japanese, is never sent to the
  translator; with Auto it can be. On 2026-12-21 the user accepted this for
  sign-in pages too
  ([decision](https://github.com/altendky/tachiai/issues/1936#issuecomment-7924637071)),
  expecting ML Kit to be replaced by the shared cross-platform recognizer and
  translator ([#754](https://github.com/altendky/tachiai/issues/754)). The
  exception covers only ML Kit's own logcat lines: Tachiai's own code still
  never logs, stores or sends the captured or recognized text.

The iPhone and iPad were the first implementation; Android and desktop
followed with the same rules.

## ABEMA live channels on iPhone — 2026-12-15

On 2026-12-15 the user approved how the iPhone app plays ABEMA's live channels
([#1733](https://github.com/altendky/tachiai/issues/1733)), as Android does:
ABEMA's own unchanged selector and license code run in the app's ABEMA page,
and the app decrypts the stream in memory only, so that AVPlayer can play it.

- **Preparation.** A fresh guest's page, with the verified runtime-only public
  bundles and `native-bootstrap.js` from Android, asks ABEMA's selector for the
  channel's DASH stream. The core admits the chosen manifest
  (`abema_bootstrap_channel_source`) and reads its key IDs
  (`abema_request_initialization`). The app builds the standard Clear Key
  request for them (`clear_key_challenge`), and ABEMA's own helper sends it
  with `ct=channel` to the license URL the core writes
  (`abema_license_url`), within the page's own policy. The core normalizes the
  answer (`reveal_clear_key_license`) and takes the 16-byte key of each key ID
  from it (`clear_key_license_key`). The page then closes. The app copies no
  helper algorithm and asks for no other licence.
- **Decryption.** The in-app gateway
  ([above](#live-rewind-buffer--2026-11-21)) reads the manifest on ABEMA's
  route, through the route's proxies, and refreshes it when the core's plan says
  (`dash_hls_plan`). Each refresh must keep the licensed key IDs, or declare
  no protection after a protected start
  (`abema_manifest_transition`, Android's `AbemaManifestTransitionPolicy`). The
  core writes the HLS playlists the player gets (`dash_hls_multivariant`,
  `dash_hls_media_playlist`). Initializations and segments are asked for only
  as the manifest declares them on its own host (`abema_declared_media_verdict`).
  Each initialization's protection is removed in memory (`cenc_init_segment_clear`)
  and each media segment is decrypted in memory (`cenc_media_segment_decrypt`)
  before it is handed to AVPlayer on 127.0.0.1. A clear period's
  initialization has no protected track, and its segments pass as they are
  ([#1743](https://github.com/altendky/tachiai/issues/1743)).
- **One licence a stream.** A stream has one key ID, licensed once. A refresh
  that names another key ID, or an initialization whose key is not licensed,
  ends the feed with the existing failure the core gives it
  (`dash_hls_init_key`, `live_gateway_feed_failure`), as on Android. There is
  no renewal and no second licence request.
- **Broadcast slots.** A broadcast slot is prepared by the same page with
  Android's slot steps ([#1747](https://github.com/altendky/tachiai/issues/1747)):
  ABEMA's public region page and its CDN check, then the slot, which the core
  reads (`abema_bootstrap_slot`). A guest has Free catch-up only, without
  Premium or Chase. With the instance's saved account
  ([#1813](https://github.com/altendky/tachiai/issues/1813)), the account's
  profile is read once more with its grant on the instance's route, as
  Android's account step reads it, and the core gives the slot the Premium and
  Chase its subscriptions carry. The page is given the grant and those windows
  in memory, as an episode's or a channel's is, and asks only ABEMA's API;
  nothing of the profile is kept, logged or sent elsewhere. Its page has no
  guest, and its policy allows ABEMA's modern channel list and device type
  request, as Android's does for an account's slot. A slot on air plays its
  live channel as above, read in that modern context with the account. A finished slot's catch-up
  manifest, as ABEMA's selector chose it, is admitted by the core
  (`abema_bootstrap_slot_source`), and its one licence is asked for with
  `ct=slot` (`abema_license_url`). Its stream is decrypted in memory exactly as
  a channel's, under the same rules and limits. A whole broadcast (`static`)
  is read once and has no rewind buffer: nothing of it is kept beyond what
  AVPlayer is handed.

Limits:

- The key, the licence and the decrypted media are kept in memory only while
  the feed plays and are dropped when its gateway closes. They are never
  written to disk, cached between feeds, logged, counted, exported, shared or
  sent anywhere, and nothing is derived from the key. No decrypted segment is
  kept for rewinding: the rewind buffer
  ([#1745](https://github.com/altendky/tachiai/issues/1745), its limits
  [above](#live-rewind-buffer--2026-11-21)) keeps segments and initializations
  as ABEMA sent them, encrypted, and each is decrypted again in memory when
  AVPlayer asks for it.
- Only ABEMA's live channels and broadcast slots. Episodes keep their AES-128
  HLS above. Every other protection scheme, FairPlay among them, ends the
  feed.
- The Debug build may write why a channel's preparation, playback or gateway
  refused it, in the log category `abema`, as `TachiaiCachedAbema` with
  `LIVE_SOURCE`, `LIVE_PLAYBACK` or `LIVE_GATEWAY` (a slot's too), a closed event (such as
  `PLAN_REFUSED`, `INIT_REFUSED`, `MANIFEST_HTTP`, `LICENSE_UNREAD`) and the
  core's closed names for it (such as a plan's refusal and its `DashHlsRule`),
  at most with an HTTP status. Never an address, key ID, key, token or media.
  A Release build does not write them, which
  `scripts/tests/ios-release-isolation.test.py` checks. It may also write how
  long each step of a start took and how the start's own requests got their
  connections ([#1749](https://github.com/altendky/tachiai/issues/1749)): the
  core's closed step names, milliseconds and whether a connection was reused
  (`abema_start_step_note`, `abema_start_prepared_note`,
  `abema_start_request_note`), under the same limits.

## Failure journal writer — #757

Failure reports now reach the failure journal through one writer per process
([#757](https://github.com/altendky/tachiai/issues/757)). The reporting thread
still reduces each error to its closed record before handing it off. The
writer's memory-only queue (at most 256 records) therefore holds no exception,
message, stack, URL or token, only the same fixed values the journal stores.
The journal's contents, format, app-private no-backup storage (unencrypted, as
before), capacity and seven-day retention are unchanged. Its added counters
carry fixed names, counts and milliseconds only; see
[failure diagnostics](failure-diagnostics.md#failure-journal-writer-757--2026-11-26).

## Route refusal logging — 2026-11-24

The user required that every route refusal be clearly visible to anyone
debugging, even when not looking for it
([#684](https://github.com/altendky/tachiai/issues/684)). Route bridges log
each refused connection at warning level (an ordinary credential challenge at
info level) with the route purpose, a closed reason, and the requested host's
class and port. The host name or IP literal is the
only request-derived value. The bridge and the app both validate it with a
bounded hostname character set and otherwise omit it. Since 2026-12-08
([#1342](https://github.com/altendky/tachiai/issues/1342)) ordinary log lines
name only the host's closed class (`ABEMA_PROVIDER`, `ABEMA_CDN`,
`TWITCH_PROVIDER`, `TWITCH_CDN` or `OTHER`), never the host itself. Paths, queries, request
headers, `Proxy-Authorization`, local route credentials and configurations are
never logged. Repeats are counted into periodic summaries rather than dropped.
Logcat is not persistent. The failure journal gains only the closed
`TRANSPORT_ROUTE_REFUSED` category, never a host. See
[source network routing](source-network-routing.md#subsequent-native-transport-implementation).

## ABEMA playlist names in the iPhone's Debug log — 2026-12-14

The user decided that the iPhone app's Debug build may write two more things
to the phone's log, to learn how ABEMA's episodes are encrypted and which
playlist tags the app lacks ([#1710](https://github.com/altendky/tachiai/issues/1710)):

- the bare host name of each server that an episode's keys come from, or would
  come from if the app did not refuse the key;
- the names of the playlist tags that the app leaves out or refuses, such as
  `EXT-X-BYTERANGE`, without their values.

Limits:

- Never an address or its path, query, port or user, an IP address, a key or a
  token. The shared core picks the names (`hls_key_hosts`, `hls_unused_tags`)
  and gives only what has the shape of a DNS name or a tag's name. Anything else
  is written as `KEY_HOST_UNNAMED` or `OTHER`. The shape is all it can judge:
  a short word of small letters inside a host name is written as it stands.
- Only for ABEMA's episodes, in the log category `abema`. Twitch's playlists are
  never read for this, and no other app does it.
- Only in a Debug build. In a Release build the code is not compiled
  (`#if DEBUG`), which `scripts/tests/ios-release-isolation.test.py` checks in
  the sources.
- The names stay in the phone's own log, like the rest of it. The app does not
  store them in a file or a journal or send them. A developer can
  [record the lines over USB](../../../apps/apple/README.md#recording-abemas-log).

This is an exception to the rule above that ordinary log lines name only a
host's closed class, and it allows no other host or provider text in a log.

## Route owner store verdicts — #745

ABEMA's account binding and per-request playback ownership still check the
captured route owner against the provider-instance and connection-profile
stores on every check
([#745](https://github.com/altendky/tachiai/issues/745)). The same rule covers
the ABEMA catalog, route startup, the approval browser, the metadata runtime and
the Twitch catalog connection
([#752](https://github.com/altendky/tachiai/issues/752)). A check that matched
keeps its verdict with a SHA-256 digest of each store's exact encrypted record.
A later check re-reads those records under the same locks and compares digests,
without the key or decryption. Each write uses a fresh random IV, so a committed
change by any process changes the digest, and the next check decrypts and
decodes again. A missing registry, a read failure, or 30 s since the last full
read also forces a full read. The 30 s bound covers a key that became unusable
while its record stayed unchanged.

Any read of either store holds those locks only while it reads the encrypted
record. It decrypts and decodes the record after releasing them
([#771](https://github.com/altendky/tachiai/issues/771)). The plaintext stays
with that read's caller, as before.

The verdict holds only the captured owner or its proof, never store plaintext,
keys or decrypted records. The account grant store, its revision and
renewal-successor checks, route admission, poisoning and entitlement checks are
unchanged. The added counters carry fixed names, counts and milliseconds only;
see [failure diagnostics](failure-diagnostics.md#owner-store-reads-per-media-request-745--2026-11-26).

## General provider integration approval — 2026-10-10

The user approved general ABEMA and Twitch discovery, account/session access and
playback of actual configured selections. Prefer documented APIs; when a needed
provider operation has no documented API, research and implementation through
undocumented endpoints is authorized. This includes account-owned collections
and provider history. Keep protocol knowledge behind provider adapters and
record documented support separately from observed undocumented behavior. User
approval is not a claim of provider support or permission to distribute a
provider integration.

This approval supersedes the older fixed-content and supported-only permission
limits in the historical experiments below. Those sections remain evidence of
implemented behavior and its checks. Expanding an implementation still requires
verification of resource identity, account/session ownership, entitlement,
responses and necessary network destinations; approval alone does not make a
capability implemented. Record precise endpoint-policy changes under the
[media-origin scope](media-origin-approvals.md#general-integration-scope--2026-10-10).

### Shared core as the application — 2026-12-08

On 2026-12-08 the user decided, on
[#1300](https://github.com/altendky/tachiai/issues/1300), that the shared Rust
core is the application and native platform code is only a wrapper around it.
Information passing into the core is not a concern. This retires the earlier
limit that only closed results (whole seconds, titles, categories) may leave
Android's isolated ABEMA metadata and bootstrap pages. The metadata page is now
a fetch wrapper: provider bodies, the bearer and the media token pass in memory
from the page to Kotlin and the core, which parse them
([the fetch wrapper](abema-metadata-runtime.md#fetch-wrapper-and-the-shared-core),
[#1340](https://github.com/altendky/tachiai/issues/1340)). The same holds for
its guest login and account operations (profile, device challenge, token
observation and validation): the page sends each request with
the provider's own models, and the guest's ID and bearer, the challenge and the
token refusal pass to Kotlin and the core, which read them
([account operations](abema-metadata-runtime.md#account-operations)). Kotlin
hands the guest's ID and bearer back to the page for the requests that follow.

The cached native bootstrap (`native-bootstrap.js`) is a fetch wrapper under
the same decision. Its media token, region page, channel list, slot and
program answers and the selector's choices pass in memory from the page to
Kotlin (`AbemaBootstrapDriver.kt`) and the core, which read them and hand the
page only what its next provider step needs: the media token, the region
object, the chosen channel, the slot's playlists or the program's ARIN and
windows. The page still sends each request, keeps the guest login, provider
modules and selector, and runs the one opaque initial licence exchange
unchanged. Its policy, CSP and route purposes admit the same requests as
before.

The historical experiment sections below record their boundaries as built.
Where they limit which values may leave an isolated runtime or reach native
code, they do not limit current code.

Unchanged: nothing logs, persists or sends off the device any URL, token, cookie
or protected media. There is no native JavaScript bridge to provider content, no
injection on login pages, no TLS bypass and no key extraction. Route and request
admission checks stay as they were.

### Protected media handling — clarified 2026-11-23

The user clarified the protected-media rule. Protected (DRM) media stays on the
device and within playback: Tachiai must not record, save, export, share,
rebroadcast or re-encode protected video or audio for keeping or distribution,
and must not extract keys or decrypted media for use outside playback.
Transient on-device processing during playback is allowed, including in-memory
buffering such as the live rewind buffer
([#568](https://github.com/altendky/tachiai/issues/568)), seeking and
time-shifting, audio mixing and overlays, and on-the-fly analysis such as
on-screen text recognition and translation
([#664](https://github.com/altendky/tachiai/issues/664)), provided frames,
audio and text derived from them are not persisted, logged or sent off the
device. User-controlled screenshots remain allowed as before. This replaces
the earlier "must not capture, record or re-encode protected video" wording,
which was broader than intended.

On 2026-11-26 the user accepted one narrow exception
([#751](https://github.com/altendky/tachiai/issues/751)): ML Kit's native
translator writes recognized frame text and its translations to the device's
logcat, and that may continue. No separate process, log floor or replacement
translator will be built for it. The exception covers only ML Kit's own logcat
output on the device. Tachiai's own code still must not log, persist or send
frame-derived text. ML Kit's other off-device channels are deferred to
[#755](https://github.com/altendky/tachiai/issues/755), and replacing ML Kit is
a later consideration in [#754](https://github.com/altendky/tachiai/issues/754).

Keep provider-controlled authentication, protected local grants, selected-route
ownership and safe diagnostics. The local inspection exception below permits
interactive debugging access, while the app must not collect passwords, inject
scripts into login pages, transfer cookies between devices, bypass TLS, expose secrets,
extract keys, copy helper algorithms, reuse licensing responses, or record,
save, export or re-encode protected media. Verified provider entitlement and access restrictions
remain mandatory. Renewal/session behavior must be understood and verified
rather than guessed from the initial experiments.

For current Twitch integration, require a connected account and retain the
user-selected Smart TV identity for the shared discovery/playback grant.
Signed-out native access is deferred to non-agent
[issue #144](https://github.com/altendky/tachiai/issues/144), independently of
[issue #99](https://github.com/altendky/tachiai/issues/99). This does not retire
the existing explicit local public-link import feature.

Experimental fixed channels/content may be replaced after real user-configured
selections work. Preserve configured items, route assignments, usable account
authorization and quality preferences during that transition. No fixed sample
or another program may substitute for a saved selected resource.

History means displaying the intended account's **provider-owned viewing
history**, with explicit Add to Tachiai's configured list. It does not authorize
Tachiai usage recording, a local viewing log or analytics. A user-selected
provider-export import remains a possible fallback needing format/privacy
verification and a product decision; it is not a prerequisite for direct
history access. See [issue #102](https://github.com/altendky/tachiai/issues/102).

The current scope is also recorded in the bodies of
[issue #100](https://github.com/altendky/tachiai/issues/100),
[issue #101](https://github.com/altendky/tachiai/issues/101) and
[issue #103](https://github.com/altendky/tachiai/issues/103). Their technical and
account-backed verification dependencies remain in force.

## Primary application promotion — 2026-10-17

The user requested that the current source picker, provider settings and native
viewer become the primary application. Ordinary debug and release builds include
configured routes, provider account connections and current playback adapters.
Historical experiment entry points remain developer-only, and `inspect` remains
local-only under its separate approval below. Existing `Prototype` class/file,
process and profile names may remain compatibility identities.

This changes build inclusion and product entry behavior. It does not establish
provider support, distribution permission, new device results or broader media
access. Account/session binding, provider entitlement, reviewed destinations,
TLS, protected grant storage and opaque DRM boundaries remain required.
Historical sections below retain their original evidence and scope; their
debug-only descriptions do not exclude the promoted current implementation from
ordinary release builds. Release assembly produces an unsigned APK until a
production signing identity is configured separately; the shared development key
must never sign production.

## Local inspection build approval — 2026-10-15

### User-controlled screen capture — 2026-11-10

The user explicitly requested removal of Tachiai's screenshot blocking so bugs
can be shared. All builds now allow user-controlled screenshots, including
provider settings, account screens and browser popup windows. The shared window
helper clears `FLAG_SECURE` unconditionally; the source guard rejects adding it
elsewhere or making capture depend on the inspection build. This supersedes the
app-imposed screenshot restrictions described in historical experiments below.
Provider credential entry remains user-controlled and sensitive data must not
be automatically collected or retained. WebView DevTools and UI-hierarchy
inspection retain their separate policies. Android/DRM may still independently
protect media surfaces; Tachiai does not bypass those protections.

### Inspection scope

For [issue #248](https://github.com/altendky/tachiai/issues/248), the user approved
a full-application, local-only `inspect` build that permits screenshots, UI
hierarchy access and WebView DevTools throughout the app, including provider
login/account pages and separate browser processes. Authorized local debugging
tools may inspect and interact with the DOM on those pages. This is an explicit
exception to earlier capture and account-page inspection prohibitions in this
document; it does not require another approval for each inspection action.

Provider credential entry remains user-controlled on provider-owned pages.
Inspection can expose sensitive page state transiently; do not automatically
collect or retain passwords, cookies, tokens, signed URLs, raw protocol dumps or
HAR files in logs, reports or artifacts. Existing image-retention rules still
apply. This approval does not add app-injected login scripts, native JavaScript
bridges, cross-device cookie transfers or protected-media/key extraction.

The variant keeps the normal app's application ID, shared development signing
key, app data, routes and browser profiles. Installing it replaces the current
development APK. **Tachiai Inspect**, the `-inspect` version suffix and the APK
name identify it; it is `testOnly` and must never be released. Build creation
requires explicit local opt-in and is refused under `CI` or `GITHUB_ACTIONS`.
CI checks the boundaries without building this variant. Ordinary debug,
diagnostic and release policies remain distinct.

The central WebView-debugging policy removes app-imposed inspection
barriers in this variant. Screen capture is permitted in all builds, including
popup windows and teardown paths. TLS,
safe-browsing, selected-route ownership, destination policy, provider permissions,
account validation and profile isolation remain unchanged. The inspect-only
navigation dispatcher offers closed destinations; it does not bypass a login
request's owner, lifetime or handoff requirements. Android or DRM can still
protect media surfaces independently of Tachiai's window flags.

See the [local build, installation and verification instructions](android-development.md#local-inspection-build).
Phone acceptance of the inspection capabilities is required before merging
issue #248; emulator checks alone do not establish phone behavior.

## Local desktop inspection build approval — 2026-12-06

For [issue #1207](https://github.com/altendky/tachiai/issues/1207), the user
approved a local desktop inspection build for deep debugging sessions. The
same decision approved a redacted diagnostics log for all builds
([#1206](https://github.com/altendky/tachiai/issues/1206)). The inspection
build is the desktop counterpart of the Android inspection exception above and
has the same limits.

- **What it is.** An unpackaged desktop build from a local checkout, started
  by `apps/desktop/scripts/inspect.sh` on the user's real desktop profile, so
  saved routes and accounts decrypt. It runs under the installed app's
  product name through a staged, untracked `package.json`; its version ends in
  `-inspect`.
- **One app at a time.** The script refuses to start while the installed app
  runs or while any process holds the profile's lock, and is refused under
  `CI` or `GITHUB_ACTIONS`.
- **Localhost only.** DevTools and Chromium's remote debugging listen on
  127.0.0.1 only. Agents may observe network and console activity and drive
  the UI, including provider sign-in and account pages, without another
  approval for each action.
- **Never shipped.** Only an unpackaged run (`!app.isPackaged`) reads the
  inspection switch. Installed and CI-published builds keep their fuses and
  their DevTools and inspector restrictions unchanged. The inspection run
  keeps Chromium's sandbox, and refuses to start without it, as installed
  builds do.

The Android limits apply unchanged. There are no app-injected login scripts,
no native JavaScript bridges to provider content and no TLS bypass. There are
no route or account-validation changes and no protected-media or key
extraction. Provider credential entry stays user-controlled on provider pages;
no passwords are collected and no secrets are logged or retained.

Captured network logs are redacted: no tokens, cookies, query strings or
bodies. `apps/desktop/scripts/inspect-watch.mjs` prints only a request's
method, host, path, status and error code, and redacted console text. It never
reads headers, bodies, license payloads or media. Saved copies are deleted
after the session. See the
[desktop usage](../../../apps/desktop/README.md#local-inspection-build).

## Authentication boundary

The debug [ABEMA guest-only preparation](abema-metadata-runtime.md) runs in a
separate cookie-disabled process/profile and stops after the fresh guest
response. Its native boundary exposes fixed status categories only; guest
credentials remain in the owned runtime and are discarded at teardown. For the
discovery operations the bearer is still sent from the page, while provider
bodies and the replay media token reach Kotlin and the shared core in memory
([2026-12-08 decision](#shared-core-as-the-application--2026-12-08)). It
neither reads existing browser state nor implements account linking or renewal.

- Provider account passwords are entered only into provider-controlled pages;
  Tachiai never asks for, accepts or holds them. The one exception to
  provider-controlled entry is a provider-issued one-time code typed into
  Tachiai's own field, such as ABEMA's TV sign-in codes
  ([#1989](https://github.com/altendky/tachiai/issues/1989)) and the one-time
  passwords its account management issues, which the user chooses and which
  work once, for 10 minutes
  ([#2040](https://github.com/altendky/tachiai/issues/2040#issuecomment-8284575775)). The field is
  labelled as a code and accepts only the code's format, and the code is never
  logged or kept.
- Ordinary builds do not add key listeners, form listeners, DOM serialization,
  or debugging instrumentation to login and account pages. The explicit local
  inspection exception above permits tooling access in `inspect`.
- Adapter injection is enabled only on exact allowlisted playback origins and
  routes after navigation is complete.
- Passwords, cookies, OAuth tokens, license requests, and signed media URLs are
  excluded from logs, crash reports, exports, and saved presentations.
- A saved presentation contains public resource identity such as a channel or
  page URL, layout, audio policy, and requested offset—not authenticated state.

### Debug device-authorization probe

On 2026-12-09 the user decided to delete this legacy path (#1372). The debug
device-authorization, saved-access, local-retention, native-playback and native
replay-pair probes, the saved provider grants they used, and the Twitch half of
the debug ABEMA and Twitch native pair are removed. The subsections below record
what those experiments were approved for; they no longer describe current code.
Product Twitch sign-in uses the catalog connection flow.

The user authorized an own-client Twitch device-flow experiment. It is gated
by `BuildConfig.DEBUG` and an explicit `TWITCH_DEVICE_AUTH` launch extra; it
does not change the existing player or provider browser profile. The registered
public client ID is not a secret. No client secret or borrowed client identity
is used in the original own-client cases. The separately approved provider-client
case below does not change those cases or their exact-client validation.

### Explicit provider-client identity experiment

On 2026-10-05 the user separately approved testing the observed provider-client
device-authorization pattern, without copying Kodi code. Three additive debug
cases authorize/save, check live access and check replay access. The fixed public
provider web identifier is not Tachiai's application registration or a secret.
This is an unsupported identity experiment, not permission to distribute an
integration or a claim of provider approval. The user privately checks the
application identity before approving externally; unexpected permissions must
be declined. Only zero requested scopes and the existing bounded scope convention
are accepted. No provider client secret is obtained or used.

The provider grant has a separate no-backup encrypted file, AndroidKeyStore key
alias, authenticated-data binding and exact-client record codec. No automatic
migration, own-token fallback, browser-cookie transfer, refresh or credential
export occurs. Every explicit reuse validates the exact provider client, user,
lifetime and scope convention. Repository-owned leases additionally prevent
same-revision callbacks from crossing slots. Local Forget affects only the
selected slot, not the other grant or provider revocation.

Its private access requests use the existing independently authored query with
the explicit blank Client-ID diagnostic setting. Responses stay bounded; only
closed status/error categories and access-field presence are reported. Signature
and value are discarded, with no playlist, segment, player, integrity spoofing,
ad suppression or license work. Native activation codes and private browser
approval screens are excluded from diagnostic capture. Earlier own-only cases
and their encrypted record remain intact.

The user later authorized an additional fixed Smart TV identity comparison
(`PROVIDER_SMART_TV`) after the web-identity device start was rejected. It uses
its own third encrypted file/key/AAD/client binding, never overwriting either
earlier slot. An explicitly selected closed provider profile binds the provider
callback to its exact client ID; Tachiai's own callback still accepts only its
own registration. Consent wording and closed profile markers distinguish the
identities. All scope, activation, foreground, response bounds and no-media
restrictions above remain unchanged. Other clients' device-flow success is not
provider permission, supported integration or proof of playback.

An additive Smart TV lifetime-inspection case can accept omitted/integer-zero
grant expiry and integer-zero official validation expiry only transiently.
Exact identity/user/zero-scope checks remain mandatory; null/missing validation
expiry is not accepted. This mode refuses both token handoff callbacks before
I/O, never saves a token, and applies a maximum 30-second acceptance deadline
from token-poll start, consuming foreground waits and rejecting late validation.
It is not an exact wall-clock erasure timer during bounded blocking I/O. Zero
does not mean permanent validity. Strict saved-token cases remain unchanged.

The subsequently approved PROVIDER_SMART_TV_LOCAL cases use a fourth encrypted
slot and a new profile-bound version-2 record, not migration or sharing of the
same-client strict record. Only this explicit save mode accepts the observed
omitted/zero grant expiry and zero validation expiry for local retention. It
requires a provider-only callback and official validation within 30 seconds of
token-poll start. Retention is capped at one hour from that start, reduced by
known positive provider expiry. Each explicit reuse validates again, applies
a maximum 30-second access deadline capped by stored remaining retention, and
never renews the record. Strict modes and callback-free inspection remain intact.
The one-hour policy is experimental and wall-clock-dependent across restarts,
not inferred Twitch expiry or a secure erasure timer. Rollback before save time
rejects; other clock changes can distort elapsed time. Expired records are not
used or automatically deleted. Local Forget overwrites only this new slot.

The probe calls only Twitch's official device, token and validation endpoints
over ordinary verified HTTPS, with redirects disabled. It requests an empty
`scopes` value; acceptance is experimental, and rejection must not silently
increase permissions. Polling respects the provider interval, expiry and
`slow_down`. Responses have a 16 KiB limit, socket timeouts and a cumulative
elapsed-time checkpoint budget; that budget is not an exact wall-clock bound
on an already-blocked operation. Cancellation closes the active connection.

The provider's allowlisted activation link opens externally through an explicit
Brave or Chrome package-targeted Android URL intent, with no fallback to Twitch's
app. This controls initial dispatch, not any later browser-initiated delegation.
An unavailable or blocked browser cancels the attempt. The user checks its identity
and authorizes privately. No provider credential UI is hosted, inspected or
instrumented by this probe. The native screen shows the transient user code,
which must not be captured in diagnostic output.

At the user's request, an explicit Copy code button copies only the current
transient user code to Android's system clipboard, not the activation URL,
private device code or token. It sets the
[sensitive clipboard flag](https://developer.android.com/develop/ui/views/touch-and-input/copy-paste#sensitive-content)
to hide Android 13+ clipboard previews; this is not encrypted storage or a
restriction on the intended browser/keyboard pasting the code. Copy replaces the
current clipboard entry. There is no automatic copy, clipboard readback,
diagnostic capture or claim of immediate clipboard clearing when the challenge
ends. The button disappears with the active challenge, and success/failure
feedback contains no code or exception detail.

Tokens remain worker-local, are validated for the exact client, a user identity,
positive lifetime and the zero-scope response convention, then references are dropped.
The grant may omit `scope` under OAuth's unchanged-scope response rule; success
still requires Twitch's separate validation response to contain an explicit
empty `scopes` array or present JSON null. Null follows the observed response
and Twitch CLI's nil-slice/no-scopes convention; it is an experimental
interpretation, not a documented user-token schema guarantee.
Explicit null, malformed and nonempty grant scopes remain
rejected. Fixed parser-issue categories and OMITTED/EMPTY scope-field-shape
markers contain no field values and are not themselves validation results.
After client, user and expiry checks, a separate validation-scope marker
distinguishes OMITTED, NULL, EMPTY, NONEMPTY and OTHER without scope names,
runtime class names or raw values. Omitted and malformed validation scopes
remain rejected, and nonempty arrays are permission mismatches. Null is accepted
only within this empty-scope probe, after grant and identity/lifetime checks.

Refresh tokens and account names are excluded from normalized responses. There
is no token storage, session-cookie transfer, playback handoff or refresh
implementation in the original OAuth-only case.
Reference disposal is not a claim of secure memory erasure. Rotation, disposal
of the probe screen or process loss cancels rather than restoring the attempt.
Backgrounding alone does not dispose the screen: challenge expiry continues,
and token polling waits for the Activity to resume. New network I/O is gated
before sending, but an already-sent token request is not forcibly interrupted.
A background-associated I/O failure may be retried after return; a timeout
increases the polling interval. A lost token response can consume the one-time
code, so this does not guarantee recovery of approval. Ordinary foreground
failures remain terminal. After a grant, only idempotent validation may resume;
the token remains worker-local until validation, cancellation or its own expiry,
calculated conservatively from the token request start. No foreground service,
background-network permission or system-policy exemption is added.
Logs contain only fixed phase/endpoint/request-stage/network-category names,
attempt numbers, lifecycle/browser-handoff markers, numeric HTTP status and
bounded elapsed milliseconds. The last fixed failure summary also remains in
native UI memory. Exception messages, stack traces, response bodies, headers,
URLs, codes, account identities and tokens remain excluded. Categories derive
from exception types, not message parsing, and do not prove a root cause.

Successful validation proves app OAuth only, not an authenticated web player,
Turbo playback, advertisement suppression or permission to use private feeds.

### Separate native-access cases

The user subsequently approved the additional debug-only
[native access cases](native-access-experiments.md). Existing browser and
OAuth-only examples remain intact. In the new OAuth access cases only, an
optional worker-local callback receives the freshly validated own-client token
and conservative expiry for exactly one selected Twitch access query. Other
client IDs cannot use the callback. Its Authorization header is confined to
the fixed Twitch GraphQL endpoint, never ABEMA or a browser. Access outcome
is separate from OAuth status. No playlist, media, refresh operation or
persistent login is implemented.

Anonymous ABEMA checks fetch public metadata and exactly one advertised
query-free allowlisted HTTPS DASH document, never segments, keys or licenses.
Normal TLS and redirect rejection remain intact. Closed case, endpoint,
outcome and HTTP-status markers are the only new output; no raw body, signed
source, signature/value, identity or exception text is exposed. Field/marker
presence is not permission, playback evidence or a DRM configuration.

The additive 2026-10-06 ABEMA format cases preserve that DASH comparison and
add lexical standard DRM-system/common-encryption hints plus an advertised
HLS master/one-child comparison.
HLS accepts only query-free verified HTTPS `.m3u8` sources on the exact observed
CDN, first from anonymous public metadata and then optionally the master's first
regular variant. Protected/malformed masters stop before child dispatch;
the child is classified without recursive traversal. No media segments,
application secret, guest token, account/browser credential, key or license is
requested. Raw manifests and references remain worker-local, never output or
persisted. The user-selected system VPN is outside Tachiai; no proxy, tunnel,
TLS exception or region-acceptance guarantee is added.

### Later bounded native playback prototype

The separately approved [native Twitch playback prototype](native-access-experiments.md#additive-native-twitch-playback-prototype)
uses the saved LOCAL provider-profile validation gate, not browser credentials
or the own-client callback above. It explicitly fetches signed playlists/media
for one foreground-only stream, at most two minutes and remaining retention;
all earlier cases remain available. OAuth/client headers stay at the fixed access
endpoint. Media imports no cookies/session, follows no redirects, caches/downloads
nothing, and rejects encrypted/session-key playlists plus all key/DRM requests.
No ABEMA native media/license path is added.

Signed sources and provider responses stay transient; Media3 cause-chain logging
is disabled and exceptions are sanitized. Diagnostics expose only closed event/
status/rejection categories, with a narrow public CloudFront distribution-host
observation that excludes arbitrary hosts and all URL/path/query data. Manifest
404 classification reads at most 4 KiB and logs no body/error text. The strict
destination case remains intact; a separate recorded comparison permits exactly
the distribution advertised by the accepted replay master, not `*.cloudfront.net`.
Since 2026-12-13 a replay may use the storage hosts its own playlists name, of
[one approved form](media-origin-approvals.md#twitch-replay-video-hosts--2026-12-13).
Public channel/replay inputs are bounded and not persisted/logged. These private
experiments do not settle identity-sharing/account risk, Turbo or provider terms.

The debug configured-video flow retains a validated public Twitch VIDEO identity
in the existing encrypted local list, within the intersection of catalog identity
rules and the unchanged native replay input bound. Its viewer snapshot keeps the
item and provider-instance UUIDs; restart recovery still stores only local UUIDs.
Preparation uses that instance's exact route and unified Smart TV connection.
Signed sources remain session-local,
and diagnostics use fixed source categories rather than arbitrary video IDs.
No access endpoint, private protocol, media-origin or DRM boundary changes.

Configured Twitch broadcaster IDs remain encrypted saved public identities;
current logins exist only in provider-owned preparation handles. Exact catalog
ID/live lookup and a post-native lookup by login use the selected instance's
shared Smart TV grant and closed-purpose route. Native and metadata ownership must match their
frozen instance/route choices; no fallback is admitted. Worker checks may reread
protected stores, while queued publication checks only local lease identity,
revision, expiry and lifecycle state. Cross-process durable changes are observed
at subsequent worker/lifecycle checks; no immediate observer is claimed.
Source acceptance is bounded to 30 seconds and the grant deadline; ongoing native
playback retains the grant lease, worker ownership checks and foreground budget.
Retry deadlines are transient and instance-bound, without saved
aliases, provider bodies, grants or new diagnostic identity fields. These checks
do not make separate provider lookups atomic or broaden native media permissions.

Additive native timing diagnostics expose normalized numeric media clocks,
window/default positions, signed out-of-window positions/live offsets and closed
state/capability markers only. They include no media item, track metadata or URI.
Timing actions remain foreground/lease/session-budget gated and do not renew
retention or playback time. Relative clamping cannot reverse direction; explicit
default-live recovery stays within the advertised window. Polls are host-bound,
and newer actions invalidate delayed observations from earlier requests.

The additive native replay-pair comparison shares the same acceptance deadline,
retention and media budget between two hosts. Failure/Stop/background releases
both and their one presentation-level audio-focus request. Member autofocus
and player-view controls are disabled only for this case, preventing a second
focus owner or playback outside group control. Focus loss cancels restoration;
gain never auto-plays. Pair seeks are bounded, capability/ad checked and expose
only numeric requested/observed offsets and fixed A/B markers. The signed
source stays transient; no token/profile storage, transport or DRM boundary is
relaxed, and no older comparison is removed.

On 2026-10-06 the user requested a seven-day LOCAL saved-login cap instead of
one hour, while keeping individual playback tests short. Existing records are
not automatically migrated or renewed on use. A separate explicit extension
case can revalidate and retain a still-available LOCAL grant longer, at most
seven days and shorter for a known positive validation lifetime. It enforces
exact LOCAL profile, official validation, 30-second/old-retention acceptance,
foreground, cancellation and current lease; expired records require private
authorization. No refresh token, private account data, approval code or media
is accessed by extension. Integer-zero expiry remains an experimental local
policy exception, not a permanent-provider-session guarantee.

### Explicit saved own-client authorization

This section records the historical experiment. On 2026-10-10 the user retired
Tachiai's registration from active code and requested one Smart TV connection.
Own-client diagnostic actions were removed. Opening the new connection binding
deletes the retired encrypted file, its AtomicFile remnants and its local key
without reading credentials or revoking provider authorization. Historical
Smart TV zero-scope comparison slots remain separate from the current flow.

The user requested a separate reusable-token case. Only TWITCH AUTHORIZE SAVE
retains a freshly validated own-client access token; original OAuth-only and
fresh access cases retain their discard behavior. The saved slot is bounded,
AES-GCM encrypted with an AndroidKeyStore key, bound to application/slot/version,
atomically replaced, and stored in `noBackupFilesDir`. No refresh token, account
name, provider password or browser session is stored. There is no plaintext
fallback or credential export, and no claim that key backing is hardware-backed.

Saved live/replay actions perform official token validation before every request,
enforcing exact client/user/lifetime and the existing experimental zero-scope
convention. Invalid, expired or unreadable entries cannot proceed to access;
they require explicit reconnect/Forget. A private access rejection does not erase
a token that passed official validation. These are dormant stored credentials
for explicit probes, not an active maintained OAuth session. Future persistent
product sessions still need Twitch's startup/hourly validation lifecycle.

Worker-local redacted wrappers keep tokens out of Compose, intents, logs and
saved state. Process-wide serialization/revision guards prevent a delayed save
from undoing Forget. Local Forget overwrites only this encrypted slot; it does
not revoke the provider grant or clear any browser session. Scratch bytes are
cleared where practical, but Java strings/app compromise/debuggability preclude
a secure-memory-erasure claim. Installation and tests must never inspect or
export the credential file, key or decrypted token.

### Unified Smart TV provider connection

On 2026-10-10 the user authorized one connection per Twitch instance using the
Smart TV client identity for discovery and existing debug native playback.
The only requested scope is `user:read:follows`. One protected record owns the
validated user, access/refresh pair, exact client and scope, lifetime and generation.
Playback consumes a lease directly; it does not copy tokens into a second slot.
Connect, reconnect, validation and Forget apply to both uses. Local Forget retains
configured streams, routes, browser login and other instances.

Retired-client records require explicit reconnect. On 2026-12-02 the user
decided that Tachiai must not impose its own short lifetime limits: "let the
provider limit such things. and let's refresh when we can". This replaces the
seven-day local retention approved in #137. Only provider-stated expiry bounds
a grant; literal integer-zero (or omitted token) expiry means Twitch states none,
and the grant then lasts until Twitch rejects it. A passed provider expiry or a
401 refreshes the pair on an admitted consumer; read-only startup never refreshes
or requires reconnection for age. Exact client/user/scope and refresh-pair checks
remain required; missing, null, negative or malformed expiry remains rejected.
Initial and refresh validation of an unknown lifetime must finish within 30
seconds. Positive validation can tighten a durable provider bound without
changing pair generation; worker checks enforce that latest bound for all
existing leases. The former local deadline in older records is ignored. Wall-clock
rollback before a record's saved anchor still requires reconnection; persistence
is not a tamper-proof elapsed-time guarantee. See the
[provider-limited lifetime](twitch-catalog-authorization.md#provider-limited-lifetime--2026-12-02).
This changes credential ownership, not private
playback endpoints, media-origin permissions, DRM behavior or background policy.
The browser and desktop apps apply the same refresh rules to their saved
grants; see
[web and desktop refresh](twitch-catalog-authorization.md#web-and-desktop-refresh--2026-12-02).
The browser keeps them origin-local, and the desktop app in its main process; see
[desktop Twitch grant storage](#desktop-twitch-grant-storage--975).
A bounded consent check observed the exact requested scope and refresh presence,
with omitted token expiry and rejection before validation. A subsequent check
passed official client/user/scope validation but returned integer-zero expiry,
then was rejected by the former positive-expiry policy. Validated account
access and native playback remain unverified; the
[authorization record](twitch-catalog-authorization.md#verification-limits) states
the observed device conditions and limits.

The pending shared connection can display a locally encoded activation QR.
Only an allowlisted Twitch activation URI and matching public user code enter
that image. A missing `device-code` query parameter is added using the validated
public user code; existing matching parameters and client-mode flags are
preserved. Browser activation buttons use the same validated destination,
including the public user code. Private device codes and grant credentials do
not enter either handoff.
QR generation makes no request, uses no external service and adds no persistent
state or diagnostic
payload. The image and readable code disappear when validation consumes the
challenge or the attempt ends. A browser-launch failure retains the pending
challenge for another browser or scan, without starting another authorization.

### Opt-in private-access error classification

Two additional saved-token cases inspect bounded Twitch error JSON only inside
the worker, after the same official validation. Only these explicit cases read
HTTP 401/403 bodies; the earlier probes retain their original behavior. The
fixed endpoint, no redirects, verified TLS, foreground/expiry/revision gates
and cancellation remain unchanged. Diagnostic responses are limited to 16 KiB
(including HTTP 200/400), at most sixteen GraphQL errors, and bounded message
and code strings. They do not request media, playlists or new permissions.

Only known error paths are parsed. Exact allowlisted wording/codes become closed
provider-reported category enums; unknown/malformed/empty bodies become closed
shape markers. Multiple categories are retained without raw strings. Output
contains only the selected case, HTTP status, shape and category names. No body,
arbitrary field names/values, headers, exception text, account identity or
signature/value is emitted or persisted. HTTP 401 alone never diagnoses an
invalid OAuth token, and these classifications do not establish a root cause
or alter the encrypted credential. Reading an error is not a permission grant.

The later explicit blank-client live/replay comparisons reuse that same worker
and validated own-client token. They change only the private Client-ID header
to an empty value; no provider identity or credential is imported. The transport
requires an authenticated Twitch POST and diagnostic mode for this exception;
ABEMA/anonymous and earlier cases retain their original header policy. A closed
access-field-presence marker may be emitted after a successful error-free
response; signature/value remain worker-local and are discarded, never used
for playlist/media requests. No Kodi source is copied into this implementation.

## Browser hosting

- Use normal persistent site storage so the provider, not Tachiai, owns the
  login session.
- Offer per-provider logout guidance and an explicit clear-site-data action.
- Do not silently clear cookies on upgrade or ordinary playback failure.
- Do not share a WebView data directory with unrelated untrusted content.
- Keep WebView debugging disabled in shared/release builds.
- Never ignore certificate, hostname, safe-browsing, or mixed-content errors to
  make a provider page load.
- External navigation leaves Tachiai or opens a clearly identified full-site
  surface rather than inheriting provider adapter privileges.

The existing prototype also has a debug-only normal-web rendering comparison
that delegates script dialogs to Android instead of cancelling them. Console
text remains suppressed, and it does not enable screenshots, WebView DevTools,
login-page scripts or session readback. Default dialogs have separate Android
windows that do not inherit the Activity secure flag; do not capture or inspect
their provider content. The comparison requires no credential entry, is not
selected for the authentication popup/direct-login probes, and cannot relax
dialog suppression in a release build. Native dimensions and closed callback
markers are the diagnostic surface for this experiment. These capture restrictions
describe ordinary debug; the explicit local `inspect` exception above applies
when running that build.

### Native ABEMA request-format experiment

The separately approved 2026-10-06 experiment adds a debug-source-only
`AbemaNativeRequestActivity` in a separate `:abema_request_probe` process.
Its explicit Prepare request action reads anonymous News channel metadata and
the one advertised allowlisted DASH manifest through the existing verified-HTTPS,
no-redirect transport. An ambient Java cookie store causes refusal, not import
or deletion. There is no WebView, account login or arbitrary URL input.

The bounded namespace-aware XML parser rejects DTD/entities, malformed or
unsupported initialization, conflicting same-scope declarations and excess
elements/depth/IDs. Only standard CENC default key identifiers are transiently
consumed to build a common-system version-1 PSSH with no opaque payload. No
provider PSSH, license URL or proprietary helper is interpreted. Clear Key is
an explicit diagnostic choice based on earlier attached-browser-CDM evidence,
not a DRM selection inferred from those identifiers or permission to play.

Direct Android MediaDrm operations create one session and prepare a streaming
request, then close the session and release the CDM on the same serial worker.
The interface has no license/provisioning transport, response submission,
player, segment retrieval or key export. Not-provisioned is a terminal outcome.
Only bounded request byte count, closed request/type/destination categories,
standard JSON shape, identifier count and equality-to-input boolean category
leave that boundary. Requests, identifiers, PSSH bytes, destination URLs and
exception details are never output or saved. Clearing owned byte arrays is
best effort, not secure memory-erasure proof.

Stop/background/rotation invalidate the run and close its HTTP connection;
revision, resumed-state and 30-second acceptance checks prevent stale results.
There is no automatic resume. A blocking CDM call cannot be forcibly interrupted
or bounded by that acceptance deadline; worker-owned cleanup runs when it
returns, and a second run cannot overlap it. All new source/resources/activity
declarations are excluded from release and the separate fixture build.
Request preparation does not establish license compatibility, authorization,
response-helper feasibility or native playback.

### Authorized opaque native/browser broker investigation

On 2026-10-06 the user explicitly approved a narrow debug-only exception to
the no-provider-page-bridge rule: investigate passing one native CDM challenge
through unchanged ABEMA JavaScript and submitting its opaque response to the
same native session. This is an unsupported private-runtime feasibility probe,
not a selected product architecture or provider permission. Earlier examples
and their no-handoff boundaries remain unchanged.

The exception does not permit credential entry/collection, cookie/token export,
license/key diagnostic dumps, proprietary algorithm reproduction, media capture,
advertisement suppression, TLS exceptions or DRM/entitlement bypass. Provider
authorization stays in an isolated browser profile. Any opaque exchange must
use a separate debug-only host with DevTools disabled, exact playback-route and
document/session/lifecycle binding, bounded payloads, explicit foreground start
and cleanup. Only closed availability/preparation/submission outcomes may enter
diagnostics. Initial helper-interface discovery may use the existing inspectable
profile but must return only closed availability labels, never opaque responses.

An additive debug prototype is implemented. The shared-dash capture comparison
reached readiness and returned RESPONSE_ACCEPTED for one anonymous live News
native Clear Key session on the test phone; see the
[runtime follow-up](native-access-experiments.md#broker-runtime-follow-up--2026-10-06).
Its session closes before publishing that result. Native playback, other
content/device compatibility and durable licensing remain unverified.
A public SDK/loader was not found. A native playback experiment needs its own
bounded session-ownership design; never reuse this probe's response or closed
session for a different native session.

### Offline unchanged-helper initialization

The October 7 [offline helper-runtime experiment](native-access-experiments.md#offline-unchanged-helper-initialization--2026-10-07)
loads a hash-pinned public asset and initializes its unchanged helper factory
only, in a disposable network-disabled/read-only/resource-bounded container.
It accepts no provider identity, challenge, response or browser state and never
calls the returned processing operation. Provider exports remain inside the
context; diagnostics are fixed categories, booleans and bounded counts.
Node `vm` is not a security sandbox, so real provider code must not be run on
the unrestricted host. No proprietary module body is committed, guest/bootstrap
algorithm reproduced or live licensing boundary changed by this probe.

The additive [runtime-cached Android case](native-access-experiments.md#runtime-downloaded-cached-helper--2026-10-07)
downloads that exact reviewed public asset over ordinary HTTPS and verifies its
hash/size before atomic app-cache storage and on every reuse. Provider code is
not packaged or committed; no unreviewed version is automatically executed.
A separate debug process/profile executes initialization only under an owned
origin, exact intercepted resources, network/cookie/storage restrictions and a
CSP without inline/eval/connect/frame/worker/media permission. No identity,
challenge, response, source or native bridge is supplied. Errors/rejections
produce fixed categories only; readiness settles before the runtime is destroyed.
The public-code cache is evictable, not credential/session storage. Existing
playback/licensing cases and their bounds are unchanged.

### Native News playback comparison

After the response-acceptance result, the user explicitly directed continued
implementation toward the separate native playback case. The additive debug
comparison keeps the existing broker process/profile and exact anonymous News
page, with DevTools off and no credential entry. The default one-exchange,
request-only and original-page examples remain available.

Media3 owns a fresh Clear Key session and generates its own initial challenge;
the existing unchanged browser helper returns an opaque response to that same
session. There is one initial exchange per playback attempt. Provisioning,
renewal, retry, offline keys, alternate license transport and response reuse
are refused. The prior acceptance-probe response/session is never imported.
Media3 owns response bytes after handoff; application code must not wipe them
while the library is using them. This does not promise secure-memory erasure.

Playback uses the exact DASH URI advertised by anonymous News metadata, with
bounded HTTPS GET requests restricted to exact initialization/index/segment
files resolved from that manifest by Media3 on the same News CDN. No browser
cookies, provider credentials or authorization headers reach native media
requests. Redirects, foreign sources and DRM datasource requests fail closed.
The native budget is two foreground minutes; navigation, Stop/background and
deadline cancel the browser wait before releasing the native player/session.
The original provider player and its advertisements remain intact. Optional
original-video muting is an explicit audio-isolation control, not ad removal.
No protected video is recorded, copied or re-encoded. Native frame/audio,
licensing lifetime, ad equivalence and broader content compatibility remain
experimental until device observations establish each property.

The initial guessed `/channel/abema-news/` media root proved incorrect and is
not used for native segment requests. It remains required for the advertised
News MPD itself. Every loaded MPD is structurally preflighted and must retain
the initial public key-ID set; Media3 handles standard BaseURL/template
resolution. There are finite caps on expansion, generated paths and manifest
snapshots. One prior declared-file snapshot supports in-flight refresh work;
all snapshots close with playback. No directory or whole-CDN wildcard is used.
Finite dynamic indexes are intersected with the advertised history window when
its epoch/depth are known; their entire closed-period history is not admitted.
Actual segment boundary times exclude expired/beyond-lookahead timeline tails.
For dynamic indexes, at most the two-minute attempt's future segment numbers
are generated for URL admission; this neither fetches nor makes future media
available. Actual requests still follow Media3 and the foreground budget.

This debug comparison explicitly substitutes direct UTC timing from the phone's
wall clock in the native manifest model, preventing Media3's implicit SNTP or
external HTTP clock synchronization. That clock's accuracy is an experimental
assumption. The original browser manifest/player is not modified. No extra
clock endpoint, credential, advertisement or DRM behavior is thereby authorized.

### Additive free replay source comparison

The user approved a separate native free-sumo replay case, and subsequently
requested native live/live and replay/replay pairs. The first replay prerequisite
is an explicit debug source-observation extra in the existing isolated broker
process. Only `https://abema.tv/video/episode/394-72_s10_p8529` is admitted;
the News and earlier modes remain unchanged. Unchanged original dash.js
`initialize`/`attachSource` calls are observed without changing their arguments,
receiver, results or original playback. Only closed source-shape/CDN categories
leave the observation boundary. No query-bearing source, cookies, opaque
payload or source URL is logged or persisted. A changed selected source revokes
the one-player binding. This prerequisite does not fetch native replay media
or issue a native license request. Native replay remains unverified.

The user subsequently approved a separate replay-native flag that can hand off
the exact original selected signed manifest URL transiently inside the same
application/device. It admits only the exact DS VOD CDN candidate and the fixed
episode identity; the older source-only and News flags remain unchanged. The
candidate comes from [maintainer-authored public integration configuration](https://git.drmlab.io/Mike/Unshackle-Services/src/branch/main/AbemaTV/config.yaml),
not an official API or proof of the current source. Runtime `DS_VOD_AKAMAI`
classification must match before native fetching. Unknown sources fail closed.
No URL/query is logged, persisted or reconstructed; browser cookies and headers
are not copied. The query is not appended to segments automatically. Native
requests use ordinary verified HTTPS/no redirects and only exact MPD-declared
files on the same exact CDN, under the existing two-minute foreground budget.
The same fresh native CDM and unchanged one-initial-exchange browser helper are
used; source/DRM changes are not permission to retry or broaden this policy.
The exact source/readiness is checked again after the initial MPD fetch and
before native player construction. Source binding is a startup/handshake check,
not cancellation of an already-sent fetch at the instant the provider changes.
Source replacement revokes handoff while its observer is installed. After the
one-shot response is consumed, helper hooks restore; same-document transitions
thereafter are not detected by that observer and remain an unresolved limit.

The additive native LIVE/REPLAY pair uses these same ABEMA source/license
boundaries and the existing same-device encrypted Twitch LOCAL grant. Twitch
validation/access run in the broker-process worker, not in the WebView. Stored
grant identity is checked before validation/access, on the native loader with
at most one disk/decryption check per second, and by a five-second foreground
worker poll. The shared budget sees cheap state only. Cross-process Forget or
replacement is bounded detection, not atomic revocation; no store migration or
new authorization is automatic. Both players prepare paused under a shared
foreground deadline and one presentation audio-focus owner. The user approved
raising only these pair experiments to five minutes on October 7 to allow
coordinated listening; earlier single-player/same-Twitch cases keep two minutes.
The cap still starts at native preparation, never renews, and ends immediately
on background, Stop or invalid authorization. Joint
Play waits for original ABEMA pause/mute confirmation; a newer Pause, seek,
focus loss or teardown invalidates that asynchronous Play completion. The
original WebView/player stays attached and none of the licensing limits expand.

The October 7 refresh-refusal diagnostics add only closed parser reason enums
and bounded structural counts, emitted on summary changes. A refusal's counts
describe the visited prefix, not the entire document. No raw XML, identifier,
hash, attribute value, URL, opaque payload or exception text is logged. Parser
acceptance, initial ID-set binding and licensing/source rules remain unchanged;
absence of default IDs does not establish clear media or permit a fallback.

The separately approved `LIVE_TRANSITIONS` comparison permits only a wholly
declaration-free refresh after an initial protected native manifest. It adds a
bounded local-name/namespace protection-marker audit and initial-baseline-known
scheme/value/scope binding; new protected IDs, protection shapes or marker
shapes refuse. Before publishing declared media paths, the declaration-free
branch also requires every parsed Media3 representation to lack DRM init data.
No declaration or period is stripped, and absence of declarations is not proof
of unencrypted samples. Opaque payloads remain unread. The policy is transient
and owned by one serial manifest loader; only closed verdicts are logged.
Its opt-in five-minute DRM-session keepalive preserves the existing session
across clear intervals, not a cached response or second exchange. Player release
on Stop/background/error/deadline still releases it. The older strict cases,
clear-sample/key requirement, single exchange, no renewal/provisioning, source
binding, exact-file policy and unchanged original helper remain intact.

The later `LIVE_TRANSITIONS_ALIGNED` and fixed 130-second `..._LATE_START`
comparisons add a one-shot arm for the **unused initial** helper only. The old
two-minute capture deadline still must be live and READY. Native preparation
supplies at most its remaining five-minute foreground budget; the helper's
independent ceiling is document start plus seven minutes, with no rearming or
revival after use/expiration/Stop/pagehide. Native run/browser/exact-route guards
and a three-second boolean arm acknowledgment fail closed. The late start uses
the existing budget and resolves native sources/Twitch leases only afterward.
Pending starts cancel on lifecycle/Stop and cannot restart in the background.
No response cache, renewal, second exchange, provisioning, helper algorithm,
URL/source/identifier logging or provider authentication is added. Existing
strict and unaligned examples retain their two-minute helper lifetime.

The separate `..._ALIGNED_PREWARM` News comparison retains that same one-shot
exchange and requests standard Media3 initial preacquisition only after the
entire real-manifest parser succeeds, including declared-file publication and
an active-budget check. Its synthetic initialization format contains only the
already validated source IDs in the existing common PSSH, with no license URL;
actual MPDs/track formats are unchanged. The same non-multisession manager owns
ordinary playback and prewarming. Source preparation/release is forwarded
one-for-one; one held reference is dropped on final source teardown and cannot
rearm. Media3 queues initial work on its playback thread and guards release.
The broker is sealed before player release. Scheduling is not keys-ready;
only closed prewarm/request/keys/error markers are output. Session eviction can
still occur, but a second exchange remains refused. No response/key cache,
provisioning, renewal, offline license or provider-algorithm change is added.

Additive relative-control cases reuse these same fixed sources and boundaries.
The generic planner reads normalized timing/capability snapshots only, selects
one full A movement or opposite B movement before dispatch, and uses the
existing joint hold/seek/check/resume transaction. No unrelated timestamps are
subtracted. Partial steps, unavailable windows, reported ads and busy actions
refuse; uncertain platform/settlement failure never triggers another side's
seek. Mixed live/replay cases independently select the already bounded Twitch
source type and ABEMA policy; they do not accept arbitrary provider routes,
tokens, sources, helper lifetime or recovery inputs. Chosen side/movement and
closed result enums are the only new diagnostic values. Old examples remain.

Explicit Catch up A/B in those relative comparisons calls only the selected
live player's existing SDK default-position command after holding both. It
cannot become an automatic nudge fallback or request new source/auth/license
data. Any possible default dispatch invalidates the prior timing anchor;
bounded READY/current-window observation leaves both paused for explicit Play.
No reload, retry, renewal or foreground-budget extension is added.

The additive [preliminary native viewer](preliminary-native-viewer.md) accepts
only those four relative cases and reuses their exact source/auth/license
policies and guarded joint Play. Two TextureView-backed video surfaces permit
overlapping layout, not frame capture or protected-output export. The original
WebView remains attached/nonzero behind the viewer and available through setup.
Only the viewer Activity handles rotation/screen size in place; it does not
renew the five-minute foreground budget or recreate the helper/player group.
Other teardown conditions remain terminal. Audio controls map app-owned
overall/mix/mute state to existing bounded gain setters; no new browser or
opaque-message inspection is added.

The October 7 [product-flow prototype](prototype-ux.md) composes two independent
slots from the same four fixed source kinds, including duplicate selections.
Its dedicated `:prototype_player` process/profile does not import historical
browser sessions. Each ABEMA slot has its own unchanged helper and fresh native
CDM, with one initial exchange per slot and no cross-slot response reuse. Open
viewer explicitly starts a shared five-minute foreground budget, including
preparation; every original web player must confirm paused/muted before joint
Play. Failures/background/Stop close both. This is a new UX over unsupported
debug-only adapters, not a release integration or expanded provider permission.

The October 8 user-requested follow-up isolates ordinary feed and authorization
failures: the failed slot is closed and replaced with a safe error panel while
a healthy slot may continue. Both retain the same presentation deadline and
audio-focus owner. Each original player must confirm paused/muted before its
native playback starts; late callbacks cannot start a removed slot. Background,
Stop, deadline expiry and unsafe cleanup remain presentation-wide boundaries.
The additional fixed Twitch live choices are public channel identifiers; no
login grant, provider request, licensing or media-origin permissions expand.
Errors use closed categories and bounded numeric codes, never raw provider
messages, exceptions or source URLs. No device verification is claimed here.

The subsequent no-page startup uses a different `:prototype_cached_player`
process and `prototype-cached-player` profile, keeping the original case as a
comparison. A tiny owned document serves four pinned, runtime-downloaded public
code assets. The user subsequently requested removing our own CSAI-adapter
prerequisite. Its fifth-chunk preflight no longer runs during startup; existing
public-code cache files are not deleted. This debug path attempts the originally
selected direct replay content without an ad/analytics driver, Google SDK, ad
requests or fabricated ad-completion/tracking events. It does not claim equivalent
provider ad behavior or permission for distribution. It executes selected module factories, not application entry
callbacks, and delegates provider algorithms unchanged. The only network routes
admitted are reviewed guest, media-token, fixed replay-metadata, playback-resource
and initial-license APIs over verified HTTPS. Redirects, login pages, forms,
native JavaScript bridges, popups, permissions, remote scripts and original
media elements are unavailable. The same-origin guest request may create normal
provider cookies in this isolated profile; no cookie value is read, copied or
sent to the native player. Account passwords and existing sessions are not used.
The page keeps the transient guest identity. Since #1300 the media token and
source/configuration answers pass in memory to Kotlin and the core, which read
them ([shared core as the application](#shared-core-as-the-application--2026-12-08));
the native player receives the selected manifest and the fresh opaque CDM
response. The response helper's two arguments are the encoded fresh
provider envelope and that guest identity. No algorithms, keys, private response
bodies or provider assets are added to repository/APK. Logs contain only closed
stage/state categories, module counts/IDs and HTTP status. Actual access/DRM
rejections remain fatal. Server-stitched session URLs and unknown source modes
still fail when source resolution is not implemented; an ad-mode label alone is
not treated as evidence of a server-enforced completion receipt.
The existing shared foreground budget and one-exchange-per-slot limits remain.

The cached viewer's process-owned run retains route preparation, both feed
sessions, helper contexts and created routes before the Activity can receive or
discard them. Helper registration precedes WebView configuration. Cleanup
requires confirmed helper destruction before proxy clearing and matching clear
acknowledgment before closing a distinct backend once; cancelled preparation
must finish before releasing its routes. Uncertain destruction, dispatch,
acknowledgment or backend closure strongly retains the run and blocks replacement
admission across Activity recreation. Late or repeated callbacks do not establish
confirmation or release a replacement run. A safely closed failed slot can leave
its sibling playing under the original deadline; uncertainty stops the group.
Native receipts seal allocation before teardown and retain resources produced
by work already in flight. Failed stream/connection closure and a player-release
timeout remain unconfirmed even if a later close returns normally. Receipt
confirmation is required before route ownership can be released.
Cleanup failures are contained at cached-worker and internal player-stop
boundaries. Media-facing stream close exposes a fixed exception without a raw
provider cause or message; private receipt failure still blocks confirmation.
The existing explicit recovery actions remain, with no automatic process kill,
route fallback or new provider/media/license permission. The ordinary noncached
viewer and isolated metadata runtime retain separate lifecycle contracts. See the
[cleanup verification boundaries](prototype-ux.md#cached-viewer-cleanup-ownership).

The user subsequently approved the single-label `*-abematv.akamaized.net`
media-host family for this cached prototype only. Source path/query restrictions
and exact manifest-declared membership still apply; other network routes and
historical cases are unchanged. The explicit diagnostic exception is a bounded
no-backup origin-review journal: timestamps, decision/stage/rule enums and
`https://hostname/<redacted-path>` patterns, never signed paths or queries.
Unknown eligible origins are recorded PENDING and blocked before media access;
no journal entry grants permission. Explicit user approval/rejection is recorded
in [media-origin approvals](media-origin-approvals.md) and implemented as reviewed
compiled policy. Journal corruption/write/capacity failures stop the run.

The transport-wait follow-up adds only five boolean observations: callback
occurrence, preconfiguration order, existing exact configured-request match,
strict optional player association and standard top-document encrypted-event
occurrence. No additional URL getter, request field, body, header, initData,
identifier or opaque response is inspected/exported. The captured reference
clears on Stop; late callbacks/events cannot revive the helper. These bits are
diagnostic history, not readiness or proof of sample protection. The exact
boolean-only native schema refuses other shapes. Licensing and timers remain
unchanged.

### Explicit ABEMA playback inspection

The restrictions in this historical experiment describe ordinary `debug`;
the full-app local `inspect` variant follows its separate approval above.

The user authorized an inspectable ABEMA WebView experiment on 2026-10-06.
The `debug` APK alone adds `AbemaInspectionActivity` in the existing application,
with a separate `:abema_inspection` process and `abema-inspection` WebView data
directory. This avoids enabling the process-wide debugger for ordinary provider
or authentication panes. It requires Android 9/API 28 for profile isolation and
does not fall back to the ordinary profile on older devices. The diagnostic
profile persists across runs; no account cookies are imported, and no site data
is deleted. Provider-created guest/session state may still exist in this profile.

The native warning identifies broad DevTools access and prohibits credential
entry. Only fixed News and known sumo replay pages may navigate top-level;
popups, external intents and other routes close or refuse the experiment.
Protected-media permission remains narrowly available to ABEMA, while other
permissions are denied. TLS, safe browsing, file access and mixed-content rules
remain intact. The APK adds no page scripts, native bridge, license helper, body
interception, key access or native playback handoff. The optional startup
collector exception below adds its own temporary observer. Debugging is disabled before
teardown on pause, close, blocked navigation or renderer loss. Release contains
neither this activity nor its resources; the existing browser laboratory is unchanged.

DevTools is not a metadata-only security boundary: while enabled, the authorized
local debugger can inspect sensitive page state. Route guards cannot prevent a
provider from presenting inline account UI on a playback route. Do not enter
credentials, inspect account UI, request cookies or response bodies, export HAR,
or dump raw protocol events. The repository's `scripts/abema-inspection.py`
collector emits only closed license-host route markers (including an “other”
route label), aggregate network counts, setup confirmation, HTTP status and
response-type classifications, stops at non-playback navigation, and has bounded
duration/output. The later user-approved coverage extension recursively attaches
only to related dedicated workers with ABEMA asset/blob origins and child frames
on the same fixed playback routes. It does not discover browser-wide targets,
attach service/shared workers, pause JavaScript or inspect refused targets.
Optional media diagnostics emit only closed event categories, CDM/key-system
classification, reported encryption schemes and a small set of booleans; player
identifiers, source URLs, titles, track details, messages and error data are not
output. Target/session and media-output ceilings are separate from the license
event ceiling. Unknown or unsupported coverage is not evidence of absent DRM.
Raw CDP messages can contain sensitive metadata transiently in
the collector process; they are not saved or printed. The collector does not
send challenges, replay licenses or inspect their contents. This exception is
for the separately selected playback experiment, not general account inspection.

The additive `--handshake-metadata` option also reports closed resource/API/
license/other-provider origin categories, HTTP method categories, post-data
presence (not its content), response status/MIME and bounded event order.
It sends the same CDP commands as the default collector: no Runtime, page
injection, body/header readback or new native bridge. It emits at most 64
sequence markers and retains at most 64 internal session-scoped request IDs;
aggregate counts continue after output saturation, with tracking limits marked.
Origins do not prove business operations, and omitted/limited traffic does not
prove absent authorization or licensing. Paths, queries and hostnames remain
absent from diagnostic output.

The independent `--handshake-role-metadata` option adds a finite exact-host
configuration-role map and closed resource, media-token-candidate, DASH-license,
HLS-license or other route labels. License labels require a known license host;
resource/media-token candidates require their statically observed GET/path shape.
The media-token classifier checks only the five fixed raw query names, never
their values. Output contains bounded path-segment count, query-presence boolean,
method/post-data presence, status/MIME and boolean-or-unknown cache indicators.
Missing indicators remain unknown; false disk-cache alone does not prove a fresh
network exchange. Request/cache correlation is session-scoped and resets on
redirect. Role/route agreement is not exact URL or response-body identity proof.

Each of seven roles has a 16-marker output budget and 16 tracked-request ceiling;
other-route traffic has a four-marker/four-request sublimit, preserving room for
recognized routes. Limit notices and aggregate route counts distinguish output
saturation from zero observations; failures count only retained correlations.
This flag sends no additional CDP commands and reads no bodies, cookies, request
headers, tokens or license data. Static configuration roles and observed HTTP
success do not establish native authorization, entitlements or helper permission.

The user subsequently authorized startup candidate/support diagnostics. The
separate opt-in `scripts/abema-eme-startup.py` enables Runtime events and installs
`abema-eme-startup.js` before an ordinary reload of the selected original page.
Its main-world observer is active only on the exact two playback routes in the
top frame, without query/fragment. It passes EME capability calls through with
the original receiver/arguments and returns the original promise; no request
configuration, fulfilled object, rejection reason or DRM-session method is read.
It emits only a fixed key-system category and request/accept/reject/throw result,
with at most 16 calls. Only nonce-tagged primitive console strings from the
verified default main-frame execution context are accepted, capped at 35 unique
markers. Setup aborts on forbidden navigation; reload is bound to the last
verified loader when available, and additional main-document navigation stops
the run rather than reusing request IDs. Other console arguments, previews and
stacks are suppressed. Page markers remain untrusted diagnostics, not an
authentication/security boundary.

This is observational instrumentation, not perfectly passive collection: it
changes method identity and adds promise handlers, affecting unhandled-rejection
bookkeeping. It neither changes capability results nor forces a DRM selection.
Accepted capability requests do not establish the selected/attached playback
CDM. The wrapper restores its captured method on timeout, pagehide or the next
out-of-route call, without overwriting a later provider replacement. Timers can
be throttled; per-call/outcome deadline checks independently suppress late
observation. Future-document registration removal is acknowledged, but does
not restore the current document; close the isolated inspection activity after
every run or failure to destroy it. No profile/site data is cleared. The older
metadata collector remains unchanged and does not inject scripts or enable
Runtime. Neither tool pauses JavaScript or requests bodies, cookies, keys,
source, configuration objects or native handoff.

### Inspectable browser laboratory

The `diagnostic` Android build type is a separate, deliberately inspectable
application: `net.fstab.tachiai.diagnostic`, labeled **Tachiai Browser Lab**.
It uses the shared development signing identity, never a production key. Its
separate application ID provides separate app-private browser storage; it does
not import the regular application's provider sessions. The diagnostic manifest
removes the provider application's activity and registers only the fixture
launcher, so ordinary debug intent extras cannot enter an authentication probe.

The laboratory enables WebView DevTools, permits screenshots by omitting our
`FLAG_SECURE`, and uses normal browser script dialogs. Those differences are
intentional diagnostic capabilities, not production defaults. The visible
banner identifies this mode. Its only content is a credential-free app-owned
layout/dialog fixture; remote resources, other packaged assets, external
navigation, popups and permissions remain unavailable. It contains no native
JavaScript bridge and does not collect entered prompt text. TLS, safe-browsing,
mixed-content and file-access protections remain unchanged.

Ordinary `debug` paths and the `release` APK retain their existing provider protections
and do not contain the laboratory activity/assets. The separately selected debug
ABEMA exception above does not extend this laboratory. Debuggability is process-wide,
not an authentication-safe per-pane toggle. The laboratory must not be extended
to live authentication inspection as a workaround for a rejected tool action.
It verifies hosting and diagnostic access, not Twitch's actual page layout,
authentication compatibility, or a solution to its transient blank rendering.

## Script and bridge isolation

A provider page must not receive a broad `addJavascriptInterface` object. A
compromised page or provider-side cross-site-scripting bug could otherwise call
native methods with the application's authority.

Prefer evaluating small commands into an allowlisted page and reading narrow,
structured results. If asynchronous page-to-native messages become necessary,
validate the source origin, frame, message version, command set, and payload
size before accepting them.

Shared provider scripts must be packaged with the application or loaded from a
project-controlled, integrity-protected source. They must not be updated from
an arbitrary remote URL merely to repair a selector.

### Provider code origin — #840

The user approved this as a general practice for every provider on
2026-11-30. Provider-supplied code never runs in the app's own origin, so it
cannot reach the app window, its storage, or any native bridge the app
exposes.

In the web and desktop interface, each provider's frames load from that
provider's own origin:

- `tachiai://abema` in the desktop app;
- `http://abema.localhost:<port>` on loopback development and test servers.

Elsewhere there is no isolated origin, and the provider's frames are
unavailable. The app reaches a frame only through one `MessagePort`, handed
over after it checks the frame's window and origin. The frame checks the
app's origin in turn. The app validates every reply as untrusted data, and
never reads the frame's document or globals.

Today this covers ABEMA's pinned public bundles: the computation host that
runs them in workers, and the replay player that loads them. Twitch playback
runs no Twitch-supplied code. Any provider that later needs its own code gets
the same treatment.

### Desktop routes bridge — #830

The desktop app's main process keeps saved route profiles and runs routes. The
app reaches them through one preload in the app window's top frame. It exposes
only listing route summaries, adding (a name and imported text, parsed again
in main), removing, change notifications, reporting each provider's first
route, and waiting for a provider's route to be ready. Private configuration
never returns to the page. Preloads do not run in subframes, so provider frames never see the
bridge; main also refuses any call that is not from the main frame of an app
window showing the app page, or whose arguments are not the exact expected,
bounded values. Provider frames are also sandboxed: they may run scripts in
their own origin but not navigate, open windows or submit forms. The app session's only proxy is the route dispatcher, whose
fresh loopback credentials are answered only for its exact port and realm; it
reaches each route's sidecar with that sidecar's own fresh credentials, and
refuses a routed provider's hosts rather than send them direct. After any
change to which route carries a provider, connections opened under the
previous choice are closed. Nothing logs profiles or credentials.

### Desktop Twitch grant storage — #975

The desktop app keeps each provider instance's Twitch grant record, the shared
model's record (#991) as on Android, in its main process, encrypted with
Electron `safeStorage` (`model-twitch-grants/<instance>.bin`)
with the same keyring and ciphertext checks as saved routes and ABEMA grants,
instead of in the app origin's IndexedDB. Android keeps it in Keystore-protected
storage. Without a usable OS keyring (Linux's fixed-key `basic_text` fallback)
Twitch accounts are unavailable rather than stored weakly. Forget then deletes
the file, as ABEMA's Forget does, and reports revocation as unconfirmed because
the grant cannot be read.

Only storage moves. The page still makes Twitch's device-flow, validation,
refresh, revocation and Helix requests, so it reads the grant through the
bridge as the browser reads it from IndexedDB. The encryption protects the grant
at rest, not from compromised app-origin script. ABEMA's bearer stays in main
because main also makes ABEMA's account requests. The bridge, in the same
preload, offers reading, compare-and-set replacement, Forget and the one-time
move of one instance's record. Main refuses any call that is not from the app
window's top frame, or whose instance id or revision is invalid, refuses a
record the shared model does not read for that instance in its own form, and
bounds the stored record to 16 KiB. After a change, main sends only the
instance id to other app windows. Nothing logs a grant.

Records an earlier desktop build saved in IndexedDB move once, at startup. Main
migrates each one with the shared model and saves it only when that instance
has no protected record, then reads the encrypted copy back and compares it.
Only after that does the page delete its IndexedDB copy, and once every record
is gone it deletes the database. A crash, a refused save or unavailable OS
encryption leaves the IndexedDB copy for the next start. A record the model
refuses is not sent: it is deleted, unrevoked, and that account reads as not
connected (user decision,
[#1858](https://github.com/altendky/tachiai/issues/1858); the browser app keeps
it under #991 Q9). Main's own former files (`twitch-accounts/<instance>.bin`)
are migrated the same way when first read, and one the model refuses is
deleted too.
Forget also deletes an instance's copy that has not moved yet (revoking it when
it can be read), so a later move cannot bring back a forgotten grant.

## Media boundary

Focus mode changes layout around the original provider player. It does not
capture decoded frames, remove DRM, record segments, suppress advertisements,
or retransmit content.

On iPhone and iPad the app does not pass on a playlist's marks for
advertisements that the player would have to load separately, so they are not
shown, as Android's player ignores them (user decision, 2026-12-14,
[#1722](https://github.com/altendky/tachiai/issues/1722)). Advertisements in the
stream itself play as delivered, and this allows no other suppression.

Screenshots and screen recording may yield protected black surfaces; Tachiai
must not attempt to bypass that behavior. Diagnostic capture should be limited
to Tachiai UI and non-sensitive textual state.

## Distribution trust

People installing a sideloaded APK must trust the binary that renders provider
login pages. Keep the project source available, make builds reproducible where
practical, publish checksums, use a stable signing identity, and clearly label
debug or experimental builds. Never commit signing keys.
