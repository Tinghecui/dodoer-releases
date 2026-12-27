"use client"

// 装了新的以后提示一次（不弹窗）：侧栏底部一行「更新了 N 处」，点文字打开「设置 →
// 更新日志」，点 × 收掉，都算看过。侧栏收着时、手机上是设置图标上的一个点。

import { Newspaper, X } from "lucide-react"

import { openSettingsWindow } from "@/lib/api"
import { markChangelogSeen } from "@/lib/cowork/changelog"
import { useCoworkText } from "@/lib/cowork/i18n"
import {
  useChangelogStore,
  useChangelogUnseen,
} from "@/stores/cowork-changelog-store"

export function ChangelogHint() {
  const t = useCoworkText()
  const unseen = useChangelogUnseen()
  const batch = useChangelogStore((s) => s.hint?.batch ?? 0)
  const dismiss = useChangelogStore((s) => s.dismiss)
  if (unseen === 0) return null

  // 看过由那一页读到内容以后记；这里先收起来，打不开（窗口被拦）就留着
  const open = () => {
    openSettingsWindow("changelog").then(
      () => dismiss(batch),
      (err: unknown) => {
        console.error("[ChangelogHint] failed to open the changelog:", err)
      }
    )
  }

  return (
    <div className="shrink-0 px-2 pb-1.5">
      <div
        data-changelog-hint=""
        className="flex min-h-8 items-stretch rounded-[0.625rem] bg-[var(--g-hover)] text-[0.75rem] leading-snug text-[var(--ink2)] max-md:min-h-11"
      >
        <button
          type="button"
          onClick={open}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[0.625rem] px-2 text-start outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Newspaper className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {t("changelogHint", { count: String(unseen) })}
          </span>
        </button>
        <button
          type="button"
          aria-label={t("changelogDismiss")}
          title={t("changelogDismiss")}
          onClick={() => void markChangelogSeen(batch)}
          className="flex w-8 shrink-0 items-center justify-center rounded-[0.625rem] outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:w-11"
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

/**
 * 设置图标要不要出点（`shown`：提示那一行现在看不看得到），和这时按钮该叫什么。
 * 点本身画 {@link ChangelogDot}，按钮要 `relative`。
 */
export function useSettingsButtonHint(
  label: string,
  shown: boolean
): { dot: boolean; label: string } {
  const t = useCoworkText()
  const unseen = useChangelogUnseen()
  if (shown || unseen === 0) return { dot: false, label }
  const hint = t("changelogHint", { count: String(unseen) })
  return { dot: true, label: `${label} · ${hint}` }
}

/** 和收件箱的未读点一个样子。 */
export function ChangelogDot() {
  return (
    <span
      data-changelog-dot=""
      aria-hidden="true"
      className="pointer-events-none absolute end-1 top-1 size-2 rounded-full bg-[var(--st-unread)] ring-2 ring-background"
    />
  )
}
