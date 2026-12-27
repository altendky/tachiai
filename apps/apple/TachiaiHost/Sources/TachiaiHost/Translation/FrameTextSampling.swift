import Accelerate
import CoreGraphics
import CoreVideo
import Foundation
import TachiaiCore

// Translate text in video (#664) off the main thread: a sampled frame's
// pixels, the core's sampling steps (`frame_text_sample`) and the text
// recognizer. Frames and the text read from them stay in memory: nothing
// here logs, stores or sends them.

/// Rows of 4-byte BGRA pixels, as the video output gives them.
struct FrameTextPixels: Sendable {
    let data: Data
    let width: Int
    let height: Int

    var bytesPerRow: Int { width * 4 }

    var frame: TextRecognizerFrame {
        TextRecognizerFrame(
            pixels: data, width: UInt32(width), height: UInt32(height), bytesPerRow: UInt32(bytesPerRow), format: .bgra)
    }

    init(data: Data, width: Int, height: Int) {
        self.data = data
        self.width = width
        self.height = height
    }

    /// `buffer`'s BGRA picture scaled to `width` × `height`.
    init?(_ buffer: CVPixelBuffer, width: Int, height: Int) {
        guard width > 0, height > 0, CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA else { return nil }
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
        var source = vImage_Buffer(
            data: base, height: vImagePixelCount(CVPixelBufferGetHeight(buffer)),
            width: vImagePixelCount(CVPixelBufferGetWidth(buffer)), rowBytes: CVPixelBufferGetBytesPerRow(buffer))
        guard let data = Self.scale(&source, width: width, height: height) else { return nil }
        self.init(data: data, width: width, height: height)
    }

