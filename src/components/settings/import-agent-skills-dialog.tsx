"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"

import { SettingsLoadError } from "@/components/settings/settings-load-error"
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useLatestCall } from "@/hooks/use-latest-call"
import { useReturnFocus } from "@/hooks/use-return-focus"
import { useSkillFailureText } from "@/hooks/use-skill-failure-text"
import { useStillMounted } from "@/hooks/use-still-mounted"
import { acpListAgentSkills, customImportFromAgent } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { getAgentLabel } from "@/lib/custom-agents"
import type {
  AcpAgentInfo,
  AgentSkillItem,
  AgentType,
  CustomImportResult,
} from "@/lib/types"
import { cn } from "@/lib/utils"

export interface ImportAgentSkillsProps {
  open: boolean
  agents: readonly AcpAgentInfo[]
  /** 内置技能：启用以后链接在智能体目录里，不是用户自己的，不列 */
  builtinIds: ReadonlySet<string>
  /** 中央目录里已经有的，不能再导一次 */
  libraryIds: ReadonlySet<string>
  /** 要导的这几个还在存的话，等它们存完 */
  ready: (agentType: AgentType, ids: ReadonlySet<string>) => Promise<unknown>
  onClose: () => void
  onImported: (results: CustomImportResult[]) => void
}

/** 「从智能体导入」：把一个智能体自己的技能复制到中央目录，可以多选 */
export function ImportAgentSkillsDialog({
  open,
  onClose,
  ...props
}: ImportAgentSkillsProps) {
  const returnFocus = useReturnFocus()
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent
        className="sm:max-w-[35rem]"
        aria-describedby={undefined}
        {...returnFocus}
      >
        {open && <ImportForm {...props} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  )
}

type Listing =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "unsupported" }
  | { state: "ready"; skills: AgentSkillItem[] }

function ImportForm({
  agents,
  builtinIds,
  libraryIds,
  ready,
  onClose,
  onImported,
}: Omit<ImportAgentSkillsProps, "open">) {
  const t = useTranslations("SkillsPage")
  const failureText = useSkillFailureText()
  const [agentType, setAgentType] = useState<AgentType | null>(
    () => agents[0]?.agent_type ?? null
  )
  const [listing, setListing] = useState<Listing>({ state: "loading" })
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const beginLoad = useLatestCall()
  /** 读过哪个智能体的了：同一个再读一次，勾着的不变 */
  const listedRef = useRef<AgentType | null>(null)
  const stillOpen = useStillMounted()

  const load = useCallback(
    async (target: AgentType) => {
      const current = beginLoad()
      try {
        const result = await acpListAgentSkills({ agentType: target })
        if (!current()) return
        if (!result.supported) {
          setListing({ state: "unsupported" })
          return
        }
        // 文件夹里的跟着文件夹走，不进中央目录；内置的是 CoTeam 放进去的
        const skills = result.skills.filter(
          (s) => s.scope === "global" && !builtinIds.has(s.id)
        )
        setListing({ state: "ready", skills })
        // 先都勾上：「全部导入」最常用，点一下就行
        const again = listedRef.current === target
        listedRef.current = target
        const free = skills.filter((s) => !libraryIds.has(s.id))
        setSelected(
          (prev) =>
            new Set(
              free.filter((s) => !again || prev.has(s.id)).map((s) => s.id)
            )
        )
      } catch (err) {
        if (current())
          setListing({ state: "error", message: toErrorMessage(err) })
      }
    },
    [beginLoad, builtinIds, libraryIds]
  )

  useEffect(() => {
    if (agentType) void Promise.resolve().then(() => load(agentType))
  }, [agentType, load])

  const pick = (next: AgentType) => {
    listedRef.current = null
    setListing({ state: "loading" })
    setSelected(new Set())
    setAgentType(next)
  }

  const skills = listing.state === "ready" ? listing.skills : []
  const importable = skills.filter((s) => !libraryIds.has(s.id))
  const allSelected =
    importable.length > 0 && importable.every((s) => selected.has(s.id))

  const submit = async () => {
    if (!agentType || selected.size === 0 || busy) return
    setBusy(true)
    setError(null)
    try {
      await ready(agentType, selected)
      // 等的时候取消了：还没发出去，就不导了
      if (!stillOpen()) return
      const results = await customImportFromAgent({
        agentType,
        ids: [...selected],
      })
      if (stillOpen()) onClose()
      onImported(results)
    } catch (err) {
      setError(failureText(toErrorMessage(err)))
      setBusy(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("mine.importAgent")}</DialogTitle>
      </DialogHeader>
      <div className="space-y-3">
        <Select
          value={agentType ?? ""}
          // 等的时候都锁住：框里勾着什么，导的就是什么
          disabled={busy}
          onValueChange={(value) => pick(value as AgentType)}
        >
          <SelectTrigger className="w-full" aria-label={t("mine.agent")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start">
            {agents.map((agent) => (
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
        <div className="overflow-hidden rounded-md border">
          {importable.length > 0 && (
            <label className="flex cursor-pointer items-center gap-2.5 border-b px-3 py-2.5 text-xs text-muted-foreground select-none">
              <Checkbox
                checked={allSelected}
                disabled={busy}
                onCheckedChange={(checked) =>
                  setSelected(
                    new Set(checked === true ? importable.map((s) => s.id) : [])
                  )
                }
              />
              {t("mine.selectAll", { count: importable.length })}
            </label>
          )}
          <div className="h-[min(20rem,45dvh)] overflow-y-auto">
            {listing.state === "loading" ? (
              <Centered>
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("loading")}
              </Centered>
            ) : listing.state === "error" ? (
              <SettingsLoadError
                message={listing.message}
                onRetry={() => {
                  if (!agentType) return
                  setListing({ state: "loading" })
                  void load(agentType)
                }}
              />
            ) : listing.state === "unsupported" ? (
              <Centered>{t("mine.importUnsupported")}</Centered>
            ) : skills.length === 0 ? (
              <Centered>{t("mine.importEmpty")}</Centered>
            ) : (
              <div className="divide-y">
                {skills.map((skill) => {
                  const already = libraryIds.has(skill.id)
                  return (
                    <label
                      key={skill.id}
                      className={cn(
                        "flex items-start gap-2.5 px-3 py-2.5",
                        already
                          ? "cursor-default opacity-60"
                          : "cursor-pointer hover:bg-muted/40"
                      )}
                    >
                      <Checkbox
                        className="mt-0.5"
                        checked={!already && selected.has(skill.id)}
                        disabled={already || busy}
                        onCheckedChange={(checked) =>
                          setSelected((prev) => {
                            const next = new Set(prev)
                            if (checked === true) next.add(skill.id)
                            else next.delete(skill.id)
                            return next
                          })
                        }
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium">
                            {skill.name || skill.id}
                          </span>
                          {already && (
                            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                              {t("mine.alreadyImported")}
                            </span>
                          )}
                        </span>
                        {skill.description && (
                          <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
                            {skill.description}
                          </span>
                        )}
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
          </div>
        </div>
        {error && (
          <p role="alert" className="break-words text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          {t("cancel")}
        </Button>
        <Button
          disabled={busy || selected.size === 0}
          onClick={() => void submit()}
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t("mine.importSelected", { count: selected.size })}
        </Button>
      </DialogFooter>
    </>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center gap-2 px-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  )
}
