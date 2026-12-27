import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Preparing an ABEMA live channel or broadcast slot for AVPlayer (#1733,
/// #1747). Its page answers as
/// Android's page script does, without a web view or ABEMA, and its licence
/// helper with a made-up key.
final class AbemaLiveChannelsTests: XCTestCase {
    private static let channel = "abema-news"
    private static let selected = "https://\(DashFixture.host)/channel/abema-news/1080/playlist.mpd"
        + "?t=\(canaryToken)&enc=clear&dt=pc_chrome&ut=1"
    private static let list =
        #"{"channels":[{"id":"abema-news","name":"News","viewingOpened":true,"#
        + #""playback":{"dash":"https://\#(DashFixture.host)/channel/abema-news/1080/playlist.mpd"},"status":{"drm":false}}]}"#
    private static let nowS: Int64 = 1_800_000_000

    /// What the preparation noted, as names, and how long its steps took.
    private let notes = Lines()
    private let steps = Lines()

    private func channels(_ page: FakeChannelPage, _ manifest: FakeManifest, clock: FakeClock = FakeClock()) -> AbemaLiveChannels {
        var channels = AbemaLiveChannels(
            helper: FakeAbema().parts.helper, code: FakeAbema(), pages: page, connection: manifest, clock: clock.clock)
        channels.notes = notes.add
        channels.steps = { [steps] in steps.add(abemaStartStepNote(step: $0, elapsedMs: $1)) }
        channels.requests = { [steps] in steps.add(abemaStartRequestNote(step: $0, timing: $1)) }
        return channels
    }

    private func refusal(_ page: FakeChannelPage, _ manifest: FakeManifest) async -> FeedFailure? {
        do {
            _ = try await channels(page, manifest).source(Self.channel, through: .system)
            return nil
        } catch { return error.failure }
    }

    private static func manifest(keyId: String? = DashFixture.keyId) -> FakeManifest {
        FakeManifest(DashFixture.document(first: nowS - 20, count: 10, keyId: keyId))
    }

    func testAChannelGivesItsManifestAndItsKey() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let manifest = Self.manifest()
        let source = try await channels(page, manifest).source(Self.channel, through: .system)
        XCTAssertEqual(source.manifest, Self.selected)
        XCTAssertEqual(source.keyIds, [DashFixture.keyId])
        XCTAssertEqual(source.keys, [DashFixture.keyId: DashFixture.key])
        XCTAssertFalse("\(source)".contains(canaryToken))
        XCTAssertFalse("\(source)".contains("CANARY"))
        XCTAssertTrue(notes.all.isEmpty, "\(notes.all)")
        let ended = await page.ended
        XCTAssertEqual(ended, 1)
        let asked = await manifest.asked
        XCTAssertEqual(asked, [Self.selected])
        // ABEMA's helper is asked with ct=channel, as on Android.
        let license = await page.license
        XCTAssertEqual(license, abemaLicenseUrl(content: .channel(channelId: Self.channel), mediaToken: canaryToken))
        XCTAssertTrue(license?.contains("ct=channel") == true)
    }

    /// Each step is timed in its order (#1749), and the manifest the
    /// preparation read is handed on, so that the gateway does not read it
    /// again.
    func testAChannelsStepsAreTimedAndItsManifestIsHandedOn() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let timing = AbemaRequestTiming(dnsMs: nil, connectMs: 412, tlsMs: 388, reused: false)
        let document = DashFixture.document(first: Self.nowS - 20, count: 10)
        let source = try await channels(page, FakeManifest(document, timing: timing)).source(Self.channel, through: .system)
        XCTAssertEqual(source.first?.document, document)
        XCTAssertEqual(
            steps.all.map { $0.split(separator: " ").prefix(2).joined(separator: " ") },
            ["STEP BUNDLES", "STEP PAGE", "STEP GUEST", "STEP MEDIA_TOKEN", "STEP CHANNELS", "STEP SOURCE",
             "REQUEST MANIFEST", "STEP MANIFEST", "STEP KEYS", "STEP CLOSE"])
        XCTAssertTrue(steps.all.contains("REQUEST MANIFEST connect_ms=412 tls_ms=388 reused=0"), "\(steps.all)")
        XCTAssertFalse(steps.all.joined().contains(canaryToken))
        XCTAssertTrue(notes.all.isEmpty, "\(notes.all)")
    }

    /// The page starts as Android's does for a configured channel, which asks
    /// ABEMA's selector for DASH.
    func testThePageIsStartedForTheChannel() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        _ = try await channels(page, Self.manifest()).source(Self.channel, through: .system)
        let start = await page.opened.first?.start
        XCTAssertTrue(start?.contains(", false, undefined, '\(Self.channel)', undefined,") == true, start ?? "")
        let policy = await page.opened.first?.policy
        XCTAssertTrue(policy?.contains("script-src 'none'") == true)
    }

    func testAChannelBetweenBroadcastsIsNotAiring() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let failure = await refusal(page, Self.manifest(keyId: nil))
        XCTAssertEqual(failure?.reason, .channelNotAiring)
        XCTAssertEqual(notes.all.count, 1)
        XCTAssertTrue(notes.all.first?.hasPrefix("INIT_REFUSED ") == true, notes.all.first ?? "")
        let asked = await page.asked
        XCTAssertFalse(asked.contains("begin"))
    }

    func testARefusedManifestNamesItsStatus() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let failure = await refusal(page, FakeManifest("", status: 403))
        XCTAssertEqual(failure?.reason, .httpRejected)
        XCTAssertEqual(failure?.httpStatus, 403)
        XCTAssertEqual(notes.all, ["MANIFEST_HTTP 403"])
    }

    /// The gateway could not serve it, so no key is asked for.
    func testAManifestTheGatewayCannotServeIsUnsupported() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let document = DashFixture.document(first: Self.nowS - 20, count: 10).replacingOccurrences(
            of: "type=\"dynamic\"", with: "type=\"event\"")
        let failure = await refusal(page, FakeManifest(document))
        XCTAssertEqual(failure?.reason, .unsupportedMedia)
        // The core names its rule, and nothing of the manifest.
        XCTAssertEqual(notes.all, ["PLAN_REFUSED unknownType type"])
        let asked = await page.asked
        XCTAssertFalse(asked.contains("begin"))
    }

    /// A channel is live: a whole presentation is not its.
    func testAChannelsStaticManifestIsUnsupported() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let failure = await refusal(page, FakeManifest(Self.whole))
        XCTAssertEqual(failure?.reason, .unsupportedMedia)
        XCTAssertEqual(notes.all, ["PLAN_REFUSED ended"])
    }

    /// Only the channel's own playlist, as the selector chose it, is played.
    func testAnotherSourceEndsThePreparation() async throws {
        for selected in [
            Self.selected.replacingOccurrences(of: "abema-news", with: "abema-anime"),
            "https://example.com/channel/abema-news/1080/playlist.mpd?t=\(canaryToken)&enc=clear&dt=pc_chrome&ut=1",
        ] {
            let page = FakeChannelPage(list: Self.list, selected: selected)
            let manifest = Self.manifest()
            let failure = await refusal(page, manifest)
            XCTAssertEqual(failure?.reason, .preparationFailed)
            XCTAssertEqual(notes.all.last, "SOURCE_REFUSED")
            let asked = await manifest.asked
            XCTAssertTrue(asked.isEmpty)
        }
    }

    func testALicenceThatFailsIsALicenceFailure() async throws {
        for phase in ["LICENSE", "READY"] {
            let lines = Lines()
            let page = FakeChannelPage(list: Self.list, selected: Self.selected, licence: .failed(phase: phase))
            do {
                _ = try await AbemaLiveChannels(
                    helper: FakeAbema().parts.helper, code: FakeAbema(), pages: page, connection: Self.manifest(),
                    clock: FakeClock().clock, log: lines.add
                ).source(Self.channel, through: .system)
                XCTFail("it was prepared")
            } catch { XCTAssertEqual(error.failure.reason, .licenseFailed, phase) }
            // A closed line, led by the playback kind.
            XCTAssertEqual(lines.all.count, 1)
            XCTAssertTrue(lines.all.first?.contains("LIVE") == true, lines.all.first ?? "")
            XCTAssertFalse(lines.all.joined().contains(canaryToken))
        }
    }

    /// A licence without the manifest's key gives no key.
    func testALicenceForAnotherKeyIsALicenceFailure() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected, licence: .otherKey)
        let failure = await refusal(page, Self.manifest())
        XCTAssertEqual(failure?.reason, .licenseFailed)
        XCTAssertEqual(notes.all, ["LICENSE_UNREAD"])
    }

    func testALicenceThatNeverComesEndsAtTheDeadline() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected, licence: .never)
        let clock = FakeClock()
        do {
            _ = try await channels(page, Self.manifest(), clock: clock).source(Self.channel, through: .system)
            XCTFail("it was prepared")
        } catch { XCTAssertEqual(error.failure.reason, .preparationTimeout) }
        XCTAssertEqual(clock.nowMs, abemaPreparationLimits().readinessMs)
        let ended = await page.ended
        XCTAssertEqual(ended, 1)
    }

    func testAnIdentityThatIsNotAChannelOpensNoPage() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        do {
            _ = try await channels(page, Self.manifest()).source("x'); start('", through: .system)
            XCTFail("it was prepared")
        } catch { XCTAssertEqual(error.failure.reason, .preparationFailed) }
        let opened = await page.opened
        XCTAssertTrue(opened.isEmpty)
    }

    // MARK: Broadcast slots

    private static let slot = "abema-news/SLOT_1"
    private static let slotManifest = "https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd"
        + "?t=\(canaryToken)&enc=clear&dt=pc_chrome&ut=1&ccf=0"
    private static let region =
        #"<html><script>window.__CLIENT_REGION__ = {"isAllowed":true,"status":true,"isoCountryCode":"JP","divisionCode":0,"#
        + #""cdnURL":"https://ds-glb-linear-abematv.akamaized.net/region","timezone":"Asia/Tokyo"};</script></html>"#
    /// A whole broadcast of 20 s.
    private static let whole = DashFixture.document(first: 0, count: 10).replacingOccurrences(
        of: #"type="dynamic""#, with: #"type="static" mediaPresentationDuration="PT20S""#)

    /// The slot's answer, starting and ending `start` and `end` seconds from
    /// now, its Free catch-up open for a day.
    private static func slotBody(start: Int64, end: Int64, free: Bool = true) -> String {
        #"{"slot":{"id":"SLOT_1","channelId":"abema-news","startAt":\#(nowS + start),"endAt":\#(nowS + end),"#
            + #""timeshiftEndAt":\#(nowS + 86400),"timeshiftFreeEndAt":\#(nowS + 86400),"#
            + #""flags":{"timeshift":true,"timeshiftFree":\#(free)},"#
            + #""broadcastRegionPolicies":{"linear":1,"timeshift":"BROADCAST_REGION_ALLOW_ALL"},"#
            + #""playback":{"dash":"https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd"}}}"#
    }

    private func slotPage(_ body: String) -> FakeChannelPage {
        FakeChannelPage(list: Self.list, selected: Self.selected, slot: (Self.region, body, Self.slotManifest))
    }

    private func slotRefusal(_ page: FakeChannelPage, _ manifest: FakeManifest) async -> FeedFailure? {
        do {
            _ = try await channels(page, manifest).source(slot: Self.slot, through: .system)
            return nil
        } catch { return error.failure }
    }

    /// A finished broadcast's catch-up, by Android's slot steps: the region
    /// and its CDN check, the slot, its playlists for ABEMA's selector, and a
    /// licence for the slot.
    func testAFinishedSlotGivesItsCatchUp() async throws {
        let page = slotPage(Self.slotBody(start: -7200, end: -3600))
        let manifest = FakeManifest(Self.whole)
        let source = try await channels(page, manifest).source(slot: Self.slot, through: .system)
        XCTAssertEqual(source.manifest, Self.slotManifest)
        XCTAssertEqual(source.keys, [DashFixture.keyId: DashFixture.key])
        XCTAssertEqual(source.catchUp, AbemaCatchUp(expiresAtMs: (Self.nowS + 86400) * 1000, timeline: nil, ended: true))
        XCTAssertFalse("\(source)".contains(canaryToken))
        XCTAssertTrue(notes.all.isEmpty, "\(notes.all)")
        let asked = await page.asked
        XCTAssertEqual(
            asked.filter { ["region", "regionCheck", "slot", "linear", "slotSource", "channels"].contains($0) },
            ["region", "regionCheck", "slot", "slotSource"])
        let license = await page.license
        XCTAssertEqual(license, abemaLicenseUrl(content: .slot(slotId: "SLOT_1"), mediaToken: canaryToken))
        XCTAssertTrue(license?.contains("ct=slot") == true)
        let start = await page.opened.first?.start
        // A replay that plays its channel while it airs, as Android's picker.
        XCTAssertTrue(
            start?.contains("', true, undefined, undefined, '\(Self.slot)', undefined, false, false, true, false, false)") == true,
            start ?? "")
    }

    /// A slot's steps are its region checks and its answer before its source.
    func testASlotsStepsAreTimed() async throws {
        let page = slotPage(Self.slotBody(start: -7200, end: -3600))
        let source = try await channels(page, FakeManifest(Self.whole)).source(slot: Self.slot, through: .system)
        XCTAssertEqual(source.first?.document, Self.whole)
        XCTAssertEqual(
            steps.all.map { $0.split(separator: " ")[1] },
            ["BUNDLES", "PAGE", "GUEST", "MEDIA_TOKEN", "REGION_PAGE", "REGION_CHECK", "SLOT", "SOURCE", "MANIFEST", "KEYS", "CLOSE"])
    }

    /// A broadcast on air plays its live channel, as on Android.
    func testAnAiringSlotPlaysItsChannel() async throws {
        let page = slotPage(Self.slotBody(start: -60, end: 3600))
        let source = try await channels(page, Self.manifest()).source(slot: Self.slot, through: .system)
        XCTAssertEqual(source.manifest, Self.selected)
        XCTAssertNil(source.catchUp)
        let asked = await page.asked
        XCTAssertTrue(asked.contains("linear") && asked.contains("channels") && !asked.contains("slotSource"))
        let license = await page.license
        XCTAssertEqual(license, abemaLicenseUrl(content: .channel(channelId: Self.channel), mediaToken: canaryToken))
    }

    // MARK: Broadcast slots with the account (#1813)

    /// The feed's account, with the slot authority its subscription gave:
    /// a free plan's without `premium`.
    private static func slotGrant(premium: Int64? = nil) -> AbemaFeedGrant {
        let receipt = premium.map {
            AbemaSlotReceipt(
                expiresAtMs: $0, playbackDeadline: .max, minimumWall: nowS * 1000, minimumElapsed: 1_000_000, refused: false)
        }
        return AbemaFeedGrant(
            account: AbemaSavedAccount(
                userId: "user_1-A", bearer: AbemaAccountAccessTests.bearer, expiresAtMs: 2_000_000_000_000,
                acceptedAtMs: nowS * 1000, generation: 1),
            deviceId: "device-1",
            slot: AbemaSlotGrant(
                channelId: "abema-news", slotId: "SLOT_1",
                authority: AbemaSlotAuthority(premium: receipt, chase: nil, mode: .unselected, continuous: true),
                account: AbemaBootstrapSlotAccount(premiumExpiresAtMs: premium, chaseExpiresAtMs: nil, chaseAuthorityIds: [])))
    }

    /// The account as the page was given it.
    private static func given(_ page: FakeChannelPage) async throws -> [String: Any] {
        let accounts = await page.accounts
        XCTAssertEqual(accounts.count, 1)
        let data = try XCTUnwrap(Data(base64Encoded: XCTUnwrap(accounts.first)))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    /// An account's broadcast on air plays its channel as read in ABEMA's
    /// modern channel context, as on Android: the page has no guest, and
    /// asks for the device type and the modern list the core names.
    func testAnAccountsAiringSlotReadsItsChannelInTheModernContext() async throws {
        let page = slotPage(Self.slotBody(start: -60, end: 3600))
        let grant = Self.slotGrant()
        let source = try await channels(page, Self.manifest()).source(slot: Self.slot, account: { _ in grant }, through: .system)
        XCTAssertEqual(source.account, grant)
        XCTAssertEqual(source.slot?.mode, .linear)
        XCTAssertEqual(source.manifest, Self.selected + "&dtid=dt-1")
        XCTAssertNil(source.catchUp)
        let asked = await page.asked
        XCTAssertEqual(
            asked.filter { ["account", "linear", "context", "modernChannels", "channels", "slotSource"].contains($0) },
            ["account", "linear", "context", "modernChannels"])
        let list = await page.modernList
        XCTAssertEqual(list, "https://api.p-c3-e.abema-tv.com/v1/channels?dtid=dt-1")
        let license = await page.license
        XCTAssertEqual(license, abemaLicenseUrl(content: .channel(channelId: Self.channel), mediaToken: canaryToken))
        let first = await page.opened.first
        let opened = try XCTUnwrap(first)
        let guest = try XCTUnwrap(abemaRequestUrl(request: .guest))
        XCTAssertTrue(opened.policy.contains("https://api.p-c3-e.abema-tv.com/v1/media/deviceTypeId"), opened.policy)
        XCTAssertFalse(opened.policy.contains(guest), opened.policy)
        XCTAssertTrue(opened.start.hasSuffix("true, false, true);"), opened.start)
        // A free plan's account has neither window.
        let given = try await Self.given(page)
        XCTAssertEqual(given.keys.sorted(), ["bearer", "deviceId", "expiresAtMs", "userId"])
        XCTAssertFalse(notes.all.contains { $0.contains("CANARY") || $0.contains("user_") })
    }

    /// A Premium account's finished broadcast is its whole catch-up, with
    /// its Premium window on the page.
    func testAPremiumAccountsSlotPlaysItsCatchUp() async throws {
        let page = slotPage(Self.slotBody(start: -7200, end: -3600, free: false))
        let grant = Self.slotGrant(premium: 1_900_000_000_000)
        let source = try await channels(page, FakeManifest(Self.whole)).source(
            slot: Self.slot, account: { _ in grant }, through: .system)
        XCTAssertEqual(source.slot?.mode, .ordinary)
        XCTAssertEqual(source.catchUp?.expiresAtMs, (Self.nowS + 86400) * 1000)
        let given = try await Self.given(page)
        XCTAssertEqual(given.keys.sorted(), ["bearer", "deviceId", "expiresAtMs", "slotPremium", "userId"])
        let premium = try XCTUnwrap(given["slotPremium"] as? [String: Any])
        XCTAssertEqual(premium["channelId"] as? String, "abema-news")
        XCTAssertEqual(premium["slotId"] as? String, "SLOT_1")
        XCTAssertEqual((premium["expiresAtMs"] as? NSNumber)?.int64Value, 1_900_000_000_000)
        let license = await page.license
        XCTAssertEqual(license, abemaLicenseUrl(content: .slot(slotId: "SLOT_1"), mediaToken: canaryToken))
    }

    /// A free plan's account has no Premium: a Premium-only broadcast is
    /// refused as for a guest.
    func testAFreePlansAccountIsRefusedAPremiumSlot() async throws {
        let page = slotPage(Self.slotBody(start: -7200, end: -3600, free: false))
        let grant = Self.slotGrant()
        var failure: FeedFailure?
        do {
            _ = try await channels(page, FakeManifest(Self.whole)).source(slot: Self.slot, account: { _ in grant }, through: .system)
        } catch { failure = error.failure }
        XCTAssertEqual(failure?.reason, .abemaNotFree)
        let asked = await page.asked
        XCTAssertFalse(asked.contains("slotSource"))
    }

    /// A failed account fails the broadcast: it is not played as a guest.
    func testAFailedAccountEndsASlotsPreparation() async throws {
        let page = slotPage(Self.slotBody(start: -60, end: 3600))
        let failed = abemaAccountFeedFailure(failure: .notVerified)
        var failure: FeedFailure?
        do {
            _ = try await channels(page, Self.manifest()).source(
                slot: Self.slot, account: { _ in throw FeedRefusal(failed) }, through: .system)
        } catch { failure = error.failure }
        XCTAssertEqual(failure, failed)
        let accounts = await page.accounts
        XCTAssertEqual(accounts, [])
        let asked = await page.asked
        XCTAssertFalse(asked.contains("slot"))
    }

    /// An account that is gone by its validation plays the slot as a guest,
    /// in a guest's page, as Android does.
    func testASlotWhoseAccountIsGonePlaysAsAGuest() async throws {
        let page = slotPage(Self.slotBody(start: -7200, end: -3600))
        let source = try await channels(page, FakeManifest(Self.whole)).source(
            slot: Self.slot, account: { _ in nil }, through: .system)
        XCTAssertNil(source.account)
        XCTAssertNil(source.slot)
        let opened = await page.opened
        let guest = try XCTUnwrap(abemaRequestUrl(request: .guest))
        XCTAssertEqual(opened.count, 2)
        XCTAssertFalse(opened.first?.policy.contains(guest) == true)
        XCTAssertTrue(opened.last?.policy.contains(guest) == true)
        XCTAssertTrue(opened.last?.start.hasSuffix("true, false, false);") == true)
        XCTAssertEqual(notes.all, ["SLOT_GUEST"])
    }

    /// The page is told the start, which it words as Android's does.
    func testASlotThatHasNotBegunSaysWhen() async throws {
        let page = slotPage(Self.slotBody(start: 60, end: 3600))
        let manifest = FakeManifest(Self.whole)
        let failure = await slotRefusal(page, manifest)
        let refused = await page.refused
        XCTAssertEqual(refused?.phase, "SLOT_NOT_STARTED")
        XCTAssertEqual(refused?.startAt, Self.nowS + 60)
        XCTAssertEqual(failure?.reason, .notLiveYet)
        XCTAssertEqual(failure?.scheduledStartEpochMs, (Self.nowS + 60) * 1000)
        let asked = await manifest.asked
        XCTAssertTrue(asked.isEmpty)
    }

    /// A guest has no Premium: the core's refusal is the page's, and the
    /// page's report is the feed's failure as Android's
    /// (`abema_bootstrap_feed_failure`): not free to this viewer, after the
    /// slot's answered request (#1753).
    func testAPremiumSlotIsRefused() async throws {
        let page = slotPage(Self.slotBody(start: -7200, end: -3600, free: false))
        let manifest = FakeManifest(Self.whole)
        let lines = Lines()
        var preparing = channels(page, manifest)
        preparing.log = lines.add
        do {
            _ = try await preparing.source(slot: Self.slot, through: .system)
            XCTFail("it was prepared")
        } catch {
            XCTAssertEqual(error.failure.reason, .abemaNotFree)
            XCTAssertEqual(error.category, failureJournalAbemaHelperCategory(failure: "UNKNOWN"))
        }
        let refused = await page.refused
        XCTAssertEqual(refused?.phase, "SLOT_FREE")
        XCTAssertNil(refused?.startAt)
        XCTAssertEqual(lines.all.count, 1)
        XCTAssertTrue(lines.all.first?.contains("SLOT_FREE") == true, lines.all.first ?? "")
        let asked = await manifest.asked
        XCTAssertTrue(asked.isEmpty)
    }

    /// Only the slot's own catch-up, as the selector chose it, is played.
    func testAnotherSlotsSourceEndsThePreparation() async throws {
        let page = FakeChannelPage(
            list: Self.list, selected: Self.selected,
            slot: (Self.region, Self.slotBody(start: -7200, end: -3600), Self.slotManifest.replacingOccurrences(of: "SLOT_1", with: "SLOT_2")))
        let manifest = FakeManifest(Self.whole)
        let failure = await slotRefusal(page, manifest)
        XCTAssertEqual(failure?.reason, .preparationFailed)
        XCTAssertEqual(notes.all.last, "SOURCE_REFUSED")
        let asked = await manifest.asked
        XCTAssertTrue(asked.isEmpty)
    }

    func testAnIdentityThatIsNotASlotOpensNoPage() async throws {
        for identity in ["abema-news", "abema-news/SLOT_1/x", "x'); start('/S"] {
            let page = slotPage(Self.slotBody(start: -7200, end: -3600))
            do {
                _ = try await channels(page, Self.manifest()).source(slot: identity, through: .system)
                XCTFail("it was prepared")
            } catch { XCTAssertEqual(error.failure.reason, .preparationFailed) }
            let opened = await page.opened
            XCTAssertTrue(opened.isEmpty)
        }
    }

    // MARK: Playback

    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let bridge = FakeRouteBridge()
    private lazy var records = RecordStore(directory: directory, keys: FakeKeys())

    private static let chosen = ChosenStream(
        instance: providerRegistryUncommittedDefault().instances[0].id, provider: providerDisplayNames(name: "ABEMA", service: .abema),
        title: "News",
        feed: PickerFeed(
            stream: 0, resource: CatalogResourceKey(provider: "abema", kind: "channel", identity: channel, intent: "CHANNEL"),
            playback: .abemaChannel, kind: pickerPlaybackKind(playback: .abemaChannel), collection: nil, episodeTitle: nil))

    #if canImport(Network)
    /// The player is given the app's own address, for a live feed.
    func testAChannelPlaysLiveThroughTheGateway() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let abema = FakeAbema()
        let playback = AbemaPlayback(
            episodes: AbemaEpisodes(helper: abema.parts.helper, code: abema, pages: page, clock: FakeClock().clock),
            channels: channels(page, Self.manifest()), routes: .test(records, bridge), clock: FakeClock().clock)
        let media = try await playback.media(for: Self.chosen)
        defer { media.gateway?.close() }
        XCTAssertNotNil(media.gateway)
        XCTAssertEqual(media.kind, .live)
        XCTAssertEqual(media.address.host, "127.0.0.1")
        XCTAssertFalse(media.address.absoluteString.contains(canaryToken))
        let available = await playback.available(Self.chosen)
        XCTAssertTrue(available)
    }

    /// A finished broadcast plays as a replay, free while its window is open.
    func testASlotsCatchUpPlaysAsAReplay() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let page = slotPage(Self.slotBody(start: -7200, end: -3600))
        let abema = FakeAbema()
        let clock = FakeClock()
        let playback = AbemaPlayback(
            episodes: AbemaEpisodes(helper: abema.parts.helper, code: abema, pages: page, clock: clock.clock),
            channels: channels(page, FakeManifest(Self.whole)), routes: .test(records, bridge), clock: clock.clock)
        let chosen = ChosenStream(
            instance: Self.chosen.instance, provider: Self.chosen.provider, title: "News",
            feed: PickerFeed(
                stream: 0, resource: CatalogResourceKey(provider: "abema", kind: "slot", identity: Self.slot, intent: "BROADCAST"),
                playback: .abemaSlot, kind: pickerPlaybackKind(playback: .abemaSlot), collection: nil, episodeTitle: nil))
        let media = try await playback.media(for: chosen)
        defer { media.gateway?.close() }
        XCTAssertEqual(media.kind, .replay)
        XCTAssertEqual(media.address.host, "127.0.0.1")
        let available = await playback.available(chosen)
        XCTAssertTrue(available)
        clock.advance(86_401_000)
        let closed = await playback.available(chosen)
        XCTAssertFalse(closed)
    }
    #endif

    func testAChannelsGatewayAsksOnlyForItsManifestAndItsFiles() throws {
        let manifest = Self.selected
        let address = { (text: String) in try XCTUnwrap(URL(string: text)) }
        XCTAssertTrue(AbemaPlayback.allows(try address(manifest), .playlist, ofManifest: manifest))
        let file = "https://\(DashFixture.host)/channel/abema-news/1080/v0/1.m4s"
        XCTAssertTrue(AbemaPlayback.allows(try address(file), .segment, ofManifest: manifest))
        XCTAssertFalse(AbemaPlayback.allows(try address(file), .playlist, ofManifest: manifest))
        XCTAssertFalse(AbemaPlayback.allows(try address(file + "?t=1"), .segment, ofManifest: manifest))
        XCTAssertFalse(AbemaPlayback.allows(try address("https://example.com/v0/1.m4s"), .segment, ofManifest: manifest))
        XCTAssertFalse(AbemaPlayback.allows(try address(file), .key, ofManifest: manifest))
    }
}

