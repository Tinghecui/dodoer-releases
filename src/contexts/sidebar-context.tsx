"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { AppearanceContext } from "@/components/appearance-provider"
import { detectPlatform } from "@/hooks/use-platform"
import {
  isNarrowViewport,
  loadPersistedPanelState,
  savePersistedPanelState,
} from "@/lib/panel-state-storage"
import { isDesktop } from "@/lib/platform"
import { MAC_TRAFFIC_LIGHT_INSET, NO_LIGHTS_LEAD } from "@/lib/window-chrome"

const STORAGE_KEY = "workspace:left-sidebar"

const DEFAULT_WIDTH = 320
// The sidebar header is the window's top-left edge: its top-left is reserved
// for the fixed window-chrome overlay (sidebar toggle + search) and its
// top-right holds the view controls, so it needs more room than the old 200.
// Cowork: 220. With the bell gone the header's one row needs only 152 from
// where the traffic lights (or the no-lights lead) end: toggle + search (58),
// a 2px gap, locate / expand / view options (3 × 24 + 2 × 2), the header's 8px
// right padding and the 8px gutter right of the pane (the pane inset on the
// left is already in the reserve). The widest row is now the scope switch
// under it — "Mine / Working / Shared with me" — and 220 is what its three
// Chinese labels with both counts take untruncated (tabs 36 + 72 + 79, two
// 2px gaps, the track's 4px padding, 16px row padding, the 8px gutter). A
// fourth tab ("Team") or a longer language truncates the tabs that are not
// selected; each keeps its full name in its tooltip.
const BASE_MIN_WIDTH = 220
const MAX_WIDTH = 900
const DEFAULT_IS_OPEN = true

/**
 * The narrowest the sidebar may be dragged. On the macOS desktop app the native
 * traffic lights sit at the header's far left, ahead of the chrome overlay, so
 * only there does the minimum add their inset (220 + 75 = 295). Windows, Linux
 * and the browser have no traffic lights, only the short lead before the
 * toggle (220 + 8 = 228): sized for the lights anyway, the column bottomed out
 * wider than anything in it needs. Both minimums leave the header the same
 * room for the overlay and the view controls.
 *
 * `zoom` (percent) scales the base and the lead: the header's buttons are
 * rem-sized and grow with the app zoom, while the native traffic-light inset
 * does not. So the
 * header stays one row at every zoom, and the minimum grows only as much as
 * its buttons do.
 */
export function resolveSidebarMinWidth(zoom = 100): number {
  const macTrafficLights = isDesktop() && detectPlatform() === "macos"
  const scale = (px: number) => Math.round((px * Math.max(zoom, 100)) / 100)
  return (
    scale(BASE_MIN_WIDTH) +
    (macTrafficLights ? MAC_TRAFFIC_LIGHT_INSET : scale(NO_LIGHTS_LEAD))
  )
}

interface SidebarContextValue {
  isOpen: boolean
  restored: boolean
  width: number
  minWidth: number
  maxWidth: number
  toggle: () => void
  /** 直接设开关：手机布局进出时收起 / 还原侧栏抽屉用。 */
  setOpen: (open: boolean) => void
  setWidth: (w: number) => void
}

const SidebarContext = createContext<SidebarContextValue | null>(null)

export function useSidebarContext() {
  const ctx = useContext(SidebarContext)
  if (!ctx) {
    throw new Error("useSidebarContext must be used within SidebarProvider")
  }
  return ctx
}

/**
 * 不在 SidebarProvider 里时给 null，不抛错：只读视图外壳（#2171）手机上关闭时
 * 要重新打开侧栏抽屉，单独渲染它的地方（测试等）没有侧栏。
 */
export function useOptionalSidebarContext() {
  return useContext(SidebarContext)
}

function clampWidth(width: number, minWidth: number) {
  return Math.max(minWidth, Math.min(MAX_WIDTH, width))
}

interface SidebarProviderProps {
  children: ReactNode
}

export function SidebarProvider({ children }: SidebarProviderProps) {
  const storageKey = STORAGE_KEY
  const [isOpen, setIsOpen] = useState(DEFAULT_IS_OPEN)
  const [width, setWidthState] = useState(DEFAULT_WIDTH)
  const [restored, setRestored] = useState(false)
  // Platform- and zoom-derived minimum (see resolveSidebarMinWidth). Read the
  // context directly so the provider also works without appearance settings.
  const zoom = useContext(AppearanceContext)?.zoomLevel ?? 100
  const minWidth = useMemo(() => resolveSidebarMinWidth(zoom), [zoom])

  const toggle = useCallback(() => setIsOpen((prev) => !prev), [])

  const setOpen = useCallback((open: boolean) => setIsOpen(open), [])

  const setWidth = useCallback(
    (w: number) => {
      setWidthState(clampWidth(w, minWidth))
    },
    [minWidth]
  )

  useEffect(() => {
    const stored = loadPersistedPanelState(storageKey)
    // 存过的开关一律照原样读回来，窄屏也一样：手机布局挂上时
    // useCollapseDrawersOnMobileEntry 会记下它、把抽屉收起，拉回宽屏再还原。
    // 窄屏下刷新时在这里强制收起，宽屏的偏好就丢了（#2113）。没存过才看宽度：
    // 手机上默认收起。
    const defaultOpen = isNarrowViewport() ? false : DEFAULT_IS_OPEN
    // Hydrate from localStorage after mount to keep SSR/CSR markup consistent.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsOpen(stored?.isOpen ?? defaultOpen)
    // 宽度先原样读回来，由下面那个 effect 夹到最小值。
    setWidthState(Math.min(MAX_WIDTH, stored?.width ?? DEFAULT_WIDTH))
    setRestored(true)
  }, [storageKey])

  // 最小宽度会在挂上以后变（缩放）：只把宽度夹到新的最小值，不重新读存着的
  // 开关，免得手机上刚收起的抽屉又弹开。
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setWidthState((w) => clampWidth(w, minWidth))
  }, [minWidth])

  useEffect(() => {
    if (!restored) return
    // 窄屏下的开关是抽屉的，不是宽屏的偏好：只存宽度，开关留着存储里原来的
    // 值，免得窄屏收起抽屉（或者窄屏时关掉页面）把宽屏开着的面板冲掉。
    const persistedOpen = isNarrowViewport()
      ? (loadPersistedPanelState(storageKey)?.isOpen ?? DEFAULT_IS_OPEN)
      : isOpen
    savePersistedPanelState(storageKey, { isOpen: persistedOpen, width })
  }, [isOpen, restored, storageKey, width])

  const value = useMemo(
    () => ({
      isOpen,
      restored,
      width,
      minWidth,
      maxWidth: MAX_WIDTH,
      toggle,
      setOpen,
      setWidth,
    }),
    [isOpen, restored, width, minWidth, toggle, setOpen, setWidth]
  )

  return (
    <SidebarContext.Provider value={value}>{children}</SidebarContext.Provider>
  )
}
