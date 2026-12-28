// 桌面版的版本要求和下载地址，给浏览器里的「在桌面 app 里打开」用（#3415）。
//
// 1.5.0 以前的桌面版换码失败时不管服务器说什么都显示「链接已失效」，这段代码
// 已经装在用户电脑上改不了，所以只能在门户这边跳过去以后先说一句要多新的版本。

/** 和服务器的 `MIN_DESKTOP_VERSION`（`src-tauri/src/compat.rs`）一致，那边改了这里跟着改。 */
export const COWORK_DESKTOP_MIN_VERSION = "1.5.0"

/** 每个 Release 都带一份不带版本号的包，latest 直接指它（和门户「桌面版」卡片的链接一样）。 */
export const COWORK_DESKTOP_DOWNLOAD_URL =
  "https://github.com/Tinghecui/dodoer-releases/releases/latest/download/dodoer-macos-arm64.zip"
