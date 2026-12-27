import Foundation
import TachiaiCore
import TachiaiHost
import TachiaiTextVectors
import XCTest

// The core's English through the Swift binding and this platform's renderer,
// against each conformance vector's `text`, as Android's TextConformanceTest
// and the web's binding test do.
final class TextRenderingTests: XCTestCase {
    /// Times as tokens, the local day in UTC and a full stop before tenths.
    private struct VectorFormats: TextFormats {
        private static let dayMs: Int64 = 86_400_000
        func time(_ epochMs: Int64) -> String { "{time:\(epochMs)}" }
        func timeWithSeconds(_ epochMs: Int64) -> String { "{timeSeconds:\(epochMs)}" }
        func weekday(_ epochMs: Int64) -> String { "{weekday:\(epochMs)}" }
        func date(_ epochMs: Int64) -> String { "{date:\(epochMs)}" }
        func dateTime(_ epochMs: Int64) -> String { "{dateTime:\(epochMs)}" }
        func sameDay(_ epochMs: Int64, _ nowEpochMs: Int64) -> Bool {
            epochMs / Self.dayMs == nowEpochMs / Self.dayMs
        }
        func tenths(_ tenths: Int64) -> String { LocalTextFormats(locale: Locale(identifier: "en_US")).tenths(tenths) }
    }

    func testEveryVectorsTextRendersThroughTheCore() {
        let vectors = textVectors()
        XCTAssertGreaterThan(vectors.count, 400)
        for vector in vectors {
            // Lines join with a line break; no text is nil.
            let lines = vector.lines.map { $0.render(VectorFormats()) }
            XCTAssertEqual(lines.isEmpty ? nil : lines.joined(separator: "\n"), vector.text, "\(vector.suite): \(vector.name)")
        }
    }

    // 2026-12-05 was a Saturday; 21:30:15 in New York.
    private let saturday: Int64 = 1_796_524_215_000
    private let newYork = TimeZone(identifier: "America/New_York")!

    /// The spaces ICU puts before AM and PM differ between versions.
    private func plain(_ text: String) -> String {
        text.replacingOccurrences(of: "\u{202F}", with: " ")
    }

    func testLocalTimesFollowTheZoneAndLocale() {
        let american = LocalTextFormats(zone: newYork, locale: Locale(identifier: "en_US"))
        XCTAssertEqual(plain(american.time(saturday)), "9:30 PM")
        XCTAssertEqual(plain(american.timeWithSeconds(saturday)), "9:30:15 PM")
        XCTAssertEqual(american.weekday(saturday), "Sat")
        XCTAssertEqual(american.date(saturday), "Dec 5")
        let dateTime = plain(american.dateTime(saturday))
        XCTAssertTrue(dateTime.hasPrefix("Dec 5, 2026") && dateTime.hasSuffix("9:30:15 PM"), dateTime)

        let german = LocalTextFormats(zone: TimeZone(identifier: "Europe/Berlin")!, locale: Locale(identifier: "de_DE"))
        XCTAssertEqual(german.time(saturday), "03:30")
        XCTAssertEqual(german.date(saturday), "6. Dez.")
    }

    func testTheLocalDayIsTheZones() {
        let formats = LocalTextFormats(zone: newYork, locale: Locale(identifier: "en_US"))
        let hour: Int64 = 3_600_000
        // Saturday 23:30 and Sunday 00:30 in New York are one UTC day.
        XCTAssertTrue(formats.sameDay(saturday, saturday + 2 * hour))
        XCTAssertFalse(formats.sameDay(saturday, saturday + 3 * hour))
    }

    func testTenthsFollowTheDecimalSeparatorWithoutGrouping() {
        XCTAssertEqual(LocalTextFormats(locale: Locale(identifier: "en_US")).tenths(13), "1.3")
        XCTAssertEqual(LocalTextFormats(locale: Locale(identifier: "de_DE")).tenths(13), "1,3")
        XCTAssertEqual(LocalTextFormats(locale: Locale(identifier: "de_DE")).tenths(12_345), "1234,5")
        XCTAssertEqual(LocalTextFormats(locale: Locale(identifier: "en_US")).tenths(0), "0.0")
    }
}
