// 壳的原生接口（App/ShellBridge.swift）谁能调：按发消息的页面的来源（WKFrameInfo.securityOrigin）判断，
// 不只看是不是主页面（cowork-codeg#2299）。
// - 服务器列表（list/add/update/remove/open）：启动页，或者和某台已保存的服务器完全同源的页面
//   （网页设置里的「服务器」一节，cowork-codeg#1986）。
// - 搬旧列表（import）：只给启动页。
// - 记住的登录（setCredential/clearCredential/previousCredential）：参数里的地址是一台已保存的服务器，
//   而且调用的页面和它完全同源（协议、主机、端口）。

import Foundation

public enum BridgeOp: String, CaseIterable {
    case list, add, update, remove, open
    case importLegacy = "import"
    case setCredential, clearCredential, previousCredential
}

/// 把 WKSecurityOrigin 的三项拼成地址，好用 `sameOrigin` 比；`port` 是 0 时是协议的默认端口。
public func originURL(scheme: String, host: String, port: Int) -> URL? {
    var components = URLComponents()
    components.scheme = scheme
    components.host = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    if port != 0 { components.port = port }
    components.path = "/"
    return components.url
}

/// `caller`：发消息的页面的来源；`url`：消息里的 `url` 参数；`servers`：已保存的服务器地址。
public func bridgeAllows(
    _ op: BridgeOp,
    caller: URL?,
    url: String,
    servers: [String],
    launcher: URL = launcherURL
) -> Bool {
    guard let caller else { return false }
    let fromLauncher = sameOrigin(caller, launcher)
    switch op {
    case .importLegacy:
        return fromLauncher
    case .list, .add, .update, .remove, .open:
        return fromLauncher || servers.contains { URL(string: $0).map { sameOrigin($0, caller) } ?? false }
    case .setCredential, .clearCredential, .previousCredential:
        guard servers.contains(url), let target = URL(string: url) else { return false }
        return sameOrigin(target, caller)
    }
}
