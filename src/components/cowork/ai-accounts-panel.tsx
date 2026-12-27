"use client"

// 设置 → 智能体顶上的「模型和账户」（抢先版 7a；原来叫「AI 账户」，设置收拢第 1 步
// 改名）：Claude Code、Codex、Grok 的账户和 Claude 的 ccr 直接在工作界面里配，
// 不用去门户。控制面没有这组命令（status 的
// capabilities 里没有 ai_accounts）时照旧显示去门户的说明。
// 平时只占一行：三家各一个按钮，写着在用的是哪个；点开一家才显示账户和表单。
// 谁能改什么全在服务端：名字一律是本人。出错显示服务端给的中文原话。
// 给了 target（抢先版 7b）就是团队管理里兼管理员替这个员工配：同一个面板改走
// cowork_admin，不带 ccr（团队管理那一行自己有 ccr 面板）。

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { KeyRound, Loader2 } from "lucide-react"

import { AgentAccountsPortalNotice } from "@/components/cowork/agent-accounts-portal-notice"
import { CcrLoginCard } from "@/components/cowork/ccr-login-card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  AI_ACCOUNTS_CAPABILITY,
  adminAiAccountSet,
  adminAiAccountTest,
  adminAiAccounts,
  aiHistoryOf,
  aiAccountSet,
  aiAccountTest,
  aiAccounts,
  coworkCapabilities,
  ccrNewVersion,
  dismissSelfCcrUpdate,
  primeSelfCcr,
  selfCcr,
  selfCcrRelayDevice,
  selfCcrUnbind,
  selfCcrUpdate,
  useSelfCcrEnabled,
  useSelfCcrInUse,
  useSelfCcrUpdate,
  type AiAccount,
  type AiAccountInput,
  type AiAccounts,
  type AiChange,
  type AiHistoryEntry,
  type AiKeyField,
  type AiKind,
  type AiTestResult,
  type AiTool,
  type RelayDeviceStatus,
  type SelfCcr,
  type SelfCcrAction,
} from "@/lib/cowork/ai-accounts"
import {
  dismissCcrModelsAdded,
  useCcrModelsAdded,
} from "@/lib/cowork/ccr-models"
import { ccrVersionNewer } from "@/lib/cowork/ccr-version"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useCoworkInfo } from "@/lib/cowork/info"
import {
  onModelsAccountsRequest,
  takeModelsAccountsRequest,
} from "@/lib/cowork/models-accounts-link"
import { openCoworkAiAccounts } from "@/lib/cowork/sign-in"
import {
  TEAM_SIGNED_OUT_CODE,
  toCoworkTeamError,
  type CoworkTeamError,
} from "@/lib/cowork/team"
import { cn, copyTextToClipboard } from "@/lib/utils"

type Text = ReturnType<typeof useCoworkText>

const KEY_FIELDS: readonly AiKeyField[] = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
]
// ccr 后台装：过几秒再问一次
const CCR_INSTALL_POLL_MS = 3000
// 第一次拿到的最新版本是空的（控制面刚起来、还没问过中继）：隔这么久再拿一次
const CCR_LATEST_RETRY_MS = 4000
const CCR_LATEST_RETRY_MAX = 3
// 没登录时叫人在终端里跑的命令。控制面给本人的 ccr 应答不带安装路径，ccr 一律装在
// 家目录的这个位置（control/src/ccr.ts 的 ccrBin）
const CCR_LOGIN_COMMAND = "~/.claude-relay/bin/ccr"
// 「已复制」显示多久
const COPIED_MS = 2000

