import Observation
import TachiaiCore

/// The viewer over one or two feeds (Android's `NativePairViewer`): what its
/// controls, panes and notices show and what they do. The core decides each;
/// the host measures, draws and calls `run`.
@MainActor
@Observable
public final class ViewerModel {
    /// One feed's pane.
    public struct Pane: Equatable, Sendable {
        /// The pane for VoiceOver.
        public let description: String
        /// Shown in place of the video, with its recovery button.
        public let message: String?
        public let spokenMessage: String
        public let action: Action?
        /// Over the video while the feed is held for a delay: how long it
        /// still takes.
        public let delay: String?
        public let spokenDelay: String
        /// Which player draws it: another after a retry.
        let picture: ObjectIdentifier?

        public struct Action: Equatable, Sendable {
            public let title: String
            public let spoken: String
            public let enabled: Bool
        }
    }

    /// ⋯ More's items.
    public enum MenuAction: Equatable, Sendable {
        case startOver
        case status
        case quality
        case layout
        case swap
        case backToLive(FeedSide)
        case stop
        /// Translate text in video, for the main pane's feed (#664).
        case frameText
        /// A TV's submenus for the floating feed's corner and size (Android
        /// TV's), which hold the items below.
        case floatingPosition
        case floatingSize
        /// The floating feed to a corner.
        case floatingCorner(right: Bool, bottom: Bool)
        case floatingSized(FloatingFeedSize)
    }

    public struct MenuItem: Equatable, Sendable {
        public let action: MenuAction
        public let title: String
        public let enabled: Bool
        /// A checkable item's state; nil for an action.
        public var checked: Bool?
        /// A submenu's items; none for an item.
        public var items: [MenuItem] = []
    }

    /// The Audio panel's volume or balance.
    public enum MixLevel: Sendable {
        case overall, balance
    }

    /// The position row, the skips and Live.
    public struct Transport: Equatable, Sendable {
        /// The feed the scrub bar follows.
        public struct Position: Equatable, Sendable {
            public let title: String
            public let time: String
            public let spokenTime: String
            /// The scrub bar for VoiceOver.
            public let bar: String
            /// Where the bar's thumb is and where the bar ends, in whole
            /// seconds.
            public let seconds: Int64
            public let end: Int64
        }

        /// Nil hides the row and the skips.
        public var position: Position?
        public var liveShown = false
        /// Live is shown dimmed: it would move nothing.
        public var atLive = false
    }

    /// The controls as the core last decided them.
    public struct Controls: Equatable, Sendable {
        public let play: String
        public let playEnabled: Bool
        public let playPauses: Bool
        public let menu: [MenuItem]
    }

    /// Where everything is drawn, in points from the viewer's top left.
    public struct Layout: Equatable, Sendable {
        public let landscape: Bool
        public let plan: ViewerOverlayPlan
        public let feeds: [FeedSide: ViewerRect]
        /// How far a pane's message keeps from the pane's edges.
        public let insets: [FeedSide: ViewerInsets]
        public let notice: ViewerNoticePlace
    }

    /// What the host measured, in points.
    public struct Measures: Equatable, Sendable {
        public var width: Int32
        public var height: Int32
        public var topBar: Int32
        public var bottomBar: Int32
        /// The open panel's content, with its padding.
        public var sheet: Int32
        /// Apple TV: how far a side sheet keeps from the viewer's right edge,
        /// within tvOS's safe area. The sheet takes that much more of the
        /// video's width.
        public var sheetMargin: Int32

        public init(
            width: Int32 = 0, height: Int32 = 0, topBar: Int32 = 0, bottomBar: Int32 = 0, sheet: Int32 = 0,
            sheetMargin: Int32 = 0
        ) {
            self.width = width
            self.height = height
            self.topBar = topBar
            self.bottomBar = bottomBar
            self.sheet = sheet
            self.sheetMargin = sheetMargin
        }
    }

    /// An open panel's padding: 8 points at each side.
    public static let sheetPadding: Int32 = 16
    /// Left or Right on the volume or the balance on a TV: Android TV's seek
    /// bars step by a twentieth of their 100 (`AbsSeekBar`'s key increment).
    public static let mixKeyStep: Int32 = 5

