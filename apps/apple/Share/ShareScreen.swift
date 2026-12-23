import Observation
import SwiftUI
import TachiaiCore
import TachiaiHost

/// What the sheet shows (Android's `AbemaShareActivity`): the shared item and
/// the ABEMA providers to choose from, then the chosen one's Manage streams
/// with the item previewed. Nothing is saved until Add.
@MainActor
@Observable
final class ShareModel {
    /// How the sheet ended, as its log names it.
    enum Ending: String {
        case done = "DONE"
        case cancel = "CANCEL"
    }

    /// Nil once it was handed to a provider, or when it was refused.
    private(set) var item: SharedItem?
    /// Nil until they are read.
    private(set) var choices: [SharePages.Choice]?
    private(set) var loading = false
    private(set) var message: String?
    private(set) var canRetry = false
    /// The chosen provider's Manage streams.
    private(set) var page: ProviderPage?

    @ObservationIgnored private let end: (Ending) -> Void
    @ObservationIgnored private var pages: SharePages?
    @ObservationIgnored private var engines: RouteEngineOwner?
    @ObservationIgnored private var revision = 0
    @ObservationIgnored private var ended = false
    @ObservationIgnored private var discarded = false

    init(end: @escaping (Ending) -> Void) {
        self.end = end
    }

    /// Takes the shared text, or says that it is not supported.
    func start(_ text: String?) async {
        guard !discarded else { return }
        item = text.flatMap { SharedItem(text: $0) }
        ShareLog.line("INPUT", [ShareLog.name(.outcome, item == nil ? "UNSUPPORTED" : "ITEM")])
        guard item != nil else {
            message = settingsText(line: .sharedItemUnsupported).render()
            return
        }
        await readChoices()
    }

    /// The records, once the app has moved them where the extension can read
    /// them: until then they cannot be read, and Retry looks again.
    private func sharePages() -> SharePages? {
        if let pages { return pages }
        guard let location = RecordLocation.share() else { return nil }
        let records = RecordStore(directory: location.directory, keys: location.keys)
        let engines = RouteEngineOwner(bridge: NativeRoutes())
        let pages = SharePages(
            records: records, routes: ProviderRoutes(records: records, owner: engines),
            abema: AbemaParts(
                helper: .bundled, pages: AbemaWebPages(), connection: AbemaConnection(),
                directory: .cachesDirectory.appending(path: "abema")))
        self.engines = engines
        self.pages = pages
        return pages
    }

    /// Reads the ABEMA providers to choose from; Retry reads them again.
    func readChoices() async {
        guard item != nil, !ended else { return }
        revision += 1
        let current = revision
        choices = nil
        loading = true
        message = nil
        canRetry = false
        do {
            guard let pages = sharePages() else { throw NotMoved() }
            let read = try await pages.choices()
            guard revision == current else { return }
            choices = read
            loading = false
            ShareLog.line("CHOICES", [ShareLog.number(.count, read.count)])
        } catch is NotMoved {
            guard revision == current else { return }
            loading = false
            canRetry = true
            message = settingsText(line: .openTachiaiFirst).render()
            ShareLog.line("CHOICES", [ShareLog.name(.outcome, "NOT_MOVED")])
        } catch {
            guard revision == current else { return }
            loading = false
            canRetry = true
            message = settingsText(line: .abemaProvidersUnreadable).render()
            ShareLog.line("CHOICES", [ShareLog.name(.outcome, "UNREADABLE")])
        }
    }

    /// Opens the provider's Manage streams with the item to preview.
    func choose(_ id: String) async {
        guard let item, let pages, !loading, !ended, choices?.contains(where: { $0.id == id }) == true else { return }
        revision += 1
        let current = revision
        loading = true
        canRetry = false
        message = nil
        do {
            let page = try await pages.page(id, sharing: item)
            guard revision == current, !ended else { return }
            self.item = nil
            loading = false
            self.page = page
            ShareLog.line("PAGE", [ShareLog.name(.outcome, "OPENED")])
            await page.enter()
        } catch {
            guard revision == current else { return }
            choices = nil
            loading = false
            canRetry = true
            message = settingsText(line: .selectedProviderUnopenable).render()
            ShareLog.line("PAGE", [ShareLog.name(.outcome, "UNOPENABLE")])
        }
    }

