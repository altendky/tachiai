import Foundation

/// A made-up live channel in ABEMA's shape for the gateway's tests (#1733):
/// the synthetic `cenc` vectors of `conformance/playback/cenc-*.json`, with a
/// made-up key ID and key. No provider media.
enum DashFixture {
    static let keyId = "01234567-89ab-cdef-0123-456789abcdef"
    static let otherKeyId = "fedcba98-7654-3210-fedc-ba9876543210"
    static let key = Data("CANARY-cenc-key!".utf8)
    static let host = "ds-linear-abematv.akamaized.net"
    static let manifest = "https://\(host)/channel/abema-news/1080/playlist.mpd?t=\(canaryToken)&enc=clear&dt=pc_chrome&ut=1"

    /// An initialization with one `encv` track of the key ID, and the same
    /// served clear.
    static let initialization = bytes(
        "000000186674797069736f360000000069736f36646173680000023f6d6f6f760000006c6d7668640000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000034",
        "7073736801000000e2719d58a985b3c9781ab030af78d30e000000010123456789abcdef0123456789abcdef00000000",
        "0000016f7472616b0000005c746b68640000000700000000000000000000000100000000000000000000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        "000000000000010b6d646961000000206d646864000000000000000000000000000000000000000000000000000000e3",
        "6d696e6600000010766d68640000000000000000000000cb7374626c000000c3737473640000000000000001000000b3",
        "656e63760000000000000001000000000000000000000000000000000040002400480000004800000000000000010000",
        "0000000000000000000000000000000000000000000000000000000000000018ffff0000000d617663430164001fff00",
        "00005073696e660000000c66726d6161766331000000147363686d0000000063656e6300010000000000287363686900",
        "00002074656e6300000000000001080123456789abcdef0123456789abcdef000000286d766578000000207472657800",
        "0000000000000100000001000000000000000000000000")
    static let clearInitialization = bytes(
        "000000186674797069736f360000000069736f36646173680000023f6d6f6f760000006c6d7668640000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000034",
        "6672656501000000e2719d58a985b3c9781ab030af78d30e000000010123456789abcdef0123456789abcdef00000000",
        "0000016f7472616b0000005c746b68640000000700000000000000000000000100000000000000000000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        "000000000000010b6d646961000000206d646864000000000000000000000000000000000000000000000000000000e3",
        "6d696e6600000010766d68640000000000000000000000cb7374626c000000c3737473640000000000000001000000b3",
        "617663310000000000000001000000000000000000000000000000000040002400480000004800000000000000010000",
        "0000000000000000000000000000000000000000000000000000000000000018ffff0000000d617663430164001fff00",
        "000050667265650000000c66726d6161766331000000147363686d0000000063656e6300010000000000287363686900",
        "00002074656e6300000000000001080123456789abcdef0123456789abcdef000000286d766578000000207472657800",
        "0000000000000100000001000000000000000000000000")
    /// A media segment of that track, and the same decrypted.
    static let segment = bytes(
        "00000018737479706d736468000000006d7364686d736978000000986d6f6f66000000106d6668640000000000000007",
        "00000080747261660000001074666864000200000000000100000014746664740100000000000000000023280000002c",
        "7472756e0000030100000003000000a000000bb80000002800000bb80000001100000bb8000000030000002873656e63",
        "0000000000000003111213141516171821222324252627283132333435363738000000446d646174629e8a0d79ba0df0",
        "28ff29741ea4567c6523136837af0695c6239ed1ba7237aada1927b9e0100aa46b343098d974780aea64760ffb6806b6",
        "dfd06b3a")
    static let clearSegment = bytes(
        "00000018737479706d736468000000006d7364686d736978000000986d6f6f66000000106d6668640000000000000007",
        "00000080747261660000001074666864000200000000000100000014746664740100000000000000000023280000002c",
        "7472756e0000030100000003000000a000000bb80000002800000bb80000001100000bb8000000030000002866726565",
        "0000000000000003111213141516171821222324252627283132333435363738000000446d6461740001020304050607",
        "08090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20212223242526276465666768696a6b6c6d6e6f70717273",
        "74c8c9ca")

