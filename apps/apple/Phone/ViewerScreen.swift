import SwiftUI
import TachiaiCore
import TachiaiHost

/// The viewer (Android's `NativePairViewer`): the feeds, the bars over them,
/// the open panel and brief notices, placed where the core says.
struct ViewerScreen: View {
    @Bindable var model: ViewerModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var measures = ViewerModel.Measures()
    /// The scrub bar, from the viewer's top left.
    @State private var scrubBar = CGRect.zero

    var body: some View {
        GeometryReader { space in
            let measures = measured(space.size)
            let layout = model.layout(measures)
            ZStack(alignment: .topLeading) {
                Color.black
                    .contentShape(Rectangle())
                    #if !os(tvOS)
                    .onTapGesture(coordinateSpace: .named(FeedPaneView.space)) { model.tapVideo(at: $0.x) }
                    #endif
                    .accessibilityHidden(true)
                ForEach(model.sides, id: \.self) { side in
                    if let rect = layout.feeds[side] {
                        FeedPaneView(model: model, side: side, layout: layout)
                            .placed(rect)
                            .zIndex(layout.landscape && side != model.primary ? 1 : 0)
                    }
                }
                overlay(layout, sheetWidth: model.sheetWidth(measures.width, measures.height))
                    .zIndex(2)
                notice(layout)
                    .zIndex(3)
            }
            .coordinateSpace(.named(FeedPaneView.space))
            .onChange(of: space.size, initial: true) { _, size in
                model.measured(width: Int32(size.width), height: Int32(size.height))
            }
        }
        .background(Color.black.ignoresSafeArea())
        .alert(pickerText(line: .stopPlayback).render(), isPresented: $model.confirmsStop) {
            Button(pickerText(line: .keepWatching).render(), role: .cancel) {}
            Button(pickerText(line: .stop).render(), role: .destructive) { model.stop() }
        } message: {
            Text(pickerText(line: .stopPlaybackDetail).render())
        }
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
            #if !os(tvOS)
            ViewerStatusBar.hide()
            Orientation.release()
            #endif
        }
    }

    private func measured(_ size: CGSize) -> ViewerModel.Measures {
        var all = measures
        all.width = Int32(size.width)
        all.height = Int32(size.height)
        return all
    }

    // MARK: Controls

    /// The bars and the open panel. Hidden ones stay laid out, so their
    /// heights are known before they show.
    private func overlay(_ layout: ViewerModel.Layout, sheetWidth: Int32) -> some View {
        ZStack(alignment: .topLeading) {
            topBar
                .frame(width: CGFloat(layout.plan.topBar.width))
                .measuringHeight { measures.topBar = $0 }
                .offset(x: CGFloat(layout.plan.topBar.left), y: CGFloat(layout.plan.topBar.top))
            transport
                .frame(width: CGFloat(layout.plan.bottomBar.width))
                .measuringHeight { measures.bottomBar = $0 }
                .offset(x: CGFloat(layout.plan.bottomBar.left), y: CGFloat(layout.plan.bottomBar.top))
            if let panel = model.panel {
                sheet(panel, width: CGFloat(sheetWidth))
                    .placed(layout.plan.sheet ?? ViewerRect(left: 0, top: 0, width: sheetWidth, height: 0))
            }
            if let position = model.transport.position, let picture = model.preview?.picture {
                preview(picture)
                    .placed(
                        model.previewPlace(
                            in: layout, rowTop: Int32(Self.barPadding), thumb: Int32(thumb(position, in: scrubBar))))
            }
        }
        .opacity(model.controlsShown ? 1 : 0)
        .allowsHitTesting(model.controlsShown)
        .accessibilityHidden(!model.controlsShown)
    }

    private var topBar: some View {
        HStack(spacing: 4) {
            Button { model.choose(.stop) } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.backward")
                    Text(say(.stop))
                }
                .padding(.horizontal, 4)
            }
            .accessibilityLabel(say(.stopDescription))
            Spacer(minLength: 0)
            Button(say(.audio)) { model.toggle(.audio) }
            if model.paired { Button(say(.timing)) { model.toggle(.timing) } }
            MoreButton(model: model)
        }
        .buttonStyle(ControlStyle())
        .padding(8)
        .background(Self.scrim)
    }

    /// The position row over the skips, Play and Live.
    private var transport: some View {
        VStack(spacing: 0) {
            if let position = model.transport.position { positionRow(position) }
            TransportRow(model: model)
        }
        .frame(maxWidth: .infinity)
        .padding(Self.barPadding)
        .background(Self.scrim)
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
            // tvOS has no slider; its scrub control comes with the TV
            // viewer (#2039).
            #if !os(tvOS)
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

    private func sheet(_ panel: ViewerPanel, width: CGFloat) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 0) {
                    Button { model.toggle(panel) } label: {
                        Image(systemName: "chevron.backward")
                            .frame(width: 48, height: 48)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel(say(.backToControls))
                    Text(say(.panelTitle(panel: panel)))
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if viewerPanelSpace(panel: panel) == .reserve {
                        Button { model.toggleFit() } label: {
                            Text(say(.fitVideo(on: model.fitsVideo))).frame(maxWidth: .infinity)
                        }
                        .buttonStyle(ControlStyle(selected: model.fitsVideo))
                        .accessibilityLabel(say(.fitVideoDescription))
                        .accessibilityAddTraits(model.fitsVideo ? .isSelected : [])
                    }
                }
                switch panel {
                case .audio: AudioPanel(model: model)
                case .timing: if let timing = model.timing { TimingPanel(model: model, timing: timing) }
                case .status: if let status = model.status { StatusPanel(status: status) }
                case .quality: if let quality = model.quality { QualityPanel(model: model, quality: quality) }
                }
            }
            .font(.subheadline)
            .foregroundStyle(Palette.text)
            .padding(EdgeInsets(top: 4, leading: 8, bottom: 4, trailing: 8))
            .frame(width: width)
            .measuringHeight { measures.sheet = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(Palette.panel, in: RoundedRectangle(cornerRadius: 12))
        .clipShape(RoundedRectangle(cornerRadius: 12))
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

    var body: some View {
        let live = model.transport.liveShown
        let skips = model.transport.position != nil
        HStack(spacing: live ? 3 : 4) {
            if skips { ForEach(ViewerModel.skips.back, id: \.self, content: button) }
            Button { model.playOrPause() } label: {
                Text(model.controls.play)
                    .frame(minWidth: skips ? nil : 88, maxWidth: skips ? .infinity : nil)
            }
            .disabled(!model.controls.playEnabled)
            if skips { ForEach(ViewerModel.skips.forward, id: \.self, content: button) }
            if live {
                Button { model.goLive() } label: {
                    Text(say(.live)).frame(maxWidth: skips ? .infinity : nil)
                }
                .opacity(model.transport.atLive ? 0.5 : 1)
                .accessibilityValue(model.transport.atLive ? say(.atLive) : "")
            }
        }
        .buttonStyle(ControlStyle())
        .lineLimit(1)
        .minimumScaleFactor(0.7)
        .frame(maxWidth: skips ? (live ? 672 : 560) : nil)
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
    }
}

