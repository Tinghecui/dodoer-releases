// CoTeam 的团队管理（#1882）：兼管理员的员工在客户端「设置 → 团队管理」里
// 开号、停用、重置密码、装 ccr、管组；组长管自己的组。命令 `cowork_admin`
// 的封装、类型和「谁能进这一页」的判断。
//
// 和 `cowork_team` 同一个做法：`getTransport().call("cowork_admin", { op, … })`，
// 浏览器里是同源 POST，由 CoTeam 的 nginx 接走；桌面版远程窗口由 Rust 原样
// 代发。谁能做什么全由服务端判断，这里只看 `status.admin` 和 `leaderOf` 决定
// 画不画入口。返回值宽容地读：缺字段当空、多字段忽略。
//
// 初始密码只交给调用的组件，这里不存、不打日志。

import { isCcrVersion } from "@/lib/cowork/ccr-version"
import { useEffect, useState } from "react"
import { getTransport } from "@/lib/transport"
import {
  CoworkTeamError,
  TEAM_SIGNED_OUT_CODE,
  isSignedOut,
  normalizeTeamStatus,
  teamNumericId,
  teamStatusRaw,
  toCoworkTeamError,
  type CoworkTeamStatus,
} from "./team"

export const COWORK_ADMIN_COMMAND = "cowork_admin"
/** 开号、装 ccr 在服务端要跑一阵子：不传的话桌面远程窗口 30 秒就断。 */
export const ADMIN_LONG_TIMEOUT_MS = 180_000

// ─── 类型 ─────────────────────────────────────────────────────────────────

export type AdminGroupRole = "member" | "leader"

export interface AdminUserGroup {
  id: string
  name: string
  role: AdminGroupRole
}

export interface AdminUser {
  name: string
  label: string
  disabled: boolean
  /** 兼管理员。 */
  admin: boolean
  groups: AdminUserGroup[]
}

/** 开号、重置密码的结果：初始密码只显示这一次。 */
export interface AdminUserCreated {
  name: string
  label: string
  initialPassword: string
}

export interface AdminPasswordReset {
  name: string
  initialPassword: string
}

export interface AdminUserState {
  name: string
  disabled: boolean
}

export interface AdminCcr {
  installed: boolean
  version: string | null
  loggedIn: boolean
  enabled: boolean
  /** `ccr_install` 等到头还没装完时为真：隔一阵子再调 `ccr` 看。 */
  installing: boolean
  /** 员工的 ccr 绑的是谁的中继账户；没绑、服务器太老不回这个字段时为 null。 */
  binding: AdminCcrBinding | null
  /** 能不能「用我的 ccr」：服务器支持、调用的管理员自己绑好了中继账户时为真。 */
  bindable: boolean
  /** 中继现在提供的最新版本；没查到、服务器太老不回这个字段时为 null。 */
  latest: string | null
  /** 服务器回不回 `latest`（太老的不回）。 */
  latestKnown: boolean
  /** 最近一次去问中继没问成。`latest` 是空的又不是这个，就是还没查完。 */
  latestError: boolean
}

/** ccr 的绑定（#2071）：员工自己绑的（`self`），或者管理员替他绑的（`admin`）。 */
export interface AdminCcrBinding {
  by: "self" | "admin"
  /** 中继账户的邮箱。 */
  email: string
  /** 替他绑的管理员登录名；自己绑的为 null。 */
  admin: string | null
}

export interface AdminGroupMember {
  name: string
  label: string
  role: AdminGroupRole
  disabled: boolean
  /** 被加进组、本人还没接受邀请（控制面 0.18 起进组要本人接受）。 */
  pending: boolean
}

export interface AdminGroup {
  /** 界面里存成文字，发请求时用 `teamNumericId` 换成数字。 */
  id: string
  name: string
  members: AdminGroupMember[]
}

// ─── 宽容地读 ───────────────────────────────────────────────────────────────

type Raw = Record<string, unknown>

function obj(raw: unknown): Raw {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Raw)
    : {}
}

function arr(raw: unknown): unknown[] {
  return Array.isArray(raw) ? raw : []
}

function str(raw: unknown): string {
  if (typeof raw === "string") return raw
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw)
  return ""
}

function compact<T>(items: (T | null)[]): T[] {
  return items.filter((item): item is T => item !== null)
}

function role(raw: unknown): AdminGroupRole {
  return raw === "leader" ? "leader" : "member"
}

function userGroup(raw: unknown): AdminUserGroup | null {
  const r = obj(raw)
  const id = str(r.id)
  if (!id) return null
  return { id, name: str(r.name) || id, role: role(r.role) }
}

