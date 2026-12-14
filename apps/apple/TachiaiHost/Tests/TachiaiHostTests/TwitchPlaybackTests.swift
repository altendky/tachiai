import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

final class TwitchPlaybackTests: XCTestCase {
    private func resolve(_ twitch: FakeTwitch, _ stream: ChosenStream = .twitch()) async -> Result<FeedMedia, FeedRefusal> {
        await resolve(TwitchPlayback(access: twitch, exchange: { _ in twitch }, wallMs: { 1_000_000 }), stream)
    }

    private func resolve(_ playback: TwitchPlayback, _ stream: ChosenStream = .twitch()) async -> Result<FeedMedia, FeedRefusal> {
        do throws(FeedRefusal) { return .success(try await playback.media(for: stream)) } catch { return .failure(error) }
    }

    private func reason(_ result: Result<FeedMedia, FeedRefusal>) -> FeedFailureReason? {
        if case .failure(let refusal) = result { refusal.failure.reason } else { nil }
    }

    func testALiveBroadcasterIsFoundAskedForAndConfirmed() async throws {
        let twitch = FakeTwitch([
            .answer(200, FakeTwitch.user), .answer(200, FakeTwitch.liveStream), .answer(200, FakeTwitch.access),
            .answer(200, FakeTwitch.user),
        ])
        let media = try await resolve(twitch).get()
        XCTAssertEqual(media.kind, .live)
        XCTAssertTrue(media.address.path.hasSuffix("/midnightsumo.m3u8"))
        let sent = await twitch.sent
        XCTAssertEqual(
            sent.map { URL(string: $0.url)!.path }, ["/helix/users", "/helix/streams", "/gql", "/helix/users"])
        XCTAssertEqual(
            sent.map(\.authorization),
            ["Bearer \(canaryToken)", "Bearer \(canaryToken)", "OAuth \(canaryToken)", "Bearer \(canaryToken)"])
    }

    func testAVideoIsAskedForByItsID() async throws {
        let twitch = FakeTwitch([.answer(200, FakeTwitch.videoAccess)])
        let media = try await resolve(twitch, .twitch("2080217716", replay: true)).get()
        XCTAssertEqual(media.kind, .replay)
        let sent = await twitch.sent
        XCTAssertEqual(sent.map(\.url), ["https://gql.twitch.tv/gql"])
    }

    #if canImport(Network)
    /// A replay too, so that each of its requests is checked (#1658) and takes
    /// the feed's route.
    func testEveryFeedGoesThroughTheGateway() async throws {
        let twitch = FakeTwitch([.answer(200, FakeTwitch.videoAccess)])
        let replay = try await resolve(twitch, .twitch("2080217716", replay: true)).get()
        let live = FeedMedia(address: URL(string: "https://provider.invalid/live.m3u8")!, kind: .live)
        for media in [replay, live] {
            var configured = 0
            let played = try await media.throughGateway { _ in configured += 1 }
            XCTAssertEqual(played.address.host(), "127.0.0.1")
            XCTAssertEqual(played.kind, media.kind)
            XCTAssertNotNil(played.gateway)
            XCTAssertEqual(configured, 1)
            played.gateway?.close()
        }
    }
    #endif

    func testNothingPrintsATokenOrAnAddress() async throws {
        let twitch = FakeTwitch([.answer(200, FakeTwitch.videoAccess)])
        let media = try await resolve(twitch, .twitch("2080217716", replay: true)).get()
        XCTAssertTrue(media.address.absoluteString.contains(canarySignature))
        let answer = TwitchAnswer(status: 200, body: canaryToken)
        let request = TwitchRequest(
            api: .gql, url: "", body: nil, headers: [TwitchHeader(name: "Authorization", value: canaryToken)], answerBytes: 1)
        var dumped = ""
        dump(media, to: &dumped)
        dump(TwitchToken(canaryToken), to: &dumped)
        dump(answer, to: &dumped)
        dump(request, to: &dumped)
        let printed = "\(media) \(TwitchToken(canaryToken)) \(answer) \(request) " + String(reflecting: media) + dumped
        XCTAssertFalse(printed.contains(canarySignature))
        XCTAssertFalse(printed.contains(canaryToken))
    }

    func testAnAccountWithoutATokenSendsNothing() async {
        for (step, expected) in [
            (TwitchPreparationStep.loginMissing, FeedFailureReason.loginMissing), (.loginExpired, .loginExpired),
            (.loginRejected, .loginRejected), (.loginUnavailable, .loginUnavailable), (.networkFailed, .networkFailed),
        ] {
            let twitch = FakeTwitch([], refusal: TwitchAccessRefusal(step))
            let result = await resolve(twitch)
            XCTAssertEqual(reason(result), expected)
            let sent = await twitch.sent
            XCTAssertEqual(sent.count, 0)
        }
    }

