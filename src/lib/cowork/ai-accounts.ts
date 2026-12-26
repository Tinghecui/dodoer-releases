// 员工自己的 AI 账户和 ccr：门户「我的账户 → AI 账户」搬进工作界面（抢先版 7a）。
// 走 cowork_team 的 ai_* / ccr* 命令（control/src/core/service/team.ts），名字
// 一律是本人；和分享总开关、个人模式无关。这台控制面有没有这些命令看 status 的
// capabilities：老控制面没有，界面照旧叫人去门户。失败一律抛 CoworkTeamError，
// 给人看的中文 message 是服务端的原话。

import { useMemo, useSyncExternalStore } from "react"

import { ADMIN_LONG_TIMEOUT_MS, callCoworkAdmin } from "@/lib/cowork/admin"
import {
  markCcrModelsUpdated,
  snapshotCcrModels,
} from "@/lib/cowork/ccr-models"
import { ccrVersionNewer, isCcrVersion } from "@/lib/cowork/ccr-version"
import { hostScopedKey } from "@/lib/cowork/host-key"
import {
  callCoworkTeam,
  isSignedOut,
  toCoworkTeamError,
} from "@/lib/cowork/team"

export type AiKind = "claude" | "codex" | "grok"
export type AiKeyField = "ANTHROPIC_AUTH_TOKEN" | "ANTHROPIC_API_KEY"

export interface AiEnvView {
  name: string
  secret: boolean
  value?: string
  hint?: string
}

export interface AiAccount {
  id: string
  name: string
  preset: string | null
  auth: "api_key" | "oauth"
  baseUrl: string
  key: { set: boolean; hint: string }
  keyField: AiKeyField | null
  model: string
  models: { id: string; label: string }[]
  env: AiEnvView[]
  current: boolean
}

export interface AiTool {
  kind: AiKind
  label: string
  current: string | null
  oauth: { supported: boolean; loggedIn: boolean }
  accounts: AiAccount[]
}

/** 审计日志里一次改动（只有字段名和 key 的尾号，没有值） */
export interface AiHistoryEntry {
  at: string
  /** 谁改的（登录名）；没记下来是 null */
  actor: string | null
  /** 改一个账户、从同事那里复制整套、第一次打开时把原来的配置导进来 */
  action: "change" | "copy" | "import"
  /** 从谁那里复制的 */
  from: string | null
  change: {
    op: string
    tool: string
    name: string | null
    fields: string[]
    /** `set <尾号>` 或 `cleared` */
    key: string | null
  } | null
  /** 按智能体记的旧记录：改了哪几家 */
  legacy: string[]
}

export interface AiAccounts {
  name: string
  tools: AiTool[]
  /** 各家命令行装的版本，没装是 null */
  clis: Record<string, string | null>
  /** codeg 里归 CoTeam 管的环境变量名，按 codeg 的 agent 类型；不是 codeg 是 null */
  managedEnv: Record<string, string[]> | null
  /** 最近的修改，新的在前；老控制面、团队管理里看别人的没有 */
  history?: AiHistoryEntry[]
}

/** 新加或修改一个账户时提交的字段；key 不给是不改，null 是清掉 */
export interface AiAccountInput {
  name?: string
  preset?: string | null
  auth?: "api_key" | "oauth"
  baseUrl?: string
  key?: string | null
  keyField?: AiKeyField | null
  model?: string
  /** 只写 ID 的，显示名就是 ID */
  models?: (string | { id: string; label: string })[]
  env?: Record<string, string>
}

export type AiChange =
  | { op: "add"; tool: AiKind; account: AiAccountInput; use?: boolean }
  | { op: "update"; tool: AiKind; id: string; account: AiAccountInput }
  | { op: "remove"; tool: AiKind; id: string }
  | { op: "switch"; tool: AiKind; id: string | null }

export interface AiTestResult {
  ok: boolean
  message: string
  /** 网关回的原文（服务端截过、去掉了 key） */
  detail?: string
}

/** 中继上这台设备的状态：正常、被暂停、被撤销 */
export type RelayDeviceStatus = "active" | "paused" | "revoked"

