#if DEBUG && canImport(AVFoundation)
import AVFoundation
@preconcurrency import Darwin
import os
import TachiaiCore

/// The measurements of #1624: AVPlayer on the repository's own live clip,
/// straight from a stand-in for Twitch and through the gateway. It shows and
/// logs numbers only. The clip is silent.
@MainActor
public final class GatewayTrial {
    /// What can be measured, in order. `long` takes seven minutes and
    /// `suspend` waits for the app to be left and opened again.
    public static let all = [
        "direct", "window", "far", "latency", "memory", "pause", "breaks", "listener", "quality", "long", "suspend",
    ]

    public let player = AVPlayer()
    public private(set) var lines: [String] = []
    public private(set) var done = false
    public var changed: (() -> Void)?

    private let media: URL
    private let report: URL?
    private let logger = Logger(subsystem: "net.fstab.tachiai.gateway-trial", category: "trial")
    private let began = Date()
    private let requests = URLSession(configuration: .ephemeral)
    private var origin: TrialOrigin!
    private var gateway: LiveGateway?
    /// The stand-in's own address, for AVPlayer without the gateway.
    private var source: URL!
    /// The gateway's own addresses: its entry, then each quality's playlist.
    private var entry: URL!
    private var playlists: [URL] = []
    /// A distance behind live to report instead of the player's.
    private var held: Int64?
    private var stalls = 0
    private let asked = Asked()

    /// `media` holds the clip; `report` is a file for the numbers, if wanted.
    public init(media: URL, report: URL? = nil) {
        self.media = media
        self.report = report
        player.volume = 0
        player.allowsExternalPlayback = false
        if let report { try? Data().write(to: report) }
        _ = NotificationCenter.default.addObserver(
            forName: AVPlayerItem.playbackStalledNotification, object: nil, queue: .main
        ) { [weak self] _ in MainActor.assumeIsolated { self?.stalls += 1 } }
    }

    public func note(_ text: String) {
        let line = String(format: "%6.1f ", Date().timeIntervalSince(began)) + text
        lines.append(line)
        print("GATEWAY \(line)")
        logger.notice("\(line, privacy: .public)")
        if let report, let file = try? FileHandle(forWritingTo: report) {
            _ = try? file.seekToEnd()
            try? file.write(contentsOf: Data((line + "\n").utf8))
            try? file.close()
        }
        changed?()
    }

    public func run(_ names: [String]) async {
        for name in names {
            note("== \(name)")
            do {
                switch name {
                case "direct": try await direct()
                case "window": try await window()
                case "far": try await far()
                case "latency": try await latency()
                case "memory": try await memory()
                case "pause": try await pause()
                case "breaks": try await breaks()
                case "listener": try await listener()
                case "quality": try await quality()
                case "long": try await long()
                case "suspend": try await suspend()
                default: note("unknown")
                }
            } catch {
                note("FAILED \(type(of: error)) \((error as NSError).code)")
            }
            noteErrors()
            unload()
        }
        noteWritten()
        note("== done")
        done = true
        changed?()
    }

    // MARK: Setting up

    /// Starts the stand-in and the gateway. With `primed`, the gateway has
    /// been recording one quality of a stream for that many seconds, which
    /// takes seconds here because the stream's clock is stepped.
    private func setUp(
        _ setup: TrialOrigin.Setup = .init(), options: LiveGateway.Options = .init(), primed: Double = 0,
        quality: String = "480p", held: Int64? = nil
    ) async throws {
        unload()
        self.held = held
        origin = try TrialOrigin(media: media, setup: setup, age: max(primed, 60))
        source = try await origin.start()
        var options = options
        options.asked = { [asked] address, held in asked.add(address, held) }
        let gateway = LiveGateway(.clip(source), options: options)
        self.gateway = gateway
        entry = try await gateway.start()
        gateway.setBehindLive(ms: held ?? 0)
        let master = try await text(entry)
        playlists = hlsPlaylistReferences(text: master)?.references.compactMap(URL.init(string:)) ?? []
        guard primed > 0, let chosen = origin.qualities.firstIndex(where: { $0.name == quality }) else { return }
        try await record(from: TrialOrigin.window, playlists[chosen])
        origin.run()
        note("primed \(quality): \(history)")
    }

