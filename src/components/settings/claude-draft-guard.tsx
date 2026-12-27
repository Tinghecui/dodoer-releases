"use client"

// The Claude Code card's unsaved changes, kept by the page: another agent can
// be looked at in between, and leaving the page asks first.

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"

import { AskDialog, type Ask } from "@/components/settings/ask-dialog"
import { useUnsaved } from "@/hooks/use-unsaved"
import {
  EMPTY_CLAUDE_DRAFT,
  type ClaudeDraft,
} from "@/lib/claude-settings-draft"

export function useClaudeDraft() {
  const t = useTranslations("SkillsPage.mine.unsaved")
  const [draft, onDraftChange] = useState<ClaudeDraft>(EMPTY_CLAUDE_DRAFT)
  // The card's word: a draft that puts everything back is nothing to save.
  const [unsaved, onUnsavedChange] = useState(false)
  const [busy, onBusyChange] = useState(false)
  const [ask, onAsk] = useState<Ask | null>(null)
  const { leaving, confirm, cancel } = useUnsaved(
    draft !== EMPTY_CLAUDE_DRAFT && unsaved,
    useCallback(() => onDraftChange(EMPTY_CLAUDE_DRAFT), []),
    // Leaving during a save waits for it: saved, there is nothing to ask.
    { asking: ask !== null || busy, busy }
  )
  return {
    card: {
      draft,
      onDraftChange,
      busy,
      onBusyChange,
      onUnsavedChange,
      onAsk,
    },
    dialogs: (
      <>
        <AskDialog ask={ask} onClose={() => onAsk(null)} />
        <AskDialog
          ask={
            leaving
              ? {
                  title: t("title", { name: "Claude Code" }),
                  action: t("discard"),
                  run: confirm,
                }
              : null
          }
          onClose={cancel}
        />
      </>
    ),
  }
}
