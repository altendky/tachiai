#if DEBUG && os(iOS)
@preconcurrency import Routebridge
import SwiftUI
import TachiaiCore
import TachiaiHost

/// Checks a WireGuard route across a suspension of the app (#1640), shown
/// instead of the streams screen when the app is launched with
/// `-route-resume-trial <trips>`. The route's peer runs inside the app and
/// forwards nothing. It dims the screen while it runs, asks to be left with
/// "LEAVE NOW", and writes states, counts and times to
/// `Documents/route-resume-trial.txt`, whose last line is "finished".
struct RouteResumeTrialScreen: View {
    private static let trips = UserDefaults.standard.integer(forKey: "route-resume-trial")
    static var asked: Bool { trips > 0 }

    @State private var trial = RouteResumeTrial(report: .documentsDirectory.appending(path: "route-resume-trial.txt"))
    /// The user's brightness, while the screen is dimmed.
    @State private var brightness: CGFloat?
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ScrollView {
            Text(trial.lines.joined(separator: "\n"))
                .font(.system(size: 8, design: .monospaced))
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(4)
        .task {
            UIApplication.shared.isIdleTimerDisabled = true
            defer { UIApplication.shared.isIdleTimerDisabled = false }
            await trial.run(trips: Self.trips)
        }
        .onChange(of: phase == .background, initial: true) { _, away in trial.away = away }
        .onChange(of: phase == .active && !trial.done, initial: true) { _, dims in dim(dims) }
    }

    private func dim(_ dims: Bool) {
        if dims {
            if brightness == nil { brightness = UIScreen.main.brightness }
            UIScreen.main.brightness = 0.05
        } else if let before = brightness {
            UIScreen.main.brightness = before
            brightness = nil
        }
    }
}

@MainActor
@Observable
private final class RouteResumeTrial {
    /// What becomes of the route as the app leaves and returns.
    private enum Case: String, CaseIterable {
        /// Nothing is closed, which shows what iOS itself does to it.
        case untouched
        /// A request's route is still open, as the app's owner handles it.
        case held
        /// No route is open, as the app's owner handles it.
        case idle
    }

    private struct Stopped: Error { let why: String }

    private(set) var lines: [String] = []
    private(set) var done = false
    @ObservationIgnored var away = false

    @ObservationIgnored private let report: URL
    @ObservationIgnored private let began = ContinuousClock.now
    @ObservationIgnored private var failures = 0

    init(report: URL) { self.report = report }

    func run(trips: Int) async {
        line("started")
        for trip in 1...trips {
            for name in Case.allCases {
                do { try await cross(name, trip) } catch {
                    failures += 1
                    line("\(name.rawValue) \(trip): STOPPED \((error as? Stopped)?.why ?? "by an error")")
                }
            }
        }
        line("RESULT \(failures == 0 ? "passed" : "\(failures) failed")")
        done = true
        line("finished")
    }

