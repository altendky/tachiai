#if DEBUG && canImport(Network)
import Foundation

/// A stand-in for Twitch's servers, inside the app: the trial's clip in four
/// qualities as a live stream, with playlists shaped like Twitch's (a window
/// of 15 two-second segments under a target duration of 6 s, absolute
/// addresses, program dates and, if asked for, low-latency hints) and a
/// connection of a given speed. Nothing else is contacted.
final class TrialOrigin: @unchecked Sendable {
    struct Quality: Sendable {
        let name: String
        let resolution: String
        let bitsPerSecond: Int
        let sizes: [Int]
    }

    struct Setup: Sendable {
        var targetDuration = 6
        var hints = false
        /// The bitrate of the best quality, as Twitch's source varies.
        var best = 6_000_000
        /// Segments that are an advertisement: its own clock, with a
        /// discontinuity on both sides.
        var breaks: [Range<Int>] = []
    }

    static let window = 15
    static let seconds = TransportClip.segmentSeconds

    static func qualities(best: Int) -> [Quality] {
        [
            Quality(name: "1080p", resolution: "1920x1080", bitsPerSecond: best, sizes: [73_508, 69_372, 69_748, 75_200]),
            Quality(name: "720p", resolution: "1280x720", bitsPerSecond: 3_400_000, sizes: [49_444, 48_316, 47_188, 50_384]),
            Quality(name: "480p", resolution: "852x480", bitsPerSecond: 1_400_000, sizes: [36_096, 31_584, 31_020, 35_908]),
            Quality(name: "160p", resolution: "284x160", bitsPerSecond: 290_000, sizes: [14_664, 14_852, 14_664, 14_852]),
        ]
    }

    let qualities: [Quality]
    private let setup: Setup
    private let clips: [String: TransportClip]
    private let queue = DispatchQueue(label: "trial-origin")
    private var server: LoopbackServer!
    private var began: Date
    /// How many segments are complete while the clock is stepped.
    private var stepped: Int?
    /// The connection's speed, shared by its requests.
    private var bitsPerSecond: Double?
    private var free = Date.distantPast
    private(set) var sentBytes = 0

    /// A stream that began `age` seconds ago.
    init(media: URL, setup: Setup, age: Double) throws {
        self.setup = setup
        qualities = Self.qualities(best: setup.best)
        clips = try Dictionary(uniqueKeysWithValues: qualities.map {
            ($0.name, try TransportClip(
                media.appending(path: "\($0.name).mpegts"), sizes: $0.sizes, bitsPerSecond: $0.bitsPerSecond))
        })
        began = Date().addingTimeInterval(-age)
        server = LoopbackServer(queue: queue) { [weak self] in self?.answer($0, $1) }
    }

    func start() async throws -> URL {
        try await server.start()
        return queue.sync { address("master.m3u8") }
    }

    func stop() { queue.sync { server.stop() } }

    // MARK: Its clock

    /// Holds the stream at this many complete segments.
    func step(to complete: Int) { queue.sync { stepped = complete } }
    /// Lets it run by the clock.
    func run() { queue.sync { stepped = nil } }
    /// Makes it older, as if this much time had passed.
    func age(by seconds: Double) { queue.sync { began -= seconds } }
    func limit(_ bitsPerSecond: Double?) { queue.sync { self.bitsPerSecond = bitsPerSecond } }

    /// The complete segments by the clock.
    var due: Int { queue.sync { clockDue } }
    private var clockDue: Int { Int(Date().timeIntervalSince(began)) / Self.seconds }
    private var complete: Int { stepped ?? clockDue }
    private func date(_ number: Int) -> Date { began.addingTimeInterval(Double(number * Self.seconds)) }

    // MARK: Requests

    private func address(_ path: String) -> URL { URL(string: "http://127.0.0.1:\(server.port)/\(path)")! }

    private func answer(_ path: String, _ answer: LoopbackServer.Answer) {
        // A provider is some way off.
        guard stepped == nil else { return serve(path, answer) }
        queue.asyncAfter(deadline: .now() + 0.04) { [self] in serve(path, answer) }
    }