export interface SelfCcr {
  installed: boolean
  version: string | null
  loggedIn: boolean
  enabled: boolean
  /** 这台配了中继，能绑定 */
  configured: boolean
  binding: { by: string; email: string | null; admin: string | null } | null
  installing: boolean
  installError: string | null
  /** 没装上时安装记录的末尾；别的时候、老控制面没有 */
  installLog?: string[]
  /** 控制面会不会查最新版本（应答里带不带 latest）；老控制面是 false，不画新版本提示 */
  latestKnown: boolean
  /** 中继现在提供的最新版本（最近一次查到的）；没查到过是 null */
  latest: string | null
  /** 查到 `latest` 的时间 */
  latestCheckedAt: string | null
  /** 最近一次查没查成 */
  latestError: boolean
}

export const AI_ACCOUNTS_CAPABILITY = "ai_accounts"
// 「发句 hi」服务端最多等 15 秒，加上来回
const TEST_TIMEOUT_MS = 30_000
// 中继没响应时服务端要等到自己超时才回
const RELAY_CHECK_TIMEOUT_MS = 30_000

const KINDS: ReadonlySet<string> = new Set<AiKind>(["claude", "codex", "grok"])

function asObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
}

const asText = (v: unknown): string | null => (typeof v === "string" ? v : null)

const asTexts = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []

const HISTORY_ACTIONS: Readonly<Record<string, AiHistoryEntry["action"]>> = {
  "user.agents": "change",
  "user.agents.copy": "copy",
  "user.agents.import": "import",
}

function normalizeHistory(raw: unknown[]): AiHistoryEntry[] {
  return raw.map(asObject).flatMap((e) => {
    const at = asText(e.at)
    const action = HISTORY_ACTIONS[String(e.action)]
    if (!at || !Number.isFinite(Date.parse(at)) || !action) return []
    const c = e.change ? asObject(e.change) : null
    return [
      {
        at,
        actor: asText(e.actor),
        action,
        from: asText(e.from),
        change: c && {
          op: String(c.op),
          tool: String(c.tool),
          name: asText(c.name),
          fields: asTexts(c.fields),
          key: asText(c.key),
        },
        legacy: asTexts(e.legacy),
      },
    ]
  })
}

/** 这一家的修改记录；整套复制、首次导入动的是三家，每一家都列 */
export function aiHistoryOf(
  accounts: AiAccounts,
  kind: AiKind
): AiHistoryEntry[] {
  return (accounts.history ?? []).filter((e) =>
    e.change
      ? e.change.tool === kind
      : e.action !== "change" || e.legacy.includes(kind)
  )
}

function normalizeAccounts(raw: unknown): AiAccounts {
  const r = asObject(raw)
  const tools = (Array.isArray(r.tools) ? r.tools : [])
    .map(asObject)
    .filter((t): t is Record<string, unknown> & { kind: AiKind } =>
      KINDS.has(String(t.kind))
    )
    .map((t) => ({
      kind: t.kind,
      label: typeof t.label === "string" ? t.label : t.kind,
      current: typeof t.current === "string" ? t.current : null,
      oauth: {
        supported: !!asObject(t.oauth).supported,
        loggedIn: !!asObject(t.oauth).loggedIn,
      },
      accounts: (Array.isArray(t.accounts) ? t.accounts : []) as AiAccount[],
    }))
  return {
    name: typeof r.name === "string" ? r.name : "",
    tools,
    clis: asObject(r.clis) as Record<string, string | null>,
    managedEnv:
      r.managedEnv && typeof r.managedEnv === "object"
        ? (r.managedEnv as Record<string, string[]>)
        : null,
    ...(Array.isArray(r.history)
      ? { history: normalizeHistory(r.history) }
      : {}),
  }
}

/**
 * 这台控制面给工作界面提供的功能（status 的 capabilities）。老控制面不回这一项、
 * 服务器没有这条命令（not_implemented），都是问到了、没有。没问到（断网、登录
 * 过期）是 null：和「没有」分开，不然会把人送去门户，门户又送回来。
 */
export async function coworkCapabilities(): Promise<string[] | null> {
  let raw: unknown
  try {
    raw = await callCoworkTeam("status")
  } catch (err) {
    return toCoworkTeamError(err).code === "not_implemented" ? [] : null
  }
  if (isSignedOut(raw)) return null
  const caps = asObject(raw).capabilities
  const list = Array.isArray(caps)
    ? caps.filter((c): c is string => typeof c === "string")
    : []
  aiAccountsCapableNow = list.includes(AI_ACCOUNTS_CAPABILITY)
  return list
}

