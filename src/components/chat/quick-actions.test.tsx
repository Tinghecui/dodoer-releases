import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type {
  AcpAgentInfo,
  ExpertInstallStatus,
  ExpertListItem,
  LinkOp,
} from "@/lib/types"

vi.mock("next-intl", () => ({
  useLocale: () => "zh-CN",
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values?.skill ? `${key}:${values.skill}` : key,
}))

const toastSuccess = vi.fn()
const toastError = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    warning: vi.fn(),
  },
}))

// 首页上哪些技能已经对哪个智能体启用，后端说了算：这里用一张表顶替
const links = vi.hoisted(() => ({ set: new Set<string>() }))
const api = vi.hoisted(() => ({
  expertsListAllInstallStatuses: vi.fn(),
  officecliSkillListAllInstallStatuses: vi.fn(),
  scienceListAllInstallStatuses: vi.fn(),
  expertsApplyLinks: vi.fn(),
  scienceApplyLinks: vi.fn(),
  officecliSkillApplyLinks: vi.fn(),
  acpListAgents: vi.fn(),
  acpListConnections: vi.fn(),
  openSettingsWindow: vi.fn(),
}))
vi.mock("@/lib/api", () => api)

function expert(id: string): ExpertListItem {
  return {
    metadata: {
      id,
      category: "debugging",
      display_name: { "zh-CN": id },
      description: { "zh-CN": "" },
      icon: "bug",
      sort_order: 1,
    },
    user_modified: false,
  } as unknown as ExpertListItem
}
vi.mock("@/hooks/use-built-in-experts", () => ({
  useBuiltInExperts: () => [
    expert("brainstorming"),
    expert("systematic-debugging"),
  ],
}))
vi.mock("@/hooks/use-appearance", () => ({
  useWelcomeQuickActions: () => ({ showWelcomeQuickActions: true }),
}))
vi.mock("@/hooks/use-agent-skills", () => ({
  invalidateAgentSkillsCache: vi.fn(),
}))
const tabs = vi.hoisted(() => ({ stored: "coding" }))
vi.mock("@/lib/quick-actions-tab-storage", () => ({
  loadQuickActionsTab: () => tabs.stored,
  saveQuickActionsTab: vi.fn(),
}))
const agents: AcpAgentInfo[] = ["claude_code", "codex"].map(
  (agent_type) =>
    ({
      agent_type,
      enabled: true,
      available: true,
      installed_version: "1.0.0",
      skills_capable: true,
      env: {},
    }) as AcpAgentInfo
)
vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: () => ({ agents, fresh: true }),
}))

function statuses(): ExpertInstallStatus[] {
  return Array.from(links.set, (key) => {
    const [expertId, agentType] = key.split(":")
    return {
      expertId,
      agentType,
      state: "linked_to_codeg" as const,
      linkPath: "",
      targetPath: null,
      expectedTargetPath: "",
      copyMode: false,
    }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
  tabs.stored = "coding"
  links.set = new Set(["brainstorming:claude_code"])
  api.expertsListAllInstallStatuses.mockImplementation(async () => statuses())
  api.officecliSkillListAllInstallStatuses.mockResolvedValue([])
  api.scienceListAllInstallStatuses.mockResolvedValue([])
  api.acpListAgents.mockResolvedValue(agents)
  api.acpListConnections.mockResolvedValue([])
  api.openSettingsWindow.mockResolvedValue(undefined)
  api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
    ops.map((op) => {
      const key = `${op.expertId}:${op.agentType}`
      if (op.enable) links.set.add(key)
      else links.set.delete(key)
      return { ...op, ok: true, status: null, error: null }
    })
  )
})

