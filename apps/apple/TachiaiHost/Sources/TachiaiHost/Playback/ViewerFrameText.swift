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
    /// settings or a stream.
    func frameTextFeed(_ side: FeedSide) -> FrameTextFeed? {
        guard let translation = watch.translation, let stream = watch.streams[side], stream.textSource != nil else {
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
        if run == .running, let side, let video = watch.player(side)?.frameTextVideo,
           let source = watch.streams[side]?.textSource
        {
            reader().attach(
                side, video: video, source: source, glossary: SumoGlossary.shared.selected(source.streamNames),
                translator: translation.frameTextTranslator(source)
            ) { [weak self] in self?.frameTextVideoSizes[side] }
        } else {
            frameTextReader?.detach()
        }
        if run == .unavailable, let side, frameTextUnavailableShown.insert(side).inserted {
            show(frameTextNoticeText(notice: .unavailable).render())
        }
    }

    /// Stops reading for good as the viewer ends; the choices end with it.
    func closeFrameText() {
        frameTextReader?.close()
        frameTextReader = nil
        frameTextOverrides.removeAll()
        frameTextUnavailableShown.removeAll()
        frameText.removeAll()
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
