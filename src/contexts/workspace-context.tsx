"use client"

import {
  openingScope,
  fileOpeningScope,
  followOwnerScope,
  useFolderTabsStore,
  type TabScope,
} from "@/stores/folder-tabs-store"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SetStateAction,
} from "react"
import { flushSync } from "react-dom"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { MonacoModelProvider } from "@/contexts/monaco-model-context"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore, isTabInScope } from "@/stores/tab-store"
import {
  browserTabBackendId,
  buildFileTabId,
  parseFileTabId,
} from "@/lib/file-tab-id"
import {
  fileTabsServerKey,
  recordFileTabInFolder,
} from "@/lib/files/file-tab-persistence"
import { workingDiffTabIdsForFolder } from "@/contexts/working-diff-refresh"
import {
  gitDiff,
  gitDiffWithBranch,
  gitIsTracked,
  gitShowDiff,
  gitShowFile,
  readFileBase64,
  readFileForEdit,
  readFilePreview,
  saveFileContent,
  saveFileCopy,
} from "@/lib/api"
import type { FileEditContent } from "@/lib/types"
import {
  expandHomePath,
  findOwningFolder,
  isHomeRelativePath,
  isPathUnderRoot,
  joinRootRel,
  normalizeAbsPath,
  resolveWriteIo,
  splitAbsPath,
} from "@/lib/file-open-target"
import { isAbsoluteFilePath } from "@/lib/file-path-display"
import {
  batchCloseSlots,
  pushClosedTab,
  snapshotBrowserTab,
  snapshotFileTab,
} from "@/lib/closed-tab-stack"
import { MAX_FILE_TABS, TabRecency, pickTabsToEvict } from "@/lib/tab-limit"
import {
  clearFileTabEvictionMarks,
  markFileTabsEvictedByCap,
} from "@/lib/files/file-tab-evictions"
import {
  isBinaryImageFile,
  isHiddenPath,
  isHtmlPreviewable,
  isImageFile,
  isOfficeOwnerFile,
  isOfficePreviewable,
  isPdfFile,
  languageFromPath,
} from "@/lib/language-detect"
import {
  loadImageDiffSides,
  type ImageDiffSides,
  type ImageDiffSource,
} from "@/lib/image-diff"
import {
  type AppErrorTranslator,
  isNotFoundError,
  toErrorMessage,
  toLocalizedErrorMessage,
} from "@/lib/app-error"
import {
  HIDDEN_TAB_CONTENT_BUDGET_CHARS,
  selectTabsToUnload,
} from "@/lib/file-tab-memory"
import {
  useOpenFileTabsWatch,
  type WorkspaceExternalConflict,
} from "@/hooks/use-open-file-tabs-watch"
import {
  AGENT_TURN_FILES_EVENT,
  type AgentTurnFilesEvent,
  useOfficeAutoPreview,
} from "@/lib/office-preview-prefs"
import { subscribe } from "@/lib/platform"
import {
  browserTabHiddenAt,
  getBrowserTabState,
  hasSurfaceClaim,
  releaseBrowserTab,
} from "@/lib/browser/browser-tab-store"
import {
  BLANK_PAGE_URL,
  displayHostPort,
  normalizeUrlForDedupe,
} from "@/lib/browser/browser-url"
import {
  DEFAULT_BROWSER_PROFILE_ID,
  browserProfileExists,
  getBrowserPrefs,
  subscribeBrowserPrefs,
} from "@/lib/browser/browser-prefs"
import {
  parseEmulatedBrowserDevice,
  sameBrowserDevice,
  type EmulatedBrowserDevice,
} from "@/lib/browser/browser-device"
import {
  isRemoteHostAddress,
  remoteConnectionOfProfile,
} from "@/lib/browser/remote-host"
import { confirmDialog } from "@/lib/platform"
import { isDesktop } from "@/lib/transport"
import { randomUUID } from "@/lib/utils"

export type WorkspaceMode = "conversation" | "fusion"

/** The closed-stack entry for a browser tab: the page it was showing, read
 *  from the live state while that still exists (it is released right after).
 *  `index` is the strip slot to reopen into — for a batch close, the slot
 *  `batchCloseSlots` assigned, not the position in the pre-close strip. */
function closedBrowserTab(tab: BrowserWorkspaceTab, index: number) {
  const state = getBrowserTabState(tab.id)
  return snapshotBrowserTab(
    tab,
    state?.url || state?.requestedUrl || tab.browser.initialUrl,
    state?.title || tab.title,
    index
  )
}

export type WorkspacePane = "conversation" | "files"

type FileLikeTabKind = "file" | "diff" | "rich-diff"
type FileWorkspaceTabKind = FileLikeTabKind | "browser"
type FileSaveState = "idle" | "saving" | "error"
type LineEnding = "lf" | "crlf" | "mixed" | "none"

/** Seed of a built-in browser tab. Live state (url, title, loading, history)
 *  lives in `lib/browser/browser-tab-store`, keyed by the tab id, so page
 *  activity never churns the `fileTabs` slice. */
export interface BrowserTabSeed {
  /** The URL the tab was opened with; the surface navigates to it once. */
  initialUrl: string
  /** Set on a tab adopted from another tab's `window.open` (popup). */
  openerTabId: string | null
  /** The browser profile the tab lives in (its cookie jar and storage).
   *  Fixed for the tab's life: the surface is built in it. */
  profile: string
  /** The address lives on the codeg host this window is bound to — a
   *  loopback or private address seen from a remote-workspace window. Such a
   *  tab never loads in a profile of this computer: there it would reach this
   *  machine's `localhost`, not the one the address was printed on. Absent on
   *  every other tab. */
  remote?: true
  /** The device the tab shows its page as (`lib/browser/browser-device`):
   *  its page laid out in a tablet's or a phone's viewport, or in a custom
   *  device's (kept as that viewport). Absent on a tab showing it as the
   *  desktop it is, which every tab does until someone picks another — so
   *  records written before this existed read the same. */
  device?: EmulatedBrowserDevice
}

interface FileWorkspaceTabBase {
  id: string
  // Repo context for git-scoped diff tabs (working/branch/commit/session
  // diffs are repository operations and need the repo root). Plain file
  // tabs are folder-free: folderId is ALWAYS null and `path` holds the
  // file's absolute normalized path — reads/writes derive (dirname,
  // basename), and folder association (watching, git gutter, preview
  // roots) is derived from the path on demand, never stored.
  folderId: number | null
  title: string
  description: string | null
  path: string | null
  language: string
  content: string
  loading: boolean
  originalContent?: string
  modifiedContent?: string
  gitBaseContent?: string
  savedContent?: string
  /** Both sides of an image diff, on a `rich-diff` tab whose file is a binary
   *  image. Set INSTEAD of originalContent/modifiedContent, which are
   *  text-shaped; `language === "image"` is what tells the panel which of the
   *  two the tab carries. */
  imageDiff?: ImageDiffSides
  isDirty?: boolean
  etag?: string | null
  mtimeMs?: number | null
  readonly?: boolean
  lineEnding?: LineEnding
  saveState?: FileSaveState
  saveError?: string | null
  // True iff an external change to this tab's path was observed by the
  // workspace watcher while the tab was inactive or otherwise not yet
  // resolved against disk. Cleared by any successful content reload.
  stale?: boolean
  // 读失败（content 里放的是「无法加载」那句报错）时为 true。saveState 的
  // "error" 读失败和存失败共用：存失败时 content 还是用户打的字，重新打开、
  // 重载都不能走读失败的冷加载（清空内容、卸掉编辑器，#1443）。开始下一次
  // 读或保存时清掉。
  loadFailed?: boolean
  // 读失败是因为文件（或它所在的文件夹）已经不在了。刷新后恢复标签时只关掉
  // 这种；服务器出错、超时这类临时的失败标签留着，用户能看到原因、能重试
  // （#1704）。和 loadFailed 一起设、一起清。
  loadNotFound?: boolean
  // 冲突框点了「重载」但读失败了：用户要丢掉改动换成磁盘内容，还没做成。
  // 内容还是用户打的字。再打开这个标签时接着重读：读成功换成磁盘内容，
  // 读失败内容原样留着。读成功、用户保存或接着编辑时清掉（#1511）。
  pendingReload?: boolean
}

/** A file, a unified diff, or a rich (side-by-side) diff. */
export interface FileLikeWorkspaceTab extends FileWorkspaceTabBase {
  kind: FileLikeTabKind
  browser?: never
}

/** A built-in browser tab: no path, no editable content. */
export interface BrowserWorkspaceTab extends FileWorkspaceTabBase {
  kind: "browser"
  path: null
  language: "browser"
  browser: BrowserTabSeed
}

// A discriminated union rather than optional fields on one shape: a `file`
// tab can never carry browser state and a `browser` tab can never be dirty,
// and the compiler should say so at every switch on `kind`.
export type FileWorkspaceTab = FileLikeWorkspaceTab | BrowserWorkspaceTab

// force：冲突框的覆盖，跳过预检查。explicit：用户亲手点的保存（Ctrl+S），
// 自动保存不带它
export interface FileSaveOptions {
  force?: boolean
  explicit?: boolean
}

// The provider value is split across three contexts so high-frequency
// fileTabs churn (per-keystroke content updates, watcher-driven reloads)
// only re-renders components that actually read tab data. Action-only
// consumers on the conversation render path (message nav, artifacts,
// links, search) subscribe to WorkspaceActionsContext, whose value is
// stable for the provider's lifetime; layout chrome subscribes to
// WorkspaceViewContext, which only changes on mode/pane/maximize flips.
export interface WorkspaceActionsValue {
  setActivePane: (pane: WorkspacePane) => void
  activateConversationPane: () => void
  activateFilePane: () => void
  switchFileTab: (tabId: string) => void
  /** 画布文件卡的「在工作区打开」：跟随开着、文件属于别的项目时，标签进那个项目的
   *  一排并切到那个项目（#1067）；否则和 switchFileTab 一样。 */
  revealFileTabInWorkspace: (tabId: string) => void
  closeFileTab: (tabId: string, options?: { allScopes?: boolean }) => void
  closeOtherFileTabs: (tabId: string) => void
  closeAllFileTabs: () => void
  toggleFilePanel: () => void
  reorderFileTabs: (tabs: FileWorkspaceTab[]) => void
  // Open a file tab. Accepts absolute paths, `~/` paths (expanded via the
  // backend home dir), and paths relative to a folder root. `folderId` is
  // ONLY a resolution base for relative paths (defaults to the active
  // folder); once the path is absolute it plays no further role — the tab
  // is identified by the absolute path alone.
  //
  // Resolves with that absolute normalized path — i.e. the tab's identity —
  // or null when the input could not be resolved (a bare relative path with
  // no folder to resolve against). Callers that only want the side effect
  // ignore it; a caller that must then FIND the tab (the file viewer drawer)
  // has no other way to reproduce this resolution.
  //
  // `background` opens the tab WITHOUT bringing the files pane forward or
  // moving its selection (it still claims the selection when nothing holds
  // it). For openers that render the tab themselves and would otherwise
  // rearrange a workspace the user is not looking at — the canvas's file
  // cards, which re-open every tab on the board each time the route mounts.
  //
  // `index` is the strip slot for a tab that is not open yet, clamped to the
  // strip; omitted = append. Reopening a closed tab passes the slot it was
  // closed from. A tab that is already open is activated where it is.
  openFilePreview: (
    path: string,
    options?: {
      line?: number
      reload?: boolean
      folderId?: number
      background?: boolean
      index?: number
    }
  ) => Promise<string | null>
  // Refetch the open tab matching the absolute `path` without changing
  // activeFileTabId. No-op when no tab matches or when the tab has unsaved
  // local edits (use markTabsStale for that case).
  reloadOpenFileBackground: (path: string) => Promise<void>
  // Write prefetched file content into the open tab matching the absolute
  // `path` without issuing a second readFileForEdit. Used by the
  // change-detection watcher whose resolver has already paid for the read —
  // avoids the I/O double when many tabs are affected by a single workspace
  // event. Skips dirty tabs and tabs that aren't open.
  applyExternalReload: (path: string, fetched: FileEditContent) => Promise<void>
  // Flip stale=true on the tab matching the absolute `path`. Activating a
  // stale tab forces a refetch (clean) or triggers conflict resolution
  // (dirty).
  markTabsStale: (path: string) => void
  // Mark a clean open tab as load-failed, replacing its body with the
  // supplied error message and routing it into the editor's error state.
  // No-op when no tab matches OR when the tab is dirty — unsaved edits
  // must never be silently clobbered. Used by the watcher when a workspace
  // event reports a path whose disk read fails (external delete, locked,
  // permission revoked, …), so the user is never shown a stale buffer that
  // no longer corresponds to disk.
  rejectFileTab: (
    path: string,
    errorMessage: string,
    notFound?: boolean
  ) => void
  // 文件树里改名、拖动挪位置成功后（#1787）：开着的文件标签（路径等于 oldPath
  // 或在 oldPath 这个目录下面的）换到新路径，标题、语言跟着换；未保存的内容、
  // 选中项和所在的标签组原样留着。只管 kind 为 file 的标签。
  retargetFilePaths: (oldPath: string, newPath: string) => void
  consumePendingFileReveal: (requestId: number) => void
  openWorkingTreeDiff: (
    path?: string,
    options?: {
      mode?: "auto" | "unified" | "overview"
      folderId?: number
    }
  ) => Promise<void>
  openBranchDiff: (
    branch: string,
    path?: string,
    options?: { mode?: "default" | "overview"; folderId?: number }
  ) => Promise<void>
  // 提交成功后用（ACanvasHERE/dodoer#2258）：这个项目里开着的工作区差异标签
  // 原地重读，以新的 HEAD 为基准。不激活、不重开已经关掉的标签；分支比较不动。
  refreshWorkingTreeDiffs: (folderId: number) => void
  openCommitDiff: (
    commit: string,
    path?: string,
    message?: string,
    options?: { folderId?: number }
  ) => Promise<void>
  openSessionFileDiff: (
    filePath: string,
    diffContent: string,
    groupLabel: string,
    options?: { folderId?: number }
  ) => void
  openExternalConflictDiff: (
    filePath: string,
    diskContent: string,
    unsavedContent: string
  ) => void
  updateActiveFileContent: (content: string) => void
  updateFileTabContent: (tabId: string, content: string) => void
  saveActiveFile: (options?: FileSaveOptions) => Promise<boolean>
  setFileTabComposing: (tabId: string, composing: boolean) => void
  reloadActiveFile: () => Promise<void>
  toggleFileTabPreview: (tabId: string) => void
  // Maximize one column over the other, or put it back. Fusion only, and at
  // most one at a time: maximizing one releases the other.
  toggleFilesMaximized: () => void
  toggleConversationMaximized: () => void
  // Open (or re-activate) a built-in browser tab for an http(s) URL. One tab
  // per URL (fragment ignored): a second open activates the existing tab.
  // Returns the tab id, or null when the URL does not parse. The native
  // surface is created by the tab's view when it mounts, not here.
  // `openerTabId` (a workspace tab id) places the new tab right after that
  // tab, the way a ⌘/Ctrl-click lands next to the page it came from.
  // `index` is the strip slot for a tab that is not open yet, clamped to the
  // strip; omitted = append, and an `openerTabId` wins over it. Reopening a
  // closed tab passes the slot it was closed from. A tab already on this URL
  // in the same profile is activated where it is — except for the blank page
  // (`BLANK_PAGE_URL`), which always opens a fresh empty tab. `profile`
  // defaults to the opener's, else to the preference for new tabs.
  // `activate`: `true`/omitted shows the tab and brings the files pane
  // forward; `"tab"` selects it in the strip but leaves the pane where it is
  // (for an opener that is not the file column — a local server coming up —
  // which should show its page without pulling anyone out of a conversation);
  // `false` leaves the selection alone, claiming it only when nothing holds
  // it, so the strip never carries a tab with an empty column beside it.
  //
  // `remote` opens the address as one on the remote codeg host (see
  // `BrowserTabSeed.remote`); a tab opened from a remote tab is remote too.
  openBrowserTab: (
    url: string,
    options?: {
      folderId?: number
      activate?: boolean | "tab"
      openerTabId?: string
      index?: number
      profile?: string
      remote?: boolean
      /** The device a NEW record shows its page as (a reopened tab's); a tab
       *  already open on the page keeps its own. */
      device?: EmulatedBrowserDevice
    }
  ) => string | null
  // Register a tab for a webview the BACKEND already created — a popup the
  // page opened that the host adopted. `backendTabId` is the backend's id
  // (`<opener>-p<n>`); the record is inserted right after its opener.
  adoptBrowserTab: (params: {
    backendTabId: string
    url: string
    openerBackendTabId: string
    /** The profile the backend built the popup in; null = unknown. */
    profile?: string | null
  }) => string
  // Bring back browser tabs saved by a previous run, as records only: none
  // is activated, and a native surface is created for one when it is first
  // shown. Entries are appended in order; nothing happens when the workspace
  // already has browser tabs (a second document of the same run).
  restoreBrowserTabs: (entries: RestorableBrowserTab[]) => void
  // Release a background tab's native surface (memory) while keeping its
  // record: the record moves to the page the tab was showing, so the next
  // time it is shown a fresh surface loads that page. No-op for a tab that
  // has no surface. Returns whether a surface was released.
  suspendBrowserTab: (tabId: string) => boolean
  // Show a browser tab's page as `device` from now on: filling the pane (the
  // desktop) or laid out in a tablet's, a phone's or a custom device's
  // viewport. The tab keeps it through a suspend, a restart and a reopen.
  // No-op for an unknown id, and for a custom size out of range.
  setBrowserTabDevice: (
    tabId: string,
    device: "desktop" | EmulatedBrowserDevice
  ) => void
}

/** What a browser tab needs to come back after a restart (see
 *  `lib/browser/browser-tab-persistence`). */
export interface RestorableBrowserTab {
  url: string
  title: string | null
  folderId: number | null
  /** A profile that exists (the restorer maps deleted ones to the default). */
  profile: string
  /** See `BrowserTabSeed.remote`. */
  remote?: boolean
  /** See `BrowserTabSeed.device`. */
  device?: EmulatedBrowserDevice
}

interface WorkspaceViewValue {
  mode: WorkspaceMode
  activePane: WorkspacePane
  /** The file column covers the conversation column. */
  filesMaximized: boolean
  /** The conversation column covers the file column. */
  conversationMaximized: boolean
  hasOpenFiles: boolean
}

interface WorkspaceFileTabsValue {
  /** Complete buffers for lifecycle/persistence consumers; strips use fileTabs. */
  allFileTabs?: FileWorkspaceTab[]
  fileTabs: FileWorkspaceTab[]
  activeFileTabId: string | null
  activeFileTab: FileWorkspaceTab | null
  activeFilePath: string | null
  previewFileTabIds: Set<string>
  pendingFileReveal: {
    requestId: number
    // Absolute normalized path — compared against the active tab's path.
    path: string
    line: number
  } | null
}

type WorkspaceContextValue = WorkspaceActionsValue &
  WorkspaceViewValue &
  WorkspaceFileTabsValue

