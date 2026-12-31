import SwiftUI
import TachiaiCore
import TachiaiHost

/// The viewer (Android's `NativePairViewer`): the feeds, the bars over them,
/// the open panel and brief notices, placed where the core says. On Apple
/// TV the remote drives it as Android TV's does.
struct ViewerScreen: View {
    @Bindable var model: ViewerModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var measures = ViewerModel.Measures()
    /// The scrub bar, from the viewer's top left.
    @State private var scrubBar = CGRect.zero
    /// Apple TV: what has the remote's focus.
    @FocusState private var focus: ViewerFocus?
    #if os(tvOS)
    @State private var remote = ViewerRemote()
    /// tvOS's safe area, which the viewer fills but its controls keep
    /// within.
    @State private var safeArea = EdgeInsets()
    #endif

    var body: some View {
        GeometryReader { space in
            let measures = measured(space.size)
            let layout = model.layout(measures)
            let safe = safeInsets
            ZStack(alignment: .topLeading) {
                #if os(tvOS)
                // Hidden controls leave the focus here, which takes the
                // remote's keys.
                Button { remoteSelect() } label: { Color.black }
                    .buttonStyle(CatcherStyle())
                    .focused($focus, equals: .catcher)
                    .disabled(model.controlsShown)
                    .accessibilityHidden(true)
                #else
                Color.black
                    .contentShape(Rectangle())
                    .onTapGesture(coordinateSpace: .named(FeedPaneView.space)) { model.tapVideo(at: $0.x) }
                    .accessibilityHidden(true)
                #endif
                ForEach(model.sides, id: \.self) { side in
                    if let rect = layout.feeds[side] {
                        FeedPaneView(
                            model: model, side: side, layout: layout, focus: $focus,
                            safe: Self.overlap(rect, safe, space.size), yieldsFocus: levelKeepsFocus)
                            .placed(rect)
                            .zIndex(layout.landscape && side != model.primary ? 1 : 0)
                    }
                }
                overlay(
                    layout, sheetWidth: model.sheetWidth(measures.width, measures.height), safe: safe, size: space.size)
                    .zIndex(2)
                notice(layout)
                    .zIndex(3)
            }
            .coordinateSpace(.named(FeedPaneView.space))
            .onChange(of: space.size, initial: true) { _, size in
                model.measured(width: Int32(size.width), height: Int32(size.height))
            }
        }
        #if os(tvOS)
        // The video fills the screen, as on Android TV; the controls keep
        // within tvOS's safe area (`safeArea`).
        .ignoresSafeArea()
        #endif
        .background(Color.black.ignoresSafeArea())
        #if os(tvOS)
        // Keep watching has the focus first, as on Android TV.
        .televisionAlert(
            pickerText(line: .stopPlayback).render(), message: pickerText(line: .stopPlaybackDetail).render(),
            isPresented: model.confirmsStop,
            actions: [
                TelevisionAlertAction(title: pickerText(line: .keepWatching).render(), cancel: true) {
                    model.confirmsStop = false
                },
                TelevisionAlertAction(title: pickerText(line: .stop).render()) {
                    model.confirmsStop = false
                    model.stop()
                },
            ])
        .onExitCommand { model.back() }
        .onPlayPauseCommand { model.playOrPause() }
        .background(
            RemotePresses(
                swiping: swiping, takes: takes, began: pressBegan, ended: pressEnded, swiped: swiped,
                safeArea: { safeArea = $0 }))
        .defaultFocus($focus, model.controlsShown ? fallbackFocus : .catcher)
        .onChange(of: focus) { before, now in focusMoved(from: before, to: now) }
        .onChange(of: model.controlsShown) { _, shown in controlsShownChanged(shown) }
        .onChange(of: model.panel) { before, now in panelChanged(from: before, to: now) }
        .onChange(of: model.confirmsStop) { _, asks in if !asks { stopDeclined() } }
        .onChange(of: model.controls.playEnabled) { _, enabled in if enabled { playEnabled() } }
        .onAppear { opened() }
        #else
        .alert(pickerText(line: .stopPlayback).render(), isPresented: $model.confirmsStop) {
            Button(pickerText(line: .keepWatching).render(), role: .cancel) {}
            Button(pickerText(line: .stop).render(), role: .destructive) { model.stop() }
        } message: {
            Text(pickerText(line: .stopPlaybackDetail).render())
        }
        #endif
        .task { await model.run() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { model.background() }
        }
        #if !os(tvOS)
        .onChange(of: model.wantsLandscape, initial: true) { _, landscape in
            Orientation.ask(landscape ? .landscape : .portrait)
        }
        #endif
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = true
            #if !os(tvOS)
            ViewerStatusBar.show()
            #endif
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            #if os(tvOS)
            remote.holding?.cancel()
            #else
            ViewerStatusBar.hide()
            Orientation.release()
            #endif
        }
    }

    /// Apple TV: tvOS's safe area, which the viewer fills but its controls
    /// keep within; none elsewhere, where the viewer keeps within it.
    private var safeInsets: EdgeInsets {
        #if os(tvOS)
        safeArea
        #else
        EdgeInsets()
        #endif
    }

    /// How far into `rect` the safe area's edges are.
    private static func overlap(_ rect: ViewerRect, _ safe: EdgeInsets, _ size: CGSize) -> EdgeInsets {
        let (left, top) = (CGFloat(rect.left), CGFloat(rect.top))
        let (right, bottom) = (left + CGFloat(rect.width), top + CGFloat(rect.height))
        return EdgeInsets(
            top: max(0, safe.top - top), leading: max(0, safe.leading - left),
            bottom: max(0, bottom - (size.height - safe.bottom)),
            trailing: max(0, right - (size.width - safe.trailing)))
    }

    /// Apple TV: `rect` moved within the safe area of a `size` viewer.
    private static func within(_ rect: ViewerRect, _ safe: EdgeInsets, _ size: CGSize) -> ViewerRect {
        #if !os(tvOS)
        return rect
        #else
        let (right, bottom) = (Int32(size.width - safe.trailing), Int32(size.height - safe.bottom))
        return ViewerRect(
            left: max(Int32(safe.leading), min(rect.left, right - rect.width)),
            top: max(Int32(safe.top), min(rect.top, bottom - rect.height)), width: rect.width, height: rect.height)
        #endif
    }

    private func measured(_ size: CGSize) -> ViewerModel.Measures {
        var all = measures
        all.width = Int32(size.width)
        all.height = Int32(size.height)
        all.sheetMargin = Int32(safeInsets.trailing)
        return all
    }

    // MARK: Controls

    /// The bars and the open panel. Hidden ones stay laid out, so their
    /// heights are known before they show.
    private func overlay(
        _ layout: ViewerModel.Layout, sheetWidth: Int32, safe: EdgeInsets, size: CGSize
    ) -> some View {
        ZStack(alignment: .topLeading) {
            topBar(safe)
                .frame(width: CGFloat(layout.plan.topBar.width))
                .measuringHeight { measures.topBar = $0 }
                .offset(x: CGFloat(layout.plan.topBar.left), y: CGFloat(layout.plan.topBar.top))
            transport(safe)
                .frame(width: CGFloat(layout.plan.bottomBar.width))
                .measuringHeight { measures.bottomBar = $0 }
                .offset(x: CGFloat(layout.plan.bottomBar.left), y: CGFloat(layout.plan.bottomBar.top))
            if let panel = model.panel {
                // On Apple TV the side sheet's place reaches the screen's
                // edge, and the sheet keeps within the safe area.
                let room = layout.plan.sheet ?? ViewerRect(left: 0, top: 0, width: sheetWidth, height: 0)
                sheet(panel, width: CGFloat(sheetWidth), visible: room.height)
                    .placed(
                        Self.within(
                            ViewerRect(
                                left: room.left, top: room.top, width: min(room.width, sheetWidth),
                                height: room.height), safe, size))
            }
            if let position = model.transport.position, let picture = model.preview?.picture {
                preview(picture)
                    .placed(
                        Self.within(
                            model.previewPlace(
                                in: layout, rowTop: Int32(Self.barPadding),
                                thumb: Int32(thumb(position, in: scrubBar))), safe, size))
            }
        }
        .opacity(model.controlsShown ? 1 : 0)
        .allowsHitTesting(model.controlsShown)
        .accessibilityHidden(!model.controlsShown)
        #if os(tvOS)
        // Hidden, nothing in them takes the focus.
        .disabled(!model.controlsShown)
        #endif
    }

    /// Its scrim reaches the screen's edges, its controls only the safe
    /// area's.
    private func topBar(_ safe: EdgeInsets) -> some View {
        HStack(spacing: 4) {
            Button { model.choose(.stop) } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.backward")
                    Text(say(.stop))
                }
                .padding(.horizontal, 4)
            }
            .accessibilityLabel(say(.stopDescription))
            .remoteFocus($focus, .stop)
            Spacer(minLength: 0)
            Button(say(.audio)) { model.toggle(.audio) }
                .remoteFocus($focus, .audio)
            if model.paired {
                Button(say(.timing)) { model.toggle(.timing) }
                    .remoteFocus($focus, .timing)
            }
            MoreButton(model: model)
                .remoteFocus($focus, .more)
        }
        .disabled(reading)
        .buttonStyle(ControlStyle(drawnEnabled: reading))
        .padding(8)
        .padding(EdgeInsets(top: safe.top, leading: safe.leading, bottom: 0, trailing: safe.trailing))
        .background(Self.scrim)
        .televisionRow()
    }

    /// The position row over the skips, Play and Live.
    private func transport(_ safe: EdgeInsets) -> some View {
        VStack(spacing: 0) {
            if let position = model.transport.position { positionRow(position) }
            TransportRow(model: model, focus: $focus)
        }
        .frame(maxWidth: .infinity)
        .padding(Self.barPadding)
        .padding(EdgeInsets(top: 0, leading: safe.leading, bottom: safe.bottom, trailing: safe.trailing))
        .background(Self.scrim)
        #if os(tvOS)
        // Reached from anywhere above, as on Android TV.
        .focusSection()
        #endif
    }

    private func positionRow(_ position: ViewerModel.Transport.Position) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(position.title)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(position.time)
                    .monospacedDigit()
                    .accessibilityLabel(position.spokenTime)
            }
            .font(.caption)
            .foregroundStyle(Self.overVideo)
            .padding(.horizontal, 8)
            #if os(tvOS)
            // tvOS has no slider: the remote moves this one as Android TV's.
            Button { model.commitRemoteScrub() } label: {
                ScrubTrack(fraction: Double(position.seconds) / Double(max(1, position.end)))
            }
            .buttonStyle(CatcherStyle())
            .focused($focus, equals: .scrub)
            .onGeometryChange(for: CGRect.self) {
                $0.frame(in: .named(FeedPaneView.space))
            } action: {
                scrubBar = $0
            }
            .accessibilityLabel(position.bar)
            .accessibilityValue(position.spokenTime)
            .accessibilityAdjustableAction { direction in
                switch direction {
                case .increment: model.scrub(forward: true)
                case .decrement: model.scrub(forward: false)
                @unknown default: break
                }
            }
            #else
            Slider(
                value: Binding {
                    Double(position.seconds)
                } set: {
                    model.scrub(to: $0)
                }, in: 0...Double(position.end)
            ) {
                model.scrub(held: $0)
            }
            .tint(Palette.primary)
            .frame(height: 48)
            .onGeometryChange(for: CGRect.self) {
                $0.frame(in: .named(FeedPaneView.space))
            } action: {
                scrubBar = $0
            }
            .accessibilityLabel(position.bar)
            .accessibilityValue(position.spokenTime)
            .accessibilityAdjustableAction { direction in
                switch direction {
                case .increment: model.scrub(forward: true)
                case .decrement: model.scrub(forward: false)
                @unknown default: break
                }
            }
            #endif
        }
    }

    /// Where the bar's thumb is: the system keeps it whole within the bar.
    private func thumb(_ position: ViewerModel.Transport.Position, in bar: CGRect) -> CGFloat {
        let radius: CGFloat = 14
        return bar.minX + radius + (bar.width - 2 * radius) * CGFloat(position.seconds) / CGFloat(position.end)
    }

    private func preview(_ picture: CGImage) -> some View {
        let shape = RoundedRectangle(cornerRadius: 4)
        return Image(decorative: picture, scale: 1)
            .resizable()
            .padding(CGFloat(ViewerModel.previewPadding) / 2)
            .background(Color.black, in: shape)
            .overlay { shape.strokeBorder(Self.overVideo, lineWidth: 2) }
            .allowsHitTesting(false)
    }

    private static let barPadding: CGFloat = 8
    /// Android's text over the video, in light and dark.
    private static let overVideo = Color(red: 0xE8 / 255, green: 0xEC / 255, blue: 0xEE / 255)
    private static let scrim = Color.black.opacity(0.6)

    private func sheet(_ panel: ViewerPanel, width: CGFloat, visible: Int32) -> some View {
        #if os(tvOS)
        let stops = panel == .status ? ViewerModel.arrowScrollStops(content: measures.sheet, visible: visible) : []
        let shift: Int32 =
            if case .reading(let index) = focus, stops.indices.contains(index) { stops[index] } else { 0 }
        #endif
        return ScrollView {
            ZStack(alignment: .topLeading) {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 0) {
                        Button { model.toggle(panel) } label: {
                            Image(systemName: "chevron.backward")
                                .frame(width: 48, height: 48)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel(say(.backToControls))
                        .remoteFocus($focus, .panelBack)
                        Text(say(.panelTitle(panel: panel)))
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if viewerPanelSpace(panel: panel) == .reserve {
                            Button { model.toggleFit() } label: {
                                Text(say(.fitVideo(on: model.fitsVideo))).frame(maxWidth: .infinity)
                            }
                            .buttonStyle(ControlStyle(selected: model.fitsVideo))
                            .accessibilityLabel(say(.fitVideoDescription))
                            .accessibilityAddTraits(model.fitsVideo ? .isSelected : [])
                            .remoteFocus($focus, .fit)
                        }
                    }
                    .televisionRow()
                    switch panel {
                    case .audio:
                        AudioPanel(
                            model: model, focus: $focus, balanceFocused: balanceFocused,
                            sideMuteFocused: sideMuteFocused, pressNudge: nudge)
                    case .timing:
                        if let timing = model.timing { TimingPanel(model: model, timing: timing, focus: $focus) }
                    case .status: if let status = model.status { StatusPanel(status: status) }
                    case .quality:
                        if let quality = model.quality {
                            QualityPanel(model: model, quality: quality, focus: $focus)
                        }
                    }
                }
                .font(.subheadline)
                .foregroundStyle(Palette.text)
                .padding(EdgeInsets(top: 4, leading: 8, bottom: 4, trailing: 8))
                .frame(width: width)
                .measuringHeight { measures.sheet = $0 }
                #if os(tvOS)
                readingStops(stops, visible: visible)
                #endif
            }
            #if os(tvOS)
            .offset(y: -CGFloat(shift))
            .animation(.easeOut(duration: 0.25), value: shift)
            #endif
        }
        #if os(tvOS)
        // The stops scroll Status's text themselves.
        .scrollDisabled(!stops.isEmpty)
        #endif
        .scrollBounceBehavior(.basedOnSize)
        .background(Palette.panel, in: RoundedRectangle(cornerRadius: 12))
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }

    /// Apple TV: the balance has the focus, which its nudges do not take
    /// while Left and Right still step it.
    private var balanceFocused: Bool {
        #if os(tvOS)
        focus == .balance
        #else
        false
        #endif
    }

    #if os(tvOS)
    /// Apple TV: the Status panel's text, which has no control, scrolls as
    /// Android TV's `ScrollView.arrowScroll` does: Down moves it by half of
    /// what shows, to its end, and then leaves the panel, and Up moves it
    /// back until Back takes the focus. Each stop is an unseen place in the
    /// middle of what shows once the text has moved to it
    /// (`ViewerModel.arrowScrollStops`), and the text moves to the one with
    /// the focus, so that the next and the one before are the nearest below
    /// and above it; the top bar does not take the focus from them
    /// (`reading`).
    private func readingStops(_ stops: [Int32], visible: Int32) -> some View {
        let height: CGFloat = 2
        return ZStack(alignment: .topLeading) {
            ForEach(Array(stops.enumerated()), id: \.offset) { index, offset in
                Color.clear
                    .frame(maxWidth: .infinity)
                    .frame(height: height)
                    .contentShape(Rectangle())
                    .focusable()
                    .focusEffectDisabled()
                    .remoteFocus($focus, .reading(index))
                    .accessibilityHidden(true)
                    .padding(.top, CGFloat(offset) + (CGFloat(visible) - height) / 2)
            }
        }
    }
    #endif

    /// Apple TV: a place in the Status panel's text has the focus. The top
    /// bar's controls are disabled, drawn as enabled, meanwhile, so that Up
    /// goes back through the text to Back, as Android TV's
    /// `ScrollView.arrowScroll` keeps the focus within the panel.
    private var reading: Bool {
        #if os(tvOS)
        if case .reading = focus { true } else { false }
        #else
        false
        #endif
    }

    /// Apple TV: a feed's Mute has the focus, from which Up goes to that
    /// side's nudge and not the balance.
    private var sideMuteFocused: Bool {
        #if os(tvOS)
        if case .mute = focus { true } else { false }
        #else
        false
        #endif
    }

    /// Apple TV: the volume or the balance has the focus and Left can still
    /// step it, so that a feed's recovery button beside the panel does not
    /// take the focus, as Android TV's seek bar keeps it until it cannot
    /// step.
    private var levelKeepsFocus: Bool {
        #if os(tvOS)
        focus == .volume && model.mix.overall > 0 || focus == .balance && model.mix.balance > 0
        #else
        false
        #endif
    }

    /// A nudge's press; on Apple TV, none where a held Select nudged again.
    private func nudge(_ delta: Int64) {
        #if os(tvOS)
        if remote.nudged {
            remote.nudged = false
            return
        }
        #endif
        model.setMix(viewerMixNudge(mix: model.mix, delta: delta))
    }

    // MARK: Notices

    private func notice(_ layout: ViewerModel.Layout) -> some View {
        ZStack {
            if let notice = model.notice {
                Text(notice)
                    .font(.subheadline)
                    .multilineTextAlignment(.center)
                    .lineLimit(4)
                    .foregroundStyle(Palette.text)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Palette.panel, in: RoundedRectangle(cornerRadius: 12))
                    .frame(maxWidth: CGFloat(layout.notice.maxWidth))
                    .fixedSize(horizontal: false, vertical: true)
                    .transition(.asymmetric(insertion: .identity, removal: .opacity))
            }
        }
        .frame(width: CGFloat(layout.plan.stage.width))
        .offset(y: CGFloat(layout.notice.top))
        .allowsHitTesting(false)
        .animation(.linear(duration: Double(viewerNoticeTiming().fadeMs) / 1000), value: model.notice == nil)
        .onChange(of: model.notice) { _, notice in
            if let notice { AccessibilityNotification.Announcement(notice).post() }
        }
    }
}

