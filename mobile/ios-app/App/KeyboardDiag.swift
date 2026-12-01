// 开发版专用的诊断记录（Release 不编进去）：键盘开合、视口变化、选文件、网页报错时，把网页和原生两边的
// 尺寸、滚动、缩放写进应用的 Documents/kbd-diag.log。手机插着 Mac 时这样取出来：
//   xcrun devicectl device copy from --device <UDID> --domain-type appDataContainer \
//     --domain-identifier ai.coteam.app --source Documents/kbd-diag.log --destination kbd-diag.log
// 2026-11-30 用它查出了输入框自动放大、整页被滚动、选完照片附件不出现这几个问题。
#if DEBUG
import UIKit
import WebKit

final class KeyboardDiag: NSObject, WKScriptMessageHandler {
    static let shared = KeyboardDiag()
    weak var webView: WKWebView?
    private let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("kbd-diag.log")

    static let script = """
    (function(){
      var last = "";
      function snap(why){
        var vv = window.visualViewport || {};
        var root = document.querySelector('[data-keyboard-open], div.fixed.inset-x-0');
        var r = root ? root.getBoundingClientRect() : null;
        var a = document.activeElement;
        var ar = a && a.getBoundingClientRect ? a.getBoundingClientRect() : null;
        var cs = getComputedStyle(document.documentElement);
        var o = {why:why, iw:innerWidth, ih:innerHeight, vvw:Math.round(vv.width), vvh:Math.round(vv.height),
          vvTop:Math.round(vv.offsetTop), vvLeft:Math.round(vv.offsetLeft), sy:Math.round(scrollY), sx:Math.round(scrollX),
          varVvh:cs.getPropertyValue('--app-vvh'), varTop:cs.getPropertyValue('--app-vv-top'), corner:cs.getPropertyValue('--shell-corner-radius'),
          kbdOpenAttr: root ? root.getAttribute('data-keyboard-open') : null,
          root: r ? [Math.round(r.top), Math.round(r.height), Math.round(r.left), Math.round(r.width)] : null,
          active: a ? a.tagName : null, activeRect: ar ? [Math.round(ar.top), Math.round(ar.height)] : null,
          mobileQ: matchMedia('(max-width: 767px), (pointer: coarse) and (max-height: 500px)').matches,
          bodyH: document.body ? document.body.scrollHeight : null, metas: Array.prototype.map.call(document.querySelectorAll('meta[name=viewport]'), function(m){return m.content})};
        var s = JSON.stringify(o);
        if (s === last) return; last = s;
        window.webkit.messageHandlers.kbdDiag.postMessage(s);
      }
      var vv = window.visualViewport;
      if (vv) { vv.addEventListener('resize', function(){snap('vv-resize')}); vv.addEventListener('scroll', function(){snap('vv-scroll')}); }
      addEventListener('resize', function(){snap('win-resize')});
      addEventListener('focusin', function(){snap('focusin')});
      addEventListener('focusout', function(){snap('focusout')});
      setInterval(function(){snap('tick')}, 1000);
      var post = function(m){ window.webkit.messageHandlers.kbdDiag.postMessage(m) };
      var click = HTMLInputElement.prototype.click;
      HTMLInputElement.prototype.click = function(){
        var input = this;
        if (input.type === 'file') {
          post('file-click connected=' + input.isConnected + ' accept=' + input.accept + ' multiple=' + input.multiple + ' capture=' + input.getAttribute('capture'));
          input.addEventListener('change', function(){
            var fs = Array.prototype.map.call(input.files || [], function(f){ return f.name + '|' + f.type + '|' + f.size });
            post('file-change ' + JSON.stringify(fs));
          });
          input.addEventListener('cancel', function(){ post('file-cancel') });
        }
        return click.apply(this, arguments);
      };
      // 点了没反应时查点击落在哪：每次触摸、指针、点击都记下坐标、目标元素和那一点最上层的元素
      function desc(el){
        if (!el || !el.tagName) return String(el);
        var s = el.tagName.toLowerCase();
        if (el.id) s += '#' + el.id;
        var c = (el.getAttribute && el.getAttribute('class')) || '';
        if (c) s += '.' + c.split(/\\s+/).slice(0, 4).join('.');
        var dataAttrs = el.attributes ? Array.prototype.filter.call(el.attributes, function(a){ return a.name.indexOf('data-') === 0 || a.name === 'role' || a.name === 'aria-label' }).map(function(a){ return a.name + '=' + a.value.slice(0, 30) }).join(',') : '';
        if (dataAttrs) s += '[' + dataAttrs + ']';
        var t = (el.innerText || '').trim().slice(0, 20).replace(/\\n/g, ' ');
        if (t) s += ' "' + t + '"';
        return s;
      }
      ['touchstart', 'touchend', 'touchcancel', 'pointerdown', 'pointerup', 'pointercancel', 'click'].forEach(function(type){
        addEventListener(type, function(e){
          var p = e.changedTouches ? e.changedTouches[0] : e;
          var x = Math.round(p.clientX), y = Math.round(p.clientY);
          var top = document.elementFromPoint(x, y);
          post('tap ' + type + ' @' + x + ',' + y + ' target=' + desc(e.target) + (top !== e.target ? ' top=' + desc(top) : '') + (e.defaultPrevented ? ' prevented' : ''));
        }, true);
      });
      // iOS 不发 click 的两种原因分开看：touchend 被网页 preventDefault（下面冒泡到 window 时看得到），
      // 或者模拟的 mouseover 让页面内容变了（WebKit 当成「第一下是悬停」，只发 mouseover 不发 mousedown/click）
      addEventListener('touchend', function(e){ post('tap touchend-bubble prevented=' + e.defaultPrevented) }, false);
      var moveLogged = 0;
      addEventListener('touchstart', function(){ moveLogged = 0 }, true);
      addEventListener('touchmove', function(e){ if (moveLogged++ < 3) post('tap touchmove-capture target=' + desc(e.target)) }, true);
      addEventListener('touchmove', function(e){ if (moveLogged < 4) post('tap touchmove-bubble prevented=' + e.defaultPrevented) }, false);
      ['mouseover', 'mousedown', 'mouseup'].forEach(function(type){
        addEventListener(type, function(e){ post('tap ' + type + ' @' + Math.round(e.clientX) + ',' + Math.round(e.clientY) + ' target=' + desc(e.target)) }, true);
      });
      addEventListener('error', function(e){ post('js-error ' + e.message + ' @' + e.filename + ':' + e.lineno) });
      addEventListener('unhandledrejection', function(e){ post('js-reject ' + (e.reason && (e.reason.stack || e.reason.message) || e.reason)) });
      var ce = console.error;
      console.error = function(){ try { post('console.error ' + Array.prototype.map.call(arguments, function(a){ return a && a.stack || String(a) }).join(' ')) } catch(_){}; return ce.apply(console, arguments) };
    })();
    """

