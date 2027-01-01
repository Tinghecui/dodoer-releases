"use client"

/**
 * The extra tools codeg hands an agent inside a conversation, as one panel:
 * live feedback, ask-user-question, get-session-info, the built-in browser
 * (and, inside it, running code), and the two create-from-chat writers. All of
 * them are injected by `codeg-mcp` when an agent starts, so what the user is
 * really deciding here is one thing — how much of the app an agent may reach
 * from a conversation.
 *
 * They used to be four sections, each with its own heading, description, card
 * and Save bar: four times the chrome for five switches, which is what made
 * `/settings/general` read as far longer than it configures. It now sits on
 * `/settings/collaboration` under the delegation panel it shares a companion
 * process with.
 *
 * The names, one-liners and icons come from `lib/agent-tool-groups`, shared
 * with the status-bar codeg-mcp popover — the two lists are the same switches
 * and had drifted into calling three of them by different names.
 *
 * Persistence stays split the way the backend has it — `feedback.enabled`,
 * `question.enabled`, `session_info.enabled`, `browser_tools.*`,
 * `computer_tools.enabled`, `chat_authoring.*` and `dispatch.allow_answer`
 * (#1730, which also carries the three dispatcher-watch settings of #1910)
 * remain seven endpoints. Save
 * writes only the groups whose value actually moved, so a
 * failing endpoint can't roll back its neighbours, and a group whose *load*
 * failed (its switch is showing a default, not what is stored) is left alone
 * unless the user touched it.
 */

import { Fragment, useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Clock, Hourglass, Radar, Wrench } from "lucide-react"
import { toast } from "sonner"