#if os(tvOS)
/// The remote (Android TV's `dispatchKeyEvent` and focus restoration): keys
/// while the controls are hidden are the core's (`hiddenKey`), Back unwinds
/// the viewer (`back`), and the focus starts on Play/Pause and returns to
/// the last control, never to Stop. A panel's focus starts on its Back, or
/// on its control that had it last, and returns to what opened it; a control
/// disabled while it had the focus has it back once enabled.
extension ViewerScreen {
    /// Select on the video while the controls are hidden.
    private func remoteSelect() {
        if model.hiddenKey(.select) == .revealOnPlay { remote.onPlay = true }
    }

    private func pressBegan(_ type: UIPress.PressType) {
        guard !model.confirmsStop else { return }
        // A press supersedes a move of the focus still to come.
        remote.placing += 1
        if model.controlsShown { remote.startPending = false }
        let key: RemoteKey
        switch type {
        case .leftArrow: key = .left
        case .rightArrow: key = .right
        case .upArrow, .downArrow: key = .other
        // The focused button takes Select, and the video's reveals.
        case .select:
            selectBegan()
            return
        default: return
        }
        // The remote moves the focus: a disabled control no longer waits
        // for it (Android's `invalidateFocusIntent`).
        dropPending()
        if let action = model.hiddenKey(key) {
            remote.onPlay = action == .revealOnPlay
        } else if type == .upArrow, focus == .reading(0) {
            // Up from Status's first stop goes to Back, which has moved out
            // of sight with the text, where tvOS's focus engine does not
            // reach, as Android's `arrowScroll` gives it the focus once it is
            // within half of what shows.
            place(.panelBack)
        } else if focus == .scrub, key != .other {
            holdScrub(forward: key == .right)
        } else if let level = focusedLevel, key != .other {
            holdLevel(level, forward: key == .right)
        }
    }

