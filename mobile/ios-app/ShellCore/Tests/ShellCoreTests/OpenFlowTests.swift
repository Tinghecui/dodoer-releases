import XCTest
@testable import ShellCore

final class OpenFlowTests: XCTestCase {
    func testClassify() {
        for code in [-1001, -1003, -1004, -1005, -1006, -1009, -1018, -1020] {
            XCTAssertEqual(OpenFailure.classify(domain: "NSURLErrorDomain", code: code), .noNetwork, "\(code)")
        }
        XCTAssertEqual(OpenFailure.classify(domain: "NSURLErrorDomain", code: -999), .cancelled)
        // 证书错、地址错：不算没网，照旧回启动页
        XCTAssertEqual(OpenFailure.classify(domain: "NSURLErrorDomain", code: -1202), .other)
        XCTAssertEqual(OpenFailure.classify(domain: "NSURLErrorDomain", code: -1002), .other)
        XCTAssertEqual(OpenFailure.classify(domain: "WebKitErrorDomain", code: -1009), .other)
    }

    func testNormalOpenChecksBootOnce() {
        var flow = OpenFlow()
        XCTAssertEqual(flow.handle(.start), [.loadNetwork, .startTimer])
        XCTAssertEqual(flow.handle(.committed), [.cancelTimer, .checkBoot(after: OpenFlow.bootCheckDelay)])
        XCTAssertEqual(flow.handle(.bootChecked(stuck: false)), [])
        XCTAssertFalse(flow.overlay)
        // 计时器晚到也不管
        XCTAssertEqual(flow.handle(.timedOut), [])
        XCTAssertEqual(flow.phase, .shown)
    }

