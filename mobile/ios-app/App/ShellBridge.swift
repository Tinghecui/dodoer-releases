// 网页和壳之间的服务器列表接口（2026-12-01）：网页设置里的「服务器」一节（cowork-codeg#1986）
// 和本地启动页都经它读写列表、切换服务器。网页这样调：
//   window.webkit.messageHandlers.coteamShell.postMessage({op: "list"})  // 返回 Promise
// 请求和返回的格式写在 #1986 的「已定的决定」第 3 条；"import" 只给启动页搬旧数据用。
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
              let op = body["op"] as? String
        else { return replyHandler(nil, "bad request") }
        let string = { (key: String) in body[key] as? String ?? "" }

        switch op {
        case "list":
            replyHandler([
                "servers": servers.servers.map { ["url": $0.url, "name": $0.name] },
                "current": servers.server(matching: currentPage()) as Any,
                "last": servers.last as Any,
            ], nil)
        case "add":
            replyHandler(Self.reply(servers.add(string("url"), name: string("name"))), nil)
        case "update":
            replyHandler(Self.reply(servers.update(string("url"), newInput: string("newUrl"), name: string("name"))), nil)
        case "remove":
            let current = servers.server(matching: currentPage())
            switch servers.remove(string("url"), current: current) {
            case .success: replyHandler(["ok": true], nil)
            case .failure(let error): replyHandler(["ok": false, "error": error.rawValue], nil)
            }
        case "open":
            let url = string("url")
            guard servers.servers.contains(where: { $0.url == url }), let target = URL(string: url) else {
                return replyHandler(["ok": false, "error": ServerListError.notFound.rawValue], nil)
            }
            replyHandler(["ok": true], nil)
            servers.remember(url)
            // 先回复再跳：网页拿到 ok 以后页面才换掉
            DispatchQueue.main.async { self.open(target) }
        case "import":
            servers.importLegacy(
                urls: body["servers"] as? [String] ?? [],
                names: body["names"] as? [String: String] ?? [:],
                last: body["last"] as? String
            )
            replyHandler(["ok": true], nil)
        default:
            replyHandler(nil, "unknown op \(op)")
        }
    }

    private static func reply(_ result: Result<String, ServerListError>) -> [String: Any] {
        switch result {
        case .success(let url): return ["ok": true, "url": url]
        case .failure(let error): return ["ok": false, "error": error.rawValue]
        }
    }
}
