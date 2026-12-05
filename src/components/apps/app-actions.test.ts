import { beforeEach, describe, expect, it, vi } from "vitest"

import { buildFileTabId } from "@/lib/file-tab-id"
import type { WorkbenchApp } from "@/lib/types"
import { appSurfaceId } from "@/lib/workbench-apps"
import { useWorkbenchAppsStore } from "@/stores/workbench-apps-store"

import {
  applyAppsSnapshot,
  appsInOrder,
  movedApp,
  movedAppTo,
  refreshApps,
  withApp,
  withoutApp,
} from "./app-actions"

const mocks = vi.hoisted(() => ({
  open: new Set<string>(),
  release: vi.fn(),
  list: vi.fn(),
}))

vi.mock("@/lib/api", () => ({ listWorkbenchApps: mocks.list }))
vi.mock("@/lib/browser/browser-tab-store", () => ({
  getBrowserTabState: (key: string) => (mocks.open.has(key) ? {} : null),
  releaseBrowserTab: mocks.release,
}))

const app = (id: string, url = `http://127.0.0.1/${id}`): WorkbenchApp => ({
  id,
  name: id,
  url,
  launch: "manual",
})

const storeKey = (a: WorkbenchApp) =>
  buildFileTabId({ kind: "browser", id: appSurfaceId(a) })

beforeEach(() => {
  mocks.open.clear()
  mocks.release.mockClear()
  useWorkbenchAppsStore.getState().reset()
})

describe("list edits", () => {
  const list = [app("a"), app("b"), app("c")]

  it("replaces an app in place, or adds it at the end", () => {
    const renamed = { ...app("b"), name: "B" }
    expect(withApp(list, renamed)).toEqual([list[0], renamed, list[2]])
    expect(withApp(list, app("d")).map((x) => x.id)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ])
  })

  it("removes an app", () => {
    expect(withoutApp(list, "b").map((x) => x.id)).toEqual(["a", "c"])
  })

  it("moves an app, and leaves the list alone at either end", () => {
    expect(movedApp(list, "a", 1).map((x) => x.id)).toEqual(["b", "a", "c"])
    expect(movedApp(list, "c", -2).map((x) => x.id)).toEqual(["c", "a", "b"])
    expect(movedApp(list, "a", -1)).toBe(list)
    expect(movedApp(list, "c", 1)).toBe(list)
    expect(movedApp(list, "nope", 1)).toBe(list)
  })

  it("moves an app to a place, and leaves the list alone when it is there", () => {
    expect(movedAppTo(list, "c", 0).map((x) => x.id)).toEqual(["c", "a", "b"])
    expect(movedAppTo(list, "a", 2).map((x) => x.id)).toEqual(["b", "c", "a"])
    expect(movedAppTo(list, "b", 2).map((x) => x.id)).toEqual(["a", "c", "b"])
    expect(movedAppTo(list, "b", 1)).toBe(list)
    expect(movedAppTo(list, "a", -1)).toBe(list)
    expect(movedAppTo(list, "a", 3)).toBe(list)
    expect(movedAppTo(list, "nope", 0)).toBe(list)
  })

  it("puts the apps in a given order, keeping ones it does not name", () => {
    expect(appsInOrder(list, ["c", "a", "b"]).map((x) => x.id)).toEqual([
      "c",
      "a",
      "b",
    ])
    // 没点名的排在后面，保持原来的相对顺序
    const longer = [app("a"), app("b"), app("c"), app("d")]
    expect(appsInOrder(longer, ["c", "a"]).map((x) => x.id)).toEqual([
      "c",
      "a",
      "b",
      "d",
    ])
    // 点了名、列表里已经没有的丢掉
    expect(appsInOrder(list, ["gone", "b", "a", "c"]).map((x) => x.id)).toEqual(
      ["b", "a", "c"]
    )
  })
})

describe("applyAppsSnapshot", () => {
  it("closes the pages of apps removed or moved to another address", () => {
    const kept = app("kept")
    const removed = app("removed")
    const moved = app("moved")
    useWorkbenchAppsStore
      .getState()
      .applySnapshot({ apps: [kept, removed, moved], statuses: [] })
    for (const a of [kept, removed, moved]) mocks.open.add(storeKey(a))

    applyAppsSnapshot({
      apps: [kept, { ...moved, url: "http://127.0.0.1:1/" }],
      statuses: [],
    })

    expect(mocks.release.mock.calls.map(([key]) => key)).toEqual([
      storeKey(removed),
      storeKey(moved),
    ])
    expect(useWorkbenchAppsStore.getState().apps.map((a) => a.id)).toEqual([
      "kept",
      "moved",
    ])
  })

  it("leaves alone a page that was never opened", () => {
    useWorkbenchAppsStore
      .getState()
      .applySnapshot({ apps: [app("a")], statuses: [] })
    applyAppsSnapshot({ apps: [], statuses: [] })
    expect(mocks.release).not.toHaveBeenCalled()
  })
})

describe("refreshApps", () => {
  it("keeps a readable reason when the request rejects with a plain object", async () => {
    // web transport 非 2xx 时 throw 的是解析出来的错误体，不是 Error
    const body = { error: "boom" }
    mocks.list.mockRejectedValueOnce(body)
    await expect(refreshApps()).rejects.toBe(body)
    expect(useWorkbenchAppsStore.getState().loadError).toBe("boom")
  })

  it("shows the backend's message for an app error body", async () => {
    mocks.list.mockRejectedValueOnce({ code: "internal", message: "disk full" })
    await expect(refreshApps()).rejects.toBeTruthy()
    expect(useWorkbenchAppsStore.getState().loadError).toBe("disk full")
  })
})
