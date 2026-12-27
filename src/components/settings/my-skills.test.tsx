import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import zhCN from "@/i18n/messages/zh-CN.json"
import type {
  AcpAgentInfo,
  AgentOwnSkills,
  AgentSkillItem,
  CustomSkillItem,
  ExpertInstallStatus,
  ExpectedSkill,
  ExpertLinkState,
  LinkOp,
  SaveAnyway,
} from "@/lib/types"

const api = vi.hoisted(() => ({
  acpCreateAgentSkill: vi.fn(),
  acpDeleteAgentSkill: vi.fn(),
  acpListAgentSkills: vi.fn(),
  acpListAgents: vi.fn(),
  acpListConnections: vi.fn(),
  acpListOwnSkills: vi.fn(),
  acpReadAgentSkill: vi.fn(),
  acpSaveAgentSkill: vi.fn(),
  customApplyLinks: vi.fn(),
  customCreateSkill: vi.fn(),
  customDeleteSkills: vi.fn(),
  customDuplicateSkill: vi.fn(),
  customImportFromAgent: vi.fn(),
  customImportSkill: vi.fn(),
  customList: vi.fn(),
  customListAllInstallStatuses: vi.fn(),
  customReadSkill: vi.fn(),
  customSaveSkill: vi.fn(),
  expertsList: vi.fn(),
  expertsOpenCentralDir: vi.fn(),
  generativeUiSkillInfo: vi.fn(),
  loadFolderHistory: vi.fn(),
  officecliListSkills: vi.fn(),
  openFolder: vi.fn(),
  scienceList: vi.fn(),
}))
vi.mock("@/lib/api", () => api)
const invalidate = vi.hoisted(() => vi.fn())
vi.mock("@/hooks/use-agent-skills", () => ({
  invalidateAgentSkillsCache: invalidate,
}))
vi.mock("@/lib/platform", () => ({
  revealItemInDir: vi.fn(),
  isLocalDesktop: () => false,
}))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => null,
  isDesktop: () => false,
}))
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => children,
  ResizablePanel: ({ children }: { children: ReactNode }) => children,
  ResizableHandle: () => null,
}))
vi.mock("@/components/shared/directory-browser-dialog", () => ({
  DirectoryBrowserDialog: ({
    open,
    onSelect,
  }: {
    open: boolean
    onSelect: (path: string) => void
  }) =>
    open ? (
      <button type="button" onClick={() => onSelect("/srv/picked/checklist")}>
        选这个目录
      </button>
    ) : null,
}))

import { leaveWithGuard } from "@/lib/leave-guard"
import { MySkills, type MySkillsActions, type MySkillsProps } from "./my-skills"
import { SkillNoticeArea } from "./skill-notice"

interface ReadParams {
  skillId: string
  expect: ExpectedSkill
}

const LIB = "/home/u/.codeg/skills"
const mine = zhCN.SkillsPage.mine

function agent(agent_type: string, over: Partial<AcpAgentInfo> = {}) {
  return {
    agent_type,
    name: agent_type,
    enabled: true,
    available: true,
    installed_version: "1.0.0",
    skills_capable: true,
    env: {},
    ...over,
  } as AcpAgentInfo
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

function custom(id: string, over: Partial<CustomSkillItem> = {}) {
  return {
    id,
    name: id,
    description: null,
    centralPath: `${LIB}/${id}`,
    backupOf: null,
    ...over,
  } satisfies CustomSkillItem
}

const BACKUP = "test-driven-development.user-backup-20261224-101010"

// 磁盘上的样子
let library: CustomSkillItem[]
let own: AgentOwnSkills[]
let links: Map<string, ExpertLinkState>
let files: Map<string, string>

function snapshot(): ExpertInstallStatus[] {
  return Array.from(links, ([key, state]) => {
    const [expertId, agentType] = key.split(":")
    return {
      expertId,
      agentType,
      state,
      linkPath: `/home/u/.${agentType}/skills/${expertId}`,
      targetPath: null,
      expectedTargetPath: "",
      copyMode: false,
    }
  })
}

let actions: MySkillsActions
async function mount(props: Partial<MySkillsProps> = {}) {
  const ui = (over: Partial<MySkillsProps> = {}) => (
    <NextIntlClientProvider locale="zh-CN" messages={zhCN}>
      <SkillNoticeArea>
        <MySkills
          search=""
          onRegisterActions={(next) => {
            actions = next
          }}
          {...props}
          {...over}
        />
      </SkillNoticeArea>
    </NextIntlClientProvider>
  )
  const view = render(ui())
  await waitFor(() =>
    expect(screen.queryByText(zhCN.SkillsPage.loading)).toBeNull()
  )
  return {
    update: (over: Partial<MySkillsProps>) => view.rerender(ui(over)),
  }
}

const rows = () =>
  [...document.querySelectorAll<HTMLElement>("[data-my-skill]")].map(
    (el) => el.dataset.mySkill
  )
const row = async (key: string) => {
  await waitFor(() => expect(rows()).toContain(key))
  return document.querySelector<HTMLElement>(`[data-my-skill="${key}"]`)!
}
const LIBRARY_KEY = "library:release-check"
const OWN_KEY = "path:/home/u/.claude/skills/pdf-notes"
const FOLDER_KEY = "path:/work/app/.agents/skills/samples"
const BUNDLED_KEY = "path:/home/u/.codex/skills/.system/imagegen"
const BACKUP_KEY = `library:${BACKUP}`

async function openRow(key: string, name: string) {
  await userEvent.click(within(await row(key)).getByRole("button", { name }))
  return screen.findByTestId("my-skill-detail")
}
/** 行里「⋯」打开以后的那几项 */
async function openMenu(key: string, name: string) {
  await userEvent.click(
    within(await row(key)).getByRole("button", { name: `${name} 的更多操作` })
  )
  return screen.findByRole("menu")
}
const menuLabels = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole("menuitem")
    .map((el) => el.textContent)

// 刚问出来的头 0.3 秒不认点击，1.5 秒里在原处再点也不算（见 ask-dialog.test.tsx）。
// 这里的钟走得快：找到弹窗再点，都算看过了
const realNow = performance.now.bind(performance)

beforeEach(() => {
  vi.spyOn(performance, "now").mockImplementation(() => realNow() * 10_000)
  for (const fn of Object.values(api)) fn.mockReset()
  invalidate.mockClear()
  library = [
    custom("release-check", { name: "发版检查", description: "逐项核对" }),
    custom(BACKUP, {
      name: "test-driven-development",
      backupOf: "test-driven-development",
    }),
  ]
  own = [
    {
      agent_type: "claude_code",
      workspace_path: null,
      skills: [item("/home/u/.claude/skills/pdf-notes")],
      error: null,
    },
    {
      agent_type: "codex",
      workspace_path: null,
      skills: [
        item("/home/u/.codex/skills/.system/imagegen", {
          read_only: true,
          origin: "agent_bundled",
        }),
      ],
      error: null,
    },
    {
      agent_type: "codex",
      workspace_path: "/work/app",
      skills: [item("/work/app/.agents/skills/samples", { scope: "project" })],
      error: null,
    },
  ]
  links = new Map<string, ExpertLinkState>([
    ["release-check:claude_code", "linked_to_codeg"],
    ["release-check:codex", "not_linked"],
  ])
  files = new Map([
    ["release-check", "---\nname: 发版检查\n---\n# 清单\n"],
    [BACKUP, "---\nname: test-driven-development\n---\n改过的\n"],
  ])
  api.acpListAgents.mockResolvedValue([
    agent("claude_code"),
    agent("codex"),
    agent("cline", { installed_version: null }),
  ])
  api.acpListConnections.mockResolvedValue([])
  api.acpListAgentSkills.mockImplementation(
    async ({ workspacePath }: { workspacePath?: string | null }) => ({
      supported: true,
      message: null,
      locations: workspacePath
        ? [
            {
              scope: "project",
              path: `${workspacePath}/.agents/skills`,
              exists: false,
            },
          ]
        : [],
      skills: [],
    })
  )
  api.acpListOwnSkills.mockImplementation(async () => [...own])
  api.loadFolderHistory.mockResolvedValue([
    { id: 1, path: "/work/app", name: "app", last_opened_at: "" },
  ])
  api.expertsList.mockResolvedValue([
    {
      metadata: {
        id: "test-driven-development",
        display_name: { "zh-CN": "测试驱动开发" },
      },
      user_modified: true,
    },
  ])
  api.scienceList.mockResolvedValue([])
  api.officecliListSkills.mockResolvedValue([])
  api.generativeUiSkillInfo.mockResolvedValue({
    id: "ui-render",
    conflict: false,
  })
  api.expertsOpenCentralDir.mockResolvedValue(LIB)
  api.customList.mockImplementation(async () => library)
  api.customListAllInstallStatuses.mockImplementation(async () => snapshot())
  api.customApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
    ops.map((op) => {
      links.set(
        `${op.expertId}:${op.agentType}`,
        op.enable ? "linked_to_codeg" : "not_linked"
      )
      return { ...op, ok: true, status: null, error: null }
    })
  )
  api.customReadSkill.mockImplementation(async (id: string) => files.get(id))
  api.customSaveSkill.mockImplementation(
    async ({ id, content }: { id: string; content: string }) => {
      files.set(id, content)
      return custom(id)
    }
  )
  api.customCreateSkill.mockImplementation(
    async ({ id, content }: { id: string; content: string }) => {
      if (library.some((s) => s.id === id)) {
        throw new Error(`a skill with id '${id}' already exists`)
      }
      files.set(id, content)
      const created = custom(id)
      library = [...library, created]
      return created
    }
  )
  api.acpReadAgentSkill.mockImplementation(
    async ({ skillId, expect: at }: ReadParams) => ({
      skill: item(at.path),
      content: `---\nname: ${skillId}\n---\n${skillId} 的正文\n`,
    })
  )
})

describe("一个列表", () => {
  it("四种来源都在，来源写对；内置的只有改过的备份，自带的排最后", async () => {
    await mount()
    await row(FOLDER_KEY)
    const seen = rows()
    expect(new Set(seen)).toEqual(
      new Set([LIBRARY_KEY, BACKUP_KEY, OWN_KEY, FOLDER_KEY, BUNDLED_KEY])
    )
    expect(seen[seen.length - 1]).toBe(BUNDLED_KEY)
    expect(await row(LIBRARY_KEY)).toHaveTextContent("全局")
    expect(await row(FOLDER_KEY)).toHaveTextContent("app")
    expect(await row(OWN_KEY)).toHaveTextContent("全局")
    expect(await row(BUNDLED_KEY)).toHaveTextContent("Codex 自带")
    const backup = await row(BACKUP_KEY)
    expect(backup).toHaveTextContent("测试驱动开发（我改过的）")
    expect(backup).toHaveTextContent("内置")
    // 问的是打开过的文件夹
    expect(api.acpListOwnSkills).toHaveBeenCalledWith(["/work/app"])
  })

  it("中央目录里的和内置技能同一种行：一个开关、能展开；半开写「1 / 2」", async () => {
    await mount()
    const line = within(await row(LIBRARY_KEY))
    expect(line.getByRole("checkbox")).toHaveAttribute("aria-checked", "mixed")
    expect(await row(LIBRARY_KEY)).toHaveTextContent("1 / 2")
    await userEvent.click(line.getByRole("checkbox"))
    expect(api.customApplyLinks).toHaveBeenCalledWith([
      { expertId: "release-check", agentType: "codex", enable: true },
    ])
    await waitFor(() =>
      expect(line.getByRole("checkbox")).toHaveAttribute("aria-checked", "true")
    )
    await userEvent.click(line.getByRole("button", { name: "展开 发版检查" }))
    await userEvent.click(line.getByRole("switch", { name: "发版检查：Codex" }))
    expect(api.customApplyLinks).toHaveBeenLastCalledWith([
      { expertId: "release-check", agentType: "codex", enable: false },
    ])
  })

  it("别处的没有开关，写着在哪个智能体里", async () => {
    await mount()
    const line = within(await row(OWN_KEY))
    expect(line.queryByRole("checkbox")).toBeNull()
    expect(line.queryByRole("switch")).toBeNull()
    expect(line.getByRole("img", { name: "Claude Code" })).toBeTruthy()
  })

  it("来源筛成某个文件夹、某个智能体", async () => {
    await mount()
    await row(FOLDER_KEY)
    const pick = async (name: string) => {
      await userEvent.click(screen.getByRole("combobox", { name: "来源" }))
      await userEvent.click(await screen.findByRole("option", { name }))
    }
    await pick("app")
    expect(rows()).toEqual([FOLDER_KEY])
    // 中央目录里的，看给没给它用
    await pick("Claude Code")
    expect(new Set(rows())).toEqual(new Set([LIBRARY_KEY, OWN_KEY]))
  })

  it("搜索：名字、ID、说明、路径都算；搜不到时说没有", async () => {
    const { update } = await mount()
    await row(FOLDER_KEY)
    update({ search: "逐项" })
    expect(rows()).toEqual([LIBRARY_KEY])
    update({ search: "work/app" })
    expect(rows()).toEqual([FOLDER_KEY])
    update({ search: "没有这个" })
    expect(rows()).toEqual([])
    expect(screen.getByText(zhCN.SkillsPage.emptySearch)).toBeTruthy()
  })
})

