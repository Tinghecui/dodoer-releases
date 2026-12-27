"use client"

import { useEffect, useRef, type ReactNode } from "react"
import { Copy, Eye, Loader2, Pencil, RotateCcw, Save, X } from "lucide-react"
import { useTranslations } from "next-intl"

import { SettingsLoadError } from "@/components/settings/settings-load-error"
import { SkillPreview } from "@/components/settings/skill-markdown"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import type { SkillEditor } from "@/hooks/use-skill-editor"
import { useSkillFailureText } from "@/hooks/use-skill-failure-text"
import type { MySkill } from "@/lib/my-skills"
import { restoreFocus } from "@/lib/restore-focus"

const INERT = "aria-disabled:pointer-events-none aria-disabled:opacity-50"

/** 「我自己的」里打开的一个技能：在哪、给谁用、内容，能改的在这里改 */
export function MySkillDetail({
  skill,
  editor,
  source,
  usage,
  menu,
  onSave,
  onReset,
  onCopy,
  onClose,
}: {
  skill: MySkill
  editor: SkillEditor
  source: string
  usage: ReactNode
  menu: ReactNode
  onSave: () => void
  onReset: () => void
  /** 改不了的（智能体自带的）：复制一份来改 */
  onCopy: () => void
  onClose: () => void
}) {
  const t = useTranslations("SkillsPage")
  const failureText = useSkillFailureText()
  const readOnly = skill.kind === "bundled"
  const { ready } = editor

  // 打开以后焦点跟过来：先到标题，要改的等正文读出来再到编辑框
  const titleRef = useRef<HTMLHeadingElement | null>(null)
  const boxRef = useRef<HTMLTextAreaElement | null>(null)
  const boxWanted = useRef(editor.editing)
  useEffect(() => {
    if (!boxRef.current) titleRef.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    if (!ready || !boxWanted.current) return
    boxWanted.current = false
    boxRef.current?.focus({ preventScroll: true })
  }, [ready])
  // 「重置」「保存」用完跟着收起来的：焦点放回标题
  const canSave = editor.editing || editor.dirty
  useEffect(() => {
    if (!canSave) restoreFocus(() => titleRef.current)
  }, [canSave])
  const unchanged = !ready || !editor.dirty || editor.saving
  return (
    <section
      data-testid="my-skill-detail"
      aria-label={skill.name}
      className="flex h-full min-h-0 flex-col"
    >
      <header className="shrink-0 space-y-2 border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <h3
            ref={titleRef}
            tabIndex={-1}
            className="min-w-0 flex-1 truncate rounded-sm text-sm font-semibold outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            {skill.name}
          </h3>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("close")}
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
        <p className="break-words text-xs text-muted-foreground">
          {source}
          {" · "}
          <span dir="ltr" className="break-all font-mono text-2xs">
            {skill.path}
          </span>
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {readOnly ? (
            <Button size="sm" variant="outline" onClick={onCopy}>
              <Copy className="h-3.5 w-3.5" />
              {t("copyToEdit")}
            </Button>
          ) : (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={!ready}
                onClick={() => editor.setEditing(!editor.editing)}
              >
                {editor.editing ? (
                  <Eye className="h-3.5 w-3.5" />
                ) : (
                  <Pencil className="h-3.5 w-3.5" />
                )}
                {editor.editing ? t("mine.preview") : t("mine.edit")}
              </Button>
              {canSave && (
                <>
                  {/* 不用 `disabled`：按下去就变灰的按钮，键盘的焦点会丢 */}
                  <Button
                    size="sm"
                    variant="outline"
                    className={INERT}
                    aria-disabled={unchanged}
                    onClick={unchanged ? undefined : onReset}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t("mine.reset")}
                  </Button>
                  <Button
                    size="sm"
                    className={INERT}
                    aria-disabled={unchanged}
                    onClick={unchanged ? undefined : onSave}
                  >
                    {editor.saving ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Save className="h-3.5 w-3.5" />
                    )}
                    {editor.saved && !editor.dirty
                      ? t("mine.saved")
                      : t("mine.save")}
                  </Button>
                </>
              )}
            </>
          )}
          <span className="flex-1" />
          {menu}
        </div>
        {editor.saveError != null && (
          <p role="alert" className="break-words text-xs text-destructive">
            {t("mine.saveFailed", { reason: failureText(editor.saveError) })}
          </p>
        )}
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <div className="shrink-0">
          <h4 className="pb-1 text-xs font-medium text-muted-foreground">
            {t("mine.usedBy")}
          </h4>
          {usage}
        </div>
        {editor.loading ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("loadingContent")}
          </div>
        ) : editor.loadError != null ? (
          <SettingsLoadError
            message={failureText(editor.loadError)}
            onRetry={() => editor.reset(skill)}
          />
        ) : editor.editing ? (
          <Textarea
            ref={boxRef}
            value={editor.content}
            onChange={(e) => editor.setContent(e.target.value)}
            aria-label="SKILL.md"
            spellCheck={false}
            className="min-h-80 flex-1 resize-none font-mono text-xs"
          />
        ) : (
          <SkillPreview content={editor.content} />
        )}
      </div>
    </section>
  )
}
