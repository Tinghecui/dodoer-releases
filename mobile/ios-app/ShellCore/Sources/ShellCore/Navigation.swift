// 壳的导航规则：网页视图每次要去一个地址之前，决定照常加载、回启动页、交给系统浏览器还是拦下。
// 规则是纯函数 `decide`，状态（当前打开的是哪个服务器）由 `Navigator` 记着。
// 从 Tauri 壳的 mobile/ios-shell/src/navigation.rs 照搬过来，测试也一条条搬了。

import Foundation

/// 每个页面加载前注入的壳标记，网页界面据此按「iOS 壳里的网页版」运行
/// （和 `src/lib/transport/detect.ts` 读的标记一致）。
public let shellMarkerScript = #"window.__CODEG_SHELL__ = "ios";"#

/// 每个页面加载前注入：告诉网页这个壳有服务器列表的接口（`coteamShell` 消息，见 App/ShellBridge.swift），
/// 网页设置里的「服务器」一节据此显示（cowork-codeg#1986）。旧版壳没有这个标记，网页照旧回启动页换服务器。
public let serversMarkerScript = "window.__CODEG_SHELL_SERVERS__ = 1;"

/// 每个页面加载后注入：把页面缩放锁在 1 倍。iOS 在字号小于 16px 的输入框获得焦点时会自动放大整页
/// （网页界面的输入框是 14px，放大到 1.14 倍），放大后整页往左上偏、边上被切掉、键盘上面空出黑块，
/// 点的位置也对不上（2026-11-30 真机诊断记录）；双指捏合也会把页面缩到 0.8 倍。工作台按桌面应用的样子排版，
/// 不需要缩放。网页自己改了 viewport（Next.js 换页时会重写 head）也再补上。
public let noZoomScript = """
(function () {
  var LOCK = "minimum-scale=1, maximum-scale=1, user-scalable=no"
  function fix() {
    var head = document.head
    if (!head) return
    // 页面里可能不止一个 viewport（WebKit 用最后一个），每个都补上
    var metas = head.querySelectorAll('meta[name="viewport"]')
    if (metas.length === 0) {
      var meta = document.createElement("meta")
      meta.name = "viewport"
      meta.content = "width=device-width, initial-scale=1, viewport-fit=cover"
      head.appendChild(meta)
      metas = [meta]
    }
    for (var i = 0; i < metas.length; i++) {
      var content = metas[i].getAttribute("content") || ""
      if (content.indexOf(LOCK) !== -1) continue
      content = content.replace(/,?\\s*(minimum-scale|maximum-scale|user-scalable)=[^,]*/g, "")
      metas[i].setAttribute("content", content + (content ? ", " : "") + LOCK)
    }
  }
  fix()
  new MutationObserver(fix).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["content"] })
})();
"""

/// 每个页面加载前注入：网页用一个没挂到页面上的 `<input type="file">` 打开选择器时，先把它挂到页面上
/// （看不见），选完或取消再拿下来。没挂上的元素在 iOS 打开相册、相机期间可能被回收，选完点勾以后
/// change 事件没人收，附件不出现（2026-11-30 用户遇到；网页界面 use-composer-attachments.ts 就是这样建的）。
public let fileInputScript = """
(function () {
  var click = HTMLInputElement.prototype.click
  HTMLInputElement.prototype.click = function () {
    var input = this
    if (input.type === "file" && !input.isConnected && document.body) {
      input.style.display = "none"
      document.body.appendChild(input)
      var done = function () {
        input.removeEventListener("change", done)
        input.removeEventListener("cancel", done)
        setTimeout(function () { if (input.parentNode) input.parentNode.removeChild(input) }, 0)
      }
      input.addEventListener("change", done)
      input.addEventListener("cancel", done)
    }
    return click.apply(this, arguments)
  }
})();
"""