function errorText(err: unknown, t: Text): string {
  const e: CoworkTeamError = toCoworkTeamError(err)
  if (e.code === TEAM_SIGNED_OUT_CODE) return t("aiAccSignedOut")
  return e.message || e.code
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

// 下面智能体设置里受管卡片的「去上方改」：打开本人面板里这一家。团队管理里替别人
// 配的面板（target）不听。
const openRequests = new Set<(kind: AiKind) => void>()

export function openAiAccountsTool(kind: AiKind) {
  for (const open of openRequests) open(kind)
}

/**
 * 门户模式下设置 → 智能体顶上那一块：控制面能管 AI 账户就放面板，明说没有就照旧
 * 放去门户的说明。没问到（断网、登录过期）两样都不放，给个「重试」：那时说去门户
 * 配置，门户又会说来这里配。非门户部署什么都不画。
 */
export function AgentAccountsSection() {
  const t = useCoworkText()
  const info = useCoworkInfo()
  const portal = info?.portal === true
  const [state, setState] = useState<
    "asking" | "failed" | "panel" | "portal" | null
  >(null)
  const alive = useRef(false)

  const ask = useCallback(() => {
    void coworkCapabilities().then((caps) => {
      if (!alive.current) return
      if (caps === null) setState("failed")
      else setState(caps.includes(AI_ACCOUNTS_CAPABILITY) ? "panel" : "portal")
    })
  }, [])

  useEffect(() => {
    if (!portal) return
    alive.current = true
    ask()
    return () => {
      alive.current = false
    }
  }, [portal, ask])

  // 没问到的，回到窗口（多半是重新登录、网络好了）自己再问一次
  const failed = state === "failed"
  useEffect(() => {
    if (!portal || !failed) return
    window.addEventListener("focus", ask)
    return () => window.removeEventListener("focus", ask)
  }, [portal, failed, ask])

  if (!portal || state === null) return null
  if (state === "panel") return <AiAccountsPanel />
  if (state === "portal") return <AgentAccountsPortalNotice />
  return (
    <div
      data-testid="cowork-ai-accounts-ask-failed"
      className="mx-3 mt-3 flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs md:mx-4 md:mt-4"
    >
      <span className="font-medium">{t("aiAccTitle")}</span>
      <span className="text-muted-foreground">{t("aiAccAskFailed")}</span>
      <Button
        size="sm"
        variant="outline"
        className="h-7 text-xs"
        disabled={state === "asking"}
        onClick={() => {
          setState("asking")
          ask()
        }}
      >
        {t("aiAccRetry")}
      </Button>
    </div>
  )
}

/** 走 ccr 时 Claude 那一家按钮上写的名字（不写「未设置」）。 */
export const CCR_ACCOUNT_NAME = "ccr"

export function AiAccountsPanel({
  target,
  targetCcrInUse = null,
}: {
  /** 团队管理里替这个员工配；不给是本人的。 */
  target?: string
  /** 这个员工的 Claude 是不是确定走 ccr（团队管理那边知道）；本人的不用给。 */
  targetCcrInUse?: boolean | null
}) {
  const t = useCoworkText()
  const [data, setData] = useState<AiAccounts | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [open, setOpen] = useState<AiKind | null>(null)
  const sectionRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (target) return
    const request = (kind: AiKind) => {
      setOpen(kind)
      sectionRef.current?.scrollIntoView({ block: "nearest" })
    }
    openRequests.add(request)
    // 从别的窗口点「管理模型和账户」「配置模型和账户」过来：要展开哪一栏放在
    // localStorage 里（models-accounts-link.ts）。打开时取一次；设置窗口本来就
    // 开着的，写进去的那一下收到通知。
    const asked = takeModelsAccountsRequest()
    if (asked) request(asked)
    const off = onModelsAccountsRequest(request)
    return () => {
      openRequests.delete(request)
      off()
    }
  }, [target])

  useEffect(() => {
    let alive = true
    ;(target ? adminAiAccounts(target) : aiAccounts()).then(
      (v) => {
        if (alive) setData(v)
      },
      (err: unknown) => {
        if (alive) setLoadError(errorText(err, t))
      }
    )
    return () => {
      alive = false
    }
  }, [t, target])

  // ccr 的启用状态一变（启用、重新写入登录顺手启用、后台装完自动启用、别的窗口改的），
  // 控制面给 Claude 的受管名单可能多了 ccr 的变量，可 ccr 的应答不带名单：重读一次
  // AI 账户，aiAccounts() 里的 remember() 让下面的智能体设置不刷新页面就跟着锁。
  // 在这里听、不在下面的 ccr 那一块里：装一次要一分多钟，收起 Claude 那一栏它就卸掉
  // 了。收起期间不去问，再打开时问到的和上次不一样，就在这里补上。
  const ccrEnabled = useSelfCcrEnabled()
  // 走 ccr 的人（装了、登录了、启用了）：Claude 那个按钮写 ccr，点开不提官方
  // 命令行登没登录。本人的看自己的状态，替员工配的看团队管理给的；不知道、
  // 没配好的都照旧。Claude 那一栏没展开时没有人问过 ccr 的状态，这里问一次。
  const selfCcrInUse = useSelfCcrInUse()
  const claudeViaCcr = (target ? targetCcrInUse : selfCcrInUse) === true
  useEffect(() => {
    if (!target) primeSelfCcr()
  }, [target])
  const ccrEnabledSeen = useRef(ccrEnabled)
  useEffect(() => {
    const before = ccrEnabledSeen.current
    if (target || before === ccrEnabled) return
    ccrEnabledSeen.current = ccrEnabled
    if (before === null) return
    let alive = true
    aiAccounts().then(
      (v) => {
        if (!alive) return
        setData(v)
        setLoadError(null)
      },
      (err: unknown) => {
        if (alive) setLoadError(errorText(err, t))
      }
    )
    return () => {
      alive = false
    }
  }, [ccrEnabled, t, target])

  const tool = data?.tools.find((x) => x.kind === open) ?? null

  return (
    <section
      ref={sectionRef}
      data-testid="cowork-ai-accounts"
      className={cn(
        "rounded-md border bg-muted/40 px-3 py-2 text-xs",
        !target && "mx-3 mt-3 md:mx-4 md:mt-4"
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-medium">{t("aiAccTitle")}</span>
        {data?.tools.map((x) => {
          const current = x.accounts.find((a) => a.id === x.current)
          return (
            <Button
              key={x.kind}
              size="sm"
              variant={open === x.kind ? "secondary" : "outline"}
              className="h-auto min-h-7 max-w-full py-1 text-start text-xs [overflow-wrap:anywhere] whitespace-normal"
              aria-expanded={open === x.kind}
              onClick={() => setOpen(open === x.kind ? null : x.kind)}
            >
              {x.label} ·{" "}
              {x.kind === "claude" && claudeViaCcr
                ? CCR_ACCOUNT_NAME
                : (current?.name ?? t("aiAccNone"))}
            </Button>
          )
        })}
        {!data && !loadError && (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
        )}
        <span className="text-muted-foreground">{t("aiAccNewSessions")}</span>
      </div>
      {loadError && <p className="mt-2 text-destructive">{loadError}</p>}
      {data && tool && (
        <ToolEditor
          key={tool.kind}
          tool={tool}
          target={target}
          viaCcr={tool.kind === "claude" && claudeViaCcr}
          cliVersion={data.clis[tool.kind] ?? null}
          me={data.name}
          history={aiHistoryOf(data, tool.kind)}
          onChange={setData}
        />
      )}
    </section>
  )
}

type FormTarget = { official: boolean; account: AiAccount | null }
type TestState = AiTestResult | "running"

function ToolEditor({
  tool,
  target,
  viaCcr,
  cliVersion,
  me,
  history,
  onChange,
}: {
  tool: AiTool
  target: string | undefined
  /** 走 ccr：官方命令行登没登录和它无关，那一行不显示 */
  viaCcr: boolean
  cliVersion: string | null
  /** 这份账户是谁的 */
  me: string
  /** 这一家最近的修改 */
  history: AiHistoryEntry[]
  onChange: (v: AiAccounts) => void
}) {
  const t = useCoworkText()
  const [busy, setBusy] = useState(false)
  // 每次报错都是新的对象：同一句再报一次也要滚
  const [error, setError] = useState<{ text: string } | null>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)
  const [form, setForm] = useState<FormTarget | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)
  const [tests, setTests] = useState<Record<string, TestState>>({})

  // 这一块自己会滚，报错在表单底下：不滚过去，点了「保存」像没反应
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: "nearest" })
  }, [error])

  const apply = (change: AiChange) => {
    setBusy(true)
    setError(null)
    ;(target ? adminAiAccountSet(target, change) : aiAccountSet(change))
      .then(
        (v) => {
          onChange(v)
          setForm(null)
          setConfirmRemove(null)
        },
        (err: unknown) => setError({ text: errorText(err, t) })
      )
      .finally(() => setBusy(false))
  }

  const test = (id: string) => {
    setTests((s) => ({ ...s, [id]: "running" }))
    ;(target
      ? adminAiAccountTest(target, tool.kind, id)
      : aiAccountTest(tool.kind, id)
    ).then(
      (r) => setTests((s) => ({ ...s, [id]: r })),
      (err: unknown) =>
        setTests((s) => ({
          ...s,
          [id]: { ok: false, message: errorText(err, t) },
        }))
    )
  }

  return (
    <div
      data-testid={`cowork-ai-accounts-${tool.kind}`}
      className="@container mt-2 max-h-96 space-y-2 overflow-y-auto rounded-md border bg-background p-2"
    >
      {cliVersion === null && (
        <p className="text-amber-700 dark:text-amber-400">
          {target ? t("adminAiCliMissing") : t("aiAccCliMissing")}
        </p>
      )}
      {tool.oauth.supported && !viaCcr && (
        <p className="text-muted-foreground">
          {tool.oauth.loggedIn ? t("aiAccOauthIn") : t("aiAccOauthOut")}
        </p>
      )}
      <ul className="space-y-1">
        {tool.accounts.map((a) => {
          const result = tests[a.id]
          const about =
            a.auth === "oauth"
              ? t("aiAccOfficial")
              : [hostOf(a.baseUrl), a.key.set ? a.key.hint : "", a.model]
                  .filter(Boolean)
                  .join(" · ")
          return (
            <li key={a.id}>
              {/* 窄的时候（手机）名字自己占一行、放不下就换行，按钮在下面；
                  宽的时候一行，截掉的看悬停 */}
              <div className="grid items-center gap-x-2 gap-y-0.5 @lg:grid-cols-[1fr_auto]">
                <span
                  className="min-w-0 [overflow-wrap:anywhere] @lg:truncate"
                  title={`${a.name} ${about}`}
                >
                  <span className={cn(a.current && "font-medium")}>
                    {a.name}
                  </span>{" "}
                  <span className="text-muted-foreground">{about}</span>
                </span>
                <span className="flex flex-wrap items-center gap-1">
                  {a.current ? (
                    <span className="w-14 text-center text-emerald-700 dark:text-emerald-400">
                      {t("aiAccInUse")}
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 w-14 text-xs"
                      disabled={busy}
                      onClick={() =>
                        apply({ op: "switch", tool: tool.kind, id: a.id })
                      }
                    >
                      {t("aiAccUse")}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 text-xs"
                    disabled={a.auth === "oauth" || result === "running"}
                    onClick={() => test(a.id)}
                  >
                    {result === "running" ? t("aiAccTesting") : t("aiAccTest")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 text-xs"
                    disabled={busy}
                    onClick={() =>
                      setForm({ official: a.auth === "oauth", account: a })
                    }
                  >
                    {t("aiAccEdit")}
                  </Button>
                  <Button
                    size="sm"
                    variant={confirmRemove === a.id ? "destructive" : "ghost"}
                    className="h-6 text-xs"
                    disabled={busy}
                    onClick={() =>
                      confirmRemove === a.id
                        ? apply({ op: "remove", tool: tool.kind, id: a.id })
                        : setConfirmRemove(a.id)
                    }
                  >
                    {confirmRemove === a.id
                      ? t("aiAccRemoveConfirm")
                      : t("aiAccRemove")}
                  </Button>
                </span>
              </div>
              {result && result !== "running" && (
                <p
                  className={cn(
                    "pl-1 [overflow-wrap:anywhere]",
                    result.ok
                      ? "text-emerald-700 dark:text-emerald-400"
                      : "text-destructive"
                  )}
                >
                  {result.ok
                    ? t("aiAccTestOk", { message: result.message })
                    : t("aiAccTestFail", { message: result.message })}
                </p>
              )}
              {result &&
                result !== "running" &&
                !result.ok &&
                result.detail && (
                  <details className="pl-1">
                    <summary className="cursor-pointer text-muted-foreground">
                      {t("aiAccTestDetail")}
                    </summary>
                    <RawBlock text={result.detail} />
                  </details>
                )}
            </li>
          )
        })}
      </ul>
      {!form && (
        <div className="flex flex-wrap gap-1.5">
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            disabled={busy}
            onClick={() => setForm({ official: false, account: null })}
          >
            {t("aiAccAddCustom")}
          </Button>
          {tool.oauth.supported && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              disabled={busy}
              onClick={() => setForm({ official: true, account: null })}
            >
              {t("aiAccAddOfficial")}
            </Button>
          )}
          {tool.current !== null && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-xs"
              disabled={busy}
              onClick={() => apply({ op: "switch", tool: tool.kind, id: null })}
            >
              {t("aiAccUseNone")}
            </Button>
          )}
        </div>
      )}
      {form && (
        <AccountForm
          // 一个账户一份表单：开着甲的时候点乙的「编辑」，换成乙的内容，
          // 不拿甲填的那些去提交给乙
          key={
            form.account
              ? `edit:${form.account.id}`
              : `add:${form.official ? "official" : "custom"}`
          }
          kind={tool.kind}
          target={form}
          busy={busy}
          onCancel={() => {
            setForm(null)
            setError(null)
          }}
          onError={(text) => setError({ text })}
          onSubmit={(account) =>
            apply(
              form.account
                ? {
                    op: "update",
                    tool: tool.kind,
                    id: form.account.id,
                    account,
                  }
                : { op: "add", tool: tool.kind, account }
            )
          }
        />
      )}
      {error && (
        <p ref={errorRef} className="break-words text-destructive">
          {error.text}
        </p>
      )}
      {tool.kind === "claude" && !target && <SelfCcrPanel />}
      {history.length > 0 && <History rows={history} me={me} />}
    </div>
  )
}

