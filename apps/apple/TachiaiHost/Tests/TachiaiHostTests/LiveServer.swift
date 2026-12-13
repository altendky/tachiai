#if canImport(Network)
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
/// window that moves on each second.
final class LiveServer: @unchecked Sendable {
    /// How many segments the window holds.
    static let window = 15
    private let segments: [Data]
    private let queue = DispatchQueue(label: "live-server")
    private let listener: NWListener
    private let began = Date()

    init() throws {
        let media = try Data(contentsOf: TestMedia.directory.appending(path: "live.mpegts"))
        let playlist = try String(contentsOf: TestMedia.directory.appending(path: "live.m3u8"), encoding: .utf8)
        segments = playlist.split(separator: "\n").compactMap { line in
            guard let range = line.split(separator: ":").last, line.hasPrefix("#EXT-X-BYTERANGE:") else { return nil }
            let parts = range.split(separator: "@").compactMap { Int($0) }
            return media.subdata(in: parts[1]..<parts[0] + parts[1])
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

    func stop() { listener.cancel() }

    /// When the newest segment ends.
    var newest: Date { began.addingTimeInterval(Double(first + Self.window)) }
    var oldest: Date { began.addingTimeInterval(Double(first)) }

    private var first: Int { min(Int(Date().timeIntervalSince(began)), segments.count - Self.window) }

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
        if path == "/live.m3u8" { return ok("application/vnd.apple.mpegurl", Data(playlist.utf8)) }
        if path == "/empty.m3u8" { return ok("application/vnd.apple.mpegurl", Data("nothing".utf8)) }
        if let index = Int(path.dropFirst().split(separator: ".")[0]), segments.indices.contains(index) {
            return ok("video/mp2t", segments[index])
        }
        let status = path == "/403.m3u8" ? "403 Forbidden" : "404 Not Found"
        return Data("HTTP/1.1 \(status)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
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
            "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:1", "#EXT-X-MEDIA-SEQUENCE:\(first)",
            "#EXT-X-PROGRAM-DATE-TIME:\(dates.string(from: began.addingTimeInterval(Double(first))))",
        ]
        for index in first..<first + Self.window { lines += ["#EXTINF:1.000,", "\(index).ts"] }
        return lines.joined(separator: "\n") + "\n"
    }
}
#endif
