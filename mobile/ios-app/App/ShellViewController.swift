// 全屏网页视图和它的导航规则（规则本身在 ShellCore）。
import ShellCore
import UIKit
import WebKit

final class ShellViewController: UIViewController {
    private let navigator = Navigator()
    private var webView: WKWebView!
    /// 已保存的服务器（2026-12-01 起存在应用里，见 ShellCore/ServerList.swift）
    private let servers = ServerList(storage: UserDefaults.standard, secrets: Keychain())
    private lazy var bridge = ShellBridge(servers: servers)
    /// 壳自己发起的「打开某台服务器」那次导航：它连不上时回启动页，让人换一台或改地址
    private var serverOpening: WKNavigation?

    // 状态栏隐藏（Info.plist 也写了）：它占的那一条算进安全区，页面要整条让开（用户 2026-11-30 定）
    override var prefersStatusBarHidden: Bool { true }

    override func loadView() {
        let config = WKWebViewConfiguration()
        let launcherDir = Bundle.main.url(forResource: "launcher", withExtension: nil)!
        config.setURLSchemeHandler(LauncherSchemeHandler(root: launcherDir), forURLScheme: launcherURL.scheme!)
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: ShellBridge.name)
        installUserScripts(config.userContentController)
        config.allowsInlineMediaPlayback = true
        // 页面异步调 window.open（比如等完接口再开外链）也要走到 createWebViewWith，不被当成弹窗拦掉
        config.preferences.javaScriptCanOpenWindowsAutomatically = true

        #if DEBUG
        KeyboardDiag.shared.install(on: config)
        #endif
        let webView = ShellWebView(frame: .zero, configuration: config)
        #if DEBUG
        KeyboardDiag.shared.webView = webView
        #endif
        webView.navigationDelegate = self
        webView.uiDelegate = self
        // 铺满整个屏幕，安全区由网页自己用 env(safe-area-inset-*) 让开（给网页的值在 ShellWebView 里调过）
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        #if DEBUG
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        #endif
        webView.removeInputAccessoryView()
        self.webView = webView
        view = webView
        bridge.currentPage = { [weak webView] in webView?.url }
        bridge.open = { [weak self] url in self?.openServer(url) }
        bridge.credentialsChanged = { [weak self] in
            guard let self, let controller = self.webView?.configuration.userContentController else { return }
            self.installUserScripts(controller)
        }
    }

    /// 页面加载前后注入的脚本。记着的登录变了要整套重装（WKUserContentController 只能全删），下次加载页面起生效。
    private func installUserScripts(_ controller: WKUserContentController) {
        controller.removeAllUserScripts()
        let start: [String] = [shellMarkerScript, serversMarkerScript, credentialsMarkerScript, fileInputScript, drawerTapScript]
        for source in start {
            controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        // 令牌表放在壳自己的隔离环境里跑：页面脚本拿不到别的服务器的令牌
        controller.addUserScript(WKUserScript(
            source: credentialScript(servers.credentialsByOrigin()),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true,
            in: .defaultClient
        ))
        var end = [noPageScrollScript, noZoomScript, ShellWebView.cornerScript]
        #if DEBUG
        end.append(KeyboardDiag.script)
        #endif
        for source in end {
            controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
    }

    // 有上次打开的服务器就直接打开它，不经过启动页；一台都没有（第一次用）才去启动页添加。
    // 升级前的列表还在启动页的 localStorage 里时，应用里是空的，也去启动页：它把旧列表搬过来再打开上次那台。
    override func viewDidLoad() {
        super.viewDidLoad()
        if let last = servers.last, let url = URL(string: last) {
            openServer(url)
        } else {
            webView.load(URLRequest(url: navigator.launcher))
        }
    }

    private func openServer(_ url: URL) {
        navigator.switchTo(url)
        serverOpening = webView.load(URLRequest(url: url))
    }

    private func goToLauncher() {
        _ = navigator.handle(navigator.launcher)
        webView.load(URLRequest(url: navigator.launcher))
    }

    private func openExternal(_ url: URL) {
        UIApplication.shared.open(url)
    }

    private func present(alert: UIAlertController, orElse fallback: @escaping () -> Void) {
        // 页面已经不在前台（比如切走了）时弹不出来，直接按取消处理，不然网页的 confirm() 一直等着
        guard view.window != nil, presentedViewController == nil else {
            fallback()
            return
        }
        present(alert, animated: true)
    }
}

extension ShellViewController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = action.request.url else {
            decisionHandler(.cancel)
            return
        }
        // 网页里的 iframe 不改当前服务器，只拦掉不认识的协议
        if let frame = action.targetFrame, !frame.isMainFrame {
            let allowed: Set<String> = ["http", "https", "about", "blob", "data", launcherURL.scheme!]
            decisionHandler(allowed.contains(url.scheme?.lowercased() ?? "") ? .allow : .cancel)
            return
        }
        let decision = navigator.handle(url)
        switch decision {
        case .returnToLauncher:
            // 等这次被拦下以后再去启动页
            DispatchQueue.main.async { self.goToLauncher() }
        case .openExternal:
            openExternal(url)
        default:
            break
        }
        decisionHandler(decision.proceeds ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if navigation == serverOpening { serverOpening = nil }
    }

    // 壳打开的服务器连不上（地址错了、服务器停了、没网）：回启动页，带上连不上的是哪台，
    // 不然页面停在空白，设置在服务器的网页里，也进不去换服务器。用户自己在网页里点的链接失败不管。
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard navigation == serverOpening else { return }
        serverOpening = nil
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain, nsError.code == NSURLErrorCancelled { return }
        let failed = (nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL).flatMap { servers.server(matching: $0) }
        var components = URLComponents(url: navigator.launcher, resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "unreachable", value: failed ?? "")]
        _ = navigator.handle(navigator.launcher)
        webView.load(URLRequest(url: components.url!))
    }

    // 网页内容进程被系统杀掉（内存紧张、长时间在后台）时页面会变白：重新加载
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }
}

extension ShellViewController: WKUIDelegate {
    // target="_blank"、window.open：别的网站交给系统浏览器，自己服务器的地址在当前页面打开。
    // 壳只有一个网页视图，不开新窗口。
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for action: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        switch navigator.peek(url) {
        case .openExternal:
            openExternal(url)
        case .returnToLauncher:
            goToLauncher()
        case .load, .launcher, .openServer:
            if url.scheme?.lowercased() != "about" {
                webView.load(URLRequest(url: url))
            }
        case .block:
            break
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        present(alert: alert, orElse: completionHandler)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        present(alert: alert) { completionHandler(false) }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { [weak alert] _ in
            completionHandler(alert?.textFields?.first?.text)
        })
        present(alert: alert) { completionHandler(nil) }
    }
}
