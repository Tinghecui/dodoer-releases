"use client"

import { useLayoutEffect, useRef, useState } from "react"

import { useAuxPanelContext } from "@/contexts/aux-panel-context"
import { useSidebarContext } from "@/contexts/sidebar-context"
import { useTerminalContext } from "@/contexts/terminal-context"

/**
 * 手机布局的侧栏抽屉、辅助面板抽屉、终端抽屉和桌面布局共用同一个开关。横屏转
 * 竖屏（或窗口从宽拖到窄）时，桌面上展开着的侧栏、底部终端一换成手机布局就成了
 * 盖住对话的抽屉。
 *
 * 所以手机布局挂上时：记下桌面当时的开关，把三个都收起（终端只收面板，终端进程
 * 照常在后台跑）；手机布局卸下（切回桌面）
 * 时把记下的开关还回去，桌面原来展开的照旧展开。手机布局下用户自己开关抽屉不受
 * 影响，切回桌面时一律以桌面原来的状态为准。
 *
 * 返回 `false` 时进场收起还没做（开关还没从本地存储读回来，或者这一次提交里刚
 * 收起）：调用方这段时间别把抽屉当成开着，免得抽屉闪一下、返回手势多压一条历史。
 */
export function useCollapseDrawersOnMobileEntry(): boolean {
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
  const { isOpen: terminalOpen, setOpen: setTerminalOpen } =
    useTerminalContext()
  const [ready, setReady] = useState(false)

  // 进场那一刻的开关从 ref 读：下面的副作用不能依赖开关本身，否则用户在手机
  // 布局里每开关一次抽屉，都会被当成又切了一次布局。
  const latest = useRef({
    sidebar: sidebarOpen,
    aux: auxOpen,
    terminal: terminalOpen,
  })
  useLayoutEffect(() => {
    latest.current = {
      sidebar: sidebarOpen,
      aux: auxOpen,
      terminal: terminalOpen,
    }
  }, [sidebarOpen, auxOpen, terminalOpen])

  // 终端的开关是同步从本地存储读的，没有「还没读回来」的时候，不用等。
  const restored = sidebarRestored && auxRestored
  useLayoutEffect(() => {
    if (!restored) return
    const desktop = { ...latest.current }
    if (desktop.sidebar) setSidebarOpen(false)
    if (desktop.aux) setAuxOpen(false)
    if (desktop.terminal) setTerminalOpen(false)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReady(true)
    return () => {
      setSidebarOpen(desktop.sidebar)
      setAuxOpen(desktop.aux)
      setTerminalOpen(desktop.terminal)
    }
  }, [restored, setSidebarOpen, setAuxOpen, setTerminalOpen])

  return ready
}