    /// Select while the controls are shown: on a control that waits for the
    /// focus, Android's `dispatchKeyEvent` takes it from the focused one
    /// (`takes`) and gives the focus back; held on a nudge, it nudges again.
    private func selectBegan() {
        remote.nudged = false
        if let pending = remote.pending {
            if focus == pending.focus, ready(pending.focus) {
                // Pressed: it no longer waits.
                dropPending()
            } else if ready(pending.focus) {
                place(pending.focus)
            }
        }
        if case .nudge(let side)? = focus { holdNudge(side) }
    }

    /// Whether the watcher takes a press from the focused control: Select
    /// while a disabled control waits for the focus, as Android TV's viewer
    /// takes it.
    private func takes(_ type: UIPress.PressType) -> Bool {
        guard type == .select, model.controlsShown, !model.confirmsStop, let pending = remote.pending else {
            return false
        }
        return focus != pending.focus || !ready(pending.focus)
    }

    /// Swipes on the touch surface where the focus engine moves nothing:
    /// every arrow's while the controls are hidden, Left and Right on the
    /// scrub bar, the volume and the balance.
    private var swiping: Set<UIPress.PressType> {
        if !model.controlsShown { return [.upArrow, .downArrow, .leftArrow, .rightArrow] }
        return focus == .scrub || focusedLevel != nil ? [.leftArrow, .rightArrow] : []
    }