// 「没登录」的按钮点下去要马上决定去设置还是去门户（等一次请求再开窗口会被
// 浏览器拦），所以问到过就记着。没问成（断网、登录过期）不记。
let aiAccountsCapableNow: boolean | null = null
let capabilityProbe: Promise<unknown> | null = null
// 没问成（断网、登录过期）不马上再问：出错提示每画一次都会来催一次
const CAPABILITY_RETRY_MS = 60_000
let capabilityProbedAt = Number.NEGATIVE_INFINITY

/** 这台控制面能不能在工作界面里配模型和账户；还没问到是 null */
export function aiAccountsCapable(): boolean | null {
  return aiAccountsCapableNow
}

/** 还不知道就去问一次（同时只问一个）；知道了什么都不做 */
export function primeAiAccountsCapability(): void {
  if (aiAccountsCapableNow !== null || capabilityProbe) return
  if (Date.now() - capabilityProbedAt < CAPABILITY_RETRY_MS) return
  capabilityProbedAt = Date.now()
  capabilityProbe = coworkCapabilities().finally(() => {
    capabilityProbe = null
  })
}

/** 测试用：回到没问过，或者直接定成有 / 没有 */
export function resetAiAccountsCapabilityForTests(
  capable: boolean | null = null
): void {
  aiAccountsCapableNow = capable
  capabilityProbe = null
  capabilityProbedAt = Number.NEGATIVE_INFINITY
}

export async function aiAccounts(): Promise<AiAccounts> {
  return remember(normalizeAccounts(await callCoworkTeam("ai_accounts")))
}

export async function aiAccountSet(change: AiChange): Promise<AiAccounts> {
  return remember(
    normalizeAccounts(await callCoworkTeam("ai_account_set", { change }))
  )
}

// 下面的智能体设置（acp-agent-settings.tsx）要知道哪些变量归 CoTeam 管，好把对应的
// 输入设成只读。不另外请求：顶上的 AI 账户面板加载时、每次改动后都拿到 managedEnv，
// 记在这里，换号以后下面跟着变。面板没挂（非门户、老控制面）就一直是 null。
let managedEnvNow: Record<string, string[]> | null = null
// 整份账户也记着：下面受管的智能体换成一张卡片，写在用的是哪个账户（界面优化 2A）
let accountsNow: AiAccounts | null = null
const managedEnvListeners = new Set<() => void>()

function remember(accounts: AiAccounts): AiAccounts {
  managedEnvNow = accounts.managedEnv
  accountsNow = accounts
  for (const listener of managedEnvListeners) listener()
  return accounts
}

function subscribeManagedEnv(listener: () => void): () => void {
  managedEnvListeners.add(listener)
  return () => {
    managedEnvListeners.delete(listener)
  }
}

/** 这个 codeg 智能体（agent_type）归 CoTeam 管的环境变量名；不知道就是空的 */
export function managedEnvKeys(
  managed: Record<string, string[]> | null,
  agentType: string | undefined
): string[] {
  if (
    !managed ||
    !agentType ||
    !Object.prototype.hasOwnProperty.call(managed, agentType)
  ) {
    return []
  }
  const keys: unknown = managed[agentType]
  return Array.isArray(keys)
    ? keys.filter((k): k is string => typeof k === "string")
    : []
}

export function useManagedEnvKeys(agentType: string | undefined): string[] {
  const managed = useSyncExternalStore(
    subscribeManagedEnv,
    () => managedEnvNow,
    () => null
  )
  return useMemo(() => managedEnvKeys(managed, agentType), [managed, agentType])
}

/** 本人面板最近一次拿到的 AI 账户；面板没挂是 null */
export function useOwnAiAccounts(): AiAccounts | null {
  return useSyncExternalStore(
    subscribeManagedEnv,
    () => accountsNow,
    () => null
  )
}

function testResult(raw: unknown): AiTestResult {
  const r = asObject(raw)
  return {
    ok: r.ok === true,
    message: typeof r.message === "string" ? r.message : "",
    ...(typeof r.detail === "string" && r.detail ? { detail: r.detail } : {}),
  }
}

export async function aiAccountTest(
  tool: AiKind,
  id: string
): Promise<AiTestResult> {
  return testResult(
    await callCoworkTeam("ai_account_test", { tool, id }, TEST_TIMEOUT_MS)
  )
}