function adminUser(raw: unknown): AdminUser | null {
  const r = obj(raw)
  const name = str(r.name)
  if (!name) return null
  return {
    name,
    label: str(r.label) || name,
    disabled: r.disabled === true,
    admin: r.admin === true,
    groups: compact(arr(r.groups).map(userGroup)),
  }
}

function groupMember(raw: unknown): AdminGroupMember | null {
  const r = obj(raw)
  const name = str(r.name)
  if (!name) return null
  return {
    name,
    label: str(r.label) || name,
    role: role(r.role),
    disabled: r.disabled === true,
    pending: r.pending === true,
  }
}

export function normalizeAdminUsers(raw: unknown): AdminUser[] {
  return compact(arr(obj(raw).users).map(adminUser))
}

export function normalizeAdminUserCreated(raw: unknown): AdminUserCreated {
  const r = obj(raw)
  const name = str(r.name)
  return {
    name,
    label: str(r.label) || name,
    initialPassword: str(r.initialPassword),
  }
}

export function normalizeAdminPasswordReset(raw: unknown): AdminPasswordReset {
  const r = obj(raw)
  return { name: str(r.name), initialPassword: str(r.initialPassword) }
}

export function normalizeAdminUserState(raw: unknown): AdminUserState {
  const r = obj(raw)
  return { name: str(r.name), disabled: r.disabled === true }
}

/** 绑定：不是对象、`by` 不认识时当没绑；邮箱、管理员名不是文字时当空。 */
function ccrBinding(raw: unknown): AdminCcrBinding | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Raw
  if (r.by !== "self" && r.by !== "admin") return null
  return {
    by: r.by,
    email: typeof r.email === "string" ? r.email : "",
    admin: typeof r.admin === "string" && r.admin ? r.admin : null,
  }
}

export function normalizeAdminCcr(raw: unknown): AdminCcr {
  const r = obj(raw)
  return {
    installed: r.installed === true,
    version: str(r.version) || null,
    loggedIn: r.loggedIn === true,
    enabled: r.enabled === true,
    installing: r.installing === true,
    binding: ccrBinding(r.binding),
    bindable: r.bindable === true,
    latest: isCcrVersion(r.latest) ? r.latest : null,
    latestKnown: "latest" in r,
    latestError: r.latestError === true,
  }
}

/** 一个组；没有组号的读成 null。 */
function adminGroup(raw: unknown): AdminGroup | null {
  const r = obj(raw)
  const id = str(r.id)
  if (!id) return null
  return {
    id,
    name: str(r.name) || id,
    members: compact(arr(r.members).map(groupMember)),
  }
}

/** 单个组的返回值；连组号都没有时给一个空组（id 为空字符串）。 */
export function normalizeAdminGroup(raw: unknown): AdminGroup {
  return adminGroup(raw) ?? { id: "", name: "", members: [] }
}

export function normalizeAdminGroups(raw: unknown): AdminGroup[] {
  return compact(arr(obj(raw).groups).map(adminGroup))
}

// ─── 命令 ─────────────────────────────────────────────────────────────────

/**
 * 调一次 `cowork_admin`；失败一律抛 `CoworkTeamError`（服务端的 `code`、
 * 给人看的中文 `message` 原样带上）。回 `{ signedOut: true }` 时抛
 * `signed_out`；团队 store 的 `available` 不动，留给 `status` 探测自己管。
 */
export async function callCoworkAdmin(
  op: string,
  args: Record<string, unknown> = {},
  timeoutMs?: number
): Promise<unknown> {
  let raw: unknown
  try {
    raw = await getTransport().call<unknown>(
      COWORK_ADMIN_COMMAND,
      { ...args, op },
      { timeoutMs }
    )
  } catch (err) {
    throw toCoworkTeamError(err)
  }
  if (isSignedOut(raw)) throw new CoworkTeamError(TEAM_SIGNED_OUT_CODE, "")
  return raw
}

// ─── 各个 op ────────────────────────────────────────────────────────────────

export async function adminUsers(): Promise<AdminUser[]> {
  return normalizeAdminUsers(await callCoworkAdmin("users"))
}

export async function adminUserAdd(
  name: string,
  label: string
): Promise<AdminUserCreated> {
  return normalizeAdminUserCreated(
    await callCoworkAdmin("user_add", { name, label }, ADMIN_LONG_TIMEOUT_MS)
  )
}

export async function adminUserDisable(name: string): Promise<AdminUserState> {
  return normalizeAdminUserState(
    await callCoworkAdmin("user_disable", { name })
  )
}

