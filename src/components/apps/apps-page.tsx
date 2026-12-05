"use client"

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react"
import {
  AppWindow,
  ArrowDownToLine,
  ArrowUpToLine,
  ChevronRight,
  ExternalLink,
  FileText,
  GripVertical,
  Loader2,
  MoreHorizontal,
  PanelRight,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Square,
  Trash2,
} from "lucide-react"
import { Reorder } from "motion/react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { NativeSurfaceBesideRoute } from "@/components/browser/browser-surface-host"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { GLASS_CARD_CLASS, glassClassName } from "@/components/ui/glass"
import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"
import type { WorkbenchChromeActionsProps } from "@/components/workbench/workbench-content"
import { WorkbenchPageTitle } from "@/components/workbench/workbench-page-title"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useIsCoarsePointer } from "@/hooks/use-is-coarse-pointer"
import { useLongPressDrag } from "@/hooks/use-long-press-drag"
import { useIsMobile } from "@/hooks/use-mobile"
import { toErrorMessage } from "@/lib/app-error"
import { onTransportReconnect, openUrl, subscribe } from "@/lib/platform"
import type {
  WorkbenchApp,
  WorkbenchAppStatus,
  WorkbenchAppsSnapshot,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import {
  MAX_APPS,
  WORKBENCH_APPS_CHANGED_EVENT,
  WORKBENCH_APPS_STATUS_EVENT,
  appAddressLabel,
  appDisplayState,
  appFromForm,
  appStartable,
  newAppId,
  type AppFormValues,
} from "@/lib/workbench-apps"
import { useWorkbenchAppsStore } from "@/stores/workbench-apps-store"

import {
  applyAppsSnapshot,
  appsInOrder,
  movedAppTo,
  refreshApps,
  runAppAction,
  saveApps,
  withApp,
  withoutApp,
} from "./app-actions"
import { AppFormDialog } from "./app-form-dialog"
import { AppLogDialog } from "./app-log-dialog"
import { AppPane } from "./app-pane"
import { AppStatusDot } from "./app-status"

/** The route's strip: "Apps", then the app on screen. */
export function AppsPageTitle() {
  const t = useTranslations("Apps")
  const selected = useWorkbenchAppsStore((s) =>
    s.selectedId === null
      ? null
      : (s.apps.find((app) => app.id === s.selectedId) ?? null)
  )
  const status = useWorkbenchAppsStore((s) =>
    selected ? s.statuses[selected.id] : undefined
  )
  return (
    <WorkbenchPageTitle
      title={t("title")}
      trail={
        selected ? (
          <>
            <ChevronRight
              className="size-3 shrink-0 text-muted-foreground/50"
              aria-hidden="true"
            />
            <span className="flex min-w-0 items-center gap-1.5 px-1 text-[0.8125rem] font-medium leading-none">
              <AppStatusDot state={appDisplayState(status)} />
              <span className="truncate">{selected.name}</span>
            </span>
          </>
        ) : null
      }
    />
  )
}

/**
 * jenny fork: the route's button in the window's top-right cluster, where the
 * conversations view has its aux-panel toggle: it folds the app list on the
 * page's right away and back.
 */
export function AppsChromeActions({
  buttonClassName,
  iconClassName,
}: WorkbenchChromeActionsProps) {
  const t = useTranslations("Apps")
  const listOpen = useWorkbenchAppsStore((s) => s.listOpen)
  const toggleList = useWorkbenchAppsStore((s) => s.toggleList)
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn(
        buttonClassName,
        listOpen && "bg-[var(--g-sel)] text-foreground"
      )}
      onClick={toggleList}
      aria-pressed={listOpen}
      title={t("toggleList")}
      aria-label={t("toggleList")}
      data-apps-list-toggle=""
    >
      <PanelRight className={iconClassName} />
    </Button>
  )
}

/**
 * The Apps page, kept mounted once it has been opened.
 *
 * Mounted with the workspace, it keeps the apps' list and statuses current from
 * the start (so the page opens on live states, not a spinner); the page itself
 * is drawn from the first visit on. Every other full-page route is unmounted
 * when another takes its place; this one stays, hidden, for the rest of the
 * session, so its apps' pages do too —
 * the iframes a browser shows them in would otherwise reload on every visit,
 * and the list would flash empty. It sits over the route overlay's page slot
 * (the overlay draws the strip and the background; its page slot is empty for
 * this route) and, hidden, is stopped from painting and taking input and
 * tells every native surface inside that its host is hidden — the same four
 * parts as the kept conversation surface (`KeptMountedSurface` in the
 * workspace layout). Its surfaces are told they are beside the route (shown
 * whatever the route) because this layer decides their visibility itself.
 */