    /// Where a panel taller than what it shows scrolls with Down on a TV,
    /// one offset a press, to its end: Android TV's `ScrollView.arrowScroll`
    /// moves by half of its height (`getMaxScrollAmount`) and no further than
    /// the end. None when it all shows.
    public static func arrowScrollStops(content: Int32, visible: Int32) -> [Int32] {
        guard visible > 0, content > visible else { return [] }
        let end = content - visible
        let jump = max(1, visible / 2)
        return Array(sequence(first: min(jump, end)) { $0 < end ? min($0 + jump, end) : nil })
    }

    public let sides: [FeedSide]
    public private(set) var controls: Controls
    public private(set) var panes: [FeedSide: Pane] = [:]
    public private(set) var mix = viewerMixDefault()
    public private(set) var panel: ViewerPanel?
    /// An open panel that keeps its own space makes the video smaller instead
    /// of covering it.
    public private(set) var fitsVideo = true
    public private(set) var controlsShown = true
    public internal(set) var transport = Transport()
    /// The Timing panel; nil for one feed.
    public internal(set) var timing: Timing?
    /// The Status panel's text while it is open.
    public private(set) var status: Status?
    /// The Quality panel while it is open.
    public private(set) var quality: Quality?
    /// The picture at the pending position, if the replay has one.
    public internal(set) var preview: ScrubPreview?
    /// The feed in front in landscape.
    public private(set) var primary = FeedSide.a
    /// The floating feed's size, which a TV's ⋯ More chooses.
    public private(set) var floatingSize = FloatingFeedSize.medium
    /// The layout asked for: landscape as the viewer opens, then ⋯ More's
    /// choice.
    public private(set) var wantsLandscape = true
    public private(set) var notice: String?
    /// "Stop playback?" is open. Closed on a TV, it leaves hidden controls
    /// hidden, as Android TV's dialog does.
    public var confirmsStop = false { didSet { if !confirmsStop, !television || controlsShown { showControls() } } }
    /// ⋯ More is open. While it is, its items stay those it opened with;
    /// closed, it takes the controls' items again.
    public var menuOpen = false {
        didSet {
            guard !menuOpen else { return }
            showControls()
            refresh()
        }
    }
    /// Translate text in video's chips over each pane (#664).
    public internal(set) var frameText: [FeedSide: FrameTextShown] = [:]
    /// A TV (Android TV's viewer), driven with its remote: the core's TV
    /// controls, and a focused control keeps the controls shown.
    public let television: Bool
    /// A control of the controls has the remote's focus, which keeps them
    /// shown (Android's `focusHeld`).
    @ObservationIgnored public var focusHeld = false

    /// Called once playback ended, with the streams screen's line about it.
    @ObservationIgnored public var finished: ((String?) -> Void)?

