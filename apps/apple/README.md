# Apple applications

SwiftUI applications for iPhone/iPad (`Tachiai-iOS`) and Apple TV
(`Tachiai-tvOS`), sharing `Sources/`. The iPhone and iPad app is being built in
slices ([#1607](https://github.com/altendky/tachiai/issues/1607)) with Android's
UX and iOS's own controls
([UX-030](../../docs/src/project/ux-variations.md)). So far it has the streams
screen, the Routes page with
[sending a route to another device](../../docs/src/project/route-transfer.md#apple),
the Providers page, a Twitch and an ABEMA provider's
page with its Provider text settings, the viewer and the Open-source licenses
pages. Of ABEMA's streams, episodes
and live channels can be watched; broadcasts can only be found and added. The
[Apple TV app](#apple-tv) shares those screens in Android TV's versions,
without what tvOS lacks
([#2039](https://github.com/altendky/tachiai/issues/2039)); it has run only in
the Apple TV Simulator.

| Part | Contents |
| --- | --- |
| `Sources/`, `UITests/` | Both apps' and their UI tests' sources. The project uses these folders as they are, so adding a file needs no project edit |
| `Phone/` | The iPhone and iPad app's screens, used the same way. The Share extension and the Apple TV app compile them too, except those each target lists as exceptions. A new screen that uses `UIApplication` needs to be added to the Share extension's, and one that tvOS cannot build, such as a web view, to the Apple TV app's or behind `#if` |
| `TV-Info.plist` | What the Apple TV app's generated Info.plist cannot say in a build setting |
| `Share/`, `Share-Info.plist` | The iPhone and iPad app's [Share extension](#share-extension) |
| `RouteBridge/` | The Go route bridge behind `TachiaiHost`'s `RouteBridge`, in both apps and the host's tests |
| `routebridge-tvos/` | A Go module that pins SagerNet's gomobile fork for the route bridge's Apple TV slices (see [Building on a Mac](#building-on-a-mac)) |
| `Phone-Info.plist` | What the iPhone and iPad app's generated Info.plist cannot say in a build setting: the files it opens, and the Bonjour service, local network and camera use of sending a route |
| `Phone.entitlements` | The App Group of the iPhone and iPad app and its Share extension, which CI's device build signs ad hoc |
| `TachiaiHost/` | A Swift package for host code that needs no UI framework or web view: the renderer for the core's text, the encrypted record storage, Twitch accounts, routes, what the screens show, and playback, with their unit tests |
| `TestMedia/` | Generated clips the tests play (see [Playback](#playback)). Debug builds of the iPhone app contain them for `PairStartTrial`, with the synthetic captions `frame-text-*.jpg` for the [text recognizer speed check](#text-recognizer-speed-check); no other app contains any |
| `build/routebridge/apple` (generated) | `Routebridge.xcframework`, the Go route bridge for iPhone, iPad and Apple TV, and the notices of what it links |
| `build/core/apple/TachiaiCore` (generated) | A Swift package with the core's bindings as the module `TachiaiCore`, the Rust library they match, and the conformance vectors' texts for the host's tests |

The core's `Text` is its own type. In the apps a plain `Text` is SwiftUI's, by
a module-wide alias, and the core's is `TachiaiCore.Text`.

## Building on a Mac

Build the Rust library and its Swift bindings first, and the Go route bridge;
Xcode runs neither Cargo nor Go:

```sh
mise run core-apple          # or: bash scripts/build-core-apple.sh [rust-target ...]
mise run routebridge-apple   # or: bash scripts/build-apple-routebridge.sh
```

The first writes the `TachiaiCore` package and `build/core/apple/licenses/`, which
`Tachiai.xcodeproj` references. Run it again
after any core change; UniFFI checks that the library and bindings
match. Run the second again after a change in `apps/android/routebridge` or
`routebridge-tvos/`. It builds one `Routebridge.xcframework` with an iPhone
and an Apple TV device slice and their arm64 Simulator slices. The iPhone's
are built with stock gomobile, at the version the bridge's `go.mod` pins. Stock
gomobile cannot build for tvOS
([golang/go#63190](https://github.com/golang/go/issues/63190)), so the Apple
TV's are built with [SagerNet's fork](https://github.com/sagernet/gomobile),
pinned with its checksums in `routebridge-tvos/go.mod` and `go.sum`
([#2039](https://github.com/altendky/tachiai/issues/2039)). That module
requires the same bridge, whose dependencies resolve to the same versions;
only the packaging differs. Then open `Tachiai.xcodeproj` and run a scheme on a Simulator. A
scheme's tests are its UI tests and `TachiaiHost`'s unit tests (the
`TachiaiHostTests` target).

Each app bundles the notices of the Rust dependencies its slices link, the
standard library's and Tachiai's own licenses as `tachiai-core-licenses/`, the
path the Android app ships them under. The iPhone and iPad app lists them under
Open-source licenses, with the route bridge's Go dependencies' notices in
`routebridge-licenses/`. The Apple TV app bundles both and shares those
pages.

The project file is maintained by hand. XcodeGen generated it once; it is not a
build dependency.

## Stored records

`RecordStore` keeps each record as Android does: one AES-256-GCM file per
record, under its own key and bound to its name, replaced atomically. The
files are in a directory excluded from backups. The keys are Keychain items for
this device only, usable from the first unlock after a restart. A missing key,
a key that cannot be used now and an unreadable file are three different
errors; none of them resets or replaces the record. Only an absent file means
that nothing is stored.

The iPhone app keeps them in its App Group, so that a Share extension can read
them too ([#1841](https://github.com/altendky/tachiai/issues/1841)): the files in the
group's container (`Library/Application Support/records`) and the keys in the
group's Keychain access group. `AppGroup` finds the group's name from the
app's bundle identifier, since the tool that re-signs the app renames both
(xtool's `XTL-<id>.` prefix). `RecordLocation` moves the records there once
from the app's own Application Support and default Keychain group: it copies
the keys and then the files and reads each copy back, a rename commits the
move, and only then are the old ones removed: the directory renamed aside
first, and each key only once its copy holds the same key. An interrupted move
is made again at the next launch. Without the group, or when the move fails,
the records stay where they were. Records that a build without the group
writes after the move are kept where it wrote them and reported, never
removed. Each launch writes where they are to the
device's log (`TachiaiRecordStorage`, statuses and counts only).

The app and its Share extension change the same records, each in its own
process. Every change (a write, an update, a deletion or a clearing mark)
holds a lock on the file beside the directory (`records.lock`, which the move
also holds) from its read to its write, so neither loses the other's change
and a record's first key is made once. It is held only while one change is
made, never across a suspension: iOS ends an app that is suspended while it
holds a lock on a file in a shared container. Reads take no lock, since each
file is replaced whole. The extension uses the records only once the app has
moved them, and never moves or creates them itself.

The iPhone Simulator's Keychain refuses the unsigned apps CI builds, so the
unit tests use a stand-in for it. The app stores its routes, its Twitch and
ABEMA accounts, each provider's streams and the feeds' choices. A write never replaces a record
whose key is gone; only the user's Connect or Forget replaces an account that
cannot be read.

## Share extension

`Tachiai-iOS-Share` is Android's share entry, **Add to Tachiai**
([#1841](https://github.com/altendky/tachiai/issues/1841)). iOS offers it for shared text and web addresses; it takes one attachment, a web
address or plain text, and refuses files and rich text. The shared model's
link rules (`SharedItem`) read it as one bare public ABEMA link, and only its
identifiers and Tachiai's own title are kept. The sheet is Android's
`AbemaShareActivity`: the item, its availability line and the ABEMA
providers to choose, then that provider's Manage streams (`SharePages`, the
app's `ProviderInstancePage` without the provider's details) with the item
previewed in Find streams once the streams are read. Add saves it; Done, once
it is saved, and the share screen's Cancel close the sheet and return to the
app that shared. iOS shows it as a sheet over that app (UX-046). As on
Android, when the app that shared leaves the screen, a shared item not yet
handed to a provider is discarded, and Manage streams closes its streams and
routes and drops an item not yet previewed; it reads them again on return.

The extension is its own process, with the app's records in the App Group
(see [Stored records](#stored-records)), its own routes (the same Go bridge)
and ABEMA's pages in its sheet's window. It reads the saved ABEMA account for
My List and History but never renews or changes it, and it has no sign-in,
Twitch or playback. Until the app has moved its records into the group, the
providers cannot be read: the sheet says so, and Retry looks again. The app
reads the streams again when it next comes to the front.

A Debug build writes the extension's steps to the device's log, category
`share`, never the shared text, a link or an account:

```text
TachiaiRecordStorage PLACE outcome=APP_GROUP
TachiaiShare INPUT outcome=ITEM
TachiaiShare CHOICES count=1
TachiaiShare PAGE outcome=OPENED
TachiaiShare END action=DONE peak=74
```

The first line is `outcome=NONE reason=NOT_MOVED` (or `NO_APP_GROUP`) while
the records are not in the group. `peak` is the process's peak resident memory
in MB: iOS ends a Share extension at about 120 MB.

## Apple TV

`Tachiai-tvOS` ([#2039](https://github.com/altendky/tachiai/issues/2039))
opens on the streams screen and compiles `Phone/`'s screens, with tvOS's own
controls and focus ([UX-030](../../docs/src/project/ux-variations.md)).
Android TV's screens are its specification, and its screens follow them as
described below. Among their differences from the iPhone's:

- the ABEMA account section signs in by QR code only, as Android TV's does
  without its email items, which need WebKit (UX-052);
- no Copy in the viewer's Status panel, as on Android TV;
- in the viewer, no touch on the feeds; ⋯ More is SwiftUI's menu;
- the reorder handle's Move earlier and Move later are a menu, as on Android
  TV;
- no on-screen Back: the remote's Menu button goes back (UX-054).

Twitch's sign-in is Android TV's: its QR code and code, without Open Twitch
activation, and Cancel takes the focus once they show.
The `television` environment value (Android's `LocalTelevision`), true only on
Apple TV, is for the views that follow the core's TV rules, such as the ABEMA
account section's and Twitch's sign-in.

The streams screen is Android TV's picker: Feed A and Feed B head the feed
columns, and each stream and episode has a labelled A and B button, "✓ A"
filled in the primary colour while the feed has it, in place of the iPhone's
checkboxes. Focus starts on Routes, returns to what opened a page when Back
closes it, and starts on Routes again after the viewer. A series' Episodes page
opens with Back focused, and Menu closes it onto the series' Episodes button.
While Watch still checks the connections, Menu asks "Stop playback?". The ⋯
menu has Open-source licenses only, and Restart in "Playback recovery
required" closes the app, as on iPhone (UX-037). The app's
Info.plist allows HTTP to the device itself, for the gateway, as the
iPhone's does.

The viewer takes the remote as Android TV's does. The focus starts on
Play/Pause, and the controls stay while one of them has it. Menu closes a
scrub bar's choice, then a panel, then the controls, then asks "Stop
playback?", whose Keep watching has the focus first. While the controls are
hidden, Left and Right skip 10 s and flash the position, Select shows them on
Play/Pause and Up or Down on the control that had the focus last, never Stop.
The scrub bar takes the focus; Left and Right choose a position, faster while
held, and Select, a second's rest or leaving the bar commits it. Play/Pause
plays and pauses, and other remotes' Fast-forward and Rewind keys skip 10 s,
through the system's remote commands (see [Remote commands and Now
Playing](#remote-commands-and-now-playing)). A swipe on the Siri Remote's
touch surface does what its arrow does. The video fills the screen, and the
controls keep within tvOS's safe area. The screen stays awake while the viewer
is open.

A panel opens with its Back focused, or the control of it that had the focus
last, and Menu or its Back closes it onto Audio, Timing or ⋯ More, whichever
opened it. In the Audio panel Left and Right step the volume and the balance
by 5, faster while held, and the balance keeps the focus until its end, where
the nudge beyond it takes it; Up from a feed's Mute goes to its side's nudge,
and Select held on a nudge nudges again. A control
that is disabled while it has the focus, such as Quality's Save while it
saves, has it back once enabled, and Select meanwhile presses nothing else.
For a pair, ⋯ More has Floating feed position and Floating feed size, which
place the floating feed in a corner and size it. While a menu is open the
controls stay. A side panel keeps within the safe area, and the video beside
it keeps clear of it. Status text longer than its panel scrolls by half of
what shows with each Down, to its end, and back with Up to its Back.

The Providers page, a provider's page with Manage streams and Find streams,
and the open-source licences follow Android TV's focus: every row and section
heading can be reached from above or below, Find streams' tabs are one row the
focus moves along, Down from them reaches Search streams without opening the
keyboard, and a notice's text takes the focus and scrolls with Down and Up.
Their headings are the first row of their content and scroll away with it,
as on Android TV, in place of tvOS's navigation bar.

The Routes page is Android TV's, without Import file, Set up Proton or Set up
Windscribe, since tvOS has no file picker or browser (UX-053): its heading's ⓘ
help ends with Proton's and Windscribe's steps, which say to download the file
on another device and paste it into Paste / enter manually with an iPhone's
keyboard. Focus starts on that ⓘ, on the Routes page and its preview alike
(UX-054); Back from the preview gives it to Paste / enter manually, and a
deleted route's to the ⓘ. Delete route? has Cancel focused first. In the
Simulator a line break typed on the keyboard never reaches manual entry;
whether an iPhone's keyboard pastes a WireGuard file with its line breaks is
not known yet. The model accepts a WireGuard file that arrives on one line
([#2054](https://github.com/altendky/tachiai/issues/2054)). Receive from
another device takes a route sent from an iPhone or another device instead
([#2041](https://github.com/altendky/tachiai/issues/2041)); its Send to another
device offers pasted text and the saved routes, with no Choose a file or Scan
QR code, since tvOS has no file picker and the Apple TV no camera.

The app's only evidence is CI's unit and UI tests on an Apple TV Simulator and
its unsigned device build. It has not run on Apple TV hardware and has no
installable build, so two players at once, DRM, decoding, audio output and
memory there are unverified, as is Text in video's recognizer, which links
ONNX Runtime built from source for tvOS
([#2052](https://github.com/altendky/tachiai/issues/2052)). ABEMA's sign-in
with an ABEMA ID and one-time password is in, as on Android TV. Left for later
are ABEMA's sign-in on TVs with an emailed code
([#2040](https://github.com/altendky/tachiai/issues/2040))
and keeping within tvOS's storage limits: where the records are kept, the
provider-data store's cap, purgeable caches and the rewind buffer's memory
([#1979](https://github.com/altendky/tachiai/issues/1979)).

## Twitch accounts

`TachiaiHost/Sources/TachiaiHost/Accounts/` signs in, keeps accounts and gives
their tokens to playback and the stream lists. The shared core orders every
step (`twitchSignInApply`, `twitchUpkeepApply`); the host sends the requests and
keeps the records.

| Type | What it does |
| --- | --- |
| `TwitchAccounts` | The app's accounts, one `TwitchAccount` for each provider instance; playback's `TwitchAccess` |
| `TwitchAccount` | One instance's sign-in, checks, refresh and Forget, one at a time |
| `TwitchGrantStore` | Its encrypted record, changed only from the record it read |
| `TwitchAccountModel` | What the account's section of the page shows |

`TachiaiHost/Sources/TachiaiHost/Streams/` finds the account's streams and keeps
the configured ones. The core's session (`findStreamsNext`) decides what is
read, kept and shown; `StreamManagement` hosts it for the page.
`TwitchListings` (a `StreamCatalog`) reads its lists: Following, Live channels, a search, a
channel's videos and Continue watching, which is offered only after Twitch
refused a made-up token and answered the account's own.

Each request to Twitch has its own connection, as on Android: one kept from
before iOS suspended the app may be dead, and a sign-in's poll or a refresh sent
over it would be lost. When the app returns from the browser before its network
does, a sign-in goes on polling at Twitch's interval for up to 30 seconds. A
refresh is never repeated: Twitch's refresh tokens may work only once. A marker
is stored before one is sent, so it is never sent again, whatever stops the app:

| The app ends or leaves | Afterwards |
| --- | --- |
| while a saved account is validated | The account is unchanged |
| after the marker is stored, before the new tokens are saved | Left: the refresh finishes, if iOS gives it enough background time. Ended: reconnect needed |
| after the new tokens are saved | The new tokens are used |
| while the user approves a sign-in in the browser | Left: polling stops, and goes on when the app returns. Ended: the code is gone, and the earlier account is unchanged |
| after a Forget is accepted | Left: it goes on. Ended: the account is cleared, or stays unusable until Forget is repeated |

The device's log names how a sign-in ended and how the account stands, as on
Android, and never a token, code, address or account name. With the phone set up
[as for screenshots](#screenshots-and-launching-1551), `ios syslog` shows the
lines that begin with `TachiaiTwitchAuth`.

Cancel stops a check like leaving does: a refresh that has begun finishes, and
every other request stops. The page then shows the saved account, its lists say
that it is not verified, and it is checked again when the user returns to the
page or chooses Validate or a notice's Retry. The background time a refresh runs in is
`BackgroundTime.phone` (`Phone/BackgroundTime.swift`). `TestPages.swift` has the Debug builds' stand-in for Twitch, which answers
`-test-accounts <path>`: a UI test then connects, adds streams and watches the
replay at that path without reaching a provider.

## ABEMA

`TachiaiHost/Sources/TachiaiHost/Abema/` reads ABEMA as a guest, through
Android's [metadata runtime](../../docs/src/project/abema-metadata-runtime.md):
the project takes `metadata-runtime.js` and the script that starts it from the
Android app's assets.

| Type | What it does |
| --- | --- |
| `AbemaListings` | What the provider page lists (`Streams/`): channels, their programs, the schedule, a search, a series' episodes in their groups, links and titles |
| `SeriesEpisodes`, `PickerEpisodes` | The episodes of a configured series on the streams screen, as Android's `PickerCollectionEpisodes` and `CollectionEpisodesPage`, each series with an `AbemaListings` of its own |
| `AbemaGuests`, `AbemaRun` | One read: a page, its guest, and the core's requests and answers. The page ends with the read |
| `AbemaBundles` | ABEMA's public code, kept in the caches and used only when its SHA-256 is the one the core knows |
| `AbemaEpisodes` | Prepares an episode for playback, in a page of its own with Android's `native-bootstrap.js` |
| `AbemaLiveChannels` | Prepares a live channel the same way: its DASH manifest and, from ABEMA's own licence helper, its key, kept in memory |
| `AbemaScriptPages` | The page: the core's page without a browser (`ScriptPage`, [#1980](https://github.com/altendky/tachiai/issues/1980)), which runs the scripts in QuickJS-ng; its requests are made here, on the route, where its policy allows them |
| `AbemaWebPage` (`Phone/`) | The page in a `WKWebView`, which shows and keeps nothing, loads no script and starts its own once its policy applies; a Debug build launched with `TACHIAI_ABEMA_PAGES=web` uses it, to compare the two |

A finished broadcast's length is read once and saved with its stream, as on
Android. Nothing of a guest is logged or stored.

In Debug builds, `TestPages.swift` also stands in for ABEMA under
`-test-accounts`: a UI test opens a series' episodes and prepares one through
the real page and page scripts, with made-up code and answers inside the
page.

## ABEMA accounts

An ABEMA instance's page has Android's account section: its status, Connect by
email (Open account once connected), and Sign in again, Check connection and
Forget account… in its menu. The rules and texts are the shared core's; the
flow is desktop's port of Android's (`apps/desktop/src/abema-account.ts`),
including automatic renewal while the app is open (#1777). Episodes, live
channels and broadcast slots play with the saved account; a slot with its
Premium and Chase and, on air, its channel in ABEMA's modern context (#1813).
The provider page's My List and History are the account's own (#1838).

| Type | What it does |
| --- | --- |
| `AbemaAccountModel` | The section: the core's session, actions and controls, and a sign-in from Connect until it is verified, cancelled or expires |
| `AbemaSignIn` | One sign-in page: its route, status line and what its extension observed |
| `AbemaGrantStore` | The shared model's grant record (`model-abema-grant-<instance>`, as on Android) |
| `RoutedAbemaAccount` | The profile and email checks over the instance's route, as Android's `AbemaAccountTransport` |
| `AbemaAccountAccess` | The viewer's account, as Android's `AbemaViewerStartup` and `AbemaAccountAccessOwner`: its read on each route before playback, each feed's validation, a broadcast slot's subscription read, and the re-check while a feed plays |
| `AbemaAccountLists`, `RoutedAbemaCollections` | The account's My List and History in Find streams, as Android's `AbemaCollectionAccountBinding` and `AbemaAccountCollectionsCatalog`: the account validated once for both, each list proven by its first page, and their pages over the instance's route |
| `AbemaPageAccount` | A feed's account, given to its page once both are ready (the page script's deferred account) |
| `AbemaRenewals` | Automatic renewal, as Android's timer, job, readiness and renewal operation: the hidden account page's grant, verified and saved in place of the saved one |
| `AbemaRenewalLedger` | The renewal plans in an encrypted record (`model-abema-renewal-jobs`, the core's ledger document) |
| `AbemaSignInScreen` (`Phone/`) | ABEMA's account page over the app, and its extension |
| `AbemaRenewalPage` (`Phone/`) | The same browser out of sight, for a renewal |
| `SignInTextReader` | The sign-in page's translation (#1936): the core's captures, reading and chips |
| `SignInPageTranslation` (`Phone/`) | The header's Translate checkbox, the page's snapshots and the chips over it |

The sign-in page is a `WKWebView` with the instance's own
`WKWebsiteDataStore(forIdentifier:)`, so ABEMA's login is remembered per
instance. WebKit refuses some identifiers, among them the default ABEMA
instance's, so the store's is a version 4 UUID made from the instance's
(`AbemaSignIn.store(for:)`); Sign in again clears it first, and deleting the instance removes it.
Its proxies are the instance's route; when the app returns from another app,
for example Mail for ABEMA's emailed code, the route is started again and the
page takes it. A content rule list blocks every load except the core's
filters (`abema_approval_resource_filters`), and the navigation delegate
applies the core's request rule to each page and frame. The page has ABEMA's
real user agent, no added script and no message handler.

On iOS 18.4 and later, an app-owned WebExtension (`WKWebExtension`) observes
ABEMA's own email request, as Android's approval browser does
([security boundary](../../docs/src/project/security-and-privacy.md#abema-sign-in-on-iphone-and-ipad--2026-12-16)):
a background page with `webRequest` and native messaging, and no content
script or scripting. Its listener is limited to the core's pattern of that
request (`abema_email_request_pattern`). WebKit gives an extension a page's
request only when it may also access the page, so its host permissions are
that pattern and `abema.tv`'s pages (`abema_email_page_pattern`). It sends the request's URL, method and `Authorization` values to
the app; the app keeps a grant only from ABEMA's account page, checks it with
the core, and verifies it with ABEMA when the user returns, as Android does.
Nothing goes back to the page or the extension. The extension is unloaded when
the page closes. Before iOS 18.4 the section says that sign-in needs iOS 18.4
and offers no sign-in (UX-038).

The header's Translate checkbox
([#1936](https://github.com/altendky/tachiai/issues/1936),
[security boundary](../../docs/src/project/security-and-privacy.md#sign-in-page-translation--2026-12-21))
is off the first time and then as the device last left it
(`model-sign-in-settings`). While it is checked, WebKit's snapshots of the
page are read with the core's PaddleOCR and translated on the device, and the
translations are drawn over the page by text in the video's chips, which take
no touches. Nothing is added to the page for this; the snapshots and their
text stay in memory.

The device's log names each account request's step and HTTP status, each
failure's category and each step of a sign-in page's observation, from the
extension loading to the grant being saved or the check that refused it
(`AbemaSignInStep`; `TachiaiAbemaAccount event=…` lines), never an account,
email, grant, header or address.

## Routes

`TachiaiHost/Sources/TachiaiHost/Routes/` imports, saves and runs the app's own
routes; the shared core and model decide what a configuration may hold, how many
routes there may be, their words and when an engine is shared. They do not change
the device's VPN.

| Type | What it does |
| --- | --- |
| `RoutesModel` | What the Routes page shows: an import, its preview and the saved routes |
| `RouteTransferModel` | Receive from another device and Send to another device ([#2041](https://github.com/altendky/tachiai/issues/2041)): what their pages show, and a received configuration handed to the import preview |
| `RouteTransferReceiver`, `sendRouteTransfer` | One Receive's `NWListener` and Bonjour service, and one sender's attempt, around the core's exchange; `BonjourRouteTransferCandidates` browses for a typed code |
| `SavedRoutes` | The model's inventory in its encrypted record |
| `RouteFiles` | Reads a chosen or opened file where it is. A copy that iOS left in one of the app's inboxes is deleted once its import ends; one that stayed is deleted when Routes opens or at the next launch |
| `RouteEngineOwner`, `OpenRoute` | The started routes, with at most one WireGuard engine for a pair of keys, and one use of a route until it is closed |
| `RouteBridge` | What the native bridge does; `NativeRoutes` in `RouteBridge/` is the Go one |
| `ProviderRoutes`, `RouteClaim` | The routes a provider's instances name, and one operation's claim on the route it uses |
| `RoutedTwitch`, `RoutedFiles` | Twitch's requests and preview pictures on their provider's route. `AbemaGuests`, `AbemaListings` and `AbemaPlayback` take ABEMA's themselves |
| `ViewerRoutes` | Tries each provider's routes before the viewer opens and carries out the core's route engine while it plays; `Playback/WatchRoutes.swift` moves the feeds |

A started route is a proxy on the loopback interface with its own credentials
and the hosts of one purpose. A request told to use it fails once the route is
closed and never goes out directly. A provider whose route is gone, changed or does
not start sends nothing. Each route's `URLSession` has the proxy as its only way out, without
failover. The bridge runs WireGuard, SOCKS5 and HTTP
CONNECT. OpenVPN and OpenConnect need native libraries that are not built for
iOS: the page saves none and leaves a stored one out of its list. Importing one
says that it is not supported on this device yet
([UX-036](../../docs/src/project/ux-variations.md)).

The log's `TachiaiRouteEngine` lines name engines' starts and ends, counts and
what the bridge refused, and never a key, host name or address. The tests run
the Go bridge against peers on the loopback interface, which let nothing
further.

## Provider text

Each provider's page has Android's **Provider text** switch and **Source
language** (#765), stored in the same record (`model-text-settings`). While a
switch is on, `ProviderTextTranslation` shows that provider's titles, tab and
group names, channel names and episode titles translated into the device's
first preferred language once a translation is ready, and the original until
then; search, saved streams and matching keep the original. The core decides
what is translated, the glossary, what an answer means and the settings'
words. `BergamotEngine` translates with the core's Bergamot and Firefox's
models, fetched from Mozilla only while a switch is on and kept in Application
Support outside backups; the core identifies the language for **Auto**
([#1751](https://github.com/altendky/tachiai/issues/1751)). Tests use a
stand-in translator: the models are tens of MB.

## Text in video

Each provider's page also has Android's **Text in video** section with its
**Translate text in video** default (#664), and the viewer's ⋯ More has the
item after Quality that turns it over for the main feed until the viewer
ends. While it runs, `FrameTextReader` copies the main feed's picture about
every 2 s with an `AVPlayerItemVideoOutput` (`AVFrameTextVideo`), scales it
with vImage to the core's sample size, reads it on `FrameTextSampling` with
the core's PaddleOCR recognizer (`FrameTextOcr`, two threads) and translates
held text with the shared translator; `FrameTextChips` draws the chips over
the video. The core decides every step, as on Android: when it runs, what is
read, held, paired, glossed and shown, and every log line. Pictures, text
read from them and translations stay in memory: nothing logs, stores or
sends them. Debug builds log only the core's `TachiaiFrameText` lines
(timings, counts and fixed states) in the device's log, category
`translation`. Tests use synthetic pictures and a stand-in recognizer; never
a provider's video.

### Text recognizer speed check

Text in video is read by the core's PaddleOCR recognizer (#1751), whose
models `FrameTextModels` fetches from ModelScope (about 21 MB) only while
Translate text in video is on, as the core decides, following only the one
redirect the core allows (to ModelScope's download CDN) in its own session.
Launched with
`-frame-text-speed-check <rounds>`, a Debug build fetches the models if they
are missing, then reads the four synthetic sumo captions it carries
(`TestMedia/frame-text-*.jpg`, 960×540, from
`scripts/frame-text-speed-images.py`; no video or provider frame) `rounds`
times with 1, 2 and 4 threads. It shows and keeps only numbers, never text:
in the device's log (category `frame-text`), the console and
`Documents/frame-text-speed.txt`, each line starting `FRAMETEXT_SPEED`:

| Line | Numbers |
| --- | --- |
| `START` | rounds, frames, frame size |
| `MODELS` | whether they were already installed, the download's milliseconds |
| `LOAD` | threads, milliseconds to load both models, peak resident memory so far (MB) |
| `FRAME` | per read: threads, round, frame, `detectionMs`, `recognitionMs`, `callMs` (the whole call), lines found, character `accuracy` against the frame's known lines (1 is exact), lines read exactly of those expected |
| `SUMMARY` | per thread count: medians of detection, recognition and their total, the slowest total, accuracy and exact lines of the first round, peak memory (MB) |
| `ERROR` | the step that failed |

The last line is `finished`. With the phone set up
[as for screenshots](#screenshots-and-launching-1551) and a Debug build
installed (the on-demand Build workflow's `-f targets=iphone` artifact):

```sh
ios launch <bundle-id> --kill-existing --arg=-frame-text-speed-check --arg=3
ios syslog | grep FRAMETEXT_SPEED     # or wait for "finished" on screen
ios file pull --app=<bundle-id> --remote=Documents/frame-text-speed.txt --local=frame-text-speed.txt
```

The Simulator tests run it once when `TEST_RUNNER_FRAME_TEXT_MODELS` names a
folder holding `text-recognition-models/` as the app keeps it.

## Rikishi names

While the app is in the foreground, `Translation/JsaNamesUpdates.swift`
checks the Japan Sumo Association's English banzuke for new or renamed rikishi
about once a day, as Android does ([#1796](https://github.com/altendky/tachiai/issues/1796)):
one request at a time, at least 1.5 seconds apart, to `www.sumo.or.jp` over
the device's own connection rather than a provider's route, with no cookies,
caches or redirects. The shared core decides when a check is due, each
request, what its answer means and what is kept: the names alone (id, kanji,
kana and official romaji) of at most the two most recent basho the app does
not ship, in `Library/Application Support/jsa-names/jsa-names.json`, outside
backups, replaced atomically under a lock file beside it. A stored list
replaces the app's sumo glossary (`SumoGlossary`), which provider text uses,
at once. A check that fails
is quiet and is tried again after an hour, doubling up to a day; one stopped
because the app left counts as one that failed.

A Debug build writes a line for each check, in the category `translation`:
its result, the number of requests and the milliseconds it took, never a
name, address or answer:

```text
TachiaiFrameText NAMES_UPDATE result=COMPLETE count=7 elapsedMs=9412
TachiaiFrameText NAMES_UPDATE result=ERROR
```

`COMPLETE`: every rikishi on the banzuke has a name. `INCOMPLETE`: some
profile pages could not be read. `FAILED`: a division could not be read, or
the network failed. `STOPPED`: the app left before the check ended. `ERROR`:
the stored file could not be written.

## Playback

`TachiaiHost/Sources/TachiaiHost/Playback/` plays one or two feeds as Android
does; the shared core decides the steps, failures, layout, controls and words.

| Type | What it does |
| --- | --- |
| `FeedPlayer`, `FeedSession` | One feed's player, and the feed from its source to its player. Readings may arrive later than they are asked for, so a web view can be a player too. `AVFeedPlayer` is AVPlayer's |
| `TwitchPlayback` | Resolves a chosen Twitch stream to its media address |
| `AbemaPlayback` | Prepares a chosen ABEMA episode or live channel and gives its gateway, and says whether an episode is still free |
| `LiveGateway` | In `Gateway/`: the server inside the app that AVPlayer plays a feed from (see below) |
| `Watch` | The feeds from Watch until playback stops |
| `FeedTransport` | Plays, pauses and moves the prepared feeds: skips, Live, Start over, Back to live and Timing's adjustments |
| `PairOffset` | The pair's offset: applied, undone, restored after a retry and saved. `WatchTiming.swift` carries it out on the feeds |
| `JointStart` | One moment for both feeds to start at, when they are told to play together |
| `FeedRecovery`, `FeedWaiting` | A failed feed's automatic attempts, and the checks of an offline channel. `RequestEvidence` says how its request failed |
| `WatchDiagnostics` | What the viewer adds to the [journals](#journals) |
| `WatchedPositions` | Where each replay was left, to resume there |
| `FeedQualities` | The quality chosen for each feed and its stream's saved default. `LiveGateway` serves exactly that one, as AVPlayer takes only limits |
| `ViewingMemory` | Where these are kept: the app's `RecordStore` |
| `ViewerModel` | What the viewer shows; its position row, skips and scrub bar are in `ViewerTransport.swift`, its Timing, Quality and Status panels in `ViewerTiming.swift`, `ViewerQuality.swift` and `ViewerStatusPanel.swift`. `Phone/ViewerScreen.swift` measures and draws it |
| `ScrubPreviewLoader` | The pictures shown while scrubbing a replay, from a `ScrubPreviewSource`: `TwitchScrubPreviews` or `AbemaScrubPreviews` |
| `MediaControls` | The system's remote commands and Now Playing, which the viewer takes while it is open (`ViewerMedia.swift`); `Phone/ViewerParts.swift`'s `DeviceMediaControls` is `MPRemoteCommandCenter`'s |

### Remote commands and Now Playing

While the viewer is open, the iPhone, iPad and Apple TV apps take the
system's remote commands, as Android TV's media session does
([#2043](https://github.com/altendky/tachiai/issues/2043), UX-050, UX-056).
Play, Pause and Play/Pause play and pause both feeds, Play/Pause pausing while
play is wanted or requested; Fast-forward and Rewind are the viewer's own
10 s skip, which moves both feeds together and flashes the position while the
controls are hidden. Nothing happens unless the viewer is open and playing
(`viewer_media_command`). A Fast-forward or Rewind key, or a held headset or
car button, arrives as a seek command, of which only the press skips, as
Android's session acts on a key's first press only; Now Playing's own ±10 s
buttons are skip commands. The previous and next track commands are not taken,
as Android TV's session takes no previous or next.

Taking them shows Tachiai in Now Playing: Control Center, and on iPhone and
iPad the lock screen's. It has no title, artwork, position or duration, as
Android TV's session publishes no metadata and no position; its rate is 1
while either feed plays and 0 while the pair buffers or is paused
(`viewer_media_state`). Closing the viewer, which leaving the app does, gives
the commands up and clears it. Android phones and tablets have no media
session or notification.

On Apple TV the Siri Remote's Play/Pause reaches the viewer's
`onPlayPauseCommand`; a press a view takes is not also sent as a remote
command, which the UI test checks in the Simulator by pressing it once and
seeing the pair stay paused or playing.

The viewer's audio session is the `.playback` category with the
`.moviePlayback` mode and no mixing (`DeviceAudio`), which Now Playing needs:
another app's audio stops while the feeds play, and the session is given up,
telling others, once no feed has a player. A mixable session would not be
shown in Now Playing.

Watch opens the viewer with the streams screen's `ChosenStreams` and the
`TwitchAccounts` that give a connected account's token. Twitch is not played
without an account; ABEMA's free episodes are played as a guest.

A feed is played through a `LiveGateway`, one for each feed, because
AVPlayer gives the app no say in its requests. The gateway makes them after the
core admitted each address, keeps the last minutes of a live feed's segments in
memory for rewinding, and serves both to AVPlayer. It listens on 127.0.0.1 only, at a
random port and under a random path that only AVPlayer is given, and
`Phone-Info.plist` allows AVPlayer to load from it over HTTP
(`NSAllowsLocalNetworking`). It writes nothing to storage. Twitch streams with a
key are refused.

An ABEMA episode is played through a gateway too. Its AES-128 keys only pass
through memory (`HlsKeys`). ABEMA's own code chooses an episode's stream, only
among those AVPlayer plays; any other choice ends the preparation. Its playlists
and segments must all be on the host of the chosen playlist, and its keys there
or on ABEMA's license server (`abema_hls_request_verdict`).

An ABEMA live channel is DASH with Clear Key, which AVPlayer does not play
([#1733](https://github.com/altendky/tachiai/issues/1733)). ABEMA's own code
chooses the channel's stream and its own licence helper gives the key, which
stays in memory with the feed (`DashFeed`). The gateway reads the manifest on
ABEMA's route when the core's plan says, serves it as HLS from the core's
playlists, and decrypts each initialization and segment in memory before
AVPlayer gets it, within
[these limits](../../docs/src/project/security-and-privacy.md#abema-live-channels-on-iphone--2026-12-15).
It asks only for the manifest's own address and the files it declares on that
host (`abema_declared_media_verdict`). A refresh that names another key ends
the feed. None of a live channel is kept for rewinding.

The marks of a saved offset keep what tells whether a later viewer plays the same
media, as on Android: a replay's length, or the newest segments of a live
playlist, which AVPlayer does not name but the gateway does. While a later viewer
still finds one of those segments, the marked times apply again; after that, the
offset in seconds.

A feed held while a delay is built (#618) keeps its place in the rewind buffer:
AVPlayer goes on reading a live playlist while it is paused, which is how the
gateway learns what to record.

No address or token is logged or shown. `FeedMedia`, `TwitchToken` and the
requests and answers print only their type's name, and a player's failure
passes on error domains and codes, never their texts.

The tests play this repository's own clips from `TestMedia/`, a test pattern
with beeps made with FFmpeg 9.0.2. `LiveServer` serves the live one to AVPlayer
as a moving window of one-second segments on the loopback interface, and as a
finished recording:

```sh
video='-c:v libx264 -profile:v baseline -preset veryslow -crf 40 -pix_fmt yuv420p'
sound='sine=frequency=440:beep_factor=2:sample_rate=22050'
ffmpeg -f lavfi -i testsrc2=size=160x90:rate=10:duration=48 -f lavfi -i $sound:duration=48 \
  -map_metadata -1 $video -g 10 -keyint_min 10 -sc_threshold 0 -c:a aac -b:a 16k -ac 1 \
  -f hls -hls_time 1 -hls_list_size 0 -hls_flags single_file -hls_segment_filename live.mpegts live.m3u8
ffmpeg -f lavfi -i testsrc2=size=160x90:rate=5:duration=60 -f lavfi -i $sound:duration=60 \
  $video -g 25 -c:a aac -b:a 12k -ac 1 -movflags +faststart -fflags +bitexact -map_metadata -1 replay.mp4
```

`large.m3u8` and `large.mpegts` are the live clip in 320x180 with `-crf 44`, as
its second quality.

The app's Debug builds take `-test-viewer <path>` to open the viewer on two
copies of a replay file, which the UI test uses. With `-test-recovery YES` the
app starts as after a viewer whose route's end was not confirmed. With
`-test-accounts` and `-test-streams YES` its records start with an ABEMA series
and two Twitch videos configured, which the Apple TV UI test chooses with the
remote.

`PairStartTrial` measures how far two feeds shift between being held and playing
on, each started by itself and both by `JointStart`. It plays the replay file
and, from `LiveServer`, a recording and a live stream over HLS, the live one also
through the app's gateway. A start whose clocks ran before their time is marked
`EARLY`. The tests run it briefly; with `TEST_RUNNER_PAIR_START_ROUNDS=8` in
`xcodebuild`'s environment they also run it whole, which takes about ten minutes.
On an iPhone, a Debug build launched with `-pair-start-trial 8` runs it, silent
and dimmed, and leaves only numbers in `Documents/pair-start-trial.txt`, whose
last line is "finished".

`LiveClockTests` looks for jumps of a live feed's clock after its first start
([#1653](https://github.com/altendky/tachiai/issues/1653)), which it only prints.
It runs when `TEST_RUNNER_LIVE_CLOCK_ROUNDS` is set, for example to 6.

## Journals

`TachiaiHost/Sources/TachiaiHost/Diagnostics/Journals.swift` keeps Android's
[three journals](../../docs/src/project/failure-diagnostics.md) in
`Library/Application Support/diagnostics`, which is not backed up:
`failure-diagnostics.tsv`, `playback-health.tsv` and `timing-failures.tsv`. The
core makes and bounds every record, from names of its own, counts and times, so
none holds an address, a token, a title or text from a video.
`Playback/WatchDiagnostics.swift` says what the viewer adds, and
`Diagnostics/Failures.swift` what accounts, lists, settings and routes do. ABEMA's
phase and HTTP status are only in the device's log (category `abema`), as on
Android. A file that the core
cannot read is left as it is, and a record that cannot be written changes
nothing but a line in the device's log. No page shows or shares them.

A developer reads them from a build signed for development, for example (not
tried on an iPhone yet):

```sh
xcrun devicectl device copy from --device <device> \
  --domain-type appDataContainer --domain-identifier <bundle identifier> \
  --source 'Library/Application Support/diagnostics/failure-diagnostics.tsv' \
  --destination failure-diagnostics.tsv
uv run scripts/failure-diagnostics.py < failure-diagnostics.tsv
```

### Recording ABEMA's log

While an ABEMA episode opens, a Debug build also writes the server its keys
come from and the playlist tags the app does not use, with
[these limits](../../docs/src/project/security-and-privacy.md#abema-playlist-names-in-the-iphones-debug-log--2026-12-14):

```text
TachiaiCachedAbema KEY_HOST license.example
TachiaiCachedAbema KEY_HOST_UNNAMED
TachiaiCachedAbema TAG_LEFT_OUT EXT-X-CUE-OUT
TachiaiCachedAbema TAG_REFUSED EXT-X-BYTERANGE
```

`KEY_HOST_UNNAMED` is a key without a web server that may be named, and `OTHER`
a tag whose name does not look like one. Each line is written once each time an
episode's feed starts.

When a live channel's preparation (`LIVE_SOURCE`), playback (`LIVE_PLAYBACK`)
or gateway (`LIVE_GATEWAY`) refuses it, a Debug build writes why, as names
and at most an HTTP status. A refused plan names the core's refusal and the
rule behind it (`DashHlsRule`):

```text
TachiaiCachedAbema LIVE_SOURCE PLAN_REFUSED unsupported mimeType
TachiaiCachedAbema LIVE_SOURCE INIT_REFUSED noDefaultId
TachiaiCachedAbema LIVE_SOURCE MANIFEST_HTTP 403
TachiaiCachedAbema LIVE_SOURCE LICENSE_ENDED failed
TachiaiCachedAbema LIVE_PLAYBACK NO_REFRESHES
TachiaiCachedAbema LIVE_GATEWAY MANIFEST_REFUSED
TachiaiCachedAbema LIVE_GATEWAY PLAN_REFUSED notAdmitted notAdmitted
TachiaiCachedAbema LIVE_GATEWAY INIT_REFUSED encrypted
TachiaiCachedAbema LIVE_GATEWAY MANIFEST_FAILED answered(httpStatus: 403)
```

A channel whose preparation fails writes the page's phase line, as an episode's
does, with `kind=LIVE`.

While a live channel or a broadcast slot starts, a Debug build also writes how
long each step took and how the start's own requests got their connections
([#1749](https://github.com/altendky/tachiai/issues/1749)), as the core names
them: names and milliseconds only, with the time from Watch to the feed's
gateway as `PREPARED`:

```text
TachiaiCachedAbema LIVE_SOURCE STEP GUEST ms=2131
TachiaiCachedAbema LIVE_SOURCE REQUEST MANIFEST dns_ms=0 connect_ms=412 tls_ms=388 reused=0
TachiaiCachedAbema LIVE_SOURCE STEP MANIFEST ms=903
TachiaiCachedAbema LIVE_SOURCE PREPARED ms=13021
```

Through a route, `connect_ms` includes the route's own connection and its look
up of the host. The requests of one start share their connections, and the
feed's gateway then uses them too; the gateway plans the manifest the
preparation read instead of reading it again.

This keeps the lines of the category `abema` and nothing else of the phone's
log. The phone must be paired and attached over USB; no tunnel is needed for the
log. Start it before the episode and stop it with Ctrl-C (the filter is checked
with made-up lines only, not on an iPhone yet):

```sh
ios ostrace --follow --level=default --subsystem=net.fstab.tachiai |
  jq --unbuffered -R -c 'fromjson?
    | select(.label.subsystem == "net.fstab.tachiai" and .label.category == "abema")
    | {timestamp, message}' |
  tee abema-log.jsonl
```

## Continuous integration

The `apple-device` job in `.github/workflows/ci.yml` builds the core's Simulator
and device slices of its platform and the route bridge, runs the unit and UI tests on an iPhone or Apple TV
Simulator and compiles an unsigned device build, checking that
the app bundles the notices unchanged. Nothing is
signed with a certificate or installed on hardware. The iPhone build is
signed ad hoc with `Phone.entitlements`, its Share extension first, so that
the tool that re-signs them registers the App Group they share. The Apple TV
build has no extension, App Group or entitlements file, so it is signed ad hoc
without entitlements.

The iPhone job also uploads that build as an unsigned `.ipa`
(`tachiai-ios-unsigned-<commit>`, kept 7 days) for sideloading (#1538). On
Linux x86_64, mise provides [xtool](https://github.com/xtool-org/xtool), which
re-signs it with your Apple ID and installs it on an iPhone connected over USB,
trusted and in Developer Mode. It replaced Impactor's `plumesign`, which is
archived upstream (#1845). xtool is an AppImage; where FUSE is unavailable, set
`APPIMAGE_EXTRACT_AND_RUN=1`.

```sh
xtool auth login --mode password   # once; you enter the Apple ID, password and 2FA code
gh run download <run-id> --name tachiai-ios-unsigned-<commit>
xtool install --usb Tachiai-iOS-unsigned.ipa
```

xtool keeps a session token, not the password, under `~/.config/xtool/`, so
later builds install without logging in until Apple's session expires. A free
Apple ID's install expires after 7 days; re-signing a newer build starts
another 7. xtool adds its own prefix to the bundle identifier of an app and its
extensions, so the installed app's identifier differs from the build's.

iOS won't replace an app that is open in the foreground. xtool then stops at
"[Installing] 100%" and the old build stays installed, until the app leaves
the foreground. Stop the app first (`ios kill <bundle-id>` with go-ios, below)
or switch the phone to the home screen, and check that the install ended with
"Successfully installed!".

To get this build for a branch without running all of CI, run the on-demand
Build workflow with `-f targets=iphone`; it uploads the same artifact. See
[builds for checking on a device](../../docs/src/project/on-demand-builds.md).

The Apple TV job likewise uploads its build as an unsigned `.ipa`
(`tachiai-tvos-unsigned-<commit>`, kept 7 days), to re-sign locally (#2061).
Re-signing it for Apple TV, with xtool or otherwise, and installing it are not
verified, and it has not run on hardware. The Build workflow's `tv` target
uploads the same artifact.

```sh
gh run download <run-id> --name tachiai-tvos-unsigned-<commit>
```

### Screenshots and launching (#1551)

On iOS 17 and later, developer services such as screenshots go through a
tunnel. mise also provides go-ios (`ios`), which mounts the developer disk
image and runs that tunnel in userspace, without root. Keep the phone unlocked
while mounting and starting the tunnel; Auto-Lock "Never" helps while it is
attached.

Apple's image-signing server (`gs.apple.com`) chains to Apple Root CA, which
the usual Linux trust store lacks. Add it for the mount command only, after
checking its SHA-256 fingerprint is
`B0:B1:73:0E:CB:C7:FF:45:05:14:2C:49:F1:29:5E:6E:DA:6B:CA:ED:7E:2C:68:C5:BE:91:B5:A1:10:01:F0:24`:

```sh
curl -fsS -o apple-root.cer https://www.apple.com/appleca/AppleIncRootCertificate.cer
openssl x509 -inform DER -in apple-root.cer -noout -fingerprint -sha256
openssl x509 -inform DER -in apple-root.cer | cat /etc/ssl/certs/ca-certificates.crt - > ca-with-apple-root.pem
SSL_CERT_FILE=ca-with-apple-root.pem ios image auto --basedir=<image-cache-dir>  # once per boot
ios tunnel start --userspace --pair-record-path=<pair-dir>  # keep running
ios screenshot --output=screen.png
ios apps                     # the signed bundle ID gains a team suffix
ios launch <bundle-id>
```

### Over Wi-Fi (#1945)

The phone can be reached over Wi-Fi on the same network as the computer, so
the cable is needed only once. While it is attached, let this computer connect
to it over Wi-Fi (a setting on the phone, for paired computers; `off` turns it
back off):

```sh
pymobiledevice3 lockdown wifi-connections on
```

mise provides netmuxd, a usbmuxd that also finds the phone over Wi-Fi through
Bonjour and uses the computer's existing pairing. Run it beside the system
usbmuxd, forwarding USB devices to it, and point the tools at it:

```sh
netmuxd --disable-unix --host 127.0.0.1 --port 27015 --upstream-usbmuxd /var/run/usbmuxd  # keep running
export USBMUXD_SOCKET_ADDRESS=127.0.0.1:27015
xtool devices --network --no-wait   # lists "iPhone [network]"
xtool install --network Tachiai-iOS-unsigned.ipa
ios apps
ios ostrace --follow --level=default --subsystem=net.fstab.tachiai
```

With the cable attached the phone is listed twice, and go-ios uses the USB
entry. Run one netmuxd at a time: a second one on the same computer made the
phone close the first one's connection. Once the phone drops a connection,
netmuxd stops listing it until it is restarted.

go-ios starts its tunnel over USB only, so screenshots, launching and stopping
the app go through pymobiledevice3, which builds the tunnel over Wi-Fi in
userspace, without root. The developer disk image must already be mounted, as
above; it stays mounted until the phone restarts.

```sh
pymobiledevice3 developer dvt screenshot --userspace screen.png
pymobiledevice3 developer dvt launch --userspace <bundle-id>
pymobiledevice3 developer dvt pkill --userspace --bundle <bundle-id>
```
