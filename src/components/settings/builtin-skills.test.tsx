import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import zhCN from "@/i18n/messages/zh-CN.json"
import type {
  AcpAgentInfo,
  ExpertInstallStatus,
  ExpertLinkState,
  LinkOp,
  LinkOpResult,
} from "@/lib/types"

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}))
vi.mock("sonner", () => ({ toast }))

const api = vi.hoisted(() => ({
  acpListAgents: vi.fn(),
  acpListConnections: vi.fn(),
  acpListAgentSkills: vi.fn(),
  customList: vi.fn(),
  customDuplicateSkill: vi.fn(),
  customReadSkill: vi.fn(),
  customSaveSkill: vi.fn(),
  expertsList: vi.fn(),
  expertsListAllInstallStatuses: vi.fn(),
  expertsApplyLinks: vi.fn(),
  expertsReadContent: vi.fn(),
  scienceList: vi.fn(),
  scienceListAllInstallStatuses: vi.fn(),
  scienceApplyLinks: vi.fn(),
  scienceReadContent: vi.fn(),
  officecliDetect: vi.fn(),
  officecliInstall: vi.fn(),
  officecliUninstall: vi.fn(),
  officecliListSkills: vi.fn(),
  officecliSyncSkills: vi.fn(),
  officecliSkillListAllInstallStatuses: vi.fn(),
  officecliSkillApplyLinks: vi.fn(),
  officecliSkillReadContent: vi.fn(),
  generativeUiSkillInfo: vi.fn(),
  generativeUiListAllInstallStatuses: vi.fn(),
  generativeUiApplyLinks: vi.fn(),
  generativeUiReadContent: vi.fn(),
  openFolder: vi.fn(),
}))
vi.mock("@/lib/api", () => api)
const invalidate = vi.hoisted(() => vi.fn())
vi.mock("@/hooks/use-agent-skills", () => ({
  invalidateAgentSkillsCache: invalidate,
}))
vi.mock("@/hooks/use-officecli-install-stream", () => ({
  useOfficecliInstallStream: () => ({
    status: "idle",
    logs: [],
    error: null,
    start: vi.fn(async () => {}),
    reset: vi.fn(),
  }),
}))
vi.mock("@/lib/platform", () => ({ revealItemInDir: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => null,
  isDesktop: () => false,
}))

import { BuiltinSkills } from "./builtin-skills"
import { SkillNoticeArea } from "./skill-notice"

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

// 磁盘上的链接状态：`技能:智能体` → 状态
let links: Map<string, ExpertLinkState>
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
function applyOk(ops: LinkOp[]): LinkOpResult[] {
  return ops.map((op) => {
    links.set(
      `${op.expertId}:${op.agentType}`,
      op.enable ? "linked_to_codeg" : "not_linked"
    )
    return { ...op, ok: true, status: null, error: null }
  })
}

function expert(id: string, name: string, sort_order: number) {
  return {
    metadata: {
      id,
      category: "debugging",
      display_name: { "zh-CN": name },
      description: { "zh-CN": `${name}的说明` },
      icon: "bug",
      sort_order,
    },
    user_modified: false,
  }
}

function mount(props: Partial<Parameters<typeof BuiltinSkills>[0]> = {}) {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={zhCN}>
      <SkillNoticeArea>
        <BuiltinSkills search="" {...props} />
      </SkillNoticeArea>
    </NextIntlClientProvider>
  )
}

const row = (id: string) =>
  document.querySelector<HTMLElement>(`[data-skill-row="${id}"]`)!
// 一行的开关有三种状态（开、关、半开）。switch 这个角色没有「半开」，读屏会把
// 它念成关着，所以这一个用 checkbox；展开以后按智能体的那些只有开关两态
const rowSwitch = (id: string) => within(row(id)).getByRole("checkbox")
const groupOf = (key: string) =>
  document.querySelector<HTMLElement>(`[data-skill-group="${key}"]`)!
const openGroup = (key: string, name: string) =>
  userEvent.click(within(groupOf(key)).getByRole("button", { name }))
/** 页面底下那一条提示 */
const notice = () => screen.queryByTestId("skill-notice")

