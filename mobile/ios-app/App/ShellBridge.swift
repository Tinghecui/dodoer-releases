// 网页和壳之间的服务器列表接口（2026-12-01）：网页设置里的「服务器」一节（cowork-codeg#1986）
// 和本地启动页都经它读写列表、切换服务器。网页这样调：
//   window.webkit.messageHandlers.coteamShell.postMessage({op: "list"})  // 返回 Promise
// 请求和返回的格式写在 #1986 的「已定的决定」第 3 条；"import" 只给启动页搬旧数据用。
// 每台服务器记住的登录（setCredential / clearCredential / previousCredential、list 里的 account、add 带 token）
// 见 #2064 的「已定的决定」第 6 条。哪个页面能调哪个操作见 ShellCore/BridgeAccess.swift（#2299），不许的回 {ok: false, error: "forbidden"}。
import ShellCore
import UIKit
import WebKit

final class ShellBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "coteamShell"

    let servers: ServerList
    /// 网页视图现在的地址，用来认出正在用的是哪台
    var currentPage: () -> URL? = { nil }
    /// 切到一台服务器（壳记下、导航过去）
    var open: (URL) -> Void = { _ in }
    /// 记着的登录变了：壳重新生成页面加载前放令牌的脚本
    var credentialsChanged: () -> Void = {}

    init(servers: ServerList) {
        self.servers = servers
    }

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        // 只认主页面发来的：服务器页面里嵌的别的网页（iframe）不能改列表
        guard message.frameInfo.isMainFrame,
              let body = message.body as? [String: Any],
              let name = body["op"] as? String
        else { return replyHandler(nil, "bad request") }
        guard let op = BridgeOp(rawValue: name) else { return replyHandler(nil, "unknown op \(name)") }
        let string = { (key: String) in body[key] as? String ?? "" }
        // 再看是哪个页面发的：规则见 ShellCore/BridgeAccess.swift（cowork-codeg#2299）
        let origin = message.frameInfo.securityOrigin
        let caller = originURL(scheme: origin.protocol, host: origin.host, port: origin.port)
        guard bridgeAllows(op, caller: caller, url: string("url"), servers: servers.servers.map(\.url)) else {
            return replyHandler(["ok": false, "error": "forbidden"], nil)
        }

        switch op {
        case .list:
            replyHandler([
                "servers": servers.servers.map {
                    ["url": $0.url, "name": $0.name, "account": $0.account as Any]
                },
                "current": servers.server(matching: currentPage()) as Any,
                "last": servers.last as Any,
            ], nil)
        case .add:
            replyHandler(Self.reply(servers.add(string("url"), name: string("name"), token: string("token"))), nil)
            if !string("token").isEmpty { credentialsChanged() }
        case .update:
            replyHandler(Self.reply(servers.update(string("url"), newInput: string("newUrl"), name: string("name"))), nil)
            credentialsChanged()
        case .remove:
            let current = servers.server(matching: currentPage())
            replyHandler(Self.reply(servers.remove(string("url"), current: current)), nil)
            credentialsChanged()
        case .setCredential:
            replyHandler(
                Self.reply(servers.setCredential(string("url"), token: string("token"), account: string("account"))),
                nil
            )
            credentialsChanged()
        case .clearCredential:
            replyHandler(Self.reply(servers.clearCredential(string("url"))), nil)
            credentialsChanged()
        case .previousCredential:
            replyHandler(["token": servers.previousCredential(string("url")) as Any], nil)
        case .open:
            let url = string("url")
            guard servers.servers.contains(where: { $0.url == url }), let target = URL(string: url) else {
                return replyHandler(["ok": false, "error": ServerListError.notFound.rawValue], nil)
            }
            replyHandler(["ok": true], nil)
            servers.remember(url)
            // 先回复再跳：网页拿到 ok 以后页面才换掉
            DispatchQueue.main.async { self.open(target) }
        case .importLegacy:
            servers.importLegacy(
                urls: body["servers"] as? [String] ?? [],
                names: body["names"] as? [String: String] ?? [:],
                last: body["last"] as? String
            )
            replyHandler(["ok": true], nil)
        }
    }

    private static func reply(_ result: Result<Void, ServerListError>) -> [String: Any] {
        switch result {
        case .success: return ["ok": true]
        case .failure(let error): return ["ok": false, "error": error.rawValue]
        }
    }

    private static func reply(_ result: Result<String, ServerListError>) -> [String: Any] {
        switch result {
        case .success(let url): return ["ok": true, "url": url]
        case .failure(let error): return ["ok": false, "error": error.rawValue]
        }
    }
}
