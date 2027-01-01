#if DEBUG
import CryptoKit
import Foundation
import TachiaiCore

extension ProviderPages {
    /// For UI tests: records and keys that end with the launch, and answers
    /// made here in place of the providers'. The first Twitch sign-in waits for
    /// approval until it is cancelled, and each later one is approved at its
    /// second poll. ABEMA's `pages` are real, with code and answers made
    /// here: nothing they ask leaves them. ABEMA's TV sign-in shows a made-up
    /// code and waits for approval until it is cancelled. Provider text is
    /// translated by a stand-in that marks what it translated, with no model
    /// to fetch.
    public static func test(helper: AbemaHelper, pages: any AbemaPages) -> ProviderPages {
        let twitch = TestTwitch()
        let directory = FileManager.default.temporaryDirectory.appending(path: "test-\(UUID().uuidString)")
        let abema = TestAbema()
        let records = RecordStore(directory: directory, keys: TestKeys())
        let made = ProviderPages(
            records: records, oauth: twitch, api: twitch,
            routes: ProviderRoutes(records: records, owner: RouteEngineOwner(bridge: TestBridge())),
            abema: AbemaParts(
                helper: AbemaHelper(control: TestAbema.answers + helper.control, initialize: helper.initialize,
                    playback: TestAbema.answers + helper.playback),
                code: abema, pages: pages, connection: abema),
            translation: ProviderTextTranslation(records: records, engine: { TestTranslation() }, locale: { "en-US" }))
        // ABEMA's sign-in page opens with nothing in it: the rules refuse it.
        made.abemaSignInStart = URL(string: "about:blank")
        made.abemaDeviceStandIn = (
            links: { TestAbemaDevice.link }, guests: { TestAbemaDevice.guest }, exchange: TestAbemaDevice()
        )
        made.translation.signInRecognizer = { TestSignInRecognizer() }
        return made
    }
}

extension ProviderPages {
    /// For UI tests (`-test-streams`): configured streams for the default
    /// providers, as if added in Providers: an ABEMA series, whose episodes
    /// come from the made-up answers, and two Twitch videos.
    public func addTestStreams() async {
        let instances = providerRegistryUncommittedDefault().instances
        func add(_ service: Service, _ key: CatalogResourceKey, _ title: String) async {
            guard let instance = instances.first(where: { $0.service == service }) else { return }
            _ = try? await ConfiguredStreamStore(instance, records: records).write(.add(entry: FindStreamsEntry(
                key: key, title: title, availability: .available, scheduledStartMs: nil, durationSeconds: nil,
                broadcastTimes: nil)))
        }
        let series = CatalogResourceKey(provider: "abema", kind: "series", identity: "test-1", intent: "COLLECTION")
        await add(.abema, series, "Test series")
        for day in 1...2 {
            let video = CatalogResourceKey(provider: "twitch", kind: "video", identity: "230000000\(day)", intent: "VIDEO")
            await add(.twitch, video, "Sumo day \(day)")
        }
    }
}

/// Reads one line of Japanese on any sign-in page, as if the page showed it,
/// so its translation is drawn over the blank page without a model to fetch.
private struct TestSignInRecognizer: FrameTextRecognizing {
    func recognize(_ frame: TextRecognizerFrame) async throws -> [TextRecognizerLine] {
        let text = "ログイン"
        let (left, top, size) = (Int32(frame.width / 8), Int32(frame.height / 6), Int32(48))
        let characters = text.enumerated().map { index, character in
            TextRecognizerCharacter(text: String(character), left: left + Int32(index) * size, top: top, width: size, height: size)
        }
        return [
            TextRecognizerLine(
                text: text, confidence: 0.99, corners: [], left: left, top: top, width: size * Int32(characters.count),
                height: size, vertical: false, characters: characters)
        ]
    }

    func unload() async {}
}

/// Reads Latin text as French, and translates it into the device's English
/// by marking it.
private struct TestTranslation: TextTranslationEngine {
    func identify(_ text: String) async -> String? { text.allSatisfy(\.isASCII) ? "fr" : nil }
    func supports(target: String, enabled: Bool) async -> Bool? { target == "en" }
    func supports(source: String, target: String, enabled: Bool) async -> Bool? { target == "en" }
    func prepare(source: String, target: String, enabled: Bool) async throws {}
    func translate(_ text: String, source: String, target: String) async throws -> String { "Translated: \(text)" }
}

