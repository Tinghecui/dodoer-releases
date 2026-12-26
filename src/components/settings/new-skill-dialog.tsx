"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"

import { AskDialog } from "@/components/settings/ask-dialog"
import { AgentMark } from "@/components/settings/skill-rows"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { useLatestCall } from "@/hooks/use-latest-call"
import { FOCUS_FIRST, useReturnFocus } from "@/hooks/use-return-focus"
import type { SkillAgents } from "@/hooks/use-skill-agents"
import { useSkillFailureText } from "@/hooks/use-skill-failure-text"
import { useStillMounted } from "@/hooks/use-still-mounted"
import { useUnsaved } from "@/hooks/use-unsaved"
import {
  acpListAgentSkills,
  customCreateSkill,
  expertsOpenCentralDir,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { getAgentLabel } from "@/lib/custom-agents"
import { newSkillLayout } from "@/lib/my-skills"
import { createAgentSkill } from "@/lib/own-skills"
import { joinFsPath } from "@/lib/path-utils"
import { setFrontMatterName } from "@/lib/skill-frontmatter"
import { newSkillTemplate } from "@/lib/skill-templates"
import type { AgentType, FolderHistoryEntry } from "@/lib/types"

const GLOBAL = "global"

/** 建好了：在列表里找它用的 key，和要给哪些智能体用（只有全局的有） */
export interface CreatedSkill {
  key: string
  id: string
  enableFor: AgentType[]
}

export interface NewSkillDialogProps {
  open: boolean
  agents: SkillAgents
  folders: readonly FolderHistoryEntry[]
  onClose: () => void
  /** `stillOpen`：对话框还开着；没等建好就关掉的，不再打开它 */
  onCreated: (created: CreatedSkill, stillOpen: boolean) => void
}

/** 「新建」：先选放哪。全局的进中央目录，文件夹里的进那个智能体的目录 */
export function NewSkillDialog({
  open,
  onClose,
  ...props
}: NewSkillDialogProps) {
  const t = useTranslations("SkillsPage")
  const returnFocus = useReturnFocus()
  const [dirty, setDirty] = useState(false)
  const { leave, leaving, confirm, cancel } = useUnsaved(dirty, onClose)
  const close = useCallback(() => leave(onClose), [leave, onClose])
  // 正问着就建好了、关上了：不用再问
  if (!open && leaving) cancel()
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) close()
        }}
      >
        <DialogContent
          className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[45rem]"
          {...returnFocus}
          aria-describedby={undefined}
        >
          {open && (
            <NewSkillForm {...props} onDirtyChange={setDirty} onClose={close} />
          )}
        </DialogContent>
      </Dialog>
      <AskDialog
        ask={
          leaving
            ? {
                title: t("mine.unsaved.title", { name: t("mine.newSkill") }),
                action: t("mine.unsaved.discard"),
                run: confirm,
              }
            : null
        }
        onClose={cancel}
      />
    </>
  )
}

