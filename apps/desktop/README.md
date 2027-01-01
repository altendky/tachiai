# Tachiai desktop

The Tachiai desktop app for Windows, macOS and Linux, built on Electron.
Its interface code is shared with [`apps/web`](../web/README.md) and built
from there, but it is its own application: the main process talks to
provider servers directly, carries imported routes and keeps saved routes in
OS secret storage.

Each pre-release publishes its installers, unsigned (see
[Installers and updates](#installers-and-updates)). Its runs against real
providers are few and recorded in issues (see [Not done yet](#not-done-yet)).

## What it does

- **Serves its interface from `tachiai://app/harness/`.** A standard, secure
  custom scheme gives one stable origin, so IndexedDB setup and saved accounts
  survive restarts. Media keys and same-origin workers and frames work. Only
  files under the built interface root are served, and only for GET/HEAD.
- **Provider frames at their own origin.** Provider-supplied code never runs
  at `tachiai://app`. ABEMA's computation host and replay player load from
  `tachiai://abema`, which serves only those two pages, `assets/` and
  `abema-app-runtime/`. Those pages may be framed only by the app, and they
  get only the media-key permission. App pages may not be framed at all, and
  a subframe may load only a provider frame origin. The app talks to the
  frames through a message port, so nothing it exposes is reachable from
  provider code.
- **ABEMA's runtime files** (#886). ABEMA playback runs ABEMA's own five
  public files, pinned by size and SHA-256 in
  [`providers/abema/bundles.json`](../../providers/abema/bundles.json). No
  build ships them: as Android does, the main process fetches them when the
  app first asks (`src/abema-runtime.ts`).
  - Each file comes from its own pinned `https://abema.tv/assets/compat/` URL
    and nothing else, through `net.request` on the app session, so it takes
    ABEMA's route like the page's ABEMA traffic. Main waits up to 45 s for
    that route to be ready, asks it again between chunks, and refuses the
    fetch while it is not. No cookies are sent or stored, redirects are
    refused, and only the dispatcher's own proxy challenge is answered.
  - As on Android: a JavaScript content type, a declared length (unless
    encoded) equal to the pin, at most the pinned size streamed, 30 s per
    file and 10 s without progress, then the exact size and SHA-256. Nothing
    about the response is logged.
  - Verified files are written to a temporary file, flushed and renamed into
    `abema-public-bundles/` in the profile directory, named by digest, then
    read back and verified again. Every load re-verifies the cache; a wrong
    file is discarded and fetched again. Files of earlier pins are removed.
  - `tachiai://app` and `tachiai://abema` serve `abema-app-runtime/` (the five
    files and the prepare script's exact capability manifest) only from
    those verified bytes, kept in memory once complete, and 404 until then;
    nothing partial is ever served. The app origin gets the scripts as
    `application/octet-stream` with `nosniff`, as data it checks and hands to
    ABEMA's frame; only `tachiai://abema` serves them as script.
  - A web build prepared with `--from` (see the
    [web README](../web/README.md)) is used instead when its directory is
    exactly the prepare script's verified output.
  - If a pinned file is gone or changed upstream, ABEMA feeds fail when they
    are prepared. New pins come only through the reviewed `bundles.json`
    process.
- **Provider request rules.** Some provider servers refuse or do not grant
  this app's origin. For an exact list of requests, the main process removes
  the request `Origin` (also on the CORS preflight) and grants the app origin
  on the response, so they behave as they would from a native client. An
  error status is granted too, so the app sees a provider's 403, 404 or 429
  rather than a CORS failure (#1185). Everything else keeps ordinary CORS. The rules are in `src/policy.ts`:
  - Twitch media: GET/HEAD to `ttvnw.net`, `twitchcdn.net` (and subdomains)
    and hosts of the form Twitch stores replays on (`d` and 8 to 32 lowercase
    letters or digits under `cloudfront.net`, #1658). This layer cannot see
    which playlist named an address; the page's player checks that. OAuth, Helix and GraphQL are unchanged.
  - ABEMA setup and metadata: the guest login POST, profile, media-token and
    program GETs, playback resources and the channel list, and Find streams'
    timetable and search (#946), each matched by exact host, path shape and
    method. ABEMA refused the guest and token
    requests from other origins in the browser trials. The media CDN
    answered the ABEMA frame origin too, so media is not listed.
  - ABEMA license (#1256): the ClearKey JSON POST to
    `license.p-c3-e.abema-tv.com/abematv-dash`, with only `Content-Type`, and
    only from the ABEMA frame origin `tachiai://abema`, where the player runs.
    Its query names the token, content type and content ID. The license
    server answered localhost origins but refuses `tachiai://abema`. This rule
    grants the frame origin, not the app origin; every other rule admits only
    the app origin.
  - A preflight is admitted only for a rule's method and listed headers. The
    server no longer sees an Origin on it, so an admitted preflight answered
    outside 2xx is answered as allowed; the request itself still goes to the
    server, which decides it.
- **Routes** (#830). Saved routes live in the main process, encrypted with
  Electron `safeStorage` in the profile directory (`route-inventory.bin`, the
  shared model's route inventory document; the former `route-profiles.bin`
  is migrated once). On
  Linux, Chromium's fixed-key `basic_text` fallback protects nothing, so
  saved routes are then unavailable (the Routes screen says so) rather than
  stored weakly; the backend must be a keyring and the ciphertext its `v11`
  form. The page only ever receives route summaries (name, kind, endpoint).
  Provider traffic is routed by the shared core's route engine, which main
  runs on the core's Node build (`src/route-manager.ts`): the page reports
  each provider instance's ordered routes, and the engine walks them as
  Android does, at Watch and whenever a provider has no route yet. All of
  the chosen route's provider's hosts (discovery, accounts and playback) go
  only through it. Until the page has reported, every provider is refused;
  nothing is persisted.
  - The app session's only proxy (`session.setProxy` fixed rules) is one
    `route-dispatcher` process, started with the app, with fresh random
    Basic credentials. Main answers its 407 from the `login` event only for
    its exact loopback port and realm. Loopback stays bypassed.
  - Main keeps the dispatcher's table over stdin: for each routed provider,
    its hosts and either its `route-sidecar` (loopback port and that
    sidecar's own fresh credentials, CONNECT-chained) or `starting` /
    `failed`, which refuse. A name under a provider's patterns that the
    host grammar refuses (such as `a_b.ttvnw.net`) is refused too, never sent
    direct. The dispatcher sends every other host direct, refuses plain HTTP
    to routed hosts, and acknowledges each table before main relies on it.
  - A table change closes, in the dispatcher, every tunnel whose host it now
    classifies differently (including one being opened against the old
    table), and main then closes the session's connections, so a connection
    opened direct or through an earlier route is never reused.
  - The dispatcher gives unauthenticated connections a separate budget of
    16 and 5 s to send their headers; plain-HTTP bodies are capped at
    1 MiB and must be sent within 30 s.
  - A routed provider never falls back to the system network: while its
    route is unknown, starting, failed, removed or of a kind the desktop
    cannot run, its requests are refused, and main's request guard cancels
    them too. A dead sidecar's provider walks its routes again when it is
    next needed; playback on it moves to another configured route
    (automatic route recovery). A dead
    dispatcher is replaced up to three times; meanwhile the session points
    at its closed port. Without a dispatcher, the session uses the system
    network and the guard cancels every provider that is not on it (a
    Chromium preconnect is not seen by that guard).
  - Route processes get no environment except `SYSTEMROOT`/`WINDIR`.
  - Route processes stop (`stop`, then stdin closes, then a kill after 7 s)
    when no provider or attempt uses the route any more, or the app quits.
    QUIC is off and WebRTC may not send non-proxied UDP.
  - One route per provider ([UX-014](../../docs/src/project/ux-variations.md)):
    the walk is limited to routes every instance of the provider
    configures, and provider instances whose first routes differ refuse that
    provider's traffic.
  - The provider host lists are in `src/policy.ts`, derived from Android's
    route purposes; host matching is the route engine's
    (`apps/android/routebridge/internal/hostmatch`). ABEMA's includes its
    sign-in pages' hosts (`auth.abema.tv` and every `*.abema-tv.com` host).
- **ABEMA account** (#882). ABEMA's email sign-in, ported from Android's
  approval browser (`src/abema-account*.ts`, `src/abema-approval.ts`):
  - **Connect by email** (or **Open account**) opens an **ABEMA sign-in**
    window, as Android's approval Activity: a Tachiai bar with Android's
    **Return to Tachiai** control and status line above ABEMA's own
    `https://abema.tv/account`. Like the Activity, it opens at once with
    Android's "Preparing ABEMA’s browser through the selected connection…"
    status while its profile joins ABEMA's route, which may still be
    starting; it has no menu bar and, on Linux, the app window's icon. The
    bar is a static `data:` page in its own in-memory profile that runs no
    script; its request guard admits only that page and nothing from the
    network, and a bar that cannot load ends the sign-in. Only its sandboxed
    preload sets the status and the Translate checkbox and reports Return and
    the checkbox, which main accepts only from that bar. ABEMA's view has its own
    persistent profile per provider instance
    (`persist:abema-approval-<instance>`), no preload or bridge, the
    sandbox, context isolation, no Node, no `<webview>`, no dialogs and
    DevTools only in unpackaged runs. Its pages may navigate only to
    `abema.tv` and `auth.abema.tv`; they may load only those, `*.abema-tv.com`
    and GET `/region` on ABEMA's two region hosts, with canonical https URLs
    only. New windows, downloads and every permission are refused, nothing
    opens in the default browser, and a TLS error or a lost renderer ends
    the sign-in, as on Android. The app's own window policy applies to every
    other window, including the bar.
  - The bar's **Translate** checkbox (#1936, `src/sign-in-*.ts`), shown where
    the text engine is built: off the first time, then remembered in the
    profile's `model-sign-in-settings.json`. While it is checked, main
    captures ABEMA's view (`capturePage`, in memory only), reads its text with
    the text engine's recognizer, translates it and shows the translations in
    a view of Tachiai's own static page above ABEMA's, present only while
    there are translations. That view hands the pointer's input it gets to
    ABEMA's view, so clicks reach the page; nothing is injected into it.
  - Android's region check: ABEMA's `/region` request is sent with only
    `Accept` and a canonical ABEMA Origin, no cookie is kept from it, and a
    redirect, credentials or an unexpected CORS grant end the sign-in. A 403
    shows Android's "ABEMA rejected this route’s region. Return to Tachiai."
  - ABEMA's `<input type=file>` still opens the system file chooser:
    Electron has no hook to refuse it without injecting script (Android
    answers its chooser with no file). Only a file the user picks there
    reaches the page.
  - The profile follows the app session's route: main attaches it to the
    route dispatcher (`RouteManager.attach`), keeps its proxy in step and
    closes its connections with the app's, and its request guard cancels
    anything outside the sign-in policy, outside ABEMA's routed hosts or
    while ABEMA's route is not ready. Main answers only the dispatcher's own
    proxy challenge there, never a server's.
  - What main observes: only ABEMA's own `GET
    https://api.p-c3-e.abema-tv.com/v1/users/{id}/email`, sent by that
    window while its main frame shows an allowed `abema.tv` page, with no
    Origin or `Origin: https://abema.tv`, and exactly one `Authorization:
    Bearer` header whose unsigned JWT `sub` is that `{id}` and whose `exp`
    has not passed. No script is injected, and no password, emailed code,
    cookie or page storage is read. The latest such grant is kept in memory
    until the window closes, for 10 minutes at most.
  - **Return to Tachiai** or closing the window returns: main then checks the grant over
    the route (`GET /v1/users/{id}` must name the same user, and
    `/v1/users/{id}/email` must be registered), sending only the bearer,
    without cookies or redirects, and only then saves it. Cancel, the
    10-minute limit or a closed window without a grant save nothing.
  - Saved accounts are encrypted with `safeStorage` like saved routes, with
    the same keyring and ciphertext checks (`abema-accounts/<instance>.bin`,
    written atomically, with a generation per replacement). The bearer never
    leaves main, and the account id leaves it only for playback (below);
    otherwise the page gets only status. **Forget**
    deletes the saved grant and keeps the sign-in window's login; **Sign in
    again** also clears that window's cookies, storage and cache first.
    Deleting the provider instance ends its sign-in, deletes its grant and
    clears its sign-in profile. A sign-in ends as cancelled when ABEMA's
    route is replaced (including A → system → A), as Android's owner watch
    ends it.
  - **Renewal** (#969), ported from Android's renewal operation, timer and
    renewal job, with their rules from the shared core (#991). While the
    app runs, main renews each saved grant 15, 10 and 5 minutes before it
    expires (never before half its lifetime; the first attempt is retried
    after 30 seconds and 2 minutes), then at expiry and, after a request
    over the route failed before ABEMA answered, up to twice more, 2 and 10
    minutes apart. The plan is kept encrypted between runs
    (`abema-renewal-jobs.bin`, public scheduling metadata only). A check
    (opening the provider or **Check connection**) that finds the grant
    expired renews it first, showing Android's "Renewing the remembered
    ABEMA account…", and retries after 2, 5 and 15 seconds. A renewal loads ABEMA's
    `https://abema.tv/account` in a window that is never shown, with the
    instance's remembered sign-in profile, over ABEMA's route and under the
    sign-in window's request policy; it resets nothing, enters nothing and
    injects no script. The first grant ABEMA's own email request carries
    (the same observation rule) closes it at once. Main then checks that
    grant over the route as a sign-in does, keeps it only for the same
    account with a later expiry, and replaces the saved grant atomically.
    A failed renewal keeps the grant; an expired one shows **Reconnect
    needed** until a renewal or a new sign-in succeeds. A sign-in, Forget,
    deleting the instance, a replaced route or quitting ends a renewal, which
    then saves nothing.
  - **My List** (`src/abema-my-list.ts`), ported from Android's read-only
    collection adapter. Each validation of the saved account (opening the
    provider, **Check connection** or a new sign-in) reads My List's first
    page as Android's capability check does: Android's fixed `GET
    https://api.p-c3-e.abema-tv.com/v1/mylist` (20 entries, newest first,
    with the dataset joins and live events), sent from main with only the
    bearer, over ABEMA's route through the sign-in profile like the account
    checks, without cookies or redirects, at most 512 KiB in 30 s, with
    Android's My List content types (JSON, charset `utf-8` or `utf8`). Its
    response is parsed with Android's strict rules: each reference must join
    a dataset row by type and id, and only the entry's public identity and
    title are kept. Until that page is read the list is not available; a 401
    or 403 then needs the account again (the saved grant is kept), as on
    Android. That first page is the first browse; a continuation becomes a
    single-use random token, and ABEMA's own value stays in main. A new
    validation, a changed account or route, expiry, Forget or deletion ends
    the list and its tokens. The page gets the entries through the bridge's
    `myList` call and the list's access in the status; never the account.
    Browsing never changes ABEMA's list or the saved account.
  - **History** (#946) is read the same way with its own binding, as
    Android's: Android's fixed `GET
    https://api.p-c3-e.abema-tv.com/v1/video/viewing/histories` (20 entries
    with live events), its first page proving its access separately from My
    List's, its own single-use tokens and the bridge's `history` call. The
    requests and both lists' pages are the shared core's rules.
  - **Playback with the account** (#1856, `src/abema-playback-account.ts`,
    `src/abema-playback-ipc.ts`), ported from Android's account step for a
    feed, as the iPhone ports it. Watch, an Episodes page and an ABEMA feed's
    retry first run Android's readiness check (renewing an expired grant,
    with Android's "Renewing the remembered ABEMA account…"). Each ABEMA
    feed then asks main for its account: without a saved account it plays
    as a guest; otherwise main checks the profile and email registration
    over the route as above, takes the bearer's device and asks for the
    media token with the bearer, and the page gets an opaque lease with only
    the user id, that device id and the token, in memory for that feed's
    playback (user approval on #1856, 2026-12-20). A failed account fails
    the feed. Main reads an episode's program and a broadcast slot (after
    the profile again, for its Premium) with the bearer and gives the page
    the answer or the core's slot plan. Every 5 seconds main checks each
    lease: Forget, another sign-in, the expiry or a lapsed Premium ends it
    and the feed fails with Android's account message; a renewal of the same
    account keeps it. A feed's lease ends with its attempt, and the page's
    leases end when it reloads or closes. The rules are the shared core's.
  - Nothing here logs a URL, header, id or token.
- **Twitch grants** (#975). Each provider instance's Twitch grant is the
  shared model's record (#991), as on Android, kept in main and encrypted
  with `safeStorage` like saved routes, with the same keyring and ciphertext
  checks (`model-twitch-grants/<instance>.bin`, written atomically), as
  Android keeps it in Keystore-protected storage
  (`src/twitch-account-store.ts`). Main stores the model's document with its
  own write revision for compare-and-set; Forget writes the model's cleared
  record under a new revision, which also follows deleting the instance.
  Only storage moved: the page still makes every Twitch request, so it reads
  the grant through the bridge. Without OS encryption Twitch accounts are
  unavailable, never stored weakly, and Forget deletes the file, as ABEMA's
  does. Former records are migrated with the model: records an earlier
  build kept in the app origin's IndexedDB move once at startup (main saves
  one only when the instance has none and reads it back, and only then does
  the page delete its copy), and main's own former files
  (`twitch-accounts/<instance>.bin`) when first read, so a crash or an
  unavailable keyring loses nothing. A former record the model refuses, in
  IndexedDB or in main's former `twitch-accounts/<instance>.bin`, is deleted
  without moving, and that account reads as not connected, so the user
  connects again (user decision,
  [#1858](https://github.com/altendky/tachiai/issues/1858); the browser app
  keeps such a record under #991 Q9). Nothing is revoked for it. A failure to
  read the record, or unavailable OS encryption, deletes nothing. Nothing
  here logs a grant.
- **Pair offsets** (#897). The Timing offset each pair of specific streams
  last settled on is remembered as on Android: up to 64 pairs, keyed by
  Android's SHA-256 pair identity, encrypted with `safeStorage` like saved
  routes, with the same keyring and ciphertext checks (`pair-offsets.bin`,
  written atomically). A 65th pair, an unreadable record or unavailable OS
  encryption is refused, never evicted, reset or stored weakly. The page reads
  or saves one pair's record at a time by its key.
- **Live rewind buffer** (#974). A live Twitch channel keeps Android's
  in-memory rewind buffer, with the same floor, growth and 6:00 or 256 MB cap,
  so it seeks, skips and holds within it. It is the interface's
  (`apps/web/src/live-rewind.ts`, `hls-live-recorder.ts`), as in the browser:
  the bodies are byte arrays in the renderer's memory, never written to the
  profile or anywhere else, and dropped with the feed's player. Its
  recordings are ordinary Twitch media requests under the rule above. A
  live ABEMA channel or broadcast slot keeps the same buffer in its provider
  frame (`dash-live-recorder.ts`), its segments still encrypted as fetched;
  so the frame can run the core, `tachiai://abema` serves the core's files
  and its player page allows WebAssembly.
- **Lockdown.** No page gets Node access; context isolation and the
  renderer sandbox are on. The app window's top frame gets one preload, the
  routes bridge, and only when it shows the app page
  (`tachiai://app/harness/app.html`); preloads do not run in subframes, so
  provider frames never see it. Main checks every bridge call's sender (the
  main frame of an app window showing the app page) and the shape and size
  of its arguments; the preload also carries the ABEMA account, Twitch
  account, pair offsets, updates, keep-awake and diagnostics bridges. ABEMA's frames are sandboxed (`allow-scripts
  allow-same-origin`: they keep their own `tachiai://abema` origin, which is
  already separate from the app's, and cannot navigate, open windows or
  submit forms). Navigation away from the app,
  `<webview>`, downloads and new windows are refused. Provider links on
  `www.twitch.tv`, `twitch.tv` and `abema.tv` (such as Twitch activation),
  and the route setup pages on `account.protonvpn.com` and `windscribe.com`,
  open in the default browser. Only fullscreen and media-key permissions are
  granted, and only to the app.

- **Window and keys** (#975), as on Android:
  - Linux and Windows have no menu bar: Electron's default File, Edit, View,
    Window and Help menus and their shortcuts are removed. Text fields still
    cut, copy, paste, select all and undo through Chromium's own editing
    keys. macOS has no in-window menu bar but always shows an app menu, and
    its text fields copy and paste only through Edit menu items, so it keeps
    the standard app menu (About, Hide, Quit), Edit menu and Window menu
    (Command-W, Command-M) (`src/app-menu.ts`). Unpackaged runs keep the default menu's DevTools
    shortcut (Ctrl+Shift+I, or Option+Command+I on macOS); packaged builds
    have no DevTools.
  - While the viewer is open, also while every feed waits, the display stays
    awake, as Android's viewer keeps the screen on. The page asks through the
    keep-awake bridge, and main holds one `powerSaveBlocker`
    (`prevent-display-sleep`) per app window (`src/keep-awake-ipc.ts`). It
    ends when the viewer closes (a hidden page retires the viewer), and also
    when the window's page is replaced or reloaded, its renderer is gone or
    the window is destroyed.
  - Media keys and the system's media controls play and pause the pair
    through its transport (`apps/web/src/viewer-media-keys.ts`), rather than
    Chromium pausing each video itself. Stop does nothing, as on Android;
    seek forward and backward skip 10 s through the viewer's skip (#956), and
    a seek to a position does nothing. While only ABEMA's frames play, the
    key still reaches the app page's handlers; Chromium also pauses those
    frames' videos itself as the pair pauses them, and never resumes them
    itself.
- **Diagnostics file** (#1206). Every build writes redacted diagnostic lines,
  Android's logcat lines for the same events, to `logs/diagnostics.log` in
  the profile directory (Electron's `userData`: for installed builds
  `~/.config/Tachiai` on Linux, `~/Library/Application Support/Tachiai` on
  macOS and `%APPDATA%\Tachiai` on Windows). Each file stays under 1 MiB;
  older lines move to `diagnostics.1.log` and `diagnostics.2.log`, so at most
  3 MiB is kept. Nothing is uploaded or sent anywhere. Each line is a UTC
  time, Android's tag and `key=value` fields, such as
  `2026-12-06T01:02:03.004Z TachiaiPrototypeTwitch kind=LIVE phase=ACCESS http=200`:
  - `TachiaiCatalog`: each catalog read (`provider`, `read`: `LIST`, `PAGE`,
    `REBUILD` or `REFRESH`, `outcome`: `OK` or its failure, `count` of
    entries, `elapsedMs`), and ABEMA's metadata guest steps (`phase`, `http`).
  - `TachiaiAbemaAccount`: the saved ABEMA account's profile, email and
    renewal checks (`phase`, `http`, `outcome`) and failures (`state`,
    `failure`). `TachiaiTwitchAuth`: each Twitch OAuth request (`phase`:
    `device`, `token`, `validate` or `revoke`, `http`) and failed operations
    (`state`, `failure`).
  - `TachiaiCachedAbema` and `TachiaiPrototypeTwitch`: playback preparation.
    ABEMA's guest, profile, media token, program, gateway, region, channel and
    slot reads and Twitch's identity, stream, playback access (`ACCESS`) and
    confirmation requests (`kind`, `phase`, `http`); ABEMA's license exchange
    (`license`: `SESSION_CREATED`, `ACCEPTED`, `CLOSED`, `VIOLATION`); and a
    failed feed (`helper=FAILED`, `stage`, `phase`, the step ABEMA's provider
    worker refused in as `worker`, `http`, `failure`, the player's
    `category`, the media request's kind as `manifest` and its refusal as
    `media`, the account's `reason`).
  - `TachiaiRouteEngine`: each walk step (`provider`, `phase`, the route's
    1-based ordinal as `route`, `count`, `failure`, `exhausted`), each
    attempt on desktop (`attempt`, `outcome`, `reason`, transport `failure`
    and `phase`) and the route processes (`process`:
    `SIDECAR` with its route `kind`, or `DISPATCHER`; `event`: `STARTED`,
    `START_FAILED`, `TABLE_FAILED`, `PROXY_FAILED`, `STOPPED` or `EXITED`).
  - `TachiaiPrototype`: each feed's state (`slot`, `provider`, `event`:
    `READY` or `SUSTAINED`, or `failure` with `http`; `attempt`), a viewer
    stop (`reason`) and route switches as Android writes them (`routeSwitch`,
    `from`, `to` after a switch, the feeds' `slots`, `reason`, and `startup`
    when a switch stopped; the core's `viewer_route_switch_fields`).

  The shared core formats every line (`diagnostic_line`) from a closed tag,
  closed keys and values: enum-like names, bounded numbers and flags. Any
  other value is written `REDACTED`, so URLs (with or without a query),
  hosts, paths, tokens, cookies, keys, account identifiers, passwords,
  license payloads, titles, route names and frame- or audio-derived text never
  reach the file. Main writes its own events; the app page sends only
  structured events through the preload's diagnostics bridge, which main
  checks and formats again. The web app writes the same lines to the browser
  console (`console.info`).

## Not done yet

- **Real-provider runs.** Few are recorded. On the owner's Linux profile a
  local inspection build listed and opened a real Twitch live channel
  (#1222, 2026-12-06), and a release's attempt at ABEMA found its runtime
  files missing (#886, since fetched at run time). No real-account result of
  ABEMA playback with a saved account (#1856) is recorded here. ABEMA replay
  also needs the refreshed public bundle pins (see #817) and, for most
  content, a Japan route.
- **Route kinds.** OpenVPN and OpenConnect need native builds per desktop
  OS (#862); Linux, macOS and Windows have one. Each route sidecar
  reports the kinds its build runs (`--kinds`); import refuses the others
  ([UX-016](../../docs/src/project/ux-variations.md)), and a provider assigned
  one refuses its traffic.
- **Code signing.** Installers are unsigned; macOS builds carry only an ad
  hoc signature.

## Running it

The interface is built from `apps/web` (see [its README](../web/README.md)),
and the app loads `apps/web/build/dist`.

```sh
npm ci --prefix apps/desktop
npm run build:sidecar --prefix apps/desktop
npm start --prefix apps/desktop
```

`build:sidecar` builds the route engine's `route-sidecar` and
`route-dispatcher` commands (Go, from `apps/android/routebridge`) into
`apps/desktop/build/`, with `.exe` names on Windows.

The main process loads the shared Rust core's Node modules
(`src/core.ts`), which `bash scripts/build-web-core.sh` writes to
`build/core/node`; the app, its unit tests and installers need them. Main's
route manager runs the core's route engine on the playback core's module; the
data model's module parses and restores saved routes.

On Windows the package scripts need bash. Install Git for Windows and run
npm's scripts with its bash:

```powershell
npm config set script-shell "C:\Program Files\Git\bin\bash.exe"
```

On Linux, Chromium's sandbox needs unprivileged user namespaces. Recent
Ubuntu releases restrict them for unconfined programs, and Electron then
falls back to its setuid helper, which refuses to start unless
`node_modules/electron/dist/chrome-sandbox` is owned by root with mode 4755.
An AppImage can't use the setuid helper at all, so where user namespaces are
restricted it needs an AppArmor profile that allows them; an installed build
refuses to start without the sandbox. Do not work around either case with
`--no-sandbox`.

Unpackaged runs accept `TACHIAI_DESKTOP_WEB_ROOT` (another interface build),
`TACHIAI_DESKTOP_USER_DATA` (another profile directory),
`TACHIAI_DESKTOP_ROUTE_SIDECAR` and `TACHIAI_DESKTOP_ROUTE_DISPATCHER`
(other route binaries), `TACHIAI_DESKTOP_TEST_ROUTE_FIXTURE=1` (provider
hosts under `.test` and loopback through the dispatcher, for routing tests),
`TACHIAI_DESKTOP_ABEMA_RUNTIME_FETCH=1` (fetch ABEMA's runtime files, which
unpackaged runs otherwise never do, so tests never reach ABEMA; never with the
route fixture) and, for tests
without a keyring, `TACHIAI_DESKTOP_TEST_ROUTE_STORAGE=basic_text` (accept
Linux's fixed-key storage). Packaged builds ignore all of them and use the
route binaries under `process.resourcesPath`. `TACHIAI_DESKTOP_INSPECT_PORT`
is the local inspection build's switch, below.

## Local inspection build

For deep debugging sessions (#1207), `scripts/inspect.sh` runs this
checkout's unpackaged app on your own Tachiai profile, with DevTools and
Chromium's remote debugging on `127.0.0.1`. An agent can then drive the UI
and watch its console and network activity. It is never shipped: only an
unpackaged run reads the switch, so installed and CI-published builds keep
their fuses and their DevTools and inspector restrictions. See the
[approval and its limits](../../docs/src/project/security-and-privacy.md#local-desktop-inspection-build-approval--2026-12-06).

```sh
apps/desktop/scripts/inspect.sh                  # build, check, then start
node apps/desktop/scripts/inspect-watch.mjs      # in another terminal
```

- **Linux only for now.** The script refuses under `CI` or `GITHUB_ACTIONS`.
- **Your profile.** It runs as `Tachiai`, the installed app's product name,
  so Electron uses the same profile directory
  (`~/.config/Tachiai`) and OS keyring entry, and saved routes and accounts
  decrypt. A staged `build/inspect/package.json` carries the name and points
  at `dist/main.js`; nothing tracked changes. Its version ends in `-inspect`.
  `--profile DIR` runs on a scratch profile instead.
- **One app at a time.** It refuses to start while the installed app
  (`/opt/Tachiai/tachiai`) runs, while any process holds the profile's
  `SingletonLock`, or while something listens on the port. It checks again
  after building. Starting the installed app during a session only brings the
  inspection window forward, as a second instance would.
- **Remote debugging** listens on `127.0.0.1:9222` (`--port PORT` for
  another). The script prints `http://127.0.0.1:PORT/json/list`; any
  DevTools protocol client on this machine can attach, and DevTools also
  opens from the window (Ctrl+Shift+I). The port file Chromium writes into
  the profile is removed when the run ends.
- **The sandbox stays on.** The run refuses `--no-sandbox` and
  `ELECTRON_DISABLE_SANDBOX`, as installed builds do. Where Ubuntu restricts
  user namespaces, the checkout's Electron needs an AppArmor profile like the
  one the deb installs, and the script prints the commands to add one; or
  make `node_modules/electron/dist/chrome-sandbox` root-owned with mode 4755.
  Either has to be redone if the checkout's Electron moves.
- **Like an installed build** otherwise: ABEMA's runtime files are fetched
  (`TACHIAI_DESKTOP_ABEMA_RUNTIME_FETCH=1`), no other `TACHIAI_DESKTOP_*`
  override reaches the run, and routes use the route binaries `build:sidecar`
  builds. OpenVPN and OpenConnect routes need the native sidecar from
  `scripts/build-desktop-natives.sh linux-x86_64` first; without it they are
  unavailable for the session, not removed.
- `--no-build` reuses the last build; `--check` runs the start checks only.

`scripts/inspect-watch.mjs` attaches to the port and prints each page's,
frame's and worker's console messages and network events. A request prints
as its method, scheme, host and path without the query, then its status or
error code; token-shaped path segments are replaced. It never reads headers,
cookies or request or response bodies, so license payloads and media never
appear, and console text loses URL queries, authorization values,
secret-named fields and token-shaped runs. Its output still describes a
signed-in session: keep it out of issues and commits, and delete any saved
copy when the session ends.

Provider sign-in stays yours: enter credentials yourself, on the provider's
page. The inspection build adds no login scripts or JavaScript bridges to
provider pages and changes no TLS, route or account checks.

## OpenVPN and OpenConnect

```sh
TACHIAI_NATIVE_TESTS=1 scripts/build-desktop-natives.sh linux-x86_64   # or darwin-arm64, windows-x86_64
```

This builds `route-sidecar-native`, the route sidecar linked with OpenVPN3 and
OpenConnect, from the same pinned sources and patches as Android. Linux builds
in a pinned `manylinux_2_28` container (AlmaLinux 8, glibc 2.28), so the
result runs on glibc 2.28 and newer; it needs Docker. macOS builds on Apple
silicon with Apple's toolchain, for macOS 12 and newer; it needs CMake and GNU
patch (`brew install cmake gpatch`), since macOS's BSD patch cannot apply the
OpenConnect patches. Windows cross-builds on x86_64 Linux with a pinned
llvm-mingw toolchain, which the script downloads and verifies; it cannot run
what it builds, so it also writes the native Go test binaries to
`apps/desktop/build/native-tests/windows-x86_64/`, which CI runs on Windows.
Windows needs two more OpenConnect patches (0015: a message pipe as the tunnel
handle, and building with current mingw-w64) and one for OpenVPN3
(`native/openvpn3-desktop.patch`: its tun builder over that pipe, no Windows
TAP code, and no gateway hardware address reported on any desktop).

- OpenVPN3, OpenSSL, fmt and LZ4 are linked statically into the sidecar.
- OpenConnect and its GnuTLS, Nettle, GMP, libxml2 and zlib libraries are
  shared libraries beside it, which it finds through `$ORIGIN` on Linux and
  `@rpath` with `@executable_path` on macOS, where they are signed ad hoc, and
  as DLLs beside the executable on Windows, which searches there first;
  under the LGPL they stay replaceable ([NATIVE-RELINKING.md](NATIVE-RELINKING.md)).
- Linux passes credentials to OpenConnect as sealed memory files, as Android
  does. macOS and Windows have none, so patch 0012 has OpenConnect read them
  from the adapter's own locked memory instead; none ever writes them to disk.
- Packets travel between the native tunnel and the Go bridge over a datagram
  socket pair, or on Windows an owner-only message-mode pipe pair.
- The script checks that every library loads from beside the sidecar, that it
  reports all five kinds, and that an OpenVPN route stopped during startup
  closes at once with its cleanup confirmed. With `TACHIAI_NATIVE_TESTS=1` it
  also runs the native route engine tests, OpenConnect against an in-process
  gateway.
- Output goes to `apps/desktop/build/native/<target>/`, where unpackaged runs
  and that OS's installer find it. Its `licenses/` notices name where each
  upstream source is published, with its SHA-256, and the packaging adds the
  commit holding Tachiai's patches and recipes; releases do not re-host the
  sources (#879).
- macOS builds are signed ad hoc without the hardened runtime, whose library
  validation would refuse the separately signed libraries; signing with a real
  identity later needs the `disable-library-validation` entitlement so the
  libraries stay replaceable.

Main asks both sidecars for their kinds at startup and starts each route with
the one that runs its kind. Startup may take up to 35 s for the native kinds,
and stopping a route cancels a native preparation still in progress.

## Provider text translation

```sh
scripts/build-desktop-text-engine.sh linux-x86_64   # or darwin-arm64, windows-x86_64
```

This builds `tachiai-text-engine` (#950), the process the app translates
provider text with: the shared Bergamot translator (`packages/translator`)
and the core's text recognizer (`packages/ocr`, for sign-in pages, #1936)
behind framed messages on its standard input and output
(`packages/text-engine`). The recognizer loads Microsoft's official ONNX
Runtime shared library from beside the engine at run time
(`scripts/fetch-onnxruntime.py --shared`); without it, or on macOS before 14
or Windows without the Visual C++ runtime, only recognition is unavailable. As the native sidecar, Linux builds in the pinned
`manylinux_2_28` container with Docker, macOS on Apple silicon for macOS 12
and newer, and Windows cross-builds with the same pinned llvm-mingw, its C++
runtime linked statically. Its notices go to `licenses/` beside it, which
the installers ship under `native-licenses/text-engine/`.

Development runs use `build/text-engine/<target>/` (or
`TACHIAI_DESKTOP_TEXT_ENGINE`); without it, translation shows as
unavailable. Only packaged builds download models, from Mozilla's
Remote Settings (and the recognizer's from ModelScope); a development run needs `TACHIAI_DESKTOP_MODEL_FETCH=1` and
keeps them in its profile's `model-cache/` (or `TACHIAI_DESKTOP_MODEL_CACHE`).
Likewise only packaged builds check the Japan Sumo Association's names list
for the sumo glossary (#1906); a development run needs
`TACHIAI_DESKTOP_JSA_NAMES_FETCH=1` and stores it in the same folder, under
`jsa-names/`.
`python3 scripts/tests/desktop-text-engine-smoke.py <engine> [<model directory>]`
checks a build, and translates with a Japanese-to-English model directory.

## Installers and updates

```sh
npm run build:sidecar --prefix apps/desktop
npm run dist --prefix apps/desktop
```

`dist` builds this OS's installer with electron-builder
([`electron-builder.yml`](electron-builder.yml)) into
`apps/desktop/build/installers/`. The installers are an NSIS installer on Windows
(`tachiai-win-x64.exe`), a DMG and zip on macOS (`tachiai-mac-arm64.*`), and
on Linux an AppImage (`tachiai-linux-x86_64.AppImage`), a deb
(`tachiai-linux-amd64.deb`) and an rpm (`tachiai-linux-x86_64.rpm`). The rpm
needs `rpmbuild`, which `mise install` provides on x86_64 Linux, with
`rpmsign` and `createrepo_c` for the package repository. Build `apps/web`
first.
Each installer bundles that build under `resources/web` and the route
processes beside it, which is where a packaged app looks for them.

- **Shared pre-releases.** CI packages every OS on every run. Each push to
  `main` publishes the installers beside the Android APK in that commit's
  `prerelease-N` release, all at version `0.1.0-pre.N`.
- **Installed builds** use the app id `net.fstab.tachiai`, as Android does,
  and keep their profile under the name Tachiai. Their Electron fuses turn
  off `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` and the inspector flags, encrypt
  cookies, and load the app only from its archive, whose integrity Electron
  checks on macOS and Windows.
- **Never without the sandbox.** An installed build refuses to start when
  Chromium's sandbox is turned off (`--no-sandbox` or
  `ELECTRON_DISABLE_SANDBOX`). electron-builder's AppImage launcher adds
  `--no-sandbox` by itself when it cannot create user namespaces, which is
  the default on Ubuntu 24.04 and newer, so there the AppImage does not start
  (#865).
- **The deb and rpm** (#873) install the app under `/opt/Tachiai`. Their
  scripts in [`packaging/`](packaging/) are electron-builder's own, plus
  Tachiai's additions; `tests/packaging.test.mjs` fails when electron-builder's
  templates change, so they get reviewed.
  - electron-builder's install script adds an AppArmor profile,
    `/etc/apparmor.d/tachiai`, allowing only the installed app to create user
    namespaces, so the sandbox works on Ubuntu 24.04 and newer. On a system
    without user namespaces it makes `chrome-sandbox` setuid root instead.
  - The install script then subscribes the system to Tachiai's signed
    package repository (below): `/etc/apt/sources.list.d/tachiai.sources`, or
    `tachiai.repo` under `/etc/yum.repos.d` and `/etc/zypp/repos.d`. It
    reads the repository's address and public key from the package's
    `resources/package-repository/`
    ([`packaging/package-repository/`](packaging/package-repository/)).
  - The removal script runs only for a real removal, and then also removes
    the subscription. rpm runs the old package's removal script after an
    upgrade installs the new one, which would otherwise remove the new link,
    profile and subscription.
  - For software centres (#880) both install AppStream metadata,
    `/usr/share/metainfo/net.fstab.tachiai.metainfo.xml`, from
    [`packaging/net.fstab.tachiai.metainfo.xml.in`](packaging/net.fstab.tachiai.metainfo.xml.in).
    Before packing, electron-builder runs
    [`packaging/linux-metadata.mjs`](packaging/linux-metadata.mjs), which
    writes it with the build's package version (`0.1.0~pre.N`) and date into
    `build/linux-metadata/`, with the deb's copyright file. The deb and rpm
    `fpm` options in `electron-builder.yml` install these outside
    `/opt/Tachiai`. fpm reads them from the working directory, so package
    from `apps/desktop`, as `npm run dist` does.
  - The synopsis is the desktop entry's `Comment` and the package summary on
    Linux, under a longer package description; `package.json`'s
    `description` stays for Windows and macOS.
  - Tachiai's own license is in `/usr/share/doc/tachiai/copyright` (a
    machine-readable Debian copyright file) in the deb, and in
    `/usr/share/licenses/tachiai/` in the rpm. The AppImage has neither,
    because electron-builder can't add files outside the app there.
- **Package repository.** For each pre-release that becomes the newest
  release, `main` builds a signed APT and DNF repository from its deb and rpm
  ([`scripts/build-package-repository.sh`](../../scripts/build-package-repository.sh))
  and publishes it on GitHub Pages at <https://altendky.github.io/tachiai/>.
  It holds only that version. APT reads suite `prerelease`, component
  `main`, with `InRelease` signed; DNF reads signed rpms and a signed
  `repomd.xml`. The signing key is OpenPGP RSA 4096 with fingerprint
  `ED13 8214 BDAD B3A5 E525  CFD8 8FC4 17C8 706E B9D3`. Its primary key
  certifies only and stays in the maintainer's 1Password; CI has only the
  signing subkey, as `LINUX_PACKAGE_SIGNING_KEY` in the `linux-packages`
  environment, which only `main` can use. A new key reaches users through a
  package update that ships it, signed by the old one.
- **Signing.** None yet. Windows SmartScreen and macOS Gatekeeper warn before
  the first launch; the [top-level README](../../README.md#install) has the
  steps.
- **Check for updates** is in the streams screen's ⋮ menu in installed
  builds ([UX-015](../../docs/src/project/ux-variations.md)). It runs only
  when chosen, never on a timer or at launch. The main process
  (`src/updates.ts`) reads the `latest*.yml` metadata from the newest release
  with electron-updater, on the system network and never through a provider
  route, and it logs nothing.
  - On Windows and in the AppImage, **Update** downloads the new build. It
    installs on **Restart now**, or otherwise when the app next quits.
  - On macOS, **Update** opens the release page instead, because macOS
    installs updates only into a signed app.
  - In deb and rpm installs, a newer version is reported as available
    through the system's software updates, with no **Update** button. They
    never install through electron-updater's admin prompt.
- **Unpackaged runs** have no update metadata, so they never show the action.

## Tests

```sh
npm test --prefix apps/desktop
```

- `tests/policy.test.mjs` checks the pure rules: path resolution, Twitch
  media admission and header edits, external links and permissions.
- `tests/routes.test.mjs` checks the route rules: host classification on
  the shared core's vectors the route engine's own tests read
  (`conformance/routes/host-match.json` and its neighbours), process records and
  environment, the bridge's sender and argument checks, encryption admission
  and the route store.
- `tests/abema-runtime.test.mjs` checks ABEMA's runtime files with owned
  fixture bytes and stand-in transports: the pins and manifest equal the
  prepare script's, the exact-URL allowlist, refusal of a wrong status,
  type, length, size or digest, a redirect, an oversize, stalled or
  interrupted body and a route that is not ready, one shared fetch for
  concurrent requests, the cache's re-verification and refetch, a preferred
  bundled copy, and that the protocol serves only verified files.
- `tests/diagnostic-log.test.mjs` checks the diagnostics file: its lines,
  that secret-shaped values (URLs, hosts, tokens, keys, cookies, account
  identifiers, a password, a license payload and frame text) under every key
  never reach it, its rotation and size bound, and that the bridge takes only
  structured events from the app's top frame.
- `tests/keep-awake.test.mjs` checks that the keep-awake bridge answers only
  the app's top frame with one boolean, holds one blocker per window and
  ends it with the window's page, renderer or window, and the application
  menu for each platform.
- `tests/inspection.test.mjs` checks that a packaged build ignores the
  inspection switch, that an unpackaged run turns on remote debugging only
  for a valid port and then refuses to run without the sandbox, and that
  packaged builds keep their fuses.
- `tests/inspect-watch.test.mjs` checks that the inspection watcher prints
  requests as method, host, path, status and error code, and strips queries,
  headers, cookies, bodies and token-shaped values from what it prints.
- `tests/updates.test.mjs` checks that the updates bridge answers only the
  app's top frame, that a pre-release opens its own release page, and which
  installs update in the app.
- `tests/route-manager.test.mjs` runs the route manager against the real
  dispatcher and sidecar: routed hosts reach only their route, others go
  direct, a route change closes the old direct tunnel and the session's
  connections, unknown, failed, removed, conflicting and dead routes refuse,
  and without a dispatcher only providers off the system network refuse.
- `tests/shell.spec.ts` launches Electron through Playwright: the app loads
  from its scheme without Node access, navigation and out-of-root files are
  refused, storage survives a restart, the window has no menu bar while its
  text fields still copy and paste, the keep-awake blocker is held and ends
  on a reload, a gone renderer and a closed window, and the header rule works end to end
  against a loopback server (a test entry swaps in a loopback host list).
- `tests/twitch-account.test.mjs` checks the Twitch grant store: the
  revision compare-and-set, the refresh marker's replacement, Forget (also
  of an unreadable record), one file per instance, validation, unavailable OS
  encryption, the one-time move of former IndexedDB records, and the
  bridge's sender and argument checks.
- `tests/routes.spec.ts` checks routes end to end: the bridge exists only in
  the app's top frame, saved routes round-trip without their private
  profile, a Twitch grant saved through the page is encrypted on disk and
  never in IndexedDB, former IndexedDB records move to main once (and stay
  without a keyring), the Routes screen works unchanged, and through the app session an
  HTTP CONNECT route carries only its provider's host to an owned upstream
  proxy, another host goes direct to a loopback trap, and a dead, stopped or
  removed route refuses rather than going direct. The fixture hosts are under
  `.test`, so no real provider is named.
- On Linux the Electron tests run on their own virtual X display through
  `scripts/with-xvfb.sh`, so no windows open on the desktop. `mise install`
  provides Xvfb; set `TACHIAI_HEADED=1` to watch them on the current display
  instead. On macOS and Windows the wrapper runs them on the current display.

CI runs these tests, and on macOS and Windows the route engine's Go tests,
on Linux, macOS (Apple silicon) and Windows runners (the `Desktop` jobs).

The route tests need `npm run build:sidecar` first. Playwright always launches
Electron with `--no-sandbox`, so these tests do not exercise the real
Chromium sandbox.

The Linux CI job also runs
[`scripts/tests/linux-packages.sh`](../../scripts/tests/linux-packages.sh),
which does exercise it. It builds test packages of the same app that point at
a local repository signed with a throwaway key.

- The release packages must name the published repository and committed key.
- With Ubuntu's AppArmor restriction turned on, the unpacked build must fail
  on the sandbox.
- The deb must subscribe to the repository, refuse the same repository signed
  by another key, and upgrade through the real one. Its AppArmor profile, link
  and subscription must survive the upgrade, and the app must run its renderer
  in its own user namespace under the profile, without a setuid helper.
  Purging must remove all of them.
- The rpm does the same through dnf in a pinned Fedora container.
- Both packages' AppStream metadata must pass `appstreamcli validate-tree`
  and name the package's version, their desktop entry and summary must be the
  synopsis, and Tachiai's license texts must match the repository's. The
  installed deb must be found by `appstreamcli get net.fstab.tachiai`.

The script changes the system it runs on, so it is for CI runners only.