/** 命令行、网关的原文：自己滚；`fromEnd` 一上来停在末尾（日志要看的是最后几行） */
function RawBlock({
  text,
  fromEnd = false,
  testId,
}: {
  text: string
  fromEnd?: boolean
  testId?: string
}) {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (fromEnd && ref.current) ref.current.scrollTop = ref.current.scrollHeight
  }, [fromEnd, text])
  return (
    <pre
      ref={ref}
      dir="ltr"
      tabIndex={0}
      data-testid={testId}
      className="mt-1 max-h-40 overflow-auto rounded border bg-muted/40 p-2 text-start font-mono text-[11px] break-words whitespace-pre-wrap"
    >
      {text}
    </pre>
  )
}

/** 「最近的修改」：默认收着，收着时写最近一次是谁、什么时候改的 */
function History({ rows, me }: { rows: AiHistoryEntry[]; me: string }) {
  const t = useCoworkText()
  const who = (e: AiHistoryEntry) =>
    e.actor === null
      ? "—"
      : e.actor === me
        ? t("aiAccHistYou")
        : t("aiAccHistAdmin")
  return (
    <details
      data-testid="cowork-ai-accounts-history"
      className="group border-t pt-2"
    >
      <summary className="cursor-pointer">
        {t("aiAccHistTitle")}{" "}
        <span className="text-muted-foreground group-open:hidden">
          {who(rows[0])} {shortWhen(rows[0].at)}
        </span>
      </summary>
      <ul className="mt-1 grid grid-cols-[auto_auto_1fr] gap-x-3 gap-y-1">
        {rows.map((e, i) => (
          <li
            key={`${e.at}-${i}`}
            className="col-span-3 grid grid-cols-subgrid"
          >
            <span
              className="whitespace-nowrap text-muted-foreground tabular-nums"
              title={whenText(e.at) ?? undefined}
            >
              {shortWhen(e.at)}
            </span>
            <span className="whitespace-nowrap">{who(e)}</span>
            <span className="min-w-0 break-words">{historyText(e, t)}</span>
          </li>
        ))}
      </ul>
    </details>
  )
}