export async function adminUserEnable(name: string): Promise<AdminUserState> {
  return normalizeAdminUserState(await callCoworkAdmin("user_enable", { name }))
}

export async function adminUserResetPassword(
  name: string
): Promise<AdminPasswordReset> {
  return normalizeAdminPasswordReset(
    await callCoworkAdmin("user_reset_password", { name })
  )
}

export async function adminCcr(name: string): Promise<AdminCcr> {
  return normalizeAdminCcr(await callCoworkAdmin("ccr", { name }))
}

export async function adminCcrInstall(name: string): Promise<AdminCcr> {
  return normalizeAdminCcr(
    await callCoworkAdmin("ccr_install", { name }, ADMIN_LONG_TIMEOUT_MS)
  )
}

export async function adminCcrEnable(name: string): Promise<AdminCcr> {
  return normalizeAdminCcr(await callCoworkAdmin("ccr_enable", { name }))
}

export async function adminCcrDisable(name: string): Promise<AdminCcr> {
  return normalizeAdminCcr(await callCoworkAdmin("ccr_disable", { name }))
}

/** 用管理员自己的中继账户给员工登录 ccr（#2071）；员工没装 ccr 时服务端会先装。 */
export async function adminCcrBindMine(name: string): Promise<AdminCcr> {
  return normalizeAdminCcr(
    await callCoworkAdmin("ccr_bind_mine", { name }, ADMIN_LONG_TIMEOUT_MS)
  )
}

/** 收回员工的 ccr 登录：员工本机的 ccr 马上用不了。 */
export async function adminCcrUnbind(name: string): Promise<AdminCcr> {
  return normalizeAdminCcr(
    await callCoworkAdmin("ccr_unbind", { name }, ADMIN_LONG_TIMEOUT_MS)
  )
}

/** 按现在的绑定把登录重新写到员工那边一次。 */
export async function adminCcrRelogin(name: string): Promise<AdminCcr> {
  return normalizeAdminCcr(
    await callCoworkAdmin("ccr_relogin", { name }, ADMIN_LONG_TIMEOUT_MS)
  )
}

export async function adminGroups(): Promise<AdminGroup[]> {
  return normalizeAdminGroups(await callCoworkAdmin("groups"))
}

export async function adminGroupCreate(name: string): Promise<AdminGroup> {
  return normalizeAdminGroup(await callCoworkAdmin("group_create", { name }))
}

export async function adminGroupRename(
  id: string,
  name: string
): Promise<AdminGroup> {
  return normalizeAdminGroup(
    await callCoworkAdmin("group_rename", { id: teamNumericId(id), name })
  )
}

export async function adminGroupDelete(id: string): Promise<void> {
  await callCoworkAdmin("group_delete", { id: teamNumericId(id) })
}

export async function adminGroupMemberAdd(
  id: string,
  name: string
): Promise<AdminGroup> {
  return normalizeAdminGroup(
    await callCoworkAdmin("group_member_add", { id: teamNumericId(id), name })
  )
}

export async function adminGroupMemberRemove(
  id: string,
  name: string
): Promise<AdminGroup> {
  return normalizeAdminGroup(
    await callCoworkAdmin("group_member_remove", {
      id: teamNumericId(id),
      name,
    })
  )
}

export async function adminGroupLeaderSet(
  id: string,
  name: string,
  leader: boolean
): Promise<AdminGroup> {
  return normalizeAdminGroup(
    await callCoworkAdmin("group_leader_set", {
      id: teamNumericId(id),
      name,
      leader,
    })
  )
}

// ─── 全机的智能体（抢先版 7b）───────────────────────────────────────────────

/**
 * 控制面能在团队管理里替员工配 AI 账户、装 / 升级全机智能体时，`status` 的
 * `capabilities` 里有它；老控制面没有，这两样就不画。
 */
export const ADMIN_AGENTS_CAPABILITY = "admin_agents"

export interface AdminAgentCli {
  cli: string
  version: string | null
  /** npm 上的最新版：没查（轮询进度时不查）、查不到时为 null。 */
  latest: string | null
}

export interface AdminAgentAdapter {
  cli: string
  version: string | null
  /** 这一版 codeg 用的版本。 */
  pinned: string | null
}

/** 最近一次全机安装。 */
export interface AdminAgentsInstall {
  /** `running`、`ok`、`failed`。 */
  state: string
  by: string | null
  startedAt: string | null
  /** 服务端写好的一句结论（没装上时带原因）。 */
  summary: string | null
  error: string | null
}

