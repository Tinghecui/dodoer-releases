"use client"

import { useMemo } from "react"
import { Bell } from "lucide-react"
import { useTranslations } from "next-intl"
import { useShallow } from "zustand/react/shallow"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  isAwaitingRoot,
  useAwaitingUserStore,
} from "@/stores/awaiting-user-store"
import {
  countsAsRunning,
  holdsBackUnread,
  useBackgroundPendingStore,
} from "@/stores/background-pending-store"
import {
  countUnreadByGroup,
  useConversationSeenStore,
} from "@/stores/conversation-seen-store"
import { Button } from "@/components/ui/button"
import {
  AwaitingCountBadge,
  RunningCountBadge,
  UnreadCountBadge,
} from "./sidebar-unread-badge"

export function SidebarBell({
  pressed,
  onClick,
}: {
  pressed: boolean
  onClick: () => void
}) {
  const t = useTranslations("Folder.sidebar")
  const allConversations = useAppWorkspaceStore((s) => s.conversations)
  const folders = useAppWorkspaceStore((s) => s.folders)
  // jenny fork: only what the sidebar can show — open folders, chats and
  // pinned rows — the same sessions the project rows count. A session in a
  // folder closed from the workspace has no row to accept it from, so it
  // must not hold the bell's count up.
  const conversations = useMemo(() => {
    const open = new Set(folders.map((f) => f.id))
    return allConversations.filter(
      (c) => open.has(c.folder_id) || c.kind === "chat" || c.pinned_at != null
    )
  }, [allConversations, folders])
  const seenState = useConversationSeenStore(
    useShallow((s) => ({
      baselineAt: s.baselineAt,
      seen: s.seen,
      markedUnread: s.markedUnread,
    }))
  )
  const awaitingState = useAwaitingUserStore(
    useShallow((s) => ({
      bySession: s.bySession,
      byTaskConversation: s.byTaskConversation,
      byConversation: s.byConversation,
      attachedSessions: s.attachedSessions,
    }))
  )
  // Cowork fork (#386): waiting on background work counts as running, not
  // unread — its row holds the unread dot back too. Marked「?」is neither
  // running (#435, no live process moves it) nor unread.
  const backgroundState = useBackgroundPendingStore(
    useShallow((s) => ({
      bySession: s.bySession,
      byConversation: s.byConversation,
    }))
  )
  // Roots only: a sub-agent's prompt already marks its parent's session.
  // One count per row, whichever source (a live connection, or the task
  // engine's headless merge or task run, #167) — or both — says it waits.
  const awaiting = conversations.filter((c) =>
    isAwaitingRoot(awaitingState, c)
  ).length
  // #2793：等你回复的会话只算黄色那一个数，不再同时算「进行中」。
  const running = conversations.filter(
    (c) =>
      countsAsRunning(backgroundState, c) && !isAwaitingRoot(awaitingState, c)
  ).length
  const unread =
    countUnreadByGroup(
      conversations.filter((c) => !holdsBackUnread(backgroundState, c)),
      seenState,
      () => 0
    ).get(0) ?? 0
  const label = t("sortBySessionActivity")

  return (
    <Button
      variant="ghost"
      size="icon"
      className="lg-ib h-6 w-auto min-w-6 shrink-0 gap-0.5 rounded-full px-1 text-[var(--ink2)] hover:bg-[var(--g-hover)] aria-pressed:bg-[var(--g-sel)] dark:hover:bg-[var(--g-hover)]"
      data-sidebar-bell=""
      aria-pressed={pressed}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Bell aria-hidden="true" className="h-[0.9375rem] w-[0.9375rem]" />
      <AwaitingCountBadge count={awaiting} />
      <RunningCountBadge count={running} global />
      <UnreadCountBadge count={unread} global />
    </Button>
  )
}