function historyText(e: AiHistoryEntry, t: Text): string {
  if (e.action === "copy") return t("aiAccHistCopy", { from: e.from ?? "—" })
  if (e.action === "import") return t("aiAccHistImport")
  const c = e.change
  if (!c) return t("aiAccHistOther")
  const name = c.name ?? "—"
  switch (c.op) {
    case "add":
      return t("aiAccHistAdd", { name })
    case "remove":
      return t("aiAccHistRemove", { name })
    case "switch":
      return c.name === null
        ? t("aiAccHistSwitchNone")
        : t("aiAccHistSwitch", { name })
    case "update": {
      const labels: Readonly<Record<string, string>> = {
        name: t("aiAccName"),
        notes: t("aiAccHistNotes"),
        website: t("aiAccHistWebsite"),
        auth: t("aiAccHistAuth"),
        baseUrl: t("aiAccBaseUrl"),
        keyField: t("aiAccKeyField"),
        model: t("aiAccModel"),
        models: t("aiAccModels"),
        env: t("aiAccEnv"),
      }
      const fields = c.fields.map((f) => labels[f] ?? f)
      if (c.key) {
        fields.push(
          c.key === "cleared"
            ? t("aiAccHistKeyCleared")
            : t("aiAccHistKeySet", { hint: c.key.replace(/^set /, "") })
        )
      }
      return t("aiAccHistUpdate", {
        name,
        fields: fields.join(t("ccrModelsSeparator")) || "—",
      })
    }
    default:
      return t("aiAccHistOther")
  }
}

/** 一行一个、去掉空行和 # 开头的注释行 */
function lines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
}

/** 模型列表一行一个：显示名和 ID 不一样时写成「ID = 显示名」 */
function modelLines(models: AiAccount["models"]): string {
  return models
    .map((m) => (m.label && m.label !== m.id ? `${m.id} = ${m.label}` : m.id))
    .join("\n")
}

/**
 * 把文本框里的字读回来，一行一行认：
 * 1. 没动过的行（`before` 里原来那几个写成的）原样用回去。
 * 2. 只改了显示名的认回原来的模型：开头是原来哪个模型的 ID（长的优先），后面是「 = 」（两边有空格）。
 * 3. 有「 = 」的：前面整个是 ID（ID 里可以带「=」），后面是显示名。
 * 4. 挨着写的「=」：开头是原来哪个模型的 ID、那个模型又不在别的行上，算改它的显示名；
 *    不是的话，后面有 ID 里不会有的字（空格、中文…）是显示名，没有就分不清，不猜，放进 `unclear`。
 * 以「#」开头、又不是原来哪个模型的行是注释。
 * 门户的表单（control/src/web/static/ai-accounts.js 的 parseModelLines）是同一套规矩，改一处要改两处。
 */
export function parseModelLines(
  text: string,
  before: AiAccount["models"]
): { models: { id: string; label: string }[]; unclear: string[] } {
  const known = new Map(before.map((m) => [modelLines([m]).trim(), m]))
  const ids = before
    .map((m) => m.id)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  const kept = (l: string) =>
    known.get(l)?.id ??
    ids.find(
      (id) =>
        l === id || (l.startsWith(id) && /^\s+=(\s|$)/.test(l.slice(id.length)))
    )
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
  const taken = new Set(lines.map(kept))
  const unclear: string[] = []
  const models = lines.flatMap((l) => {
    const same = known.get(l)
    if (same) return { id: same.id, label: same.label || same.id }
    const spaced = l.match(/^(.*?\S)\s+=(?:\s+(.*))?$/)
    const tight = (id: string) =>
      !taken.has(id) &&
      l.startsWith(id) &&
      l.slice(id.length).trimStart().startsWith("=")
    const id = kept(l) ?? (spaced ? undefined : ids.find(tight))
    if (id) {
      return { id, label: l.slice(id.length).trimStart().slice(1).trim() || id }
    }
    if (l.startsWith("#")) return []
    const cut =
      spaced ??
      l.match(/^(.*?)(?:\s+=|=\s+)(.*)$/) ??
      l.match(/^(.+?)=([^=]*[^!-~=].*)$/)
    if (cut) return { id: cut[1], label: cut[2]?.trim() || cut[1] }
    if (l.indexOf("=") > 0) {
      unclear.push(l)
      return []
    }
    return { id: l, label: l }
  })
  return { models, unclear }
}

