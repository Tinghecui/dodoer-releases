"use client"

// CoTeam 的会话分享（#1235 第 1 行）：侧栏功能入口和会话列表之间的范围切换
// 「我的 / 工作中 / 分享给我 / 团队」。
//
// 「工作中」是自己的会话里手上正在进行的那些（`use-working-scope`），不靠团队
// 功能：团队功能不可用时只画「我的 / 工作中」两档，不发任何请求。「团队」只有
// 当组长的人有。选中的一档记在本机，刷新后还在；记着「团队」但现在不是组长、
// 或者记着「分享给我」「团队」但团队功能不可用时，按「我的」显示（记着的选择
// 不改，回来以后照旧）。

import { useCallback, useEffect, useState, type DragEvent } from "react"
import { useTranslations } from "next-intl"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"
import {
  hasConversationDragType,
  readConversationDragId,
  useConversationDragStore,
} from "@/lib/conversation-dnd"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import {
  putInWorking,
  useWorkingScope,
} from "@/components/conversations/use-working-scope"

export type TeamScope = "mine" | "working" | "shared" | "team"

export const TEAM_SCOPE_STORAGE_KEY = "cowork.team.scope"

export function loadTeamScope(): TeamScope {
  try {
    const raw = window.localStorage.getItem(TEAM_SCOPE_STORAGE_KEY)
    return raw === "working" || raw === "shared" || raw === "team"
      ? raw
      : "mine"
  } catch {
    return "mine"
  }
}

export function saveTeamScope(scope: TeamScope): void {
  try {
    window.localStorage.setItem(TEAM_SCOPE_STORAGE_KEY, scope)
  } catch {
    // 存不了（隐私模式等）：这次会话里照样能切，只是刷新后回到「我的」。
  }
}

/** 实际显示哪一档：「工作中」总是可用；团队功能不可用时别的都回「我的」；
 *  记着「团队」但已不是组长也回「我的」。 */
export function resolveTeamScope(
  scope: TeamScope,
  available: boolean,
  isLeader: boolean
): TeamScope {
  if (scope === "working") return "working"
  if (!available) return "mine"
  if (scope === "team" && !isLeader) return "mine"
  return scope
}

/** 侧栏用：实际显示的那一档和切换函数。挂载后才从本机读记着的选择。 */
export function useTeamScope(): {
  scope: TeamScope
  setScope: (scope: TeamScope) => void
} {
  const [stored, setStored] = useState<TeamScope>("mine")
  const available = useCoworkTeamStore((s) => s.available)
  const isLeader = useCoworkTeamStore(
    (s) => (s.status?.leaderOf.length ?? 0) > 0
  )

  useEffect(() => {
    // 挂载后再读本机，免得首屏和静态导出的标记对不上。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStored(loadTeamScope())
  }, [])

  const setScope = useCallback((scope: TeamScope) => {
    setStored(scope)
    saveTeamScope(scope)
  }, [])

  return { scope: resolveTeamScope(stored, available, isLeader), setScope }
}

const SCOPES: readonly TeamScope[] = ["mine", "working", "shared", "team"]

const SCOPE_LABEL_KEYS = {
  mine: "scopeMine",
  working: "scopeWorking",
  shared: "scopeShared",
  team: "scopeTeam",
} as const

