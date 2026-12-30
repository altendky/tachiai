import Foundation
import TachiaiCore

// Translate text in video (#664) in the viewer, as Android's
// `NativePairViewer` runs it: only the main pane's feed is read, its provider's
// default applies until ⋯ More turns it over for that feed in this viewer,
// and a feed whose pictures cannot be read says so once. The core decides
// each of these.
extension ViewerModel {
    /// The pane that may read its video's text.
    var frameTextMain: FeedSide? { frameTextMainFeed(selected: sides, primary: primary) }

    /// A feed's Translate text in video inputs; nil without the text
    /// settings or a stream, and where Text in video is not offered (Apple
    /// TV for now, #2052), so that there is no item and nothing is read.
    func frameTextFeed(_ side: FeedSide) -> FrameTextFeed? {
        guard frameTextOffered(recognizerSupported: textRecognizerSupported()), let translation = watch.translation,
              let stream = watch.streams[side], stream.textSource != nil
        else {
            return nil
        }
        // Every feed's pictures can be read (`AVFrameTextVideo`); a FairPlay
        // feed would report false here, never worked around.
        return FrameTextFeed(providerDefault: translation.frameText(stream.instance), framesReadable: true)
    }

    /// Whether the side's player gives its pictures; one still being made is
    /// taken to, as every player of a real feed does.
    func frameTextReadable(_ side: FeedSide) -> Bool {
        watch.player(side).map { $0.frameTextVideo != nil } ?? true
    }

    /// ⋯ More's item, for the main pane's feed.
    var frameTextChoice: FrameTextChoice? {
        guard let side = frameTextMain, let feed = frameTextFeed(side) else { return nil }
        return TachiaiCore.frameTextChoice(
            feed: feed, overrideOn: frameTextOverrides[side], surfaceReadable: frameTextReadable(side))
    }

    /// ⋯ More's Translate text in video: turns it over for the main pane's
    /// feed until the viewer ends, and says which way.
    func toggleFrameText() {
        guard let side = frameTextMain, let feed = frameTextFeed(side) else { return }
        let turned = frameTextToggle(feed: feed, overrideOn: frameTextOverrides[side])
        frameTextOverrides[side] = turned.overrideOn
        refresh()
        show(frameTextNoticeText(notice: turned.notice).render())
    }

    /// The displayed video's size in pixels, as the view lays it out; it
    /// sizes the sampled pictures as Android's video surface does.
    public func videoShown(_ side: FeedSide, width: Int32, height: Int32) {
        if width > 0, height > 0 {
            frameTextVideoSizes[side] = (width, height)
        } else {
            frameTextVideoSizes[side] = nil
        }
    }

    /// Reads the main pane's video while it is on, and stops otherwise.
    func updateFrameText() {
        guard let translation = watch.translation else { return }
        let side = frameTextMain
        let feed = side.flatMap(frameTextFeed)
        let run: FrameTextRun = side.map {
            frameTextRun(feed: feed, overrideOn: frameTextOverrides[$0], mainPane: true, surfaceReadable: frameTextReadable($0))
        } ?? .off
        if run == .running, let side, let video = watch.player(side)?.frameTextVideo, let stream = watch.streams[side],
           let source = stream.textSource
        {
            reader().attach(
                side, video: video, source: source, glossary: SumoGlossary.shared.selected(airingNames(side, stream, source)),
                translator: translation.frameTextTranslator(source)
            ) { [weak self] in self?.frameTextVideoSizes[side] }
        } else {
            frameTextReader?.detach()
        }
        // Held, so a feed's own notice that follows doesn't cover it.
        if run == .unavailable, let side, frameTextUnavailableShown.insert(side).inserted {
            announce(frameTextNoticeText(notice: .unavailable).render())
        }
    }

    /// Stops reading for good as the viewer ends; the choices end with it.
    func closeFrameText() {
        frameTextReader?.close()
        frameTextReader = nil
        frameTextOverrides.removeAll()
        frameTextUnavailableShown.removeAll()
        frameTextAirings.removeAll()
        frameText.removeAll()
    }

    /// The names that choose the feed's glossary: the stream's own, and while
    /// it reads a live ABEMA channel the title of the programme airing now
    /// (Android's `processFrameTextAiring`), looked up when the core says.
    private func airingNames(_ side: FeedSide, _ stream: ChosenStream, _ source: ProviderTextSource) -> [String] {
        guard let airing = frameTextAiring, stream.feed.playback == .abemaChannel else { return source.streamNames }
        let now = watch.wallMs()
        let lookup = frameTextAirings[side] ?? {
            let made = FrameTextAiringLookup(streamNames: source.streamNames, nowEpochMs: now)
            frameTextAirings[side] = made
            return made
        }()
        if lookup.begin(nowEpochMs: now) {
            Task { [weak self] in
                let programs = await airing(stream, now)
                guard let self, self.frameTextAirings[side] === lookup else { return }
                lookup.complete(programs, nowEpochMs: self.watch.wallMs())
                self.refresh()
            }
        }
        return lookup.names
    }

    private func reader() -> FrameTextReader {
        if let frameTextReader { return frameTextReader }
        let start = ContinuousClock.now
        let made = FrameTextReader(
            recognizer: makeFrameTextRecognizer(),
            clock: { Int64((ContinuousClock.now - start) / .milliseconds(1)) }
        ) { [weak self] side, shown in
            guard let self else { return }
            if self.frameText[side] != shown { self.frameText[side] = shown }
        }
        frameTextReader = made
        return made
    }
}

/// A live channel's airing programme for the glossary (Android's
/// `FrameTextAiringLookup`, #1752, user decision 2026-12-16): the core
/// decides which names count and when to look the schedule up, at the start
/// unless the stream's names alone choose the glossary, then again when the
/// airing programme ends. A failed lookup keeps the schedule already known,
/// so it never retries sooner. Titles are never logged.
@MainActor
final class FrameTextAiringLookup {
    private let streamNames: [String]
    private var schedule: [GlossaryProgram]?
    private var pending = false
    private var decided: GlossaryAiring

    init(streamNames: [String], nowEpochMs: Int64) {
        self.streamNames = streamNames
        decided = glossaryAiring(glossary: SumoGlossary.shared.current, names: streamNames, schedule: nil, nowEpochMs: nowEpochMs)
    }

    /// The names that choose the feed's glossary.
    var names: [String] { decided.names }

    /// Whether a lookup is due now; it is then running.
    func begin(nowEpochMs: Int64) -> Bool {
        guard !pending, let at = decided.lookUpAtEpochMs, nowEpochMs >= at else { return false }
        pending = true
        return true
    }

    /// The lookup's answer: the programmes, or nil when it failed.
    func complete(_ programs: [GlossaryProgram]?, nowEpochMs: Int64) {
        pending = false
        schedule = programs ?? schedule ?? []
        decided = glossaryAiring(
            glossary: SumoGlossary.shared.current, names: streamNames, schedule: schedule, nowEpochMs: nowEpochMs)
    }
}
