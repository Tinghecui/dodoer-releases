"use client"

// 设置 → 技能 的一行：图标、名字、开关、展开以后按智能体细分。「内置技能」和
// 「我自己的」用的是同一种行、同一种开关。

import { useState, type ComponentProps, type ReactNode } from "react"
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
} from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { AgentIcon } from "@/components/agent-icon"
import { useSkillNotice } from "@/components/settings/skill-notice"
import { SkillSwitch } from "@/components/settings/skill-switch"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import type { SkillAgents } from "@/hooks/use-skill-agents"
import { useSkillFailureText } from "@/hooks/use-skill-failure-text"
import type { Pack, PackSkill } from "@/hooks/use-skill-pack"
import { toErrorMessage } from "@/lib/app-error"
import { getAgentLabel } from "@/lib/custom-agents"
import { joinNames } from "@/lib/join-names"
import { parentFsPath } from "@/lib/path-utils"
import { revealPath } from "@/lib/reveal-path"
import { parseSkillFailure } from "@/lib/skill-link-errors"
import {
  isLinkBlocked,
  isLinkEnabled,
  isLinkProblem,
  skillSwitchState,
  skillToggleOps,
  statusKey,
} from "@/lib/skill-links"
import type { AcpAgentInfo, AgentType, LinkOp } from "@/lib/types"
import { cn } from "@/lib/utils"

// 开关那一列和它右边的箭头各占多宽，行、展开行、列头靠它对齐
export const SWITCH_COL = "flex w-10 shrink-0 justify-end"
export const TAIL_COL = "flex w-7 shrink-0 justify-center"

const BADGE_TONE = {
  amber:
    "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  muted: "text-muted-foreground",
}

/** 名字右边的小标记；给了 `onClick` 就是个按钮 */
export function SkillBadge({
  label,
  tone,
  title,
  onClick,
}: {
  label: string
  tone: "amber" | "muted"
  title?: string
  onClick?: () => void
}) {
  const className = cn("h-5 shrink-0 px-1.5 text-3xs", BADGE_TONE[tone])
  if (!onClick) {
    return (
      <Badge variant="outline" className={className}>
        {label}
      </Badge>
    )
  }
  return (
    <Badge
      asChild
      variant="outline"
      className={cn(className, "cursor-pointer hover:bg-amber-500/20")}
    >
      <button type="button" title={title} aria-label={title} onClick={onClick}>
        {label}
      </button>
    </Badge>
  )
}

/** 旁边已经写着名字的图标：图标自己也带名字，不藏起来读屏会念两遍 */
export function AgentMark(props: ComponentProps<typeof AgentIcon>) {
  return (
    <span aria-hidden className="inline-flex shrink-0">
      <AgentIcon {...props} />
    </span>
  )
}

export function AgentIcons({
  agentTypes,
  testId,
  max = Infinity,
}: {
  agentTypes: readonly AgentType[]
  testId?: string
  /** 再多的写成「+n」 */
  max?: number
}) {
  const locale = useLocale()
  const hidden = agentTypes.slice(max)
  return (
    <span
      data-testid={testId}
      className="flex shrink-0 items-center justify-end gap-1"
    >
      {agentTypes.slice(0, max).map((agentType) => (
        <span
          key={agentType}
          data-agent={agentType}
          role="img"
          className="inline-flex"
          aria-label={getAgentLabel(agentType)}
          title={getAgentLabel(agentType)}
        >
          <AgentIcon agentType={agentType} className="h-4 w-4" />
        </span>
      ))}
      {hidden.length > 0 && (
        <span
          className="text-2xs tabular-nums text-muted-foreground"
          title={joinNames(hidden.map(getAgentLabel), locale)}
        >
          +{hidden.length}
        </span>
      )}
    </span>
  )
}

export interface SkillRowProps {
  id: string
  icon: PackSkill["icon"]
  name: string
  onOpen: () => void
  /** 正开着详情的那一行 */
  selected?: boolean
  /** 最前面（多选时的勾选框） */
  leading?: ReactNode
  /** 跟在名字后面的小标记 */
  badge?: ReactNode
  /** 开关左边（来源） */
  aside?: ReactNode
  /** 开关那一列，和它右边 */
  control: ReactNode
  /** 展开以后的内容 */
  children?: ReactNode
}

