import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The Quality panel: what applies to each feed, and the saved defaults.
@MainActor
final class ViewerQualityTests: XCTestCase {
    private let auto = QualityRequest(track: nil)
    private let high = video(1_920, 1_080, 6_000_000)
    private let low = video(640, 360, 700_000)

    private static func video(_ width: Int64, _ height: Int64, _ bitrate: Int64) -> QualityTrack {
        QualityTrack(
            kind: .video, codec: .avc, bitrateBps: bitrate, width: width, height: height, channelCount: nil, sampleRateHz: nil)
    }

    private func details(_ request: QualityRequest) -> QualityDetailsInput {
        avPlayerQuality(
            reading: AvPlayerQualityReading(
                playing: [
                    AvPlayerFormat(kind: .video, codec: "avc1", width: 1_920, height: 1_080, channelCount: nil, sampleRateHz: nil)
                ], variants: [], indicatedBps: 6_000_000, observedBps: nil,
                renditions: [high, low].map { QualityCandidate(track: $0, selectable: true) }, videoRequest: request,
                audioRequest: auto))
    }

    private func viewer(memory: FakeMemory? = nil) -> FakeViewer {
        let viewer = FakeViewer(
            a: .twitch(title: "One", replay: true), b: .twitch(title: "Two", replay: true), memory: memory)
        for (_, session) in viewer.opened { session.player = FakePlayer() }
        viewer.tick()
        viewer.player("One").quality = details(auto)
        viewer.model.choose(.quality)
        return viewer
    }

    private func field(_ viewer: FakeViewer, _ side: FeedSide = .a, _ kind: QualityKind = .video) throws -> ViewerModel.Quality.Field {
        viewer.tick()
        return try XCTUnwrap(viewer.model.quality?.feeds.first { $0.side == side }?.fields.first { $0.kind == kind })
    }

    private func settled(_ viewer: FakeViewer) async {
        await eventually {
            viewer.tick()
            return (try? self.field(viewer).enabled) == true
        }
    }

    func testAChoiceIsTheFeedsUntilTheViewerEnds() async throws {
        let viewer = viewer()
        XCTAssertEqual(viewer.model.panel, .quality)
        XCTAssertEqual(viewer.model.quality?.feeds.map(\.fields.count), [2, 2])
        XCTAssertEqual(try field(viewer).choices.map(\.checked), [true, false, false, false])
        XCTAssertEqual(try field(viewer, .b).choices.count, 2)

        viewer.model.choose(try field(viewer).choices[3], for: try field(viewer))
        XCTAssertEqual(viewer.player("One").qualities.last, [QualityRequest(track: low), auto])
        XCTAssertFalse(viewer.player("Two").qualities.contains { $0 != [auto, auto] })
        viewer.player("One").quality = details(QualityRequest(track: low))
        XCTAssertEqual(try field(viewer).choices.map(\.checked), [false, false, false, true])

        // A feed that opens again is asked for it before it plays.
        viewer.session("One").failure = .reason(.networkFailed)
        viewer.tick()
        viewer.model.recover(.a)
        let again = FakePlayer()
        viewer.session("One").player = again
        viewer.tick()
        XCTAssertEqual(again.qualities, [[QualityRequest(track: low), auto]])

        viewer.model.choose(try field(viewer).choices[0], for: try field(viewer))
        XCTAssertEqual(again.qualities.last, [auto, auto])
    }

    func testARefusalIsSaid() async throws {
        let viewer = viewer()
        let before = try field(viewer).capability
        viewer.player("One").acceptsQuality = false
        viewer.model.choose(try field(viewer).choices[1], for: try field(viewer))
        XCTAssertNotEqual(try field(viewer).capability, before)
    }

    func testADefaultIsSavedForBothFeedsOfAStreamAndUsedLater() async throws {
        let memory = FakeMemory()
        let first = viewer(memory: memory)
        await settled(first)
        first.model.choose(try field(first).choices[3], for: try field(first))
        first.model.saveQuality(of: try field(first), reset: false)
        XCTAssertFalse(try field(first).enabled)
        await settled(first)
        let saved = await memory.defaults
        XCTAssertEqual(saved.video, QualityRequest(track: low))
        XCTAssertEqual(first.player("Two").qualities.last, [QualityRequest(track: low), auto])

        let second = viewer(memory: memory)
        await eventually { second.player("One").qualities.last == [QualityRequest(track: self.low), self.auto] }
        await settled(second)
        second.model.saveQuality(of: try field(second), reset: true)
        await settled(second)
        let reset = await memory.defaults
        XCTAssertEqual(reset, QualityDefaults())

        await memory.set(reset, fails: true)
        let shown = try field(second).capability
        second.model.saveQuality(of: try field(second), reset: false)
        await settled(second)
        XCTAssertNotEqual(try field(second).capability, shown)
    }

    /// In the stream's own record, as Android keeps it.
    func testADefaultIsKeptWithTheStream() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let records = RecordStore(directory: directory, keys: FakeKeys())
        let chosen = ChosenStream.twitch(replay: true)
        let instance = try XCTUnwrap(providerReservedInstanceId(service: .twitch))
        let streams = ConfiguredStreamStore(instance: instance, service: .twitch, records: records)
        let added = try await streams.write(
            .add(
                entry: FindStreamsEntry(
                    key: chosen.feed.resource, title: "One", availability: .available, scheduledStartMs: nil, durationSeconds: nil,
                    broadcastTimes: nil)))
        let stream = ChosenStream(
            instance: instance, provider: chosen.provider, title: "One", feed: chosen.feed, id: added.streams[0].id)
        let sound = QualityTrack(
            kind: .audio, codec: .aac, bitrateBps: nil, width: nil, height: nil, channelCount: 2, sampleRateHz: 48_000)
        _ = try await records.save(QualityRequest(track: high), .video, for: stream)
        var saved = try await records.save(QualityRequest(track: sound), .audio, for: stream)
        XCTAssertEqual(saved.video.track, high)
        XCTAssertEqual(saved.audio.track, sound)
        _ = try await records.save(auto, .video, for: stream)
        saved = try await records.quality(of: stream)
        XCTAssertNil(saved.video.track)
        XCTAssertEqual(saved.audio.track, sound)
    }
}