describe("读不出来的时候", () => {
  it("有的智能体没读出来：上面说几个、为什么，别的照常；重试只读一轮", async () => {
    own[1] = { ...own[1], error: "codex 目录读不了" }
    await mount()
    await row(OWN_KEY)
    expect(screen.getByRole("alert")).toHaveTextContent(
      "有 1 个智能体没读出来：codex 目录读不了"
    )
    own[1] = { ...own[1], error: null }
    api.acpListOwnSkills.mockClear()
    await userEvent.click(screen.getByRole("button", { name: "重试" }))
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
    expect(api.acpListOwnSkills).toHaveBeenCalledTimes(1)
  })

  it("刷新失败：说失败、给重试，不说「还没有自己的技能」；重试成功回到空的样子", async () => {
    library = []
    own = []
    await mount()
    expect(await screen.findByText(mine.empty)).toBeTruthy()

    api.acpListOwnSkills.mockRejectedValueOnce(new Error("读不出来"))
    act(() => actions.refresh())
    expect(await screen.findByRole("alert")).toHaveTextContent("读不出来")
    expect(screen.queryByText(mine.empty)).toBeNull()

    await userEvent.click(screen.getByRole("button", { name: "重试" }))
    expect(await screen.findByText(mine.empty)).toBeTruthy()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("中央目录读不出来：整块换成失败和重试", async () => {
    api.customList.mockRejectedValueOnce(new Error("中央目录坏了"))
    await mount()
    expect(await screen.findByRole("alert")).toHaveTextContent("中央目录坏了")
    await userEvent.click(screen.getByRole("button", { name: "重试" }))
    await row(LIBRARY_KEY)
  })

  it("智能体的名单读不出来：也是整块换成失败和重试，不说「还没有」", async () => {
    api.acpListAgents.mockRejectedValueOnce(new Error("agents offline"))
    await mount()
    expect(await screen.findByRole("alert")).toHaveTextContent("agents offline")
    expect(screen.queryByText(mine.empty)).toBeNull()
    await userEvent.click(screen.getByRole("button", { name: "重试" }))
    await row(LIBRARY_KEY)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("自定义目录的 pi 不列", async () => {
    api.acpListAgents.mockResolvedValue([
      agent("claude_code"),
      agent("pi", { env: { PI_CODING_AGENT_DIR: "/opt/pi" } }),
    ])
    own.push({
      agent_type: "pi",
      workspace_path: null,
      skills: [item("/home/u/.pi/agent/skills/pi-only")],
      error: null,
    })
    await mount()
    await row(OWN_KEY)
    expect(rows()).not.toContain("path:/home/u/.pi/agent/skills/pi-only")
  })
})

describe("打开、编辑、保存", () => {
  it("点名字在右边打开：来源、路径、用于哪些智能体、正文", async () => {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    expect(detail).toHaveTextContent(`全局 · ${LIB}/release-check`)
    expect(
      within(detail).getByRole("switch", { name: "发版检查：Claude Code" })
    ).toBeChecked()
    expect(await within(detail).findByText("清单")).toBeTruthy()
  })

  it("中央目录里的：编辑、保存；存好了按钮写「已保存」", async () => {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    const box = within(detail).getByRole("textbox", { name: "SKILL.md" })
    fireEvent.change(box, { target: { value: "新内容" } })
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    expect(api.customSaveSkill).toHaveBeenCalledWith({
      id: "release-check",
      opened: "---\nname: 发版检查\n---\n# 清单\n",
      content: "新内容",
    })
    expect(
      await within(detail).findByRole("button", { name: "已保存" })
    ).toHaveAttribute("aria-disabled", "true")
    // 正开着的会话下次取列表时要拿新的
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith("claude_code"))
  })

  it("文件夹里的：存回原来那个地方，说清是哪一份、打开时是什么样", async () => {
    own[2].skills[0].real_path = "/work/app/.agents/skills/samples"
    await mount()
    const detail = await openRow(FOLDER_KEY, "samples")
    await within(detail).findByText("samples 的正文")
    expect(api.acpReadAgentSkill).toHaveBeenCalledWith({
      agentType: "codex",
      scope: "project",
      skillId: "samples",
      workspacePath: "/work/app",
      expect: WHERE,
    })
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "改了" } }
    )
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    expect(api.acpSaveAgentSkill).toHaveBeenCalledWith({
      agentType: "codex",
      scope: "project",
      skillId: "samples",
      workspacePath: "/work/app",
      content: "改了",
      layout: "skill_directory",
      expect: { ...WHERE, content: OPENED },
    })
  })

  it("那一份已经不在了：不存，照实说，列表重读，写的字还在", async () => {
    await mount()
    const detail = await openRow(OWN_KEY, "pdf-notes")
    await within(detail).findByText("pdf-notes 的正文")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    const box = within(detail).getByRole("textbox", { name: "SKILL.md" })
    fireEvent.change(box, { target: { value: "写了很久" } })
    own[0].skills = []
    api.acpSaveAgentSkill.mockRejectedValue(
      new Error("this skill is no longer there: /home/u/.claude/skills/x")
    )
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    expect(await within(detail).findByRole("alert")).toHaveTextContent(
      "没存上：这一份已经不在了"
    )
    await waitFor(() => expect(rows()).not.toContain(OWN_KEY))
    expect(box).toHaveValue("写了很久")
  })

  it("中央目录里的在别处删了：说法一样，也不重新建出来", async () => {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "写了很久" } }
    )
    api.customSaveSkill.mockRejectedValue(
      new Error("custom skill not found: release-check")
    )
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    expect(await within(detail).findByRole("alert")).toHaveTextContent(
      "没存上：这一份已经不在了"
    )
    expect(api.customSaveSkill).toHaveBeenCalledTimes(1)
  })

  it("打开以后别处改过：先问；不存就什么都没动，说了仍然保存才盖掉", async () => {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    const box = within(detail).getByRole("textbox", { name: "SKILL.md" })
    fireEvent.change(box, { target: { value: "我写的" } })
    api.customSaveSkill.mockImplementation(
      async ({ id, content, opened, anyway }: SaveParams) => {
        if (!anyway?.changed && opened !== files.get(id)) {
          throw new Error("this skill was changed since it was opened: /x")
        }
        files.set(id, content)
        return custom(id)
      }
    )
    files.set("release-check", "别的窗口写的")
    const save = within(detail).getByRole("button", { name: "保存" })

    await userEvent.click(save)
    let ask = await screen.findByRole("alertdialog")
    expect(ask).toHaveTextContent("「发版检查」在别处改过了")
    await userEvent.click(
      within(ask).getByRole("button", { name: mine.unsaved.stay })
    )
    expect(files.get("release-check")).toBe("别的窗口写的")
    expect(box).toHaveValue("我写的")

    await userEvent.click(save)
    ask = await screen.findByRole("alertdialog")
    await userEvent.click(
      within(ask).getByRole("button", { name: mine.saveAnyway })
    )
    await within(detail).findByRole("button", { name: "已保存" })
    expect(files.get("release-check")).toBe("我写的")
  })

  it.each([
    [
      "中央目录里的",
      LIBRARY_KEY,
      "发版检查",
      "io error: stream did not contain valid UTF-8",
    ],
    [
      "智能体目录里的",
      OWN_KEY,
      "pdf-notes",
      "ACP protocol error: failed to read skill content: stream did not contain valid UTF-8",
    ],
  ])(
    "打开以后%s被存成了别的编码：照样问，写明读不出来，答应了就存上",
    async (_, key, name, unread) => {
      // 报了真实路径的是新后端：读不出来的由它来认
      for (const { skills } of own)
        for (const one of skills) one.real_path = one.path
      await mount()
      const detail = await openRow(key, name)
      await userEvent.click(
        await within(detail).findByRole("button", { name: "编辑" })
      )
      const box = await within(detail).findByRole("textbox", {
        name: "SKILL.md",
      })
      fireEvent.change(box, { target: { value: "我写的" } })
      const [read, write] =
        key === LIBRARY_KEY
          ? [api.customReadSkill, api.customSaveSkill]
          : [api.acpReadAgentSkill, api.acpSaveAgentSkill]
      const changed = "this skill was changed since it was opened: /x"
      write.mockRejectedValueOnce(new Error(changed))
      read.mockRejectedValueOnce(new Error(unread))
      write.mockResolvedValueOnce({})

      await userEvent.click(
        within(detail).getByRole("button", { name: "保存" })
      )
      const ask = await screen.findByRole("alertdialog")
      expect(ask).toHaveTextContent(
        `「${name}」在别处改过了，现在那份读不出来（编码不是 UTF-8）`
      )
      expect(within(detail).queryByRole("alert")).toBeNull()
      expect(box).toHaveValue("我写的")

      await userEvent.click(
        within(ask).getByRole("button", { name: mine.saveAnyway })
      )
      await within(detail).findByRole("button", { name: "已保存" })
      expect(write).toHaveBeenCalledTimes(2)
      const [sent] = write.mock.lastCall!
      expect(sent.content).toBe("我写的")
      expect(sent.anyway ?? sent.expect.anyway).toEqual({
        changed: true,
        unreadable: true,
      })
    }
  )

  it("清空了再存：先问，不答应什么都没发；答应了才写空的", async () => {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    const box = within(detail).getByRole("textbox", { name: "SKILL.md" })
    fireEvent.change(box, { target: { value: " \n" } })
    const save = within(detail).getByRole("button", { name: "保存" })
    await userEvent.click(save)
    let ask = await screen.findByRole("alertdialog")
    expect(ask).toHaveTextContent("把「发版检查」清空？")
    await userEvent.click(
      within(ask).getByRole("button", { name: mine.unsaved.stay })
    )
    expect(api.customSaveSkill).not.toHaveBeenCalled()

    // 别处又改过：两样都要问，答应过的不再问一遍
    const opened = files.get("release-check")
    files.set("release-check", "别的窗口写的")
    api.customSaveSkill.mockRejectedValueOnce(
      new Error("this skill was changed since it was opened: /x")
    )
    await userEvent.click(save)
    ask = await screen.findByRole("alertdialog")
    await userEvent.click(
      within(ask).getByRole("button", { name: "清空并保存" })
    )
    await waitFor(() =>
      expect(screen.getByRole("alertdialog")).toHaveTextContent(
        "「发版检查」在别处改过了"
      )
    )
    await userEvent.click(screen.getByRole("button", { name: mine.saveAnyway }))
    await within(detail).findByRole("button", { name: "已保存" })
    const sent = {
      id: "release-check",
      content: " \n",
      anyway: { empty: true },
    }
    expect(api.customSaveSkill.mock.calls).toEqual([
      [{ ...sent, opened }],
      [{ ...sent, opened: "别的窗口写的" }],
    ])
  })

  it("后台说存完会是空的：也先问，不当成没存上", async () => {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "看着不空" } }
    )
    api.customSaveSkill.mockRejectedValueOnce(
      new Error("this save would leave the skill empty: /x")
    )
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "把「发版检查」清空？"
    )
    expect(within(detail).queryByRole("alert")).toBeNull()
  })

  it("太大了：用自己的话说，不把接口的原话摆出来", async () => {
    api.customSaveSkill.mockRejectedValueOnce(
      new Error("Failed to buffer the request body: length limit exceeded")
    )
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "很长很长" } }
    )
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    const alert = await within(detail).findByRole("alert")
    expect(alert).toHaveTextContent("没存上：内容太大了")
    expect(alert).not.toHaveTextContent("length limit")
  })

  it("没存上：原因写在面板里，改的字还在", async () => {
    api.customSaveSkill.mockRejectedValueOnce(
      new Error("io error: No space left on device (os error 28)")
    )
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    const box = within(detail).getByRole("textbox", { name: "SKILL.md" })
    fireEvent.change(box, { target: { value: "写了很久" } })
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    expect(await within(detail).findByRole("alert")).toHaveTextContent(
      "没存上：磁盘满了"
    )
    expect(box).toHaveValue("写了很久")
  })

  it("重置：先问一声，答应了回到磁盘上的样子", async () => {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "乱写" } }
    )
    const reset = within(detail).getByRole("button", { name: "重置" })
    await userEvent.click(reset)
    await userEvent.click(
      await screen.findByRole("button", { name: mine.unsaved.stay })
    )
    expect(
      within(detail).getByRole("textbox", { name: "SKILL.md" })
    ).toHaveValue("乱写")
    await waitFor(() => expect(reset).toHaveFocus())

    await userEvent.click(reset)
    const ask = await screen.findByRole("alertdialog")
    expect(ask).toHaveTextContent("「发版检查」有没保存的改动")
    await userEvent.click(within(ask).getByRole("button", { name: "重置" }))
    await waitFor(() =>
      expect(
        within(detail).getByRole("textbox", { name: "SKILL.md" })
      ).toHaveValue(files.get("release-check"))
    )
  })

  it("智能体自带的：没有编辑和删除，只能「复制一份来改」", async () => {
    await mount()
    const detail = await openRow(BUNDLED_KEY, "imagegen")
    expect(within(detail).queryByRole("button", { name: "编辑" })).toBeNull()
    expect(
      within(detail).getByRole("button", { name: "复制一份来改" })
    ).toBeTruthy()
    const labels = menuLabels(await openMenu(BUNDLED_KEY, "imagegen"))
    expect(labels).toContain("复制一份来改")
    expect(labels).not.toContain("编辑")
    expect(labels).not.toContain("删除")
  })
})

