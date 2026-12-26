"use client"

// 「设置 → 更新日志」：最近上线了什么、正在做的走到哪了，下面按批一条一张卡。
// 内容全由控制面给（`lib/cowork/changelog.ts`），只有中文，所以这些字都标了 lang；
// 页面上固定的词跟着界面语言。没有内容的服务器上没有这一页（设置外壳管）。

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { ArrowRight, RotateCw, X } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { Dialog as DialogPrimitive } from "radix-ui"

import { useSettingsNav } from "@/components/settings/settings-nav-context"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useIsMobile } from "@/hooks/use-mobile"
import { useReturnFocus } from "@/hooks/use-return-focus"
import {
  CHANGELOG_KINDS,
  changelogDay,
  changelogTime,
  fetchChangelog,
  fetchChangelogShot,
  markChangelogSeen,
  type Changelog,
  type ChangelogBatch,
  type ChangelogEntry,
  type ChangelogImage,
  type ChangelogKind,
  type ChangelogShot,
  type ChangelogStage,
} from "@/lib/cowork/changelog"
import { useCoworkText, type CoworkTextKey } from "@/lib/cowork/i18n"
import {
  IN_PAGE_HOME_PATH,
  isMobileLayout,
  navigateInPage,
  withoutInPageRecord,
} from "@/lib/in-page-navigation"
import { isDesktop } from "@/lib/platform"
import { cn } from "@/lib/utils"

/** 控制面给的内容只有中文，读屏、断行按中文来。 */
const CONTENT = { lang: "zh-CN", dir: "auto" } as const

const KIND_TEXT: Record<ChangelogKind, CoworkTextKey> = {
  new: "changelogKindNew",
  changed: "changelogKindChanged",
  fixed: "changelogKindFixed",
}
const STAGE_TEXT: Record<ChangelogStage, CoworkTextKey> = {
  planned: "changelogStagePlanned",
  doing: "changelogStageDoing",
  review: "changelogStageReview",
  live: "changelogStageLive",
}
const STAGE_COLOR: Record<ChangelogStage, string> = {
  planned: "bg-muted text-muted-foreground",
  doing: "bg-blue-500/12 text-blue-700 dark:text-blue-300",
  review: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  live: "bg-emerald-500/12 text-emerald-800 dark:text-emerald-300",
}

function KindBadge({ kind }: { kind: ChangelogKind }) {
  const t = useCoworkText()
  return <Badge variant="secondary">{t(KIND_TEXT[kind])}</Badge>
}

function StageBadge({ stage }: { stage: ChangelogStage }) {
  const t = useCoworkText()
  return <Badge className={STAGE_COLOR[stage]}>{t(STAGE_TEXT[stage])}</Badge>
}

export function ChangelogPage() {
  const t = useCoworkText()
  const tNav = useTranslations("SettingsShell.nav")
  const tCommon = useTranslations("Folder.common")
  const locale = useLocale()
  const [log, setLog] = useState<Changelog | null>(null)
  const [failed, setFailed] = useState(false)

  const load = useCallback(() => {
    fetchChangelog().then(
      (next) => {
        setLog(next)
        // 读到了才算看过
        if (next) void markChangelogSeen(next.batches[0]?.batch ?? 0)
      },
      () => setFailed(true)
    )
  }, [])
  useEffect(load, [load])

  return (
    <ScrollArea className="h-full">
      <div className="@container w-full space-y-5 p-3 md:p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <h1 className="text-sm font-semibold">{tNav("changelog")}</h1>
          {log && (
            <p className="text-xs text-muted-foreground">
              {t("changelogAsOf", {
                time: changelogTime(log.generatedAt, locale),
                channel: log.channel,
              })}
            </p>
          )}
        </div>
        {log ? (
          <ChangelogContent log={log} />
        ) : failed ? (
          <div role="alert" className="flex items-center gap-3 text-sm">
            <span>{t("changelogLoadFailed")}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setFailed(false)
                load()
              }}
            >
              <RotateCw className="size-3.5" aria-hidden="true" />
              {t("changelogRetry")}
            </Button>
          </div>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {tCommon("loading")}
          </p>
        )}
      </div>
    </ScrollArea>
  )
}