/** 分不清的行怎么说：列出来（最多三行），拿第一行写出两种写法。门户那份是 unclearModels */
function unclearModels(unclear: string[]) {
  const [first] = unclear
  const at = first.indexOf("=")
  const id = first.slice(0, at)
  return {
    lines: [...unclear.slice(0, 3), ...(unclear.length > 3 ? ["…"] : [])].join(
      ", "
    ),
    named: `${id} = ${first.slice(at + 1) || id}`,
    whole: `${first} = ${first}`,
  }
}

function AccountForm({
  kind,
  target,
  busy,
  onCancel,
  onError,
  onSubmit,
}: {
  kind: AiKind
  target: FormTarget
  busy: boolean
  onCancel: () => void
  onError: (message: string) => void
  onSubmit: (account: AiAccountInput) => void
}) {
  const t = useCoworkText()
  const a = target.account
  const plainEnv = a?.env.filter((e) => !e.secret) ?? []
  const secretEnv = a?.env.filter((e) => e.secret) ?? []
  const [name, setName] = useState(a?.name ?? "")
  const [baseUrl, setBaseUrl] = useState(a?.baseUrl ?? "")
  const [key, setKey] = useState("")
  const [clearKey, setClearKey] = useState(false)
  // 要清的是正在用的那个的 key：点「保存」先说后果，再点一下才提交
  const [warnClear, setWarnClear] = useState(false)
  const [keyField, setKeyField] = useState<AiKeyField>(
    a?.keyField ?? "ANTHROPIC_AUTH_TOKEN"
  )
  const [model, setModel] = useState(a?.model ?? "")
  const [modelsText, setModelsText] = useState(modelLines(a?.models ?? []))
  const [envText, setEnvText] = useState(
    plainEnv.map((e) => `${e.name}=${e.value ?? ""}`).join("\n")
  )
  const [secrets, setSecrets] = useState<
    Record<string, { value: string; drop: boolean }>
  >({})
  const [more, setMore] = useState(
    !!a && (plainEnv.length > 0 || secretEnv.length > 0 || a.models.length > 0)
  )
  const custom = !target.official

  const submit = () => {
    // 改的时候只提交改了的字段：「最近的修改」记的就是提交了哪些
    const account: AiAccountInput = {}
    if (!a) {
      account.preset = target.official ? "official" : "custom"
      account.auth = custom ? "api_key" : "oauth"
    }
    if (!a || name.trim() !== a.name) account.name = name.trim()
    if (custom) {
      const url = baseUrl.trim()
      if (!url || (!a && !key.trim())) {
        onError(t("aiAccNeedUrlKey"))
        return
      }
      if (url !== a?.baseUrl) account.baseUrl = url
      if (clearKey) account.key = null
      else if (key.trim()) account.key = key.trim()
      if (
        kind === "claude" &&
        (!a || keyField !== (a.keyField ?? "ANTHROPIC_AUTH_TOKEN"))
      ) {
        account.keyField = keyField
      }
    }
    if (!a || model.trim() !== a.model) account.model = model.trim()
    const { models, unclear } = parseModelLines(modelsText, a?.models ?? [])
    if (unclear.length) {
      onError(t("aiAccUnclearModels", unclearModels(unclear)))
      return
    }
    if (!a || modelLines(models) !== modelLines(a.models)) {
      account.models = models.map((m) => (m.label === m.id ? m.id : m))
    }

    // 附带的环境变量：纯文字的照写；带密钥的页面上只有尾号，没动就整组不提交
    const env: Record<string, string> = {}
    for (const line of lines(envText)) {
      const i = line.indexOf("=")
      if (i <= 0) {
        onError(t("aiAccBadEnvLine", { line }))
        return
      }
      env[line.slice(0, i).trim()] = line.slice(i + 1).trim()
    }
    let changed =
      !a ||
      plainEnv.length !== Object.keys(env).length ||
      plainEnv.some((e) => env[e.name] !== (e.value ?? ""))
    const keep: string[] = []
    for (const e of secretEnv) {
      const s = secrets[e.name]
      if (s?.drop) changed = true
      else if (s?.value.trim()) {
        env[e.name] = s.value.trim()
        changed = true
      } else keep.push(e.name)
    }
    if (changed) {
      if (keep.length) {
        onError(t("aiAccSecretRequired", { names: keep.join("、") }))
        return
      }
      account.env = env
    }
    if (a && Object.keys(account).length === 0) {
      onCancel()
      return
    }
    if (a?.current && account.key === null && !warnClear) {
      setWarnClear(true)
      return
    }
    onSubmit(account)
  }

  return (
    <form
      className="space-y-2 rounded-md border p-2"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <Field label={t("aiAccName")}>
        <Input
          className="h-7 text-xs"
          value={name}
          placeholder={custom ? t("aiAccNamePlaceholder") : ""}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      {custom && (
        <>
          <Field label={t("aiAccBaseUrl")}>
            <Input
              className="h-7 text-xs"
              value={baseUrl}
              placeholder="https://"
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </Field>
          <Field label={t("aiAccKey")}>
            <span className="flex items-center gap-2">
              <Input
                className="h-7 text-xs"
                type="password"
                autoComplete="new-password"
                aria-label={t("aiAccKey")}
                value={clearKey ? "" : key}
                disabled={clearKey}
                placeholder={
                  a?.key.set && !clearKey
                    ? t("aiAccKeyKeep", { hint: a.key.hint })
                    : ""
                }
                onChange={(e) => setKey(e.target.value)}
              />
              {a?.key.set && (
                <label className="flex shrink-0 items-center gap-1">
                  <input
                    type="checkbox"
                    checked={clearKey}
                    onChange={(e) => {
                      setClearKey(e.target.checked)
                      setWarnClear(false)
                    }}
                  />
                  {t("aiAccKeyClear")}
                </label>
              )}
            </span>
          </Field>
          {kind === "claude" && (
            <Field label={t("aiAccKeyField")}>
              <span className="flex flex-wrap gap-1">
                {KEY_FIELDS.map((f) => (
                  <Button
                    key={f}
                    type="button"
                    size="sm"
                    variant={keyField === f ? "secondary" : "outline"}
                    className="h-7 font-mono text-[11px]"
                    aria-pressed={keyField === f}
                    onClick={() => setKeyField(f)}
                  >
                    {f}
                  </Button>
                ))}
              </span>
            </Field>
          )}
        </>
      )}
      <Field label={t("aiAccModel")}>
        <Input
          className="h-7 text-xs"
          value={model}
          onChange={(e) => setModel(e.target.value)}
        />
      </Field>
      {!more ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 text-xs"
          onClick={() => setMore(true)}
        >
          {t("aiAccMore")}
        </Button>
      ) : (
        <>
          <Field label={t("aiAccModels")}>
            <Textarea
              className="min-h-14 text-xs"
              rows={2}
              value={modelsText}
              placeholder={t("aiAccModelsPlaceholder")}
              onChange={(e) => setModelsText(e.target.value)}
            />
          </Field>
          <Field label={t("aiAccEnv")}>
            <Textarea
              className="min-h-14 font-mono text-xs"
              rows={Math.max(2, plainEnv.length + 1)}
              value={envText}
              placeholder={t("aiAccEnvPlaceholder")}
              onChange={(e) => setEnvText(e.target.value)}
            />
          </Field>
          {secretEnv.map((e) => (
            <Field key={e.name} label={e.name}>
              <span className="flex items-center gap-2">
                <Input
                  className="h-7 text-xs"
                  type="password"
                  autoComplete="new-password"
                  aria-label={e.name}
                  placeholder={t("aiAccSecretKeep", { hint: e.hint ?? "" })}
                  value={secrets[e.name]?.value ?? ""}
                  onChange={(ev) =>
                    setSecrets((s) => ({
                      ...s,
                      [e.name]: {
                        value: ev.target.value,
                        drop: s[e.name]?.drop ?? false,
                      },
                    }))
                  }
                />
                <label className="flex shrink-0 items-center gap-1">
                  <input
                    type="checkbox"
                    checked={secrets[e.name]?.drop ?? false}
                    onChange={(ev) =>
                      setSecrets((s) => ({
                        ...s,
                        [e.name]: {
                          value: s[e.name]?.value ?? "",
                          drop: ev.target.checked,
                        },
                      }))
                    }
                  />
                  {t("aiAccSecretDrop")}
                </label>
              </span>
            </Field>
          ))}
        </>
      )}
      {warnClear && (
        <p role="alert" className="text-amber-700 dark:text-amber-400">
          {t("aiAccKeyClearInUse")}
        </p>
      )}
      <div className="flex gap-1.5">
        <Button
          type="submit"
          size="sm"
          variant={warnClear ? "destructive" : "default"}
          className="h-7 text-xs"
          disabled={busy}
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {warnClear ? t("aiAccKeyClearAnyway") : t("aiAccSave")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          onClick={onCancel}
        >
          {t("aiAccCancel")}
        </Button>
      </div>
    </form>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_1fr] items-center gap-2">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      {children}
    </div>
  )
}