// External disk-vs-buffer conflicts, isolated from the high-frequency
// fileTabs slice so the always-mounted conflict dialog costs nothing while
// idle. Conflicts queue FIFO (multi-folder divergences can land together);
// the head is surfaced one at a time.
interface WorkspaceExternalConflictValue {
  // Head of the conflict queue, or null when there is nothing to resolve.
  externalConflict: WorkspaceExternalConflict | null
  // "Compare": open a disk-vs-unsaved rich diff tab (uses the LATEST
  // buffer content when the tab is still open) and dequeue.
  compareExternalConflict: () => void
  // "Reload": discard the buffer and refetch from disk; clears the shown
  // signature so a subsequent identical divergence prompts again.
  reloadExternalConflict: () => Promise<void>
  // "Save as copy": write the unsaved buffer next to the original.
  // Resolves with the saved path (dequeues) or throws on failure (the
  // conflict stays queued so the user can retry).
  saveExternalConflictCopy: () => Promise<string>
  // Close the dialog without resolving; the signature stays recorded so
  // the same divergence does not immediately re-prompt.
  dismissExternalConflict: () => void
}

const WorkspaceActionsContext = createContext<WorkspaceActionsValue | null>(
  null
)
const WorkspaceViewContext = createContext<WorkspaceViewValue | null>(null)
const WorkspaceFileTabsContext = createContext<WorkspaceFileTabsValue | null>(
  null
)
const WorkspaceExternalConflictContext =
  createContext<WorkspaceExternalConflictValue | null>(null)

// Queue/dedup key for one file's divergence — the absolute normalized
// path IS the identity, matching the tab id model.
function conflictKey(path: string): string {
  return normalizeAbsPath(path)
}

// One-shot save-echo records: our own saveFileContent writes come back as
// watcher change events; suppress exactly one event per save (etag match,
// clean tab, short TTL) so an autosave before a tab switch doesn't flag
// the tab stale and force a pointless reload on switch-back.
const SELF_WRITE_ECHO_TTL_MS = 5_000

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/")
}

// Most callers pass an already-normalized path, but the working-diff overview
// titles the tab after the FOLDER path, which is native — on Windows a
// "/"-only split handed back `C:\work\repo` as the file name.
function fileName(path: string): string {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
  return (index >= 0 ? path.slice(index + 1) : path) || path
}

/**
 * The folder scope's selected buffer. While a just-closed selection is
 * still referenced (its references are dropped after the close commits), the
 * buffer `removeFile` will pick — the next open one in the scope's order, else
 * the previous — so the editor does not flash the scope's first tab.
 */
function pickScopeSelection(
  refs: readonly string[],
  selected: string | null,
  visible: readonly FileWorkspaceTab[]
): string | null {
  const open = new Set(visible.map((tab) => tab.id))
  if (selected != null && open.has(selected)) return selected
  const at = selected == null ? -1 : refs.indexOf(selected)
  if (at >= 0) {
    for (let i = at + 1; i < refs.length; i++) {
      if (open.has(refs[i])) return refs[i]
    }
    for (let i = at - 1; i >= 0; i--) {
      if (open.has(refs[i])) return refs[i]
    }
    return null
  }
  return visible[0]?.id ?? null
}

/**
 * Folder-tabs mode: the folder on screen and another one both reference
 * `tabId`, so closing it here only drops this folder's reference — the buffer,
 * unsaved edits included, stays open for the other.
 */
function leavesFolderScopeOnly(tabId: string, allScopes?: boolean): boolean {
  const folderTabs = useFolderTabsStore.getState()
  if (
    !folderTabs.enabled ||
    allScopes ||
    !folderTabs.fileRefs[folderTabs.scope]?.includes(tabId)
  ) {
    return false
  }
  return Object.entries(folderTabs.fileRefs).some(
    ([scope, ids]) => scope !== String(folderTabs.scope) && ids.includes(tabId)
  )
}

function isDirtyFileTab(tab: FileWorkspaceTab): boolean {
  return tab.kind === "file" && Boolean(tab.isDirty)
}

// Share one string instance when the git base equals the working copy —
// the common case for files without uncommitted changes. Halves the
// retained text per clean tracked file.
function dedupeGitBase(
  content: string,
  gitBaseContent: string | undefined
): string | undefined {
  return gitBaseContent === content ? content : gitBaseContent
}

// Re-exported for existing consumers; the implementation lives in
// lib/language-detect so the tab watcher can use it without a runtime
// import cycle back into this module.
export { isImageFile } from "@/lib/language-detect"

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
}

// Byte ceiling for reading a PDF. Documents (scans especially) routinely run
// past the 20 MB that `read_file_base64` defaults to, a default sized for
// images, so a PDF asks for the backend's own ceiling instead (it clamps).
const PDF_READ_MAX_BYTES = 100_000_000

type BinaryPreviewKind = "image" | "pdf"

/**
 * Images and PDFs: the files a tab holds as a base64 `data:` URL rather than
 * as text. The kind doubles as the tab's synthetic `language`, which is what
 * every renderer branches on. Null for every other file.
 */
function binaryPreviewKind(absPath: string): BinaryPreviewKind | null {
  if (isImageFile(absPath)) return "image"
  if (isPdfFile(absPath)) return "pdf"
  return null
}

/** 办公文档打开前探一下在不在：只要这么多字节，大的直接报「太大」，不读内容。 */
const OFFICE_PROBE_MAX_BYTES = 4096

async function readBinaryPreview(
  absPath: string,
  kind: BinaryPreviewKind
): Promise<string> {
  if (kind === "pdf") {
    const b64 = await readFileBase64(absPath, PDF_READ_MAX_BYTES)
    return `data:application/pdf;base64,${b64}`
  }
  const ext = absPath.split(".").pop()?.toLowerCase() ?? ""
  const mime = IMAGE_MIME[ext] ?? "image/png"
  const b64 = await readFileBase64(absPath)
  return `data:${mime};base64,${b64}`
}

function loadingTab(
  id: string,
  folderId: number | null,
  kind: FileLikeTabKind,
  title: string,
  description: string | null,
  path: string | null,
  language: string
): FileWorkspaceTab {
  return {
    id,
    kind,
    folderId,
    title,
    description,
    path,
    language,
    content: "",
    loading: true,
    savedContent: "",
    isDirty: false,
    etag: null,
    mtimeMs: null,
    readonly: kind !== "file",
    lineEnding: "none",
    saveState: "idle",
    saveError: null,
  }
}

type LoadDecision =
  | { kind: "skip" }
  // keepBuffer：这次读失败时不把报错写进内容（接着做没做成的重载，#1511）
  | { kind: "fetch"; gen: number; keepBuffer?: boolean }

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(timeoutMessage))
    }, timeoutMs)
  })

  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

interface WorkspaceProviderProps {
  children: ReactNode
}

