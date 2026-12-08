// 全屏网页视图和它的导航规则（规则本身在 ShellCore）。
import Network
import ShellCore
import UIKit
import WebKit

final class ShellViewController: UIViewController {
    private let navigator = Navigator()
    private var webView: WKWebView!
    /// 建网页视图用的设置（换新网页视图时还用它，见 replaceWebView）
    private var webConfig: WKWebViewConfiguration!
    /// 已保存的服务器（2026-12-01 起存在应用里，见 ShellCore/ServerList.swift）
    private let servers = ServerList(storage: UserDefaults.standard, secrets: Keychain())
    private lazy var bridge = ShellBridge(servers: servers)
    /// 壳自己发起的「打开某台服务器」那次导航（联网或用缓存）：它的结果交给 `flow`
    private var serverOpening: WKNavigation?
    /// 打开服务器的步骤：没网或没回音时用缓存、卡在加载画面时盖提示（cowork-codeg#2162，ShellCore/OpenFlow.swift）
    private var flow = OpenFlow()
    /// 正在打开（或已经打开）的那台服务器的地址
    private var opening: URL?
    private var openTimer: DispatchWorkItem?
    private var bootCheck: DispatchWorkItem?
    private var overlay: UnreachableOverlay?
    /// 盖着提示时：每 10 秒、网络变化、回到前台探测一次服务器
    private var probeTimer: Timer?
    private var probing = false
    private let pathMonitor = NWPathMonitor()
    /// 正在下载的文件存到哪（ShellCore/Downloads.swift）
    private var downloadFiles: [ObjectIdentifier: URL] = [:]
    private lazy var probeSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 5
        config.timeoutIntervalForResource = 5
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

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
        webConfig = config
        let webView = makeWebView()
        self.webView = webView
        view = webView
        bridge.currentPage = { [weak self] in self?.webView?.url }
        bridge.open = { [weak self] url in self?.openServer(url) }
        bridge.credentialsChanged = { [weak self] in
            guard let self, let controller = self.webView?.configuration.userContentController else { return }
            self.installUserScripts(controller)
        }
    }

    private func makeWebView() -> WKWebView {
        let webView = ShellWebView(frame: .zero, configuration: webConfig)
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
        return webView
    }

    /// 网页进程卡死（OpenFlow.PageCheck.hung）时换一个新的网页视图，新视图有自己的网页进程。
    /// 盖着的「连不上」提示挪到新视图上，旧视图停掉、不再回调。
    private func replaceWebView() {
        let old = webView!
        old.navigationDelegate = nil
        old.uiDelegate = nil
        old.stopLoading()
        let fresh = makeWebView()
        fresh.frame = old.frame
        fresh.autoresizingMask = old.autoresizingMask
        old.superview?.insertSubview(fresh, aboveSubview: old)
        old.removeFromSuperview()
        webView = fresh
        view = fresh
        if let overlay { fresh.addSubview(overlay) }
        serverOpening = nil
    }

    /// 页面加载前后注入的脚本。记着的登录变了要整套重装（WKUserContentController 只能全删），下次加载页面起生效。
    private func installUserScripts(_ controller: WKUserContentController) {
        controller.removeAllUserScripts()
        let start: [String] = [shellMarkerScript, serversMarkerScript, credentialsMarkerScript, fileInputScript, drawerTapScript, tapRescueScript]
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
        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            DispatchQueue.main.async { self?.probe() }
        }
        pathMonitor.start(queue: .global(qos: .utility))
        NotificationCenter.default.addObserver(
            self, selector: #selector(willEnterForeground),
            name: UIApplication.willEnterForegroundNotification, object: nil
        )
        NotificationCenter.default.addObserver(
            self, selector: #selector(didBecomeActive),
            name: UIApplication.didBecomeActiveNotification, object: nil
        )
        if let last = servers.last, let url = URL(string: last) {
            openServer(url)
        } else {
            webView.load(URLRequest(url: navigator.launcher))
        }
    }

    private func openServer(_ url: URL) {
        navigator.switchTo(url)
        opening = url
        run(flow.handle(.startAt(root: rootURL(of: url) == url)))
    }

    /// 已保存的服务器里 `page` 所在那台的首页地址（用缓存兜底时，首页一般在缓存里）
    private func rootURL(of page: URL) -> URL? {
        servers.server(matching: page).flatMap { URL(string: $0) }
    }

    /// 网页进程没了或卡死以后重开：服务器上的页面按打开服务器的步骤重开（没网时用缓存、连不上盖提示），
    /// 启动页直接重新加载。卡死的先换一个新的网页视图（同一个视图再加载还是交给卡住的进程）。
    private func reopenCurrentPage(after check: OpenFlow.PageCheck = .dead) {
        let page = webView.url ?? opening
        if check == .hung { replaceWebView() }
        if let page, servers.server(matching: page) != nil {
            openServer(page)
        } else {
            goToLauncher()
        }
    }

    /// 问网页一句「还停在加载画面上吗」：报网页进程已终止算没了，3 秒没回话算卡死
    private func checkPage(_ done: @escaping (OpenFlow.PageCheck) -> Void) {
        var answered = false
        let timeout = DispatchWorkItem {
            guard !answered else { return }
            answered = true
            done(OpenFlow.pageCheck(reply: nil, processGone: false))
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + OpenFlow.pageReplyTimeout, execute: timeout)
        webView.evaluateJavaScript(OpenFlow.bootStuckScript) { result, error in
            guard !answered else { return }
            answered = true
            timeout.cancel()
            let gone = (error as? WKError)?.code == .webContentProcessTerminated
            // 别的错（页面脚本报错之类）不算卡住，和以前一样
            done(OpenFlow.pageCheck(reply: error == nil ? result as? Bool == true : false, processGone: gone))
        }
    }

    private func run(_ actions: [OpenFlow.Action]) {
        #if DEBUG
        NSLog("[OpenFlow] phase=%@ overlay=%d actions=%@", "\(flow.phase)", flow.overlay ? 1 : 0, "\(actions)")
        #endif
        for action in actions {
            switch action {
            case .loadNetwork:
                guard let opening else { continue }
                serverOpening = webView.load(URLRequest(url: opening))
            case .loadCache:
                // 只用网页视图自己存的副本、不联网；地址不变，网页按 #2161 进离线模式
                guard let opening else { continue }
                serverOpening = webView.load(URLRequest(url: opening, cachePolicy: .returnCacheDataDontLoad))
            case .loadCacheRoot:
                guard let root = opening.flatMap(rootURL(of:)) else { continue }
                serverOpening = webView.load(URLRequest(url: root, cachePolicy: .returnCacheDataDontLoad))
            case .startTimer:
                openTimer?.cancel()
                let item = DispatchWorkItem { [weak self] in
                    guard let self else { return }
                    self.run(self.flow.handle(.timedOut))
                }
                openTimer = item
                DispatchQueue.main.asyncAfter(deadline: .now() + OpenFlow.networkTimeout, execute: item)
            case .cancelTimer:
                openTimer?.cancel()
                openTimer = nil
            case .checkBoot(let delay):
                bootCheck?.cancel()
                let item = DispatchWorkItem { [weak self] in
                    self?.checkPage { check in
                        guard let self else { return }
                        switch check {
                        case .dead, .hung: self.reopenCurrentPage(after: check)
                        case .fine, .stuck: self.run(self.flow.handle(.bootChecked(stuck: check == .stuck)))
                        }
                    }
                }
                bootCheck = item
                DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
            case .showOverlay:
                showOverlay()
            case .hideOverlay:
                hideOverlay()
            case .goToLauncher:
                let failed = opening.flatMap { servers.server(matching: $0) }
                goToLauncher(unreachable: failed ?? "")
            }
        }
        overlay?.busy = probing || !flow.wantsProbe
    }

    private func showOverlay() {
        guard overlay == nil else { return }
        let overlay = UnreachableOverlay(frame: view.bounds)
        overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        let server = opening.flatMap { servers.server(matching: $0) }
        let name = servers.servers.first { $0.url == server }?.name ?? ""
        overlay.show(server: name.isEmpty ? (opening?.host ?? server ?? "") : name)
        overlay.onRetry = { [weak self] in
            guard let self, let opening = self.opening else { return }
            self.openServer(opening)
        }
        overlay.onSwitchServer = { [weak self] in
            guard let self else { return }
            self.run(self.flow.leave())
        }
        view.addSubview(overlay)
        self.overlay = overlay
        probeTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in self?.probe() }
    }

    private func hideOverlay() {
        overlay?.removeFromSuperview()
        overlay = nil
        probeTimer?.invalidate()
        probeTimer = nil
    }

    /// 盖着提示、又没在加载时，看服务器能不能连上：收到任何 HTTP 回应（包括要登录的）就算能。
    private func probe() {
        guard flow.wantsProbe, !probing, let opening else { return }
        probing = true
        overlay?.busy = true
        var request = URLRequest(url: opening, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "HEAD"
        probeSession.dataTask(with: request) { [weak self] _, response, _ in
            DispatchQueue.main.async {
                guard let self else { return }
                self.probing = false
                if response is HTTPURLResponse, self.opening == opening {
                    self.run(self.flow.handle(.reachable))
                } else {
                    self.overlay?.busy = !self.flow.wantsProbe
                }
            }
        }.resume()
    }

    @objc private func willEnterForeground() {
        probe()
    }

    // 从别的应用切回来（2026-12-05 用户：Tailscale 关着时从别的 App 切回来就黑屏，打开 Tailscale 也不好，
    // 只能划掉重开）：在后台时系统可能把网页进程收回或冻住，又不一定通知 webViewWebContentProcessDidTerminate，
    // 回来时网页那层是空的。所以每次回到前台都问网页一句：没了就重开，停在加载画面上就盖提示、开始探测。
    // 正在打开服务器时不管（那一串步骤自己有计时）。
    @objc private func didBecomeActive() {
        switch flow.phase {
        case .network, .cache: return
        case .idle, .shown: break
        }
        checkPage { [weak self] check in
            guard let self else { return }
            switch check {
            case .fine: break
            case .dead, .hung: self.reopenCurrentPage(after: check)
            case .stuck: self.run(self.flow.handle(.bootChecked(stuck: true)))
            }
        }
    }

    private func goToLauncher(unreachable: String) {
        var components = URLComponents(url: navigator.launcher, resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "unreachable", value: unreachable)]
        _ = navigator.handle(navigator.launcher)
        webView.load(URLRequest(url: components.url!))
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
        // 带 download 属性的链接（多半是 blob 地址）：存下来，不在页面里打开。
        // 以前这里按普通导航放行，整个窗口跳到那张图片上，什么也没存（2026-12-05 用户录屏）
        if action.shouldPerformDownload {
            #if DEBUG
            NSLog("[Download] action %@", url.absoluteString)
            #endif
            decisionHandler(.download)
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

    // 服务器回「附件」（工作区文件、备份的下载票）或者显示不了的类型：存下来
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Disposition")
        let download = responseIsDownload(contentDisposition: disposition, canShowMIMEType: navigationResponse.canShowMIMEType)
        #if DEBUG
        if download { NSLog("[Download] response %@", navigationResponse.response.url?.absoluteString ?? "") }
        #endif
        decisionHandler(download ? .download : .allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard navigation == serverOpening else { return }
        serverOpening = nil
        run(flow.handle(.committed))
    }

    // 壳打开的服务器加载失败：没网类的先用缓存，地址错了、服务器停了这类回启动页，带上连不上的是哪台，
    // 不然页面停在空白，设置在服务器的网页里，也进不去换服务器（OpenFlow 里定）。用户自己在网页里点的链接失败不管。
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard navigation == serverOpening else { return }
        serverOpening = nil
        let nsError = error as NSError
        #if DEBUG
        NSLog("[OpenFlow] failed %@ %d", nsError.domain, nsError.code)
        #endif
        run(flow.handle(.failed(OpenFailure.classify(domain: nsError.domain, code: nsError.code))))
    }

    // 网页内容进程被系统杀掉（内存紧张、长时间在后台）时页面会变白：在服务器上的按打开服务器的步骤重开
    // （没网时用缓存），在启动页上直接重新加载
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        reopenCurrentPage()
    }
}

