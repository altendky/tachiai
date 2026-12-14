#if canImport(AVFoundation)
import AVFoundation
import QuartzCore
@testable import TachiaiHost
import XCTest

/// Why a live feed's clock can jump by 45 to 91 ms within a second of its first
/// start (#1637), for the test log: when it does, by how much, and whether the
/// picture jumps too, which changes every 0.1 s in the clip.
///
/// Sound starts before the picture only in the clip's first segment, by 46 ms,
/// and up to 44 ms after it in all others. So one half runs without it.
///
/// It only measures, for `TEST_RUNNER_LIVE_CLOCK_ROUNDS`.
@MainActor
final class LiveClockTests: XCTestCase {
    private struct Watched {
        let name: String
        let feed: AVFeedPlayer
        let output = AVPlayerItemVideoOutput(pixelBufferAttributes: nil)
        /// The player's time less the host's, last read.
        var offset: Double?
        /// The stream's date less the player's time, last read, without its thousands.
        var dated: Double?
        /// When the picture changed, in ms since Play.
        var pictures: [Double] = []
        var jumps: [(atMs: Double, text: String)] = []
    }

    func testWhereLiveClocksJump() async throws {
        guard let rounds = ProcessInfo.processInfo.environment["LIVE_CLOCK_ROUNDS"].flatMap(Int.init), rounds > 0 else {
            throw XCTSkip("LIVE_CLOCK_ROUNDS is not set")
        }
        var read = 0
        for round in 1...rounds {
            for first in [0, 1] {
                let server = try LiveServer(window: 30, first: first)
                defer { server.stop() }
                read += try await watch(try await server.start(), "from segment \(first) round \(round)")
            }
        }
        XCTAssertGreaterThan(read, 0)
    }

    /// Plays a pair for 2.5 s; how often a clock was read.
    private func watch(_ address: URL, _ name: String) async throws -> Int {
        let joint = JointStart()
        var pair = ["A", "B"].map {
            Watched(name: $0, feed: AVFeedPlayer(FeedMedia(address: address, kind: .live), joint: joint))
        }
        defer { pair.forEach { _ = $0.feed.close() } }
        pair.forEach { _ = $0.feed.setVolume(0) }
        try await ready(pair)
        for (one, back) in zip(pair, [Int64(8_000), 14_000]) {
            _ = one.feed.seek(toMs: (one.feed.reading.sample?.durationMs ?? 0) - back)
        }
        try await ready(pair)
        for one in pair {
            one.feed.player.currentItem?.add(one.output)
            XCTAssertTrue(one.feed.setPlaying(true))
        }
        let (began, held) = (now(), pair.map { $0.feed.player.currentTime().seconds })
        var read = 0
        while now() - began < 2.5 {
            for index in pair.indices {
                if look(&pair[index], since: began, held: held[index]) { read += 1 }
            }
            try await Task.sleep(for: .milliseconds(3))
        }
        for (one, held) in zip(pair, held) {
            let start = "LIVECLOCK \(name) \(one.name) held at \(text(held))"
            if one.jumps.isEmpty { print("\(start): no jump, \(one.pictures.count) pictures") }
            for jump in one.jumps {
                let near = zip(one.pictures, one.pictures.dropFirst())
                    .filter { $0.1 > jump.atMs - 400 && $0.0 < jump.atMs + 400 }.map { text($0.1 - $0.0) }
                print("\(start): \(jump.text); ms between pictures around it \(near.joined(separator: " "))")
            }
        }
        return read
    }

    private func look(_ one: inout Watched, since began: Double, held: Double) -> Bool {
        let player = one.feed.player
        let before = now()
        let time = player.currentTime().seconds
        let after = now()
        let date = player.currentItem?.currentDate()?.timeIntervalSince1970
        let atMs = (before - began) * 1000
        let shown = one.output.itemTime(forHostTime: CACurrentMediaTime())
        if one.output.hasNewPixelBuffer(forItemTime: shown) {
            _ = one.output.copyPixelBuffer(forItemTime: shown, itemTimeForDisplay: nil)
            one.pictures.append(atMs)
        }
        // An interrupted reading says nothing, nor does one before it plays.
        guard after - before < 0.002, time - held > 0.02 else { return false }
        let offset = time - (before + after) / 2
        let dated = date.map { ($0 - time).truncatingRemainder(dividingBy: 1000) }
        if let last = one.offset, abs(offset - last) > 0.015 {
            let window = player.currentItem?.seekableTimeRanges.first?.timeRangeValue.start.seconds
            let dates = [one.dated, dated].map { $0.map(text) ?? "-" }.joined(separator: " then ")
            let jump = "\(text((offset - last) * 1000)) ms, \(text(atMs)) ms after Play at \(text(time))"
            one.jumps.append((atMs, "\(jump), window from \(window.map(text) ?? "-"), date less time \(dates)"))
        }
        (one.offset, one.dated) = (offset, dated)
        return true
    }

    private func ready(_ pair: [Watched]) async throws {
        let end = now() + 20
        while !pair.allSatisfy({ $0.feed.reading.sample?.ready == true }) {
            guard now() < end else {
                XCTFail("not ready")
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    private func now() -> Double { CMClock.hostTimeClock.time.seconds }

    private nonisolated func text(_ value: Double) -> String { String(format: "%.3f", value) }
}
#endif