export function AppsRouteLayer() {
  useAppsSync()
  const { routeId } = useWorkbenchRoute()
  const active = routeId === "apps"
  const [visited, setVisited] = useState(active)
  if (active && !visited) setVisited(true)
  if (!visited) return null
  return (
    <OverlayHostHiddenProvider hidden={!active}>
      <div
        data-apps-route-layer=""
        className={cn(
          "absolute inset-x-0 top-[3.25rem] bottom-0 z-40",
          !active && "conversation-tab-hidden invisible"
        )}
        inert={!active || undefined}
      >
        <NativeSurfaceBesideRoute.Provider value={true}>
          <AppsPage active={active} />
        </NativeSurfaceBesideRoute.Provider>
      </div>
    </OverlayHostHiddenProvider>
  )
}

/** Live list and statuses: one read, then the events (and a read again after
 *  the transport reconnects, since events are dropped while it is down). */
function useAppsSync() {
  useEffect(() => {
    let cancelled = false
    const unsubs: Array<() => void> = []
    const keep = (unsub: () => void) => {
      if (cancelled) unsub()
      else unsubs.push(unsub)
    }
    void subscribe<WorkbenchAppStatus[]>(WORKBENCH_APPS_STATUS_EVENT, (list) =>
      useWorkbenchAppsStore.getState().applyStatuses(list)
    ).then(keep)
    void subscribe<WorkbenchAppsSnapshot>(
      WORKBENCH_APPS_CHANGED_EVENT,
      applyAppsSnapshot
    ).then(keep)
    void refreshApps().catch(() => {})
    const offReconnect = onTransportReconnect(() => {
      void refreshApps().catch(() => {})
    })
    return () => {
      cancelled = true
      for (const unsub of unsubs) unsub()
      offReconnect?.()
    }
  }, [])
}

/** 按下后移动超过这么多像素才算拖动；以内松手仍是一次点击。 */
const DRAG_THRESHOLD = 4

/**
 * 拖动中的列表：`start` 是拖动前的顺序，`ids` 是界面上现在的顺序，`saving`
 * 是松手后正在保存。为 null 时界面显示 store 里的顺序。
 */
type DragOrder = { start: string[]; ids: string[]; saving?: boolean }

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index])