/// 每个页面加载后注入：页面本身不滚（工作台是一个铺满屏幕的固定容器，内容在里面各自滚）时，
/// 把整页的滚动位置钉在 0。键盘弹起时 iOS 会把整页往下滚、让输入框露出来（真机记录里滚到 499px），
/// 网页又按可见区域的偏移（visualViewport.offsetTop）把容器往下挪一次，两次叠在一起：
/// 大屏横着时输入框飘到上面、侧栏底部那条停在中间、键盘上面空出黑块（2026-11-30）。
/// 页面自己比屏幕高（比如服务器很多的启动页）时不管。
public let noPageScrollScript = """
(function () {
  var base = 0
  var width = 0
  function remember() {
    // 同一个方向下见过的最高窗口高度（键盘收起时的高度）；转屏、展开折叠屏后重新算
    if (innerWidth !== width) { width = innerWidth; base = 0 }
    if (innerHeight > base) base = innerHeight
  }
  function pin() {
    remember()
    if (!scrollX && !scrollY) return
    var body = document.body
    if (body && body.scrollHeight <= base + 1) window.scrollTo(0, 0)
  }
  remember()
  addEventListener("scroll", pin, { passive: true })
  addEventListener("resize", pin)
  if (window.visualViewport) {
    visualViewport.addEventListener("scroll", pin)
    visualViewport.addEventListener("resize", pin)
  }
})();
"""

/// 每个页面加载前注入：抽屉（手机布局的侧栏这类）里的按钮，手指按下时标上 `data-base-ui-swipe-ignore`。
/// Base UI 1.7 的抽屉为了「划一下关掉」，在不能滚动的地方第一个 touchmove 就 preventDefault，
/// 手指抖不到一个像素也算；iOS 见到 touchmove 被拦就不发 click，抽屉顶上的图标、「新建会话」「调度员」
/// 时灵时不灵（2026-12-01 真机点击记录确认，列表里的行能滚、不受影响）。标了这个属性，Base UI 就不在按钮上
/// 开始滑动；空白处和列表上照样能划着关。网页自己修好以后（cowork-codeg#1984）删掉。
public let drawerTapScript = """
(function () {
  var CONTROLS = "button,a,[role=button],[role=menuitem],[role=tab],[role=switch],[role=checkbox]"
  addEventListener("touchstart", function (e) {
    var el = e.target && e.target.closest && e.target.closest(CONTROLS)
    if (el && el.closest("[role=dialog]") && !el.hasAttribute("data-base-ui-swipe-ignore")) {
      el.setAttribute("data-base-ui-swipe-ignore", "")
    }
  }, { capture: true, passive: true })
  // 弹出菜单（Radix DropdownMenu）开着时，react-remove-scroll 在 document 上对菜单里每个 touchmove 都
  // preventDefault（菜单不能滚），手指一点点抖动 iOS 就不补 click，菜单项点不动（「附加本地文件」）。
  // 手指没真正移动（10px 以内）的 touchmove 在 window 捕获阶段就不往下传，它收不到也就不会拦。
  var startX = 0, startY = 0
  addEventListener("touchstart", function (e) {
    var t = e.touches[0]
    if (t) { startX = t.clientX; startY = t.clientY }
  }, { capture: true, passive: true })
  addEventListener("touchmove", function (e) {
    var t = e.touches[0]
    if (!t || e.touches.length > 1) return
    if (Math.abs(t.clientX - startX) > 10 || Math.abs(t.clientY - startY) > 10) return
    if (e.target && e.target.closest && e.target.closest("[role=menu]")) e.stopPropagation()
  }, { capture: true, passive: true })
})();
"""

