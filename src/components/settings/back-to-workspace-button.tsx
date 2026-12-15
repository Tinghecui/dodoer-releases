"use client"

import { House } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { useIsMobile } from "@/hooks/use-mobile"
import {
  IN_PAGE_HOME_PATH,
  navigateInPage,
  wasOpenedInPage,
} from "@/lib/in-page-navigation"
import { closeAppWindow } from "@/lib/platform"
import { isDesktop } from "@/lib/transport"
import { isIosShell } from "@/lib/transport/detect"

/** 打开这个设置窗口的原窗口还开着时返回它，没有（自己在新标签打开的、
 *  被浏览器拦了另开的、原窗口已经关了）返回 null。 */
function liveOpener(): Window | null {
  try {
    const opener: unknown = window.opener
    if (!opener || opener === window) return null
    const win = opener as Window
    return win.closed ? null : win
  } catch {
    return null
  }
}

/**
 * 宽屏网页另开的设置窗口左上角的「返回工作区」（#2985）：有原窗口时把它
 * 带到前面、关掉设置窗口；关不掉或没有原窗口时在当前页跳回工作区。
 *
 * 和 `MobileBackButton` 正好互补：桌面 app（设置是独立窗口，用窗口自己的
 * 关闭）、手机布局、iOS 壳、在当前页打开的设置都不显示，那几种情况由
 * `MobileBackButton` 负责返回。
 */
export function BackToWorkspaceButton() {
  const t = useTranslations("SettingsShell")
  const isMobile = useIsMobile()
  if (isDesktop()) return null
  if (isMobile || isIosShell() || wasOpenedInPage()) return null

  const goBack = async () => {
    const opener = liveOpener()
    if (opener) {
      try {
        opener.focus()
      } catch {
        // 带不到前面也照样关
      }
      if (await closeAppWindow()) return
    }
    navigateInPage(IN_PAGE_HOME_PATH)
  }

  const label = t("backToWorkspace")
  return (
    <Button
      variant="ghost"
      size="sm"
      className="h-8 gap-1 px-2"
      title={label}
      onClick={() => void goBack()}
    >
      <House className="h-3.5 w-3.5" />
      <span>{label}</span>
    </Button>
  )
}
