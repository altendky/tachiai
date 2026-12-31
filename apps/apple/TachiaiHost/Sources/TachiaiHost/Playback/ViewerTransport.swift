import TachiaiCore

/// The viewer's position row, scrub bar, skips, Live and Start over. What a
/// press does while an earlier move settles, and what a scrub or a tap means,
/// are the core's (`viewerTransportNext`, `viewerScrubNext`,
/// `viewerTapApply`).
extension ViewerModel {
    /// A skip button, left to right.
    public struct Skip: Equatable, Hashable, Sendable {
        public let deltaMs: Int64
        public let title: String
        public let spoken: String
        public var back: Bool { deltaMs < 0 }
    }

    /// The buttons before Play and after it.
    public static let skips: (back: [Skip], forward: [Skip]) = {
        let steps = timingConstants()
        func skip(_ deltaMs: Int64) -> Skip {
            Skip(
                deltaMs: deltaMs, title: viewerText(line: .skipButton(deltaMs: deltaMs)).render(),
                spoken: viewerText(line: .skipDescription(deltaMs: deltaMs)).render())
        }
        return ([skip(-steps.skipLongMs), skip(-steps.skipShortMs)], [skip(steps.skipShortMs), skip(steps.skipLongMs)])
    }()

    // MARK: The position row

    func refreshTransport(_ navigation: ViewerNavigation) {
        let previous = bar
        bar = navigation.transport
        let settling = settling
        var shown = Transport(position: nil, liveShown: navigation.liveView, atLive: navigation.atLive)
        if let bar {
            nextScrub(.retarget(to: bar), on: previous)
            let target = bar.target
            let shownMs = viewerTransportShownMs(
                state: moves ?? .idle, holding: settling, scrubbingMs: scrub.pendingMs, positionMs: target.positionMs)
            let position = target.place(shownMs)
            let title = watch.label(bar.side)
            shown.position = Transport.Position(
                title: title,
                time: (scrub.pendingMs == nil ? transportPositionText(position: position) : scrubTargetText(position: position))
                    .render(),
                spokenTime: transportPositionDescription(position: position).render(),
                bar: viewerText(line: .positionIn(title: title)).render(), seconds: shownMs / 1000,
                end: max(1, target.durationMs / 1000))
        } else {
            cancelScrub()
        }
        if shown != transport { transport = shown }
        let action = nextMove(.observed(holding: settling))
        if action == .runQueuedLive || action?.queuedSkipMs != nil {
            queued = action
            Task { [weak self] in self?.runQueuedMove() }
        }
    }

    // MARK: Moves

    /// The dispatched skip, Live or Start over still settles.
    private var settling: Bool {
        viewerTransportSettling(
            state: moves ?? .idle, elapsedMs: nowMs() - movedAtMs, busy: watch.busy, buffering: watch.loading)
    }

    /// The controller's next action; its notice is shown here.
    @discardableResult
    func nextMove(_ event: ViewerTransportEvent) -> ViewerTransportAction? {
        let update = viewerTransportNext(state: moves, event: event)
        moves = update.state
        if let notice = update.notice { show(viewerTransportNoticeText(notice: notice).render()) }
        return update.action
    }

    /// The presses made while the last move settled.
    func runQueuedMove() {
        guard running, let action = queued else { return }
        queued = nil
        guard !watch.busy, let target = watch.navigation(primary: primary).transport else { return }
        if action == .runQueuedLive {
            if target.target.anyLive { dispatchLive(target) }
        } else if let deltaMs = action.queuedSkipMs {
            dispatchSkip(deltaMs, flash: false, target)
        }
    }

    /// A skip button.
    public func skip(_ skip: Skip) {
        requestSkip(skip.deltaMs, flash: false)
        showControls()
    }

    /// Buttons, taps and the scrub bar all skip here.
    private func requestSkip(_ deltaMs: Int64, flash: Bool) {
        guard let bar = watch.navigation(primary: primary).transport else { return }
        let action = nextMove(
            .skip(deltaMs: deltaMs, flash: flash, target: bar.target, settling: settling, busy: watch.blocked))
        switch action {
        case .flash(let flash): flashPosition(flash.deltaMs, flash.positionMs, bar)
        case .skip(let deltaMs, let flash): dispatchSkip(deltaMs, flash: flash, bar)
        default: break
        }
    }

    private func dispatchSkip(_ deltaMs: Int64, flash: Bool, _ bar: ViewerTransportBar) {
        let move = watch.skip(deltaMs)
        if move.moved {
            let position = move.target(bar.side) ?? bar.target.positionMs + move.plan.movementMs
            moved(position)
            if flash { flashPosition(move.plan.movementMs, position, bar) }
        } else {
            refused(move, forward: deltaMs > 0)
        }
        refresh()
    }

