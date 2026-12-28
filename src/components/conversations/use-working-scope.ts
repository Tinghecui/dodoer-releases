"use client"

import { useEffect, useMemo } from "react"
import { useShallow } from "zustand/react/shallow"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useAwaitingUserStore } from "@/stores/awaiting-user-store"
import { useBackgroundPendingStore } from "@/stores/background-pending-store"
import { useConversationSeenStore } from "@/stores/conversation-seen-store"
import {
  addManualWorking,
  ensureWorkingScopeHydrated,
  useWorkingScopeStore,
} from "@/stores/working-scope-store"
import {
  selectWorking,
  summarizeWorking,
  type WorkingEntry,
} from "./sidebar-working-scope"

/**
 * Cowork: put a session in the "Working" scope by hand (the row's menu, or a
 * drop on the tab). Over the record's limit, the ids of sessions no longer in
 * the list make room before any the user can still see.
 */
export function putInWorking(conversationId: number): void {
  const conversations = useAppWorkspaceStore.getState().conversations
  // Nothing loaded yet: nothing can be told gone.
  if (conversations.length === 0) {
    addManualWorking(conversationId)
    return
  }
  const known = new Set(conversations.map((c) => c.id))
  addManualWorking(conversationId, (id) => known.has(id))
}

/**
 * Cowork: the sessions in the sidebar's "Working" scope right now, and what
 * its tab shows (how many, and how many are parked on the user). One reading
 * for the tab and the list, off the same stores the rows' marks go by. The
 * entries come in the conversation list's order; the list orders them
 * (`reconcileWorkingOrder`).
 */
export function useWorkingScope(): {
  entries: WorkingEntry[]
  count: number
  awaiting: number
} {
  const conversations = useAppWorkspaceStore((s) => s.conversations)
  const folders = useAppWorkspaceStore((s) => s.folders)
  const awaiting = useAwaitingUserStore(
    useShallow((s) => ({
      bySession: s.bySession,
      byTaskConversation: s.byTaskConversation,
      byConversation: s.byConversation,
      attachedSessions: s.attachedSessions,
      byQueueEdit: s.byQueueEdit,
    }))
  )
  const background = useBackgroundPendingStore(
    useShallow((s) => ({
      bySession: s.bySession,
      byConversation: s.byConversation,
    }))
  )
  const seen = useConversationSeenStore(
    useShallow((s) => ({
      baselineAt: s.baselineAt,
      seen: s.seen,
      markedUnread: s.markedUnread,
    }))
  )
  const enabledAt = useWorkingScopeStore((s) => s.enabledAt)
  const manual = useWorkingScopeStore((s) => s.manual)

  // Stamp the first run / load the stamp; checked again when the list reloads
  // (a cheap no-op unless the backend changed), like the unread marks.
  useEffect(() => {
    ensureWorkingScopeHydrated()
  }, [conversations])

  return useMemo(() => {
    const entries = selectWorking(conversations, {
      awaiting,
      background,
      seen,
      enabledAt,
      manual,
      openFolderIds: new Set(folders.map((f) => f.id)),
    })
    return { entries, ...summarizeWorking(entries) }
  }, [conversations, folders, awaiting, background, seen, enabledAt, manual])
}
