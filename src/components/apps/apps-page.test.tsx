import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { toast } from "sonner"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  listWorkbenchApps,
  saveWorkbenchApps,
  startWorkbenchApp,
} from "@/lib/api"
import { subscribe } from "@/lib/platform"
import { MOBILE_LAYOUT_QUERY } from "@/lib/in-page-navigation"
import type {
  WorkbenchApp,
  WorkbenchAppStatus,
  WorkbenchAppsSnapshot,
} from "@/lib/types"
import { WORKBENCH_APPS_STATUS_EVENT } from "@/lib/workbench-apps"
import { useWorkbenchAppsStore } from "@/stores/workbench-apps-store"

import { AppsChromeActions, AppsPageTitle, AppsRouteLayer } from "./apps-page"

const route = vi.hoisted(() => ({ routeId: "apps" }))

// 假 Motion：jsdom 没有布局，判断不了拖过了哪一行。Group 把 onReorder 交给
// 测试，Item 按 value 交出 onDragEnd，测试自己调它们来模拟拖过、松手。
const motionFake = vi.hoisted(() => ({
  // 最近一次渲染的 Group 收到的 onReorder、axis
  group: new Map<"onReorder" | "axis", unknown>(),
  dragEnd: new Map<string, (event: Event) => void>(),
  // Motion 真的进入拖动时才调 onDragStart；测试自己调它来模拟
  dragStart: new Map<string, () => void>(),
  controls: { start: vi.fn(), cancel: vi.fn() },
}))
vi.mock("motion/react", () => {
  const MOTION_ONLY = new Set([
    "as",
    "values",
    "onReorder",
    "axis",
    "drag",
    "dragControls",
    "dragListener",
    "dragMomentum",
    "layout",
    "value",
    "onDragStart",
    "onDragEnd",
  ])
  const strip = (props: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(props).filter(([key]) => !MOTION_ONLY.has(key))
    )
  const Group = ({
    children,
    ...rest
  }: Record<string, unknown> & { children?: ReactNode }) => {
    motionFake.group.set("onReorder", rest.onReorder)
    motionFake.group.set("axis", rest.axis)
    return <div {...strip(rest)}>{children}</div>
  }
  const Item = ({
    children,
    ...rest
  }: Record<string, unknown> & { children?: ReactNode }) => {
    motionFake.dragEnd.set(
      rest.value as string,
      rest.onDragEnd as (event: Event) => void
    )
    motionFake.dragStart.set(
      rest.value as string,
      rest.onDragStart as () => void
    )
    return <div {...strip(rest)}>{children}</div>
  }
  return {
    Reorder: { Group, Item },
    useDragControls: () => motionFake.controls,
  }
})

vi.mock("@/lib/api", () => ({
  listWorkbenchApps: vi.fn(),
  saveWorkbenchApps: vi.fn(),
  startWorkbenchApp: vi.fn(),
  stopWorkbenchApp: vi.fn(),
  restartWorkbenchApp: vi.fn(),
  readWorkbenchAppLog: vi.fn().mockResolvedValue({ lines: [] }),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn().mockResolvedValue(() => {}),
  onTransportReconnect: vi.fn(() => () => {}),
  openUrl: vi.fn(),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ routeId: route.routeId }),
}))
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
}))
vi.mock("@/lib/browser/use-browser-capabilities", () => ({
  useBrowserCapabilities: () => ({ available: true }),
}))
// jsdom 里 isDesktop() 为假，这些测试走的是网页那条路：端口桥当作开着，
// 页面照常打开（打不开时的卡片见 app-pane.web.test.tsx）。
vi.mock("@/lib/browser/browser-bridge", async (importOriginal) => {
  const on = { enabled: true, ports: [0], publicHost: null, hostPattern: null }
  return {
    ...(await importOriginal<typeof import("@/lib/browser/browser-bridge")>()),
    bridgeStatus: () => Promise.resolve(on),
    bridgeStatusSnapshot: () => on,
  }
})
// The built-in browser itself is not what these tests are about: a marker
// naming the page it was given is enough.
vi.mock("@/components/browser/browser-tab-view", () => ({
  BrowserTabView: ({
    tab,
  }: {
    tab: { id: string; browser: { initialUrl: string } }
  }) => (
    <div
      data-testid="browser-view"
      data-tab-id={tab.id}
      data-url={tab.browser.initialUrl}
    />
  ),
}))

const mockList = vi.mocked(listWorkbenchApps)
const mockSave = vi.mocked(saveWorkbenchApps)
const mockStart = vi.mocked(startWorkbenchApp)

const JENNY: WorkbenchApp = {
  id: "jenny-loop",
  name: "Jenny board",
  url: "http://127.0.0.1:7500/",
  launch: "auto",
}
const BENCH: WorkbenchApp = {
  id: "benchself",
  name: "Bench board",
  url: "http://127.0.0.1:8377/",
  startCommand: "node bin/bench.mjs dashboard --port 8377",
  workingDir: "~/Projects/example-benchmark",
  launch: "manual",
}