export function SkillRow({
  id,
  icon: Icon,
  name,
  onOpen,
  selected = false,
  leading,
  badge,
  aside,
  control,
  children,
}: SkillRowProps) {
  return (
    <div data-skill-row={id} className="border-t first:border-t-0">
      <div
        data-selected={selected || undefined}
        className="flex items-center gap-2 px-3 py-2 data-selected:bg-muted/50"
      >
        {leading}
        <Icon aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
        <button
          type="button"
          data-skill-name
          aria-current={selected || undefined}
          // 手机上放不下就换行写全：末尾的「（我改过的）」不能截掉
          className="min-w-0 truncate text-start text-sm font-medium hover:underline max-md:break-words max-md:whitespace-normal"
          onClick={onOpen}
        >
          {name}
        </button>
        {badge}
        <span className="flex-1" />
        {aside}
        {control}
      </div>
      {children}
    </div>
  )
}

export interface LinkedSkillProps {
  skill: PackSkill
  pack: Pack
  agents: SkillAgents
  onToggleAgent: (skillId: string, agentType: AgentType) => void
}

/** 有开关的一行 */
export function LinkedSkillRow({
  skill,
  pack,
  agents,
  onToggleAgent,
  onToggle,
  expanded,
  onToggleExpanded,
  menu,
  aside,
  ...row
}: LinkedSkillProps &
  Pick<SkillRowProps, "onOpen" | "selected" | "leading" | "badge" | "aside"> & {
    onToggle: (ops: LinkOp[]) => void
    expanded: boolean
    onToggleExpanded: () => void
    /** 开关和箭头中间的「⋯」 */
    menu?: ReactNode
  }) {
  const t = useTranslations("SkillsPage")
  const locale = useLocale()
  const { inUse, inUseTypes } = agents
  const state = skillSwitchState(skill.id, inUseTypes, pack.statuses)
  const failed = [...pack.failures.keys()].some((key) =>
    key.startsWith(`${skill.id}:`)
  )
  const busy = inUseTypes.some((a) => pack.pending.has(statusKey(skill.id, a)))
  const ops = skillToggleOps(
    [skill.id],
    inUseTypes,
    pack.statuses,
    () => skill.ready
  )
  return (
    <SkillRow
      {...row}
      id={skill.id}
      icon={skill.icon}
      name={skill.name}
      aside={
        <>
          {aside}
          {(state.problem || failed) && (
            <AlertTriangle
              data-row-problem={failed ? "failed" : "blocked"}
              aria-hidden
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                failed ? "text-destructive" : "text-amber-500"
              )}
            />
          )}
          {state.mode === "partial" && (
            <span
              data-partial
              className="shrink-0 text-xs tabular-nums text-muted-foreground"
            >
              {state.enabled} / {state.total}
            </span>
          )}
        </>
      }
      control={
        <>
          <span className={SWITCH_COL}>
            <SkillSwitch
              mode={state.mode}
              busy={busy}
              aria-label={t("rowSwitch", {
                skill: skill.name,
                agents: joinNames(
                  inUse.map((a) => getAgentLabel(a.agent_type)),
                  locale
                ),
              })}
              aria-description={
                state.mode === "partial"
                  ? t("rowPartial", {
                      enabled: state.enabled,
                      total: state.total,
                    })
                  : undefined
              }
              disabled={!busy && ops.length === 0}
              onCheckedChange={() => onToggle(ops)}
            />
          </span>
          {menu != null && <span className={TAIL_COL}>{menu}</span>}
          <span className={TAIL_COL}>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-expanded={expanded}
              aria-label={t("expand", { skill: skill.name })}
              onClick={onToggleExpanded}
            >
              {expanded ? (
                <ChevronDown className="h-4 w-4" />
              ) : (
                <ChevronRight className="h-4 w-4 rtl:-scale-x-100" />
              )}
            </Button>
          </span>
        </>
      }
    >
      {expanded && (
        <div className="bg-muted/20 pb-1">
          <SkillAgentRows
            skill={skill}
            pack={pack}
            agents={agents}
            onToggleAgent={onToggleAgent}
            tail={menu != null ? 2 : 1}
          />
        </div>
      )}
    </SkillRow>
  )
}

