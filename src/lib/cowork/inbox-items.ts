// 收件箱的条目（抢先版收件箱第二步）：`cowork_team` 的 `inbox_items`、
// `inbox_item_read`、`inbox_item_handle` 三个 op 的类型和封装（控制面在
// control/src/core/service/inbox-items.ts）。
//
// 服务端每次读都按可见规则重新判断，这里不做任何可见性判断。返回值照 team.ts
// 的规矩宽容地读：缺字段当空、多字段忽略、认不出的种类和结果丢掉。条目号是
// JSON 数字，界面里存成文字，发回去时换回数字（`teamNumericId`）。

import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { callCoworkTeam, teamNumericId, type CoworkTeamStatus } from "./team"

/**
 * 控制面 `status.capabilities` 里有这一项才有收件箱条目：这几个 op、
 * `summary.inboxItems`、分享带意图、留言里 @ 人。老控制面没有。
 */
export const INBOX_ITEMS_CAPABILITY = "inbox_items"

/** 控制面有没有收件箱条目，见 `INBOX_ITEMS_CAPABILITY`。 */
export function inboxItemsSupported(
  status: Pick<CoworkTeamStatus, "capabilities"> | null | undefined
): boolean {
  return status?.capabilities?.includes(INBOX_ITEMS_CAPABILITY) ?? false
}

/** 界面用的 `inboxItemsSupported`：跟着最近一次探测的 `status` 变。 */
export function useInboxItemsSupported(): boolean {
  return useCoworkTeamStore((s) => inboxItemsSupported(s.status))
}

export type TeamInboxItemKind = "request" | "receipt" | "mention"

/** 分享时要对方做什么：请看一下、请验收、请接手（「仅供参考」不进收件箱）。 */
export type TeamInboxIntent = "look" | "review" | "takeover"

/** 分享的意图（`share` 的 `intent`、`shares` 每条的 `intent`）：默认仅供参考。 */
export type TeamShareIntent = "fyi" | TeamInboxIntent

export const SHARE_INTENTS: readonly TeamShareIntent[] = [
  "fyi",
  "look",
  "review",
  "takeover",
]

/**
 * 处理结果：看过了（look）；通过、有问题（review）；接手、婉拒（takeover）；
 * 留言转交给了对方的智能体（forwarded，只出现在回执上）。
 */
export type TeamInboxResult =
  | "seen"
  | "pass"
  | "issue"
  | "accept"
  | "decline"
  | "forwarded"

export interface TeamInboxItem {
  id: string
  kind: TeamInboxItemKind
  /** 说的那个会话：主人和会话号（工作界面会话 id 的十进制文字）。 */
  owner: string
  ownerLabel: string
  session: string
  title: string
  /** 让这张卡片出现的人：分享人、处理人、写留言的人。 */
  actor: string
  actorLabel: string
  intent: TeamInboxIntent | null
  /** 一句话（分享说明、处理时附的话、留言开头），服务端打过码；按纯文字画。 */
  excerpt: string
  /** 合进来几次（同一会话上的 @ 累加）。 */
  count: number
  createdAt: string
  updatedAt: string
  read: boolean
  handledAt: string | null
  result: TeamInboxResult | null
}

/** 两栏：`todo` 还没处理的请求；`related` 回执、@ 和处理过的请求。 */
export interface TeamInboxItems {
  todo: TeamInboxItem[]
  related: TeamInboxItem[]
}

/** `summary.inboxItems`（team.ts 的 `normalizeTeamSummary` 读）：还没处理的请求数、没读过的条数。 */
export interface TeamInboxCounts {
  todo: number
  unread: number
}

/** 每种请求能怎么处理；要和控制面的 `INTENT_RESULTS` 一致。 */
export const INBOX_INTENT_RESULTS = {
  look: ["seen"],
  review: ["pass", "issue"],
  takeover: ["accept", "decline"],
} as const satisfies Record<TeamInboxIntent, readonly TeamInboxResult[]>

/** 一次标已读最多几条；要和控制面的 `INBOX_READ_MAX` 一致。 */
export const INBOX_READ_MAX = 100

const KINDS: readonly TeamInboxItemKind[] = ["request", "receipt", "mention"]
const INTENTS: readonly TeamInboxIntent[] = ["look", "review", "takeover"]
const RESULTS: readonly TeamInboxResult[] = [
  "seen",
  "pass",
  "issue",
  "accept",
  "decline",
  "forwarded",
]

type Raw = Record<string, unknown>

function obj(raw: unknown): Raw {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Raw)
    : {}
}

function str(raw: unknown): string {
  if (typeof raw === "string") return raw
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw)
  return ""
}

function count(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.max(0, Math.floor(raw))
    : 0
}

function oneOf<T extends string>(list: readonly T[], raw: unknown): T | null {
  return list.find((x) => x === raw) ?? null
}

export function normalizeTeamInboxItem(raw: unknown): TeamInboxItem | null {
  const r = obj(raw)
  const id = str(r.id)
  const kind = oneOf(KINDS, r.kind)
  const session = str(r.session)
  if (!id || !kind || !session) return null
  const owner = str(r.owner)
  const actor = str(r.actor)
  return {
    id,
    kind,
    owner,
    ownerLabel: str(r.ownerLabel) || owner,
    session,
    title: str(r.title),
    actor,
    actorLabel: str(r.actorLabel) || actor,
    intent: oneOf(INTENTS, r.intent),
    excerpt: str(r.excerpt),
    count: Math.max(1, count(r.count)),
    createdAt: str(r.createdAt),
    updatedAt: str(r.updatedAt),
    read: r.read === true,
    handledAt: str(r.handledAt) || null,
    result: oneOf(RESULTS, r.result),
  }
}

function items(raw: unknown): TeamInboxItem[] {
  return (Array.isArray(raw) ? raw : [])
    .map(normalizeTeamInboxItem)
    .filter((x): x is TeamInboxItem => x !== null)
}

export function normalizeTeamInboxItems(raw: unknown): TeamInboxItems {
  const r = obj(raw)
  return { todo: items(r.todo), related: items(r.related) }
}

// ─── 各个 op ────────────────────────────────────────────────────────────────

export async function teamInboxItems(): Promise<TeamInboxItems> {
  return normalizeTeamInboxItems(await callCoworkTeam("inbox_items"))
}

/** 标已读；看不到、已经没了的服务端跳过（`skipped`），不报错。 */
export async function teamInboxItemsRead(
  ids: readonly string[]
): Promise<{ read: number; skipped: number }> {
  const r = obj(
    await callCoworkTeam("inbox_item_read", { ids: ids.map(teamNumericId) })
  )
  return { read: count(r.read), skipped: count(r.skipped) }
}

/**
 * 处理一条请求，`note` 是附的一句话（服务端打码后放进给分享人的回执）。
 * 已经处理过的服务端不改（`changed` 为假），回的是原来的结果；界面照回来的
 * `item` 画。
 */
export async function teamInboxItemHandle(
  id: string,
  result: TeamInboxResult,
  note?: string
): Promise<{ changed: boolean; item: TeamInboxItem | null }> {
  const args: Record<string, unknown> = { id: teamNumericId(id), result }
  if (note) args.note = note
  const r = obj(await callCoworkTeam("inbox_item_handle", args))
  return { changed: r.changed === true, item: normalizeTeamInboxItem(r.item) }
}