const status = (
  id: string,
  patch: Partial<WorkbenchAppStatus> = {}
): WorkbenchAppStatus => ({
  id,
  reachable: false,
  process: "idle",
  managed: false,
  ...patch,
})

const snapshot = (
  apps: WorkbenchApp[],
  statuses: WorkbenchAppStatus[]
): WorkbenchAppsSnapshot => ({ apps, statuses })

function renderLayer() {
  const ui = () => (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AppsPageTitle />
      <AppsRouteLayer />
    </NextIntlClientProvider>
  )
  const result = render(ui())
  return { ...result, rerenderLayer: () => result.rerender(ui()) }
}

const item = (id: string) =>
  document.querySelector<HTMLElement>(`[data-app-item="${id}"]`)

const order = () =>
  [...document.querySelectorAll<HTMLElement>("[data-app-item]")].map(
    (el) => el.dataset.appItem
  )

const openButton = (id: string) => within(item(id)!).getAllByRole("button")[0]

// jsdom 没有 PointerEvent：用带坐标的 MouseEvent 以 pointer* 的名字派发。
// pointerType 不在 MouseEvent 的参数里，给了就直接挂到事件上。
const pointer = (
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  init: MouseEventInit & { pointerType?: string } = {}
) =>
  act(() => {
    const { pointerType, ...mouseInit } = init
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      button: 0,
      ...mouseInit,
    })
    if (pointerType)
      Object.defineProperty(event, "pointerType", { value: pointerType })
    target.dispatchEvent(event)
  })

// 等长按的计时器走完（钩子里是 500 毫秒）
const waitLongPress = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 550)))

const reorder = (ids: string[]) =>
  act(() => (motionFake.group.get("onReorder") as (ids: string[]) => void)(ids))
const release = (id: string, type = "pointerup") =>
  act(() => motionFake.dragEnd.get(id)?.(new MouseEvent(type)))
const liftOff = (id: string) => act(() => motionFake.dragStart.get(id)?.())

const ALPHA: WorkbenchApp = {
  id: "alpha",
  name: "Alpha",
  url: "http://127.0.0.1:8101/",
  launch: "manual",
}
const BETA: WorkbenchApp = { ...ALPHA, id: "beta", name: "Beta" }
const GAMMA: WorkbenchApp = { ...ALPHA, id: "gamma", name: "Gamma" }
const DELTA: WorkbenchApp = { ...ALPHA, id: "delta", name: "Delta" }

function savesEcho() {
  mockSave.mockImplementation(async (apps) =>
    snapshot(
      apps,
      apps.map((app) => status(app.id))
    )
  )
}

async function renderThree() {
  mockList.mockResolvedValue(
    snapshot(
      [ALPHA, BETA, GAMMA],
      [status(ALPHA.id), status(BETA.id), status(GAMMA.id)]
    )
  )
  const result = renderLayer()
  await waitFor(() => expect(item(GAMMA.id)).not.toBeNull())
  return result
}

async function openMenu(id: string) {
  const trigger = document.querySelector<HTMLElement>(`[data-app-menu="${id}"]`)
  if (!trigger) throw new Error(`no menu for ${id}`)
  await userEvent.click(trigger)
}

beforeEach(() => {
  vi.clearAllMocks()
  motionFake.group.clear()
  motionFake.dragEnd.clear()
  motionFake.dragStart.clear()
  route.routeId = "apps"
  useWorkbenchAppsStore.getState().reset()
  useWorkbenchAppsStore.setState({ listOpen: true })
  localStorage.clear()
  mockList.mockResolvedValue(
    snapshot(
      [JENNY, BENCH],
      [status(JENNY.id, { reachable: true }), status(BENCH.id)]
    )
  )
})