private final class Lines: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []
    @Sendable func add(_ line: String) { lock.withLock { lines.append(line) } }
    var all: [String] { lock.withLock { lines } }
}

/// The chosen manifest, as ABEMA's CDN answers it.
private actor FakeManifest: AbemaConnecting {
    private let document: String
    private let status: Int32
    private let timing: AbemaRequestTiming?
    private(set) var asked: [String] = []

    init(_ document: String, status: Int32 = 200, timing: AbemaRequestTiming? = nil) {
        self.document = document
        self.status = status
        self.timing = timing
    }

    func get(_ request: AbemaPublicRequest, through path: RoutePath) async throws -> AbemaPublicAnswer {
        asked.append(request.url)
        return AbemaPublicAnswer(
            status: status, contentType: "application/dash+xml", contentLength: nil, contentEncoding: nil, retryAfter: nil,
            body: Data(document.utf8), timing: timing)
    }
}

/// The channel steps of `native-bootstrap.js`, in their order, with ABEMA's
/// licence helper answering a Clear Key request with a made-up key.
private actor FakeChannelPage: AbemaPages, AbemaPage {
    enum Licence {
        case key
        case otherKey
        case failed(phase: String)
        case never
    }

    private let list: String
    private let selected: String
    private let licence: Licence
    /// A broadcast slot's region page, answer and selected manifest.
    private let slot: (region: String, body: String, selected: String)?
    private var next: String? = "token"
    private var replies: [String?] = []
    private var challenge: String?
    private var polls = 0
    private var phase = "READY"
    private(set) var opened: [AbemaPageContents] = []
    private(set) var asked: [String] = []
    private(set) var ended = 0
    private(set) var license: String?
    private(set) var refused: (phase: String?, startAt: Int64?)?
    private var refusedFailure = "NONE"
    /// Each account the page was given (#1813), and whether one was not a
    /// guest's: its airing slot's channel is then read in the modern
    /// context, whose list it was asked for.
    private(set) var accounts: [String] = []
    private var modern = false
    private(set) var modernList: String?

    init(list: String, selected: String, licence: Licence = .key, slot: (String, String, String)? = nil) {
        self.list = list
        self.selected = selected
        self.licence = licence
        self.slot = slot.map { (region: $0.0, body: $0.1, selected: $0.2) }
    }

    func open(_ contents: AbemaPageContents, through path: RoutePath) async throws -> any AbemaPage {
        opened.append(contents)
        return self
    }

    func close() async { ended += 1 }

    func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String? {
        // Each page opened ends once.
        if ended >= opened.count { throw AbemaPageEnded() }
        asked.append(step.function)
        switch step {
        case .next: return next
        case .status: return status()
        case .locale: return #"{"language":"ja","timeZone":"Asia/Tokyo"}"#
        case .token: return take("token", #"{"token":"\#(canaryToken)"}"#, then: "mediaToken")
        case .mediaToken(let token, let version):
            guard next == "mediaToken", token == canaryToken, version == abemaAppVersion() else { return nil }
            next = slot == nil ? "channels" : "region"
            return "ACCEPTED"
        case .region: return take("region", slot?.region, then: "regionCheck")
        case .regionCheck: return take("regionCheck", "", then: "slot")
        case .slot: return take("slot", slot?.body, then: "slotChoice")
        case .account(let given):
            accounts.append(given)
            modern = given != "GUEST"
            return "ACCEPTED"
        case .linear:
            guard next == "slotChoice" else { return nil }
            next = modern ? "context" : "channels"
            return modern ? "MODERN" : "LEGACY"
        case .context: return take("context", #"{"division":null,"dtid":"dt-1"}"#, then: "modernChannels")
        case .modernChannels(let url, _):
            modernList = url
            return take("modernChannels", list, then: "channelSource")
        case .slotSource(_, let chase, _, _):
            guard next == "slotChoice", !chase || modern, let slot else { return nil }
            next = "license"
            return #"{"uri":"\#(slot.selected)"}"#
        case .refuse(let phase, let failure, let startAt):
            refused = (phase, startAt)
            refusedFailure = failure
            return "REFUSED"
        case .channels: return take("channels", list, then: "channelSource")
        case .channelSource:
            guard next == "channelSource" else { return nil }
            next = "license"
            return modern ? #"{"uri":"\#(selected)&dtid=dt-1","dtid":"dt-1"}"# : #"{"uri":"\#(selected)","dtid":null}"#
        case .license(let url):
            guard next == "license" else { return nil }
            next = "ready"
            license = url
            return #"{"uri":"\#(url)"}"#
        case .ready: return next == "ready" ? "READY" : nil
        case .begin(let request):
            challenge = request
            phase = "LICENSE"
            return "WORKING"
        case .take: return answer()
        case .reply(let handle):
            guard let text = replies[handle - 1] else { return nil }
            return #"{"state":"DONE","length":\#(text.utf16.count)}"#
        case .body(let handle, let from): return replies[handle - 1].map { String($0.utf16.dropFirst(from))! }
        case .metadata:
            // As the page reports a refusal: its phase and word after the
            // slot's answered request, and a start only when it has not begun.
            if let refused, let named = refused.phase {
                let start = refused.startAt.map { #","startAt":\#($0)"# } ?? ""
                return #"{"phase":"\#(named)","modules":1,"lastModule":1,"http":200,"failure":"\#(refusedFailure)"\#(start)}"#
            }
            let reported = if case .failed(let phase) = licence { phase } else { phase }
            return #"{"phase":"\#(reported)","modules":1,"lastModule":1,"http":0,"failure":"NONE"}"#
        default: return nil
        }
    }

    private func status() -> String? {
        guard challenge != nil else { return "WAITING_SESSION" }
        polls += 1
        switch licence {
        case .key, .otherKey: return polls < 3 ? "WORKING" : "RESPONSE"
        case .failed: return "FAILED"
        case .never: return "WORKING"
        }
    }

    /// The helper's normalized answer for the challenge's key IDs, as
    /// standard base64.
    private func answer() -> String? {
        guard let challenge, let body = Data(base64Encoded: challenge),
            let request = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
            let kids = request["kids"] as? [String]
        else { return nil }
        let other = "_ty6mHZUMhD-3LqYdlQyEA"
        let key = DashFixture.key.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let keys = kids.map { kid in
            #"{"kty":"oct","k":"\#(key)","kid":"\#(licenceKind == .otherKey ? other : kid)"}"#
        }
        return Data(#"{"keys":[\#(keys.joined(separator: ","))],"type":"temporary"}"#.utf8).base64EncodedString()
    }

    private var licenceKind: LicenceKind { if case .otherKey = licence { .otherKey } else { .key } }
    private enum LicenceKind { case key, otherKey }

    private func take(_ step: String, _ answer: String?, then following: String?) -> String? {
        guard next == step else { return nil }
        next = following
        replies.append(answer)
        return String(replies.count)
    }
}