const WHERE: ExpectedSkill = {
  path: "/work/app/.agents/skills/samples",
  realPath: "/work/app/.agents/skills/samples",
}
const OPENED = "---\nname: samples\n---\nsamples 的正文\n"
interface SaveParams {
  id: string
  content: string
  opened: string
  anyway?: SaveAnyway
}

describe("没保存就离开", () => {
  async function editRelease() {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "没存的字" } }
    )
    return detail
  }

  it("点另一个技能：先问；继续编辑的话什么都没动", async () => {
    await editRelease()
    await userEvent.click(
      within(await row(OWN_KEY)).getByRole("button", { name: "pdf-notes" })
    )
    const ask = await screen.findByRole("alertdialog")
    expect(ask).toHaveTextContent("「发版检查」有没保存的改动")
    await userEvent.click(
      within(ask).getByRole("button", { name: mine.unsaved.stay })
    )
    expect(screen.getByRole("textbox", { name: "SKILL.md" })).toHaveValue(
      "没存的字"
    )
  })

  it("点「关闭」：先问；继续编辑的话还开着", async () => {
    const detail = await editRelease()
    await userEvent.click(within(detail).getByRole("button", { name: "关闭" }))
    const ask = await screen.findByRole("alertdialog")
    expect(ask).toHaveTextContent("「发版检查」有没保存的改动")
    await userEvent.click(
      within(ask).getByRole("button", { name: mine.unsaved.stay })
    )
    expect(screen.getByRole("textbox", { name: "SKILL.md" })).toHaveValue(
      "没存的字"
    )
  })

  it("浏览器后退：先拦下来问，答应了再走", async () => {
    // 和真的一样：答应以后的那次后退也会再报一次
    let left: boolean | null = null
    const navigation = Object.assign(new EventTarget(), {
      traverseTo: vi.fn((key: string) => {
        left = key === "before" && !back()
      }),
    })
    vi.stubGlobal("navigation", navigation)
    function back() {
      const event = Object.assign(new Event("navigate", { cancelable: true }), {
        navigationType: "traverse",
        destination: { key: "before" },
      })
      navigation.dispatchEvent(event)
      return event.defaultPrevented
    }
    try {
      await editRelease()
      let stopped = false
      act(() => void (stopped = back()))
      expect(stopped).toBe(true)
      await userEvent.click(
        await screen.findByRole("button", { name: mine.unsaved.discard })
      )
      expect(left).toBe(true)
      // 没有改动了：不再拦
      expect(back()).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("答应不保存：换成另一个，磁盘上的没动", async () => {
    await editRelease()
    await userEvent.click(
      within(await row(OWN_KEY)).getByRole("button", { name: "pdf-notes" })
    )
    await userEvent.click(
      await screen.findByRole("button", { name: mine.unsaved.discard })
    )
    expect(await screen.findByText("pdf-notes 的正文")).toBeTruthy()
    expect(api.customSaveSkill).not.toHaveBeenCalled()
  })

  it("切标签、点左侧菜单走同一道：没改过直接走，改过先问", async () => {
    const go = vi.fn()
    leaveWithGuard(go)
    expect(go).toHaveBeenCalledTimes(1)

    await editRelease()
    act(() => leaveWithGuard(go))
    expect(go).toHaveBeenCalledTimes(1)
    await userEvent.click(
      await screen.findByRole("button", { name: mine.unsaved.discard })
    )
    expect(go).toHaveBeenCalledTimes(2)
    // 走了但这一页还在的（去的就是这一页）：不留着说好不要的字
    expect(screen.getByRole("textbox", { name: "SKILL.md" })).toHaveValue(
      files.get("release-check")
    )
  })

  it("关网页窗口也拦一下；存过以后不拦", async () => {
    const detail = await editRelease()
    const closing = () => {
      const event = new Event("beforeunload", { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(closing()).toBe(true)
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    await within(detail).findByRole("button", { name: "已保存" })
    expect(closing()).toBe(false)
  })

  it("还在保存就换到另一个：存完了不算到新打开的那个头上", async () => {
    let finish = () => {}
    api.customSaveSkill.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve))
    )
    const detail = await editRelease()
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    await userEvent.click(
      within(await row(OWN_KEY)).getByRole("button", { name: "pdf-notes" })
    )
    await userEvent.click(
      await screen.findByRole("button", { name: mine.unsaved.discard })
    )
    await screen.findByText("pdf-notes 的正文")
    await act(async () => finish())
    // 新打开的这个没有改动：换走不用问
    const go = vi.fn()
    act(() => leaveWithGuard(go))
    expect(go).toHaveBeenCalledTimes(1)
  })

  it("删的就是正改着的那个：确认的时候刷新过，删完也关上", async () => {
    await editRelease()
    const menu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "删除" }))
    const ask = await screen.findByRole("alertdialog")
    await act(async () => actions.refresh())
    api.customDeleteSkills.mockImplementation(async (ids: string[]) => {
      library = library.filter((s) => !ids.includes(s.id))
      return ids.map((id) => ({ id, ok: true, error: null }))
    })
    await userEvent.click(within(ask).getByRole("button", { name: "删除" }))
    await waitFor(() => expect(rows()).not.toContain(LIBRARY_KEY))
    expect(screen.queryByTestId("my-skill-detail")).toBeNull()
  })

  it("正改着的技能在磁盘上没了：写的字还留着", async () => {
    await editRelease()
    library = library.filter((s) => s.id !== "release-check")
    act(() => actions.refresh())
    await waitFor(() => expect(rows()).not.toContain(LIBRARY_KEY))
    expect(screen.getByRole("textbox", { name: "SKILL.md" })).toHaveValue(
      "没存的字"
    )
  })
})

