import { beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  acpListOwnSkills: vi.fn(),
  acpListAgentSkills: vi.fn(),
  acpCreateAgentSkill: vi.fn(),
  acpSaveAgentSkill: vi.fn(),
  acpReadAgentSkill: vi.fn(),
  acpDeleteAgentSkill: vi.fn(),
}))
vi.mock("@/lib/api", () => api)

import type { MySkillPlace } from "./my-skills"
import {
  createAgentSkill,
  deleteOwnSkill,
  loadOwnSkills,
  readOwnSkill,
  saveOwnSkill,
} from "./own-skills"

const NOT_IMPLEMENTED = { code: "not_implemented", message: "no such command" }

const skill = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  scope: "global",
  layout: "skill_directory",
  path: `/s/${id}`,
  description: null,
  read_only: false,
  ...over,
})
const listed = (skills: unknown[]) => ({
  supported: true,
  message: null,
  locations: [],
  skills,
})

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset()
})

describe("读智能体自己的技能", () => {
  it("新后端一次读完，不再逐个问", async () => {
    api.acpListOwnSkills.mockResolvedValue([])
    await loadOwnSkills(["claude_code"], ["/work/app"], new Set())
    expect(api.acpListOwnSkills).toHaveBeenCalledWith(["/work/app"])
    expect(api.acpListAgentSkills).not.toHaveBeenCalled()
  })

  it("老后端：逐个问，去掉 CoTeam 放进去的；一个读不出来不影响别的", async () => {
    api.acpListOwnSkills.mockRejectedValue(NOT_IMPLEMENTED)
    api.acpListAgentSkills.mockImplementation(
      async ({ agentType }: { agentType: string }) => {
        if (agentType === "codex") throw new Error("codex 目录读不了")
        return listed([
          skill("mine"),
          // 更老的后端不说是谁的：按名字认
          skill("brainstorming"),
          skill("linked", { managed: true }),
        ])
      }
    )
    const own = await loadOwnSkills(
      ["claude_code", "codex"],
      [],
      new Set(["brainstorming"])
    )
    expect(own[0].skills.map((s) => s.id)).toEqual(["mine"])
    expect(own[1]).toMatchObject({ skills: [], error: "codex 目录读不了" })
  })

  it("别的失败照样抛出，不当成老后端", async () => {
    api.acpListOwnSkills.mockRejectedValue(new Error("offline"))
    await expect(loadOwnSkills(["codex"], [], new Set())).rejects.toThrow(
      "offline"
    )
    expect(api.acpListAgentSkills).not.toHaveBeenCalled()
  })
})

describe("新建", () => {
  const params = {
    agentType: "codex" as const,
    scope: "project" as const,
    skillId: "notes",
    content: "x",
    workspacePath: "/work/app",
    layout: "skill_directory" as const,
  }

  it("老后端：已经有同名的就报错，不去保存（保存会盖掉）", async () => {
    api.acpCreateAgentSkill.mockRejectedValue(NOT_IMPLEMENTED)
    api.acpListAgentSkills.mockResolvedValue(
      listed([skill("notes", { scope: "project" })])
    )
    await expect(createAgentSkill(params)).rejects.toThrow("already exists")
    expect(api.acpSaveAgentSkill).not.toHaveBeenCalled()
  })

  it("老后端：没有同名的就照原来的接口存；全局的同名不算", async () => {
    api.acpCreateAgentSkill.mockRejectedValue(NOT_IMPLEMENTED)
    api.acpListAgentSkills.mockResolvedValue(listed([skill("notes")]))
    await createAgentSkill(params)
    expect(api.acpSaveAgentSkill).toHaveBeenCalledWith(params)
  })

  it("新后端说同名：原样抛出，不退回去保存", async () => {
    api.acpCreateAgentSkill.mockRejectedValue(
      new Error("a skill with id 'notes' already exists")
    )
    await expect(createAgentSkill(params)).rejects.toThrow("already exists")
    expect(api.acpSaveAgentSkill).not.toHaveBeenCalled()
  })
})

