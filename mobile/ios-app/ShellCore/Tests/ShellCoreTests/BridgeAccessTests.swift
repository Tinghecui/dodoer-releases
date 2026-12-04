import XCTest
@testable import ShellCore

final class BridgeAccessTests: XCTestCase {
    private let servers = ["https://alice.team.example.org", "http://devbox.local:3080"]
    private let launcher = URL(string: "tauri://localhost/")!
    private let alice = URL(string: "https://alice.team.example.org/")!
    private let sibling = URL(string: "https://bob.team.example.org/")!
    private let portal = URL(string: "https://portal.team.example.org/")!
    private let otherPort = URL(string: "https://alice.team.example.org:8443/")!

    private let listOps: [BridgeOp] = [.list, .add, .update, .remove, .open]
    private let credentialOps: [BridgeOp] = [.setCredential, .clearCredential, .previousCredential]

    private func allows(_ op: BridgeOp, _ caller: URL?, url: String = "https://alice.team.example.org") -> Bool {
        bridgeAllows(op, caller: caller, url: url, servers: servers, launcher: launcher)
    }

    func testOriginURLFromSecurityOrigin() {
        XCTAssertEqual(originURL(scheme: "https", host: "alice.team.example.org", port: 0), URL(string: "https://alice.team.example.org/"))
        XCTAssertEqual(originURL(scheme: "http", host: "devbox.local", port: 3080), URL(string: "http://devbox.local:3080/"))
        XCTAssertEqual(originURL(scheme: "tauri", host: "localhost", port: 0), launcher)
        XCTAssertTrue(sameOrigin(originURL(scheme: "https", host: "fd00::1", port: 3080)!, URL(string: "https://[fd00::1]:3080/x")!))
    }

    func testLauncherMayManageListButNotCredentials() {
        for op in listOps + [.importLegacy] {
            XCTAssertTrue(allows(op, launcher), op.rawValue)
        }
        for op in credentialOps {
            XCTAssertFalse(allows(op, launcher), op.rawValue)
        }
    }

    func testSavedServerPageMayManageListAndOwnCredentials() {
        for op in listOps {
            XCTAssertTrue(allows(op, alice), op.rawValue)
        }
        XCTAssertFalse(allows(.importLegacy, alice))
        for op in credentialOps {
            XCTAssertTrue(allows(op, alice), op.rawValue)
            // 别的服务器的登录不行
            XCTAssertFalse(allows(op, alice, url: "http://devbox.local:3080"), op.rawValue)
        }
        let devbox = URL(string: "http://devbox.local:3080/")!
        XCTAssertTrue(allows(.previousCredential, devbox, url: "http://devbox.local:3080"))
    }

    // S19：兄弟站点读不到令牌，也改不了列表
    func testSiblingSiteGetsNothing() {
        for caller in [sibling, portal, otherPort, URL(string: "http://alice.team.example.org/")!] {
            for op in BridgeOp.allCases {
                XCTAssertFalse(allows(op, caller), "\(op.rawValue) from \(caller)")
            }
        }
    }

    func testCredentialUrlMustBeSavedServer() {
        // 和调用方同源但不在列表里的地址也不行
        let unsaved = URL(string: "https://carol.team.example.org/")!
        XCTAssertFalse(allows(.setCredential, unsaved, url: "https://carol.team.example.org"))
        XCTAssertFalse(allows(.previousCredential, alice, url: "https://alice.team.example.org/other"))
    }

    func testMissingOriginIsRejected() {
        for op in BridgeOp.allCases {
            XCTAssertFalse(allows(op, nil), op.rawValue)
        }
    }

    func testOpNames() {
        XCTAssertEqual(BridgeOp(rawValue: "import"), .importLegacy)
        XCTAssertEqual(BridgeOp(rawValue: "previousCredential"), .previousCredential)
        XCTAssertNil(BridgeOp(rawValue: "unknown"))
    }
}