async function mount() {
  const { QuickActions } = await import("./quick-actions")
  const onSelect = vi.fn()
  render(<QuickActions onSelect={onSelect} agentType="claude_code" />)
  const card = () =>
    document.querySelector<HTMLButtonElement>(
      'button[data-skill-id="systematic-debugging"]'
    )!
  // 状态读回来以后，没启用的那张带锁
  await waitFor(() => expect(card().dataset.locked).toBe("true"))
  expect(
    document.querySelector<HTMLButtonElement>(
      'button[data-skill-id="brainstorming"]'
    )!.dataset.locked
  ).toBeUndefined()
  return { onSelect, card }
}

describe("首页带锁的卡片", () => {
  it("点一下就启用并放进输入框，不打开设置；锁不等窗口焦点就消失", async () => {
    const { onSelect, card } = await mount()
    fireEvent.click(card())

    await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1))
    expect(api.expertsApplyLinks.mock.calls.flatMap(([ops]) => ops)).toEqual([
      {
        expertId: "systematic-debugging",
        agentType: "claude_code",
        enable: true,
      },
      { expertId: "systematic-debugging", agentType: "codex", enable: true },
    ])
    expect(onSelect.mock.calls[0][0].skill.id).toBe("systematic-debugging")
    // 启用要等一会儿：带上点的那一刻，这会儿写的字不会被卡片的字换掉
    expect(onSelect.mock.calls[0][0].since).toBeLessThan(performance.now())
    expect(api.openSettingsWindow).not.toHaveBeenCalled()
    await waitFor(() => expect(card().dataset.locked).toBeUndefined())
  })

  it("带锁的卡片读作「未启用，按下启用」", async () => {
    const { card } = await mount()
    expect(card().getAttribute("aria-label")).toBe(
      "enable.locked:systematic-debugging"
    )
    expect(screen.queryByText("notEnabled.hint")).toBeNull()
  })

  it("启用不了：不放技能，提示里的按钮去设置", async () => {
    api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
      ops.map((op) => ({ ...op, ok: false, status: null, error: "blocked" }))
    )
    const { onSelect, card } = await mount()
    fireEvent.click(card())

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(onSelect).not.toHaveBeenCalled()
    toastError.mock.calls[0][1].action.onClick()
    expect(api.openSettingsWindow).toHaveBeenCalledTimes(1)
    expect(card().dataset.locked).toBe("true")
  })

  it.each([
    ["office", "officecliSkillApplyLinks"],
    ["research", "scienceApplyLinks"],
  ] as const)("%s 那一页的卡片走自己那一套的接口", async (tab, call) => {
    tabs.stored = tab
    api[call].mockImplementation(async (ops: LinkOp[]) =>
      ops.map((op) => ({ ...op, ok: true, status: null, error: null }))
    )
    const { QuickActions } = await import("./quick-actions")
    const onSelect = vi.fn()
    render(<QuickActions onSelect={onSelect} agentType="claude_code" />)
    const locked = () =>
      document.querySelector<HTMLButtonElement>('[data-locked="true"]')!
    await waitFor(() => expect(locked()).toBeTruthy())
    const id = locked().dataset.skillId
    fireEvent.click(locked())
    await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1))
    expect(api[call].mock.calls[0][0]).toEqual([
      { expertId: id, agentType: "claude_code", enable: true },
    ])
    expect(api.expertsApplyLinks).not.toHaveBeenCalled()
  })

  it("撤销以后锁回来，输入框里的也拿掉", async () => {
    const { onSelect, card } = await mount()
    fireEvent.click(card())
    await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(card().dataset.locked).toBeUndefined())

    toastSuccess.mock.calls[0][1].action.onClick()
    await waitFor(() => expect(card().dataset.locked).toBe("true"))
    expect(onSelect).toHaveBeenLastCalledWith({
      dropSkill: "systematic-debugging",
    })
    expect(api.expertsApplyLinks.mock.calls[2][0]).toEqual([
      {
        expertId: "systematic-debugging",
        agentType: "claude_code",
        enable: false,
      },
      { expertId: "systematic-debugging", agentType: "codex", enable: false },
    ])
  })
})
