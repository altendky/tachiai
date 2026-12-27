import Foundation
import TachiaiCore

// The core writes the English for its own messages once (#991) and leaves
// holes for what follows the device's locale. This fills them natively.

/// Native formatting for a `Text`'s holes. Tests substitute fixed formats.
public protocol TextFormats {
    /// A short local time, e.g. "9:30 PM".
    func time(_ epochMs: Int64) -> String
    /// A local time with seconds.
    func timeWithSeconds(_ epochMs: Int64) -> String
    /// A short weekday, e.g. "Sat".
    func weekday(_ epochMs: Int64) -> String
    /// A short month and day without the year, in the locale's order, e.g. "Dec 5".
    func date(_ epochMs: Int64) -> String
    /// A local date and time with seconds in the medium style.
    func dateTime(_ epochMs: Int64) -> String
    /// Whether both fall on the same local day.
    func sameDay(_ epochMs: Int64, _ nowEpochMs: Int64) -> Bool
    /// A nonnegative number of tenths with one fraction digit, e.g. "1.3" or "1,3".
    func tenths(_ tenths: Int64) -> String
}

/// The device's zone and locale, or the given ones.
public struct LocalTextFormats: TextFormats {
    private let zone: TimeZone
    private let locale: Locale

    public init(zone: TimeZone = .current, locale: Locale = .current) {
        self.zone = zone
        self.locale = locale
    }

    private func date(_ epochMs: Int64) -> Date {
        Date(timeIntervalSince1970: Double(epochMs) / 1000)
    }

    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        return calendar
    }

    /// The locale's own patterns, as Android's formatters use.
    private func format(_ epochMs: Int64, _ configure: (DateFormatter) -> Void) -> String {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.calendar = calendar
        formatter.timeZone = zone
        configure(formatter)
        return formatter.string(from: date(epochMs))
    }

    public func time(_ epochMs: Int64) -> String {
        format(epochMs) { $0.timeStyle = .short }
    }

    public func timeWithSeconds(_ epochMs: Int64) -> String {
        format(epochMs) { $0.timeStyle = .medium }
    }

    public func weekday(_ epochMs: Int64) -> String {
        format(epochMs) { $0.dateFormat = "EEE" }
    }

    public func date(_ epochMs: Int64) -> String {
        format(epochMs) { $0.setLocalizedDateFormatFromTemplate("MMMd") }
    }

    public func dateTime(_ epochMs: Int64) -> String {
        format(epochMs) {
            $0.dateStyle = .medium
            $0.timeStyle = .medium
        }
    }

    public func sameDay(_ epochMs: Int64, _ nowEpochMs: Int64) -> Bool {
        calendar.isDate(date(epochMs), inSameDayAs: date(nowEpochMs))
    }

    public func tenths(_ tenths: Int64) -> String {
        (Double(tenths) / 10).formatted(.number.precision(.fractionLength(1)).grouping(.never).locale(locale))
    }
}

extension Text {
    /// The text with its holes formatted natively.
    public func render(_ formats: some TextFormats = LocalTextFormats()) -> String {
        parts.map { part in
            switch part {
            case let .literal(text): text
            case let .time(epochMs): formats.time(epochMs)
            case let .timeWithSeconds(epochMs): formats.timeWithSeconds(epochMs)
            case let .weekday(epochMs): formats.weekday(epochMs)
            case let .dateTime(epochMs): formats.dateTime(epochMs)
            case let .tenths(tenths): formats.tenths(tenths)
            case let .localDay(epochMs, nowEpochMs, sameDay, otherDay):
                (formats.sameDay(epochMs, nowEpochMs) ? sameDay : otherDay).map { day in
                    switch day {
                    case let .literal(text): text
                    case let .time(epochMs): formats.time(epochMs)
                    case let .weekday(epochMs): formats.weekday(epochMs)
                    case let .date(epochMs): formats.date(epochMs)
                    }
                }.joined()
            }
        }.joined()
    }
}