describe("读、存、删认的是列表里的那一份", () => {
  const PATH = "/home/u/.gemini/skills/dup"
  const place: MySkillPlace = {
    agentType: "gemini",
    scope: "global",
    workspacePath: null,
    skillId: "dup",
    path: PATH,
    realPath: "/data/skills/dup",
    entryPath: PATH,
    linked: true,
  }
  /** 老后端（合并「技能」页以前的）不说真实路径，也不认 `expect` */
  const old: MySkillPlace = { ...place, realPath: null }
  const address = {
    agentType: "gemini",
    scope: "global",
    skillId: "dup",
    workspacePath: null,
  }
  const found = (path: string, content: string) =>
    api.acpReadAgentSkill.mockResolvedValue({
      skill: skill("dup", { path }),
      content,
    })

  it("带上路径和真实路径，存的时候再带上打开时的内容", async () => {
    found(PATH, "原来的")
    const expect_ = { path: PATH, realPath: "/data/skills/dup" }
    expect(await readOwnSkill(place)).toBe("原来的")
    expect(api.acpReadAgentSkill).toHaveBeenCalledWith({
      ...address,
      expect: expect_,
    })

    await saveOwnSkill(place, {
      content: "改了",
      layout: "skill_directory",
      opened: "原来的",
    })
    expect(api.acpSaveAgentSkill).toHaveBeenCalledWith({
      ...address,
      content: "改了",
      layout: "skill_directory",
      expect: { ...expect_, content: "原来的" },
    })
    await saveOwnSkill(place, {
      content: "",
      layout: "skill_directory",
      opened: "原来的",
      anyway: { empty: true },
    })
    expect(api.acpSaveAgentSkill.mock.lastCall![0].expect).toEqual({
      ...expect_,
      content: "原来的",
      anyway: { empty: true },
    })

    await deleteOwnSkill(place)
    expect(api.acpDeleteAgentSkill).toHaveBeenCalledWith({
      ...address,
      expect: expect_,
    })
    // 新后端自己会比，不用先读一遍
    expect(api.acpReadAgentSkill).toHaveBeenCalledTimes(1)
  })

  it("老后端找到的是同名的另一份：读、存、删都说不在了，不动它", async () => {
    found("/home/u/.agents/skills/dup", "别人的")
    const gone = `this skill is no longer there: ${PATH}`
    await expect(readOwnSkill(old)).rejects.toThrow(gone)
    await expect(
      saveOwnSkill(old, {
        content: "改了",
        layout: "skill_directory",
        opened: "原来的",
      })
    ).rejects.toThrow(gone)
    await expect(deleteOwnSkill(old)).rejects.toThrow(gone)
    expect(api.acpSaveAgentSkill).not.toHaveBeenCalled()
    expect(api.acpDeleteAgentSkill).not.toHaveBeenCalled()
  })

  it("老后端：打开以后别处改过，不存；说清要盖掉的是现在这一份才存", async () => {
    found(PATH, "别的窗口改的")
    const edit = {
      content: "改了",
      layout: "skill_directory" as const,
      opened: "原来的",
    }
    for (const asked of [{}, { anyway: { empty: true } }]) {
      await expect(saveOwnSkill(old, { ...edit, ...asked })).rejects.toThrow(
        "this skill was changed since it was opened"
      )
    }
    expect(api.acpSaveAgentSkill).not.toHaveBeenCalled()

    await saveOwnSkill(old, { ...edit, opened: "别的窗口改的" })
    expect(api.acpSaveAgentSkill).toHaveBeenCalledTimes(1)
    await deleteOwnSkill(old)
    expect(api.acpDeleteAgentSkill).toHaveBeenCalledTimes(1)
  })

  it("老后端：读不出来就认不出是不是这一份，答应了也不存", async () => {
    const unread =
      "ACP protocol error: failed to read skill content: stream did not contain valid UTF-8"
    api.acpReadAgentSkill.mockRejectedValue(new Error(unread))
    await expect(
      saveOwnSkill(old, {
        content: "改了",
        layout: "skill_directory",
        opened: "原来的",
        anyway: { changed: true, unreadable: true },
      })
    ).rejects.toThrow(unread)
    expect(api.acpSaveAgentSkill).not.toHaveBeenCalled()
  })
})