describe("保存的回音晚到", () => {
  // 改了「发版检查」、点了保存、还没回来；这时它在别处已经被改过
  const DISK = "别处写的\n"
  const CHANGED = "this skill was changed since it was opened: /x"
  let answer: () => void
  /** 下一次存卡在路上，`answer` 才到后台 */
  let holdNext: () => void
  let sent: SaveParams[]

  beforeEach(() => {
    sent = []
    library = [...library, custom("notes")]
    files.set("notes", "笔记的原文\n")
    // 真服务端的规矩：和打开时不一样的、存完会空的，没答应过就不写
    const write = ({ id, content, opened, anyway }: SaveParams) => {
      if (files.get(id) !== opened && !anyway?.changed) throw new Error(CHANGED)
      if (!content.trim() && !anyway?.empty) {
        throw new Error("this save would leave the skill empty: /x")
      }
      files.set(id, content)
      return custom(id)
    }
    api.customSaveSkill.mockImplementation(async (save: SaveParams) => {
      sent.push(save)
      return write(save)
    })
    holdNext = () =>
      api.customSaveSkill.mockImplementationOnce((save: SaveParams) => {
        sent.push(save)
        return new Promise((resolve, reject) => {
          answer = () => {
            try {
              resolve(write(save))
            } catch (err) {
              reject(err)
            }
          }
        })
      })
    holdNext()
  })

  async function saveRelease({ elsewhere = true } = {}) {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "我写的" } }
    )
    if (elsewhere) files.set("release-check", DISK)
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    expect(sent).toHaveLength(1)
    return detail
  }
  const discard = async () =>
    userEvent.click(
      await screen.findByRole("button", { name: mine.unsaved.discard })
    )
  const switchTo = async (key: string, name: string) => {
    await userEvent.click(within(await row(key)).getByRole("button", { name }))
    await discard()
  }
  const closeIt = async (detail: HTMLElement) => {
    await userEvent.click(within(detail).getByRole("button", { name: "关闭" }))
    await discard()
    await waitFor(() =>
      expect(screen.queryByTestId("my-skill-detail")).toBeNull()
    )
  }
  const finish = () => act(async () => answer())
  /** 没有跳出别人的问题；真跳出来了就答应它，看会写到哪儿去 */
  async function nothingAsked() {
    const ask = screen.queryByRole("alertdialog")
    const yes =
      ask && within(ask).queryByRole("button", { name: mine.saveAnyway })
    if (yes) await userEvent.click(yes)
    expect(ask).toBeNull()
    expect(sent).toHaveLength(1)
    expect(files.get("release-check")).toBe(DISK)
    expect(files.get("notes")).toBe("笔记的原文\n")
  }

  it("换到中央目录里的另一个（内容还在读）：不拿别人的问题来问，也不写它", async () => {
    await saveRelease()
    api.customReadSkill.mockReturnValue(new Promise(() => {}))
    await switchTo("library:notes", "notes")
    await finish()
    await nothingAsked()
  })

  it("换到智能体目录里的：一样", async () => {
    await saveRelease()
    api.acpReadAgentSkill.mockReturnValue(new Promise(() => {}))
    await switchTo(OWN_KEY, "pdf-notes")
    await finish()
    await nothingAsked()
    expect(api.acpSaveAgentSkill).not.toHaveBeenCalled()
  })

  it("关掉又打开同一个：那次的问题不算这一次的", async () => {
    const detail = await saveRelease()
    await closeIt(detail)
    const again = await openRow(LIBRARY_KEY, "发版检查")
    await finish()
    await nothingAsked()
    expect(await within(again).findByText("别处写的")).toBeTruthy()
  })

  it("关掉以后回音才到，再打开别的：问题不留到那时候", async () => {
    const detail = await saveRelease()
    await closeIt(detail)
    await finish()
    api.customReadSkill.mockReturnValue(new Promise(() => {}))
    await userEvent.click(
      within(await row("library:notes")).getByRole("button", { name: "notes" })
    )
    await screen.findByTestId("my-skill-detail")
    await nothingAsked()
  })

  it("正问着的时候关掉、再打开别的：问题跟着没了", async () => {
    await saveRelease()
    await finish()
    await screen.findByRole("alertdialog")
    // 弹窗挡着点不到后面；从程序里换（别处要求打开的那条路）
    act(() => actions.refresh())
    fireEvent.click(
      within(await row("library:notes")).getByRole("button", {
        name: "notes",
        hidden: true,
      })
    )
    await reply(mine.unsaved.stay)
    await discard()
    await screen.findByText("笔记的原文")
    await nothingAsked()
  })

  it("存着时关掉又打开同一个：等存完再读，接着写不会盖掉刚存的", async () => {
    const detail = await saveRelease({ elsewhere: false })
    await closeIt(detail)
    const again = await openRow(LIBRARY_KEY, "发版检查")
    await act(async () => {})
    expect(within(again).queryByText("清单")).toBeNull()
    await finish()
    expect(await within(again).findByText("我写的")).toBeTruthy()

    await userEvent.click(within(again).getByRole("button", { name: "编辑" }))
    const box = within(again).getByRole("textbox", { name: "SKILL.md" })
    expect(box).toHaveValue("我写的")
    fireEvent.change(box, { target: { value: "我写的\n再加一句" } })
    await userEvent.click(within(again).getByRole("button", { name: "保存" }))
    await within(again).findByRole("button", { name: "已保存" })
    expect(sent[1]).toEqual({
      id: "release-check",
      content: "我写的\n再加一句",
      opened: "我写的",
    })
    expect(files.get("release-check")).toBe("我写的\n再加一句")
  })

  it("存的这会儿又清空了：答「仍然保存」以后接着问要不要清空，都答应了才写", async () => {
    const detail = await saveRelease()
    const box = within(detail).getByRole("textbox", { name: "SKILL.md" })
    fireEvent.change(box, { target: { value: "" } })
    await finish()
    const ask = await screen.findByRole("alertdialog")
    expect(ask).toHaveTextContent("「发版检查」在别处改过了")
    await userEvent.click(
      within(ask).getByRole("button", { name: mine.saveAnyway })
    )
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "把「发版检查」清空？"
    )
    // 按重了不会连着答应
    expect(
      screen.getByRole("button", { name: mine.unsaved.stay })
    ).toHaveFocus()
    expect(sent).toHaveLength(1)
    expect(files.get("release-check")).toBe(DISK)

    await userEvent.click(screen.getByRole("button", { name: mine.saveEmpty }))
    await within(detail).findByRole("button", { name: "已保存" })
    expect(sent[1]).toMatchObject({ opened: DISK, anyway: { empty: true } })
    expect(files.get("release-check")).toBe("")
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
  })

  it("正问着要不要离开，「别处改过」才到：答继续编辑，接着问这一句", async () => {
    await saveRelease()
    await userEvent.click(
      within(await row("library:notes")).getByRole("button", { name: "notes" })
    )
    const leaving = "「发版检查」有没保存的改动"
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(leaving)
    await finish()
    expect(screen.getByRole("alertdialog")).toHaveTextContent(leaving)
    await userEvent.click(
      screen.getByRole("button", { name: mine.unsaved.stay })
    )
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "「发版检查」在别处改过了"
    )
    await userEvent.click(
      screen.getByRole("button", { name: mine.unsaved.stay })
    )
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(screen.getByRole("textbox", { name: "SKILL.md" })).toHaveValue(
      "我写的"
    )
    await nothingAsked()
  })

  it("同上，答不保存：字都不要了，这一句也不再问", async () => {
    await saveRelease()
    // 去的就是这一页：走了它还开着
    act(() => leaveWithGuard(() => {}))
    await finish()
    await discard()
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    await nothingAsked()
  })

  const asked = (text: string) =>
    expect(screen.getByRole("alertdialog")).toHaveTextContent(text)
  const reply = (name: string) =>
    userEvent.click(screen.getByRole("button", { name }))
  const raised = () =>
    screen.getByRole("alertdialog").hasAttribute("data-raised")
  const CHANGED_ASK = "「发版检查」在别处改过了"
  const UNSAVED_ASK = "「发版检查」有没保存的改动"

  it("答应了「仍然保存」，那一次卡在路上、这中间又有人改了：不盖掉，再问一次", async () => {
    const detail = await saveRelease()
    await finish()
    asked(CHANGED_ASK)
    holdNext()
    await reply(mine.saveAnyway)
    await waitFor(() => expect(sent).toHaveLength(2))
    files.set("release-check", "后来又写的\n")
    await finish()
    expect(files.get("release-check")).toBe("后来又写的\n")
    asked(CHANGED_ASK)
    await reply(mine.saveAnyway)
    await within(detail).findByRole("button", { name: "已保存" })
    expect(files.get("release-check")).toBe("我写的")
  })

  it("存着的时候切走标签再回来：存好了，回来看到的这个列表也重读", async () => {
    await saveRelease({ elsewhere: false })
    cleanup()
    await mount()
    library = library.map((s) =>
      s.id === "release-check" ? { ...s, name: "刚改的名字" } : s
    )
    await finish()
    await waitFor(async () =>
      expect(await row(LIBRARY_KEY)).toHaveTextContent("刚改的名字")
    )
  })

  it("正问着「仍然保存」又要离开（浏览器后退）：不换掉这一句，答了继续编辑再问", async () => {
    await saveRelease()
    await finish()
    const go = vi.fn()
    act(() => leaveWithGuard(go))
    asked(CHANGED_ASK)
    const before = raised()
    await reply(mine.unsaved.stay)
    asked(UNSAVED_ASK)
    // 换了个高度：手还没离开的话，点不中这一句的按钮
    expect(raised()).toBe(!before)
    expect(go).not.toHaveBeenCalled()
    await reply(mine.unsaved.discard)
    expect(go).toHaveBeenCalledTimes(1)
    expect(files.get("release-check")).toBe(DISK)
  })

  it("同上，答了仍然保存：等存完，存上了就直接走，不再问", async () => {
    await saveRelease()
    await finish()
    const go = vi.fn()
    act(() => leaveWithGuard(go))
    let land = () => {}
    api.customSaveSkill.mockImplementationOnce(
      ({ id, content }: SaveParams) =>
        new Promise<void>((resolve) => {
          land = () => {
            files.set(id, content)
            resolve()
          }
        })
    )
    await reply(mine.saveAnyway)
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(go).not.toHaveBeenCalled()
    await act(async () => land())
    expect(go).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(files.get("release-check")).toBe("我写的")
  })

  /** 开着「新建技能」，也写了一半 */
  const writeNew = async () => {
    act(() => actions.create())
    const dialog = await screen.findByRole("dialog", { name: "新建技能" })
    await userEvent.type(
      within(dialog).getByRole("textbox", { name: "技能 ID" }),
      "half"
    )
  }

  it("正问着「新建技能」的，存的结果才到：答完那句再问这句", async () => {
    await saveRelease()
    await writeNew()
    act(() => leaveWithGuard(() => {}))
    asked("「新建技能」有没保存的改动")
    await finish()
    asked("「新建技能」有没保存的改动")
    await reply(mine.unsaved.stay)
    await waitFor(() => asked(CHANGED_ASK))
    await reply(mine.unsaved.stay)
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
  })

  it("倒过来，正问着「仍然保存」，要离开「新建技能」：也排在后面", async () => {
    await saveRelease()
    await writeNew()
    await finish()
    asked(CHANGED_ASK)
    const go = vi.fn()
    act(() => leaveWithGuard(go))
    asked(CHANGED_ASK)
    await reply(mine.unsaved.stay)
    await waitFor(() => asked("「新建技能」有没保存的改动"))
    await reply(mine.unsaved.discard)
    await waitFor(() => asked(UNSAVED_ASK))
    expect(go).not.toHaveBeenCalled()
    await reply(mine.unsaved.discard)
    expect(go).toHaveBeenCalledTimes(1)
  })

  it("正看着删除确认，存的结果才到：不盖上去", async () => {
    await saveRelease()
    const menu = await openMenu("library:notes", "notes")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "删除" }))
    await screen.findByRole("alertdialog")
    asked("删除「notes」")
    await finish()
    asked("删除「notes」")
    await reply("取消")
    await waitFor(() => asked(CHANGED_ASK))
  })

  it("倒过来，正问着「仍然保存」，删除确认也不盖上去", async () => {
    await saveRelease()
    act(() => actions.select())
    await userEvent.click(
      within(await row("library:notes")).getByRole("checkbox", {
        name: "选择 notes",
      })
    )
    await finish()
    asked(CHANGED_ASK)
    fireEvent.click(screen.getByRole("button", { name: "删除", hidden: true }))
    asked(CHANGED_ASK)
    await reply(mine.unsaved.stay)
    await waitFor(() => asked("删除「notes」"))
  })

  describe.each([
    ["删除", "删除「notes」", () => api.customDeleteSkills],
    ["禁用", "禁用 1 个技能", () => api.customApplyLinks],
  ])("「仍然保存」后面紧跟着%s确认", (button, title, sent) => {
    /** 正问着「仍然保存」，多选里又点了删除、禁用：确认排在后面 */
    async function confirmBehindAsk() {
      links.set("notes:claude_code", "linked_to_codeg")
      api.customDeleteSkills.mockResolvedValue([
        { id: "notes", ok: true, error: null },
      ])
      await saveRelease()
      act(() => actions.select())
      await userEvent.click(
        within(await row("library:notes")).getByRole("checkbox", {
          name: "选择 notes",
        })
      )
      // 让「仍然保存」出在中间：前面的测试可能刚答过一句，紧跟着的那句会挪高。
      // 先问一句不相干的，挪高的那句答完，下一句就在中间
      for (let high = false; !high; ) {
        act(() => leaveWithGuard(() => {}))
        high = raised()
        await reply(mine.unsaved.stay)
        await waitFor(() =>
          expect(screen.queryByRole("alertdialog")).toBeNull()
        )
      }
      await finish()
      asked(CHANGED_ASK)
      expect(raised()).toBe(false)
      fireEvent.click(
        screen.getByRole("button", { name: button, hidden: true })
      )
      asked(CHANGED_ASK)
    }
    const press = (name: string) =>
      fireEvent.click(screen.getByRole("button", { name }))

    it("换个高度出：手还在「仍然保存」那里，点不中这一句的按钮", async () => {
      await confirmBehindAsk()
      await reply(mine.saveAnyway)
      await waitFor(() => asked(title))
      expect(raised()).toBe(true)
      // 滑过去的话，画面卡住的那一会儿老地方还是这一句的按钮
      expect(screen.getByRole("alertdialog")).toHaveClass("transition-none")
      await reply("取消")
    })

    it("小屏上挪高了也还压着：同一个地方紧跟着再点不算，点别处马上算", async () => {
      await confirmBehindAsk()
      let now = performance.now() + 2_000
      vi.spyOn(performance, "now").mockImplementation(() => now)
      const tap = (name: string, clientX: number) =>
        fireEvent.click(screen.getByRole("button", { name }), {
          detail: 1,
          clientX,
          clientY: 180,
        })
      tap(mine.saveAnyway, 350)
      await waitFor(() => asked(title))
      now += 800
      tap(button, 350)
      tap("取消", 350)
      await act(async () => {})
      asked(title)
      expect(sent()).not.toHaveBeenCalled()
      tap(button, 250)
      await waitFor(() => expect(sent()).toHaveBeenCalledTimes(1))
    })

    it("头 0.3 秒不认点击：双击的第二下不算，看过了再点才算", async () => {
      await confirmBehindAsk()
      // 钟从这里起自己拨
      let now = performance.now() + 1_000
      vi.spyOn(performance, "now").mockImplementation(() => now)
      press(mine.saveAnyway)
      await waitFor(() => asked(title))
      now += 150
      press(button)
      await act(async () => {})
      expect(sent()).not.toHaveBeenCalled()
      // 「取消」也一样：点掉了就不知道问过什么
      press("取消")
      asked(title)
      now += 150
      press(button)
      await waitFor(() => expect(sent()).toHaveBeenCalledTimes(1))
    })
  })

  it("菜单里的「删除」慢慢点两下，确认的「删除」正好在底下：第二下不算", async () => {
    await mount()
    api.customDeleteSkills.mockResolvedValue([
      { id: "notes", ok: true, error: null },
    ])
    let now = performance.now()
    vi.spyOn(performance, "now").mockImplementation(() => now)
    const tap = (el: HTMLElement) =>
      fireEvent.click(el, { detail: 1, clientX: 200, clientY: 380 })
    const menu = await openMenu("library:notes", "notes")
    tap(within(menu).getByRole("menuitem", { name: "删除" }))
    await screen.findByRole("alertdialog")
    now += 500
    tap(screen.getByRole("button", { name: "删除" }))
    tap(screen.getByRole("button", { name: "取消" }))
    await act(async () => {})
    asked("删除「notes」")
    expect(api.customDeleteSkills).not.toHaveBeenCalled()
    now += 1_000
    tap(screen.getByRole("button", { name: "删除" }))
    await waitFor(() => expect(api.customDeleteSkills).toHaveBeenCalledTimes(1))
  })

  it("菜单里点出来的删除确认也一样：头 0.3 秒不认点击", async () => {
    await mount()
    api.customDeleteSkills.mockResolvedValue([
      { id: "notes", ok: true, error: null },
    ])
    // 钟从这里起自己拨
    let now = performance.now()
    vi.spyOn(performance, "now").mockImplementation(() => now)
    const menu = await openMenu("library:notes", "notes")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "删除" }))
    await screen.findByRole("alertdialog")
    asked("删除「notes」")
    now += 150
    fireEvent.click(screen.getByRole("button", { name: "删除" }))
    await act(async () => {})
    expect(api.customDeleteSkills).not.toHaveBeenCalled()
    now += 150
    fireEvent.click(screen.getByRole("button", { name: "删除" }))
    await waitFor(() => expect(api.customDeleteSkills).toHaveBeenCalledTimes(1))
  })

  it("没存上的话晚到：不写到后来打开的那个头上，它的「保存」也照常能用", async () => {
    await saveRelease()
    await switchTo("library:notes", "notes")
    const detail = await screen.findByTestId("my-skill-detail")
    await within(detail).findByText("笔记的原文")
    files.delete("release-check")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "笔记改了" } }
    )
    let finishNotes = () => {}
    api.customSaveSkill.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishNotes = resolve))
    )
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    const saving = within(detail).getByRole("button", { name: "保存" })
    expect(saving).toHaveAttribute("aria-disabled", "true")
    await finish()
    expect(within(detail).queryByRole("alert")).toBeNull()
    expect(saving).toHaveAttribute("aria-disabled", "true")
    // 还在存的是整页共用的一张表，不留给后面的测试
    await act(async () => finishNotes())
  })

  it("磁盘满了的回音晚到：写不到后来打开的那个的面板里", async () => {
    let refuse = () => {}
    api.customSaveSkill.mockReset().mockImplementationOnce(
      (save: SaveParams) =>
        new Promise((_, reject) => {
          sent.push(save)
          refuse = () => reject(new Error("No space left on device"))
        })
    )
    await saveRelease()
    await switchTo("library:notes", "notes")
    const detail = await screen.findByTestId("my-skill-detail")
    await within(detail).findByText("笔记的原文")
    await act(async () => refuse())
    expect(within(detail).queryByRole("alert")).toBeNull()
  })
})