    /// Refreshes one playlist while the stream is stepped up to its clock.
    private func record(from first: Int, _ playlist: URL) async throws {
        let start = Date()
        var complete = first
        while complete < origin.due {
            complete = min(complete + 4, origin.due)
            origin.step(to: complete)
            _ = try await text(playlist)
            while gateway?.idle == false { try await Task.sleep(for: .milliseconds(4)) }
        }
        note("stepped \(complete - first) segments in \(Self.shown(Date().timeIntervalSince(start))) s")
    }

    private func text(_ address: URL) async throws -> String {
        let (body, answer) = try await requests.data(from: address)
        guard (answer as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return String(decoding: body, as: UTF8.self)
    }

    private func load(_ address: URL, offset: Double = Double(twitchLiveTargetOffsetMs()) / 1000, peak: Double = 0, ahead: Double = 0) {
        let item = AVPlayerItem(url: address)
        // As `AVFeedPlayer` sets a live feed.
        item.automaticallyPreservesTimeOffsetFromLive = false
        item.configuredTimeOffsetFromLive = CMTime(seconds: offset, preferredTimescale: 1000)
        item.preferredPeakBitRate = peak
        item.preferredForwardBufferDuration = ahead
        stalls = 0
        player.replaceCurrentItem(with: item)
    }

    private func unload() {
        player.pause()
        player.replaceCurrentItem(with: nil)
        gateway?.close()
        gateway = nil
        origin?.stop()
        origin = nil
        held = nil
    }

    // MARK: Reading

    private static func shown(_ value: Double?) -> String { value.map { String(format: "%.1f", $0) } ?? "-" }
    private static func megabytes(_ bytes: Int) -> String { String(format: "%.0f MB", Double(bytes) / 1_048_576) }

    private var range: CMTimeRange? { player.currentItem?.seekableTimeRanges.last?.timeRangeValue }
    private var time: Double { player.currentTime().seconds }
    private var behind: Double? { player.currentItem?.currentDate().map { Date().timeIntervalSince($0) } }

    private var history: String {
        guard let read = gateway?.read else { return "no gateway" }
        let refresh = read.refresh
        return "listed \(refresh.map { Int($0.providerSegments + $0.retained) } ?? 0) segments, "
            + "\(refresh.map { Int($0.retainedMs) / 1000 } ?? 0) s beyond the provider's, stop "
            + "\(refresh.map { "\($0.stop)" } ?? "-"), held \(read.cache.cached) = "
            + "\(Self.megabytes(Int(read.cache.storedBytes))), span \(read.spanMs / 1000) s"
    }

    private var counts: String {
        guard let count = gateway?.read.counts else { return "no gateway" }
        return "playlists \(count.playlists), segments from memory \(count.fromMemory), fetched \(count.fetched), "
            + "joined \(count.joined), recorded \(count.recorded), failed \(count.failed), abandoned \(count.abandoned), refused \(count.refused), "
            + "slowest rewrite \(Self.shown(count.slowestRewriteMs)) ms"
    }

    private var reading: String {
        guard let item = player.currentItem else { return "no item" }
        let control = switch player.timeControlStatus {
        case .paused: "paused"
        case .playing: "playing"
        default: "waiting"
        }
        let status = switch item.status {
        case .readyToPlay: control
        case .failed: "failed \((item.error as NSError?)?.code ?? 0)"
        default: "loading"
        }
        let ahead = item.loadedTimeRanges.map(\.timeRangeValue).first { $0.containsTime(item.currentTime()) }
            .map { ($0.end - item.currentTime()).seconds }
        let event = item.accessLog()?.events.last
        func megabits(_ value: Double?) -> String {
            value.map { $0 > 0 ? String(format: "%.2f", $0 / 1_000_000) : "-" } ?? "-"
        }
        return "\(status) at \(Self.shown(time)) of \(Self.shown(range?.start.seconds))-\(Self.shown(range?.end.seconds))"
            + " (\(Self.shown(range?.duration.seconds)) s), behind \(Self.shown(behind)), ahead \(Self.shown(ahead)), "
            + "\(Int(item.presentationSize.width))x\(Int(item.presentationSize.height)), variant "
            + "\(megabits(event?.indicatedBitrate)) observed \(megabits(event?.observedBitrate)) Mb/s, stalls \(stalls)"
    }

    /// The app's memory as iOS counts it against its limit.
    private static var footprint: Int {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return result == KERN_SUCCESS ? Int(info.phys_footprint) : 0
    }

    private func noteMemory(_ what: String) {
        #if os(iOS)
        let left = Self.megabytes(os_proc_available_memory())
        #else
        let left = "-"
        #endif
        note("memory \(what): app \(Self.megabytes(Self.footprint)), left before the limit \(left)")
    }

    /// Files the app's container gained, to show that no media is in them.
    private func noteWritten() {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey, .isRegularFileKey]
        let files = FileManager.default.enumerator(
            at: URL(filePath: NSHomeDirectory()), includingPropertiesForKeys: keys)
        var found: [(String, Int)] = []
        while let file = files?.nextObject() as? URL {
            guard let values = try? file.resourceValues(forKeys: Set(keys)), values.isRegularFile == true,
                let changed = values.contentModificationDate, changed > began
            else { continue }
            found.append((file.lastPathComponent, values.fileSize ?? 0))
        }
        let largest = found.max { $0.1 < $1.1 }
        note("files changed \(found.count), \(found.map(\.1).reduce(0, +)) bytes, largest "
            + "\(largest.map { "\($0.0) \($0.1)" } ?? "none")")
    }