    /// A swipe is one press of its arrow, never held.
    private func swiped(_ type: UIPress.PressType) {
        pressBegan(type)
        pressEnded(type)
    }

    private func pressEnded(_ type: UIPress.PressType) {
        guard type == .leftArrow || type == .rightArrow || type == .select else { return }
        remote.holding?.cancel()
        remote.holding = nil
    }

    /// Left or Right on the scrub bar step at once, then again while held,
    /// by more after half a second (`viewerScrubStepMs`).
    private func holdScrub(forward: Bool) {
        remote.holding?.cancel()
        model.scrubStep(forward: forward, heldMs: 0)
        let start = ContinuousClock.now
        remote.holding = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(ViewerRemote.repeatAfterMs))
            while !Task.isCancelled, focus == .scrub {
                model.scrubStep(forward: forward, heldMs: Int64((ContinuousClock.now - start) / .milliseconds(1)))
                try? await Task.sleep(for: .milliseconds(ViewerRemote.repeatEveryMs))
            }
        }
    }

    /// The volume or the balance, while it has the focus.
    private var focusedLevel: ViewerModel.MixLevel? {
        switch focus {
        case .volume?: .overall
        case .balance?: .balance
        default: nil
        }
    }

    /// Left or Right on the volume or the balance step at once, then again
    /// while held, as Android TV's seek bars do with its key repeat. Held
    /// past the balance's end, the key moves the focus to the nudge beyond
    /// it, as Android TV's does once its seek bar cannot step.
    private func holdLevel(_ level: ViewerModel.MixLevel, forward: Bool) {
        remote.holding?.cancel()
        model.stepMix(level, forward: forward)
        let held: ViewerFocus = level == .overall ? .volume : .balance
        remote.holding = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(ViewerRemote.repeatAfterMs))
            while !Task.isCancelled, focus == held {
                if !model.stepMix(level, forward: forward) {
                    if level == .balance { place(.nudge(forward ? .b : .a)) }
                    return
                }
                try? await Task.sleep(for: .milliseconds(ViewerRemote.repeatEveryMs))
            }
        }
    }

    /// Select held on a nudge nudges again after `nudgeHoldMs`, then every
    /// `nudgeRepeatMs` until it is released or the focus leaves, as Android
    /// TV's long click does; its release then nudges no more.
    private func holdNudge(_ side: FeedSide) {
        remote.holding?.cancel()
        let timing = viewerInteraction()
        remote.holding = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(timing.nudgeHoldMs))
            while !Task.isCancelled, focus == .nudge(side), model.panel == .audio {
                remote.nudged = true
                model.setMix(viewerMixNudge(mix: model.mix, delta: side == .a ? -1 : 1))
                try? await Task.sleep(for: .milliseconds(timing.nudgeRepeatMs))
            }
        }
    }

    private func focusMoved(from before: ViewerFocus?, to now: ViewerFocus?) {
        if let before, before != now, before.holdsControls, model.controlsShown, shows(before) {
            if !enabled(before) {
                // A control disabled while it had the focus waits for it.
                if remote.pending == nil {
                    remote.pending = (before, model.panel)
                    awaitPending()
                }
            } else if let pending = remote.pending, now != pending.focus, now != nil {
                // A swipe moved it, as an arrow would.
                dropPending()
            }
        }
        // ⋯ More's menu and Quality's choices take the focus from the viewer
        // while they are open, as Android's popup menus do.
        if let before, before.opensMenu, now == nil, model.controlsShown, !model.confirmsStop {
            model.menuOpen = true
        } else if now != nil, model.menuOpen {
            model.menuOpen = false
        }
        // Nothing of the viewer's, such as ⋯'s open menu, holds them too, as
        // does a control that waits for the focus.
        model.focusHeld = (now?.holdsControls ?? true) || remote.pending != nil
        if let now {
            if now.inPanel {
                if let panel = model.panel { remote.panelLast[panel] = now }
            } else if now.remembered {
                remote.last = now
            }
        }
        if now == .play { remote.startPending = false }
        if before == .scrub, now != .scrub {
            remote.holding?.cancel()
            remote.holding = nil
            // Up or Down leave the bar: its choice commits.
            model.commitRemoteScrub()
        }
    }

    private func controlsShownChanged(_ shown: Bool) {
        if shown {
            place(revealTarget(onPlay: remote.onPlay))
        } else {
            remote.opener = nil
            dropPending()
            if focus?.holdsControls ?? true {
                // A feed's own Retry keeps the focus, as on Android TV.
                place(.catcher)
            }
        }
        remote.onPlay = false
    }

    /// A panel opened: the focus goes to its Back, or to its control that
    /// had it last; closed, back to Audio or Timing that opened it, or to ⋯
    /// More for its items (Android TV's `togglePanel`). Hiding the controls
    /// closes it without moving the focus.
    private func panelChanged(from before: ViewerPanel?, to now: ViewerPanel?) {
        if let pending = remote.pending, pending.panel != now { dropPending() }
        guard model.controlsShown else { return }
        if let now {
            if now != before { remote.opener = focus == .audio || focus == .timing ? focus : .more }
            // Gone or disabled, the panel's last control leaves the focus
            // to Play/Pause, as on Android TV.
            let last = remote.panelLast[now]
            place(last.map { ready($0) ? $0 : fallbackFocus } ?? .panelBack, settle: true)
        } else {
            let opener = remote.opener
            remote.opener = nil
            place(opener.flatMap { ready($0) ? $0 : nil } ?? fallbackFocus, settle: true)
        }
    }

    /// The viewer opened before its feeds were ready: Play/Pause takes the
    /// focus once it can, unless a press moved it first.
    private func playEnabled() {
        guard remote.startPending, model.controlsShown, model.panel == nil, focus != .play else { return }
        remote.startPending = false
        place(.play)
    }

    private func opened() {
        remote.startPending = true
        place(fallbackFocus)
    }

    /// Keep watching: the dialog gives the focus back to the viewer, to
    /// the hidden controls' video.
    private func stopDeclined() {
        place(model.controlsShown ? revealTarget(onPlay: false) : .catcher, again: true)
    }

    /// Gives the waiting control the focus whenever it is enabled again
    /// without it, until it no longer waits (Android's `refresh` with its
    /// `pendingFocus`).
    private func awaitPending() {
        remote.awaiting?.cancel()
        remote.awaiting = Task { @MainActor in
            while !Task.isCancelled, let pending = remote.pending {
                if focus != pending.focus, ready(pending.focus) { place(pending.focus) }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }

    private func dropPending() {
        guard remote.pending != nil else { return }
        remote.pending = nil
        remote.awaiting?.cancel()
        remote.awaiting = nil
        model.focusHeld = focus?.holdsControls ?? true
    }

    /// Moves the focus to `target` once it can take it, as the controls
    /// show, unless something else moves it first. `again` asks for it
    /// even where the viewer thinks it has it, as after a dialog; `settle`
    /// keeps it there a moment, as a closing menu gives the focus back to
    /// ⋯ More.
    private func place(_ target: ViewerFocus, again: Bool = false, settle: Bool = false) {
        remote.placing += 1
        let placing = remote.placing
        Task { @MainActor in
            if again, focus == target {
                focus = nil
                try? await Task.sleep(for: .milliseconds(50))
            }
            var held = 0
            for _ in 0..<(settle ? 30 : 20) {
                guard remote.placing == placing else { return }
                if focus == target {
                    held += 1
                    if !settle || held > 10 { return }
                } else {
                    focus = target
                }
                try? await Task.sleep(for: .milliseconds(50))
            }
        }
    }

    /// Where a reveal puts the focus: on Play/Pause for Select, otherwise
    /// on the control that had it last.
    private func revealTarget(onPlay: Bool) -> ViewerFocus {
        if !onPlay, let last = remote.last, ready(last) { return last }
        return fallbackFocus
    }

    /// Play/Pause, or while it cannot take the focus the first transport
    /// control, then the top bar's, never Stop.
    private var fallbackFocus: ViewerFocus {
        if model.controls.playEnabled { return .play }
        let skips = model.transport.position != nil ? ViewerModel.skips.back + ViewerModel.skips.forward : []
        var order = skips.map { ViewerFocus.skip($0.deltaMs) }
        if model.transport.liveShown { order.append(.live) }
        order += [.audio]
        if model.paired { order.append(.timing) }
        order.append(.more)
        return order.first ?? .audio
    }

    /// Whether `control` is shown and enabled, so that it can take the
    /// focus.
    private func ready(_ control: ViewerFocus) -> Bool { shows(control) && enabled(control) }

    /// Whether `control` is shown and can take the focus, unless it is
    /// disabled.
    private func shows(_ control: ViewerFocus) -> Bool {
        switch control {
        case .play: true
        case .scrub, .skip: model.transport.position != nil
        case .live: model.transport.liveShown
        case .timing: model.paired
        case .audio, .more: true
        case .stop, .catcher, .recovery: false
        case .panelBack: model.panel != nil
        case .reading: model.panel == .status
        case .fit: model.panel.map { viewerPanelSpace(panel: $0) == .reserve } ?? false
        case .volume, .centre: model.panel == .audio
        case .balance, .nudge: model.panel == .audio && model.paired
        case .mute(let side): model.panel == .audio && model.sides.contains(side)
        case .step(let delta): model.panel == .timing && stepRow(delta) != nil
        case .mark, .offset: model.panel == .timing && model.timing != nil
        case .qualityChoose(let side, let kind), .qualitySave(let side, let kind), .qualityReset(let side, let kind):
            model.panel == .quality && field(side, kind) != nil
        }
    }

    /// Whether `control` is enabled: a control the core disables while
    /// playback or the pair is busy, or the others, which always are.
    private func enabled(_ control: ViewerFocus) -> Bool {
        switch control {
        case .play: model.controls.playEnabled
        case .step(let delta): stepRow(delta)?.enabled ?? false
        case .mark(let side): model.timing?.rows.first { $0.side == side }?.mark.enabled ?? false
        case .offset: model.timing?.offset.enabled ?? false
        case .qualityChoose(let side, let kind), .qualitySave(let side, let kind), .qualityReset(let side, let kind):
            field(side, kind)?.enabled ?? false
        default: true
        }
    }

    /// The Timing row whose step moves the pair by `delta`.
    private func stepRow(_ delta: Int64) -> ViewerModel.Timing.Row? {
        model.timing?.rows.first { $0.steps.contains { $0.deltaMs == delta } }
    }

    private func field(_ side: FeedSide, _ kind: QualityKind) -> ViewerModel.Quality.Field? {
        model.quality?.feeds.first { $0.side == side }?.fields.first { $0.kind == kind }
    }
}
#endif

/// The viewer's own words, which are the core's.
private func say(_ line: ViewerLine) -> String { viewerText(line: line).render() }

extension View {
    fileprivate func placed(_ rect: ViewerRect) -> some View {
        frame(width: CGFloat(rect.width), height: CGFloat(rect.height))
            .offset(x: CGFloat(rect.left), y: CGFloat(rect.top))
    }

    fileprivate func measuringHeight(_ action: @escaping (Int32) -> Void) -> some View {
        onGeometryChange(for: Int32.self) { Int32($0.size.height.rounded(.up)) } action: { action($0) }
    }
}

/// ⏪ 1 min, ⏪ 10 s, Play, 10 s ⏩, 1 min ⏩ and Live: equally wide, as wide
/// as Android's, or Play and Live at their own widths while nothing can skip.
private struct TransportRow: View {
    let model: ViewerModel
    var focus: FocusState<ViewerFocus?>.Binding

    var body: some View {
        let live = model.transport.liveShown
        let skips = model.transport.position != nil
        // In the core's dp, as wide as Android's.
        let dp = CGFloat(model.density)
        HStack(spacing: live ? 3 : 4) {
            if skips { ForEach(ViewerModel.skips.back, id: \.self, content: button) }
            Button { model.playOrPause() } label: {
                Text(model.controls.play)
                    .frame(minWidth: skips ? nil : 88 * dp, maxWidth: skips ? .infinity : nil)
            }
            .disabled(!model.controls.playEnabled)
            .remoteFocus(focus, .play)
            if skips { ForEach(ViewerModel.skips.forward, id: \.self, content: button) }
            if live {
                Button { model.goLive() } label: {
                    Text(say(.live)).frame(maxWidth: skips ? .infinity : nil)
                }
                .opacity(model.transport.atLive ? 0.5 : 1)
                .accessibilityValue(model.transport.atLive ? say(.atLive) : "")
                .remoteFocus(focus, .live)
            }
        }
        .buttonStyle(ControlStyle())
        .lineLimit(1)
        .minimumScaleFactor(0.7)
        .frame(maxWidth: skips ? (live ? 672 : 560) * dp : nil)
    }

    private func button(_ skip: ViewerModel.Skip) -> some View {
        Button { model.skip(skip) } label: {
            HStack(spacing: 2) {
                if skip.back { Image(systemName: "backward.fill") }
                Text(skip.title)
                if !skip.back { Image(systemName: "forward.fill") }
            }
            .frame(maxWidth: .infinity)
        }
        .accessibilityLabel(skip.spoken)
        .remoteFocus(focus, .skip(skip.deltaMs))
    }
}

/// One feed: its video, or what it is doing and its recovery button.
private struct FeedPaneView: View {
    static let space = "viewer"

    let model: ViewerModel
    let side: FeedSide
    let layout: ViewerModel.Layout
    var focus: FocusState<ViewerFocus?>.Binding
    /// How far into the pane the safe area's edges are: its message keeps
    /// within them.
    let safe: EdgeInsets
    /// Apple TV: its recovery button is disabled, drawn as enabled, while
    /// the volume or the balance keeps the focus (`levelKeepsFocus`).
    var yieldsFocus = false
    @State private var drag: Drag?

    /// A touch on the pane and whether it moves the floating feed.
    private struct Drag {
        let start: CGPoint
        let origin: ViewerRect
        var moves = false
    }

    var body: some View {
        let pane = model.panes[side]
        ZStack {
            PlayerPicture(
                player: (model.player(side) as? AVFeedPlayer)?.player, text: model.frameText[side],
                insets: layout.insets[side] ?? ViewerInsets(top: 0, right: 0, bottom: 0)
            ) { [model, side] in model.videoShown(side, width: $0, height: $1) }
                .background(Color.black)
                .contentShape(Rectangle())
                #if !os(tvOS)
                .gesture(touch)
                #endif
                .accessibilityElement()
                .accessibilityLabel(pane?.description ?? "")
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { model.tap(side) }
            if let pane, let delay = pane.delay {
                Text(delay)
                    .font(.subheadline)
                    .monospacedDigit()
                    .foregroundStyle(Palette.text)
                    .padding(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
                    .background(Palette.panel, in: RoundedRectangle(cornerRadius: 12))
                    .allowsHitTesting(false)
                    .accessibilityLabel(pane.spokenDelay)
            }
            if let pane, let message = pane.message {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(message)
                            .font(.subheadline)
                            .accessibilityLabel(pane.spokenMessage)
                        if let action = pane.action {
                            Button(action.title) { model.recover(side) }
                                .buttonStyle(ControlStyle(drawnEnabled: action.enabled && yieldsFocus))
                                .disabled(!action.enabled || yieldsFocus)
                                .accessibilityLabel(action.spoken)
                                .remoteFocus(focus, .recovery(side))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(EdgeInsets(top: 36, leading: 12, bottom: 8, trailing: 12))
                }
                .scrollBounceBehavior(.basedOnSize)
                .padding(safe)
                .padding(insets)
                .foregroundStyle(Palette.text)
                .background(Palette.background)
                .contentShape(Rectangle())
                #if !os(tvOS)
                .onTapGesture(coordinateSpace: .named(Self.space)) { model.tap(side, at: $0.x) }
                #endif
            }
        }
        .clipped()
    }

    private var insets: EdgeInsets {
        let insets = layout.insets[side]
        return EdgeInsets(
            top: CGFloat(insets?.top ?? 0), leading: 0, bottom: CGFloat(insets?.bottom ?? 0),
            trailing: CGFloat(insets?.right ?? 0))
    }

    #if !os(tvOS)
    private var touch: some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .named(Self.space))
            .onChanged { value in
                guard let rect = layout.feeds[side] else { return }
                var current = drag?.start == value.startLocation ? drag! : Drag(start: value.startLocation, origin: rect)
                if model.floats(side),
                    feedDragStarted(
                        dx: value.translation.width, dy: value.translation.height, slop: Double(viewerInteraction().dragSlopDp))
                {
                    current.moves = true
                }
                drag = current
                guard current.moves else { return }
                model.drag(
                    side, left: Double(current.origin.left) + value.translation.width,
                    top: Double(current.origin.top) + value.translation.height, in: layout)
            }
            .onEnded { value in
                let moved = drag?.moves ?? false
                drag = nil
                if !moved { model.tap(side, at: value.location.x) }
            }
    }
    #endif
}