// 刚问出来的确认，连点的不算（见 ask-dialog.test.tsx）。这里的钟走得快：找到弹窗再点，
// 都算看过了
const realNow = performance.now.bind(performance)

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(performance, "now").mockImplementation(() => realNow() * 10_000)
  links = new Map<string, ExpertLinkState>([
    ["brainstorming:claude_code", "linked_to_codeg"],
    ["brainstorming:codex", "linked_to_codeg"],
    ["brainstorming:grok", "linked_to_codeg"],
    ["writing-plans:claude_code", "linked_to_codeg"],
    ["writing-plans:codex", "linked_to_codeg"],
    ["writing-plans:grok", "blocked_by_real_directory"],
    // 没装的智能体上留着以前开过的链接
    ["writing-plans:cline", "linked_to_codeg"],
  ])
  api.acpListAgents.mockResolvedValue([
    agent("claude_code"),
    agent("codex"),
    agent("grok"),
    agent("cline", { installed_version: null }),
    agent("gemini", { installed_version: null }),
    agent("hermes", { skills_capable: false }),
  ])
  api.acpListConnections.mockResolvedValue([])
  api.customList.mockResolvedValue([])
  api.acpListAgentSkills.mockResolvedValue({
    supported: true,
    message: null,
    locations: [],
    skills: [],
  })
  api.expertsList.mockResolvedValue([
    expert("brainstorming", "头脑风暴", 1),
    expert("systematic-debugging", "系统化调试", 2),
    expert("writing-plans", "编写计划", 3),
  ])
  api.expertsListAllInstallStatuses.mockImplementation(async () => snapshot())
  api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
    applyOk(ops)
  )
  api.scienceList.mockResolvedValue([])
  api.scienceListAllInstallStatuses.mockResolvedValue([])
  api.officecliDetect.mockResolvedValue({ installed: false })
  api.officecliListSkills.mockResolvedValue([])
  api.officecliSkillListAllInstallStatuses.mockResolvedValue([])
  api.generativeUiSkillInfo.mockResolvedValue({
    id: "ui-render",
    conflict: false,
  })
  api.generativeUiListAllInstallStatuses.mockResolvedValue([])
})

async function ready() {
  mount()
  await waitFor(() => expect(groupOf("coding")).toBeTruthy())
  await openGroup("coding", "代码开发")
  await waitFor(() => expect(row("brainstorming")).toBeTruthy())
}

describe("默认的样子", () => {
  it("四组都收起，一眼看全", async () => {
    mount()
    await waitFor(() =>
      expect(groupOf("coding").querySelector("[data-group-count]")).toBeTruthy()
    )
    const groups = Array.from(
      document.querySelectorAll<HTMLElement>("[data-skill-group]")
    )
    expect(groups.map((g) => g.dataset.skillGroup)).toEqual([
      "coding",
      "science",
      "office",
      "ui",
    ])
    for (const g of groups) {
      expect(
        within(g)
          .getAllByRole("button")
          .find((b) => b.hasAttribute("aria-expanded"))!
          .getAttribute("aria-expanded")
      ).toBe("false")
    }
    expect(document.querySelector("[data-skill-row]")).toBeNull()
  })

  it("列头只有在用的智能体；没装的、没有技能目录的不出现", async () => {
    await ready()
    const header = screen.getByTestId("skill-agent-header")
    expect(
      Array.from(header.querySelectorAll("[data-agent]")).map(
        (el) => (el as HTMLElement).dataset.agent
      )
    ).toEqual(["claude_code", "codex", "grok"])
    expect(document.querySelector('[data-agent-row="cline"]')).toBeNull()
  })

  it("全开是开着；全关是关着；部分启用显示「n / m」并标出被占住", async () => {
    await ready()
    expect(rowSwitch("brainstorming").getAttribute("aria-checked")).toBe("true")
    expect(row("brainstorming").querySelector("[data-partial]")).toBeNull()

    expect(rowSwitch("systematic-debugging").getAttribute("aria-checked")).toBe(
      "false"
    )

    expect(
      row("writing-plans").querySelector("[data-partial]")!.textContent
    ).toBe("2 / 3")
    expect(
      row("writing-plans")
        .querySelector("[data-row-problem]")!
        .getAttribute("data-row-problem")
    ).toBe("blocked")
    // 没装的智能体上的旧链接不算进这一行
    expect(rowSwitch("writing-plans").getAttribute("aria-checked")).toBe(
      "mixed"
    )
  })

  it("半开画成中间一横，没有圆点；全开、全关是圆点", async () => {
    await ready()
    const parts = (id: string) => ({
      dash: rowSwitch(id).querySelector("[data-switch-dash]") != null,
      thumb: rowSwitch(id).querySelector("[data-slot=switch-thumb]") != null,
    })
    expect(parts("writing-plans")).toEqual({ dash: true, thumb: false })
    expect(parts("brainstorming")).toEqual({ dash: false, thumb: true })
    expect(parts("systematic-debugging")).toEqual({ dash: false, thumb: true })
  })

  it("开关读作「技能，用于 在用的智能体」", async () => {
    await ready()
    expect(rowSwitch("brainstorming").getAttribute("aria-label")).toBe(
      "头脑风暴，用于 Claude Code、Codex、Grok"
    )
    expect(rowSwitch("writing-plans").getAttribute("aria-description")).toBe(
      "3 个里开了 2 个"
    )
  })
})