    private var floating = floatingDefault()
    private var aspects: [FeedSide: Double] = [:]
    @ObservationIgnored let watch: Watch
    @ObservationIgnored let nowMs: () -> Int64
    @ObservationIgnored let previews: ScrubPreviewLoader?
    /// Whether the layout follows the view's shape, because the device turns
    /// to the one asked for. Otherwise the view keeps its shape and takes the
    /// layout asked for.
    @ObservationIgnored private let turns: Bool
    @ObservationIgnored private var landscape = true
    @ObservationIgnored private var playing = false
    @ObservationIgnored private var hideAtMs: Int64?
    @ObservationIgnored private var noticeEndsMs: Int64?
    @ObservationIgnored private var notices: ViewerNoticesState?
    @ObservationIgnored private(set) var running = true
    // ViewerTransport.swift
    @ObservationIgnored private(set) var width = 0.0
    @ObservationIgnored var bar: ViewerTransportBar?
    @ObservationIgnored var moves: ViewerTransportState?
    @ObservationIgnored var movedAtMs: Int64 = 0
    @ObservationIgnored var queued: ViewerTransportAction?
    @ObservationIgnored var scrub = ViewerScrubState(pendingMs: nil, touch: false)
    @ObservationIgnored var scrubCommitsAtMs: Int64?
    /// What the scrub bar's slider last said: its value, its release, and a
    /// hold that may not be one.
    @ObservationIgnored var sliderValue: Double?
    @ObservationIgnored var sliderReleasedAtMs: Int64?
    @ObservationIgnored var sliderHeld = false
    @ObservationIgnored var taps = ViewerTapState(
        windowMs: viewerInteraction().doubleTapMs, pendingTapMs: nil, lastSkipMs: nil)
    @ObservationIgnored var togglesAtMs: Int64?
    // ViewerFrameText.swift
    @ObservationIgnored var frameTextOverrides: [FeedSide: Bool] = [:]
    @ObservationIgnored var frameTextUnavailableShown: Set<FeedSide> = []
    @ObservationIgnored var frameTextReader: FrameTextReader?
    @ObservationIgnored var frameTextVideoSizes: [FeedSide: (width: Int32, height: Int32)] = [:]
    /// Makes the text recognizer when text in the video is first read.
    @ObservationIgnored var makeFrameTextRecognizer: () -> any FrameTextRecognizing = { FrameTextOcr() }
    /// Reads a live channel's airing programmes, whose titles may choose the
    /// glossary of text in its video (#1752); nil where none can be read.
    @ObservationIgnored public var frameTextAiring: (@Sendable (ChosenStream, Int64) async -> [GlossaryProgram]?)?
    @ObservationIgnored var frameTextAirings: [FeedSide: FrameTextAiringLookup] = [:]
    // ViewerTiming.swift
    @ObservationIgnored var marks: EventMarksState?
    /// The pair they were made in.
    @ObservationIgnored var markedPair: Int64?
    @ObservationIgnored var alignment: MarkAlignment?
    @ObservationIgnored var awaited: AwaitedAlignment?
    // ViewerMedia.swift
    /// The system's media controls, taken while the viewer is open; nil
    /// where there are none.
    @ObservationIgnored public var media: (any MediaControls)?
    @ObservationIgnored var mediaOpen = false
    @ObservationIgnored var mediaPublished: MediaSessionState?

    public init(
        _ watch: Watch, turns: Bool, television: Bool = false, previews: ScrubPreviewLoader? = nil,
        nowMs: @escaping () -> Int64
    ) {
        self.watch = watch
        self.previews = previews
        self.turns = turns
        self.television = television
        self.nowMs = nowMs
        sides = watch.selected
        controls = Controls(play: "", playEnabled: false, playPauses: false, menu: [])
        watch.setGains(viewerMixGains(mix: mix, paired: watch.paired))
        watch.changed = { [weak self] in self?.refresh() }
        watch.ended = { [weak self] notice in self?.end(notice) }
        watch.announced = { [weak self] in self?.announce($0) }
        previews?.changed = { [weak self] in self?.preview = $0 }
        refresh()
    }

    public var paired: Bool { watch.paired }

    public func label(_ side: FeedSide) -> String { watch.label(side) }

    public func player(_ side: FeedSide) -> (any FeedPlayer)? { watch.player(side) }

    // MARK: Running

    /// Prepares and plays the feeds until playback ends or the task is
    /// cancelled.
    public func run() async {
        watch.start()
        openMedia()
        defer { closeMedia() }
        while running, !Task.isCancelled {
            tick()
            do { try await Task.sleep(for: .milliseconds(playbackLimits().viewerTickMs)) } catch { return }
        }
    }

    func tick() {
        guard running else { return }
        watch.tick()
        runQueuedMove()
        act(at: nowMs())
        // A feed may start or stop playing without a change.
        publishMedia()
    }

