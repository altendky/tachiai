import Foundation
import Observation
import TachiaiCore

/// The Routes page (Android's `ConnectionProfilesActivity`): importing a
/// route, saving it under a name, and the saved routes. It only saves; nothing
/// here connects.
@MainActor
@Observable
public final class RoutesModel {
    /// An imported route, which is not saved until it has a name.
    public struct Draft: Redacted, Sendable, Identifiable {
        /// Another for each import.
        public let id = UUID()
        let route: ParsedRoute
        /// What the preview shows; its keys and credentials stay hidden.
        public let details: String
    }

    /// A saved route.
    public struct Row: Equatable, Sendable, Identifiable {
        public let id: String
        public let name: String
        /// Its kind, endpoint and public key.
        public let details: String
        let kind: RouteKind
        /// Its name, kind and endpoint, as Send to another device lists it.
        public let sendDetails: String
    }

    public private(set) var rows: [Row] = []
    public private(set) var draft: Draft?
    /// A configuration is being read, or a change saved.
    public private(set) var busy = false
    public private(set) var message: String?

    /// Receive from another device and Send to another device (#2041).
    public let transfer: RouteTransferModel

    /// The device whose name and wording the page uses.
    @ObservationIgnored public var platform = RouteTextPlatform.iphone {
        didSet { transfer.platform = platform }
    }
    @ObservationIgnored private let saved: SavedRoutes
    @ObservationIgnored private let files: RouteFiles
    @ObservationIgnored private let importMs: Int64
    @ObservationIgnored private var shown = false
    /// Counts what the user did; an answer to anything earlier is dropped.
    @ObservationIgnored private var action = 0
    @ObservationIgnored private var importing: Task<Void, Never>?
    /// Numbers the reads and changes of the saved routes: the list shown is
    /// the latest one's.
    @ObservationIgnored private var listings = 0
    @ObservationIgnored private var listed = 0

    init(
        records: RecordStore, files: RouteFiles = .app, importMs: Int64 = nativeHostLimits().connectionImportMs
    ) {
        saved = SavedRoutes(records: records)
        self.files = files
        self.importMs = importMs
        transfer = RouteTransferModel(saved: saved, files: files, importMs: importMs)
        // The received text goes to the import preview exactly as Paste's does.
        transfer.received = { [weak self] in self?.enter($0) }
    }

    /// The page's words on this device.
    public func text(_ line: RouteSettingsLine) -> String { routeSettingsPlatformText(line: line, platform: platform).render() }

    /// What the page's help says, and the formats its entry field takes.
    public var help: String { routeImportPlatformHelpText(offered: SavedRoutes.kinds, platform: platform).render() }
    public var formats: String { routeImportLabelText(offered: SavedRoutes.kinds).render() }
    /// Whether the page offers Set up Proton and Set up Windscribe on this
    /// device (not on Apple TV, #2039).
    public var setupOffered: Bool { routeSetupOffered(platform: platform) }

    /// How long a configuration may be, in UTF-8 bytes.
    public var entryLimit: Int { Int(modelLimits().routeImportLimit) }

    // MARK: The page

    /// The app started. Copies of files an earlier launch left are deleted,
    /// once a file this launch was opened with has been read or given up.
    public func launched() async {
        try? await Task.sleep(for: .milliseconds(importMs))
        files.clearCopies()
    }

    /// The page opened, perhaps for a file that is already being read.
    public func opened() {
        guard !shown else { return }
        shown = true
        files.clearCopies()
        if !busy, draft == nil, message == nil { message = Self.line(.readyToImport) }
        refresh()
    }

    /// The page closed: an import that was not saved is gone.
    public func closed() {
        shown = false
        transfer.closePanel()
        discard()
        message = nil
    }

    // MARK: Importing

    /// Reads a file the user chose, or opened in the app.
    public func open(_ file: URL) {
        transfer.closePanel()
        files.expect(file)
        let own = load { [files] in try await files.read(file) }
        Task {
            try? await Task.sleep(for: .milliseconds(importMs))
            guard action == own, busy else { return }
            discard()
            message = Self.line(.fileImportTimedOut)
        }
    }

    /// The system could not hand over the chosen file.
    public func unreadable() {
        discard()
        message = routeImportUnreadableText().render()
    }

    /// Reads what the user entered.
    public func enter(_ configuration: String) {
        load { Data(configuration.utf8) }
    }

