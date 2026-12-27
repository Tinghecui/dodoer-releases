import { describe, expect, it } from "vitest"

import {
  buildMySkills,
  copyIdFor,
  filterMySkills,
  latestBackupId,
  mySkillDir,
  mySkillEntries,
  mySkillFolders,
  newSkillLayout,
  type MySkillsInput,
} from "./my-skills"
import type { AgentOwnSkills, AgentSkillItem, AgentType } from "./types"

const LIB = "/home/u/.codeg/skills"

function custom(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    description: null,
    centralPath: `${LIB}/${id}`,
    backupOf: null,
    ...over,
  }
}

function item(
  path: string,
  over: Partial<AgentSkillItem> = {}
): AgentSkillItem {
  const id = path.split("/").pop()!
  return {
    id,
    name: id,
    scope: "global",
    layout: "skill_directory",
    path,
    description: null,
    read_only: false,
    origin: "global",
    pack: null,
    link_target: null,
    managed: false,
    ...over,
  }
}

function place(
  agent_type: string,
  skills: AgentSkillItem[],
  workspace_path: string | null = null
): AgentOwnSkills {
  return {
    agent_type: agent_type as AgentType,
    workspace_path,
    skills,
    error: null,
  }
}

const build = (over: Partial<MySkillsInput>) =>
  buildMySkills({
    library: [],
    own: [],
    folders: [],
    agents: new Set<AgentType>(["claude_code", "codex", "gemini"]),
    backupName: (id) => `${id}（我改过的）`,
    ...over,
  })

describe("两处的技能合成一个列表", () => {
  it("四种来源都在，各自标对；自带的排最后", () => {
    const skills = build({
      library: [custom("release-check")],
      own: [
        place("codex", [
          item("/home/u/.codex/skills/.system/imagegen", {
            read_only: true,
            origin: "agent_bundled",
          }),
        ]),
        place("claude_code", [item("/home/u/.claude/skills/zebra-notes")]),
        place(
          "claude_code",
          [item("/work/app/.claude/skills/samples", { scope: "project" })],
          "/work/app"
        ),
      ],
      folders: [{ id: 1, path: "/work/app", name: "app", last_opened_at: "" }],
    })
    expect(skills.map((s) => [s.name, s.kind, s.folder?.name ?? null])).toEqual(
      [
        ["release-check", "library", null],
        ["samples", "folder", "app"],
        ["zebra-notes", "own", null],
        ["imagegen", "bundled", null],
      ]
    )
  })

  it("几个智能体共用一个目录的只出现一次，图标是那几个智能体", () => {
    const shared = item("/home/u/.agents/skills/pdf-notes")
    const skills = build({
      own: [place("codex", [shared]), place("gemini", [shared])],
    })
    expect(skills).toHaveLength(1)
    expect(skills[0].agentTypes).toEqual(["codex", "gemini"])
  })

  it("一个智能体里是链接、指向另一个智能体里的：也是同一个，删的时候两处都知道", () => {
    const skills = build({
      own: [
        place("codex", [
          item("/home/u/.codex/skills/pdf-notes", {
            link_target: "/home/u/.claude/skills/pdf-notes",
          }),
        ]),
        place("claude_code", [item("/home/u/.claude/skills/pdf-notes")]),
      ],
    })
    expect(skills).toHaveLength(1)
    expect(skills[0].path).toBe("/home/u/.claude/skills/pdf-notes")
    expect(skills[0].places.map((p) => [p.agentType, p.linked])).toEqual([
      ["codex", true],
      ["claude_code", false],
    ])
  })

  it("整个技能目录是链接的：同一份合成一行；路径写真实的那个，删的时候只算一处", () => {
    const real = "/home/u/.agents/skills/shared-b"
    const inside = { real_path: real, entry_path: real }
    const skills = build({
      own: [
        place("claude_code", [item("/home/u/.claude/skills/shared-b", inside)]),
        place("codex", [item(real, inside)]),
        place("gemini", [item(real, inside)]),
      ],
    })
    expect(skills).toHaveLength(1)
    expect(skills[0]).toMatchObject({
      key: `path:${real}`,
      path: real,
      agentTypes: ["claude_code", "codex", "gemini"],
    })
    expect(mySkillEntries(skills[0]).map((p) => p.path)).toEqual([real])
  })

  it("家目录本身是个链接：路径写目录里看得到的，不写解析以后的", () => {
    const path = "/home/u/.claude/skills/pdf-notes"
    const skills = build({
      own: [
        place("claude_code", [
          item(path, {
            real_path: "/data/u/.claude/skills/pdf-notes",
            entry_path: "/data/u/.claude/skills/pdf-notes",
          }),
        ]),
      ],
    })
    expect(skills[0].path).toBe(path)
  })

  it("删的时候：每一处一次，链接排在真的那一份前面", () => {
    const real = "/home/u/.claude/skills/pdf-notes"
    const link = "/home/u/.agents/skills/pdf-notes"
    const linked = { link_target: real, real_path: real, entry_path: link }
    const [skill] = build({
      own: [
        place("claude_code", [
          item(real, { real_path: real, entry_path: real }),
        ]),
        place("codex", [item(link, linked)]),
        place("gemini", [item(link, linked)]),
      ],
    })
    expect(mySkillEntries(skill).map((p) => [p.path, p.agentType])).toEqual([
      [link, "codex"],
      [real, "claude_code"],
    ])
  })

  it("家目录当文件夹打开过：全局目录里的仍算全局，不出现两次", () => {
    const path = "/home/u/.claude/skills/pdf-notes"
    const skills = build({
      own: [
        place("claude_code", [item(path, { scope: "project" })], "/home/u"),
        place("claude_code", [item(path)]),
      ],
    })
    expect(skills.map((s) => [s.kind, s.folder])).toEqual([["own", null]])
  })

  it("不归 CoTeam 管的智能体（自定义目录的 pi）不列", () => {
    const skills = build({
      own: [place("pi", [item("/home/u/.pi/agent/skills/x")])],
    })
    expect(skills).toEqual([])
  })

  it("备份写内置技能的名字；同一个技能有两份时，把 ID 也写出来", () => {
    const skills = build({
      library: [
        custom("tdd.user-backup-20261224-101010", { backupOf: "tdd" }),
        custom("tdd.user-backup-20261223-090000", { backupOf: "tdd" }),
        custom("alone"),
      ],
    })
    expect(skills.map((s) => [s.name, s.kind, s.showId])).toEqual([
      ["alone", "library", false],
      ["tdd（我改过的）", "backup", true],
      ["tdd（我改过的）", "backup", true],
    ])
  })
})

