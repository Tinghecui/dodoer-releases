"use client"

// 设置 → 技能 的提示：在页面最底下占一条，把列表往上让一点。不用右下角（手机上
// 是顶上）的弹窗，那会盖住开关，或者盖住标题和标签。

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { AlertTriangle, Check, Loader2, X } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"

export interface SkillNotice {
  tone: "success" | "error" | "busy"
  title: string
  description?: string
  /**
   * 单独占一条，用这个名字认：别的提示、别的操作都不动它，等人手动关，或者同一个
   * 名字的来换。不写的共用一条，后来的盖掉前面的。
   */
  own?: string
}

interface SkillNoticeControl {
  notify: (notice: SkillNotice) => void
  /** 收起共用的那条 */
  clear: () => void
  /** 收起单独占着的那条 */
  dismiss: (own: string) => void
}

const SkillNoticeContext = createContext<SkillNoticeControl | null>(null)

export function useSkillNotice(): SkillNoticeControl {
  const control = useContext(SkillNoticeContext)
  if (!control) throw new Error("useSkillNotice needs a SkillNoticeArea")
  return control
}

/** 成功的说一声就收起；失败的、还在等的留着，等人关掉或者下一次操作 */
const SUCCESS_MS = 4000

export function SkillNoticeArea({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<SkillNotice | null>(null)
  const [kept, setKept] = useState<readonly SkillNotice[]>([])
  const clear = useCallback(() => setNotice(null), [])
  const dismiss = useCallback(
    (own: string) => setKept((list) => list.filter((n) => n.own !== own)),
    []
  )
  const notify = useCallback((next: SkillNotice) => {
    if (next.own === undefined) return setNotice(next)
    setKept((list) =>
      list.some((n) => n.own === next.own)
        ? list.map((n) => (n.own === next.own ? next : n))
        : [...list, next]
    )
  }, [])
  const control = useMemo<SkillNoticeControl>(
    () => ({ notify, clear, dismiss }),
    [notify, clear, dismiss]
  )

  useEffect(() => {
    if (notice?.tone !== "success") return
    const timer = window.setTimeout(clear, SUCCESS_MS)
    return () => window.clearTimeout(timer)
  }, [notice, clear])

  return (
    <SkillNoticeContext.Provider value={control}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">{children}</div>
        {(kept.length > 0 || notice) && (
          <div className="max-h-1/3 shrink-0 overflow-y-auto">
            {kept.map((n) => (
              <NoticeRow
                key={n.own}
                notice={n}
                onClose={() => dismiss(n.own!)}
              />
            ))}
            {notice && <NoticeRow notice={notice} onClose={clear} />}
          </div>
        )}
      </div>
    </SkillNoticeContext.Provider>
  )
}

function NoticeRow({
  notice,
  onClose,
}: {
  notice: SkillNotice
  onClose: () => void
}) {
  const t = useTranslations("SkillsPage")
  // 新来的、换了字的滚到看得见的地方：前面几条把这一块占满了的时候，它排在下面
  // 看不见。只滚提示这一块；`scrollIntoView` 会连外面几层一起滚
  const rowRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const row = rowRef.current
    const area = row?.parentElement
    if (!row || !area) return
    const { top, bottom } = row.getBoundingClientRect()
    const seen = area.getBoundingClientRect()
    if (top < seen.top) area.scrollTop -= seen.top - top
    else if (bottom > seen.bottom) {
      // 比这一块还高的：露出开头
      area.scrollTop += Math.min(bottom - seen.bottom, top - seen.top)
    }
  }, [notice])
  return (
    <div
      ref={rowRef}
      data-testid="skill-notice"
      role={notice.tone === "error" ? "alert" : "status"}
      className="mx-3 mb-3 flex items-start gap-2 rounded-lg border bg-card px-3 py-2 md:mx-4 md:mb-4"
    >
      {notice.tone === "error" ? (
        <AlertTriangle
          aria-hidden
          className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
        />
      ) : notice.tone === "busy" ? (
        <Loader2
          aria-hidden
          className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-muted-foreground"
        />
      ) : (
        <Check
          aria-hidden
          className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
        />
      )}
      <div className="max-h-32 min-w-0 flex-1 overflow-y-auto text-sm">
        <p className="break-words">{notice.title}</p>
        {notice.description && (
          <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
            {notice.description}
          </p>
        )}
      </div>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={t("close")}
        onClick={onClose}
      >
        <X />
      </Button>
    </div>
  )
}
