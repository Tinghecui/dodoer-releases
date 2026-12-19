"use client"

/**
 * Inline card for the codeg-mcp *workbench* companion tools — `get_session_info`,
 * `list_sessions`, `list_projects`, `task_progress`, `task_complete`, `create_automation`, `create_work_task` and
 * `resume_delegation`, plus the dispatcher's six (#1730): 开会话、发给会话（带
 * 排队 / 插话 / 打断）、等会话、查看待回答、代答、读项目记忆, and 巡检名单
 * (`watch_sessions`, #1910).
 *
 * One collapsed line framed around what the agent was actually doing ("读取会话
 * #2122", "进度：tests passing", "任务完成 · 成功"), with a status badge and an
 * inline expansion for the result text — for a work-task report, the whole
 * report plus what the board did with it. Deliberately the same shape and visual
 * language as `DelegationStatusRow` so every codeg-mcp
 * companion reads as one family in the transcript instead of these five landing
 * on the generic tool shell as a raw `{"message": "…"}` argument dump.
 *
 * Parsing lives in `@/lib/codeg-mcp-tool` — it handles the per-host argument
 * wrapping and result envelopes, so this component is presentation-only.
 */

import { useId, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  BookOpen,
  BookText,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheckBig,
  ClipboardList,
  FolderTree,
  Hourglass,
  ListChecks,
  ListTree,
  MessageCircleQuestion,
  MessageSquareReply,
  RotateCcw,
  Send,
  Signpost,
  SquarePlus,
} from "lucide-react"

import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import {
  parseCodegMcpToolCall,
  type CodegMcpWorkbenchTool,
  type DispatchAnswered,
  type DispatchPending,
  type TaskReportAck,
} from "@/lib/codeg-mcp-tool"
import type { ToolCallState } from "@/lib/adapters/ai-elements-adapter"
import { MessageResponse } from "@/components/ai-elements/message"
import { Shimmer } from "@/components/ai-elements/shimmer"
import {
  RowChevron,
  RowFigure,
} from "@/components/message/activity/activity-row"
import { StatusFigure } from "@/components/message/activity/step-visuals"
import { StatusBadge } from "@/components/message/delegation-status-badge"

interface Props {
  /** Canonical tool name — selects the label, icon and argument to state. */
  tool: CodegMcpWorkbenchTool
  /** Raw JSON arguments the agent sent to the tool. */
  input?: string | null
  output?: string | null
  errorText?: string | null
  state?: ToolCallState
  /** `timeline`: drawn on the activity timeline's rail — the rail's ring
   *  carries the icon and the status, so the row drops both and its frame. */
  layout?: "card" | "timeline"
}

export const CODEG_MCP_TOOL_ICONS: Record<
  CodegMcpWorkbenchTool,
  typeof BookOpen
> = {
  get_session_info: BookOpen,
  list_sessions: ListTree,
  list_projects: FolderTree,
  start_session: SquarePlus,
  send_to_session: Send,
  wait_sessions: Hourglass,
  get_pending_prompt: MessageCircleQuestion,
  answer_session_prompt: MessageSquareReply,
  get_project_memory: BookText,
  watch_sessions: ListChecks,
  task_progress: Signpost,
  task_complete: CircleCheckBig,
  create_automation: CalendarClock,
  create_work_task: ClipboardList,
  resume_delegation: RotateCcw,
}

/** The panel's Markdown blocks: the report and the result share one look,
 *  each scrolling past its cap on the overlay scrollbars (its code blocks
 *  grow inside it instead of scrolling on their own). */
function MarkdownBlock({ children }: { children: string }) {
  return (
    <ScrollArea className="max-h-80">
      <div className="prose prose-sm max-w-none break-words text-xs dark:prose-invert [&_ol]:list-inside [&_ul]:list-inside">
        <MessageResponse>{children}</MessageResponse>
      </div>
    </ScrollArea>
  )
}

/**
 * What the board did with a work-task report, in the reader's words, where the
 * transcript only has `{"recorded":true}`. A refusal keeps the companion's own
 * reason: it is the only account of why the report went nowhere.
 */