/// ABEMA's TV sign-ins (#1989, #2040): a made-up challenge, whose approval
/// never comes, and a made-up guest, whose ID and one-time password sign-in
/// ABEMA refuses as a wrong ID or password. Each poll waits until the
/// sign-in ends; nothing else is answered.
private struct TestAbemaDevice: AbemaAccountExchange {
    static let link = AbemaPreparedDeviceLink(
        guestId: "test-guest", guestBearer: "test-access", tokenBody: "{}", userCode: "TESTCODE",
        verificationUri: "https://abema.tv/account/transfer?code=TESTCODE", expiresIn: 900)
    static var guest: AbemaSignInGuest {
        AbemaSignInGuest(guestId: "test-guest", guestBearer: "test-access", deadlineMs: .max)
    }

    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaAccountReply {
        throw AbemaAccountUnanswered()
    }

    func post(
        _ instance: String, url: String, body: String, bearer: String?, cookie: String?, timeoutMs: Int64
    ) async throws -> AbemaDeviceReply {
        if url == abemaRequestUrl(request: .oneTimePasswordLogin) {
            return AbemaDeviceReply(status: 404, body: nil, cookies: [])
        }
        try await Task.sleep(for: .seconds(3600))
        throw AbemaAccountUnanswered()
    }
}

/// Starts no route.
private struct TestBridge: RouteBridge {
    struct Unavailable: Error {}

    func wireGuard(_ transport: String) throws -> any RouteEngine { throw Unavailable() }
    func httpProxy(_ transport: String, _ access: RouteAccess) throws -> any RouteListener { throw Unavailable() }
    func socks5(_ transport: String, _ access: RouteAccess) throws -> any RouteListener { throw Unavailable() }
}

private final class TestKeys: RecordKeys, @unchecked Sendable {
    private let lock = NSLock()
    private var keys: [String: SymmetricKey] = [:]

    func find(_ name: String) throws(RecordError) -> SymmetricKey? { lock.withLock { keys[name] } }
    func create(_ name: String) throws(RecordError) -> SymmetricKey {
        let key = SymmetricKey(size: .bits256)
        lock.withLock { keys[name] = key }
        return key
    }
    func delete(_ name: String) throws(RecordError) { lock.withLock { keys[name] = nil } }
}

