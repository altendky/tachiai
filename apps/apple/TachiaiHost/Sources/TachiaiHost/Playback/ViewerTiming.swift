import TachiaiCore

/// The viewer's Timing panel: the steps, the marks of one event in both
/// feeds and the pair's saved offset. What each shows, when marks align the
/// feeds and when they are done with is the core's (`viewerControls`,
/// `eventMarksApply`, `markDispatch`, `pairOffsetReadbackView`).
extension ViewerModel {
    /// The Timing panel, top to bottom.
    public struct Timing: Equatable, Sendable {
        /// One feed's steps and its Mark.
        public struct Row: Equatable, Sendable {
            public let side: FeedSide
            public let title: String
            public let steps: [Step]
            public let enabled: Bool
            /// The steps are shown dimmed while an adjustment is in progress,
            /// when a press does nothing.
            public let dimmed: Bool
            public let state: String
            public let mark: Toggle
        }

        public struct Step: Equatable, Hashable, Sendable {
            /// How much later the step moves A relative to B.
            public let deltaMs: Int64
            public let title: String
            public let spoken: String
        }

        /// Mark or the pair offset.
        public struct Toggle: Equatable, Sendable {
            public let title: String
            public let spoken: String
            public let state: String
            public let on: Bool
            public let enabled: Bool
        }

        /// A line and how VoiceOver reads it.
        public struct Line: Equatable, Sendable {
            public let text: String
            public let spoken: String
        }

        public let rows: [Row]
        public let marks: Line
        public let adjustment: Line
        public let offset: Toggle
        public let readback: Line
        /// What the offset's button asks for.
        let offsetAction: Bool?
    }

    /// An alignment of both marks whose adjustment has not settled.
    struct AwaitedAlignment {
        let receipt: MarkReceipt
        let pair: Int64
        /// What the pair had moved when it was accepted.
        let dispatches: Int
    }

    // MARK: Showing

    func shownTiming(_ decided: ViewerControls) -> Timing? {
        guard paired else { return nil }
        let (a, b) = (watch.label(.a), watch.label(.b))
        func line(_ text: TachiaiCore.Text, _ spoken: (String) -> ViewerLine) -> Timing.Line {
            let text = text.render()
            return Timing.Line(text: text, spoken: viewerText(line: spoken(text)).render())
        }
        func row(_ side: FeedSide, _ steps: ViewerTimingSteps, _ mark: ViewerControl) -> Timing.Row {
            let (label, other) = side == .a ? (a, b) : (b, a)
            return Timing.Row(
                side: side, title: viewerText(line: .advance(label: label)).render(),
                steps: viewerTimingStepsMs().map { ms in
                    Timing.Step(
                        deltaMs: side == .a ? ms : -ms, title: viewerText(line: .timingStep(stepMs: ms)).render(),
                        spoken: viewerText(line: .advanceStepDescription(label: label, stepMs: ms, other: other)).render())
                }, enabled: steps.enabled, dimmed: steps.dimmed, state: steps.state?.render() ?? "",
                mark: Timing.Toggle(
                    title: mark.label.render(), spoken: viewerText(line: .markDescription(label: label)).render(),
                    state: mark.state?.render() ?? "", on: marked(side), enabled: mark.enabled))
        }
        let notice = eventMarkNotice(
            markedA: marked(.a), markedB: marked(.b), busy: watch.busy, offsetMs: markedOffsetMs, alignment: alignment)
        let pair = watch.pair
        let requested = pairAdjustment(
            paired: pair != nil, valid: pair?.requestedValid == true, requestedMs: pair?.requestedMs ?? 0)
        guard let offset = watch.offsetReadback() else { return nil }
        let toggle = pairOffsetToggleText(toggle: offset.toggle).render()
        return Timing(
            rows: [row(.a, decided.advanceA, decided.markA), row(.b, decided.advanceB, decided.markB)],
            marks: line(eventMarkNoticeText(notice: notice)) { .eventMarksDescription(a: a, b: b, marks: $0) },
            adjustment: line(pairAdjustmentText(adjustment: requested)) { .adjustmentDescription(a: a, b: b, adjustment: $0) },
            offset: Timing.Toggle(
                title: toggle, spoken: viewerText(line: .pairOffsetDescription(a: a, b: b, toggle: toggle)).render(),
                state: pairOffsetToggleStateText(state: offset.state).render(), on: offset.on,
                enabled: !watch.pairBusy && !watch.busy && offset.action != nil),
            readback: line(pairOffsetReadbackText(lines: offset.lines, host: watch.offset?.delayReason ?? "")) {
                .pairOffsetReadbackDescription(a: a, b: b, readback: $0)
            }, offsetAction: offset.action)
    }

