# Tachiai desktop

The Tachiai desktop app for Windows, macOS and Linux, built on Electron.
Its interface code is shared with [`apps/web`](../web/README.md) and built
from there, but it is its own application: the main process talks to
provider servers directly, and will carry imported routes and keep secrets in
OS storage.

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
- **Lockdown.** No preload script or Node access in any page; context
  isolation and the renderer sandbox are on. Navigation away from the app,
  `<webview>`, downloads and new windows are refused. Provider links on
  `www.twitch.tv`, `twitch.tv` and `abema.tv` (such as Twitch activation)
  open in the default browser. Only fullscreen and media-key permissions are
  granted, and only to the app.

## Not done yet

- **Real-provider runs.** Neither rule set has been tried against Twitch or
  ABEMA yet. ABEMA replay also needs the refreshed public bundle pins (see
  #817) and, for most content, a Japan route.
- **Routes** (#830). The route engine's `route-sidecar` command runs one
  imported WireGuard, HTTP CONNECT or SOCKS5 route as an authenticated
  loopback proxy, restricted to the allowed hosts. It has no lease: it runs
  until its owner sends `stop` or closes stdin. It builds for Linux and macOS.
  The app does not start it yet; next it will start one per route in use and
  assign it to that provider's requests. OpenVPN and OpenConnect need native
  builds per desktop OS.
- **OS secret storage** for Twitch grants and route profiles (Electron
  `safeStorage`), packaging, signing and updates.

## Running it

The interface is built from `apps/web` (see [its README](../web/README.md)),
and the app loads `apps/web/build/dist`.

```sh
npm ci --prefix apps/desktop
npm start --prefix apps/desktop
```

On Linux, Chromium's sandbox needs unprivileged user namespaces. Recent
Ubuntu releases restrict them for unconfined programs, and Electron then
falls back to its setuid helper, which refuses to start unless
`node_modules/electron/dist/chrome-sandbox` is owned by root with mode 4755.
Do not work around this with `--no-sandbox`.

Unpackaged runs accept `TACHIAI_DESKTOP_WEB_ROOT` (another interface build) and
`TACHIAI_DESKTOP_USER_DATA` (another profile directory). Packaged builds
ignore both.

## Tests

```sh
npm test --prefix apps/desktop
```

- `tests/policy.test.mjs` checks the pure rules: path resolution, Twitch
  media admission and header edits, external links and permissions.
- `tests/shell.spec.ts` launches Electron through Playwright: the app loads
  from its scheme without Node access, navigation and out-of-root files are
  refused, storage survives a restart, and the header rule works end to end
  against a loopback server (a test entry swaps in a loopback host list).
  Playwright always launches Electron with `--no-sandbox`, so these tests do
  not exercise the real Chromium sandbox.
- The Electron tests run on their own virtual X display through
  `scripts/with-xvfb.sh`, so no windows open on the desktop. On Linux,
  `mise install` provides Xvfb; set `TACHIAI_HEADED=1` to watch them on the
  current display instead.
