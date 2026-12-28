import Foundation
import TachiaiCore

/// An item shared from another app to the Share extension (#1841), as
/// Android's `abemaSharedEntry` takes it: one bare public ABEMA link, which the
/// shared model's link rules read. Only its public identifiers and Tachiai's
/// own title are kept, never the text it came in.
public struct SharedItem: Equatable, Sendable {
    let entry: FindStreamsEntry

    /// Tachiai's own title for the item, which is never translated.
    public var title: String { entry.title }

    /// Nil for any other text: empty, longer than a link may be, or not a
    /// public ABEMA link.
    public init?(text: String) {
        let length = text.utf16.count
        guard length > 0, length <= Int(modelLimits().maxLinkInput), let link = try? parseAbemaLink(input: text),
            let key = link.resource.key(provider: "abema")
        else { return nil }
        entry = FindStreamsEntry(
            key: key, title: link.title, availability: .unknown, scheduledStartMs: nil, durationSeconds: nil,
            broadcastTimes: nil)
    }
}

/// What the Share extension opens (#1841), as Android's `AbemaShareActivity`
/// and the Manage streams it hands the item to: the ABEMA instances to choose
/// from, and the chosen one's Manage streams with the item previewed. Only
/// what those pages use is made here: no account section, sign-in or
/// renewal, and no other provider.
@MainActor
public final class SharePages {
    /// An ABEMA instance to choose.
    public struct Choice: Equatable, Sendable, Identifiable {
        public let id: String
        /// "Choose <name>".
        public let label: String
        /// Its VoiceOver label.
        public let description: String
    }

    private let records: RecordStore
    private let routes: ProviderRoutes
    private let abema: AbemaParts
    private let translation: ProviderTextTranslation
    private let lengths = ReplayLengths()
    private let clock = AccountClock.device
    /// What Tachiai last read from providers, in the app's records (#1995).
    private let providerData: ProviderDataFile

    public init(records: RecordStore, routes: ProviderRoutes, abema: AbemaParts) {
        self.records = records
        self.routes = routes
        self.abema = abema
        providerData = ProviderDataFile(records: records, wallMs: AccountClock.device.wallMs)
        translation = ProviderTextTranslation(records: records, engine: { BergamotEngine() })
    }

    /// The saved ABEMA instances, in the setup's order. Throws when the
    /// setup cannot be read.
    public func choices() async throws -> [Choice] {
        try await records.providers().instances.filter { $0.service == .abema }.map { instance in
            let name = instance.inlineName
            return Choice(
                id: instance.id, label: settingsText(line: .chooseProvider(provider: name)).render(),
                description: settingsText(line: .chooseProviderDescription(provider: name)).render())
        }
    }

    /// The instance's Manage streams, which previews `item` once its streams
    /// are read. Throws when the setup cannot be read or no longer has the
    /// instance.
    public func page(_ instance: String, sharing item: SharedItem) async throws -> ProviderPage {
        guard try await records.providers().instances.contains(where: { $0.id == instance && $0.service == .abema }) else {
            throw Unavailable()
        }
        let paths = routes.separate()
        let parts = abema.page(instance, paths, records: records, clock: clock, renew: nil)
        return ProviderPage(
            instance: instance, service: .abema, account: nil, records: records, lengths: lengths, routes: paths, clock: clock,
            attempt: parts.attempt, catalog: parts.catalog,
            text: ProviderTextPage(translation: translation, instance: instance, service: .abema), sharing: item.entry,
            providerData: providerData)
    }

    private struct Unavailable: Error {}
}