/** 一个智能体一行；没装的收在「其他智能体」里 */
export function SkillAgentRows({
  tail = 1,
  ...props
}: LinkedSkillProps & {
  /** 开关右边空出几列，和上面那一行对齐 */
  tail?: 0 | 1 | 2
}) {
  const t = useTranslations("SkillsPage")
  const [othersOpen, setOthersOpen] = useState(false)
  const { skill, agents } = props
  const row = (agent: AcpAgentInfo) => (
    <SkillAgentRow
      key={agent.agent_type}
      {...props}
      agentType={agent.agent_type}
      tail={tail}
    />
  )
  return (
    <div data-skill-agents={skill.id}>
      {agents.inUse.map(row)}
      {agents.others.length > 0 && (
        <>
          <button
            type="button"
            data-testid={`other-agents-${skill.id}`}
            aria-expanded={othersOpen}
            className={cn(
              "flex w-full items-center gap-1.5 py-1.5 text-xs text-muted-foreground hover:text-foreground",
              tail === 0 ? "" : "ps-9 pe-3"
            )}
            onClick={() => setOthersOpen((open) => !open)}
          >
            {othersOpen ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 rtl:-scale-x-100" />
            )}
            {t("otherAgents")}
            <span className="tabular-nums">{agents.others.length}</span>
          </button>
          {othersOpen && agents.others.map(row)}
        </>
      )}
    </div>
  )
}

function SkillAgentRow({
  skill,
  pack,
  agentType,
  onToggleAgent,
  tail,
}: Omit<LinkedSkillProps, "agents"> & {
  agentType: AgentType
  tail: 0 | 1 | 2
}) {
  const t = useTranslations("SkillsPage")
  const failureText = useSkillFailureText()
  const { notify } = useSkillNotice()
  const key = statusKey(skill.id, agentType)
  const status = pack.statuses.get(key)
  const enabled = isLinkEnabled(status)
  const pending = pack.pending.has(key)
  const failure = pack.failures.get(key)
  const label = getAgentLabel(agentType)
  const problem =
    status != null && isLinkProblem(status)
      ? t(`states.${status.state as ProblemState}`)
      : enabled && status?.copyMode
        ? t("states.copy")
        : null
  // 行里不写路径，收在「⋯」里：占着位置的那个打开它自己，写不进去的打开它所在
  // 的目录
  const linkPath = parseSkillFailure(failure).path ?? status?.linkPath ?? null
  const place =
    linkPath == null
      ? null
      : isLinkProblem(status)
        ? linkPath
        : failure != null
          ? (parentFsPath(linkPath) ?? linkPath)
          : null
  return (
    <div
      data-agent-row={agentType}
      className={cn(
        "flex items-center gap-x-2 py-1.5",
        tail === 0 ? "" : "ps-9 pe-3",
        // 手机上原因另起一行，写全
        failure != null && "max-md:flex-wrap"
      )}
    >
      <AgentMark agentType={agentType} className="h-4 w-4" />
      <span className="shrink-0 text-sm">{label}</span>
      <span
        className={cn(
          "min-w-0 flex-1 break-words text-xs",
          failure != null && "max-md:order-last max-md:basis-full max-md:ps-6"
        )}
      >
        {failure != null ? (
          <span role="alert" className="text-destructive">
            {failureText(failure)}
          </span>
        ) : problem ? (
          <span className="text-amber-600 dark:text-amber-400">{problem}</span>
        ) : null}
      </span>
      {place != null && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {/* 负边距：按钮比开关高，不让它把这一行撑高 */}
            <Button
              size="icon-sm"
              variant="ghost"
              className="-my-1.5 max-md:ms-auto"
              aria-label={t("moreFor", { name: label })}
            >
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-w-80">
            <DropdownMenuItem
              className="flex-col items-start gap-0.5"
              onSelect={() => {
                revealPath(place).catch((err: unknown) => {
                  notify({
                    tone: "error",
                    title: t("openFolderFailed"),
                    description: toErrorMessage(err),
                  })
                })
              }}
            >
              {t("showFolder")}
              <span
                dir="ltr"
                className="break-all font-mono text-2xs text-muted-foreground"
              >
                {place}
              </span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <span className={SWITCH_COL}>
        <Switch
          checked={enabled}
          aria-label={t("agentSwitch", { skill: skill.name, agent: label })}
          // 正在开关的时候不用 `disabled`：键盘的焦点会丢
          aria-disabled={pending || undefined}
          aria-busy={pending || undefined}
          className="aria-disabled:cursor-default aria-disabled:opacity-50"
          disabled={
            !pending && !enabled && (!skill.ready || isLinkBlocked(status))
          }
          onCheckedChange={() => {
            if (!pending) onToggleAgent(skill.id, agentType)
          }}
        />
      </span>
      {tail >= 1 && <span className={TAIL_COL} />}
      {tail === 2 && <span className={TAIL_COL} />}
    </div>
  )
}

type ProblemState = "blocked_by_real_directory" | "linked_elsewhere" | "broken"
