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
newer). Android is the only implementation today. Support for iPhone/iPad,
Apple TV, Windows, macOS, Linux and the web is still intended; the shared core
and the platform reviews in the documentation are groundwork for those.

## Documentation

Start with the [project overview](docs/src/project/index.md).

## Install

Tachiai isn't in an app store yet. Install the latest pre-release build
directly (Android 8.0 or newer; one APK covers phones, tablets and TV):

1. Download the newest build:
   <https://github.com/altendky/tachiai/releases/latest/download/tachiai.apk>.
   Each push to `main` publishes one on the
   [releases page](https://github.com/altendky/tachiai/releases).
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

## Android builds

For local persistent emulator setup, see the
[Android development device guide](docs/src/project/android-development.md).

Pre-release builds are signed with the stable shared debug certificate, so
they install over existing installations signed with that key. Pull-request
runs test and lint without publishing an APK or receiving the key.

## License

Tachiai is available under either the [Apache License 2.0](LICENSE-APACHE) or
the [MIT License](LICENSE-MIT), at your option.