describe("行上的开关", () => {
  it("只对在用的智能体发启用", async () => {
    await ready()
    await userEvent.click(rowSwitch("systematic-debugging"))
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    expect(api.expertsApplyLinks.mock.calls[0][0]).toEqual([
      {
        expertId: "systematic-debugging",
        agentType: "claude_code",
        enable: true,
      },
      { expertId: "systematic-debugging", agentType: "codex", enable: true },
      { expertId: "systematic-debugging", agentType: "grok", enable: true },
    ])
    await waitFor(() =>
      expect(
        rowSwitch("systematic-debugging").getAttribute("aria-checked")
      ).toBe("true")
    )
    // 全部成功不弹提示：开关已经看得到
    expect(notice()).toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("全开着的点一下就关，单个不确认", async () => {
    await ready()
    await userEvent.click(rowSwitch("brainstorming"))
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    expect(
      api.expertsApplyLinks.mock.calls[0][0].every((op: LinkOp) => !op.enable)
    ).toBe(true)
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("跳过被占住的：剩下的都被占住时，点一下是把开着的关掉", async () => {
    await ready()
    await userEvent.click(rowSwitch("writing-plans"))
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    expect(api.expertsApplyLinks.mock.calls[0][0]).toEqual([
      { expertId: "writing-plans", agentType: "claude_code", enable: false },
      { expertId: "writing-plans", agentType: "codex", enable: false },
    ])
  })

  const DENIED =
    "remove link /home/u/.codex/skills/brainstorming: Permission denied (os error 13)"
  /** codex 那一格没成，其余照做 */
  function codexFails(error: string) {
    api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
      ops.flatMap((op) =>
        op.agentType === "codex"
          ? [{ ...op, ok: false, status: null, error }]
          : applyOk([op])
      )
    )
  }

  it("一批里一项失败：其余照做，那一行一直标着；展开看得到中文原因，路径收在「⋯」里", async () => {
    codexFails(`io error: ${DENIED}`)
    await ready()
    await userEvent.click(rowSwitch("brainstorming"))
    await waitFor(() =>
      expect(
        row("brainstorming")
          .querySelector("[data-row-problem]")
          ?.getAttribute("data-row-problem")
      ).toBe("failed")
    )
    expect(
      row("brainstorming").querySelector("[data-partial]")!.textContent
    ).toBe("1 / 3")

    await userEvent.click(
      within(row("brainstorming")).getByRole("button", {
        name: "展开 头脑风暴",
      })
    )
    const codex = row("brainstorming").querySelector<HTMLElement>(
      '[data-agent-row="codex"]'
    )!
    expect(within(codex).getByRole("alert").textContent).toBe("没有权限写入")
    expect(codex.textContent).not.toContain("/home/u")
    await userEvent.click(
      within(codex).getByRole("button", { name: "Codex 的更多操作" })
    )
    expect((await screen.findByRole("menu")).textContent).toContain(
      "/home/u/.codex/skills"
    )
  })

  it("认不出的原因照原话写，整句都在，不截断", async () => {
    const odd = "central expert store is unavailable: something unusual"
    codexFails(odd)
    await ready()
    await userEvent.click(rowSwitch("systematic-debugging"))
    await userEvent.click(
      within(row("systematic-debugging")).getByRole("button", {
        name: "展开 系统化调试",
      })
    )
    const alert = await within(
      row("systematic-debugging").querySelector<HTMLElement>(
        '[data-agent-row="codex"]'
      )!
    ).findByRole("alert")
    expect(alert.textContent).toBe(odd)
    for (let el: HTMLElement | null = alert; el; el = el.parentElement) {
      if (el.dataset.agentRow) break
      expect(el.className).not.toMatch(/truncate|line-clamp/)
    }
  })

  it("失败的提示按技能个数说，写上原因，在页面底下占一条，不用弹窗", async () => {
    codexFails(
      "a real directory already exists at '/home/u/.codex/skills/x' — delete or rename it first"
    )
    await ready()
    await userEvent.click(rowSwitch("systematic-debugging"))
    await waitFor(() => expect(notice()).toBeTruthy())
    expect(notice()!.textContent).toContain("1 个没成功")
    expect(notice()!.textContent).toContain("这里已经有一个同名文件夹")
    expect(notice()!.textContent).not.toContain("/home/u")
    for (const call of [toast.warning, toast.error, toast.success])
      expect(call).not.toHaveBeenCalled()

    await userEvent.click(
      within(notice()!).getByRole("button", { name: "关闭" })
    )
    expect(notice()).toBeNull()
  })

  it("原因不一样的都写，一行一个；一样的只写一次", async () => {
    const failWith = (reasons: Record<string, string>) =>
      api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
        ops.map((op) => ({
          ...op,
          ok: false,
          status: null,
          error: reasons[op.agentType],
        }))
      )
    const lines = () =>
      notice()!.querySelectorAll("p")[1].textContent!.split("\n")

    failWith({
      claude_code: "io error: Permission denied (os error 13)",
      codex: "a real directory already exists at '/home/u/.codex/skills/x'",
      grok: "remove link /home/u/.grok/skills/x: Permission denied (os error 13)",
    })
    await ready()
    await userEvent.click(rowSwitch("systematic-debugging"))
    await waitFor(() => expect(notice()).toBeTruthy())
    expect(lines()).toEqual(["没有权限写入", "这里已经有一个同名文件夹"])
  })

  it("再点一次成功了，上一条失败提示就收起", async () => {
    codexFails("io error: No space left on device (os error 28)")
    await ready()
    await userEvent.click(rowSwitch("systematic-debugging"))
    await waitFor(() => expect(notice()).toBeTruthy())
    expect(notice()!.textContent).toContain("磁盘满了")
    api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
      applyOk(ops)
    )
    await userEvent.click(rowSwitch("systematic-debugging"))
    await waitFor(() => expect(notice()).toBeNull())
    await waitFor(() =>
      expect(
        row("systematic-debugging").querySelector("[data-row-problem]")
      ).toBeNull()
    )
  })
})

describe("展开，按智能体细分", () => {
  it("每个在用的智能体一行，能单独关；被占住的写明原因、开关不可用", async () => {
    await ready()
    await userEvent.click(
      within(row("writing-plans")).getByRole("button", {
        name: "展开 编写计划",
      })
    )
    const panel = row("writing-plans").querySelector<HTMLElement>(
      '[data-skill-agents="writing-plans"]'
    )!
    expect(
      Array.from(panel.querySelectorAll("[data-agent-row]")).map(
        (el) => (el as HTMLElement).dataset.agentRow
      )
    ).toEqual(["claude_code", "codex", "grok"])

    const grok = panel.querySelector<HTMLElement>('[data-agent-row="grok"]')!
    expect(grok.textContent).toContain("被同名文件夹占住")
    expect(within(grok).getByRole("switch")).toBeDisabled()

    const codex = panel.querySelector<HTMLElement>('[data-agent-row="codex"]')!
    const codexSwitch = within(codex).getByRole("switch")
    expect(codexSwitch.getAttribute("aria-label")).toBe("编写计划：Codex")
    await userEvent.click(codexSwitch)
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    expect(api.expertsApplyLinks.mock.calls[0][0]).toEqual([
      { expertId: "writing-plans", agentType: "codex", enable: false },
    ])
  })

  it("没装的收在「其他智能体」里，点开才列；有旧链接的在里面能看到、能关", async () => {
    await ready()
    await userEvent.click(
      within(row("writing-plans")).getByRole("button", {
        name: "展开 编写计划",
      })
    )
    const others = screen.getByTestId("other-agents-writing-plans")
    expect(others.textContent).toContain("其他智能体")
    expect(others.textContent).toContain("2")
    expect(
      row("writing-plans").querySelector('[data-agent-row="cline"]')
    ).toBeNull()

    await userEvent.click(others)
    const cline = row("writing-plans").querySelector<HTMLElement>(
      '[data-agent-row="cline"]'
    )!
    const clineSwitch = within(cline).getByRole("switch")
    expect(clineSwitch.getAttribute("aria-checked")).toBe("true")
    await userEvent.click(clineSwitch)
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    expect(api.expertsApplyLinks.mock.calls[0][0]).toEqual([
      { expertId: "writing-plans", agentType: "cline", enable: false },
    ])
  })

  it("指向别处的链接：不管目标在不在都不去动，那一格不能点，原因写着", async () => {
    links.set("systematic-debugging:grok", "linked_elsewhere")
    await ready()
    await userEvent.click(rowSwitch("systematic-debugging"))
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    const sent: LinkOp[] = api.expertsApplyLinks.mock.calls[0][0]
    expect(sent.map((op) => op.agentType)).toEqual(["claude_code", "codex"])
    await userEvent.click(
      within(row("systematic-debugging")).getByRole("button", {
        name: "展开 系统化调试",
      })
    )
    const grok = row("systematic-debugging").querySelector<HTMLElement>(
      '[data-agent-row="grok"]'
    )!
    expect(grok.textContent).toContain("指向别处的链接")
    expect(within(grok).getByRole("switch")).toBeDisabled()
    // 能开的都开了：再点是关，不会一直去试那一格
    await waitFor(() =>
      expect(rowSwitch("systematic-debugging")).not.toHaveAttribute("aria-busy")
    )
    await userEvent.click(rowSwitch("systematic-debugging"))
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(2))
    const second: LinkOp[] = api.expertsApplyLinks.mock.calls[1][0]
    expect(second.map((op) => op.enable)).toEqual([false, false])
  })

  it("失效的链接（原来指向中央目录的）：点开关直接启用，不先停用", async () => {
    links.set("systematic-debugging:grok", "broken")
    await ready()
    await userEvent.click(
      within(row("systematic-debugging")).getByRole("button", {
        name: "展开 系统化调试",
      })
    )
    const grok = row("systematic-debugging").querySelector<HTMLElement>(
      '[data-agent-row="grok"]'
    )!
    expect(grok.textContent).toContain("链接失效")
    await userEvent.click(within(grok).getByRole("switch"))
    await waitFor(() => expect(grok.textContent).not.toContain("链接失效"))
    expect(api.expertsApplyLinks.mock.calls.map(([ops]) => ops)).toEqual([
      [{ expertId: "systematic-debugging", agentType: "grok", enable: true }],
    ])
  })

  it("用键盘拨：正在开关时按钮还在、再按不重复发，焦点一直在它上面", async () => {
    await ready()
    let finish = () => {}
    api.expertsApplyLinks.mockImplementationOnce(
      (ops: LinkOp[]) =>
        new Promise((resolve) => (finish = () => resolve(applyOk(ops))))
    )
    const all = rowSwitch("systematic-debugging")
    all.focus()
    await userEvent.keyboard(" ")
    expect(all).toHaveAttribute("aria-busy", "true")
    await userEvent.keyboard(" ")
    await act(async () => finish())
    await waitFor(() => expect(all).not.toHaveAttribute("aria-busy"))
    expect(all).toHaveFocus()
    expect(all).toBeChecked()
    expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1)

    await userEvent.click(
      within(row("systematic-debugging")).getByRole("button", {
        name: "展开 系统化调试",
      })
    )
    const one = within(
      row("systematic-debugging").querySelector<HTMLElement>(
        '[data-agent-row="codex"]'
      )!
    ).getByRole("switch")
    api.expertsApplyLinks.mockImplementationOnce(
      (ops: LinkOp[]) =>
        new Promise((resolve) => (finish = () => resolve(applyOk(ops))))
    )
    one.focus()
    await userEvent.keyboard(" ")
    expect(one).toHaveAttribute("aria-busy", "true")
    expect(one).toBeEnabled()
    await userEvent.keyboard(" ")
    await act(async () => finish())
    await waitFor(() => expect(one).not.toBeChecked())
    expect(one).toHaveFocus()
    expect(api.expertsApplyLinks).toHaveBeenCalledTimes(2)
  })
})