describe("AppsRouteLayer", () => {
  it("lists the saved apps with their states and opens the first one", async () => {
    renderLayer()
    await waitFor(() => expect(item(JENNY.id)).not.toBeNull())
    const jenny = item(JENNY.id)!
    expect(within(jenny).getByText("Jenny board")).toBeTruthy()
    expect(within(jenny).getByText(/127\.0\.0\.1:7500/)).toBeTruthy()
    expect(within(jenny).getByRole("img", { name: "Running" })).toBeTruthy()
    const bench = item(BENCH.id)!
    expect(within(bench).getByRole("img", { name: "Not running" })).toBeTruthy()
    expect(within(bench).getByText(/Manual start/)).toBeTruthy()

    // The first app answers, so its page is shown in the built-in browser.
    const view = await screen.findByTestId("browser-view")
    expect(view.dataset.url).toBe("http://127.0.0.1:7500/")
  })

  it("names the app on screen in the route's strip", async () => {
    renderLayer()
    await waitFor(() => expect(item(JENNY.id)).not.toBeNull())
    expect(screen.getByText("Apps")).toBeTruthy()
    expect(screen.getAllByText("Jenny board").length).toBeGreaterThan(1)
  })

  it("offers Start for a manual app, and asks the backend to start it", async () => {
    mockStart.mockResolvedValue(
      status(BENCH.id, { process: "starting", managed: true })
    )
    renderLayer()
    await waitFor(() => expect(item(BENCH.id)).not.toBeNull())
    await userEvent.click(within(item(BENCH.id)!).getAllByRole("button")[0])

    expect(await screen.findByText("Bench board is not started")).toBeTruthy()
    await userEvent.click(screen.getByRole("button", { name: "Start" }))
    expect(mockStart).toHaveBeenCalledWith(BENCH.id)
    expect(await screen.findByText("Starting Bench board…")).toBeTruthy()
  })

  it("shows the page once a status event says the app answers", async () => {
    let onStatus: ((list: WorkbenchAppStatus[]) => void) | undefined
    vi.mocked(subscribe).mockImplementation(async (event, handler) => {
      if (event === WORKBENCH_APPS_STATUS_EVENT) {
        onStatus = handler as (list: WorkbenchAppStatus[]) => void
      }
      return () => {}
    })
    mockList.mockResolvedValue(snapshot([BENCH], [status(BENCH.id)]))
    renderLayer()
    expect(await screen.findByText("Bench board is not started")).toBeTruthy()
    expect(screen.queryByTestId("browser-view")).toBeNull()

    act(() => onStatus?.([status(BENCH.id, { reachable: true })]))
    const view = await screen.findByTestId("browser-view")
    expect(view.dataset.url).toBe("http://127.0.0.1:8377/")
  })

  it("says an app without a command is started elsewhere", async () => {
    mockList.mockResolvedValue(snapshot([JENNY], [status(JENNY.id)]))
    renderLayer()
    expect(await screen.findByText("Jenny board is not running")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull()
  })

  it("explains a service that keeps failing", async () => {
    mockList.mockResolvedValue(
      snapshot(
        [BENCH],
        [
          status(BENCH.id, {
            process: "failed",
            problem: { kind: "gaveUp", attempts: 5 },
          }),
        ]
      )
    )
    renderLayer()
    expect(
      await screen.findByText("Bench board keeps failing to start")
    ).toBeTruthy()
    expect(screen.getByText(/5 times in a row/)).toBeTruthy()
  })

  it("adds an app through the form and selects it", async () => {
    mockSave.mockImplementation(async (apps) =>
      snapshot(
        apps,
        apps.map((app) => status(app.id))
      )
    )
    renderLayer()
    await waitFor(() => expect(item(JENNY.id)).not.toBeNull())

    await userEvent.click(screen.getByRole("button", { name: "Add app" }))
    const dialog = await screen.findByRole("dialog")
    await userEvent.type(within(dialog).getByLabelText("Name"), "Signals")
    await userEvent.type(
      within(dialog).getByLabelText("Address"),
      "127.0.0.1:8787"
    )
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }))

    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    const saved = mockSave.mock.calls[0][0]
    expect(saved.slice(0, 2)).toEqual([JENNY, BENCH])
    expect(saved[2]).toMatchObject({
      name: "Signals",
      url: "http://127.0.0.1:8787",
      startCommand: null,
      launch: "auto",
    })
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(useWorkbenchAppsStore.getState().selectedId).toBe(saved[2].id)
  })

  it("refuses an address that is not http and saves nothing", async () => {
    renderLayer()
    await waitFor(() => expect(item(JENNY.id)).not.toBeNull())
    await userEvent.click(screen.getByRole("button", { name: "Add app" }))
    const dialog = await screen.findByRole("dialog")
    await userEvent.type(within(dialog).getByLabelText("Name"), "Files")
    await userEvent.type(
      within(dialog).getByLabelText("Address"),
      "file:///etc/hosts"
    )
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }))
    expect(within(dialog).getByRole("alert").textContent).toMatch(
      /http or https/
    )
    expect(mockSave).not.toHaveBeenCalled()
  })

  it("keeps the form open with what was typed when the save fails", async () => {
    mockSave.mockRejectedValue(new Error("disk full"))
    renderLayer()
    await waitFor(() => expect(item(JENNY.id)).not.toBeNull())
    await userEvent.click(screen.getByRole("button", { name: "Add app" }))
    const dialog = await screen.findByRole("dialog")
    await userEvent.type(within(dialog).getByLabelText("Name"), "Signals")
    await userEvent.type(within(dialog).getByLabelText("Address"), "x:1")
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }))
    await waitFor(() => expect(mockSave).toHaveBeenCalled())
    expect(screen.getByRole("dialog")).toBeTruthy()
    expect(
      (within(dialog).getByLabelText("Name") as HTMLInputElement).value
    ).toBe("Signals")
  })

  it("deletes an app after confirming", async () => {
    mockSave.mockImplementation(async (apps) =>
      snapshot(
        apps,
        apps.map((app) => status(app.id))
      )
    )
    renderLayer()
    await waitFor(() => expect(item(BENCH.id)).not.toBeNull())
    await openMenu(BENCH.id)
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Delete" })
    )
    const confirm = await screen.findByRole("alertdialog")
    expect(within(confirm).getByText("Delete Bench board?")).toBeTruthy()
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Delete" })
    )
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith([JENNY]))
    await waitFor(() => expect(item(BENCH.id)).toBeNull())
  })

  it("moves an app to the bottom or the top from its menu", async () => {
    savesEcho()
    await renderThree()

    await openMenu(ALPHA.id)
    expect(screen.queryByRole("menuitem", { name: "Move up" })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Move down" })).toBeNull()
    expect(
      screen
        .getByRole("menuitem", { name: "Move to top" })
        .hasAttribute("data-disabled")
    ).toBe(true)
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Move to bottom" })
    )
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    expect(mockSave).toHaveBeenLastCalledWith([BETA, GAMMA, ALPHA])
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Moved to position 3",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        })
      )
    )
    await waitFor(() => expect(order()).toEqual(["beta", "gamma", "alpha"]))

    await openMenu(ALPHA.id)
    expect(
      screen
        .getByRole("menuitem", { name: "Move to bottom" })
        .hasAttribute("data-disabled")
    ).toBe(true)
    await userEvent.click(screen.getByRole("menuitem", { name: "Move to top" }))
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(2))
    expect(mockSave).toHaveBeenLastCalledWith([ALPHA, BETA, GAMMA])
    await waitFor(() =>
      expect(toast.success).toHaveBeenLastCalledWith(
        "Moved to position 1",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        })
      )
    )
  })

  it("is not drawn before the first visit, but keeps the statuses current", async () => {
    route.routeId = "tasks"
    renderLayer()
    await waitFor(() => expect(mockList).toHaveBeenCalled())
    expect(document.querySelector("[data-apps-route-layer]")).toBeNull()
    await waitFor(() =>
      expect(useWorkbenchAppsStore.getState().statuses[JENNY.id]).toBeTruthy()
    )
  })

  it("stays mounted, hidden and inert, while another route is up", async () => {
    const { rerenderLayer } = renderLayer()
    const view = await screen.findByTestId("browser-view")
    const layer = document.querySelector<HTMLElement>(
      "[data-apps-route-layer]"
    )!
    expect(layer.hasAttribute("inert")).toBe(false)

    route.routeId = "tasks"
    rerenderLayer()
    expect(layer.isConnected).toBe(true)
    expect(layer.hasAttribute("inert")).toBe(true)
    expect(layer.className).toMatch(/invisible/)
    // The page itself was not torn down: the same element is still there.
    expect(screen.getByTestId("browser-view")).toBe(view)

    route.routeId = "apps"
    rerenderLayer()
    expect(layer.hasAttribute("inert")).toBe(false)
    expect(screen.getByTestId("browser-view")).toBe(view)
  })

  it("keeps an opened page loaded while another app is on screen", async () => {
    mockList.mockResolvedValue(
      snapshot(
        [JENNY, BENCH],
        [
          status(JENNY.id, { reachable: true }),
          status(BENCH.id, { reachable: true }),
        ]
      )
    )
    renderLayer()
    const first = await screen.findByTestId("browser-view")
    await userEvent.click(within(item(BENCH.id)!).getAllByRole("button")[0])
    await waitFor(() =>
      expect(screen.getAllByTestId("browser-view")).toHaveLength(2)
    )
    expect(first.isConnected).toBe(true)
    const pane = document.querySelector<HTMLElement>(
      `[data-app-pane="${JENNY.id}"]`
    )!
    expect(pane.className).toMatch(/\bhidden\b/)
    // Nothing but the panes themselves in the page's slot: a positioned box
    // around a hidden pane would sit over the shown one and take its clicks.
    const slot = pane.closest("section")!
    expect(
      [...slot.children].every((el) => el.hasAttribute("data-app-pane"))
    ).toBe(true)
  })

  it("offers a retry when the list cannot be read", async () => {
    mockList.mockRejectedValueOnce(new Error("server down"))
    renderLayer()
    expect(await screen.findByText("Couldn't load the apps")).toBeTruthy()
    expect(screen.getByText("server down")).toBeTruthy()
    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(item(JENNY.id)).not.toBeNull())
  })

  it("shows the empty state with an add button when there are no apps", async () => {
    mockList.mockResolvedValue(snapshot([], []))
    renderLayer()
    expect(await screen.findByText("No apps yet")).toBeTruthy()
    expect(screen.getAllByRole("button", { name: "Add app" }).length).toBe(2)
  })

  it("adds the first app from the empty state of a fresh install", async () => {
    savesEcho()
    mockList.mockResolvedValue(snapshot([], []))
    renderLayer()
    expect(await screen.findByText("No apps yet")).toBeTruthy()
    expect(order()).toEqual([])
    const page = document.querySelector<HTMLElement>(
      "[data-apps-page] section"
    )!
    await userEvent.click(within(page).getByRole("button", { name: "Add app" }))
    const dialog = await screen.findByRole("dialog")
    await userEvent.type(within(dialog).getByLabelText("Name"), "Signals")
    await userEvent.type(
      within(dialog).getByLabelText("Address"),
      "127.0.0.1:8787"
    )
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }))

    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    const saved = mockSave.mock.calls[0][0]
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      name: "Signals",
      url: "http://127.0.0.1:8787",
    })
    await waitFor(() => expect(order()).toEqual([saved[0].id]))
    expect(within(item(saved[0].id)!).getByText("Signals")).toBeTruthy()
    expect(useWorkbenchAppsStore.getState().selectedId).toBe(saved[0].id)
    expect(screen.queryByText("No apps yet")).toBeNull()
  })

  it("draws the list as a card on the page's right that the corner button folds", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <AppsChromeActions buttonClassName="" iconClassName="" />
        <AppsRouteLayer />
      </NextIntlClientProvider>
    )
    await waitFor(() => expect(item(JENNY.id)).not.toBeNull())
    const page = document.querySelector("[data-apps-page]")!
    const list = document.querySelector("[data-apps-list]")!
    // After the page's own pane: the list sits on the right.
    expect(page.lastElementChild).toBe(list)
    expect(list.querySelector("nav")?.className).toContain("lg-card")

    const toggle = screen.getByRole("button", {
      name: "Show or hide the app list",
    })
    expect(toggle.getAttribute("aria-pressed")).toBe("true")
    await userEvent.click(toggle)
    expect(document.querySelector("[data-apps-list]")).toBeNull()
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    expect(localStorage.getItem("jenny:apps-list-open")).toBe("0")
    // The app's page stays on screen while the list is folded.
    expect(screen.getByTestId("browser-view")).toBeTruthy()

    await userEvent.click(toggle)
    expect(item(JENNY.id)).not.toBeNull()
  })
})

