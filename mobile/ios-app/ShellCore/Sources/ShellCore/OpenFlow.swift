// 壳打开一台服务器的这一串步骤（cowork-codeg#2162）：联网加载，没网或者 6 秒没回音就改用网页视图自己的缓存，
// 页面显示了但停在网页的加载画面上就盖「连不上」提示，连上了再重开。
// 没开 Tailscale 时请求没有回音、不会马上报错，只等报错的话要黑屏一分钟左右（用户 2026-12-03 遇到的）。
// 这里只有状态和下一步做什么，计时、加载、探测由 App/ShellViewController.swift 做。

import Foundation

/// 加载失败的原因，按 NSURLErrorDomain 的错误码分。
public enum OpenFailure: Equatable {
    /// 被取消（壳自己换了加载、用户点了别的）
    case cancelled
    /// 没网类：不在线、找不到主机、连不上、超时、连接断了
    case noNetwork
    /// 别的（证书错、地址错等）：照旧回启动页让人改
    case other

    /// 按 NSURLErrorDomain 的错误码分（写成数字，Linux 上跑测试不依赖 FoundationNetworking）。
    public static func classify(domain: String, code: Int) -> OpenFailure {
        guard domain == "NSURLErrorDomain" else { return .other }
        switch code {
        case -999: // NSURLErrorCancelled
            return .cancelled
        case -1001, // TimedOut
             -1003, // CannotFindHost
             -1004, // CannotConnectToHost
             -1005, // NetworkConnectionLost
             -1006, // DNSLookupFailed
             -1009, // NotConnectedToInternet
             -1018, // InternationalRoamingOff
             -1020: // DataNotAllowed
            return .noNetwork
        default:
            return .other
        }
    }
}

public struct OpenFlow: Equatable {
    /// 联网加载最多等多久没开始显示就改用缓存
    public static let networkTimeout: TimeInterval = 6
    /// 页面开始显示后多久查一次是不是还停在加载画面上
    public static let bootCheckDelay: TimeInterval = 8
    /// 盖着提示时，多久再查一次加载画面还在不在
    public static let bootRecheckDelay: TimeInterval = 2

    /// 网页加载画面上的标记（cowork-codeg#2235）：页面里还有它就是还没启动完。
    public static let bootStuckScript = #"document.querySelector('[data-codeg-boot="loading"]') !== null"#
    /// 查加载画面时最多等多久回话；等不到说明网页进程没了或者卡死了
    public static let pageReplyTimeout: TimeInterval = 3

    /// 回到前台、或者到点查加载画面时，网页的回话说明什么。
    public enum PageCheck: Equatable {
        /// 网页好好的
        case fine
        /// 还停在加载画面上
        case stuck
        /// 网页进程没了（查询报「进程已终止」）：按打开服务器的步骤重开，网页视图会自己起一个新进程
        case dead
        /// 3 秒没回话：进程还在但卡死了（模拟器上冻住网页进程实测）。同一个网页视图再加载还是交给它、一直黑着，
        /// 要换一个新的网页视图再重开
        case hung
    }

    /// `reply`：`bootStuckScript` 的结果，nil 表示没回话；`processGone`：查询报的是网页进程已终止。
    public static func pageCheck(reply: Bool?, processGone: Bool) -> PageCheck {
        if processGone { return .dead }
        guard let reply else { return .hung }
        return reply ? .stuck : .fine
    }

    public enum Phase: Equatable {
        /// 没有在打开（还没开始，或者去了启动页）
        case idle
        /// 联网加载中；`timed` 时 6 秒没开始显示就改用缓存
        case network(timed: Bool)
        /// 用缓存加载中；`afterTimeout`：是 6 秒没回音引起的（缓存没有时再联网一次，而不是回启动页）
        case cache(afterTimeout: Bool)
        /// 页面开始显示了
        case shown
    }

