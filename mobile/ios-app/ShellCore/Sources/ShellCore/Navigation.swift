// 壳的导航规则：网页视图每次要去一个地址之前，决定照常加载、回启动页、交给系统浏览器还是拦下。
// 规则是纯函数 `decide`，状态（当前打开的是哪个服务器）由 `Navigator` 记着。
// 从 Tauri 壳的 mobile/ios-shell/src/navigation.rs 照搬过来，测试也一条条搬了。

import Foundation

/// 每个页面加载前注入的壳标记，网页界面据此按「iOS 壳里的网页版」运行
/// （和 `src/lib/transport/detect.ts` 读的标记一致）。
public let shellMarkerScript = #"window.__CODEG_SHELL__ = "ios";"#

/// 本地启动页的地址。沿用 Tauri 壳的 `tauri://localhost/`：同一个应用编号下网页数据按来源存，
/// 换了地址，启动页 localStorage 里已经存的服务器列表就读不到了。
public let launcherURL = URL(string: "tauri://localhost/")!

/// 服务器网页里「切换服务器」要去的固定地址。从服务器的 https 页面不能直接跳本地协议，
/// 所以去这个地址，由壳拦下来、换成本地启动页。`.invalid` 是保留顶级域名，永远解析不到，
/// 万一没被拦住也不会真的发出请求。
public let returnToLauncherURL = URL(string: "https://coteam-shell.invalid/launcher")!

/// 一次导航怎么处理。
public enum Navigation: Equatable {
    /// 去本地启动页：照常加载，并忘掉当前服务器。
    case launcher
    /// 从启动页选了一个服务器：照常加载，记住它的来源。
    case openServer
    /// 当前服务器同源的地址、兄弟站点，或者 about:/blob:/data: 这类页面内部的地址：照常加载。
    case load
    /// 去「回启动页」地址：拦下，改成导航到本地启动页。
    case returnToLauncher
    /// 别的网站的 http/https 链接：拦下，交给系统浏览器。
    case openExternal
    /// 别的协议：拦下，什么也不做。
    case block

    /// 这次导航要不要在壳的网页视图里照常进行。
    public var proceeds: Bool {
        switch self {
        case .launcher, .openServer, .load: return true
        case .returnToLauncher, .openExternal, .block: return false
        }
    }
}

private func scheme(_ url: URL) -> String {
    url.scheme?.lowercased() ?? ""
}

/// 主机名，小写；IPv6 不带方括号。
private func host(_ url: URL) -> String? {
    guard let host = URLComponents(url: url, resolvingAgainstBaseURL: false)?.host,
          !host.isEmpty
    else { return nil }
    return host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
}

private func portOrDefault(_ url: URL) -> Int? {
    if let port = url.port { return port }
    switch scheme(url) {
    case "http", "ws": return 80
    case "https", "wss": return 443
    default: return nil
    }
}

/// 是域名（不是 IP 地址）时返回它，对应 Rust `Url::domain()`。
private func domain(_ url: URL) -> String? {
    guard let host = host(url) else { return nil }
    if host.contains(":") { return nil }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    if labels.count == 4, labels.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }) {
        return nil
    }
    return host
}

/// 两个地址是不是同源：协议、主机、端口都一样。
public func sameOrigin(_ a: URL, _ b: URL) -> Bool {
    scheme(a) == scheme(b) && host(a) == host(b) && portOrDefault(a) == portOrDefault(b)
}

/// 目标是不是当前服务器的「兄弟站点」：目标是 https，主机名 = 一段 + 「当前服务器主机名去掉第一段后的部分」，
/// 而且这部分至少有两段。比如服务器是 `alice.team.example.org` 时放行 `portal.team.example.org`
/// （门户登录页），不放行 `a.b.team.example.org`、`xteam.example.org`；服务器只有两段（`example.com`）
/// 时上级只剩 `com`，什么都不放行。IP 地址和 `localhost` 不算。端口不比。
public func sameSite(_ target: URL, server: URL) -> Bool {
    guard scheme(target) == "https",
          let targetHost = domain(target),
          let serverHost = domain(server),
          let dot = serverHost.firstIndex(of: ".")
    else { return false }
    let parent = serverHost[serverHost.index(after: dot)...]
    // 上级至少两段，不然会放行整个顶级域名下的站点
    guard parent.contains("."), targetHost.hasSuffix("." + parent) else { return false }
    let label = targetHost.dropLast(parent.count + 1)
    return !label.isEmpty && !label.contains(".")
}

private func isReturnToLauncher(_ target: URL) -> Bool {
    guard sameOrigin(target, returnToLauncherURL) else { return false }
    var path = target.path
    while path.hasSuffix("/") { path.removeLast() }
    return path == returnToLauncherURL.path
}

/// 导航规则。`launcher` 是本地启动页的地址，`currentServer` 是现在打开着的服务器（在启动页上时是 nil）。
public func decide(_ target: URL, launcher: URL = launcherURL, currentServer: URL?) -> Navigation {
    if isReturnToLauncher(target) { return .returnToLauncher }
    if sameOrigin(target, launcher) { return .launcher }
    switch scheme(target) {
    case "http", "https":
        // 在启动页上去 http/https 地址，就是选了这个服务器
        guard let server = currentServer else { return .openServer }
        return sameOrigin(target, server) || sameSite(target, server: server) ? .load : .openExternal
    case "about", "blob", "data":
        return .load
    default:
        return .block
    }
}

/// 记着当前打开的是哪个服务器，按 `decide` 的结果更新。只在主线程用。
public final class Navigator {
    public let launcher: URL
    public private(set) var currentServer: URL?

    public init(launcher: URL = launcherURL) {
        self.launcher = launcher
    }

    /// 处理一次导航：算出怎么处理，顺带更新当前服务器。
    public func handle(_ target: URL) -> Navigation {
        let decision = decide(target, launcher: launcher, currentServer: currentServer)
        switch decision {
        case .launcher, .returnToLauncher: currentServer = nil
        case .openServer: currentServer = target
        default: break
        }
        return decision
    }

    /// 只看规则、不改状态：给「新窗口」请求用，它不在当前页面里导航。
    public func peek(_ target: URL) -> Navigation {
        decide(target, launcher: launcher, currentServer: currentServer)
    }
}