describe("别的回音晚到", () => {
  const slow = <T,>() => {
    let resolve: (value: T) => void = () => {}
    let reject: (reason: Error) => void = () => {}
    const promise = new Promise<T>((done, failed) => {
      resolve = done
      reject = failed
    })
    return {
      promise,
      finish: (value: T) => act(async () => resolve(value)),
      fail: (reason: string) => act(async () => reject(new Error(reason))),
    }
  }

  it("内容没读出来的：改不了也存不了", async () => {
    api.customReadSkill.mockRejectedValue(new Error("Permission denied"))
    await mount()
    const menu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "编辑" }))
    const detail = await screen.findByTestId("my-skill-detail")
    await waitFor(() =>
      expect(within(detail).queryByRole("textbox")).toBeNull()
    )
    const save = within(detail).queryByRole("button", { name: "保存" })
    if (save) await userEvent.click(save)
    expect(api.customSaveSkill).not.toHaveBeenCalled()
  })

  it("删除晚到：后来打开的是别的就不关它", async () => {
    await mount()
    await openRow(LIBRARY_KEY, "发版检查")
    const deleted = slow<{ id: string; ok: boolean; error: null }[]>()
    api.customDeleteSkills.mockReturnValue(deleted.promise)
    const menu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "删除" }))
    const ask = await screen.findByRole("alertdialog")
    await userEvent.click(within(ask).getByRole("button", { name: "删除" }))
    fireEvent.click(
      within(await row(OWN_KEY)).getByRole("button", {
        name: "pdf-notes",
        hidden: true,
      })
    )
    library = library.filter((s) => s.id !== "release-check")
    await deleted.finish([{ id: "release-check", ok: true, error: null }])
    await waitFor(() => expect(rows()).not.toContain(LIBRARY_KEY))
    expect(await screen.findByText("pdf-notes 的正文")).toBeTruthy()
  })

  it("从磁盘导入的这会儿自己打开了一个：导好了不把人拉走", async () => {
    await mount()
    const imported = slow<CustomSkillItem>()
    api.customImportSkill.mockReturnValue(imported.promise)
    act(() => actions.importFromDisk())
    await userEvent.click(
      await screen.findByRole("button", { name: "选这个目录" })
    )
    await openRow(OWN_KEY, "pdf-notes")
    library = [...library, custom("checklist")]
    files.set("checklist", "核对表")
    await imported.finish(custom("checklist"))
    await row("library:checklist")
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))))
    expect(screen.getByText("pdf-notes 的正文")).toBeTruthy()
  })

  it("从磁盘导入的这会儿切走标签再回来：导好了，回来看到的这个列表也重读", async () => {
    await mount()
    const imported = slow<CustomSkillItem>()
    api.customImportSkill.mockReturnValue(imported.promise)
    act(() => actions.importFromDisk())
    await userEvent.click(
      await screen.findByRole("button", { name: "选这个目录" })
    )
    cleanup()
    await mount()
    library = [...library, custom("checklist")]
    await imported.finish(custom("checklist"))
    await row("library:checklist")
  })

  /** pdf-notes 写到一半，又从磁盘导入一个，还没导好 */
  async function importingWhileWriting() {
    await mount()
    const detail = await openRow(OWN_KEY, "pdf-notes")
    await within(detail).findByText("pdf-notes 的正文")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "刚写的" } }
    )
    const imported = slow<CustomSkillItem>()
    api.customImportSkill.mockReturnValue(imported.promise)
    act(() => actions.importFromDisk())
    await userEvent.click(
      await screen.findByRole("button", { name: "选这个目录" })
    )
    library = [...library, custom("checklist")]
    files.set("checklist", "核对表")
    return { detail, imported }
  }
  /** 要跳过去的都跳完了 */
  const settle = () =>
    act(() => new Promise((resolve) => setTimeout(resolve, 100)))

  it("从磁盘导入的这会儿正问着「重置」：不换掉它，重置完了直接过去", async () => {
    const { detail, imported } = await importingWhileWriting()
    await userEvent.click(within(detail).getByRole("button", { name: "重置" }))
    await imported.finish(custom("checklist"))
    await row("library:checklist")
    await settle()
    const reread = slow<unknown>()
    api.acpReadAgentSkill.mockReturnValue(reread.promise)
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "重置",
      })
    )
    await settle()
    expect(screen.queryByRole("alertdialog")).toBeNull()
    await reread.finish({
      skill: item("/home/u/.claude/skills/pdf-notes"),
      content: "pdf-notes 的正文",
    })
    expect(await screen.findByText("核对表")).toBeTruthy()
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("从磁盘导入的这会儿正问着要不要离开：答应了去的是人要去的地方", async () => {
    const { imported } = await importingWhileWriting()
    const go = vi.fn()
    act(() => leaveWithGuard(go))
    await imported.finish(custom("checklist"))
    await row("library:checklist")
    await settle()
    await userEvent.click(
      screen.getByRole("button", { name: mine.unsaved.discard })
    )
    expect(go).toHaveBeenCalledTimes(1)
  })

  /** 智能体目录里的 pdf-notes 改了、点了保存，还没回来 */
  async function savingOwn() {
    await mount()
    const detail = await openRow(OWN_KEY, "pdf-notes")
    await within(detail).findByText("pdf-notes 的正文")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "刚写的" } }
    )
    const saved = slow<AgentSkillItem>()
    api.acpSaveAgentSkill.mockReturnValue(saved.promise)
    await userEvent.click(within(detail).getByRole("button", { name: "保存" }))
    return {
      finish: () => saved.finish(item("/home/u/.claude/skills/pdf-notes")),
      fail: saved.fail,
    }
  }
  const choose = async (name: string) =>
    userEvent.click(
      within(await openMenu(OWN_KEY, "pdf-notes")).getByRole("menuitem", {
        name,
      })
    )

  it("还在存就点「给其他智能体也用」：说一声，存完再分享；多点几下也只分享一次", async () => {
    const saving = await savingOwn()
    const shared = slow<CustomSkillItem>()
    api.customImportSkill.mockReturnValue(shared.promise)
    await choose(mine.share)
    const notice = await screen.findByTestId("skill-notice")
    expect(notice).toHaveTextContent("还在保存，存完就分享pdf-notes")
    expect(notice).toHaveAttribute("role", "status")
    // 提示关掉了又点：再说一声，不重复发
    await userEvent.click(within(notice).getByRole("button", { name: "关闭" }))
    await choose(mine.share)
    expect(await screen.findByTestId("skill-notice")).toHaveTextContent(
      "还在保存"
    )
    expect(api.customImportSkill).not.toHaveBeenCalled()

    // 存完就收起来，不等后面的
    await saving.finish()
    expect(screen.queryByTestId("skill-notice")).toBeNull()
    await shared.finish(custom("pdf-notes"))
    expect(api.customImportSkill).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["磁盘满了", "No space left on device"],
    ["别处改过了", "this skill was changed since it was opened: /x"],
  ])("等着分享的那次没存成（%s）：不分享，说明白", async (_, reason) => {
    const saving = await savingOwn()
    await choose(mine.share)
    await saving.fail(reason)
    const notice = await screen.findByTestId("skill-notice")
    expect(notice).toHaveTextContent("没存上，没有分享pdf-notes")
    expect(notice).toHaveAttribute("role", "alert")
    expect(api.customImportSkill).not.toHaveBeenCalled()
  })

  it("没存成以后再点分享：照常分享磁盘上的那份", async () => {
    const saving = await savingOwn()
    await choose(mine.share)
    await saving.fail("No space left on device")
    api.customImportSkill.mockResolvedValue(custom("pdf-notes"))
    await choose(mine.share)
    await waitFor(() => expect(api.customImportSkill).toHaveBeenCalledTimes(1))
  })

  it("「没有分享」那句：别的分享成了、别的开关拨了都不收它，要手动关；再分享它自己才换掉", async () => {
    own[0].skills.push(item("/home/u/.claude/skills/draft"))
    const saving = await savingOwn()
    await choose(mine.share)
    await saving.fail("No space left on device")
    const LINE = "没存上，没有分享pdf-notes"
    const lines = () =>
      screen.queryAllByTestId("skill-notice").map((el) => el.textContent)
    expect(lines()).toEqual([LINE])

    api.customImportSkill.mockResolvedValue(custom("draft"))
    const menu = await openMenu("path:/home/u/.claude/skills/draft", "draft")
    await userEvent.click(
      within(menu).getByRole("menuitem", { name: mine.share })
    )
    await waitFor(() => expect(api.customApplyLinks).toHaveBeenCalledTimes(1))
    await userEvent.click(
      within(await row(LIBRARY_KEY)).getAllByRole("checkbox")[0]
    )
    await waitFor(() => expect(api.customApplyLinks).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(lines()).toEqual([LINE])

    await userEvent.click(
      within(screen.getByTestId("skill-notice")).getByRole("button", {
        name: "关闭",
      })
    )
    expect(lines()).toEqual([])
  })

  it("「没有分享」那句：再分享它自己就收走", async () => {
    const saving = await savingOwn()
    await choose(mine.share)
    await saving.fail("No space left on device")
    await screen.findByText("没存上，没有分享")
    api.customImportSkill.mockResolvedValue(custom("pdf-notes"))
    await choose(mine.share)
    await waitFor(() => expect(api.customApplyLinks).toHaveBeenCalledTimes(1))
    expect(screen.queryByText("没存上，没有分享")).toBeNull()
  })

  it("等着分享的时候别的开关报了错：存完、分享完都不把那句收走", async () => {
    const saving = await savingOwn()
    await choose(mine.share)
    api.customApplyLinks.mockRejectedValueOnce(new Error("boom"))
    await userEvent.click(
      within(await row(LIBRARY_KEY)).getAllByRole("checkbox")[0]
    )
    await screen.findByText(/boom/)
    api.customImportSkill.mockResolvedValue(custom("pdf-notes"))
    await saving.finish()
    await waitFor(() => expect(api.customApplyLinks).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(screen.getByTestId("skill-notice")).toHaveTextContent("boom")
  })

  it("等着分享的时候切走标签再回来：还记得，再点也不重复发", async () => {
    const saving = await savingOwn()
    await choose(mine.share)
    cleanup()
    await mount()
    api.customImportSkill.mockResolvedValue(custom("pdf-notes"))
    await choose(mine.share)
    await saving.finish()
    await waitFor(() => expect(api.customImportSkill).toHaveBeenCalled())
    await act(async () => {})
    expect(api.customImportSkill).toHaveBeenCalledTimes(1)
  })

  it("等着分享的时候切走标签再回来：分享成了，回来看到的这个列表也重读", async () => {
    const saving = await savingOwn()
    await choose(mine.share)
    cleanup()
    await mount()
    api.customImportSkill.mockImplementation(async () => {
      const shared = custom("pdf-notes")
      library = [...library, shared]
      return shared
    })
    await saving.finish()
    await waitFor(() => expect(api.customImportSkill).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(rows()).toContain("library:pdf-notes"))
  })

  it("分享的时候切走标签再回来，那一份却没了：回来看到的这个列表也重读", async () => {
    await mount()
    const shared = slow<CustomSkillItem>()
    api.customImportSkill.mockReturnValue(shared.promise)
    await choose(mine.share)
    cleanup()
    await mount()
    await row(OWN_KEY)
    own = own.map((place) =>
      place.agent_type === "claude_code" ? { ...place, skills: [] } : place
    )
    await shared.fail("this skill is no longer there: /x")
    await waitFor(() => expect(rows()).not.toContain(OWN_KEY))
  })

  describe("复制等着，存的结果是「别处改过」", () => {
    async function copyWaiting() {
      const saving = await savingOwn()
      await choose("复制一份")
      const dialog = await screen.findByRole("dialog")
      files.set("pdf-notes-copy", "复制出来的正文")
      api.customImportSkill.mockImplementation(async () => {
        const copied = custom("pdf-notes-copy")
        library = [...library, copied]
        return copied
      })
      await userEvent.click(
        within(dialog).getByRole("button", { name: "复制" })
      )
      await saving.fail("this skill was changed since it was opened: /x")
      // 复制好了，要跳过去的都跳完了
      await row("library:pdf-notes-copy")
      await settle()
      const ask = screen.getByRole("alertdialog")
      expect(ask).toHaveTextContent("「pdf-notes」在别处改过了")
      return ask
    }
    const detail = () => screen.getByTestId("my-skill-detail")

    it("问着的那句不换掉；答了仍然保存，存上再跳过去", async () => {
      const ask = await copyWaiting()
      api.acpSaveAgentSkill.mockResolvedValue(
        item("/home/u/.claude/skills/pdf-notes")
      )
      await userEvent.click(
        within(ask).getByRole("button", { name: mine.saveAnyway })
      )
      await waitFor(() => expect(detail()).toHaveTextContent("复制出来的正文"))
      expect(screen.queryByRole("alertdialog")).toBeNull()
      expect(api.acpSaveAgentSkill.mock.lastCall![0].content).toBe("刚写的")
    })

    it("答了继续编辑：再问要不要离开，字还在", async () => {
      const ask = await copyWaiting()
      const before = ask.hasAttribute("data-raised")
      await userEvent.click(
        within(ask).getByRole("button", { name: mine.unsaved.stay })
      )
      await waitFor(() =>
        expect(screen.getByRole("alertdialog")).toHaveTextContent(
          "「pdf-notes」有没保存的改动"
        )
      )
      expect(screen.getByRole("alertdialog").hasAttribute("data-raised")).toBe(
        !before
      )
      await userEvent.click(
        screen.getByRole("button", { name: mine.unsaved.stay })
      )
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
      expect(
        within(detail()).getByRole("textbox", { name: "SKILL.md" })
      ).toHaveValue("刚写的")
    })

    it("问着的时候按了浏览器后退，复制才好：答应离开，去的是后退的地方", async () => {
      const saving = await savingOwn()
      await choose("复制一份")
      const dialog = await screen.findByRole("dialog")
      const copied = slow<CustomSkillItem>()
      api.customImportSkill.mockReturnValue(copied.promise)
      await userEvent.click(
        within(dialog).getByRole("button", { name: "复制" })
      )
      await saving.fail("this skill was changed since it was opened: /x")
      const asked = (text: string) =>
        expect(screen.getByRole("alertdialog")).toHaveTextContent(text)
      await waitFor(() => asked("「pdf-notes」在别处改过了"))
      const go = vi.fn()
      act(() => leaveWithGuard(go))
      files.set("pdf-notes-copy", "复制出来的正文")
      library = [...library, custom("pdf-notes-copy")]
      await copied.finish(custom("pdf-notes-copy"))
      await row("library:pdf-notes-copy")
      await settle()
      asked("「pdf-notes」在别处改过了")
      await userEvent.click(
        screen.getByRole("button", { name: mine.unsaved.stay })
      )
      await waitFor(() => asked("「pdf-notes」有没保存的改动"))
      expect(go).not.toHaveBeenCalled()
      await userEvent.click(
        screen.getByRole("button", { name: mine.unsaved.discard })
      )
      expect(go).toHaveBeenCalledTimes(1)
    })
  })

  const copyOwn = async () => {
    await choose("复制一份")
    const dialog = await screen.findByRole("dialog")
    api.customImportSkill.mockResolvedValue(custom("pdf-notes-copy"))
    await userEvent.click(within(dialog).getByRole("button", { name: "复制" }))
  }
  const importOwn = async () => {
    api.acpListAgentSkills.mockResolvedValue({
      supported: true,
      message: null,
      locations: [],
      skills: [item("/home/u/.claude/skills/pdf-notes")],
    })
    api.customImportFromAgent.mockResolvedValue([])
    act(() => actions.importFromAgent())
    await userEvent.click(
      await screen.findByRole("button", { name: "导入所选（1）" })
    )
  }
  describe.each([
    ["复制一份", copyOwn, () => api.customImportSkill],
    ["从智能体导入", importOwn, () => api.customImportFromAgent],
  ])("还在存就「%s」", (_, start, sent) => {
    it("等存完再读", async () => {
      const saving = await savingOwn()
      await start()
      await act(async () => {})
      expect(sent()).not.toHaveBeenCalled()
      await saving.finish()
      await waitFor(() => expect(sent()).toHaveBeenCalledTimes(1))
    })

    it("等的时候取消了：就不做了", async () => {
      const saving = await savingOwn()
      await start()
      await userEvent.click(screen.getByRole("button", { name: "取消" }))
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
      await saving.finish()
      expect(sent()).not.toHaveBeenCalled()
    })
  })

  it("等的时候锁住：复制的名字、导入的勾选和智能体都改不了", async () => {
    const saving = await savingOwn()
    await copyOwn()
    const box = screen.getByRole("textbox", { name: mine.newName })
    await userEvent.type(box, "-2")
    expect(box).toHaveValue("pdf-notes-copy")
    await userEvent.click(screen.getByRole("button", { name: "取消" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

    await importOwn()
    const dialog = screen.getByRole("dialog")
    for (const tick of within(dialog).getAllByRole("checkbox")) {
      expect(tick).toBeDisabled()
      expect(tick).toBeChecked()
    }
    expect(within(dialog).getByRole("combobox")).toBeDisabled()
    // 没成就放开，能改了再来
    api.customImportFromAgent.mockRejectedValueOnce(new Error("offline"))
    await saving.finish()
    await within(dialog).findByRole("alert")
    expect(within(dialog).getByRole("combobox")).toBeEnabled()
  })

  it("从智能体导入：别的还在存，不用等", async () => {
    const saving = await savingOwn()
    api.acpListAgentSkills.mockResolvedValue({
      supported: true,
      message: null,
      locations: [],
      skills: [item("/home/u/.claude/skills/other")],
    })
    api.customImportFromAgent.mockResolvedValue([])
    act(() => actions.importFromAgent())
    await userEvent.click(
      await screen.findByRole("button", { name: "导入所选（1）" })
    )
    await waitFor(() =>
      expect(api.customImportFromAgent).toHaveBeenCalledTimes(1)
    )
    await saving.finish()
  })

  it("给其他智能体用没成：写上是哪一个", async () => {
    await mount()
    api.customImportSkill.mockRejectedValue(new Error("Permission denied"))
    const menu = await openMenu(OWN_KEY, "pdf-notes")
    await userEvent.click(
      within(menu).getByRole("menuitem", { name: "给其他智能体也用" })
    )
    expect(await screen.findByTestId("skill-notice")).toHaveTextContent(
      "没有权限写入：pdf-notes"
    )
  })

  it.each(["新建", "复制", "导入"] as const)(
    "没等%s好就关掉、又开了一个：后开的不被关掉，也不跳走",
    async (which) => {
      const made = slow<unknown>()
      const lands = async () => {
        library = [...library, custom("late")]
        files.set("late", "晚到的")
        await made.finish(
          which === "导入"
            ? [
                {
                  id: "late",
                  name: "late",
                  ok: true,
                  skipped: false,
                  error: null,
                },
              ]
            : custom("late")
        )
        await row("library:late")
        await act(
          () => new Promise((r) => requestAnimationFrame(() => r(null)))
        )
      }
      const at = {
        新建: { title: "新建技能", go: "创建" },
        复制: { title: "复制「发版检查」", go: "复制" },
        导入: { title: "从智能体导入", go: "导入所选（1）" },
      }[which]
      const start = async () => {
        if (which === "新建") act(() => actions.create())
        else if (which === "导入") act(() => actions.importFromAgent())
        else {
          const menu = await openMenu(LIBRARY_KEY, "发版检查")
          await userEvent.click(
            within(menu).getByRole("menuitem", { name: "复制一份" })
          )
        }
        return screen.findByRole("dialog", { name: at.title })
      }
      api.customCreateSkill.mockReturnValue(made.promise)
      api.customDuplicateSkill.mockReturnValue(made.promise)
      api.customImportFromAgent.mockReturnValue(made.promise)
      api.acpListAgentSkills.mockResolvedValue({
        supported: true,
        message: null,
        locations: [],
        skills: [item("/s/late")],
      })
      await mount()
      await row(FOLDER_KEY)
      const first = await start()
      if (which === "新建") {
        await userEvent.type(
          within(first).getByRole("textbox", { name: "技能 ID" }),
          "late"
        )
      }
      await userEvent.click(
        await within(first).findByRole("button", { name: at.go })
      )
      await userEvent.keyboard("{Escape}")
      if (which === "新建") {
        await userEvent.click(
          await screen.findByRole("button", { name: mine.unsaved.discard })
        )
      }
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
      const second = await start()
      await lands()
      expect(second).toBeInTheDocument()
      expect(screen.queryByTestId("my-skill-detail")).toBeNull()
    }
  )
})

describe("新建", () => {
  async function openNew() {
    await mount()
    await row(FOLDER_KEY)
    act(() => actions.create())
    return screen.findByRole("dialog", { name: "新建技能" })
  }
  const typeId = (dialog: HTMLElement, id: string) =>
    userEvent.type(within(dialog).getByRole("textbox", { name: "技能 ID" }), id)
  const create = (dialog: HTMLElement) =>
    userEvent.click(within(dialog).getByRole("button", { name: "创建" }))
  async function choose(dialog: HTMLElement, label: string, option: RegExp) {
    await userEvent.click(within(dialog).getByRole("combobox", { name: label }))
    await userEvent.click(await screen.findByRole("option", { name: option }))
  }

  it("全局的：写进中央目录，给勾着的智能体开上（默认在用的都勾着），然后打开来编辑", async () => {
    const dialog = await openNew()
    await typeId(dialog, "my-flow")
    expect(
      await within(dialog).findByTestId("new-skill-path")
    ).toHaveTextContent(`${LIB}/my-flow/SKILL.md`)
    expect(
      within(dialog).getByRole("checkbox", { name: "Claude Code" })
    ).toBeChecked()
    await userEvent.click(
      within(dialog).getByRole("checkbox", { name: "Codex" })
    )
    await create(dialog)
    const sent = api.customCreateSkill.mock.calls[0][0]
    expect(sent.id).toBe("my-flow")
    // 没动过的模板跟着填的名字走，列表里才不会都叫 my-skill
    expect(sent.content).toContain("name: my-flow")
    expect(api.customApplyLinks).toHaveBeenCalledWith([
      { expertId: "my-flow", agentType: "claude_code", enable: true },
    ])
    const detail = await screen.findByTestId("my-skill-detail")
    expect(
      await within(detail).findByRole("textbox", { name: "SKILL.md" })
    ).toBeTruthy()
  })

  it("放进文件夹的：选智能体，写进它在那个文件夹里的目录", async () => {
    const dialog = await openNew()
    await choose(dialog, "放在", /^app/)
    await choose(dialog, "用于", /Codex/)
    await typeId(dialog, "notes")
    expect(
      await within(dialog).findByTestId("new-skill-path")
    ).toHaveTextContent("/work/app/.agents/skills/notes/SKILL.md")
    api.acpCreateAgentSkill.mockResolvedValue(
      item("/work/app/.agents/skills/notes", { scope: "project" })
    )
    await create(dialog)
    expect(api.acpCreateAgentSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        agentType: "codex",
        scope: "project",
        skillId: "notes",
        workspacePath: "/work/app",
        layout: "skill_directory",
      })
    )
    expect(api.customCreateSkill).not.toHaveBeenCalled()
  })

  it("pi 写单个 .md，路径预览写的就是那个文件", async () => {
    api.acpListAgents.mockResolvedValue([agent("codex"), agent("pi")])
    const dialog = await openNew()
    await choose(dialog, "放在", /^app/)
    await choose(dialog, "用于", /Pi/)
    await typeId(dialog, "notes")
    expect(
      await within(dialog).findByTestId("new-skill-path")
    ).toHaveTextContent("/work/app/.agents/skills/notes.md")
  })

  it("那个智能体不从文件夹里读技能：说清楚，不能创建", async () => {
    api.acpListAgentSkills.mockResolvedValue({
      supported: true,
      message: null,
      locations: [],
      skills: [],
    })
    const dialog = await openNew()
    await choose(dialog, "放在", /^app/)
    await typeId(dialog, "notes")
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Claude Code 不从文件夹里读技能"
    )
    expect(within(dialog).getByRole("button", { name: "创建" })).toBeDisabled()
  })

  it("Windows 的路径用它自己的分隔符", async () => {
    api.expertsOpenCentralDir.mockResolvedValue("C:\\Agent Home\\skills")
    const dialog = await openNew()
    await typeId(dialog, "new-skill")
    expect(
      await within(dialog).findByTestId("new-skill-path")
    ).toHaveTextContent("C:\\Agent Home\\skills\\new-skill\\SKILL.md")
  })

  it("同名：写明已经有了，不覆盖，写的内容还在", async () => {
    const dialog = await openNew()
    await typeId(dialog, "release-check")
    const content = within(dialog).getByRole("textbox", { name: "SKILL.md" })
    fireEvent.change(content, { target: { value: "写好的内容" } })
    await create(dialog)
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "已经有一个用这个 ID 的技能"
    )
    expect(content).toHaveValue("写好的内容")
    expect(files.get("release-check")).toContain("清单")
  })

  it("写了一半点取消：先问；什么都没填的直接关", async () => {
    const dialog = await openNew()
    await typeId(dialog, "half")
    await userEvent.click(within(dialog).getByRole("button", { name: "取消" }))
    await userEvent.click(
      await screen.findByRole("button", { name: mine.unsaved.stay })
    )
    expect(
      within(dialog).getByRole("textbox", { name: "技能 ID" })
    ).toHaveValue("half")
    await userEvent.clear(
      within(dialog).getByRole("textbox", { name: "技能 ID" })
    )
    await userEvent.click(within(dialog).getByRole("button", { name: "取消" }))
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "新建技能" })).toBeNull()
    )
  })

  it("写了一半点浏览器后退、切标签、关网页窗口：都先问；什么都没填的不问", async () => {
    const navigation = Object.assign(new EventTarget(), { traverseTo: vi.fn() })
    vi.stubGlobal("navigation", navigation)
    const back = () => {
      const event = Object.assign(new Event("navigate", { cancelable: true }), {
        navigationType: "traverse",
        destination: { key: "before" },
      })
      act(() => void navigation.dispatchEvent(event))
      return event.defaultPrevented
    }
    const closing = () => {
      const event = new Event("beforeunload", { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    try {
      const dialog = await openNew()
      expect([back(), closing()]).toEqual([false, false])
      await typeId(dialog, "half")
      expect(closing()).toBe(true)
      expect(back()).toBe(true)
      await userEvent.click(
        await screen.findByRole("button", { name: mine.unsaved.stay })
      )
      expect(navigation.traverseTo).not.toHaveBeenCalled()
      expect(
        within(dialog).getByRole("textbox", { name: "技能 ID" })
      ).toHaveValue("half")

      const go = vi.fn()
      act(() => leaveWithGuard(go))
      expect(go).not.toHaveBeenCalled()
      await userEvent.click(
        await screen.findByRole("button", { name: mine.unsaved.discard })
      )
      expect(go).toHaveBeenCalledTimes(1)
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "新建技能" })).toBeNull()
      )
      expect([back(), closing()]).toEqual([false, false])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("编辑框里也有没保存的：对话框和编辑框各问一次，都答应了才走", async () => {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "没存的字" } }
    )
    act(() => actions.create())
    await typeId(
      await screen.findByRole("dialog", { name: "新建技能" }),
      "half"
    )
    const go = vi.fn()
    act(() => leaveWithGuard(go))
    for (const [left, name] of ["新建技能", "发版检查"].entries()) {
      const ask = await screen.findByRole("alertdialog")
      expect(ask).toHaveTextContent(`「${name}」有没保存的改动`)
      expect(go).not.toHaveBeenCalled()
      await userEvent.click(
        within(ask).getByRole("button", { name: mine.unsaved.discard })
      )
      await waitFor(() => expect(go).toHaveBeenCalledTimes(left))
    }
  })
})

