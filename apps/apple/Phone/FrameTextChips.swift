import AVFoundation
import TachiaiCore
import TachiaiHost
import UIKit

/// Translate text in video's chips over a pane's video (#664, Android's
/// `FrameTextLayer`): each replaces its source text block, placed and sized by
/// the core and kept inside the pane's insets. They never take touches or
/// VoiceOver's focus, and their text is never logged.
final class FrameTextChips: UIView {
    /// The chips, in the sampled frame's pixels.
    var shown: FrameTextShown? {
        didSet { if shown != oldValue { update() } }
    }

    /// Where the pane's overlay covers it.
    var insets = ViewerInsets(top: 0, right: 0, bottom: 0) {
        didSet { if insets != oldValue { setNeedsLayout() } }
    }

    /// The video inside the pane, letterboxed to its aspect.
    var video: CGRect = .zero {
        didSet { if video != oldValue { setNeedsLayout() } }
    }

    private static let style = frameTextChipStyle()
    private static let tuning = frameTextTuning()
    private var labels: [Int64: Chip] = [:]

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        accessibilityElementsHidden = true
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    private func update() {
        let chips = shown?.chips ?? []
        let ids = Set(chips.map(\.id))
        for (id, label) in labels where !ids.contains(id) {
            label.removeFromSuperview()
            labels[id] = nil
        }
        for chip in chips {
            let label = labels[chip.id] ?? {
                let made = Chip(style: Self.style)
                addSubview(made)
                labels[chip.id] = made
                return made
            }()
            if label.text != chip.text { label.text = chip.text }
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let clear = frameTextClearArea(width: Int32(bounds.width), height: Int32(bounds.height), insets: insets)
        let place = ViewerRect(
            left: Int32(video.minX.rounded()), top: Int32(video.minY.rounded()), width: Int32(video.width.rounded()),
            height: Int32(video.height.rounded()))
        guard let shown, shown.width > 0, shown.height > 0, place.width > 0, place.height > 0, clear.width > 0,
              clear.height > 0
        else {
            labels.values.forEach { $0.frame = .zero }
            return
        }
        // Text sizes follow the reader's text size, as Android's scaled pixels do.
        let minimum = UIFontMetrics.default.scaledValue(for: CGFloat(Self.tuning.chipMinSp))
        let maximum = UIFontMetrics.default.scaledValue(for: CGFloat(Self.tuning.chipMaxSp))
        for chip in shown.chips {
            guard let label = labels[chip.id] else { continue }
            guard let target = frameTextViewBox(bounds: chip.bounds, frameWidth: shown.width, frameHeight: shown.height, video: place)
            else {
                label.frame = .zero
                continue
            }
            // Roughly the source's text height, within readable bounds.
            let size = frameTextChipTextPx(
                lineHeight: chip.lineHeight, videoHeight: place.height, frameHeight: shown.height,
                minimumPx: Double(minimum), maximumPx: Double(maximum))
            if label.font.pointSize != CGFloat(size) { label.font = .systemFont(ofSize: CGFloat(size)) }
            // At least the source block's size, so the chip covers it.
            let fits = label.sizeThatFits(CGSize(width: CGFloat(clear.width), height: CGFloat(clear.height)))
            let width = min(max(fits.width.rounded(.up), CGFloat(min(target.width, clear.width))), CGFloat(clear.width))
            let height = min(max(fits.height.rounded(.up), CGFloat(min(target.height, clear.height))), CGFloat(clear.height))
            guard let placed = frameTextChipPlace(target: target, chipWidth: Int32(width), chipHeight: Int32(height), clear: clear)
            else {
                label.frame = .zero
                continue
            }
            label.frame = CGRect(
                x: CGFloat(placed.left), y: CGFloat(placed.top), width: CGFloat(placed.width), height: CGFloat(placed.height))
        }
    }

    /// One chip: white text on a near-opaque panel, so the source text is
    /// replaced; centred, at most the core's lines with the end cut off.
    private final class Chip: UILabel {
        private let padding: UIEdgeInsets

        init(style: FrameTextChipStyle) {
            padding = UIEdgeInsets(
                top: CGFloat(style.paddingVerticalDp), left: CGFloat(style.paddingHorizontalDp),
                bottom: CGFloat(style.paddingVerticalDp), right: CGFloat(style.paddingHorizontalDp))
            super.init(frame: .zero)
            textColor = Self.color(style.textArgb)
            backgroundColor = Self.color(style.backgroundArgb)
            layer.cornerRadius = CGFloat(style.cornerRadiusDp)
            layer.masksToBounds = true
            textAlignment = .center
            numberOfLines = Int(style.maxLines)
            lineBreakMode = .byTruncatingTail
            isUserInteractionEnabled = false
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func textRect(forBounds bounds: CGRect, limitedToNumberOfLines numberOfLines: Int) -> CGRect {
            let inner = super.textRect(forBounds: bounds.inset(by: padding), limitedToNumberOfLines: numberOfLines)
            return inner.inset(by: UIEdgeInsets(top: -padding.top, left: -padding.left, bottom: -padding.bottom, right: -padding.right))
        }

        override func drawText(in rect: CGRect) {
            super.drawText(in: rect.inset(by: padding))
        }

        private static func color(_ argb: Int64) -> UIColor {
            func part(_ shift: Int64) -> CGFloat { CGFloat((argb >> shift) & 0xFF) / 255 }
            return UIColor(red: part(16), green: part(8), blue: part(0), alpha: part(24))
        }
    }
}