/// The Audio panel: the volume, and for a pair the balance and each feed's
/// mute. On Apple TV, which has no slider, the volume and the balance are
/// tracks that Left and Right step, as Android TV's seek bars.
private struct AudioPanel: View {
    let model: ViewerModel
    var focus: FocusState<ViewerFocus?>.Binding
    /// Apple TV: the balance has the focus. Its nudges take the focus from it
    /// only once it is at its end, as Android TV's seek bar keeps the focus
    /// until it cannot step.
    let balanceFocused: Bool
    /// Apple TV: a feed's Mute has the focus. The balance does not take it
    /// from there, so Up reaches the nudge above, as Android TV's focus
    /// search goes to the nearest centre: ◀ above Mute A, ▶ above Mute B.
    let sideMuteFocused: Bool
    /// A nudge's press, by its step.
    let pressNudge: (Int64) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                Text(say(.overall(percent: Int64(model.mix.overall))))
                    .frame(maxWidth: .infinity, alignment: .leading)
                #if os(tvOS)
                track(.overall, focus: .volume, tint: Palette.primary)
                    .frame(maxWidth: .infinity)
                    .accessibilityLabel(say(.overallDescription))
                    .accessibilityValue(say(.overall(percent: Int64(model.mix.overall))))
                #else
                Slider(value: level(\.overall), in: 0...100)
                    .tint(Palette.primary)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .accessibilityLabel(say(.overallDescription))
                #endif
            }
            .televisionRow()
            if model.paired {
                Text(say(.mix(balance: Int64(model.mix.balance))))
                HStack(spacing: 0) {
                    nudge("◀", -1, toward: .a)
                        .disabled(balanceFocused && model.mix.balance > 0)
                    #if os(tvOS)
                    track(.balance, focus: .balance, tint: Palette.secondary)
                        .disabled(sideMuteFocused)
                        .accessibilityLabel(say(.mixDescription(a: model.label(.a), b: model.label(.b))))
                        .accessibilityValue(say(.mix(balance: Int64(model.mix.balance))))
                    #else
                    Slider(value: level(\.balance), in: 0...100)
                        .tint(Palette.secondary)
                        .frame(height: 48)
                        .accessibilityLabel(say(.mixDescription(a: model.label(.a), b: model.label(.b))))
                    #endif
                    nudge("▶", 1, toward: .b)
                        .disabled(balanceFocused && model.mix.balance < 100)
                }
                .televisionRow()
                HStack(spacing: 0) {
                    mute(.a)
                    Button { model.setMix(viewerMixCentre(mix: model.mix)) } label: {
                        Text(say(.centreMix)).frame(maxWidth: .infinity)
                    }
                    .remoteFocus(focus, .centre)
                    mute(.b)
                }
                .televisionRow()
            } else if let only = model.sides.first {
                mute(only)
            }
        }
        .buttonStyle(ControlStyle())
    }

    #if os(tvOS)
    /// The volume or the balance, which Left and Right step
    /// (`ViewerModel.stepMix`); Select does nothing, as on Android TV's
    /// seek bar.
    private func track(_ level: ViewerModel.MixLevel, focus value: ViewerFocus, tint: Color) -> some View {
        let shown = level == .overall ? model.mix.overall : model.mix.balance
        return Button {} label: {
            ScrubTrack(fraction: Double(shown) / 100, tint: tint)
        }
        .buttonStyle(CatcherStyle())
        .remoteFocus(focus, value)
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: model.stepMix(level, forward: true)
            case .decrement: model.stepMix(level, forward: false)
            @unknown default: break
            }
        }
    }
    #endif

    private func level(_ part: WritableKeyPath<ViewerMix, Int32> & Sendable) -> Binding<Double> {
        Binding {
            Double(model.mix[keyPath: part])
        } set: { value in
            var mix = model.mix
            mix[keyPath: part] = Int32(value.rounded())
            if mix != model.mix { model.setMix(mix) }
        }
    }

    private func nudge(_ title: String, _ delta: Int64, toward side: FeedSide) -> some View {
        Button(title) { pressNudge(delta) }
            #if os(tvOS)
            // Disabled only to keep the focus on the balance.
            .buttonStyle(ControlStyle(drawnEnabled: true))
            .remoteFocus(focus, .nudge(side))
            #else
            .buttonRepeatBehavior(.enabled)
            #endif
            .accessibilityLabel(say(.nudge(label: model.label(side))))
    }

    private func mute(_ side: FeedSide) -> some View {
        let part: WritableKeyPath<ViewerMix, Bool> = side == .a ? \.muteA : \.muteB
        let muted = model.mix[keyPath: part]
        return Button {
            var mix = model.mix
            mix[keyPath: part].toggle()
            model.setMix(mix)
        } label: {
            Text(say(.mute(side: side, muted: muted))).frame(maxWidth: .infinity)
        }
        .buttonStyle(ControlStyle(selected: muted))
        .accessibilityLabel(say(.muteDescription(label: model.label(side), muted: muted)))
        .remoteFocus(focus, .mute(side))
    }
}