    /// Does what was put off until now.
    func act(at now: Int64) {
        guard running else { return }
        if let commits = scrubCommitsAtMs, now >= commits { commitScrub() }
        if let toggles = togglesAtMs, now >= toggles { toggleAfterTap() }
        if let ends = noticeEndsMs, now >= ends { clearNotice() }
        if let hides = hideAtMs, now >= hides {
            hideAtMs = nil
            let input = ViewerAutoHideInput(
                shown: controlsShown, covered: panel != nil || confirmsStop || menuOpen, playing: playing,
                focusHeld: focusHeld,
                scrubbing: scrub.pendingMs != nil)
            if viewerControlsAutoHide(input: input) { controlsShown = false }
        }
    }

    func refresh() {
        guard running else { return }
        // A pair's skip holds both feeds for a moment, which is not shown.
        let holdingSkip = moves?.skipInFlight == true && watch.busy
        let asked = holdingSkip ? playing : watch.requestedPlaying
        var shown: [FeedSide: Pane] = [:]
        for side in sides {
            shown[side] = pane(side)
            if let aspect = watch.player(side)?.reading.aspect, aspects[side] != aspect { aspects[side] = aspect }
        }
        if shown != panes { panes = shown }
        let navigation = watch.navigation(primary: primary)
        refreshTransport(navigation)
        followMarks()
        let decided = decidedControls(asked, holdingSkip: holdingSkip, startOver: navigation.startOver != nil)
        var controls = Controls(decided, frameText: frameTextChoice, floating: floatingMenus)
        // An open menu keeps its items, as Android's popup menu does: rebuilt
        // while it is open, as when a replay ends, tvOS's menu closes its open
        // submenu and moves its focus to its first item (#2068).
        if menuOpen {
            controls = Controls(
                play: controls.play, playEnabled: controls.playEnabled, playPauses: controls.playPauses,
                menu: self.controls.menu)
        }
        if controls != self.controls { self.controls = controls }
        let timing = shownTiming(decided)
        if timing != self.timing { self.timing = timing }
        let details = panel == .status ? shownStatus() : nil
        if details != status { status = details }
        let quality = panel == .quality ? shownQuality() : nil
        if quality != self.quality { self.quality = quality }
        if asked != playing {
            playing = asked
            showControls()
        }
        let line = viewerStatusLineText(status: watch.status, volumeFailed: watch.volumeFailed).render()
        let update = viewerNoticesNext(
            state: notices,
            event: .observe(
                status: line,
                feeds: sides.map { ViewerFeedAvailability(name: $0.letter, available: shown[$0]?.message == nil) },
                nowMs: nowMs()))
        notices = update.state
        if let notice = update.notice { show(viewerNoticeText(notice: notice).render()) }
        updateFrameText()
        if !sides.contains(where: watch.ready) { suspendControls() }
        publishMedia()
    }

    private func pane(_ side: FeedSide) -> Pane {
        let label = watch.label(side)
        let pane = watch.pane(side)
        let message = pane.message.map { feedPaneText(message: $0, title: "", account: "").render() }
        let delay = message == nil && watch.buildingDelay?.side == side
            ? watch.buildingDelay.map { delayBuildPaneText(remainingMs: $0.remainingMs).render() } : nil
        return Pane(
            description: viewerText(line: .feedDescription(label: label, paired: paired)).render(),
            message: message,
            spokenMessage: viewerText(line: .feedLine(label: label, text: message ?? "")).render(),
            action: pane.action.map { action in
                let title = feedPaneActionText(action: action).render()
                return Pane.Action(
                    title: title, spoken: viewerText(line: .feedAction(label: label, action: title)).render(),
                    enabled: action.enabled)
            }, delay: delay, spokenDelay: viewerText(line: .feedLine(label: label, text: delay ?? "")).render(),
            picture: watch.player(side).map(ObjectIdentifier.init))
    }

    private func decidedControls(_ asked: Bool, holdingSkip: Bool, startOver: Bool) -> ViewerControls {
        func feed(_ side: FeedSide) -> ViewerControlsFeed {
            ViewerControlsFeed(
                ready: watch.ready(side), label: watch.label(side), marked: marked(side),
                backToLiveShown: watch.live(side), backToLiveEnabled: watch.canReturnToLive(side))
        }
        return viewerControls(
            input: ViewerControlsInput(
                paired: paired, a: feed(.a), b: feed(.b), requestedPlaying: asked, busy: watch.busy,
                pairBusy: watch.pairBusy, skipHold: holdingSkip, delayBuilding: watch.buildingDelay?.side, canMark: canMark,
                landscape: landscape, television: television, startOver: startOver, quality: true))
    }

