import Foundation
import TachiaiCore

/// The translator's boundary: the shared Bergamot translator in the app
/// (`BergamotEngine`), fakes in tests. Its work runs off the main thread.
public protocol TextTranslationEngine: Sendable {
    /// The text's language as a plain language subtag, or nil when unclear.
    func identify(_ text: String) async -> String?
    /// Whether some language can be translated into `target` (the models'
    /// tag); nil while that is not known, as before the models' list is read.
    func supports(target: String, enabled: Bool) async -> Bool?
    /// Whether `source` (a plain language subtag) can be translated into
    /// `target`; nil while that is not known.
    func supports(source: String, target: String, enabled: Bool) async -> Bool?
    /// Makes sure the pair's models are on the device; throws when they cannot
    /// be. Nothing is fetched unless `enabled`.
    func prepare(source: String, target: String, enabled: Bool) async throws
    func translate(_ text: String, source: String, target: String) async throws -> String
}

/// Lazily translates provider text (Android's `ProviderTextTranslator`). The
/// original is always available first; a translation replaces it only when
/// ready. Detection that is unsure, text already in the target language and
/// unsupported languages keep the original. Model or engine failures also keep
/// the original, without caching that result.
@MainActor
final class ProviderTextTranslator {
    private enum Outcome: Equatable {
        case translated(String)
        case keepOriginal
        case unavailable
    }

    private enum ModelState {
        case downloading(Task<Bool, Never>)
        case ready
        case failed(atMs: Int64)
    }

    private struct Pair: Hashable {
        let source: String
        let target: String
    }

    private let engine: any TextTranslationEngine
    /// A translation switch is on, which allows downloads.
    private let enabled: @MainActor () -> Bool
    private let publish: @MainActor (TranslationAvailability) -> Void
    private let cacheEntries: Int
    private let clock: () -> Int64
    /// Keys are the text sent, its language pair and whether the glossary
    /// applied; no provider identity is kept. Least recently used first.
    private var cache: [TranslationRequest: Outcome] = [:]
    private var order: [TranslationRequest] = []
    private var pending: [TranslationRequest: Task<Outcome, Never>] = [:]
    private var models: [Pair: ModelState] = [:]
    private var unsupportedTarget: String?

    init(
        engine: any TextTranslationEngine, enabled: @escaping @MainActor () -> Bool,
        cacheEntries: Int = Int(translationLimits().cacheEntries),
        clock: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        publish: @escaping @MainActor (TranslationAvailability) -> Void
    ) {
        self.engine = engine
        self.enabled = enabled
        self.cacheEntries = cacheEntries
        self.clock = clock
        self.publish = publish
    }

    /// The cached display text, or nil while the original shows. A literal is
    /// its own text.
    func cached(_ request: TranslationRequest) -> String? {
        if request.literal { return request.text }
        guard case .translated(let text) = cache[request] else { return nil }
        touch(request)
        return text
    }

    /// The translation, or nil to keep showing the original. Engine failures
    /// never throw.
    func translate(_ request: TranslationRequest) async -> String? {
        if request.literal { return request.text }
        if let outcome = cache[request] {
            touch(request)
            if case .translated(let text) = outcome { return text }
            return nil
        }
        let work: Task<Outcome, Never>
        if let running = pending[request] {
            work = running
        } else {
            work = Task { await resolve(request) }
            pending[request] = work
        }
        let outcome = await work.value
        if pending[request] == work { pending[request] = nil }
        if case .translated(let text) = outcome { return text }
        return nil
    }

    /// Starts model downloads for fixed Source languages once translation is on.
    func prepare(_ sources: [String], target: String, modelTarget: String) {
        Task {
            guard await checkTarget(modelTarget) else { return }
            for source in Set(sources) where source != target {
                if await engine.supports(source: source, target: modelTarget, enabled: enabled()) != false {
                    _ = model(Pair(source: source, target: modelTarget))
                }
            }
        }
    }

    private func resolve(_ request: TranslationRequest) async -> Outcome {
        let outcome: Outcome
        if !(await checkTarget(request.modelTarget)) {
            outcome = .unavailable
        } else {
            var detected: String?
            if request.auto { detected = await engine.identify(request.text) }
            if let source = translationSource(sourceLanguage: request.source, detected: detected, targetLanguage: request.target),
               await engine.supports(source: source, target: request.modelTarget, enabled: enabled()) != false
            {
                if !(await model(Pair(source: source, target: request.modelTarget)).value) {
                    outcome = .unavailable
                } else if let text = try? await engine.translate(request.text, source: source, target: request.modelTarget) {
                    outcome = translationKeepsOriginal(text: request.text, translated: text) ? .keepOriginal : .translated(text)
                } else {
                    outcome = .unavailable
                }
            } else {
                outcome = .keepOriginal
            }
        }
        if outcome != .unavailable { store(request, outcome) }
        return outcome
    }

    /// False once the models list says nothing translates into the device
    /// language; unknown counts as supported until a download says otherwise.
    private func checkTarget(_ target: String) async -> Bool {
        let supported = await engine.supports(target: target, enabled: enabled()) != false
        if supported {
            if unsupportedTarget == target { unsupportedTarget = nil }
        } else {
            unsupportedTarget = target
        }
        show()
        return supported
    }

    private func model(_ pair: Pair) -> Task<Bool, Never> {
        switch models[pair] {
        case .ready: return Task { true }
        case .downloading(let work): return work
        case .failed(let atMs):
            if !translationModelRetryDue(failedAtMs: atMs, nowMs: clock()) { return Task { false } }
        case nil: break
        }
        let work = Task {
            let ready = (try? await engine.prepare(source: pair.source, target: pair.target, enabled: enabled())) != nil
            models[pair] = ready ? .ready : .failed(atMs: clock())
            show()
            return ready
        }
        models[pair] = .downloading(work)
        show()
        return work
    }

    private func store(_ request: TranslationRequest, _ outcome: Outcome) {
        cache[request] = outcome
        touch(request)
        while order.count > cacheEntries { cache[order.removeFirst()] = nil }
    }

    private func touch(_ request: TranslationRequest) {
        order.removeAll { $0 == request }
        order.append(request)
    }

    private func show() {
        publish(
            translationAvailability(
                unsupportedTarget: unsupportedTarget,
                models: models.map { pair, state in
                    let shown: TranslationModelState =
                        switch state {
                        case .downloading: .downloading
                        case .ready: .ready
                        case .failed: .failed
                        }
                    return TranslationModel(source: pair.source, state: shown)
                }))
    }
}