    /// The app that shared left the screen. As Android's share screen does
    /// when it pauses, the shared item is discarded until it is handed to a
    /// provider; Manage streams closes its streams and routes, and an item
    /// not yet previewed there is discarded too.
    func background() {
        guard !ended else { return }
        if let page {
            page.leave()
        } else {
            // Before the shared text was even read, too.
            discarded = true
            revision += 1
            item = nil
            choices = nil
            loading = false
            canRetry = false
            message = settingsText(line: .sharedItemDiscarded).render()
            ShareLog.line("INPUT", [ShareLog.name(.outcome, "DISCARDED")])
        }
    }

    /// The app that shared returned: Manage streams reads its streams again.
    func foreground() {
        guard !ended, let page else { return }
        Task { await page.enter() }
    }

    /// Done, once Manage streams has saved what it accepted, or Cancel: the
    /// routes close and the sheet returns to the app that shared.
    func finish(_ ending: Ending) {
        guard !ended else { return }
        ended = true
        revision += 1
        page?.closed()
        Task { [self] in
            await engines?.closeAll()
            end(ending)
        }
    }

    /// The app has not yet moved its records where the extension can read them.
    private struct NotMoved: Error {}
}

/// The sheet's pages.
struct ShareScreen: View {
    let model: ShareModel
    /// The steps of Manage streams after its first.
    @State private var steps: [Int] = []
    @State private var addingLink = false

    var body: some View {
        NavigationStack(path: $steps) {
            Group {
                if let page = model.page {
                    ProviderInstancePage(page: page, step: 0, importing: {}) { model.finish(.done) }
                } else {
                    ShareChoices(model: model)
                }
            }
            .navigationDestination(for: Int.self) { step in
                if let page = model.page { ProviderInstancePage(page: page, step: step, importing: {}) { model.finish(.done) } }
            }
        }
        .tint(Palette.primary)
        // The session decides which listings Back returns to.
        .onChange(of: model.page?.streams?.steps ?? 0) { _, now in steps = now > 0 ? Array(1...now) : [] }
        .onChange(of: steps) { _, now in model.page?.streams?.back(to: now.last ?? 0) }
        .onChange(of: model.page?.streams?.link != nil) { _, open in addingLink = open }
        .sheet(isPresented: $addingLink, onDismiss: { model.page?.streams?.dismissLink() }) {
            if let streams = model.page?.streams { AddLinkSheet(streams: streams) }
        }
    }
}

/// The shared item and the providers to choose (Android's `AbemaShareScreen`).
private struct ShareChoices: View {
    let model: ShareModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let message = model.message { Text(message) }
                if let item = model.item {
                    Text(item.title)
                        .font(.headline)
                    Text(settingsText(line: .sharedItemAvailabilityUnknown).render())
                }
                if model.loading { Text(settingsText(line: .readingAbemaProviders).render()) }
                if model.item != nil {
                    ForEach(model.choices ?? []) { choice in
                        ActionButton(title: choice.label) { Task { await model.choose(choice.id) } }
                            .accessibilityLabel(choice.description)
                            .disabled(model.loading)
                    }
                    if model.choices?.isEmpty == true { Text(settingsText(line: .noAbemaProviders).render()) }
                    if model.canRetry {
                        ActionButton(title: settingsText(line: .retry).render()) { Task { await model.readChoices() } }
                            .disabled(model.loading)
                    }
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .page(settingsText(line: .addPublicAbemaItem).render())
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button {
                    model.finish(.cancel)
                } label: {
                    Image(systemName: "chevron.backward")
                }
                .accessibilityLabel(settingsText(line: .cancelAddingAbemaItem).render())
            }
        }
        .announces(model.message)
    }
}
