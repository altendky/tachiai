# Sending a route to another device

Status: **core, Android and Apple implemented** (2027-01-01), tracked by
[#2041](https://github.com/altendky/tachiai/issues/2041). The owner settled the
flow, screens, saved routes, code and wording in four decisions recorded on the
issue ([1](https://github.com/altendky/tachiai/issues/2041#issuecomment-8291622886),
[2](https://github.com/altendky/tachiai/issues/2041#issuecomment-8291640835),
[3](https://github.com/altendky/tachiai/issues/2041#issuecomment-8291657066),
[4](https://github.com/altendky/tachiai/issues/2041#issuecomment-8291692576)).

A route transfer sends one route configuration from one of the user's devices
to another on the same network, for example a WireGuard file downloaded on a
phone for an Apple TV, which has no browser or file picker. It is a single,
explicit action, separate from [setup sync](setup-sync.md), which never moves
route secrets. Nothing is paired or remembered, and there is no Tachiai server.

## The flow

Every platform (phone, tablet, TV and desktop) has both actions on the Routes
page, beside **Paste / enter manually** (decision 2).

1. On the receiving device, **Receive from another device** shows a QR code, a
   four-character code, the instruction "On the other device, open Routes →
   Send to another device, then scan this or type the code. Both devices must
   be on the same network.", "Waiting for a route…" and **Cancel**.
2. On the sending device, **Send to another device** takes a configuration the
   way an import does (a file where the platform has a file picker, or pasted
   text) or one of the saved routes (decision 3). A saved WireGuard route asks
   first: "This route's key will be on both devices, and using it on both at
   once disconnects them. If you can, send a configuration made for the other
   device instead." **Send anyway** / **Cancel**.
3. The sender scans the QR code where it has a camera, or types the code. It
   finds the receiver on the network, sends the configuration and says
   "Sent. Preview and save it on the other device." It keeps nothing new: a
   file or pasted text is dropped, and a saved route stays as it was.
4. The receiver opens the usual import preview with the configuration, with
   **Save route** and **Discard import**, as for an imported file.

Errors: "The other device wasn't found. Both devices must be on the same
network." and "The code didn't match. Check the code on the other device and
try again." A wrong code ends the attempt on both devices. The receiver shows a
new code at once, with "The code didn't match. Use the new code below." above
it until the next try; the sender may try again straight away. After 5 wrong
codes in one Receive the receiver stops listening and shows "Too many wrong
codes. Select Receive from another device to try again." (decision
[5](https://github.com/altendky/tachiai/issues/2041#issuecomment-8291877026)).
There is no wait between tries: the cap and the new code are the limit, and
the messages keep it clear.

## The code

Four characters, not case sensitive (decision 4): the digits 2 to 9 and the
letters A to Z without I, L and O, 31 symbols, so 923,521 codes. It is shown in
upper case; typed text is accepted in either case, with spaces and hyphens
ignored. A code is good for one transfer or 10 minutes, whichever ends first.

Four characters are enough because the code never protects data directly. It
is the password of a password-authenticated key exchange: an eavesdropper
learns nothing to test guesses against offline, and each online guess costs
the guesser one attempt, which ends the receiver's code. The receiver checks
one connection at a time, one try per connection, and stops after 5 wrong
codes, so a guesser has at most five tries per Receive (about one chance in
185,000), each shown on the receiving screen, and starting again needs
someone at that device.

## Finding the receiver

While Receive is open, the receiver listens on an ephemeral TCP port and
advertises it with DNS-SD on the local network (multicast DNS, service type
`_tachiai-route._tcp`, a random instance name, no TXT data that depends on the
code). The QR code also carries the address, so a scanning sender connects
directly:

`tachiai-route:1?c=<code>&a=<host>:<port>`

A sender that typed the code browses for the service and tries each receiver it
finds in turn, at most a few; trying a receiver with the wrong code ends that
receiver's attempt, which is why the receiver shows a fresh code and the
common case is one receiver on the network. Nothing listens outside the open
Receive screen. Android 17's local-network permission, the iPhone's Local
Network prompt (with the service declared in `NSBonjourServices`) and desktop
firewalls are handled as [setup sync](setup-sync.md#platforms) plans.

## The exchange

The shared core defines every message and check; hosts only open the socket,
advertise or browse, and show the screens.

- **Framing:** each message is a 4-byte big-endian length and its bytes, at
  most 64 KiB. The first message from each side starts with the magic
  `TACHIAI-ROUTE` and protocol version 1.
- **Key exchange:** SPAKE2 over Ed25519, symmetric, with the normalized code as
  the password and `tachiai route transfer 1` as the identity (RustCrypto's
  `spake2`). Both sides send their message at once. The host supplies the
  random bytes, so the core needs no system randomness and its tests are
  reproducible.
- **Keys:** HKDF-SHA256 over the shared secret and the transcript (both
  messages, the sender's first) gives a confirmation key for each direction
  and an encryption key for each direction.
- **Confirmation:** the receiver sends an HMAC-SHA256 of the transcript under
  its confirmation key. A sender that finds it wrong reports "The code didn't
  match" and sends nothing more. The sender then sends its own confirmation and
  the configuration sealed with ChaCha20-Poly1305 under its encryption key
  (nonce zero; each key seals one message). A receiver that finds either wrong
  ends the attempt and shows a new code.
- **Payload:** the configuration text exactly as given (a file's text, the
  pasted text or the saved route's configuration), which the receiver hands to
  the ordinary import preview; nothing is parsed or kept before the user saves.
- **Acknowledgement:** the receiver sends a sealed acknowledgement under its
  encryption key once it has opened the payload, and the sender then shows
  "Sent."
- **Wrong codes:** the receiver counts an attempt as a wrong code when the
  key exchange completed (so the other side could test the code against the
  receiver's confirmation) and no configuration arrived, whether the
  receiver saw the mismatch or the sender stopped or went away; an attempt
  that ends before the exchange keeps the code.

Timeouts: 10 minutes for the code, 15 seconds for each step once connected.
The configuration, the code and the keys are never logged; the core's handles
that hold them print no fields, and the configuration is revealed only to the
receiver's import preview.

## Implementation slices

1. **Shared core:** the code, the QR text, framing, the key exchange,
   confirmation, sealing and the session's state machine, with conformance
   vectors for the code, the QR text and the framing.
2. **Android:** Receive and Send on the Routes page, the socket, network
   service discovery, QR scanning and the preview hand-off.
3. **Apple:** the same on iPhone, iPad and Apple TV (Bonjour; the camera on
   iPhone and iPad).
4. **Desktop:** the same in the Electron app.

The screens are the same on every platform; where a device has no camera it
types the code, which is the flow, not a variation.

## Android

Android (phone, tablet and TV) has both actions on the Routes page, under
**Paste / enter manually**. Each opens its own panel in place of the page; Back
or **Cancel** closes it, and leaving the page (the Activity stopping) closes
Receive. Nothing listens outside the open Receive panel.

- **Receive** asks for Android 17's local network permission if needed, opens a
  `ServerSocket` on an ephemeral port and advertises it with `NsdManager`
  (the core's service type, an instance name of `Tachiai` and 12 random hex
  digits, no TXT data). The QR code carries the device's IPv4 address on a
  Wi-Fi or Ethernet network (not a VPN's); without one, Receive says it could
  not start. It accepts one connection at a time, closing any other at once,
  runs each attempt against the core's Receive, renews the code when its
  10 minutes end and, once a configuration arrives, stops listening,
  unregisters the service and hands the text to the import preview exactly as
  Paste does.
- **Send** takes a file (the import's file picker and bounded read), pasted
  text or a saved route. A file or pasted text is checked the way an import
  checks it, with the import's messages, and sent exactly as given; a saved
  route sends its stored configuration. A saved WireGuard route asks first. A
  typed code (accepted in either case, with spaces and hyphens) browses with
  `NsdManager` for up to 15 seconds and tries at most 3 receivers in turn; a
  scanned QR code connects to its address directly. The configuration stays in
  memory until it is sent, **Cancel** or Back, or the page closes, so a
  mismatch can be retried at once; it is never in saved state or an intent.
- **Scan QR code** appears where the device has a camera. It asks for the camera
  permission only when chosen and decodes CameraX frames with ZXing on the
  device, without Google Play services. Text that is not a route transfer QR
  code is ignored.

The screens' lines are the core's (`RouteSettingsLine`). The design left some
labels open; Android's choices await the owner's approval and are the same
core lines for Apple and desktop: "QR code" (the QR code's accessibility
label), "Could not start receiving. Connect to the same network as the other
device and try again.", "Choose a file", "Next" (after pasted text), "Send
\<name\>" (a saved route), "Type the code shown on the other device.", "Code"
(the code field), "Scan QR code", "Point the camera at the QR code on the
other device.", "Send", "Sending…", "Tachiai needs local network access for
this. Allow it in settings and try again." and "Camera access is off. Type the
code instead."

## Apple

The iPhone, iPad and Apple TV apps have both actions on the Routes page, under
**Paste / enter manually**, as on Android. Each opens its own page as the
Routes page's next step, as the import preview does; Back, the edge swipe,
the remote's Menu or **Cancel** closes it and returns to Routes, and the app
leaving the screen closes Receive. Nothing listens outside the open Receive
page.

- **Receive** finds the device's IPv4 address on a Wi-Fi or wired Ethernet
  interface (`NWPathMonitor`'s interface types, then `getifaddrs`; not a VPN's
  or a cellular one), listens with an `NWListener` on a port the system picks
  and advertises it as a Bonjour service (the core's service type, an
  instance name of `Tachiai` and 12 random hex digits, no TXT data). Without
  an address or a listener, Receive says it could not start; when iOS refuses
  local network access it shows the core's local network line. It accepts one
  connection at a time, closing any other at once, runs each attempt against
  the core's Receive, renews the code when its 10 minutes end and, once a
  configuration arrives, stops listening, which withdraws the service, and
  hands the text to the import preview exactly as Paste does.
- **Send** takes a file on iPhone and iPad (the import's file picker and
  read), pasted text or a saved route; Apple TV, which has no file picker,
  takes pasted text or a saved route, as its import does (UX-053). A file or
  pasted text is checked the way an import checks it, with the import's
  messages, and sent exactly as given; a saved route sends its stored
  configuration, and a saved WireGuard route asks first. A typed code browses
  with `NWBrowser` for up to 15 seconds and tries at most 3 receivers in turn;
  a scanned QR code connects to its address directly. The configuration stays
  in memory until it is sent, **Cancel** or Back, or the page closes.
- **Scan QR code** appears on iPhone and iPad when the device has a camera.
  It asks for the camera only when chosen and reads QR codes with
  `AVCaptureMetadataOutput` on the device. Text that is not a route transfer
  QR code is ignored. Apple TV has no camera and types the code.

iOS has no call to ask for local network access: its Local Network prompt
appears the first time Receive advertises or Send browses or connects
(`NSLocalNetworkUsageDescription`, with the service in `NSBonjourServices`).
While the prompt is up, the listener, the browser or the connection waits
with the same reason iOS gives after a refusal (`kDNSServiceErr_PolicyDenied`,
or a path unsatisfied for `localNetworkDenied`; TN3179), so the app waits
through it instead of failing (owner's decision 8 on #2041): Receive shows
"Waiting for a route…" and Send "Sending…", and once access is allowed the
listener starts listening and advertising and the send goes on by itself. The
prompt makes the app inactive, which tells it from a refusal: a wait that does
not make the app inactive within 2 seconds was refused earlier, and a wait
still there 1 second after the app is active again was refused at the prompt.
Only then does Receive or Send show "Tachiai needs local network access for
this. Allow it in settings and try again." Time spent waiting for access does
not count against the 15-second discovery window or a connection's step. tvOS
has no local network privacy (TN3179), so Apple TV never waits for it. A
refused camera shows "Camera access is off. Type the code instead." The app's
usage descriptions for the local network and the camera await the owner's
approval.
