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
import { useCoworkTeamAvailable } from "@/stores/cowork-team-store"
import { MAC_TRAFFIC_LIGHT_INSET, NO_LIGHTS_LEAD } from "@/lib/window-chrome"

const STORAGE_KEY = "workspace:left-sidebar"

const DEFAULT_WIDTH = 320
// The sidebar header is the window's top-left edge: its top-left is reserved
// for the fixed window-chrome overlay (sidebar toggle + search) and its
// top-right holds the view controls, so it needs more room than the old 200.
// jenny fork: 242 — the header's one row also holds the bell with its two
// counts. Measured from where the traffic lights (or the no-lights lead) end:
// toggle + search (58), the bell with two "99+" counts (88), locate / expand /
// view options (3 × 24 + 2 × 2), the 2px gaps between them, the header's 8px
// right padding and the 8px gutter right of the pane (the pane inset on the
// left is already in the reserve).
// Cowork（#2716）：铃铛最多同时出三个计数（等待确认、运行中、未读），上面只算了
// 两个。第三个按同一种量法（2px 间距 + 角标约 30.5）≈ 33，合计 275。
const BASE_MIN_WIDTH = 275
// Cowork（#1235）：团队可用时，铃铛右边还有团队收件箱，自己带一个「99+」未读
// 角标（#2700：两个角标一出，右边三个按钮就折到第二行）。按铃铛那 88 的同一种
// 量法：前面 2px 间距 + 按钮左右各 4px + 图标 15 + 图标和角标间 2 + 角标
// （左右各 4px 加 10px 字号的「99+」约 19.5）≈ 55。
const TEAM_INBOX_WIDTH = 55
const MAX_WIDTH = 900
const DEFAULT_IS_OPEN = true

/**
 * The narrowest the sidebar may be dragged. On the macOS desktop app the native
 * traffic lights sit at the header's far left, ahead of the chrome overlay, so
 * only there does the minimum add their inset (275 + 75 = 350). Windows, Linux
 * and the browser have no traffic lights, only the short lead before the
 * toggle (275 + 8 = 283): sized for the lights anyway, the column bottomed out
 * wider than anything in it needs. Both minimums leave the header the same
 * room for the overlay and the view controls.
 *
 * `zoom` (percent) scales the base and the lead: the header's buttons are
 * rem-sized and grow with the app zoom, while the native traffic-light inset
 * does not. So the
 * header stays one row at every zoom, and the minimum grows only as much as
 * its buttons do.
 *
 * `teamInbox`：团队功能可用、头部画着团队收件箱时为真，最小宽度再加上它和它
 * 的角标（同样随缩放放大）。
 */
export function resolveSidebarMinWidth(zoom = 100, teamInbox = false): number {
  const macTrafficLights = isDesktop() && detectPlatform() === "macos"
  const scale = (px: number) => Math.round((px * Math.max(zoom, 100)) / 100)
  return (
    scale(BASE_MIN_WIDTH) +
    (teamInbox ? scale(TEAM_INBOX_WIDTH) : 0) +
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
  // 团队可用与否是启动后探测出来的，变了最小宽度跟着变。
  const teamInbox = useCoworkTeamAvailable()
  const minWidth = useMemo(
    () => resolveSidebarMinWidth(zoom, teamInbox),
    [zoom, teamInbox]
  )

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

  // 最小宽度会在挂上以后变（缩放、团队可用是启动后才探测出来的）：只把宽度
  // 夹到新的最小值，不重新读存着的开关，免得手机上刚收起的抽屉又弹开。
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