export function TeamScopeSwitch({
  scope,
  onChange,
}: {
  scope: TeamScope
  onChange: (scope: TeamScope) => void
}) {
  const t = useTranslations("CoworkTeam")
  const available = useCoworkTeamStore((s) => s.available)
  const isLeader = useCoworkTeamStore(
    (s) => (s.status?.leaderOf.length ?? 0) > 0
  )
  const sharedNew = useCoworkTeamStore((s) => s.summary?.sharedNew ?? 0)
  const working = useWorkingScope()
  // 手机抽屉里（#2171）用手指点：每档加高到 32 像素。
  const isMobile = useIsMobile()
  // 把侧栏的会话拖到「工作中」这一档上＝右键「移到工作中」。只认会话行的拖动
  // （私有类型），文件、文件树条目照旧从这里路过。放下后不切档：用户还看着
  // 拖出来的那张列表。
  const dragActive = useConversationDragStore((s) => s.active)
  const [dropOver, setDropOver] = useState(false)
  const handleWorkingDragOver = useCallback(
    (event: DragEvent<HTMLButtonElement>) => {
      if (!hasConversationDragType(event.dataTransfer)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = "copy"
      setDropOver(true)
    },
    []
  )
  const handleWorkingDragLeave = useCallback(
    (event: DragEvent<HTMLButtonElement>) => {
      const related = event.relatedTarget
      // 从按钮移到它里面的文字、数字上也会报一次 leave。
      if (related instanceof Node && event.currentTarget.contains(related)) {
        return
      }
      setDropOver(false)
    },
    []
  )
  const handleWorkingDrop = useCallback(
    (event: DragEvent<HTMLButtonElement>) => {
      setDropOver(false)
      const id = readConversationDragId(event.dataTransfer)
      if (id == null) return
      event.preventDefault()
      putInWorking(id)
    },
    []
  )

  const scopes = SCOPES.filter((item) =>
    item === "mine" || item === "working"
      ? true
      : item === "team"
        ? available && isLeader
        : available
  )

  return (
    <div className="shrink-0 px-2 pb-1">
      <div
        role="group"
        aria-label={t("scopeLabel")}
        data-team-scope-switch=""
        className={cn(
          "flex items-center gap-0.5 rounded-[0.625rem] bg-[var(--g-hover)] p-0.5",
          isMobile ? "h-9" : "h-7"
        )}
      >
        {scopes.map((item) => {
          const selected = item === scope
          const label = t(SCOPE_LABEL_KEYS[item])
          const count =
            item === "shared"
              ? sharedNew
              : item === "working"
                ? working.count
                : 0
          // 「工作中」有会话在等你回复：数字换成侧栏「等你回复」的黄底黑字。
          const awaiting = item === "working" && working.awaiting > 0
          const countLabel =
            item !== "working"
              ? t("sharedNewCount", { count })
              : awaiting
                ? t("workingCountAwaiting", {
                    count,
                    awaiting: working.awaiting,
                  })
                : t("workingCount", { count })
          return (
            <button
              key={item}
              type="button"
              data-team-scope={item}
              aria-pressed={selected}
              // 四档并排、文案又长（法语）时放不下：各档按文字宽度分，选中的
              // 一档不压缩，别的截断，悬停看得到全称。
              title={label}
              onClick={() => onChange(item)}
              {...(item === "working"
                ? {
                    // 两种样子一次只出一种，免得虚线和实线抢同一圈边。
                    "data-drop-ready": dragActive && !dropOver ? "" : undefined,
                    "data-drop-over": dropOver ? "true" : undefined,
                    onDragEnter: handleWorkingDragOver,
                    onDragOver: handleWorkingDragOver,
                    onDragLeave: handleWorkingDragLeave,
                    onDrop: handleWorkingDrop,
                  }
                : null)}
              className={cn(
                "flex h-full flex-auto items-center justify-center gap-1 rounded-[0.5rem] px-1.5",
                "text-[0.75rem] outline-none transition-colors duration-150",
                "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                selected
                  ? "shrink-0 bg-background font-medium text-sidebar-foreground shadow-sm"
                  : "min-w-0 text-[var(--ink2)] hover:text-sidebar-foreground",
                // 有会话在拖：虚线框说「可以放这里」；拖到上面：实线框加底色。
                "data-[drop-ready]:outline data-[drop-ready]:outline-1 data-[drop-ready]:outline-dashed data-[drop-ready]:-outline-offset-1 data-[drop-ready]:outline-primary",
                "data-[drop-over=true]:bg-primary/15 data-[drop-over=true]:text-primary data-[drop-over=true]:outline-2 data-[drop-over=true]:outline-solid"
              )}
            >
              <span data-team-scope-label="" className="truncate">
                {label}
              </span>
              {count > 0 && (
                <span
                  data-team-scope-count=""
                  data-awaiting={awaiting ? "true" : undefined}
                  data-awaiting-count={awaiting ? working.awaiting : undefined}
                  className={cn(
                    "inline-flex h-[0.9375rem] min-w-[0.9375rem] shrink-0 items-center justify-center rounded-full px-1 font-mono text-[0.625rem] font-medium leading-none",
                    awaiting
                      ? "bg-[var(--st-run-dot)] text-black"
                      : "bg-primary/10 text-primary"
                  )}
                >
                  {/* 显示实际数量，不封顶成「99+」：完成标准要数字等于新分享数。 */}
                  <span aria-hidden="true">{count}</span>
                  <span className="sr-only">{countLabel}</span>
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