/// The Timing panel: each feed's steps and Mark, what the marks and the steps
/// came to, and the pair's saved offset.
private struct TimingPanel: View {
    let model: ViewerModel
    let timing: ViewerModel.Timing
    var focus: FocusState<ViewerFocus?>.Binding

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(timing.rows, id: \.side) { row in
                Text(row.title)
                HStack(spacing: 0) {
                    ForEach(row.steps, id: \.self) { step in
                        Button { model.adjust(step) } label: {
                            Text(step.title).frame(maxWidth: .infinity)
                        }
                        .disabled(!row.enabled)
                        .opacity(row.dimmed ? 0.5 : 1)
                        .accessibilityLabel(step.spoken)
                        .accessibilityValue(row.state)
                        .remoteFocus(focus, .step(step.deltaMs))
                    }
                    toggle(row.mark, focus: .mark(row.side)) { model.mark(row.side) }
                }
                .televisionRow()
            }
            line(timing.marks)
            line(timing.adjustment)
            toggle(timing.offset, focus: .offset) { model.toggleOffset() }
                .televisionRow()
            line(timing.readback)
        }
        .lineLimit(1)
        .minimumScaleFactor(0.7)
        .buttonStyle(ControlStyle())
    }

    private func toggle(
        _ toggle: ViewerModel.Timing.Toggle, focus value: ViewerFocus, _ action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Text(toggle.title).frame(maxWidth: .infinity)
        }
        .buttonStyle(ControlStyle(selected: toggle.on))
        .disabled(!toggle.enabled)
        .accessibilityLabel(toggle.spoken)
        .accessibilityValue(toggle.state)
        .remoteFocus(focus, value)
    }

    private func line(_ line: ViewerModel.Timing.Line) -> some View {
        Text(line.text)
            .font(.caption)
            .lineLimit(nil)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityLabel(line.spoken)
    }
}

