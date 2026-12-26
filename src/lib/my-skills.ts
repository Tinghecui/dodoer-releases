// 设置 → 技能 →「我自己的」：两处的技能合成一个列表。
// - 中央目录里自己做的（以前的「自定义」），连同改过的内置技能的备份；
// - 智能体自己目录里的、某个文件夹里的（以前的「技能」页），和智能体自带的。
// 只有数据的合并、筛选，没有界面。

import type {
  AgentOwnSkills,
  AgentSkillLayout,
  AgentSkillScope,
  AgentType,
  CustomSkillItem,
  FolderHistoryEntry,
} from "@/lib/types"
import { fsBaseName, parentFsPath } from "@/lib/path-utils"

/**
 * - library：中央目录里的，能按智能体开关
 * - backup：同上，是升级时挪开的「用户改过的内置技能」
 * - own：智能体自己的全局目录里的
 * - folder：某个文件夹里的
 * - bundled：智能体自带的，只读
 */
export type MySkillKind = "library" | "backup" | "own" | "folder" | "bundled"

/** 磁盘上的一处：读、存、删都按它来 */
export interface MySkillPlace {
  agentType: AgentType
  scope: AgentSkillScope
  workspacePath: string | null
  skillId: string
  path: string
  /** 真正放着它的地方；老后端不说，是 null */
  realPath: string | null
  /** 这一处自己在哪：两个目录其实是同一个的，里面的同一处是一样的 */
  entryPath: string
  /** 这一处是个链接，指向别处 */
  linked: boolean
}

export interface MySkill {
  /** 列表里认它用的，刷新前后不变 */
  key: string
  kind: MySkillKind
  id: string
  name: string
  description: string
  path: string
  layout: AgentSkillLayout
  /** 不在中央目录里的，在哪几处；中央目录里的是空的 */
  places: MySkillPlace[]
  /** 去重以后的 `places` 里的智能体 */
  agentTypes: AgentType[]
  folder: { path: string; name: string } | null
  backupOf: string | null
  /** 有别的技能和它重名，要把技能 ID 也写出来才分得清 */
  showId: boolean
}

/** 在中央目录里，有开关 */
export function isLibrarySkill(skill: MySkill): boolean {
  return skill.kind === "library" || skill.kind === "backup"
}

/** 技能自己的目录：单个 .md 的是它所在的目录 */
export function mySkillDir(skill: MySkill): string {
  if (skill.layout === "skill_directory") return skill.path
  return parentFsPath(skill.path) ?? skill.path
}

/**
 * 不在中央目录里的，删的时候要动的每一处：同一处只算一次；链接排前面，先拿掉
 * 链接再删真的那一份，免得留下失效的链接。
 */
export function mySkillEntries(skill: MySkill): MySkillPlace[] {
  const entries = new Map<string, MySkillPlace>()
  for (const place of skill.places) {
    const known = entries.get(place.entryPath)
    if (!known || (place.path === place.entryPath && known.path !== place.path))
      entries.set(place.entryPath, place)
  }
  return [...entries.values()].sort(
    (a, b) => Number(b.linked) - Number(a.linked)
  )
}

function isAbsolutePath(path: string): boolean {
  return /^([\\/]|[A-Za-z]:[\\/])/.test(path)
}

export interface MySkillsInput {
  library: readonly CustomSkillItem[]
  own: readonly AgentOwnSkills[]
  folders: readonly FolderHistoryEntry[]
  /** 归 CoTeam 管的智能体；别的（自定义目录的 pi）不列 */
  agents: ReadonlySet<AgentType>
  /** 备份显示的名字，参数是内置技能的 id */
  backupName: (builtinId: string) => string
}

