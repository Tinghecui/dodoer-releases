// 让网页的边角顺着屏幕的圆角走（用户 2026-12-01 真机上提的）：
// - 横着时系统在底部给主屏幕横条留 34 点，网页的桌面布局整块往上让，底下空一条、看着没到底。
//   横条是盖在内容上的细线，不用让，底部安全区给网页的值改成 0。
// - 屏幕四角是圆的（截图是方的，看不出来）。不靠加宽黑边躲开圆角，而是把屏幕圆角的半径告诉网页
//   （cornerScript），贴着屏幕四角的面板用「屏幕圆角 − 面板离屏幕边的距离」做圆角，弧线和屏幕同心。
// 改的是网页读到的值，原生视图本身照样铺满全屏。
import UIKit
import WebKit

final class ShellWebView: WKWebView {
    private var lastInsets = UIEdgeInsets.zero

    override var safeAreaInsets: UIEdgeInsets {
        var insets = super.safeAreaInsets
        if bounds.width > bounds.height {
            insets.bottom = 0
        }
        return insets
    }

    // 转屏、展开折叠屏时系统的安全区可能没变，但上面按方向算的值变了：自己通知 WebKit 重新读
    override func layoutSubviews() {
        super.layoutSubviews()
        let insets = safeAreaInsets
        if insets != lastInsets {
            lastInsets = insets
            safeAreaInsetsDidChange()
        }
    }

    /// 屏幕圆角的半径（点）。系统没有公开接口，读 UIScreen 的 `_displayCornerRadius`；读不到返回 0。
    static var displayCornerRadius: CGFloat {
        (UIScreen.main.value(forKey: "_displayCornerRadius") as? CGFloat) ?? 0
    }

    /// 每个页面加载后注入：把屏幕圆角写进 `--shell-corner-radius`，
    /// 贴着屏幕角的面板（桌面布局的侧栏，离屏幕边 8px）圆角跟着放大。
    /// 不用「屏幕圆角 − 8」的同心值：系统给的 59 点是苹果的连续曲线（看着比同样半径的正圆角平缓得多），
    /// 网页的圆角是正圆，照搬 51 点时角上的图标被挤、弧线也比屏幕更「圆」（2026-12-01 用户真机看过）；
    /// 取屏幕圆角的 0.55 倍（这台 59 → 32 点），看着和屏幕的弧线一致。
    /// 面板的选择器跟着网页的写法走，网页改了结构这里要跟着改；以后挪进网页自己的样式。
    static var cornerScript: String {
        let radius = displayCornerRadius
        guard radius > 0 else { return "" }
        return """
        (function () {
          var root = document.documentElement
          root.style.setProperty("--shell-corner-radius", "\(radius)px")
          root.setAttribute("data-shell-corners", "")
          var style = document.createElement("style")
          style.textContent =
            'html[data-shell-corners] aside[data-glass="pane"] {' +
            '  border-radius: max(1.125rem, calc(var(--shell-corner-radius) * 0.55)) !important;' +
            '}'
          ;(document.head || root).appendChild(style)
        })();
        """
    }
}
