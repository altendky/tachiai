import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// ABEMA's My List and History requests: each answer is set beforehand by
/// its request, and each request kept. No request leaves the test.
actor FakeAbemaCollections: AbemaCollectionExchange {
    /// A list's page with one series, which another page follows.
    static let myList =
        #"{"mylist":[{"contentId":"S1","contentType":"CONTENT_TYPE_SERIES"}],"#
        + #""dataSet":{"series":[{"id":"S1","title":"Grand Sumo"}]},"paging":{"next":"after-S1"}}"#
    /// My List's last page, with one episode.
    static let myListEnd =
        #"{"mylist":[{"contentId":"E1","contentType":"CONTENT_TYPE_PROGRAM"}],"#
        + #""dataSet":{"programs":[{"id":"E1","title":"Day 1"}]}}"#
    /// History's page, with one timeshift.
    static let history =
        #"{"histories":[{"sourceId":"T1","type":"TIMESHIFT"}],"#
        + #""dataSet":{"timeshifts":[{"id":"T1","title":"Day 2","channelId":"sumo"}]}}"#

    private var answers: [String: AbemaCollectionReply] = [:]
    private(set) var urls: [String] = []
    private(set) var bearers: Set<String> = []
    private var unreached = false

    init() {
        answers[abemaCollectionUrl(collection: .myList, next: nil)!] = AbemaCollectionReply(status: 200, body: Self.myList)
        answers[abemaCollectionUrl(collection: .myList, next: "after-S1")!] = AbemaCollectionReply(status: 200, body: Self.myListEnd)
        answers[abemaCollectionUrl(collection: .history, next: nil)!] = AbemaCollectionReply(status: 200, body: Self.history)
    }

    func answer(_ collection: AbemaCollection, next: String? = nil, _ reply: AbemaCollectionReply) {
        answers[abemaCollectionUrl(collection: collection, next: next)!] = reply
    }

    func unreach() { unreached = true }

    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaCollectionReply {
        urls.append(url)
        bearers.insert(bearer)
        if unreached { throw AbemaAccountUnanswered() }
        return answers[url] ?? AbemaCollectionReply(status: 404, body: nil)
    }
}

/// The saved ABEMA account's My List and History (#1838), as Android's
/// `AbemaCollectionAccountBindingTest` and `AbemaAccountCollectionsCatalogTest`
/// check them: one validation proves each list with its own first page,
/// which is shown once; nothing is shown without an account, and a refusal
/// never falls back to a guest.
final class AbemaAccountListsTests: XCTestCase {
    /// A made-up renewal of `AbemaAccountAccessTests.bearer`, expiring later.
    static let renewedBearer =
        "CANARY-header.eyJzdWIiOiJ1c2VyXzEtQSIsImV4cCI6MjEwMDAwMDAwMCwiZGV2IjoiZGV2aWNlLTEifQ.CANARY-signature"

    private let clock = FakeClock()
    private let instance = UUID().uuidString.lowercased()
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private lazy var records = RecordStore(directory: directory, keys: FakeKeys())
    private let server = PlaybackAccountServer()
    private let collections = FakeAbemaCollections()
    private let lines = AbemaAccountAccessTests.Lines()

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private var store: AbemaGrantStore { AbemaGrantStore(instance: instance, records: records) }

    private func lists(renew: (@Sendable (String) async -> Bool)? = nil) -> AbemaAccountLists {
        AbemaAccountLists(
            instance: instance,
            accounts: AbemaAccountAccess(records: records, exchange: server, clock: clock.clock, log: lines.add),
            exchange: collections, clock: clock.clock, renew: renew, log: lines.add)
    }

    private func page(_ lists: AbemaAccountLists, _ collection: AbemaCollection, next: String? = nil) async -> Result<
        AbemaCollectionPage, CatalogRefusal
    > {
        do throws(CatalogRefusal) { return .success(try await lists.page(collection, next: next)) } catch { return .failure(error) }
    }

    private func titles(_ result: Result<AbemaCollectionPage, CatalogRefusal>) -> [String] {
        (try? result.get())?.entries.map(\.title) ?? []
    }

    private func refusal(_ result: Result<AbemaCollectionPage, CatalogRefusal>) -> CatalogRefusal? {
        if case .failure(let refusal) = result { return refusal }
        return nil
    }

    // MARK: Access

