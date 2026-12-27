#if canImport(Network)
import CommonCrypto
import Foundation
@testable import TachiaiHost

extension LiveServer {
    /// Serves the whole clip as HLS encrypts it, its first half in AES-128 under
    /// one key and the rest under another, as a provider that changes its key;
    /// gives its playlist's address.
    func serveEncrypted() -> URL {
        let keys = [Data("first test key 1".utf8), Data("other test key 2".utf8)]
        let half = segments.count / 2
        var lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:1", "#EXT-X-PLAYLIST-TYPE:VOD"]
        for (number, segment) in segments.enumerated() {
            let part = number < half ? 0 : 1
            if number == 0 || number == half {
                serve("/key\(part)", "application/octet-stream", keys[part])
                lines.append("#EXT-X-KEY:METHOD=AES-128,URI=\"key\(part)\"")
            }
            serve("/encrypted/\(number).ts", "video/mp2t", Self.encrypted(segment, number, keys[part]))
            lines += ["#EXTINF:1.000,", "encrypted/\(number).ts"]
        }
        lines.append("#EXT-X-ENDLIST")
        serve("/encrypted.m3u8", "application/vnd.apple.mpegurl", Data((lines.joined(separator: "\n") + "\n").utf8))
        return recording.deletingLastPathComponent().appending(path: "encrypted.m3u8")
    }

    /// A segment, whose number is its initialization vector.
    private static func encrypted(_ segment: Data, _ number: Int, _ key: Data) -> Data {
        var vector = [UInt8](repeating: 0, count: kCCBlockSizeAES128)
        vector[15] = UInt8(number)
        var out = [UInt8](repeating: 0, count: segment.count + kCCBlockSizeAES128)
        var count = 0
        let status = CCCrypt(
            CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding), [UInt8](key), key.count,
            vector, [UInt8](segment), segment.count, &out, out.count, &count)
        precondition(status == kCCSuccess)
        return Data(out[..<count])
    }
}
#endif
