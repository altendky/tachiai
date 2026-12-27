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
/// the original, without caching that result. The core's translator state
/// decides what is cached, asked and downloaded; this class runs the engine
/// and keeps the work it started.
@MainActor
final class ProviderTextTranslator {
    private struct Pair: Hashable {
        let source: String
        let target: String
    }

    private let engine: any TextTranslationEngine
    /// A translation switch is on, which allows downloads.
    private let enabled: @MainActor () -> Bool
    private let publish: @MainActor (TranslationAvailability) -> Void
    private let clock: () -> Int64
    /// The cache, texts in flight and models; keys hold no provider identity.
    private let state: TranslatorState
    private var pending: [TranslationRequest: Task<String?, Never>] = [:]
    private var downloads: [Pair: Task<Bool, Never>] = [:]

    init(
        engine: any TextTranslationEngine, enabled: @escaping @MainActor () -> Bool,
        cacheEntries: Int = Int(translationLimits().cacheEntries),
        clock: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        publish: @escaping @MainActor (TranslationAvailability) -> Void
    ) {
        self.engine = engine
        self.enabled = enabled
        self.state = translatorStateNew(cacheEntries: Int32(clamping: cacheEntries))
        self.clock = clock
        self.publish = publish
    }

    /// The cached display text, or nil while the original shows. A literal is
    /// its own text.
    func cached(_ request: TranslationRequest) -> String? {
        guard case .shown(let translation) = step(.cached(key: request.key)) else { return nil }
        return translation
    }

    /// The translation, or nil to keep showing the original. Engine failures
    /// never throw.
    func translate(_ request: TranslationRequest) async -> String? {
        let work: Task<String?, Never>
        switch step(.ask(key: request.key)) {
        case .shown(let translation): return translation
        case .wait:
            guard let running = pending[request] else { return nil }
            work = running
        default:
            work = Task { await resolve(request) }
            pending[request] = work
        }
        let translation = await work.value
        if pending[request] == work { pending[request] = nil }
        return translation
    }

    /// Starts model downloads for fixed Source languages once translation is on.
    func prepare(_ sources: [String], target: String, modelTarget: String) {
        Task {
            guard await checkTarget(modelTarget) else { return }
            for source in translatorPrepareSources(sources: sources, target: target) {
                if await engine.supports(source: source, target: modelTarget, enabled: enabled()) != false {
                    _ = model(Pair(source: source, target: modelTarget))
                }
            }
        }
    }

    private func resolve(_ request: TranslationRequest) async -> String? {
        let answer: TranslatorAnswer
        if !(await checkTarget(request.modelTarget)) {
            answer = .unavailable
        } else {
            var detected: String?
            if request.auto { detected = await engine.identify(request.text) }
            if let source = translationSource(sourceLanguage: request.source, detected: detected, targetLanguage: request.target),
               await engine.supports(source: source, target: request.modelTarget, enabled: enabled()) != false
            {
                if !(await model(Pair(source: source, target: request.modelTarget)).value) {
                    answer = .unavailable
                } else if let text = try? await engine.translate(request.text, source: source, target: request.modelTarget) {
                    answer = .translation(text: text)
                } else {
                    answer = .unavailable
                }
            } else {
                answer = .keepOriginal
            }
        }
        guard case .shown(let translation) = step(.answer(key: request.key, answer: answer)) else { return nil }
        return translation
    }

    /// False once the models list says nothing translates into the device
    /// language; unknown counts as supported until a download says otherwise.
    private func checkTarget(_ target: String) async -> Bool {
        let supported = await engine.supports(target: target, enabled: enabled()) != false
        step(.target(target: target, supported: supported))
        return supported
    }

    private func model(_ pair: Pair) -> Task<Bool, Never> {
        guard case .model(let next, _) = step(.model(source: pair.source, target: pair.target, nowMs: clock())) else {
            return Task { false }
        }
        switch next {
        case .ready: return Task { true }
        case .wait: if let work = downloads[pair] { return work }
        case .unavailable: return Task { false }
        case .download: break
        }
        let work = Task {
            let ready = (try? await engine.prepare(source: pair.source, target: pair.target, enabled: enabled())) != nil
            downloads[pair] = nil
            step(.modelDone(source: pair.source, target: pair.target, ready: ready, nowMs: clock()))
            return ready
        }
        downloads[pair] = work
        return work
    }

    /// Applies one operation and shows the availability it reports.
    @discardableResult
    private func step(_ operation: TranslatorOperation) -> TranslatorOutcome {
        let outcome = translatorStateApply(state: state, operations: [operation])[0]
        switch outcome {
        case .model(_, let availability), .availability(let availability): publish(availability)
        default: break
        }
        return outcome
    }
}

extension TranslationRequest {
    /// The core's cache key, with the models' name for the target.
    fileprivate var key: TranslationKey {
        TranslationKey(
            text: text, source: source, target: target, engineTarget: modelTarget, glossary: glossary, literal: literal)
    }
}
