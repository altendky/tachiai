import SwiftUI
import TachiaiCore
import TachiaiHost

private let notices = LicenseNotices(resources: Bundle.main.bundleURL)

/// Open-source licenses (#879): Android's `OpenSourceLicensesScreen`. Android
/// also names the exact source of a numbered release; there is no such build
/// of the Apple apps yet.
struct LicensesPage: View {
    @State private var groups: Result<[LicenseGroup], any Error>?
    private let source = licenseSource()

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 4) {
                #if os(tvOS)
                TelevisionHeading(title: licensesText(line: .title).render())
                #endif
                SectionHeading(line: .tachiai)
                Text(licensesText(line: .tachiaiLicensed).render())
                ForEach(source.own, id: \.self) { path in
                    NoticeLink(path: path, label: licenseLabel(path: path))
                }
                SectionHeading(line: .sourceCode)
                    .padding(.top, 8)
                // Selectable text: the page opens no links.
                Text(licensesText(line: .sourceCodeAt(url: source.url)).render())
                    #if !os(tvOS)
                    .textSelection(.enabled)
                    #endif
                SectionHeading(line: .thirdPartyNotices)
                    .padding(.top, 8)
                switch groups {
                case nil: EmptyView()
                case .failure: Text(licensesText(line: .noticesUnreadable).render())
                case .success(let groups):
                    ForEach(groups, id: \.name) { group in
                        Text(group.name)
                            .font(.subheadline.weight(.medium))
                            .padding(.top, 8)
                            .accessibilityAddTraits(.isHeader)
                        ForEach(group.files, id: \.path) { NoticeLink(path: $0.path, label: $0.label) }
                    }
                }
            }
            .padding(16)
        }
        .headedPage(licensesText(line: .title).render())
        .task {
            // Kept while a notice is open above this page.
            guard groups == nil else { return }
            do { groups = .success(try await notices.groups()) } catch { groups = .failure(error) }
        }
    }
}

private struct SectionHeading: View {
    let line: LicensesLine

    var body: some View {
        Text(licensesText(line: line).render())
            .font(.headline)
            .accessibilityAddTraits(.isHeader)
    }
}

private struct NoticeLink: View {
    let path: String
    let label: String

    var body: some View {
        NavigationLink(value: Page.notice(path: path, label: label)) {
            Text(label)
                .multilineTextAlignment(.leading)
                .foregroundStyle(Palette.primary)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// One notice, verbatim.
struct NoticePage: View {
    let path: String
    let label: String
    @State private var text: Result<String, any Error>?

    var body: some View {
        Group {
            #if os(tvOS)
            VStack(alignment: .leading, spacing: 0) {
                // Above the text, which scrolls on its own.
                TelevisionHeading(title: label)
                    .padding([.horizontal, .top], 16)
                notice
            }
            #else
            notice
            #endif
        }
        .headedPage(label)
        .task {
            do { text = .success(try await notices.text(of: path)) } catch { text = .failure(error) }
        }
    }

    @ViewBuilder
    private var notice: some View {
        switch text {
        case nil: Color.clear
        case .failure:
            Text(licensesText(line: .noticeUnreadable).render())
                .padding(16)
        #if os(tvOS)
        case .success(let text): RemoteNotice(text: text)
        #else
        case .success(let text): NoticeText(text: text)
        #endif
        }
    }
}

/// A long text whose parts can be selected, which SwiftUI's Text cannot do.
private struct NoticeText: UIViewRepresentable {
    let text: String
    /// Given the view once it is made.
    var made: (UITextView) -> Void = { _ in }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        made(view)
        #if !os(tvOS)
        view.isEditable = false
        #endif
        view.font = UIFontMetrics(forTextStyle: .caption1)
            .scaledFont(for: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.adjustsFontForContentSizeCategory = true
        view.textColor = Palette.noticeText
        view.backgroundColor = .clear
        view.textContainerInset = UIEdgeInsets(top: 16, left: 12, bottom: 16, right: 12)
        view.text = text
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {}
}

#if os(tvOS)
/// Android TV's notice text: the page's only stop for the remote's focus,
/// which it has when the page opens, and Down and Up scroll it by most of
/// what it shows. Focused, it has Android TV's outline, which tvOS's
/// highlight lifts: the highlight alone barely shows on so large an area.
private struct RemoteNotice: View {
    let text: String
    @State private var shown = Shown()
    @FocusState private var focused: Bool

    var body: some View {
        NoticeText(text: text) { shown.view = $0 }
            .focusable()
            .focused($focused)
            .overlay {
                if focused { RoundedRectangle(cornerRadius: 8).strokeBorder(Palette.text, lineWidth: 3) }
            }
            .hoverEffect(.highlight)
            // Room for the highlight to lift into.
            .padding(16)
            .onMoveCommand { direction in
                switch direction {
                case .down: shown.scroll(by: 0.8)
                case .up: shown.scroll(by: -0.8)
                default: break
                }
            }
    }

    private final class Shown {
        weak var view: UITextView?

        /// Scrolls by `share` of the text's height, within the text.
        func scroll(by share: CGFloat) {
            guard let view else { return }
            let first = -view.adjustedContentInset.top
            let last = max(first, view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom)
            let next = min(max(view.contentOffset.y + view.bounds.height * share, first), last)
            if next != view.contentOffset.y { view.setContentOffset(CGPoint(x: view.contentOffset.x, y: next), animated: true) }
        }
    }
}
#endif
