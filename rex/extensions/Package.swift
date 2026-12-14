// swift-tools-version: 6.2

import PackageDescription

let package = Package(
    name: "rex-extensions",
    platforms: [.macOS(.v26)],
    products: [
        .library(name: "RexExtensions", type: .dynamic, targets: ["Boot", "RexExtensions"]),
        .executable(name: "insert-dylib", targets: ["insert-dylib"]),
    ],
    dependencies: [
        .package(url: "https://github.com/swiftlang/swift-cmark.git", exact: "0.8.0")
    ],
    targets: [
        .target(name: "Boot"),
        .target(
            name: "RexExtensions",
            dependencies: ["SessionPicker", "ClaudeUsage", "PendingPRs", "Toast", "Mdview"]),
        .target(name: "RexKit"),
        .target(name: "SessionPicker", dependencies: ["RexKit", "Toast"]),
        .target(name: "ClaudeUsage", dependencies: ["RexKit"]),
        .target(name: "PendingPRs", dependencies: ["RexKit"]),
        .target(name: "Toast", dependencies: ["RexKit"]),
        .target(
            name: "Mdview",
            dependencies: [
                "RexKit",
                .product(name: "cmark-gfm", package: "swift-cmark"),
                .product(name: "cmark-gfm-extensions", package: "swift-cmark"),
            ],
            exclude: ["Resources", "README.md"]),
        .executableTarget(name: "insert-dylib"),
        .testTarget(name: "RexKitTests", dependencies: ["RexKit"]),
        .testTarget(name: "SessionPickerTests", dependencies: ["SessionPicker"]),
        .testTarget(name: "ClaudeUsageTests", dependencies: ["ClaudeUsage"]),
        .testTarget(name: "MdviewTests", dependencies: ["Mdview"]),
    ]
)