    // MARK: Layout

    public func layout(_ measures: Measures) -> Layout {
        let (width, height) = (measures.width, measures.height)
        let landscape = isLandscape(width, height)
        let side = viewerSideSheet(width: width, landscape: landscape, panelOpen: panel != nil, density: density)
        let plan = viewerOverlayPlan(
            input: ViewerOverlayInput(
                width: width, height: height, landscape: landscape, controls: controlsShown,
                panel: panel.map { viewerPanelSpace(panel: $0) }, fit: fitsVideo, topBarHeight: measures.topBar,
                bottomBarHeight: measures.bottomBar,
                sheetWidth: sheetWidth(width, height) + (side ? measures.sheetMargin : 0),
                sheetHeight: min(
                    measures.sheet,
                    viewerSheetCap(height: height, topBarHeight: measures.topBar, bottomBarHeight: measures.bottomBar)),
                sideSheet: side))
        var feeds: [FeedSide: ViewerRect] = [:]
        if paired {
            let bounds = twoFeedBounds(
                input: TwoFeedBoundsInput(
                    width: plan.stage.width, height: plan.stage.height, landscape: landscape, primaryA: primary == .a,
                    aspectA: aspects[.a] ?? 0, aspectB: aspects[.b] ?? 0, floatingX: floating.x, floatingY: floating.y,
                    floatingTop: plan.floatingTop, floatingRight: plan.floatingRight, floatingBottom: plan.floatingBottom,
                    floatingSize: floatingSize))
            feeds = [.a: bounds.a, .b: bounds.b]
        } else if let only = sides.first {
            feeds = [only: ViewerRect(left: 0, top: 0, width: plan.stage.width, height: plan.stage.height)]
        }
        return Layout(
            landscape: landscape, plan: plan, feeds: feeds,
            insets: feeds.mapValues {
                viewerPaneInsets(
                    pane: $0, clearTop: plan.floatingTop, clearRight: plan.floatingRight, clearBottom: plan.floatingBottom)
            },
            notice: viewerNoticePlace(stageWidth: plan.stage.width, topBarHeight: measures.topBar, density: density))
    }

    /// Points to the core's dp: 2 on a TV, whose 1920 points across are
    /// Android TV's pixels at 1080p, where a dp is 2, so its sizes take
    /// Android TV's share of the screen; 1 elsewhere.
    public var density: Double { television ? 2 : 1 }

    /// An open panel's width, for measuring its height.
    public func sheetWidth(_ width: Int32, _ height: Int32) -> Int32 {
        viewerSheetWidth(
            width: width, landscape: isLandscape(width, height), panelOpen: panel != nil, density: density,
            horizontalPadding: Self.sheetPadding)
    }

    private func isLandscape(_ width: Int32, _ height: Int32) -> Bool {
        turns ? width > height : wantsLandscape
    }

    /// The viewer's size changed: the controls name the other layout.
    public func measured(width: Int32, height: Int32) {
        landscape = isLandscape(width, height)
        self.width = Double(width)
        refresh()
    }

    // MARK: Touches

    /// A tap on a feed, `x` from the viewer's left, or VoiceOver's, which
    /// has no place.
    public func tap(_ side: FeedSide, at x: Double? = nil) {
        switch feedTapAction(landscape: landscape, paired: paired, tappedPrimary: side == primary) {
        case .swap: swap()
        case .videoTap: tapVideo(at: x)
        }
    }

    /// Whether a drag moves the feed: the floating one in landscape.
    public func floats(_ side: FeedSide) -> Bool { paired && landscape && side != primary }