    func testWithoutAnAccountBothListsNeedOneWithoutARequest() async {
        let lists = lists()
        let myList = await lists.access(.myList)
        let history = await lists.access(.history)
        XCTAssertEqual(myList, .authorizationRequired)
        XCTAssertEqual(history, .authorizationRequired)
        let refused = await page(lists, .myList)
        XCTAssertEqual(refusal(refused), CatalogRefusal(failure: .accessRequired))
        let requests = await server.requests
        let urls = await collections.urls
        XCTAssertEqual(requests, 0)
        XCTAssertEqual(urls, [])
    }

    func testOneValidationProvesEachListWithItsOwnFirstPage() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        let lists = lists()
        let myList = await lists.access(.myList)
        let history = await lists.access(.history)
        XCTAssertEqual(myList, .available)
        XCTAssertEqual(history, .available)
        // The profile and the email registration, once for both lists.
        let requests = await server.requests
        XCTAssertEqual(requests, 2)
        let urls = await collections.urls
        XCTAssertEqual(
            urls, [abemaCollectionUrl(collection: .myList, next: nil)!, abemaCollectionUrl(collection: .history, next: nil)!])
        let bearers = await collections.bearers
        XCTAssertEqual(bearers, [AbemaAccountAccessTests.bearer])
    }

    func testABrowseChecksOnlyItsOwnList() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        let lists = lists()
        let history = await page(lists, .history)
        XCTAssertEqual(titles(history), ["Day 2"])
        XCTAssertEqual(try history.get().entries.first?.identity, "sumo/T1")
        let urls = await collections.urls
        XCTAssertEqual(urls, [abemaCollectionUrl(collection: .history, next: nil)!])
    }

    /// The proof's page is the first browse's, once; ABEMA's continuation is
    /// sent back as it came.
    func testTheFirstPageIsShownOnceAndTheNextFollowsABEMAsContinuation() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        let lists = lists()
        let first = await page(lists, .myList)
        XCTAssertEqual(titles(first), ["Grand Sumo"])
        XCTAssertEqual(try first.get().next, "after-S1")
        var urls = await collections.urls
        XCTAssertEqual(urls.count, 1, "the proof's page is shown")
        let next = await page(lists, .myList, next: "after-S1")
        XCTAssertEqual(titles(next), ["Day 1"])
        XCTAssertNil(try next.get().next)
        let again = await page(lists, .myList)
        XCTAssertEqual(titles(again), ["Grand Sumo"])
        urls = await collections.urls
        XCTAssertEqual(
            urls,
            [
                abemaCollectionUrl(collection: .myList, next: nil)!, abemaCollectionUrl(collection: .myList, next: "after-S1")!,
                abemaCollectionUrl(collection: .myList, next: nil)!,
            ])
    }

    func testARefusedOrUnreadableFirstPageLeavesOnlyItsListUnavailable() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        let cases: [(AbemaCollectionReply, CatalogAccess)] = [
            (AbemaCollectionReply(status: 401, body: nil), .authorizationRequired),
            (AbemaCollectionReply(status: 403, body: nil), .authorizationRequired),
            (AbemaCollectionReply(status: 429, body: nil, retryAfter: "60"), .notVerified),
            (AbemaCollectionReply(status: 500, body: nil), .notVerified),
            (AbemaCollectionReply(status: 200, body: #"{"histories":[{"sourceId":"T1","type":"TIMESHIFT"}]}"#), .notVerified),
        ]
        for (reply, expected) in cases {
            await collections.answer(.history, reply)
            let lists = lists()
            let history = await lists.access(.history)
            XCTAssertEqual(history, expected, "\(reply.status)")
            let myList = await lists.access(.myList)
            XCTAssertEqual(myList, .available, "\(reply.status)")
            let refused = await page(lists, .history)
            XCTAssertEqual(refusal(refused), CatalogRefusal(failure: .accessRequired), "\(reply.status)")
        }
    }

    /// A failed account is never replaced by a guest's: its lists are not
    /// read.
    func testAFailedAccountReadsNoList() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        await server.answer(profile: 401)
        let refused = await lists().access(.myList)
        XCTAssertEqual(refused, .notVerified)
        await server.answer(profile: 200)
        clock.advance(AbemaAccountAccessTests.lifetimeMs)
        let expired = await lists().access(.myList)
        XCTAssertEqual(expired, .reconnectRequired)
        let urls = await collections.urls
        XCTAssertEqual(urls, [])
    }

    /// An expired account is renewed first, as Android's account access for
    /// its catalog waits for the renewal; then its lists are read with the
    /// renewed grant.
    func testAnExpiredAccountIsRenewedFirst() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        clock.advance(AbemaAccountAccessTests.lifetimeMs)
        let grants = store
        let wall = clock.clock
        let lists = lists(renew: { _ in
            let saved = try? await grants.replace(
                AbemaCandidate(userId: "user_1-A", bearer: Self.renewedBearer, expiresAtMs: 2_100_000_000_000),
                acceptedAtMs: wall.wallMs(), gate: AbemaCommitGate())
            return saved != nil
        })
        let access = await lists.access(.myList)
        XCTAssertEqual(access, .available)
        let bearers = await collections.bearers
        XCTAssertEqual(bearers, [Self.renewedBearer])
    }

    // MARK: Later pages

    /// Android's `collectionRefused`: the list needs the account again, the
    /// other list and the saved account stay.
    func testALaterRefusalNeedsTheAccountAgainAndKeepsTheSavedAccount() async throws {
        let saved = try await AbemaAccountAccessTests.save(store, clock)
        let lists = lists()
        _ = await page(lists, .myList)
        _ = await lists.access(.history)
        await collections.answer(.myList, next: "after-S1", AbemaCollectionReply(status: 401, body: nil))
        let refused = await page(lists, .myList, next: "after-S1")
        XCTAssertEqual(refusal(refused), CatalogRefusal(failure: .accessRequired))
        let myList = await lists.access(.myList)
        XCTAssertEqual(myList, .authorizationRequired)
        let history = await lists.access(.history)
        XCTAssertEqual(history, .available)
        let kept = try await store.read()
        XCTAssertEqual(kept, saved)
    }

    func testARateLimitedPageSaysWhenToTryAgain() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        let lists = lists()
        _ = await page(lists, .myList)
        await collections.answer(.myList, next: "after-S1", AbemaCollectionReply(status: 429, body: nil, retryAfter: "120"))
        let limited = await page(lists, .myList, next: "after-S1")
        XCTAssertEqual(refusal(limited), CatalogRefusal(failure: .rateLimited, retryAtMs: clock.clock.wallMs() + 120_000))
        await collections.answer(.myList, next: "after-S1", AbemaCollectionReply(status: 503, body: nil))
        let temporary = await page(lists, .myList, next: "after-S1")
        XCTAssertEqual(refusal(temporary), CatalogRefusal(failure: .temporary))
        await collections.unreach()
        let unreached = await page(lists, .myList, next: "after-S1")
        XCTAssertEqual(refusal(unreached), CatalogRefusal(failure: .temporary))
        let still = await lists.access(.myList)
        XCTAssertEqual(still, .available)
    }

    func testForgetEndsTheLists() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        let lists = lists()
        _ = await lists.access(.myList)
        try await store.forget()
        let access = await lists.access(.myList)
        XCTAssertEqual(access, .notVerified)
        let refused = await page(lists, .myList)
        XCTAssertEqual(refusal(refused), CatalogRefusal(failure: .accessRequired))
    }

    func testAnotherSignInEndsTheLists() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        let lists = lists()
        _ = await lists.access(.history)
        clock.advance(1_000)
        try await AbemaAccountAccessTests.save(store, clock)
        let access = await lists.access(.history)
        XCTAssertEqual(access, .notVerified)
    }

    func testAnExpiryEndsTheListsUntilReconnection() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        let lists = lists()
        _ = await lists.access(.myList)
        clock.advance(AbemaAccountAccessTests.lifetimeMs)
        let access = await lists.access(.myList)
        XCTAssertEqual(access, .reconnectRequired)
        let urls = await collections.urls
        XCTAssertEqual(urls.count, 1)
    }

    /// Only steps and statuses are logged: never the bearer, the account,
    /// a URL or a page.
    func testNothingPrivateIsLogged() async throws {
        try await AbemaAccountAccessTests.save(store, clock)
        let lists = lists()
        _ = await page(lists, .myList)
        _ = await page(lists, .myList, next: "after-S1")
        XCTAssertEqual(
            lines.all,
            [
                AbemaAccountLog.request(.profile, http: 200), AbemaAccountLog.request(.email, http: 200),
                AbemaAccountLog.request(.myList, http: 200), AbemaAccountLog.request(.myList, http: 200),
            ])
        let secrets = ["CANARY", "user_", "https:", "after-S1", "Sumo"]
        XCTAssertFalse(lines.all.contains { line in secrets.contains { line.contains($0) } })
    }
}