// 兼管理员在团队管理里替员工配（抢先版 7b）：同一组操作走 cowork_admin、带他的
// 名字。不记 managedEnv：那份名单是给本人的智能体设置用的，看别人的账户时不能
// 把它换掉。

export async function adminAiAccounts(name: string): Promise<AiAccounts> {
  return normalizeAccounts(await callCoworkAdmin("ai_accounts", { name }))
}

export async function adminAiAccountSet(
  name: string,
  change: AiChange
): Promise<AiAccounts> {
  return normalizeAccounts(
    await callCoworkAdmin("ai_account_set", { name, change })
  )
}

export async function adminAiAccountTest(
  name: string,
  tool: AiKind,
  id: string
): Promise<AiTestResult> {
  return testResult(
    await callCoworkAdmin(
      "ai_account_test",
      { name, tool, id },
      TEST_TIMEOUT_MS
    )
  )
}

/** 用 `from` 的整套 AI 账户（含 key）覆盖 `name` 现在的。 */
export async function adminAiAccountCopy(
  name: string,
  from: string
): Promise<AiAccounts> {
  return normalizeAccounts(
    await callCoworkAdmin(
      "ai_account_copy",
      { name, from },
      ADMIN_LONG_TIMEOUT_MS
    )
  )
}

function normalizeCcr(raw: unknown): SelfCcr {
  const r = asObject(raw)
  const b = r.binding ? asObject(r.binding) : null
  return {
    installed: r.installed === true,
    version: typeof r.version === "string" ? r.version : null,
    loggedIn: r.loggedIn === true,
    enabled: r.enabled === true,
    configured: r.configured === true,
    binding: b
      ? {
          by: typeof b.by === "string" ? b.by : "",
          email: typeof b.email === "string" ? b.email : null,
          admin: typeof b.admin === "string" ? b.admin : null,
        }
      : null,
    installing: r.installing === true,
    installError: typeof r.installError === "string" ? r.installError : null,
    ...(Array.isArray(r.installLog)
      ? { installLog: asTexts(r.installLog) }
      : {}),
    latestKnown: "latest" in r,
    // 再认一遍格式：这两样要显示在页面上
    latest: isCcrVersion(r.latest) ? r.latest : null,
    latestCheckedAt:
      typeof r.latestCheckedAt === "string" &&
      Number.isFinite(Date.parse(r.latestCheckedAt))
        ? r.latestCheckedAt
        : null,
    latestError: r.latestError === true,
  }
}

/** 有新版本时是那个版本号：装着、而且比中继的最新版旧。别的情况是 null。 */
export function ccrNewVersion(
  ccr: Pick<SelfCcr, "installed" | "version" | "latest"> | null | undefined
): string | null {
  if (!ccr?.installed || !ccr.latest) return null
  return ccrVersionNewer(ccr.version, ccr.latest) ? ccr.latest : null
}

export type SelfCcrAction =
  | "ccr"
  | "ccr_install"
  | "ccr_enable"
  | "ccr_disable"
  | "ccr_relogin"
  // 再查一次最新版本（控制面 1 分钟内只真查一次，不管谁点的）
  | "ccr_check"

// 每次 ccr 应答都记在这里，两处跟着它变：下面的智能体设置重新查服务器上有没有
// ccr（不然「没找到 ccr」的警告到刷新才消失），顶上的面板重读受管名单。ccr 那一块
// 收起来就卸掉了，记在它自己身上的话，再打开就看不出和上次不一样。
let ccrNow: SelfCcr | null = null
const ccrStateListeners = new Set<() => void>()

function rememberCcr(ccr: SelfCcr): SelfCcr {
  ccrNow = ccr
  followCcrUpdate(ccr)
  for (const listener of ccrStateListeners) listener()
  return ccr
}

// ---- 更新 / 重装的进度（设置收拢第 1 步）----
// 点下去时记住原来的版本，装完说得出「原来 X，现在 Y」。装一次一两分钟：面板
// 收起就卸掉了，所以进度和上面的 ccrNow 一样记在模块里；页面也可能关掉重开，
// 所以服务端说开始装了以后，原来的版本另存一份在 localStorage，回来时接上。