    private func cross(_ name: Case, _ trip: Int) async throws {
        guard let peer = ResumepeerStartPeer(nil) else { throw Stopped(why: "no peer") }
        defer { peer.close() }
        let route = try admitRouteImport(bytes: Data(peer.revealProfile().utf8), offered: [.wireguard])
        let owner = RouteEngineOwner(bridge: NativeRoutes())
        let first = try await owner.open(route, for: .playback)
        let session = try self.session(first)
        defer { session.invalidateAndCancel() }
        let prefix = "\(name.rawValue) \(trip):"
        let before = await ask(session, peer)
        line("\(prefix) before: \(before.text)")
        guard before.answered else {
            try? await first.close()
            throw Stopped(why: "no answer before leaving")
        }
        if name == .idle { try? await first.close() }

        line("LEAVE NOW")
        try await wait(until: true)
        // As StreamsScreen does it.
        if name != .untouched { await owner.closeIdle() }
        let left = Date.now
        // Ticks stop while iOS suspends the app.
        var last = Date.now, longest = 0.0
        while away {
            try? await Task.sleep(for: .milliseconds(200))
            longest = max(longest, Date.now.timeIntervalSince(last))
            last = .now
        }
        // The peer is not what is checked: its own socket is opened again.
        var peerBack = true
        do { try peer.restart() } catch { peerBack = false }
        line(
            "\(prefix) away \(seconds(Date.now.timeIntervalSince(left))), suspended \(seconds(longest)), "
                + "peer \(peerBack ? "back" : "NOT back")")
        if longest < 5 { line("\(prefix) NOT SUSPENDED: this trip shows nothing") }
        guard peerBack else {
            try? await first.close()
            throw Stopped(why: "the peer did not restart")
        }

        if name == .untouched {
            line("\(prefix) same session: \(await ask(session, peer).text)")
            let fresh = try self.session(first)
            line("\(prefix) new session, same listener: \(await ask(fresh, peer).text)")
            fresh.invalidateAndCancel()
            do {
                let second = try await owner.open(route, for: .playback)
                let other = try self.session(second)
                line("\(prefix) new listener, same engine: \(await ask(other, peer).text)")
                other.invalidateAndCancel()
                try await second.close()
            } catch { line("\(prefix) new listener, same engine: did not start") }
            try? await first.close()
            await owner.closeAll()
            return
        }

        await owner.closeAll()
        if name == .held {
            let old = await ask(session, peer)
            check(!old.answered && old.reached == 0, "\(prefix) the held route is closed: \(old.text)")
            try? await first.close()
        }
        let again = try await owner.open(route, for: .playback)
        let next = try self.session(again)
        let after = await ask(next, peer)
        check(after.answered && after.reached == 1, "\(prefix) a new route: \(after.text)")
        next.invalidateAndCancel()
        try? await again.close()
        let closed = await ask(try self.session(again, closed: true), peer)
        check(!closed.answered && closed.reached == 0, "\(prefix) once closed: \(closed.text)")
        await owner.closeAll()
    }

    // MARK: Requests

    private struct Answer {
        let answered: Bool
        let code: Int
        let time: Double
        /// How many requests the peer answered for it.
        let reached: Int64
        var text: String {
            "\(answered ? "answered" : "failed \(code)") after \(String(format: "%.2f", time)) s, reached the peer \(reached)"
        }
    }

    /// The sessions' proxies, kept to show that a closed route's gives nothing.
    @ObservationIgnored private var proxies: [ObjectIdentifier: URLSessionConfiguration] = [:]

    private func session(_ route: OpenRoute, closed: Bool = false) throws -> URLSession {
        let configuration: URLSessionConfiguration
        if closed, let kept = proxies.removeValue(forKey: ObjectIdentifier(route)) {
            configuration = kept
        } else {
            configuration = .ephemeral
            configuration.proxyConfigurations = [try route.proxy()]
            configuration.timeoutIntervalForRequest = 20
            configuration.timeoutIntervalForResource = 20
            proxies[ObjectIdentifier(route)] = configuration
        }
        return URLSession(configuration: configuration)
    }

    /// Asks the peer's web server, in plain HTTP since it has no certificate.
    private func ask(_ session: URLSession, _ peer: ResumepeerPeer) async -> Answer {
        let began = Date.now, reached = peer.answered()
        var answered = false, code = 0
        do {
            let (body, _) = try await session.data(from: URL(string: "http://\(ResumepeerHost):443/")!)
            answered = body == Data("ok".utf8)
        } catch { code = (error as? URLError)?.code.rawValue ?? -1 }
        return Answer(
            answered: answered, code: code, time: Date.now.timeIntervalSince(began), reached: peer.answered() - reached)
    }

    // MARK: The report

    private func wait(until away: Bool) async throws {
        let end = ContinuousClock.now + .seconds(120)
        while self.away != away {
            guard ContinuousClock.now < end else { throw Stopped(why: "nobody left the app") }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    private func check(_ passed: Bool, _ text: String) {
        if !passed { failures += 1 }
        line("\(passed ? "ok" : "FAILED") \(text)")
    }

    private func seconds(_ time: Double) -> String { "\(Int(time.rounded())) s" }

    private func line(_ text: String) {
        lines.append("t=\(Int((ContinuousClock.now - began) / .seconds(1))) \(text)")
        try? Data((lines.joined(separator: "\n") + "\n").utf8).write(to: report)
    }
}
#endif