/// One feed: its video, or what it is doing and its recovery button.
private struct FeedPaneView: View {
    static let space = "viewer"

    let model: ViewerModel
    let side: FeedSide
    let layout: ViewerModel.Layout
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
                                .buttonStyle(ControlStyle())
                                .disabled(!action.enabled)
                                .accessibilityLabel(action.spoken)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(EdgeInsets(top: 36, leading: 12, bottom: 8, trailing: 12))
                }
                .scrollBounceBehavior(.basedOnSize)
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
/// mute.
private struct AudioPanel: View {
    let model: ViewerModel

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                Text(say(.overall(percent: Int64(model.mix.overall))))
                    .frame(maxWidth: .infinity, alignment: .leading)
                // tvOS has no slider; its levels come with the TV viewer
                // (#2039).
                #if !os(tvOS)
                Slider(value: level(\.overall), in: 0...100)
                    .tint(Palette.primary)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .accessibilityLabel(say(.overallDescription))
                #endif
            }
            if model.paired {
                Text(say(.mix(balance: Int64(model.mix.balance))))
                HStack(spacing: 0) {
                    nudge("◀", -1, toward: .a)
                    #if !os(tvOS)
                    Slider(value: level(\.balance), in: 0...100)
                        .tint(Palette.secondary)
                        .frame(height: 48)
                        .accessibilityLabel(say(.mixDescription(a: model.label(.a), b: model.label(.b))))
                    #endif
                    nudge("▶", 1, toward: .b)
                }
                HStack(spacing: 0) {
                    mute(.a)
                    Button { model.setMix(viewerMixCentre(mix: model.mix)) } label: {
                        Text(say(.centreMix)).frame(maxWidth: .infinity)
                    }
                    mute(.b)
                }
            } else if let only = model.sides.first {
                mute(only)
            }
        }
        .buttonStyle(ControlStyle())
    }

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
        Button(title) { model.setMix(viewerMixNudge(mix: model.mix, delta: delta)) }
            .buttonRepeatBehavior(.enabled)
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
    }
}

/// The Timing panel: each feed's steps and Mark, what the marks and the steps
/// came to, and the pair's saved offset.
private struct TimingPanel: View {
    let model: ViewerModel
    let timing: ViewerModel.Timing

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
                    }
                    toggle(row.mark) { model.mark(row.side) }
                }
            }
            line(timing.marks)
            line(timing.adjustment)
            toggle(timing.offset) { model.toggleOffset() }
            line(timing.readback)
        }
        .lineLimit(1)
        .minimumScaleFactor(0.7)
        .buttonStyle(ControlStyle())
    }

    private func toggle(_ toggle: ViewerModel.Timing.Toggle, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(toggle.title).frame(maxWidth: .infinity)
        }
        .buttonStyle(ControlStyle(selected: toggle.on))
        .disabled(!toggle.enabled)
        .accessibilityLabel(toggle.spoken)
        .accessibilityValue(toggle.state)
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
        Text(field.readback)
        Text(field.capability).font(.caption)
        HStack(spacing: 0) {
            Button { model.saveQuality(of: field, reset: false) } label: {
                Text(quality.save).frame(maxWidth: .infinity)
            }
            .accessibilityLabel(field.spokenSave)
            Button { model.saveQuality(of: field, reset: true) } label: {
                Text(quality.reset).frame(maxWidth: .infinity)
            }
            .accessibilityLabel(field.spokenReset)
        }
        .buttonStyle(ControlStyle())
        .disabled(!field.enabled)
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
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