    /// The floating feed's top left was dragged to `left`, `top`.
    public func drag(_ side: FeedSide, left: Double, top: Double, in layout: Layout) {
        guard floats(side), let rect = layout.feeds[side] else { return }
        let plan = layout.plan
        floating = floatingFromDrag(
            left: left, top: top - Double(plan.floatingTop), travelX: plan.floatingRight - rect.width,
            travelY: plan.floatingBottom - plan.floatingTop - rect.height)
    }

    func toggleControls() {
        if controlsShown { hideControls() } else { showControls() }
    }

    /// Hides the controls, closing the panel and dropping what they began.
    func hideControls() {
        suspendControls()
        panel = nil
        controlsShown = false
    }

    /// Shows the controls and starts their time again.
    public func showControls() {
        controlsShown = true
        hideAtMs = panel == nil && playing ? nowMs() + viewerInteraction().controlsHideMs : nil
    }

    /// Drops what the controls had begun: a pending scrub, a tap and queued
    /// presses.
    private func suspendControls() {
        hideAtMs = nil
        cancelScrub()
        resetTaps()
        nextMove(.reset)
    }

    /// The controls stay while something is chosen.
    func keepControls() { hideAtMs = nil }

    // MARK: Controls

    public func playOrPause() {
        nextMove(.reset)
        if controls.playPauses { watch.pause() } else { watch.play() }
        showControls()
    }

    public func toggle(_ value: ViewerPanel) {
        panel = panel == value ? nil : value
        showControls()
        refresh()
    }

    public func toggleFit() {
        fitsVideo.toggle()
        showControls()
    }

    public func setMix(_ value: ViewerMix) {
        guard viewerMixValid(mix: value) else { return }
        mix = value
        watch.setGains(viewerMixGains(mix: value, paired: paired))
        showControls()
    }

    public func choose(_ action: MenuAction) {
        switch action {
        case .layout:
            wantsLandscape = !landscape
            if !turns { landscape = wantsLandscape }
            refresh()
        case .swap: swap()
        case .startOver: startOver()
        case .backToLive(let side): returnToLive(side)
        case .stop: confirmsStop = true
        case .status: toggle(.status)
        case .quality: toggle(.quality)
        case .frameText: toggleFrameText()
        case .floatingPosition, .floatingSize: break
        case .floatingCorner(let right, let bottom): placeFloating(right: right, bottom: bottom)
        case .floatingSized(let size): sizeFloating(size)
        }
    }

    /// Left or Right on the volume or the balance on a TV, as on Android TV's
    /// seek bars: a step, within 0 to 100. False where it is at its end
    /// already, where Android TV's key moves the focus instead.
    @discardableResult
    public func stepMix(_ level: MixLevel, forward: Bool) -> Bool {
        let step = forward ? Self.mixKeyStep : -Self.mixKeyStep
        var next = mix
        switch level {
        case .overall: next.overall = min(100, max(0, mix.overall + step))
        case .balance: next.balance = min(100, max(0, mix.balance + step))
        }
        guard next != mix else { return false }
        setMix(next)
        return true
    }

    /// The floating feed to a corner (Android TV's `placeFloating`).
    private func placeFloating(right: Bool, bottom: Bool) {
        floating = FloatingFeedPosition(x: right ? 1 : 0, y: bottom ? 1 : 0)
        showControls()
        refresh()
    }

    /// Android TV's `sizeFloating`.
    private func sizeFloating(_ size: FloatingFeedSize) {
        floatingSize = size
        showControls()
        refresh()
    }

    /// A TV's ⋯ More submenus for a pair's floating feed, its corners and its
    /// sizes, each checked where the feed is (Android TV's `showMore`).
    private var floatingMenus: [MenuItem] {
        guard television, paired else { return [] }
        func say(_ line: ViewerLine) -> String { viewerText(line: line).render() }
        let corners = [(false, false), (true, false), (false, true), (true, true)].map { right, bottom in
            MenuItem(
                action: .floatingCorner(right: right, bottom: bottom), title: say(.floatingCorner(right: right, bottom: bottom)),
                enabled: true, checked: floating.x == (right ? 1 : 0) && floating.y == (bottom ? 1 : 0))
        }
        let sizes = [FloatingFeedSize.small, .medium, .large].map { size in
            MenuItem(
                action: .floatingSized(size), title: say(.floatingSizeChoice(size: size)), enabled: true,
                checked: floatingSize == size)
        }
        return [
            MenuItem(action: .floatingPosition, title: say(.floatingPosition), enabled: true, items: corners),
            MenuItem(action: .floatingSize, title: say(.floatingSize), enabled: true, items: sizes),
        ]
    }

