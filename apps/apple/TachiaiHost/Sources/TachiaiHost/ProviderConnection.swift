import Foundation
import Observation
import TachiaiCore

/// The routes a provider instance uses, in the order they are tried, saved as
/// they are changed (the routes of Android's `ProviderPreferencesController`).
@MainActor
@Observable
public final class ProviderConnection {
    public struct Row: Equatable, Identifiable, Sendable {
        public let id: String
        public let title: String
        /// Its saved route is gone.
        public let missing: Bool
    }

    public private(set) var saving = false
    /// The last change could not be saved.
    public private(set) var failed = false
    /// VoiceOver's name for Add route.
    public private(set) var addLabel = ""
    private var routes: [RouteRef] = []
    private var previous: [RouteRef] = []
    private var saved: [RouteSummary] = []

    /// A change began that is not what is saved.
    @ObservationIgnored var changing: (() -> Void)?
    /// Every accepted change was saved, or could not be.
    @ObservationIgnored var settling: (() -> Void)?

    @ObservationIgnored private let instance: String
    @ObservationIgnored private let records: RecordStore
    @ObservationIgnored private var committed: [RouteRef] = []
    @ObservationIgnored private var pending = 0
    @ObservationIgnored private var last: Task<Void, Never>?
    /// The routes that could not be saved.
    @ObservationIgnored private var unsaved: [RouteRef]?

    init(instance: String, records: RecordStore) {
        self.instance = instance
        self.records = records
    }

    /// The page read the setup and the saved routes.
    func read(_ instance: ProviderInstance, _ saved: [RouteSummary]) {
        self.saved = saved
        previous = instance.previousRoutes
        addLabel = settingsText(line: .addServiceRoute(service: serviceTitle(service: instance.service) ?? "")).render()
        guard pending == 0 else { return }
        committed = instance.routes
        routes = instance.routes
    }

    public var rows: [Row] {
        routes.map { route in
            let missing = if case .saved(let id, _) = route { !saved.contains { $0.id == id } } else { false }
            return Row(id: Self.id(route), title: title(route), missing: missing)
        }
    }

    /// The routes that can be added.
    public var choices: [Row] {
        offered.map { Row(id: Self.id($0), title: title($0), missing: false) }
    }

    /// The limit is the model's.
    public var canAdd: Bool { routes.count < Int(modelLimits().maxProviderRoutes) }

    public var help: String {
        let help = settingsText(line: .connectionHelp).render()
        guard routes.isEmpty, !previous.isEmpty else { return help }
        return help + " " + settingsText(line: .earlierRoutes(routes: previous.map(title).joined(separator: ", "))).render()
    }

    // MARK: Changes

    public func add(_ id: String) {
        guard canAdd, let route = offered.first(where: { Self.id($0) == id }) else { return }
        change(routes + [route])
    }

    public func remove(_ id: String) { change(routes.filter { Self.id($0) != id }) }

    public func move(_ id: String, by steps: Int) {
        guard let from = routes.firstIndex(where: { Self.id($0) == id }), routes.indices.contains(from + steps) else { return }
        var moved = routes
        moved.insert(moved.remove(at: from), at: from + steps)
        change(moved)
    }

    public func retry() { if failed, let unsaved { change(unsaved) } }

    /// Gives up the change that could not be saved.
    public func discard() {
        failed = false
        unsaved = nil
    }

    /// Waits for every accepted change.
    public func settled() async { while let last, pending > 0 { await last.value } }

    private func change(_ new: [RouteRef]) {
        guard new != routes || failed else { return }
        pending += 1
        saving = true
        failed = false
        unsaved = nil
        routes = new
        if new != committed { changing?() }
        last = Task { [last, instance, records] in
            await last?.value
            let changed = try? await records.changeProviders {
                (try providerRegistrySetRoutes(registry: $0, id: instance, routes: new), ())
            }
            if let saved = changed?.registry.instances.first(where: { $0.id == instance }) {
                committed = saved.routes
                previous = saved.previousRoutes
            }
            pending -= 1
            guard pending == 0 else { return }
            routes = committed
            failed = changed == nil
            unsaved = failed ? new : nil
            saving = false
            settling?()
        }
    }

    // MARK: Routes

    private var offered: [RouteRef] {
        let all = [RouteRef.system] + saved.map { RouteRef.saved(route: $0.id, nameSnapshot: $0.name) }
        return all.filter { offer in !routes.contains { Self.id($0) == Self.id(offer) } }
    }

    private func title(_ route: RouteRef) -> String {
        guard case .saved(let id, let snapshot) = route else { return settingsText(line: .systemNetwork).render() }
        return routeDisplayName(choice: .saved(routeId: id), savedName: saved.first { $0.id == id }?.name ?? snapshot)
    }

    /// A saved route's own ID is a UUID.
    private static func id(_ route: RouteRef) -> String {
        if case .saved(let id, _) = route { id } else { "system" }
    }
}
