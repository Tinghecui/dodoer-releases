"use client"

import {
  listWorkbenchApps,
  restartWorkbenchApp,
  saveWorkbenchApps,
  startWorkbenchApp,
  stopWorkbenchApp,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import {
  getBrowserTabState,
  releaseBrowserTab,
} from "@/lib/browser/browser-tab-store"
import { buildFileTabId } from "@/lib/file-tab-id"
import type { WorkbenchApp, WorkbenchAppsSnapshot } from "@/lib/types"
import { staleAppSurfaces } from "@/lib/workbench-apps"
import { useWorkbenchAppsStore } from "@/stores/workbench-apps-store"

/**
 * Take a list as the current one — from a read, another window's save
 * (`workbench-apps://changed`), or our own save's answer. The pages of apps
 * it no longer shows (removed, or moved to another address) are closed here,
 * so every window drops them, not only the one that saved.
 */
export function applyAppsSnapshot(snapshot: WorkbenchAppsSnapshot): void {
  const before = useWorkbenchAppsStore.getState().apps
  for (const surfaceId of staleAppSurfaces(before, snapshot.apps)) {
    const storeKey = buildFileTabId({ kind: "browser", id: surfaceId })
    if (getBrowserTabState(storeKey)) releaseBrowserTab(storeKey)
  }
  useWorkbenchAppsStore.getState().applySnapshot(snapshot)
}

/** Read the list and every status; failures are kept for the page to show. */
export async function refreshApps(): Promise<void> {
  try {
    applyAppsSnapshot(await listWorkbenchApps())
  } catch (error) {
    useWorkbenchAppsStore.getState().setLoadError(toErrorMessage(error))
    throw error
  }
}

/** Save `apps` as the whole list. */
export async function saveApps(apps: WorkbenchApp[]): Promise<void> {
  applyAppsSnapshot(await saveWorkbenchApps(apps))
}

/** The list with `app` in place of the one with its id, or added at the end. */
export function withApp(
  apps: readonly WorkbenchApp[],
  app: WorkbenchApp
): WorkbenchApp[] {
  const index = apps.findIndex((existing) => existing.id === app.id)
  if (index === -1) return [...apps, app]
  const next = [...apps]
  next[index] = app
  return next
}

/** The list without the app `id`. */
export function withoutApp(
  apps: readonly WorkbenchApp[],
  id: string
): WorkbenchApp[] {
  return apps.filter((app) => app.id !== id)
}

/** The list with app `id` moved `delta` places; the same list when it would
 *  fall off an end. */
export function movedApp(
  apps: readonly WorkbenchApp[],
  id: string,
  delta: number
): readonly WorkbenchApp[] {
  const from = apps.findIndex((app) => app.id === id)
  return movedAppTo(apps, id, from + delta)
}

/** The list with app `id` moved to index `to`; the same list (the same
 *  array) when it is already there, `to` is off the list, or there is no
 *  such app. */
export function movedAppTo(
  apps: readonly WorkbenchApp[],
  id: string,
  to: number
): readonly WorkbenchApp[] {
  const from = apps.findIndex((app) => app.id === id)
  if (from === -1 || from === to || to < 0 || to >= apps.length) return apps
  const next = [...apps]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

/** The apps in the order of `ids`: ones `ids` does not name follow, in their
 *  own order; ids no longer in the list are dropped. */
export function appsInOrder(
  apps: readonly WorkbenchApp[],
  ids: readonly string[]
): WorkbenchApp[] {
  const rank = new Map(ids.map((id, index) => [id, index]))
  const at = (app: WorkbenchApp) => rank.get(app.id) ?? ids.length
  // Array.prototype.sort 是稳定的：同为 ids.length 的保持原相对顺序
  return [...apps].sort((a, b) => at(a) - at(b))
}

/** Start / stop / restart an app's service. The answer is the app's status
 *  right away; the status events carry the rest (answering, exiting). */
export async function runAppAction(
  action: "start" | "stop" | "restart",
  id: string
): Promise<void> {
  const call =
    action === "start"
      ? startWorkbenchApp
      : action === "stop"
        ? stopWorkbenchApp
        : restartWorkbenchApp
  useWorkbenchAppsStore.getState().applyStatus(await call(id))
}