import { SettingCard, SettingRow } from "@/components/shared/setting-card"
import {
  SettingsError,
  SettingsSaveBar,
  SettingsSection,
} from "@/components/shared/settings-section"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import {
  AGENT_TOOLS_NAMESPACE,
  AGENT_TOOL_GROUPS,
} from "@/lib/agent-tool-groups"
import { subscribe } from "@/lib/platform"
import {
  BROWSER_TOOLS_SETTINGS_CHANGED_EVENT,
  CHAT_AUTHORING_SETTINGS_CHANGED_EVENT,
  DISPATCH_SETTINGS_CHANGED_EVENT,
} from "@/lib/types"
import {
  computerSettingsAreThisComputer,
  getComputerToolsSettings,
  setComputerToolsEnabled,
  subscribeComputerToolsSettings,
  useComputerAvailable,
} from "@/lib/computer/computer-api"
import type { ComputerToolsSettings } from "@/lib/computer/types"
import {
  getBrowserToolsSettings,
  getChatAuthoringSettings,
  getDispatchSettings,
  getFeedbackSettings,
  getQuestionSettings,
  getSessionInfoSettings,
  setBrowserToolsSettings,
  setChatAuthoringSettings,
  setDispatchSettings,
  setFeedbackSettings,
  setQuestionSettings,
  setSessionInfoSettings,
  type BrowserToolsSettings,
  type ChatAuthoringSettings,
  type DispatchSettings,
  type DispatchSettingsPatch,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { primeFeedbackEnabled } from "@/hooks/use-feedback-enabled"

/** One field per switch, flattened across the five backend groups. */
interface AgentToolValues {
  feedback: boolean
  question: boolean
  sessionInfo: boolean
  /** 「允许调度员代答」（#1730，`dispatch.allow_answer`）。 */
  dispatchAnswer: boolean
  browserTools: boolean
  browserEval: boolean
  computer: boolean
  automations: boolean
  workTasks: boolean
}

/**
 * What the switches show until the load lands — and what a group that failed to
 * load keeps showing. Mirrors the Rust-side defaults (the two read-only lookups
 * ship on; feedback and the two writers ship off), so the panel doesn't flip
 * under the user a beat after it opens.
 */
const DEFAULTS: AgentToolValues = {
  feedback: false,
  question: true,
  sessionInfo: true,
  dispatchAnswer: true,
  browserTools: false,
  browserEval: false,
  computer: false,
  automations: false,
  workTasks: false,
}

/** The rows, in the order they read: what an agent may say to you, what it may
 *  look up, what it may do with the browser, what it may write.
 *
 *  Presentation (name, one-liner, paragraph, icon, which switch gates which)
 *  comes from `lib/agent-tool-groups`, which the status-bar codeg-mcp popover
 *  reads too — the two surfaces had drifted into calling three of the same
 *  switches by different names, and one table is the only fix that stays
 *  fixed. What lives here is the half that is this panel's own: which field of
 *  the form each slug edits, and the element id its label points at. */
const TOOL_ROWS = [
  { key: "feedback", slug: "feedback", id: "agent-tools-feedback" },
  { key: "question", slug: "ask", id: "agent-tools-question" },
  { key: "sessionInfo", slug: "sessions", id: "agent-tools-session-info" },
  {
    key: "dispatchAnswer",
    slug: "dispatch_answer",
    id: "agent-tools-dispatch-answer",
  },
  { key: "browserTools", slug: "browser", id: "agent-tools-browser" },
  { key: "browserEval", slug: "browser_eval", id: "agent-tools-browser-eval" },
  { key: "computer", slug: "computer", id: "agent-tools-computer" },
  { key: "automations", slug: "automations", id: "agent-tools-automations" },
  { key: "workTasks", slug: "taskboard", id: "agent-tools-work-tasks" },
] as const satisfies ReadonlyArray<{
  key: keyof AgentToolValues
  slug: string
  id: string
}>

/** Slug → the form field it edits, for resolving a `requires` relation (which
 *  is expressed in slugs, because the backend sends it that way) back to a
 *  row of this form. */
const FIELD_OF_SLUG: Record<string, keyof AgentToolValues | undefined> =
  Object.fromEntries(TOOL_ROWS.map((row) => [row.slug, row.key]))

/**
 * 调度员巡检三项（#1910），和「允许调度员代答」同一个接口。两个分钟数按输入框
 * 里的原文存，保存时才换成数字：用户打到一半（空的、超范围的）也照样显示。
 */
interface WatchValues {
  enabled: boolean
  stall: string
  heartbeat: string
}

/** 和 Rust 那边的默认值一样：开、20 分钟、60 分钟。 */
const WATCH_DEFAULTS: WatchValues = {
  enabled: true,
  stall: "20",
  heartbeat: "60",
}

/** 两个分钟数不是 0 时的范围，和 Rust 的 `WATCH_*_MINUTES_RANGE` 一致。 */
const WATCH_STALL_RANGE = { min: 5, max: 240 } as const
const WATCH_HEARTBEAT_RANGE = { min: 15, max: 1440 } as const

/** 从读回来的设置里取巡检三项；老服务器没有这几项时是 `null`。 */
function watchFrom(settings: DispatchSettings): WatchValues | null {
  const {
    watch_enabled: enabled,
    watch_stall_minutes: stall,
    watch_heartbeat_minutes: heartbeat,
  } = settings
  if (
    typeof enabled !== "boolean" ||
    typeof stall !== "number" ||
    typeof heartbeat !== "number"
  )
    return null
  return { enabled, stall: String(stall), heartbeat: String(heartbeat) }
}

/** 输入框里的分钟数：0，或者范围内的整数；别的（空、小数、超范围）是 `null`。 */
function parseMinutes(
  raw: string,
  range: { min: number; max: number }
): number | null {
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return null
  const minutes = Number(text)
  return minutes === 0 || (minutes >= range.min && minutes <= range.max)
    ? minutes
    : null
}

/** Drop `keys` from the switches whose stored value is unknown. */
const known =
  (keys: Array<keyof AgentToolValues>) =>
  (prev: ReadonlySet<keyof AgentToolValues>) =>
    new Set([...prev].filter((key) => !keys.includes(key)))

export function AgentToolsSettingsSection() {
  const t = useTranslations("AgentToolsSettings")
  const tools = useTranslations(AGENT_TOOLS_NAMESPACE)
  const computerSwitch = useTranslations("ComputerUse.settings.switch")
  const served = useComputerAvailable()
  // 桌面版（远端窗口也算）这个开关读写的是这台电脑上 app 的那一份（见
  // computerSettingsAreThisComputer），能不能用也按这台电脑算，和设置 →
  // 电脑操作那一页一致；网页版才看服务器开没开放。
  const computerServed = computerSettingsAreThisComputer() || served
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [values, setValues] = useState<AgentToolValues>(DEFAULTS)
  // Last known-good values: set from a successful load, and per group from a
  // successful write. The diff against `values` is what Save acts on.
  const [baseline, setBaseline] = useState<AgentToolValues>(DEFAULTS)
  const [loadError, setLoadError] = useState<string | null>(null)
  /** 「允许调度员代答」读不到（老服务器没有这个接口）：这一行不画。 */
  const [dispatchMissing, setDispatchMissing] = useState(false)
  /** 巡检三项现在的值和上次读到 / 存下的值（#1910），和 `values` / `baseline` 一样比。 */
  const [watch, setWatch] = useState<WatchValues>(WATCH_DEFAULTS)
  const [watchBase, setWatchBase] = useState<WatchValues>(WATCH_DEFAULTS)
  /** 读回来的设置里没有巡检三项（老服务器）：这三项不画、也不保存。 */
  const [watchMissing, setWatchMissing] = useState(false)
  // Switches whose group failed to load and no broadcast has told us since:
  // they show a default, not what is stored, and their group is written whole
  // — so they stay untouchable rather than be saved over the other switch. A
  // group of one switch writes only what the user moves, and stays usable.
  const [unread, setUnread] = useState<ReadonlySet<keyof AgentToolValues>>(
    () => new Set()
  )
  // Read through refs so the subscription below can compare `values` against
  // `baseline` without re-subscribing on every state change.
  const valuesRef = useRef(values)
  const baselineRef = useRef(baseline)
  const watchRef = useRef(watch)
  const watchBaseRef = useRef(watchBase)
  useEffect(() => {
    valuesRef.current = values
    baselineRef.current = baseline
    watchRef.current = watch
    watchBaseRef.current = watchBase
  }, [values, baseline, watch, watchBase])
  /** Bumped by every broadcast, one count per settings record. The initial
   * load samples them before its reads and, for a record whose count moved
   * while they were in flight, yields that record's fields to the broadcast —
   * that read is older than it. A broadcast about one record says nothing
   * about another's read. */
  const remoteGenRef = useRef({
    chat: 0,
    browser: 0,
    computer: 0,
    dispatch: 0,
  })

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const gen = { ...remoteGenRef.current }
      const [
        feedback,
        question,
        sessionInfo,
        browserTools,
        computer,
        chat,
        dispatch,
      ] = await Promise.allSettled([
        getFeedbackSettings(),
        getQuestionSettings(),
        getSessionInfoSettings(),
        getBrowserToolsSettings(),
        getComputerToolsSettings(),
        getChatAuthoringSettings(),
        getDispatchSettings(),
      ])
      if (cancelled) return

      // One endpoint being down shouldn't blank the other four switches, so
      // each group lands on its own and only the failures are reported.
      const next = { ...DEFAULTS }
      const failures: string[] = []
      const failed: Array<keyof AgentToolValues> = []
      if (feedback.status === "fulfilled")
        next.feedback = feedback.value.enabled
      else {
        failures.push(toErrorMessage(feedback.reason))
      }
      if (question.status === "fulfilled")
        next.question = question.value.enabled
      else {
        failures.push(toErrorMessage(question.reason))
      }
      if (sessionInfo.status === "fulfilled")
        next.sessionInfo = sessionInfo.value.enabled
      else {
        failures.push(toErrorMessage(sessionInfo.reason))
      }
      if (browserTools.status === "fulfilled") {
        next.browserTools = browserTools.value.enabled
        next.browserEval = browserTools.value.eval
      } else {
        failures.push(toErrorMessage(browserTools.reason))
        failed.push("browserTools", "browserEval")
      }
      if (computer.status === "fulfilled")
        next.computer = computer.value.enabled
      else {
        failures.push(toErrorMessage(computer.reason))
      }
      // 读不到「允许调度员代答」时不报错，这一行不显示：连的是还没有调度员的
      // 老服务器时，这个接口本来就没有，整页报「读取失败」只会吓人。
      if (dispatch.status === "fulfilled")
        next.dispatchAnswer = dispatch.value.allow_answer
      setDispatchMissing(dispatch.status !== "fulfilled")
      // 巡检三项同理：读回来没有（老服务器）就不显示，不算读取失败。
      const loadedWatch =
        dispatch.status === "fulfilled" ? watchFrom(dispatch.value) : null
      if (chat.status === "fulfilled") {
        next.automations = chat.value.automations_enabled
        next.workTasks = chat.value.work_tasks_enabled
      } else {
        failures.push(toErrorMessage(chat.reason))
        failed.push("automations", "workTasks")
      }

      const moved = remoteGenRef.current
      // `prev` already holds the broadcast's value for the fields a broadcast
      // carried (or the user's pending edit, in `values`), so keeping it is
      // the merge. These are exactly the switches the status-bar popover can
      // also write — a read that started before that write is older than it.
      const keepBroadcast = (prev: AgentToolValues): AgentToolValues => ({
        ...next,
        ...(moved.chat !== gen.chat
          ? { automations: prev.automations, workTasks: prev.workTasks }
          : {}),
        ...(moved.browser !== gen.browser
          ? { browserTools: prev.browserTools, browserEval: prev.browserEval }
          : {}),
        ...(moved.computer !== gen.computer ? { computer: prev.computer } : {}),
        ...(moved.dispatch !== gen.dispatch
          ? { dispatchAnswer: prev.dispatchAnswer }
          : {}),
      })
      setValues(keepBroadcast)
      setBaseline(keepBroadcast)
      // 读取期间来过广播的话，广播的值比这次读到的新，留着它。
      if (moved.dispatch === gen.dispatch) {
        setWatchMissing(loadedWatch === null)
        if (loadedWatch) {
          setWatch(loadedWatch)
          setWatchBase(loadedWatch)
        }
      }
      // A broadcast that landed meanwhile told us what its group holds.
      const told: Array<keyof AgentToolValues> = [
        ...(moved.chat !== gen.chat
          ? (["automations", "workTasks"] as const)
          : []),
        ...(moved.browser !== gen.browser
          ? (["browserTools", "browserEval"] as const)
          : []),
        ...(moved.computer !== gen.computer ? (["computer"] as const) : []),
      ]
      setUnread(new Set(failed.filter((key) => !told.includes(key))))
      setLoadError(failures.length > 0 ? failures.join("; ") : null)
      setLoading(false)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  /**
   * Converge on a create-from-chat write that happened elsewhere.
   *
   * The status-bar codeg-mcp popover carries the same two switches, and the
   * save below writes the pair whenever *either* is dirty. Without this, a
   * form left open since before that popover toggle would submit its stale
   * value for the switch the user never touched and silently revert it.
   *
   * A switch the user *has* moved keeps their pending value — only the
   * baseline follows the remote, so the row stays dirty and their edit still
   * wins on save.
   */
  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | undefined
    void subscribe<ChatAuthoringSettings>(
      CHAT_AUTHORING_SETTINGS_CHANGED_EVENT,
      (remote) => {
        remoteGenRef.current.chat += 1
        setUnread(known(["automations", "workTasks"]))
        const incoming = {
          automations: remote.automations_enabled,
          workTasks: remote.work_tasks_enabled,
        }
        const current = valuesRef.current
        const base = baselineRef.current
        setValues((prev) => ({
          ...prev,
          ...(current.automations === base.automations
            ? { automations: incoming.automations }
            : {}),
          ...(current.workTasks === base.workTasks
            ? { workTasks: incoming.workTasks }
            : {}),
        }))
        setBaseline((prev) => ({ ...prev, ...incoming }))
      }
    )
      .then((fn) => {
        if (disposed) fn()
        else unsubscribe = fn
      })
      // Transport not ready is not a reason to break the form; it just means
      // this window keeps whatever it loaded.
      .catch(() => {})
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  /**
   * The same convergence for the two browser switches, which are two keys of
   * one record and now have the same two editors: this form, which writes the
   * pair, and the popover, which writes one key. Without it a form left open
   * since before a popover toggle submits its stale value for the switch the
   * user never touched and silently reverts it.
   */
  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | undefined
    void subscribe<BrowserToolsSettings>(
      BROWSER_TOOLS_SETTINGS_CHANGED_EVENT,
      (remote) => {
        remoteGenRef.current.browser += 1
        setUnread(known(["browserTools", "browserEval"]))
        const incoming = {
          browserTools: remote.enabled,
          browserEval: remote.eval,
        }
        const current = valuesRef.current
        const base = baselineRef.current
        setValues((prev) => ({
          ...prev,
          ...(current.browserTools === base.browserTools
            ? { browserTools: incoming.browserTools }
            : {}),
          ...(current.browserEval === base.browserEval
            ? { browserEval: incoming.browserEval }
            : {}),
        }))
        setBaseline((prev) => ({ ...prev, ...incoming }))
      }
    )
      .then((fn) => {
        if (disposed) fn()
        else unsubscribe = fn
      })
      .catch(() => {})
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  /**
   * And for the computer-use switch, which the popover writes too. Only the
   * switch is this form's: the grant timeout and the blocklist in the same
   * record belong to the Computer use section and are never sent from here.
   */
  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | undefined
    void subscribeComputerToolsSettings((remote: ComputerToolsSettings) => {
      remoteGenRef.current.computer += 1
      setUnread(known(["computer"]))
      const current = valuesRef.current
      const base = baselineRef.current
      setValues((prev) =>
        current.computer === base.computer
          ? { ...prev, computer: remote.enabled }
          : prev
      )
      setBaseline((prev) => ({ ...prev, computer: remote.enabled }))
    })
      .then((fn) => {
        if (disposed) fn()
        else unsubscribe = fn
      })
      .catch(() => {})
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  /** 「允许调度员代答」在别处（另一个窗口、网页端）改了，照上面几个一样收敛。 */
  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | undefined
    void subscribe<DispatchSettings>(
      DISPATCH_SETTINGS_CHANGED_EVENT,
      (remote) => {
        remoteGenRef.current.dispatch += 1
        setDispatchMissing(false)
        const current = valuesRef.current
        const base = baselineRef.current
        setValues((prev) =>
          current.dispatchAnswer === base.dispatchAnswer
            ? { ...prev, dispatchAnswer: remote.allow_answer }
            : prev
        )
        setBaseline((prev) => ({
          ...prev,
          dispatchAnswer: remote.allow_answer,
        }))
        // 巡检三项（#1910）：用户没动过的项跟着别处的值走，动过的留着待保存。
        const incoming = watchFrom(remote)
        if (incoming) {
          setWatchMissing(false)
          const cur = watchRef.current
          const wb = watchBaseRef.current
          setWatch((prev) => ({
            enabled:
              cur.enabled === wb.enabled ? incoming.enabled : prev.enabled,
            stall: cur.stall === wb.stall ? incoming.stall : prev.stall,
            heartbeat:
              cur.heartbeat === wb.heartbeat
                ? incoming.heartbeat
                : prev.heartbeat,
          }))
          setWatchBase(incoming)
        }
      }
    )
      .then((fn) => {
        if (disposed) fn()
        else unsubscribe = fn
      })
      .catch(() => {})
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  const watchShown = !dispatchMissing && !watchMissing
  const stallMinutes = parseMinutes(watch.stall, WATCH_STALL_RANGE)
  const heartbeatMinutes = parseMinutes(watch.heartbeat, WATCH_HEARTBEAT_RANGE)
  // 超出范围的不保存：保存按钮变灰，输入框下面写明能填什么。
  const watchInvalid =
    watchShown && (stallMinutes === null || heartbeatMinutes === null)
  const watchDirty =
    watchShown &&
    (watch.enabled !== watchBase.enabled ||
      watch.stall !== watchBase.stall ||
      watch.heartbeat !== watchBase.heartbeat)

  const dirty =
    watchDirty ||
    values.feedback !== baseline.feedback ||
    values.question !== baseline.question ||
    values.sessionInfo !== baseline.sessionInfo ||
    values.dispatchAnswer !== baseline.dispatchAnswer ||
    values.browserTools !== baseline.browserTools ||
    values.browserEval !== baseline.browserEval ||
    values.computer !== baseline.computer ||
    values.automations !== baseline.automations ||
    values.workTasks !== baseline.workTasks

  const save = useCallback(async () => {
    setSaving(true)
    try {
      const writes: Array<Promise<Partial<AgentToolValues>>> = []

      if (values.feedback !== baseline.feedback) {
        writes.push(
          setFeedbackSettings({ enabled: values.feedback }).then((applied) => {
            // Refresh the module-cached flag so open conversations show/hide
            // the feedback bar without a full reload.
            primeFeedbackEnabled(applied.enabled)
            return { feedback: applied.enabled }
          })
        )
      }
      if (values.question !== baseline.question) {
        writes.push(
          setQuestionSettings({ enabled: values.question }).then((applied) => ({
            question: applied.enabled,
          }))
        )
      }
      if (values.sessionInfo !== baseline.sessionInfo) {
        writes.push(
          setSessionInfoSettings({ enabled: values.sessionInfo }).then(
            (applied) => ({ sessionInfo: applied.enabled })
          )
        )
      }
      // 代答开关和巡检三项是同一份设置，一次请求里只发改了的项（#1910）：
      // 后端只改给了的项，没动的不会被冲掉。
      const dispatchPatch: DispatchSettingsPatch = {}
      if (values.dispatchAnswer !== baseline.dispatchAnswer)
        dispatchPatch.allow_answer = values.dispatchAnswer
      if (watchShown) {
        if (watch.enabled !== watchBase.enabled)
          dispatchPatch.watch_enabled = watch.enabled
        if (watch.stall !== watchBase.stall && stallMinutes !== null)
          dispatchPatch.watch_stall_minutes = stallMinutes
        if (
          watch.heartbeat !== watchBase.heartbeat &&
          heartbeatMinutes !== null
        )
          dispatchPatch.watch_heartbeat_minutes = heartbeatMinutes
      }
      // 写进对象里而不是 `let`：回调里赋的值 TypeScript 在外面看不到。
      const dispatchOutcome: { watch: WatchValues | null } = { watch: null }
      if (Object.keys(dispatchPatch).length > 0) {
        writes.push(
          setDispatchSettings(dispatchPatch).then((applied) => {
            dispatchOutcome.watch = watchFrom(applied)
            return { dispatchAnswer: applied.allow_answer }
          })
        )
      }
      if (
        values.browserTools !== baseline.browserTools ||
        values.browserEval !== baseline.browserEval
      ) {
        writes.push(
          setBrowserToolsSettings({
            enabled: values.browserTools,
            // What the row shows while the group is off, sent as what it
            // shows. The backend drops it too; agreeing with it here is what
            // keeps the switch from springing back on after a save.
            eval: values.browserEval && values.browserTools,
          }).then((applied) => ({
            browserTools: applied.enabled,
            browserEval: applied.eval,
          }))
        )
      }
      if (values.computer !== baseline.computer) {
        // The switch alone: the same record's timeout and blocklist are the
        // Computer use section's to write.
        writes.push(
          setComputerToolsEnabled(values.computer).then((applied) => ({
            computer: applied.enabled,
          }))
        )
      }
      if (
        values.automations !== baseline.automations ||
        values.workTasks !== baseline.workTasks
      ) {
        writes.push(
          setChatAuthoringSettings({
            automations_enabled: values.automations,
            work_tasks_enabled: values.workTasks,
          }).then((applied) => ({
            automations: applied.automations_enabled,
            workTasks: applied.work_tasks_enabled,
          }))
        )
      }

      const results = await Promise.allSettled(writes)
      // Mirror what each endpoint actually persisted (it may clamp or filter)
      // and promote it to the new baseline; a group that failed keeps its old
      // baseline, so the next Save retries exactly that group.
      const applied = results.reduce<Partial<AgentToolValues>>(
        (acc, result) =>
          result.status === "fulfilled" ? { ...acc, ...result.value } : acc,
        {}
      )
      setValues((prev) => ({ ...prev, ...applied }))
      setBaseline((prev) => ({ ...prev, ...applied }))
      // 存下的巡检三项成了新基准；没存成的留着原来的基准，下次保存再试。
      const savedWatch = dispatchOutcome.watch
      if (savedWatch) {
        setWatch(savedWatch)
        setWatchBase(savedWatch)
      }

      const failures = results
        .filter((result) => result.status === "rejected")
        .map((result) => toErrorMessage(result.reason))
      if (failures.length > 0) {
        toast.error(t("saveFailed"), { description: failures.join("; ") })
      } else {
        toast.success(t("saved"))
      }
    } finally {
      setSaving(false)
    }
  }, [
    values,
    baseline,
    watch,
    watchBase,
    watchShown,
    stallMinutes,
    heartbeatMinutes,
    t,
  ])

  return (
    <SettingsSection
      icon={Wrench}
      title={t("title")}
      description={t("description")}
    >
      {loadError && (
        <SettingsError>{t("loadFailed", { detail: loadError })}</SettingsError>
      )}

      {/* One card, because these are one decision split by which surface the
          agent reaches: the conversation, the app state behind it, or the page
          on screen next to it. */}
      <SettingCard>
        {TOOL_ROWS.map((row) => {
          const meta = AGENT_TOOL_GROUPS[row.slug]
          if (!meta) return null
          if (row.key === "dispatchAnswer" && dispatchMissing) return null
          // A row that only means anything while another is on: shown off and
          // not touchable until it is.
          const gate = meta.requires ? FIELD_OF_SLUG[meta.requires] : undefined
          // 电脑操作只在开放了它的地方有：服务器没开放时关着的显示关、置灰；
          // 开着的还能关掉（只能关、不能开），免得服务器以后开放时自己生效。
          const unserved = row.slug === "computer" && !computerServed
          const lockedOff = unserved && !values[row.key]
          const available = (!gate || values[gate]) && !lockedOff
          return (
            <Fragment key={row.key}>
              <SettingRow
                icon={meta.icon}
                title={tools(meta.label)}
                description={
                  unserved
                    ? computerSwitch("unavailableHere")
                    : tools(meta.hint)
                }
                htmlFor={row.id}
                control={
                  // 读回来之前不画开关的开或关（#3541）：默认是开的几项存成关时，
                  // 刷新后会先闪成开再变关，看着像没存上。
                  loading ? (
                    <SwitchPlaceholder />
                  ) : (
                    <Switch
                      id={row.id}
                      checked={values[row.key] && available}
                      onCheckedChange={(next) =>
                        setValues((prev) => ({ ...prev, [row.key]: next }))
                      }
                      // Not while a save is on its way: its answer replaces the
                      // switches it wrote, and a flip made meanwhile would be
                      // overwritten without a trace.
                      disabled={
                        loading || saving || !available || unread.has(row.key)
                      }
                    />
                  )
                }
              />
              {/* 巡检三项挂在「允许调度员代答」下面（#1910）。 */}
              {row.key === "dispatchAnswer" && watchShown && (
                <>
                  <SettingRow
                    icon={Radar}
                    title={t("watch.label")}
                    description={t("watch.hint")}
                    htmlFor="agent-tools-dispatch-watch"
                    control={
                      loading ? (
                        <SwitchPlaceholder />
                      ) : (
                        <Switch
                          id="agent-tools-dispatch-watch"
                          checked={watch.enabled}
                          onCheckedChange={(next) =>
                            setWatch((prev) => ({ ...prev, enabled: next }))
                          }
                          disabled={loading || saving}
                        />
                      )
                    }
                  />
                  <WatchMinutesRow
                    id="agent-tools-dispatch-watch-stall"
                    loading={loading}
                    icon={Hourglass}
                    title={t("watchStall.label")}
                    description={t("watchStall.hint")}
                    value={watch.stall}
                    invalid={stallMinutes === null}
                    error={t("rangeError", WATCH_STALL_RANGE)}
                    disabled={loading || saving || !watch.enabled}
                    onChange={(stall) =>
                      setWatch((prev) => ({ ...prev, stall }))
                    }
                  />
                  <WatchMinutesRow
                    id="agent-tools-dispatch-watch-heartbeat"
                    loading={loading}
                    icon={Clock}
                    title={t("watchHeartbeat.label")}
                    description={t("watchHeartbeat.hint")}
                    value={watch.heartbeat}
                    invalid={heartbeatMinutes === null}
                    error={t("rangeError", WATCH_HEARTBEAT_RANGE)}
                    disabled={loading || saving || !watch.enabled}
                    onChange={(heartbeat) =>
                      setWatch((prev) => ({ ...prev, heartbeat }))
                    }
                  />
                </>
              )}
            </Fragment>
          )
        })}
      </SettingCard>

      <SettingsSaveBar
        onSave={() => void save()}
        saving={saving}
        disabled={loading || !dirty || watchInvalid}
        label={t("save")}
        savingLabel={t("saving")}
      />
    </SettingsSection>
  )
}

/** 巡检的一个分钟数（#1910）：右边一个数字框，超出范围时下面写明能填什么。 */
function WatchMinutesRow({
  id,
  icon,
  title,
  description,
  value,
  invalid,
  error,
  disabled,
  loading,
  onChange,
}: {
  id: string
  icon: typeof Clock
  title: string
  description: string
  value: string
  invalid: boolean
  error: string
  disabled: boolean
  /** 还没读回来：数字框换成同尺寸的占位，不先显示默认分钟数。 */
  loading: boolean
  onChange: (value: string) => void
}) {
  const errorId = `${id}-error`
  return (
    <SettingRow
      icon={icon}
      title={title}
      description={description}
      htmlFor={id}
      control={
        loading ? (
          <Skeleton aria-hidden className="h-9 w-24 rounded-4xl" />
        ) : (
          <Input
            id={id}
            type="number"
            inputMode="numeric"
            min={0}
            step={1}
            className="w-24"
            value={value}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
          />
        )
      }
    >
      {invalid && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </SettingRow>
  )
}

/** 开关读回来之前的占位：和开关一样大，不带开或关。 */
function SwitchPlaceholder() {
  return <Skeleton aria-hidden className="h-5 w-9 rounded-full" />
}
