// 每台服务器自己记住的登录（2026-12-01，cowork-codeg#2064）：网页在一台服务器上登录以后，换一个门户「我的设备」令牌
// 交给壳存进钥匙串（和电脑版的远程连接同一套）；以后每次打开这台，壳在页面脚本运行前把令牌放进网页的本地存储，
// 网页拿它当登录凭证，nginx 看到设备令牌就按设备认，门户登录过期、退出都不影响。

import Foundation

/// 每个页面加载前注入：告诉网页这个壳能替每台服务器记住登录（`setCredential` 这些消息，见 App/ShellBridge.swift）。
public let credentialsMarkerScript = "window.__CODEG_SHELL_CREDENTIALS__ = 1;"

/// 网页存登录令牌的本地存储键（`src/lib/cowork/sso.ts` 的 TOKEN_KEY）。
let webTokenKey = "codeg_token"

/// 每个页面加载前注入的脚本：页面的来源是一台记着登录的服务器时，把它的令牌写进本地存储。
/// `tokens` 是 `ServerList.credentialsByOrigin()`。壳把它放在自己的隔离环境里跑，页面脚本看不到这张表。
public func credentialScript(_ tokens: [String: String]) -> String {
    let data = (try? JSONSerialization.data(withJSONObject: tokens, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
    let json = String(data: data, encoding: .utf8) ?? "{}"
    return """
    (function () {
      var token = \(json)[location.origin];
      if (!token) return;
      try {
        if (localStorage.getItem("\(webTokenKey)") !== token) localStorage.setItem("\(webTokenKey)", token);
      } catch (e) {}
    })();
    """
}
