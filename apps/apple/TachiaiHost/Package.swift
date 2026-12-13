// swift-tools-version: 6.0

// Host code that needs no UI framework or web view: rendering the core's text,
// storing records and playing feeds. Build the core first
// (scripts/build-core-apple.sh). Its tests, in
// Tests/, are the app project's TachiaiHostTests target: xcodebuild silently
// leaves a package's own test target out of that project's schemes.

import PackageDescription

let package = Package(
    name: "TachiaiHost",
    platforms: [.iOS(.v17), .tvOS(.v17)],
    products: [.library(name: "TachiaiHost", targets: ["TachiaiHost"])],
    dependencies: [.package(path: "../../../build/core/apple/TachiaiCore")],
    targets: [
        .target(name: "TachiaiHost", dependencies: [.product(name: "TachiaiCore", package: "TachiaiCore")]),
    ]
)