    private func noteErrors() {
        note("errors \(player.currentItem?.errorLog()?.events.map { "\($0.errorStatusCode)" }.joined(separator: ",") ?? "none")")
    }

    // MARK: Driving

    /// Plays on for a while, noting the reading, time spent waiting, and any
    /// jump of the stream's clock.
    private func watch(_ what: String, _ seconds: Double, every: Double? = nil) async throws {
        let start = Date()
        var next = every ?? seconds
        var waited = 0.0
        var jumps: [String] = []
        var sizes: [Int] = []
        var last: (wall: Date, media: Date)?
        while Date().timeIntervalSince(start) < seconds {
            try await Task.sleep(for: .milliseconds(100))
            let now = Date()
            let playing = player.timeControlStatus == .playing
            if player.timeControlStatus == .waitingToPlayAtSpecifiedRate { waited += 0.1 }
            if let media = player.currentItem?.currentDate() {
                if playing, let last {
                    let moved = media.timeIntervalSince(last.media) - now.timeIntervalSince(last.wall)
                    if abs(moved) > 0.5 { jumps.append("\(Self.shown(moved))@\(Self.shown(now.timeIntervalSince(start)))") }
                }
                last = playing ? (now, media) : nil
            }
            let height = Int(player.currentItem?.presentationSize.height ?? 0)
            if height != 0, height != sizes.last { sizes.append(height) }
            gateway?.setBehindLive(ms: held ?? Int64(max(0, behind ?? 0) * 1000))
            if now.timeIntervalSince(start) >= next {
                note("\(what) +\(Self.shown(now.timeIntervalSince(start))): \(reading)")
                next += every ?? seconds
            }
        }
        note("\(what): waited \(Self.shown(waited)) s, clock jumps \(jumps), heights \(sizes)")
    }