    /// Live: the feeds to their live position, or a single feed's own Back to
    /// live while it has no position.
    public func goLive() {
        showControls()
        let navigation = watch.navigation(primary: primary)
        let alone = paired ? nil : sides.first(where: watch.live)
        switch nextMove(
            .live(
                target: navigation.transport?.target, atLive: navigation.atLive && watch.buildingDelay == nil,
                settling: settling, busy: watch.blocked,
                backToLive: alone))
        {
        case .live: if let bar = navigation.transport { dispatchLive(bar) }
        case .backToLive(let side): returnToLive(side)
        case .refresh: refresh()
        default: break
        }
    }

    private func dispatchLive(_ bar: ViewerTransportBar) {
        let move = watch.goLive()
        if move.moved {
            moved(move.target(bar.side) ?? bar.target.positionMs)
            if let notice = liveNotice(plan: move.plan, pair: paired) { show(liveNoticeText(notice: notice).render()) }
        } else {
            refused(move, forward: true, live: true)
        }
        refresh()
    }

    /// ⋯ More's Back to live.
    func returnToLive(_ side: FeedSide) {
        if watch.canReturnToLive(side) {
            watch.returnToLive(side)
            showControls()
        }
        refresh()
    }

    func startOver() {
        let navigation = watch.navigation(primary: primary)
        let target = navigation.startOver
        guard nextMove(.startOver(available: target != nil, busy: watch.busy)) == .startOver, let target else { return }
        cancelScrub()
        let move = watch.startOver()
        // The position row may follow the live feed, which stays.
        if move.moved { moved(navigation.transport.flatMap { move.target($0.side) }) }
        if !move.moved, move.reason != nil {
            refused(move, forward: false)
        } else if let notice = startOverNotice(
            plan: move.plan, targetMs: move.target(target.side), durationMs: target.target.durationMs, pair: paired)
        {
            show(startOverNoticeText(notice: notice).render())
        }
        refresh()
    }

    private func moved(_ positionMs: Int64?) {
        movedAtMs = nowMs()
        nextMove(.moved(positionMs: positionMs))
    }

    /// Says why nothing moved.
    private func refused(_ move: FeedMove, forward: Bool, live: Bool = false) {
        if let reason = move.reason {
            show(viewerStatusText(status: .skipUnmoved(reason: reason, canceledBuild: false, resumed: true)).render())
        } else if let refusal = skipRefusal(plan: move.plan, forward: forward, pair: paired, live: live) {
            show(skipRefusalText(refusal: refusal).render())
        }
    }

    private func flashPosition(_ deltaMs: Int64, _ positionMs: Int64, _ bar: ViewerTransportBar) {
        show(skipFlashText(amount: skipAmount(deltaMs: deltaMs), position: bar.target.place(positionMs)).render())
    }

    // MARK: The scrub bar

    /// The slider says that a finger took the scrub bar, or let it go. Right
    /// after a release SwiftUI's says once more that it was taken, with the
    /// value it was released at, and nothing ends that. This hold counts only
    /// once the value changes.
    public func scrub(held: Bool) {
        if !held {
            sliderReleasedAtMs = nowMs()
            sliderHeld = false
            commitScrub(lifted: true)
        } else if let released = sliderReleasedAtMs, nowMs() - released < Self.sliderEchoMs {
            sliderHeld = true
        } else {
            nextScrub(.touchStart(valueMs: (transport.position?.seconds ?? 0) * 1000))
            showScrub()
        }
    }

    /// The slider moved to `value`, in seconds.
    public func scrub(to value: Double) {
        guard value != sliderValue else { return }
        sliderValue = value
        let valueMs = Int64(value.rounded()) * 1000
        if scrub.touch {
            nextScrub(.touchMove(valueMs: valueMs))
        } else {
            nextScrub(sliderHeld ? .touchStart(valueMs: valueMs) : .set(valueMs: valueMs))
        }
        showScrub()
    }

    /// How soon after a release a new hold may be SwiftUI's own.
    private static let sliderEchoMs: Int64 = 250

    /// VoiceOver's step on the scrub bar.
    public func scrub(forward: Bool) {
        guard let bar, let position = transport.position else { return }
        let stepMs = viewerScrubAssistiveStepMs(durationMs: bar.target.durationMs)
        nextScrub(.set(valueMs: position.seconds * 1000 + (forward ? stepMs : -stepMs)))
        showScrub()
    }

    private func showScrub() {
        guard let bar, let pendingMs = scrub.pendingMs else { return }
        keepControls()
        previews?.request(bar.side, positionMs: pendingMs, durationMs: bar.target.durationMs)
        refresh()
    }

    /// A scrub is a skip by the distance from the bar's feed's position now.
    func commitScrub(lifted: Bool = false) {
        let pending = scrub.pendingMs != nil
        let current = watch.navigation(primary: primary).transport
        let deltaMs = nextScrub(lifted ? .touchEnd(current: current) : .commit(current: current))
        guard pending else { return }
        previews?.stop()
        if let deltaMs { requestSkip(deltaMs, flash: false) }
        if controlsShown { showControls() }
        refresh()
    }

    func cancelScrub() {
        guard scrub.pendingMs != nil || scrub.touch else { return }
        nextScrub(.cancel)
        previews?.stop()
    }

