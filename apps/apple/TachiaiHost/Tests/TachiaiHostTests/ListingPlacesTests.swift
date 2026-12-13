@testable import TachiaiHost
import XCTest

/// Where a provider's page is scrolled to as Find streams' listing changes,
/// on a screen that shows 600 points of it.
@MainActor
final class ListingPlacesTests: XCTestCase {
    private let places = ListingPlaces()
    private let streams = ListingPlaces()

    private func show(_ listing: Int64, privacy: Int64 = 0) {
        places.show(ListingPlaces.Shown(streams: ObjectIdentifier(streams), privacy: privacy, listing: listing))
    }

    /// The page goes where it was told to.
    private func arrive() { places.scrolled(to: places.place) }

    override func setUp() async throws {
        places.scrolled(to: 0)
        places.controls(at: 400)
        show(1)
    }

    func testAListingStartsAtTheControlsAndBackReturns() async {
        XCTAssertEqual(places.moves, 0)
        XCTAssertNil(places.leastHeight(600))
        places.scrolled(to: 950)
        show(2)
        XCTAssertEqual(places.moves, 1)
        XCTAssertEqual(places.place, 400)
        XCTAssertEqual(places.leastHeight(600), 1000)
        // The page is still on its way: that is no scrolling by the user.
        places.scrolled(to: 350)
        XCTAssertEqual(places.leastHeight(600), 1000)
        arrive()
        // A stream was added meanwhile, which the page allowed for.
        places.controls(at: 472)
        XCTAssertEqual(places.place, 472)
        arrive()
        show(1)
        XCTAssertEqual(places.place, 1022)
    }

    func testTheSpaceBelowAShortListGoesAsTheUserScrollsUp() async {
        show(2)
        arrive()
        XCTAssertEqual(places.leastHeight(600), 1000)
        places.scrolled(to: 300)
        XCTAssertEqual(places.leastHeight(600), 900)
        // It does not come back.
        places.scrolled(to: 350)
        XCTAssertEqual(places.leastHeight(600), 900)
        places.scrolled(to: -20)
        XCTAssertNil(places.leastHeight(600))
        XCTAssertEqual(places.moves, 1)
    }

    func testAddingAStreamKeepsTheRowsWhereTheyAre() async {
        // The configured streams are on screen: the page does not move.
        places.scrolled(to: 200)
        places.controls(at: 472)
        XCTAssertEqual(places.moves, 0)
        places.scrolled(to: 800)
        places.controls(at: 544)
        XCTAssertEqual(places.place, 872)
        XCTAssertEqual(places.moves, 1)
    }

    func testAddedLinksAndChangedAccessShowThePagesTop() async {
        places.scrolled(to: 800)
        show(2, privacy: 1)
        XCTAssertEqual(places.place, 0)
        XCTAssertEqual(places.moves, 1)
        XCTAssertNil(places.leastHeight(600))
        arrive()
        // The same listing, and what was left is forgotten.
        places.scrolled(to: 500)
        show(2, privacy: 2)
        XCTAssertEqual(places.moves, 2)
        arrive()
        show(1, privacy: 2)
        XCTAssertEqual(places.place, 400)
    }

    func testANewReadingOfThePageShowsItsTop() async {
        places.scrolled(to: 300)
        places.show(nil)
        XCTAssertEqual(places.moves, 0)
        places.show(ListingPlaces.Shown(streams: ObjectIdentifier(places), privacy: 0, listing: 1))
        XCTAssertEqual(places.moves, 1)
        XCTAssertEqual(places.place, 0)
    }
}
