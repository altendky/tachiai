import CoreGraphics
import Foundation
import OSLog
import TachiaiCore

// Translating a provider's sign-in page (#1936): pictures of the page as it
// shows, its text read with the core's text recognizer and translated with
// the shared translator, and the chips drawn over the page. The core decides
// when to capture, what each capture's text is and which chips show.
// Pictures, recognized text and translations stay in memory: nothing here
// logs, stores or sends them, and they go when translation stops. A picture
// can show the email being typed. Nothing is injected into the page and its
// DOM is never read.

/// A provider's sign-in page, as its translation captures it.
@MainActor
public protocol SignInPageCapturing: AnyObject {
    /// The page's size in points, or nil while it has none.
    var pageSize: CGSize? { get }
    /// A picture of the page as it shows, at least about `width` pixels
    /// wide, or nil when none could be taken. It is held in memory only.
    func capture(width: Int) async -> CGImage?
}

/// Translates a sign-in page while the header's Translate checkbox is
/// checked (Android and desktop follow the same core rules). Each capture is
/// taken once the page has settled after loading, scrolling or a change of
/// size, and again every couple of seconds while nothing moves; an unchanged
/// page is not read again. Debug builds log only the core's closed
/// `TachiaiSignInText` lines: fixed names and counts, never text, sizes or
/// places.
@MainActor
public final class SignInTextReader {
    private let recognizer: any FrameTextRecognizing
    /// Each start's own translator and cache, dropped when it stops.
    private let makeTranslator: () -> any FrameTextTranslating
    private var translator: (any FrameTextTranslating)?
    private let clock: @Sendable () -> Int64
    private let show: (FrameTextShown?) -> Void
    private var page: (any SignInPageCapturing)?
    private var reading: SignInTextReading?
    private var schedule = signInTextScheduleStart()
    private var requests = frameTextRequestsStart()
    private var loop: Task<Void, Never>?
    private var wake: Task<Void, Never>?
    /// Counts the starts, so work from an earlier one is dropped.
    private var session = 0
    /// Counts the removals of the chips; a capture from before one is not
    /// shown.
    private var generation = 0
    private var shownGeneration = -1
    /// The generation the last capture was read in: a later one means the
    /// page moved since, and is read again.
    private var readGeneration = -1
    private var size: FrameTextSize?
    private var closed = false