describe("dragging the list", () => {
  it("opens an app on a click, but not on a press that drags past 4 pixels", async () => {
    await renderThree()
    const beta = openButton(BETA.id)

    // 4 像素以内松手：是一次点击，打开应用
    pointer(beta, "pointerdown", 10, 10)
    pointer(window, "pointermove", 13, 12)
    pointer(window, "pointerup", 13, 12)
    expect(motionFake.controls.start).not.toHaveBeenCalled()
    fireEvent.click(beta, { detail: 1 })
    expect(useWorkbenchAppsStore.getState().selectedId).toBe(BETA.id)

    // 超过 4 像素：开始拖动，松手那次点击是放下，不打开
    const gamma = openButton(GAMMA.id)
    pointer(gamma, "pointerdown", 10, 10)
    pointer(window, "pointermove", 15, 10)
    expect(motionFake.controls.start).toHaveBeenCalledTimes(1)
    expect(motionFake.controls.start.mock.calls[0][1]).toEqual({
      distanceThreshold: 0,
    })
    fireEvent.click(gamma, { detail: 1 })
    expect(useWorkbenchAppsStore.getState().selectedId).toBe(BETA.id)

    // 键盘触发的点击（detail 为 0）始终打开
    fireEvent.click(gamma, { detail: 0 })
    expect(useWorkbenchAppsStore.getState().selectedId).toBe(GAMMA.id)
  })

  it("does not drag from the row's menu button", async () => {
    await renderThree()
    const menu = document.querySelector<HTMLElement>(
      `[data-app-menu="${BETA.id}"]`
    )!
    pointer(menu, "pointerdown", 10, 10)
    pointer(window, "pointermove", 60, 60)
    expect(motionFake.controls.start).not.toHaveBeenCalled()
  })

  it("shows a drag handle on the hovered row only", async () => {
    await renderThree()
    for (const id of [ALPHA.id, BETA.id, GAMMA.id]) {
      const handle = item(id)!.querySelector<HTMLElement>(
        "[data-app-drag-handle]"
      )
      expect(handle).not.toBeNull()
      expect(handle!.getAttribute("aria-hidden")).toBe("true")
      expect(handle!.className).toMatch(/\bopacity-0\b/)
      expect(handle!.className).toContain("group-hover:opacity-100")
      expect(handle!.className).toContain("group-data-[dragging]:opacity-100")
      expect(handle!.className).toContain("pointer-events-none")
    }
    // Motion 真的拖起来的那一行才标上 data-dragging，把手跟着显示；放下就摘掉
    const gamma = openButton(GAMMA.id)
    expect(item(GAMMA.id)!.hasAttribute("data-dragging")).toBe(false)
    pointer(gamma, "pointerdown", 10, 10)
    pointer(window, "pointermove", 10, 30)
    liftOff(GAMMA.id)
    expect(item(GAMMA.id)!.hasAttribute("data-dragging")).toBe(true)
    release(GAMMA.id)
    expect(item(GAMMA.id)!.hasAttribute("data-dragging")).toBe(false)
  })

  it("does not stay lifted when a press past 4 pixels is released before Motion drags", async () => {
    await renderThree()
    const gamma = openButton(GAMMA.id)
    // 过了 4 像素马上松手：Motion 没进入拖动，onDragStart / onDragEnd 都不来
    pointer(gamma, "pointerdown", 10, 10)
    pointer(window, "pointermove", 10, 30)
    expect(motionFake.controls.start).toHaveBeenCalledTimes(1)
    pointer(window, "pointerup", 10, 30)
    const row = item(GAMMA.id)!
    expect(row.hasAttribute("data-dragging")).toBe(false)
    expect(row.className).not.toContain("cursor-grabbing")
  })

  it("follows a drag across three rows and saves the list once, on release", async () => {
    savesEcho()
    await renderThree()
    reorder(["alpha", "gamma", "beta"])
    expect(order()).toEqual(["alpha", "gamma", "beta"])
    reorder(["gamma", "alpha", "beta"])
    expect(order()).toEqual(["gamma", "alpha", "beta"])
    expect(mockSave).not.toHaveBeenCalled()

    release(GAMMA.id)
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    expect(mockSave).toHaveBeenCalledWith([GAMMA, ALPHA, BETA])
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(order()).toEqual(["gamma", "alpha", "beta"])
    expect(mockSave).toHaveBeenCalledTimes(1)
  })

  it("does not save a drag released where it started", async () => {
    await renderThree()
    reorder(["alpha", "gamma", "beta"])
    reorder(["alpha", "beta", "gamma"])
    release(GAMMA.id)
    await act(async () => {})
    expect(mockSave).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(order()).toEqual(["alpha", "beta", "gamma"])
  })

  it("saves the dragged order over the list as it is at release", async () => {
    savesEcho()
    await renderThree()
    reorder(["gamma", "alpha", "beta"])
    // 拖动中别的窗口加了一个应用
    act(() =>
      useWorkbenchAppsStore.getState().applySnapshot(
        snapshot(
          [ALPHA, BETA, GAMMA, DELTA],
          [ALPHA, BETA, GAMMA, DELTA].map((app) => status(app.id))
        )
      )
    )
    expect(order()).toEqual(["gamma", "alpha", "beta", "delta"])
    release(GAMMA.id)
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    expect(mockSave).toHaveBeenCalledWith([GAMMA, ALPHA, BETA, DELTA])
  })

  it("says where the app went and undoes the move", async () => {
    savesEcho()
    await renderThree()
    reorder(["alpha", "gamma", "beta"])
    release(GAMMA.id)
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    const [message, options] = vi.mocked(toast.success).mock.calls[0]
    expect(message).toBe("Moved to position 2")
    const action = (
      options as { action: { label: string; onClick: () => void } }
    ).action
    expect(action.label).toBe("Undo")

    act(() => action.onClick())
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(2))
    expect(mockSave).toHaveBeenLastCalledWith([ALPHA, BETA, GAMMA])
    await waitFor(() => expect(order()).toEqual(["alpha", "beta", "gamma"]))
    // 撤销本身不再弹撤销
    expect(toast.success).toHaveBeenCalledTimes(1)
  })

  it("puts the list back when the dragged order cannot be saved", async () => {
    mockSave.mockRejectedValue(new Error("disk full"))
    await renderThree()
    reorder(["gamma", "alpha", "beta"])
    release(GAMMA.id)
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't save the apps",
        expect.objectContaining({ description: "disk full" })
      )
    )
    await waitFor(() => expect(order()).toEqual(["alpha", "beta", "gamma"]))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("drops a drag the page is hidden in the middle of", async () => {
    const { rerenderLayer } = await renderThree()
    reorder(["gamma", "alpha", "beta"])
    const lateDrop = motionFake.dragEnd.get(GAMMA.id)!

    route.routeId = "tasks"
    rerenderLayer()
    // 隐藏后才到的迟到放下也不保存
    act(() => lateDrop(new MouseEvent("pointerup")))
    // 隐藏时 Motion 再报的换位不算
    reorder(["beta", "alpha", "gamma"])
    await act(async () => {})
    expect(mockSave).not.toHaveBeenCalled()

    route.routeId = "apps"
    rerenderLayer()
    expect(order()).toEqual(["alpha", "beta", "gamma"])
    release(GAMMA.id)
    await act(async () => {})
    expect(mockSave).not.toHaveBeenCalled()
  })

  it("cancels the pointer watch and Motion gesture when the page hides", async () => {
    const { rerenderLayer } = await renderThree()
    const removed = vi.spyOn(window, "removeEventListener")
    pointer(openButton(BETA.id), "pointerdown", 10, 10)
    pointer(window, "pointermove", 11, 11)

    route.routeId = "tasks"
    rerenderLayer()
    const types = removed.mock.calls.map(([type]) => type)
    expect(types).toEqual(
      expect.arrayContaining(["pointermove", "pointerup", "pointercancel"])
    )
    expect(motionFake.controls.cancel).toHaveBeenCalled()

    pointer(window, "pointermove", 80, 80)
    expect(motionFake.controls.start).not.toHaveBeenCalled()
    removed.mockRestore()
  })

  it("removes a pending pointer watch when the list unmounts", async () => {
    const { unmount } = await renderThree()
    const removed = vi.spyOn(window, "removeEventListener")
    pointer(openButton(BETA.id), "pointerdown", 10, 10)

    unmount()
    const types = removed.mock.calls.map(([type]) => type)
    expect(types).toEqual(
      expect.arrayContaining(["pointermove", "pointerup", "pointercancel"])
    )
    expect(motionFake.controls.cancel).toHaveBeenCalled()

    pointer(window, "pointermove", 80, 80)
    expect(motionFake.controls.start).not.toHaveBeenCalled()
    removed.mockRestore()
  })

  it("discards a cancelled gesture without saving", async () => {
    await renderThree()
    reorder(["gamma", "alpha", "beta"])
    release(GAMMA.id, "pointercancel")
    await act(async () => {})
    expect(mockSave).not.toHaveBeenCalled()
    expect(order()).toEqual(["alpha", "beta", "gamma"])
  })
})