describe("整组", () => {
  const group = () =>
    document.querySelector<HTMLElement>('[data-skill-group="coding"]')!
  const groupSwitch = () => within(group()).getAllByRole("checkbox")[0]

  it("标题上只数全开的（半开不算）；没开全时点一下把剩下能开的开上，不确认", async () => {
    await ready()
    expect(group().querySelector("[data-group-count]")!.textContent).toBe(
      "1 / 3"
    )
    expect(groupSwitch().getAttribute("aria-checked")).toBe("mixed")
    await userEvent.click(groupSwitch())
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    const ops: LinkOp[] = api.expertsApplyLinks.mock.calls[0][0]
    expect(ops.every((op) => op.enable)).toBe(true)
    expect(ops.map((op) => `${op.expertId}:${op.agentType}`)).toEqual([
      "systematic-debugging:claude_code",
      "systematic-debugging:codex",
      "systematic-debugging:grok",
    ])
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("一组里几个技能没成：按技能个数说，不按链接个数", async () => {
    links.clear()
    api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
      ops.flatMap((op) =>
        // 一个技能在两个智能体上都没成，还是一个技能
        op.expertId === "writing-plans" && op.agentType !== "grok"
          ? [
              {
                ...op,
                ok: false,
                status: null,
                error: "io error: Permission denied (os error 13)",
              },
            ]
          : applyOk([op])
      )
    )
    await ready()
    expect(group().querySelector("[data-group-count]")!.textContent).toBe(
      "0 / 3"
    )
    expect(groupSwitch().getAttribute("aria-checked")).toBe("false")
    await userEvent.click(groupSwitch())
    await waitFor(() => expect(notice()).toBeTruthy())
    expect(notice()!.textContent).toContain("已启用 2 个，1 个没成功")
    expect(notice()!.textContent).toContain("没有权限写入")
    expect(group().querySelector("[data-group-count]")!.textContent).toBe(
      "2 / 3"
    )
  })

  it("整组关闭先确认，确认了才发", async () => {
    for (const id of ["systematic-debugging", "writing-plans"]) {
      for (const a of ["claude_code", "codex", "grok"]) {
        links.set(`${id}:${a}`, "linked_to_codeg")
      }
    }
    await ready()
    expect(groupSwitch().getAttribute("aria-checked")).toBe("true")
    await userEvent.click(groupSwitch())
    const dialog = await screen.findByRole("alertdialog")
    expect(api.expertsApplyLinks).not.toHaveBeenCalled()
    // 三个技能、九个链接：说的是技能
    expect(dialog.textContent).toContain("禁用 3 个技能？")

    await userEvent.click(within(dialog).getByRole("button", { name: "禁用" }))
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    const ops: LinkOp[] = api.expertsApplyLinks.mock.calls[0][0]
    expect(ops).toHaveLength(9)
    expect(ops.every((op) => !op.enable)).toBe(true)
  })

  it("「⋯」里对某个智能体全关：也先确认，只动那一个智能体", async () => {
    await ready()
    const more = within(group()).getByRole("button", {
      name: "代码开发 的更多操作",
    })
    await userEvent.click(more)
    await userEvent.click(await screen.findByTestId("disable-all-coding-codex"))
    await screen.findByRole("alertdialog")
    // 不关了：焦点回到打开菜单的按钮上
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(more).toHaveFocus())
    expect(api.expertsApplyLinks).not.toHaveBeenCalled()

    await userEvent.click(more)
    await userEvent.click(await screen.findByTestId("disable-all-coding-codex"))
    const dialog = await screen.findByRole("alertdialog")
    await userEvent.click(within(dialog).getByRole("button", { name: "禁用" }))
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    expect(api.expertsApplyLinks.mock.calls[0][0]).toEqual([
      { expertId: "brainstorming", agentType: "codex", enable: false },
      { expertId: "writing-plans", agentType: "codex", enable: false },
    ])
  })

  it("「⋯」里的「全部禁用」连点两下：第二下正好按在确认的「禁用」上，不算", async () => {
    await ready()
    await userEvent.click(
      within(group()).getByRole("button", { name: "代码开发 的更多操作" })
    )
    let now = performance.now()
    vi.spyOn(performance, "now").mockImplementation(() => now)
    const tap = (el: HTMLElement) =>
      fireEvent.click(el, { detail: 1, clientX: 165, clientY: 330 })
    tap(await screen.findByTestId("disable-all-coding-codex"))
    const dialog = await screen.findByRole("alertdialog")
    const yes = within(dialog).getByRole("button", { name: "禁用" })
    for (const wait of [100, 600]) {
      now += wait
      tap(yes)
      tap(within(dialog).getByRole("button", { name: "取消" }))
    }
    await act(async () => {})
    expect(screen.getByRole("alertdialog")).toBe(dialog)
    expect(api.expertsApplyLinks).not.toHaveBeenCalled()
    now += 1_000
    tap(yes)
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
  })

  it("哪一组没读出来，只那一组显示重试，别的照常", async () => {
    api.scienceList.mockRejectedValue(new Error("science offline"))
    mount({ focusGroup: "science" })
    const science = document.querySelector<HTMLElement>(
      '[data-skill-group="science"]'
    )!
    await waitFor(() =>
      expect(within(science).getByRole("alert").textContent).toContain(
        "science offline"
      )
    )
    // 代码开发那一组照常能展开
    await userEvent.click(
      within(
        document.querySelector<HTMLElement>('[data-skill-group="coding"]')!
      ).getByRole("button", { name: "代码开发" })
    )
    expect(row("brainstorming")).toBeTruthy()
  })
})

