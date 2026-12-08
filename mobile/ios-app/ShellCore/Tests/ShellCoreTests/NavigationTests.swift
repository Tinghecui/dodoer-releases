// 从 mobile/ios-shell/src/navigation.rs 的测试照搬。
import XCTest
@testable import ShellCore

private func url(_ s: String) -> URL {
    URL(string: s)!
}

private let launcher = url("tauri://localhost/")

final class NavigationTests: XCTestCase {
    func testShellMarkerSetsIos() {
        XCTAssertEqual(shellMarkerScript, #"window.__CODEG_SHELL__ = "ios";"#)
    }

    func testSameOriginAsCurrentServerLoads() {
        let server = url("https://team.example.com/")
        for target in [
            "https://team.example.com/",
            "https://team.example.com/login?next=%2Fworkspace",
            "https://team.example.com:443/workspace#c1",
        ] {
            XCTAssertEqual(decide(url(target), launcher: launcher, currentServer: server), .load, target)
        }
        // 端口不同、协议不同都不算同源
        let local = url("http://devbox.local:3080/")
        XCTAssertEqual(decide(url("http://devbox.local:3080/ws"), launcher: launcher, currentServer: local), .load)
        XCTAssertEqual(decide(url("http://devbox.local:8080/"), launcher: launcher, currentServer: local), .openExternal)
        XCTAssertEqual(decide(url("http://team.example.com/"), launcher: launcher, currentServer: server), .openExternal)
    }

    func testReturnToLauncherURLGoesBackToLauncher() {
        let server = url("https://team.example.com/")
        XCTAssertEqual(decide(returnToLauncherURL, launcher: launcher, currentServer: server), .returnToLauncher)
        // 带查询参数、末尾斜杠也认
        XCTAssertEqual(
            decide(url("https://coteam-shell.invalid/launcher/?from=menu"), launcher: launcher, currentServer: server),
            .returnToLauncher
        )
        // 已经在启动页上也一样
        XCTAssertEqual(decide(returnToLauncherURL, launcher: launcher, currentServer: nil), .returnToLauncher)
    }

    func testOtherSitesOpenInSystemBrowser() {
        let server = url("https://team.example.com/")
        for target in [
            "https://docs.example.org/guide",
            "http://other.example.net/",
            "https://example.com/",
            "https://coteam-shell.invalid/other",
        ] {
            XCTAssertEqual(decide(url(target), launcher: launcher, currentServer: server), .openExternal, target)
        }
    }

    func testPortalUnderSameParentDomainLoads() {
        let server = url("https://alice.team.example.org/")
        for target in [
            "https://portal.team.example.org/login?next=%2Fworkspace",
            "https://portal.team.example.org/",
            "https://portal.team.example.org:443/login",
            // 主机名大小写不算
            "https://Portal.Team.Example.org/",
        ] {
            XCTAssertEqual(decide(url(target), launcher: launcher, currentServer: server), .load, target)
        }
    }

    func testNonSiblingSitesStillOpenExternal() {
        let server = url("https://alice.team.example.org/")
        for target in [
            "https://example.com/",
            "https://example.org/",
            "https://evil-team.example.org.attacker.net/",
            "https://team.example.org/",
            "https://xteam.example.org/",
            "https://a.b.team.example.org/",
            "http://portal.team.example.org/",
            // 别的员工的子域名、同一主机的别的端口都交给系统浏览器（cowork-codeg#2299）
            "https://bob.team.example.org/",
            "https://portal.team.example.org:8443/login",
            "https://alice.team.example.org:8443/",
        ] {
            XCTAssertEqual(decide(url(target), launcher: launcher, currentServer: server), .openExternal, target)
        }
    }

    func testTwoLabelServerAllowsNoSiblings() {
        let server = url("https://example.com/")
        for target in ["https://www.example.com/", "https://other.com/"] {
            XCTAssertEqual(decide(url(target), launcher: launcher, currentServer: server), .openExternal, target)
        }
    }

    func testIpAndLocalhostServersOnlySameOrigin() {
        let cases: [(String, String, [String])] = [
            (
                "http://192.168.10.20:3080/",
                "http://192.168.10.20:3080/ws",
                ["https://192.168.10.21/", "https://1.168.10.20/", "http://192.168.10.20:8080/"]
            ),
            (
                "http://localhost:3080/",
                "http://localhost:3080/ws",
                ["https://www.localhost/", "https://localhost/"]
            ),
            (
                "https://[fd00::1]:3080/",
                "https://[fd00::1]:3080/ws",
                ["https://[fd00::2]:3080/"]
            ),
        ]
        for (server, same, others) in cases {
            XCTAssertEqual(decide(url(same), launcher: launcher, currentServer: url(server)), .load, same)
            for target in others {
                XCTAssertEqual(decide(url(target), launcher: launcher, currentServer: url(server)), .openExternal, target)
            }
        }
    }

    func testNavigatorKeepsServerThroughPortalLogin() {
        let nav = Navigator(launcher: launcher)
        let server = url("https://alice.team.example.org/")
        XCTAssertEqual(nav.handle(server), .openServer)
        XCTAssertEqual(nav.handle(url("https://portal.team.example.org/login")), .load)
        XCTAssertEqual(nav.currentServer, server)
        XCTAssertEqual(nav.handle(url("https://alice.team.example.org/workspace")), .load)
        XCTAssertEqual(nav.currentServer, server)
    }

    func testLauncherPageLoadsAndPicksServer() {
        XCTAssertEqual(decide(url("tauri://localhost/index.html"), launcher: launcher, currentServer: nil), .launcher)
        // 在服务器上时回到启动页也照常加载
        let server = url("https://team.example.com/")
        XCTAssertEqual(decide(url("tauri://localhost/"), launcher: launcher, currentServer: server), .launcher)
        // 在启动页上去任何 http/https 地址都是选了一个服务器
        XCTAssertEqual(decide(url("https://team.example.com/"), launcher: launcher, currentServer: nil), .openServer)
        XCTAssertEqual(decide(url("http://devbox.local:3080/"), launcher: launcher, currentServer: nil), .openServer)
    }

    func testInPageAndUnknownSchemes() {
        let server = url("https://team.example.com/")
        XCTAssertEqual(decide(url("about:blank"), launcher: launcher, currentServer: server), .load)
        XCTAssertEqual(decide(url("data:text/plain,hi"), launcher: launcher, currentServer: server), .load)
        XCTAssertEqual(decide(url("ftp://files.example.com/"), launcher: launcher, currentServer: server), .block)
        XCTAssertFalse(Navigation.openExternal.proceeds)
        XCTAssertFalse(Navigation.returnToLauncher.proceeds)
        XCTAssertTrue(Navigation.load.proceeds)
    }

    func testNavigatorRemembersAndForgetsServer() {
        let nav = Navigator(launcher: launcher)
        XCTAssertEqual(nav.handle(url("tauri://localhost/")), .launcher)
        XCTAssertEqual(nav.handle(url("https://team.example.com/")), .openServer)
        XCTAssertEqual(nav.currentServer, url("https://team.example.com/"))
        XCTAssertEqual(nav.handle(url("https://team.example.com/workspace")), .load)
        XCTAssertEqual(nav.handle(url("https://docs.example.org/")), .openExternal)
        XCTAssertEqual(nav.handle(returnToLauncherURL), .returnToLauncher)
        XCTAssertNil(nav.currentServer)
        // 回到启动页以后可以换另一个服务器
        XCTAssertEqual(nav.handle(url("https://second.example.net/")), .openServer)
    }

    func testPeekDoesNotChangeServer() {
        let nav = Navigator(launcher: launcher)
        XCTAssertEqual(nav.peek(url("https://team.example.com/")), .openServer)
        XCTAssertNil(nav.currentServer)
        _ = nav.handle(url("https://team.example.com/"))
        XCTAssertEqual(nav.peek(returnToLauncherURL), .returnToLauncher)
        XCTAssertEqual(nav.currentServer, url("https://team.example.com/"))
    }

    func testNoZoomScriptLocksScale() {
        XCTAssertTrue(noZoomScript.contains("maximum-scale=1"))
        XCTAssertTrue(noZoomScript.contains("minimum-scale=1"))
    }

    func testFileInputScriptAttachesDetachedInputs() {
        XCTAssertTrue(fileInputScript.contains("isConnected"))
        XCTAssertTrue(fileInputScript.contains("\"cancel\""))
    }

    func testNoPageScrollScriptOnlyPinsPagesThatFitTheScreen() {
        XCTAssertTrue(noPageScrollScript.contains("scrollTo(0, 0)"))
        XCTAssertTrue(noPageScrollScript.contains("body.scrollHeight <= base"))
    }

    func testTapRescueScriptClicksOnlyControlsAndDropsLateClick() {
        XCTAssertTrue(tapRescueScript.contains("}, 150)"))
        XCTAssertTrue(tapRescueScript.contains("el.click()"))
        XCTAssertTrue(tapRescueScript.contains("stopImmediatePropagation"))
        XCTAssertTrue(tapRescueScript.contains("e.isTrusted"))
        XCTAssertTrue(tapRescueScript.contains("el.disabled"))
        XCTAssertFalse(tapRescueScript.contains("input"))
    }

    func testDrawerTapScriptMarksControlsInDialogs() {
        XCTAssertTrue(drawerTapScript.contains("data-base-ui-swipe-ignore"))
        XCTAssertTrue(drawerTapScript.contains("[role=dialog]"))
        XCTAssertTrue(drawerTapScript.contains("capture: true"))
        XCTAssertTrue(drawerTapScript.contains("[role=menu]"))
        XCTAssertTrue(drawerTapScript.contains("stopPropagation"))
    }

    func testSwitchToAnotherServerLoadsIt() {
        let nav = Navigator(launcher: launcher)
        _ = nav.handle(url("https://team.example.com/"))
        nav.switchTo(url("http://devbox:3080"))
        XCTAssertEqual(nav.handle(url("http://devbox:3080/workspace")), .load)
        XCTAssertEqual(nav.handle(url("https://team.example.com/")), .openExternal)
    }

    func testServersMarker() {
        XCTAssertEqual(serversMarkerScript, "window.__CODEG_SHELL_SERVERS__ = 1;")
    }

    func testDefaultLauncherKeepsTauriOrigin() {
        // 换成别的地址，启动页里已经存的服务器列表就读不到了
        XCTAssertEqual(launcherURL.absoluteString, "tauri://localhost/")
    }
}