export interface AdminAgents {
  clis: AdminAgentCli[]
  adapters: AdminAgentAdapter[]
  install: AdminAgentsInstall | null
}

function strOrNull(raw: unknown): string | null {
  return str(raw) || null
}

function agentCli(raw: unknown): AdminAgentCli | null {
  const r = obj(raw)
  const cli = str(r.cli)
  if (!cli) return null
  return { cli, version: strOrNull(r.version), latest: strOrNull(r.latest) }
}

function agentAdapter(raw: unknown): AdminAgentAdapter | null {
  const r = obj(raw)
  const cli = str(r.cli)
  if (!cli) return null
  return { cli, version: strOrNull(r.version), pinned: strOrNull(r.pinned) }
}

export function normalizeAdminAgentsInstall(
  raw: unknown
): AdminAgentsInstall | null {
  const r = obj(raw)
  const state = str(r.state)
  if (!state) return null
  return {
    state,
    by: strOrNull(r.by),
    startedAt: strOrNull(r.startedAt),
    summary: strOrNull(r.summary),
    error: strOrNull(r.error),
  }
}

export function normalizeAdminAgents(raw: unknown): AdminAgents {
  const r = obj(raw)
  return {
    clis: compact(arr(r.clis).map(agentCli)),
    adapters: compact(arr(r.adapters).map(agentAdapter)),
    install: normalizeAdminAgentsInstall(r.install),
  }
}

/**
 * 全机智能体的版本和最近一次安装。`latest` 为真才让服务端上网查最新版
 * （打开页面、手动刷新时），要等 npm，用长超时；装的时候轮询进度不带。
 */
export async function adminAgents(latest = false): Promise<AdminAgents> {
  return normalizeAdminAgents(
    latest
      ? await callCoworkAdmin("agents", { latest: true }, ADMIN_LONG_TIMEOUT_MS)
      : await callCoworkAdmin("agents")
  )
}

/**
 * 全机装 / 升级（`{ 名字: 版本 }`）：服务端在后台装，马上回 `running`，
 * 接着用 `adminAgents()` 看进度。已经有一次在装时服务端回 `conflict`。
 */
export async function adminAgentsInstall(
  packages: Record<string, string>
): Promise<AdminAgentsInstall | null> {
  const raw = await callCoworkAdmin(
    "agents_install",
    { packages },
    ADMIN_LONG_TIMEOUT_MS
  )
  return normalizeAdminAgentsInstall(obj(raw).install)
}

// ─── 谁能进「团队管理」 ───────────────────────────────────────────────────────

/**
 * 能不能进「设置 → 团队管理」：个人模式（applicable 为假）、不知道「我」是谁
 * 时不能。兼管理员不看分享总开关；只是组长的人和团队里别的功能一样，要
 * 分享总开关开着。真正的授权在服务端。
 */
export function canManageTeam(status: CoworkTeamStatus | null): boolean {
  if (!status || !status.applicable || !status.me.name) return false
  if (status.admin) return true
  return status.enabled && status.leaderOf.length > 0
}

/** 能进团队管理时探到的 `status`，加上这台控制面给的能力（`capabilities`）。 */
export interface TeamAdminAccess extends CoworkTeamStatus {
  capabilities: string[]
}

/** 这个窗口探到的结果：能进时是 `status`，不能进时是 null。 */
let accessProbe: Promise<TeamAdminAccess | null> | null = null

function probeTeamAdminAccess(): Promise<TeamAdminAccess | null> {
  accessProbe ??= teamStatusRaw().then(
    (raw) => {
      if (isSignedOut(raw)) return null
      const status = normalizeTeamStatus(raw)
      if (!canManageTeam(status)) return null
      return { ...status, capabilities: status.capabilities ?? [] }
    },
    () => null
  )
  return accessProbe
}

export function resetTeamAdminAccessForTests(): void {
  accessProbe = null
}

/**
 * 设置窗口是单独的窗口，没有主窗口侧栏的团队轮询：这里自己探一次
 * `status`，同一个窗口里几处一起用只探一次。还在探时是 `undefined`；
 * 调不通、登录过期、没有管理权限时是 null；能进时是 `status`。
 */
export function useTeamAdminAccess(): TeamAdminAccess | null | undefined {
  const [access, setAccess] = useState<TeamAdminAccess | null | undefined>(
    undefined
  )
  useEffect(() => {
    let alive = true
    void probeTeamAdminAccess().then((next) => {
      if (alive) setAccess(next)
    })
    return () => {
      alive = false
    }
  }, [])
  return access
}