it("智能体的名单读不出来：写明原因，重试读到了就照常", async () => {
  api.acpListAgents.mockRejectedValueOnce(new Error("agents offline"))
  mount()
  expect(await screen.findByRole("alert")).toHaveTextContent("agents offline")
  await userEvent.click(screen.getByRole("button", { name: "重试" }))
  await waitFor(() =>
    expect(
      screen
        .getByTestId("skill-agent-header")
        .querySelector('[data-agent="codex"]')
    ).toBeTruthy()
  )
  expect(screen.queryByRole("alert")).toBeNull()
})

describe("日常办公", () => {
  const office = () =>
    document.querySelector<HTMLElement>('[data-skill-group="office"]')!

  it("没装 OfficeCLI：开关不可用，旁边是安装按钮", async () => {
    api.officecliListSkills.mockResolvedValue([
      {
        id: "docx",
        category: "documents",
        icon: "FileText",
        sortOrder: 1,
        displayName: { "zh-CN": "Word 文档" },
        description: {},
        installedCentrally: false,
      },
    ])
    await ready()
    await waitFor(() =>
      expect(
        within(office()).getByRole("button", { name: "安装 OfficeCLI" })
      ).toBeTruthy()
    )
    expect(within(office()).getAllByRole("checkbox")[0]).toBeDisabled()
  })

  it("装了：显示版本；卸载先确认", async () => {
    api.officecliDetect.mockResolvedValue({
      installed: true,
      version: "1.2.3",
      path: "/usr/bin/officecli",
      runtimeError: null,
    })
    api.officecliUninstall.mockResolvedValue({ installed: false })
    await ready()
    await waitFor(() =>
      expect(office().textContent).toContain("OfficeCLI 1.2.3")
    )
    await userEvent.click(
      within(office()).getByRole("button", { name: "日常办公 的更多操作" })
    )
    await userEvent.click(await screen.findByRole("menuitem", { name: "卸载" }))
    const dialog = await screen.findByRole("alertdialog")
    expect(api.officecliUninstall).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole("button", { name: "卸载" }))
    await waitFor(() => expect(api.officecliUninstall).toHaveBeenCalledTimes(1))
  })
})