describe("导入", () => {
  it("从磁盘：选一个目录，导进来就打开", async () => {
    await mount()
    api.customImportSkill.mockImplementation(async () => {
      const imported = custom("checklist")
      files.set("checklist", "核对表")
      library = [...library, imported]
      return imported
    })
    act(() => actions.importFromDisk())
    await userEvent.click(
      await screen.findByRole("button", { name: "选这个目录" })
    )
    expect(api.customImportSkill).toHaveBeenCalledWith({
      sourcePath: "/srv/picked/checklist",
    })
    expect(await screen.findByText("核对表")).toBeTruthy()
  })

  async function openImport() {
    api.acpListAgentSkills.mockImplementation(async () => ({
      supported: true,
      message: null,
      locations: [],
      skills: [
        // CoTeam 自己放进去的：内置的、界面那个
        item("/s/ui-render"),
        item("/s/test-driven-development"),
        item("/s/release-check"),
        item("/s/my-notes"),
        item("/s/my-draft"),
        item("/s/in-folder", { scope: "project" }),
      ],
    }))
    await mount()
    await row(FOLDER_KEY)
    act(() => actions.importFromAgent())
    const dialog = await screen.findByRole("dialog", { name: "从智能体导入" })
    await within(dialog).findByRole("checkbox", { name: /my-notes/ })
    return dialog
  }

  it("从智能体：内置的不列，已经有的置灰，其余先都勾上", async () => {
    const dialog = await openImport()
    expect(within(dialog).queryByText("ui-render")).toBeNull()
    expect(within(dialog).queryByText("test-driven-development")).toBeNull()
    expect(within(dialog).queryByText("in-folder")).toBeNull()
    expect(
      within(dialog).getByRole("checkbox", { name: /release-check/ })
    ).toBeDisabled()
    await userEvent.click(
      within(dialog).getByRole("checkbox", { name: /my-draft/ })
    )
    api.customImportFromAgent.mockResolvedValue([
      {
        id: "my-notes",
        name: "my-notes",
        ok: true,
        skipped: false,
        error: null,
      },
    ])
    await userEvent.click(
      within(dialog).getByRole("button", { name: "导入所选（1）" })
    )
    expect(api.customImportFromAgent).toHaveBeenCalledWith({
      agentType: "claude_code",
      ids: ["my-notes"],
    })
    expect(await screen.findByTestId("skill-notice")).toHaveTextContent(
      "已导入 1 个技能"
    )
  })

  it("从智能体：换到别的、没读完又换回来，照样先都勾上", async () => {
    const dialog = await openImport()
    const pick = async (option: string) => {
      await userEvent.click(within(dialog).getByRole("combobox"))
      await userEvent.click(await screen.findByRole("option", { name: option }))
    }
    api.acpListAgentSkills.mockImplementationOnce(() => new Promise(() => {}))
    await pick("Codex")
    expect(within(dialog).queryByRole("checkbox")).toBeNull()
    await pick("Claude Code")
    expect(
      await within(dialog).findByRole("checkbox", { name: /my-draft/ })
    ).toBeChecked()
  })

  it("从智能体：取消了的勾，列表重读以后不会自己勾回去", async () => {
    const dialog = await openImport()
    const draft = () =>
      within(dialog).getByRole("checkbox", { name: /my-draft/ })
    await userEvent.click(draft())
    const reads = api.acpListAgentSkills.mock.calls.length
    act(() => actions.refresh())
    await waitFor(() =>
      expect(api.acpListAgentSkills.mock.calls.length).toBeGreaterThan(reads)
    )
    await act(async () => {})
    expect(draft()).not.toBeChecked()
    expect(
      within(dialog).getByRole("checkbox", { name: /my-notes/ })
    ).toBeChecked()
  })

  it("界面那一套问不出来，别的内置照样不列", async () => {
    api.generativeUiSkillInfo.mockRejectedValue(new Error("offline"))
    const dialog = await openImport()
    expect(within(dialog).queryByText("test-driven-development")).toBeNull()
  })

  it("有的没导进来：按个数说，写上原因，不一样的都写", async () => {
    const dialog = await openImport()
    api.customImportFromAgent.mockResolvedValue([
      {
        id: "my-notes",
        name: "my-notes",
        ok: true,
        skipped: false,
        error: null,
      },
      {
        id: "my-draft",
        name: "my-draft",
        ok: false,
        skipped: false,
        error: "io error: Permission denied (os error 13)",
      },
      {
        id: "my-plan",
        name: "my-plan",
        ok: false,
        skipped: false,
        error: "io error: No space left on device (os error 28)",
      },
    ])
    await userEvent.click(
      within(dialog).getByRole("button", { name: "导入所选（2）" })
    )
    const notice = await screen.findByTestId("skill-notice")
    expect(notice).toHaveTextContent("已导入 1 个，2 个没成功")
    expect(notice).toHaveTextContent("没有权限写入")
    expect(notice).toHaveTextContent("磁盘满了")
  })
})