    @discardableResult
    private func nextScrub(_ event: ViewerScrubEvent, on previous: ViewerTransportBar? = nil) -> Int64? {
        let update = viewerScrubNext(state: scrub, bar: previous ?? bar, event: event)
        scrub = update.state
        switch update.idle {
        case .keep: break
        case .restart: scrubCommitsAtMs = after(timingConstants().scrubCommitIdleMs)
        case .stop: scrubCommitsAtMs = nil
        }
        return update.skipMs
    }

    /// Where the picture sits above the scrub bar, whose row starts `rowTop`
    /// down the bottom bar and whose thumb is at `thumb` from the viewer's
    /// left.
    public func previewPlace(in layout: Layout, rowTop: Int32, thumb: Int32) -> ViewerRect {
        scrubPreviewPlace(
            size: scrubPreviewSize(
                width: Int32(width), density: density, horizontalPadding: Self.previewPadding,
                verticalPadding: Self.previewPadding),
            bar: layout.plan.bottomBar, rowTop: layout.plan.bottomBar.top + rowTop, thumbX: thumb, density: density)
    }

    /// The picture's border: 2 points at each side.
    public static let previewPadding: Int32 = 4

    // MARK: The remote

    /// A remote key while the controls are hidden (Android TV's
    /// `hiddenOverlayKey`, `viewerHiddenKey`): while something can skip,
    /// Left and Right skip 10 s and flash the position, leaving the controls
    /// hidden; other keys show them, Select on Play/Pause. Nil while they
    /// are shown, when the key is the focused control's.
    @discardableResult
    public func hiddenKey(_ key: RemoteKey) -> HiddenKeyAction? {
        guard running, !controlsShown, !confirmsStop else { return nil }
        let action = viewerHiddenKey(key: key, skippable: watch.navigation(primary: primary).transport != nil)
        let step = timingConstants().skipShortMs
        switch action {
        case .skipBack: requestSkip(-step, flash: true)
        case .skipForward: requestSkip(step, flash: true)
        case .reveal, .revealOnPlay: showControls()
        }
        return action
    }

    /// A fast-forward or rewind from the system's media controls (Android's
    /// `remoteSkip`): the viewer's own skip, which moves both feeds together
    /// and flashes the position while the controls are hidden.
    func remoteSkip(_ deltaMs: Int64) {
        requestSkip(deltaMs, flash: !controlsShown)
    }

    /// Left or Right on the focused scrub bar, held for `heldMs`: the
    /// pending choice moves by the core's step, which grows while held.
    public func scrubStep(forward: Bool, heldMs: Int64) {
        guard transport.position != nil else { return }
        nextScrub(.step(forward: forward, heldMs: heldMs))
        showScrub()
    }

    /// Select on the scrub bar, or the focus leaving it: a pending choice
    /// commits.
    public func commitRemoteScrub() {
        guard scrub.pendingMs != nil, !scrub.touch else { return }
        commitScrub()
    }

    // MARK: Taps

    /// A tap on the video, `x` from the viewer's left; without it the controls
    /// show or hide at once.
    public func tapVideo(at x: Double?) {
        guard let x else {
            resetTaps()
            return toggleControls()
        }
        let update = viewerTapApply(
            state: taps,
            events: [
                .tap(
                    nowMs: nowMs(), leftHalf: x < width / 2,
                    skippable: watch.navigation(primary: primary).transport != nil)
            ])
        taps = update.state
        togglesAtMs = nil
        let step = timingConstants().skipShortMs
        switch update.outcomes.first ?? nil {
        case .toggleNow: toggleControls()
        case .deferToggle: togglesAtMs = after(taps.windowMs)
        case .skipBack: requestSkip(-step, flash: !controlsShown)
        case .skipForward: requestSkip(step, flash: !controlsShown)
        case nil: break
        }
    }

    /// No second tap came.
    func toggleAfterTap() {
        togglesAtMs = nil
        taps = viewerTapApply(state: taps, events: [.deferredDone]).state
        toggleControls()
    }

    func resetTaps() {
        togglesAtMs = nil
        taps = viewerTapApply(state: taps, events: [.reset]).state
    }

    /// The time `ms` from now, when `act` runs without waiting for a tick.
    private func after(_ ms: Int64) -> Int64 {
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(ms))
            if let self { act(at: nowMs()) }
        }
        return nowMs() + ms
    }
}

extension ViewerTransportState {
    fileprivate static let idle = ViewerTransportState(
        skipInFlight: false, expectedPositionMs: nil, queuedSkipMs: 0, liveQueued: false)
}

extension ViewerTransportTarget {
    /// A position of the bar's feed, as the row words it.
    fileprivate func place(_ ms: Int64) -> TransportPosition {
        transportPosition(positionMs: ms, spanMs: durationMs, live: live)
    }
}

extension ViewerTransportAction {
    fileprivate var queuedSkipMs: Int64? {
        if case .runQueuedSkip(let deltaMs) = self { deltaMs } else { nil }
    }
}

extension FeedMove {
    fileprivate func target(_ side: FeedSide) -> Int64? { plan.targets.first { $0.side == side }?.targetMs }
}
