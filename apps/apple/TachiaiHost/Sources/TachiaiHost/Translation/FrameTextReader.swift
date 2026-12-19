import Foundation
import OSLog
import TachiaiCore

/// The chips over a pane's video (#664): each replaces its source text,
/// placed in the sampled frame's pixels of `width` × `height`.
public struct FrameTextShown: Equatable, Sendable {
    public let chips: [FrameTextChip]
    public let width: Int32
    public let height: Int32
}

/// A feed's translations of text in its video (Android's
/// `FrameTextTranslator`): its provider's Source language into the device's
/// language, with a cache of its own.
@MainActor
protocol FrameTextTranslating: AnyObject {
    /// A translation already made, or nil.
    func cached(_ text: String) -> String?
    /// The translation, or nil to keep the original.
    func translate(_ text: String) async -> String?
    /// Readings are romanized unless the device language is Japanese.
    var romanizes: Bool { get }
}

/// Samples the main pane's video about every 2 s while Translate text in
/// video runs for it (Android's `FrameTextRunner`): the picture is copied and
/// scaled on the main thread, read on the sampling actor and translated by
/// the feed's translator; the core decides every step. Frames, recognized
/// text and translations stay in memory and are dropped on detach. Debug
/// builds log only the core's closed TachiaiFrameText lines: timings, counts
/// and fixed states, never text.
@MainActor
final class FrameTextReader {
    @MainActor
    private final class Attached {
        let side: FeedSide
        let video: any FrameTextVideo
        let source: ProviderTextSource
        let translator: any FrameTextTranslating
        let sampling: FrameTextSampling
        /// The displayed video's size in pixels, which sizes the samples.
        let displayed: () -> (width: Int32, height: Int32)?
        var glossary: Glossary?
        var requests = frameTextRequestsStart()
        var loop: Task<Void, Never>?
        var wantsDetail = false
        var size: FrameTextSize?
        /// Counts the resets; a sample from before one is not shown.
        var generation = 0
        var shownGeneration = 0
        var item: ObjectIdentifier?
        var measured: (position: FrameTextPosition, atMs: Int64)?

        init(
            side: FeedSide, video: any FrameTextVideo, source: ProviderTextSource, translator: any FrameTextTranslating,
            sampling: FrameTextSampling, displayed: @escaping () -> (width: Int32, height: Int32)?, glossary: Glossary?
        ) {
            self.side = side
            self.video = video
            self.source = source
            self.translator = translator
            self.sampling = sampling
            self.displayed = displayed
            self.glossary = glossary
        }
    }

    private let recognizer: any FrameTextRecognizing
    private let clock: @Sendable () -> Int64
    private let show: (FeedSide, FrameTextShown?) -> Void
    private let tuning = frameTextTuning()
    private var attached: Attached?
    private var closed = false

    /// `show` draws a side's chips, or removes them with nil.
    init(
        recognizer: any FrameTextRecognizing, clock: @escaping @Sendable () -> Int64,
        show: @escaping (FeedSide, FrameTextShown?) -> Void
    ) {
        self.recognizer = recognizer
        self.clock = clock
        self.show = show
    }

    /// The side being read, if any.
    var side: FeedSide? { attached?.side }

    /// Reads `side`'s video, unless it already does. The same feed with
    /// another glossary (a live channel's next programme) switches it in
    /// place.
    func attach(
        _ side: FeedSide, video: any FrameTextVideo, source: ProviderTextSource, glossary: Glossary?,
        translator: @autoclosure () -> any FrameTextTranslating,
        displayed: @escaping () -> (width: Int32, height: Int32)?
    ) {
        if closed { return }
        if let current = attached, current.side == side, current.video === video, current.source == source {
            current.glossary = glossary
            return
        }
        detach()
        let state = Attached(
            side: side, video: video, source: source, translator: translator(),
            sampling: FrameTextSampling(recognizer: recognizer, clock: clock), displayed: displayed, glossary: glossary)
        attached = state
        video.jumped = { [weak self, weak state] in
            guard let self, let state else { return }
            self.jumped(state)
        }
        state.loop = Task { [weak self] in await self?.run(state) }
    }