    // MARK: Pressing

    public func adjust(_ step: Timing.Step) {
        if panel == .timing, watch.buildingDelay != nil {
            _ = watch.adjust(step.deltaMs)
        } else if panel == .timing, !watch.pairBusy, !watch.busy {
            awaited = nil
            alignment = nil
            _ = watch.adjust(step.deltaMs)
        }
        refresh()
    }

    public func toggleOffset() {
        if panel == .timing, !watch.pairBusy, !watch.busy, let enabled = timing?.offsetAction {
            awaited = nil
            watch.toggleOffset(enabled)
            showControls()
        }
        refresh()
    }

    /// Marks what `side` shows now. The second feed's mark of the same event
    /// aligns both; a marked feed's clears both.
    public func mark(_ side: FeedSide) {
        guard panel == .timing, let pair = watch.pair, !watch.busy else { return refresh() }
        let (a, b) = (watch.reading(.a), watch.reading(.b))
        let changed = applyMarks(
            .mark(side: side, a: a?.sample, b: b?.sample, aTimeline: a?.timeline, bTimeline: b?.timeline))
        guard changed == .answer(value: true) else { return refresh() }
        awaited = nil
        alignment = nil
        if let marks, let markA = marks.a, let markB = marks.b {
            align(PairOffsetCorrespondence(
                aMs: markA.clockMs, bMs: markB.clockMs, aLive: markA.sliding, bLive: markB.sliding,
                aTimeline: markA.timeline, bTimeline: markB.timeline, residualMs: 0), in: pair)
        }
        showControls()
        refresh()
    }

    private func align(_ marked: PairOffsetCorrespondence, in pair: FeedTransport.Pair) {
        let offsetMs = markedOffsetMs
        let adjustmentMs = offsetMs.flatMap { $0 == .min ? nil : -$0 }
        let receipt = markReceipt(last: pair.settlement, adjustmentMs: adjustmentMs)
        let outcome = adjustmentMs.map { watch.adjust($0, marked: marked) }
        alignment = markAlignment(offsetMs: offsetMs, outcome: outcome)
        guard let receipt, let now = watch.pair, now.id == pair.id else { return }
        switch markDispatch(adjustmentMs: receipt.deltaMs, outcome: outcome, attempted: now.dispatches != pair.dispatches) {
        case .cleared: clearMarks(.notNeededCleared)
        case .await: awaited = AwaitedAlignment(receipt: receipt, pair: now.id, dispatches: now.dispatches)
        case .drop: break
        }
    }

    // MARK: Marks

    func marked(_ side: FeedSide) -> Bool { (side == .a ? marks?.a : marks?.b) != nil }

    var canMark: Bool {
        let (a, b) = (watch.reading(.a), watch.reading(.b))
        return watch.pair != nil
            && applyMarks(.canMark(a: a?.sample, b: b?.sample, aTimeline: a?.timeline, bTimeline: b?.timeline))
                == .answer(value: true)
    }

    /// How far A is ahead of B at the marked event.
    private var markedOffsetMs: Int64? {
        let (a, b) = (watch.reading(.a), watch.reading(.b))
        guard watch.pair != nil,
            case .offset(let offsetMs) = applyMarks(
                .offset(a: a?.sample, b: b?.sample, aTimeline: a?.timeline, bTimeline: b?.timeline))
        else { return nil }
        return offsetMs
    }

    @discardableResult
    private func applyMarks(_ event: EventMarksEvent) -> EventMarksOutcome? {
        let update = eventMarksApply(state: marks, events: [event])
        marks = update.state
        return update.outcomes.first
    }

    private func clearMarks(_ alignment: MarkAlignment?) {
        applyMarks(.clear)
        awaited = nil
        self.alignment = alignment
    }

    /// Another pair has no marks, and an alignment that settled is done with
    /// them.
    func followMarks() {
        let pair = watch.pair
        if markedPair != pair?.id {
            markedPair = pair?.id
            clearMarks(nil)
        }
        guard let awaited else { return }
        let current = pair?.id == awaited.pair && marked(.a) && marked(.b) && pair?.dispatches == awaited.dispatches
        switch markReceiptCheck(
            receipt: awaited.receipt, current: current, busy: watch.pairBusy, settlement: pair?.settlement)
        {
        case .applied: clearMarks(.applied)
        case .drop: self.awaited = nil
        case .wait: break
        }
    }
}
