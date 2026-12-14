"use client"

import type { ReactNode } from "react"

import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer"
import { SIDE_DRAWER_SAFE_AREA_CLASS } from "@/components/ui/drawer-safe-area"
import { useAuxPanelContext } from "@/contexts/aux-panel-context"
import { useSidebarContext } from "@/contexts/sidebar-context"
import { useTerminalContext } from "@/contexts/terminal-context"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import { cn } from "@/lib/utils"

import { useCollapseDrawersOnMobileEntry } from "./use-mobile-drawer-entry"

/**
 * 手机布局的三个抽屉：左边侧栏、右边辅助面板、底部终端，中间是主区。
 *
 * 抽屉的 onOpenChange 一律按传进来的值设开关，不接 toggle：同一个动作可能让
 * 抽屉收到两次「关」——比如侧栏里点「新建会话」，先自己收起抽屉，再把焦点交给
 * 抽屉外接键的输入框，抽屉又因为焦点移出报一次关（#2965）。接 toggle 的话两次
 * 取反抵消，抽屉又开着了。
 */
export function MobileNavDrawers({
  sidebar,
  aux,
  terminal,
  children,
}: {
  sidebar: ReactNode
  aux: ReactNode
  terminal: ReactNode
  children: ReactNode
}) {
  const {
    isOpen: sidebarOpen,
    restored: sidebarRestored,
    setOpen: setSidebarOpen,
  } = useSidebarContext()
  const {
    isOpen: auxOpen,
    restored: auxRestored,
    setOpen: setAuxOpen,
  } = useAuxPanelContext()
  const {
    isOpen: terminalOpen,
    setOpen: setTerminalOpen,
    toggle: toggleTerminal,
  } = useTerminalContext()

  // 侧栏 / 辅助面板 / 终端的开关和桌面布局共用：从桌面布局切过来时先把三个抽屉收起，
  // 切回桌面再还原（见 useCollapseDrawersOnMobileEntry）。收起之前抽屉一律当关着。
  const drawersReady = useCollapseDrawersOnMobileEntry()
  const sidebarDrawerOpen = drawersReady && sidebarRestored && sidebarOpen
  const auxDrawerOpen = drawersReady && auxRestored && auxOpen
  const terminalDrawerOpen = drawersReady && terminalOpen

  // Each of these drawers is a state toggle, not a route: without a history
  // entry behind them the back gesture falls through and unloads the whole
  // page. One pushed entry per open drawer lets back close the topmost one
  // (the entries stack in open order, so drawers open on top of each other
  // unwind top-down).
  useHistoryBackDismiss(sidebarDrawerOpen, () => setSidebarOpen(false))
  useHistoryBackDismiss(auxDrawerOpen, () => setAuxOpen(false))
  useHistoryBackDismiss(terminalDrawerOpen, () => setTerminalOpen(false))

  return (
    <div className="flex flex-1 min-h-0 overflow-hidden">
      {/* These three opt back into press-outside-to-close, against the app-wide
          drawer default. They are mobile NAVIGATION: each covers most of the
          screen and the strip of page left showing is the affordance for
          getting back to it — tapping there to dismiss is the platform habit,
          and there is nothing behind them a user would want to click *through*
          to while they are open. */}
      <Drawer
        open={sidebarDrawerOpen}
        onOpenChange={(open) => setSidebarOpen(open)}
        swipeDirection="left"
        disablePointerDismissal={false}
      >
        <DrawerContent
          showCloseButton={false}
          data-sidebar-drawer=""
          className={cn(
            "w-[85%] max-w-[22.5rem] p-0",
            SIDE_DRAWER_SAFE_AREA_CLASS
          )}
        >
          <DrawerTitle className="sr-only">Sidebar</DrawerTitle>
          {sidebar}
        </DrawerContent>
      </Drawer>

      <main className="flex h-full min-h-0 w-full flex-col overflow-hidden">
        {children}
      </main>

      <Drawer
        open={auxDrawerOpen}
        onOpenChange={(open) => setAuxOpen(open)}
        swipeDirection="right"
        disablePointerDismissal={false}
      >
        <DrawerContent
          showCloseButton={false}
          className={cn(
            "w-[85%] max-w-[22.5rem] p-0",
            SIDE_DRAWER_SAFE_AREA_CLASS
          )}
        >
          <DrawerTitle className="sr-only">Panel</DrawerTitle>
          {aux}
        </DrawerContent>
      </Drawer>

      <Drawer
        open={terminalDrawerOpen}
        onOpenChange={(open) => {
          // 打开仍走 toggle：它顺带在没有终端时建第一个。关只按值设。
          if (!open) setTerminalOpen(false)
          else if (!terminalOpen) toggleTerminal()
        }}
        swipeDirection="down"
        disablePointerDismissal={false}
      >
        <DrawerContent showCloseButton={false} className="h-[95dvh] p-0">
          <DrawerTitle className="sr-only">Terminal</DrawerTitle>
          <div className="h-full min-h-0 overflow-hidden">{terminal}</div>
        </DrawerContent>
      </Drawer>
    </div>
  )
}
