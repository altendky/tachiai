# Tachiai

![Tachiai icon: a sumo ring seen from above, with its two starting lines](design/icon/mark-a.svg)

Tachiai plays live or replay streams together and lets the viewer adjust their
relative timing. Pick a source for each feed, mix their audio, swap which feed
is primary, and shift either feed until the two line up.

Each provider can use its own network route: a WireGuard, OpenVPN or
OpenConnect VPN configuration, or a SOCKS5 proxy. Routes apply only to that
provider's playback and account requests, without changing the device's VPN.

It is a generic multi-stream viewer, not a client for any one provider or
event. ABEMA and Twitch sources are supported today, in any combination of live
and replay.

The name comes from the *tachi-ai*, the mutually timed start of a sumo bout. It
also describes the application's central job: bringing independent streams
into alignment.

## Status

Tachiai works on Android phones, tablets and Android TV (Android 8.0/API 26 or
newer). Apps for iPhone/iPad and Apple TV are being built in
[`apps/apple`](apps/apple/README.md); the Apple TV app has run only in Apple's
Simulator. CI uploads it as an unsigned build to re-sign locally, but
re-signing and installing it on an Apple TV have not been tried. Desktop apps
for Windows, macOS and Linux ([`apps/desktop`](apps/desktop/README.md)) are
published, unsigned, with each pre-release (see [Desktop](#desktop)). A web app
for a plain browser is deferred.

## Documentation

Start with the [project overview](docs/src/project/index.md).

## Install

Tachiai isn't in an app store yet. Each push to `main` publishes a pre-release
on the [releases page](https://github.com/altendky/tachiai/releases) with the
Android and desktop builds of the same commit.

### Android

Android 8.0 or newer; one APK covers phones, tablets and TV.

1. Download the newest build:
   <https://github.com/altendky/tachiai/releases/latest/download/tachiai.apk>.
2. Open the link on the device itself (on a TV, a browser or downloader app
   works), or copy the APK over, for example with a USB drive. Open the APK, and
   allow the app you opened it with to install unknown apps
   when Android asks
   ([Google's instructions](https://support.google.com/android/answer/7391672)).
   On devices that require verified developers, Android first asks you to
   [allow apps from unverified developers](https://support.google.com/android/answer/17588095),
   which includes a one-day wait.
3. Or install from a computer with [ADB](https://developer.android.com/tools/adb):
   `adb install -r tachiai.apk`. This works for phones, tablets and TV, and
   isn't affected by the verified-developer requirement.

To update, install a newer pre-release over the existing one; your providers,
accounts and routes are kept. Uninstalling deletes them.

### Desktop

Desktop builds aren't signed yet, so each OS warns before the first launch.

- **Windows** (x64): download
  <https://github.com/altendky/tachiai/releases/latest/download/tachiai-win-x64.exe>
  and run it. If SmartScreen says Windows protected your PC, choose
  **More info**, then **Run anyway**. It installs for the current user.
- **macOS** (Apple silicon): download
  <https://github.com/altendky/tachiai/releases/latest/download/tachiai-mac-arm64.dmg>
  and drag Tachiai to Applications. The first time you open it, macOS blocks
  it; open **System Settings › Privacy & Security** and choose **Open Anyway**.
- **Linux** (x64): install the package for your distribution.
  - Debian, Ubuntu and their derivatives: download
    <https://github.com/altendky/tachiai/releases/latest/download/tachiai-linux-amd64.deb>
    and install it with `sudo apt install ./tachiai-linux-amd64.deb`.
  - Fedora, RHEL and openSUSE: download
    <https://github.com/altendky/tachiai/releases/latest/download/tachiai-linux-x86_64.rpm>
    and install it with `sudo dnf install ./tachiai-linux-x86_64.rpm` (on
    openSUSE, `sudo zypper install`).

  The package adds Tachiai's signed package repository, so updates arrive
  through your system's software updates; removing the package removes the
  repository. The first update through dnf or zypper asks you to trust
  Tachiai's signing key, whose fingerprint is
  `ED13 8214 BDAD B3A5 E525  CFD8 8FC4 17C8 706E B9D3`.

  Tachiai never runs without Chromium's sandbox, which needs unprivileged user
  namespaces. Ubuntu 24.04 and newer restrict them unless an AppArmor profile
  allows them for the program
  ([Canonical's explanation](https://discourse.ubuntu.com/t/understanding-apparmor-user-namespace-restriction/58007);
  [Chromium's](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)).
  The packages install such a profile for Tachiai alone.

  On other distributions, the
  [AppImage](https://github.com/altendky/tachiai/releases/latest/download/tachiai-linux-x86_64.AppImage)
  runs without installing: make it executable (`chmod +x`) and run it.
  AppImages need FUSE 2 (`libfuse2` on Debian and Ubuntu). An AppImage can't
  bring an AppArmor profile, so on Ubuntu 24.04 and newer it reports that the
  sandbox is unavailable and does not start; use the deb there.

To update, choose **Check for updates** in the ⋮ menu on the streams screen.
On Windows and in the AppImage it installs the newer build; on macOS it opens
the download page; with the deb or rpm it tells you that the newer version is
available through your system's software updates. Your providers, accounts and
routes are kept.

## Android builds

For local persistent emulator setup, see the
[Android development device guide](docs/src/project/android-development.md).

Pre-release builds are signed with the stable shared debug certificate, so
they install over existing installations signed with that key. Pull-request
runs test and lint without publishing an APK or receiving the key.

## License

Tachiai is available under either the [Apache License 2.0](LICENSE-APACHE) or
the [MIT License](LICENSE-MIT), at your option.
