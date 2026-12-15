#if DEBUG
import Foundation
import TachiaiCore
import XCTest

@testable import TachiaiHost

/// The channel probe of #1733 reads a live manifest's names and asks for its
/// key with the standard Clear Key request.
final class AbemaChannelProbeTests: XCTestCase {
    /// A made-up manifest in the shape of ABEMA's live channels: one key ID on
    /// each adaptation set's common encryption element.
    private static let manifest = """
        <?xml version="1.0" encoding="UTF-8"?>
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="dynamic">
          <Period id="0" start="PT0S">
            <AdaptationSet mimeType="video/mp4" contentType="video">
              <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="0123ABCD-4567-89EF-0123-456789ABCDEF"/>
              <ContentProtection schemeIdUri="urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b"/>
              <SegmentTemplate timescale="90000" media="v/$RepresentationID$/$Time$.m4s" initialization="v/$RepresentationID$/init.m4s">
                <SegmentTimeline><S t="0" d="180000" r="2"/></SegmentTimeline>
              </SegmentTemplate>
              <Representation id="1" bandwidth="1000000" width="1280" height="720"/>
              <Representation id="2" bandwidth="500000" width="640" height="360"/>
            </AdaptationSet>
            <AdaptationSet mimeType="audio/mp4" contentType="audio">
              <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="0123abcd-4567-89ef-0123-456789abcdef"/>
              <Representation id="a" bandwidth="128000"/>
            </AdaptationSet>
          </Period>
        </MPD>
        """

    func testTheManifestNamesItsStructureAndOneKey() {
        let names = AbemaManifestNames(Data(Self.manifest.utf8))
        let lines = Dictionary(uniqueKeysWithValues: names.lines)
        XCTAssertEqual(lines["MPD_TYPE"], "dynamic")
        XCTAssertEqual(lines["PERIODS"], "1")
        XCTAssertEqual(lines["VIDEO_REPRESENTATIONS"], "2")
        XCTAssertEqual(lines["AUDIO_REPRESENTATIONS"], "1")
        XCTAssertEqual(lines["CONTAINERS"], "FMP4")
        XCTAssertEqual(lines["SCHEMES"], "cenc")
        XCTAssertEqual(lines["SYSTEMS"], "CLEARKEY")
        XCTAssertEqual(lines["ADDRESSING"], "TEMPLATE_TIME,TIMELINE")
        XCTAssertEqual(lines["KIDS"], "1")
        XCTAssertEqual(names.uuids, ["0123ABCD-4567-89EF-0123-456789ABCDEF"])
    }

    func testItsKeyRequestIsTheStandardOne() throws {
        let names = AbemaManifestNames(Data(Self.manifest.utf8))
        let challenge = try XCTUnwrap(clearKeyChallenge(kidUuids: names.uuids))
        let request = clearKeyRequest(body: challenge, expectedKids: names.uuids)
        XCTAssertEqual(request.shape, .standardKidsJson)
        XCTAssertEqual(request.sessionType, .temporary)
        XCTAssertEqual(request.kidMatch, .sameSet)
        XCTAssertEqual(request.kidCount, 1)
        let body = String(decoding: try XCTUnwrap(Data(base64Encoded: challenge)), as: UTF8.self)
        XCTAssertEqual(body, #"{"kids":["ASOrzUVnie8BI0VniavN7w"],"type":"temporary"}"#)
    }
}
#endif
