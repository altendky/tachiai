import Foundation
import Observation
import TachiaiCore

/// Editing an instance's name, saved as it is typed (the name of Android's
/// `ProviderPreferencesController`). The model reads each draft and says
/// whether it may be the name.
@MainActor
@Observable
public final class ProviderNaming {
    public private(set) var draft = ""
    public private(set) var valid = true
    public private(set) var saving = false
    /// The last change could not be saved.
    public private(set) var failed = false
    /// The name without one of the user's own; nil until the instance is read.
    public private(set) var defaultName: String?

    /// The saved instance has another name.
    @ObservationIgnored var renamed: ((ProviderDisplayNames) -> Void)?

    @ObservationIgnored private let instance: String
    @ObservationIgnored private let records: RecordStore
    @ObservationIgnored private var registry: ProviderRegistry?
    @ObservationIgnored private var pending = 0
    @ObservationIgnored private var last: Task<Void, Never>?
    /// The name that could not be saved.
    @ObservationIgnored private var unsaved: String?

    init(instance: String, records: RecordStore) {
        self.instance = instance
        self.records = records
    }

    private var saved: ProviderInstance? { registry?.instances.first { $0.id == instance } }

    /// The page read the setup. What is being typed stays.
    func read(_ registry: ProviderRegistry) {
        guard self.registry == nil else { return }
        self.registry = registry
        defaultName = saved?.defaultName
        draft = saved?.customName ?? ""
    }

    /// The line below the field.
    public var note: String {
        let line: SettingsLine =
            if !valid {
                .nameInvalid
            } else if failed {
                .closeToRetry(message: settingsText(line: .changesNotSavedRetry).render())
            } else if saving {
                .savingChanges
            } else {
                .changesSaveAutomatically
            }
        return settingsText(line: line).render()
    }

    public func change(_ text: String) {
        guard let registry, text != draft else { return }
        let name = providerNameDraft(registry: registry, id: instance, draft: text)
        draft = text
        valid = name.valid
        if name.valid { save(name.customName) }
    }

    public func retry() { if failed { save(unsaved) } }

    /// Gives up the change that could not be saved.
    public func discard() {
        failed = false
        unsaved = nil
        draft = saved?.customName ?? ""
        valid = true
    }

    /// Waits for every accepted change.
    func settled() async { while let last, pending > 0 { await last.value } }

    private func save(_ name: String?) {
        if pending == 0, !failed, name == saved?.customName { return }
        pending += 1
        saving = true
        failed = false
        last = Task { [last, instance] in
            await last?.value
            let changed = try? await records.changeProviders {
                (try providerRegistryRename(registry: $0, id: instance, customName: name), ())
            }
            if let changed {
                registry = changed.registry
                if let saved { renamed?(saved.names) }
            }
            pending -= 1
            guard pending == 0 else { return }
            failed = changed == nil
            unsaved = failed ? name : nil
            saving = false
            if let registry { valid = providerNameDraft(registry: registry, id: instance, draft: draft).valid }
        }
    }
}
