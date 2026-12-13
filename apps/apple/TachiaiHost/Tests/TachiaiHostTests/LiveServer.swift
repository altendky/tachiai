#if canImport(Network)
import CommonCrypto
import Foundation
import Network

/// The clips in `TestMedia`, read from the repository: a Simulator reads the
/// Mac's files.
enum TestMedia {
    static let directory = URL(filePath: #filePath).deletingLastPathComponent()
        .appending(path: "../../../TestMedia").standardizedFileURL
    static let replay = directory.appending(path: "replay.mp4")
}

/// A live HLS stream on this device: one-second segments of the test clip in a
/// window that moves on each second. Beside it, at `recording`, the whole clip
/// as a finished recording.
final class LiveServer: @unchecked Sendable {
    /// How many segments the window holds, unless a test asks for more.
    static let window = 15
    private let window: Int
    private var segments: [Data]
    /// A segment of three seconds instead of one.
    private let longer: Int?
    /// Whether a segment is gone once it left the playlist a moment ago.
    private let forgets: Bool
    private let queue = DispatchQueue(label: "live-server")
    private let listener: NWListener
    private let began: Date
    private let lock = NSLock()
    private var ending = Ending.none

    /// How the stream ends.
    enum Ending {
        case none
        /// The playlist says so, at the segments it holds by then.
        case finished(first: Int)
        /// Every request is answered with this status.
        case refused(Int)
    }

    func finish() { lock.withLock { ending = .finished(first: now) } }
    func refuse(_ status: Int) { lock.withLock { ending = .refused(status) } }

    /// `first` is the window's oldest segment when it starts.
    init(window: Int = LiveServer.window, first: Int = 0, longer: Int? = nil, forgets: Bool = false) throws {
        self.window = window
        began = Date().addingTimeInterval(-Double(first))
        self.forgets = forgets
        self.longer = longer
        let media = try Data(contentsOf: TestMedia.directory.appending(path: "live.mpegts"))
        let playlist = try String(contentsOf: TestMedia.directory.appending(path: "live.m3u8"), encoding: .utf8)
        segments = playlist.split(separator: "\n").compactMap { line in
            guard let range = line.split(separator: ":").last, line.hasPrefix("#EXT-X-BYTERANGE:") else { return nil }
            let parts = range.split(separator: "@").compactMap { Int($0) }
            return media.subdata(in: parts[1]..<parts[0] + parts[1])
        }
        if let longer {
            segments[longer] += segments[longer + 1] + segments[longer + 2]
            segments.removeSubrange(longer + 1...longer + 2)
        }
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        listener = try NWListener(using: parameters)
    }