describe("第 1 步定下的两种情况能在页面上看到", () => {
  it("CLAUDE_CONFIG_DIR 不是绝对路径：页面上一直有这句说明，Claude Code 不在开关的作用范围里", async () => {
    api.acpListAgentSkills.mockResolvedValue({
      supported: true,
      message:
        "CLAUDE_CONFIG_DIR (~/.claudr) 不是绝对路径，这里不管理 Claude Code 的全局技能",
      locations: [],
      skills: [],
    })
    await ready()
    await waitFor(() =>
      expect(screen.getByTestId("claude-skills-note").textContent).toContain(
        "不是绝对路径"
      )
    )
    const header = screen.getByTestId("skill-agent-header")
    expect(header.querySelector('[data-agent="claude_code"]')).toBeNull()
    await userEvent.click(rowSwitch("systematic-debugging"))
    await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1))
    expect(
      api.expertsApplyLinks.mock.calls[0][0].map((op: LinkOp) => op.agentType)
    ).toEqual(["codex", "grok"])
  })
})

describe("搜索和直达", () => {
  it("一个搜索框四组一起搜，没有匹配的组不显示", async () => {
    const view = mount({ search: "调试" })
    await waitFor(() => expect(row("systematic-debugging")).toBeTruthy())
    expect(row("brainstorming")).toBeFalsy()
    expect(document.querySelector('[data-skill-group="science"]')).toBeNull()
    view.unmount()
  })

  it("搜索时有结果的组自动展开，清掉搜索又收起来", async () => {
    const tree = (search: string) => (
      <NextIntlClientProvider locale="zh-CN" messages={zhCN}>
        <SkillNoticeArea>
          <BuiltinSkills search={search} />
        </SkillNoticeArea>
      </NextIntlClientProvider>
    )
    const view = render(tree(""))
    await waitFor(() => expect(groupOf("coding")).toBeTruthy())
    expect(row("systematic-debugging")).toBeFalsy()
    view.rerender(tree("调试"))
    await waitFor(() => expect(row("systematic-debugging")).toBeTruthy())
    view.rerender(tree(""))
    expect(row("systematic-debugging")).toBeFalsy()
  })

  it("?group= 只展开那一组，滚过去", async () => {
    const scrolled: Element[] = []
    const spy = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(function (this: Element) {
        scrolled.push(this)
      })
    mount({ focusGroup: "coding" })
    await waitFor(() => expect(row("brainstorming")).toBeTruthy())
    await waitFor(() => expect(scrolled).toEqual([groupOf("coding")]))
    expect(
      within(groupOf("office"))
        .getByRole("button", { name: "日常办公" })
        .getAttribute("aria-expanded")
    ).toBe("false")
    spy.mockRestore()
  })

  it("?skill= 展开那一组和那一行，滚到那一行", async () => {
    const scrolled: Element[] = []
    const spy = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(function (this: Element) {
        scrolled.push(this)
      })
    mount({ focusSkill: "writing-plans" })
    await waitFor(() =>
      expect(
        document.querySelector('[data-skill-agents="writing-plans"]')
      ).toBeTruthy()
    )
    await waitFor(() => expect(scrolled).toEqual([row("writing-plans")]))
    spy.mockRestore()
  })
})

