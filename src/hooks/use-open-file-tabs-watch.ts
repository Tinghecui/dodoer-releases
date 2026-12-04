"use client"

// Provider-owned external-change watcher for open file tabs.
//
// A file tab is identified by its absolute path; folder association is
// DERIVED here: the watcher subscribes to the per-root workspace FS stream
// of every registered folder that contains at least one open file tab —
// regardless of which folder/conversation is active and whether the
// (closed-by-default) aux file tree is mounted. Tabs outside every
// registered folder get no live stream; they are covered by the
// activation-time freshness pass at the bottom of this hook (plus the
// provider's save pre-verify and the backend's etag CAS).
//
// Performance model (the load-bearing part):
//   • The subscription effect depends ONLY on `watchSignature`, a
//     collision-safe JSON string of the sorted (folderId, rootPath) pairs
//     derived from the open tabs' paths. Keystrokes churn `fileTabs`
//     every render, but the signature string stays identical, so
//     subscriptions are never torn down/rebuilt on typing — and the
//     backend stream never restarts.
//   • Only the ACTIVE tab is reconciled eagerly (disk read + conflict
//     check). Every other affected tab is batch-marked stale in a single
//     setState with zero disk reads; activating it later refetches via
//     the existing decideLoad stale promotion.
//   • Our own saves echo back as change events. A one-shot etag record
//     per save suppresses the immediate re-mark so switching tabs after
//     an autosave doesn't flash a pointless reload.
import { useEffect, useMemo, useRef, type RefObject } from "react"
import { readFileForEdit } from "@/lib/api"
import { isNotFoundError, toErrorMessage } from "@/lib/app-error"
import {
  findOwningFolder,
  isPathUnderRoot,
  joinRootRel,
  normalizeAbsPath,
  splitAbsPath,
} from "@/lib/file-open-target"
import {
  isImageFile,
  isOfficePreviewable,
  isPdfFile,
} from "@/lib/language-detect"
import { parseFileTabId } from "@/lib/file-tab-id"
import { getWorkspaceStateStore } from "@/hooks/use-workspace-state-store"
import type { FileEditContent } from "@/lib/types"
import type { FileWorkspaceTab } from "@/contexts/workspace-context"

// One divergence between an open dirty buffer and the file on disk.
// Queued FIFO in the provider and surfaced one at a time by the
// external-conflict dialog; keyed/deduped by absolute path + signature.
export interface WorkspaceExternalConflict {
  // Absolute normalized path — the tab identity.
  path: string
  diskContent: string
  unsavedContent: string
  // Fingerprint of the disk state (etag) — a repeat announcement for the
  // same divergence is dropped so the dialog never flickers.
  signature: string
}

type FileChangeDecision =
  | { kind: "none" }
  | { kind: "reload"; path: string; latest: FileEditContent }
  | {
      kind: "conflict"
      path: string
      diskContent: string
      unsavedContent: string
      signature: string
    }
  | {
      kind: "missing"
      path: string
      error: string
      // 后端回的是 not_found：文件被删或挪走了，标签上给一句人话（#1703）
      notFound: boolean
    }

// The backend read pair for one file: `(directory, file name)` — every
// read goes through the backend's root+relative contract regardless of
// whether the file sits inside a registered folder.
interface FileIoTarget {
  rootPath: string
  ioPath: string
}