    public enum Action: Equatable {
        case loadNetwork
        /// 用缓存打开要打开的那个地址
        case loadCache
        /// 那个地址缓存里没有（比如带会话参数的工作区地址）：用缓存打开这台服务器的首页
        case loadCacheRoot
        /// 开始 6 秒计时；到了发 `.timedOut`
        case startTimer
        case cancelTimer
        /// 过一会儿查加载画面；查完发 `.bootChecked`
        case checkBoot(after: TimeInterval)
        case showOverlay
        case hideOverlay
        /// 回启动页，带上「连不上」
        case goToLauncher
    }

    public enum Event: Equatable {
        /// 开始打开服务器首页（冷启动、点「重连」）
        case start
        /// 开始打开服务器上的某个页面；`root`：是不是首页（不是的话缓存里没有时再试首页的缓存）
        case startAt(root: Bool)
        /// 页面开始显示（WKNavigationDelegate 的 didCommit）
        case committed
        case failed(OpenFailure)
        case timedOut
        case bootChecked(stuck: Bool)
        /// 盖着提示时探测到服务器能连上了
        case reachable
    }

    public private(set) var phase: Phase = .idle
    public private(set) var overlay = false
    /// 这次打开的是不是服务器首页
    private var openingRoot = true
    /// 这次打开的不是首页、还没试过首页的缓存
    private var rootCacheLeft = false

    public init() {}

    /// 盖着提示、又没有在加载时，壳才去探测服务器（平时不探测）。
    public var wantsProbe: Bool {
        guard overlay else { return false }
        switch phase {
        case .network(timed: true), .cache: return false
        default: return true
        }
    }

    public mutating func handle(_ event: Event) -> [Action] {
        switch (event, phase) {
        case (.start, _):
            return handle(.startAt(root: true))

        case (.startAt(let root), _):
            phase = .network(timed: true)
            openingRoot = root
            rootCacheLeft = !root
            return [.loadNetwork, .startTimer]

        case (.reachable, _):
            return wantsProbe ? handle(.startAt(root: openingRoot)) : []

        case (.committed, .network), (.committed, .cache):
            phase = .shown
            // 盖着提示时早点查，页面起来了就拿掉
            return [.cancelTimer, .checkBoot(after: overlay ? Self.bootRecheckDelay : Self.bootCheckDelay)]

        case (.timedOut, .network(timed: true)):
            phase = .cache(afterTimeout: true)
            return [.loadCache]

        // 用缓存加载失败就是缓存里没有。WebKit 这时报的是「取消」（NSURLErrorCancelled，模拟器上实测），
        // 所以这几条放在「取消不管」前面。打开的不是首页时先试首页的缓存。
        case (.failed, .cache) where rootCacheLeft:
            rootCacheLeft = false
            return [.loadCacheRoot]

        case (.failed, .cache(afterTimeout: false)):
            return leave()

        case (.failed, .cache(afterTimeout: true)):
            // 缓存里没有，但也没确定是没网（只是慢）：再联网一次、不计时，同时盖提示
            phase = .network(timed: false)
            overlay = true
            return [.loadNetwork, .showOverlay]

        case (.failed(.cancelled), _):
            return []

        case (.failed(.noNetwork), .network(timed: true)):
            phase = .cache(afterTimeout: false)
            return [.cancelTimer, .loadCache]

        case (.failed(.other), .network(timed: true)):
            return leave()

        case (.failed, .network(timed: false)):
            // 盖着提示的那次联网也失败了：留着提示，等探测到能连上再重开
            phase = .shown
            if overlay { return [] }
            overlay = true
            return [.showOverlay]

        case (.bootChecked(let stuck), .shown):
            if stuck {
                let show = overlay ? [] : [Action.showOverlay]
                overlay = true
                return show + [.checkBoot(after: Self.bootRecheckDelay)]
            }
            guard overlay else { return [] }
            overlay = false
            return [.hideOverlay]

        default:
            return []
        }
    }

    /// 点了「换服务器」或者打开失败回启动页。
    public mutating func leave() -> [Action] {
        phase = .idle
        let hide = overlay ? [Action.hideOverlay] : []
        overlay = false
        return [.cancelTimer] + hide + [.goToLauncher]
    }
}
