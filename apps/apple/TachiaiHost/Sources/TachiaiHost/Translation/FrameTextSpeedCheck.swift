#if DEBUG
import CoreGraphics
import Foundation
import ImageIO
import OSLog
import TachiaiCore

/// Times the shared text recognizer (#1751) on the synthetic frames a Debug
/// build carries (`frame-text*.jpg`, from scripts/frame-text-speed-images.py;
/// no video): model download, load, and per frame detection and recognition
/// with 1, 2 and 4 threads, the recognized lines' character accuracy against
/// the frames' known lines, and the peak memory. It writes only numbers,
/// never text: each line goes to the device log (category `frame-text`), to
/// the console and to `report`, whose last line is "finished".
public actor FrameTextSpeedCheck {
    public static let threadCounts: [UInt32] = [1, 2, 4]

    private let report: URL?
    private let changed: @Sendable ([String]) -> Void
    private var lines: [String] = []

    public init(report: URL?, changed: @escaping @Sendable ([String]) -> Void = { _ in }) {
        self.report = report
        self.changed = changed
    }

    private struct Listing: Decodable {
        struct Frame: Decodable {
            let image: String
            let lines: [String]
        }

        let frames: [Frame]
    }

    private struct Sample {
        let detectionMs: Double
        let recognitionMs: Double
        let callMs: Double
    }

    /// Runs every frame `rounds` times for each thread count.
    public func run(media: URL, rounds: Int, models: FrameTextModels = FrameTextModels()) async {
        guard let data = try? Data(contentsOf: media.appending(path: "frame-text.json")),
              let listing = try? JSONDecoder().decode(Listing.self, from: data)
        else { return finish("ERROR step=listing") }
        var frames: [(frame: TextRecognizerFrame, lines: [String])] = []
        for item in listing.frames {
            guard let frame = Self.frame(media.appending(path: item.image)) else { return finish("ERROR step=decode") }
            frames.append((frame, item.lines))
        }
        guard !frames.isEmpty else { return finish("ERROR step=listing") }
        line("START rounds=\(rounds) frames=\(frames.count) width=\(frames.first?.frame.width ?? 0) height=\(frames.first?.frame.height ?? 0)")

        let installedBefore = await models.installed
        let downloadStart = ContinuousClock.now
        do {
            try await models.install(enabled: true)
        } catch {
            return finish("ERROR step=download")
        }
        line("MODELS installedBefore=\(installedBefore ? 1 : 0) downloadMs=\(Self.ms(ContinuousClock.now - downloadStart))")
        guard let files = try? await models.files() else { return finish("ERROR step=models") }

        for threads in Self.threadCounts {
            let loadStart = ContinuousClock.now
            let recognizer: TextRecognizer
            do {
                recognizer = try TextRecognizer(
                    models: TextRecognizerModels(detection: files.detection, recognition: files.recognition),
                    options: TextRecognizerOptions(threads: threads, japaneseOnly: true))
            } catch {
                return finish("ERROR step=load threads=\(threads)")
            }
            line("LOAD threads=\(threads) ms=\(Self.ms(ContinuousClock.now - loadStart)) peakRssMb=\(Self.peakMb())")
            // One unmeasured frame first: ONNX Runtime prepares on its first run.
            _ = try? recognizer.recognize(frame: frames[0].frame)
            var samples: [Sample] = []
            var accuracySum = 0.0
            var exact: UInt32 = 0
            var expected: UInt32 = 0
            for round in 1...max(rounds, 1) {
                for (index, item) in frames.enumerated() {
                    let start = ContinuousClock.now
                    guard let result = try? recognizer.recognize(frame: item.frame) else {
                        return finish("ERROR step=recognize threads=\(threads)")
                    }
                    let callMs = Self.milliseconds(ContinuousClock.now - start)
                    let score = textLinesAccuracy(expected: item.lines, recognized: result.lines.map(\.text))
                    samples.append(Sample(detectionMs: result.detectionMs, recognitionMs: result.recognitionMs, callMs: callMs))
                    if round == 1 {
                        accuracySum += score.accuracy * Double(score.expected)
                        exact += score.exact
                        expected += score.expected
                    }
                    line(
                        "FRAME threads=\(threads) round=\(round) frame=\(index + 1) detectionMs=\(Self.ms(result.detectionMs)) "
                            + "recognitionMs=\(Self.ms(result.recognitionMs)) callMs=\(Self.ms(callMs)) lines=\(result.lines.count) "
                            + "accuracy=\(Self.fraction(score.accuracy)) exact=\(score.exact) expected=\(score.expected)")
                }
            }
            recognizer.unload()
            let detection = samples.map(\.detectionMs).sorted()
            let recognition = samples.map(\.recognitionMs).sorted()
            let total = samples.map { $0.detectionMs + $0.recognitionMs }.sorted()
            line(
                "SUMMARY threads=\(threads) frames=\(samples.count) detectionMsMedian=\(Self.ms(detection[detection.count / 2])) "
                    + "recognitionMsMedian=\(Self.ms(recognition[recognition.count / 2])) totalMsMedian=\(Self.ms(total[total.count / 2])) "
                    + "totalMsMax=\(Self.ms(total.last ?? 0)) accuracy=\(Self.fraction(expected == 0 ? 0 : accuracySum / Double(expected))) "
                    + "exact=\(exact) expected=\(expected) peakRssMb=\(Self.peakMb())")
        }
        finish(nil)
    }

    private func finish(_ error: String?) {
        if let error { line(error) }
        line("finished")
    }

    private func line(_ text: String) {
        lines.append(text)
        print("FRAMETEXT_SPEED \(text)")
        Logger(subsystem: "net.fstab.tachiai", category: "frame-text").notice("FRAMETEXT_SPEED \(text, privacy: .public)")
        if let report { try? Data((lines.joined(separator: "\n") + "\n").utf8).write(to: report, options: .atomic) }
        changed(lines)
    }

    /// A JPEG as 4-byte BGRA rows, as a video frame arrives.
    private static func frame(_ url: URL) -> TextRecognizerFrame? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else { return nil }
        let (width, height) = (image.width, image.height)
        let bytesPerRow = width * 4
        var pixels = Data(count: bytesPerRow * height)
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: bytesPerRow,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
            else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drawn else { return nil }
        return TextRecognizerFrame(
            pixels: pixels, width: UInt32(width), height: UInt32(height), bytesPerRow: UInt32(bytesPerRow), format: .bgra)
    }

    /// The process's peak resident memory so far, in MB.
    private static func peakMb() -> Int {
        var usage = rusage()
        guard getrusage(RUSAGE_SELF, &usage) == 0 else { return -1 }
        // Darwin reports bytes.
        return Int(usage.ru_maxrss) / (1024 * 1024)
    }

    private static func milliseconds(_ duration: Duration) -> Double {
        Double(duration.components.seconds) * 1000 + Double(duration.components.attoseconds) / 1e15
    }

    private static func ms(_ duration: Duration) -> Int { ms(milliseconds(duration)) }
    private static func ms(_ value: Double) -> Int { Int(value.rounded()) }
    private static func fraction(_ value: Double) -> String { String(format: "%.3f", value) }
}
#endif
