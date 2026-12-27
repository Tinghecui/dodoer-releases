"use client"

import { useCallback, useMemo, useState } from "react"
import { Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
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
import { createModelProvider } from "@/lib/api"
import { CodexModelListEditor } from "@/components/settings/codex-model-list-editor"
import type { CodexCatalogEndpoint } from "@/components/settings/codex-catalog-source"
import {
  describeCodexSaveError,
  type CodexCatalogTranslator,
} from "@/lib/codex-catalog-error"
import {
  MODEL_PROVIDER_AGENT_TYPES,
  serializeClaudeProviderModel,
  serializeCodexModelConfig,
  type AgentType,
  type ClaudeProviderModel,
  type CodexModelConfig,
} from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import { ClaudeProviderModelFields } from "@/components/settings/claude-model-fields"
import { ModelIdInputWithFetch } from "@/components/settings/provider-models"
import { useDialogLeave } from "@/components/settings/unsaved-question"
import { useProviderModels } from "@/hooks/use-provider-models"

interface AddModelProviderDialogProps {
  open: boolean
  /** 能选哪几种智能体；不给是全部 */
  agentTypes?: readonly AgentType[]
  onOpenChange: (open: boolean) => void
  onProviderAdded: () => void
}

export function AddModelProviderDialog({
  open,
  agentTypes = MODEL_PROVIDER_AGENT_TYPES,
  onOpenChange,
  onProviderAdded,
}: AddModelProviderDialogProps) {
  const t = useTranslations("ModelProviderSettings")
  const tCatalog = useTranslations(
    "CodexModelEditor.catalogSource"
  ) as unknown as CodexCatalogTranslator
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [name, setName] = useState("")
  const [apiUrl, setApiUrl] = useState("")
  const [apiKey, setApiKey] = useState("")
  // 选过的不在能选的里面（归不归 CoTeam 管，开着页面才问到）就用第一种
  const [pickedType, setPickedType] = useState<AgentType | null>(null)
  const agentType =
    pickedType && agentTypes.includes(pickedType) ? pickedType : agentTypes[0]
  const [singleModel, setSingleModel] = useState("")
  const [claudeModel, setClaudeModel] = useState<ClaudeProviderModel>({})
  const [codexModel, setCodexModel] = useState<CodexModelConfig>({
    customs: [],
  })

  const resetForm = useCallback(() => {
    setName("")
    setApiUrl("")
    setApiKey("")
    setPickedType(null)
    setSingleModel("")
    setClaudeModel({})
    setCodexModel({ customs: [] })
    setError(null)
  }, [])

  const close = useCallback(() => {
    resetForm()
    onOpenChange(false)
  }, [onOpenChange, resetForm])
  // 只算人填的；选了哪种智能体不算
  const { requestClose, question } = useDialogLeave({
    name: t("addProvider"),
    dirty:
      open &&
      ([name, apiUrl, apiKey, singleModel].some((text) => text.trim()) ||
        serializeClaudeProviderModel(claudeModel) !== null ||
        serializeCodexModelConfig(codexModel) !== null),
    saving: loading,
    close,
  })

  const handleAgentTypeChange = useCallback((next: AgentType) => {
    setPickedType(next)
    setSingleModel("")
    setClaudeModel({})
    setCodexModel({ customs: [] })
  }, [])

  // "Fetch models" asks the provider with the key typed here; nothing is
  // published until a Codex agent is bound to the saved provider.
  const codexEndpoint = useMemo<CodexCatalogEndpoint>(
    () => ({
      baseUrl: apiUrl,
      keySource: apiKey.trim()
        ? { kind: "inline", apiKey: apiKey.trim() }
        : null,
    }),
    [apiUrl, apiKey]
  )

  // Claude and Gemini fields offer the models the provider lists, asked the
  // way each agent sends this key.
  const providerModels = useProviderModels(
    agentType === "claude_code" || agentType === "gemini"
      ? {
          protocol: agentType === "gemini" ? "gemini" : "anthropic",
          baseUrl: apiUrl,
          apiKey,
          keyHeader: agentType === "claude_code" ? "bearer" : null,
        }
      : null
  )

  const modelPlaceholder = useMemo(() => {
    if (agentType === "codex") return t("modelPlaceholderCodex")
    if (agentType === "gemini") return t("modelPlaceholderGemini")
    return ""
  }, [agentType, t])

  const handleSubmit = useCallback(async () => {
    if (!name.trim()) {
      setError(t("nameRequired"))
      return
    }
    if (!apiUrl.trim()) {
      setError(t("apiUrlRequired"))
      return
    }
    if (!apiKey.trim()) {
      setError(t("apiKeyRequired"))
      return
    }
    if (!agentType) {
      setError(t("agentTypeRequired"))
      return
    }

    let modelPayload: string | null = null
    if (agentType === "claude_code") {
      modelPayload = serializeClaudeProviderModel(claudeModel)
    } else if (agentType === "codex") {
      modelPayload = serializeCodexModelConfig(codexModel)
    } else if (singleModel.trim()) {
      modelPayload = singleModel.trim()
    }

    setLoading(true)
    setError(null)
    try {
      await createModelProvider({
        name: name.trim(),
        apiUrl: apiUrl.trim(),
        apiKey: apiKey.trim(),
        agentType,
        model: modelPayload,
      })
      toast.success(t("createSuccess"))
      close()
      onProviderAdded()
    } catch (err: unknown) {
      // A Codex agent bound to the provider gets the change through the
      // model list commit; its errors carry a code to localize.
      setError(describeCodexSaveError(err, tCatalog))
    } finally {
      setLoading(false)
    }
  }, [
    name,
    apiUrl,
    apiKey,
    agentType,
    singleModel,
    claudeModel,
    codexModel,
    close,
    onProviderAdded,
    t,
    tCatalog,
  ])

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) requestClose()
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("addProvider")}</DialogTitle>
          </DialogHeader>

          <div className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="add-mp-name" className="text-xs font-medium">
                {t("providerName")}
              </label>
              <Input
                id="add-mp-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("providerNamePlaceholder")}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="add-mp-url" className="text-xs font-medium">
                {t("apiUrl")}
              </label>
              <Input
                id="add-mp-url"
                value={apiUrl}
                onChange={(e) => setApiUrl(e.target.value)}
                placeholder={t("apiUrlPlaceholder")}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="add-mp-key" className="text-xs font-medium">
                {t("apiKey")}
              </label>
              <Input
                id="add-mp-key"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={t("apiKeyPlaceholder")}
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium">{t("agentType")}</label>
              <Select
                value={agentType}
                onValueChange={(v) => handleAgentTypeChange(v as AgentType)}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {agentTypes.map((at) => (
                    <SelectItem key={at} value={at}>
                      {getAgentLabel(at)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {agentType === "claude_code" ? (
              <ClaudeProviderModelFields
                value={claudeModel}
                onChange={setClaudeModel}
                state={providerModels}
              />
            ) : agentType === "codex" ? (
              <div className="space-y-1.5">
                <CodexModelListEditor
                  value={codexModel}
                  onChange={setCodexModel}
                  endpoint={codexEndpoint}
                />
              </div>
            ) : (
              <div className="space-y-1.5">
                <label className="text-xs font-medium">{t("model")}</label>
                <ModelIdInputWithFetch
                  aria-label={t("model")}
                  value={singleModel}
                  onChange={setSingleModel}
                  state={providerModels}
                  placeholder={modelPlaceholder}
                />
              </div>
            )}

            {error && (
              <div className="rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-400">
                {error}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={requestClose} disabled={loading}>
              {t("cancel")}
            </Button>
            <Button onClick={handleSubmit} disabled={loading}>
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />}
              {t("create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {question}
    </>
  )
}