    func testARefusedTokenIsReplacedOnce() async throws {
        let twitch = FakeTwitch([
            .answer(401, ""), .answer(200, FakeTwitch.user), .answer(200, FakeTwitch.nothing),
        ])
        let result = await resolve(twitch)
        // The channel is offline: its show hasn't started.
        XCTAssertEqual(reason(result), .notLiveYet)
        let asked = await twitch.asked
        XCTAssertEqual(asked, [nil, TwitchToken(canaryToken), nil])
        let sent = await twitch.sent
        XCTAssertEqual(sent.prefix(2).map(\.authorization), ["Bearer \(canaryToken)", "Bearer \(canaryToken)2"])

        let again = await resolve(FakeTwitch([.answer(401, ""), .answer(401, "")]))
        XCTAssertEqual(reason(again), twitchCatalogFeedFailureReason(failure: .accessRequired, transport: nil))
    }

    func testEachRefusalKeepsItsReason() async {
        let found: [FakeTwitch.Step] = [.answer(200, FakeTwitch.user), .answer(200, FakeTwitch.liveStream)]
        let other = FakeTwitch.user.replacingOccurrences(of: "40934651", with: "1")
        for (steps, expected) in [
            ([.answer(200, FakeTwitch.nothing)], FeedFailureReason.mediaNotFound),
            ([.unanswered], .catalogUnavailable),
            (found + [.unanswered], .networkFailed),
            (found + [.answer(404, "")], .mediaNotFound),
            (found + [.answer(403, "")], .httpRejected),
            (found + [.answer(200, "{}")], .preparationFailed),
            // Someone else has the login now.
            (found + [.answer(200, FakeTwitch.access), .answer(200, other)], .mediaNotFound),
        ] as [([FakeTwitch.Step], FeedFailureReason)] {
            let result = await resolve(FakeTwitch(steps))
            XCTAssertEqual(reason(result), expected)
        }
        if case .failure(let refusal) = await resolve(FakeTwitch(found + [.answer(403, "")])) {
            XCTAssertEqual(refusal.failure.httpStatus, 403)
        }
    }

    /// Only a request that never reached Twitch may be tried again by itself.
    func testARequestThatNeverReachedTwitchSaysHowItFailed() async {
        let found: [FakeTwitch.Step] = [.answer(200, FakeTwitch.user), .answer(200, FakeTwitch.liveStream)]
        for steps in [[], found] {
            for (kind, reached) in [(TransportExceptionKind.dns, false), (.connect, false), (.tlsPeer, true)] {
                let result = await resolve(FakeTwitch(steps + [.failed(transportErrorRecord(kind: kind))]))
                guard case .failure(let refusal) = result else { return XCTFail("It resolved") }
                XCTAssertEqual(refusal.evidence?.transport?.exceptionKind, reached ? nil : kind)
                XCTAssertEqual(refusal.failure.reason, reached && steps.isEmpty ? .catalogUnavailable : .networkFailed)
            }
        }
    }

    func testAnOfflineChannelsNextStartIsLookedUpOnce() async {
        let schedule = #"{"data":{"segments":[{"id":"1","start_time":"2026-11-21T10:00:00Z","end_time":"2026-11-21T12:00:00Z","title":"Sumo","canceled_until":null,"category":null,"is_recurring":false}],"broadcaster_id":"40934651","broadcaster_name":"MidnightSumo","broadcaster_login":"midnightsumo","vacation":null},"pagination":{}}"#
        for (asks, answer, start) in [
            (true, FakeTwitch.Step.answer(200, schedule), 1_795_255_200_000), (true, .answer(404, ""), nil), (true, .unanswered, nil),
            (false, .answer(200, schedule), nil),
        ] as [(Bool, FakeTwitch.Step, Int64?)] {
            let twitch = FakeTwitch([.answer(200, FakeTwitch.user), .answer(200, FakeTwitch.nothing), answer])
            let playback = TwitchPlayback(access: twitch, exchange: { _ in twitch }, wallMs: { 1_795_226_400_000 })
            do throws(FeedRefusal) {
                _ = try await playback.media(for: .twitch(), asksStart: asks)
                XCTFail("It resolved")
            } catch {
                XCTAssertEqual(error.failure.reason, .notLiveYet)
                XCTAssertEqual(error.failure.scheduledStartEpochMs, start)
            }
            let sent = await twitch.sent
            XCTAssertEqual(sent.count, asks ? 3 : 2)
        }
    }

    func testARateLimitHoldsTheAccountsNextIdentityRequest() async {
        let twitch = FakeTwitch([.answer(429, "", rateReset: "2000")])
        let playback = TwitchPlayback(access: twitch, exchange: { _ in twitch }, wallMs: { 1_000_000 })
        let first = await resolve(playback)
        let held = await resolve(playback)
        XCTAssertEqual(reason(first), .catalogRateLimited)
        XCTAssertEqual(reason(held), .catalogRateLimited)
        let sent = await twitch.sent
        XCTAssertEqual(sent.count, 1)
    }
}
