// normalize 的例子从 mobile/ios-shell/launcher/launcher.test.ts 照搬。
import XCTest
@testable import ShellCore

private final class MemoryStorage: ServerListStorage {
    var values: [String: Any] = [:]
    func data(forKey key: String) -> Data? { values[key] as? Data }
    func set(_ value: Any?, forKey key: String) { values[key] = value }
}

final class ServerListTests: XCTestCase {
    func testNormalizeKeepsSchemeAndDropsTrailingSlash() {
        XCTAssertEqual(ServerList.normalize("https://team.example.com/"), "https://team.example.com")
        XCTAssertEqual(ServerList.normalize("http://team.example.com"), "http://team.example.com")
        XCTAssertEqual(ServerList.normalize("  HTTPS://Team.Example.com//  "), "https://team.example.com")
    }

    func testNormalizeAddsHttpsForDomains() {
        XCTAssertEqual(ServerList.normalize("team.example.com"), "https://team.example.com")
        XCTAssertEqual(ServerList.normalize("team.example.com:8443"), "https://team.example.com:8443")
    }

    func testNormalizeAddsHttpForIPs() {
        XCTAssertEqual(ServerList.normalize("192.0.2.10:3080"), "http://192.0.2.10:3080")
        XCTAssertEqual(ServerList.normalize("192.0.2.10"), "http://192.0.2.10")
        XCTAssertEqual(ServerList.normalize("[2001:db8::1]:3080"), "http://[2001:db8::1]:3080")
    }

    func testNormalizeAddsHttpForLocalNames() {
        XCTAssertEqual(ServerList.normalize("localhost:3080"), "http://localhost:3080")
        XCTAssertEqual(ServerList.normalize("devbox"), "http://devbox")
        XCTAssertEqual(ServerList.normalize("devbox.local:3080/"), "http://devbox.local:3080")
    }

    func testNormalizeKeepsPath() {
        XCTAssertEqual(ServerList.normalize("team.example.com/coteam/"), "https://team.example.com/coteam")
        XCTAssertEqual(ServerList.normalize("http://192.0.2.10:3080/a/b///"), "http://192.0.2.10:3080/a/b")
    }

    func testNormalizeDropsDefaultPort() {
        XCTAssertEqual(ServerList.normalize("https://team.example.com:443/"), "https://team.example.com")
    }

    func testNormalizeRejectsBadInput() {
        for input in ["", "   ", "ftp://files.example.com", "/only/path", "https://"] {
            XCTAssertNil(ServerList.normalize(input), input)
        }
    }

    func testAddUpdateRemoveAndPersist() {
        let storage = MemoryStorage()
        let list = ServerList(storage: storage)
        XCTAssertEqual(list.add("team.example.com/", name: " 公司 "), .success("https://team.example.com"))
        XCTAssertEqual(list.add("https://team.example.com"), .failure(.duplicate))
        XCTAssertEqual(list.add("ftp://x.example.com"), .failure(.invalid))
        XCTAssertEqual(list.add("devbox:3080"), .success("http://devbox:3080"))
        list.remember("https://team.example.com")

        // 改地址：位置不变，上次打开的记录跟着改
        XCTAssertEqual(
            list.update("https://team.example.com", newInput: "team2.example.com", name: "公司"),
            .success("https://team2.example.com")
        )
        XCTAssertEqual(list.update("https://team2.example.com", newInput: "devbox:3080", name: ""), .failure(.duplicate))
        XCTAssertEqual(list.update("https://gone.example.com", newInput: "x.example.com", name: ""), .failure(.notFound))
        XCTAssertEqual(list.servers.map(\.url), ["https://team2.example.com", "http://devbox:3080"])
        XCTAssertEqual(list.servers[0].name, "公司")
        XCTAssertEqual(list.last, "https://team2.example.com")

        // 正在用的不能删；删上次打开的那台，记录也忘掉
        XCTAssertEqual(errorOf(list.remove("https://team2.example.com", current: "https://team2.example.com")), .current)
        XCTAssertNil(errorOf(list.remove("https://team2.example.com", current: "http://devbox:3080")))
        XCTAssertNil(list.last)
        XCTAssertEqual(errorOf(list.remove("https://team2.example.com", current: nil)), .notFound)

        // 重新读出来一样
        let reloaded = ServerList(storage: storage)
        XCTAssertEqual(reloaded.servers, [SavedServer(url: "http://devbox:3080")])
    }

    func testImportLegacyKeepsExistingAndTakesLastOnlyWhenMissing() {
        let list = ServerList(storage: MemoryStorage())
        _ = list.add("https://a.example.com")
        list.importLegacy(
            urls: ["https://a.example.com", "https://b.example.com", "not a url ::"],
            names: ["https://b.example.com": "B"],
            last: "https://b.example.com"
        )
        XCTAssertEqual(list.servers.map(\.url), ["https://a.example.com", "https://b.example.com"])
        XCTAssertEqual(list.servers[1].name, "B")
        XCTAssertEqual(list.last, "https://b.example.com")
        // 应用里已经有上次的记录时不改
        list.remember("https://a.example.com")
        list.importLegacy(urls: [], names: [:], last: "https://b.example.com")
        XCTAssertEqual(list.last, "https://a.example.com")
    }