    /// Stops sampling, removes the chips and drops every frame-derived value.
    func detach() {
        guard let state = attached else { return }
        attached = nil
        state.loop?.cancel()
        state.video.jumped = nil
        state.video.stop()
        state.requests = frameTextRequestsStart()
        show(state.side, nil)
        state.generation += 1
        let generation = state.generation
        Task { await state.sampling.clear(generation: generation) }
        log(frameTextStateLine(run: .off, sampleWidth: 0, sampleHeight: 0))
    }

    /// Detaches for good and lets go of the recognizer's models.
    func close() {
        guard !closed else { return }
        detach()
        closed = true
        Task { [recognizer] in await recognizer.unload() }
    }

    // MARK: Sampling

    private func run(_ state: Attached) async {
        var lastStart: Int64 = 0
        var logged = false
        while !Task.isCancelled {
            do { try await Task.sleep(for: .milliseconds(tuning.sampleIntervalMs)) } catch { return }
            guard attached === state else { return }
            follow(state)
            checkPositionJump(state)
            guard let shown = state.displayed(),
                  let size = frameTextSampleSize(width: shown.width, height: shown.height, longEdge: tuning.sampleLongEdge)
            else { continue }
            if !logged {
                log(frameTextStateLine(run: .running, sampleWidth: size.width, sampleHeight: size.height))
                logged = true
            }
            let started = clock()
            guard let picture = state.video.picture() else { continue }
            // While a steady name has no readable reading, the picture is also
            // read at a higher resolution; the core sizes it, and skips it
            // when it would be no wider.
            let detailSize = state.wantsDetail
                ? frameTextDetailSize(width: shown.width, height: shown.height, sampleWidth: size.width) : nil
            let frame = FrameTextPixels(picture, width: Int(size.width), height: Int(size.height))
            let detail = detailSize.flatMap { FrameTextPixels(picture, width: Int($0.width), height: Int($0.height)) }
            guard let frame else {
                log(frameTextSampleFailedLine())
                continue
            }
            let captureMs = clock() - started
            let intervalMs = lastStart == 0 ? 0 : started - lastStart
            lastStart = started
            let generation = state.generation
            let romanize = state.translator.romanizes
            do {
                let sampled = try await state.sampling.sample(
                    frame, detail: detail, romanize: romanize, generation: generation)
                guard attached === state else { return }
                // A reset during the sample means this frame may predate the
                // jump.
                let current = sampled.current && state.generation == generation
                if current { state.wantsDetail = sampled.wantsDetail }
                hold(state, sampled, romanize: romanize, current: current, size: size, timing: (intervalMs, captureMs),
                    highRes: detail != nil)
            } catch is CancellationError {
                return
            } catch {
                // No error text: it could describe frame content.
                log(frameTextSampleFailedLine())
            }
        }
    }

    private func hold(
        _ state: Attached, _ sampled: FrameTextSampling.Sampled, romanize: Bool, current: Bool, size: FrameTextSize,
        timing: (intervalMs: Int64, captureMs: Int64), highRes: Bool
    ) {
        // Glossary sources are replaced by their English forms; text left
        // without Japanese is not translated.
        let held = state.glossary.map { frameTextGlossary(glossary: $0, held: sampled.held, romanize: romanize) } ?? sampled.held
        var chips: [FrameTextChip] = []
        if current {
            let cached = held.filter { $0.literal == nil && state.translator.cached($0.text) != nil }.map(\.text)
            let hold = frameTextRequestsHold(state: state.requests, held: held, cached: cached)
            state.requests = hold.state
            hold.translate.forEach { request(state, $0) }
            chips = self.chips(state)
            state.size = size
            state.shownGeneration = state.generation
            show(state.side, FrameTextShown(chips: chips, width: size.width, height: size.height))
        }
        log(
            frameTextSampleLine(
                timing: FrameTextSampleTiming(
                    intervalMs: timing.intervalMs, captureMs: timing.captureMs, ocrMs: sampled.ocrMs, blocks: sampled.blocks,
                    stable: Int32(held.count), shown: Int32(chips.count), romanized: Int32(held.filter { $0.literal != nil }.count),
                    highRes: highRes)))
        if let pairing = sampled.pairing {
            log(frameTextPairingLine(stats: pairing, filteredSmall: sampled.filteredSmall))
        }
    }