function AppsPage({ active }: { active: boolean }) {
  const t = useTranslations("Apps")
  const apps = useWorkbenchAppsStore((s) => s.apps)
  const statuses = useWorkbenchAppsStore((s) => s.statuses)
  const hydrated = useWorkbenchAppsStore((s) => s.hydrated)
  const loadError = useWorkbenchAppsStore((s) => s.loadError)
  const selectedId = useWorkbenchAppsStore((s) => s.selectedId)
  const openedIds = useWorkbenchAppsStore((s) => s.openedIds)
  const select = useWorkbenchAppsStore((s) => s.select)
  const listOpen = useWorkbenchAppsStore((s) => s.listOpen)
  const isMobile = useIsMobile()
  const isCoarsePointer = useIsCoarsePointer()
  // `undefined` = closed, `null` = adding a new app.
  const [editing, setEditing] = useState<WorkbenchApp | null | undefined>(
    undefined
  )
  const [deleting, setDeleting] = useState<WorkbenchApp | null>(null)
  const [logApp, setLogApp] = useState<WorkbenchApp | null>(null)
  const [drag, setDrag] = useState<DragOrder | null>(null)
  // 拖到一半页面被切走：这次拖动作废，不保存。
  if (!active && drag && !drag.saving) setDrag(null)
  const shown = drag ? appsInOrder(apps, drag.ids) : apps
  const shownIds = shown.map((app) => app.id)
  const navRef = useRef<HTMLElement>(null)
  // 用 Option+↑/↓ 挪动的那一行：列表重排后焦点丢了，把焦点放回它的打开按钮。
  const keyMovedRef = useRef<string | null>(null)

  useLayoutEffect(() => {
    const movedId = keyMovedRef.current
    if (!movedId) return
    const focused = document.activeElement
    if (!focused || focused === document.body) {
      const row = [
        ...(navRef.current?.querySelectorAll<HTMLElement>("[data-app-item]") ??
          []),
      ].find((el) => el.dataset.appItem === movedId)
      row?.querySelector<HTMLElement>("[data-app-open]")?.focus()
    }
    // 保存结束（drag 清掉）后就不再管焦点
    if (!drag) keyMovedRef.current = null
  })

  const save = async (next: readonly WorkbenchApp[]): Promise<boolean> => {
    try {
      await saveApps([...next])
      return true
    } catch (error) {
      toast.error(t("toast.saveFailed"), { description: toErrorMessage(error) })
      return false
    }
  }

  // 保存一个新顺序；成功了提示挪到了第几位，带「撤销」。撤销把拖动前的顺序
  // 套在那时 store 里的最新列表上（中间别的窗口加的应用不丢），本身不再弹撤销。
  const reorder = async (
    next: readonly WorkbenchApp[],
    beforeIds: readonly string[],
    movedId: string
  ): Promise<void> => {
    if (!(await save(next))) return
    const position = next.findIndex((app) => app.id === movedId) + 1
    toast.success(t("toast.moved", { position }), {
      action: {
        label: t("toast.undo"),
        onClick: () =>
          void save(
            appsInOrder(useWorkbenchAppsStore.getState().apps, beforeIds)
          ),
      },
    })
  }

  // 先改界面，再保存一次；保存失败时 store 没变，drag 清掉后列表自然退回。
  const commitOrder = async (order: DragOrder, movedId: string) => {
    const pending: DragOrder = { ...order, saving: true }
    setDrag(pending)
    try {
      // 用松手这一刻 store 里的最新列表：别的窗口可能刚改过。
      await reorder(
        appsInOrder(useWorkbenchAppsStore.getState().apps, order.ids),
        order.start,
        movedId
      )
    } finally {
      setDrag((current) => (current === pending ? null : current))
    }
  }

  // Motion 报的换位：只改界面上的顺序，松手时才保存。
  const handleReorder = (ids: string[]) => {
    if (!active || drag?.saving) return
    setDrag((current) =>
      current?.saving ? current : { start: current?.start ?? shownIds, ids }
    )
  }

  const handleDragEnd = (movedId: string) => {
    if (!drag || drag.saving) return
    if (sameIds(drag.ids, drag.start)) {
      setDrag(null)
      return
    }
    void commitOrder(drag, movedId)
  }

  // Option+↑/↓：挪一格，和拖动一样先改界面、保存一次、可撤销、失败退回。
  const moveByKey = (app: WorkbenchApp, delta: -1 | 1) => {
    if (!active || drag) return
    const from = shownIds.indexOf(app.id)
    const to = from + delta
    if (from === -1 || to < 0 || to >= shown.length) return
    keyMovedRef.current = app.id
    void commitOrder(
      {
        start: shownIds,
        ids: movedAppTo(shown, app.id, to).map((existing) => existing.id),
      },
      app.id
    )
  }

  const moveToEdge = (app: WorkbenchApp, edge: "top" | "bottom") =>
    void reorder(
      movedAppTo(apps, app.id, edge === "top" ? 0 : apps.length - 1),
      apps.map((existing) => existing.id),
      app.id
    )

  const submitForm = async (values: AppFormValues): Promise<boolean> => {
    const id = editing?.id ?? newAppId()
    const ok = await save(withApp(apps, appFromForm(id, values)))
    if (ok && !editing) select(id)
    return ok
  }

  // The page's own panes: every app opened this session (kept loaded), plus
  // the one on screen.
  const paneIds = new Set(openedIds)
  if (selectedId) paneIds.add(selectedId)

  if (!hydrated) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        {loadError ? (
          <>
            <div className="text-sm font-medium">{t("loadFailed")}</div>
            <p className="max-w-md text-xs text-muted-foreground">
              {loadError}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void refreshApps().catch(() => {})}
            >
              <RotateCw className="size-3.5" />
              {t("retry")}
            </Button>
          </>
        ) : (
          <Loader2 className="size-5 animate-spin text-muted-foreground/60" />
        )}
      </div>
    )
  }

  const appList =
    listOpen || isMobile ? (
      // jenny fork: on the desktop the list is a card on the page's right,
      // like the conversations sidebar on the left (same glass, fill and
      // frame), and folds away from the window's top-right button. On a
      // phone it stays the strip above the page.
      <div
        className={cn("shrink-0", !isMobile && "w-60 p-2")}
        data-apps-list=""
      >
        <nav
          ref={navRef}
          aria-label={t("listLabel")}
          className={cn(
            "flex",
            isMobile
              ? "border-b border-border/50"
              : cn(
                  glassClassName({ material: "pane" }),
                  GLASS_CARD_CLASS,
                  "h-full flex-col overflow-hidden rounded-[1.125rem]"
                )
          )}
        >
          <Reorder.Group
            as="div"
            // 页面隐藏时重建：清掉还在进行的手势和位移。只放在列表上，不能放
            // 到包着应用页面的容器上（内置浏览器会重新加载）。
            key={active ? "active" : "hidden"}
            axis={isMobile ? "x" : "y"}
            values={shownIds}
            onReorder={handleReorder}
            className={cn(
              "flex min-h-0 min-w-0 flex-1 gap-1 p-1.5",
              isMobile ? "overflow-x-auto" : "flex-col overflow-y-auto"
            )}
            role="list"
          >
            {shown.map((app, index) => (
              <AppListItem
                key={app.id}
                app={app}
                status={statuses[app.id]}
                selected={app.id === selectedId}
                first={index === 0}
                last={index === shown.length - 1}
                axis={isMobile ? "x" : "y"}
                longPress={isCoarsePointer}
                draggable={active}
                onSelect={() => select(app.id)}
                onEdit={() => setEditing(app)}
                onDelete={() => setDeleting(app)}
                onMoveToEdge={(edge) => moveToEdge(app, edge)}
                onMoveByKey={(delta) => moveByKey(app, delta)}
                onDragEnd={() => handleDragEnd(app.id)}
                onDragCancel={() => setDrag(null)}
                onShowLog={() => setLogApp(app)}
              />
            ))}
          </Reorder.Group>
          <div
            className={cn(
              "flex shrink-0 items-center border-border/50 p-1.5",
              isMobile ? "border-l" : "border-t"
            )}
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={cn(
                "gap-2 text-muted-foreground",
                !isMobile && "w-full justify-start"
              )}
              disabled={apps.length >= MAX_APPS}
              title={
                apps.length >= MAX_APPS
                  ? t("tooMany", { max: MAX_APPS })
                  : undefined
              }
              data-apps-add=""
              onClick={() => setEditing(null)}
            >
              <Plus className="size-3.5" />
              <span className={cn(isMobile && "sr-only")}>{t("add")}</span>
            </Button>
          </div>
        </nav>
      </div>
    ) : null

  return (
    <div
      className={cn("flex h-full min-h-0", isMobile ? "flex-col" : "flex-row")}
      data-apps-page=""
    >
      {isMobile ? appList : null}
      <section className="relative min-h-0 min-w-0 flex-1">
        {apps.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
            <AppWindow className="size-10 text-muted-foreground/40" />
            <div className="text-sm font-medium">{t("empty")}</div>
            <p className="max-w-sm text-xs text-muted-foreground">
              {t("emptyHint")}
            </p>
            <Button type="button" size="sm" onClick={() => setEditing(null)}>
              <Plus className="size-3.5" />
              {t("add")}
            </Button>
          </div>
        ) : (
          // One pane per opened app, in list order. Only the one on screen
          // is displayed; the others are `display: none` (their pages kept
          // loaded), so they take no room and, unlike an empty positioned
          // box, cannot sit over the shown one and take its clicks.
          apps
            .filter((app) => paneIds.has(app.id))
            .map((app) => (
              <AppPane
                key={app.id}
                app={app}
                status={statuses[app.id]}
                active={app.id === selectedId}
                onShowLog={() => setLogApp(app)}
              />
            ))
        )}
      </section>
      {isMobile ? null : appList}
      <AppFormDialog
        open={editing !== undefined}
        onOpenChange={(open) => {
          if (!open) setEditing(undefined)
        }}
        app={editing ?? null}
        onSubmit={submitForm}
      />
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("delete.title", { name: deleting?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("delete.description")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("form.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-apps-delete-confirm=""
              onClick={() => {
                if (deleting) void save(withoutApp(apps, deleting.id))
              }}
            >
              {t("delete.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AppLogDialog
        app={logApp}
        onOpenChange={(open) => {
          if (!open) setLogApp(null)
        }}
      />
    </div>
  )
}

function AppListItem({
  app,
  status,
  selected,
  first,
  last,
  axis,
  longPress,
  draggable,
  onSelect,
  onEdit,
  onDelete,
  onMoveToEdge,
  onMoveByKey,
  onDragEnd,
  onDragCancel,
  onShowLog,
}: {
  app: WorkbenchApp
  status: WorkbenchAppStatus | undefined
  selected: boolean
  first: boolean
  last: boolean
  axis: "x" | "y"
  /** 主指针是手指：触屏按下要长按才拖（鼠标照旧按 4 像素算）。 */
  longPress: boolean
  draggable: boolean
  onSelect: () => void
  onEdit: () => void
  onDelete: () => void
  onMoveToEdge: (edge: "top" | "bottom") => void
  onMoveByKey: (delta: -1 | 1) => void
  onDragEnd: () => void
  onDragCancel: () => void
  onShowLog: () => void
}) {
  const t = useTranslations("Apps")
  const touchSort = draggable && longPress
  // 长按抬起了（还没等 Motion 报开始拖动）
  const [lifted, setLifted] = useState(false)
  const { dragControls, gestureHandlers } = useLongPressDrag({
    enabled: touchSort,
    onStart: () => setLifted(true),
    onEnd: () => setLifted(false),
  })
  // 钩子自带的 onDragStart / onDragEnd（长按收尾、吞掉拖完那次点击）要和下面的
  // 合在一起调，不能被展开顺序盖掉
  const {
    onPointerDown: longPressPointerDown,
    onDragStart: longPressDragStart,
    onDragEnd: longPressDragEnd,
    ...touchHandlers
  } = gestureHandlers
  // 这次按下已经拖起来了：松手那次点击是放下，不是打开。
  const draggedRef = useRef(false)
  const mountedRef = useRef(false)
  // 按下后还没过门槛时挂在 window 上的监听，调它摘掉。
  const stopWatchRef = useRef<(() => void) | null>(null)
  const [dragging, setDragging] = useState(false)

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stopWatchRef.current?.()
      dragControls.cancel()
      // 中途不能拖了（比如窗口缩到手机宽度）：取消的手势不报 onDragEnd，样式在这里摘掉
      setDragging(false)
      setLifted(false)
    }
  }, [dragControls, draggable, touchSort])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    stopWatchRef.current?.()
    draggedRef.current = false
    if (!draggable || event.button !== 0) return
    const target = event.target as Element
    // 菜单（含它挂到别处的弹出层）里的按下不算拖动
    if (!event.currentTarget.contains(target)) return
    if (target.closest("[data-app-menu]")) return
    if (touchSort) {
      // 不论手指还是鼠标都先交给长按钩子：它对鼠标不开计时器，但会开一个新的交互编号，上一次
      // 长按留下的「吞掉点击」标记就不会吞掉这次鼠标点击。
      longPressPointerDown(event)
      // 手指走长按；鼠标继续按 4 像素算拖动
      if (event.pointerType !== "mouse") return
    }
    const startX = event.clientX
    const startY = event.clientY
    const stop = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", stop)
      window.removeEventListener("pointercancel", stop)
      if (stopWatchRef.current === stop) stopWatchRef.current = null
    }
    const onMove = (move: PointerEvent) => {
      const distance = Math.hypot(move.clientX - startX, move.clientY - startY)
      if (distance <= DRAG_THRESHOLD) return
      stop()
      draggedRef.current = true
      // 拖动样式等 Motion 真的拖起来（onDragStart）再打开：过了门槛马上松手时
      // Motion 不进入拖动，也不会报 onDragEnd，在这里打开就关不掉了
      dragControls.start(move, { distanceThreshold: 0 })
    }
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", stop)
    window.addEventListener("pointercancel", stop)
    stopWatchRef.current = stop
  }

  const handleOpenClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    // 键盘触发的点击 detail 为 0，照常打开
    if (draggedRef.current && event.detail !== 0) return
    onSelect()
  }

  const handleOpenKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)
      return
    const delta =
      event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0
    if (delta === 0) return
    event.preventDefault()
    onMoveByKey(delta)
  }

  const display = appDisplayState(status)
  const startable = appStartable(app)
  const managed = status?.managed ?? false
  const run = (action: "start" | "stop" | "restart") => {
    void runAppAction(action, app.id).catch((error: unknown) => {
      toast.error(t(`toast.${action}Failed`, { name: app.name }), {
        description: toErrorMessage(error),
      })
    })
  }
  const launchLabel = !startable
    ? t("external")
    : app.launch === "auto"
      ? t("launchAuto")
      : t("launchManual")
  return (
    <Reorder.Item
      as="div"
      value={app.id}
      drag={draggable ? axis : false}
      dragListener={false}
      dragControls={dragControls}
      dragMomentum={false}
      layout="position"
      {...(touchSort ? touchHandlers : {})}
      onPointerDown={handlePointerDown}
      onDragStart={() => {
        if (touchSort) longPressDragStart()
        if (mountedRef.current) setDragging(true)
      }}
      onDragEnd={(event) => {
        if (touchSort) longPressDragEnd()
        // 页面隐藏、列表重建以后才到的迟到放下：不算
        if (!mountedRef.current) return
        setDragging(false)
        if (event.type === "pointercancel") onDragCancel()
        else onDragEnd()
      }}
      role="listitem"
      data-app-item={app.id}
      data-selected={selected || undefined}
      data-dragging={dragging || lifted || undefined}
      className={cn(
        "group relative flex min-w-44 shrink-0 select-none items-center rounded-lg md:min-w-0",
        selected && "bg-accent",
        dragging || lifted
          ? "z-10 cursor-grabbing bg-popover shadow-lg ring-1 ring-border"
          : "transition-colors duration-150 hover:bg-accent/60"
      )}
    >
      {draggable && !touchSort && axis === "y" ? (
        <span
          aria-hidden
          data-app-drag-handle=""
          className="pointer-events-none absolute top-1/2 left-0.5 -translate-y-1/2 text-muted-foreground/60 opacity-0 transition-opacity group-hover:opacity-100 group-data-[dragging]:opacity-100"
        >
          <GripVertical className="size-3" />
        </span>
      ) : null}
      <button
        type="button"
        onClick={handleOpenClick}
        onKeyDown={handleOpenKeyDown}
        data-app-open=""
        aria-current={selected ? "page" : undefined}
        className={cn(
          "flex min-w-0 flex-1 items-start gap-2 rounded-lg py-1.5 pr-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          draggable && !touchSort && axis === "y" ? "pl-4" : "pl-2"
        )}
      >
        <AppStatusDot state={display} className="mt-1.5" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[0.8125rem] font-medium">
            {app.name}
          </span>
          <span className="block truncate text-[0.6875rem] text-muted-foreground">
            {appAddressLabel(app.url)} · {launchLabel}
          </span>
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="mr-1 size-6 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
            title={t("actions.more")}
            aria-label={t("actions.more")}
            data-app-menu={app.id}
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          {startable && !managed && display !== "running" ? (
            <DropdownMenuItem onSelect={() => run("start")}>
              <Play />
              {t("actions.start")}
            </DropdownMenuItem>
          ) : null}
          {managed ? (
            <>
              <DropdownMenuItem onSelect={() => run("restart")}>
                <RotateCw />
                {t("actions.restart")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => run("stop")}>
                <Square />
                {t("actions.stop")}
              </DropdownMenuItem>
            </>
          ) : null}
          {startable ? (
            <DropdownMenuItem onSelect={onShowLog}>
              <FileText />
              {t("actions.viewLog")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={() => void openUrl(app.url)}>
            <ExternalLink />
            {t("actions.openInBrowser")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onEdit}>
            <Pencil />
            {t("actions.edit")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={first}
            onSelect={() => onMoveToEdge("top")}
          >
            <ArrowUpToLine />
            {t("actions.moveToTop")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={last}
            onSelect={() => onMoveToEdge("bottom")}
          >
            <ArrowDownToLine />
            {t("actions.moveToBottom")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={onDelete}>
            <Trash2 />
            {t("actions.delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </Reorder.Item>
  )
}
