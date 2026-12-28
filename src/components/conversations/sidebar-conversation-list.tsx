"use client"

import { useFolderTabsStore } from "@/stores/folder-tabs-store"
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react"
import {
  hasStoredQueue,
  storedQueuesVersion,
  subscribeStoredQueues,
} from "@/lib/cowork/message-queue-storage"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import { Virtualizer, type VirtualizerHandle } from "virtua"
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsUp,
  Download,
  ExternalLink,
  FolderClosed,
  FolderGit2,
  FolderOpen,
  FolderOpenDot,
  FolderPlus,
  FolderRoot,
  Layers,
  LayersPlus,
  Link2,
  ListChecks,
  Loader2,
  MonitorCloud,
  MoreHorizontal,
  Palette,
  PenLine,
  Rocket,
  RotateCw,
  Settings,
  SquarePen,
  Tag,
  Tags,
  XCircle,
} from "lucide-react"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { COWORK_BUILD } from "@/lib/cowork/brand"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useHideDesktopOnly } from "@/hooks/use-hide-desktop-only"
import { armComposerTypeahead } from "@/lib/composer-typeahead"
import { requestComposerFocus } from "@/lib/composer-focus-request"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabActions, useTabStore } from "@/contexts/tab-context"
import { listUnsentDrafts } from "@/stores/tab-store"
import {
  getDraftChangeVersion,
  subscribeDraftChanges,
} from "@/lib/message-input-draft"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useTerminalContext } from "@/contexts/terminal-context"
import { useThemeColor, useZoomLevel } from "@/hooks/use-appearance"
import { useSortedAvailableAgents } from "@/hooks/use-sorted-available-agents"
import { useImeGuard } from "@/hooks/use-ime-guard"
import { OpenInSubContent } from "@/components/layout/open-in-menu"
import {
  openImportSessionsWindow,
  openInCode,
  openProjectBootWindow,
  updateConversationTitle,
  updateConversationStatus,
  updateConversationPinned,
  updateFolderColor,
  updateFolderAlias,
  updateFolderDefaultAgent,
  deleteConversation,
  getGitBranch,
  gitRemoveWorktree,
  listChildConversations,
} from "@/lib/api"
import { isDesktop, revealItemInDir } from "@/lib/platform"
import type {
  AgentType,
  ConversationStatus,
  DbConversationSummary,
  FolderDetail,
  FolderGroupDetail,
} from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import {
  loadFolderExpanded,
  saveFolderExpanded,
  loadFolderGroupExpanded,
  saveFolderGroupExpanded,
  loadRecentFilter,
  loadSectionCollapsed,
  saveRecentFilter,
  saveSectionCollapsed,
  type SidebarRecentFilter,
  loadConversationExpanded,
  saveConversationExpanded,
  DEFAULT_SECTION_ORDER,
  SIDEBAR_SECTION_KEYS,
  type SidebarSectionCollapsed,
  type SidebarSectionKey,
  type SidebarSortMode,
  type SidebarSectionOrder,
} from "@/lib/sidebar-view-mode-storage"
import {
  FOLDER_THEME_COLOR_INHERIT,
  THEME_COLOR_PREVIEW,
  THEME_COLORS,
  folderTitleTintVars,
  normalizeFolderThemeColor,
  type FolderThemeColor,
  type ThemeColor,
} from "@/lib/theme-presets"
import {
  SidebarConversationCard,
  SubsessionAncestorRails,
  CONV_RAIL_DEPTH_STEP,
} from "./sidebar-conversation-card"
import { MoveConversationDialog } from "./move-conversation-dialog"
import {
  applyLayoutMove,
  buildDragSlots,
  buildOwnerHeaderIndex,
  buildRows,
  buildSidebarLayout,
  EMPTY_SIDEBAR_LAYOUT,
  layoutFolderIds,
  layoutToEntries,
  locateEntry,
  reconcileLayout,
  computeStickyState,
  conversationRowTimestamp,
  flatIndexOfConversation,
  folderHeaderFlatIndices,
  formatRelative,
  groupByFolderWithReuse,
  headerIndexForFolder,
  selectFolderConversations,
  mergeChildrenById,
  nextHeaderAfter,
  pointerYToTargetIndex,
  RECENT_PAGE_SIZE,
  FOLDER_PAGE_SIZE,
  reuseSelected,
  reuseSet,
  selectChatConversationsWithReuse,
  selectPinnedWithReuse,
  selectRecentConversationsWithReuse,
  withQueuedFirst,
  worktreeChildrenByParent,
  worktreeHeaderAlias,
  type DragSlot,
  type SidebarEntry,
  type SidebarLayout,
  type SidebarRow,
  type UnsentDraftEntry,
} from "./sidebar-conversation-grouping"
import {
  EMPTY_WORKING_ORDER,
  groupWorkingByFolder,
  holdWorkingOrder,
  reconcileWorkingOrder,
  type WorkingGroups,
  type WorkingOrder,
} from "./sidebar-working-scope"
import { useWorkingScope } from "./use-working-scope"
import { useRemoteWorkspaceConnections } from "@/hooks/use-remote-workspace-connections"
import { useSubsessionSync } from "@/hooks/use-subsession-sync"
import { SidebarSectionHeader } from "./sidebar-section-header"
import { SidebarFolderGroupHeader } from "./sidebar-folder-group-header"
import { RunningCountBadge, UnreadCountBadge } from "./sidebar-unread-badge"
import { useShallow } from "zustand/react/shallow"
import {
  acceptIfMarkedCompleted,
  countUnreadByGroup,
  isConversationUnread,
  useConversationSeenStore,
} from "@/stores/conversation-seen-store"
import {
  awaitingUserFor,
  isAwaitingRoot,
  useAwaitingUserStore,
} from "@/stores/awaiting-user-store"
import {
  countsAsRunning,
  holdsBackUnread,
  isConversationActive,
  useBackgroundPendingStore,
} from "@/stores/background-pending-store"
import { ConversationManageDialog } from "./conversation-manage-dialog"
import { openConversationTagsManager } from "./conversation-tags-manager"
import {
  SidebarTouchMenuProvider,
  useNotifyTouchMenuOpened,
} from "./sidebar-touch-menu-context"
import {
  EMPTY_TAG_FILTER,
  isTagFilterActive,
  matchesTagFilter,
  type TagFilter,
} from "@/lib/conversation-tags"
import { CloneDialog } from "@/components/layout/clone-dialog"
import { RemoteWorkspaceManageDialog } from "@/components/layout/remote-workspace-manage-dialog"
import { WorkspaceFolderDialog } from "@/components/layout/workspace-folder-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu"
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
import { cn } from "@/lib/utils"
import { FolderAliasLabel } from "./folder-alias-label"
import { toErrorMessage } from "@/lib/app-error"

// Layout effect on the client (so the sticky overlay is positioned before
// paint) but a no-op-safe passive effect during the static-export prerender.
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect

// Shared empty merge map used when "Show worktrees" is on: worktree children
// then keep their own conversation bucket / count / theme instead of being
// folded into the parent. A module constant so the reference is stable across
// renders (the `byFolder` / `folderTotalCounts` memos depend on it).
const EMPTY_CHILD_TO_PARENT: ReadonlyMap<number, number> = new Map()

// Shared empty container map used when "Show worktrees" is off: no repo is a
// worktree container, so every folder renders flat. Stable reference so the
// `containerChildren` memo (and buildRows through it) doesn't churn.
const EMPTY_CONTAINER_CHILDREN: ReadonlyMap<number, readonly number[]> =
  new Map()

// 列表空白处菜单的触发器套着文件夹行、分组标题、会话卡片各自的菜单触发器。
// Radix 的触屏/笔长按在每个触发器的 pointerdown 上各起一个 700ms 计时器，
// pointerdown 冒泡上来，外层也起一个，到点两个菜单都开（#1378）。按下的地方
// 在里层触发器里时，在外层这里 preventDefault：外层的 Radix 处理看到
// defaultPrevented 就不起计时器，只剩里层那一行的菜单。鼠标不管（Radix 本来
// 就不对鼠标起长按，右键靠 contextmenu 事件，里层已经拦住），也免得挡掉焦点。
function suppressOuterLongPressInsideRowMenu(event: React.PointerEvent) {
  if (event.pointerType === "mouse") return
  const target = event.target
  if (!(target instanceof Element)) return
  const trigger = target.closest('[data-slot="context-menu-trigger"]')
  if (trigger && trigger !== event.currentTarget) event.preventDefault()
}

function FolderDisclosureChevron({ expanded }: { expanded: boolean }) {
  return (
    <ChevronRight
      aria-hidden
      className={cn(
        "h-3 w-3 shrink-0 text-muted-foreground/60",
        "transition-[transform,opacity] duration-200 ease-out",
        "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
        "[@media(hover:none)]:opacity-100",
        expanded && "rotate-90"
      )}
    />
  )
}

