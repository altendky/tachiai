import SwiftUI
import UIKit

/// An entry whose text stays hidden and may have several lines, as a pasted
/// WireGuard configuration does. iOS hides text only in its one-line field,
/// which drops line breaks, so the field holds a stand-in for each of them.
struct HiddenEntry: UIViewRepresentable {
    /// As VoiceOver reads it.
    let label: String
    /// The most UTF-8 bytes it takes; a change past them is refused.
    let limit: Int
    @Binding var text: String

    func makeUIView(context: Context) -> LinesField {
        let field = LinesField()
        field.isSecureTextEntry = true
        field.borderStyle = .roundedRect
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.autocorrectionType = .no
        field.autocapitalizationType = .none
        field.spellCheckingType = .no
        field.smartQuotesType = .no
        field.smartDashesType = .no
        field.accessibilityLabel = label
        field.setContentHuggingPriority(.required, for: .vertical)
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.delegate = field
        #if os(tvOS)
        field.addTarget(field, action: #selector(LinesField.edited), for: .editingChanged)
        #endif
        return field
    }

    func updateUIView(_ field: LinesField, context: Context) {
        field.limit = limit
        field.changed = { text = $0 }
        if field.lines != text { field.lines = text }
    }

    final class LinesField: UITextField, UITextFieldDelegate {
        /// A private-use character, which no configuration holds.
        private static let lineBreak = "\u{E000}"

        var limit = Int.max
        var changed: (String) -> Void = { _ in }

        /// Its text with the line breaks.
        var lines: String {
            get { (text ?? "").replacingOccurrences(of: Self.lineBreak, with: "\n") }
            set { text = Self.held(newValue) }
        }

        private static func held(_ text: String) -> String {
            text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
                .replacingOccurrences(of: "\n", with: lineBreak)
        }

        #if !os(tvOS)
        override func paste(_ sender: Any?) {
            if let pasted = UIPasteboard.general.string { replaceSelection(with: pasted) }
        }
        #endif

        func textFieldShouldReturn(_ field: UITextField) -> Bool {
            replaceSelection(with: "\n")
            return false
        }

        // Typing, dictation, dropped text and, on Apple TV, what the
        // keyboard of an iPhone nearby sends come this way.
        func textField(_ field: UITextField, shouldChangeCharactersIn range: NSRange, replacementString string: String) -> Bool {
            #if os(tvOS)
            // tvOS's keyboard shows the text on a screen of its own: a change
            // without a line break is left to it, so that what it shows and
            // the field stay alike (#2039).
            if !string.contains(where: \.isNewline) {
                let now = ((text ?? "") as NSString).replacingCharacters(in: range, with: string)
                return now.replacingOccurrences(of: Self.lineBreak, with: "\n").utf8.count <= limit
            }
            #endif
            replace(range, with: string)
            return false
        }

        #if os(tvOS)
        /// The keyboard changed the text.
        @objc func edited() { changed(lines) }
        #endif

        private func replaceSelection(with string: String) {
            #if os(tvOS)
            // tvOS's keyboard may leave the field without a selection: the
            // text goes at its end.
            guard let selected = selectedTextRange else {
                return replace(NSRange(location: ((text ?? "") as NSString).length, length: 0), with: string)
            }
            #else
            guard let selected = selectedTextRange else { return }
            #endif
            replace(
                NSRange(
                    location: offset(from: beginningOfDocument, to: selected.start),
                    length: offset(from: selected.start, to: selected.end)), with: string)
        }

        private func replace(_ range: NSRange, with string: String) {
            let string = Self.held(string)
            let earlier = text ?? ""
            let now = (earlier as NSString).replacingCharacters(in: range, with: string)
            text = now
            guard lines.utf8.count <= limit else {
                text = earlier
                return
            }
            if let cursor = position(from: beginningOfDocument, offset: range.location + (string as NSString).length) {
                selectedTextRange = textRange(from: cursor, to: cursor)
            }
            changed(lines)
        }
    }
}
