import CoreVideo
import Foundation

/// A feed's picture as Translate text in video reads it (#664), in memory
/// only: never logged, stored or sent.
@MainActor
public protocol FrameTextVideo: AnyObject {
    /// The picture showing now, as BGRA pixels, or the last one while none is
    /// newer (paused); nil until one was decoded. The first call starts
    /// reading pictures.
    func picture() -> CVPixelBuffer?
    /// Stops reading pictures and lets go of the last one.
    func stop()
    /// The item playing: another one means the player changed, as after a
    /// change of quality.
    var item: ObjectIdentifier? { get }
    /// The position on the item's own clock, and whether it plays, for the
    /// jump check; nil while unknown.
    var position: FrameTextPosition? { get }
    /// Called when the item's time jumped, as after a seek.
    var jumped: (() -> Void)? { get set }
}

public struct FrameTextPosition: Equatable, Sendable {
    public let ms: Int64
    public let playing: Bool
    /// The stream gives its window's start time (HLS program date times).
    public let windowStartKnown: Bool

    public init(ms: Int64, playing: Bool, windowStartKnown: Bool) {
        self.ms = ms
        self.playing = playing
        self.windowStartKnown = windowStartKnown
    }
}

#if canImport(AVFoundation)
import AVFoundation
import QuartzCore

/// An AVPlayer's pictures, copied with an `AVPlayerItemVideoOutput` on the
/// item playing, only while it is read. Every feed's media reaches AVPlayer
/// readable: Twitch is clear, ABEMA's live channels are decrypted in memory by
/// the app's gateway before the player reads them and its episodes use
/// AES-128 HLS. No feed uses FairPlay, whose pictures could not be copied;
/// such a feed would not be read, never worked around.
@MainActor
final class AVFrameTextVideo: FrameTextVideo {
    private let player: AVPlayer
    private var watched: AVPlayerItem?
    private var output: AVPlayerItemVideoOutput?
    private var last: CVPixelBuffer?
    private var observer: (any NSObjectProtocol)?
    /// The item that has played.
    private var played: ObjectIdentifier?
    var jumped: (() -> Void)?

    init(_ player: AVPlayer) {
        self.player = player
    }

    var item: ObjectIdentifier? { player.currentItem.map(ObjectIdentifier.init) }

    /// Until it is ready the item reports zero, and until it first plays it
    /// may still move to where it starts, such as a live edge.
    var position: FrameTextPosition? {
        guard let item = player.currentItem, item.status == .readyToPlay else { return nil }
        let identity = ObjectIdentifier(item)
        switch player.timeControlStatus {
        case .playing: played = identity
        case .waitingToPlayAtSpecifiedRate where played != identity: return nil
        default: break
        }
        let time = item.currentTime()
        guard time.isNumeric else { return nil }
        return FrameTextPosition(
            ms: Int64((time.seconds * 1000).rounded()), playing: player.timeControlStatus == .playing,
            windowStartKnown: item.currentDate() != nil)
    }

    func picture() -> CVPixelBuffer? {
        follow()
        guard let output else { return nil }
        let time = output.itemTime(forHostTime: CACurrentMediaTime())
        if output.hasNewPixelBuffer(forItemTime: time),
           let buffer = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil)
        {
            last = buffer
        }
        return last
    }

    func stop() {
        if let output, let watched { watched.remove(output) }
        if let observer { NotificationCenter.default.removeObserver(observer) }
        (watched, output, observer, last) = (nil, nil, nil, nil)
    }

    /// Reads the item playing now.
    private func follow() {
        let current = player.currentItem
        guard current !== watched else { return }
        stop()
        guard let current else { return }
        let made = AVPlayerItemVideoOutput(pixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
        ])
        current.add(made)
        (watched, output) = (current, made)
        observer = NotificationCenter.default.addObserver(
            forName: AVPlayerItem.timeJumpedNotification, object: current, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.jumped?() }
        }
    }
}
#endif