export type CcrUpdate =
  | { phase: "running"; from: string | null }
  | { phase: "done"; from: string | null; to: string | null }
  | { phase: "failed"; from: string | null; message: string }

/** 本机的键；连着远程主机时后面带主机（`updateKey`） */
export const CCR_UPDATE_KEY = "cowork:ccr-update:v1"
// 每台主机各记各的：在这台点的更新，不该让另一台说「已从 X 更新到 Y」
const updateKey = () => hostScopedKey(CCR_UPDATE_KEY)
// 服务端装一次最多 15 分钟（control/src/root/agents.ts），存得比这久的不算
const CCR_UPDATE_MAX_AGE_MS = 30 * 60_000

let ccrUpdateNow: CcrUpdate | null = null
// 请求发出去了、服务端还没回「开始装了」：这段时间别的应答（轮询、窗口拿到焦点
// 时的那一次）说的还是装之前的样子，不能当成装完了
let ccrUpdateSending = false

function updateStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

function savedCcrUpdate(): { from: string | null } | null {
  const store = updateStore()
  if (!store) return null
  try {
    const raw = store.getItem(updateKey())
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    const { from, at } = asObject(parsed)
    if (typeof at !== "number" || Date.now() - at > CCR_UPDATE_MAX_AGE_MS) {
      store.removeItem(updateKey())
      return null
    }
    return { from: typeof from === "string" ? from : null }
  } catch {
    return null
  }
}

function saveCcrUpdate(from: string | null | undefined): void {
  const store = updateStore()
  if (!store) return
  try {
    if (from === undefined) store.removeItem(updateKey())
    else store.setItem(updateKey(), JSON.stringify({ from, at: Date.now() }))
  } catch {
    // 存不进去：只是页面重开以后说不出原来的版本
  }
}

function followCcrUpdate(ccr: SelfCcr): void {
  if (ccrUpdateSending) return
  const from =
    ccrUpdateNow?.phase === "running"
      ? ccrUpdateNow.from
      : savedCcrUpdate()?.from
  // 没有在等的更新：别人装的、以前失败留下的，照旧由 installing / installError 显示
  if (from === undefined) return
  if (ccr.installing) {
    ccrUpdateNow = { phase: "running", from }
    saveCcrUpdate(from)
    return
  }
  saveCcrUpdate(undefined)
  ccrUpdateNow = ccr.installError
    ? { phase: "failed", from, message: ccr.installError }
    : { phase: "done", from, to: ccr.version }
  // 版本变了：之后新开的会话报上来的模型列表拿去和更新前的比（ccr-models.ts）
  try {
    markCcrModelsUpdated(ccr.installError ? null : ccr.version)
  } catch {
    // 比模型只是附带的，不能挡着更新的结果
  }
}

/** 更新 / 重装（没装时就是安装）：和 selfCcr("ccr_install") 一样，另外记着进度 */
export async function selfCcrUpdate(): Promise<SelfCcr> {
  ccrUpdateNow = { phase: "running", from: ccrNow?.version ?? null }
  ccrUpdateSending = true
  try {
    snapshotCcrModels(ccrNow?.version ?? null)
  } catch {
    // 记不下来：只是装完说不出新增了哪些模型
  }
  for (const listener of ccrStateListeners) listener()
  let raw: unknown
  try {
    raw = await callCoworkTeam("ccr_install")
  } catch (err) {
    ccrUpdateSending = false
    ccrUpdateNow = null
    for (const listener of ccrStateListeners) listener()
    throw err
  }
  ccrUpdateSending = false
  return rememberCcr(normalizeCcr(raw))
}

/** 现在的更新进度；没点过、结果已经收起是 null */
export function selfCcrUpdateNow(): CcrUpdate | null {
  return ccrUpdateNow
}

/** 结果看过了，收起来。正在装的收不掉。 */
export function dismissSelfCcrUpdate(): void {
  if (!ccrUpdateNow || ccrUpdateNow.phase === "running") return
  ccrUpdateNow = null
  for (const listener of ccrStateListeners) listener()
}

export function useSelfCcrUpdate(): CcrUpdate | null {
  return useSyncExternalStore(
    subscribeCcrState,
    () => ccrUpdateNow,
    () => null
  )
}

function subscribeCcrState(listener: () => void): () => void {
  ccrStateListeners.add(listener)
  return () => {
    ccrStateListeners.delete(listener)
  }
}

