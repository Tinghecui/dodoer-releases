"use client"

// 提示里写到的「设置 → 某页」做成能点的链接（设置页体检第 1 条）。文字不动，
// 渲染时认出那几个字（lib/settings-paths.ts），这个环境里去得了的页才变成
// 链接，去不了的照旧是字。

import { useCallback, useMemo, type ReactNode } from "react"
import { useTranslations } from "next-intl"

import { updatesMayBeManaged } from "@/components/cowork/managed-updates"
import { useSettingsTarget } from "@/components/settings/settings-scope"
import { useHideDesktopOnly } from "@/hooks/use-hide-desktop-only"
import { openSettingsWindow, type SettingsSection } from "@/lib/api"
import { useCachedCoworkInfo, useCoworkInfoLoaded } from "@/lib/cowork/info"
import { isDesktop } from "@/lib/platform"
import {
  SETTINGS_PAGE_SECTION,
  findSettingsPaths,
  listedSettingsPages,
  settingsSectionFor,
  type SettingsPageKey,
} from "@/lib/settings-paths"
import { detectEnvironment } from "@/lib/transport/detect"
import type { AgentType } from "@/lib/types"

/** 这个环境的设置菜单里有哪些页（团队管理、账户不在提示里出现，按有算） */
export function useVisibleSettingsPages(): ReadonlySet<SettingsPageKey> {
  const target = useSettingsTarget()
  const mobile = useHideDesktopOnly()
  const kind = target.kind
  // 只看已经读到的，不为一句提示去问服务器；还没读到时按归管理员管算，和菜单
  // 一样
  const env = detectEnvironment()
  const updatesManaged = updatesMayBeManaged(
    useCachedCoworkInfo(),
    useCoworkInfoLoaded(),
    env === "tauri"
  )
  return useMemo(
    () =>
      listedSettingsPages(env, { kind }, mobile, true, true, updatesManaged),
    [env, kind, mobile, updatesManaged]
  )
}

function SettingsPathLink({
  section,
  agentType,
  children,
}: {
  section: SettingsSection
  agentType?: AgentType | null
  children: string
}) {
  return (
    <button
      type="button"
      data-settings-link={section}
      className="cursor-pointer underline underline-offset-2 hover:text-foreground"
      onClick={() => {
        openSettingsWindow(
          section,
          agentType ? { agentType } : undefined
        ).catch((err: unknown) => {
          console.error("[Settings] open from a hint failed:", err)
        })
      }}
    >
      {children}
    </button>
  )
}

/**
 * 返回一个函数：把一段提示里的「设置 → 某页」换成链接。传进去的可以是
 * `t()` 的字符串，也可以是 `t.rich()` 的结果（只动里面直接的字符串）。
 * `agentType`：链接到智能体页时顺带选中哪个智能体。
 */
export function useSettingsPathLinks(): (
  node: ReactNode,
  agentType?: AgentType | null
) => ReactNode {
  const t = useTranslations("SettingsShell")
  const visible = useVisibleSettingsPages()
  const word = t("title")
  const labels = useMemo(() => {
    const out = {} as Record<SettingsPageKey, string>
    for (const key of Object.keys(SETTINGS_PAGE_SECTION) as SettingsPageKey[]) {
      out[key] = t(`nav.${key}`)
    }
    return out
  }, [t])

  return useCallback(
    (node: ReactNode, agentType?: AgentType | null): ReactNode => {
      const desktop = isDesktop()
      const linkText = (text: string, keyPrefix: string): ReactNode => {
        const parts: ReactNode[] = []
        let at = 0
        for (const hit of findSettingsPaths(text, word, labels)) {
          const section = settingsSectionFor(hit.page, visible, desktop)
          if (!section) continue
          if (hit.start > at) parts.push(text.slice(at, hit.start))
          parts.push(
            <SettingsPathLink
              key={`${keyPrefix}${hit.start}`}
              section={section}
              agentType={section === "agents" ? agentType : null}
            >
              {text.slice(hit.start, hit.end)}
            </SettingsPathLink>
          )
          at = hit.end
        }
        if (parts.length === 0) return text
        if (at < text.length) parts.push(text.slice(at))
        return parts
      }
      if (typeof node === "string") return linkText(node, "")
      if (Array.isArray(node)) {
        return node.map((child: ReactNode, index) =>
          typeof child === "string" ? linkText(child, `${index}-`) : child
        )
      }
      return node
    },
    [labels, visible, word]
  )
}