    /// Starts it and gives its playlist's address.
    func start() async throws -> URL {
        listener.newConnectionHandler = { [self] connection in
            connection.start(queue: queue)
            receive(connection, Data())
        }
        try await withCheckedThrowingContinuation { (started: CheckedContinuation<Void, any Error>) in
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready: started.resume()
                case .failed(let error): started.resume(throwing: error)
                default: return
                }
                listener.stateUpdateHandler = nil
            }
            listener.start(queue: queue)
        }
        return URL(string: "http://127.0.0.1:\(listener.port!.rawValue)/live.m3u8")!
    }

    /// The whole clip, finished.
    var recording: URL { URL(string: "http://127.0.0.1:\(listener.port!.rawValue)/recording.m3u8")! }

    /// A choice of two variants, each of which is that recording.
    var variants: URL { recording.deletingLastPathComponent().appending(path: "variants.m3u8") }

    /// The same with its first half in AES-128 under one key and the rest under
    /// another, as a provider that changes its key.
    var encrypted: URL { URL(string: "http://127.0.0.1:\(listener.port!.rawValue)/encrypted.m3u8")! }
    private static let keys = [Data("first test key 1".utf8), Data("other test key 2".utf8)]
    private var half: Int { segments.count / 2 }

    /// A segment as HLS encrypts it, whose number is its initialization vector.
    private func encrypt(_ number: Int) -> Data {
        let (segment, key) = (segments[number], Self.keys[number < half ? 0 : 1])
        var vector = [UInt8](repeating: 0, count: kCCBlockSizeAES128)
        vector[15] = UInt8(number)
        var out = [UInt8](repeating: 0, count: segment.count + kCCBlockSizeAES128)
        var count = 0
        let status = CCCrypt(
            CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding), [UInt8](key), key.count,
            vector, [UInt8](segment), segment.count, &out, out.count, &count)
        precondition(status == kCCSuccess)
        return Data(out[..<count])
    }

    func stop() { listener.cancel() }

    /// When the oldest segment of the playlist starts.
    var oldest: Date { began.addingTimeInterval(Double(first)) }

    private var now: Int { min(Int(Date().timeIntervalSince(began)), segments.count - window) }
    private var first: Int { if case .finished(let first) = lock.withLock({ ending }) { first } else { now } }

    private func receive(_ connection: NWConnection, _ received: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, done, error in
            let received = received + (data ?? Data())
            if let end = received.range(of: Data("\r\n\r\n".utf8)) {
                let request = String(decoding: received[..<end.lowerBound], as: UTF8.self)
                let path = request.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
                connection.send(content: answer(path), isComplete: true, completion: .contentProcessed { _ in connection.cancel() })
            } else if done || error != nil {
                connection.cancel()
            } else {
                receive(connection, received)
            }
        }
    }

    private func answer(_ path: String) -> Data {
        if case .refused(let status) = lock.withLock({ ending }) { return refusal(status) }
        if path == "/live.m3u8" { return ok("application/vnd.apple.mpegurl", Data(playlist.utf8)) }
        if path == "/recording.m3u8" {
            let lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:1", "#EXT-X-PLAYLIST-TYPE:VOD"]
                + segments.indices.flatMap { ["#EXTINF:1.000,", "\($0).ts"] } + ["#EXT-X-ENDLIST"]
            return ok("application/vnd.apple.mpegurl", Data((lines.joined(separator: "\n") + "\n").utf8))
        }
        if path == "/variants.m3u8" {
            let sizes = [(1_200_000, "1920x1080"), (600_000, "160x90")]
            let lines = ["#EXTM3U"] + sizes.flatMap { bandwidth, size in
                [
                    "#EXT-X-STREAM-INF:BANDWIDTH=\(bandwidth),RESOLUTION=\(size),CODECS=\"avc1.42C00C,mp4a.40.2\"",
                    "recording.m3u8",
                ]
            }
            return ok("application/vnd.apple.mpegurl", Data((lines.joined(separator: "\n") + "\n").utf8))
        }
        if path == "/encrypted.m3u8" {
            let lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:1", "#EXT-X-PLAYLIST-TYPE:VOD"]
                + segments.indices.flatMap { number in
                    (number == 0 || number == half ? ["#EXT-X-KEY:METHOD=AES-128,URI=\"key\(number / half)\""] : [])
                        + ["#EXTINF:1.000,", "encrypted/\(number).ts"]
                } + ["#EXT-X-ENDLIST"]
            return ok("application/vnd.apple.mpegurl", Data((lines.joined(separator: "\n") + "\n").utf8))
        }
        if path.hasPrefix("/key"), let number = Int(path.dropFirst(4)), Self.keys.indices.contains(number) {
            return ok("application/octet-stream", Self.keys[number])
        }
        if path.hasPrefix("/encrypted/"), let number = Int(path.dropFirst(11).prefix { $0 != "." }), segments.indices.contains(number) {
            return ok("video/mp2t", encrypt(number))
        }
        if path == "/empty.m3u8" { return ok("application/vnd.apple.mpegurl", Data("nothing".utf8)) }
        let name = path.dropFirst().split(separator: ".")
        guard let number = name.first.flatMap({ Int($0) }) else { return refusal(404) }
        // A playlist named after a status is answered with it.
        guard name.last == "ts", segments.indices.contains(number) else { return refusal(number) }
        if forgets, number < first - 2 { return refusal(404) }
        return ok("video/mp2t", segments[number])
    }

    private func refusal(_ status: Int) -> Data {
        Data("HTTP/1.1 \(status) Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
    }

    private func ok(_ type: String, _ body: Data) -> Data {
        Data(
            "HTTP/1.1 200 OK\r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
                .utf8) + body
    }

    private var playlist: String {
        let first = first
        let dates = ISO8601DateFormatter()
        dates.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var lines = [
            "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:\(longer == nil ? 1 : 3)",
            "#EXT-X-MEDIA-SEQUENCE:\(first)",
            "#EXT-X-PROGRAM-DATE-TIME:\(dates.string(from: began.addingTimeInterval(Double(first))))",
        ]
        for index in first..<first + window { lines += ["#EXTINF:\(index == longer ? 3 : 1).000,", "\(index).ts"] }
        if case .finished = lock.withLock({ ending }) { lines.append("#EXT-X-ENDLIST") }
        return lines.joined(separator: "\n") + "\n"
    }
}
#endif
