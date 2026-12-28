"use client"

import { useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { Lightbulb } from "lucide-react"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import { useIsMac } from "@/hooks/use-is-mac"
import {
  formatShortcutLabel,
  type ShortcutSettings,
} from "@/lib/keyboard-shortcuts"
import { useCachedCoworkInfo } from "@/lib/cowork/info"
import type { SettingsPageKey } from "@/lib/settings-paths"
import {
  useSettingsPathLinks,
  useVisibleSettingsPages,
} from "@/components/settings/settings-path-links"

type TipKey =
  | "tileTabs"
  | "pinTab"
  | "shortcutsNewSearch"
  | "slashAtMention"
  | "pasteDropFiles"
  | "queueMessage"
  | "draftAutoSave"
  | "forkFromTurn"
  | "exportConversation"
  | "chatChannels"
  | "shortcutsAuxPanel"
  | "shortcutsTerminalSidebar"
  | "customShortcuts"
  | "webService"
  | "fusionMode"
  | "quickMessages"
  | "experts"
  | "taskBoard"
  | "automations"
  | "tokenUsage"
  | "mentionTargets"
  | "splitGroups"
  | "worktrees"
  | "importSessions"
  | "subSessions"
  | "liveFeedback"
  | "skillPacks"
  | "modelProviders"
  | "workspaceBackground"

interface TipDef {
  key: TipKey
  /** 这条提示指到的设置页；菜单里没有这一页的环境不出这条 */
  page?: SettingsPageKey
  buildValues?: (ctx: {
    shortcuts: ShortcutSettings
    isMac: boolean
    kbd: (chunks: ReactNode) => ReactNode
  }) => Record<string, ReactNode | ((chunks: ReactNode) => ReactNode) | string>
}

// jenny fork: "tileTabs" and "pinTab" are left out — both are done on the
// conversation tab bar, which this fork removed (t09).
const TIPS: TipDef[] = [
  {
    key: "shortcutsNewSearch",
    buildValues: ({ shortcuts, isMac, kbd }) => ({
      shortcut: kbd,
      newConversation: formatShortcutLabel(shortcuts.new_conversation, isMac),
      searchConversations: formatShortcutLabel(shortcuts.toggle_search, isMac),
    }),
  },
  { key: "slashAtMention" },
  { key: "pasteDropFiles" },
  { key: "queueMessage" },
  { key: "draftAutoSave" },
  { key: "forkFromTurn" },
  { key: "exportConversation" },
  { key: "chatChannels", page: "chat_channels" },
  {
    key: "shortcutsAuxPanel",
    buildValues: ({ shortcuts, isMac, kbd }) => ({
      shortcut: kbd,
      toggleAuxPanel: formatShortcutLabel(shortcuts.toggle_aux_panel, isMac),
    }),
  },
  {
    key: "shortcutsTerminalSidebar",
    buildValues: ({ shortcuts, isMac, kbd }) => ({
      shortcut: kbd,
      toggleTerminal: formatShortcutLabel(shortcuts.toggle_terminal, isMac),
      toggleSidebar: formatShortcutLabel(shortcuts.toggle_sidebar, isMac),
    }),
  },
  { key: "customShortcuts", page: "shortcuts" },
  { key: "webService", page: "web_service" },
  { key: "fusionMode" },
  { key: "quickMessages", page: "quick_messages" },
  { key: "experts" },
  { key: "taskBoard" },
  { key: "automations" },
  { key: "tokenUsage" },
  { key: "mentionTargets" },
  { key: "splitGroups" },
  { key: "worktrees" },
  { key: "importSessions" },
  { key: "subSessions" },
  { key: "liveFeedback" },
  { key: "skillPacks", page: "skills" },
  { key: "modelProviders", page: "agents" },
  { key: "workspaceBackground", page: "appearance" },
]

// 门户模式下不提的两条：模型供应商（门户里配 AI 账户，和发消息失败时的指引相反）、
// 网页服务（网页版这一页是隐藏的）。
const PORTAL_HIDDEN_TIPS: ReadonlySet<TipKey> = new Set<TipKey>([
  "webService",
  "modelProviders",
])

const PORTAL_TIPS = TIPS.filter((tip) => !PORTAL_HIDDEN_TIPS.has(tip.key))

/**
 * 这次可以轮播的提示；门户信息读到之前按「不在门户后面」处理。
 * `visiblePages`：这个环境的设置菜单里有的页（`useVisibleSettingsPages`）；
 * 给了就去掉指到别的页的提示，比如网页版没有「Web 服务」、手机上没有
 * 「快捷键」。这一条不等门户信息，一打开就知道。
 */
export function welcomeTipsFor(
  portal: boolean,
  visiblePages?: ReadonlySet<string>
): TipDef[] {
  const tips = portal ? PORTAL_TIPS : TIPS
  if (!visiblePages) return tips
  return tips.filter((tip) => !tip.page || visiblePages.has(tip.page))
}

/**
 * 随机数（0 到 1 的小数）换成下标。存的是随机数不是下标，门户信息读到后
 * 列表变短也不会越界。
 */
export function tipIndexFor(roll: number, length: number): number {
  if (length <= 0) return 0
  return Math.min(length - 1, Math.max(0, Math.floor(roll * length)))
}

const highlightTitle = (chunks: ReactNode) => (
  <span className="bg-gradient-to-br from-primary via-primary/85 to-chart-3 bg-clip-text text-transparent">
    {chunks}
  </span>
)

const highlightTip = (chunks: ReactNode) => (
  <span className="font-medium text-primary">{chunks}</span>
)

export function WelcomeHero() {
  const t = useTranslations("Folder.chat.welcomePanel")

  return (
    <h1 className="text-center text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
      {t.rich("greeting", { highlight: highlightTitle })}
    </h1>
  )
}

export function WelcomeTip() {
  const t = useTranslations("Folder.chat.welcomePanel")
  const { shortcuts } = useShortcutSettings()
  const isMac = useIsMac()

  const portal = useCachedCoworkInfo()?.portal === true
  const tips = welcomeTipsFor(portal, useVisibleSettingsPages())
  const linkSettings = useSettingsPathLinks()
  const [tipRoll] = useState(() => Math.random())
  const tip = tips[tipIndexFor(tipRoll, tips.length)]

  const kbd = (chunks: ReactNode) => (
    <kbd className="mx-0.5 inline-flex items-center rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[0.65625rem] font-medium text-foreground/80">
      {chunks}
    </kbd>
  )

  const values = {
    ...(tip.buildValues?.({ shortcuts, isMac, kbd }) ?? {}),
    highlight: highlightTip,
  }
  const tipNode = t.rich(
    `tips.${tip.key}` as Parameters<typeof t.rich>[0],
    values as Parameters<typeof t.rich>[1]
  )

  return (
    <div className="flex max-w-full justify-center">
      <div className="flex max-w-full items-start gap-2 rounded-full border border-border/40 bg-muted/40 px-4 py-1.5 text-center text-xs text-muted-foreground/90">
        <span className="flex h-[1.375em] shrink-0 items-center">
          <Lightbulb aria-hidden className="h-3.5 w-3.5 text-primary" />
        </span>
        <p className="min-w-0 leading-snug">{linkSettings(tipNode)}</p>
      </div>
    </div>
  )
}