// Per-tab disk-vs-buffer resolver. Compares the tab's known etag against
// the latest disk read for the same path. Independent of activation —
// callable for any open file tab. Re-reads the tab from `fileTabsRef`
// after the fetch to guard against close/reopen races during the async
// window. The `reload` decision carries the fetched FileEditContent so
// the caller can write it via applyExternalReload without a second read.
async function resolveFileChangeDecision(
  tabSnapshot: FileWorkspaceTab,
  io: FileIoTarget,
  fileTabsRef: RefObject<FileWorkspaceTab[]>
): Promise<FileChangeDecision> {
  if (tabSnapshot.kind !== "file") return { kind: "none" }
  const path = tabSnapshot.path
  if (!path) return { kind: "none" }
  if (tabSnapshot.loading) return { kind: "none" }

  const tabId = tabSnapshot.id

  const stillSameTab = (): FileWorkspaceTab | null => {
    const latestTab = (fileTabsRef.current ?? []).find((t) => t.id === tabId)
    if (!latestTab || latestTab.kind !== "file") return null
    if (latestTab.path !== path) return null
    if (latestTab.loading) return null
    return latestTab
  }

  let latest: FileEditContent | undefined
  try {
    latest = await readFileForEdit(io.rootPath, io.ioPath)
  } catch (error) {
    // Disk read failed — most commonly an external delete, but also
    // permission revocation, an exclusive lock, or a transient FS error.
    // Surface this as its own decision: the watcher routes it to
    // rejectFileTab (clean) or markTabsStale (dirty) so the user is never
    // silently shown a buffer that no longer matches disk.
    const latestTab = stillSameTab()
    if (!latestTab) return { kind: "none" }
    return {
      kind: "missing",
      path,
      error: toErrorMessage(error),
      notFound: isNotFoundError(error),
    }
  }
  // Malformed transport response (no payload): treat as inconclusive
  // rather than fabricating a divergence from a missing etag.
  if (!latest) return { kind: "none" }

  const latestTab = stillSameTab()
  if (!latestTab) return { kind: "none" }

  const latestTabEtag = latestTab.etag ?? null
  if (latest.etag === latestTabEtag) return { kind: "none" }

  if (latestTab.isDirty) {
    return {
      kind: "conflict",
      path,
      diskContent: latest.content,
      unsavedContent: latestTab.content,
      signature: latest.etag ?? "",
    }
  }

  return { kind: "reload", path, latest }
}

// True when `tabPath` (absolute, normalized) is a changed path itself or
// sits under a changed directory. Boundary-safe: walks the tab path's
// ancestor segments and looks each up in the changed set — "/a/foo" never
// matches a change reported for "/a/foobar", and the cost is O(depth),
// not O(changed).
function tabPathAffected(tabPath: string, changedSet: Set<string>): boolean {
  const normalized = normalizeAbsPath(tabPath)
  if (changedSet.has(normalized)) return true
  let slash = normalized.lastIndexOf("/")
  while (slash > 0) {
    if (changedSet.has(normalized.slice(0, slash))) return true
    slash = normalized.lastIndexOf("/", slash - 1)
  }
  return false
}

// 工作区差异标签（拿 HEAD 或某个分支和工作区比的那几种）认出它属于哪个
// 项目、比的是哪个相对路径。diff-working-all 和不带路径的分支比较比的是
// 整个项目，记成 "."。提交差异两边都是固定版本，不算。
function workingTreeDiffTarget(
  tabId: string
): { folderId: number; relPath: string } | null {
  const parts = parseFileTabId(tabId)
  if (!parts) return null
  switch (parts.kind) {
    case "diff-working-all":
      return { folderId: parts.folderId, relPath: "." }
    case "diff-working":
    case "diff-working-unified":
    case "diff-working-overview":
      return { folderId: parts.folderId, relPath: parts.path }
    case "diff-branch":
    case "diff-branch-overview":
      return { folderId: parts.folderId, relPath: parts.path ?? "." }
    default:
      return null
  }
}