// 下载：存进临时目录，存完弹系统的分享面板（存到「文件」、隔空投送、用别的应用打开），面板关掉就删临时文件
extension ShellViewController: WKDownloadDelegate {
    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("downloads", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        } catch {
            completionHandler(nil)
            return
        }
        let file = dir.appendingPathComponent(safeDownloadName(suggestedFilename))
        downloadFiles[ObjectIdentifier(download)] = file
        completionHandler(file)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloadFiles.removeValue(forKey: ObjectIdentifier(download)) else { return }
        #if DEBUG
        NSLog("[Download] finished %@", file.path)
        #endif
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, _, _, _ in
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
        // iPad 上分享面板是浮层，要有个位置
        sheet.popoverPresentationController?.sourceView = view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 0, height: 0)
        sheet.popoverPresentationController?.permittedArrowDirections = []
        topPresenter.present(sheet, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        #if DEBUG
        NSLog("[Download] failed %@", "\(error)")
        #endif
        if let file = downloadFiles.removeValue(forKey: ObjectIdentifier(download)) {
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
        let alert = UIAlertController(title: "下载失败", message: error.localizedDescription, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "好", style: .default))
        topPresenter.present(alert, animated: true)
    }

    /// 最上面的那个界面（网页弹着对话框时也能接着弹）
    private var topPresenter: UIViewController {
        var top: UIViewController = self
        while let presented = top.presentedViewController { top = presented }
        return top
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