    private func swap() {
        guard paired else { return }
        primary = primary.other
        cancelScrub()
        showControls()
        refresh()
    }

    public func recover(_ side: FeedSide) { watch.retry(side) }

    // MARK: The remote

    /// The remote's Back (Android TV's `handleBack`): it closes the menu, a
    /// pending scrub, the panel and the controls, in that order
    /// (`viewerBackStep`); then it asks "Stop playback?"
    /// (`viewerBackAction`).
    @discardableResult
    public func back() -> ViewerBackAction {
        let step = viewerBackStep(
            input: ViewerBackInput(
                menu: menuOpen, scrubbing: scrub.pendingMs != nil, panel: panel != nil, controls: controlsShown))
        switch step {
        case .closeMenu: menuOpen = false
        case .cancelScrub:
            cancelScrub()
            showControls()
            refresh()
        case .closePanel: if let panel { toggle(panel) }
        case .hideControls: hideControls()
        case .leave:
            let action = viewerBackAction(viewerHandled: false, viewerOpen: running, viewerShown: true, starting: false)
            switch action {
            case .confirmStop: confirmsStop = true
            case .stop: stop()
            case .handled, .finish: break
            }
            return action
        }
        return .handled
    }

    // MARK: Ending

    /// The user's Stop.
    public func stop() { end(.stopped) }

    /// The app left the foreground.
    public func background() {
        let left = watchBackground(phase: .viewing)
        guard left.action == .stopViewer, case .shown(let notice) = left.line else { return }
        end(notice)
    }

    private func end(_ notice: PlaybackNotice) {
        guard running else { return }
        running = false
        closeMedia()
        closeFrameText()
        previews?.clear()
        clearNotice()
        finished?(watch.stop(notice)?.render())
    }

    /// Shows `message`, which what changes meanwhile follows.
    func announce(_ message: String) {
        let update = viewerNoticesNext(state: notices, event: .hold(message: message, nowMs: nowMs()))
        notices = update.state
        if let notice = update.notice { show(viewerNoticeText(notice: notice).render()) }
    }

    func show(_ text: String) {
        // The open panel shows it already.
        guard panel != .status else { return }
        notice = text
        noticeEndsMs = nowMs() + viewerNoticeTiming().shownMs
    }

    private func clearNotice() {
        notice = nil
        noticeEndsMs = nil
    }
}

extension ViewerModel.Controls {
    /// `frameText` is Translate text in video's item, after Quality;
    /// `floating` a TV's floating feed submenus, after Swap.
    init(_ decided: ViewerControls, frameText: FrameTextChoice? = nil, floating: [ViewerModel.MenuItem] = []) {
        func items(_ list: [(ViewerModel.MenuAction, ViewerControl)]) -> [ViewerModel.MenuItem] {
            list.filter(\.1.visible).map { ViewerModel.MenuItem(action: $0, title: $1.label.render(), enabled: $1.enabled) }
        }
        var menu = items([(.startOver, decided.startOver), (.status, decided.playbackStatus), (.quality, decided.quality)])
        if let frameText, frameText.visible {
            menu.append(
                ViewerModel.MenuItem(
                    action: .frameText, title: frameText.label.render(), enabled: frameText.enabled, checked: frameText.checked))
        }
        menu += items([(.layout, decided.layout), (.swap, decided.swap)]) + floating
        menu += items([(.backToLive(.a), decided.backToLiveA), (.backToLive(.b), decided.backToLiveB), (.stop, decided.stop)])
        self.init(
            play: decided.play.label.render(), playEnabled: decided.play.enabled, playPauses: decided.playPauses, menu: menu)
    }
}
