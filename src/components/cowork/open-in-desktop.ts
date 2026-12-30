import { toast } from "sonner"

import { openCoworkInDesktop } from "@/lib/cowork/account"
import {
  COWORK_DESKTOP_DOWNLOAD_URL,
  COWORK_DESKTOP_MIN_VERSION,
} from "@/lib/cowork/desktop-app"
import type { CoworkTextKey } from "@/lib/cowork/i18n"
import { openUrl } from "@/lib/platform"

type Translate = (key: CoworkTextKey, values?: Record<string, string>) => string

/**
 * 「在桌面 app 里打开」（账户菜单、设置 → 账户共用）。拿不到链接时报门户给的原因；
 * 交给桌面版以后提示一句要 1.5.0 以上、旧版会说链接已失效，带「下载新版」按钮（#3415）。
 */
export function startOpenInDesktop(t: Translate): void {
  openCoworkInDesktop().then(
    () => {
      toast.info(
        t("openInDesktopVersionHint", { version: COWORK_DESKTOP_MIN_VERSION }),
        {
          // 后半句放说明里：标题统一限三行（#1393），整句当标题英文会被截掉（#3465）
          description: t("openInDesktopVersionDetail"),
          duration: 15000,
          action: {
            label: t("downloadDesktop"),
            onClick: () => void openUrl(COWORK_DESKTOP_DOWNLOAD_URL),
          },
        }
      )
    },
    (err: unknown) => {
      toast.error(
        t("openInDesktopFailed", {
          message: err instanceof Error ? err.message : String(err),
        })
      )
    }
  )
}