describe("改过的内置技能", () => {
  const backup = (time: string) => ({
    id: `writing-plans.user-backup-${time}`,
    name: "writing-plans",
    description: null,
    centralPath: `/home/u/.codeg/skills/writing-plans.user-backup-${time}`,
    backupOf: "writing-plans",
  })
  beforeEach(() => {
    const plans = expert("writing-plans", "编写计划", 2)
    api.expertsList.mockResolvedValue([
      expert("brainstorming", "头脑风暴", 1),
      { ...plans, user_modified: true },
    ])
  })

  it("「用户修改过」能点，打开最近的那份备份", async () => {
    api.customList.mockResolvedValue([
      backup("20261223-090000"),
      backup("20261224-101010"),
    ])
    const onOpenMine = vi.fn()
    mount({ focusGroup: "coding", onOpenMine })
    await waitFor(() => expect(row("writing-plans")).toBeTruthy())
    await userEvent.click(
      await within(row("writing-plans")).findByRole("button", {
        name: "用户修改过：打开「编写计划」的备份",
      })
    )
    expect(onOpenMine).toHaveBeenCalledWith(
      "writing-plans.user-backup-20261224-101010"
    )
  })

  it("备份已经删了：还是普通的标记，不能点", async () => {
    mount({ focusGroup: "coding", onOpenMine: vi.fn() })
    await waitFor(() =>
      expect(row("writing-plans")).toHaveTextContent("用户修改过")
    )
    expect(
      within(row("writing-plans")).queryByRole("button", { name: /用户修改过/ })
    ).toBeNull()
  })

  it("详情里「复制一份来改」：名字让开已有的，复制好了去「我自己的」里改", async () => {
    api.customList.mockResolvedValue([
      { ...backup("x"), id: "brainstorming-copy", backupOf: null },
    ])
    api.customDuplicateSkill.mockImplementation(
      async ({ newId }: { newId: string }) => ({ id: newId })
    )
    api.customReadSkill.mockResolvedValue("---\nname: brainstorming\n---\nx")
    api.expertsReadContent.mockResolvedValue("x")
    const onOpenMine = vi.fn()
    mount({ focusGroup: "coding", onOpenMine })
    await waitFor(() => expect(row("brainstorming")).toBeTruthy())
    await userEvent.click(
      within(row("brainstorming")).getByRole("button", { name: "头脑风暴" })
    )
    await userEvent.click(
      await screen.findByRole("button", { name: "复制一份来改" })
    )
    const dialog = await screen.findByRole("dialog", {
      name: "复制「头脑风暴」",
    })
    await userEvent.click(within(dialog).getByRole("button", { name: "复制" }))
    expect(api.customDuplicateSkill).toHaveBeenCalledWith({
      sourceId: "brainstorming",
      newId: "brainstorming-copy-2",
    })
    await waitFor(() =>
      expect(onOpenMine).toHaveBeenCalledWith("brainstorming-copy-2", "edit")
    )
    expect(api.customSaveSkill).toHaveBeenCalledWith({
      id: "brainstorming-copy-2",
      content: "---\nname: brainstorming-copy-2\n---\nx",
      opened: "---\nname: brainstorming\n---\nx",
    })
  })

  it("没等复制好就把对话框关掉了：不带着人跳走，下次起名字让开它", async () => {
    api.customList.mockResolvedValue([])
    let finish = () => {}
    api.customDuplicateSkill.mockImplementation(
      ({ newId }: { newId: string }) =>
        new Promise((resolve) => (finish = () => resolve({ id: newId })))
    )
    api.customReadSkill.mockResolvedValue("x")
    api.expertsReadContent.mockResolvedValue("x")
    const onOpenMine = vi.fn()
    mount({ focusGroup: "coding", onOpenMine })
    await waitFor(() => expect(row("brainstorming")).toBeTruthy())
    await userEvent.click(
      within(row("brainstorming")).getByRole("button", { name: "头脑风暴" })
    )
    const copy = async () => {
      await userEvent.click(
        await screen.findByRole("button", { name: "复制一份来改" })
      )
      return screen.findByRole("dialog", { name: "复制「头脑风暴」" })
    }
    const dialog = await copy()
    await userEvent.click(within(dialog).getByRole("button", { name: "复制" }))
    await userEvent.click(within(dialog).getByRole("button", { name: "取消" }))
    api.customList.mockResolvedValue([
      { ...backup("x"), id: "brainstorming-copy", backupOf: null },
    ])
    await act(async () => finish())
    expect(onOpenMine).not.toHaveBeenCalled()
    await waitFor(async () => {
      expect(api.customList).toHaveBeenCalledTimes(2)
    })
    expect(within(await copy()).getByRole("textbox")).toHaveValue(
      "brainstorming-copy-2"
    )
  })
})