/**
 * 本人 ccr 的状态（装没装、启用没有、是不是正在装），只用来看变没变。正在装也算：
 * 重装时 installed 可能在装到一半就变了。
 */
export function useSelfCcrState(): string {
  return useSyncExternalStore(
    subscribeCcrState,
    () =>
      ccrNow
        ? [ccrNow.installed, ccrNow.enabled, ccrNow.installing].join()
        : "",
    () => ""
  )
}

/** 现在知道的新版本号；没有新版本、还没问过是 null */
export function selfCcrNewVersionNow(): string | null {
  return ccrNewVersion(ccrNow)
}

/** 本人的 ccr 有没有新版本（模型菜单底下的小字）；没有、还没问过是 null */
export function useSelfCcrNewVersion(): string | null {
  return useSyncExternalStore(
    subscribeCcrState,
    selfCcrNewVersionNow,
    () => null
  )
}

// 模型菜单不在设置页里，没有人替它问 ccr 的状态：它自己隔一阵问一次
const CCR_PRIME_INTERVAL_MS = 10 * 60_000
let ccrPrimedAt = Number.NEGATIVE_INFINITY

/**
 * 问一次本人 ccr 的状态，好知道有没有新版本。只在控制面有 ai_accounts 时问
 * （还不知道就先问有没有，下次再来）；10 分钟内只问一次；问不到不出声。
 */
export function primeSelfCcr(): void {
  const capable = aiAccountsCapable()
  if (capable === null) primeAiAccountsCapability()
  if (capable !== true) return
  if (Date.now() - ccrPrimedAt < CCR_PRIME_INTERVAL_MS) return
  ccrPrimedAt = Date.now()
  selfCcr().catch(() => {
    // 没接控制面、掉线：只是不显示小字
  })
}

/**
 * 能确定 Claude 走的是 ccr：装了、登录了、启用了，三样都有。少一样就是没配好，
 * 界面上不说它「走 ccr」。本人的（SelfCcr）和团队管理里员工的（AdminCcr）都用它。
 */
export function ccrInUse(ccr: {
  installed: boolean
  loggedIn: boolean
  enabled: boolean
}): boolean {
  return ccr.installed && ccr.loggedIn && ccr.enabled
}

/** 本人 ccr 最近一次问到的状态；还没问过是 null */
export function useSelfCcr(): SelfCcr | null {
  return useSyncExternalStore(
    subscribeCcrState,
    () => ccrNow,
    () => null
  )
}

/** 本人的 Claude 是不是确定走 ccr（`ccrInUse`）；还没问过是 null */
export function useSelfCcrInUse(): boolean | null {
  return useSyncExternalStore(
    subscribeCcrState,
    () => (ccrNow ? ccrInUse(ccrNow) : null),
    () => null
  )
}

/** 本人的 ccr 启用没有；还没问过是 null */
export function useSelfCcrEnabled(): boolean | null {
  return useSyncExternalStore(
    subscribeCcrState,
    () => ccrNow?.enabled ?? null,
    () => null
  )
}

export async function selfCcr(op: SelfCcrAction = "ccr"): Promise<SelfCcr> {
  return rememberCcr(normalizeCcr(await callCoworkTeam(op)))
}

const RELAY_DEVICE_STATUSES: ReadonlySet<unknown> = new Set<RelayDeviceStatus>([
  "active",
  "paused",
  "revoked",
])

/**
 * 问中继这台设备现在是什么状态；没绑定、中继没响应、老控制面是 null。要等中继，
 * 可能很慢，回来时应答里别的字段已经旧了：只取这一样，不记成 ccr 现在的状态。
 */
export async function selfCcrRelayDevice(): Promise<RelayDeviceStatus | null> {
  const r = asObject(
    await callCoworkTeam("ccr", { check: true }, RELAY_CHECK_TIMEOUT_MS)
  )
  const status = asObject(r.relayDevice).status
  return RELAY_DEVICE_STATUSES.has(status)
    ? (status as RelayDeviceStatus)
    : null
}

/** cascade：自己绑的中继账户还有员工在用时（409 ccr_in_use），一起收回 */
export async function selfCcrUnbind(cascade = false): Promise<SelfCcr> {
  return rememberCcr(
    normalizeCcr(await callCoworkTeam("ccr_unbind", { cascade }))
  )
}
