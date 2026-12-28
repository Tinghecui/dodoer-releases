"use client"

import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { ChevronLeft } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { useIsMobile } from "@/hooks/use-mobile"
import { leaveInPage, wasOpenedInPage } from "@/lib/in-page-navigation"
import { leaveWithGuard } from "@/lib/leave-guard"
import { isDesktop } from "@/lib/transport"
import { isIosShell } from "@/lib/transport/detect"
import { cn } from "@/lib/utils"

/**
 * 页面里临时接管返回按钮的处理（#1335）：提交、推送、stash 在手机上进了详情时，
 * 标题栏的返回先回到列表，不离开这页。后挂上的优先；都卸掉了就照常离开。
 */
const backOverrides: Array<{ current: () => void }> = []
const overrideListeners = new Set<() => void>()

function notifyOverrides() {
  for (const listener of overrideListeners) listener()
}

function subscribeOverrides(listener: () => void) {
  overrideListeners.add(listener)
  return () => {
    overrideListeners.delete(listener)
  }
}

function currentOverride(): { current: () => void } | null {
  return backOverrides[backOverrides.length - 1] ?? null
}

/**
 * `handler` 不为 null 时，{@link MobileBackButton} 按下去调它，不离开这页；
 * 给 null 或卸载时还回去。有没保存的字不用为了「先问」来接管，按钮自己会问。
 */
export function useMobileBackOverride(handler: (() => void) | null): void {
  const handlerRef = useRef(handler)
  useLayoutEffect(() => {
    handlerRef.current = handler
  })
  const active = handler !== null
  useEffect(() => {
    if (!active) return
    const entry = { current: () => handlerRef.current?.() }
    backOverrides.push(entry)
    notifyOverrides()
    return () => {
      const index = backOverrides.indexOf(entry)
      if (index >= 0) backOverrides.splice(index, 1)
      notifyOverrides()
    }
  }, [active])
}

/**
 * 设置、提交这些页面在手机布局（窄屏或 iOS 壳）下是在当前页里打开的，
 * 标题栏左边放这个返回按钮：有历史记录就后退，没有就回到工作区（#1332）。
 * 宽屏不显示：那时这些页面是单独的窗口，用窗口自己的关闭；但在当前页打开
 * 以后再拉宽的，还是显示（不然回不去）。桌面版不显示：窗口再窄，这些页面
 * 也是独立窗口。
 *
 * 页面上有没保存的字时先问（`lib/leave-guard.ts`）。不能指望拦后退那一段来问：
 * 没有上一页时是直接换到工作区，没有 Navigation API 的浏览器又拦不了后退。
 */
export function MobileBackButton() {
  const t = useTranslations("Folder.windowControls")
  const isMobile = useIsMobile()
  const override = useSyncExternalStore(
    subscribeOverrides,
    currentOverride,
    () => null
  )
  if (isDesktop()) return null
  const iosShell = isIosShell()
  if (!isMobile && !iosShell && !wasOpenedInPage()) return null
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn(
        "relative h-8 w-8",
        // 点击区域（#2740）：看得见的按钮还是 32×32，用一层透明的 ::after
        // 往左、往上扩，不往右、往下扩，盖不住旁边的菜单按钮和下面的内容。
        // 平常扩 12px 到 44×44；iOS 壳里按钮贴着屏幕左上角，一直扩到屏幕边
        // （外层 overflow-hidden 会把多出去的裁掉）。
        "after:absolute after:right-0 after:bottom-0",
        iosShell
          ? "after:-left-[100vw] after:-top-[100vh]"
          : "after:-left-3 after:-top-3"
      )}
      aria-label={t("back")}
      title={t("back")}
      onClick={() =>
        override ? override.current() : leaveWithGuard(leaveInPage)
      }
    >
      <ChevronLeft className="h-4 w-4" />
    </Button>
  )
}