function SelfCcrPanel() {
  const t = useCoworkText()
  const [ccr, setCcr] = useState<SelfCcr | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 自己绑的中继账户还有员工在用：解绑回 409 ccr_in_use，问一句再一起收回
  const [inUse, setInUse] = useState<string | null>(null)
  // 中继上这台设备的状态；没问到（没绑定、中继没响应、老控制面）是 null
  const [device, setDevice] = useState<RelayDeviceStatus | null>(null)
  const deviceAsk = useRef(0)
  const alive = useRef(true)

  const take = useCallback((next: SelfCcr) => {
    setCcr(next)
    if (!next.binding) setDevice(null)
  }, [])

  // 单独问：要等中继，不能让上面那一行跟着等。只认最后一次问的
  const checkDevice = useCallback(() => {
    const ask = ++deviceAsk.current
    selfCcrRelayDevice().then(
      (status) => {
        if (alive.current && ask === deviceAsk.current) setDevice(status)
      },
      () => {
        // 问不到就不提：别的都照常能用
      }
    )
  }, [])

  const run = useCallback(
    (call: () => Promise<SelfCcr>) => {
      setBusy(true)
      setError(null)
      call()
        .then(
          (next) => {
            if (!alive.current) return
            take(next)
            setInUse(null)
          },
          (err: unknown) => {
            if (!alive.current) return
            const e = toCoworkTeamError(err)
            if (e.code === "ccr_in_use") setInUse(e.message)
            else setError(errorText(e, t))
          }
        )
        .finally(() => {
          if (alive.current) setBusy(false)
        })
    },
    [t, take]
  )
  const step = (op: SelfCcrAction) => run(() => selfCcr(op))
  // 更新 / 重装：进度记在 ai-accounts.ts 的模块里，这一块收起、卸掉以后还在
  const update = useSelfCcrUpdate()
  const [confirmUpdate, setConfirmUpdate] = useState(false)
  const [copied, setCopied] = useState(false)
  const startUpdate = () => {
    setConfirmUpdate(false)
    run(() => selfCcrUpdate())
  }
  const copyLoginCommand = () => {
    void copyTextToClipboard(CCR_LOGIN_COMMAND).then((ok) => {
      if (ok && alive.current) setCopied(true)
    })
  }
  useEffect(() => {
    if (!copied) return
    const id = window.setTimeout(() => setCopied(false), COPIED_MS)
    return () => window.clearTimeout(id)
  }, [copied])

  // 打开时看一次；从门户绑定完回来，窗口重新拿到焦点时再看一次（不转圈）
  const refresh = useCallback(() => {
    selfCcr().then(
      (next) => {
        if (alive.current) take(next)
      },
      (err: unknown) => {
        if (alive.current) setError(errorText(err, t))
      }
    )
  }, [t, take])

  // 绑着的问一次中继；不是好好的（暂停、撤销、没问到），回到窗口再问——多半是刚去
  // 中继面板上恢复了。好好的就不再问
  const bound = !!ccr?.binding
  useEffect(() => {
    if (bound) checkDevice()
  }, [bound, checkDevice])
  const recheckDevice = bound && device !== "active"
  useEffect(() => {
    if (!recheckDevice) return
    window.addEventListener("focus", checkDevice)
    return () => window.removeEventListener("focus", checkDevice)
  }, [recheckDevice, checkDevice])
  // 重新写入登录会在中继上重新签一台：旧的那台怎么样不算数了
  const relogin = () =>
    run(async () => {
      const next = await selfCcr("ccr_relogin")
      if (alive.current) {
        setDevice(null)
        checkDevice()
      }
      return next
    })

  useEffect(() => {
    alive.current = true
    refresh()
    window.addEventListener("focus", refresh)
    return () => {
      alive.current = false
      window.removeEventListener("focus", refresh)
    }
  }, [refresh])

  useEffect(() => {
    if (!ccr?.installing) return
    const id = window.setTimeout(
      () => run(() => selfCcr()),
      CCR_INSTALL_POLL_MS
    )
    return () => window.clearTimeout(id)
  }, [ccr, run])

  // 正在装：服务端说在装，或者这边刚点了、请求还在路上
  const installing = ccr?.installing === true || update?.phase === "running"

  // 控制面刚起来：第一次来拿时它还没问过中继，回的 latest 是空的（同时在后台
  // 去问）。过几秒自己再拿一次，拿到为止，最多三次；拿的是缓存（ccr），不是
  // 「再查一次」。查失败的不算——那是中继的事，等也等不来。
  const [latestRetries, setLatestRetries] = useState(0)
  const latestPending =
    !!ccr &&
    ccr.latestKnown &&
    ccr.installed &&
    !ccr.latest &&
    !ccr.latestError &&
    !installing
  useEffect(() => {
    if (!latestPending || latestRetries >= CCR_LATEST_RETRY_MAX) return
    const id = window.setTimeout(() => {
      // 记数也是为了再等一轮：拿回来的还是空的时，别的依赖都没变
      setLatestRetries((n) => n + 1)
      refresh()
    }, CCR_LATEST_RETRY_MS)
    return () => window.clearTimeout(id)
  }, [latestPending, latestRetries, refresh])
  // 是更新（原来有版本）还是第一次装
  const updatingFrom =
    update?.phase === "running" ? update.from : (ccr?.version ?? null)
  // 登录是绑定写进去的，不叫人去终端：那种点「重新写入登录」
  const needsTerminalLogin =
    !!ccr && ccr.installed && !ccr.loggedIn && !ccr.binding && !installing

  // 新版本（设置收拢第 2 步）：控制面替我们问中继，这里只比较、显示。
  // 老控制面不回这几个字段（latestKnown 为假）就没有这一行；正在装时不提示
  const newer = installing ? null : ccrNewVersion(ccr)
  const showLatest = !!ccr && ccr.latestKnown && ccr.installed && !installing
  const checkedAt = whenText(ccr?.latestCheckedAt ?? null)
  const modelsAdded = useCcrModelsAdded()

  const state = ccr
    ? [
        ccr.installed
          ? t("aiAccCcrVersion", { version: ccr.version ?? "" })
          : t("aiAccCcrNotInstalled"),
        ccr.installed &&
          (ccr.loggedIn ? t("aiAccCcrLoggedIn") : t("aiAccCcrLoggedOut")),
        ccr.installed && (ccr.enabled ? t("aiAccCcrOn") : t("aiAccCcrOff")),
        ...(ccr.binding?.by === "admin"
          ? [
              t("aiAccCcrBoundAdmin", { admin: ccr.binding.admin ?? "" }),
              ccr.binding.email,
            ]
          : [
              ccr.binding?.email &&
                t("aiAccCcrBound", { email: ccr.binding.email }),
            ]),
      ]
        .filter(Boolean)
        .join(" · ")
    : ""

  return (
    <div
      data-testid="cowork-ai-accounts-ccr"
      className="space-y-1 border-t pt-2"
    >
      <p>
        <span className="font-medium">{t("aiAccCcr")}</span>{" "}
        <span className="text-muted-foreground">{state}</span>
        {busy && (
          <Loader2 className="ml-1 inline h-3 w-3 animate-spin text-muted-foreground" />
        )}
      </p>
      <p className="text-muted-foreground">{t("aiAccCcrAbout")}</p>
      {installing && (
        <p
          data-testid="cowork-ccr-installing"
          className="text-muted-foreground"
        >
          {updatingFrom
            ? t("aiAccCcrUpdating", { version: updatingFrom })
            : t("aiAccCcrInstalling")}
        </p>
      )}
      {/* 这次更新没成的原因写在下面那一条里，不说两遍 */}
      {ccr?.installError && update?.phase !== "failed" && (
        <p className="text-destructive">
          {t("aiAccCcrInstallFailed", { message: ccr.installError })}
        </p>
      )}
      {update?.phase === "failed" && (
        <p data-testid="cowork-ccr-update-failed" className="text-destructive">
          {update.from
            ? t("aiAccCcrUpdateFailed", {
                message: update.message,
                version: ccr?.version ?? update.from,
              })
            : t("aiAccCcrInstallFailed", { message: update.message })}
        </p>
      )}
      {ccr?.installError && ccr.installLog && ccr.installLog.length > 0 && (
        <RawBlock
          testId="cowork-ccr-install-log"
          text={ccr.installLog.join("\n")}
          fromEnd
        />
      )}
      {ccr?.binding && (device === "paused" || device === "revoked") && (
        <p
          data-testid="cowork-ccr-relay-device"
          className="text-amber-700 dark:text-amber-400"
        >
          {device === "revoked"
            ? t("aiAccCcrDeviceRevoked", { button: t("aiAccCcrRelogin") })
            : ccr.binding.by === "admin"
              ? t("aiAccCcrDevicePausedAdmin", {
                  admin: ccr.binding.admin ?? "",
                })
              : t("aiAccCcrDevicePaused")}
        </p>
      )}
      {update?.phase === "done" && (
        <p
          data-testid="cowork-ccr-update-done"
          className="flex flex-wrap items-center gap-2 text-emerald-700 dark:text-emerald-400"
        >
          <span>
            {update.to && ccr?.latest && ccrVersionNewer(update.to, ccr.latest)
              ? // 装上的不是中继说的最新（安装脚本落后一步）：照实说，不算失败
                t("aiAccCcrInstalledNotLatest", {
                  version: update.to,
                  latest: ccr.latest,
                })
              : update.from === null
                ? t("aiAccCcrInstalledFresh", { version: update.to ?? "" })
                : update.from === update.to
                  ? t("aiAccCcrUpToDate", { version: update.from })
                  : t("aiAccCcrUpdated", {
                      from: update.from,
                      to: update.to ?? "",
                    })}
          </span>
          <CcrButton onClick={dismissSelfCcrUpdate}>
            {t("aiAccCcrDismiss")}
          </CcrButton>
        </p>
      )}
      {showLatest && ccr && (
        <p
          data-testid="cowork-ccr-latest"
          className="flex flex-wrap items-center gap-2 text-muted-foreground"
          title={
            checkedAt ? t("aiAccCcrCheckedAt", { when: checkedAt }) : undefined
          }
        >
          {ccr.latestError ? (
            <span>
              {ccr.latest && checkedAt
                ? t("aiAccCcrLatestLast", {
                    latest: ccr.latest,
                    when: checkedAt,
                  })
                : t("aiAccCcrLatestUnknown")}
            </span>
          ) : newer ? (
            <span className="font-medium text-amber-700 dark:text-amber-400">
              {t("aiAccCcrNewVersion", { latest: newer })}
            </span>
          ) : (
            ccr.latest && <span>{t("aiAccCcrLatestOk")}</span>
          )}
          {newer && !confirmUpdate && (
            <CcrButton disabled={busy} onClick={() => setConfirmUpdate(true)}>
              {t("aiAccCcrUpdateNow")}
            </CcrButton>
          )}
          <CcrButton disabled={busy} onClick={() => step("ccr_check")}>
            {t("aiAccCcrCheckAgain")}
          </CcrButton>
        </p>
      )}
      {modelsAdded && (
        <p
          data-testid="cowork-ccr-models-added"
          className="flex flex-wrap items-center gap-2"
        >
          <span>
            {t("aiAccCcrModelsAdded", {
              models: modelsAdded.added.join(t("ccrModelsSeparator")),
            })}
          </span>
          <CcrButton onClick={dismissCcrModelsAdded}>
            {t("aiAccCcrDismiss")}
          </CcrButton>
        </p>
      )}
      {/* 登录的账户、登录 / 换账户 / 退出登录（第 4 步）。后端没有页面内登录时，
          还是第 1 步那段终端登录的说明 */}
      {ccr?.installed && !installing && (
        <CcrLoginCard
          bound={!!ccr.binding}
          version={ccr.version}
          onChanged={refresh}
          fallback={
            needsTerminalLogin ? (
              <div
                data-testid="cowork-ccr-login-help"
                className="space-y-1 text-amber-700 dark:text-amber-400"
              >
                <p>{t("aiAccCcrLoginHelp")}</p>
                <p className="flex flex-wrap items-center gap-2">
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                    {CCR_LOGIN_COMMAND}
                  </code>
                  <CcrButton onClick={copyLoginCommand}>
                    {copied ? t("aiAccCcrCopied") : t("aiAccCcrCopyCommand")}
                  </CcrButton>
                </p>
              </div>
            ) : null
          }
        />
      )}
      {confirmUpdate && !installing && (
        <p
          data-testid="cowork-ccr-update-confirm"
          className="flex flex-wrap items-center gap-2"
        >
          <span>{t("aiAccCcrUpdateConfirm")}</span>
          <CcrButton disabled={busy} onClick={startUpdate}>
            {t("aiAccCcrUpdateStart")}
          </CcrButton>
          <CcrButton onClick={() => setConfirmUpdate(false)}>
            {t("aiAccCancel")}
          </CcrButton>
        </p>
      )}
      {ccr && (
        <div className="flex flex-wrap gap-1.5">
          {!ccr.installed && !installing && (
            <CcrButton disabled={busy} onClick={startUpdate}>
              {t("aiAccCcrInstall")}
            </CcrButton>
          )}
          {ccr.installed && (
            <CcrButton
              disabled={busy}
              onClick={() => step(ccr.enabled ? "ccr_disable" : "ccr_enable")}
            >
              {ccr.enabled ? t("aiAccCcrDisable") : t("aiAccCcrEnable")}
            </CcrButton>
          )}
          {/* 已装也能更新：装和更新在控制面是同一个操作。先问一句再装 */}
          {ccr.installed && !installing && !confirmUpdate && (
            <CcrButton disabled={busy} onClick={() => setConfirmUpdate(true)}>
              {t("aiAccCcrUpdate")}
            </CcrButton>
          )}
          {ccr.configured && !ccr.binding && (
            <CcrButton onClick={() => openCoworkAiAccounts("claude_code")}>
              {t("aiAccCcrBind")}
            </CcrButton>
          )}
          {ccr.binding && (
            <>
              {ccr.binding.by === "admin" && ccr.configured && (
                <CcrButton onClick={() => openCoworkAiAccounts("claude_code")}>
                  {t("aiAccCcrBindOwn")}
                </CcrButton>
              )}
              {/* 暂停的写了也用不了，要先在中继面板上恢复 */}
              {device !== "paused" && (
                <CcrButton disabled={busy} onClick={relogin}>
                  {t("aiAccCcrRelogin")}
                </CcrButton>
              )}
              <CcrButton
                disabled={busy}
                onClick={() => run(() => selfCcrUnbind(false))}
              >
                {t("aiAccCcrUnbind")}
              </CcrButton>
            </>
          )}
        </div>
      )}
      {inUse && (
        <p className="flex flex-wrap items-center gap-2 text-amber-700 dark:text-amber-400">
          {inUse}
          <CcrButton
            disabled={busy}
            onClick={() => run(() => selfCcrUnbind(true))}
          >
            {t("aiAccCcrUnbindAll")}
          </CcrButton>
        </p>
      )}
      {error && <p className="text-destructive">{error}</p>}
    </div>
  )
}

/** 控制面给的时间（ISO）写成本地时间；不是时间就不写 */
function whenText(iso: string | null): string | null {
  if (!iso) return null
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? null : at.toLocaleString()
}

/** 月-日 时:分；不是今年的带上年 */
function shortWhen(iso: string): string {
  const at = new Date(iso)
  return at.toLocaleString([], {
    ...(at.getFullYear() === new Date().getFullYear()
      ? {}
      : { year: "numeric" }),
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function CcrButton({
  disabled,
  onClick,
  children,
}: {
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Button
      size="sm"
      variant="outline"
      className="h-7 text-xs"
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}
