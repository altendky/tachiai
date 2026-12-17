import Foundation
import TachiaiCore

/// The sumo glossary the app applies (Android's `recognizedTextGlossary`,
/// #1752): the shared core's sumo terms and the rikishi names of the two most
/// recent basho among those the app ships and those it stored after checking
/// the JSA's list (`JsaNamesUpdates`), each batch with its own rules.
/// Provider text applies it (`ProviderTextTranslation`). The
/// core builds it; the shipped one once, on first use, and another each time
/// the stored lists change, which replaces it for what asks next.
final class SumoGlossary: @unchecked Sendable {
    /// The app's.
    static let shared = SumoGlossary()

    private let lock = NSLock()
    /// The lock guards these.
    private var shipped: Glossary?
    private var stored: Glossary?
    private var storedLists: [GlossaryList] = []

    /// The glossary to apply now.
    var current: Glossary {
        lock.withLock {
            if let stored { return stored }
            if let shipped { return shipped }
            let built = sumoGlossary(lists: [])
            shipped = built
            return built
        }
    }

    /// Builds the glossary with these stored lists and makes it the one
    /// applied; no lists leaves the shipped one. The same lists keep the same
    /// glossary. Not on the main thread: building takes a moment.
    func use(_ lists: [GlossaryList]) {
        if lock.withLock({ lists == storedLists }) { return }
        let built = lists.isEmpty ? nil : sumoGlossary(lists: lists)
        lock.withLock {
            storedLists = lists
            stored = built
        }
    }
}