    private func serve(_ path: String, _ answer: LoopbackServer.Answer) {
        let parts = path.dropFirst().split(separator: "?")[0].split(separator: "/").map(String.init)
        if parts == ["master.m3u8"] {
            answer.whole("application/vnd.apple.mpegurl", Data(master.utf8))
        } else if parts.count == 2, parts[1] == "live.m3u8", clips[parts[0]] != nil {
            answer.whole("application/vnd.apple.mpegurl", Data(playlist(parts[0]).utf8))
        } else if parts.count == 2, clips[parts[0]] != nil, let number = Int(parts[1].prefix { $0.isNumber }),
            number >= 0, number < complete + (setup.hints ? 2 : 0)
        {
            let body = segment(parts[0], number)
            answer.begin(200, type: "video/mp2t", length: nil)
            send(body, from: 0, number: number >= complete ? number : nil, answer)
        } else {
            answer.refuse(404)
        }
    }

    private func segment(_ name: String, _ number: Int) -> Data {
        guard let pause = setup.breaks.first(where: { $0.contains(number) }) else { return clips[name]!.segment(number) }
        // An advertisement comes in a quality of its own.
        return clips[name == "1080p" ? "720p" : name]!.segment(number - pause.lowerBound)
    }

    /// Sends a body at the connection's speed, and one still being produced no
    /// faster than it is.
    private func send(_ body: Data, from start: Int, number: Int?, _ answer: LoopbackServer.Answer) {
        guard !answer.over else { return }
        guard start < body.count else { return answer.finish() }
        let end = bitsPerSecond == nil && number == nil ? body.count : min(body.count, start + 16_384)
        var at = Date()
        if let number {
            at = max(at, date(number).addingTimeInterval(Double(Self.seconds * end) / Double(body.count)))
        }
        if let bitsPerSecond {
            free = max(free, Date()).addingTimeInterval(Double((end - start) * 8) / bitsPerSecond)
            at = max(at, free)
        }
        queue.asyncAfter(deadline: .now() + max(0, at.timeIntervalSinceNow)) { [self] in
            guard !answer.over else { return }
            sentBytes += end - start
            answer.send(body.subdata(in: start..<end))
            send(body, from: end, number: number, answer)
        }
    }

    // MARK: Playlists

    private var master: String {
        var lines = ["#EXTM3U", "#EXT-X-TWITCH-INFO:NODE=\"trial\",SUPPRESS=\"false\""]
        for quality in qualities {
            lines += [
                "#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID=\"\(quality.name)\",NAME=\"\(quality.name)\",AUTOSELECT=YES,DEFAULT=YES",
                "#EXT-X-STREAM-INF:BANDWIDTH=\(quality.bitsPerSecond),RESOLUTION=\(quality.resolution),"
                    + "CODECS=\"avc1.640028,mp4a.40.2\",VIDEO=\"\(quality.name)\",FRAME-RATE=30.000",
                address("\(quality.name)/live.m3u8").absoluteString,
            ]
        }
        return lines.joined(separator: "\n") + "\n"
    }

    private func playlist(_ name: String) -> String {
        let complete = complete
        let first = max(0, complete - Self.window)
        let dates = ISO8601DateFormatter()
        dates.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var lines = [
            "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:\(setup.targetDuration)",
            "#EXT-X-MEDIA-SEQUENCE:\(first)", "#EXT-X-TWITCH-LIVE-SEQUENCE:\(first)",
            "#EXT-X-TWITCH-ELAPSED-SECS:\(first * Self.seconds).000",
            "#EXT-X-TWITCH-TOTAL-SECS:\(complete * Self.seconds).000",
        ]
        for number in first..<complete {
            // Twitch sends no discontinuity sequence; the recorder adds one.
            if setup.breaks.contains(where: { $0.lowerBound == number || $0.upperBound == number }) {
                lines.append("#EXT-X-DISCONTINUITY")
            }
            lines += [
                "#EXT-X-PROGRAM-DATE-TIME:\(dates.string(from: date(number)))", "#EXTINF:\(Self.seconds).000,live",
                address("\(name)/\(number).mpegts?token=trial").absoluteString,
            ]
        }
        if setup.hints {
            lines += (complete..<complete + 2).map {
                "#EXT-X-TWITCH-PREFETCH:" + address("\(name)/\($0).mpegts?token=trial").absoluteString
            }
        }
        return lines.joined(separator: "\n") + "\n"
    }
}
#endif