/// 每个页面加载前注入：手指没动、抬起 150ms 还没等到 click 的，替它点一下按钮。WebKit 有两种情况会把一下点击吞掉
/// （2026-12-08 折叠屏真机点击记录确认，网页没有 preventDefault、按钮也没被换掉）：
/// - 贴着屏幕顶边（离顶边 15pt 以内）点：系统的下拉手势先抢着判断，WebKit 发了 touchend 却不发 click。
///   设 `preferredScreenEdgesDeferringSystemGestures = .top` 试过，没用。
/// - 智能体正在输出时点：WebKit 先发 mouseover，这时页面上正好冒出新内容，它当成「第一下是悬停」，不发 click。
/// 补点以后，同一下迟到的 click（实测正常的 click 在抬起后 3–40ms 到，偶尔 200ms 多）拦掉，免得点两次；
/// 下一下按下时上一下还没等到就马上补，连着快点也不丢。只补按钮、链接这类控件，输入框不碰（聚焦要真手势）。
public let tapRescueScript = """
(function () {
  var CONTROLS = "button,a[href],[role=button],[role=menuitem],[role=tab],[role=option],[role=switch],[role=checkbox]"
  var tap = null, late = null
  function rescue(t) {
    t.done = true
    if (t.clicked || t.moved || !t.ended || !t.el.isConnected) return
    var el = t.el.closest && t.el.closest(CONTROLS)
    if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return
    el.click()
    late = { el: el, until: Date.now() + 1000 }
  }
  addEventListener("touchstart", function (e) {
    if (tap && !tap.done) rescue(tap)
    late = null
    var t = e.touches[0]
    tap = e.touches.length === 1 && t ? { el: e.target, x: t.clientX, y: t.clientY, t0: Date.now() } : null
  }, { capture: true, passive: true })
  addEventListener("touchmove", function (e) {
    var t = e.touches[0]
    if (tap && t && (Math.abs(t.clientX - tap.x) > 10 || Math.abs(t.clientY - tap.y) > 10)) tap.moved = true
  }, { capture: true, passive: true })
  addEventListener("touchend", function (e) {
    var t = tap
    if (!t || t.done) return
    if (e.defaultPrevented || Date.now() - t.t0 > 800) { t.done = true; return }
    t.ended = true
    setTimeout(function () { if (!t.done) rescue(t) }, 150)
  }, true)
  addEventListener("click", function (e) {
    if (late && e.isTrusted && Date.now() < late.until && late.el.contains(e.target)) {
      late = null
      e.stopImmediatePropagation()
      e.preventDefault()
      return
    }
    if (tap) tap.clicked = true
  }, true)
})();
"""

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

/// 目标是不是当前服务器的门户：目标是 https、端口和服务器一样，主机名 = `portal.` + 「当前服务器主机名去掉第一段后的部分」，
/// 而且这部分至少有两段。比如服务器是 `alice.team.example.org` 时放行 `portal.team.example.org`
/// （门户登录页），不放行别的员工的 `bob.team.example.org`（交给系统浏览器，cowork-codeg#2299）、
/// `a.b.team.example.org`、`xteam.example.org`；服务器只有两段（`example.com`）时上级只剩 `com`，
/// 什么都不放行。IP 地址和 `localhost` 不算。
public func sameSite(_ target: URL, server: URL) -> Bool {
    guard scheme(target) == "https",
          portOrDefault(target) == portOrDefault(server),
          let targetHost = domain(target),
          let serverHost = domain(server),
          let dot = serverHost.firstIndex(of: ".")
    else { return false }
    let parent = serverHost[serverHost.index(after: dot)...]
    // 上级至少两段，不然会放行整个顶级域名下的站点
    guard parent.contains("."), targetHost.hasSuffix("." + parent) else { return false }
    return targetHost.dropLast(parent.count + 1) == "portal"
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

    /// 由壳自己切到另一台服务器（设置里点了另一台）：先记下它，接下来对它的导航就是 `.load`，
    /// 不会被当成「别的网站」交给系统浏览器。
    public func switchTo(_ server: URL) {
        currentServer = server
    }

    /// 只看规则、不改状态：给「新窗口」请求用，它不在当前页面里导航。
    public func peek(_ target: URL) -> Navigation {
        decide(target, launcher: launcher, currentServer: currentServer)
    }
}
