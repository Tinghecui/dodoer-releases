// 「设置 → 更新日志」那一页的内容：走 `cowork_team` 的三个 op，内容由控制面给，前端
// 里一个字都没有。宽容地读：缺字段、认不出的分类和档位跳过那一条，别的照常。

import {
  callCoworkTeam,
  isUnknownTeamOpError,
  TEAM_SIGNED_OUT_CODE,
  toCoworkTeamError,
} from "@/lib/cowork/team"
import {
  noteChangelogHint,
  useChangelogStore,
} from "@/stores/cowork-changelog-store"

export const CHANGELOG_KINDS = ["new", "changed", "fixed"] as const
export type ChangelogKind = (typeof CHANGELOG_KINDS)[number]
export const CHANGELOG_STAGES = ["planned", "doing", "review", "live"] as const
export type ChangelogStage = (typeof CHANGELOG_STAGES)[number]

export interface ChangelogImage {
  key: string
  width: number
  height: number
}

export interface ChangelogShot {
  old: ChangelogImage | null
  new: ChangelogImage | null
}

export interface ChangelogEntry {
  kind: ChangelogKind
  title: string
  body: string
  page: { name: string; href: string }
  stage: ChangelogStage
  /** 第几批上线的；还没上线是 null。 */
  batch: number | null
  /** 还没上线的写下一步。 */
  next: string
  prs: number[]
  shots: ChangelogShot[]
}

export interface ChangelogBatch {
  batch: number
  /** 装上的时间；有的只记了日期（`2026-01-31`）。 */
  at: string
  restarted: boolean
  /** 这个人上次看过以后装的；控制面算的，和侧栏提示的几处一个算法。 */
  fresh: boolean
  entries: ChangelogEntry[]
}

export interface Changelog {
  generatedAt: string
  channel: string
  /** 上线了的，新的一批在前。 */
  batches: ChangelogBatch[]
  /** 还没上线的，次序是服务器给的。 */
  open: ChangelogEntry[]
}

type Raw = Record<string, unknown>
const obj = (raw: unknown): Raw =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Raw) : {}
const arr = (raw: unknown): unknown[] => (Array.isArray(raw) ? raw : [])
const str = (raw: unknown): string => (typeof raw === "string" ? raw : "")
const whole = (raw: unknown): number =>
  typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : 0

function entryOf(raw: unknown, images: Raw): ChangelogEntry | null {
  const r = obj(raw)
  const kind = CHANGELOG_KINDS.find((k) => k === r.kind)
  const stage = CHANGELOG_STAGES.find((s) => s === r.stage)
  const title = str(r.title)
  if (!kind || !stage || !title) return null
  const page = obj(r.page)
  const image = (key: unknown): ChangelogImage | null => {
    if (typeof key !== "string") return null
    const width = whole(obj(images[key]).width)
    const height = whole(obj(images[key]).height)
    return width && height ? { key, width, height } : null
  }
  return {
    kind,
    title,
    body: str(r.body),
    page: { name: str(page.name), href: str(page.href) },
    stage,
    batch: stage === "live" ? whole(r.batch) : null,
    next: str(r.next),
    prs: arr(r.prs).map(whole).filter(Boolean),
    shots: arr(r.shots)
      .map((s) => ({ old: image(obj(s).old), new: image(obj(s).new) }))
      .filter((s) => s.old || s.new),
  }
}

export function normalizeChangelog(raw: unknown): Changelog {
  const r = obj(raw)
  const images = obj(r.images)
  const fresh = arr(r.fresh)
  const entries = arr(r.entries)
    .map((e) => entryOf(e, images))
    .filter((e): e is ChangelogEntry => e !== null)
  return {
    generatedAt: str(r.generatedAt),
    channel: str(r.channel),
    batches: arr(r.batches)
      .map((b) => {
        const batch = whole(obj(b).batch)
        return {
          batch,
          at: str(obj(b).at),
          restarted: obj(b).restarted === true,
          fresh: fresh.includes(batch),
          entries: entries.filter((e) => e.batch === batch),
        }
      })
      .filter((b) => b.batch > 0 && b.entries.length > 0)
      .sort((a, b) => b.batch - a.batch),
    open: entries.filter((e) => e.stage !== "live"),
  }
}

// 安装记录按北京时间记，日期也按它显示，和别处说的「12 月 24 日那一批」对得上
function format(
  at: string,
  locale: string,
  options: Intl.DateTimeFormatOptions
): string {
  const onlyDay = !at.includes("T")
  const date = new Date(onlyDay ? `${at}T12:00:00+08:00` : at)
  if (Number.isNaN(date.getTime())) return at
  const timeZone = "Asia/Shanghai"
  const year = (d: Date) =>
    d.toLocaleDateString("en", { year: "numeric", timeZone })
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    month: "short",
    day: "numeric",
    ...(year(date) === year(new Date()) ? {} : { year: "numeric" }),
    ...(onlyDay ? {} : options),
  }).format(date)
}

/** 哪一天；不是今年的带上年份。 */
export const changelogDay = (at: string, locale: string): string =>
  format(at, locale, {})

/** 哪一天几点；只记了日期的只写哪一天。 */
export const changelogTime = (at: string, locale: string): string =>
  format(at, locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })

// 问到了、答案是这里没有：内容被撤下来了；这台服务器没有控制面；老控制面不认这个
// 操作；登录过期了。后三种只有设置外壳没问到 status 就放这一页出来时才碰得到。
const NO_CHANGELOG_CODES = new Set([
  "not_found",
  "not_implemented",
  TEAM_SIGNED_OUT_CODE,
])

/** null：这台服务器没有更新日志，入口跟着收起。没问到（网断了、控制面停着）照抛。 */
export async function fetchChangelog(): Promise<Changelog | null> {
  try {
    return normalizeChangelog(await callCoworkTeam("changelog"))
  } catch (err) {
    const error = toCoworkTeamError(err)
    if (NO_CHANGELOG_CODES.has(error.code) || isUnknownTeamOpError(error)) {
      noteChangelogHint(null)
      return null
    }
    throw err
  }
}

// 编号就是图的内容算出来的，取到过的不用再取
const shots = new Map<string, Promise<string>>()

/** 一张图，能直接放进 `src`。没取到的不记，下次再取。 */
export function fetchChangelogShot(key: string): Promise<string> {
  const cached = shots.get(key)
  if (cached) return cached
  const loading = callCoworkTeam("changelog_shot", { key }).then((raw) => {
    const data = str(obj(raw).data)
    if (!data) throw new Error("empty changelog image")
    return `data:image/png;base64,${data}`
  })
  shots.set(key, loading)
  loading.catch(() => shots.delete(key))
  return loading
}

/** 看过、关掉了第 `batch` 批：马上不再提示，再记到账户上。永不 reject。 */
export async function markChangelogSeen(batch: number): Promise<void> {
  if (batch <= 0) return
  useChangelogStore.getState().dismiss(batch)
  try {
    noteChangelogHint({
      changelog: await callCoworkTeam("changelog_seen", { batch }),
    })
  } catch (err) {
    console.warn("[changelog] seen not saved:", toCoworkTeamError(err).code)
  }
}

export function resetChangelogForTests(): void {
  shots.clear()
  useChangelogStore.getState().reset()
}
