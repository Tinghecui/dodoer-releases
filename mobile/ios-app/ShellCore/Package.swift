// swift-tools-version:5.9
// 壳的导航规则单独一个包：只用 Foundation，Mac 和 Linux 上都能 `swift test`（CI 在 Linux 上跑）。
import PackageDescription

let package = Package(
    name: "ShellCore",
    platforms: [.iOS(.v16), .macOS(.v13)],
    products: [
        .library(name: "ShellCore", targets: ["ShellCore"]),
    ],
    targets: [
        .target(name: "ShellCore"),
        .testTarget(name: "ShellCoreTests", dependencies: ["ShellCore"]),
    ]
)
