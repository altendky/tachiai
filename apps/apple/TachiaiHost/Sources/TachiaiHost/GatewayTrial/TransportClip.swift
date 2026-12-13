#if DEBUG && canImport(Network)
import Foundation

/// One rendition of the trial's clip as an endless MPEG-TS stream of
/// two-second segments. The file's four segments are repeated with their
/// clocks and counters moved on, so that the repeats join up, and filled with
/// null packets to the bitrate asked for. Those carry noise, so that the
/// memory they take cannot be compressed away.
struct TransportClip: Sendable {
    /// One of the file's segments, filled, and what changes in a repeat.
    private struct Part {
        var bytes = Data()
        var counters: [(offset: Int, pid: Int, value: UInt8)] = []
        /// Offsets of 33-bit clocks: program clocks, and presentation and
        /// decoding times.
        var programClocks: [Int] = []
        var times: [Int] = []
    }

    static let segmentSeconds = 2
    private static let packet = 188
    private static let noise = (0..<512).map { _ in
        Data([0x47, 0x1F, 0xFF, 0x10]) + Data((0..<184).map { _ in UInt8.random(in: 0...255) })
    }
    private var parts: [Part] = []
    /// Packets that count, in the whole file, for each stream.
    private var counted: [Int: Int] = [:]

    init(_ file: URL, sizes: [Int], bitsPerSecond: Int) throws {
        let data = try [UInt8](Data(contentsOf: file))
        var start = 0
        for size in sizes {
            parts.append(Self.part(Array(data[start..<start + size]), bitsPerSecond: bitsPerSecond, &counted))
            start += size
        }
    }

    private static func part(_ raw: [UInt8], bitsPerSecond: Int, _ counted: inout [Int: Int]) -> Part {
        var part = Part()
        let packets = raw.count / packet
        let wanted = max(packets, bitsPerSecond / 8 * segmentSeconds / packet)
        part.bytes.reserveCapacity(wanted * packet)
        var filled = 0
        for index in 0..<packets {
            let at = index * packet
            let out = part.bytes.count
            let pid = Int(raw[at + 1] & 0x1F) << 8 | Int(raw[at + 2])
            var payload = at + 4
            if raw[at + 3] & 0x20 != 0 {
                let length = Int(raw[at + 4])
                if length > 0, raw[at + 5] & 0x10 != 0 { part.programClocks.append(out + 6) }
                payload += 1 + length
            }
            if raw[at + 3] & 0x10 != 0 {
                part.counters.append((out + 3, pid, raw[at + 3]))
                counted[pid, default: 0] += 1
                // The start of a packetized elementary stream's packet.
                if raw[at + 1] & 0x40 != 0, payload + 19 <= at + packet, raw[payload] == 0, raw[payload + 1] == 0,
                    raw[payload + 2] == 1
                {
                    let flags = raw[payload + 7]
                    if flags & 0x80 != 0 { part.times.append(out + payload - at + 9) }
                    if flags & 0x40 != 0 { part.times.append(out + payload - at + 14) }
                }
            }
            part.bytes.append(contentsOf: raw[at..<at + packet])
            // The filling is spread between the packets.
            let due = (wanted - packets) * (index + 1) / packets
            for filling in filled..<due { part.bytes.append(noise[filling % noise.count]) }
            filled = due
        }
        return part
    }

    /// The stream's segment of this number, counted from its start.
    func segment(_ number: Int) -> Data {
        let part = parts[number % parts.count]
        let turns = number / parts.count
        let moved = UInt64(turns * parts.count * Self.segmentSeconds * 90_000)
        var out = part.bytes
        out.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
            for (offset, pid, value) in part.counters {
                let count = (Int(value & 0x0F) + turns * counted[pid]!) & 0x0F
                bytes[offset] = value & 0xF0 | UInt8(count)
            }
            for at in part.programClocks {
                var clock = UInt64(bytes[at]) << 25 | UInt64(bytes[at + 1]) << 17 | UInt64(bytes[at + 2]) << 9
                clock |= UInt64(bytes[at + 3]) << 1 | UInt64(bytes[at + 4]) >> 7
                clock = (clock + moved) & 0x1_FFFF_FFFF
                bytes[at] = UInt8(clock >> 25 & 0xFF)
                bytes[at + 1] = UInt8(clock >> 17 & 0xFF)
                bytes[at + 2] = UInt8(clock >> 9 & 0xFF)
                bytes[at + 3] = UInt8(clock >> 1 & 0xFF)
                bytes[at + 4] = UInt8(clock & 1) << 7 | bytes[at + 4] & 0x7F
            }
            for at in part.times {
                var time = UInt64(bytes[at] >> 1 & 0x07) << 30 | UInt64(bytes[at + 1]) << 22
                time |= UInt64(bytes[at + 2] >> 1) << 15 | UInt64(bytes[at + 3]) << 7 | UInt64(bytes[at + 4] >> 1)
                time = (time + moved) & 0x1_FFFF_FFFF
                bytes[at] = bytes[at] & 0xF0 | UInt8(time >> 30 & 0x07) << 1 | 1
                bytes[at + 1] = UInt8(time >> 22 & 0xFF)
                bytes[at + 2] = UInt8(time >> 15 & 0x7F) << 1 | 1
                bytes[at + 3] = UInt8(time >> 7 & 0xFF)
                bytes[at + 4] = UInt8(time & 0x7F) << 1 | 1
            }
        }
        return out
    }
}
#endif