export function buildMySkills({
  library,
  own,
  folders,
  agents,
  backupName,
}: MySkillsInput): MySkill[] {
  const skills: MySkill[] = library.map((item) => ({
    key: `library:${item.id}`,
    kind: item.backupOf ? "backup" : "library",
    id: item.id,
    name: item.backupOf ? backupName(item.backupOf) : item.name || item.id,
    description: item.description ?? "",
    path: item.centralPath,
    layout: "skill_directory",
    places: [],
    agentTypes: [],
    folder: null,
    backupOf: item.backupOf ?? null,
    showId: false,
  }))

  const folderNames = new Map(folders.map((f) => [f.path, f.name]))
  // 几个智能体共用一个目录、一个链到另一个、或者整个技能目录是链接的，是同一个
  // 技能：按真正放着它的那个路径合成一行
  const byPath = new Map<string, MySkill>()
  // 全局的先来：把家目录当文件夹打开过的，`~/.claude/skills` 仍算全局
  const places = [...own].sort(
    (a, b) =>
      Number(a.workspace_path != null) - Number(b.workspace_path != null)
  )
  for (const place of places) {
    if (!agents.has(place.agent_type)) continue
    for (const item of place.skills) {
      const target =
        item.link_target && isAbsolutePath(item.link_target)
          ? item.link_target
          : null
      const real = (item.real_path || target || item.path).replace(
        /[\\/]+$/,
        ""
      )
      const entry: MySkillPlace = {
        agentType: place.agent_type,
        scope: item.scope,
        workspacePath: place.workspace_path,
        skillId: item.id,
        path: item.path,
        realPath: item.real_path || null,
        entryPath: item.entry_path || item.path,
        linked: item.link_target != null,
      }
      const known = byPath.get(real)
      if (known) {
        known.places.push(entry)
        if (!known.agentTypes.includes(entry.agentType)) {
          known.agentTypes.push(entry.agentType)
        }
        continue
      }
      const workspace = place.workspace_path
      byPath.set(real, {
        key: `path:${real}`,
        kind: item.read_only ? "bundled" : workspace != null ? "folder" : "own",
        id: item.id,
        name: item.name || item.id,
        description: item.description ?? "",
        path: real,
        layout: item.layout,
        places: [entry],
        agentTypes: [entry.agentType],
        folder:
          workspace != null
            ? {
                path: workspace,
                name:
                  folderNames.get(workspace) ||
                  fsBaseName(workspace) ||
                  workspace,
              }
            : null,
        backupOf: null,
        showId: false,
      })
    }
  }
  for (const [real, skill] of byPath) {
    // 写给人看的路径：真实的那个。它不是谁的目录里的（家目录本身是个链接）就写
    // 目录里看得到的
    skill.path =
      skill.places.find((p) => p.path === real)?.path ??
      skill.places.find((p) => !p.linked)?.path ??
      real
  }
  skills.push(...byPath.values())

  const idsByName = new Map<string, Set<string>>()
  for (const skill of skills) {
    const ids = idsByName.get(skill.name) ?? new Set<string>()
    idsByName.set(skill.name, ids.add(skill.id))
  }
  for (const skill of skills) {
    skill.showId = (idsByName.get(skill.name)?.size ?? 0) > 1
  }

  // 智能体自带的改不了，放最后
  const last = (skill: MySkill) => Number(skill.kind === "bundled")
  return skills.sort(
    (a, b) =>
      last(a) - last(b) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id) ||
      a.path.localeCompare(b.path)
  )
}

/** 「全部来源」那个筛选；带冒号的后面是文件夹路径或智能体 */
export type MySkillSource =
  | "all"
  | "global"
  | `folder:${string}`
  | `agent:${string}`

export interface MySkillFilter {
  source: MySkillSource
  query: string
  /** 中央目录里的技能给没给这个智能体用 */
  isEnabledFor: (skillId: string, agentType: AgentType) => boolean
}

export function filterMySkills(
  skills: readonly MySkill[],
  { source, query, isEnabledFor }: MySkillFilter
): MySkill[] {
  const q = query.trim().toLowerCase()
  return skills.filter((skill) => {
    if (source === "global" && skill.folder) return false
    if (source.startsWith("folder:")) {
      if (skill.folder?.path !== source.slice("folder:".length)) return false
    }
    if (source.startsWith("agent:")) {
      const agentType = source.slice("agent:".length) as AgentType
      const used = isLibrarySkill(skill)
        ? isEnabledFor(skill.id, agentType)
        : skill.agentTypes.includes(agentType)
      if (!used) return false
    }
    return (
      !q ||
      [skill.id, skill.name, skill.description, skill.path].some((text) =>
        text.toLowerCase().includes(q)
      )
    )
  })
}

/** 有技能的那些文件夹，给筛选用 */
export function mySkillFolders(
  skills: readonly MySkill[]
): { path: string; name: string }[] {
  const found = new Map<string, { path: string; name: string }>()
  for (const { folder } of skills) if (folder) found.set(folder.path, folder)
  return [...found.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)
  )
}

/** 一个内置技能最近那份备份的 id（名字里带时间，按字面排就是按时间排） */
export function latestBackupId(
  library: readonly CustomSkillItem[],
  builtinId: string
): string | null {
  return library
    .filter((item) => item.backupOf === builtinId)
    .map((item) => item.id)
    .reduce<string | null>((a, b) => (a == null || b > a ? b : a), null)
}

/** 「复制一份」默认的新名字：`x-copy`，占了就 `x-copy-2`…… */
export function copyIdFor(base: string, taken: ReadonlySet<string>): string {
  let id = `${base}-copy`
  for (let n = 2; taken.has(id); n += 1) id = `${base}-copy-${n}`
  return id
}

/** 新技能写成什么样：pi 和 DeepSeek Harness 用单个 .md，别的都是目录 */
export function newSkillLayout(agentType: AgentType): AgentSkillLayout | null {
  return agentType === "pi" || agentType === "deepseek"
    ? null
    : "skill_directory"
}
