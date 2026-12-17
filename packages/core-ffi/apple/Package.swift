// swift-tools-version: 6.0

// The generated Swift bindings as one module, with the Rust library they
// match. scripts/build-core-apple.sh copies this manifest beside the files it
// generates, in build/core/apple/TachiaiCore.

import PackageDescription

let package = Package(
    name: "TachiaiCore",
    platforms: [.iOS(.v17), .tvOS(.v17)],
    products: [
        .library(name: "TachiaiCore", targets: ["TachiaiCore"]),
        .library(name: "TachiaiTextVectors", targets: ["TachiaiTextVectors"]),
    ],
    targets: [
        // The library's shared translator is C++ and its path library
        // converts encodings with iconv (#1751).
        .target(
            name: "TachiaiCore",
            dependencies: ["TachiaiCoreFFI"],
            linkerSettings: [.linkedLibrary("c++"), .linkedLibrary("iconv")]
        ),
        // For tests: the conformance vectors' texts (tools/core-exports).
        .target(name: "TachiaiTextVectors", dependencies: ["TachiaiCore"]),
        .binaryTarget(name: "TachiaiCoreFFI", path: "TachiaiCoreFFI.xcframework"),
    ]
)