    func install(on config: WKWebViewConfiguration) {
        config.userContentController.add(self, name: "kbdDiag")
        config.userContentController.addUserScript(
            WKUserScript(source: Self.script, injectionTime: .atDocumentEnd, forMainFrameOnly: true)
        )
        for name in [UIResponder.keyboardWillShowNotification, UIResponder.keyboardDidShowNotification,
                     UIResponder.keyboardWillHideNotification, UIResponder.keyboardDidHideNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let end = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .zero
                self?.write("native \(name.rawValue) kbdEnd=\(end) \(self?.nativeState() ?? "")")
            }
        }
        write("=== start \(Date())")
    }

    private func nativeState() -> String {
        guard let w = webView else { return "" }
        let s = w.scrollView
        return "frame=\(w.frame) offset=\(s.contentOffset) inset=\(s.contentInset) adjusted=\(s.adjustedContentInset) contentSize=\(s.contentSize) safe=\(w.safeAreaInsets) zoom=\(s.zoomScale)"
    }

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        write("web \(message.body) || \(nativeState())")
    }

    private func write(_ line: String) {
        let data = ((String(format: "%.3f ", Date().timeIntervalSince1970)) + line + "\n").data(using: .utf8)!
        if let h = try? FileHandle(forWritingTo: url) {
            h.seekToEndOfFile(); h.write(data); try? h.close()
        } else {
            try? data.write(to: url)
        }
    }
}
#endif