describe("行里的「⋯」和右键菜单", () => {
  it("两处是同样的几项", async () => {
    await mount()
    const labels = menuLabels(await openMenu(OWN_KEY, "pdf-notes"))
    expect(labels).toEqual([
      "编辑",
      "给其他智能体也用",
      "复制一份",
      "在新窗口打开",
      "删除",
    ])
    await userEvent.keyboard("{Escape}")
    fireEvent.contextMenu(
      within(await row(OWN_KEY)).getByRole("button", { name: "pdf-notes" })
    )
    expect(menuLabels(await screen.findByRole("menu"))).toEqual(labels)
  })

  it("在新窗口打开：打开技能自己的目录", async () => {
    await mount()
    api.openFolder.mockResolvedValue(undefined)
    const menu = await openMenu(OWN_KEY, "pdf-notes")
    await userEvent.click(
      within(menu).getByRole("menuitem", { name: "在新窗口打开" })
    )
    expect(api.openFolder).toHaveBeenCalledWith(
      "/home/u/.claude/skills/pdf-notes"
    )
  })

  it("带名字的标题在哪儿都能折行：名字很长又不断开的，不把弹窗撑宽、按钮顶出屏", async () => {
    // jsdom 不排版，这里只认写法，按钮在不在屏幕里在真页面上量
    await mount()
    const copyMenu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(
      within(copyMenu).getByRole("menuitem", { name: "复制一份" })
    )
    const dialog = await screen.findByRole("dialog", {
      name: "复制「发版检查」",
    })
    expect(within(dialog).getByRole("heading")).toHaveClass("wrap-anywhere")
    await userEvent.click(within(dialog).getByRole("button", { name: "取消" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

    const menu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "删除" }))
    const confirm = await screen.findByRole("alertdialog", {
      name: "删除「发版检查」？",
    })
    expect(within(confirm).getByRole("heading")).toHaveClass("wrap-anywhere")
  })

  it("复制一份：起新名字，开头的 name 也换掉，然后打开来改", async () => {
    await mount()
    api.customDuplicateSkill.mockImplementation(
      async ({ newId }: { newId: string }) => {
        files.set(newId, files.get("release-check")!)
        library = [...library, custom(newId)]
        return custom(newId)
      }
    )
    const menu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(
      within(menu).getByRole("menuitem", { name: "复制一份" })
    )
    const dialog = await screen.findByRole("dialog", {
      name: "复制「发版检查」",
    })
    await userEvent.click(within(dialog).getByRole("button", { name: "复制" }))
    expect(api.customDuplicateSkill).toHaveBeenCalledWith({
      sourceId: "release-check",
      newId: "release-check-copy",
    })
    await waitFor(() =>
      expect(files.get("release-check-copy")).toContain(
        "name: release-check-copy"
      )
    )
    expect(files.get("release-check")).toContain("name: 发版检查")
    await row("library:release-check-copy")
    expect(
      await screen.findByRole("textbox", { name: "SKILL.md" })
    ).toBeTruthy()
  })

  it("给其他智能体也用：放一份到中央目录，给在用的其他智能体开上", async () => {
    await mount()
    api.customImportSkill.mockResolvedValue(custom("pdf-notes"))
    const menu = await openMenu(OWN_KEY, "pdf-notes")
    await userEvent.click(
      within(menu).getByRole("menuitem", { name: "给其他智能体也用" })
    )
    expect(api.customImportSkill).toHaveBeenCalledWith({
      sourcePath: "/home/u/.claude/skills/pdf-notes",
      id: "pdf-notes",
    })
    await waitFor(() =>
      expect(api.customApplyLinks).toHaveBeenCalledWith([
        { expertId: "pdf-notes", agentType: "codex", enable: true },
      ])
    )
  })

  it("删除中央目录里的：先确认，说会从智能体里一起拿掉", async () => {
    await mount()
    api.customDeleteSkills.mockImplementation(async (ids: string[]) => {
      library = library.filter((s) => !ids.includes(s.id))
      return ids.map((id) => ({ id, ok: true, error: null }))
    })
    const menu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "删除" }))
    const ask = await screen.findByRole("alertdialog")
    expect(ask).toHaveTextContent("删除「发版检查」？")
    expect(api.customDeleteSkills).not.toHaveBeenCalled()
    await userEvent.click(within(ask).getByRole("button", { name: "删除" }))
    expect(api.customDeleteSkills).toHaveBeenCalledWith(["release-check"])
    await waitFor(() => expect(rows()).not.toContain(LIBRARY_KEY))
  })

  it("删除智能体目录里的：写明删哪几处；有链接指过去的先拿掉链接", async () => {
    own[1].skills.push(
      item("/home/u/.codex/skills/pdf-notes", {
        link_target: "/home/u/.claude/skills/pdf-notes",
      })
    )
    await mount()
    const menu = await openMenu(OWN_KEY, "pdf-notes")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "删除" }))
    const ask = await screen.findByRole("alertdialog")
    expect(ask).toHaveTextContent("/home/u/.claude/skills/pdf-notes")
    expect(ask).toHaveTextContent("/home/u/.codex/skills/pdf-notes")
    api.acpDeleteAgentSkill.mockResolvedValue(undefined)
    await userEvent.click(within(ask).getByRole("button", { name: "删除" }))
    await waitFor(() =>
      expect(
        api.acpDeleteAgentSkill.mock.calls.map(([p]) => [
          p.agentType,
          p.expect.path,
        ])
      ).toEqual([
        ["codex", "/home/u/.codex/skills/pdf-notes"],
        ["claude_code", "/home/u/.claude/skills/pdf-notes"],
      ])
    )
  })

  it("几个智能体共用一个目录的：只删一次", async () => {
    own[1].skills.push(item("/home/u/.claude/skills/pdf-notes"))
    await mount()
    api.acpDeleteAgentSkill.mockImplementation(async () => {
      if (api.acpDeleteAgentSkill.mock.calls.length > 1) {
        throw new Error("this skill is no longer there: /x")
      }
      own[0].skills = []
      own[1].skills.pop()
    })
    const menu = await openMenu(OWN_KEY, "pdf-notes")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "删除" }))
    const ask = await screen.findByRole("alertdialog")
    expect(within(ask).getAllByRole("listitem")).toHaveLength(1)
    await userEvent.click(within(ask).getByRole("button", { name: "删除" }))
    await waitFor(() => expect(rows()).not.toContain(OWN_KEY))
    expect(api.acpDeleteAgentSkill).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("skill-notice")).toBeNull()
  })

  it("那一份已经不在了：说没删，列表重读；链接早没了、真的那份删掉了的不算没成", async () => {
    await mount()
    const gone = new Error("this skill is no longer there: /x")
    const confirmDelete = async () => {
      const menu = await openMenu(OWN_KEY, "pdf-notes")
      await userEvent.click(
        within(menu).getByRole("menuitem", { name: "删除" })
      )
      const ask = await screen.findByRole("alertdialog")
      await userEvent.click(within(ask).getByRole("button", { name: "删除" }))
    }
    api.acpDeleteAgentSkill.mockRejectedValue(gone)
    await confirmDelete()
    const notice = await screen.findByTestId("skill-notice")
    expect(notice).toHaveTextContent("1 个没删掉")
    expect(notice).toHaveTextContent("这一份已经不在了")

    own[1].skills.push(
      item("/home/u/.codex/skills/pdf-notes", {
        link_target: "/home/u/.claude/skills/pdf-notes",
      })
    )
    act(() => actions.refresh())
    await waitFor(async () =>
      expect(
        (await row(OWN_KEY)).querySelector('[data-agent="codex"]')
      ).toBeTruthy()
    )
    api.acpDeleteAgentSkill.mockImplementation(
      async ({ agentType }: { agentType: string }) => {
        if (agentType === "codex") throw gone
        own[0].skills = []
        own[1].skills.pop()
      }
    )
    await confirmDelete()
    await waitFor(() => expect(rows()).not.toContain(OWN_KEY))
    expect(screen.queryByTestId("skill-notice")).toBeNull()
  })

  it("要复制、要给别的智能体用的那一份不在了：照实说，不放别的进去", async () => {
    await mount()
    api.customImportSkill.mockRejectedValue(
      new Error("invalid skill source: path does not exist: /x")
    )
    const menu = await openMenu(OWN_KEY, "pdf-notes")
    own[0].skills = []
    await userEvent.click(
      within(menu).getByRole("menuitem", { name: "给其他智能体也用" })
    )
    expect(await screen.findByTestId("skill-notice")).toHaveTextContent(
      "这一份已经不在了"
    )
    expect(api.customApplyLinks).not.toHaveBeenCalled()
    await waitFor(() => expect(rows()).not.toContain(OWN_KEY))
  })
})

