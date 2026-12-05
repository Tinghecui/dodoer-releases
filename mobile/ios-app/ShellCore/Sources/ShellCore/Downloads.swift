// 网页里的下载（2026-12-05 用户：「我每次点下载按钮在iphone上都无法下载」）：带 download 属性的链接
// （图片、日志、导出，多半是 blob 地址）和服务器回「附件」的地址（工作区文件、备份的下载票）。
// 网页视图不会自己存，要壳明说这是下载（WKNavigationActionPolicy/ResponsePolicy.download），
// 存下来以后交给系统的分享面板（存到「文件」、隔空投送、用别的应用打开）。见 App/ShellViewController.swift。

import Foundation

/// 服务器的回应要不要当下载：`Content-Disposition` 是 attachment，或者网页视图显示不了这种类型。
public func responseIsDownload(contentDisposition: String?, canShowMIMEType: Bool) -> Bool {
    if !canShowMIMEType { return true }
    guard let disposition = contentDisposition?.trimmingCharacters(in: .whitespaces).lowercased() else {
        return false
    }
    return disposition == "attachment" || disposition.hasPrefix("attachment;")
}

/// 存到本地用的文件名：去掉路径分隔符和控制字符，空的用「download」。
public func safeDownloadName(_ suggested: String) -> String {
    let banned = CharacterSet(charactersIn: "/\\:").union(.controlCharacters)
    let cleaned = suggested.unicodeScalars.map { banned.contains($0) ? "_" : String($0) }.joined()
        .trimmingCharacters(in: .whitespacesAndNewlines)
    let name = cleaned.trimmingCharacters(in: CharacterSet(charactersIn: "."))
    return name.isEmpty ? "download" : String(name.prefix(200))
}
