# Tachiai desktop

An Electron shell for Windows, macOS and Linux around the
[web application](../web/README.md#app-work-in-progress). The UI is the
same build as the web app. The shell exists for what an ordinary web page
cannot do: talk to provider servers that refuse cross-origin pages, and
later carry imported routes and keep secrets in OS storage.

This is a first slice. It is not packaged or signed, and it has not been
run against real providers yet.

## What the shell does

- **Serves the web build from `tachiai://app/harness/`.** A standard, secure
  custom scheme gives one stable origin, so IndexedDB setup and saved accounts
  survive restarts. Media keys and same-origin workers and frames work. Only
  files under the built web root are served, and only for GET/HEAD.
- **Twitch media header rule.** Twitch media servers do not allow this
  origin. For GET/HEAD fetches from the app to `ttvnw.net`, `twitchcdn.net`
  (and subdomains) and the replay CloudFront host, the shell removes the
  request `Origin` and sets `Access-Control-Allow-Origin` to the app origin on
  responses below 400. This is the same rule the browser trials used through
  Headerly and the trial driver. OAuth, Helix, GraphQL and other hosts are
  unchanged.
- **Lockdown.** No preload script or Node access in any page; context
  isolation and the renderer sandbox are on. Navigation away from the app,
  `<webview>`, downloads and new windows are refused. Provider links on
  `www.twitch.tv`, `twitch.tv` and `abema.tv` (such as Twitch activation)
  open in the default browser. Only fullscreen and media-key permissions are
  granted, and only to the app.

## Not done yet

- **ABEMA setup.** ABEMA refuses the guest login and media-token requests from
  any origin but its own. The planned fix is a small set of exact ABEMA
  operations run by the main process, not a general request broker. Until
  then ABEMA replay is expected to fail here as it does in a browser.
- **Routes.** The route engine's `route-trial` command already starts an
  authenticated loopback proxy for WireGuard. The shell would start one per
  route and assign it to the session. HTTP CONNECT and SOCKS5 are pure Go too;
  OpenVPN and OpenConnect need native builds per desktop OS.
- **OS secret storage** for Twitch grants and route profiles (Electron
  `safeStorage`), packaging, signing and updates.

## Running it

Build the web app first (see [its README](../web/README.md)); the shell loads
`apps/web/build/dist`.

```sh
npm ci --prefix apps/desktop
npm start --prefix apps/desktop
```

On Linux, Chromium's sandbox needs unprivileged user namespaces. Recent
Ubuntu releases restrict them for unconfined programs, and Electron then
falls back to its setuid helper, which refuses to start unless
`node_modules/electron/dist/chrome-sandbox` is owned by root with mode 4755.
Do not work around this with `--no-sandbox`.

Unpackaged runs accept `TACHIAI_DESKTOP_WEB_ROOT` (another web build) and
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