/// My List and History in Find streams on ABEMA's provider page (#1838):
/// the same tabs as Android, available with the account.
@MainActor
final class AbemaAccountListsPageTests: XCTestCase {
    private let clock = FakeClock()
    private let abema = FakeAbema()
    private let bridge = FakeRouteBridge()
    private let instance = providerRegistryUncommittedDefault().instances[0]
    private let server = PlaybackAccountServer()
    private let collections = FakeAbemaCollections()
    private var records: RecordStore!
    private var directory: URL!
    private var streams: StreamManagement!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: FakeKeys())
        await abema.set(channels: [("abema-news", "ABEMA NEWS")])
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func listings() -> AbemaListings {
        let routes = ProviderRoutes.test(records, bridge)
        let channels = AbemaChannels(instance: instance.id, routes: routes, connection: abema, wallMs: clock.clock.wallMs)
        let lists = AbemaAccountLists(
            instance: instance.id, accounts: AbemaAccountAccess(records: records, exchange: server, clock: clock.clock),
            exchange: collections, clock: clock.clock, log: { _ in })
        return abema.parts.listings(instance.id, routes, channels, refused: false, clock.clock, lists: lists)
    }

    private func open() async {
        let routes = ProviderRoutes.test(records, bridge)
        streams = StreamManagement(
            instance: instance, catalog: listings(), lengths: ReplayLengths(), records: records, failures: routes.failures,
            wallMs: clock.clock.wallMs)
        streams.load()
        await settle()
    }

    private func settle(file: StaticString = #filePath, line: UInt = #line) async {
        await eventually(
            { self.streams.actions && !self.streams.readingPage && self.streams.session.capabilities != nil }, file: file,
            line: line)
    }

    private func titles() -> [String] { streams.entries(streams.shown).map { streams.result($0).title } }

    private func saveAccount() async throws {
        try await AbemaAccountAccessTests.save(AbemaGrantStore(instance: instance.id, records: records), clock)
    }

    func testTheAccountsListsAreItsTabs() async throws {
        try await saveAccount()
        await open()
        XCTAssertEqual(streams.tabs.map(\.title), [abemaCatalogLabels().browseTitle] + abemaCatalogLabels().collections.map(\.title))
        XCTAssertEqual(streams.tabs.map(\.available), [true, true, true, true])
        streams.select(tab: "my_list")
        await settle()
        XCTAssertEqual(titles(), ["Grand Sumo"])
        streams.appeared(streams.entries(streams.shown)[0])
        await settle()
        XCTAssertEqual(titles(), ["Grand Sumo", "Day 1"])
        streams.select(tab: "history")
        await settle()
        XCTAssertEqual(titles(), ["Day 2"])
    }

    func testWithoutAnAccountTheListsSayWhatTheyNeed() async {
        await open()
        XCTAssertEqual(streams.tabs.map(\.available), [true, true, false, false])
        let needed = catalogAccessText(access: .authorizationRequired).render()
        XCTAssertEqual(streams.tabs.suffix(2).map(\.access), [needed, needed])
        let urls = await collections.urls
        XCTAssertEqual(urls, [])
    }

    /// A list has no search and no children (Android's
    /// `AbemaAccountCollectionsCatalog`).
    func testAListIsNeitherSearchedNorOpened() async throws {
        try await saveAccount()
        let listings = listings()
        let parent = CatalogResourceKey(provider: "abema", kind: "series", identity: "S1", intent: CatalogEntryIntent.collection.key)
        for query in [
            FindStreamsQuery(collection: "my_list", search: "sumo", parent: nil, newest: false, group: nil),
            FindStreamsQuery(collection: "history", search: nil, parent: parent, newest: false, group: nil),
        ] {
            do throws(CatalogRefusal) {
                _ = try await listings.browse(query, cursor: nil)
                XCTFail("listed")
            } catch { XCTAssertEqual(error.failure, .unsupported) }
        }
        let urls = await collections.urls
        XCTAssertEqual(urls, [])
    }

    /// A list's continuation works once, and only for that list.
    func testAListsContinuationWorksOnceForThatList() async throws {
        try await saveAccount()
        let listings = listings()
        let myList = FindStreamsQuery(collection: "my_list", search: nil, parent: nil, newest: false, group: nil)
        let history = FindStreamsQuery(collection: "history", search: nil, parent: nil, newest: false, group: nil)
        let first = try await listings.browse(myList, cursor: nil)
        let cursor = try XCTUnwrap(first.nextCursor)
        do throws(CatalogRefusal) {
            _ = try await listings.browse(history, cursor: cursor)
            XCTFail("continued another list")
        } catch { XCTAssertEqual(error.failure, .invalidInput) }
        do throws(CatalogRefusal) {
            _ = try await listings.browse(myList, cursor: cursor)
            XCTFail("continued twice")
        } catch { XCTAssertEqual(error.failure, .invalidInput) }
    }
}