    /// Opens Receive from another device, or Send to another device.
    public func openTransfer(_ panel: RouteTransferPanel) {
        message = nil
        switch panel {
        case .receive: transfer.openReceive()
        case .send: transfer.openSend()
        }
    }

    public func discard() {
        action += 1
        importing?.cancel()
        importing = nil
        draft = nil
        busy = false
    }

    @discardableResult
    private func load(_ configuration: @escaping @Sendable () async throws -> Data) -> Int {
        discard()
        busy = true
        message = nil
        let own = action
        importing = Task {
            let result = await Self.admit(configuration, on: platform)
            guard action == own else { return }
            busy = false
            importing = nil
            switch result {
            case .success(let imported):
                draft = imported
                message = Self.line(.reviewBeforeSaving)
            case .failure(let refusal): message = refusal.text
            }
        }
        refresh()
        return own
    }

    private struct Refusal: Error { let text: String }

    private nonisolated static func admit(
        _ configuration: @Sendable () async throws -> Data, on platform: RouteTextPlatform
    ) async -> Result<Draft, Refusal> {
        guard let read = try? await configuration() else {
            return .failure(Refusal(text: routeImportUnreadableText().render()))
        }
        do {
            let route = try SavedRoutes.admit(read)
            return .success(Draft(route: route, details: details(parsedRouteInfo(route: route))))
        } catch {
            return .failure(Refusal(text: SavedRoutes.refusal(error, of: read, on: platform).render()))
        }
    }

    // MARK: The saved routes

    /// The preview's route can be saved under `name`.
    public func canSave(as name: String) -> Bool {
        !busy && textProblem(value: Self.trimmed(name), max: modelLimits().maxRouteName) == nil
    }

    /// Saves the preview's route.
    public func save(as name: String) {
        guard let draft, canSave(as: name) else { return }
        change(done: .saved, failed: .saveFailed) { [saved] in try await saved.add(Self.trimmed(name), draft.route) }
    }

    public func delete(_ id: String) {
        guard !busy else { return }
        change(done: .deleted, failed: .deleteFailed) { [saved] in try await saved.remove(id) }
    }

    private func change(
        done: RouteSettingsLine, failed: RouteSettingsLine, _ change: @escaping @Sendable () async throws -> [RouteSummary]
    ) {
        action += 1
        busy = true
        let own = action, number = number()
        Task {
            let list = try? await change()
            // The list is the saved one, also when the page has moved on.
            if let list { show(list, number) }
            guard action == own else { return }
            busy = false
            if list != nil, done == .saved { draft = nil }
            message = Self.line(list == nil ? failed : done)
        }
    }

    private func refresh() {
        let number = number()
        Task {
            do { show(try await saved.list(), number) } catch {
                if shown { message = Self.line(.savedRoutesUnreadable) }
            }
        }
    }

    private func number() -> Int {
        listings += 1
        return listings
    }

    private func show(_ list: [RouteSummary], _ number: Int) {
        guard number > listed else { return }
        listed = number
        rows = list.map {
            Row(
                id: $0.id, name: $0.name, details: Self.details($0), kind: $0.kind,
                sendDetails: Self.lines(["\($0.name) · \(routeKindTitle(kind: $0.kind).render())", $0.endpoint]))
        }
    }

    // MARK: Text

    /// Where the user gets a configuration, or nil when the address cannot be
    /// used.
    public func setupPage(_ service: RouteSetupService) -> URL? { URL(string: routeSetupUrl(service: service)) }

    /// No browser opened that page.
    public func setupUnavailable(_ service: RouteSetupService) {
        message = Self.line(service == .proton ? .protonUnavailable : .windscribeUnavailable)
    }

    private nonisolated static func details(_ route: ParsedRouteInfo) -> String {
        lines([
            routeKindTitle(kind: route.kind).render(), line(.endpoint(endpoint: route.endpoint)),
            route.publicKey.map { line(.publicKey(key: $0)) }, line(.credentialsHidden),
        ])
    }

    private nonisolated static func details(_ route: RouteSummary) -> String {
        lines([
            "\(route.name) · \(routeKindTitle(kind: route.kind).render())", route.endpoint,
            route.publicKey.map { line(.publicKey(key: $0)) }, line(.savedOnly),
        ])
    }

    private nonisolated static func lines(_ lines: [String?]) -> String { lines.compactMap { $0 }.joined(separator: "\n") }

    private nonisolated static func line(_ line: RouteSettingsLine) -> String { routeSettingsText(line: line).render() }

    private nonisolated static func trimmed(_ name: String) -> String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
}
