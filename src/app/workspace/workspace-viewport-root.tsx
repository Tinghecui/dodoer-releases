"use client"

import type { ReactNode } from "react"

import { useIsIosShell } from "@/hooks/use-ios-shell"
import {
  useViewportTrackingEnabled,
  useVisualViewport,
} from "@/hooks/use-visual-viewport"
import { cn } from "@/lib/utils"

/**
 * 工作区根容器。
 *
 * 高度按键盘以上真正可见的区域排版（`--app-vvh`，由 useVisualViewport 写入），
 * 顶部跟着可见区域的偏移（iOS 键盘弹起时会把页面往上推，固定定位的元素是按
 * 布局视口摆的，不跟着偏移就会把标题栏推出屏幕）。没有变量时（桌面、浏览器
 * 不支持 visualViewport）退回 `100dvh` / 顶部 0，和原来的 `fixed inset-0` 一样。
 * 仍是 fixed：保留它建立的层叠上下文（背景图的 -z-10 靠它），也不让页面跟着
 * iOS 回弹滚动。
 *
 * 键盘弹起时底部安全区（home indicator）本来就被键盘盖住，去掉那块留白；
 * 手机布局的底部状态栏（`mobileFooter`）也收起来，把高度留给消息列表。
 *
 * 手机布局根容器不为底部安全区留白：状态栏的底色铺到视口底边，留白由状态栏
 * 自己加，按钮仍在安全区以上。左右安全区只在横屏时整列让出（刘海在侧边中间）；
 * 竖屏时铺满宽度，只让顶栏和会话标题行自己避开（MOBILE_PORTRAIT_SIDE_SAFE_AREA_CLASS）。
 * 桌面布局的安全区留白和原来一样。
 *
 * iOS 应用里没有底部状态栏（#1986）：手机布局也不渲染 `mobileFooter`，改由根容器
 * 为底部安全区留白，输入框不被底部横条挡住；键盘弹起时照旧去掉这块留白。
 *
 * 手机布局或触屏（粗指针）时都跟着键盘走：大屏折叠屏横着、平板走桌面布局，
 * 也会弹软键盘。电脑上（细指针、桌面布局）不跟踪，和原来一样。
 */
export function WorkspaceViewportRoot({
  isMobile,
  mobileFooter,
  children,
}: {
  isMobile: boolean
  /** 只在手机布局、键盘收起时渲染，放在 children 之后。 */
  mobileFooter?: ReactNode
  children: ReactNode
}) {
  const { keyboardOpen } = useVisualViewport(
    useViewportTrackingEnabled(isMobile)
  )
  const iosShell = useIsIosShell()
  const showFooter = isMobile && !iosShell && !keyboardOpen
  return (
    <div
      data-keyboard-open={keyboardOpen || undefined}
      className={cn(
        "fixed inset-x-0 top-[var(--app-vv-top,0px)] h-[var(--app-vvh,100dvh)] flex flex-col overflow-hidden bg-background text-foreground pt-[env(safe-area-inset-top)]",
        isMobile
          ? "landscape:pr-[env(safe-area-inset-right)] landscape:pl-[env(safe-area-inset-left)]"
          : "pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]",
        (!isMobile || iosShell) &&
          !keyboardOpen &&
          "pb-[env(safe-area-inset-bottom)]"
      )}
    >
      {children}
      {showFooter && mobileFooter}
    </div>
  )
}