private actor TestTwitch: TwitchOAuthExchange, TwitchExchange {
    /// The launch's sign-ins. The first waits for approval until it is
    /// cancelled, so a test can read its code however slow the simulator
    /// (#2080); each later one is approved at its second poll.
    private var signIns = 0
    private var polls = 0

    func send(_ request: TwitchOAuthRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        switch request.endpoint {
        case .device:
            signIns += 1
            polls = 0
            return TwitchAnswer(
                status: 200,
                body: #"{"device_code":"test-device-code-0123456789","expires_in":1800,"interval":5,"user_code":"ABCDWXYZ","#
                    + #""verification_uri":"https://www.twitch.tv/activate?public=true&device-code=ABCDWXYZ"}"#)
        case .token:
            polls += 1
            guard signIns > 1, polls > 1 else {
                return TwitchAnswer(status: 400, body: #"{"status":400,"message":"authorization_pending"}"#)
            }
            return TwitchAnswer(
                status: 200,
                body: #"{"access_token":"testaccess0123456789012345678","refresh_token":"testrefresh012345678901234567","#
                    + #""expires_in":14400,"scope":["user:read:follows"],"token_type":"bearer"}"#)
        case .validate:
            return TwitchAnswer(
                status: 200,
                body: #"{"client_id":"ue6666qo983tsx6so1t0vnawi233wa","login":"viewer","scopes":["user:read:follows"],"#
                    + #""user_id":"9000","expires_in":14400}"#)
        case .revoke: return TwitchAnswer(status: 200, body: nil)
        }
    }

    func send(_ request: TwitchRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        switch URLComponents(string: request.url)?.path {
        case "/helix/channels/followed":
            TwitchAnswer(
                status: 200,
                body: list(([(40_934_651, "MidnightSumo"), (2, "Test channel")] + (3...14).map { ($0, "Test channel \($0)") }).map {
                    #"{"broadcaster_id":"\#($0.0)","broadcaster_login":"c\#($0.0)","broadcaster_name":"\#($0.1)","#
                        + #""followed_at":"2022-05-24T22:22:08Z"}"#
                }))
        case "/helix/streams/followed": TwitchAnswer(status: 200, body: list([live]))
        case "/helix/search/channels":
            TwitchAnswer(
                status: 200,
                body: list([#"{"id":"2","broadcaster_login":"c2","display_name":"Test channel","is_live":false,"title":"Test"}"#]))
        case "/helix/videos":
            // Enough for a second page.
            TwitchAnswer(
                status: 200,
                body: value("after", request) == nil
                    ? list((1...20).map { video($0, of: value("user_id", request)) }, next: "more")
                    : list((21...25).map { video($0, of: value("user_id", request)) }))
        case "/gql":
            // Continue watching's made-up token is refused, as Twitch does.
            if request.headers.contains(where: { $0.value.hasSuffix(twitchContinueWatchingPolicy().sentinelToken) }) {
                TwitchAnswer(status: 401, body: "{}", contentType: "application/json")
            } else {
                TwitchAnswer(
                    status: 200, body: #"{"data":{"currentUser":{"id":"9000","viewedVideos":{"edges":[]}}}}"#,
                    contentType: "application/json")
            }
        case "/helix/users":
            TwitchAnswer(
                status: 200, body: #"{"data":[{"id":"40934651","login":"midnightsumo","display_name":"MidnightSumo"}]}"#)
        case "/helix/streams": TwitchAnswer(status: 200, body: list([live]))
        case "/helix/schedule": TwitchAnswer(status: 404, body: "{}")
        default: throw TwitchUnanswered()
        }
    }

    private let live = #"{"id":"1","user_id":"40934651","user_login":"midnightsumo","user_name":"MidnightSumo","type":"live","title":"Sumo"}"#

    private func list(_ rows: [String], next: String? = nil) -> String {
        let cursor = next.map { #"{"cursor":"\#($0)"}"# } ?? "{}"
        return #"{"data":[\#(rows.joined(separator: ","))],"pagination":\#(cursor)}"#
    }

    private func value(_ name: String, _ request: TwitchRequest) -> String? {
        URLComponents(string: request.url)?.queryItems?.first { $0.name == name }?.value
    }

    private func video(_ number: Int, of channel: String?) -> String {
        #"{"id":"\#(2_300_000_000 + number)","stream_id":null,"user_id":"\#(channel ?? "")","user_login":"midnightsumo","#
            + #""user_name":"MidnightSumo","title":"Sumo day \#(number)","created_at":"2026-10-10T00:00:00Z","#
            + #""published_at":"2026-10-10T00:00:00Z","type":"archive","duration":"1h2m3s"}"#
    }
}

/// The parts of ABEMA's code a guest's page uses, and ABEMA's answers.
private struct TestAbema: AbemaCodeSource, AbemaConnecting {
    func code(through path: RoutePath) async throws -> AbemaCode {
        AbemaCode(
            application: Self.chunk(
                """
                2833: (m, e) => { e.B9 = () => 0; e.b2 = async () => 'test-key'; },
                24968: (m, e) => { e.T = { LOGIN_GUEST: '/api/auth/login/guest' }; },
                74284: (m, e) => {
                  e.FH = { apiOrigin: 'https://api.p-c3-e.abema-tv.com' };
                  e.kt = { api: 'https://api.p-c3-e.abema-tv.com' };
                },
                40557: (m, e, load) => { load.r(e); load.d(e, { default: () => () => () => undefined }); },
                27594: () => {},
                60506: (m, e) => { e.N = { browser: { name: 'Test', version: '1' }, os: { name: 'Test', version: '1' } }; },
                87328: (m, e) => { e.xl = () => false; },
                17453: (m, e) => { e.sD = () => ({ stringVariation: (name, fallback) => fallback }); },
                91060: (m, e) => { e.OW = { fromJSON: value => value }; },
                55886: (m, e) => {
                  e.WebStreamFilter = class { async isAvailableStream() { return true; } isAvailableManifest() { return true; } };
                },
                88099: (m, e) => { e.WebManifestComparator = class {}; },
                85682: (m, e) => {
                  e.STREAMING_TECHNOLOGY_MAPPING = { HLS: 'hls', DASH: 'dash' };
                  e.DRM_SYSTEMID_MAPPING = { custom: '81376844-f976-481e-a84e-cc25d39b0b33' };
                  e.isRawKeyStream = stream => stream.rawKey;
                },
                69823: (m, e) => { e.DOMAINS = { playbackResources: 'https://streaming-api-cf.p-c2-x.abema-tv.com' }; },
                31496: (m, e) => { e.PlaybackResourceAdInsertionMode = { AD_INSERTION_MODE_NONE: 0 }; },
                16385: (m, e) => { e.getManifestQuery = () => []; },
                53580: (m, e) => {
                  e.createMediaURL = ({ playbackURL, query }) => `${playbackURL}?t=${query.t}&enc=${query.enc}`;
                },
                55902: (m, e) => {
                  e.PlaybackResourceGateway = class {
                    constructor(content, filter, comparator, domains) { Object.assign(this, { content, filter, domains }); }
                    async fetchAvailableStreams(useCase) {
                      const { programId, arin } = this.content.source;
                      const reply = await window.fetch(`${this.domains.playbackResources}/v1/playbackResources/${arin}`);
                      const streams = [];
                      for (const stream of (await reply.json()).streams) {
                        if (await this.filter.isAvailableStream(stream, useCase)) {
                          streams.push({ streamingTechnology: stream.streamingTechnology.toLowerCase(), drm: 'custom',
                            isRawKey: stream.rawKey, manifestChain: [{ adInsertion: { mode: 0 },
                              url: `https://vod-abematv.akamaized.net/program/${programId}/${stream.playlist}` }] });
                        }
                      }
                      return streams;
                    }
                  };
                }
                """),
            support: Self.chunk(
                """
                5304: (m, e) => {
                  e.rM = { toJSON: value => value };
                  e.V8 = { fromJSON: value => ({ userId: value.user_id, accessToken: value.access_token }) };
                }
                """),
            legacy: Self.chunk("50052: (m, e) => { e.bq = { DEVICE_TYPE_WEB: 3 }; }"),
            utilities: Self.chunk(
                """
                68610: (m, e) => { e.Y1 = { Streaming: 1 }; },
                21470: (m, e) => { e.tw = () => undefined; }
                """))
    }

    private static func chunk(_ modules: String) -> String { "window.__LOADABLE_LOADED_CHUNKS__.push([[], {\(modules)}]);" }

    func get(_ request: AbemaPublicRequest, through path: RoutePath) async throws -> AbemaPublicAnswer {
        AbemaPublicAnswer(
            status: 200, contentType: "application/json",
            body: Data(#"{"channels":[{"id":"test-news","name":"Test news"},{"id":"test-sumo","name":"Test sumo"}]}"#.utf8))
    }

    /// The page asks these in place of the network.
    static let answers = """
        window.fetch = async (address, options = {}) => {
          const { pathname, searchParams } = new URL(address);
          const guest = new Headers(options.headers).get('authorization') === 'Bearer test-access';
          const system = { systemId: '81376844-f976-481e-a84e-cc25d39b0b33' };
          const contents = name => ({ episodeGroupContents: [1, 2, 3].map(number => ({ type: 1,
            id: `test-1_${name}_${number}`, episode: { title: `${name} ${number}` }, info: { duration: 3600 } })) });
          const body = pathname === '/api/auth/login/guest' ? { user_id: 'test-guest', access_token: 'test-access' } :
            pathname === '/v1/playbackResources/test-arin' ? { streams: [
              { streamingTechnology: 'DASH', drm: system, rawKey: false, playlist: 'manifest.mpd' },
              { streamingTechnology: 'HLS', drm: system, rawKey: true, playlist: 'playlist.m3u8' }] } :
            !guest ? undefined :
            pathname === '/v1/media/token' ? { token: 'test-media' } :
            pathname.includes('/video/programs/') ? { id: pathname.split('/').at(-1), playback: { arin: 'test-arin' },
              label: { free: true }, freeEndAt: 4102444800, terms: [{ onDemandType: 3, endAt: 4102444800 }] } :
            pathname.includes('search') ? { modules: [{ id: 'package', moduleType: 'MODULE_TYPE_CONTENT', displayName: 'Series',
              items: { content: { results: [{ contentId: 'test-1', contentType: 3,
                contentData: { videoSeries: { title: 'Test series' } } }] } }, totalItemCount: 1 }] } :
            /\\/series\\/test-1$/.test(pathname) ? { id: 'test-1', seasons: [{ id: 'test-1_s1', name: 'One', episodeGroups: [
              { id: 'test-1_eg1', name: 'Bouts' }, { id: 'test-1_eg2', name: 'Highlights' }] }] } :
            searchParams.has('offset') ? contents(pathname.includes('test-1_eg2') ? 'Highlights' : 'Bouts') :
            { sections: [{ viewingTypes: [1] }] };
          return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 403 });
        };

        """
}

extension AbemaPlayback {
    /// Prepares an episode as the app does, and asks nothing of the address it
    /// would play.
    public func prepareOnly(_ stream: ChosenStream) async throws(FeedRefusal) {
        try await media(for: stream).gateway?.close()
    }
}
#endif