describe("moving a row with the keyboard", () => {
  const altKey = (
    target: HTMLElement,
    key: string,
    init: KeyboardEventInit = {}
  ) => fireEvent.keyDown(target, { key, altKey: true, ...init })

  it("moves the focused row one place with Option+Arrow, and keeps it focused", async () => {
    savesEcho()
    await renderThree()
    const beta = openButton(BETA.id)
    act(() => beta.focus())
    // 浏览器里重排时被挪动的行会丢掉焦点；jsdom 不会，这里照浏览器的样子丢一次
    const list = item(BETA.id)!.parentElement!
    const dropFocus = new MutationObserver((records) => {
      const moved = records.some((r) =>
        [...r.addedNodes].some((node) => node.contains(document.activeElement))
      )
      if (moved) (document.activeElement as HTMLElement).blur()
    })
    dropFocus.observe(list, { childList: true })
    altKey(beta, "ArrowDown")
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    expect(mockSave).toHaveBeenCalledWith([ALPHA, GAMMA, BETA])
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Moved to position 3",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        })
      )
    )
    await waitFor(() => expect(order()).toEqual(["alpha", "gamma", "beta"]))
    await waitFor(() =>
      expect(document.activeElement).toBe(openButton(BETA.id))
    )
    dropFocus.disconnect()

    // 首行 Alt+↑、末行 Alt+↓ 不保存
    altKey(openButton(ALPHA.id), "ArrowUp")
    altKey(openButton(BETA.id), "ArrowDown")
    // 同时按着别的修饰键不处理
    altKey(openButton(GAMMA.id), "ArrowUp", { metaKey: true })
    altKey(openButton(GAMMA.id), "ArrowUp", { ctrlKey: true })
    altKey(openButton(GAMMA.id), "ArrowUp", { shiftKey: true })
    // 不按 Alt 不处理
    fireEvent.keyDown(openButton(GAMMA.id), { key: "ArrowUp" })
    await act(async () => {})
    expect(mockSave).toHaveBeenCalledTimes(1)
  })

  it("ignores Option+Arrow while a drag or a save is going on", async () => {
    let finish: (() => void) | undefined
    mockSave.mockImplementation(
      (apps) =>
        new Promise((resolve) => {
          finish = () =>
            resolve(
              snapshot(
                apps,
                apps.map((app) => status(app.id))
              )
            )
        })
    )
    await renderThree()
    // 拖动中
    reorder(["alpha", "gamma", "beta"])
    altKey(openButton(ALPHA.id), "ArrowDown")
    await act(async () => {})
    expect(mockSave).not.toHaveBeenCalled()
    // 松手后保存中
    release(GAMMA.id)
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    altKey(openButton(ALPHA.id), "ArrowDown")
    await act(async () => {})
    expect(mockSave).toHaveBeenCalledTimes(1)
    await act(async () => finish?.())
    await waitFor(() => expect(order()).toEqual(["alpha", "gamma", "beta"]))
  })

  it("puts a keyboard move back when it cannot be saved", async () => {
    mockSave.mockRejectedValue(new Error("disk full"))
    await renderThree()
    altKey(openButton(ALPHA.id), "ArrowDown")
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    expect(mockSave).toHaveBeenCalledWith([BETA, ALPHA, GAMMA])
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't save the apps",
        expect.objectContaining({ description: "disk full" })
      )
    )
    await waitFor(() => expect(order()).toEqual(["alpha", "beta", "gamma"]))
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe("on a phone", () => {
  beforeEach(() => {
    // 手机布局、主指针是手指
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches:
            query === MOBILE_LAYOUT_QUERY || query === "(pointer: coarse)",
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        }) as unknown as MediaQueryList
    )
  })
  afterEach(() => {
    vi.mocked(window.matchMedia).mockRestore()
  })

  it("drags a row across after a long press and saves once", async () => {
    savesEcho()
    await renderThree()
    expect(motionFake.group.get("axis")).toBe("x")
    // 手机上不显示拖动把手
    expect(document.querySelector("[data-app-drag-handle]")).toBeNull()
    const before = useWorkbenchAppsStore.getState().selectedId
    expect(before).not.toBe(BETA.id)

    const beta = openButton(BETA.id)
    pointer(beta, "pointerdown", 10, 10, { pointerType: "touch" })
    await waitLongPress()
    expect(motionFake.controls.start).toHaveBeenCalledTimes(1)
    expect(item(BETA.id)!.hasAttribute("data-dragging")).toBe(true)

    liftOff(BETA.id)
    reorder(["beta", "alpha", "gamma"])
    expect(order()).toEqual(["beta", "alpha", "gamma"])
    expect(mockSave).not.toHaveBeenCalled()
    pointer(beta, "pointerup", 10, 10, { pointerType: "touch" })
    release(BETA.id)
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    expect(mockSave).toHaveBeenCalledWith([BETA, ALPHA, GAMMA])

    // 长按松手后的那次点击不打开应用
    fireEvent.click(openButton(BETA.id), { detail: 1 })
    expect(useWorkbenchAppsStore.getState().selectedId).toBe(before)
    expect(mockSave).toHaveBeenCalledTimes(1)
  })

  it("scrolls on a plain swipe and opens an app on a tap", async () => {
    await renderThree()
    const beta = openButton(BETA.id)
    // 按下后 500 毫秒内横移超过 10 像素：是滚动，不开始拖
    pointer(beta, "pointerdown", 10, 10, { pointerType: "touch" })
    pointer(beta, "pointermove", 30, 10, { pointerType: "touch" })
    await waitLongPress()
    pointer(beta, "pointerup", 30, 10, { pointerType: "touch" })
    expect(motionFake.controls.start).not.toHaveBeenCalled()

    // 轻点打开应用
    pointer(beta, "pointerdown", 10, 10, { pointerType: "touch" })
    pointer(beta, "pointerup", 10, 10, { pointerType: "touch" })
    fireEvent.click(beta, { detail: 1 })
    expect(useWorkbenchAppsStore.getState().selectedId).toBe(BETA.id)
    expect(motionFake.controls.start).not.toHaveBeenCalled()
  })

  it("does not lift a row on a long press on its menu button", async () => {
    await renderThree()
    const menu = document.querySelector<HTMLElement>(
      `[data-app-menu="${BETA.id}"]`
    )!
    pointer(menu, "pointerdown", 10, 10, { pointerType: "touch" })
    await waitLongPress()
    pointer(menu, "pointerup", 10, 10, { pointerType: "touch" })
    expect(motionFake.controls.start).not.toHaveBeenCalled()
  })

  it("still drags with a mouse on a touch-first device", async () => {
    await renderThree()
    const gamma = openButton(GAMMA.id)
    pointer(gamma, "pointerdown", 10, 10, { pointerType: "mouse" })
    pointer(window, "pointermove", 13, 10, { pointerType: "mouse" })
    expect(motionFake.controls.start).not.toHaveBeenCalled()
    // 过了 4 像素马上开始拖，不等长按
    pointer(window, "pointermove", 20, 10, { pointerType: "mouse" })
    expect(motionFake.controls.start).toHaveBeenCalledTimes(1)
    expect(motionFake.controls.start.mock.calls[0][1]).toEqual({
      distanceThreshold: 0,
    })
  })

  it("opens an app on a mouse click after a long press that made no click", async () => {
    await renderThree()
    const beta = openButton(BETA.id)
    // 触屏长按，但没有产生点击（iOS Safari 长按后不发 click）
    pointer(beta, "pointerdown", 10, 10, { pointerType: "touch" })
    await waitLongPress()
    expect(motionFake.controls.start).toHaveBeenCalledTimes(1)
    pointer(beta, "pointerup", 10, 10, { pointerType: "touch" })
    release(BETA.id)
    await act(async () => {})

    // 再用鼠标点这一行：照常打开
    pointer(beta, "pointerdown", 10, 10, { pointerType: "mouse" })
    pointer(window, "pointerup", 10, 10, { pointerType: "mouse" })
    fireEvent.click(beta, { detail: 1 })
    expect(useWorkbenchAppsStore.getState().selectedId).toBe(BETA.id)
  })
})