    private func until(_ what: String, _ seconds: Double = 20, _ condition: () -> Bool) async throws {
        let start = Date()
        while !condition() {
            guard Date().timeIntervalSince(start) < seconds, player.currentItem?.status != .failed else {
                note("\(what) NOT reached: \(reading)")
                noteErrors()
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        note("\(what) after \(Self.shown(Date().timeIntervalSince(start))) s")
    }

    private func play() async throws {
        player.play()
        try await until("playing") { player.timeControlStatus == .playing && time > 0 }
    }

    private func seek(_ what: String, to target: Double) async throws {
        let start = Date()
        let dated = player.currentItem?.currentDate()?.addingTimeInterval(target - time)
        let finished = await player.seek(
            to: CMTime(seconds: target, preferredTimescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
        let landed = Date().timeIntervalSince(start)
        let off = dated.flatMap { player.currentItem?.currentDate()?.timeIntervalSince($0) }
        let at = time
        try await until("\(what): to \(Self.shown(target)), seek \(finished ? "done" : "dropped") in \(Self.shown(landed)) s at \(Self.shown(at)), clock off by "
            + "\(Self.shown(off)) s; playing") { player.timeControlStatus == .playing }
    }

    // MARK: Measurements

    /// AVPlayer on the provider's playlist, as the app plays Twitch today.
    private func direct() async throws {
        try await setUp()
        load(source)
        try await play()
        try await watch("direct", 8)
    }

    /// The longer window: what AVPlayer reports, and playing at its far end.
    private func window() async throws {
        try await setUp(primed: 400, held: 360_000)
        load(entry)
        try await play()
        try await watch("live", 6)
        note(history)
        try await seek("far end", to: (range?.start.seconds ?? 0) + 2)
        try await watch("far end", 12, every: 4)
        try await seek("middle", to: ((range?.start.seconds ?? 0) + (range?.end.seconds ?? 0)) / 2)
        try await watch("middle", 4)
        try await seek("live again", to: range?.end.seconds ?? 0)
        try await watch("live again", 4)
        note(counts)
        // What the core's rule keeps for a feed that plays at live.
        held = nil
        try await watch("near live by the core's rule", 14)
        note(history)
    }

    /// Whether a seek to the oldest points lands, where the history was
    /// recorded in another quality and where it was not.
    private func far() async throws {
        for quality in ["480p", "1080p"] {
            try await setUp(primed: 400, quality: quality, held: 360_000)
            load(entry)
            try await play()
            try await watch("live", 4)
            for margin in [2.0, 6, 20] {
                _ = asked.take()
                try await seek("\(margin) s inside", to: (range?.start.seconds ?? 0) + margin)
                try await watch("\(quality) recorded, \(margin) s inside", 4)
                note("asked for \(asked.take().prefix(8))")
                try await seek("live again", to: range?.end.seconds ?? 0)
                try await watch("live again", 2)
            }
        }
    }

    /// How far behind live it plays, by target duration, hints and offset.
    private func latency() async throws {
        for (target, hints, offset) in [(6, false, 6.0), (6, true, 6), (2, false, 6), (2, true, 6), (2, true, 10)] {
            try await setUp(.init(targetDuration: target, hints: hints), options: .init(hints: hints))
            // Enough for the best quality, with little to spare.
            origin.limit(9_000_000)
            load(entry, offset: offset)
            try await play()
            try await watch("target duration \(target) s, hints \(hints), asked \(offset) s", 14)
        }
    }

    /// Six minutes at a high bitrate, and what the 256 MB limit leaves of it.
    private func memory() async throws {
        for best in [5_000_000, 8_000_000] {
            noteMemory("before")
            try await setUp(.init(best: best), primed: 400, quality: "1080p", held: 360_000)
            noteMemory("with \(best / 1_000_000) Mb/s recorded")
            load(entry)
            try await play()
            try await seek("far end", to: (range?.start.seconds ?? 0) + 2)
            try await watch("far end", 6)
            note(history)
            noteMemory("playing")
            unload()
            try await Task.sleep(for: .seconds(1))
            noteMemory("after closing")
        }
    }

    /// A pause past the provider's window, then one past the whole buffer.
    private func pause() async throws {
        try await setUp(primed: 150)
        load(playlists[2])
        try await play()
        try await watch("live", 5)
        player.pause()
        let asked = gateway?.read.counts.playlists ?? 0
        try await watch("paused", 45, every: 15)
        note("playlists asked for while paused: \((gateway?.read.counts.playlists ?? 0) - asked); \(history)")
        try await play()
        try await watch("resumed", 5)
        player.pause()
        let from = origin.due
        origin.step(to: from)
        origin.age(by: 420)
        try await record(from: from, playlists[2])
        origin.run()
        note("420 s passed while paused; \(history)")
        try await watch("paused past the buffer", 8)
        player.play()
        try await watch("resumed past the buffer", 8, every: 2)
        if let range, time < range.start.seconds || player.timeControlStatus != .playing {
            try await seek("oldest point", to: range.start.seconds + 5)
            try await watch("from the oldest point", 4)
        }
    }

    /// Advertisement breaks: in the history, at live, and leaving the window.
    private func breaks() async throws {
        // Complete segments when the player starts: 200.
        try await setUp(
            .init(breaks: [8..<12, 170..<174, 198..<202]), primed: 400, quality: "1080p", held: 360_000)
        load(playlists[0])
        try await play()
        try await watch("live, into a break", 16, every: 8)
        try await seek("before a recorded break", to: (range?.end.seconds ?? 0) - 64)
        try await watch("over a recorded break", 22, every: 11)
        try await seek("oldest point", to: (range?.start.seconds ?? 0) + 2)
        try await watch("while a break leaves the window", 10)
        note("\(history); discontinuity sequence \(gateway?.read.refresh?.discontinuitySequence ?? -1)")
    }

    /// The listener dies, as it may while the app is suspended.
    private func listener() async throws {
        try await setUp(primed: 150)
        load(entry)
        try await play()
        try await watch("live", 4)
        gateway?.dropListener()
        try await watch("no listener", 6)
        try await gateway?.restartListener()
        try await watch("listener back on its port", 12, every: 6)
        gateway?.dropListener()
        try await watch("no listener", 45, every: 15)
        try await gateway?.restartListener()
        let date = player.currentItem?.currentDate()
        try await watch("listener back on its port", 8)
        noteErrors()
        // A new item on the same gateway still has the history.
        load(entry)
        try await until("a new item ready") { player.currentItem?.status == .readyToPlay && range != nil }
        if let date {
            let found = await player.seek(to: date)
            note("sought the date it stopped at: \(found)")
        }
        try await play()
        try await watch("a new item", 6)
    }

    /// The segments asked for since they were last read, as a quality and a
    /// number, with `*` for one held in memory.
    private final class Asked: @unchecked Sendable {
        private let lock = NSLock()
        private var names: [String] = []
        func add(_ address: URL, _ held: Bool) {
            let name = address.deletingPathExtension().pathComponents.suffix(2).joined(separator: "/")
            lock.withLock { names.append(name + (held ? "*" : "")) }
        }
        func take() -> [String] {
            lock.withLock {
                defer { names = [] }
                return names
            }
        }
    }

    @MainActor private final class Mutable {
        var value: Bool
        init(_ value: Bool) { self.value = value }
    }

    private enum Arm: CaseIterable { case direct, gateway, short, limited }

    /// Which quality it picks over a 2.5 Mb/s connection, which carries 480p.
    private func quality() async throws {
        for arm in Arm.allCases {
            try await setUp(primed: 300, held: 360_000)
            origin.limit(2_500_000)
            switch arm {
            case .direct: load(source)
            case .gateway: load(entry)
            // Little is loaded ahead, so it goes on asking for held segments.
            case .short: load(entry, ahead: 20)
            case .limited: load(entry, peak: 1_600_000)
            }
            try await play()
            try await watch("\(arm), live", 10)
            guard arm != .direct else { continue }
            try await seek("\(arm), 200 s back", to: (range?.end.seconds ?? 0) - 200)
            try await watch("\(arm), 200 s back", 16, every: 4)
            try await seek("\(arm), live", to: range?.end.seconds ?? 0)
            try await watch("\(arm), live again", 24, every: 8)
            note("\(counts); asked for last \(asked.take().suffix(12))")
        }
    }

    /// The real thing in real time: hold a feed for six minutes, then play on.
    private func long() async throws {
        try await setUp(.init(best: 5_000_000))
        load(playlists[0])
        try await play()
        try await watch("live", 20)
        noteMemory("at live")
        player.pause()
        let date = player.currentItem?.currentDate()
        try await watch("held", 350, every: 50)
        note(history)
        noteMemory("after the hold")
        try await play()
        let moved = date.flatMap { player.currentItem?.currentDate()?.timeIntervalSince($0) }
        note("resumed \(Self.shown(moved)) s from where it was held")
        try await watch("six minutes behind", 20, every: 10)
        note(history)
        note(counts)
    }

    /// The app is left, suspended and opened again while a feed plays.
    private func suspend() async throws {
        try await setUp(primed: 150)
        load(entry)
        try await play()
        try await watch("live", 4)
        note("READY to be left")
        let opened = Mutable(false)
        let told = [("UIApplicationDidEnterBackgroundNotification", false), ("UIApplicationWillEnterForegroundNotification", true)]
            .map { name, back in
                NotificationCenter.default.addObserver(forName: .init(name), object: nil, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated {
                        self?.note(back ? "opened again" : "left")
                        opened.value = back
                    }
                }
            }
        defer { told.forEach { NotificationCenter.default.removeObserver($0) } }
        var last = Date()
        var gap = 0.0
        let end = Date().addingTimeInterval(180)
        while !opened.value, Date() < end {
            try await Task.sleep(for: .milliseconds(200))
            gap = max(gap, Date().timeIntervalSince(last))
            last = Date()
        }
        note("not running for \(Self.shown(gap)) s; listener \(gateway?.listenerState ?? "-"); \(reading)")
        do {
            _ = try await text(entry)
            note("the listener answers")
        } catch {
            note("the listener does not answer: \((error as NSError).code); restarting it")
            try await gateway?.restartListener()
            _ = try await text(entry)
            note("it answers again")
        }
        note(history)
        player.play()
        try await watch("opened again", 14, every: 2)
        note(history)
    }
}
#endif