function NewSkillForm({
  agents,
  folders,
  onDirtyChange,
  onClose,
  onCreated,
}: Omit<NewSkillDialogProps, "open"> & {
  onDirtyChange: (dirty: boolean) => void
}) {
  const t = useTranslations("SkillsPage")
  const failureText = useSkillFailureText()
  const [place, setPlace] = useState<string>(GLOBAL)
  const [id, setId] = useState("")
  const [enableFor, setEnableFor] = useState<ReadonlySet<AgentType>>(
    () => new Set(agents.inUseTypes)
  )
  const everyAgent = useMemo(
    () => [...agents.inUse, ...agents.others],
    [agents.inUse, agents.others]
  )
  const [agentType, setAgentType] = useState<AgentType | null>(
    () => everyAgent[0]?.agent_type ?? null
  )
  // null 是还没动过：跟着放哪、给谁、叫什么走的模板
  const [written, setWritten] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const stillOpen = useStillMounted()
  const [error, setError] = useState<string | null>(null)

  const folder = place === GLOBAL ? null : place
  const skillId = id.trim()
  const template = useMemo(() => {
    const text = newSkillTemplate(folder ? agentType : null)
    return skillId ? setFrontMatterName(text, skillId) : text
  }, [folder, agentType, skillId])
  const content = written ?? template
  const layout =
    folder && agentType ? newSkillLayout(agentType) : "skill_directory"

  const dirty = skillId !== "" || written !== null
  useEffect(() => {
    onDirtyChange(dirty)
    return () => onDirtyChange(false)
  }, [dirty, onDirtyChange])

  // 要放进哪个目录：问后端，各个智能体不一样
  const [directory, setDirectory] = useState<{
    path: string | null
    error: string | null
  } | null>(null)
  const beginLocate = useLatestCall()
  useEffect(() => {
    const current = beginLocate()
    const locate = async () => {
      if (!folder) return { path: await expertsOpenCentralDir(), error: null }
      if (!agentType) return { path: null, error: null }
      const { locations } = await acpListAgentSkills({
        agentType,
        workspacePath: folder,
      })
      const found = locations.find((l) => l.scope === "project")
      return {
        path: found?.path ?? null,
        error: found
          ? null
          : t("mine.noFolderSkills", { agent: getAgentLabel(agentType) }),
      }
    }
    locate()
      .catch((err: unknown) => ({ path: null, error: toErrorMessage(err) }))
      .then((next) => {
        if (current()) setDirectory(next)
      })
  }, [beginLocate, folder, agentType, t])
  const target =
    directory?.path && skillId
      ? joinFsPath(
          directory.path,
          layout === "skill_directory" ? `${skillId}/SKILL.md` : `${skillId}.md`
        )
      : null

  const submit = async () => {
    if (!skillId || busy) return
    setBusy(true)
    setError(null)
    try {
      if (!folder) {
        const item = await customCreateSkill({ id: skillId, content })
        onCreated(
          {
            key: `library:${item.id}`,
            id: item.id,
            enableFor: [...enableFor],
          },
          stillOpen()
        )
      } else if (agentType) {
        const item = await createAgentSkill({
          agentType,
          scope: "project",
          skillId,
          content,
          workspacePath: folder,
          layout,
        })
        onCreated(
          {
            key: `path:${item.real_path || item.path}`,
            id: item.id,
            enableFor: [],
          },
          stillOpen()
        )
      }
    } catch (err) {
      setError(failureText(toErrorMessage(err)))
      setBusy(false)
    }
  }

  return (
    <form
      className="flex min-h-0 flex-1 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("mine.newSkill")}</DialogTitle>
      </DialogHeader>
      <div className="-mx-1 min-h-0 flex-1 space-y-4 overflow-y-auto p-1">
        <Field label={t("mine.place")} htmlFor="new-skill-place">
          <Select value={place} onValueChange={setPlace}>
            <SelectTrigger id="new-skill-place" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectItem value={GLOBAL}>{t("mine.sources.global")}</SelectItem>
              {folders.map((entry) => (
                <SelectItem key={entry.path} value={entry.path}>
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0">{entry.name}</span>
                    <span
                      dir="ltr"
                      className="truncate text-2xs text-muted-foreground"
                    >
                      {entry.path}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>

        <Field label={t("mine.usedBy")} htmlFor="new-skill-agent">
          {folder ? (
            <Select
              value={agentType ?? ""}
              onValueChange={(value) => setAgentType(value as AgentType)}
            >
              <SelectTrigger id="new-skill-agent" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                {everyAgent.map((agent) => (
                  <SelectItem key={agent.agent_type} value={agent.agent_type}>
                    <span className="flex items-center gap-2">
                      <AgentMark
                        agentType={agent.agent_type}
                        className="h-3.5 w-3.5"
                      />
                      {getAgentLabel(agent.agent_type)}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <div
              id="new-skill-agent"
              role="group"
              aria-label={t("mine.usedBy")}
              className="flex flex-wrap gap-x-4 gap-y-2"
            >
              {agents.inUse.map((agent) => (
                <label
                  key={agent.agent_type}
                  className="flex cursor-pointer items-center gap-1.5 text-sm"
                >
                  <Checkbox
                    checked={enableFor.has(agent.agent_type)}
                    onCheckedChange={(checked) =>
                      setEnableFor((prev) => {
                        const next = new Set(prev)
                        if (checked === true) next.add(agent.agent_type)
                        else next.delete(agent.agent_type)
                        return next
                      })
                    }
                  />
                  <AgentMark agentType={agent.agent_type} className="h-4 w-4" />
                  {getAgentLabel(agent.agent_type)}
                </label>
              ))}
            </div>
          )}
        </Field>

        <Field label={t("mine.skillId")} htmlFor="new-skill-id">
          <Input
            id="new-skill-id"
            {...FOCUS_FIRST}
            value={id}
            placeholder="my-skill"
            aria-invalid={error != null || undefined}
            onChange={(e) => {
              setId(e.target.value)
              setError(null)
            }}
          />
          {(error ?? directory?.error) != null ? (
            <p role="alert" className="break-words text-xs text-destructive">
              {error ?? directory?.error}
            </p>
          ) : (
            target && (
              <p
                dir="ltr"
                data-testid="new-skill-path"
                className="break-all font-mono text-2xs text-muted-foreground"
              >
                {target}
              </p>
            )
          )}
        </Field>

        <Field label="SKILL.md" htmlFor="new-skill-content">
          <Textarea
            id="new-skill-content"
            value={content}
            spellCheck={false}
            onChange={(e) => setWritten(e.target.value)}
            className="min-h-56 font-mono text-xs"
          />
        </Field>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t("cancel")}
        </Button>
        <Button
          type="submit"
          disabled={
            busy || !skillId || (folder != null && directory?.path == null)
          }
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t("mine.create")}
        </Button>
      </DialogFooter>
    </form>
  )
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string
  htmlFor: string
  children: React.ReactNode
}) {
  return (
    <div className="space-y-1.5">
      <label
        htmlFor={htmlFor}
        className="block text-xs font-medium text-muted-foreground"
      >
        {label}
      </label>
      {children}
    </div>
  )
}