function isGitMetadataRelPath(rel: string): boolean {
  const normalized = rel.replace(/\\/g, "/").replace(/^\.\//, "")
  return normalized === ".git" || normalized.startsWith(".git/")
}

// 这批变化会不会让一个工作区差异标签过时：`.git` 下的 HEAD、index、refs
// 变了（提交、暂存、切分支、reset）时 HEAD 那一边变了，所有差异标签都过时；
// 否则只看变的路径是不是这个文件本身、它下面的文件或它所在的目录。
function workingTreeDiffAffected(
  relPath: string,
  rootPath: string,
  changedRel: string[]
): boolean {
  if (changedRel.some(isGitMetadataRelPath)) return true
  if (relPath === "." || relPath === "") return changedRel.length > 0
  const tabAbs = joinRootRel(rootPath, relPath)
  const tabPrefix = `${tabAbs}/`
  const changedSet = new Set<string>()
  for (const rel of changedRel) {
    const abs = joinRootRel(rootPath, rel)
    // 目录差异（overview）：目录下面任何一个文件变了都算。
    if (abs === tabAbs || abs.startsWith(tabPrefix)) return true
    changedSet.add(abs)
  }
  return tabPathAffected(tabAbs, changedSet)
}

export interface UseOpenFileTabsWatchParams {
  // Render-scoped tab list — used ONLY to derive the watch signature.
  fileTabs: FileWorkspaceTab[]
  // Latest-state mirrors owned by the provider.
  fileTabsRef: RefObject<FileWorkspaceTab[]>
  activeFileTabIdRef: RefObject<string | null>
  // Render-scoped active tab for the stale-on-activation pass.
  activeFileTab: FileWorkspaceTab | null
  // Registered folders — the derivation source for which roots to watch.
  // Render-scoped; participates in the signature memo so folder add/remove
  // (and path changes) re-key subscriptions.
  allFolders: ReadonlyArray<{ id: number; path: string }>
  // Provider actions (stable identities).
  openFilePreview: (
    path: string,
    options?: { line?: number; reload?: boolean; folderId?: number }
  ) => Promise<string | null>
  reloadOpenFileBackground: (path: string) => Promise<void>
  applyExternalReload: (path: string, fetched: FileEditContent) => Promise<void>
  markTabsStale: (path: string) => void
  markTabsStaleBatch: (paths: string[]) => void
  rejectFileTab: (
    path: string,
    errorMessage: string,
    notFound?: boolean
  ) => void
  enqueueExternalConflict: (conflict: WorkspaceExternalConflict) => void
  // One-shot save-echo suppression (owned by the provider's saveFileTab).
  consumeSelfWriteEcho: (path: string) => boolean
  // 原地重读一个工作区差异标签（含分支 ↔ 工作区比较），不切换当前标签。
  refreshWorkingTreeDiffTab: (tabId: string) => void
  // 有没存改动的标签，外部变化后读不到磁盘（只标了过期、没法出冲突框）时
  // 提示用户。同一个文件连着失败只提示一次，读成功过以后再失败才再提示。
  notifyExternalReadFailed: (path: string, error: string) => void
}

export function useOpenFileTabsWatch({
  fileTabs,
  fileTabsRef,
  activeFileTabIdRef,
  activeFileTab,
  allFolders,
  openFilePreview,
  reloadOpenFileBackground,
  applyExternalReload,
  markTabsStale,
  markTabsStaleBatch,
  rejectFileTab,
  enqueueExternalConflict,
  consumeSelfWriteEcho,
  refreshWorkingTreeDiffTab,
  notifyExternalReadFailed,
}: UseOpenFileTabsWatchParams): void {
  // 已经提示过「读不到」的文件。放进 ref，订阅那个 effect 不会因为它重建；
  // 当前标签过期又有改动时每敲一个字都会重读一次，靠这个不重复弹。
  const readFailNotifiedRef = useRef(new Set<string>())
  const notifyExternalReadFailedRef = useRef(notifyExternalReadFailed)
  useEffect(() => {
    notifyExternalReadFailedRef.current = notifyExternalReadFailed
  }, [notifyExternalReadFailed])
  // 脏标签读不到：标过期（不丢改动），并提示一次（#1511）。
  const handleDirtyReadFailureRef = useRef(
    (path: string, error: string, markStale: (path: string) => void) => {
      markStale(path)
      const key = normalizeAbsPath(path)
      if (readFailNotifiedRef.current.has(key)) return
      readFailNotifiedRef.current.add(key)
      notifyExternalReadFailedRef.current(path, error)
    }
  )
  // 读成功了（不管结果是冲突、重载还是没变），下次再读不到时重新提示。
  const clearReadFailureRef = useRef((path: string) => {
    readFailNotifiedRef.current.delete(normalizeAbsPath(path))
  })
  // Collision-safe, stable-by-value signature of the roots to watch: the
  // deduped owning folders of the open file tabs. JSON encoding (not join)
  // so no path content can forge a separator. Recomputed per render (cheap
  // O(tabs × folders)); the effect below only re-runs when the RESULTING
  // STRING changes — i.e. when a folder gains its first open file tab,
  // loses its last one, is added/removed, or its root path changes.
  const watchSignature = useMemo(() => {
    const rootByFolder = new Map<number, string>()
    for (const tab of fileTabs) {
      if (tab.kind !== "file" || !tab.path) continue
      const owning = findOwningFolder(tab.path, allFolders)
      if (!owning) continue
      rootByFolder.set(owning.folderId, owning.rootPath)
    }
    // 工作区差异标签按项目 id 认根目录：提交只改 `.git`，不改文件本身，
    // 不订阅这个根目录的话，开着的差异标签永远停在提交前的样子。
    for (const tab of fileTabs) {
      const target = workingTreeDiffTarget(tab.id)
      if (!target) continue
      const folder = allFolders.find((f) => f.id === target.folderId)
      if (!folder) continue
      const root = normalizeAbsPath(folder.path)
      if (!root) continue
      rootByFolder.set(folder.id, root)
    }
    const entries = [...rootByFolder.entries()].sort((a, b) => a[0] - b[0])
    return JSON.stringify(entries)
  }, [fileTabs, allFolders])

  useEffect(() => {
    const targets = JSON.parse(watchSignature) as Array<[number, string]>
    if (targets.length === 0) return

    const subscriptions = targets.map(([folderId, rootPath]) => {
      const store = getWorkspaceStateStore(rootPath)
      // Paths-only: tab watching consumes changed_paths exclusively. The
      // backend runs tree/git scans on this root only while an aux
      // tree/git panel holds a full-mode token.
      const token = store.acquire("paths")

      // Per-root drainer: coalesces envelope bursts via queueMicrotask
      // and a single in-flight loop, mirroring the aux panel's original
      // reconciliation coroutine semantics.
      const pendingPaths = new Set<string>()
      let pendingFullScan = false
      let flushScheduled = false
      let flushPromise: Promise<void> | null = null
      let disposed = false

      const reconcileChanges = async (
        paths: string[],
        fullScan: boolean
      ): Promise<void> => {
        // 工作区差异标签：不管是不是当前标签都原地重读（只读这个项目开着的
        // 几个差异标签，不切换标签）。放在文件标签前面，因为下面没有文件
        // 标签时会提前返回。
        for (const tab of fileTabsRef.current ?? []) {
          const target = workingTreeDiffTarget(tab.id)
          if (!target || target.folderId !== folderId) continue
          if (
            fullScan ||
            workingTreeDiffAffected(target.relPath, rootPath, paths)
          ) {
            refreshWorkingTreeDiffTab(tab.id)
          }
        }

        // Tabs covered by THIS stream: boundary containment on the
        // absolute path. Nested roots (a worktree inside a parent repo,
        // both watched) can both match one tab — the duplicate resolve is
        // absorbed by the provider's generation guards.
        const openFileTabs = (fileTabsRef.current ?? []).filter(
          (t) =>
            t.kind === "file" &&
            t.path &&
            !t.loading &&
            isPathUnderRoot(t.path, rootPath)
        )
        if (openFileTabs.length === 0) return

        const candidates = (() => {
          if (fullScan) return openFileTabs
          // changed_paths are root-relative; join onto the stream root so
          // they compare byte-identically with tab identities.
          const changedSet = new Set(
            paths.map((rel) => joinRootRel(rootPath, rel))
          )
          return openFileTabs.filter(
            (t) => t.path && tabPathAffected(t.path, changedSet)
          )
        })()
        if (candidates.length === 0) return

        // Split by activation FIRST: background tabs cost zero disk reads
        // (batched stale mark), only the tab the user is looking at gets
        // the eager read+resolve treatment.
        const activeId = activeFileTabIdRef.current
        const staleBatch: string[] = []
        const eager: FileWorkspaceTab[] = []
        for (const tab of candidates) {
          if (!tab.path) continue
          if (tab.id === activeId) {
            eager.push(tab)
            continue
          }
          // Clean tab whose etag matches a just-issued save of ours: the
          // event is (with overwhelming likelihood) our own write echo.
          // One-shot: the record is consumed, so any FURTHER event for
          // this path marks stale normally.
          if (!tab.isDirty && consumeSelfWriteEcho(tab.path)) {
            continue
          }
          staleBatch.push(tab.path)
        }
        if (staleBatch.length > 0) {
          markTabsStaleBatch(staleBatch)
        }

        for (const tab of eager) {
          if (disposed) return
          const path = tab.path
          if (!path) continue

          // Image and PDF tabs do not carry an etag and load via
          // readFileBase64. Bypass the text-file resolver: a single
          // path-match is enough to trigger a refresh.
          if (isImageFile(path) || isPdfFile(path)) {
            void reloadOpenFileBackground(path)
            continue
          }

          if (consumeSelfWriteEcho(path)) continue

          const io = splitAbsPath(path)
          if (!io) continue
          const decision = await resolveFileChangeDecision(tab, io, fileTabsRef)
          if (disposed) return

          if (decision.kind !== "missing") clearReadFailureRef.current(path)
          if (decision.kind === "none") continue

          if (decision.kind === "reload") {
            void applyExternalReload(decision.path, decision.latest)
            continue
          }

          if (decision.kind === "missing") {
            const liveTab = (fileTabsRef.current ?? []).find(
              (t) => t.id === tab.id
            )
            if (liveTab?.isDirty) {
              handleDirtyReadFailureRef.current(
                decision.path,
                decision.error,
                markTabsStale
              )
            } else {
              rejectFileTab(decision.path, decision.error, decision.notFound)
            }
            continue
          }

          // Conflict. Re-read activation AFTER the resolve await: if the
          // user switched away mid-read, degrade to a stale mark instead
          // of popping a dialog for a tab they just left.
          if (tab.id === activeFileTabIdRef.current) {
            enqueueExternalConflict({
              path: decision.path,
              diskContent: decision.diskContent,
              unsavedContent: decision.unsavedContent,
              signature: decision.signature,
            })
          } else {
            markTabsStale(decision.path)
          }
        }
      }

      const ensureFlushing = () => {
        if (flushPromise || flushScheduled) return
        flushScheduled = true
        queueMicrotask(() => {
          flushScheduled = false
          if (disposed) return
          flushPromise = (async () => {
            try {
              // Drain anything pending — including envelopes that arrive
              // while awaiting reconcileChanges; their paths land in
              // pendingPaths and the next loop iteration picks them up.
              while (!disposed && (pendingPaths.size > 0 || pendingFullScan)) {
                const paths = Array.from(pendingPaths)
                pendingPaths.clear()
                const fullScan = pendingFullScan
                pendingFullScan = false
                await reconcileChanges(paths, fullScan)
              }
            } finally {
              flushPromise = null
            }
          })()
        })
      }

      const unsubscribe = store.subscribeEnvelopes(
        ({ changed_paths, kind }) => {
          if (
            kind === "resync_hint" ||
            !changed_paths ||
            changed_paths.length === 0
          ) {
            // Resync or untargeted event — we cannot scope work, so cover
            // every open tab under this root. Targeted paths from later
            // envelopes are additive (full scan is a superset).
            pendingFullScan = true
          } else {
            for (const path of changed_paths) {
              pendingPaths.add(path)
            }
          }
          ensureFlushing()
        }
      )

      return () => {
        disposed = true
        unsubscribe()
        pendingPaths.clear()
        store.release(token)
      }
    })

    return () => {
      for (const dispose of subscriptions) dispose()
    }
  }, [
    watchSignature,
    fileTabsRef,
    activeFileTabIdRef,
    reloadOpenFileBackground,
    applyExternalReload,
    markTabsStale,
    markTabsStaleBatch,
    rejectFileTab,
    enqueueExternalConflict,
    consumeSelfWriteEcho,
    refreshWorkingTreeDiffTab,
  ])

  // Activation pass — one effect, three exclusive branches, no double
  // reads:
  //   ① stale + clean  → reload via openFilePreview's decideLoad promotion.
  //   ② stale + dirty  → conflict detection via the resolver.
  //   ③ unwatched fresh-check: a text tab OUTSIDE every registered folder
  //     has no live stream, so verify it against disk once per activation
  //     TRANSITION (never per re-render/keystroke; the ref below records
  //     the id even on skipped runs so a cold load doesn't double-read).
  const lastActivationCheckedTabIdRef = useRef<string | null>(null)
  useEffect(() => {
    const tab = activeFileTab
    if (!tab || tab.kind !== "file" || !tab.path) {
      lastActivationCheckedTabIdRef.current = null
      return
    }
    const isTransition = lastActivationCheckedTabIdRef.current !== tab.id
    lastActivationCheckedTabIdRef.current = tab.id

    if (tab.stale && !tab.loading) {
      if (!tab.isDirty) {
        // Clean stale — decideLoad promotes this reopen to a reload.
        void openFilePreview(tab.path, { reload: true })
        return
      }
      const io = splitAbsPath(tab.path)
      if (!io) return
      const tabPath = tab.path
      void (async () => {
        const decision = await resolveFileChangeDecision(tab, io, fileTabsRef)
        if (decision.kind !== "missing") clearReadFailureRef.current(tabPath)
        if (decision.kind === "conflict") {
          enqueueExternalConflict({
            path: decision.path,
            diskContent: decision.diskContent,
            unsavedContent: decision.unsavedContent,
            signature: decision.signature,
          })
        } else if (decision.kind === "reload") {
          void applyExternalReload(decision.path, decision.latest)
        } else if (decision.kind === "missing") {
          // File vanished while the dirty buffer sat in a non-active tab.
          // The buffer is still dirty here (this branch only runs for
          // tab.isDirty === true) so we keep the stale flag on the tab —
          // refusing to silently lose the user's unsaved edits. The user
          // discovers the deletion on save (backend recreates or errors).
          // 读不到也提示一次，用户才知道磁盘变了、这份改动没法对比（#1511）。
          handleDirtyReadFailureRef.current(
            decision.path,
            decision.error,
            markTabsStale
          )
        }
      })()
      return
    }

    // Branch ③ — activation freshness for unwatched tabs.
    if (!isTransition) return
    if (tab.loading || tab.saveState === "saving") return
    // Text files only: image and PDF tabs carry no etag (the resolver
    // would misread a fine file as "missing"), and office tabs are
    // refreshed by their own officecli watch.
    if (
      isImageFile(tab.path) ||
      isPdfFile(tab.path) ||
      isOfficePreviewable(tab.path)
    ) {
      return
    }
    if (findOwningFolder(tab.path, allFolders)) return
    const io = splitAbsPath(tab.path)
    if (!io) return
    const tabPath = tab.path
    void (async () => {
      const decision = await resolveFileChangeDecision(tab, io, fileTabsRef)
      if (decision.kind !== "missing") clearReadFailureRef.current(tabPath)
      if (decision.kind === "conflict") {
        enqueueExternalConflict({
          path: decision.path,
          diskContent: decision.diskContent,
          unsavedContent: decision.unsavedContent,
          signature: decision.signature,
        })
      } else if (decision.kind === "reload") {
        void applyExternalReload(decision.path, decision.latest)
      } else if (decision.kind === "missing") {
        const liveTab = (fileTabsRef.current ?? []).find((t) => t.id === tab.id)
        if (liveTab?.isDirty) {
          handleDirtyReadFailureRef.current(
            decision.path,
            decision.error,
            markTabsStale
          )
        } else {
          rejectFileTab(decision.path, decision.error, decision.notFound)
        }
      }
    })()
  }, [
    activeFileTab,
    fileTabsRef,
    allFolders,
    openFilePreview,
    applyExternalReload,
    enqueueExternalConflict,
    markTabsStale,
    rejectFileTab,
  ])
}
