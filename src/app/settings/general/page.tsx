import { SettingsRedirect } from "@/components/settings/settings-redirect"

// 「常规」拆掉了（2026-12-24）。桌面版后端的 `open_settings_window` 还会给出
// 这个地址，外面也可能存着链接，所以页面文件留着当跳转页。
export default function SettingsGeneralPage() {
  return <SettingsRedirect to="/settings/terminal" />
}