describe("刷新", () => {
  /** 什么时候回、回什么，由测试决定 */
  function deferred<T>() {
    let resolve: (value: T) => void = () => {}
    let reject: (err: Error) => void = () => {}
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }
  async function mountWithRefresh() {
    let refresh = () => {}
    mount({ onRegisterRefresh: (fn) => (refresh = fn) })
    await waitFor(() => expect(groupOf("coding")).toBeTruthy())
    await openGroup("coding", "代码开发")
    await waitFor(() => expect(row("brainstorming")).toBeTruthy())
    return () => act(async () => refresh())
  }

  it("连着刷新两次：先发的那次回得晚，成了也好、没成也好都不算", async () => {
    const refresh = await mountWithRefresh()
    const slow = deferred<unknown[]>()
    const broken = deferred<unknown[]>()
    api.expertsList
      .mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(() => broken.promise)
      .mockResolvedValue([expert("newer", "新的", 1)])
    await refresh()
    await refresh()
    await refresh()
    await waitFor(() => expect(row("newer")).toBeTruthy())

    await act(async () => slow.resolve([expert("stale", "旧的", 1)]))
    await act(async () => broken.reject(new Error("stale failure")))
    expect(row("newer")).toBeTruthy()
    expect(row("stale")).toBeNull()
    expect(screen.queryByText(/stale failure/)).toBeNull()
  })

  it("OfficeCLI 的版本也以后一次为准", async () => {
    const at = (version: string) => ({ installed: true, version, path: "/x" })
    api.officecliDetect.mockResolvedValue(at("1.0.0"))
    const refresh = await mountWithRefresh()
    await screen.findByText("OfficeCLI 1.0.0")
    const slow = deferred<unknown>()
    api.officecliDetect
      .mockImplementationOnce(() => slow.promise)
      .mockResolvedValue(at("3.0.0"))
    await refresh()
    await refresh()
    await screen.findByText("OfficeCLI 3.0.0")
    await act(async () => slow.resolve(at("2.0.0")))
    expect(screen.getByText("OfficeCLI 3.0.0")).toBeTruthy()
  })
})

it("改过开关以后，输入框里那几个智能体的技能名单要重读", async () => {
  await ready()
  await userEvent.click(rowSwitch("systematic-debugging"))
  await waitFor(() =>
    expect(new Set(invalidate.mock.calls.map(([a]) => a))).toEqual(
      new Set(["claude_code", "codex", "grok"])
    )
  )
})

describe("界面那一组", () => {
  it("用户自己的技能占着名字：开关不可用，点标记打开占着的那一个", async () => {
    api.generativeUiSkillInfo.mockResolvedValue({
      id: "ui-render",
      conflict: true,
    })
    api.customList.mockResolvedValue([
      {
        id: "ui-render",
        name: "ui-render",
        description: null,
        centralPath: "/home/u/.codeg/skills/ui-render",
        backupOf: null,
      },
    ])
    const onOpenMine = vi.fn()
    mount({ onOpenMine })
    await waitFor(() => expect(groupOf("ui")).toBeTruthy())
    await openGroup("ui", "界面")
    await waitFor(() => expect(row("ui-render")).toBeTruthy())
    expect(row("ui-render")).toHaveTextContent("名称被占用")
    expect(rowSwitch("ui-render").hasAttribute("disabled")).toBe(true)
    await userEvent.click(
      await within(row("ui-render")).findByRole("button", {
        name: "名称被占用：打开你自己的「ui-render」",
      })
    )
    expect(onOpenMine).toHaveBeenCalledWith("ui-render")
  })

  it("点名字看智能体读到的正文，开头那几行设置不显示", async () => {
    api.generativeUiReadContent.mockResolvedValue(
      "---\nname: ui-render\n---\n\n先画草图\n"
    )
    await ready()
    await openGroup("ui", "界面")
    await userEvent.click(
      within(row("ui-render")).getByRole("button", {
        name: zhCN.GenerativeUiSettings.skillName,
      })
    )
    const panel = await screen.findByRole("dialog")
    expect(await within(panel).findByText("先画草图")).toBeTruthy()
    expect(panel).not.toHaveTextContent("name: ui-render")
  })
})
