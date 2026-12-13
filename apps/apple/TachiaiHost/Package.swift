// swift-tools-version: 6.0

// Host code that needs no UI framework, media or web view: rendering the
// core's text and storing records. Build the core first
// (scripts/build-core-apple.sh).

import PackageDescription

let package = Package(
    name: "TachiaiHost",
    platforms: [.iOS(.v17), .tvOS(.v17)],
    products: [.library(name: "TachiaiHost", targets: ["TachiaiHost"])],
    dependencies: [.package(path: "../../../build/core/apple/TachiaiCore")],
    targets: [
        .target(name: "TachiaiHost", dependencies: [.product(name: "TachiaiCore", package: "TachiaiCore")]),
        .testTarget(name: "TachiaiHostTests", dependencies: [
            "TachiaiHost",
            .product(name: "TachiaiTextVectors", package: "TachiaiCore"),
        ]),
    ]
)
