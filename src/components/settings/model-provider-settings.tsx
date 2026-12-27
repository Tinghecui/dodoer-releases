"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { Loader2, Pencil, Plus, Server, Trash2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { listModelProviders, deleteModelProvider } from "@/lib/api"
import {
  MODEL_PROVIDER_AGENT_TYPES,
  type AgentType,
  type ModelProviderInfo,
} from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import { useLatestCall } from "@/hooks/use-latest-call"
import { toErrorMessage } from "@/lib/app-error"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useCoworkInfo } from "@/lib/cowork/info"
import {
  PORTAL_SIGN_IN_AGENTS,
  openModelsAndAccounts,
} from "@/lib/cowork/sign-in"
import {
  modelProvidersChanged,
  useModelProviderChanges,
  whileDeletingProvider,
} from "@/stores/model-provider-changes-store"
import { AddModelProviderDialog } from "./add-model-provider-dialog"
import { EditModelProviderDialog } from "./edit-model-provider-dialog"
import { SettingsLoadError } from "./settings-load-error"

export function ModelProviderSettings({
  onManageAccounts = openModelsAndAccounts,
}: {
  /** 点「管理模型和账户」去哪；不给就打开设置里的那一页 */
  onManageAccounts?: () => void
}) {
  const t = useTranslations("ModelProviderSettings")
  const tCowork = useCoworkText()
  // 门户下 Claude Code、Codex 的账户归「模型和账户」管，在这里加了也绑不上：
  // 不再列它们。以前加过的照样列出来，能改能删
  const portal = useCoworkInfo()?.portal === true
  const [providers, setProviders] = useState<ModelProviderInfo[]>([])
  const [loading, setLoading] = useState(true)
  // 列表没读出来：显示错误和重试，不显示「尚未配置」（#438）
  const [loadError, setLoadError] = useState<string | null>(null)
  const [filter, setFilter] = useState<AgentType | null>(null)
  const [addDialogOpen, setAddDialogOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<ModelProviderInfo | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ModelProviderInfo | null>(
    null
  )

  // 加、改、删可能是这一页上次打开时点的，切走以后才落地：变一次就重读一次
  const changes = useModelProviderChanges((state) => state.changes)
  const deleting = useModelProviderChanges((state) => state.deleting)
  const beginLoad = useLatestCall()
  const loadProviders = useCallback(async () => {
    const current = beginLoad()
    try {
      const rows = await listModelProviders()
      if (!current()) return
      setProviders(rows)
      setLoadError(null)
    } catch (err) {
      if (current()) setLoadError(toErrorMessage(err))
    } finally {
      if (current()) setLoading(false)
    }
  }, [beginLoad])

  useEffect(() => {
    loadProviders().catch(console.error)
  }, [changes, loadProviders])

  const { addable, elsewhere } = useMemo(() => {
    const managed = (at: AgentType) => portal && PORTAL_SIGN_IN_AGENTS.has(at)
    return {
      addable: MODEL_PROVIDER_AGENT_TYPES.filter((at) => !managed(at)),
      elsewhere: MODEL_PROVIDER_AGENT_TYPES.filter(managed),
    }
  }, [portal])
  const filterTypes = MODEL_PROVIDER_AGENT_TYPES.filter(
    (at) => addable.includes(at) || providers.some((p) => p.agent_type === at)
  )

  const filteredProviders = useMemo(() => {
    if (!filter) return providers
    return providers.filter((p) => p.agent_type === filter)
  }, [providers, filter])

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return
    const { id } = deleteTarget
    try {
      await whileDeletingProvider(id, () => deleteModelProvider(id))
      toast.success(t("deleteSuccess"))
      setDeleteTarget(null)
      modelProvidersChanged()
    } catch (err: unknown) {
      const raw = err as Record<string, unknown>
      const msg =
        typeof raw?.message === "string"
          ? raw.message
          : err instanceof Error
            ? err.message
            : String(err)
      const prefix = "PROVIDER_IN_USE:"
      if (msg.includes(prefix)) {
        const agentNames = msg.substring(msg.indexOf(prefix) + prefix.length)
        toast.error(t("deleteBlockedByAgent", { agents: agentNames }))
      } else {
        toast.error(msg)
      }
    }
  }, [deleteTarget, t])

  return (
    <ScrollArea className="h-full">
      <section className="space-y-3 px-3 pt-3 md:px-4 md:pt-4">
        <p className="text-xs text-muted-foreground">
          {t("sectionDescription")}
        </p>
        {elsewhere.length > 0 && (
          <div
            data-testid="model-providers-elsewhere"
            className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs"
          >
            <span className="text-muted-foreground">
              {tCowork("aiAccProvidersElsewhere", {
                agents: elsewhere
                  .map(getAgentLabel)
                  .join(tCowork("ccrModelsSeparator")),
              })}
            </span>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => onManageAccounts()}
            >
              {tCowork("manageModelsAccounts")}
            </Button>
          </div>
        )}
      </section>

      <section className="mt-4 space-y-2 px-3 pb-3 md:px-4 md:pb-4">
        <div className="flex items-center justify-between gap-2">
          <Select
            value={filter ?? "__all__"}
            onValueChange={(v) =>
              setFilter(v === "__all__" ? null : (v as AgentType))
            }
          >
            <SelectTrigger className="h-8 w-40 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">{t("filterAll")}</SelectItem>
              {filterTypes.map((at) => (
                <SelectItem key={at} value={at}>
                  {getAgentLabel(at)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            size="sm"
            className="h-8 text-xs"
            onClick={() => setAddDialogOpen(true)}
          >
            <Plus className="h-3.5 w-3.5 mr-1" />
            {t("addProvider")}
          </Button>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : loadError != null ? (
          <SettingsLoadError
            title={t("loadFailed")}
            message={loadError}
            onRetry={() => {
              setLoading(true)
              void loadProviders()
            }}
          />
        ) : filteredProviders.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
            <Server className="h-8 w-8 mb-2 opacity-40" />
            <span className="text-xs">{t("noProviders")}</span>
          </div>
        ) : (
          <div className="space-y-2">
            {filteredProviders.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-3 rounded-md border px-3 py-2.5"
              >
                <div className="min-w-0 flex-1 flex items-center gap-3">
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-sm font-medium truncate">{p.name}</div>
                    <div className="truncate text-xs text-muted-foreground font-mono">
                      {p.api_url}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Badge variant="secondary" className="text-3xs px-1.5 py-0">
                      {getAgentLabel(p.agent_type) ?? p.agent_type}
                    </Badge>
                  </div>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    disabled={deleting.has(p.id)}
                    onClick={() => setEditTarget(p)}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 text-destructive"
                    disabled={deleting.has(p.id)}
                    onClick={() => setDeleteTarget(p)}
                  >
                    {deleting.has(p.id) ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <AddModelProviderDialog
        open={addDialogOpen}
        agentTypes={addable}
        onOpenChange={setAddDialogOpen}
        onProviderAdded={modelProvidersChanged}
      />

      <EditModelProviderDialog
        provider={editTarget}
        onOpenChange={(open) => {
          if (!open) setEditTarget(null)
        }}
        onProviderUpdated={modelProvidersChanged}
      />

      <AlertDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("deleteConfirmMessage", { name: deleteTarget?.name ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleDelete}>
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ScrollArea>
  )
}