describe("筛选和搜索", () => {
  const skills = build({
    library: [custom("release-check", { description: "发版前逐项核对" })],
    own: [
      place("claude_code", [item("/home/u/.claude/skills/pdf-notes")]),
      place(
        "codex",
        [item("/work/app/.agents/skills/samples", { scope: "project" })],
        "/work/app"
      ),
    ],
  })
  const ids = (over: Partial<Parameters<typeof filterMySkills>[1]>) =>
    filterMySkills(skills, {
      source: "all",
      query: "",
      isEnabledFor: (id, agent) => id === "release-check" && agent === "gemini",
      ...over,
    }).map((s) => s.id)

  it("全局、某个文件夹、某个智能体（中央目录里的看开没开）", () => {
    expect(ids({})).toEqual(["pdf-notes", "release-check", "samples"])
    expect(ids({ source: "global" })).toEqual(["pdf-notes", "release-check"])
    expect(ids({ source: "folder:/work/app" })).toEqual(["samples"])
    expect(ids({ source: "agent:claude_code" })).toEqual(["pdf-notes"])
    expect(ids({ source: "agent:gemini" })).toEqual(["release-check"])
  })

  it("名字、ID、说明、路径都能搜（旧「技能」页能按路径搜）", () => {
    expect(ids({ query: "核对" })).toEqual(["release-check"])
    expect(ids({ query: ".agents/skills" })).toEqual(["samples"])
    expect(ids({ query: "PDF" })).toEqual(["pdf-notes"])
  })

  it("筛选里只列有技能的文件夹；没有历史记录的用目录名", () => {
    expect(mySkillFolders(skills)).toEqual([{ path: "/work/app", name: "app" }])
  })
})

describe("小工具", () => {
  it("技能自己的目录：目录的是它本身，单个 .md 的是上一层", () => {
    const [dir] = build({
      own: [place("codex", [item("/s/skills/a")])],
    })
    const [file] = build({
      own: [
        place("codex", [
          item("/s/skills/b.md", { id: "b", layout: "markdown_file" }),
        ]),
      ],
    })
    expect(mySkillDir(dir)).toBe("/s/skills/a")
    expect(mySkillDir(file)).toBe("/s/skills")
  })

  it("最近的备份", () => {
    const library = [
      custom("tdd.user-backup-20261223-090000", { backupOf: "tdd" }),
      custom("tdd.user-backup-20261224-101010", { backupOf: "tdd" }),
      custom("other"),
    ]
    expect(latestBackupId(library, "tdd")).toBe(
      "tdd.user-backup-20261224-101010"
    )
    expect(latestBackupId(library, "other")).toBeNull()
  })

  it("复制一份的默认名字让开已经有的", () => {
    expect(copyIdFor("a", new Set())).toBe("a-copy")
    expect(copyIdFor("a", new Set(["a-copy", "a-copy-2"]))).toBe("a-copy-3")
  })

  it("pi 和 DeepSeek 写单个文件，别的都是目录（和后端一致）", () => {
    expect(newSkillLayout("pi" as AgentType)).toBeNull()
    expect(newSkillLayout("deepseek" as AgentType)).toBeNull()
    for (const agent of ["zcode", "trae", "kimi_code", "custom:my-agent"]) {
      expect(newSkillLayout(agent as AgentType)).toBe("skill_directory")
    }
  })
})