/// The Quality panel: each feed's video and sound, its choices in a menu.
private struct QualityPanel: View {
    let model: ViewerModel
    let quality: ViewerModel.Quality
    var focus: FocusState<ViewerFocus?>.Binding

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(quality.note)
            ForEach(quality.feeds, id: \.side) { feed in
                Text(feed.label)
                ForEach(feed.fields, id: \.kind, content: field)
            }
        }
    }

    @ViewBuilder
    private func field(_ field: ViewerModel.Quality.Field) -> some View {
        Menu {
            ForEach(Array(field.choices.enumerated()), id: \.offset) { _, choice in
                Toggle(choice.title, isOn: Binding { choice.checked } set: { _ in model.choose(choice, for: field) })
            }
        } label: {
            Text(field.choose).frame(maxWidth: .infinity)
        }
        .menuOrder(.fixed)
        .menuStyle(.button)
        .buttonStyle(ControlStyle())
        .disabled(!field.enabled)
        .accessibilityLabel(field.spokenChoose)
        .remoteFocus(focus, .qualityChoose(field.side, field.kind))
        .televisionRow()
        Text(field.readback)
        Text(field.capability).font(.caption)
        HStack(spacing: 0) {
            Button { model.saveQuality(of: field, reset: false) } label: {
                Text(quality.save).frame(maxWidth: .infinity)
            }
            .accessibilityLabel(field.spokenSave)
            .remoteFocus(focus, .qualitySave(field.side, field.kind))
            Button { model.saveQuality(of: field, reset: true) } label: {
                Text(quality.reset).frame(maxWidth: .infinity)
            }
            .accessibilityLabel(field.spokenReset)
            .remoteFocus(focus, .qualityReset(field.side, field.kind))
        }
        .buttonStyle(ControlStyle())
        .disabled(!field.enabled)
        .televisionRow()
    }
}

/// The Status panel, whose whole text Copy copies.
private struct StatusPanel: View {
    let status: ViewerModel.Status

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // tvOS has no pasteboard.
            #if !os(tvOS)
            Button(say(.copy)) { UIPasteboard.general.string = status.copied }
                .buttonStyle(ControlStyle())
                .accessibilityLabel(say(.copyStatus))
            #endif
            Text(status.details)
                .accessibilityLabel(status.spoken)
            Text(status.note)
            #if DEBUG
            // A UI test's text longer than the panel, with
            // `-test-status-lines <count>`.
            ForEach(0..<Self.testLines, id: \.self) { Text("Test line \($0 + 1)") }
            #endif
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    #if DEBUG
    private static let testLines = max(0, UserDefaults.standard.integer(forKey: "test-status-lines"))
    #endif
}