export function WorkspaceProvider({ children }: WorkspaceProviderProps) {
  const t = useTranslations("Folder.workspaceContext")
  const { activeFolder } = useActiveFolder()
  // Reactive: `useOpenFileTabsWatch` re-derives its per-root FS subscriptions
  // when the registered-folder set changes. Low-frequency (open/close folder).
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const folderPath = activeFolder?.path
  const [activePane, setActivePaneState] =
    useState<WorkspacePane>("conversation")
  const [fileTabs, setFileTabs] = useState<FileWorkspaceTab[]>([])
  const [normalActiveFileTabId, setNormalActiveFileTabId] = useState<
    string | null
  >(null)
  const tabsFollowFolder = useFolderTabsStore((s) => s.enabled)
  const tabScope = useFolderTabsStore((s) => s.scope)
  const scopeFileRefs = useFolderTabsStore((s) => s.fileRefs)
  const scopeFileSelection = useFolderTabsStore((s) => s.fileSelection)
  const visibleFileTabs = useMemo(() => {
    if (!tabsFollowFolder) return fileTabs
    const byId = new Map(fileTabs.map((tab) => [tab.id, tab]))
    return (scopeFileRefs[tabScope] ?? []).flatMap((id) => {
      const tab = byId.get(id)
      return tab ? [tab] : []
    })
  }, [fileTabs, tabsFollowFolder, tabScope, scopeFileRefs])
  const activeFileTabId = tabsFollowFolder
    ? pickScopeSelection(
        scopeFileRefs[tabScope] ?? [],
        scopeFileSelection[tabScope] ?? null,
        visibleFileTabs
      )
    : normalActiveFileTabId == null
      ? null
      : (fileTabs.find((tab) => tab.id === normalActiveFileTabId)?.id ??
        fileTabs[0]?.id ??
        null)
  const selectedFileIdRef = useRef(activeFileTabId)
  useEffect(() => {
    selectedFileIdRef.current = activeFileTabId
  }, [activeFileTabId])
  const setActiveFileTabId = useCallback(
    (update: SetStateAction<string | null>) => {
      const id =
        typeof update === "function"
          ? update(selectedFileIdRef.current)
          : update
      const state = useFolderTabsStore.getState()
      // Async opens in another scope can finish without stealing this selection.
      if (
        state.enabled &&
        id != null &&
        !state.fileRefs[state.scope]?.includes(id)
      )
        return
      selectedFileIdRef.current = id
      // Only folder-tabs mode reads the per-scope selection; normal mode never
      // writes it, so this stays safe to call from the updaters below.
      if (state.enabled) state.selectFile(id)
      setNormalActiveFileTabId(id)
    },
    []
  )
  // Scope references of buffers that left `fileTabs`, dropped once that
  // removal has committed. A `setFileTabs` updater must not write the store
  // itself: React may run it during render, or again — and a replayed
  // dirty-close confirm answered "cancel" would leave a buffer that no scope
  // references, invisible while tabs follow the folder.
  const pendingForgetRef = useRef<Set<string>>(new Set())
  const committedMembershipRef = useRef("")
  useLayoutEffect(() => {
    const pending = pendingForgetRef.current
    const membership = fileTabs.map((tab) => tab.id).join("\n")
    if (pending.size === 0 && membership === committedMembershipRef.current) {
      return
    }
    committedMembershipRef.current = membership
    const live = new Set(fileTabs.map((tab) => tab.id))
    for (const id of [...pending]) {
      if (live.has(id)) continue
      pending.delete(id)
      useFolderTabsStore.getState().forgetFile(id)
    }
    // A committed buffer no scope references would be invisible, and
    // unclosable, while tabs follow the folder. Every opener registers its scope in the
    // same tick as its insert; restored pages join their folder's scope here,
    // once the merge has committed — deciding earlier could skip a page whose
    // duplicate a queued close is about to remove.
    const referenced = new Set(
      Object.values(useFolderTabsStore.getState().fileRefs).flat()
    )
    for (const tab of fileTabs) {
      if (referenced.has(tab.id)) continue
      useFolderTabsStore
        .getState()
        .addFile(tab.id, openingScope(tab.folderId), false)
    }
  }, [fileTabs])
  // Turning folder tabs on keeps the file the user is looking at, when the new
  // scope references it, instead of whatever that scope selected last; turning
  // it off keeps the scope's file rather than normal mode's last pick.
  useEffect(
    () =>
      useFolderTabsStore.subscribe((next, previous) => {
        if (next.enabled === previous.enabled) return
        const current = selectedFileIdRef.current
        if (!next.enabled) {
          setNormalActiveFileTabId(current)
          return
        }
        if (current != null && next.fileRefs[next.scope]?.includes(current)) {
          useFolderTabsStore.getState().selectFile(current)
        }
      }),
    []
  )
  const [pendingFileReveal, setPendingFileReveal] = useState<{
    requestId: number
    path: string
    line: number
    // 按目录挪到别的项目的打开（#790）只交给那个项目的标签排：同一个文件也开在第三个
    // 项目那排时，先切过去不能把请求提前用掉。
    scope?: TabScope
  } | null>(null)
  const [previewFileTabIds, setPreviewFileTabIds] = useState<Set<string>>(
    new Set()
  )
  // The column maximized over the other one, if either: the files overlay the
  // conversation, or the conversation overlays the files. One slot, so the
  // two can never both be on.
  const [maximizedPane, setMaximizedPane] = useState<WorkspacePane | null>(null)
  const [filePanelCollapsed, setFilePanelCollapsed] = useState(false)
  // FIFO queue of unresolved disk-vs-buffer divergences (head is shown by
  // the always-mounted conflict dialog). Isolated state: never flows into
  // the fileTabs slice, so idle cost is zero.
  const [externalConflictQueue, setExternalConflictQueue] = useState<
    WorkspaceExternalConflict[]
  >([])
  const externalConflictQueueRef = useRef<WorkspaceExternalConflict[]>([])
  // key(folderId,path) -> last announced signature. Suppresses re-prompt
  // flicker when repeated events report the same divergence.
  const conflictSignatureByKeyRef = useRef<Map<string, string>>(new Map())
  // key(folderId,path) -> etag of our own most recent save (one-shot).
  const selfWriteEchoRef = useRef<Map<string, { etag: string; at: number }>>(
    new Map()
  )
  const fileTabsRef = useRef<FileWorkspaceTab[]>([])
  // Office auto-preview's window-lifetime memory: a path shown once (and
  // possibly closed since) is never auto-opened again in this window, across
  // folder changes, effect re-subscriptions and later agent turns.
  const autoOpenedOfficePathsRef = useRef(new Set<string>())
  // Latest-state mirrors for the stable action callbacks. Actions live in a
  // context value that must NOT change identity when tabs/folder change, so
  // they read these refs instead of capturing render-scoped state. The refs
  // are synced in effects (post-commit), giving the same staleness window a
  // recreated closure would have had — never fresher, never older.
  const activeFileTabIdRef = useRef<string | null>(null)
  const activeFolderRef = useRef<{ id: number; path: string } | null>(null)
  const fileRevealRequestIdRef = useRef(0)
  // 按目录挪到别的项目的打开（#790）记下的跳行请求编号：在当前项目里再开不带行号的文件
  // 不清掉它，等切到那个项目时用。
  const reroutedRevealIdRef = useRef<number | null>(null)
  // tabId -> generation of its current in-flight fetch. Serves two roles:
  //   (a) Dedup: `has(tabId)` collapses rapid re-clicks within one event
  //       loop turn (where fileTabsRef.current is still pre-render-stale).
  //   (b) Staleness check: each fetch captures the generation it was
  //       started with and only commits state on resolve if it still
  //       matches — preventing an orphaned fetch (after close+reopen, or
  //       a superseding refresh) from clobbering the tab.
  const inFlightLoadsRef = useRef<Map<string, number>>(new Map())
  const nextLoadGenRef = useRef(0)
  // Most-recently-active tab ids, most recent first. Drives the memory
  // guardrail's least-recently-active eviction order.
  const tabRecencyRef = useRef<string[]>([])
  const composingFileTabIdsRef = useRef<Set<string>>(new Set())
  const deferredSaveTabsRef = useRef<Map<string, FileSaveOptions>>(new Map())
  const saveFileTabRef = useRef<
    ((tabId: string, options?: FileSaveOptions) => Promise<boolean>) | null
  >(null)

  useEffect(() => {
    fileTabsRef.current = fileTabs
    // Office auto-preview: a document that has been open in this window —
    // however it was opened — counts as seen, so once the user closes it an
    // agent writing it again never brings it back.
    for (const tab of fileTabs) {
      if (tab.kind === "file" && tab.path && isOfficePreviewable(tab.path)) {
        autoOpenedOfficePathsRef.current.add(normalizeAbsPath(tab.path))
      }
    }
  }, [fileTabs])

  // 有带 * 的文件标签时，网页版刷新或关页面先弹浏览器自带的「离开此页？」确认（#1762）。
  // 没保存的内容刷新后不恢复（#426 的决定），所以至少要先问一声。桌面版关窗另有流程，不注册。
  const hasDirtyFileTab = fileTabs.some(isDirtyFileTab)
  useEffect(() => {
    if (!hasDirtyFileTab || isDesktop()) return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      // 老一些的浏览器要设 returnValue 才弹确认
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", handleBeforeUnload)
    return () => window.removeEventListener("beforeunload", handleBeforeUnload)
  }, [hasDirtyFileTab])

  useEffect(() => {
    activeFileTabIdRef.current = activeFileTabId
  }, [activeFileTabId])

  useEffect(() => {
    activeFolderRef.current = activeFolder
      ? { id: activeFolder.id, path: activeFolder.path }
      : null
  }, [activeFolder])

  useEffect(() => {
    externalConflictQueueRef.current = externalConflictQueue
  }, [externalConflictQueue])

  const recordSelfWriteEcho = useCallback(
    (path: string, etag: string | null | undefined) => {
      if (!etag) return
      selfWriteEchoRef.current.set(conflictKey(path), {
        etag,
        at: Date.now(),
      })
    },
    []
  )

  // One-shot: a hit consumes the record, so only the single event burst
  // produced by our own write is suppressed — any later change for the
  // same path marks stale normally. The tab-etag equality check is done
  // by the caller being a CLEAN tab whose etag was set by that same save.
  const consumeSelfWriteEcho = useCallback((path: string): boolean => {
    const key = conflictKey(path)
    const record = selfWriteEchoRef.current.get(key)
    if (!record) return false
    selfWriteEchoRef.current.delete(key)
    if (Date.now() - record.at > SELF_WRITE_ECHO_TTL_MS) return false
    const tabId = buildFileTabId({ kind: "file", path: key })
    const tab = fileTabsRef.current.find((t) => t.id === tabId)
    return Boolean(
      tab && tab.kind === "file" && !tab.isDirty && tab.etag === record.etag
    )
  }, [])

  // Resolve the folder an opener should target: an explicitly requested
  // folder wins; otherwise the active folder. Returns null when neither
  // resolves (no folder open, or the requested folder was removed).
  const resolveTargetFolder = useCallback(
    (explicitFolderId?: number): { id: number; path: string } | null => {
      if (explicitFolderId != null) {
        const folder = useAppWorkspaceStore
          .getState()
          .getFolder(explicitFolderId)
        return folder ? { id: folder.id, path: folder.path } : null
      }
      return activeFolderRef.current
    },
    []
  )

  // Resolve an opener input into the canonical absolute path that is the
  // tab's identity. Absolute and `~/` inputs need no folder at all;
  // relative inputs are joined onto `folderId` (or the active folder) —
  // that is the ONLY role a folder plays in opening a file.
  const resolveOpenAbsolutePath = useCallback(
    async (rawPath: string, baseFolderId?: number): Promise<string | null> => {
      const input = isHomeRelativePath(rawPath)
        ? await expandHomePath(rawPath)
        : rawPath
      if (isAbsoluteFilePath(input)) {
        const abs = normalizeAbsPath(input)
        // Re-root through the owning registered folder when there is one:
        // on case-insensitive filesystems an agent may echo the root with
        // different casing (c:/repo vs C:/Repo), and watch events join the
        // FOLDER's stored casing — canonicalizing here collapses those
        // aliases into the one identity the watcher reproduces.
        const owning = findOwningFolder(
          abs,
          useAppWorkspaceStore.getState().allFolders
        )
        return owning ? joinRootRel(owning.rootPath, owning.relPath) : abs
      }
      const base = resolveTargetFolder(baseFolderId)
      if (!base) return null
      return joinRootRel(base.path, normalizePath(input))
    },
    [resolveTargetFolder]
  )

  // Git gutter base for the file at absPath, derived from its owning
  // registered folder at fetch time. Files outside every registered folder
  // get no git context — the parent directory may sit inside some unrelated
  // repo (a dotfiles repo in $HOME), and spawning git there would paint
  // misleading gutters.
  const fetchGitBase = useCallback(
    async (absPath: string): Promise<string | undefined> => {
      const owning = findOwningFolder(
        absPath,
        useAppWorkspaceStore.getState().allFolders
      )
      if (!owning) return undefined
      const tracked = await gitIsTracked(owning.rootPath, owning.relPath).catch(
        () => false
      )
      if (!tracked) return undefined
      return gitShowFile(owning.rootPath, owning.relPath).catch(() => "")
    },
    []
  )

  const hasOpenFiles = visibleFileTabs.length > 0
  const mode: WorkspaceMode =
    hasOpenFiles && !filePanelCollapsed ? "fusion" : "conversation"
  // Low-frequency: flips only when the conversation strip empties or refills.
  const hasConversationTabs = useTabStore((s) =>
    s.tabs.some((tab) => !tabsFollowFolder || isTabInScope(tab))
  )
  const effectiveFilesMaximized = mode === "fusion" && maximizedPane === "files"
  const effectiveConversationMaximized =
    mode === "fusion" && maximizedPane === "conversation" && hasConversationTabs

  // Reset maximize state once the file workspace is empty so reopening a file
  // later starts from the normal split instead of a stale maximized layout.
  // A maximized conversation also lets go once its strip empties: the column
  // would be an empty pane over the files, and its restore button goes away
  // with the strip.
  useEffect(() => {
    if (maximizedPane === null) return
    if (
      visibleFileTabs.length === 0 ||
      (maximizedPane === "conversation" && !hasConversationTabs)
    ) {
      /* eslint-disable react-hooks/set-state-in-effect */
      setMaximizedPane(null)
      /* eslint-enable react-hooks/set-state-in-effect */
    }
  }, [visibleFileTabs.length, hasConversationTabs, maximizedPane])

  // Latest-state mirror for `closeFileTab`, a stable callback (see the refs
  // above).
  const conversationMaximizedRef = useRef(false)
  useEffect(() => {
    conversationMaximizedRef.current = effectiveConversationMaximized
  }, [effectiveConversationMaximized])

  const toggleFilesMaximized = useCallback(() => {
    setMaximizedPane((prev) => (prev === "files" ? null : "files"))
  }, [])

  const toggleConversationMaximized = useCallback(() => {
    setMaximizedPane((prev) =>
      prev === "conversation" ? null : "conversation"
    )
  }, [])

  const setActivePane = useCallback((nextPane: WorkspacePane) => {
    setActivePaneState((prev) => (prev === nextPane ? prev : nextPane))
  }, [])

  const activateConversationPane = useCallback(() => {
    setActivePaneState((prev) =>
      prev === "conversation" ? prev : "conversation"
    )
    // Releasing the files overlay so a session opened from the sidebar (or any
    // other path that activates the conversation pane) becomes visible instead
    // of staying hidden behind a maximized files pane. A maximized
    // conversation stays as it is: that is the pane being activated.
    setMaximizedPane((prev) => (prev === "files" ? null : prev))
  }, [])

  const activateFilePane = useCallback(() => {
    setFilePanelCollapsed(false)
    setActivePaneState((prev) => (prev === "files" ? prev : "files"))
    // The mirror image: a file opened or switched to (a link in the
    // transcript, the file tree, a page an agent opens in front of the user)
    // comes out from under a maximized conversation instead of opening unseen.
    setMaximizedPane((prev) => (prev === "conversation" ? null : prev))
  }, [])

  const toggleFilePanel = useCallback(() => {
    setFilePanelCollapsed((prev) => {
      setActivePaneState(prev ? "files" : "conversation")
      return !prev
    })
    setMaximizedPane(null)
  }, [])

  // NOTE: there is deliberately NO folder-removal cleanup for file tabs.
  // A file tab is identified by its absolute path — removing a workspace
  // folder does not delete the files, so its tabs stay open and simply
  // degrade to unwatched (activation-time freshness + save pre-verify).
  // Git-scoped diff tabs keep their folderId but are snapshots; a gone
  // folder surfaces as a load error on the next refresh, not a wipe.

  // Pure activation — no content mutation.
  //
  // `background` is for openers that are not the file column and must not
  // steal it: a canvas file card opens the tab it renders FROM, so bringing
  // the (covered) files pane forward and re-pointing its selection every time
  // the board mounts would rearrange a workspace the user isn't even looking
  // at. It still claims the selection when nothing holds it, so "tabs exist
  // but none is active" never becomes reachable.
  // `scope` defaults in the body, not the parameter list: a call there stops
  // the React Compiler lint from checking this whole provider.
  const activateTab = useCallback(
    (tabId: string, background = false, requestedScope?: TabScope) => {
      const scope = requestedScope ?? openingScope()
      useFolderTabsStore.getState().addFile(tabId, scope, !background)
      if (
        useFolderTabsStore.getState().enabled &&
        scope !== useFolderTabsStore.getState().scope
      )
        return
      if (background) {
        setActiveFileTabId((prev) => prev ?? tabId)
        return
      }
      setActiveFileTabId(tabId)
      activateFilePane()
    },
    [setActiveFileTabId, activateFilePane]
  )

  // Insert a freshly created (loading, empty) tab at `index` (clamped), or at
  // the end. Caller has verified no tab with this id exists. If a race
  // introduced one, leave it alone.
  const seedLoadingTab = useCallback(
    (
      nextTab: FileWorkspaceTab,
      background = false,
      index?: number,
      requestedScope?: TabScope
    ) => {
      const scope = requestedScope ?? openingScope(nextTab.folderId)
      useFolderTabsStore.getState().addFile(nextTab.id, scope, !background)
      setFileTabs((prev) => {
        if (prev.some((tab) => tab.id === nextTab.id)) return prev
        const at =
          index == null
            ? prev.length
            : Math.max(0, Math.min(index, prev.length))
        return [...prev.slice(0, at), nextTab, ...prev.slice(at)]
      })
      if (
        background ||
        (useFolderTabsStore.getState().enabled &&
          scope !== useFolderTabsStore.getState().scope)
      ) {
        if (scope === openingScope())
          setActiveFileTabId((prev) => prev ?? nextTab.id)
      } else {
        setActiveFileTabId(nextTab.id)
        activateFilePane()
      }
      // Open HTML/Markdown file tabs in the rendered preview by default rather
      // than the source editor. Only runs on first seed: reloads go through
      // markTabRefreshing (never here), so if the user later switches to the
      // source view it survives an external change. Restricted to real file
      // tabs — diffs never enter preview, and .vue/.svelte (language "html"
      // but not isHtmlPreviewable) stay on source.
      if (
        nextTab.kind === "file" &&
        (nextTab.language === "markdown" || isHtmlPreviewable(nextTab.path))
      ) {
        setPreviewFileTabIds((prev) => {
          if (prev.has(nextTab.id)) return prev
          const next = new Set(prev)
          next.add(nextTab.id)
          return next
        })
      }
    },
    [setActiveFileTabId, activateFilePane]
  )

  const browserTabRecord = useCallback(
    (
      backendTabId: string,
      url: string,
      folderId: number | null,
      openerTabId: string | null,
      profile: string,
      title?: string | null,
      remote?: boolean,
      device?: EmulatedBrowserDevice
    ): BrowserWorkspaceTab => {
      const emulated = parseEmulatedBrowserDevice(device)
      return {
        id: buildFileTabId({ kind: "browser", id: backendTabId }),
        kind: "browser",
        folderId,
        // Host AND port, not just the host: two local servers are two tabs
        // both called "localhost" otherwise, which is now a routine sight — a
        // tab opened in the background (an auto-opened local server, a
        // ⌘-click) keeps this name until someone switches to it and the page
        // says its own. For an ordinary address with no explicit port this is
        // the host, exactly as before.
        title: title || (displayHostPort(url) ?? url),
        description: null,
        path: null,
        language: "browser",
        content: "",
        loading: true,
        readonly: true,
        browser: {
          initialUrl: url,
          openerTabId,
          profile,
          ...(remote ? { remote: true as const } : {}),
          ...(emulated ? { device: emulated } : {}),
        },
      }
    },
    []
  )

  const openBrowserTab = useCallback(
    (
      url: string,
      options?: {
        folderId?: number
        activate?: boolean | "tab"
        openerTabId?: string
        index?: number
        profile?: string
        remote?: boolean
        device?: EmulatedBrowserDevice
      }
    ) => {
      const normalized = normalizeUrlForDedupe(url)
      if (!normalized) return null
      const activate = options?.activate ?? true
      const opener = options?.openerTabId
        ? fileTabsRef.current.find((tab) => tab.id === options.openerTabId)
        : undefined
      const state = useFolderTabsStore.getState()
      const targetScope =
        options?.folderId != null
          ? openingScope(options.folderId)
          : options?.openerTabId
            ? fileOpeningScope(
                options.openerTabId,
                openingScope(opener?.folderId)
              )
            : state.enabled
              ? state.scope
              : openingScope(activeFolderRef.current?.id)
      // A caller that says settles it — "open it on this computer" is a
      // person's decision. Otherwise a tab opened from a remote tab is
      // remote, and so is any address of the remote host however it came to
      // be opened (a page's ⌘-click, a refused pop-up opened anyway): in a
      // profile of this computer it would reach this machine instead.
      const remote =
        options?.remote ??
        ((opener?.kind === "browser" && opener.browser.remote === true) ||
          // A request from a page of a connection's profile (a ⌘-click):
          // its opener's, even when the opener's record is already gone.
          remoteConnectionOfProfile(options?.profile) !== null ||
          isRemoteHostAddress(url))
      // A tab opened from another tab (⌘-click, a popup) belongs with it:
      // same cookies, same signed-in state. Otherwise the preference. A
      // profile that no longer exists (a reopened tab of a deleted one, a
      // stale record) is not recreated on the backend: default instead. A
      // remote address is not in any profile of this computer, so it takes
      // no part in the choice.
      const prefs = getBrowserPrefs()
      const wanted =
        options?.profile ??
        (opener?.kind === "browser" ? opener.browser.profile : undefined) ??
        prefs.newTabProfile
      const profile =
        !remote && browserProfileExists(prefs, wanted)
          ? wanted
          : DEFAULT_BROWSER_PROFILE_ID
      // One tab per page AND profile: the same page in two profiles is two
      // different sessions, and both are worth a tab. A remote tab is its own
      // kind of session: never the same tab as a local one on that address.
      //
      // The blank page is exempt: it is an empty tab, not a page, so two of
      // them are two tabs. Dedupe would also misfire once one is used — a
      // record keeps the URL it was OPENED with, so a blank tab the user has
      // since navigated somewhere would be handed back (and its page brought
      // to the front) in place of the new empty tab they just asked for.
      const existing =
        normalized === BLANK_PAGE_URL
          ? undefined
          : fileTabsRef.current.find(
              (tab) =>
                tab.kind === "browser" &&
                tab.browser.profile === profile &&
                (tab.browser.remote === true) === remote &&
                normalizeUrlForDedupe(tab.browser.initialUrl) === normalized
            )
      if (existing) {
        useFolderTabsStore
          .getState()
          .addFile(existing.id, targetScope, activate !== false)
        if (activate === "tab") {
          // Selected in its target scope by `addFile` above. A tab shared with
          // the current scope must not also take over the current selection
          // for an open aimed at another folder.
          if (!state.enabled || targetScope === state.scope) {
            setActiveFileTabId(existing.id)
          }
        } else activateTab(existing.id, activate === false, targetScope)
        return existing.id
      }
      const record = browserTabRecord(
        randomUUID(),
        url,
        typeof targetScope === "number" ? targetScope : null,
        opener?.id ?? null,
        profile,
        null,
        remote,
        options?.device
      )
      useFolderTabsStore
        .getState()
        .addFile(record.id, targetScope, activate !== false)
      const insert = (prev: FileWorkspaceTab[]) => {
        if (prev.some((tab) => tab.id === record.id)) return prev
        const idx = opener ? prev.findIndex((tab) => tab.id === opener.id) : -1
        const at =
          idx >= 0
            ? idx + 1
            : options?.index == null
              ? prev.length
              : Math.max(0, Math.min(options.index, prev.length))
        const next = [...prev]
        next.splice(at, 0, record)
        return next
      }
      if (activate === false) {
        setFileTabs(insert)
        // Claim the selection only when nothing holds it, exactly as
        // `activateTab`'s background mode does: a strip that holds tabs while
        // the column beside it shows "open a file from the right panel" is a
        // state the user can only get out of by clicking a tab.
        setActiveFileTabId((prev) => prev ?? record.id)
      } else if (activate === "tab") {
        // Shown, but the pane stays put — the page loads and is there to look
        // at without the workspace jumping out of whatever it was on.
        setFileTabs(insert)
        setActiveFileTabId(record.id)
      } else if (opener) {
        setFileTabs(insert)
        setActiveFileTabId(record.id)
        if (!state.enabled || targetScope === state.scope) activateFilePane()
      } else {
        seedLoadingTab(record, false, options?.index, targetScope)
      }
      return record.id
    },
    [
      setActiveFileTabId,
      activateFilePane,
      activateTab,
      browserTabRecord,
      seedLoadingTab,
    ]
  )

  const adoptBrowserTab = useCallback(
    (params: {
      backendTabId: string
      url: string
      openerBackendTabId: string
      /** The profile the backend built the popup in (its opener's). */
      profile?: string | null
    }) => {
      const openerId = buildFileTabId({
        kind: "browser",
        id: params.openerBackendTabId,
      })
      const opener = fileTabsRef.current.find((tab) => tab.id === openerId)
      const targetScope = fileOpeningScope(
        openerId,
        openingScope(opener?.folderId ?? activeFolderRef.current?.id)
      )
      // A popup shares its opener's data store on the backend whatever is
      // said here; the record says the same so the toolbar shows it. The
      // backend's word comes first — the opener record may be gone by now.
      const record = browserTabRecord(
        params.backendTabId,
        params.url,
        typeof targetScope === "number" ? targetScope : null,
        openerId,
        params.profile ??
          (opener?.kind === "browser"
            ? opener.browser.profile
            : getBrowserPrefs().newTabProfile),
        null,
        // A popup lives where its opener's traffic goes — which the profile
        // the backend built it in says too, when the opener's record is gone.
        (opener?.kind === "browser" && opener.browser.remote === true) ||
          remoteConnectionOfProfile(params.profile) !== null
      )
      setFileTabs((prev) => {
        if (prev.some((tab) => tab.id === record.id)) return prev
        const idx = prev.findIndex((tab) => tab.id === openerId)
        if (idx < 0) return [...prev, record]
        const next = [...prev]
        next.splice(idx + 1, 0, record)
        return next
      })
      // A popup is what the user just clicked for: show it, like a browser
      // would, and the opener stays one tab to the left.
      useFolderTabsStore.getState().addFile(record.id, targetScope)
      setActiveFileTabId(record.id)
      if (
        !useFolderTabsStore.getState().enabled ||
        targetScope === useFolderTabsStore.getState().scope
      )
        activateFilePane()
      return record.id
    },
    [setActiveFileTabId, activateFilePane, browserTabRecord]
  )

  const restoreBrowserTabs = useCallback(
    (entries: RestorableBrowserTab[]) => {
      if (entries.length === 0) return
      // Same one-tab-per-URL rule as `openBrowserTab`, so a page already open
      // is not duplicated.
      const keyOf = (tab: FileWorkspaceTab) =>
        tab.kind === "browser"
          ? `${tab.browser.remote === true ? "remote" : tab.browser.profile} ${normalizeUrlForDedupe(tab.browser.initialUrl) ?? ""}`
          : null
      // Records are built once, outside the updater, so a replayed updater
      // inserts the same ids.
      const candidates: { key: string; record: FileWorkspaceTab }[] = []
      const prefs = getBrowserPrefs()
      for (const entry of entries) {
        const normalized = normalizeUrlForDedupe(entry.url)
        if (!normalized) continue
        // An address of the remote host comes back as a remote tab even
        // if its record did not say so (a page that walked there on its
        // own): never as a page of this computer.
        const remote = entry.remote === true || isRemoteHostAddress(entry.url)
        const profile =
          !remote && browserProfileExists(prefs, entry.profile)
            ? entry.profile
            : DEFAULT_BROWSER_PROFILE_ID
        candidates.push({
          key: `${remote ? "remote" : profile} ${normalized}`,
          record: browserTabRecord(
            randomUUID(),
            entry.url,
            entry.folderId,
            null,
            profile,
            entry.title,
            remote,
            entry.device
          ),
        })
      }
      if (candidates.length === 0) return
      // No scope registration here: the updater must not write the store
      // (React may run it during render, or again), and only the merge knows
      // which records land. Committed records join their folder's scope in
      // the provider's post-commit pass.
      setFileTabs((prev) => {
        // Merge, never replace: a tab opened before the restore ran (a deep
        // link, an agent request — the capability probe is a round trip) must
        // not cost the user the whole stored set.
        const open = new Set(prev.flatMap((tab) => keyOf(tab) ?? []))
        const records: FileWorkspaceTab[] = []
        for (const { key, record } of candidates) {
          if (open.has(key)) continue
          open.add(key)
          records.push(record)
        }
        // Records only; not activated, so no surface is created until the
        // user switches to one. The pane state is left exactly as it was.
        return records.length === 0 ? prev : [...prev, ...records]
      })
    },
    [browserTabRecord]
  )

  // A deleted profile has no store any more. Its loaded tabs are closed by
  // the backend as part of the deletion (their records go with the
  // `browser://closed` event, and until then they still name the store their
  // surface lives in); the records that are NOT loaded (restored, suspended)
  // would recreate the store the moment they are shown, so they move to the
  // default profile as soon as the preference says the profile is gone — or
  // go, if the default profile already has a tab on that page (one tab per
  // page and profile).
  useEffect(
    () =>
      subscribeBrowserPrefs(() => {
        const prefs = getBrowserPrefs()
        setFileTabs((prev) => {
          // Dormant = no live state AND no surface being created: a tab
          // whose create is in flight has no state yet but already has a
          // webview in its profile's store on the way, and the backend will
          // close it with the rest of the profile.
          const dormantOrphan = (tab: FileWorkspaceTab) =>
            tab.kind === "browser" &&
            !browserProfileExists(prefs, tab.browser.profile) &&
            getBrowserTabState(tab.id) === null &&
            !hasSurfaceClaim(browserTabBackendId(tab.id) ?? "")
          if (!prev.some(dormantOrphan)) return prev
          // A remote tab is not a page of the default profile, whatever id it
          // carries: never the tab that makes a local one a duplicate.
          const inDefault = new Set(
            prev.flatMap((tab) =>
              tab.kind === "browser" &&
              tab.browser.remote !== true &&
              tab.browser.profile === DEFAULT_BROWSER_PROFILE_ID
                ? [normalizeUrlForDedupe(tab.browser.initialUrl) ?? ""]
                : []
            )
          )
          const next: FileWorkspaceTab[] = []
          for (const tab of prev) {
            if (!dormantOrphan(tab) || tab.kind !== "browser") {
              next.push(tab)
              continue
            }
            const key = normalizeUrlForDedupe(tab.browser.initialUrl) ?? ""
            if (inDefault.has(key)) {
              pendingForgetRef.current.add(tab.id)
              continue
            }
            inDefault.add(key)
            next.push({
              ...tab,
              browser: {
                ...tab.browser,
                profile: DEFAULT_BROWSER_PROFILE_ID,
              },
            })
          }
          return next
        })
      }),
    []
  )

  const suspendBrowserTab = useCallback(
    (tabId: string) => {
      const tab = fileTabsRef.current.find((t) => t.id === tabId)
      if (!tab || tab.kind !== "browser") return false
      const state = getBrowserTabState(tabId)
      if (!state) return false
      // Re-checked here, not just by the caller: the surface host may have
      // mounted (the user switched to this tab) between the caller picking it
      // and this call. `null` means "on screen right now", `undefined` "never
      // shown by this document" — releasing either would blank a live pane.
      if (typeof browserTabHiddenAt(tabId) !== "number") return false
      const url = state.url || state.requestedUrl || tab.browser.initialUrl
      const title = state.title || tab.title
      // Move the record to where the page got to before letting the surface
      // go: the tab strip keeps showing the page's title, and the surface
      // created when the tab is next shown loads that page, not the address
      // the tab was opened with. History and scroll position are lost, as in
      // a browser's discarded tab. A profile deleted while the tab was loaded
      // is left behind here too: the dormant record must not name it — and if
      // the default profile already shows that page, the record goes rather
      // than becoming a duplicate (one tab per page and profile).
      const profile = browserProfileExists(
        getBrowserPrefs(),
        tab.browser.profile
      )
        ? tab.browser.profile
        : DEFAULT_BROWSER_PROFILE_ID
      // Decided inside the updater, against the list as it is when the update
      // applies (a queued insert may land first); the active pointer moves to
      // the neighbouring survivor the way `closeFileTab` does — a suspended
      // tab is off screen, but the file pane may be hidden with it selected.
      const normalized = normalizeUrlForDedupe(url)
      // Folder-tabs selection is per scope and derived from its references
      // until the committed removal drops them (see `pendingForgetRef`).
      const followsFolder = useFolderTabsStore.getState().enabled
      setFileTabs((prev) => {
        const duplicate =
          profile !== tab.browser.profile &&
          prev.some(
            (t) =>
              t.kind === "browser" &&
              t.id !== tabId &&
              t.browser.remote !== true &&
              t.browser.profile === profile &&
              normalizeUrlForDedupe(t.browser.initialUrl) === normalized
          )
        if (!duplicate) {
          return prev.map((t) =>
            t.id === tabId && t.kind === "browser"
              ? {
                  ...t,
                  title,
                  browser: { ...t.browser, initialUrl: url, profile },
                }
              : t
          )
        }
        const idx = prev.findIndex((t) => t.id === tabId)
        const next = prev.filter((t) => t.id !== tabId)
        pendingForgetRef.current.add(tabId)
        if (!followsFolder) {
          setActiveFileTabId((current) => {
            if (current !== tabId) return current
            if (next.length === 0) return null
            return next[Math.min(Math.max(idx, 0), next.length - 1)].id
          })
        }
        return next
      })
      // The surface goes, the tab stays — so what the person answered for the
      // sites it has been on stays with it, and the `browser://closed` the
      // backend emits for this is about the surface. Only a close ends a tab.
      releaseBrowserTab(tabId, { suspending: true })
      return true
    },
    [setActiveFileTabId]
  )

  const setBrowserTabDevice = useCallback(
    (tabId: string, device: "desktop" | EmulatedBrowserDevice) => {
      const next =
        device === "desktop" ? undefined : parseEmulatedBrowserDevice(device)
      // Not a device after all (a size out of range): nothing to switch to,
      // and the desktop is not what was asked for either.
      if (device !== "desktop" && !next) return
      setFileTabs((prev) => {
        const tab = prev.find((t) => t.id === tabId)
        if (!tab || tab.kind !== "browser") return prev
        if (sameBrowserDevice(tab.browser.device, next)) return prev
        // The desktop is the key's absence, not a value of it: a record
        // that never left the desktop and one that came back to it are the
        // same record.
        const browser: BrowserTabSeed = { ...tab.browser }
        if (next) browser.device = next
        else delete browser.device
        return prev.map((t) => (t.id === tabId ? { ...tab, browser } : t))
      })
    },
    []
  )

  // Mark an existing tab as refreshing. Preserves content / originalContent /
  // modifiedContent / gitBaseContent / savedContent / etag / mtimeMs /
  // isDirty / readonly / lineEnding. Clears any prior error state.
  const markTabRefreshing = useCallback((tabId: string) => {
    setFileTabs((prev) =>
      prev.map((tab) =>
        tab.id === tabId
          ? {
              ...tab,
              loading: true,
              saveState: "idle",
              saveError: null,
              loadFailed: false,
              loadNotFound: false,
            }
          : tab
      )
    )
  }, [])

  // Reset an errored tab to a clean cold-load state. The previous error
  // message is currently stored in `content`; clear it so the next load
  // re-enters the placeholder branch instead of flashing the error string.
  const markErrorRetry = useCallback(
    (tabId: string, kind: FileWorkspaceTabKind) => {
      setFileTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? {
                ...tab,
                loading: true,
                content: "",
                originalContent:
                  kind === "rich-diff" ? undefined : tab.originalContent,
                modifiedContent:
                  kind === "rich-diff" ? undefined : tab.modifiedContent,
                saveState: "idle",
                saveError: null,
                loadFailed: false,
                loadNotFound: false,
              }
            : tab
        )
      )
    },
    []
  )

  // Replace an entire tab atomically. Used for synchronous content sources
  // (session diffs, external-conflict diffs) where the caller already holds
  // the final content.
  const replaceTabContent = useCallback(
    (nextTab: FileWorkspaceTab) => {
      const scope = openingScope(nextTab.folderId)
      useFolderTabsStore.getState().addFile(nextTab.id, scope)
      setFileTabs((prev) => {
        const idx = prev.findIndex((tab) => tab.id === nextTab.id)
        if (idx < 0) return [...prev, nextTab]
        const updated = [...prev]
        updated[idx] = nextTab
        return updated
      })
      // 放进了别的项目的组（#953）：那排选中它，当前看着的这排和窗格不动。
      if (
        useFolderTabsStore.getState().enabled &&
        scope !== useFolderTabsStore.getState().scope
      )
        return
      setActiveFileTabId(nextTab.id)
      activateFilePane()
    },
    [setActiveFileTabId, activateFilePane]
  )

  // Orchestrates the "I want to start (or restart) a load for this tab" flow.
  // Encapsulates: cache short-circuit, in-flight dedup, error retry, forced
  // refresh, and cold-load creation. Returns whether the caller should
  // proceed with its fetch.
  const beginFetchGeneration = useCallback((tabId: string): number => {
    nextLoadGenRef.current += 1
    const gen = nextLoadGenRef.current
    inFlightLoadsRef.current.set(tabId, gen)
    return gen
  }, [])

  const decideLoad = useCallback(
    (
      seed: FileWorkspaceTab,
      reload: boolean,
      background = false,
      index?: number,
      requestedScope?: TabScope
    ): LoadDecision => {
      const scope = requestedScope ?? openingScope(seed.folderId)
      // Dedup synchronously. inFlightLoadsRef is updated immediately on
      // generation start, so rapid re-clicks within a single event loop
      // turn collapse here — unlike fileTabsRef.current, which only
      // reflects state after React flushes a render.
      if (inFlightLoadsRef.current.has(seed.id)) {
        activateTab(seed.id, background, scope)
        return { kind: "skip" }
      }

      const existing = fileTabsRef.current.find((t) => t.id === seed.id)
      if (!existing) {
        // "reload" means "refresh an existing tab". If the tab is gone —
        // e.g. the user closed it while a watcher-driven reload was in
        // flight — do not resurrect it as a phantom tab.
        if (reload) return { kind: "skip" }
        seedLoadingTab(seed, background, index, scope)
        return { kind: "fetch", gen: beginFetchGeneration(seed.id) }
      }

      activateTab(existing.id, background, scope)

      // 只有读失败才冷加载重试。文件标签保存失败时 content 是用户没存下的字：
      // 不重载就原样留着（缓存命中），重载走下面不清内容的刷新，编辑器不卸载，
      // 读回的磁盘内容照常同步进去（#1443）。
      if (
        existing.saveState === "error" &&
        (existing.kind !== "file" || existing.loadFailed === true)
      ) {
        markErrorRetry(existing.id, existing.kind)
        return { kind: "fetch", gen: beginFetchGeneration(seed.id) }
      }

      // Stale clean tab — the watcher saw an external change while we were
      // inactive. Promote to reload now so the user never sees stale bytes.
      // Stale dirty tabs are NOT auto-reloaded: conflict resolution belongs
      // to the watcher, which surfaces the prompt instead of clobbering
      // unsaved edits.
      const stalePromotesReload =
        existing.kind === "file" && existing.stale === true && !existing.isDirty

      // 冲突框的重载失败过：再打开就接着重载，内容先原样留着（#1511）
      if (existing.kind === "file" && existing.pendingReload === true) {
        markTabRefreshing(existing.id)
        return {
          kind: "fetch",
          gen: beginFetchGeneration(seed.id),
          keepBuffer: true,
        }
      }

      if (!reload && !stalePromotesReload) {
        // Cache hit — nothing to do.
        return { kind: "skip" }
      }

      markTabRefreshing(existing.id)
      return { kind: "fetch", gen: beginFetchGeneration(seed.id) }
    },
    [
      activateTab,
      beginFetchGeneration,
      markErrorRetry,
      markTabRefreshing,
      seedLoadingTab,
    ]
  )

  // Variant of decideLoad for diff tabs: content is inherently volatile
  // (git state changes), so we always refetch — but non-destructively.
  //
  // `refreshOnly`：文件监视发现工作区变了（改了文件、提交、暂存、切分支）时
  // 重读已经开着的差异标签。不新建标签、不切换当前标签；正在读的那次作废，
  // 以这次重读为准（那次可能读的是变化前的内容）。
  const beginDiffLoad = useCallback(
    (
      seed: FileWorkspaceTab,
      refreshOnly = false
    ): { skip: true } | { skip: false; gen: number } => {
      if (refreshOnly) {
        const existing = fileTabsRef.current.find((t) => t.id === seed.id)
        if (!existing) return { skip: true }
        if (existing.saveState === "error") {
          markErrorRetry(seed.id, seed.kind)
        } else {
          markTabRefreshing(seed.id)
        }
        return { skip: false, gen: beginFetchGeneration(seed.id) }
      }
      if (inFlightLoadsRef.current.has(seed.id)) {
        activateTab(seed.id)
        return { skip: true }
      }

      const existing = fileTabsRef.current.find((t) => t.id === seed.id)
      if (!existing) {
        seedLoadingTab(seed)
        return { skip: false, gen: beginFetchGeneration(seed.id) }
      }

      activateTab(seed.id)
      if (existing.saveState === "error") {
        markErrorRetry(seed.id, seed.kind)
      } else {
        markTabRefreshing(seed.id)
      }
      return { skip: false, gen: beginFetchGeneration(seed.id) }
    },
    [
      activateTab,
      beginFetchGeneration,
      markErrorRetry,
      markTabRefreshing,
      seedLoadingTab,
    ]
  )

  // Called from every fetch's resolve/error path. Returns true iff this
  // particular fetch is still the canonical in-flight load for the tab —
  // i.e. the user hasn't closed the tab, switched folders, or started a
  // newer fetch in the meantime. Also performs the cleanup atomically.
  const settleFetch = useCallback((tabId: string, gen: number): boolean => {
    if (inFlightLoadsRef.current.get(tabId) !== gen) return false
    inFlightLoadsRef.current.delete(tabId)
    return true
  }, [])

  const resolveTab = useCallback(
    (tabId: string, content: string, loading = false) => {
      setFileTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? {
                ...tab,
                content,
                loading,
              }
            : tab
        )
      )
    },
    []
  )

  const rejectTab = useCallback(
    (tabId: string, errorMessage: string, notFound = false) => {
      resolveTab(
        tabId,
        t("unableLoadContent", { message: errorMessage }),
        false
      )
      setFileTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? {
                ...tab,
                saveState: "error",
                saveError: errorMessage,
                loadFailed: true,
                loadNotFound: notFound,
                // 和 rejectFileTab 一样清掉过期标记：读失败本身就是这次核对的
                // 结果。不清的话，激活中的过期标签会被监视钩子当成要重读的，
                // 失败了又重读，无限循环（文件被删后点它的后台标签）。
                ...(tab.kind === "file" ? { stale: false } : {}),
              }
            : tab
        )
      )
    },
    [resolveTab, t]
  )

  const resolveRichDiffTab = useCallback(
    (
      tabId: string,
      originalContent: string,
      modifiedContent: string,
      loading = false
    ) => {
      setFileTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? { ...tab, originalContent, modifiedContent, content: "", loading }
            : tab
        )
      )
    },
    []
  )

  const resolveImageDiffTab = useCallback(
    (tabId: string, imageDiff: ImageDiffSides) => {
      setFileTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? { ...tab, imageDiff, content: "", loading: false }
            : tab
        )
      )
    },
    []
  )

  const consumePendingFileReveal = useCallback((requestId: number) => {
    setPendingFileReveal((prev) =>
      prev && prev.requestId === requestId ? null : prev
    )
  }, [])

  // Background reload: refresh an open tab's content without changing
  // activeFileTabId or activating the file pane. Used by the workspace
  // watcher when an external change touches a clean tab the user isn't
  // currently looking at — VS Code / IntelliJ silently absorb such changes
  // so the next activation sees the latest bytes. Dirty tabs are off-limits
  // (conflict resolution belongs to the watcher via markTabsStale).
  const reloadOpenFileBackground = useCallback(
    async (rawPath: string) => {
      const absPath = normalizeAbsPath(rawPath)
      const io = splitAbsPath(absPath)
      if (!io) return
      const tabId = buildFileTabId({ kind: "file", path: absPath })
      const existing = fileTabsRef.current.find((t) => t.id === tabId)
      if (!existing || existing.kind !== "file") return
      if (existing.isDirty) return
      if (inFlightLoadsRef.current.has(tabId)) return

      const binary = binaryPreviewKind(absPath)

      markTabRefreshing(tabId)
      const gen = beginFetchGeneration(tabId)

      try {
        if (binary) {
          const dataUrl = await withTimeout(
            readBinaryPreview(absPath, binary),
            15_000,
            t("previewRequestTimedOut")
          )
          if (!settleFetch(tabId, gen)) return
          setFileTabs((prev) =>
            prev.map((tab) =>
              tab.id === tabId
                ? {
                    ...tab,
                    content: dataUrl,
                    readonly: true,
                    loading: false,
                    saveState: "idle",
                    saveError: null,
                    stale: false,
                  }
                : tab
            )
          )
          return
        }

        const [result, gitBaseContent] = await withTimeout(
          Promise.all([
            readFileForEdit(io.rootPath, io.ioPath),
            fetchGitBase(absPath),
          ]),
          15_000,
          t("previewRequestTimedOut")
        )
        if (!settleFetch(tabId, gen)) return
        setFileTabs((prev) =>
          prev.map((tab) =>
            tab.id === tabId
              ? {
                  ...tab,
                  content: result.content,
                  gitBaseContent: dedupeGitBase(result.content, gitBaseContent),
                  savedContent: result.content,
                  isDirty: false,
                  etag: result.etag,
                  mtimeMs: result.mtime_ms,
                  readonly: result.readonly,
                  lineEnding: result.line_ending,
                  saveState: "idle",
                  saveError: null,
                  loading: false,
                  stale: false,
                }
              : tab
          )
        )
      } catch (error) {
        if (!settleFetch(tabId, gen)) return
        rejectTab(tabId, toErrorMessage(error))
      }
    },
    [
      beginFetchGeneration,
      fetchGitBase,
      markTabRefreshing,
      rejectTab,
      settleFetch,
      t,
    ]
  )

  // 改名后要按新路径重读一遍的标签（#1787）。等新标签提交、fileTabsRef 同步之后
  // 再读：重读按 fileTabsRef 找标签。
  const retargetReloadPathsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const pending = retargetReloadPathsRef.current
    if (pending.size === 0) return
    const paths = [...pending]
    pending.clear()
    for (const path of paths) void reloadOpenFileBackground(path)
  }, [fileTabs, reloadOpenFileBackground])

  const retargetFilePaths = useCallback(
    (rawOldPath: string, rawNewPath: string) => {
      const oldPath = normalizeAbsPath(rawOldPath)
      const newPath = normalizeAbsPath(rawNewPath)
      if (oldPath === newPath) return
      const moved = (path: string): string | null => {
        if (path === oldPath) return newPath
        const prefix = oldPath.endsWith("/") ? oldPath : `${oldPath}/`
        return path.startsWith(prefix)
          ? normalizeAbsPath(`${newPath}/${path.slice(prefix.length)}`)
          : null
      }
      const liveIds = new Set(fileTabsRef.current.map((tab) => tab.id))
      // 旧 id → 新路径。新路径上已经开着标签的不动（磁盘上改名不会撞上已有的
      // 文件，这里只是兜底，不让两个标签变成同一个 id）。
      const renames = new Map<string, string>()
      for (const tab of fileTabsRef.current) {
        if (tab.kind !== "file" || !tab.path) continue
        const next = moved(tab.path)
        if (!next) continue
        const nextId = buildFileTabId({ kind: "file", path: next })
        if (liveIds.has(nextId)) continue
        renames.set(tab.id, next)
      }
      if (renames.size === 0) return
      const idRenames = new Map(
        [...renames].map(([id, path]) => [
          id,
          buildFileTabId({ kind: "file", path }),
        ])
      )
      const renameId = (id: string) => idRenames.get(id) ?? id
      // 没改过的标签按新路径重读一遍：改名前后文件监听可能已经把它标成「读不到」，
      // 或者旧路径上的读取还没回来（那次读按旧 id 落不到新标签上，会一直转圈）。
      // 有未保存改动的不重读，内容原样留着。要在下面提交之前记下：flushSync
      // 提交时就会跑重读的 effect。
      for (const [id, path] of renames) {
        const tab = fileTabsRef.current.find((candidate) => candidate.id === id)
        if (tab && !tab.isDirty) retargetReloadPathsRef.current.add(path)
      }
      // 标签和标签组的引用在同一次渲染里一起换，不然中间那一帧组里引用的新 id
      // 找不到标签，标签栏会空一下（文件列跟着收起、最大化被复位）。
      flushSync(() => {
        setFileTabs((prev) =>
          prev.map((tab) => {
            const next = renames.get(tab.id)
            if (!next || tab.kind !== "file") return tab
            const binary = binaryPreviewKind(next)
            const office = !binary && isOfficePreviewable(next)
            return {
              ...tab,
              id: buildFileTabId({ kind: "file", path: next }),
              path: next,
              title: fileName(next),
              description: next,
              language: binary ?? (office ? "office" : languageFromPath(next)),
            }
          })
        )
        useFolderTabsStore.getState().renameFiles(idRenames)
        setNormalActiveFileTabId((current) =>
          current == null ? current : renameId(current)
        )
        setPreviewFileTabIds((prev) => {
          if (![...prev].some((id) => idRenames.has(id))) return prev
          return new Set([...prev].map(renameId))
        })
      })
      if (selectedFileIdRef.current != null) {
        selectedFileIdRef.current = renameId(selectedFileIdRef.current)
      }
      tabRecencyRef.current = tabRecencyRef.current.map(renameId)
    },
    []
  )

  // Mark the tab matching `path` as stale so the next activation triggers a
  // reload (clean) or a conflict prompt (dirty). The watcher calls this for
  // dirty non-active tabs when an external change is observed, since silently
  // reloading would discard the user's unsaved edits.
  const markTabsStale = useCallback((rawPath: string) => {
    const tabId = buildFileTabId({
      kind: "file",
      path: normalizeAbsPath(rawPath),
    })
    setFileTabs((prev) => {
      const idx = prev.findIndex((tab) => tab.id === tabId)
      if (idx < 0) return prev
      const tab = prev[idx]
      if (tab.stale === true) return prev
      const updated = [...prev]
      updated[idx] = { ...tab, stale: true }
      return updated
    })
  }, [])

  // 外部改了有没存改动的文件、却读不到磁盘：冲突框出不来，至少提示一下，
  // 改动照旧留在编辑器里（#1511）。
  const notifyExternalReadFailed = useCallback(
    (rawPath: string, errorMessage: string) => {
      const name = rawPath.split(/[\\/]/).pop() || rawPath
      toast.error(t("externalReadFailed", { name }), {
        description: errorMessage,
      })
    },
    [t]
  )

  // Batch variant for the watcher's lazy background pass: N affected
  // background tabs cost ONE setState and zero disk reads. Patches ONLY
  // the `stale` flag — never content or any other field — so it composes
  // safely with concurrent keystroke updaters in the same React batch.
  const markTabsStaleBatch = useCallback((rawPaths: string[]) => {
    if (rawPaths.length === 0) return
    const tabIds = new Set(
      rawPaths.map((rawPath) =>
        buildFileTabId({ kind: "file", path: normalizeAbsPath(rawPath) })
      )
    )
    setFileTabs((prev) => {
      let changed = false
      const next = prev.map((tab) => {
        if (!tabIds.has(tab.id) || tab.kind !== "file") return tab
        if (tab.stale === true) return tab
        changed = true
        return { ...tab, stale: true }
      })
      return changed ? next : prev
    })
  }, [])

  // Write a prefetched FileEditContent into the matching tab. The change-
  // detection watcher uses this after its resolver has already read the
  // latest disk content — without this we would re-read every file twice
  // per workspace event (resolver + reload). Dirty tabs are skipped so
  // unsaved edits are never silently clobbered.
  //
  // Concurrency contract: the in-flight marker is bumped to invalidate any
  // concurrent openFilePreview's pending settle (so an older read cannot
  // overwrite our newer payload) and is then settled IMMEDIATELY after the
  // synchronous content write. The slow, cosmetic git-base refresh runs
  // out-of-band — it does NOT extend the in-flight marker's lifetime —
  // so a stuck git invocation cannot block a subsequent user-initiated
  // reload via the openFilePreview dedup path.
  const applyExternalReload = useCallback(
    async (rawPath: string, fetched: FileEditContent) => {
      const absPath = normalizeAbsPath(rawPath)
      const tabId = buildFileTabId({ kind: "file", path: absPath })
      // Outer existence check — purely to avoid bumping the in-flight gen
      // for a non-existent path (which would pollute openFilePreview's
      // dedup). The dirty guard is NOT outer: fileTabsRef can lag a tick
      // behind a user keystroke whose dirty update is already enqueued
      // but not yet committed. The atomic check lives inside the
      // setFileTabs updater below, where prev reflects every earlier
      // queued updater (including the keystroke).
      const existing = fileTabsRef.current.find((t) => t.id === tabId)
      if (!existing || existing.kind !== "file") return

      const gen = beginFetchGeneration(tabId)
      const fetchedEtag = fetched.etag

      // Atomic write: refuses the apply if the tab became dirty between
      // our outer existence check and the actual commit (e.g. user typed
      // in the same React batch as the watcher's apply call). The refused
      // branch flips stale=true so the aux-panel effect (stale && isDirty
      // → announceConflict) surfaces the divergence immediately instead
      // of waiting for the next save to discover the etag mismatch.
      setFileTabs((prev) =>
        prev.map((tab) => {
          if (tab.id !== tabId || tab.kind !== "file") return tab
          if (tab.isDirty) return { ...tab, stale: true }
          return {
            ...tab,
            content: fetched.content,
            savedContent: fetched.content,
            isDirty: false,
            etag: fetched.etag,
            mtimeMs: fetched.mtime_ms,
            readonly: fetched.readonly,
            lineEnding: fetched.line_ending,
            loading: false,
            stale: false,
            saveState: "idle",
            saveError: null,
          }
        })
      )

      // Release the in-flight marker NOW. Two-stage invalidation: the
      // beginFetchGeneration above already poisoned any concurrent
      // openFilePreview fetch (its settleFetch will fail), so clearing
      // here cannot resurrect an in-flight overwrite. The cosmetic git
      // base refresh below is decoupled — slow git must not block user
      // reload dedup. (Each call's settle is mutually exclusive: the
      // last applyExternalReload's gen wins, prior gens are stale.)
      settleFetch(tabId, gen)

      // Fire-and-forget git base refresh, etag-gated.
      //
      // The captured fetchedEtag doubles as a staleness token: if our
      // atomic write above succeeded, the tab now carries fetchedEtag;
      // if it was refused (dirty), or a later applyExternalReload /
      // openFilePreview reload / close+reopen changed the tab, the tab
      // carries a different etag. The final write checks tab.etag ===
      // fetchedEtag inside the updater so a stale fetch can never paint
      // gitter decorations onto a tab whose content has moved on. No
      // separate generation token needed — etag is the natural fingerprint.
      void (async () => {
        try {
          const gitBaseContent = await withTimeout(
            fetchGitBase(absPath),
            15_000,
            t("previewRequestTimedOut")
          )
          setFileTabs((prev) =>
            prev.map((tab) => {
              if (tab.id !== tabId || tab.kind !== "file") return tab
              if (tab.etag !== fetchedEtag) return tab
              return {
                ...tab,
                gitBaseContent: dedupeGitBase(tab.content, gitBaseContent),
              }
            })
          )
        } catch {
          // Timeout or unexpected failure: leave existing gitBaseContent.
        }
      })()
    },
    [beginFetchGeneration, fetchGitBase, settleFetch, t]
  )

  // Mark a clean open tab as load-failed. Used by the change-detection
  // watcher when a readFileForEdit on a changed path fails (most commonly
  // external delete). Dirty tabs are deliberately not touched here — the
  // watcher routes them to markTabsStale so unsaved edits are preserved.
  const rejectFileTab = useCallback(
    (rawPath: string, rawErrorMessage: string, notFound?: boolean) => {
      // 文件被外部删掉或挪走：和第一次打开时一样给一句人话，不用后端原文（#1703）
      const errorMessage = notFound ? t("fileNoLongerExists") : rawErrorMessage
      const tabId = buildFileTabId({
        kind: "file",
        path: normalizeAbsPath(rawPath),
      })
      // Outer existence check only; the dirty guard is atomic inside the
      // updater (see applyExternalReload for the same race shape).
      const existing = fileTabsRef.current.find((t) => t.id === tabId)
      if (!existing || existing.kind !== "file") return

      // Bump generation so any concurrent fetch's settle is invalidated
      // and cannot overwrite the error message we are about to write.
      const gen = beginFetchGeneration(tabId)
      setFileTabs((prev) =>
        prev.map((tab) => {
          if (tab.id !== tabId || tab.kind !== "file") return tab
          // Symmetric with applyExternalReload's dirty refusal: surface
          // the divergence via stale rather than silently no-op. Callers
          // typically also call markTabsStale, so this is usually
          // idempotent; the in-updater write protects direct callers.
          if (tab.isDirty) return { ...tab, stale: true }
          return {
            ...tab,
            content: t("unableLoadContent", { message: errorMessage }),
            loading: false,
            stale: false,
            saveState: "error",
            saveError: errorMessage,
            loadFailed: true,
            // 编辑区靠它只显示「已删除或移走」（#1703）
            loadNotFound: notFound === true,
          }
        })
      )
      settleFetch(tabId, gen)
    },
    [beginFetchGeneration, settleFetch, t]
  )

  const openFilePreview = useCallback(
    async (
      rawPath: string,
      options?: {
        line?: number
        reload?: boolean
        folderId?: number
        background?: boolean
        index?: number
      }
    ) => {
      const openerScope = openingScope(options?.folderId)
      const targetFolderId =
        options?.folderId ??
        (typeof openerScope === "number" ? openerScope : undefined)
      const absPath = await resolveOpenAbsolutePath(rawPath, targetFolderId)
      if (!absPath) return null
      // 没指定项目时按文件所在的目录放：别的项目的文件进那个项目的组、后台打开（#790）。
      // 当前组里已经有这个文件（明确开进来的、正在看的标签自动刷新、冲突后重新加载）
      // 就留在当前组，不去动所属项目那排的选中，也让带行号的链接就地跳行。
      const openerRefs =
        useFolderTabsStore.getState().fileRefs[openerScope] ?? []
      const inOpenerGroup = openerRefs.includes(
        buildFileTabId({ kind: "file", path: absPath })
      )
      const targetScope =
        options?.folderId == null && !inOpenerGroup
          ? followOwnerScope(absPath, openerScope)
          : openerScope
      const io = splitAbsPath(absPath)
      if (!io) return null
      // The load runs in an inner closure purely so every early `return`
      // below stays a plain "stop here" — the resolved absolute path is the
      // caller's answer either way, and surfaces that mirror the tab
      // elsewhere (the transcript's file viewer drawer) need it to find the
      // tab this call created.
      await (async () => {
        const background =
          options?.background === true ||
          (useFolderTabsStore.getState().enabled &&
            useFolderTabsStore.getState().scope !== targetScope)
        const requestedLine =
          typeof options?.line === "number" && Number.isFinite(options.line)
            ? Math.max(1, Math.floor(options.line))
            : null
        // A background open never touches the pending reveal: it is not
        // asking the file column to scroll anywhere, and clearing the field
        // would cancel a reveal some other opener is waiting on.
        // 按目录挪到别的项目的打开（#790）也要记住行号：标签成了那个项目的当前标签，
        // 切过去时文件列按路径对上了才跳行。
        const rerouted =
          options?.background !== true && targetScope !== openerScope
        if (requestedLine && rerouted) {
          fileRevealRequestIdRef.current += 1
          reroutedRevealIdRef.current = fileRevealRequestIdRef.current
          setPendingFileReveal({
            requestId: fileRevealRequestIdRef.current,
            path: absPath,
            line: requestedLine,
            scope: targetScope,
          })
        } else if (!background) {
          if (requestedLine) {
            fileRevealRequestIdRef.current += 1
            setPendingFileReveal({
              requestId: fileRevealRequestIdRef.current,
              path: absPath,
              line: requestedLine,
            })
          } else {
            // 等着切项目的跳行请求（#790）留着，除非是在它等的那个项目里开的就是那个文件；
            // 别的项目里开着的同一个文件重新打开、自动刷新不算（#953）。
            setPendingFileReveal((prev) =>
              prev &&
              prev.requestId === reroutedRevealIdRef.current &&
              (prev.path !== absPath || prev.scope !== targetScope)
                ? prev
                : null
            )
          }
        }
        const tabId = buildFileTabId({ kind: "file", path: absPath })
        const binary = binaryPreviewKind(absPath)
        const office = !binary && isOfficePreviewable(absPath)
        const seed = loadingTab(
          tabId,
          null,
          "file",
          fileName(absPath),
          absPath,
          absPath,
          binary ?? (office ? "office" : languageFromPath(absPath))
        )

        useFolderTabsStore
          .getState()
          .addFile(tabId, targetScope, options?.background !== true)
        // 按目录开进了别的项目的组（#790）：那个项目的记录也记上，刷新后切过去
        // 标签还在（#1046）。当前项目的记录照旧由持久化按标签栏写。后台加载的
        // （画布的文件卡片）组里不选中它，记录里也不改选中。
        if (typeof targetScope === "number" && targetScope !== openerScope) {
          recordFileTabInFolder(targetScope, absPath, fileTabsServerKey(), {
            select: options?.background !== true,
          })
        }
        const decision = decideLoad(
          seed,
          options?.reload ?? false,
          background,
          options?.index,
          targetScope
        )
        if (decision.kind === "skip") return
        const { gen, keepBuffer } = decision

        try {
          // Office files (.docx/.xlsx/.pptx) are binary OpenXML — never read as
          // text. The OfficePreview component renders them via the OfficeCLI
          // backend on its own, so just settle the tab as a ready preview shell.
          if (office) {
            // 预览自己去渲染、不读内容，文件不在了也会开成正常的标签。先探一下：
            // 后端明确回「不存在」才当出错的标签（交给下面的 catch）；太大、超时、
            // 读失败这些说明文件还在，照样开成预览。
            try {
              await withTimeout(
                readFileBase64(absPath, OFFICE_PROBE_MAX_BYTES),
                15_000,
                t("previewRequestTimedOut")
              )
            } catch (error) {
              if (isNotFoundError(error)) throw error
            }
            if (!settleFetch(tabId, gen)) return
            setFileTabs((prev) =>
              prev.map((tab) =>
                tab.id === tabId
                  ? {
                      ...tab,
                      content: "",
                      readonly: true,
                      loading: false,
                      saveState: "idle",
                      saveError: null,
                      stale: false,
                    }
                  : tab
              )
            )
            return
          }

          // Images and PDFs are bytes, not text: they land on the tab as a
          // `data:` URL for their renderer, with no etag and no git base.
          if (binary) {
            const dataUrl = await withTimeout(
              readBinaryPreview(absPath, binary),
              15_000,
              t("previewRequestTimedOut")
            )
            if (!settleFetch(tabId, gen)) return
            setFileTabs((prev) =>
              prev.map((tab) =>
                tab.id === tabId
                  ? {
                      ...tab,
                      content: dataUrl,
                      readonly: true,
                      loading: false,
                      saveState: "idle",
                      saveError: null,
                      stale: false,
                    }
                  : tab
              )
            )
            return
          }

          const [result, gitBaseContent] = await withTimeout(
            Promise.all([
              readFileForEdit(io.rootPath, io.ioPath),
              fetchGitBase(absPath),
            ]),
            15_000,
            t("previewRequestTimedOut")
          )
          if (!settleFetch(tabId, gen)) return
          setFileTabs((prev) =>
            prev.map((tab) =>
              tab.id === tabId
                ? {
                    ...tab,
                    content: result.content,
                    gitBaseContent: dedupeGitBase(
                      result.content,
                      gitBaseContent
                    ),
                    savedContent: result.content,
                    isDirty: false,
                    etag: result.etag,
                    mtimeMs: result.mtime_ms,
                    readonly: result.readonly,
                    lineEnding: result.line_ending,
                    saveState: "idle",
                    saveError: null,
                    loading: false,
                    stale: false,
                    pendingReload: false,
                  }
                : tab
            )
          )
        } catch (error) {
          if (!settleFetch(tabId, gen)) return
          if (requestedLine) {
            setPendingFileReveal((prev) =>
              prev && prev.path === absPath ? null : prev
            )
          }
          if (keepBuffer) {
            // 接着做的重载又读失败：用户打的字原样留着，下次打开再试
            const message = toErrorMessage(error)
            setFileTabs((prev) =>
              prev.map((tab) =>
                tab.id === tabId
                  ? {
                      ...tab,
                      loading: false,
                      saveState: "error",
                      saveError: message,
                    }
                  : tab
              )
            )
            return
          }
          // 文件（或它所在的文件夹）已经不在了：给一句人话，不用后端原文
          const notFound = isNotFoundError(error)
          rejectTab(
            tabId,
            notFound ? t("fileNoLongerExists") : toErrorMessage(error),
            notFound
          )
        }
      })()
      return absPath
    },
    [
      decideLoad,
      fetchGitBase,
      rejectTab,
      resolveOpenAbsolutePath,
      settleFetch,
      t,
    ]
  )

  // Auto-surface the Office documents (.docx/.xlsx/.pptx) an agent writes
  // through its tools. The backend keeps, per running turn, the paths that
  // turn's tool calls name and confirms them by file time once a call settles
  // (`src-tauri/src/agent_turn_files`); confirmed paths arrive here on
  // `folder://agent-turn-files`. Nothing else opens a preview: workspace
  // watcher events — sync clients, antivirus, a branch switch, another program
  // touching documents — never reach this path.
  //
  // `autoOpenedOfficePathsRef` lives as long as this window: once a document
  // has been shown here (auto-opened, or already open by hand), closing it
  // keeps it closed for the rest of the window's life — across folder
  // switches and later turns that write it again.
  const officeAutoPreview = useOfficeAutoPreview()
  useEffect(() => {
    if (!folderPath || !officeAutoPreview) return
    const autoOpened = autoOpenedOfficePathsRef.current
    const root = normalizeAbsPath(folderPath)
    const rootPrefix = root.endsWith("/") ? root : `${root}/`
    let cancelled = false
    let unlisten: (() => void) | null = null
    void subscribe<AgentTurnFilesEvent>(AGENT_TURN_FILES_EVENT, (event) => {
      if (cancelled) return
      for (const raw of event?.paths ?? []) {
        const abs = normalizeAbsPath(raw)
        // Another folder's document: that window's business.
        if (!isPathUnderRoot(abs, root)) continue
        const rel = abs.slice(rootPrefix.length)
        if (!isOfficePreviewable(rel)) continue
        // Dot-prefixed paths are hidden/machine-owned (editor lock files,
        // anything under `.git`/`.tmp`), and Office/WPS owner files
        // (`~$report.docx`) carry a real office extension — neither is a
        // document the agent meant to show. Hidden-ness is judged inside the
        // folder only, so a workspace that itself lives under a dot-directory
        // still previews.
        if (isHiddenPath(rel) || isOfficeOwnerFile(rel)) continue
        if (autoOpened.has(abs)) continue
        // Counts as a sighting even when the tab is already open (say the
        // user opened it by hand): this feature surfaces documents the user
        // has not seen, so closing it must not make it a fresh auto-open.
        autoOpened.add(abs)
        if (
          fileTabsRef.current.some(
            (tab) => tab.kind === "file" && tab.path === abs
          )
        ) {
          continue
        }
        void openFilePreview(abs)
      }
    })
      .then((stop) => {
        if (cancelled) stop()
        else unlisten = stop
      })
      .catch(() => {
        // No event channel (transport down): nothing to auto-open.
      })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [folderPath, officeAutoPreview, openFilePreview])

  // The image counterpart of the three rich-diff loaders below: a binary image
  // has no text sides to fetch (`git show` refuses it outright), so both sides
  // come back as bytes and land on the tab as an `imageDiff` instead.
  const loadImageRichDiff = useCallback(
    async (args: {
      tabId: string
      gen: number
      folderPath: string
      file: string
      original: ImageDiffSource
      modified: ImageDiffSource
      timeoutMessage: string
    }) => {
      try {
        const sides = await withTimeout(
          loadImageDiffSides(
            args.folderPath,
            args.file,
            args.original,
            args.modified
          ),
          20_000,
          args.timeoutMessage
        )
        if (settleFetch(args.tabId, args.gen)) {
          resolveImageDiffTab(args.tabId, sides)
        }
      } catch (error) {
        if (settleFetch(args.tabId, args.gen)) {
          rejectTab(args.tabId, toErrorMessage(error))
        }
      }
    },
    [rejectTab, resolveImageDiffTab, settleFetch]
  )

  const openWorkingTreeDiff = useCallback(
    async (
      rawPath?: string,
      options?: {
        mode?: "auto" | "unified" | "overview"
        folderId?: number
        refreshOnly?: boolean
      }
    ) => {
      const refreshOnly = options?.refreshOnly === true
      const target = resolveTargetFolder(options?.folderId)
      if (!target) return
      const folderPath = target.path

      if (!rawPath) {
        const tabId = buildFileTabId({
          kind: "diff-working-all",
          folderId: target.id,
        })
        const title = t("diffTitleWorkspace")
        const description = t("diffDescriptionWorkingTree")
        const seed = loadingTab(
          tabId,
          target.id,
          "diff",
          title,
          description,
          null,
          "diff"
        )
        const decision = beginDiffLoad(seed, refreshOnly)
        if (decision.skip) return
        const { gen } = decision
        try {
          const result = await withTimeout(
            gitDiff(folderPath),
            20_000,
            t("diffRequestTimedOut")
          )
          if (settleFetch(tabId, gen))
            resolveTab(tabId, result || t("noChanges"), false)
        } catch (error) {
          if (settleFetch(tabId, gen)) rejectTab(tabId, toErrorMessage(error))
        }
        return
      }

      const path = normalizePath(rawPath)
      const mode = options?.mode ?? "auto"

      if (mode === "overview") {
        const isRoot = path === "."
        const displayPath = isRoot ? folderPath : path
        const tabId = buildFileTabId({
          kind: "diff-working-overview",
          folderId: target.id,
          path,
        })
        const title = t("diffTitleFile", {
          name: fileName(displayPath ?? path),
        })
        const description = displayPath ?? path
        const seed = loadingTab(
          tabId,
          target.id,
          "diff",
          title,
          description,
          path,
          "diff"
        )
        const decision = beginDiffLoad(seed, refreshOnly)
        if (decision.skip) return
        const { gen } = decision
        try {
          const result = await withTimeout(
            gitDiff(folderPath, path),
            20_000,
            t("diffRequestTimedOut")
          )
          if (settleFetch(tabId, gen))
            resolveTab(tabId, result || t("noChanges"), false)
        } catch (error) {
          if (settleFetch(tabId, gen)) rejectTab(tabId, toErrorMessage(error))
        }
        return
      }

      if (mode === "unified") {
        const tabId = buildFileTabId({
          kind: "diff-working-unified",
          folderId: target.id,
          path,
        })
        const title = t("diffTitleFile", { name: fileName(path) })
        const description = path
        const seed = loadingTab(
          tabId,
          target.id,
          "diff",
          title,
          description,
          path,
          "diff"
        )
        const decision = beginDiffLoad(seed, refreshOnly)
        if (decision.skip) return
        const { gen } = decision
        try {
          const result = await withTimeout(
            gitDiff(folderPath, path),
            20_000,
            t("diffRequestTimedOut")
          )
          if (settleFetch(tabId, gen))
            resolveTab(tabId, result || t("noChanges"), false)
        } catch (error) {
          if (settleFetch(tabId, gen)) rejectTab(tabId, toErrorMessage(error))
        }
        return
      }

      const tabId = buildFileTabId({
        kind: "diff-working",
        folderId: target.id,
        path,
      })
      const title = t("diffTitleFile", { name: fileName(path) })
      const description = path
      const isImageDiff = isBinaryImageFile(path)
      const lang = isImageDiff ? "image" : languageFromPath(path)

      const seed = loadingTab(
        tabId,
        target.id,
        "rich-diff",
        title,
        description,
        path,
        lang
      )
      const decision = beginDiffLoad(seed, refreshOnly)
      if (decision.skip) return
      const { gen } = decision
      if (isImageDiff) {
        await loadImageRichDiff({
          tabId,
          gen,
          folderPath,
          file: path,
          // A fresh repo has an unborn HEAD: nothing came before, which is
          // an absent side rather than a failed read.
          original: { kind: "ref", ref: "HEAD", missingRefIsAbsent: true },
          modified: { kind: "worktree" },
          timeoutMessage: t("diffRequestTimedOut"),
        })
        return
      }
      try {
        const [originalContent, modifiedResult] = await withTimeout(
          Promise.all([
            gitShowFile(folderPath, path).catch(() => ""),
            readFilePreview(folderPath, path).catch(() => ({
              content: "",
              path: "",
            })),
          ]),
          20_000,
          t("diffRequestTimedOut")
        )
        if (settleFetch(tabId, gen))
          resolveRichDiffTab(tabId, originalContent, modifiedResult.content)
      } catch (error) {
        if (settleFetch(tabId, gen)) rejectTab(tabId, toErrorMessage(error))
      }
    },
    [
      beginDiffLoad,
      loadImageRichDiff,
      rejectTab,
      resolveTab,
      resolveRichDiffTab,
      resolveTargetFolder,
      settleFetch,
      t,
    ]
  )

  const openBranchDiff = useCallback(
    async (
      branch: string,
      rawPath?: string,
      options?: {
        mode?: "default" | "overview"
        folderId?: number
        // 文件监视重读用：原地刷新已经开着的比较标签，不新建、不切换。
        refreshOnly?: boolean
      }
    ) => {
      const target = resolveTargetFolder(options?.folderId)
      if (!target) return
      const refreshOnly = options?.refreshOnly === true
      const folderPath = target.path
      const targetBranch = branch.trim()
      if (!targetBranch) return

      const path = rawPath ? normalizePath(rawPath) : null
      const mode = options?.mode ?? "default"
      const tabId =
        mode === "overview"
          ? buildFileTabId({
              kind: "diff-branch-overview",
              folderId: target.id,
              branch: targetBranch,
              path,
            })
          : buildFileTabId({
              kind: "diff-branch",
              folderId: target.id,
              branch: targetBranch,
              path,
            })
      const title = path
        ? t("compareTitleFile", { name: fileName(path) })
        : t("compareTitleBranch", { branch: targetBranch })
      const description = path
        ? t("compareDescriptionPath", { path, branch: targetBranch })
        : t("compareDescriptionBranch", { branch: targetBranch })

      if (mode !== "overview" && path) {
        const isImageDiff = isBinaryImageFile(path)
        const lang = isImageDiff ? "image" : languageFromPath(path)
        const seed = loadingTab(
          tabId,
          target.id,
          "rich-diff",
          title,
          description,
          path,
          lang
        )
        const decision = beginDiffLoad(seed, refreshOnly)
        if (decision.skip) return
        const { gen } = decision
        if (isImageDiff) {
          await loadImageRichDiff({
            tabId,
            gen,
            folderPath,
            file: path,
            original: { kind: "ref", ref: targetBranch },
            modified: { kind: "worktree" },
            timeoutMessage: t("branchCompareRequestTimedOut"),
          })
          return
        }
        try {
          const [originalContent, modifiedResult] = await withTimeout(
            Promise.all([
              gitShowFile(folderPath, path, targetBranch).catch(() => ""),
              readFilePreview(folderPath, path).catch(() => ({
                content: "",
                path: "",
              })),
            ]),
            20_000,
            t("branchCompareRequestTimedOut")
          )
          if (settleFetch(tabId, gen))
            resolveRichDiffTab(tabId, originalContent, modifiedResult.content)
        } catch (error) {
          if (settleFetch(tabId, gen)) rejectTab(tabId, toErrorMessage(error))
        }
        return
      }

      const seed = loadingTab(
        tabId,
        target.id,
        "diff",
        title,
        description,
        path,
        "diff"
      )
      const decision = beginDiffLoad(seed, refreshOnly)
      if (decision.skip) return
      const { gen } = decision
      try {
        const result = await withTimeout(
          gitDiffWithBranch(folderPath, targetBranch, path ?? undefined),
          20_000,
          t("branchCompareRequestTimedOut")
        )
        if (settleFetch(tabId, gen))
          resolveTab(tabId, result || t("noChanges"), false)
      } catch (error) {
        if (settleFetch(tabId, gen)) rejectTab(tabId, toErrorMessage(error))
      }
    },
    [
      beginDiffLoad,
      loadImageRichDiff,
      rejectTab,
      resolveRichDiffTab,
      resolveTab,
      resolveTargetFolder,
      settleFetch,
      t,
    ]
  )

  // 文件监视用：按标签 id 原地重读一个工作区差异标签（四种 HEAD ↔ 工作区
  // 差异和两种分支 ↔ 工作区比较都算），不激活它。别的标签、已经关掉的标签
  // 什么都不做。
  const refreshWorkingTreeDiffTab = useCallback(
    (tabId: string) => {
      const parts = parseFileTabId(tabId)
      if (!parts) return
      switch (parts.kind) {
        case "diff-working-all":
          void openWorkingTreeDiff(undefined, {
            folderId: parts.folderId,
            refreshOnly: true,
          })
          return
        case "diff-working":
        case "diff-working-unified":
        case "diff-working-overview":
          void openWorkingTreeDiff(parts.path, {
            folderId: parts.folderId,
            mode:
              parts.kind === "diff-working"
                ? "auto"
                : parts.kind === "diff-working-unified"
                  ? "unified"
                  : "overview",
            refreshOnly: true,
          })
          return
        case "diff-branch":
        case "diff-branch-overview":
          void openBranchDiff(parts.branch, parts.path ?? undefined, {
            folderId: parts.folderId,
            mode: parts.kind === "diff-branch" ? "default" : "overview",
            refreshOnly: true,
          })
          return
        default:
          return
      }
    },
    [openWorkingTreeDiff, openBranchDiff]
  )

  const refreshWorkingTreeDiffs = useCallback(
    (folderId: number) => {
      const ids = workingDiffTabIdsForFolder(
        fileTabsRef.current.map((tab) => tab.id),
        folderId
      )
      for (const id of ids) refreshWorkingTreeDiffTab(id)
    },
    [refreshWorkingTreeDiffTab]
  )

  const openCommitDiff = useCallback(
    async (
      commit: string,
      rawPath?: string,
      message?: string,
      options?: { folderId?: number }
    ) => {
      const target = resolveTargetFolder(options?.folderId)
      if (!target) return
      const folderPath = target.path
      const path = rawPath ? normalizePath(rawPath) : null
      const tabId = buildFileTabId({
        kind: "diff-commit",
        folderId: target.id,
        commit,
        path,
      })
      const title = path
        ? t("diffTitleCommitFile", {
            name: fileName(path),
            hash: commit.slice(0, 7),
          })
        : t("diffTitleCommit", { hash: commit.slice(0, 7) })
      const description = path
        ? t("diffDescriptionCommitPath", { path, commit })
        : message || t("diffDescriptionCommit", { commit })

      if (path) {
        const isImageDiff = isBinaryImageFile(path)
        const lang = isImageDiff ? "image" : languageFromPath(path)
        const seed = loadingTab(
          tabId,
          target.id,
          "rich-diff",
          title,
          description,
          path,
          lang
        )
        const decision = beginDiffLoad(seed)
        if (decision.skip) return
        const { gen } = decision
        if (isImageDiff) {
          await loadImageRichDiff({
            tabId,
            gen,
            folderPath,
            file: path,
            // A commit's parent fails to resolve for two reasons: it is a
            // root commit, or this is a shallow clone's boundary. Both read
            // as "nothing came before" — which is what git itself reports
            // (`git show` at a shallow boundary lists every file as added),
            // and what the text diff beside this one already assumes.
            original: {
              kind: "ref",
              ref: `${commit}~1`,
              missingRefIsAbsent: true,
            },
            modified: { kind: "ref", ref: commit },
            timeoutMessage: t("commitDiffRequestTimedOut"),
          })
          return
        }
        try {
          const [originalContent, modifiedContent] = await withTimeout(
            Promise.all([
              gitShowFile(folderPath, path, `${commit}~1`).catch(() => ""),
              gitShowFile(folderPath, path, commit).catch(() => ""),
            ]),
            20_000,
            t("commitDiffRequestTimedOut")
          )
          if (settleFetch(tabId, gen))
            resolveRichDiffTab(tabId, originalContent, modifiedContent)
        } catch (error) {
          if (settleFetch(tabId, gen)) rejectTab(tabId, toErrorMessage(error))
        }
      } else {
        const seed = loadingTab(
          tabId,
          target.id,
          "diff",
          title,
          description,
          path,
          "diff"
        )
        const decision = beginDiffLoad(seed)
        if (decision.skip) return
        const { gen } = decision
        try {
          const result = await withTimeout(
            gitShowDiff(folderPath, commit, undefined),
            20_000,
            t("commitDiffRequestTimedOut")
          )
          if (settleFetch(tabId, gen))
            resolveTab(tabId, result || t("noDiffOutput"), false)
        } catch (error) {
          if (settleFetch(tabId, gen)) rejectTab(tabId, toErrorMessage(error))
        }
      }
    },
    [
      beginDiffLoad,
      loadImageRichDiff,
      rejectTab,
      resolveTab,
      resolveRichDiffTab,
      resolveTargetFolder,
      settleFetch,
      t,
    ]
  )

  // 会话差异按算好的绝对路径（算不出时为 null）找所属项目放进对应的组（#953）。
  const placeSessionDiff = useCallback(
    (
      filePath: string,
      absPath: string | null,
      openerScope: ReturnType<typeof openingScope>,
      diffContent: string,
      groupLabel: string,
      options?: { folderId?: number }
    ) => {
      const ownerScope = absPath
        ? followOwnerScope(absPath, openerScope)
        : openerScope
      const moved = typeof ownerScope === "number" && ownerScope !== openerScope
      const target = resolveTargetFolder(moved ? ownerScope : options?.folderId)
      if (!target) return
      // 挪到别的项目时相对路径对那个项目不成立，用绝对路径。
      const path = moved && absPath ? absPath : normalizePath(filePath)
      const tabId = buildFileTabId({
        kind: "diff-session",
        folderId: target.id,
        groupLabel,
        path,
      })
      const title = t("diffTitleFile", { name: fileName(path) })
      const description = `${path} · ${groupLabel}`

      const tab: FileWorkspaceTab = {
        id: tabId,
        kind: "diff",
        folderId: target.id,
        title,
        description,
        path: null,
        language: "diff",
        content: diffContent,
        loading: false,
      }

      replaceTabContent(tab)
    },
    [replaceTabContent, resolveTargetFolder, t]
  )

  const openSessionFileDiff = useCallback(
    (
      filePath: string,
      diffContent: string,
      groupLabel: string,
      options?: { folderId?: number }
    ) => {
      // 没指定项目时和打开文件一样按目录放（#953）：跟随开着、差异的文件在别的项目
      // 目录下，标签进那个项目的组，界面不切项目。
      // 相对路径按当前项目的目录拼成绝对路径再找归属（../别的项目/x 也算那个项目的）；
      // ~/ 开头的先展开用户主目录（要问后端，异步）再找归属。
      const openerScope = openingScope()
      const opener = resolveTargetFolder()
      if (options?.folderId == null && isHomeRelativePath(filePath)) {
        void expandHomePath(filePath).then((expanded) =>
          placeSessionDiff(
            filePath,
            isAbsoluteFilePath(expanded) ? normalizeAbsPath(expanded) : null,
            openerScope,
            diffContent,
            groupLabel,
            // 等主目录期间切了项目也放回点击时的项目。
            opener ? { folderId: opener.id } : options
          )
        )
        return
      }
      const absPath =
        options?.folderId != null
          ? null
          : isAbsoluteFilePath(filePath)
            ? normalizeAbsPath(filePath)
            : opener
              ? joinRootRel(opener.path, filePath)
              : null
      placeSessionDiff(
        filePath,
        absPath,
        openerScope,
        diffContent,
        groupLabel,
        options
      )
    },
    [placeSessionDiff, resolveTargetFolder]
  )

  const openExternalConflictDiff = useCallback(
    (filePath: string, diskContent: string, unsavedContent: string) => {
      const path = normalizeAbsPath(filePath)
      const tabId = buildFileTabId({ kind: "diff-external-conflict", path })
      const title = t("diffTitleConflictFile", { name: fileName(path) })
      const description = t("diffDescriptionConflict", { path })
      const language = languageFromPath(path)

      const tab: FileWorkspaceTab = {
        id: tabId,
        kind: "rich-diff",
        folderId: null,
        title,
        description,
        path,
        language,
        content: "",
        loading: false,
        originalContent: diskContent,
        modifiedContent: unsavedContent,
      }

      replaceTabContent(tab)
    },
    [replaceTabContent, t]
  )

  // Queue a divergence for the conflict dialog. Deduped two ways: a
  // signature already announced for this path is dropped entirely (no
  // flicker on repeated watcher events); a NEW signature for an
  // already-queued path replaces that entry in place (disk moved again
  // while the prompt waited) instead of queueing a second prompt.
  //
  // `force` bypasses the shown-signature dedup: an explicit USER action
  // (a refused save) must re-surface the dialog even when the same
  // divergence was announced before and dismissed/compared — otherwise
  // the save silently no-ops with no recovery UI. Watcher-driven
  // announcements never force.
  const enqueueExternalConflict = useCallback(
    (conflict: WorkspaceExternalConflict, options?: { force?: boolean }) => {
      const key = conflictKey(conflict.path)
      const shown = conflictSignatureByKeyRef.current.get(key)
      if (!options?.force && shown === conflict.signature) return
      conflictSignatureByKeyRef.current.set(key, conflict.signature)
      setExternalConflictQueue((prev) => {
        const idx = prev.findIndex((queued) => conflictKey(queued.path) === key)
        if (idx >= 0) {
          const next = [...prev]
          next[idx] = conflict
          return next
        }
        return [...prev, conflict]
      })
    },
    []
  )

  // Dequeue the current head. `clearSignature` re-arms the dedup so the
  // same divergence prompts again (used by "reload", which resolves it);
  // compare/save-copy/dismiss keep the signature so the still-diverged
  // file does not immediately re-prompt.
  const dequeueExternalConflict = useCallback(
    (options?: { clearSignature?: boolean }) => {
      const head = externalConflictQueueRef.current[0]
      if (!head) return null
      if (options?.clearSignature) {
        conflictSignatureByKeyRef.current.delete(conflictKey(head.path))
      }
      setExternalConflictQueue((prev) =>
        prev[0] === head ? prev.slice(1) : prev.filter((c) => c !== head)
      )
      return head
    },
    []
  )

  const compareExternalConflict = useCallback(() => {
    const head = dequeueExternalConflict()
    if (!head) return
    // Prefer the LIVE buffer content over the snapshot captured when the
    // conflict was detected — the user may have typed since.
    const tabId = buildFileTabId({ kind: "file", path: head.path })
    const latestTab = fileTabsRef.current.find((t) => t.id === tabId)
    const unsavedContent =
      latestTab && latestTab.kind === "file" && !latestTab.loading
        ? latestTab.content
        : head.unsavedContent
    openExternalConflictDiff(head.path, head.diskContent, unsavedContent)
  }, [dequeueExternalConflict, openExternalConflictDiff])

  const saveExternalConflictCopy = useCallback(async (): Promise<string> => {
    const head = externalConflictQueueRef.current[0]
    if (!head) throw new Error("no external conflict to resolve")
    // 写操作带工作区根 + 相对路径，后端才拦得住经软链写到工作区外（#2348）
    const io = resolveWriteIo(
      head.path,
      useAppWorkspaceStore.getState().allFolders
    )
    if (!io) throw new Error("invalid file path")
    const tabId = buildFileTabId({ kind: "file", path: head.path })
    const latestTab = fileTabsRef.current.find(
      (candidate) => candidate.id === tabId
    )
    const unsavedContent =
      latestTab && latestTab.kind === "file" && !latestTab.loading
        ? latestTab.content
        : head.unsavedContent
    // Throws on failure BEFORE dequeueing — the conflict stays queued so
    // the user can retry or pick another resolution.
    const result = await saveFileCopy(io.rootPath, io.ioPath, unsavedContent)
    dequeueExternalConflict()
    return result.path
  }, [dequeueExternalConflict])

  const dismissExternalConflict = useCallback(() => {
    dequeueExternalConflict()
  }, [dequeueExternalConflict])

  const updateFileTabContent = useCallback((tabId: string, content: string) => {
    const updateTabs = (tabs: FileWorkspaceTab[]): FileWorkspaceTab[] =>
      tabs.map((tab) => {
        if (tab.id !== tabId || tab.kind !== "file") return tab
        // 读失败的标签里是报错文字，不收编辑（#1637）
        if (tab.loading || tab.readonly || tab.loadFailed) return tab
        if (tab.content === content) return tab

        const savedContent = tab.savedContent ?? ""
        return {
          ...tab,
          content,
          isDirty: content !== savedContent,
          saveState: tab.saveState === "saving" ? "saving" : "idle",
          saveError: null,
          // 冲突重载失败后用户又接着打字：算放弃那次重载，再打开时不能拿磁盘
          // 内容盖掉后来打的字（#1511）
          pendingReload: false,
        }
      })

    fileTabsRef.current = updateTabs(fileTabsRef.current)
    setFileTabs(updateTabs)
  }, [])

  const updateActiveFileContent = useCallback(
    (content: string) => {
      const activeId = activeFileTabIdRef.current
      if (!activeId) return
      updateFileTabContent(activeId, content)
    },
    [updateFileTabContent]
  )

  const saveFileTab = useCallback(
    async (tabId: string, options?: FileSaveOptions): Promise<boolean> => {
      if (composingFileTabIdsRef.current.has(tabId)) {
        const deferredOptions = deferredSaveTabsRef.current.get(tabId)
        deferredSaveTabsRef.current.set(tabId, {
          force: Boolean(deferredOptions?.force || options?.force),
          explicit: Boolean(deferredOptions?.explicit || options?.explicit),
        })
        return false
      }
      const tab = fileTabsRef.current.find(
        (candidate) => candidate.id === tabId
      )
      if (!tab || tab.kind !== "file") return false
      if (tab.loading || tab.readonly) return false
      // 读失败的标签：内容是报错文字，存下去会盖掉磁盘上的原文件。
      // 首次就读失败时 etag 是 null，服务器不做冲突检查，只能在这里挡（#1637）
      if (tab.loadFailed) return false
      if (!tab.path) return false
      if (!tab.isDirty) return true

      // 在工作区里的文件带工作区根 + 相对路径，不拆成「所在目录 + 文件名」：
      // 后者把软链目录本身当根，后端拦不住经软链写到工作区外（#2348）
      const io = resolveWriteIo(
        tab.path,
        useAppWorkspaceStore.getState().allFolders
      )
      if (!io) return false

      // 用户亲手点的保存：算选了留着自己的改动，不再接着做没做成的冲突重载。
      // 要在下面的预检查之前清，预检查读失败或发现冲突提前返回时也算数。
      // 自动保存（定时、失焦、切标签）不算，只有真存成功了才清（#1511）
      if (options?.explicit && tab.pendingReload) {
        const clearPending = (tabs: FileWorkspaceTab[]) =>
          tabs.map((candidate) =>
            candidate.id === tabId && candidate.kind === "file"
              ? { ...candidate, pendingReload: false }
              : candidate
          )
        fileTabsRef.current = clearPending(fileTabsRef.current)
        setFileTabs(clearPending)
      }

      // Divergence guard (covers EVERY write path — manual save, 5s
      // autosave, blur/switch/close saves — because they all funnel here):
      // `stale` means the watcher observed an external change this buffer
      // has not reconciled against; a file OUTSIDE every registered folder
      // has no watcher at all, so its saves ALWAYS pre-verify. Never write
      // blindly: an equal etag proves the flag was spurious (our own save
      // echo) and the save proceeds; a different etag is a real divergence
      // — surface the conflict prompt and refuse the save. `force: true`
      // (the conflict dialog's own overwrite path) bypasses.
      const unwatched = !findOwningFolder(
        tab.path,
        useAppWorkspaceStore.getState().allFolders
      )
      if ((tab.stale || unwatched) && !options?.force) {
        try {
          const latest = await readFileForEdit(io.rootPath, io.ioPath)
          if ((latest.etag ?? null) !== (tab.etag ?? null)) {
            // Forced only for an explicit save (Ctrl+S): the user just asked
            // to save and the save is being refused — the dialog must
            // re-appear even if this divergence was announced before and
            // dismissed/compared. 自动保存（定时、失焦、切标签）不强制：同一个
            // 冲突已经弹过、被关掉了就不再弹，只是不写盘，标签继续带 *（#1638）
            enqueueExternalConflict(
              {
                path: tab.path,
                diskContent: latest.content,
                unsavedContent: tab.content,
                signature: latest.etag ?? "",
              },
              { force: Boolean(options?.explicit) }
            )
            return false
          }
        } catch (error) {
          // Disk unreadable (deleted/locked). Keep the dirty buffer and
          // fail the save visibly; the user decides via the error state.
          const message = toErrorMessage(error)
          setFileTabs((prev) =>
            prev.map((candidate) =>
              candidate.id === tabId
                ? { ...candidate, saveState: "error", saveError: message }
                : candidate
            )
          )
          return false
        }
      }

      const contentAtSaveStart = tab.content
      const expectedEtag = options?.force ? null : (tab.etag ?? null)

      setFileTabs((prev) =>
        prev.map((candidate) =>
          candidate.id === tabId
            ? {
                ...candidate,
                saveState: "saving",
                saveError: null,
                loadFailed: false,
                loadNotFound: false,
              }
            : candidate
        )
      )

      try {
        const result = await withTimeout(
          saveFileContent(
            io.rootPath,
            io.ioPath,
            contentAtSaveStart,
            expectedEtag
          ),
          20_000,
          t("saveRequestTimedOut")
        )

        // One-shot echo record: the watcher will see this write as a
        // change event; suppress that single event for this path.
        recordSelfWriteEcho(tab.path, result.etag)

        setFileTabs((prev) =>
          prev.map((candidate) => {
            if (candidate.id !== tabId || candidate.kind !== "file") {
              return candidate
            }

            const savedContent = contentAtSaveStart
            return {
              ...candidate,
              etag: result.etag,
              mtimeMs: result.mtime_ms,
              readonly: result.readonly,
              lineEnding: result.line_ending,
              savedContent,
              isDirty: candidate.content !== savedContent,
              // An optimistic-locked save succeeding means the buffer IS
              // the disk state now — any prior stale flag is resolved.
              stale: false,
              saveState: "idle",
              saveError: null,
              // 改动已经写到磁盘上了，没做成的重载不用再接着做
              pendingReload: false,
            }
          })
        )

        return true
      } catch (error) {
        // 经软链写到工作区外被拒时后端带 i18n 键，显示中文原因而不是错误码（#2348）
        const message = toLocalizedErrorMessage(
          error,
          t as unknown as AppErrorTranslator
        )
        setFileTabs((prev) =>
          prev.map((candidate) =>
            candidate.id === tabId
              ? {
                  ...candidate,
                  saveState: "error",
                  saveError: message,
                }
              : candidate
          )
        )
        // 被拒的原因界面上原来什么都不显示（#1638）。监视器给当前标签弹的冲突框
        // 不打 stale，用户关掉框后保存不走上面的预检查，带旧 etag 被后端拒掉。
        // 这里重读一次磁盘：内容真的被外部改了就重新排冲突框（手动保存强制弹，
        // 自动保存按签名去重、关掉的不再弹）；不是冲突的失败，手动保存时 toast 原因。
        if (!options?.force) {
          let latest: FileEditContent | null = null
          try {
            latest = await readFileForEdit(io.rootPath, io.ioPath)
          } catch {
            latest = null
          }
          if (
            latest &&
            (latest.etag ?? null) !== expectedEtag &&
            latest.content !== contentAtSaveStart
          ) {
            const liveTab = fileTabsRef.current.find(
              (candidate) => candidate.id === tabId
            )
            enqueueExternalConflict(
              {
                path: tab.path,
                diskContent: latest.content,
                unsavedContent:
                  liveTab && liveTab.kind === "file"
                    ? liveTab.content
                    : contentAtSaveStart,
                signature: latest.etag ?? "",
              },
              { force: Boolean(options?.explicit) }
            )
            return false
          }
        }
        if (options?.explicit) {
          toast.error(t("fileSaveFailed", { name: fileName(tab.path) }), {
            description: message,
          })
        }
        return false
      }
    },
    [enqueueExternalConflict, recordSelfWriteEcho, t]
  )

  useEffect(() => {
    saveFileTabRef.current = saveFileTab
  }, [saveFileTab])

  const setFileTabComposing = useCallback(
    (tabId: string, composing: boolean) => {
      if (composing) {
        composingFileTabIdsRef.current.add(tabId)
        return
      }

      composingFileTabIdsRef.current.delete(tabId)
      const deferredOptions = deferredSaveTabsRef.current.get(tabId)
      if (!deferredOptions) return
      deferredSaveTabsRef.current.delete(tabId)
      queueMicrotask(() => {
        void saveFileTabRef.current?.(tabId, deferredOptions)
      })
    },
    []
  )

  const saveActiveFile = useCallback(
    async (options?: FileSaveOptions) => {
      const activeId = activeFileTabIdRef.current
      if (!activeId) return false
      return saveFileTab(activeId, options)
    },
    [saveFileTab]
  )

  // 读失败时保留标签里的内容（包括没存的改动），返回失败原因；成功或没读返回 null。
  // keepBuffer：读失败时不标 loadFailed。冲突框的重载用它：内容是用户打的字，
  // 不是报错文字，标了的话再点文件会走冷加载重试先清空内容，又读失败就只剩报错文字。
  const reloadFileTab = useCallback(
    async (
      tabId: string,
      options?: { keepBuffer?: boolean }
    ): Promise<string | null> => {
      const tab = fileTabsRef.current.find(
        (candidate) => candidate.id === tabId
      )
      if (!tab || tab.kind !== "file" || !tab.path) return null
      const tabPath = tab.path
      const io = splitAbsPath(tabPath)
      if (!io) return null

      setFileTabs((prev) =>
        prev.map((candidate) =>
          candidate.id === tabId
            ? {
                ...candidate,
                loading: true,
                saveError: null,
                saveState: "idle",
                loadFailed: false,
                loadNotFound: false,
              }
            : candidate
        )
      )

      try {
        const [result, gitBaseContent] = await withTimeout(
          Promise.all([
            readFileForEdit(io.rootPath, io.ioPath),
            fetchGitBase(tabPath),
          ]),
          15_000,
          t("reloadRequestTimedOut")
        )
        setFileTabs((prev) =>
          prev.map((candidate) =>
            candidate.id === tabId
              ? {
                  ...candidate,
                  content: result.content,
                  gitBaseContent: dedupeGitBase(result.content, gitBaseContent),
                  savedContent: result.content,
                  isDirty: false,
                  etag: result.etag,
                  mtimeMs: result.mtime_ms,
                  readonly: result.readonly,
                  lineEnding: result.line_ending,
                  saveState: "idle",
                  saveError: null,
                  loading: false,
                  // A successful reload IS the reconciliation a stale flag
                  // asks for — clearing it here keeps the activation pass
                  // from immediately re-reloading the same tab.
                  stale: false,
                  pendingReload: false,
                }
              : candidate
          )
        )
        return null
      } catch (error) {
        const message = toErrorMessage(error)
        setFileTabs((prev) =>
          prev.map((candidate) =>
            candidate.id === tabId
              ? {
                  ...candidate,
                  loading: false,
                  saveState: "error",
                  saveError: message,
                  // 这是读失败：再打开要重新读，不能当成保存失败命中缓存
                  loadFailed: options?.keepBuffer !== true,
                  // 冲突框的重载没做成：记着，再打开时接着重读
                  ...(options?.keepBuffer === true
                    ? { pendingReload: true }
                    : {}),
                }
              : candidate
          )
        )
        return message
      }
    },
    [fetchGitBase, t]
  )

  const reloadActiveFile = useCallback(async () => {
    const activeId = activeFileTabIdRef.current
    if (!activeId) return
    await reloadFileTab(activeId)
  }, [reloadFileTab])

  // 「重载」：先重读，读成功了才丢掉没存的改动、关掉冲突框。读失败时标签内容
  // （用户打的字）原样留着，冲突也留在队列里，抛出失败原因让对话框提示，
  // 用户可以再点重载、另存副本或对比（#1511）。不走 openFilePreview：
  // 它读失败会把错误文字写进标签内容。
  const reloadExternalConflict = useCallback(async (): Promise<void> => {
    const head = externalConflictQueueRef.current[0]
    if (!head) return
    const tabId = buildFileTabId({ kind: "file", path: head.path })
    const failure = await reloadFileTab(tabId, { keepBuffer: true })
    if (failure !== null) throw new Error(failure)
    // 等读的这段时间队首可能变了：按路径出队，不误关别的文件的冲突。
    const key = conflictKey(head.path)
    conflictSignatureByKeyRef.current.delete(key)
    setExternalConflictQueue((prev) =>
      prev.filter((queued) => conflictKey(queued.path) !== key)
    )
  }, [reloadFileTab])

  const switchFileTab = useCallback(
    (tabId: string) => {
      // Explicit handoffs (canvas and drawers) may own a shared buffer that
      // this scope has not referenced yet. Never acquire a closed/stale id.
      if (!fileTabsRef.current.some((tab) => tab.id === tabId)) return
      useFolderTabsStore.getState().addFile(tabId, openingScope())
      const activeId = activeFileTabIdRef.current
      if (activeId && activeId !== tabId) {
        void saveFileTab(activeId)
      }
      setActiveFileTabId(tabId)
      activateFilePane()
    },
    [setActiveFileTabId, activateFilePane, saveFileTab]
  )

  // 显式交接到工作区（画布文件卡的「在工作区打开」，#1067）：跟随开着、文件在别的
  // 项目目录下时，和会话里点链接一样按目录归位（#790/#1046），标签只进所属项目那排，
  // 并把侧栏切到那个项目，让文件直接显示出来；当前项目那排不加它。
  // 所属项目就是当前项目、跟随关着、不是文件标签时照旧走 switchFileTab。
  // switchFileTab 本身不改：刷新后的恢复要靠它按当前项目加。
  const revealFileTabInWorkspace = useCallback(
    (tabId: string) => {
      const tab = fileTabsRef.current.find((it) => it.id === tabId)
      if (!tab) return
      const currentScope = openingScope()
      const ownerScope =
        tab.kind === "file" && tab.path
          ? followOwnerScope(tab.path, currentScope)
          : currentScope
      if (
        tab.kind !== "file" ||
        !tab.path ||
        typeof ownerScope !== "number" ||
        ownerScope === currentScope
      ) {
        switchFileTab(tabId)
        return
      }
      const folderTabs = useFolderTabsStore.getState()
      folderTabs.addFile(tabId, ownerScope, true)
      recordFileTabInFolder(ownerScope, tab.path, fileTabsServerKey(), {
        select: true,
      })
      const activeId = activeFileTabIdRef.current
      if (activeId && activeId !== tabId) {
        void saveFileTab(activeId)
      }
      // 和侧栏点项目是同一个动作：切过去以后由订阅者接着同步当前项目和会话。
      folderTabs.activateScope(ownerScope)
      setActiveFileTabId(tabId)
      activateFilePane()
    },
    [switchFileTab, setActiveFileTabId, activateFilePane, saveFileTab]
  )

  // Closes without asking; `closeFileTab` asks first when the tab is dirty.
  const removeFileTab = useCallback(
    (tabId: string, options?: { allScopes?: boolean }) => {
      const folderTabs = useFolderTabsStore.getState()
      if (leavesFolderScopeOnly(tabId, options?.allScopes)) {
        folderTabs.removeFile(tabId, folderTabs.scope)
        return
      }
      // Folder-tabs selection is per scope and lives in the store, which the
      // updater below must not write: it is derived from the scope's
      // references until the committed close drops them (`pendingForgetRef`).
      const scopeRefs = folderTabs.enabled
        ? (folderTabs.fileRefs[folderTabs.scope] ?? [])
        : null
      setFileTabs((prev) => {
        const idx = prev.findIndex((tab) => tab.id === tabId)
        if (idx < 0) return prev

        const tab = prev[idx]

        // `pushClosedTab` keys on the tab id and moves an existing entry to the
        // top, so recording from inside this updater survives React invoking it
        // more than once (StrictMode, or a discarded render replayed).
        const closed = snapshotFileTab(tab, idx)
        if (closed) pushClosedTab(closed)
        // Idempotent on the backend, so safe under a replayed updater.
        if (tab.kind === "browser") {
          pushClosedTab(closedBrowserTab(tab, idx))
          releaseBrowserTab(tab.id)
        }

        pendingForgetRef.current.add(tabId)
        const next = prev.filter((candidate) => candidate.id !== tabId)

        if (scopeRefs) {
          // Same pane rules as below, judged by what this scope still shows.
          if (selectedFileIdRef.current === tabId) {
            const scopeKeepsTabs = scopeRefs.some(
              (id) =>
                id !== tabId && next.some((candidate) => candidate.id === id)
            )
            if (!scopeKeepsTabs) activateConversationPane()
            else if (!conversationMaximizedRef.current) activateFilePane()
          }
        } else {
          setActiveFileTabId((current) => {
            if (current !== tabId) return current
            if (next.length === 0) {
              activateConversationPane()
              return null
            }
            const nextIdx = Math.min(idx, next.length - 1)
            // Closing the active file tab (via its X) keeps the user in the file
            // column, so focus the files pane — mirroring the conversation
            // closeTab. The section pointer-capture used to do this; the tab strip
            // now sits outside the pane-activation wrapper, so do it explicitly.
            // Not while a maximized conversation covers the column: the strip
            // is hidden then, so the close came from elsewhere (an agent closing
            // its page, a page closing itself), the user is not in the file
            // column, and activating it would pull the column out from under
            // the conversation they are reading.
            if (!conversationMaximizedRef.current) activateFilePane()
            return next[nextIdx].id
          })
        }

        setPreviewFileTabIds((prev) => {
          if (!prev.has(tabId)) return prev
          const updated = new Set(prev)
          updated.delete(tabId)
          return updated
        })

        // Drop any in-flight marker so reopening this path does not get
        // deduped against a now-orphaned fetch.
        inFlightLoadsRef.current.delete(tabId)

        return next
      })
    },
    [setActiveFileTabId, activateConversationPane, activateFilePane]
  )

  // Folder-tabs "close others" / "close all": ONE operation over the active
  // scope's references, decided before any state changes. A buffer another
  // folder still references only leaves this scope (nothing is lost, so it
  // asks nothing); the rest close behind a single confirmation when any of
  // them has unsaved edits — cancelling closes nothing, as in normal mode.
  const closeScopeFileTabs = useCallback(
    async (keepId: string | null) => {
      const folderTabs = useFolderTabsStore.getState()
      const scope = folderTabs.scope
      const ids = (folderTabs.fileRefs[scope] ?? []).filter(
        (id) => id !== keepId
      )
      if (ids.length === 0) return
      const elsewhere = (id: string) =>
        Object.entries(folderTabs.fileRefs).some(
          ([other, refs]) => other !== String(scope) && refs.includes(id)
        )
      const closing = new Set(ids.filter((id) => !elsewhere(id)))
      if (
        fileTabsRef.current.some(
          (tab) => closing.has(tab.id) && isDirtyFileTab(tab)
        ) &&
        !(await confirmDialog(
          t(
            keepId == null
              ? "confirmCloseAllDirtyTabs"
              : "confirmCloseOtherDirtyTabs"
          )
        ))
      ) {
        return
      }
      for (const id of ids) {
        if (!closing.has(id)) folderTabs.removeFile(id, scope)
      }
      if (keepId == null) {
        activateConversationPane()
      } else {
        useFolderTabsStore.getState().selectFile(keepId)
        activateFilePane()
      }
      if (closing.size === 0) return
      for (const id of closing) pendingForgetRef.current.add(id)
      setFileTabs((prev) => {
        if (!prev.some((tab) => closing.has(tab.id))) return prev
        // `pushClosedTab` is idempotent per tab id, which is what makes this
        // safe inside an updater React may invoke more than once.
        for (const [tab, slot] of batchCloseSlots(prev, (tab) =>
          closing.has(tab.id)
        )) {
          const closed = snapshotFileTab(tab, slot)
          if (closed) pushClosedTab(closed)
          if (tab.kind === "browser") {
            pushClosedTab(closedBrowserTab(tab, slot))
            releaseBrowserTab(tab.id)
          }
          inFlightLoadsRef.current.delete(tab.id)
        }
        return prev.filter((tab) => !closing.has(tab.id))
      })
      setPreviewFileTabIds((prev) => {
        if (![...closing].some((id) => prev.has(id))) return prev
        const updated = new Set(prev)
        for (const id of closing) updated.delete(id)
        return updated
      })
    },
    [activateConversationPane, activateFilePane, t]
  )

  // jenny fork: unsaved edits are only dropped after the user says yes. The
  // question is asked BEFORE the state update and awaited (see
  // `confirmDialog`); asking inside the updater could not wait for the answer.
  // A tab that only leaves the folder on screen keeps its buffer, so nothing
  // is asked.
  const closeFileTab = useCallback(
    (tabId: string, options?: { allScopes?: boolean }) => {
      const tab = fileTabsRef.current.find(
        (candidate) => candidate.id === tabId
      )
      if (
        !tab ||
        !isDirtyFileTab(tab) ||
        leavesFolderScopeOnly(tabId, options?.allScopes)
      ) {
        removeFileTab(tabId, options)
        return
      }
      void confirmDialog(t("confirmCloseDirtyTab", { title: tab.title })).then(
        (confirmed) => {
          if (confirmed) removeFileTab(tabId, options)
        }
      )
    },
    [removeFileTab, t]
  )

  // jenny fork: at most MAX_FILE_TABS file tabs stay open. When a new tab
  // pushes the strip over the cap, the least recently used tabs close. The
  // active tab and tabs with unsaved edits are never closed this way. A layout
  // effect, so the extra tab never reaches the screen.
  const fileTabRecencyRef = useRef(new TabRecency())
  useLayoutEffect(() => {
    const recency = fileTabRecencyRef.current
    recency.sync(
      fileTabs.map((tab) => tab.id),
      activeFileTabId
    )
    // 又开着的标签，上次被上限关的记号不再算数。
    clearFileTabEvictionMarks(
      fileTabs.flatMap((tab) => (tab.path ? [tab.path] : []))
    )
    if (fileTabs.length <= MAX_FILE_TABS) return
    const byId = new Map(fileTabs.map((tab) => [tab.id, tab]))
    const victims = pickTabsToEvict(
      fileTabs.map((tab) => tab.id),
      MAX_FILE_TABS,
      recency,
      (id) => {
        const tab = byId.get(id)
        return id === activeFileTabId || (tab != null && isDirtyFileTab(tab))
      }
    )
    // 记下是上限关的，文件标签的持久化靠它分清上限挤掉的和用户自己关的。
    markFileTabsEvictedByCap(
      victims.flatMap((id) => {
        const path = byId.get(id)?.path
        return path ? [path] : []
      })
    )
    // Victims are never dirty, so nothing to ask. The cap counts buffers, so
    // an evicted one closes for every folder that references it.
    for (const id of victims) removeFileTab(id, { allScopes: true })
  }, [fileTabs, activeFileTabId, removeFileTab])

  const closeOtherFileTabs = useCallback(
    async (tabId: string) => {
      if (useFolderTabsStore.getState().enabled) {
        await closeScopeFileTabs(tabId)
        return
      }
      const closingDirty = fileTabsRef.current.some(
        (tab) => tab.id !== tabId && isDirtyFileTab(tab)
      )
      if (
        closingDirty &&
        !(await confirmDialog(t("confirmCloseOtherDirtyTabs")))
      ) {
        return
      }
      setFileTabs((prev) => {
        const remaining = prev.filter((tab) => tab.id === tabId)
        if (remaining.length === 0) return prev

        // `pushClosedTab` is idempotent per tab id, which is what makes this
        // safe inside an updater React may invoke more than once.
        const slots = batchCloseSlots(prev, (tab) => tab.id !== tabId)
        for (const [closing, slot] of slots) {
          const closed = snapshotFileTab(closing, slot)
          if (closed) pushClosedTab(closed)
          if (closing.kind === "browser") {
            pushClosedTab(closedBrowserTab(closing, slot))
            releaseBrowserTab(closing.id)
          }
          pendingForgetRef.current.add(closing.id)
          inFlightLoadsRef.current.delete(closing.id)
        }

        setActiveFileTabId(tabId)
        activateFilePane()
        return remaining
      })
    },
    [setActiveFileTabId, activateFilePane, closeScopeFileTabs, t]
  )

  const closeAllFileTabs = useCallback(async () => {
    if (useFolderTabsStore.getState().enabled) {
      await closeScopeFileTabs(null)
      return
    }
    if (
      fileTabsRef.current.some(isDirtyFileTab) &&
      !(await confirmDialog(t("confirmCloseAllDirtyTabs")))
    ) {
      return
    }
    setFileTabs((prev) => {
      for (const [tab, slot] of batchCloseSlots(prev)) {
        const closed = snapshotFileTab(tab, slot)
        if (closed) pushClosedTab(closed)
        if (tab.kind === "browser") {
          pushClosedTab(closedBrowserTab(tab, slot))
          releaseBrowserTab(tab.id)
        }
      }

      for (const tab of prev) pendingForgetRef.current.add(tab.id)
      inFlightLoadsRef.current.clear()
      setActiveFileTabId(null)
      setPreviewFileTabIds(new Set())
      activateConversationPane()
      return []
    })
  }, [setActiveFileTabId, activateConversationPane, closeScopeFileTabs, t])

  const reorderFileTabs = useCallback((tabs: FileWorkspaceTab[]) => {
    const folderTabs = useFolderTabsStore.getState()
    if (folderTabs.enabled) {
      folderTabs.reorderFiles(tabs.map((tab) => tab.id))
      return
    }
    setFileTabs(tabs)
  }, [])

  const activeFileTab = useMemo(
    () => fileTabs.find((tab) => tab.id === activeFileTabId) ?? null,
    [fileTabs, activeFileTabId]
  )

  const activeFilePath = activeFileTab?.path ?? null

  useEffect(() => {
    if (!activeFileTabId) return
    const recency = tabRecencyRef.current
    const existingIdx = recency.indexOf(activeFileTabId)
    if (existingIdx >= 0) recency.splice(existingIdx, 1)
    recency.unshift(activeFileTabId)
    // Bounded bookkeeping; anything beyond this is "long unused" anyway.
    if (recency.length > 512) recency.length = 512
  }, [activeFileTabId])

  // Memory guardrail: once hidden clean tabs retain more text than the
  // budget, drop the least-recently-active buffers (content + git base;
  // metadata/etag survive) and flag them stale — activation refetches
  // through the existing stale machinery. Dirty/loading/saving tabs are
  // never touched. Converges in one pass: unloaded tabs hold no content,
  // so they stop being candidates.
  useEffect(() => {
    const candidates = fileTabs
      .filter(
        (tab) =>
          tab.kind === "file" &&
          tab.id !== activeFileTabId &&
          !tab.isDirty &&
          !tab.loading &&
          tab.saveState !== "saving" &&
          tab.content.length > 0
      )
      .map((tab) => ({
        id: tab.id,
        charCount:
          tab.content.length +
          (tab.gitBaseContent && tab.gitBaseContent !== tab.content
            ? tab.gitBaseContent.length
            : 0),
      }))
    if (candidates.length === 0) return
    const recencyRank = new Map(
      tabRecencyRef.current.map((id, index) => [id, index])
    )
    const toUnload = selectTabsToUnload(
      candidates,
      recencyRank,
      HIDDEN_TAB_CONTENT_BUDGET_CHARS
    )
    if (toUnload.size === 0) return

    setFileTabs((prev) =>
      prev.map((tab) => {
        if (!toUnload.has(tab.id) || tab.kind !== "file") return tab
        // Atomic re-check: a keystroke/save enqueued in the same batch
        // must win over the eviction.
        if (tab.isDirty || tab.loading || tab.saveState === "saving") {
          return tab
        }
        return {
          ...tab,
          content: "",
          savedContent: "",
          gitBaseContent: undefined,
          stale: true,
        }
      })
    )
  }, [fileTabs, activeFileTabId])

  // Once the active tab is clean and settled (e.g. the user reloaded, or a
  // successful save resolved the divergence), any conflict recorded for
  // its path is moot — drop it and re-arm the signature dedup.
  useEffect(() => {
    const tab = activeFileTab
    if (!tab || tab.kind !== "file" || !tab.path) return
    if (tab.loading || tab.isDirty) return
    const key = conflictKey(tab.path)
    conflictSignatureByKeyRef.current.delete(key)
    /* eslint-disable react-hooks/set-state-in-effect */
    setExternalConflictQueue((prev) =>
      prev.some((conflict) => conflictKey(conflict.path) === key)
        ? prev.filter((conflict) => conflictKey(conflict.path) !== key)
        : prev
    )
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [activeFileTab])

  // The watcher: per-root FS stream subscriptions derived from the open
  // file tabs' absolute paths (owning registered folders only), lazy
  // background staleness, eager active-tab reconciliation, and
  // stale-on-activation. Owned here (always mounted) so detection works
  // with the aux panel closed and across all folders. Tabs outside every
  // registered folder are not live-watched; they get activation-time
  // freshness checks instead.
  useOpenFileTabsWatch({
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
  })

  const toggleFileTabPreview = useCallback((tabId: string) => {
    setPreviewFileTabIds((prev) => {
      const next = new Set(prev)
      if (next.has(tabId)) {
        next.delete(tabId)
      } else {
        next.add(tabId)
      }
      return next
    })
  }, [])

  // Stable for the provider's lifetime: every callback reads mutable state
  // through refs or functional updaters, never through render-scoped
  // closures, so this memo's inputs only change if a callback identity
  // changes (which none do after mount).
  const actions = useMemo<WorkspaceActionsValue>(
    () => ({
      setActivePane,
      activateConversationPane,
      activateFilePane,
      switchFileTab,
      revealFileTabInWorkspace,
      closeFileTab,
      closeOtherFileTabs,
      closeAllFileTabs,
      toggleFilePanel,
      reorderFileTabs,
      openFilePreview,
      reloadOpenFileBackground,
      applyExternalReload,
      markTabsStale,
      rejectFileTab,
      retargetFilePaths,
      consumePendingFileReveal,
      openWorkingTreeDiff,
      openBranchDiff,
      refreshWorkingTreeDiffs,
      openCommitDiff,
      openSessionFileDiff,
      openExternalConflictDiff,
      updateActiveFileContent,
      updateFileTabContent,
      saveActiveFile,
      setFileTabComposing,
      reloadActiveFile,
      toggleFileTabPreview,
      toggleFilesMaximized,
      toggleConversationMaximized,
      openBrowserTab,
      adoptBrowserTab,
      restoreBrowserTabs,
      suspendBrowserTab,
      setBrowserTabDevice,
    }),
    [
      setActivePane,
      activateConversationPane,
      activateFilePane,
      switchFileTab,
      revealFileTabInWorkspace,
      closeFileTab,
      closeOtherFileTabs,
      closeAllFileTabs,
      toggleFilePanel,
      reorderFileTabs,
      openFilePreview,
      reloadOpenFileBackground,
      applyExternalReload,
      markTabsStale,
      rejectFileTab,
      retargetFilePaths,
      consumePendingFileReveal,
      openWorkingTreeDiff,
      openBranchDiff,
      refreshWorkingTreeDiffs,
      openCommitDiff,
      openSessionFileDiff,
      openExternalConflictDiff,
      updateActiveFileContent,
      updateFileTabContent,
      saveActiveFile,
      setFileTabComposing,
      reloadActiveFile,
      toggleFileTabPreview,
      toggleFilesMaximized,
      toggleConversationMaximized,
      openBrowserTab,
      adoptBrowserTab,
      restoreBrowserTabs,
      suspendBrowserTab,
      setBrowserTabDevice,
    ]
  )

  const view = useMemo<WorkspaceViewValue>(
    () => ({
      mode,
      activePane,
      filesMaximized: effectiveFilesMaximized,
      conversationMaximized: effectiveConversationMaximized,
      hasOpenFiles,
    }),
    [
      mode,
      activePane,
      effectiveFilesMaximized,
      effectiveConversationMaximized,
      hasOpenFiles,
    ]
  )

  // 给别的项目的跳行请求（#790）在切到那个项目之前不交给文件列。
  const visibleFileReveal =
    pendingFileReveal?.scope !== undefined &&
    tabsFollowFolder &&
    tabScope !== pendingFileReveal.scope
      ? null
      : pendingFileReveal

  const fileTabsValue = useMemo<WorkspaceFileTabsValue>(
    () => ({
      fileTabs: visibleFileTabs,
      allFileTabs: fileTabs,
      activeFileTabId,
      activeFileTab,
      activeFilePath,
      previewFileTabIds,
      pendingFileReveal: visibleFileReveal,
    }),
    [
      visibleFileTabs,
      fileTabs,
      activeFileTabId,
      activeFileTab,
      activeFilePath,
      previewFileTabIds,
      visibleFileReveal,
    ]
  )

  const externalConflictValue = useMemo<WorkspaceExternalConflictValue>(
    () => ({
      externalConflict: externalConflictQueue[0] ?? null,
      compareExternalConflict,
      reloadExternalConflict,
      saveExternalConflictCopy,
      dismissExternalConflict,
    }),
    [
      externalConflictQueue,
      compareExternalConflict,
      reloadExternalConflict,
      saveExternalConflictCopy,
      dismissExternalConflict,
    ]
  )

  return (
    <WorkspaceActionsContext.Provider value={actions}>
      <WorkspaceViewContext.Provider value={view}>
        <WorkspaceExternalConflictContext.Provider
          value={externalConflictValue}
        >
          <WorkspaceFileTabsContext.Provider value={fileTabsValue}>
            <MonacoModelProvider fileTabs={fileTabs}>
              {children}
            </MonacoModelProvider>
          </WorkspaceFileTabsContext.Provider>
        </WorkspaceExternalConflictContext.Provider>
      </WorkspaceViewContext.Provider>
    </WorkspaceActionsContext.Provider>
  )
}

/**
 * Fixed actions in place of `WorkspaceProvider` — for surfaces that render chat
 * cards outside a workspace (the activity gallery page, component tests).
 */
export function StaticWorkspaceActionsProvider({
  value,
  children,
}: {
  value: WorkspaceActionsValue
  children: ReactNode
}) {
  return (
    <WorkspaceActionsContext.Provider value={value}>
      {children}
    </WorkspaceActionsContext.Provider>
  )
}

// Workspace action callbacks. Value identity is stable for the provider's
// lifetime — subscribing here never re-renders on tab/content churn.
export function useWorkspaceActions(): WorkspaceActionsValue {
  const ctx = useContext(WorkspaceActionsContext)
  if (!ctx) {
    throw new Error("useWorkspaceActions must be used within WorkspaceProvider")
  }
  return ctx
}

/** The actions, or `null` outside a `WorkspaceProvider` — for hooks that can
 *  degrade (the link opener falls back to the system browser). */
export function useOptionalWorkspaceActions(): WorkspaceActionsValue | null {
  return useContext(WorkspaceActionsContext)
}

/** The layout state, or `null` outside a `WorkspaceProvider` — the pair of
 *  `useOptionalWorkspaceActions`, for the same callers. */
export function useOptionalWorkspaceView(): WorkspaceViewValue | null {
  return useContext(WorkspaceViewContext)
}

// Low-frequency layout state (mode / activePane / which column is maximized).
// Changes only on fusion transitions, pane switches, and maximize toggles.
export function useWorkspaceView(): WorkspaceViewValue {
  const ctx = useContext(WorkspaceViewContext)
  if (!ctx) {
    throw new Error("useWorkspaceView must be used within WorkspaceProvider")
  }
  return ctx
}

// Disk-vs-buffer conflict queue head + resolutions. Isolated slice: only
// the always-mounted conflict dialog subscribes, and its value changes
// only when conflicts come and go — never on tab/content churn.
export function useWorkspaceExternalConflict(): WorkspaceExternalConflictValue {
  const ctx = useContext(WorkspaceExternalConflictContext)
  if (!ctx) {
    throw new Error(
      "useWorkspaceExternalConflict must be used within WorkspaceProvider"
    )
  }
  return ctx
}

// High-frequency tab data — changes on every keystroke, load, and
// watcher-driven reload. Only file-pane components should subscribe.
export function useWorkspaceFileTabs(): WorkspaceFileTabsValue {
  const ctx = useContext(WorkspaceFileTabsContext)
  if (!ctx) {
    throw new Error(
      "useWorkspaceFileTabs must be used within WorkspaceProvider"
    )
  }
  return ctx
}

/**
 * Aggregate of all three workspace slices.
 *
 * @deprecated Subscribes to the high-frequency fileTabs slice, so callers
 * re-render on every keystroke and watcher reload. Components on the
 * conversation render path must use `useWorkspaceActions` /
 * `useWorkspaceView` / `useWorkspaceFileTabs` instead.
 */
export function useWorkspaceContext(): WorkspaceContextValue {
  const actions = useWorkspaceActions()
  const view = useWorkspaceView()
  const fileTabs = useWorkspaceFileTabs()
  return useMemo(
    () => ({ ...actions, ...view, ...fileTabs }),
    [actions, view, fileTabs]
  )
}