    /// Held blocks with a romanized reading, or whose translation is ready.
    private func chips(_ state: Attached) -> [FrameTextChip] {
        let translations = state.requests.held.filter { $0.literal == nil }.compactMap { entry in
            state.translator.cached(entry.text).map { FrameTextTranslated(text: entry.text, translation: $0) }
        }
        return frameTextChips(held: state.requests.held, translations: translations)
    }

    private func request(_ state: Attached, _ text: String) {
        Task { [weak self] in
            guard let self else { return }
            let started = clock()
            let translated = await state.translator.translate(text)
            log(frameTextTranslateLine(ms: clock() - started, translated: translated != nil))
            guard attached === state else { return }
            let done = frameTextRequestsDone(state: state.requests, text: text, translated: translated != nil)
            state.requests = done.state
            // After a reset, the next sample's result shows rather than stale
            // text.
            if done.changed, state.shownGeneration == state.generation, let size = state.size {
                show(state.side, FrameTextShown(chips: chips(state), width: size.width, height: size.height))
            }
        }
    }

    // MARK: Jumps

    /// Drops every held block and chip after a seek, skip, Back to live,
    /// timing shift, resume at a new position or other jump; text must
    /// settle again before new chips appear.
    private func reset(_ state: Attached, _ cause: FrameTextResetCause) {
        guard attached === state else { return }
        state.generation += 1
        state.requests = frameTextRequestsStart()
        state.wantsDetail = false
        show(state.side, nil)
        // The next sample clears first if this has not run by then.
        let generation = state.generation
        Task { await state.sampling.clear(generation: generation) }
        log(frameTextResetLine(cause: cause))
    }

    /// The item's time jumped, as after a seek: AVPlayer names no other
    /// reason, so it is a seek, which changes the picture.
    private func jumped(_ state: Attached) {
        guard attached === state else { return }
        _ = measure(state)
        if frameTextDiscontinuityResets(
            action: frameTextDiscontinuityAction(reason: .seek, sameItem: true), check: nil)
        {
            reset(state, .discontinuity)
        }
    }

    /// Another item plays, as after a change of quality.
    private func follow(_ state: Attached) {
        let item = state.video.item
        guard item != state.item else { return }
        let previous = state.item
        state.item = item
        state.measured = nil
        if previous != nil { reset(state, .playerChanged) }
    }

    /// Measures the position against the last measurement and keeps this one
    /// for the next check.
    private func measure(_ state: Attached) -> FrameTextPositionCheck? {
        guard let position = state.video.position else { return nil }
        let at = clock()
        let check = state.measured.map {
            frameTextPositionCheck(
                previousPositionMs: $0.position.ms, previousAtMs: $0.atMs, positionMs: position.ms, atMs: at,
                wasPlaying: $0.position.playing, playing: position.playing)
        }
        state.measured = (position, at)
        return check
    }

    /// Catches jumps that report no seek, such as a resume after a hold.
    private func checkPositionJump(_ state: Attached) {
        guard let check = measure(state), check.jumped else { return }
        log(frameTextPositionJumpLine(check: check, windowStartKnown: state.video.position?.windowStartKnown ?? false))
        reset(state, .positionJump)
    }

    private nonisolated func log(_ line: String) {
        #if DEBUG
        Logger(subsystem: "net.fstab.tachiai", category: "translation").notice("\(line, privacy: .public)")
        #endif
    }
}
