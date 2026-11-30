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

## Android builds

For local persistent emulator setup, see the
[Android development device guide](docs/src/project/android-development.md).

Successful pushes to `main` and manual
[CI runs](https://github.com/altendky/tachiai/actions/workflows/ci.yml) publish a
`tachiai-debug-<commit>` artifact containing `app-debug.apk`. Sign in to GitHub,
open the run and download its artifact, then unzip it and install the APK on
an Android 8.0/API 26 or newer device. Downloads expire after 30 days.

One APK covers phones, tablets and TV. Builds use the stable shared debug
certificate so they can replace existing installations signed with that key.
Pull-request runs test and lint without publishing an APK or receiving the key.

## License

Tachiai is available under either the [Apache License 2.0](LICENSE-APACHE) or
the [MIT License](LICENSE-MIT), at your option.
