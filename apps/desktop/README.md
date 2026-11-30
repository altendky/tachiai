# Tachiai desktop

The Tachiai desktop app for Windows, macOS and Linux, built on Electron.
Its interface code is shared with [`apps/web`](../web/README.md) and built
from there, but it is its own application: the main process talks to
provider servers directly, carries imported routes and keeps saved routes in
OS secret storage.

This is a first slice. It is not packaged or signed, and it has not been
run against real providers yet.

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
- **Provider request rules.** Some provider servers refuse or do not grant
  this app's origin. For an exact list of requests, the main process removes
  the request `Origin` (also on the CORS preflight) and grants the app origin
  on the response, so they behave as they would from a native client.
  Everything else keeps ordinary CORS. The rules are in `src/policy.ts`:
  - Twitch media: GET/HEAD to `ttvnw.net`, `twitchcdn.net` (and subdomains)
    and the replay CloudFront host, the rule the browser trials used through
    Headerly and the trial driver. OAuth, Helix and GraphQL are unchanged.
  - ABEMA setup and metadata: the guest login POST, profile, media-token and
    program GETs, playback resources and the channel list, each matched by
    exact host, path shape and method. ABEMA refused the guest and token
    requests from other origins in the browser trials. Media segments and the
    license endpoint already answered foreign origins and are not listed.
  - A preflight is admitted only for a rule's method and listed headers. The
    server no longer sees an Origin on it, so an admitted preflight answered
    outside 2xx is answered as allowed; the request itself still goes to the
    server, which decides it.
- **Routes** (#830). Saved routes live in the main process, encrypted with
  Electron `safeStorage` in the profile directory (`route-profiles.bin`). On
  Linux, Chromium's fixed-key `basic_text` fallback protects nothing, so
  saved routes are then unavailable (the Routes screen says so) rather than
  stored weakly; the backend must be a keyring and the ciphertext its `v11`
  form. The page only ever receives route summaries (name, kind, endpoint).
  For a watch whose first route is an imported WireGuard, HTTP CONNECT or
  SOCKS5 route, the app asks main to start it before any feed and stop it
  afterwards. Main starts one `route-sidecar` per provider in use, with fresh
  random proxy credentials, restricted to that provider's hosts. A PAC script
  (`session.setProxy`) sends only those hosts to the sidecar, as
  `PROXY 127.0.0.1:port` with no `DIRECT` fallback; everything else is
  direct. The sidecar's 407 is answered from the `login` event only for its
  exact loopback port and realm, for that provider's hosts. While a
  provider's route is starting, failed or exited, its requests are cancelled;
  they never fall back to the system network. A route stops (`stop`, then
  stdin closes, then a kill after 7 s) when the watch ends (unless its
  players' cleanup was unconfirmed), the page is replaced,
  the window closes or the app quits. QUIC is off and WebRTC may not send
  non-proxied UDP. Both feeds of one provider must use the same first route,
  because a route carries that provider's hosts for the whole app. The
  provider host lists are in `src/policy.ts`, derived from Android's route
  purposes.
- **Lockdown.** No page gets Node access; context isolation and the
  renderer sandbox are on. The app window's top frame gets one preload, the
  routes bridge, and only when it is the app itself; preloads do not run in
  subframes, so provider frames never see it. Main checks every bridge call's
  sender (the main frame of an app window at `tachiai://app`) and the shape
  and size of its arguments. Navigation away from the app,
  `<webview>`, downloads and new windows are refused. Provider links on
  `www.twitch.tv`, `twitch.tv` and `abema.tv` (such as Twitch activation)
  open in the default browser. Only fullscreen and media-key permissions are
  granted, and only to the app.

## Not done yet

- **Real-provider runs.** Neither rule set has been tried against Twitch or
  ABEMA yet. ABEMA replay also needs the refreshed public bundle pins (see
  #817) and, for most content, a Japan route.
- **Routed requests on Linux.** Chromium runs PAC scripts in a utility
  process forked from the zygote, which does not know the app's custom
  scheme. It rejects every lookup for a request from an app page, so on
  Linux a routed provider's requests fail (closed, never direct). Requests
  from the main process, and runs without the zygote, resolve correctly.
  This needs another way to steer the routed hosts before routes are usable
  on Linux. macOS has no zygote and is untested.
- **Routes outside a watch.** Only playback starts a route. Discovery and
  account requests outside a watch use the system network.
- **Route kinds.** OpenVPN and OpenConnect need native builds per desktop
  OS; saved ones are listed but cannot be used for playback. Windows has no
  sidecar yet (#827).
- **OS secret storage** for Twitch grants, packaging (the sidecar belongs
  under `resources/route-sidecar`), signing and updates.

## Running it

The interface is built from `apps/web` (see [its README](../web/README.md)),
and the app loads `apps/web/build/dist`.

```sh
npm ci --prefix apps/desktop
npm run build:sidecar --prefix apps/desktop
npm start --prefix apps/desktop
```

`build:sidecar` builds the route engine's `route-sidecar` command (Go, from
`apps/android/routebridge`) into `apps/desktop/build/`.

On Linux, Chromium's sandbox needs unprivileged user namespaces. Recent
Ubuntu releases restrict them for unconfined programs, and Electron then
falls back to its setuid helper, which refuses to start unless
`node_modules/electron/dist/chrome-sandbox` is owned by root with mode 4755.
Do not work around this with `--no-sandbox`.

Unpackaged runs accept `TACHIAI_DESKTOP_WEB_ROOT` (another interface build),
`TACHIAI_DESKTOP_USER_DATA` (another profile directory),
`TACHIAI_DESKTOP_ROUTE_SIDECAR` (another sidecar binary) and, for tests
without a keyring, `TACHIAI_DESKTOP_TEST_ROUTE_STORAGE=basic_text` (accept
Linux's fixed-key storage). Packaged builds ignore all of them and use the
sidecar under `process.resourcesPath`.

## Tests

```sh
npm test --prefix apps/desktop
```

- `tests/policy.test.mjs` checks the pure rules: path resolution, Twitch
  media admission and header edits, external links and permissions.
- `tests/routes.test.mjs` checks the route rules: the PAC script and host
  sets (against the sidecar's grammar), sidecar records, the bridge's sender
  and argument checks, encryption admission and the route store.
- `tests/shell.spec.ts` launches Electron through Playwright: the app loads
  from its scheme without Node access, navigation and out-of-root files are
  refused, storage survives a restart, and the header rule works end to end
  against a loopback server (a test entry swaps in a loopback host list).
- `tests/routes.spec.ts` checks routes end to end: the bridge exists only in
  the app's top frame, saved routes round-trip without their private
  profile, the Routes screen works unchanged, and an HTTP CONNECT route
  carries only its provider's host to an owned upstream proxy, while a
  stopped or dead sidecar makes that host fail rather than go direct. Host
  resolver rules map provider names to a loopback trap, so nothing leaves
  the machine. Because of the Linux limitation above, the routing test runs
  Electron without the zygote; another test checks that with it, routed
  requests fail closed. It needs `npm run build:sidecar` first.
  Playwright always launches Electron with `--no-sandbox`, so these tests do
  not exercise the real Chromium sandbox.