    func testNoNetworkFallsBackToCacheOnce() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        XCTAssertEqual(flow.handle(.failed(.noNetwork)), [.cancelTimer, .loadCache])
        XCTAssertEqual(flow.phase, .cache(afterTimeout: false))
        // 缓存里也没有：回启动页，不再试
        XCTAssertEqual(flow.handle(.failed(.other)), [.cancelTimer, .goToLauncher])
        XCTAssertEqual(flow.phase, .idle)
    }

    // 缓存里没有时 WebKit 报「取消」
    func testCacheMissReportedAsCancelled() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        _ = flow.handle(.failed(.noNetwork))
        XCTAssertEqual(flow.handle(.failed(.cancelled)), [.cancelTimer, .goToLauncher])

        var slow = OpenFlow()
        _ = slow.handle(.start)
        _ = slow.handle(.timedOut)
        XCTAssertEqual(slow.handle(.failed(.cancelled)), [.loadNetwork, .showOverlay])
    }

    func testNoNetworkCacheHit() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        _ = flow.handle(.failed(.noNetwork))
        XCTAssertEqual(flow.handle(.committed), [.cancelTimer, .checkBoot(after: OpenFlow.bootCheckDelay)])
        XCTAssertEqual(flow.phase, .shown)
    }

    func testOtherFailureGoesToLauncher() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        XCTAssertEqual(flow.handle(.failed(.other)), [.cancelTimer, .goToLauncher])
    }

    func testCancelledIsIgnored() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        XCTAssertEqual(flow.handle(.failed(.cancelled)), [])
        XCTAssertEqual(flow.phase, .network(timed: true))
    }

    // 没开 Tailscale：没回音也不报错
    func testSilentServerTimesOutToCache() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        XCTAssertEqual(flow.handle(.timedOut), [.loadCache])
        XCTAssertEqual(flow.phase, .cache(afterTimeout: true))
        // 被换掉的那次联网加载报的取消，壳按导航对象过滤掉，到不了这里
        XCTAssertEqual(flow.handle(.committed), [.cancelTimer, .checkBoot(after: OpenFlow.bootCheckDelay)])
        XCTAssertFalse(flow.overlay)
    }

    func testSilentServerWithoutCacheRetriesUntimedWithOverlay() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        _ = flow.handle(.timedOut)
        XCTAssertEqual(flow.handle(.failed(.other)), [.loadNetwork, .showOverlay])
        XCTAssertEqual(flow.phase, .network(timed: false))
        XCTAssertTrue(flow.overlay)
        XCTAssertTrue(flow.wantsProbe)
        // 这次也失败：留着提示，不回启动页
        XCTAssertEqual(flow.handle(.failed(.noNetwork)), [])
        XCTAssertTrue(flow.overlay)
        XCTAssertTrue(flow.wantsProbe)
        // 探测到能连上了：重开
        XCTAssertEqual(flow.handle(.reachable), [.loadNetwork, .startTimer])
        XCTAssertFalse(flow.wantsProbe)
        // 页面出来、不卡在加载画面上：拿掉提示（盖着提示时早点查）
        XCTAssertEqual(flow.handle(.committed), [.cancelTimer, .checkBoot(after: OpenFlow.bootRecheckDelay)])
        XCTAssertEqual(flow.handle(.bootChecked(stuck: false)), [.hideOverlay])
        XCTAssertFalse(flow.overlay)
    }

    func testSlowServerEventuallyCommitsUnderOverlay() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        _ = flow.handle(.timedOut)
        _ = flow.handle(.failed(.other))
        XCTAssertEqual(flow.handle(.committed), [.cancelTimer, .checkBoot(after: OpenFlow.bootRecheckDelay)])
        XCTAssertEqual(flow.handle(.bootChecked(stuck: false)), [.hideOverlay])
    }

    // 页面显示了，但停在网页的加载画面上（网页脚本没加载出来）
    func testStuckBootShowsOverlayAndRechecks() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        _ = flow.handle(.committed)
        XCTAssertFalse(flow.wantsProbe)
        XCTAssertEqual(flow.handle(.bootChecked(stuck: true)), [.showOverlay, .checkBoot(after: OpenFlow.bootRecheckDelay)])
        XCTAssertTrue(flow.wantsProbe)
        // 还卡着：不重复盖，接着查
        XCTAssertEqual(flow.handle(.bootChecked(stuck: true)), [.checkBoot(after: OpenFlow.bootRecheckDelay)])
        // 网页自己启动完了：拿掉提示，不再查
        XCTAssertEqual(flow.handle(.bootChecked(stuck: false)), [.hideOverlay])
        XCTAssertFalse(flow.wantsProbe)
    }

    func testReachableWhileStuckReopensAndKeepsOverlay() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        _ = flow.handle(.committed)
        _ = flow.handle(.bootChecked(stuck: true))
        XCTAssertEqual(flow.handle(.reachable), [.loadNetwork, .startTimer])
        XCTAssertTrue(flow.overlay)
        // 加载中不再探测、也不响应探测结果
        XCTAssertFalse(flow.wantsProbe)
        XCTAssertEqual(flow.handle(.reachable), [])
        // 上一轮的检查晚到：已经不在「显示了」阶段，不管
        XCTAssertEqual(flow.handle(.bootChecked(stuck: true)), [])
    }

    func testReachableWithoutOverlayDoesNothing() {
        var flow = OpenFlow()
        XCTAssertEqual(flow.handle(.reachable), [])
        _ = flow.handle(.start)
        _ = flow.handle(.committed)
        XCTAssertEqual(flow.handle(.reachable), [])
    }

    func testLeaveHidesOverlay() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        _ = flow.handle(.committed)
        _ = flow.handle(.bootChecked(stuck: true))
        XCTAssertEqual(flow.leave(), [.cancelTimer, .hideOverlay, .goToLauncher])
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertFalse(flow.overlay)
    }

    // 从后台回来时网页进程没了，重开的是带参数的工作区地址：缓存里没有就试首页的缓存
    func testSubpageFallsBackToRootCache() {
        var flow = OpenFlow()
        XCTAssertEqual(flow.handle(.startAt(root: false)), [.loadNetwork, .startTimer])
        XCTAssertEqual(flow.handle(.timedOut), [.loadCache])
        XCTAssertEqual(flow.handle(.failed(.cancelled)), [.loadCacheRoot])
        XCTAssertEqual(flow.phase, .cache(afterTimeout: true))
        XCTAssertEqual(flow.handle(.committed), [.cancelTimer, .checkBoot(after: OpenFlow.bootCheckDelay)])
        XCTAssertFalse(flow.overlay)
    }

    func testSubpageRootCacheMissStillShowsOverlay() {
        var flow = OpenFlow()
        _ = flow.handle(.startAt(root: false))
        _ = flow.handle(.timedOut)
        _ = flow.handle(.failed(.cancelled))
        XCTAssertEqual(flow.handle(.failed(.cancelled)), [.loadNetwork, .showOverlay])
        // 探测到能连上：重开的还是那个页面，缓存不行时照样会先试首页
        XCTAssertEqual(flow.handle(.failed(.noNetwork)), [])
        XCTAssertEqual(flow.handle(.reachable), [.loadNetwork, .startTimer])
        _ = flow.handle(.timedOut)
        XCTAssertEqual(flow.handle(.failed(.cancelled)), [.loadCacheRoot])
    }

    func testSubpageNoNetworkTriesRootBeforeLauncher() {
        var flow = OpenFlow()
        _ = flow.handle(.startAt(root: false))
        XCTAssertEqual(flow.handle(.failed(.noNetwork)), [.cancelTimer, .loadCache])
        XCTAssertEqual(flow.handle(.failed(.cancelled)), [.loadCacheRoot])
        XCTAssertEqual(flow.handle(.failed(.cancelled)), [.cancelTimer, .goToLauncher])
    }

    func testRootOpenDoesNotRetryRootCache() {
        var flow = OpenFlow()
        _ = flow.handle(.start)
        _ = flow.handle(.timedOut)
        XCTAssertEqual(flow.handle(.failed(.cancelled)), [.loadNetwork, .showOverlay])
    }

    func testPageCheck() {
        XCTAssertEqual(OpenFlow.pageCheck(reply: false, processGone: false), .fine)
        XCTAssertEqual(OpenFlow.pageCheck(reply: true, processGone: false), .stuck)
        XCTAssertEqual(OpenFlow.pageCheck(reply: nil, processGone: false), .hung)
        XCTAssertEqual(OpenFlow.pageCheck(reply: false, processGone: true), .dead)
    }

    func testBootStuckScriptLooksForMarker() {
        XCTAssertTrue(OpenFlow.bootStuckScript.contains(#"[data-codeg-boot="loading"]"#))
    }
}