    func testServerMatchingPage() {
        let list = ServerList(storage: MemoryStorage())
        _ = list.add("https://team.example.com")
        XCTAssertEqual(list.server(matching: URL(string: "https://team.example.com/workspace?x=1")), "https://team.example.com")
        XCTAssertNil(list.server(matching: URL(string: "https://portal.example.com/")))
        XCTAssertNil(list.server(matching: nil))
    }

    func testCredentialsFollowTheServer() {
        let secrets = MemorySecretStorage()
        let storage = MemoryStorage()
        let list = ServerList(storage: storage, secrets: secrets)
        _ = list.add("https://alice.example.com")
        _ = list.add("devbox:3080", token: " cwdev_manual ")
        XCTAssertEqual(list.servers.map(\.account), [nil, ""])
        XCTAssertEqual(list.credentialsByOrigin(), ["http://devbox:3080": "cwdev_manual"])

        XCTAssertNil(errorOf(list.setCredential("https://alice.example.com", token: "cwdev_a1", account: "Alice")))
        XCTAssertEqual(errorOf(list.setCredential("https://alice.example.com", token: "  ", account: "Alice")), .invalid)
        XCTAssertEqual(errorOf(list.setCredential("https://gone.example.com", token: "t", account: "")), .notFound)
        XCTAssertEqual(list.servers[0].account, "Alice")
        XCTAssertEqual(list.credentialsByOrigin()["https://alice.example.com"], "cwdev_a1")
        // 现在记着的令牌不经 previousCredential 给出去
        XCTAssertNil(list.previousCredential("https://alice.example.com"))
        // 名字记在列表里，令牌只在钥匙串里
        XCTAssertEqual(ServerList(storage: storage, secrets: secrets).servers[0].account, "Alice")
        XCTAssertFalse(String(decoding: storage.data(forKey: ServerList.key) ?? Data(), as: UTF8.self).contains("cwdev_"))

        // 忘记登录：不再放令牌，但留作下次换令牌时的 previous
        XCTAssertNil(errorOf(list.clearCredential("https://alice.example.com")))
        XCTAssertNil(list.servers[0].account)
        XCTAssertNil(list.credentialsByOrigin()["https://alice.example.com"])
        XCTAssertEqual(list.previousCredential("https://alice.example.com"), "cwdev_a1")
        XCTAssertEqual(errorOf(list.clearCredential("https://gone.example.com")), .notFound)
        XCTAssertNil(list.previousCredential("https://bob.example.com"))

        // 改地址：登录跟着走
        XCTAssertEqual(list.update("http://devbox:3080", newInput: "devbox:3081", name: "盒子"), .success("http://devbox:3081"))
        XCTAssertEqual(list.servers[1].account, "")
        XCTAssertEqual(list.credentialsByOrigin(), ["http://devbox:3081": "cwdev_manual"])

        // 删掉：令牌和上次的都清掉
        XCTAssertNil(errorOf(list.remove("https://alice.example.com", current: nil)))
        XCTAssertNil(list.previousCredential("https://alice.example.com"))
        XCTAssertEqual(secrets.values.keys.sorted(), ["token:http://devbox:3081"])
    }

    func testOldListWithoutAccountsStillLoads() {
        let storage = MemoryStorage()
        storage.set(Data(#"{"servers":[{"url":"https://a.example.com","name":"A"}],"last":"https://a.example.com"}"#.utf8),
                    forKey: ServerList.key)
        let list = ServerList(storage: storage)
        XCTAssertEqual(list.servers, [SavedServer(url: "https://a.example.com", name: "A")])
        XCTAssertEqual(list.last, "https://a.example.com")
    }

    func testOriginOfServerURL() {
        XCTAssertEqual(ServerList.origin(of: "https://team.example.com/coteam"), "https://team.example.com")
        XCTAssertEqual(ServerList.origin(of: "http://[2001:db8::1]:3080"), "http://[2001:db8::1]:3080")
        XCTAssertEqual(ServerList.origin(of: "http://devbox:3080?x=1"), "http://devbox:3080")
    }

    func testCredentialScriptOnlyTouchesMatchingOrigin() {
        XCTAssertEqual(credentialsMarkerScript, "window.__CODEG_SHELL_CREDENTIALS__ = 1;")
        let script = credentialScript(["https://alice.example.com": "cwdev_\"x"])
        XCTAssertTrue(script.contains(#"{"https://alice.example.com":"cwdev_\"x"}[location.origin]"#), script)
        XCTAssertTrue(script.contains(#"localStorage.setItem("codeg_token", token)"#))
        XCTAssertTrue(credentialScript([:]).contains("{}[location.origin]"))
    }

    private func errorOf(_ result: Result<Void, ServerListError>) -> ServerListError? {
        if case .failure(let error) = result { return error }
        return nil
    }
}