describe("多选", () => {
  async function select() {
    await mount()
    await row(FOLDER_KEY)
    act(() => actions.select())
    return screen.findByRole("toolbar", { name: "多选" })
  }
  const tick = async (key: string, name: string) =>
    userEvent.click(
      within(await row(key)).getByRole("checkbox", { name: `选择 ${name}` })
    )

  it("只能选中央目录里的；启用只补没开的", async () => {
    const bar = await select()
    expect(
      within(await row(OWN_KEY)).getByRole("checkbox", {
        name: "选择 pdf-notes",
      })
    ).toBeDisabled()
    await userEvent.click(
      within(bar).getByRole("checkbox", { name: "全选（2）" })
    )
    expect(bar).toHaveTextContent("已选择 2 项")
    await userEvent.click(within(bar).getByRole("button", { name: "启用" }))
    const sent = api.customApplyLinks.mock.calls[0][0] as LinkOp[]
    expect(
      new Set(sent.map((op) => `${op.expertId}:${op.agentType}:${op.enable}`))
    ).toEqual(
      new Set([
        "release-check:codex:true",
        `${BACKUP}:claude_code:true`,
        `${BACKUP}:codex:true`,
      ])
    )
  })

  it("选了又被搜索筛掉、看不见的不算选中", async () => {
    const { update } = await mount()
    await row(FOLDER_KEY)
    act(() => actions.select())
    const bar = await screen.findByRole("toolbar", { name: "多选" })
    await userEvent.click(
      within(bar).getByRole("checkbox", { name: "全选（2）" })
    )
    update({ search: "发版" })
    expect(bar).toHaveTextContent("已选择 1 项")
    await userEvent.click(within(bar).getByRole("button", { name: "删除" }))
    api.customDeleteSkills.mockResolvedValue([])
    const ask = await screen.findByRole("alertdialog")
    await userEvent.click(within(ask).getByRole("button", { name: "删除" }))
    await waitFor(() =>
      expect(api.customDeleteSkills).toHaveBeenCalledWith(["release-check"])
    )
  })

  it("禁用先确认；只对一个智能体的在「⋯」里", async () => {
    const bar = await select()
    await tick(LIBRARY_KEY, "发版检查")
    await userEvent.click(within(bar).getByRole("button", { name: "按智能体" }))
    await userEvent.click(
      await screen.findByTestId("disable-chosen-claude_code")
    )
    const ask = await screen.findByRole("alertdialog")
    expect(api.customApplyLinks).not.toHaveBeenCalled()
    await userEvent.click(within(ask).getByRole("button", { name: "禁用" }))
    expect(api.customApplyLinks).toHaveBeenCalledWith([
      { expertId: "release-check", agentType: "claude_code", enable: false },
    ])
  })

  it("批量删除：一项没删掉的照实说，别的照删", async () => {
    const bar = await select()
    await userEvent.click(
      within(bar).getByRole("checkbox", { name: "全选（2）" })
    )
    await userEvent.click(within(bar).getByRole("button", { name: "删除" }))
    api.customDeleteSkills.mockImplementation(async (ids: string[]) => {
      library = library.filter((s) => s.id !== "release-check")
      return ids.map((id) =>
        id === "release-check"
          ? { id, ok: true, error: null }
          : { id, ok: false, error: "Permission denied (os error 13)" }
      )
    })
    const ask = await screen.findByRole("alertdialog")
    expect(ask).toHaveTextContent("删除 2 个技能？")
    await userEvent.click(within(ask).getByRole("button", { name: "删除" }))
    const notice = await screen.findByTestId("skill-notice")
    expect(notice).toHaveTextContent("1 个没删掉")
    expect(notice).toHaveTextContent("没有权限写入")
    await waitFor(() => expect(rows()).not.toContain(LIBRARY_KEY))
  })

  it("批量删除：没删掉的原因不一样，都写出来", async () => {
    const bar = await select()
    await userEvent.click(
      within(bar).getByRole("checkbox", { name: "全选（2）" })
    )
    await userEvent.click(within(bar).getByRole("button", { name: "删除" }))
    api.customDeleteSkills.mockImplementation(async (ids: string[]) =>
      ids.map((id, i) => ({
        id,
        ok: false,
        error:
          i === 0
            ? "Permission denied (os error 13)"
            : "No space left on device (os error 28)",
      }))
    )
    const ask = await screen.findByRole("alertdialog")
    await userEvent.click(within(ask).getByRole("button", { name: "删除" }))
    const notice = await screen.findByTestId("skill-notice")
    expect(notice).toHaveTextContent("2 个没删掉")
    expect(notice).toHaveTextContent("没有权限写入")
    expect(notice).toHaveTextContent("磁盘满了")
  })

  it("退出多选：勾选框没了，选的也清掉", async () => {
    const bar = await select()
    await tick(LIBRARY_KEY, "发版检查")
    await userEvent.click(within(bar).getByRole("button", { name: "退出多选" }))
    expect(screen.queryByRole("checkbox", { name: "选择 发版检查" })).toBeNull()
    act(() => actions.select())
    expect(await screen.findByRole("toolbar")).toHaveTextContent("已选择 0 项")
  })
})

describe("从别处进来", () => {
  it("指定了哪一个就直接打开（「用户修改过」点过来的是那份备份）", async () => {
    await mount({ openSkill: { id: BACKUP, mode: "view" } })
    const detail = await screen.findByTestId("my-skill-detail")
    expect(detail).toHaveTextContent("测试驱动开发（我改过的）")
    expect(await within(detail).findByText("改过的")).toBeTruthy()
  })
})

describe("只用键盘", () => {
  const nameOf = async (key: string, name: string) =>
    within(await row(key)).getByRole("button", { name })
  const moreOf = async (key: string, name: string) =>
    within(await row(key)).getByRole("button", { name: `${name} 的更多操作` })

  it("打开详情：焦点到标题；关掉回到那一行的名字", async () => {
    await mount()
    ;(await nameOf(LIBRARY_KEY, "发版检查")).focus()
    await userEvent.keyboard("{Enter}")
    const detail = await screen.findByTestId("my-skill-detail")
    expect(
      within(detail).getByRole("heading", { name: "发版检查" })
    ).toHaveFocus()
    // 开着一个再点另一个：列表没动，焦点也要过去
    ;(await nameOf(OWN_KEY, "pdf-notes")).focus()
    await userEvent.keyboard("{Enter}")
    expect(
      await screen.findByRole("heading", { name: "pdf-notes" })
    ).toHaveFocus()
    within(screen.getByTestId("my-skill-detail"))
      .getByRole("button", { name: "关闭" })
      .focus()
    await userEvent.keyboard("{Enter}")
    const name = await nameOf(OWN_KEY, "pdf-notes")
    await waitFor(() => expect(name).toHaveFocus())
  })

  it("菜单里点「编辑」：焦点到编辑框；没保存就关，问完也回到那一行", async () => {
    await mount()
    const menu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "编辑" }))
    const box = await screen.findByRole("textbox", { name: "SKILL.md" })
    await waitFor(() => expect(box).toHaveFocus())
    await userEvent.keyboard("x")
    const detail = screen.getByTestId("my-skill-detail")
    await userEvent.click(within(detail).getByRole("button", { name: "关闭" }))
    await userEvent.click(
      await screen.findByRole("button", { name: mine.unsaved.discard })
    )
    const name = await nameOf(LIBRARY_KEY, "发版检查")
    await waitFor(() => expect(name).toHaveFocus())
  })

  it("没保存就去点另一个：答应以后焦点在新打开的那个上", async () => {
    await mount()
    const menu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(within(menu).getByRole("menuitem", { name: "编辑" }))
    const box = await screen.findByRole("textbox", { name: "SKILL.md" })
    fireEvent.change(box, { target: { value: "x" } })
    await userEvent.click(await nameOf(OWN_KEY, "pdf-notes"))
    await userEvent.click(
      await screen.findByRole("button", { name: mine.unsaved.discard })
    )
    const title = await screen.findByRole("heading", { name: "pdf-notes" })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(title).toHaveFocus()
  })

  it("保存以后焦点还在按钮上", async () => {
    await mount()
    const detail = await openRow(LIBRARY_KEY, "发版检查")
    await within(detail).findByText("清单")
    await userEvent.click(within(detail).getByRole("button", { name: "编辑" }))
    fireEvent.change(
      within(detail).getByRole("textbox", { name: "SKILL.md" }),
      { target: { value: "x" } }
    )
    const save = within(detail).getByRole("button", { name: "保存" })
    save.focus()
    await userEvent.keyboard("{Enter}")
    await waitFor(() => expect(save).toHaveTextContent("已保存"))
    expect(save).toHaveFocus()
    // 没有改动的时候再按没有反应
    await userEvent.keyboard("{Enter}")
    expect(api.customSaveSkill).toHaveBeenCalledTimes(1)
  })

  it("新建、复制的对话框：焦点先到 ID；关掉回到打开它的按钮", async () => {
    await mount()
    const more = await moreOf(LIBRARY_KEY, "发版检查")
    more.focus()
    act(() => actions.create())
    const id = () => screen.getByRole("textbox", { name: "技能 ID" })
    await screen.findByRole("dialog")
    expect(id()).toHaveFocus()
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(more).toHaveFocus())

    // 填过字的先问；答应不要了也回到那儿
    act(() => actions.create())
    await screen.findByRole("dialog")
    await userEvent.type(id(), "a")
    await userEvent.keyboard("{Escape}")
    await userEvent.click(
      await screen.findByRole("button", { name: mine.unsaved.discard })
    )
    await waitFor(() => expect(more).toHaveFocus())

    const menu = await openMenu(LIBRARY_KEY, "发版检查")
    await userEvent.click(
      within(menu).getByRole("menuitem", { name: "复制一份" })
    )
    const copyId = await screen.findByRole("textbox", { name: mine.newName })
    expect(copyId).toHaveFocus()
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(more).toHaveFocus())
  })

  it("删除确认框：不删就回到「⋯」；删掉了到原来位置上的那一行", async () => {
    await mount()
    api.acpDeleteAgentSkill.mockImplementation(async () => {
      own[0].skills = []
    })
    const more = await moreOf(OWN_KEY, "pdf-notes")
    const ask = async () => {
      more.focus()
      await userEvent.keyboard("{Enter}")
      const menu = await screen.findByRole("menu")
      await userEvent.click(
        within(menu).getByRole("menuitem", { name: "删除" })
      )
      return screen.findByRole("alertdialog")
    }
    await ask()
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(more).toHaveFocus())

    const next = rows()[rows().indexOf(OWN_KEY) + 1]!
    await userEvent.click(
      within(await ask()).getByRole("button", { name: "删除" })
    )
    await waitFor(() => expect(rows()).not.toContain(OWN_KEY))
    const name = (await row(next)).querySelector("[data-skill-name]")
    await waitFor(() => expect(name).toHaveFocus())
  })
})
