"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { Sparkles } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { useLatestCall } from "@/hooks/use-latest-call"
import { useSkillAgents, type SkillAgents } from "@/hooks/use-skill-agents"
import {
  useSkillPack,
  type Pack,
  type PackApi,
  type PackSkill,
} from "@/hooks/use-skill-pack"
import {
  customApplyLinks,
  customList,
  customListAllInstallStatuses,
  customReadSkill,
  expertsList,
  generativeUiSkillInfo,
  loadFolderHistory,
  officecliListSkills,
  scienceList,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { pickLocalized } from "@/lib/expert-presentation"
import { buildMySkills, type MySkill } from "@/lib/my-skills"
import { loadOwnSkills } from "@/lib/own-skills"
import type {
  AgentOwnSkills,
  AgentType,
  CustomSkillItem,
  FolderHistoryEntry,
} from "@/lib/types"

interface LibrarySkill extends PackSkill {
  item: CustomSkillItem
}

const libraryApi: PackApi<LibrarySkill> = {
  list: async () =>
    (await customList()).map((item, order) => ({
      id: item.id,
      name: item.name || item.id,
      description: item.description ?? "",
      icon: Sparkles,
      ready: true,
      order,
      item,
    })),
  statuses: customListAllInstallStatuses,
  apply: customApplyLinks,
  content: customReadSkill,
}

const NO_FOLDERS: FolderHistoryEntry[] = []

/** 内置技能的 id → 名字。读不出来的那一套不影响别的 */
async function loadBuiltinNames(locale: string): Promise<Map<string, string>> {
  const settled = await Promise.allSettled([
    expertsList().then((list) =>
      list.map(({ metadata: m }) => [m.id, m.display_name] as const)
    ),
    scienceList().then((list) =>
      list.map(({ metadata: m }) => [m.id, m.display_name] as const)
    ),
    officecliListSkills().then((list) =>
      list.map((s) => [s.id, s.displayName] as const)
    ),
    generativeUiSkillInfo().then((info) => [[info.id, {}] as const]),
  ])
  const names = new Map<string, string>()
  for (const result of settled) {
    if (result.status !== "fulfilled") {
      console.warn("[useMySkills] built-in names not loaded:", result.reason)
      continue
    }
    for (const [id, name] of result.value) {
      names.set(id, pickLocalized(name, locale) || id)
    }
  }
  return names
}

export interface MySkills {
  skills: MySkill[]
  agents: SkillAgents
  pack: Pack
  folders: FolderHistoryEntry[]
  /** 内置技能的 id：从智能体导入时不列它们，那是 CoTeam 放进去的 */
  builtinIds: ReadonlySet<string>
  libraryIds: ReadonlySet<string>
  loading: boolean
  /** 没读出来的：几个智能体，和第一条原因 */
  failure: { agents: number; message: string } | null
  reload: () => Promise<void>
}

export function useMySkills(): MySkills {
  const t = useTranslations("SkillsPage")
  const locale = useLocale()
  const agents = useSkillAgents()
  const pack = useSkillPack(libraryApi)
  const [own, setOwn] = useState<AgentOwnSkills[]>([])
  const [ownError, setOwnError] = useState<string | null>(null)
  const [ownLoading, setOwnLoading] = useState(true)
  const [folders, setFolders] = useState<FolderHistoryEntry[]>(NO_FOLDERS)
  const [builtinNames, setBuiltinNames] = useState<Map<string, string>>(
    () => new Map()
  )
  const beginLoad = useLatestCall()

  const { inUse, others, loading: agentsLoading } = agents
  const agentTypes = useMemo(
    () => [...inUse, ...others].map((a) => a.agent_type),
    [inUse, others]
  )
  const { reload: reloadPack } = pack
  const { reload: reloadAgents } = agents
  // 智能体的名单变了才重读；用字符串比，免得每次刷新都换个新数组
  const agentKey = agentTypes.join("\n")

  const loadOwn = useCallback(async () => {
    const current = beginLoad()
    setOwnLoading(true)
    try {
      const [history, names] = await Promise.all([
        loadFolderHistory().catch((err: unknown) => {
          // 文件夹的名单读不出来，全局的照常显示
          console.warn("[useMySkills] folders not loaded:", err)
          return NO_FOLDERS
        }),
        loadBuiltinNames(locale),
      ])
      if (!current()) return
      setFolders(history)
      setBuiltinNames(names)
      const listed = await loadOwnSkills(
        agentKey ? (agentKey.split("\n") as AgentType[]) : [],
        history.map((folder) => folder.path),
        new Set(names.keys())
      )
      if (!current()) return
      setOwn(listed)
      setOwnError(null)
    } catch (err) {
      if (current()) setOwnError(toErrorMessage(err))
    } finally {
      if (current()) setOwnLoading(false)
    }
  }, [beginLoad, locale, agentKey])

  useEffect(() => {
    if (agentsLoading) return
    void Promise.resolve().then(loadOwn)
  }, [agentsLoading, loadOwn])

  const reload = useCallback(async () => {
    await Promise.all([reloadAgents(), reloadPack(), loadOwn()])
  }, [reloadAgents, reloadPack, loadOwn])

  const libraryIds = useMemo(
    () => new Set(pack.skills.map((s) => s.id)),
    [pack.skills]
  )
  const builtinIds = useMemo(() => new Set(builtinNames.keys()), [builtinNames])
  const skills = useMemo(
    () =>
      buildMySkills({
        library: pack.skills.map((s) => s.item),
        // 老后端分不清的：中央目录里已经有的那几个是 CoTeam 放过去的链接
        own: own.map((place) => ({
          ...place,
          skills: place.skills.filter(
            (s) => s.managed != null || !libraryIds.has(s.id)
          ),
        })),
        folders,
        agents: new Set(agentTypes),
        backupName: (id) =>
          t("mine.backupName", { name: builtinNames.get(id) ?? id }),
      }),
    [pack.skills, own, libraryIds, folders, agentTypes, builtinNames, t]
  )

  const failure = useMemo(() => {
    const failed = own.filter((place) => place.error != null)
    if (ownError == null && failed.length === 0) return null
    return {
      agents:
        ownError != null
          ? agentTypes.length
          : new Set(failed.map((place) => place.agent_type)).size,
      message: ownError ?? failed[0].error ?? "",
    }
  }, [own, ownError, agentTypes.length])

  return {
    skills,
    agents,
    pack,
    folders,
    builtinIds,
    libraryIds,
    loading: agentsLoading || pack.loading || ownLoading,
    failure,
    reload,
  }
}