    /// `image` drawn at `width` × `height`, as a sign-in page's capture is
    /// read (#1936); a transparent page reads as white.
    init?(_ image: CGImage, width: Int, height: Int) {
        guard width > 0, height > 0, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        var data = Data(count: width * height * 4)
        let drawn = data.withUnsafeMutableBytes { raw -> Bool in
            guard
                let context = CGContext(
                    data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                    space: space,
                    bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
            else { return false }
            let rect = CGRect(x: 0, y: 0, width: width, height: height)
            context.setFillColor(CGColor(gray: 1, alpha: 1))
            context.fill(rect)
            context.interpolationQuality = .high
            context.draw(image, in: rect)
            return true
        }
        guard drawn else { return nil }
        self.init(data: data, width: width, height: height)
    }

    /// The region `crop` enlarged `zoom` times, so small text reaches the
    /// recognizer's comfortable character size.
    func cropped(_ crop: ViewerRect, zoom: Double) -> FrameTextPixels? {
        let (left, top, cropWidth, cropHeight) = (Int(crop.left), Int(crop.top), Int(crop.width), Int(crop.height))
        guard left >= 0, top >= 0, cropWidth > 0, cropHeight > 0, left + cropWidth <= width, top + cropHeight <= height,
              zoom > 0
        else { return nil }
        let targetWidth = max(1, Int((Double(cropWidth) * zoom).rounded()))
        let targetHeight = max(1, Int((Double(cropHeight) * zoom).rounded()))
        let rowBytes = bytesPerRow
        let scaled = data.withUnsafeBytes { raw -> Data? in
            guard let base = raw.baseAddress else { return nil }
            // vImage only reads the source.
            var source = vImage_Buffer(
                data: UnsafeMutableRawPointer(mutating: base + top * rowBytes + left * 4),
                height: vImagePixelCount(cropHeight), width: vImagePixelCount(cropWidth), rowBytes: rowBytes)
            return Self.scale(&source, width: targetWidth, height: targetHeight)
        }
        return scaled.map { FrameTextPixels(data: $0, width: targetWidth, height: targetHeight) }
    }

    private static func scale(_ source: inout vImage_Buffer, width: Int, height: Int) -> Data? {
        var data = Data(count: width * height * 4)
        let error = data.withUnsafeMutableBytes { raw -> vImage_Error in
            var target = vImage_Buffer(
                data: raw.baseAddress, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: width * 4)
            return vImageScale_ARGB8888(&source, &target, nil, vImage_Flags(kvImageNoFlags))
        }
        return error == kvImageNoError ? data : nil
    }
}

/// Reads the lines of text in a frame: the core's PaddleOCR in the app
/// (`FrameTextOcr`), fakes in tests.
public protocol FrameTextRecognizing: Sendable {
    /// The lines in `frame`, in its pixels.
    func recognize(_ frame: TextRecognizerFrame) async throws -> [TextRecognizerLine]
    /// Lets go of what it loaded.
    func unload() async
}

/// The core's text recognizer (#1751) with its downloaded models (Android
/// reads text with ML Kit). The models are fetched and loaded on first use,
/// which happens only while Translate text in video runs, and each frame is
/// read on a queue of its own, off Swift's shared threads.
public actor FrameTextOcr: FrameTextRecognizing {
    /// Two threads read a 960 × 540 frame fastest on the phone (about
    /// 118 ms, #1751).
    static let threads: UInt32 = 2

    private let models: FrameTextModels
    private let queue = DispatchQueue(label: "net.fstab.tachiai.frame-text")
    private var recognizer: TextRecognizer?

    public init(models: FrameTextModels = .shared) {
        self.models = models
    }

    public func recognize(_ frame: TextRecognizerFrame) async throws -> [TextRecognizerLine] {
        let recognizer = try await loaded()
        return try await withCheckedThrowingContinuation { continuation in
            queue.async { continuation.resume(with: Result { try recognizer.recognize(frame: frame).lines }) }
        }
    }

    public func unload() {
        recognizer?.unload()
        recognizer = nil
    }

    private func loaded() async throws -> TextRecognizer {
        if let recognizer { return recognizer }
        try await models.install(enabled: true)
        let files = try await models.files()
        let made = try TextRecognizer(
            models: TextRecognizerModels(detection: files.detection, recognition: files.recognition),
            options: TextRecognizerOptions(threads: Self.threads, japaneseOnly: true))
        recognizer = made
        return made
    }
}

/// One feed's sampling (Android's `FrameTextPipeline.process`): the core
/// steps through each frame (`frame_text_sample`), asking for recognition
/// only of a changed frame and for higher-resolution reads of names' small
/// readings, then holds only stable text.
actor FrameTextSampling {
    struct Sampled: Sendable {
        /// The held blocks, before the glossary.
        let held: [FrameTextHeld]
        let blocks: Int32
        let pairing: FrameTextPairingStats?
        let filteredSmall: Int32
        let wantsDetail: Bool
        /// Recognition's time; nil when the frame was unchanged.
        let ocrMs: Int64?
        /// False when the sampling was cleared meanwhile: the frame may
        /// predate a jump.
        let current: Bool
    }

    enum Failure: Error {
        case frame
    }

    private let recognizer: any FrameTextRecognizing
    private let clock: @Sendable () -> Int64
    private var sampler = frameTextSamplerStart()
    /// The last reset cleared for.
    private var generation = 0

    init(recognizer: any FrameTextRecognizing, clock: @escaping @Sendable () -> Int64) {
        self.recognizer = recognizer
        self.clock = clock
    }

    /// Samples `frame`; `detail` is the same picture at a higher resolution,
    /// when the last sample asked for it. `generation` counts the resets
    /// before the frame was taken: one not cleared yet is cleared first, so
    /// the frame starts fresh.
    func sample(
        _ frame: FrameTextPixels, detail: FrameTextPixels?, romanize: Bool, generation reset: Int
    ) async throws -> Sampled {
        clear(generation: reset)
        guard let signature = frameTextSignature(
            pixels: frame.data, width: Int32(frame.width), height: Int32(frame.height),
            bytesPerRow: Int32(frame.bytesPerRow), format: .bgra)
        else { throw Failure.frame }
        let started = generation
        let state = sampler
        var recognized: [FrameTextBlock]?
        var reads: [FrameTextDetailRead] = []
        var ocrMs: Int64?
        while true {
            let input = FrameTextSampleInput(
                signature: signature, recognized: recognized, romanize: romanize, frameWidth: Int32(frame.width),
                frameHeight: Int32(frame.height), detailReads: reads)
            switch frameTextSample(state: state, input: input) {
            case .recognize:
                let began = clock()
                let lines = try await recognizer.recognize(frame.frame)
                recognized = frameTextRecognizedBlocks(lines: lines.map(Self.recognized))
                ocrMs = clock() - began
            case .readDetail(let region):
                let began = clock()
                let lines = try await detailLines(region, frame: frame, detail: detail)
                reads.append(FrameTextDetailRead(lines: lines, ms: clock() - began))
            case .sampled(let next, let held, _, let blocks, let pairing, let filteredSmall, let wantsDetail):
                let current = generation == started
                if current { sampler = next }
                return Sampled(
                    held: held, blocks: blocks, pairing: pairing, filteredSmall: filteredSmall, wantsDetail: wantsDetail,
                    ocrMs: ocrMs, current: current)
            }
        }
    }

    /// Forgets every frame-derived value for reset `generation`, unless
    /// that reset or a later one was already cleared; text must settle again.
    func clear(generation reset: Int) {
        guard reset > generation else { return }
        generation = reset
        sampler = frameTextSamplerClear(state: sampler)
    }

    func unload() async { await recognizer.unload() }

    /// The lines read in `region` (in sample pixels) of the higher-resolution
    /// picture, enlarged as the core says, in sample pixels; nil without it.
    private func detailLines(
        _ region: ViewerRect, frame: FrameTextPixels, detail: FrameTextPixels?
    ) async throws -> [FrameTextLine]? {
        guard let detail,
              let place = frameTextDetailCrop(
                  region: region, sampleWidth: Int32(frame.width), detailWidth: Int32(detail.width),
                  detailHeight: Int32(detail.height)),
              let crop = detail.cropped(place.crop, zoom: place.zoom)
        else { return nil }
        let read = try await recognizer.recognize(crop.frame)
        func back(_ bounds: ViewerRect) -> ViewerRect { frameTextDetailBox(crop: place, bounds: bounds) }
        return frameTextRecognizedLines(lines: read.map(Self.recognized)).map { line in
            FrameTextLine(
                text: line.text, bounds: back(line.bounds),
                elements: line.elements.map { FrameTextElement(text: $0.text, bounds: back($0.bounds)) })
        }
    }

    /// A recognizer's line, with each character's box, for the core.
    static func recognized(_ line: TextRecognizerLine) -> FrameTextRecognizedLine {
        FrameTextRecognizedLine(
            text: line.text, bounds: ViewerRect(left: line.left, top: line.top, width: line.width, height: line.height),
            vertical: line.vertical,
            characters: line.characters.map {
                FrameTextElement(
                    text: $0.text, bounds: ViewerRect(left: $0.left, top: $0.top, width: $0.width, height: $0.height))
            })
    }
}