    /// `show` draws the chips over the page, or removes them with nil.
    init(
        recognizer: any FrameTextRecognizing, translator: @escaping () -> any FrameTextTranslating,
        clock: @escaping @Sendable () -> Int64 = { Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000) },
        show: @escaping (FrameTextShown?) -> Void
    ) {
        self.recognizer = recognizer
        makeTranslator = translator
        self.clock = clock
        self.show = show
    }

    /// Whether the page is being translated.
    public var running: Bool { page != nil }

    /// Starts translating `page`, unless it already is.
    public func start(_ page: any SignInPageCapturing) {
        guard !closed, self.page !== page else { return }
        stop()
        session += 1
        self.page = page
        translator = makeTranslator()
        reading = SignInTextReading(recognizer: recognizer)
        schedule = signInTextScheduleEvent(schedule: signInTextScheduleStart(), event: .started, nowMs: clock()).schedule
        log(signInTextStateLine(running: true))
        let session = session
        loop = Task { [weak self] in await self?.run(session) }
    }

    /// Stops, removes the chips and drops every capture and text.
    public func stop() {
        guard page != nil else { return }
        page = nil
        session += 1
        loop?.cancel()
        loop = nil
        wake?.cancel()
        wake = nil
        reading = nil
        translator = nil
        requests = frameTextRequestsStart()
        generation += 1
        size = nil
        show(nil)
        log(signInTextStateLine(running: false))
    }

    /// Stops for good and lets go of the recognizer's models.
    public func close() {
        guard !closed else { return }
        stop()
        closed = true
        Task { [recognizer] in await recognizer.unload() }
    }

    /// The page started or finished loading, scrolled, zoomed or changed
    /// size.
    public func pageChanged(_ event: SignInTextEvent) {
        guard page != nil else { return }
        let update = signInTextScheduleEvent(schedule: schedule, event: event, nowMs: clock())
        schedule = update.schedule
        if update.clear {
            generation += 1
            if size != nil {
                size = nil
                show(nil)
                log(signInTextResetLine(eventKind: event))
            }
        }
        wake?.cancel()
    }

    // MARK: Capturing

    private func run(_ session: Int) async {
        while !Task.isCancelled, self.session == session, let page {
            let wait = signInTextScheduleDue(schedule: schedule, nowMs: clock())
            if wait > 0 {
                let sleeper = Task<Void, Never> { try? await Task.sleep(for: .milliseconds(wait)) }
                wake = sleeper
                await sleeper.value
                if wake == sleeper { wake = nil }
                continue
            }
            await read(page, session)
        }
    }

    private func read(_ page: any SignInPageCapturing, _ session: Int) async {
        schedule = signInTextScheduleCaptured(schedule: schedule, nowMs: clock())
        guard let points = page.pageSize,
              let size = signInTextCaptureSize(
                  width: Int32(clamping: Int(points.width.rounded())), height: Int32(clamping: Int(points.height.rounded())))
        else { return }
        let generation = generation
        let image = await page.capture(width: Int(size.width))
        guard self.session == session, let reading else { return }
        guard let image, let frame = FrameTextPixels(image, width: Int(size.width), height: Int(size.height)) else {
            log(signInTextFailedLine(failure: .capture))
            return
        }
        do {
            let read = try await reading.read(frame, moved: generation != readGeneration)
            guard self.session == session else { return }
            let current = generation == self.generation
            if current { readGeneration = generation }
            hold(read, size: size, current: current)
        } catch is CancellationError {
            return
        } catch {
            // No error text: it could describe the page.
            log(signInTextFailedLine(failure: .recognize))
        }
    }

    /// Asks for the held texts' translations and shows the chips, unless
    /// the page moved since the capture.
    private func hold(_ read: SignInTextReading.Read, size: FrameTextSize, current: Bool) {
        var shown = 0
        if current, let translator {
            let cached = read.held.filter { translator.cached($0.text) != nil }.map(\.text)
            let hold = frameTextRequestsHold(state: requests, held: read.held, cached: cached)
            requests = hold.state
            hold.translate.forEach(request)
            let chips = chips()
            self.size = size
            shownGeneration = generation
            show(FrameTextShown(chips: chips, width: size.width, height: size.height))
            shown = chips.count
        }
        log(
            signInTextReadLine(
                unchanged: read.unchanged, blocks: read.blocks, held: Int32(clamping: read.held.count), shown: Int32(shown)))
    }

    /// The held blocks whose translation is ready.
    private func chips() -> [FrameTextChip] {
        guard let translator else { return [] }
        let translations = requests.held.compactMap { entry in
            translator.cached(entry.text).map { FrameTextTranslated(text: entry.text, translation: $0) }
        }
        return frameTextChips(held: requests.held, translations: translations)
    }

    private func request(_ text: String) {
        guard let translator else { return }
        let session = session
        Task { [weak self] in
            guard let self else { return }
            let translated = await translator.translate(text)
            guard self.session == session, page != nil else { return }
            log(signInTextTranslateLine(translated: translated != nil))
            let done = frameTextRequestsDone(state: requests, text: text, translated: translated != nil)
            requests = done.state
            // Not over a page that moved since: the next capture shows them.
            if done.changed, shownGeneration == generation, let size {
                show(FrameTextShown(chips: chips(), width: size.width, height: size.height))
            }
        }
    }

    private nonisolated func log(_ line: String) {
        #if DEBUG
        Logger(subsystem: "net.fstab.tachiai", category: "translation").notice("\(line, privacy: .public)")
        #endif
    }
}

/// One page's reading off the main thread: the core's steps for each
/// capture (`sign_in_text_read`), recognizing only a changed page.
actor SignInTextReading {
    struct Read: Sendable {
        let held: [FrameTextHeld]
        let blocks: Int32
        let unchanged: Bool
    }

    enum Failure: Error {
        case frame
    }

    private let recognizer: any FrameTextRecognizing
    private var state = signInTextStart()

    init(recognizer: any FrameTextRecognizing) {
        self.recognizer = recognizer
    }

    /// Reads `frame`; `moved` when the page loaded or moved since the last
    /// capture read.
    func read(_ frame: FrameTextPixels, moved: Bool) async throws -> Read {
        guard let signature = frameTextSignature(
            pixels: frame.data, width: Int32(frame.width), height: Int32(frame.height), bytesPerRow: Int32(frame.bytesPerRow),
            format: .bgra)
        else { throw Failure.frame }
        let before = state
        var recognized: [FrameTextBlock]?
        while true {
            switch signInTextRead(state: before, input: SignInTextInput(signature: signature, recognized: recognized, moved: moved)) {
            case .recognize:
                let lines = try await recognizer.recognize(frame.frame)
                recognized = frameTextRecognizedBlocks(lines: lines.map(FrameTextSampling.recognized))
            case .read(let next, let held, let unchanged, let blocks):
                state = next
                return Read(held: held, blocks: blocks, unchanged: unchanged)
            }
        }
    }
}