const FolderHeader = memo(function FolderHeader({
  folderId,
  folderName,
  folderAlias,
  folderPath,
  runningCount,
  unreadCount = 0,
  expanded,
  themeColor,
  appThemeColor,
  currentDefaultAgent,
  availableAgents,
  availableAgentsFresh,
  onToggle,
  onRemoveFromWorkspace,
  onNewConversation,
  onImport,
  onManageConversations,
  onManageLinks,
  onManageTags,
  onChangeColor,
  onSetAlias,
  onSetDefaultAgent,
  onOpenInSystemExplorer,
  onOpenInTerminal,
  onOpenInCode,
  folderGroups,
  currentGroupId,
  onMoveToGroup,
  onNewGroupWithFolder,
  isDragging,
  onGripPointerDown,
  suppressed = false,
  depth = 0,
  variant = "repo",
  worktreeBranch = null,
  rootBranch = null,
  scopeShownBelow = false,
  foldedScopes,
}: {
  folderId: number
  folderName: string
  /** User-set alias, or null. When present the header shows `alias [name]`. */
  folderAlias: string | null
  folderPath: string
  /**
   * How many of this group's sessions are currently RUNNING (`in_progress`) —
   * not how many it holds. Zero renders no badge at all: the header's job is to
   * flag live activity you'd otherwise have to expand the folder to notice, and
   * a total-count chip on every row was noise (expanding shows the rows).
   */
  runningCount: number
  /** Unread root sessions in this group (turn ended since last viewed). */
  unreadCount?: number
  expanded: boolean
  themeColor: FolderThemeColor
  appThemeColor: ThemeColor
  currentDefaultAgent: AgentType | null
  availableAgents: AgentType[]
  /**
   * False while `useSortedAvailableAgents` is still serving the
   * localStorage seed (i.e. `acpListAgents()` has not yet succeeded this
   * session). The "Set default agent" submenu disables agent selection
   * while not fresh — otherwise the user could persist a folder default
   * pointing at a stale/uninstalled agent. The "No default" option stays
   * usable since clearing a default doesn't depend on the live list.
   */
  availableAgentsFresh: boolean
  onToggle: (folderId: number) => void
  onRemoveFromWorkspace: (folderId: number) => void
  onNewConversation: (folderId: number) => void
  /** 不给就不列「导入本机会话」（手机布局，#1335） */
  onImport?: (folderId: number) => void
  onManageConversations: (folderId: number) => void
  onManageLinks: (folderId: number) => void
  /** Open the tag manager on this folder's own tags (its repo's, for a
   *  worktree). */
  onManageTags: (folderId: number) => void
  onChangeColor: (folderId: number, color: FolderThemeColor) => void
  onSetAlias: (folderId: number, alias: string | null) => void
  onSetDefaultAgent: (folderId: number, agentType: AgentType | null) => void
  onOpenInSystemExplorer: (folderId: number) => void
  onOpenInTerminal: (folderId: number) => void
  onOpenInCode: (folderId: number) => void
  /**
   * Every folder group, for the "Move to group" submenu. Omitted on the header
   * variants that can't move on their own (worktree sub-groups and the "root"
   * sub-group follow their repo), which is also what hides the submenu there.
   * Must be referentially stable to preserve the memo.
   */
  folderGroups?: readonly FolderGroupDetail[]
  /** Which group this folder is currently in (null = top level), for the check
   *  mark in that submenu. */
  currentGroupId?: number | null
  onMoveToGroup?: (folderId: number, groupId: number | null) => void
  /** Create a group and move this folder into it in one step — the path a user
   *  takes when the group they want doesn't exist yet. */
  onNewGroupWithFolder?: (folderId: number) => void
  isDragging?: boolean
  /**
   * Starts a folder reorder gesture from the header's grip. Omitted on the drag
   * surface (already dragging) so headers there are pure drop-target visuals.
   */
  onGripPointerDown?: (folderId: number, event: React.PointerEvent) => void
  /**
   * True for the in-list copy of the folder whose floating sticky overlay is
   * currently showing: the overlay is the accessible control for that folder,
   * so the (scrolled-past, occluded) in-list copy is made `inert` + aria-hidden
   * to avoid a duplicate tab stop / double announcement during the window where
   * virtua still keeps it mounted in the buffer.
   */
  suppressed?: boolean
  /**
   * Nesting depth of the header row. 0 for a top-level repo / plain folder / repo
   * container; 1 for a worktree or "root" sub-group shown under its container
   * when "Show worktrees" is on. Drives the left indent and the connector-spine
   * ancestor rails (a pure function of this number), mirroring the conversation
   * card's per-level rail step.
   */
  depth?: number
  /**
   * Which glyph + label this header renders:
   * - `repo` (default): a top-level repo / plain folder / repo container — the
   *   FolderOpen/FolderClosed glyph and the repo-name alias label.
   * - `worktree`: a git worktree sub-group — the FolderGit2 glyph and the same
   *   `alias [ name ]` label as a repo, with the branch standing in for the
   *   alias (see {@link worktreeHeaderAlias}).
   * - `root`: a repo container's own-sessions sub-group — the FolderRoot glyph
   *   and the same `alias [ name ]` label as the two above, with the container's
   *   live branch standing in for the alias and a fixed, non-localized "root"
   *   for the name (see {@link rootBranch}).
   */
  variant?: "repo" | "worktree" | "root"
  /** The worktree's branch name (its own `git_branch`), used as the alias when
   *  none is set. Leaves the bare folder name when absent. */
  worktreeBranch?: string | null
  /**
   * The container repo's live HEAD branch, for the `root` variant only. Absent
   * (unknown HEAD, detached, or not yet resolved) degrades the label to the
   * bare "root" this row carried before there was a branch to show.
   */
  rootBranch?: string | null
  /**
   * While tabs follow the folder, a container's own scope is its main
   * worktree's, and the "root" row under it wears the selected mark: true
   * while that row is in the list, so the container does not wear it too.
   * Folded away (or filtered out), the container wears it again.
   */
  scopeShownBelow?: boolean
  /**
   * The worktree scopes folded away inside this container: while one of them
   * is the scope, the container wears the mark for it, there being no row of
   * its own to show it. Must be referentially stable to preserve the memo.
   */
  foldedScopes?: readonly number[]
}) {
  // Own the translations here rather than receiving `t` as a prop: next-intl
  // returns a fresh `t` on every parent render, so passing it down would defeat
  // this component's memo and re-render every header on each status event.
  const t = useTranslations("Folder.sidebar")
  const tabsFollowFolder = useFolderTabsStore((s) => s.enabled)
  const scopeSelected = useFolderTabsStore(
    (s) =>
      s.enabled &&
      ((s.scope === folderId && !scopeShownBelow) ||
        (typeof s.scope === "number" && !!foldedScopes?.includes(s.scope)))
  )
  const tTags = useTranslations("ConversationTags")
  const ime = useImeGuard()
  // Only flag a stale default once the live list is known; before fresh,
  // `availableAgents` is the localStorage seed and may legitimately omit a
  // newly-enabled agent.
  const showStaleDefault =
    availableAgentsFresh &&
    currentDefaultAgent !== null &&
    !availableAgents.includes(currentDefaultAgent)
  const tFileTree = useTranslations("Folder.fileTreeTab")
  const systemExplorerLabel =
    typeof navigator === "undefined"
      ? tFileTree("openInFileManager")
      : (() => {
          const platform =
            `${navigator.platform} ${navigator.userAgent}`.toLowerCase()
          if (platform.includes("mac")) return tFileTree("openInFinder")
          if (platform.includes("win")) return tFileTree("openInExplorer")
          return tFileTree("openInFileManager")
        })()
  // `revealItemInDir` only works inside Tauri; in web mode it is a no-op,
  // so disable the entry there to avoid silent failures.
  const isDesktopMode = isDesktop()

  // Alias dialog: controlled Dialog rendered as a sibling of the ContextMenu so
  // it survives the menu closing on select (mirrors the conversation card's
  // rename dialog). Seeded from the current alias on open.
  const [aliasDialogOpen, setAliasDialogOpen] = useState(false)
  const [aliasValue, setAliasValue] = useState("")
  const openAliasDialog = useCallback(() => {
    setAliasValue(folderAlias ?? "")
    setAliasDialogOpen(true)
  }, [folderAlias])
  const confirmAlias = useCallback(() => {
    // Empty / whitespace clears the alias (null); the backend re-normalizes too.
    const trimmed = aliasValue.trim()
    onSetAlias(folderId, trimmed ? trimmed : null)
    setAliasDialogOpen(false)
  }, [aliasValue, folderId, onSetAlias])

  // #1455：触屏长按打开本行菜单时告诉列表外层，松手补发的 click 才会被吞掉。
  const notifyTouchMenuOpened = useNotifyTouchMenuOpened()
  const handleMenuOpenChange = useCallback(
    (open: boolean) => {
      if (open) notifyTouchMenuOpened()
    },
    [notifyTouchMenuOpened]
  )

  const titleTint = folderTitleTintVars(themeColor)
  // The `[ name ]` half of an aliased label is normally a DEEPER shade than the
  // alias beside it. A tinted title has no deeper shade to reach for (the tint
  // is already pinned to the one lightness that clears AA on this surface), so
  // it just inherits — the brackets alone carry the alias/name split there.
  const bracketClassName = titleTint
    ? "text-current"
    : "text-sidebar-foreground"

  return (
    <>
      <ContextMenu onOpenChange={handleMenuOpenChange}>
        <ContextMenuTrigger asChild>
          <div
            inert={suppressed || undefined}
            aria-hidden={suppressed || undefined}
            className={cn("relative h-[2rem]", isDragging && "opacity-60")}
          >
            <div
              onPointerDown={(e) => onGripPointerDown?.(folderId, e)}
              // While tabs follow the folder, the folder on screen wears the
              // selected-row tint the conversation cards use.
              data-scope-selected={scopeSelected || undefined}
              className={cn(
                "group flex h-[1.9375rem] w-full items-center",
                "rounded-[0.625rem]",
                "transition-colors duration-150",
                isDragging ? "cursor-grabbing" : "cursor-grab",
                scopeSelected
                  ? "bg-sidebar-primary/8"
                  : !isDragging && "hover:bg-[var(--g-hover)]"
              )}
            >
              <button
                data-folder-id={folderId}
                onClick={() => {
                  if (tabsFollowFolder) {
                    useFolderTabsStore.getState().activateScope(folderId)
                  } else onToggle(folderId)
                }}
                aria-current={scopeSelected ? "true" : undefined}
                title={folderPath}
                // While tabs follow the folder this button selects the folder;
                // the separate chevron button below is the disclosure control.
                aria-expanded={tabsFollowFolder ? undefined : expanded}
                className={cn(
                  "relative flex h-full min-w-0 flex-1 items-center pr-[0.5rem] outline-none",
                  "rounded-[0.625rem] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  "text-sidebar-foreground",
                  isDragging ? "cursor-grabbing" : "cursor-grab"
                )}
                style={{
                  paddingLeft: `calc(var(--conv-rail-axis) + 0.875rem + ${depth} * ${CONV_RAIL_DEPTH_STEP})`,
                }}
              >
                {/* Connector spine (Show worktrees): a depth-1 sub-group header
                    draws its container's vertical rail at the depth-0 axis, so
                    stacked across the container's children (root + worktree
                    headers and their session cards) it forms one continuous line
                    down from the container. Renders nothing at depth 0. */}
                <SubsessionAncestorRails depth={depth} />
                <span
                  aria-hidden
                  className={cn(
                    "pointer-events-none absolute flex items-center justify-center text-muted-foreground/75"
                  )}
                  style={{
                    top: "50%",
                    left: `calc(var(--conv-rail-axis) + ${depth} * ${CONV_RAIL_DEPTH_STEP})`,
                    width: "0.875rem",
                    height: "0.875rem",
                    transform: "translate(-50%, -50%)",
                  }}
                >
                  {variant === "worktree" ? (
                    <FolderGit2 className="h-[0.875rem] w-[0.875rem]" />
                  ) : variant === "root" ? (
                    <FolderRoot className="h-[0.875rem] w-[0.875rem]" />
                  ) : expanded ? (
                    <FolderOpen className="h-[0.875rem] w-[0.875rem]" />
                  ) : (
                    <FolderClosed className="h-[0.875rem] w-[0.875rem]" />
                  )}
                </span>
                <div className="flex min-w-0 flex-1 items-center gap-[0.5rem]">
                  {/* The folder's chosen colour lands HERE and nowhere else: the
                      row's hover pill, its badges and every conversation card
                      under it stay on the app theme. `folderTitleTintVars`
                      writes both themes' values as inline custom properties and
                      `.folder-title-tint` (globals.css) picks one; `inherit`
                      returns undefined and the default class carries the day. */}
                  <span
                    style={titleTint}
                    className={cn(
                      "min-w-0 flex-shrink truncate text-left text-[0.8125rem] font-normal",
                      titleTint
                        ? "folder-title-tint"
                        : "text-sidebar-foreground/75"
                    )}
                  >
                    {variant === "worktree" ? (
                      // Branch as the alias, directory as the name — the same
                      // two-part label a repo header renders.
                      <FolderAliasLabel
                        name={folderName}
                        alias={worktreeHeaderAlias(folderAlias, worktreeBranch)}
                        bracketClassName={bracketClassName}
                      />
                    ) : variant === "root" ? (
                      // The container repo's own-sessions sub-group: its live
                      // branch as the alias, a fixed "root" as the name — the
                      // same two-part label its worktree siblings render, so the
                      // whole subtree reads as one column of branches. "root"
                      // stays non-localized: it stands for the repo root
                      // regardless of UI language. With no known branch this
                      // collapses back to the bare "root" it has always shown.
                      <FolderAliasLabel
                        name="root"
                        alias={rootBranch ?? null}
                        bracketClassName={bracketClassName}
                      />
                    ) : (
                      <FolderAliasLabel
                        name={folderName}
                        alias={folderAlias}
                        bracketClassName={bracketClassName}
                      />
                    )}
                  </span>
                  {/* Live-activity badge: the number of RUNNING sessions in this
                      group, and nothing at all when none are. Amber (not the
                      primary tint the old total-count chip used) is the same
                      "running" semantic the conversation cards spin in amber, so
                      the two read as one signal. amber-700 (not the card's
                      amber-600) carries the light-mode fill: at 0.625rem this is
                      small text, and amber-600 on the tinted surface lands near
                      3:1 — under the AA floor amber-700 (~4.7:1) clears. */}
                  <RunningCountBadge count={runningCount} />
                  <UnreadCountBadge count={unreadCount} />
                  {/* Disclosure chevron mirrors the section headers: hover-revealed,
                    rotates on expand. The persistent open/closed state still reads
                    from the folder icon on the left, which is why the chevron can
                    stay hidden at rest in BOTH states (collapsed included) — it is
                    a redundant affordance, not the only one. Touch keeps it pinned
                    on, since there is no hover to reveal it there.
                    NOTE: `group-focus-within` (not `group-focus-visible` like the
                    section header) is intentional — here the `group` is the outer
                    row wrapper and focus lands on a child (the toggle button or the
                    sibling ⋯ menu button), so the reveal must react to focus
                    anywhere inside the row. The section header's `group` IS its
                    button, so it uses `group-focus-visible`. Don't "normalize".
                    While tabs follow the folder the row button selects the
                    folder, so the chevron becomes its own disclosure button
                    after it. */}
                  {!tabsFollowFolder && (
                    <FolderDisclosureChevron expanded={expanded} />
                  )}
                </div>
              </button>
              {tabsFollowFolder && (
                <button
                  type="button"
                  aria-label={t("toggleFolderExpanded")}
                  aria-expanded={expanded}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={() => onToggle(folderId)}
                  className="flex size-6 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <FolderDisclosureChevron expanded={expanded} />
                </button>
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  // Re-open the SAME context menu as right-click (single source of
                  // truth — the menu has 3 submenus, duplicating it would drift).
                  // Dispatch a synthetic contextmenu event from this button; it
                  // bubbles to the enclosing <ContextMenuTrigger>, which Radix opens
                  // at the given coords — anchored just under the button.
                  const rect = e.currentTarget.getBoundingClientRect()
                  e.currentTarget.dispatchEvent(
                    new MouseEvent("contextmenu", {
                      bubbles: true,
                      cancelable: true,
                      button: 2,
                      clientX: rect.left,
                      clientY: rect.bottom,
                    })
                  )
                }}
                title={t("moreOptions")}
                aria-label={t("moreOptions")}
                aria-haspopup="menu"
                className={cn(
                  "flex h-6 w-6 shrink-0 items-center justify-end",
                  // Shares the card action-icon palette: default /90 is the lightest
                  // muted shade clearing 3:1 non-text contrast (incl. on touch, where
                  // this stays visible); hover deepens to full foreground.
                  "rounded-[0.375rem] cursor-pointer outline-none text-muted-foreground/90",
                  "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
                  "transition-[opacity,color] duration-150 hover:text-sidebar-foreground"
                )}
              >
                <MoreHorizontal className="h-[0.875rem] w-[0.875rem]" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onNewConversation(folderId)
                }}
                title={t("newConversation")}
                aria-label={t("newConversation")}
                className={cn(
                  // Mirrors the ⋯ button's action-icon palette and hover-reveal so
                  // the two read as one trailing control cluster. As the rightmost
                  // control it carries the right-edge margin that lines this cluster
                  // up with the other sidebar affordances: 0.375rem + the list's
                  // px-1.5 (0.375rem) = a uniform 0.75rem inset from the border,
                  // matching the section-header actions and conversation-card badges.
                  // h-6 (not h-7) keeps every action-icon centre on the same axis, and
                  // justify-end flushes the glyph to that 0.75rem edge so the visible
                  // icon — not the transparent button box — lines up with the badges.
                  "mr-[0.375rem] flex h-6 w-6 shrink-0 items-center justify-end",
                  "rounded-[0.375rem] cursor-pointer outline-none text-muted-foreground/90",
                  "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
                  "transition-[opacity,color] duration-150 hover:text-sidebar-foreground"
                )}
              >
                <SquarePen className="h-[0.875rem] w-[0.875rem]" />
              </button>
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => onNewConversation(folderId)}>
            <SquarePen className="h-4 w-4" />
            {t("newConversation")}
          </ContextMenuItem>
          {onImport && (
            <ContextMenuItem onSelect={() => onImport(folderId)}>
              <Download className="h-4 w-4" />
              {t("importLocalSessions")}
            </ContextMenuItem>
          )}
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <ExternalLink className="h-4 w-4" />
              {tFileTree("openIn")}
            </ContextMenuSubTrigger>
            <OpenInSubContent
              explorerLabel={systemExplorerLabel}
              terminalLabel={tFileTree("openInTerminal")}
              codeLabel={tFileTree("openInCode")}
              explorerDisabled={!isDesktopMode}
              onOpenExplorer={() => onOpenInSystemExplorer(folderId)}
              onOpenTerminal={() => onOpenInTerminal(folderId)}
              onOpenCode={() => onOpenInCode(folderId)}
            />
          </ContextMenuSub>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => onManageConversations(folderId)}>
            <ListChecks className="h-4 w-4" />
            {t("folderHeaderMenu.manageConversations")}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => onManageLinks(folderId)}>
            <Link2 className="h-4 w-4" />
            {t("folderHeaderMenu.manageLinks")}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => onManageTags(folderId)}>
            <Tags className="h-4 w-4" />
            {tTags("manageTags")}
          </ContextMenuItem>
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <Bot className="h-4 w-4" />
              {t("folderHeaderMenu.setDefaultAgent")}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="min-w-[12rem]">
              <ContextMenuItem
                onSelect={() => onSetDefaultAgent(folderId, null)}
                className="gap-2"
              >
                <span className="min-w-0 flex-1 truncate">
                  {t("folderHeaderMenu.defaultAgentNone")}
                </span>
                {currentDefaultAgent === null ? (
                  <Check className="h-3.5 w-3.5 shrink-0" />
                ) : null}
              </ContextMenuItem>
              <ContextMenuSeparator />
              {availableAgentsFresh ? (
                <>
                  {availableAgents.map((agent) => {
                    const active = currentDefaultAgent === agent
                    return (
                      <ContextMenuItem
                        key={agent}
                        onSelect={() => onSetDefaultAgent(folderId, agent)}
                        className="gap-2"
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {getAgentLabel(agent)}
                        </span>
                        {active ? (
                          <Check className="h-3.5 w-3.5 shrink-0" />
                        ) : null}
                      </ContextMenuItem>
                    )
                  })}
                  {showStaleDefault && currentDefaultAgent !== null ? (
                    <ContextMenuItem
                      key={currentDefaultAgent}
                      disabled
                      className="gap-2 opacity-60"
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {`${getAgentLabel(currentDefaultAgent)} ${t("folderHeaderMenu.agentUnavailableSuffix")}`}
                      </span>
                      <Check className="h-3.5 w-3.5 shrink-0" />
                    </ContextMenuItem>
                  ) : null}
                </>
              ) : (
                <ContextMenuItem disabled className="gap-2 opacity-60">
                  <span className="min-w-0 flex-1 truncate">
                    {t("folderHeaderMenu.loadingAgents")}
                  </span>
                </ContextMenuItem>
              )}
            </ContextMenuSubContent>
          </ContextMenuSub>
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <Palette className="h-4 w-4" />
              {t("folderHeaderMenu.changeColor")}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="min-w-[12rem] p-2">
              <ContextMenuItem
                onSelect={() =>
                  onChangeColor(folderId, FOLDER_THEME_COLOR_INHERIT)
                }
                className="gap-2"
              >
                <span
                  aria-hidden
                  className="h-[1.125rem] w-[1.125rem] shrink-0 rounded-[0.25rem] border border-border"
                  style={{
                    backgroundColor: THEME_COLOR_PREVIEW[appThemeColor],
                  }}
                />
                <span className="min-w-0 flex-1 truncate">
                  {t("folderHeaderMenu.useThemeColor")}
                </span>
                {themeColor === FOLDER_THEME_COLOR_INHERIT ? (
                  <Check className="h-3.5 w-3.5 shrink-0" />
                ) : null}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <div className="grid grid-cols-6 gap-1">
                {THEME_COLORS.map((color) => {
                  const active = color === themeColor
                  return (
                    <button
                      key={color}
                      type="button"
                      title={color}
                      aria-label={color}
                      onClick={() => onChangeColor(folderId, color)}
                      className={cn(
                        "h-[1.125rem] w-[1.125rem] cursor-pointer rounded-[0.25rem]",
                        "outline-none ring-offset-1 ring-offset-popover",
                        "transition-[box-shadow,transform] duration-100 hover:scale-110",
                        active && "ring-2 ring-foreground/60"
                      )}
                      style={{ backgroundColor: THEME_COLOR_PREVIEW[color] }}
                    />
                  )
                })}
              </div>
            </ContextMenuSubContent>
          </ContextMenuSub>
          <ContextMenuItem onSelect={openAliasDialog}>
            <Tag className="h-4 w-4" />
            {t("folderHeaderMenu.setAlias")}
          </ContextMenuItem>
          {/* The keyboard/menu path into and out of a folder group — the drag
              gesture is the fast one, but it is pointer-only, and a folder
              inside a collapsed group has no drag target at all until you open
              it. Hidden on worktree / root sub-groups (no handlers passed):
              those follow their repo and can't be grouped on their own. */}
          {folderGroups != null && onMoveToGroup != null && (
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <Layers className="h-4 w-4" />
                {t("folderGroup.moveToGroup")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent className="min-w-[12rem]">
                <ContextMenuItem
                  onSelect={() => onMoveToGroup(folderId, null)}
                  className="gap-2"
                >
                  <span className="min-w-0 flex-1 truncate">
                    {t("folderGroup.removeFromGroup")}
                  </span>
                  {currentGroupId == null ? (
                    <Check className="h-3.5 w-3.5 shrink-0" />
                  ) : null}
                </ContextMenuItem>
                {folderGroups.length > 0 && <ContextMenuSeparator />}
                {folderGroups.map((group) => (
                  <ContextMenuItem
                    key={group.id}
                    onSelect={() => onMoveToGroup(folderId, group.id)}
                    className="gap-2"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {group.name}
                    </span>
                    {currentGroupId === group.id ? (
                      <Check className="h-3.5 w-3.5 shrink-0" />
                    ) : null}
                  </ContextMenuItem>
                ))}
                {onNewGroupWithFolder != null && (
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      onSelect={() => onNewGroupWithFolder(folderId)}
                    >
                      <LayersPlus className="h-4 w-4" />
                      {t("folderGroup.newGroupAndMove")}
                    </ContextMenuItem>
                  </>
                )}
              </ContextMenuSubContent>
            </ContextMenuSub>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem
            variant="destructive"
            onSelect={() => onRemoveFromWorkspace(folderId)}
          >
            <XCircle className="h-4 w-4" />
            {t("folderHeaderMenu.removeFromWorkspace")}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      <Dialog open={aliasDialogOpen} onOpenChange={setAliasDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("folderHeaderMenu.setAliasTitle")}</DialogTitle>
          </DialogHeader>
          <Input
            value={aliasValue}
            onChange={(e) => setAliasValue(e.target.value)}
            {...ime.props}
            onKeyDown={(e) => {
              if (ime.isComposing(e)) return
              if (e.key === "Enter") confirmAlias()
            }}
            placeholder={t("folderHeaderMenu.setAliasPlaceholder")}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setAliasDialogOpen(false)}>
              {t("folderHeaderMenu.setAliasCancel")}
            </Button>
            <Button onClick={confirmAlias}>
              {t("folderHeaderMenu.setAliasSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
})

/** What is folded in the "Working" scope: the same four kinds of header as
 *  "Mine", kept apart from it and never stored. Absent = expanded. */
interface WorkingFold {
  folders: Record<number, boolean>
  groups: Record<number, boolean>
  rootGroups: ReadonlySet<number>
  sections: SidebarSectionCollapsed
}

const EMPTY_WORKING_FOLD: WorkingFold = {
  folders: {},
  groups: {},
  rootGroups: new Set(),
  sections: {},
}

/** Focus that came from the keyboard (see the card's `isKeyboardFocus`): a
 *  click also focuses the row it lands on, and that must not hold the list. */
function isKeyboardFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  try {
    return target.matches(":focus-visible")
  } catch {
    return false
  }
}

const NO_CONVERSATIONS: DbConversationSummary[] = []
const NO_UNSENT_DRAFTS: ReadonlyMap<number, UnsentDraftEntry[]> = new Map()

export interface SidebarConversationListHandle {
  scrollToActive: () => void
  /**
   * Open / close every collapsible group in the list at once, driven by the
   * sidebar header's toggle. "Every" is literal: the folder groups (plus each
   * container's worktree children and its root sub-group) AND all four
   * top-level section headers — Pinned, Folders, Chat, Recent. Any header left
   * standing open is what makes the button read as broken, and the flat
   * sections in particular own conversation rows directly, with no folder in
   * between, so nothing else would have closed them.
   *
   * Collapsed therefore bottoms out at four header rows and nothing else. That
   * is the intent, not an overshoot — `expandAll` restores the folder groups
   * underneath, since section collapse and per-folder collapse are stored
   * separately and neither erases the other.
   */
  expandAll: () => void
  collapseAll: () => void
}

export interface SidebarConversationListProps {
  sessionActivity?: boolean
  /** Cowork: draw the "Working" scope — only the sessions in hand, grouped by
   *  folder (see `sidebar-working-scope`). "Mine" (the default) is untouched. */
  working?: boolean
  showCompleted?: boolean
  sortMode?: SidebarSortMode
  sectionOrder?: SidebarSectionOrder
  /** When on, each repo's worktree child folders render as indented sub-groups
   *  instead of being merged flat into the parent group. Defaults to off. */
  showWorktrees?: boolean
  /** When on, the flat "Recent" section is rendered at its slot in
   *  `sectionOrder`. Defaults to off here; the Sidebar passes the user's
   *  preference, whose product default is ON. */
  showRecent?: boolean
  /** Narrow every section to conversations carrying these tags (see
   *  `matchesTagFilter`). Must be referentially stable — it feeds the bucket
   *  memos. Defaults to no filter. */
  tagFilter?: TagFilter
}

export function SidebarConversationList({
  ref,
  showCompleted = true,
  sortMode = "created",
  sectionOrder = DEFAULT_SECTION_ORDER,
  showWorktrees = false,
  showRecent = false,
  tagFilter = EMPTY_TAG_FILTER,
  sessionActivity = false,
  working = false,
}: SidebarConversationListProps & {
  ref?: Ref<SidebarConversationListHandle>
}) {
  const t = useTranslations("Folder.sidebar")
  const tCommon = useTranslations("Folder.common")
  const tTags = useTranslations("ConversationTags")
  const tFolderDropdown = useTranslations("Folder.folderNameDropdown")
  const tFileTree = useTranslations("Folder.fileTreeTab")
  const tRemote = useTranslations("RemoteWorkspace")
  const tCowork = useCoworkText()
  // 导入本机会话手机上不做（#1335）：文件夹右键菜单、「文件夹」标题、列表区域的
  // 右键菜单和空工作区按钮上的入口都不列
  const hideDesktopOnly = useHideDesktopOnly()
  const { themeColor: appThemeColor } = useThemeColor()
  const { createTerminalInDirectory, closeTerminalsByFolder } =
    useTerminalContext()
  const { zoomLevel } = useZoomLevel()
  const folders = useAppWorkspaceStore((s) => s.folders)
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const conversations = useAppWorkspaceStore((s) => s.conversations)
  // Live HEAD branch per folder, for the container repos' "root" sub-group
  // labels. Safe to subscribe to from a list this hot: `applyGitHead` is
  // equality-guarded, so the Map reference only changes when a branch actually
  // changes — not on every poll tick.
  const branches = useAppWorkspaceStore((s) => s.branches)
  const ensureGitHead = useAppWorkspaceStore((s) => s.ensureGitHead)
  const loading = useAppWorkspaceStore((s) => s.conversationsLoading)
  const conversationsLoaded = useAppWorkspaceStore((s) => s.conversationsLoaded)
  // #538: 会话列表第一次还没取回来。这时各处「暂无…」提示换成「加载中…」，
  // 不然看起来像会话全没了；取到过以后的后台刷新照旧显示列表。
  const initialLoading = loading && !conversationsLoaded
  const error = useAppWorkspaceStore((s) => s.conversationsError)
  // #2161：拉失败了但手上还有上次的列表：不换成错误页，列表照常显示，
  // 上面加一行「离线，显示的是上次的列表」。一条都没有时才是错误页。
  const staleListError = !!error && conversations.length > 0
  // #540: 项目列表一次都没取到时的原因（取到过的瞬时失败 store 不记）。
  const foldersError = useAppWorkspaceStore((s) => s.foldersError)
  // #872: 项目列表取到过没有。没取到过（比如被限流、store 正在重试）时
  // 「没有打开的文件夹」「新建或打开项目」都换成「加载中…」，不然像项目全没了。
  const foldersHydrated = useAppWorkspaceStore((s) => s.foldersHydrated)
  const fetchFolders = useAppWorkspaceStore((s) => s.fetchFolders)
  const foldersLoading = useAppWorkspaceStore((s) => s.foldersLoading)
  const refreshConversations = useAppWorkspaceStore(
    (s) => s.refreshConversations
  )
  const updateConversationLocal = useAppWorkspaceStore(
    (s) => s.updateConversationLocal
  )
  const removeFolderFromWorkspace = useAppWorkspaceStore(
    (s) => s.removeFolderFromWorkspace
  )
  const folderGroups = useAppWorkspaceStore((s) => s.folderGroups)
  const applySidebarLayout = useAppWorkspaceStore((s) => s.applySidebarLayout)
  const createFolderGroup = useAppWorkspaceStore((s) => s.createFolderGroup)
  const updateFolderGroup = useAppWorkspaceStore((s) => s.updateFolderGroup)
  const deleteFolderGroupAction = useAppWorkspaceStore(
    (s) => s.deleteFolderGroup
  )
  const setFolderGroupAction = useAppWorkspaceStore((s) => s.setFolderGroup)
  const refreshFolder = useAppWorkspaceStore((s) => s.refreshFolder)
  const refreshing = loading
  const { activeFolder } = useActiveFolder()

  const activeTabId = useTabStore((s) => s.activeTabId)
  const tabs = useTabStore((s) => s.tabs)
  const rawTabs = useTabStore((s) => s.rawTabs)
  const {
    switchTab,
    openTab,
    closeConversationTab,
    closeTabsByFolder,
    openNewConversationTab,
    openChatModeTab,
  } = useTabActions()
  const { openConversations } = useWorkbenchRoute()

  const folderIndex = useMemo(() => {
    const map = new Map<
      number,
      {
        name: string
        alias: string | null
        path: string
        color: string
        defaultAgentType: AgentType | null
        gitBranch: string | null
      }
    >()
    for (const f of allFolders)
      map.set(f.id, {
        name: f.name,
        alias: f.alias,
        path: f.path,
        color: f.color,
        defaultAgentType: f.default_agent_type,
        gitBranch: f.git_branch,
      })
    return map
  }, [allFolders])

  // `tabs` gets a fresh array reference on every `conversations` change (the tab
  // context re-derives titles/status), so these two derivations would otherwise
  // hand a new object / Set to every FolderGroupItem on each status event and
  // defeat its memo. Reuse the previous reference when the content is unchanged
  // (render-phase ref cache; idempotent under StrictMode's double invoke).
  const selectedConvRef = useRef<{ id: number; agentType: string } | null>(null)
  const selectedConversation = useMemo(() => {
    const activeTab = tabs.find((tab) => tab.id === activeTabId)
    const next =
      !activeTab || activeTab.conversationId == null
        ? null
        : { id: activeTab.conversationId, agentType: activeTab.agentType }
    const reused = reuseSelected(selectedConvRef.current, next)
    selectedConvRef.current = reused
    return reused
  }, [tabs, activeTabId])

  const openTabKeysRef = useRef<Set<string>>(new Set())
  const openTabKeys = useMemo(() => {
    const next = new Set<string>()
    for (const tab of tabs) {
      if (tab.conversationId != null) {
        next.add(`${tab.agentType}:${tab.conversationId}`)
      }
    }
    const reused = reuseSet(openTabKeysRef.current, next)
    openTabKeysRef.current = reused
    return reused
  }, [tabs])

  const { sortedTypes: availableAgents, fresh: availableAgentsFresh } =
    useSortedAvailableAgents()
  const [folderExpanded, setFolderExpanded] = useState<Record<number, boolean>>(
    {}
  )
  // Collapsed state of each folder GROUP, keyed by group id. Absent key =
  // expanded, mirroring `folderExpanded`. Hydrated from localStorage on mount.
  const [folderGroupExpanded, setFolderGroupExpanded] = useState<
    Record<number, boolean>
  >({})
  // Repo ids whose "root" sub-group (a container repo's own sessions, shown only
  // under "Show worktrees") is collapsed. Session-only, not persisted: the
  // container's own collapse — which hides the whole subtree — IS persisted via
  // `folderExpanded`, so this indented sub-toggle is kept deliberately
  // lightweight. Default (absent) = expanded.
  const [rootGroupCollapsed, setRootGroupCollapsed] = useState<Set<number>>(
    () => new Set()
  )
  // Collapsed state of the two top-level sections ("Pinned", "Folders"). Absent
  // key = expanded (default). Hydrated from localStorage after mount.
  const [sectionCollapsed, setSectionCollapsed] =
    useState<SidebarSectionCollapsed>({})
  const pinnedExpanded = !sectionCollapsed.pinned
  const foldersExpanded = !sectionCollapsed.folders
  const chatsExpanded = !sectionCollapsed.chats
  const recentExpanded = !sectionCollapsed.recent
  // Which kinds the Recent section lists (all / chats / folder sessions).
  // Persisted: it is a view preference, not a reading gesture. Hydrated from
  // localStorage after mount like the section collapse state.
  const [recentFilter, setRecentFilter] = useState<SidebarRecentFilter>("all")
  const changeRecentFilter = useCallback((next: SidebarRecentFilter) => {
    saveRecentFilter(next)
    setRecentFilter(next)
  }, [])
  // How many Recent rows are currently revealed. Session-only (not persisted):
  // "show me more of this list right now" is a reading gesture, not a setting —
  // and a fresh sidebar should open short again.
  const [recentLimit, setRecentLimit] = useState(RECENT_PAGE_SIZE)
  const revealMoreRecent = useCallback(
    () => setRecentLimit((n) => n + RECENT_PAGE_SIZE),
    []
  )
  // The Recent footer's own button, so the reset can hand focus to it.
  const recentMoreButtonRef = useRef<HTMLButtonElement>(null)
  // The way back out. `recentLimit` only ever grew before, so a list expanded a
  // few pages deep stayed that way for the rest of the session, pushing the
  // sections under Recent off the screen.
  const resetRecentLimit = useCallback(() => {
    // Move focus FIRST, while the right-edge icon variant is still mounted:
    // dropping the limit unmounts it (its `canReset` goes false) and would
    // otherwise leave keyboard focus on <body>, i.e. back at the top of the
    // document. The footer button always survives a reset — the reset only
    // exists when more than a page is on screen, so a remainder is guaranteed —
    // and in the reset-only variant it IS the clicked button, making this a
    // no-op. Programmatic focus after a mouse click does not raise
    // `:focus-visible`, so pointer users see no ring.
    recentMoreButtonRef.current?.focus()
    setRecentLimit(RECENT_PAGE_SIZE)
  }, [])
  // How many sessions each expanded folder shows, keyed by the folder id whose
  // body is listed. Absent key = the first page (FOLDER_PAGE_SIZE). Session-only
  // like `recentLimit`, and cleared whenever the folder header is toggled, so a
  // folder that is collapsed and re-opened starts short again.
  const [folderLimits, setFolderLimits] = useState<Record<number, number>>({})
  const revealMoreInFolder = useCallback((folderId: number) => {
    setFolderLimits((prev) => ({
      ...prev,
      [folderId]: (prev[folderId] ?? FOLDER_PAGE_SIZE) + FOLDER_PAGE_SIZE,
    }))
  }, [])
  const resetFolderLimits = useCallback((folderIds: readonly number[]) => {
    setFolderLimits((prev) => {
      if (!folderIds.some((id) => id in prev)) return prev
      const next = { ...prev }
      for (const id of folderIds) delete next[id]
      return next
    })
  }, [])
  // ── Per-conversation delegation sub-session expansion ───────────────────
  // Default COLLAPSED (unlike folders): only ids the user opened are tracked
  // and persisted. Hydrated from localStorage after mount. `childrenByParent`
  // is the lazily-fetched child cache (key absent = not fetched → renders a
  // loading row; empty array = no live children → renders nothing, self-heals
  // on the next refresh). The ref mirror lets the lazy-fetch dedupe read the
  // latest cache without re-creating its callback.
  const [conversationExpanded, setConversationExpanded] = useState<Set<number>>(
    () => new Set()
  )
  const [childrenByParent, setChildrenByParent] = useState<
    Map<number, DbConversationSummary[]>
  >(() => new Map())
  const childrenByParentRef = useRef(childrenByParent)
  childrenByParentRef.current = childrenByParent
  const childrenInFlightRef = useRef<Set<number>>(new Set())
  // In-flight parent fetches → drives the loading spinner. A placeholder empty
  // array is written into `childrenByParent` before the fetch so concurrent child
  // upserts buffer into it (closing the lost-update race); `childrenLoading` then
  // distinguishes "still fetching" from a settled-empty (stale-count) subtree.
  const [childrenLoading, setChildrenLoading] = useState<Set<number>>(
    () => new Set()
  )
  // Tombstones for soft-deleted child ids (FIFO-bounded in the sync hook) so a
  // stale fetch snapshot or out-of-order upsert can't resurrect a deleted child —
  // the child-cache analog of the context's root deletion guard.
  const deletedChildIdsRef = useRef<Set<number>>(new Set())

  // Keep the lazily-loaded sub-session cache live in real time: route child
  // upsert/status/deleted events into `childrenByParent` (roots stay with the
  // AppWorkspace context). child_count converges via backend parent re-emits.
  useSubsessionSync({ setChildrenByParent, deletedChildIdsRef })
  const [removeConfirm, setRemoveConfirm] = useState<{
    folderId: number
    folderName: string
  } | null>(null)
  // Folder the "manage conversations" dialog opens on — its initial scope; the
  // dialog itself can then widen to the workspace or point at another folder.
  const [manageFolderId, setManageFolderId] = useState<number | null>(null)
  const [cloneOpen, setCloneOpen] = useState(false)
  const [browserOpen, setBrowserOpen] = useState(false)
  // The folder group each dialog's folder lands in: set by a group heading's
  // own Clone Repository / Open Folder actions, and reset to `null` (top level,
  // where opening puts a folder anyway) by every other entry point — so each
  // opening states its own destination and none inherits a stale one.
  const [cloneTargetGroupId, setCloneTargetGroupId] = useState<number | null>(
    null
  )
  const [browserTargetGroupId, setBrowserTargetGroupId] = useState<
    number | null
  >(null)
  const [remoteManageOpen, setRemoteManageOpen] = useState(false)
  // Backs the list context menu's "Open remote workspace" submenu. Shared with
  // the status bar's quick-actions menu, which renders the same list from the
  // same loader; connections are fetched when that submenu opens, not on mount.
  const {
    desktop: remoteAvailable,
    connections: remoteConnections,
    refresh: refreshRemote,
    open: openRemote,
  } = useRemoteWorkspaceConnections()
  // Folder whose links are being managed (context menu -> Linked folders).
  const [linksFolder, setLinksFolder] = useState<FolderDetail | null>(null)
  // What is being dragged: a folder or a whole group. `null` = no drag. Widened
  // from a bare folder id when groups arrived, since a group reorders as one
  // unit (its members travel with it and never appear on the drag surface).
  const [dragging, setDragging] = useState<SidebarEntry | null>(null)
  const [reordering, setReordering] = useState(false)
  // Optimistic layout while a drag is in flight; `null` = use the store's.
  const [dragLayout, setDragLayout] = useState<SidebarLayout | null>(null)
  const pendingLayoutRef = useRef<SidebarLayout | null>(null)

  // #1379：列表空白处菜单在触屏上靠 Radix 的长按打开，但 Radix 不拦松手后
  // 浏览器补发的 click——它会落到手指下的分组标题、文件夹行上，被当成一次点按
  // （「文件夹」标题就被收起）。这里记住「这次按下期间菜单打开了」，松手后短时间
  // 内的那次 click 在捕获阶段吞掉。下一次按下就清掉，不影响后面的普通点按。
  const blankMenuPressRef = useRef<{ active: boolean; opened: boolean }>({
    active: false,
    opened: false,
  })
  const suppressClickUntilRef = useRef(0)
  const handleBlankMenuPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      suppressClickUntilRef.current = 0
      blankMenuPressRef.current = {
        active: event.pointerType !== "mouse",
        opened: false,
      }
    },
    []
  )
  const handleBlankMenuPointerEnd = useCallback(() => {
    const press = blankMenuPressRef.current
    if (press.active && press.opened) {
      suppressClickUntilRef.current = Date.now() + 800
    }
    blankMenuPressRef.current = { active: false, opened: false }
  }, [])
  // #1455：行内（会话卡片、文件夹行、分组标题）的菜单打开时也走这里，经
  // SidebarTouchMenuProvider 下发——外层不为里层的行起长按（#1378），只靠外层自己
  // 的 onOpenChange 看不到那些菜单打开。
  const notifyTouchMenuOpened = useCallback(() => {
    if (blankMenuPressRef.current.active) {
      blankMenuPressRef.current.opened = true
    }
  }, [])
  const handleBlankMenuOpenChange = useCallback(
    (open: boolean) => {
      if (open) notifyTouchMenuOpened()
    },
    [notifyTouchMenuOpened]
  )
  const handleBlankMenuClickCapture = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (Date.now() >= suppressClickUntilRef.current) return
      suppressClickUntilRef.current = 0
      event.preventDefault()
      event.stopPropagation()
    },
    []
  )

  // Floating sticky folder header. `stickyFolderId` is the ONLY new render
  // state and changes solely when the scroll crosses into a different folder —
  // never on a status event or the per-minute `now` tick — so the card/header
  // memo budget is untouched. The per-frame handoff translateY is written
  // straight to the overlay node (no re-render); see `recomputeSticky`.
  const [stickyFolderId, setStickyFolderId] = useState<number | null>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const stickyRafRef = useRef<number | null>(null)
  // Read by the imperative scroll path without re-subscribing virtua's listener.
  const draggingRef = useRef<SidebarEntry | null>(dragging)
  draggingRef.current = dragging

  // Custom pointer-based folder reorder (replaces motion `Reorder`, which can't
  // coexist with virtualization — see the perf plan). Refs are read by the
  // window pointer listeners so the public callbacks stay referentially stable
  // (the `FolderHeader` memo depends on a stable `onGripPointerDown`).
  const dragSurfaceRef = useRef<HTMLDivElement>(null)
  const dragPointerRef = useRef<{
    entry: SidebarEntry
    pointerId: number
    startX: number
    startY: number
    lastY: number
    started: boolean
  } | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const autoscrollRef = useRef<number | null>(null)
  // Snapshots read by the imperative drag listeners without re-subscribing them.
  const layoutRef = useRef<SidebarLayout>(EMPTY_SIDEBAR_LAYOUT)
  // The authoritative (drag-free) layout, kept separately from `layoutRef` so
  // the drop can reconcile against server truth rather than against its own
  // optimistic view. See `handleDragEnd`.
  const storeLayoutRef = useRef<SidebarLayout>(EMPTY_SIDEBAR_LAYOUT)
  const dragSlotsRef = useRef<DragSlot[]>([])
  const reorderingRef = useRef(false)

  useEffect(() => {
    // Hydrate from localStorage after mount to keep SSR/CSR markup consistent.

    setFolderExpanded(loadFolderExpanded())
    setFolderGroupExpanded(loadFolderGroupExpanded())
    setSectionCollapsed(loadSectionCollapsed())
    setRecentFilter(loadRecentFilter())
    setConversationExpanded(new Set(loadConversationExpanded()))
  }, [])

  // Cowork: the "Working" scope folds on its own, in memory only. Sharing the
  // stored state would let a folder folded in "Mine" hide a session that waits
  // on the user here, and folding here would rearrange "Mine" behind the
  // user's back. Read through a ref so the toggles keep their identity.
  const [workingFold, setWorkingFold] =
    useState<WorkingFold>(EMPTY_WORKING_FOLD)
  const workingRef = useRef(working)
  workingRef.current = working

  const toggleSection = useCallback((section: SidebarSectionKey) => {
    if (workingRef.current) {
      setWorkingFold((prev) => ({
        ...prev,
        sections: { ...prev.sections, [section]: !prev.sections[section] },
      }))
      return
    }
    setSectionCollapsed((prev) => {
      const next = { ...prev, [section]: !prev[section] }
      saveSectionCollapsed(next)
      return next
    })
  }, [])

  const toggleFolderGroup = useCallback((groupId: number) => {
    if (workingRef.current) {
      setWorkingFold((prev) => ({
        ...prev,
        groups: { ...prev.groups, [groupId]: !(prev.groups[groupId] ?? true) },
      }))
      return
    }
    setFolderGroupExpanded((prev) => {
      // Absent key = expanded, so the first click has to write `false`.
      const next = { ...prev, [groupId]: !(prev[groupId] ?? true) }
      saveFolderGroupExpanded(next)
      return next
    })
  }, [])

  /** Open one group (no-op when it already is), e.g. to show a folder that was
   *  just filed into it. Same object back when nothing changes, so no write. */
  const expandFolderGroup = useCallback((groupId: number) => {
    setFolderGroupExpanded((prev) => {
      if (prev[groupId] ?? true) return prev
      const next = { ...prev, [groupId]: true }
      saveFolderGroupExpanded(next)
      return next
    })
  }, [])

  /** Drive every folder group at once, for expand/collapse-all. Reads the group
   *  list imperatively so the callback stays stable across group changes. */
  const setAllGroupsCollapsed = useCallback((collapsed: boolean) => {
    setFolderGroupExpanded(() => {
      const next: Record<number, boolean> = {}
      for (const group of useAppWorkspaceStore.getState().folderGroups) {
        next[group.id] = !collapsed
      }
      saveFolderGroupExpanded(next)
      return next
    })
  }, [])

  /** Drive every top-level section header at once, for expand/collapse-all.
   *  Bails out (same object → no re-render, no write) when they already all
   *  agree, so the header button is idempotent. */
  const setAllSectionsCollapsed = useCallback((collapsed: boolean) => {
    setSectionCollapsed((prev) => {
      if (SIDEBAR_SECTION_KEYS.every((key) => Boolean(prev[key]) === collapsed))
        return prev
      const next: SidebarSectionCollapsed = { ...prev }
      for (const key of SIDEBAR_SECTION_KEYS) next[key] = collapsed
      saveSectionCollapsed(next)
      return next
    })
  }, [])

  const handleChangeFolderColor = useCallback(
    async (folderId: number, color: FolderThemeColor) => {
      try {
        await updateFolderColor(folderId, color)
        await refreshFolder(folderId)
      } catch (err) {
        const msg = toErrorMessage(err)
        toast.error(t("toasts.changeFolderColorFailed", { message: msg }))
      }
    },
    [refreshFolder, t]
  )

  const handleSetFolderAlias = useCallback(
    async (folderId: number, alias: string | null) => {
      try {
        await updateFolderAlias(folderId, alias)
        await refreshFolder(folderId)
      } catch (err) {
        const msg = toErrorMessage(err)
        toast.error(t("toasts.setFolderAliasFailed", { message: msg }))
      }
    },
    [refreshFolder, t]
  )

  const handleChangeFolderDefaultAgent = useCallback(
    async (folderId: number, agentType: AgentType | null) => {
      try {
        await updateFolderDefaultAgent(folderId, agentType)
        await refreshFolder(folderId)
      } catch (err) {
        const msg = toErrorMessage(err)
        toast.error(
          t("toasts.changeFolderDefaultAgentFailed", { message: msg })
        )
      }
    },
    [refreshFolder, t]
  )

  const handleOpenFolderInSystemExplorer = useCallback(
    (folderId: number) => {
      const folder = folderIndex.get(folderId)
      if (!folder) return
      void revealItemInDir(folder.path).catch(() => {
        toast.error(tFileTree("toasts.openDirectoryFailed"))
      })
    },
    [folderIndex, tFileTree]
  )

  const handleOpenFolderInTerminal = useCallback(
    async (folderId: number) => {
      const folder = folderIndex.get(folderId)
      if (!folder) return
      const title = tFileTree("terminalTitle", { name: folder.name })
      // 终端记到这个项目名下，不是当前项目（#787）。
      const id = await createTerminalInDirectory(
        folder.path,
        title,
        undefined,
        folderId
      )
      if (!id) {
        toast.error(tFileTree("toasts.openBuiltinTerminalFailed"))
      }
    },
    [folderIndex, createTerminalInDirectory, tFileTree]
  )

  const handleOpenFolderInCode = useCallback(
    (folderId: number) => {
      const folder = folderIndex.get(folderId)
      if (!folder) return
      void openInCode(folder.path).catch((error) => {
        toast.error(tFileTree("toasts.openInCodeFailed"), {
          description: toErrorMessage(error),
        })
      })
    },
    [folderIndex, tFileTree]
  )

  // virtua binds to the real OverlayScrollbars viewport element (surfaced via
  // the ScrollArea `onViewportRef` bridge once OS has initialized). We keep both
  // a ref (for the Virtualizer `scrollRef` prop) and a state flag so the
  // Virtualizer only mounts after the viewport exists.
  const viewportRef = useRef<HTMLElement | null>(null)
  const [viewportEl, setViewportEl] = useState<HTMLElement | null>(null)
  const handleViewportRef = useCallback((element: HTMLElement | null) => {
    viewportRef.current = element
    setViewportEl(element)
  }, [])
  const virtualizerRef = useRef<VirtualizerHandle>(null)
  const scrollToActiveRef = useRef<() => void>(() => {})
  const pendingScrollRef = useRef(false)

  // Single "now" shared by every relative time label, refreshed once a minute.
  // Threading one value through all rows (instead of each row calling
  // `Date.now()` during render) keeps `timeLabel` referentially stable within a
  // render tick, so a single status event re-renders only the affected card.
  const [now, setNow] = useState(() => Date.now())
  // 相对时间按界面语言写（中文「5分钟」）：在列表这一层读一次传下去，卡片
  // 不各自订阅语言。
  const locale = useLocale()
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(interval)
  }, [])

  // The tag filter narrows what every section DRAWS — pinned, folders, chats
  // and recent all bucket from this. It never touches the per-folder counts
  // further down (`folderTotalCounts`, `folderRunningCounts`): a folder's
  // running badge answers "is work under way in there", filter or not. With no
  // filter this is `conversations` itself, so nothing downstream changes.
  const tagFilterActive = isTagFilterActive(tagFilter)
  const shownConversations = useMemo(
    () =>
      tagFilterActive
        ? conversations.filter((c) => matchesTagFilter(c, tagFilter))
        : conversations,
    [conversations, tagFilter, tagFilterActive]
  )

  // Sessions parked on the user (the Working tab's yellow count). "Show
  // completed" off never hides one of these — see `hiddenAsCompleted`. Same
  // test as the tab (`awaitingUserFor`): a live connection's prompt, or the task engine's
  // headless merge / run waiting on the user (#167). The store hands back the
  // same map / set when nothing changed, so this stays stable between
  // unrelated events.
  const awaitingState = useAwaitingUserStore(
    useShallow((s) => ({
      bySession: s.bySession,
      byTaskConversation: s.byTaskConversation,
      byConversation: s.byConversation,
      attachedSessions: s.attachedSessions,
      byQueueEdit: s.byQueueEdit,
    }))
  )
  const isAwaiting = useCallback(
    (conv: DbConversationSummary) =>
      awaitingUserFor(awaitingState, conv.external_id, conv.id) != null,
    [awaitingState]
  )

  // Read/unread marks (jenny fork): the Recent bands, the unread badges, and
  // keeping unread completed rows in sight while "Show completed" is off
  // (upstream #1172).
  const seenState = useConversationSeenStore(
    useShallow((s) => ({
      baselineAt: s.baselineAt,
      seen: s.seen,
      markedUnread: s.markedUnread,
    }))
  )

  const isUnread = useCallback(
    (conv: DbConversationSummary) => isConversationUnread(conv, seenState),
    [seenState]
  )

  // Folder grouping source: pinned conversations are surfaced in the dedicated
  // Pinned section, and folderless chat conversations in the dedicated Chat
  // section, so exclude both here; then apply the completed filter as before.
  const folderConversations = useMemo(
    () =>
      selectFolderConversations(
        shownConversations,
        showCompleted,
        isAwaiting,
        isUnread
      ),
    [shownConversations, showCompleted, isAwaiting, isUnread]
  )

  // Pinned bucket: the FULL conversation list (ignores "Show completed" — a
  // pinned conversation stays visible regardless), sorted most-recently-pinned
  // first, with reference reuse so an unrelated status event doesn't rebuild it.
  const pinnedRef = useRef<DbConversationSummary[]>([])
  const pinned = useMemo(() => {
    const next = selectPinnedWithReuse(shownConversations, pinnedRef.current)
    pinnedRef.current = next
    return next
  }, [shownConversations])

  // Every folder currently open in the workspace (repos and their worktree
  // children alike). Depends only on `folders`, so status events never rebuild
  // it — the Recent bucket below leans on that.
  const openFolderIds = useMemo(
    () => new Set(folders.map((f) => f.id)),
    [folders]
  )

  // Cowork fork (#386): a conversation waiting on background work, or marked
  // 「?」by the server, goes first in the attention order and out of its
  // unread count (its row holds the unread dot back too). Only the waiting one
  // is in the folder's running count — no live process moves a「?」(#435).
  // The store hands back the same maps when nothing changed.
  const backgroundState = useBackgroundPendingStore(
    useShallow((s) => ({
      bySession: s.bySession,
      byConversation: s.byConversation,
    }))
  )
  const isActive = useCallback(
    (conv: DbConversationSummary) =>
      isConversationActive(backgroundState, conv),
    [backgroundState]
  )
  // Cowork fork（#650 第 11 次返工，收件箱 #716 的 P2）：只有失败排队消息的
  // 会话（消息没发出去、智能体也没在跑）排序时和在跑的一样排在前面，「最近」
  // 和文件夹里都看得到。只给排序用，不算进运行中。存的排队消息一变就重排。
  const storedQueuesVer = useSyncExternalStore(
    subscribeStoredQueues,
    storedQueuesVersion,
    storedQueuesVersion
  )
  const sortsFirst = useMemo(() => {
    void storedQueuesVer
    return withQueuedFirst(isActive, (conv) => hasStoredQueue(conv.id))
  }, [isActive, storedQueuesVer])

  // Flat "Chat" bucket: folderless chat-mode conversations, most-recently-updated
  // first, with reference reuse (so an unrelated status event doesn't rebuild it
  // and defeat the section's memo). Pinned chats live in the Pinned section.
  // #768：和「最近」、文件夹一样，在跑的、存着失败排队消息的排在最前。
  const chatConvsRef = useRef<DbConversationSummary[]>([])
  const chatConversations = useMemo(() => {
    const next = selectChatConversationsWithReuse(
      shownConversations,
      showCompleted,
      chatConvsRef.current,
      isAwaiting,
      sortsFirst,
      isUnread
    )
    chatConvsRef.current = next
    return next
  }, [shownConversations, showCompleted, isAwaiting, sortsFirst, isUnread])

  // Flat "Recent" bucket: every reachable conversation — folder-bound and chat
  // alike — most recently active first, gated on the folder still being open so
  // closing a folder also removes its sessions here. Always ordered by
  // `updated_at`, never by the sidebar's created/updated `sortMode`: "Recent"
  // means last activity, and a session created long ago but used this morning
  // belongs at the top. Reference reuse keeps an unrelated status event from
  // rebuilding it and defeating the section's card memos.
  const recentConvsRef = useRef<DbConversationSummary[]>([])
  const recentConversations = useMemo(() => {
    const next = selectRecentConversationsWithReuse(
      shownConversations,
      showCompleted,
      openFolderIds,
      recentConvsRef.current,
      recentFilter,
      isUnread,
      isAwaiting,
      sortsFirst
    )
    recentConvsRef.current = next
    return next
  }, [
    shownConversations,
    showCompleted,
    openFolderIds,
    recentFilter,
    isUnread,
    isAwaiting,
    sortsFirst,
  ])

  // Maps each open worktree child folder → its (open) root folder. A child is
  // only redirected when its parent is also open, so a worktree whose root was
  // closed/removed falls back to standing on its own (its conversations stay
  // reachable). The merge is display-only: it never rewrites `conversation.folder_id`.
  const childToParent = useMemo(() => {
    const map = new Map<number, number>()
    for (const f of folders) {
      if (f.parent_id != null && openFolderIds.has(f.parent_id)) {
        map.set(f.id, f.parent_id)
      }
    }
    return map
  }, [folders, openFolderIds])

  // The merge map used for DISPLAY (grouping, counts, theming). When "Show
  // worktrees" is on it is empty, so each worktree child keeps its own bucket /
  // count / theme and renders under its own header. The raw `childToParent`
  // above is still used to know which folders ARE worktree children (nesting
  // order, indent, grip gating). Off → identical to the historical behavior.
  const displayChildToParent = useMemo(
    () => (showWorktrees ? EMPTY_CHILD_TO_PARENT : childToParent),
    [showWorktrees, childToParent]
  )

  // #1639：每个项目下没发出去的草稿。「接着做」另开的第二份草稿只有这里能
  // 找回来（界面上没有标签栏，「新建会话」回到分组里第一份）。草稿里的字存在
  // 标签之外，切标签（activeTabId）时重读一遍：用户切走以后，刚打的字就列出来了。
  // 内容没变时沿用上一次的 Map，不让行模型白白重建。
  // #2047：留在草稿里不动、把字删光（或重新打字），标签都没变，靠订阅草稿存储
  // 的变化重读，侧栏那一行随即消失、出现。
  const draftChangeVersion = useSyncExternalStore(
    subscribeDraftChanges,
    getDraftChangeVersion,
    getDraftChangeVersion
  )
  const unsentDraftsRef = useRef<{
    key: string
    map: Map<number, UnsentDraftEntry[]>
  }>({ key: "", map: new Map() })
  const unsentDrafts = useMemo(() => {
    void activeTabId
    void draftChangeVersion
    const map = new Map<number, UnsentDraftEntry[]>()
    for (const draft of listUnsentDrafts(rawTabs)) {
      // 聊天草稿不属于任何项目。
      if (draft.isChat || draft.folderId === 0) continue
      const shownIn = displayChildToParent.get(draft.folderId) ?? draft.folderId
      const list = map.get(shownIn) ?? []
      list.push({ tabId: draft.tabId, preview: draft.preview })
      map.set(shownIn, list)
    }
    const key = JSON.stringify([...map.entries()])
    if (key === unsentDraftsRef.current.key) return unsentDraftsRef.current.map
    unsentDraftsRef.current = { key, map }
    return map
  }, [rawTabs, activeTabId, draftChangeVersion, displayChildToParent])

  // Hold the previous grouping so unchanged folders keep their bucket array
  // reference across renders (lets memoized FolderGroupItems bail out). Updating
  // the ref inside the memo factory is a deliberate cache, idempotent under
  // StrictMode's double invoke.
  const byFolderRef = useRef<Map<number, DbConversationSummary[]>>(new Map())
  const byFolder = useMemo(() => {
    const grouped = groupByFolderWithReuse(
      folderConversations,
      sortMode,
      byFolderRef.current,
      displayChildToParent,
      isUnread,
      sortsFirst
    )
    byFolderRef.current = grouped
    return grouped
  }, [
    folderConversations,
    sortMode,
    displayChildToParent,
    isUnread,
    sortsFirst,
  ])

  // Counts the unfiltered-but-non-pinned conversations per display group, so the
  // empty-hint renderer distinguishes a truly empty folder from one whose rows
  // are merely hidden by the completed filter. Pinned conversations are excluded
  // (they're not in this folder's bucket), matching `byFolder`.
  const folderTotalCounts = useMemo(() => {
    const map = new Map<number, number>()
    for (const conv of conversations) {
      if (conv.pinned_at != null) continue
      const groupId = displayChildToParent.get(conv.folder_id) ?? conv.folder_id
      map.set(groupId, (map.get(groupId) ?? 0) + 1)
    }
    return map
  }, [conversations, displayChildToParent])

  // Running (`in_progress`, or waiting on background work — Cowork fork, #386;
  // not「?」, #435) sessions per display group — what the folder header
  // badge shows. Counted off the FULL conversation list rather than `byFolder`
  // on purpose: the badge answers "is there work running in here", so neither
  // the "Show completed" filter nor a session being pinned into the Pinned
  // section should be able to hide it. Deliberately NOT a `buildRows` input, so
  // a status event never rebuilds the row model — it only changes one number on
  // one memoized header.
  const countRunningIn = useCallback(
    (list: readonly DbConversationSummary[]) => {
      const map = new Map<number, number>()
      for (const conv of list) {
        if (!countsAsRunning(backgroundState, conv)) continue
        // #2793：等你回复的会话不算「进行中」。
        if (isAwaitingRoot(awaitingState, conv)) continue
        const groupId =
          displayChildToParent.get(conv.folder_id) ?? conv.folder_id
        map.set(groupId, (map.get(groupId) ?? 0) + 1)
      }
      return map
    },
    [displayChildToParent, backgroundState, awaitingState]
  )
  const folderRunningCounts = useMemo(
    () => countRunningIn(conversations),
    [conversations, countRunningIn]
  )

  // Unread root sessions per display group (jenny fork) — same grouping and
  // full-list counting as the running badge, so collapsing a folder or
  // hiding finished sessions never hides it.
  const countUnreadIn = useCallback(
    (list: readonly DbConversationSummary[]) =>
      countUnreadByGroup(
        list.filter((c) => !holdsBackUnread(backgroundState, c)),
        seenState,
        (folderId) => displayChildToParent.get(folderId) ?? folderId
      ),
    [seenState, displayChildToParent, backgroundState]
  )
  const folderUnreadCounts = useMemo(
    () => countUnreadIn(conversations),
    [conversations, countUnreadIn]
  )

  // The REORDERABLE folders: worktree child folders are excluded (they follow
  // their parent, never reorder on their own). Hidden chat folders never reach
  // here — the backend already excludes them from the open-folder set
  // (`folder_service::list_open_folder_details`).
  const reorderableFolders = useMemo(
    () => folders.filter((f) => !childToParent.has(f.id)),
    [folders, childToParent]
  )

  // The mixed top-level shape of the Folders section: groups interleaved with
  // ungrouped folders, plus each group's members. Source of truth for both the
  // row model and the drag gesture.
  //
  // While a drag is in flight the optimistic `dragLayout` wins so siblings shift
  // live as the pointer moves — but it is still reconciled against the real
  // folder/group lists on every render, so a folder opened or closed mid-drag
  // (an automation minting a worktree, say) neither disappears nor sticks
  // around. Reconciling means re-deriving from the store and then re-applying
  // the drag's single move, rather than trusting a stale snapshot.
  const storeLayout = useMemo(
    () =>
      buildSidebarLayout({ folders: reorderableFolders, groups: folderGroups }),
    [reorderableFolders, folderGroups]
  )
  const layout = useMemo(
    () => (dragLayout ? reconcileLayout(dragLayout, storeLayout) : storeLayout),
    [storeLayout, dragLayout]
  )

  // Flat id list in render order — what `worktreeChildrenByParent` and
  // `buildRows`' folder count consume.
  const reorderableFolderIds = useMemo(() => layoutFolderIds(layout), [layout])

  // "Show worktrees" container map: repo id → its open worktree child folder ids
  // (sorted). A repo present here renders as a CONTAINER — buildRows nests its
  // own sessions (a "root" sub-group) plus each worktree beneath it, and the
  // whole subtree is gated on the container's own `folderExpanded` entry. Empty
  // when the toggle is off (every folder then renders flat). Depends only on
  // `folders` (+ the toggle), never on `conversations`, so status events don't
  // rebuild it — preserving the single-status-event re-render budget.
  const containerChildren = useMemo(
    () =>
      showWorktrees
        ? worktreeChildrenByParent(reorderableFolderIds, folders)
        : EMPTY_CONTAINER_CHILDREN,
    [showWorktrees, reorderableFolderIds, folders]
  )
  // The repo ids that are containers (have ≥1 open worktree child). Drives the
  // header render's container/plain distinction (total count, subtree toggle).
  const containerRepoIds = useMemo(
    () => new Set(containerChildren.keys()),
    [containerChildren]
  )

  // Resolve each container's HEAD so its "root" sub-group can be labeled with
  // the branch its main worktree is on. Needed because the app-wide branch poll
  // only covers the ACTIVE folder, and working inside a worktree makes the
  // worktree active, not its container — the label would otherwise read a bare
  // "root" forever. `ensureGitHead` is idempotent and de-dupes in-flight reads,
  // so this costs one request per container per session.
  //
  // One-shot, deliberately: the container is refreshed by the regular poll
  // whenever it IS the active folder, and an in-app checkout on it writes the
  // store directly (`use-switch-to-branch`). Only a branch switched from OUTSIDE
  // the app, on a container that is not active, reads stale — the same bargain
  // the tab-bar branch chips already make, and not worth a second poll loop.
  //
  // 工作树子分组也一样读一次：它的表头在没有别名（比如用户清空了别名）时靠
  // 实时分支显示「分支 [ 目录 ]」，而它不是激活 folder 时没人轮询它。
  useEffect(() => {
    for (const [repoId, worktreeIds] of containerChildren) {
      for (const id of [repoId, ...worktreeIds]) {
        const path = folderIndex.get(id)?.path
        if (path) ensureGitHead(id, path)
      }
    }
  }, [containerChildren, folderIndex, ensureGitHead])

  // Cowork: the "Working" scope. The sessions in hand, ordered so a tier keeps
  // its order (who got there first, not who spoke last). While the pointer
  // rests on the list — or keyboard focus is inside it — nothing is reordered
  // and nothing new is inserted; a session that left (accepted, deleted) still
  // goes at once. The refs are a deliberate cache across renders, idempotent
  // under StrictMode's double invoke, like `byFolderRef`.
  const workingScope = useWorkingScope()
  // Two holds, each ended by its own "leave": the pointer resting on the
  // list, and keyboard focus inside it. Either one holds the list.
  const [pointerHeld, setPointerHeld] = useState(false)
  const [focusHeld, setFocusHeld] = useState(false)
  const listHeld = pointerHeld || focusHeld
  const workingOrderRef = useRef<WorkingOrder>(EMPTY_WORKING_ORDER)
  const workingShownRef = useRef<number[]>([])
  const workingList = useMemo(() => {
    const { order, list } = reconcileWorkingOrder(
      workingOrderRef.current,
      workingScope.entries
    )
    workingOrderRef.current = order
    const shown = listHeld
      ? holdWorkingOrder(workingShownRef.current, workingScope.entries)
      : list
    workingShownRef.current = shown.map((conv) => conv.id)
    return shown
  }, [workingScope.entries, listHeld])
  const workingGroupsRef = useRef<WorkingGroups | undefined>(undefined)
  const workingGroups = useMemo(() => {
    const next = groupWorkingByFolder(
      workingList,
      displayChildToParent,
      workingGroupsRef.current
    )
    workingGroupsRef.current = next
    return next
  }, [workingList, displayChildToParent])
  // Cowork: what the header chips count. In "Mine", the folder's whole list
  // (above). In the "Working" scope, only the sessions the scope lists: it
  // does not take in what finished before it first ran, so counting the
  // folder's whole backlog put a number on the header that the rows under it
  // never added up to. Off `workingList` — the rows as drawn, a held list
  // included — not off the rendered rows, so a folded folder still counts.
  const shownRunningCounts = useMemo(
    () => (working ? countRunningIn(workingList) : folderRunningCounts),
    [working, workingList, countRunningIn, folderRunningCounts]
  )
  const shownUnreadCounts = useMemo(
    () => (working ? countUnreadIn(workingList) : folderUnreadCounts),
    [working, workingList, countUnreadIn, folderUnreadCounts]
  )
  // The hold only matters (and only re-renders the list) in the Working scope.
  const holdList = useCallback((event: React.PointerEvent) => {
    // A finger has no resting place: touch never holds the list.
    if (workingRef.current && event.pointerType !== "touch") {
      setPointerHeld(true)
    }
  }, [])
  const releaseList = useCallback(() => setPointerHeld(false), [])
  const holdListOnKeyboardFocus = useCallback(
    (event: React.FocusEvent<HTMLElement>) => {
      if (workingRef.current && isKeyboardFocusTarget(event.target)) {
        setFocusHeld(true)
      }
    },
    []
  )
  const releaseListOnBlur = useCallback((event: React.FocusEvent) => {
    // Focus moving between rows stays inside; only leaving the list releases.
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setFocusHeld(false)
    }
  }, [])
  // The holds end with the scope, and with the list: once the last row leaves
  // (accepted under the pointer), the surface the pointer rested on is gone and
  // no "leave" will ever come to release it.
  const workingListEmpty = workingList.length === 0
  useEffect(() => {
    if (!working || workingListEmpty) {
      setPointerHeld(false)
      setFocusHeld(false)
    }
  }, [working, workingListEmpty])
  // The focused row left the list (accepted from the keyboard): focus falls to
  // <body> and no blur is reported. Checked whenever the rows change, so the
  // hold does not outlive the focus that asked for it. Focus anywhere else is
  // not a reason: a row's menu is drawn outside the list.
  useEffect(() => {
    if (!focusHeld) return
    const active = document.activeElement
    if (!active || active === document.body) setFocusHeld(false)
  }, [focusHeld, workingList])

  // Cowork: a pinned session in hand whose folder is closed from the workspace
  // sits under that folder's name, after the open ones — the scope has no
  // Pinned section to put it in. The header reads off `allFolders`.
  const workingClosedFolderIds = useMemo(() => {
    const open = new Set(folders.map((f) => f.id))
    const closed: number[] = []
    for (const id of workingGroups.byFolder.keys()) {
      if (!open.has(id)) closed.push(id)
    }
    return closed.sort((a, b) => a - b)
  }, [folders, workingGroups])
  const viewFolderIds = useMemo(
    () =>
      working && workingClosedFolderIds.length > 0
        ? [...reorderableFolderIds, ...workingClosedFolderIds]
        : reorderableFolderIds,
    [working, reorderableFolderIds, workingClosedFolderIds]
  )
  const viewLayout = useMemo(
    () =>
      working && workingClosedFolderIds.length > 0
        ? {
            top: [
              ...layout.top,
              ...workingClosedFolderIds.map((id) => ({
                kind: "folder" as const,
                id,
              })),
            ],
            membersByGroup: layout.membersByGroup,
          }
        : layout,
    [working, layout, workingClosedFolderIds]
  )

  // What the rows are built from: "Mine" as stored, or the Working scope's own
  // buckets and folds.
  const viewFolderExpanded = working ? workingFold.folders : folderExpanded
  const viewRootGroupCollapsed = working
    ? workingFold.rootGroups
    : rootGroupCollapsed
  const viewGroupExpanded = working ? workingFold.groups : folderGroupExpanded

  // Flat row model for windowing — the pinned section, the folders section, and
  // every conversation live in this ONE array fed to the single Virtualizer (no
  // separate, un-virtualized pinned list). Deliberately excludes `now` (see
  // buildRows): the per-minute label tick must not rebuild rows and break the
  // card memo.
  const rows = useMemo(
    () =>
      buildRows({
        // The Working scope is always by folder, whatever "By time" says.
        sessionActivity: working ? false : sessionActivity,
        isUnread,
        isActive,
        pinned: working ? NO_CONVERSATIONS : pinned,
        pinnedExpanded,
        // Top-level (reorderable) folders drive the outer order; buildRows nests
        // each container's root sub-group + worktrees via `containerChildren`.
        orderedFolderIds: viewFolderIds,
        byFolder: working ? workingGroups.byFolder : byFolder,
        folderExpanded: viewFolderExpanded,
        folderTotalCounts,
        foldersExpanded: working
          ? !workingFold.sections.folders
          : foldersExpanded,
        chatConversations: working ? workingGroups.chats : chatConversations,
        chatsExpanded: working ? !workingFold.sections.chats : chatsExpanded,
        recentConversations,
        recentExpanded,
        showRecent: working ? false : showRecent,
        recentLimit,
        // The Working scope is short by nature: no paging.
        folderPageSize: working ? undefined : FOLDER_PAGE_SIZE,
        folderLimits,
        sectionOrder,
        conversationExpanded,
        childrenByParent,
        childrenLoading,
        containerChildren,
        rootGroupCollapsed: viewRootGroupCollapsed,
        layout: viewLayout,
        groupExpanded: viewGroupExpanded,
        hideEmptyFolders: working || tagFilterActive,
        unsentDrafts: working ? NO_UNSENT_DRAFTS : unsentDrafts,
        workingScope: working,
      }),
    [
      sessionActivity,
      isUnread,
      isActive,
      pinned,
      pinnedExpanded,
      viewFolderIds,
      byFolder,
      viewFolderExpanded,
      folderTotalCounts,
      foldersExpanded,
      chatConversations,
      chatsExpanded,
      recentConversations,
      recentExpanded,
      showRecent,
      recentLimit,
      folderLimits,
      sectionOrder,
      conversationExpanded,
      childrenByParent,
      childrenLoading,
      containerChildren,
      viewRootGroupCollapsed,
      viewLayout,
      viewGroupExpanded,
      tagFilterActive,
      unsentDrafts,
      working,
      workingGroups,
      workingFold.sections,
    ]
  )

  // Containers whose "root" row is in the list: while tabs follow the folder,
  // that row — not the container above it — wears the container's selected
  // mark.
  const rootGroupRowIds = useMemo(
    () =>
      new Set(
        rows.flatMap((row) => (row.kind === "root-group" ? [row.folderId] : []))
      ),
    [rows]
  )

  // Latest snapshots for the imperative scroll/drag code paths, refreshed every
  // render so the window listeners and scrollToActive read current values
  // without being torn down and re-subscribed.
  const rowsRef = useRef<SidebarRow[]>(rows)
  rowsRef.current = rows
  layoutRef.current = layout
  storeLayoutRef.current = storeLayout
  reorderingRef.current = reordering

  // Drop-target rows for the in-flight drag, and the surface that renders them.
  // Rebuilt from the (reconciled) layout on every render so a folder that
  // appeared or vanished mid-drag is immediately a valid / invalid target — the
  // slot array and what the user sees can never disagree, because they are the
  // same array.
  const dragSlots = useMemo<DragSlot[]>(
    () => (dragging ? buildDragSlots(layout, dragging) : []),
    [dragging, layout]
  )
  dragSlotsRef.current = dragSlots

  // Sticky-overlay lookup tables, rebuilt only when the flat rows change
  // (folder add/remove/expand, not status events). Consumed exclusively by the
  // imperative scroll handler via refs — never passed to a memoized child — so
  // they have zero effect on the card/header memo path.
  const ownerHeaderIndex = useMemo(() => buildOwnerHeaderIndex(rows), [rows])
  const headerFlatIndices = useMemo(() => folderHeaderFlatIndices(rows), [rows])
  const ownerHeaderIndexRef = useRef(ownerHeaderIndex)
  ownerHeaderIndexRef.current = ownerHeaderIndex
  const headerFlatIndicesRef = useRef(headerFlatIndices)
  headerFlatIndicesRef.current = headerFlatIndices

  useImperativeHandle(ref, () => ({
    scrollToActive() {
      scrollToActiveRef.current()
    },
    expandAll() {
      setFolderExpanded((prev) => {
        const next: Record<number, boolean> = { ...prev }
        for (const id of reorderableFolderIds) next[id] = true
        // Worktree children (containers only) are separate folder ids.
        for (const kids of containerChildren.values())
          for (const id of kids) next[id] = true
        saveFolderExpanded(next)
        return next
      })
      // Folder GROUPS are collapsible headers too — leaving one closed is
      // exactly the "the button did nothing" case this control exists to avoid.
      setAllGroupsCollapsed(false)
      // Expand every container's root sub-group too (session-only state).
      setRootGroupCollapsed((prev) => (prev.size === 0 ? prev : new Set()))
      setAllSectionsCollapsed(false)
    },
    collapseAll() {
      setFolderExpanded((prev) => {
        const next: Record<number, boolean> = { ...prev }
        for (const id of reorderableFolderIds) next[id] = false
        for (const kids of containerChildren.values())
          for (const id of kids) next[id] = false
        saveFolderExpanded(next)
        return next
      })
      setAllGroupsCollapsed(true)
      setAllSectionsCollapsed(true)
      setFolderLimits((prev) => (Object.keys(prev).length === 0 ? prev : {}))
    },
  }))

  useEffect(() => {
    scrollToActiveRef.current = () => {
      if (!selectedConversation) return
      const targetId = selectedConversation.id
      const targetAgent = selectedConversation.agentType
      if (sessionActivity) {
        const index = flatIndexOfConversation(
          rowsRef.current,
          targetId,
          targetAgent
        )
        if (index >= 0) {
          virtualizerRef.current?.scrollToIndex(index, {
            align: "center",
            smooth: true,
          })
        }
        return
      }
      const conv = conversations.find(
        (c) => c.id === targetId && c.agent_type === targetAgent
      )
      if (!conv) return
      // Each expansion step below defers the actual scroll to the next render
      // (the row only exists in the flat model once visible); this effect re-runs
      // on the expansion-state change with the rebuilt rows available via
      // rowsRef, and chains through multiple steps via pendingScrollRef.
      if (conv.pinned_at != null) {
        // Pinned conversations live in the Pinned section — gated only by that
        // section's collapse, never by any folder.
        if (!pinnedExpanded) {
          setSectionCollapsed((prev) => {
            const next = { ...prev, pinned: false }
            saveSectionCollapsed(next)
            return next
          })
          pendingScrollRef.current = true
          return
        }
      } else if (conv.kind === "chat") {
        // Chat conversations live in the flat Chat section — gated only by that
        // section's collapse, never by any folder.
        if (!chatsExpanded) {
          setSectionCollapsed((prev) => {
            const next = { ...prev, chats: false }
            saveSectionCollapsed(next)
            return next
          })
          pendingScrollRef.current = true
          return
        }
      } else {
        // A folder conversation appears only when the Folders section AND its
        // (display) folder are expanded.
        if (!foldersExpanded) {
          setSectionCollapsed((prev) => {
            const next = { ...prev, folders: false }
            saveSectionCollapsed(next)
            return next
          })
          pendingScrollRef.current = true
          return
        }
        // Under "Show worktrees" the conversation may sit inside a container's
        // subtree, which is gated top-down: the container (repo root) must be
        // expanded first, then — for the repo's OWN sessions — its root
        // sub-group. Each step defers the scroll one render (pendingScrollRef).
        if (showWorktrees) {
          const containerRepoId = childToParent.get(conv.folder_id) ?? null
          if (
            containerRepoId != null &&
            !(folderExpanded[containerRepoId] ?? true)
          ) {
            setFolderExpanded((prev) => {
              const next = { ...prev, [containerRepoId]: true }
              saveFolderExpanded(next)
              return next
            })
            pendingScrollRef.current = true
            return
          }
          // The repo's own conversation lives in the indented root sub-group.
          if (containerRepoIds.has(conv.folder_id)) {
            if (!(folderExpanded[conv.folder_id] ?? true)) {
              setFolderExpanded((prev) => {
                const next = { ...prev, [conv.folder_id]: true }
                saveFolderExpanded(next)
                return next
              })
              pendingScrollRef.current = true
              return
            }
            if (rootGroupCollapsed.has(conv.folder_id)) {
              setRootGroupCollapsed((prev) => {
                const next = new Set(prev)
                next.delete(conv.folder_id)
                return next
              })
              pendingScrollRef.current = true
              return
            }
          }
        }
        // A worktree conversation is rendered under its display group's header,
        // so the row's visibility is gated by that group's expansion. With
        // "Show worktrees" off the display group is the parent repo; on, the
        // worktree folder renders its own header, so expand the folder itself.
        const displayFolderId =
          displayChildToParent.get(conv.folder_id) ?? conv.folder_id
        if (!(folderExpanded[displayFolderId] ?? true)) {
          setFolderExpanded((prev) => {
            const next = { ...prev, [displayFolderId]: true }
            saveFolderExpanded(next)
            return next
          })
          pendingScrollRef.current = true
          return
        }
        // A folder lists its sessions a page at a time; reveal enough pages
        // for the target row to exist before scrolling to it.
        const bucketIndex = (byFolder.get(displayFolderId) ?? []).findIndex(
          (c) => c.id === targetId && c.agent_type === targetAgent
        )
        const shownCount = folderLimits[displayFolderId] ?? FOLDER_PAGE_SIZE
        if (bucketIndex >= shownCount) {
          const needed =
            Math.ceil((bucketIndex + 1) / FOLDER_PAGE_SIZE) * FOLDER_PAGE_SIZE
          setFolderLimits((prev) => ({ ...prev, [displayFolderId]: needed }))
          pendingScrollRef.current = true
          return
        }
      }
      // Off-screen virtualized rows are not in the DOM, so resolve the flat row
      // index and let virtua scroll to it.
      const index = flatIndexOfConversation(
        rowsRef.current,
        targetId,
        targetAgent
      )
      if (index < 0) return
      virtualizerRef.current?.scrollToIndex(index, {
        align: "center",
        smooth: true,
      })
    }

    if (pendingScrollRef.current) {
      pendingScrollRef.current = false
      scrollToActiveRef.current()
    }
  }, [
    sessionActivity,
    selectedConversation,
    conversations,
    folderExpanded,
    displayChildToParent,
    showWorktrees,
    childToParent,
    containerRepoIds,
    rootGroupCollapsed,
    pinnedExpanded,
    foldersExpanded,
    chatsExpanded,
    byFolder,
    folderLimits,
  ])

  // Read through a ref so `toggleFolder` keeps a stable identity (header memo).
  const containerChildrenRef = useRef(containerChildren)
  containerChildrenRef.current = containerChildren

  const toggleFolder = useCallback(
    (folderId: number) => {
      if (workingRef.current) {
        setWorkingFold((prev) => ({
          ...prev,
          folders: {
            ...prev.folders,
            [folderId]: !(prev.folders[folderId] ?? true),
          },
        }))
        return
      }
      setFolderExpanded((prev) => {
        const next = { ...prev, [folderId]: !(prev[folderId] ?? true) }
        saveFolderExpanded(next)
        return next
      })
      // Toggling a folder header folds its session list back to the first page
      // — and, for a worktree container, every sub-group it gates.
      resetFolderLimits([
        folderId,
        ...(containerChildrenRef.current.get(folderId) ?? []),
      ])
    },
    [resetFolderLimits]
  )

  // Toggle a container repo's "root" sub-group (its own sessions). Session-only,
  // so unlike `toggleFolder` there is no persistence write.
  const toggleRootGroup = useCallback(
    (repoId: number) => {
      if (workingRef.current) {
        setWorkingFold((prev) => {
          const rootGroups = new Set(prev.rootGroups)
          if (rootGroups.has(repoId)) rootGroups.delete(repoId)
          else rootGroups.add(repoId)
          return { ...prev, rootGroups }
        })
        return
      }
      setRootGroupCollapsed((prev) => {
        const next = new Set(prev)
        if (next.has(repoId)) next.delete(repoId)
        else next.add(repoId)
        return next
      })
      resetFolderLimits([repoId])
    },
    [resetFolderLimits]
  )

  // Lazily fetch a conversation's direct delegation children into the cache.
  // Deduped against both the cache and in-flight requests so a re-toggle or the
  // restore-time guard below can call it freely (idempotent, StrictMode-safe).
  const ensureChildrenLoaded = useCallback(async (id: number) => {
    if (childrenByParentRef.current.has(id)) return
    if (childrenInFlightRef.current.has(id)) return
    childrenInFlightRef.current.add(id)
    // Placeholder BEFORE the fetch: `childrenByParent` is the only routing
    // surface for live child upserts, so a concurrent upsert buffers into this
    // entry instead of being dropped, and the fetch merges them — closing the
    // lost-update race. `childrenLoading` keeps the spinner up while empty.
    setChildrenByParent((prev) => {
      if (prev.has(id)) return prev
      const next = new Map(prev)
      next.set(id, [])
      return next
    })
    setChildrenLoading((prev) => {
      if (prev.has(id)) return prev
      const next = new Set(prev)
      next.add(id)
      return next
    })
    try {
      const fetched = await listChildConversations(id)
      setChildrenByParent((prev) => {
        // Drop any child tombstoned while the fetch was in flight — a stale
        // snapshot can still contain a since-deleted child (list_children
        // queried before the soft-delete committed) — then merge the snapshot
        // with live events buffered mid-flight (events win by id) so a child
        // created after the query isn't lost.
        const tomb = deletedChildIdsRef.current
        const liveFetched =
          tomb.size > 0 ? fetched.filter((c) => !tomb.has(c.id)) : fetched
        const buffered = prev.get(id)
        const merged =
          buffered && buffered.length > 0
            ? mergeChildrenById(liveFetched, buffered)
            : liveFetched
        const next = new Map(prev)
        next.set(id, merged)
        return next
      })
    } catch {
      // Roll back the placeholder so a later toggle retries — unless live events
      // already populated it, in which case keep them.
      setChildrenByParent((prev) => {
        const cur = prev.get(id)
        if (cur && cur.length > 0) return prev
        const next = new Map(prev)
        next.delete(id)
        return next
      })
    } finally {
      childrenInFlightRef.current.delete(id)
      setChildrenLoading((prev) => {
        if (!prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }, [])

  // Toggle a conversation's sub-session subtree. Expanding kicks off a lazy
  // fetch; the Set identity changes so `rows` rebuilds, but the per-card
  // `expanded` boolean is computed per row at render (never the Set passed in),
  // so only the toggled card's prop flips and every other card memo holds.
  const toggleConversation = useCallback(
    (id: number) => {
      setConversationExpanded((prev) => {
        const next = new Set(prev)
        if (next.has(id)) {
          next.delete(id)
        } else {
          next.add(id)
          void ensureChildrenLoaded(id)
        }
        saveConversationExpanded([...next])
        return next
      })
    },
    [ensureChildrenLoaded]
  )

  // Restore-time lazy load, driven by the RENDERED rows (not the raw persisted
  // set): fetch children for every expanded parent actually visible in `rows`
  // but not yet cached. Iterating `rows` keeps this to the reachable next level —
  // a deep restored expansion re-materializes one level per pass as each level's
  // children arrive and `rows` rebuilds — instead of flooding startup with
  // requests for every persisted (possibly stale/deleted/deep) id. An effect (not
  // a render-time microtask) keeps the side effect out of render; the
  // cache/in-flight dedupe makes the repeated passes cheap and StrictMode-safe.
  useEffect(() => {
    if (loading) return
    for (const row of rows) {
      if (row.kind !== "conversation") continue
      const c = row.conversation
      if (
        c.child_count > 0 &&
        conversationExpanded.has(c.id) &&
        !childrenByParentRef.current.has(c.id) &&
        !childrenInFlightRef.current.has(c.id)
      ) {
        void ensureChildrenLoaded(c.id)
      }
    }
  }, [rows, conversationExpanded, loading, ensureChildrenLoaded])

  // ── Sticky folder header overlay ──────────────────────────────────────────
  // Resolve the folder currently scrolled through and the iOS handoff offset
  // from the live virtua geometry. Imperative + ref-only so its identity stays
  // stable (passing it to `<Virtualizer onScroll>` must not re-subscribe the
  // listener) and so it never participates in the memoized render path.
  const recomputeSticky = useCallback(() => {
    const handle = virtualizerRef.current
    const currentRows = rowsRef.current
    const headers = headerFlatIndicesRef.current
    if (
      !handle ||
      draggingRef.current !== null ||
      currentRows.length === 0 ||
      headers.length === 0
    ) {
      setStickyFolderId((prev) => (prev === null ? prev : null))
      return
    }
    const scrollOffset = handle.scrollOffset
    const topIndex = Math.max(
      0,
      Math.min(currentRows.length - 1, handle.findItemIndex(scrollOffset))
    )
    const activeHeaderIndex = ownerHeaderIndexRef.current[topIndex]
    if (activeHeaderIndex < 0) {
      setStickyFolderId((prev) => (prev === null ? prev : null))
      return
    }
    const nextHeaderIndex = nextHeaderAfter(headers, activeHeaderIndex)
    const { visible, translateY } = computeStickyState({
      scrollOffset,
      activeHeaderOffset: handle.getItemOffset(activeHeaderIndex),
      nextHeaderOffset:
        nextHeaderIndex == null ? null : handle.getItemOffset(nextHeaderIndex),
      headerHeight: handle.getItemSize(activeHeaderIndex) || 32,
    })
    if (overlayRef.current) {
      overlayRef.current.style.transform = `translateY(${translateY}px)`
    }
    const activeRow = currentRows[activeHeaderIndex]
    const nextFolderId =
      visible && activeRow.kind === "folder" ? activeRow.folderId : null
    setStickyFolderId((prev) => (prev === nextFolderId ? prev : nextFolderId))
  }, [])

  // virtua fires onScroll synchronously per scroll event; coalesce to one
  // recompute per frame and keep the DOM write frame-aligned.
  const handleVirtuaScroll = useCallback(() => {
    if (stickyRafRef.current != null) return
    stickyRafRef.current = requestAnimationFrame(() => {
      stickyRafRef.current = null
      recomputeSticky()
    })
  }, [recomputeSticky])

  // Collapse from the overlay, then bring the now-collapsed header to the top so
  // the eye lands on the folder just folded (the in-list toggle leaves you mid
  // next folder otherwise). Deferred so virtua re-measures the shorter list
  // before scrolling. Header index is unchanged by its own collapse, but we
  // re-resolve it to stay correct regardless.
  const handleOverlayToggle = useCallback(
    (folderId: number) => {
      toggleFolder(folderId)
      requestAnimationFrame(() => {
        const idx = headerIndexForFolder(rowsRef.current, folderId)
        if (idx >= 0) {
          virtualizerRef.current?.scrollToIndex(idx, {
            align: "start",
            smooth: false,
          })
        }
      })
    },
    [toggleFolder]
  )

  // Recompute on anything that shifts geometry without firing a scroll event:
  // expand/collapse, reorder, data refresh, drag start/end, viewport ready, and
  // the overlay flip itself (so the freshly-mounted overlay node gets its
  // initial transform). `useLayoutEffect` avoids a one-frame stale overlay.
  useIsomorphicLayoutEffect(() => {
    recomputeSticky()
  }, [
    rows,
    folderExpanded,
    viewportEl,
    dragging,
    stickyFolderId,
    recomputeSticky,
  ])

  useEffect(
    () => () => {
      if (stickyRafRef.current != null) {
        cancelAnimationFrame(stickyRafRef.current)
      }
    },
    []
  )

  const handleRemoveFolder = useCallback(
    (folderId: number) => {
      const name = folderIndex.get(folderId)?.name ?? String(folderId)
      setRemoveConfirm({ folderId, folderName: name })
    },
    [folderIndex]
  )

  const handleManageConversations = useCallback((folderId: number) => {
    setManageFolderId(folderId)
  }, [])

  // From a row: the folder whose header the row is listed under — its own
  // folder, or the repo a worktree session is merged into while "Show
  // worktrees" is off — so the dialog opens on the group the user is looking
  // at, like that header's own menu entry would.
  const handleManageConversationsFor = useCallback(
    (conversation: DbConversationSummary) => {
      setManageFolderId(
        displayChildToParent.get(conversation.folder_id) ??
          conversation.folder_id
      )
    },
    [displayChildToParent]
  )

  const handleManageFolderTags = useCallback((folderId: number) => {
    openConversationTagsManager({ folderId })
  }, [])

  const handleManageFolderLinks = useCallback(
    (folderId: number) => {
      const folder = allFolders.find((f) => f.id === folderId)
      if (folder) setLinksFolder(folder)
    },
    [allFolders]
  )

  const handleRemoveFolderConfirm = useCallback(async () => {
    if (!removeConfirm) return
    const { folderId, folderName } = removeConfirm
    try {
      closeTabsByFolder(folderId)
      // The project's worktree folders leave the workspace with it (#142).
      const leaving = [folderId]
      for (const f of folders) {
        if (f.parent_id === folderId) {
          closeTabsByFolder(f.id)
          leaving.push(f.id)
        }
      }
      // The confirm promises the terminals go too (#176): those opened for the
      // project or one of its worktrees. Terminals of other projects stay.
      closeTerminalsByFolder(leaving)
      await removeFolderFromWorkspace(folderId)
      toast.success(t("toasts.folderRemoved", { name: folderName }))
    } catch (e) {
      const msg = toErrorMessage(e)
      toast.error(t("toasts.removeFolderFailed", { message: msg }))
    } finally {
      setRemoveConfirm(null)
    }
  }, [
    removeConfirm,
    folders,
    closeTabsByFolder,
    closeTerminalsByFolder,
    removeFolderFromWorkspace,
    t,
  ])

  // The card already holds the full summary, so it passes `folderId` back to
  // these callbacks. That removes the `conversations` closure dependency, which
  // is what keeps these references stable across status events — the linchpin
  // for the card `memo` actually bailing out (see Phase 1 of the perf plan).
  const handleSelect = useCallback(
    (id: number, agentType: string, folderId: number) => {
      // Selecting a conversation returns to the conversation workspace if a
      // workbench route (e.g. Automations) was taking over the content region.
      openConversations()
      openTab(folderId, id, agentType as Parameters<typeof openTab>[2], false)
      // #2451：点开会话就是要接着说话，光标进它的输入框。
      requestComposerFocus(useTabStore.getState().activeTabId)
    },
    [openTab, openConversations]
  )

  const handleDoubleClick = useCallback(
    (id: number, agentType: string, folderId: number) => {
      openConversations()
      openTab(folderId, id, agentType as Parameters<typeof openTab>[2], true)
      requestComposerFocus(useTabStore.getState().activeTabId)
    },
    [openTab, openConversations]
  )

  // Cowork fork: a row action the server refused says so, and the list is
  // read again so what was changed ahead of the answer goes back. These used
  // to fail silently, as an unhandled rejection (CODEG-WEB-D: a delete that
  // failed left the row there and said nothing).
  const reportRowActionFailure = useCallback(
    (err: unknown) => {
      toast.error(
        t("manageConversations.toastOpFailed", {
          message: toErrorMessage(err),
        })
      )
      refreshConversations()
    },
    [t, refreshConversations]
  )

  const handleRename = useCallback(
    async (id: number, newTitle: string) => {
      try {
        await updateConversationTitle(id, newTitle)
      } catch (err) {
        reportRowActionFailure(err)
        return
      }
      refreshConversations()
    },
    [refreshConversations, reportRowActionFailure]
  )

  // A conversation that started in its own worktree (the composer's "start in
  // a new worktree") is usually that worktree's only tenant. Once it is gone,
  // the worktree and its branch would otherwise linger forever: offer to take
  // them along, through the same removal the branch menu uses. Everything is
  // read at event time so `handleDelete` keeps its stable deps (the card memo
  // depends on that). Non-force only — a worktree with uncommitted work is
  // pointed at the branch menu, where the force confirm lives.
  const tBranch = useTranslations("Folder.branchDropdown")
  const offerWorktreeCleanup = useCallback(
    async (folderId: number, deletedId: number) => {
      const ws = useAppWorkspaceStore.getState()
      const folder = ws.allFolders.find((f) => f.id === folderId)
      if (!folder || folder.parent_id == null) return
      const root = ws.allFolders.find((f) => f.id === folder.parent_id)
      if (!root) return
      if (
        ws.conversations.some(
          (c) => c.folder_id === folderId && c.id !== deletedId
        )
      ) {
        return
      }
      let branch: string | null
      try {
        branch = await getGitBranch(folder.path)
      } catch {
        return
      }
      if (!branch) return
      const branchName = branch
      toast(tBranch("worktreeCleanup.title", { branch: branchName }), {
        duration: 15_000,
        action: {
          label: tBranch("worktreeCleanup.action"),
          onClick: () => {
            void (async () => {
              try {
                await gitRemoveWorktree(
                  root.path,
                  branchName,
                  root.id,
                  true,
                  false
                )
                closeTabsByFolder(folderId)
                // Its terminals sit in a directory that is gone now (#176).
                closeTerminalsByFolder([folderId])
                await useAppWorkspaceStore.getState().fetchFolders()
                toast.success(
                  tBranch("worktreeCleanup.done", { branch: branchName })
                )
              } catch (err) {
                const msg = toErrorMessage(err)
                toast.error(tBranch("worktreeCleanup.failed"), {
                  description: /--force|not fully merged/i.test(msg)
                    ? tBranch("worktreeCleanup.needsForce")
                    : msg,
                })
              }
            })()
          },
        },
      })
    },
    [closeTabsByFolder, closeTerminalsByFolder, tBranch]
  )

  const handleDelete = useCallback(
    async (id: number, agentType: string, folderId: number) => {
      try {
        await deleteConversation(id)
      } catch (err) {
        // Still there: its tab stays open and no clean-up is offered.
        reportRowActionFailure(err)
        return
      }
      // No-op if no matching tab is open (the context guards on its tab ref).
      closeConversationTab(
        folderId,
        id,
        agentType as Parameters<typeof openTab>[2]
      )
      refreshConversations()
      void offerWorktreeCleanup(folderId, id)
    },
    [
      closeConversationTab,
      refreshConversations,
      offerWorktreeCleanup,
      reportRowActionFailure,
    ]
  )

  const handleStatusChange = useCallback(
    async (id: number, status: ConversationStatus) => {
      updateConversationLocal(id, { status })
      try {
        await updateConversationStatus(id, status)
        acceptIfMarkedCompleted(id, status)
      } catch (err) {
        reportRowActionFailure(err)
      }
    },
    [updateConversationLocal, reportRowActionFailure]
  )

  const handleTogglePin = useCallback(
    async (id: number, nextPinned: boolean) => {
      // Optimistic: instantly move the row into / out of the Pinned section. The
      // upsert echo (emit_conversation_upsert) reconciles the exact server
      // `pinned_at`; on failure the list is read again, which moves it back
      // (as handleStatusChange does). Stable callback — its deps never change
      // — so the card memo keeps bailing out.
      updateConversationLocal(id, {
        pinned_at: nextPinned ? new Date().toISOString() : null,
      })
      try {
        await updateConversationPinned(id, nextPinned)
      } catch (err) {
        reportRowActionFailure(err)
      }
    },
    [updateConversationLocal, reportRowActionFailure]
  )

  // "Move to folder" — the row's submenu picks the folder, this one dialog for
  // the whole list confirms it, so the card memo keeps bailing out on a stable
  // callback.
  const [moveRequest, setMoveRequest] = useState<{
    conversation: DbConversationSummary
    folderId: number
  } | null>(null)
  const handleMoveToFolder = useCallback(
    (conversation: DbConversationSummary, folderId: number) =>
      setMoveRequest({ conversation, folderId }),
    []
  )
  const moveConversationsList = useMemo(
    () => (moveRequest ? [moveRequest.conversation] : []),
    [moveRequest]
  )

  const handleNewConversation = useCallback(() => {
    // Starting a conversation returns to the conversation workspace if a
    // workbench route (e.g. Automations) was taking over the content region.
    openConversations()
    // With no active folder (all folders closed, or a cold start that recovered
    // to nothing) fall back to folderless chat mode rather than no-op — the
    // same defense the sidebar's own "New chat" row takes, so neither entry
    // point is ever a dead end.
    // #1302：新输入框晚几帧才拿到焦点，这期间打的字先接住。
    if (!activeFolder) {
      armComposerTypeahead(openChatModeTab()?.tabId)
      return
    }
    armComposerTypeahead(
      openNewConversationTab(activeFolder.id, activeFolder.path)?.tabId
    )
  }, [activeFolder, openChatModeTab, openNewConversationTab, openConversations])

  const handleNewConversationForFolder = useCallback(
    (folderId: number) => {
      const folder = folderIndex.get(folderId)
      if (!folder) return
      // Starting a conversation returns to the conversation workspace if a
      // workbench route (e.g. Automations) was taking over the content region.
      openConversations()
      armComposerTypeahead(openNewConversationTab(folderId, folder.path)?.tabId)
    },
    [folderIndex, openNewConversationTab, openConversations]
  )

  // "Import local sessions" now lives in a dedicated picker window (scan →
  // folder-grouped multi-select → batch import). The folder context-menu entry
  // anchors the picker to its own folder; sidebar refresh arrives via the
  // backend's `conversations://bulk-changed` / `folder://changed` broadcasts,
  // so no local busy state or task tracking remains here.
  const handleImportForFolder = useCallback(
    (folderId: number) => {
      const folder = folderIndex.get(folderId)
      void openImportSessionsWindow({ focusPath: folder?.path ?? null })
    },
    [folderIndex]
  )

  const handleOpenImportWindow = useCallback(() => {
    void openImportSessionsWindow()
  }, [])

  // ── Folder groups ─────────────────────────────────────────────────────────
  // Creating a group opens a small naming dialog rather than dropping an
  // "Untitled" band into the list: a group's whole job is to be labelled, and an
  // inline-rename-after-the-fact flow leaves a meaningless row behind whenever
  // the user is interrupted. `pendingGroupFolderId` carries the folder to move
  // in once created — that is the "New group…" entry inside a folder's "Move to
  // group" submenu, where creating and moving are one intent.
  const [newGroupOpen, setNewGroupOpen] = useState(false)
  const [newGroupName, setNewGroupName] = useState("")
  const [pendingGroupFolderId, setPendingGroupFolderId] = useState<
    number | null
  >(null)
  const [deleteGroupConfirm, setDeleteGroupConfirm] = useState<{
    groupId: number
    name: string
    count: number
  } | null>(null)
  const newGroupIme = useImeGuard()

  const openNewGroupDialog = useCallback(() => {
    setPendingGroupFolderId(null)
    setNewGroupName("")
    setNewGroupOpen(true)
  }, [])

  const handleNewGroupWithFolder = useCallback((folderId: number) => {
    setPendingGroupFolderId(folderId)
    setNewGroupName("")
    setNewGroupOpen(true)
  }, [])

  const handleMoveToGroup = useCallback(
    async (folderId: number, groupId: number | null) => {
      try {
        await setFolderGroupAction(folderId, groupId)
      } catch (e) {
        toast.error(
          t("toasts.moveToGroupFailed", { message: toErrorMessage(e) })
        )
      }
    },
    [setFolderGroupAction, t]
  )

  // Files a folder just opened from a group heading's own Clone Repository /
  // Open Folder actions into that group, then opens the group so the folder is
  // seen arriving. Opening always lands a NEW folder at the top level (and a
  // reopened one wherever it used to be), so this is the same append-to-group
  // move the "Move to group" menu makes, as a second step.
  const placeOpenedFolderInGroup = useCallback(
    async (folder: FolderDetail, groupId: number) => {
      const { folders: openFolders, folderGroups: groups } =
        useAppWorkspaceStore.getState()
      // Deleted while its dialog was open (here or in another window): the
      // folder simply stays where opening put it.
      if (!groups.some((g) => g.id === groupId)) return
      // A worktree whose repo is open has no row of its own — it follows its
      // repo, wherever that sits — so there is nothing to move. The reason its
      // header has no "Move to group" submenu either.
      if (
        folder.parent_id != null &&
        openFolders.some((f) => f.id === folder.parent_id)
      )
        return
      // Already a member (it was reopened, or opened again while open): moving
      // it would only shuffle it to the end of the group.
      if (folder.group_id !== groupId) {
        try {
          await setFolderGroupAction(folder.id, groupId)
        } catch (e) {
          toast.error(
            t("toasts.moveToGroupFailed", { message: toErrorMessage(e) })
          )
          return
        }
      }
      expandFolderGroup(groupId)
    },
    [setFolderGroupAction, expandFolderGroup, t]
  )

  const confirmNewGroup = useCallback(async () => {
    const name = newGroupName.trim() || t("folderGroup.defaultName")
    const folderId = pendingGroupFolderId
    setNewGroupOpen(false)
    setPendingGroupFolderId(null)
    try {
      const group = await createFolderGroup(name)
      // Created-and-move is two calls, but only the second can fail on its own;
      // an empty group left behind is visible and removable, so there is nothing
      // to unwind.
      if (folderId != null) await setFolderGroupAction(folderId, group.id)
    } catch (e) {
      toast.error(t("toasts.createGroupFailed", { message: toErrorMessage(e) }))
    }
  }, [
    newGroupName,
    pendingGroupFolderId,
    createFolderGroup,
    setFolderGroupAction,
    t,
  ])

  const handleRenameGroup = useCallback(
    async (groupId: number, name: string) => {
      try {
        await updateFolderGroup(groupId, { name })
      } catch (e) {
        toast.error(
          t("toasts.updateGroupFailed", { message: toErrorMessage(e) })
        )
      }
    },
    [updateFolderGroup, t]
  )

  const handleChangeGroupColor = useCallback(
    async (groupId: number, color: FolderThemeColor) => {
      try {
        await updateFolderGroup(groupId, { color })
      } catch (e) {
        toast.error(
          t("toasts.updateGroupFailed", { message: toErrorMessage(e) })
        )
      }
    },
    [updateFolderGroup, t]
  )

  // Deleting an EMPTY group is unambiguous and instantly redoable, so it skips
  // the dialog. A group holding folders gets one, because "delete" reads as
  // "delete the folders too" — the copy is there to say it doesn't.
  const handleDeleteGroup = useCallback(
    (groupId: number) => {
      const group = useAppWorkspaceStore
        .getState()
        .folderGroups.find((g) => g.id === groupId)
      if (!group) return
      const count = layoutRef.current.membersByGroup.get(groupId)?.length ?? 0
      if (count === 0) {
        void deleteFolderGroupAction(groupId).catch((e) => {
          toast.error(
            t("toasts.deleteGroupFailed", { message: toErrorMessage(e) })
          )
        })
        return
      }
      setDeleteGroupConfirm({ groupId, name: group.name, count })
    },
    [deleteFolderGroupAction, t]
  )

  const confirmDeleteGroup = useCallback(async () => {
    const pending = deleteGroupConfirm
    setDeleteGroupConfirm(null)
    if (!pending) return
    try {
      await deleteFolderGroupAction(pending.groupId)
    } catch (e) {
      toast.error(t("toasts.deleteGroupFailed", { message: toErrorMessage(e) }))
    }
  }, [deleteGroupConfirm, deleteFolderGroupAction, t])

  const persistLayout = useCallback(
    async (next: SidebarLayout) => {
      const entries = layoutToEntries(next)
      if (entries.length === 0) return
      setReordering(true)
      try {
        await applySidebarLayout(entries)
      } catch (e) {
        const msg = toErrorMessage(e)
        toast.error(t("toasts.applyLayoutFailed", { message: msg }))
      } finally {
        setReordering(false)
      }
    },
    [applySidebarLayout, t]
  )

  const handleReorder = useCallback((next: SidebarLayout) => {
    pendingLayoutRef.current = next
    setDragLayout(next)
  }, [])

  const handleDragEnd = useCallback(async () => {
    setDragging(null)
    const next = pendingLayoutRef.current
    pendingLayoutRef.current = null
    if (!next) {
      setDragLayout(null)
      return
    }
    try {
      // Reconcile ONE more time against the authoritative layout before
      // writing. The rendered layout is reconciled every render, but this
      // snapshot was taken at the last pointermove — and the workspace can move
      // between that move and the release (another window regrouping a folder,
      // a task closing one, an automation opening a worktree). Persisting the
      // pre-mutation view would let a drop silently overwrite a change the user
      // never saw, because `apply_sidebar_layout` is authoritative for every row
      // it names. Reconciling here keeps "what is written" equal to "what was on
      // screen" — while still carrying the user's last move, which a plain read
      // of the rendered layout could lose if no render flushed after it.
      await persistLayout(reconcileLayout(next, storeLayoutRef.current))
    } finally {
      // Clear the optimistic override once the store has absorbed the new
      // layout (or, on failure, once its rollback has restored the old one).
      setDragLayout(null)
    }
  }, [persistLayout])

  // ── Custom folder-drag gesture ────────────────────────────────────────────
  // Height of one folder header row (Tailwind `h-[2rem]`); the drag surface
  // collapses every folder to just its header so the target slot is a simple
  // `floor(pointerY / FOLDER_ROW_HEIGHT)`.
  //
  // Read off the zoom level rather than pinned at 32: the row is 2 *rem*, so it
  // is 48px at 150%, and a fixed 32 would map the pointer to a slot a third too
  // far down — a drop the gesture then persists as the new folder order.
  const FOLDER_ROW_HEIGHT = 2 * ((16 * zoomLevel) / 100)
  const DRAG_THRESHOLD_PX = 6
  const AUTOSCROLL_EDGE_PX = 28
  const AUTOSCROLL_STEP_PX = 12

  const stopAutoscroll = useCallback(() => {
    if (autoscrollRef.current != null) {
      cancelAnimationFrame(autoscrollRef.current)
      autoscrollRef.current = null
    }
  }, [])

  // Suppress exactly one trailing click after a real drag so the gesture never
  // also toggles a folder. The grip element that received `pointerdown` unmounts
  // when the drag surface takes over, so a per-element guard would be unreliable;
  // a one-shot capture listener is robust and self-cleans (the rAF drops it if
  // the browser synthesizes no click, leaving later legitimate clicks intact).
  const suppressNextClick = useCallback(() => {
    const onClick = (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener("click", onClick, { capture: true, once: true })
    requestAnimationFrame(() => {
      window.removeEventListener("click", onClick, true)
    })
  }, [])

  // Reorder the grabbed folder to the slot under the pointer (optimistically,
  // via the same `dragOrder` machinery the persisted reorder uses). Targeting is
  // intentionally gated on the collapsed drag surface existing: until it mounts,
  // the only available geometry is the *expanded* virtualized list, whose
  // scrollTop/row mix would map the pointer to a bogus far index (and clamp it
  // to the last folder). Skipping until the surface is up means a too-quick
  // release simply leaves the order untouched.
  const updateDragTarget = useCallback(
    (clientY: number) => {
      const state = dragPointerRef.current
      const surface = dragSurfaceRef.current
      if (!state || !surface) return
      const slots = dragSlotsRef.current
      // The surface's live rect already reflects scroll, so no scrollTop term.
      const slotIndex = pointerYToTargetIndex(
        clientY,
        surface.getBoundingClientRect().top,
        0,
        FOLDER_ROW_HEIGHT,
        slots.length
      )
      const slot = slots[slotIndex]
      if (!slot) return
      const current = layoutRef.current
      // Skip the no-op: without this every pointermove would allocate a fresh
      // layout object and re-render the whole surface at pointer frequency.
      const at = locateEntry(current, state.entry)
      if (
        at &&
        at.groupId === slot.target.groupId &&
        at.index === slot.target.index
      ) {
        return
      }
      handleReorder(
        applyLayoutMove(
          current,
          state.entry,
          slot.target.groupId,
          slot.target.index
        )
      )
    },
    [handleReorder, FOLDER_ROW_HEIGHT]
  )

  // While the pointer rests near a viewport edge, scroll and keep retargeting so
  // off-screen folders remain reachable as drop targets.
  const maybeAutoscroll = useCallback(
    (clientY: number) => {
      const viewport = viewportRef.current
      if (!viewport) return
      const rect = viewport.getBoundingClientRect()
      const atTop = clientY < rect.top + AUTOSCROLL_EDGE_PX
      const atBottom = clientY > rect.bottom - AUTOSCROLL_EDGE_PX
      if (!atTop && !atBottom) {
        stopAutoscroll()
        return
      }
      if (autoscrollRef.current != null) return
      const step = () => {
        const v = viewportRef.current
        const state = dragPointerRef.current
        if (!v || !state) {
          stopAutoscroll()
          return
        }
        const r = v.getBoundingClientRect()
        const dir = state.lastY < r.top + AUTOSCROLL_EDGE_PX ? -1 : 1
        v.scrollTop += dir * AUTOSCROLL_STEP_PX
        updateDragTarget(state.lastY)
        autoscrollRef.current = requestAnimationFrame(step)
      }
      autoscrollRef.current = requestAnimationFrame(step)
    },
    [stopAutoscroll, updateDragTarget]
  )

  const teardownDragListeners = useCallback(() => {
    dragCleanupRef.current?.()
    dragCleanupRef.current = null
    stopAutoscroll()
  }, [stopAutoscroll])

  const cancelDrag = useCallback(() => {
    teardownDragListeners()
    dragPointerRef.current = null
    pendingLayoutRef.current = null
    setDragging(null)
    setDragLayout(null)
  }, [teardownDragListeners])

  const finishDrag = useCallback(() => {
    teardownDragListeners()
    const state = dragPointerRef.current
    dragPointerRef.current = null
    if (state?.started) {
      // A real drag occurred → commit the optimistic order and swallow the
      // trailing click so it doesn't also toggle a folder. A pointerup that
      // never crossed the threshold falls through to the normal toggle click.
      suppressNextClick()
      void handleDragEnd()
    }
  }, [teardownDragListeners, handleDragEnd, suppressNextClick])

  const onDragPointerMove = useCallback(
    (event: PointerEvent) => {
      const state = dragPointerRef.current
      if (!state || event.pointerId !== state.pointerId) return
      state.lastY = event.clientY
      if (!state.started) {
        const moved = Math.hypot(
          event.clientX - state.startX,
          event.clientY - state.startY
        )
        if (moved < DRAG_THRESHOLD_PX) return
        state.started = true
        setDragging(state.entry)
        // Seed the optimistic layout from the current one so the drag surface
        // has something to render before the first target update lands.
        setDragLayout(layoutRef.current)
      }
      updateDragTarget(event.clientY)
      maybeAutoscroll(event.clientY)
    },
    [updateDragTarget, maybeAutoscroll]
  )

  const onDragPointerUp = useCallback(
    (event: PointerEvent) => {
      const state = dragPointerRef.current
      if (state && event.pointerId !== state.pointerId) return
      finishDrag()
    },
    [finishDrag]
  )

  // Pointer cancellation (touch interruption, browser takeover) aborts the drag
  // rather than committing a possibly-incomplete reorder.
  const onDragPointerCancel = useCallback(
    (event: PointerEvent) => {
      const state = dragPointerRef.current
      if (state && event.pointerId !== state.pointerId) return
      cancelDrag()
    },
    [cancelDrag]
  )

  const onDragKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelDrag()
    },
    [cancelDrag]
  )

  const beginEntryDrag = useCallback(
    (entry: SidebarEntry, event: React.PointerEvent) => {
      if (event.button !== 0) return
      // Cowork: no reordering from the Working scope. It lists the folders
      // of "Mine" in their order but only some of them, so a drag here would
      // move a folder past ones the user cannot see.
      if (workingRef.current) return
      if (reorderingRef.current) return
      if (dragPointerRef.current) return
      dragPointerRef.current = {
        entry,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastY: event.clientY,
        started: false,
      }
      window.addEventListener("pointermove", onDragPointerMove)
      window.addEventListener("pointerup", onDragPointerUp)
      window.addEventListener("pointercancel", onDragPointerCancel)
      window.addEventListener("keydown", onDragKeyDown)
      dragCleanupRef.current = () => {
        window.removeEventListener("pointermove", onDragPointerMove)
        window.removeEventListener("pointerup", onDragPointerUp)
        window.removeEventListener("pointercancel", onDragPointerCancel)
        window.removeEventListener("keydown", onDragKeyDown)
      }
    },
    [onDragPointerMove, onDragPointerUp, onDragPointerCancel, onDragKeyDown]
  )

  // Per-kind adapters so the memoized headers get an `(id, event)` callback with
  // a stable identity — building `{ kind, id }` inline in the JSX would allocate
  // a fresh function per render and defeat every header's memo.
  const beginFolderDrag = useCallback(
    (folderId: number, event: React.PointerEvent) => {
      beginEntryDrag({ kind: "folder", id: folderId }, event)
    },
    [beginEntryDrag]
  )
  const beginGroupDrag = useCallback(
    (groupId: number, event: React.PointerEvent) => {
      beginEntryDrag({ kind: "group", id: groupId }, event)
    },
    [beginEntryDrag]
  )

  // Safety net: drop listeners / stop autoscroll if the list unmounts mid-drag.
  useEffect(() => () => teardownDragListeners(), [teardownDragListeners])

  // One dialog everywhere: it owns directory selection *and* the follow-up
  // step that links other folders in, so the native picker can't be a separate
  // path that skips half the flow (it is still offered inside the dialog on
  // local desktop). Empty deps — both setters are stable — so the memoized
  // section header doesn't re-render on every parent render. Not group-scoped:
  // the folder lands at the top level.
  const handleOpenFolderAction = useCallback(() => {
    setBrowserTargetGroupId(null)
    setBrowserOpen(true)
  }, [])

  // Stable trigger for the Clone Repository dialog, passed to the memoized
  // Folders section header. Empty deps (both setters are stable) so the header
  // doesn't re-render on every parent render. Not group-scoped either.
  const handleOpenCloneDialog = useCallback(() => {
    setCloneTargetGroupId(null)
    setCloneOpen(true)
  }, [])

  // The same two dialogs opened from a group heading's own actions: whatever
  // folder they open is filed into that group. Stable (setters only) for the
  // memoized group headings.
  const handleOpenFolderInGroup = useCallback((groupId: number) => {
    setBrowserTargetGroupId(groupId)
    setBrowserOpen(true)
  }, [])
  const handleCloneIntoGroup = useCallback((groupId: number) => {
    setCloneTargetGroupId(groupId)
    setCloneOpen(true)
  }, [])

  // Each dialog reports every folder it opens. The target is read from this
  // render's closure, which is the one a dialog's in-flight open captured — so
  // a slow clone still lands in the group it was started from even if the
  // dialog was reopened from somewhere else before it finished.
  const handleBrowserFolderOpened = useCallback(
    (folder: FolderDetail) => {
      if (browserTargetGroupId == null) return
      void placeOpenedFolderInGroup(folder, browserTargetGroupId)
    },
    [browserTargetGroupId, placeOpenedFolderInGroup]
  )
  const handleClonedFolderOpened = useCallback(
    (folder: FolderDetail) => {
      if (cloneTargetGroupId == null) return
      void placeOpenedFolderInGroup(folder, cloneTargetGroupId)
    },
    [cloneTargetGroupId, placeOpenedFolderInGroup]
  )

  const handleProjectBoot = useCallback(() => {
    openProjectBootWindow().catch((err) => {
      console.error(
        "[SidebarConversationList] failed to open project boot:",
        err
      )
    })
  }, [])

  const showEmptyWorkspaceActions =
    foldersHydrated && folders.length === 0 && conversations.length === 0

  // A folder's chosen colour, for the header's colour picker and for the tint
  // its TITLE takes. It used to also drive a per-row `data-theme` wrapper, which
  // re-themed every conversation card under the folder (hover pill, selection,
  // the whole token set) while barely showing on the title itself — the reverse
  // of what picking a folder colour means. The tint now lands on the title text
  // and nothing else; cards always render in the app theme.
  const folderThemeColor = (folderId: number): FolderThemeColor =>
    normalizeFolderThemeColor(folderIndex.get(folderId)?.color)

  // Which group each folder belongs to, straight off the resolved layout, so it
  // agrees with what is actually rendered (including mid-drag) rather than with
  // a possibly-stale `folder.group_id`.
  const groupIdByFolder = useMemo(() => {
    const map = new Map<number, number>()
    for (const [groupId, members] of layout.membersByGroup) {
      for (const memberId of members) map.set(memberId, groupId)
    }
    return map
  }, [layout])

  // A folder inside a group is indented one level, exactly like a worktree
  // sub-group — the same `depth` machinery drives its glyph inset, connector
  // rails and its conversations' indent, so the whole subtree shifts together. A
  // worktree child inherits its repo's group, since the repo is what carries the
  // family into the group.
  const groupDepth = (folderId: number): number => {
    const familyRoot = childToParent.get(folderId) ?? folderId
    return groupIdByFolder.has(familyRoot) ? 1 : 0
  }

  // Running sessions across a container repo and all its worktrees — the count
  // shown on the container header (its own sessions live in the root sub-group,
  // so the bare per-folder number would understate the repo family).
  const containerRunningCount = (repoId: number): number => {
    let total = shownRunningCounts.get(repoId) ?? 0
    const kids = containerChildren.get(repoId)
    if (kids) {
      for (const kid of kids) total += shownRunningCounts.get(kid) ?? 0
    }
    return total
  }

  // The same number one level up: a GROUP's badge is the running sessions across
  // every folder in it. Members are always reorderable top-level folders, so
  // `containerRunningCount` is the right per-member term in both worktree modes
  // — with "Show worktrees" on it adds the worktree children (their own display
  // groups), with it off `folderRunningCounts` has already folded them in.
  //
  // Computed here at render, deliberately NOT in `buildRows`: like the folder
  // badge, a status event must move one number on one memoized header, never
  // rebuild the row model.
  const groupRunningCount = (groupId: number): number => {
    let total = 0
    for (const memberId of layout.membersByGroup.get(groupId) ?? []) {
      total += containerRunningCount(memberId)
    }
    return total
  }

  const containerUnreadCount = (repoId: number): number => {
    let total = shownUnreadCounts.get(repoId) ?? 0
    const kids = containerChildren.get(repoId)
    if (kids) {
      for (const kid of kids) total += shownUnreadCounts.get(kid) ?? 0
    }
    return total
  }

  const groupUnreadCount = (groupId: number): number => {
    let total = 0
    for (const memberId of layout.membersByGroup.get(groupId) ?? []) {
      total += containerUnreadCount(memberId)
    }
    return total
  }

  const folderHeaderElement = (
    folderId: number,
    opts: {
      dragging: boolean
      collapsed?: boolean
      grip: boolean
      onToggle?: (folderId: number) => void
      suppressed?: boolean
      /** Render as the container repo's own-sessions "root" sub-group (FolderRoot
       *  glyph, indented, session-only collapse) rather than the repo header. */
      rootGroup?: boolean
      /** Force depth 0. Used by the drag surface, where every row must be the
       *  same fixed height AND the same indent for `pointerYToTargetIndex`; the
       *  surface conveys nesting with its own explicit indent instead. */
      flat?: boolean
    }
  ) => {
    const folderEntry = folderIndex.get(folderId)
    const isRootGroup = opts.rootGroup ?? false
    // A worktree child header (only under "Show worktrees"): indented, FolderGit2
    // glyph, branch label. Keyed off `childToParent` so it matches exactly which
    // folders buildRows nests — an orphan worktree (parent closed) is neither a
    // worktree child nor a container here, so it renders as a plain top-level
    // folder, consistent with its slot.
    const isWorktree =
      !isRootGroup && showWorktrees && childToParent.has(folderId)
    // A container repo (has ≥1 open worktree): plain repo glyph but a count
    // spanning the whole family. Its own sessions render in the root sub-group.
    const isContainer =
      !isRootGroup && showWorktrees && containerRepoIds.has(folderId)
    const variant = isRootGroup ? "root" : isWorktree ? "worktree" : "repo"
    // Sub-group indent (worktree / root) stacks ON TOP of the group indent, so a
    // worktree of a grouped repo sits at depth 2. `opts.flat` zeroes both on the
    // drag surface, whose fixed-height row math needs every row at one indent.
    const depth = opts.flat
      ? 0
      : (isRootGroup || isWorktree ? 1 : 0) + groupDepth(folderId)
    const runningCount = isContainer
      ? containerRunningCount(folderId)
      : (shownRunningCounts.get(folderId) ?? 0)
    const unreadCount = isContainer
      ? containerUnreadCount(folderId)
      : (shownUnreadCounts.get(folderId) ?? 0)
    const expanded = isRootGroup
      ? !viewRootGroupCollapsed.has(folderId)
      : opts.collapsed
        ? false
        : (viewFolderExpanded[folderId] ?? true)
    // While tabs follow the folder, the row that shows a scope wears its mark:
    // a container's own is its "root" row's, and a container folded over its
    // worktrees wears theirs, their rows gone with the fold.
    const scopeShownBelow =
      isContainer && expanded && rootGroupRowIds.has(folderId)
    const foldedScopes =
      isContainer && !expanded ? containerChildren.get(folderId) : undefined
    return (
      <FolderHeader
        folderId={folderId}
        folderName={folderEntry?.name ?? String(folderId)}
        folderAlias={folderEntry?.alias ?? null}
        folderPath={folderEntry?.path ?? ""}
        runningCount={runningCount}
        unreadCount={unreadCount}
        expanded={expanded}
        themeColor={folderThemeColor(folderId)}
        appThemeColor={appThemeColor}
        currentDefaultAgent={folderEntry?.defaultAgentType ?? null}
        availableAgents={availableAgents}
        availableAgentsFresh={availableAgentsFresh}
        onToggle={
          opts.onToggle ?? (isRootGroup ? toggleRootGroup : toggleFolder)
        }
        onRemoveFromWorkspace={handleRemoveFolder}
        onNewConversation={handleNewConversationForFolder}
        onImport={hideDesktopOnly ? undefined : handleImportForFolder}
        onManageConversations={handleManageConversations}
        onManageLinks={handleManageFolderLinks}
        onManageTags={handleManageFolderTags}
        onChangeColor={handleChangeFolderColor}
        onSetAlias={handleSetFolderAlias}
        onSetDefaultAgent={handleChangeFolderDefaultAgent}
        onOpenInSystemExplorer={handleOpenFolderInSystemExplorer}
        onOpenInTerminal={handleOpenFolderInTerminal}
        onOpenInCode={handleOpenFolderInCode}
        // "Move to group" only on real, reorderable folder headers. A worktree
        // sub-group and a container's "root" sub-group follow their repo and
        // can't be grouped on their own, so they get no submenu at all rather
        // than one that silently moves something else.
        folderGroups={isRootGroup || isWorktree ? undefined : folderGroups}
        currentGroupId={groupIdByFolder.get(folderId) ?? null}
        onMoveToGroup={
          isRootGroup || isWorktree ? undefined : handleMoveToGroup
        }
        onNewGroupWithFolder={
          isRootGroup || isWorktree ? undefined : handleNewGroupWithFolder
        }
        isDragging={opts.dragging}
        onGripPointerDown={opts.grip ? beginFolderDrag : undefined}
        suppressed={opts.suppressed ?? false}
        depth={depth}
        variant={variant}
        // 工作树的实时 HEAD 在 alias 之后兜底：别名被清空（alias 存成 NULL）后，
        // 表头要回到「分支 [ 目录 ]」。folder 行的 `git_branch` 列从来不写，
        // 只读它就只剩目录名。HEAD 由下面的 ensureGitHead effect 读进来。
        worktreeBranch={
          branches.get(folderId) ?? folderEntry?.gitBranch ?? null
        }
        // The container's live HEAD (the root sub-group shares its repo's id).
        // `gitBranch` is only a fallback for shape's sake — the folder row's
        // `git_branch` column is never written by the folder flow.
        rootBranch={
          isRootGroup
            ? (branches.get(folderId) ?? folderEntry?.gitBranch ?? null)
            : null
        }
        scopeShownBelow={scopeShownBelow}
        foldedScopes={foldedScopes}
      />
    )
  }

  // #538: 第一次取会话时替代「暂无会话」「暂无最近会话」这些提示。
  const firstLoadHint = (
    <span className="relative flex items-center gap-1.5">
      <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden />
      {tCommon("loading")}
    </span>
  )

  const renderRow = (row: SidebarRow) => {
    if (row.kind === "section") {
      // Section headers are not folder-scoped, so they skip themeWrap.
      return (
        <SidebarSectionHeader
          section={row.section}
          expanded={row.expanded}
          onToggle={toggleSection}
          // The chats section gets an always-visible New-chat button (its primary
          // entry point, reachable even when empty). `openChatModeTab` is a stable
          // context callback, so the memo holds. Recent gets the same
          // affordance, but starting a conversation in the ACTIVE FOLDER — the
          // section spans folders and chats alike, and the folder is where a
          // "continue where I left off" list lands you.
          onNewChat={
            row.section === "chats"
              ? openChatModeTab
              : row.section === "recent"
                ? handleNewConversation
                : undefined
          }
          // The folders section gets two right-edge hover actions mirroring the
          // top-of-page NewFolderDropdown: Open Folder and Clone Repository.
          // Both handlers are stable, so the memo holds.
          onOpenFolder={
            row.section === "folders" ? handleOpenFolderAction : undefined
          }
          onCloneRepository={
            row.section === "folders" ? handleOpenCloneDialog : undefined
          }
          // Global "Import local sessions" entry (no folder anchor) — opens
          // the same picker window as the folder context-menu item. Stable
          // callback, so the memo holds.
          onImportSessions={
            row.section === "folders" && !hideDesktopOnly
              ? handleOpenImportWindow
              : undefined
          }
          // "New group" — the one action in this cluster that organises the
          // list rather than adding to it. Stable callback, so the memo holds.
          onNewFolderGroup={
            row.section === "folders" ? openNewGroupDialog : undefined
          }
          // Recent's kind filter (All / Chat / Folders). Stable callback, so
          // the memo holds; the value only changes when the user picks another one.
          recentFilter={row.section === "recent" ? recentFilter : undefined}
          onRecentFilterChange={
            row.section === "recent" ? changeRecentFilter : undefined
          }
          // Every section header carries a top gap: it separates "Folders" from
          // the "Pinned" section above it, and — now that a fixed New chat /
          // Search region sits above the scrolled list — gives the first section
          // (Pinned, or Folders when nothing is pinned) the same breathing room
          // below that region instead of butting right up against it.
          topGap
        />
      )
    }
    if (row.kind === "folder-group") {
      const group = folderGroups.find((g) => g.id === row.groupId)
      if (!group) return null
      return (
        <SidebarFolderGroupHeader
          groupId={row.groupId}
          name={group.name}
          runningCount={groupRunningCount(row.groupId)}
          unreadCount={groupUnreadCount(row.groupId)}
          expanded={row.expanded}
          onToggle={toggleFolderGroup}
          onRename={handleRenameGroup}
          onChangeColor={handleChangeGroupColor}
          onDelete={handleDeleteGroup}
          // The Folders heading's "add a folder" pair, filing the new folder
          // into this group. Both callbacks are stable, so the memo holds.
          onOpenFolder={handleOpenFolderInGroup}
          onCloneRepository={handleCloneIntoGroup}
          themeColor={normalizeFolderThemeColor(group.color)}
          appThemeColor={appThemeColor}
          isDragging={dragging?.kind === "group" && dragging.id === row.groupId}
          onGripPointerDown={beginGroupDrag}
        />
      )
    }
    if (row.kind === "group-empty") {
      // Folderless hint at the member indent (depth 1), so it reads as being
      // INSIDE the group rather than as another top-level row.
      return (
        <div
          className="flex h-[2rem] items-center text-[0.75rem] text-muted-foreground/70"
          style={{
            paddingLeft: `calc(var(--conv-rail-axis) + 0.875rem + ${CONV_RAIL_DEPTH_STEP})`,
          }}
        >
          <span className="truncate">{t("folderGroup.empty")}</span>
        </div>
      )
    }
    if (row.kind === "folder") {
      return folderHeaderElement(row.folderId, {
        dragging: dragging?.kind === "folder" && dragging.id === row.folderId,
        // Worktree child headers follow their parent and never reorder on
        // their own, so they are not drag initiators (no grip). Only
        // reorderable top-level repos keep the grip.
        grip: !(showWorktrees && childToParent.has(row.folderId)),
        // While this folder's sticky overlay is showing, the overlay is the
        // accessible control; make the (occluded) in-list copy inert so it is
        // not a duplicate tab stop / announcement.
        suppressed: stickyFolderId === row.folderId,
      })
    }
    if (row.kind === "root-group") {
      // A container repo's own-sessions sub-group. Shares the repo id (for its
      // bucket / count / theme) but is its own row kind with its own toggle, and
      // is never draggable (it follows the container).
      return folderHeaderElement(row.folderId, {
        dragging: false,
        grip: false,
        rootGroup: true,
      })
    }
    if (row.kind === "empty") {
      // A worktree / root sub-group's empty hint is indented one level so its
      // text lines up under the (depth-1) sub-group's sessions, matching the
      // header. A plain folder's hint stays at depth 0. Group membership adds
      // another level on top, exactly as it does for the header.
      const nested =
        showWorktrees &&
        (childToParent.has(row.folderId) || containerRepoIds.has(row.folderId))
      const depth = (nested ? 1 : 0) + groupDepth(row.folderId)
      return (
        // Full row height (h-[2rem], the fixed virtua item size) so the container
        // connector spine stays continuous THROUGH an empty sub-group ("no
        // conversations") instead of breaking at a shorter box. The ancestor rail
        // spans this row; it renders nothing at depth 0 (a plain folder has no
        // spine).
        <div
          className="relative flex h-[2rem] items-center text-[0.75rem] text-muted-foreground/70"
          style={{
            paddingLeft: `calc(var(--conv-rail-axis) + 0.875rem + ${depth} * ${CONV_RAIL_DEPTH_STEP})`,
          }}
        >
          <SubsessionAncestorRails depth={depth} />
          {initialLoading ? (
            firstLoadHint
          ) : (
            <span className="relative truncate">
              {row.totalConversationCount === 0
                ? t("emptyFolderHint")
                : t("noUnfinishedConversations")}
            </span>
          )}
        </div>
      )
    }
    if (row.kind === "chats-empty") {
      // Folderless flat hint — no themeWrap, no conversation rail; align with the
      // section header's text inset (px-[0.5rem]) rather than the folder rail.
      return (
        <div className="px-[0.5rem] py-[0.375rem] text-[0.75rem] text-muted-foreground/70">
          {initialLoading
            ? firstLoadHint
            : tagFilterActive
              ? tTags("filter.noMatches")
              : t("noChats")}
        </div>
      )
    }
    if (row.kind === "folders-empty") {
      // Empty "Folders" section hint — mirrors chats-empty (folderless, no rail,
      // aligned with the section header's text inset). The header's own hover
      // actions (Open Folder / Clone / Import) are how you add the first folder.
      // Under a tag filter it means no folder has a match, which says so.
      // Cowork (AI QA #93): those hover actions are invisible to a newcomer,
      // so the first step gets a button of its own.
      return (
        <div className="px-[0.5rem] py-[0.375rem] text-[0.75rem] text-muted-foreground/70">
          {!foldersHydrated
            ? firstLoadHint
            : tagFilterActive
              ? tTags("filter.noMatches")
              : t("noFolders")}
          {COWORK_BUILD && foldersHydrated && !tagFilterActive && (
            <Button
              variant="outline"
              size="sm"
              className="mt-1.5 flex w-full max-w-[14rem] justify-start"
              onClick={handleOpenFolderAction}
            >
              <FolderPlus className="h-3.5 w-3.5 mr-1.5" />
              {tCowork("newOrOpenProject")}
            </Button>
          )}
        </div>
      )
    }
    if (row.kind === "recent-empty") {
      // Empty "Recent" section hint — same folderless, rail-less treatment as
      // the other two. Reachable when no conversation passes Recent's gates
      // (pinned, hidden-completed and closed-folder ones stay out), or when
      // the kind filter narrows the list to nothing — the hint names the
      // filter so the user knows what to undo.
      return (
        <div className="px-[0.5rem] py-[0.375rem] text-[0.75rem] text-muted-foreground/70">
          {initialLoading
            ? firstLoadHint
            : tagFilterActive
              ? tTags("filter.noMatches")
              : recentFilter === "chats"
                ? t("noRecentChats")
                : recentFilter === "folders"
                  ? t("noRecentFolders")
                  : recentFilter === "cli"
                    ? t("noRecentCli")
                    : t("noRecent")}
        </div>
      )
    }
    if (row.kind === "recent-more") {
      // Footer of the paged Recent section — a row, not a hint: each click
      // reveals another page. Its geometry is the conversation card's, so the
      // section reads as one column — the chevron sits ON the rail axis exactly
      // where a card's agent icon does (same 0.75rem glyph in the same 0.875rem
      // box, centred on the var), and the label starts at the card's title
      // inset (`axis + 0.875rem`). Same row height and full rounding too, so
      // its hover pill is the one the rows above it use.
      //
      // Two directions live here. While pages remain, the row is "show more"
      // and the reset hides at the right edge as an icon, on the same
      // reveal-on-hover terms as the section headers' actions. Once the last
      // page is out (`remaining === 0`) buildRows keeps the row alive for the
      // reset alone, and it takes over the row: nothing is left to expand, so a
      // hover-only affordance would be the section's only exit hiding itself.
      const showMore = row.remaining > 0
      const resetLabel = t("resetRecentLimit", { count: RECENT_PAGE_SIZE })
      return (
        <div className="group/recent-more relative h-[2rem]">
          <button
            ref={recentMoreButtonRef}
            type="button"
            onClick={showMore ? revealMoreRecent : resetRecentLimit}
            className={cn(
              // Lit from the ROW (`group-hover`), not from this button's own
              // `:hover`. The reset icon is a sibling stacked on top, so with a
              // plain `hover:` the pill went out the moment the pointer crossed
              // onto it — the row read as un-hovered while the cursor was still
              // inside it. Same reason the section headers put their group on
              // the row container rather than the toggle button.
              "relative flex h-[1.9375rem] w-full items-center rounded-[0.625rem] text-left text-[0.75rem] text-muted-foreground/80 outline-none transition-colors duration-[120ms] group-hover/recent-more:bg-[var(--g-hover)] group-hover/recent-more:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              // Reserved unconditionally (not just while hovered) so revealing
              // the reset icon never reflows the label under the cursor.
              showMore && row.canReset ? "pr-[1.75rem]" : "pr-[0.25rem]"
            )}
            style={{
              paddingLeft: "calc(var(--conv-rail-axis, 0.875rem) + 0.875rem)",
            }}
          >
            <span
              aria-hidden
              className="pointer-events-none absolute top-1/2 flex items-center justify-center"
              style={{
                left: "var(--conv-rail-axis, 0.875rem)",
                width: "0.875rem",
                height: "0.875rem",
                transform: "translate(-50%, -50%)",
              }}
            >
              {showMore ? (
                <ChevronDown className="h-[0.75rem] w-[0.75rem]" />
              ) : (
                <ChevronsUp className="h-[0.75rem] w-[0.75rem]" />
              )}
            </span>
            <span className="truncate">
              {showMore
                ? t("showMoreRecent", { count: row.remaining })
                : resetLabel}
            </span>
          </button>
          {showMore && row.canReset && (
            // A SIBLING of the row button, never a child: buttons cannot nest.
            // Being a sibling is also why the row's pill has to be driven from
            // the group above — `:hover` only walks ancestors, and this button
            // is not one, so the pill would blink off under the cursor.
            // Geometry copied from the section headers' right-edge actions
            // (`sidebar-section-header.tsx`) so every right-edge affordance in
            // the sidebar lands on the same axis and reads as one family.
            <button
              type="button"
              onClick={resetRecentLimit}
              title={resetLabel}
              aria-label={resetLabel}
              className="absolute top-1/2 right-[0.375rem] flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-end rounded-[0.375rem] text-muted-foreground/90 opacity-0 outline-none transition-[color,opacity] duration-150 group-hover/recent-more:opacity-100 hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [@media(hover:none)]:opacity-100"
            >
              <ChevronsUp className="h-[0.875rem] w-[0.875rem]" />
            </button>
          )}
        </div>
      )
    }
    if (row.kind === "folder-more") {
      // Paging footer of one folder's session list. Same geometry as the
      // Recent footer, shifted by the folder's nesting depth so the chevron
      // sits on the session cards' rail axis.
      const axis = `calc(var(--conv-rail-axis, 0.875rem) + ${row.depth} * ${CONV_RAIL_DEPTH_STEP})`
      return (
        <div className="relative h-[2rem]">
          <SubsessionAncestorRails depth={row.depth} />
          <button
            type="button"
            data-folder-show-more={row.folderId}
            onClick={() => revealMoreInFolder(row.folderId)}
            className="relative flex h-[1.9375rem] w-full items-center rounded-[0.625rem] pr-[0.25rem] text-left text-[0.75rem] text-muted-foreground/80 outline-none transition-colors duration-[120ms] hover:bg-[var(--g-hover)] hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            style={{ paddingLeft: `calc(${axis} + 0.875rem)` }}
          >
            <span
              aria-hidden
              className="pointer-events-none absolute top-1/2 flex items-center justify-center"
              style={{
                left: axis,
                width: "0.875rem",
                height: "0.875rem",
                transform: "translate(-50%, -50%)",
              }}
            >
              <ChevronDown className="h-[0.75rem] w-[0.75rem]" />
            </span>
            <span className="truncate">
              {t("showMoreInFolder", {
                count: Math.min(FOLDER_PAGE_SIZE, row.remaining),
                remaining: row.remaining,
              })}
            </span>
          </button>
        </div>
      )
    }
    if (row.kind === "unsent-draft") {
      // #1639：没发出去的草稿，和会话卡片同样的缩进；点了打开那个草稿标签。
      const axis = `calc(var(--conv-rail-axis, 0.875rem) + ${row.depth} * ${CONV_RAIL_DEPTH_STEP})`
      const selected = row.tabId === activeTabId
      return (
        <div className="relative h-[2rem]">
          <SubsessionAncestorRails depth={row.depth} />
          <button
            type="button"
            data-unsent-draft={row.tabId}
            aria-current={selected ? "true" : undefined}
            title={
              row.preview
                ? `${t("unsentDraft")}: ${row.preview}`
                : t("unsentDraft")
            }
            onClick={() => {
              switchTab(row.tabId)
              openConversations()
            }}
            className={cn(
              "relative flex h-[1.9375rem] w-full items-center gap-1.5 rounded-[0.625rem] pr-[0.25rem] text-left text-[0.8125rem] outline-none transition-colors duration-[120ms] hover:bg-[var(--g-hover)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              selected
                ? "bg-[var(--g-hover)] text-sidebar-foreground"
                : "text-sidebar-foreground/80"
            )}
            style={{ paddingLeft: `calc(${axis} + 0.875rem)` }}
          >
            <span
              aria-hidden
              className="pointer-events-none absolute top-1/2 flex items-center justify-center text-muted-foreground"
              style={{
                left: axis,
                width: "0.875rem",
                height: "0.875rem",
                transform: "translate(-50%, -50%)",
              }}
            >
              <PenLine className="h-[0.75rem] w-[0.75rem]" />
            </span>
            <span className="shrink-0 text-[0.6875rem] text-muted-foreground">
              {t("unsentDraft")}
            </span>
            {row.preview ? (
              <span className="min-w-0 truncate">{row.preview}</span>
            ) : null}
          </button>
        </div>
      )
    }
    if (row.kind === "subsession-loading") {
      // Transient spinner at the child indent while children are fetched. The
      // left inset matches a depth-`row.depth` card's text start: rail axis
      // (0.875rem + depth·CONV_RAIL_DEPTH_STEP) plus the button's extra 0.875rem.
      // Ancestor guide rails keep each parent's vertical line continuous through
      // this placeholder; the content is lifted (relative) above the z-0 rails.
      return (
        <div
          className="relative py-[0.375rem] text-[0.75rem] text-muted-foreground/70"
          style={{
            paddingLeft: `calc(0.875rem + ${row.depth} * ${CONV_RAIL_DEPTH_STEP} + 0.875rem)`,
          }}
        >
          <SubsessionAncestorRails depth={row.depth} />
          <span className="relative flex items-center gap-1.5">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden />
            {t("loadingSubsessions")}
          </span>
        </div>
      )
    }
    const conv = row.conversation
    // No folder tint reaches this row: a card always renders in the app theme,
    // whichever colour its folder carries. The colour is a label for the FOLDER,
    // not a skin for the sessions inside it.
    return (
      <SidebarConversationCard
        conversation={conv}
        isSelected={
          selectedConversation?.agentType === conv.agent_type &&
          selectedConversation?.id === conv.id
        }
        isOpenInTab={openTabKeys.has(`${conv.agent_type}:${conv.id}`)}
        // Cowork fork (#1557): every row, sub-sessions included, reads its
        // last activity whatever the sort mode, so a conversation's label
        // agrees between its folder and Recent.
        timeLabel={formatRelative(
          sessionActivity ? conv.updated_at : conversationRowTimestamp(row),
          now,
          locale
        )}
        inWorkingScope={working}
        onSelect={handleSelect}
        onDoubleClick={handleDoubleClick}
        onRename={handleRename}
        onDelete={handleDelete}
        onStatusChange={handleStatusChange}
        onNewConversation={handleNewConversationForFolder}
        onTogglePin={handleTogglePin}
        onMoveToFolder={handleMoveToFolder}
        onManageConversations={handleManageConversationsFor}
        depth={row.depth}
        hasChildren={conv.child_count > 0}
        expanded={conversationExpanded.has(conv.id)}
        onToggleExpand={toggleConversation}
      />
    )
  }

  // Keys must be unique across the WHOLE flat array, and the Recent section
  // deliberately re-lists conversations that also appear under their folder or
  // in Chat — so every row a Recent parent can produce carries a `recent-`
  // prefix to stay distinct from its canonical twin.
  const rowKey = (row: SidebarRow): string => {
    if (row.kind === "section") return `section-${row.section}`
    if (row.kind === "folder-group") return `foldergroup-${row.groupId}`
    if (row.kind === "group-empty") return `groupempty-${row.groupId}`
    if (row.kind === "folder") return `folder-${row.folderId}`
    if (row.kind === "root-group") return `rootgroup-${row.folderId}`
    if (row.kind === "empty") return `empty-${row.folderId}`
    if (row.kind === "chats-empty") return "chats-empty"
    if (row.kind === "folders-empty") return "folders-empty"
    if (row.kind === "recent-empty") return "recent-empty"
    if (row.kind === "recent-more") return "recent-more"
    if (row.kind === "folder-more") return `foldermore-${row.folderId}`
    if (row.kind === "unsent-draft") return `draft-${row.tabId}`
    const prefix = row.recent ? "recent-" : ""
    if (row.kind === "subsession-loading") {
      return `${prefix}subloading-${row.parentId}`
    }
    return `${prefix}conv-${row.conversation.agent_type}-${row.conversation.id}`
  }

  const content = (
    <div className="relative flex flex-col flex-1 min-h-0">
      {staleListError && (
        // #2161：拉列表失败（多半是断网）但手上有上次的列表：列表照常显示、
        // 能点开，上面只加一行小字和「重试」。失败那一刻仍只给按钮、不定时
        // 重试（#439）；连接恢复时由 AppWorkspaceProvider 自动重拉一次。
        <div
          data-sidebar-stale-list=""
          className="flex shrink-0 items-center gap-1.5 px-3 pb-1 text-xs text-muted-foreground"
        >
          <span className="min-w-0 flex-1 truncate" title={error ?? undefined}>
            {t("staleListNotice")}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="h-5 shrink-0 gap-1 px-1.5 text-xs"
            disabled={refreshing}
            onClick={() => void refreshConversations()}
          >
            {refreshing ? (
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            ) : (
              <RotateCw className="size-3" aria-hidden="true" />
            )}
            {t("retry")}
          </Button>
        </div>
      )}

      {/* ACanvasHERE/dodoer#2438：后台刷新不再弹悬浮转圈挡住按钮；占位条只在
          第一次加载、手上一个项目和对话都没有时出。有项目时照常显示项目（#538）。 */}
      {initialLoading && folders.length === 0 && conversations.length === 0 ? (
        <div className="px-3 space-y-1.5 overflow-hidden">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-14 w-full rounded-md" />
          ))}
        </div>
      ) : error && !staleListError ? (
        // 列表没加载出来、手上一条都没有：说清楚、给「重试」（#439，定的是只给
        // 按钮、不自动重试；限流的照旧由 store 每 5 秒自己重试），点了不用刷新整页。
        <div
          role="alert"
          className="flex-1 flex flex-col items-center justify-center gap-2 px-3 text-center"
        >
          <p className="text-xs font-medium text-destructive">
            {t("loadFailed")}
          </p>
          <p className="max-w-full break-words text-xs text-muted-foreground">
            {error}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5"
            disabled={refreshing}
            onClick={() => void refreshConversations()}
          >
            {refreshing ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RotateCw className="size-3.5" aria-hidden="true" />
            )}
            {t("retry")}
          </Button>
        </div>
      ) : foldersError ? (
        // 项目列表没取到（#540）：不能落到下面的新员工空态，那看起来像项目
        // 全被删了。说清楚、给「重试」，点了只重取项目列表。
        <div
          role="alert"
          className="flex-1 flex flex-col items-center justify-center gap-2 px-3 text-center"
        >
          <p className="text-xs font-medium text-destructive">
            {t("foldersLoadFailed")}
          </p>
          <p className="max-w-full break-words text-xs text-muted-foreground">
            {foldersError}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5"
            disabled={foldersLoading}
            onClick={() => void fetchFolders()}
          >
            {foldersLoading ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RotateCw className="size-3.5" aria-hidden="true" />
            )}
            {t("retry")}
          </Button>
        </div>
      ) : working && rows.length === 0 && !initialLoading ? (
        // Cowork: nothing in hand. Say when a session shows up here, so an
        // empty scope does not read as "my sessions are gone".
        <div
          data-working-empty=""
          className="flex flex-1 flex-col items-center justify-center gap-1.5 px-5 text-center"
        >
          <p className="text-xs font-medium text-sidebar-foreground">
            {t("workingEmptyTitle")}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("workingEmptyHint")}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("workingEmptyManualHint")}
          </p>
        </div>
      ) : showEmptyWorkspaceActions ? (
        <div className="flex-1 flex flex-col items-center justify-center px-3 gap-2">
          {/* Cowork (AI QA #93): the same dialog, named for what a newcomer
              wants — in portal mode it leads with the "new project" form. */}
          <Button
            variant={COWORK_BUILD ? "default" : "outline"}
            size="sm"
            className="w-full max-w-[14rem] justify-start"
            onClick={handleOpenFolderAction}
          >
            {COWORK_BUILD ? (
              <FolderPlus className="h-3.5 w-3.5 mr-1.5" />
            ) : (
              <FolderOpenDot className="h-3.5 w-3.5 mr-1.5" />
            )}
            {COWORK_BUILD
              ? tCowork("newOrOpenProject")
              : tFolderDropdown("openFolder")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="w-full max-w-[14rem] justify-start"
            onClick={handleOpenCloneDialog}
          >
            <FolderGit2 className="h-3.5 w-3.5 mr-1.5" />
            {tFolderDropdown("cloneRepository")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="w-full max-w-[14rem] justify-start"
            onClick={handleProjectBoot}
          >
            <Rocket className="h-3.5 w-3.5 mr-1.5" />
            {tFolderDropdown("projectBoot")}
          </Button>
          {!hideDesktopOnly && (
            <Button
              variant="outline"
              size="sm"
              className="w-full max-w-[14rem] justify-start"
              onClick={handleOpenImportWindow}
            >
              <Download className="h-3.5 w-3.5 mr-1.5" />
              {t("importLocalSessions")}
            </Button>
          )}
        </div>
      ) : (
        <ContextMenu onOpenChange={handleBlankMenuOpenChange}>
          <ContextMenuTrigger asChild>
            <div
              className={cn(
                "flex-1 min-h-0 relative",
                // Cowork: folders cannot be reordered from the Working scope
                // (see `beginEntryDrag`), so their headers show no grab hand.
                working && "[&_.cursor-grab]:cursor-default"
              )}
              data-sidebar-list-surface=""
              onPointerEnter={holdList}
              onPointerLeave={releaseList}
              onFocus={holdListOnKeyboardFocus}
              onBlur={releaseListOnBlur}
              onPointerDown={suppressOuterLongPressInsideRowMenu}
              onPointerDownCapture={handleBlankMenuPointerDown}
              onPointerUpCapture={handleBlankMenuPointerEnd}
              onPointerCancelCapture={handleBlankMenuPointerEnd}
              onClickCapture={handleBlankMenuClickCapture}
            >
              <ScrollArea
                onViewportRef={handleViewportRef}
                className={cn(
                  "h-full min-h-0 px-1.5 pb-1.5",
                  "[overflow-anchor:none]",
                  "[--conv-rail-axis:0.875rem]"
                )}
              >
                {dragging !== null ? (
                  // Drag surface: one fixed-height row per DROP TARGET, so any
                  // target (even one virtualized off-screen, or inside a group
                  // that is collapsed in the real list) is reachable and the
                  // `pointerYToTargetIndex` row math stays a plain divide.
                  // Worktree children never appear — they aren't independently
                  // reorderable, and an extra row would shift every slot below
                  // it. Non-virtualized: folder counts are small.
                  //
                  // Every row is rendered at depth 0 (`flat`) and nesting is
                  // shown with an explicit padding step instead, because the
                  // depth machinery also drives connector rails that would
                  // dangle off the collapsed surface.
                  <div ref={dragSurfaceRef} className="flex flex-col">
                    {dragSlots.map((slot, index) => {
                      if (slot.render.kind === "ungroup") {
                        return (
                          <div
                            key="ungroup"
                            className={cn(
                              "flex h-[2rem] items-center rounded-full",
                              "border border-dashed border-sidebar-border",
                              "px-[0.75rem] text-[0.75rem] text-muted-foreground/80"
                            )}
                          >
                            <span className="truncate">
                              {t("folderGroup.dropToUngroup")}
                            </span>
                          </div>
                        )
                      }
                      if (slot.render.kind === "group") {
                        const groupId = slot.render.id
                        const group = folderGroups.find((g) => g.id === groupId)
                        // The slot array and this surface must stay
                        // row-for-row aligned — `pointerYToTargetIndex` is a
                        // plain divide, so a slot that renders NOTHING would
                        // silently shift every target below it by one row.
                        // `layout` only ever names live groups, so this is
                        // unreachable; it holds the row rather than vanishing
                        // so the invariant is true by construction.
                        if (!group)
                          return (
                            <div key={`g-${groupId}`} className="h-[2rem]" />
                          )
                        return (
                          <div key={`g-${groupId}`}>
                            <SidebarFolderGroupHeader
                              presentation
                              groupId={groupId}
                              name={group.name}
                              runningCount={groupRunningCount(groupId)}
                              unreadCount={groupUnreadCount(groupId)}
                              expanded={false}
                              themeColor={normalizeFolderThemeColor(
                                group.color
                              )}
                              appThemeColor={appThemeColor}
                              isDragging={
                                dragging.kind === "group" &&
                                dragging.id === groupId
                              }
                            />
                          </div>
                        )
                      }
                      const { id: folderId, depth } = slot.render
                      return (
                        <div
                          key={`f-${folderId}-${index}`}
                          style={
                            depth > 0
                              ? { paddingLeft: CONV_RAIL_DEPTH_STEP }
                              : undefined
                          }
                        >
                          {folderHeaderElement(folderId, {
                            dragging:
                              dragging.kind === "folder" &&
                              dragging.id === folderId,
                            collapsed: true,
                            grip: false,
                            flat: true,
                          })}
                        </div>
                      )
                    })}
                  </div>
                ) : viewportEl ? (
                  <Virtualizer
                    ref={virtualizerRef}
                    scrollRef={viewportRef}
                    data={rows}
                    itemSize={32}
                    bufferSize={400}
                    onScroll={handleVirtuaScroll}
                  >
                    {(row: SidebarRow) => (
                      <div key={rowKey(row)}>{renderRow(row)}</div>
                    )}
                  </Virtualizer>
                ) : (
                  <div className="flex flex-col gap-1.5 pt-1">
                    {Array.from({ length: 8 }).map((_, i) => (
                      <Skeleton
                        key={i}
                        className="h-[2rem] w-full rounded-md"
                      />
                    ))}
                  </div>
                )}
              </ScrollArea>
              {/*
                Floating sticky folder header. Rendered AFTER ScrollArea so any
                `[data-folder-id]` lookup still resolves the real in-list header
                first (the real one stays mounted within virtua's buffer while
                this overlay also shows). It is a real, accessible control: once
                scrolled past, the in-list header is unmounted by virtua, so the
                overlay is the keyboard/AT path to toggle/act on that folder.
                `grip:false` — reordering is driven from the in-list header,
                whose geometry the custom drag gesture relies on. `bg-sidebar`
                is what occludes the rows scrolling beneath it — plain app-theme
                sidebar, exactly the colour those rows are painted on.
              */}
              {stickyFolderId !== null && (
                <div
                  ref={overlayRef}
                  className={cn(
                    "pointer-events-none absolute left-0 right-0 top-0 z-10",
                    "px-1.5 [--conv-rail-axis:0.875rem]"
                  )}
                  style={{ willChange: "transform" }}
                >
                  <div className="pointer-events-auto bg-sidebar lg-occlude">
                    {folderHeaderElement(stickyFolderId, {
                      dragging: false,
                      grip: false,
                      onToggle: handleOverlayToggle,
                    })}
                  </div>
                </div>
              )}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem
              onSelect={handleNewConversation}
              disabled={!activeFolder}
            >
              <SquarePen className="h-4 w-4" />
              {t("newConversation")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={handleOpenFolderAction}>
              <FolderOpenDot className="h-4 w-4" />
              {tFolderDropdown("openFolder")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={handleOpenCloneDialog}>
              <FolderGit2 className="h-4 w-4" />
              {tFolderDropdown("cloneRepository")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={handleProjectBoot}>
              <Rocket className="h-4 w-4" />
              {tFolderDropdown("projectBoot")}
            </ContextMenuItem>
            {/* The trigger wraps the whole scroll area, so this is also the menu
                a right-click on the "Folders" heading (or on empty space below
                the list) opens — the same entry point as the heading's
                hover-revealed button, reachable without aiming at a 24px
                target. */}
            <ContextMenuItem onSelect={openNewGroupDialog}>
              <LayersPlus className="h-4 w-4" />
              {t("folderGroup.newGroup")}
            </ContextMenuItem>
            {!hideDesktopOnly && (
              <ContextMenuItem onSelect={handleOpenImportWindow}>
                <Download className="h-4 w-4" />
                {t("importLocalSessions")}
              </ContextMenuItem>
            )}
            {/* Trailing entry, desktop-only: opening a remote workspace spawns
                another window bound to a different server, which a web client
                can't do. This is where the picker moved to when the fixed
                top-left chrome handed its slot to Search — the status bar's
                quick-actions menu carries the same submenu. Its own group: the
                rows above all act on THIS machine's workspace, while this one
                leaves for another host. The rule lives inside the guard so web
                builds don't render a divider with nothing under it. */}
            {remoteAvailable && (
              <>
                <ContextMenuSeparator />
                <ContextMenuSub
                  onOpenChange={(open) => open && void refreshRemote()}
                >
                  <ContextMenuSubTrigger>
                    <MonitorCloud className="h-4 w-4" />
                    {tRemote("openRemoteWorkspace")}
                  </ContextMenuSubTrigger>
                  {/* The shared sub-content is `overflow-hidden` with no height
                      cap, so a long connection list would strand its tail — the
                      manage row included — offscreen. Bound and scroll it. */}
                  <ContextMenuSubContent className="max-h-(--radix-context-menu-content-available-height) w-72 overflow-x-hidden overflow-y-auto">
                    {remoteConnections.length === 0 ? (
                      <div className="px-3 py-2 text-sm text-muted-foreground">
                        {tRemote("empty")}
                      </div>
                    ) : (
                      remoteConnections.map((connection) => (
                        <ContextMenuItem
                          key={connection.id}
                          onSelect={() => openRemote(connection.id)}
                        >
                          <MonitorCloud className="h-4 w-4" />
                          <span className="min-w-0">
                            <span className="block truncate">
                              {connection.name}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {connection.base_url}
                            </span>
                          </span>
                        </ContextMenuItem>
                      ))
                    )}
                    <ContextMenuSeparator />
                    <ContextMenuItem onSelect={() => setRemoteManageOpen(true)}>
                      <Settings className="h-4 w-4" />
                      {tRemote("manage")}
                    </ContextMenuItem>
                  </ContextMenuSubContent>
                </ContextMenuSub>
              </>
            )}
          </ContextMenuContent>
        </ContextMenu>
      )}

      <MoveConversationDialog
        open={moveRequest !== null}
        onOpenChange={(open) => !open && setMoveRequest(null)}
        conversations={moveConversationsList}
        targetFolderId={moveRequest?.folderId ?? null}
      />

      <AlertDialog
        open={removeConfirm !== null}
        onOpenChange={(open) => !open && setRemoveConfirm(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("removeFolderConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("removeFolderConfirmDescription", {
                name: removeConfirm?.folderName ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleRemoveFolderConfirm}>
              {tCommon("confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Naming a group up front, rather than dropping an "Untitled" band into
          the list and relying on a follow-up rename that an interrupted user
          never performs. Doubles as the "New group…" step inside a folder's
          "Move to group" submenu — `pendingGroupFolderId` is what makes the two
          one gesture. */}
      <Dialog open={newGroupOpen} onOpenChange={setNewGroupOpen}>
        <DialogContent className="sm:max-w-[24rem]">
          <DialogHeader>
            <DialogTitle>{t("folderGroup.newGroupTitle")}</DialogTitle>
          </DialogHeader>
          <Input
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            {...newGroupIme.props}
            onKeyDown={(e) => {
              // Never commit mid-composition: an IME's candidate-selection
              // Enter would otherwise create a group named half a word.
              if (newGroupIme.isComposing(e)) return
              if (e.key === "Enter") void confirmNewGroup()
            }}
            placeholder={t("folderGroup.namePlaceholder")}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewGroupOpen(false)}>
              {tCommon("cancel")}
            </Button>
            <Button onClick={() => void confirmNewGroup()}>
              {tCommon("create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Shown only for a NON-empty group (see `handleDeleteGroup`). The copy's
          job is to say the folders survive — "delete group" otherwise reads as
          "delete the folders in it". */}
      <AlertDialog
        open={deleteGroupConfirm !== null}
        onOpenChange={(open) => !open && setDeleteGroupConfirm(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("folderGroup.deleteConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("folderGroup.deleteConfirmDescription", {
                name: deleteGroupConfirm?.name ?? "",
                count: deleteGroupConfirm?.count ?? 0,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmDeleteGroup()}>
              {tCommon("confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {manageFolderId != null && (
        <ConversationManageDialog
          open
          onOpenChange={(o) => !o && setManageFolderId(null)}
          folderId={manageFolderId}
        />
      )}

      <CloneDialog
        open={cloneOpen}
        onOpenChange={setCloneOpen}
        onFolderOpened={handleClonedFolderOpened}
      />
      <WorkspaceFolderDialog
        open={browserOpen}
        onOpenChange={setBrowserOpen}
        onFolderOpened={handleBrowserFolderOpened}
      />
      {/* Sibling of the context menu, never a child of it: the menu unmounts
          its content on close, which would take a nested dialog with it. Mounted
          only where its submenu exists, so web builds don't carry a dialog
          nothing can open. */}
      {remoteAvailable && (
        <RemoteWorkspaceManageDialog
          open={remoteManageOpen}
          onOpenChange={setRemoteManageOpen}
          onChanged={refreshRemote}
        />
      )}
      {linksFolder && (
        <WorkspaceFolderDialog
          open
          onOpenChange={(o) => !o && setLinksFolder(null)}
          folder={linksFolder}
        />
      )}
    </div>
  )
  // #1455：行内菜单经这里告诉外层「这次触屏按下期间有菜单打开了」。
  return (
    <SidebarTouchMenuProvider value={notifyTouchMenuOpened}>
      {content}
    </SidebarTouchMenuProvider>
  )
}
