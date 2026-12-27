import Foundation
import TachiaiCore

/// The saved routes: the shared model's inventory in its encrypted record
/// (Android's `ConnectionProfileStore`). Its rules, such as the names and how
/// many routes there may be, are the model's.
struct SavedRoutes: Sendable {
    /// The kinds the native bridge runs here. Importing another is refused, and
    /// a stored route of another stays in the record and out of the lists.
    static let kinds: [RouteKind] = [.wireguard, .httpConnect, .socks5]

    let records: RecordStore

    /// The route a new configuration describes, which is not saved yet.
    static func admit(_ configuration: Data) throws -> ParsedRoute {
        try admitRouteImport(bytes: configuration, offered: kinds)
    }

    /// Why `admit` refused a configuration. One of a kind this app does not run
    /// is told apart from a faulty one, however it was imported.
    static func refusal(_ error: any Error, of configuration: Data, on platform: RouteTextPlatform) -> Text {
        guard case RouteImportError.Refused(let category, let detail) = error else { return routeImportUnreadableText() }
        return routeImportKindRefusalText(bytes: configuration, offered: kinds, platform: platform)
            ?? routeImportFailureText(category: category, detail: detail, offered: kinds)
    }

    func list() async throws -> [RouteSummary] {
        Self.shown(try await inventory())
    }

    /// One saved route with its keys and credentials, to start it.
    func route(_ id: String) async throws -> ParsedRoute {
        try routeInventoryRoute(inventory: try await inventory(), id: id)
    }

    /// Everything saved, kinds this app does not run included.
    func inventory() async throws -> RouteInventory { try Self.inventory(try await records.read(.routeInventory)) }

    /// Saves `route` after the others and returns the list.
    func add(_ name: String, _ route: ParsedRoute) async throws -> [RouteSummary] {
        try await change {
            try routeInventoryAdd(inventory: $0, id: UUID().uuidString.lowercased(), name: name, route: route)
        }
    }

    /// Deletes one route and returns the list.
    func remove(_ id: String) async throws -> [RouteSummary] {
        try await change { try routeInventoryRemove(inventory: $0, id: id) }
    }

    private func change(_ change: @escaping @Sendable (RouteInventory) throws -> RouteInventory) async throws -> [RouteSummary] {
        try await records.update(.routeInventory) { stored in
            let changed = try change(Self.inventory(stored.get()))
            return (try routeInventoryToStorageBytes(inventory: changed), Self.shown(changed))
        }
    }

    private static func inventory(_ stored: Data?) throws -> RouteInventory {
        guard let stored else { return routeInventoryEmpty() }
        return try routeInventoryFromStorageBytes(bytes: stored)
    }

    private static func shown(_ inventory: RouteInventory) -> [RouteSummary] {
        routeInventorySummaries(inventory: inventory).filter { kinds.contains($0.kind) }
    }
}
