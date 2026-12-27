import Foundation
import TachiaiCore

/// The sumo glossary the app applies (Android's `recognizedTextGlossary`,
/// #1752): the shared core's sumo terms and the rikishi names of the two most
/// recent basho among those the app ships and those it stored after checking
/// the JSA's list (`JsaNamesUpdates`), each batch with its own rules.
/// Provider text applies it (`ProviderTextTranslation`), and text in the
/// video the batches its stream's names choose (`selected`). The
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
    private var selection: (from: Glossary, names: [String], selected: Glossary)?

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

    /// The batches that apply to a stream with these names (Android's
    /// `frameTextGlossaryFor`: only sumo programmes, user decision
    /// 2026-12-16), or nil when none does. The same names give the same
    /// glossary until the stored lists change. The names are never logged.
    func selected(_ names: [String]) -> Glossary? {
        let glossary = current
        guard glossaryApplies(glossary: glossary, names: names) else { return nil }
        if let kept = lock.withLock({ selection }), kept.from === glossary, kept.names == names { return kept.selected }
        let selected = glossarySelect(glossary: glossary, names: names)
        lock.withLock { selection = (glossary, names, selected) }
        return selected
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
