// 智能体自己目录里的技能：列、读、存、删、新建。老后端（桌面版连着旧版服务器）
// 没有的，用原来的几个接口拼出来。

import {
  acpCreateAgentSkill,
  acpDeleteAgentSkill,
  acpListAgentSkills,
  acpListOwnSkills,
  acpReadAgentSkill,
  acpSaveAgentSkill,
} from "@/lib/api"
import { isEndpointNotImplementedError, toErrorMessage } from "@/lib/app-error"
import type { MySkillPlace } from "@/lib/my-skills"
import type {
  AgentOwnSkills,
  AgentSkillItem,
  AgentSkillLayout,
  AgentSkillsListResult,
  AgentType,
  ExpectedSkill,
  SaveAnyway,
} from "@/lib/types"

/**
 * 每个智能体自己的技能：全局的，加上 `workspacePaths` 里每个文件夹的。
 * CoTeam 放进去的不算。某一处读不出来只那一处带 `error`。
 *
 * 老后端只问全局的，`knownIds`（内置的和中央目录里的）用来认出哪些是 CoTeam
 * 放进去的。
 */
export async function loadOwnSkills(
  agentTypes: readonly AgentType[],
  workspacePaths: string[],
  knownIds: ReadonlySet<string>
): Promise<AgentOwnSkills[]> {
  try {
    return await acpListOwnSkills(workspacePaths)
  } catch (err) {
    if (!isEndpointNotImplementedError(err)) throw err
  }
  return Promise.all(
    agentTypes.map(async (agentType) => {
      const place = { agent_type: agentType, workspace_path: null }
      try {
        const listed = await acpListAgentSkills({ agentType })
        const skills = listed.skills.filter(
          (skill) => !(skill.managed ?? knownIds.has(skill.id))
        )
        return { ...place, skills, error: null }
      } catch (err) {
        return { ...place, skills: [], error: toErrorMessage(err) }
      }
    })
  )
}

/** 新建，同名就报错、不覆盖 */
export async function createAgentSkill(
  params: Parameters<typeof acpCreateAgentSkill>[0]
): Promise<AgentSkillItem> {
  try {
    return await acpCreateAgentSkill(params)
  } catch (err) {
    if (!isEndpointNotImplementedError(err)) throw err
  }
  // 老后端的「保存」遇到同名会直接盖掉：先看一眼有没有
  const listed: AgentSkillsListResult = await acpListAgentSkills({
    agentType: params.agentType,
    workspacePath: params.workspacePath,
  })
  if (
    listed.skills.some(
      (skill) => skill.id === params.skillId && skill.scope === params.scope
    )
  ) {
    throw new Error(`a skill with id '${params.skillId}' already exists`)
  }
  return acpSaveAgentSkill(params)
}

// 读、存、删认的是列表里的那一份，不是「这个智能体第一个叫这个名字的」：列表
// 过期以后，同一个名字找到的可能是另一份。对不上就报「不在了」，什么都不动。
// 报错的话和后端的一样（acp/error.rs），界面按它换成自己的话。

function address(
  place: MySkillPlace,
  save: Pick<ExpectedSkill, "content" | "anyway"> = {}
) {
  const expect: ExpectedSkill = { path: place.path, ...save }
  if (place.realPath != null) expect.realPath = place.realPath
  return {
    agentType: place.agentType,
    scope: place.scope,
    skillId: place.skillId,
    workspacePath: place.workspacePath,
    expect,
  }
}

export async function readOwnSkill(place: MySkillPlace): Promise<string> {
  const { skill, content } = await acpReadAgentSkill(address(place))
  // 老后端不认 `expect`，给回来的可能是同名的另一份
  if (skill.path !== place.path) {
    throw new Error(`this skill is no longer there: ${place.path}`)
  }
  return content
}

/** `opened` 是打开时读到的：现在的内容不是它了就不存，除非用户答应了（`anyway`） */
export async function saveOwnSkill(
  place: MySkillPlace,
  {
    content,
    layout,
    opened,
    anyway,
  }: {
    content: string
    layout: AgentSkillLayout
    opened: string
    anyway?: SaveAnyway
  }
): Promise<void> {
  if (place.realPath == null) {
    const now = await readOwnSkill(place)
    if (!anyway?.changed && now !== opened) {
      throw new Error(
        `this skill was changed since it was opened: ${place.path}`
      )
    }
  }
  const save = anyway ? { content: opened, anyway } : { content: opened }
  await acpSaveAgentSkill({ ...address(place, save), content, layout })
}

export async function deleteOwnSkill(place: MySkillPlace): Promise<void> {
  if (place.realPath == null) await readOwnSkill(place)
  await acpDeleteAgentSkill(address(place))
}