    /// A dynamic manifest of two pictures and two sound tiers of one
    /// language, `count` segments of 2 s from `first` seconds since the epoch,
    /// protected with `keyId`, or with nothing.
    static func document(first: Int64, count: Int, keyId: String? = keyId) -> String {
        let protection = keyId.map {
            #"<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="\#($0)"/>"#
        } ?? ""
        let namespace = keyId == nil ? "" : #" xmlns:cenc="urn:mpeg:cenc:2013""#
        func template(_ timescale: Int64) -> String {
            #"<SegmentTemplate timescale="\#(timescale)" initialization="$RepresentationID$/init.mp4" "#
                + #"media="$RepresentationID$/$Time$.m4s"><SegmentTimeline><S t="\#(first * timescale)" "#
                + #"d="\#(2 * timescale)" r="\#(count - 1)"/></SegmentTimeline></SegmentTemplate>"#
        }
        return #"<?xml version="1.0" encoding="utf-8"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"\#(namespace) "#
            + #"type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT1S" "#
            + #"timeShiftBufferDepth="PT30S" suggestedPresentationDelay="PT6S" minBufferTime="PT2S" "#
            + #"profiles="urn:mpeg:dash:profile:isoff-live:2011"><Period id="p0" start="PT0S">"#
            + #"<AdaptationSet id="0" contentType="video" mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">"#
            + protection + template(90000)
            + #"<Representation id="v0" bandwidth="400000" width="640" height="360" codecs="avc1.64001f"/>"#
            + #"<Representation id="v1" bandwidth="3000000" width="1920" height="1080" codecs="avc1.64001f"/>"#
            + #"</AdaptationSet><AdaptationSet id="1" contentType="audio" mimeType="audio/mp4" lang="ja" codecs="mp4a.40.2">"#
            + protection + template(48000)
            + #"<Representation id="a0" bandwidth="64000" audioSamplingRate="48000"/>"#
            + #"<Representation id="a1" bandwidth="128000" audioSamplingRate="48000"/>"#
            + #"</AdaptationSet></Period></MPD>"#
    }

    /// The media of a clear period's segment, which is served as it is.
    static let clearPeriodSegment = Data("a clear period's segment".utf8)

    /// The same channel, then a clear period (#1743): `count` protected
    /// segments of 2 s from `first` seconds since the epoch, then `clearCount`
    /// segments under `clear/` that declare no protection.
    static func document(first: Int64, count: Int, clearCount: Int) -> String {
        let start = first + Int64(2 * count)
        let clear = document(first: start, count: clearCount, keyId: nil)
        guard let from = clear.range(of: "<Period "), let to = clear.range(of: "</Period>") else { return clear }
        var period = String(clear[from.lowerBound..<to.upperBound])
        period = period.replacingOccurrences(of: #"<Period id="p0" start="PT0S">"#, with: #"<Period id="p1" start="PT\#(start)S">"#)
        for timescale in [Int64(90000), 48000] {
            period = period.replacingOccurrences(
                of: #"<SegmentTemplate timescale="\#(timescale)""#,
                with: #"<SegmentTemplate timescale="\#(timescale)" presentationTimeOffset="\#(start * timescale)""#)
        }
        period = period.replacingOccurrences(of: "\"$RepresentationID$/", with: "\"clear/$RepresentationID$/")
        return document(first: first, count: count).replacingOccurrences(of: "</MPD>", with: period + "</MPD>")
    }

    static func bytes(_ parts: String...) -> Data {
        let hex = Array(parts.joined().utf8)
        return Data(stride(from: 0, to: hex.count, by: 2).map { UInt8(String(decoding: hex[$0..<$0 + 2], as: UTF8.self), radix: 16)! })
    }
}