function ChangelogContent({ log }: { log: Changelog }) {
  const t = useCoworkText()
  const locale = useLocale()
  const [kind, setKind] = useState<ChangelogKind | null>(null)
  const [page, setPage] = useState("")
  const root = useRef<HTMLDivElement>(null)
  const idPrefix = useId()

  const live = useMemo(() => log.batches.flatMap((b) => b.entries), [log])
  const pages = useMemo(
    () => [...new Set(live.map((e) => e.page.name).filter(Boolean))],
    [live]
  )
  const onPage = live.filter((e) => !page || e.page.name === page)
  const shown = (e: ChangelogEntry) =>
    (!page || e.page.name === page) && (!kind || e.kind === kind)
  const batches = log.batches
    .map((b) => ({ ...b, entries: b.entries.filter(shown) }))
    .filter((b) => b.entries.length > 0)

  // 最近上线：上次看过以后装的几批，和侧栏「更新了 N 处」是同一个数。都看过了放
  // 最后一批，不写几处
  const fresh = log.batches.filter((b) => b.fresh)
  const recentBatches = fresh.length > 0 ? fresh : log.batches.slice(0, 1)
  const recent = recentBatches.flatMap((b) => b.entries)
  const days = recentBatches.map((b) => changelogDay(b.at, locale))
  const lastDay = days[0] ?? ""
  const firstDay = days[days.length - 1] ?? ""
  const recentNote = [
    firstDay === lastDay ? lastDay : `${firstDay} – ${lastDay}`,
    fresh.length > 0 && t("changelogCount", { count: String(recent.length) }),
  ].filter(Boolean)

  // 点最近上线的一条，去下面那张卡；正被筛掉的先放出来
  const [target, setTarget] = useState<ChangelogEntry | null>(null)
  useEffect(() => {
    if (!target) return
    const card = root.current?.querySelector<HTMLElement>(
      `[data-changelog-entry="${live.indexOf(target)}"]`
    )
    card?.scrollIntoView({ block: "start" })
    card?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTarget(null)
  }, [target, live])
  const show = (entry: ChangelogEntry) => {
    if (!shown(entry)) {
      setKind(null)
      setPage("")
    }
    setTarget(entry)
  }

  return (
    <div ref={root} className="space-y-5">
      <div className="grid items-start gap-3 @3xl:grid-cols-[1fr_1.2fr]">
        <SummaryBox title={t("changelogRecent")} note={recentNote.join(" · ")}>
          {recent.map((entry) => (
            <li key={live.indexOf(entry)} className={SUMMARY_ITEM}>
              <button
                type="button"
                onClick={() => show(entry)}
                className={SUMMARY_ROW}
              >
                <KindBadge kind={entry.kind} />
                <span className="min-w-0 wrap-anywhere" {...CONTENT}>
                  {entry.title}
                </span>
              </button>
            </li>
          ))}
        </SummaryBox>
        <SummaryBox
          title={t("changelogDoing")}
          note={
            log.open.length > 0
              ? t("changelogDoingCount", { count: String(log.open.length) })
              : ""
          }
        >
          {log.open.map((entry, i) => (
            <OpenEntry key={i} entry={entry} />
          ))}
        </SummaryBox>
      </div>

      {live.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {([null, ...CHANGELOG_KINDS] as const).map((k) => {
            const count = k
              ? onPage.filter((e) => e.kind === k).length
              : onPage.length
            return (
              <Button
                key={k ?? "all"}
                size="sm"
                variant={kind === k ? "secondary" : "ghost"}
                aria-pressed={kind === k}
                onClick={() => setKind(k)}
              >
                {t(k ? KIND_TEXT[k] : "changelogAll")}
                <span className="text-muted-foreground tabular-nums">
                  {count}
                </span>
              </Button>
            )
          })}
          {pages.length > 1 && (
            // Radix 的选项不能是空串，「全部页面」另起一个不会撞上的值
            <Select
              value={page || ALL_PAGES}
              onValueChange={(v) => setPage(v === ALL_PAGES ? "" : v)}
            >
              <SelectTrigger
                size="sm"
                className="ms-auto max-w-full"
                aria-label={t("changelogAllPages")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectItem value={ALL_PAGES}>
                  {t("changelogAllPages")}
                </SelectItem>
                {pages.map((name) => (
                  <SelectItem key={name} value={name} {...CONTENT}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      )}
      {live.length > 0 && batches.length === 0 && (
        <p className="text-sm text-muted-foreground">{t("changelogNoMatch")}</p>
      )}
      {batches.map((batch) => (
        <section
          key={batch.batch}
          aria-labelledby={`${idPrefix}${batch.batch}`}
          className="space-y-2.5"
        >
          <h2
            id={`${idPrefix}${batch.batch}`}
            className="flex items-center gap-2 text-sm font-semibold"
          >
            {t("changelogBatch", {
              day: changelogDay(batch.at, locale),
              batch: String(batch.batch),
            })}
            <StageBadge stage="live" />
          </h2>
          {batch.entries.map((entry) => (
            <EntryCard
              key={live.indexOf(entry)}
              index={live.indexOf(entry)}
              entry={entry}
              batch={batch}
            />
          ))}
        </section>
      ))}
    </div>
  )
}

const ALL_PAGES = " "

// 两列：标签、标题。标签有宽有窄，标题跨行对齐
const SUMMARY_ITEM = "col-span-2 grid grid-cols-subgrid"
const SUMMARY_ROW =
  "col-span-2 grid grid-cols-subgrid items-start px-3 py-2 text-start text-sm outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"

function SummaryBox({
  title,
  note,
  children,
}: {
  title: string
  note: string
  children: ReactNode[]
}) {
  const t = useCoworkText()
  return (
    <section className="overflow-hidden rounded-xl border bg-card">
      <h2 className="flex items-baseline justify-between gap-3 px-3 py-2.5 text-sm font-semibold">
        {title}
        <span className="text-xs font-normal text-muted-foreground">
          {note}
        </span>
      </h2>
      {children.length > 0 ? (
        <ul className="grid grid-cols-[auto_1fr] gap-x-2 divide-y divide-border/60 border-t border-border/60">
          {children}
        </ul>
      ) : (
        <p className="border-t border-border/60 px-3 py-2 text-sm text-muted-foreground">
          {t("changelogNone")}
        </p>
      )}
    </section>
  )
}

/** 正在做的一件：电脑上直接看得到下一步，手机上点开才显示；点开都多一段正文。 */
function OpenEntry({ entry }: { entry: ChangelogEntry }) {
  const t = useCoworkText()
  const mobile = useIsMobile()
  const [open, setOpen] = useState(false)
  return (
    <li className={SUMMARY_ITEM}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={SUMMARY_ROW}
      >
        <StageBadge stage={entry.stage} />
        <span className="min-w-0 space-y-1 wrap-anywhere">
          <span className="block" {...CONTENT}>
            {entry.title}
          </span>
          {open && entry.body && (
            <span
              className="block whitespace-pre-line text-muted-foreground"
              {...CONTENT}
            >
              {entry.body}
            </span>
          )}
          {(open || !mobile) && entry.next && (
            <span
              className="block text-xs leading-5 text-muted-foreground"
              {...CONTENT}
            >
              {t("changelogNext", { text: entry.next })}
            </span>
          )}
        </span>
      </button>
    </li>
  )
}

function EntryCard({
  entry,
  batch,
  index,
}: {
  entry: ChangelogEntry
  batch: ChangelogBatch
  index: number
}) {
  const t = useCoworkText()
  const locale = useLocale()
  return (
    <article
      data-changelog-entry={index}
      tabIndex={-1}
      className="scroll-mt-3 space-y-2 rounded-xl border bg-card p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:p-4"
    >
      <div className="space-y-0.5">
        <div className="flex items-start gap-2">
          <KindBadge kind={entry.kind} />
          <h3
            className="min-w-0 text-sm font-semibold wrap-anywhere"
            {...CONTENT}
          >
            {entry.title}
          </h3>
          {/* 这个人上次看过以后装的：和侧栏、设置图标上的点一个样子。顶上「最近
              上线」只列标题，往下翻时要认得出是哪几张 */}
          {batch.fresh && (
            <span
              data-changelog-unseen=""
              role="img"
              aria-label={t("changelogUnseen")}
              title={t("changelogUnseen")}
              className="ms-auto mt-1.5 size-2 shrink-0 rounded-full bg-[var(--st-unread)]"
            />
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <span {...CONTENT}>{entry.page.name}</span>
          <GoThere href={entry.page.href} />
        </div>
      </div>
      <p
        className="max-w-[44em] text-sm leading-6 whitespace-pre-line wrap-anywhere"
        {...CONTENT}
      >
        {entry.body}
      </p>
      {entry.shots.map((shot, i) => (
        <Comparison key={i} shot={shot} title={entry.title} />
      ))}
      <details className="text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer rounded py-1 outline-none select-none max-md:py-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
          {t("changelogDetails")}
        </summary>
        <ul className="space-y-1 ps-4 pt-1">
          {entry.prs.length > 0 && (
            <li>{entry.prs.map((n) => `PR #${n}`).join(" · ")}</li>
          )}
          <li>
            {t("changelogInstalled", { time: changelogTime(batch.at, locale) })}
          </li>
          <li>
            {t(
              batch.restarted ? "changelogRestarted" : "changelogNotRestarted"
            )}
          </li>
        </ul>
      </details>
    </article>
  )
}

/** 「去看看」：这个人去得了才画。桌面版的工作区是另一个窗口，只写页面名。 */
function GoThere({ href }: { href: string }) {
  const t = useCoworkText()
  const nav = useSettingsNav()
  let go: (() => void) | null = null
  if (nav?.hrefs.has(href)) go = () => nav.go(href)
  else if (href === IN_PAGE_HOME_PATH && !isDesktop())
    go = () => {
      if (isMobileLayout()) navigateInPage(href)
      else withoutInPageRecord(() => window.open(href, "_blank"))
    }
  if (!go || href === "/settings/changelog") return null
  return (
    <button
      type="button"
      onClick={go}
      className="relative inline-flex items-center gap-0.5 rounded text-primary outline-none before:absolute before:-inset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {t("changelogGo")}
      <ArrowRight className="size-3 rtl:-scale-x-100" aria-hidden="true" />
    </button>
  )
}

const SIDES = ["old", "new"] as const
type Side = (typeof SIDES)[number]
const SIDE_TEXT: Record<Side, CoworkTextKey> = {
  old: "changelogOld",
  new: "changelogNew",
}

/** 旧图、新图：放得下就并排，放不下（手机）点「旧 / 新」换着看。 */
function Comparison({ shot, title }: { shot: ChangelogShot; title: string }) {
  const t = useCoworkText()
  const [side, setSide] = useState<Side>("new")
  const both = Boolean(shot.old && shot.new)
  return (
    <div className="space-y-2">
      {both && (
        <div className="flex w-fit rounded-full bg-muted p-0.5 @2xl:hidden">
          {SIDES.map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={side === s}
              onClick={() => setSide(s)}
              className={cn(
                "min-h-8 min-w-14 rounded-full px-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                side === s
                  ? "bg-background font-medium shadow-sm"
                  : "text-muted-foreground"
              )}
            >
              {t(SIDE_TEXT[s])}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-start gap-4 @2xl:flex-nowrap">
        {SIDES.map((s) => {
          const image = shot[s]
          if (!image) return null
          return (
            <figure
              key={s}
              className={cn(
                "min-w-0 space-y-1",
                both && side !== s && "@max-2xl:hidden"
              )}
              // 并排时按图的宽度分，两张缩成一样的比例
              style={{ flex: `0 1 ${image.width}px` }}
            >
              <figcaption
                className={cn(
                  "text-xs text-muted-foreground",
                  both && "@max-2xl:hidden"
                )}
              >
                {t(SIDE_TEXT[s])}
              </figcaption>
              <Picture
                key={image.key}
                image={image}
                alt={t("changelogShotAlt", { side: t(SIDE_TEXT[s]), title })}
              />
            </figure>
          )
        })}
      </div>
    </div>
  )
}

/** 一张图：先按宽高占好位置，滚到才取；点开看原大小。 */
function Picture({ image, alt }: { image: ChangelogImage; alt: string }) {
  const t = useCoworkText()
  const frame = useRef<HTMLDivElement>(null)
  const [src, setSrc] = useState("")
  const [failed, setFailed] = useState(false)
  const [zoomed, setZoomed] = useState(false)

  const load = useCallback(() => {
    fetchChangelogShot(image.key).then(setSrc, () => setFailed(true))
  }, [image.key])
  useEffect(() => {
    const node = frame.current
    if (!node) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        observer.disconnect()
        load()
      },
      {
        root: node.closest("[data-overlayscrollbars-viewport]"),
        rootMargin: "400px 0px",
      }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [load])

  return (
    <div
      ref={frame}
      className="flex max-w-full items-center justify-center overflow-hidden rounded-lg border bg-muted/40"
      style={{
        width: image.width,
        aspectRatio: `${image.width} / ${image.height}`,
      }}
    >
      {src ? (
        <button
          type="button"
          className="block size-full cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={() => setZoomed(true)}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={src} alt={alt} className="size-full" />
        </button>
      ) : failed ? (
        <Button
          size="sm"
          variant="ghost"
          title={t("changelogShotFailed")}
          onClick={() => {
            setFailed(false)
            load()
          }}
        >
          <RotateCw className="size-3.5" aria-hidden="true" />
          {t("changelogRetry")}
        </Button>
      ) : null}
      <FullSize
        src={src}
        alt={alt}
        image={image}
        open={zoomed}
        onOpenChange={setZoomed}
      />
    </div>
  )
}

/** 原大小看图：比屏幕大就拖着看（`ImagePreviewDialog` 会缩到屏幕里，手机上看不清）。 */
function FullSize({
  src,
  alt,
  image,
  open,
  onOpenChange,
}: {
  src: string
  alt: string
  image: ChangelogImage
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useCoworkText()
  const returnFocus = useReturnFocus()
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/85" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          {...returnFocus}
          className="fixed inset-0 z-50 overflow-auto overscroll-contain outline-none"
          onClick={() => onOpenChange(false)}
        >
          <DialogPrimitive.Title className="sr-only">
            {alt}
          </DialogPrimitive.Title>
          <div className="flex min-h-full w-max min-w-full items-center justify-center p-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt=""
              width={image.width}
              height={image.height}
              className="max-w-none rounded-lg"
              onClick={(e) => e.stopPropagation()}
            />
          </div>
          <DialogPrimitive.Close
            aria-label={t("changelogClose")}
            className="fixed end-4 top-[calc(1rem+env(safe-area-inset-top))] rounded-full bg-background/80 p-2 text-foreground outline-none hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-5" aria-hidden="true" />
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
