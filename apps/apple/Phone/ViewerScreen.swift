import SwiftUI
import TachiaiCore
import TachiaiHost

/// The viewer (Android's `NativePairViewer`): the feeds, the bars over them,
/// the open panel and brief notices, placed where the core says.
struct ViewerScreen: View {
    @Bindable var model: ViewerModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var measures = ViewerModel.Measures()

    var body: some View {
        GeometryReader { space in
            let measures = measured(space.size)
            let layout = model.layout(measures)
            ZStack(alignment: .topLeading) {
                Color.black
                    .contentShape(Rectangle())
                    .onTapGesture { model.toggleControls() }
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
        .onChange(of: model.wantsLandscape, initial: true) { _, landscape in
            Orientation.ask(landscape ? .landscape : .portrait)
        }
        .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            Orientation.release()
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
            if model.paired {
                // The Timing panel comes with a later slice (#1607).
                Button(say(.timing)) {}
                    .disabled(true)
            }
            MoreButton(model: model)
        }
        .buttonStyle(ControlStyle())
        .padding(8)
        .background(Self.scrim)
    }

    private var transport: some View {
        HStack {
            Button { model.playOrPause() } label: {
                Text(model.controls.play).frame(minWidth: 88)
            }
            .buttonStyle(ControlStyle())
            .disabled(!model.controls.playEnabled)
        }
        .frame(maxWidth: .infinity)
        .padding(8)
        .background(Self.scrim)
    }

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
                }
                // The other panels come with later slices (#1607).
                if panel == .audio { AudioPanel(model: model) }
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
            PlayerPicture(player: (model.player(side) as? AVFeedPlayer)?.player)
                .background(Color.black)
                .contentShape(Rectangle())
                .gesture(touch)
                .accessibilityElement()
                .accessibilityLabel(pane?.description ?? "")
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { model.tap(side) }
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
                .onTapGesture { model.tap(side) }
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
            .onEnded { _ in
                let moved = drag?.moves ?? false
                drag = nil
                if !moved { model.tap(side) }
            }
    }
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
                Slider(value: level(\.overall), in: 0...100)
                    .tint(Palette.primary)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .accessibilityLabel(say(.overallDescription))
            }
            if model.paired {
                Text(say(.mix(balance: Int64(model.mix.balance))))
                HStack(spacing: 0) {
                    nudge("◀", -1, toward: .a)
                    Slider(value: level(\.balance), in: 0...100)
                        .tint(Palette.secondary)
                        .frame(height: 48)
                        .accessibilityLabel(say(.mixDescription(a: model.label(.a), b: model.label(.b))))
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
