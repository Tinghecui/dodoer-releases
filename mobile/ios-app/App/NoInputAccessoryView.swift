// 键盘上方系统自带的「上一项 / 下一项 / 完成」工具条占地方，网页自己管输入框，去掉（用户 2026-11-30 定）。
// WKWebView 没有公开的开关：给它内部负责输入的 WKContentView 造一个子类，inputAccessoryView 返回 nil，
// 再把那个视图的类换成子类。Tauri 壳用的 wry 也是这么做的。
import ObjectiveC
import UIKit
import WebKit

extension WKWebView {
    func removeInputAccessoryView() {
        guard let content = scrollView.subviews.first(where: {
            String(describing: type(of: $0)).hasPrefix("WKContent")
        }) else { return }
        let base: AnyClass = type(of: content)
        let name = "\(NSStringFromClass(base))_CoteamNoAccessory"
        var subclass: AnyClass? = NSClassFromString(name)
        if subclass == nil, let made = objc_allocateClassPair(base, name, 0) {
            let block: @convention(block) (AnyObject) -> UIView? = { _ in nil }
            let selector = #selector(getter: UIResponder.inputAccessoryView)
            guard let method = class_getInstanceMethod(UIView.self, selector) else { return }
            class_addMethod(made, selector, imp_implementationWithBlock(block), method_getTypeEncoding(method))
            objc_registerClassPair(made)
            subclass = made
        }
        if let subclass {
            object_setClass(content, subclass)
        }
    }
}