function TaskAckLine({ ack }: { ack: TaskReportAck }) {
  const t = useTranslations("Folder.chat.codegMcpTool")
  if (ack.recorded) {
    return (
      <div className="flex items-center gap-1.5 text-muted-foreground">
        <Check className="h-3.5 w-3.5 shrink-0" />
        <span>{t("ackRecorded")}</span>
      </div>
    )
  }
  return (
    <div className="flex items-start gap-1.5 text-tone-warning">
      <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 break-words">
        {ack.note
          ? t("ackNotRecordedWithReason", { reason: ack.note })
          : t("ackNotRecorded")}
      </span>
    </div>
  )
}

const PLAN_DECISIONS = ["approve", "request_changes", "abandon"] as const

/**
 * 代答的结果，一句给人看的话（#3164）。伴生进程回的是写给智能体的英文说明加
 * 一段 JSON，卡片上不再原样摊开。计划审批的决定（`approve` 这类）换成当前语言，
 * 后面跟着的修改意见照原样。
 */
function DispatchAnsweredLine({ answered }: { answered: DispatchAnswered }) {
  const t = useTranslations("Folder.chat.codegMcpTool")
  let answer = answered.answer
  if (answered.kind === "plan") {
    const decision = PLAN_DECISIONS.find(
      (d) => answer === d || answer.startsWith(`${d}: `)
    )
    if (decision) {
      const feedback = answer.slice(decision.length).replace(/^:\s*/, "")
      const word = t(`planDecision.${decision}`)
      answer = feedback ? `${word}：${feedback}` : word
    }
  }
  const values = {
    session: `#${answered.sessionId}`,
    child: `#${answered.promptSessionId}`,
    kind: t(`promptKind.${answered.kind}`),
    answer,
  }
  return (
    <div className="flex items-start gap-1.5 text-foreground/90">
      <Check className="mt-px h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 whitespace-pre-wrap break-words">
        {answered.promptSessionId === answered.sessionId
          ? t("answeredResult", values)
          : t("answeredResultViaChild", values)}
      </span>
    </div>
  )
}

/** 查看待回答的结果，一句给人看的话（#3164）；关了代答时再补一句。 */
function DispatchPendingLine({ pending }: { pending: DispatchPending }) {
  const t = useTranslations("Folder.chat.codegMcpTool")
  const session = `#${pending.sessionId}`
  let line: string
  if (!pending.waiting) {
    line = t("pendingNone", { session })
  } else {
    const kind = t(`promptKind.${pending.kind ?? "permission"}`)
    line =
      pending.promptSessionId && pending.promptSessionId !== pending.sessionId
        ? t("pendingWaitingViaChild", {
            session,
            child: `#${pending.promptSessionId}`,
            kind,
          })
        : t("pendingWaiting", { session, kind })
  }
  return (
    <div className="flex flex-col gap-0.5 text-foreground/90">
      <span className="break-words">{line}</span>
      {pending.waiting && !pending.answerAllowed && (
        <span className="break-words text-muted-foreground">
          {t("pendingAnswerOff")}
        </span>
      )}
    </div>
  )
}

export function CodegMcpToolCard({
  tool,
  input,
  output,
  errorText,
  state,
  layout = "card",
}: Props) {
  const timeline = layout === "timeline"
  const t = useTranslations("Folder.chat.codegMcpTool")
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()

  const model = useMemo(
    () => parseCodegMcpToolCall({ tool, input, output, errorText, state }),
    [tool, input, output, errorText, state]
  )

  const label = useMemo(() => {
    switch (tool) {
      case "get_session_info":
        return model.detail
          ? t("getSessionInfo", { session: `#${model.detail}` })
          : t("getSessionInfoNoId")
      case "list_sessions":
        return model.detail
          ? t("listSessions", { filter: model.detail })
          : t("listSessionsNoFilter")
      case "list_projects":
        return t("listProjects")
      case "start_session":
        return model.detail
          ? t("startSession", { project: model.detail })
          : t("startSessionNoProject")
      case "send_to_session": {
        // 用的是排队、插话还是打断写在卡片上：打断会停掉别人正在做的事，
        // 用户一眼就要看得出来。
        const mode = model.sendMode ? t(`sendMode.${model.sendMode}`) : null
        if (model.detail && mode)
          return t("sendToSession", { session: model.detail, mode })
        if (model.detail)
          return t("sendToSessionNoMode", { session: model.detail })
        return mode ? t("sendToSessionNoId", { mode }) : t("sendToSessionBare")
      }
      case "wait_sessions":
        return model.detail
          ? t("waitSessions", { sessions: model.detail })
          : t("waitSessionsNoIds")
      case "get_pending_prompt":
        return model.detail
          ? t("getPendingPrompt", { session: model.detail })
          : t("getPendingPromptNoId")
      case "answer_session_prompt":
        return model.detail
          ? t("answerSessionPrompt", { session: model.detail })
          : t("answerSessionPromptNoId")
      case "get_project_memory":
        return model.detail
          ? t("getProjectMemory", { project: model.detail })
          : t("getProjectMemoryNoProject")
      case "watch_sessions": {
        // 加了几个、移出几个写在卡片上；都没有就是只列名单。
        const added = model.watchCounts?.added ?? 0
        const removed = model.watchCounts?.removed ?? 0
        if (added > 0 && removed > 0)
          return t("watchSessionsAddRemove", { added, removed })
        if (added > 0) return t("watchSessionsAdd", { added })
        if (removed > 0) return t("watchSessionsRemove", { removed })
        return t("watchSessionsBare")
      }
      case "task_progress":
        return model.detail
          ? t("taskProgress", { message: model.detail })
          : t("taskProgressNoMessage")
      case "task_complete": {
        // The verdict is the headline; the summary rides along when the agent
        // supplied one (it is optional in the schema).
        const verdict = model.verdict
          ? t(`verdict.${model.verdict}`)
          : t("verdict.unknown")
        return model.detail
          ? t("taskCompleteWithSummary", { verdict, summary: model.detail })
          : t("taskComplete", { verdict })
      }
      case "create_automation":
        return model.detail
          ? t("createAutomation", { name: model.detail })
          : t("createAutomationNoName")
      case "create_work_task":
        return model.detail
          ? t("createWorkTask", { title: model.detail })
          : t("createWorkTaskNoTitle")
      case "resume_delegation":
        return model.detail
          ? t("resumeDelegation", { task: model.detail })
          : t("resumeDelegationNoId")
    }
  }, [t, tool, model])

  const Icon = CODEG_MCP_TOOL_ICONS[tool]
  const isError = model.status === "err"
  const isRunning = model.status === "running"
  const resultText = model.resultText?.trim() ?? ""
  const prompt = model.prompt?.trim() ?? ""
  const authorization = model.authorization?.trim() ?? ""
  const attachments = model.attachments
  // The progress message / completion summary, which the row cuts off at one
  // line — the panel is where it can be read whole.
  const report =
    tool === "task_progress" || tool === "task_complete"
      ? (model.detail ?? "")
      : ""
  const ack = model.ack
  const answered = model.answered
  const pending = model.pending
  // A still-running call has nothing to reveal yet, except what it was sent:
  // an authoring call's prompt is worth auditing and a work-task report is
  // worth reading in full, and both arrive with the arguments, long before any
  // result. Past that, anything that came back is worth a look.
  const expandable =
    resultText !== "" ||
    prompt !== "" ||
    authorization !== "" ||
    attachments.length > 0 ||
    report !== "" ||
    ack !== null ||
    answered !== null ||
    pending !== null

  // `title` restores the full text on hover: a long progress message or task
  // summary is CSS-truncated here, and the panel below has to be opened to
  // read it.
  const row = timeline ? (
    // Laid out like the timeline's other rows: the chevron follows the label,
    // a failure is the word at the end (the ring carries the icon), and the
    // label is in the light ink of the delegation checks it sits among.
    <>
      <span className="flex min-w-0 items-start gap-1">
        <span
          title={label}
          className={cn(
            "min-w-0 truncate font-medium",
            isRunning ? "activity-shimmer" : "text-muted-foreground"
          )}
        >
          {label}
        </span>
        {expandable ? <RowChevron open={expanded} /> : null}
      </span>
      {isError ? (
        <RowFigure>
          <StatusFigure status="failed" />
        </RowFigure>
      ) : null}
    </>
  ) : (
    <>
      <Icon
        className={cn(
          "h-3.5 w-3.5 shrink-0",
          isError ? "text-destructive" : "text-muted-foreground"
        )}
      />
      <span
        title={label}
        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
      >
        {isRunning ? (
          <Shimmer as="span" duration={1} shineColor="var(--primary)">
            {label}
          </Shimmer>
        ) : (
          label
        )}
      </span>
      <StatusBadge status={model.status} />
      {expandable &&
        (expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ))}
    </>
  )

  return (
    <div
      data-testid="codeg-mcp-tool-card"
      data-tool={tool}
      className={cn(
        "text-xs",
        !timeline && "overflow-hidden rounded-lg border ws-msg-card",
        !timeline &&
          (isError
            ? "border-destructive/30 bg-destructive/5"
            : "border-border bg-card")
      )}
    >
      {expandable ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          // Only reference the panel while it is mounted — it is kept out of the
          // collapsed tree so the Markdown renderer isn't paid for unopened rows.
          aria-controls={expanded ? panelId : undefined}
          className={cn(
            "flex w-full text-start",
            timeline
              ? "activity-row-toggle group/row min-w-0 cursor-pointer items-start rounded-sm py-0.5 text-sm leading-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              : "items-center gap-2 px-3 py-2 transition-colors hover:bg-muted/50"
          )}
        >
          {row}
        </button>
      ) : (
        <div
          className={cn(
            "flex w-full",
            timeline
              ? "min-w-0 items-start py-0.5 text-sm leading-6"
              : "items-center gap-2 px-3 py-2"
          )}
        >
          {row}
        </div>
      )}
      {expandable && expanded && (
        <div
          id={panelId}
          className={cn(
            "flex flex-col gap-2 px-3 py-2",
            timeline
              ? "mt-1 mb-1.5 rounded-[0.625rem] bg-activity-surface ws-msg-card ws-msg-panel"
              : "border-t border-border"
          )}
        >
          {/* The instruction the automation / board task will run. Shown as
              plain pre-wrapped text, NOT Markdown: it is an argument the user
              is auditing, so it must read exactly as it was sent. */}
          {prompt !== "" && (
            <div>
              <div className="mb-1 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("promptLabel")}
              </div>
              <ScrollArea className="max-h-40 rounded-md bg-muted/40">
                <div className="whitespace-pre-wrap break-words px-2 py-1.5 text-xs text-foreground/90">
                  {prompt}
                </div>
              </ScrollArea>
            </div>
          )}
          {/* 代答时用户授权的原话：结果里不回显，只在参数里有。 */}
          {authorization !== "" && (
            <div>
              <div className="mb-1 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("authorizationLabel")}
              </div>
              <div className="whitespace-pre-wrap break-words rounded-md bg-muted/40 px-2 py-1.5 text-xs text-foreground/90">
                {authorization}
              </div>
            </div>
          )}
          {/* The files handed to the board task, as the paths that were sent:
              the result only says how many made it in. */}
          {attachments.length > 0 && (
            <div>
              <div className="mb-1 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("attachmentsLabel")}
              </div>
              <ul className="flex flex-col gap-0.5 rounded-md bg-muted/40 px-2 py-1.5 font-mono text-xs text-foreground/90">
                {attachments.map((path) => (
                  <li key={path} className="break-all">
                    {path}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {/* The report through the chat's Markdown renderer, as the task
              drawer shows the same summary: the agent writes it the way it
              writes anything else — `code`, bullets, bold. */}
          {report !== "" && <MarkdownBlock>{report}</MarkdownBlock>}
          {ack && <TaskAckLine ack={ack} />}
          {answered && <DispatchAnsweredLine answered={answered} />}
          {pending && <DispatchPendingLine pending={pending} />}
          {resultText !== "" && <MarkdownBlock>{resultText}</MarkdownBlock>}
        </div>
      )}
    </div>
  )
}
