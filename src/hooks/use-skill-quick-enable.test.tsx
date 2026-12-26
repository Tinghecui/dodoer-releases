import { act, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type {
  AcpAgentInfo,
  AgentType,
  ExpertInstallStatus,
  LinkOp,
  LinkOpResult,
} from "@/lib/types"

const toastSuccess = vi.fn()
const toastError = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    warning: vi.fn(),
  },
}))

vi.mock("next-intl", () => ({
  useLocale: () => "zh-CN",
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values?.skill
      ? `${key}:${values.skill}`
      : values?.agents
        ? `${key}:${values.agents}:${values.reason}`
        : key,
}))

const api = vi.hoisted(() => ({
  acpListAgents: vi.fn(),
  acpListConnections: vi.fn(),
  expertsApplyLinks: vi.fn(),
  scienceApplyLinks: vi.fn(),
  officecliSkillApplyLinks: vi.fn(),
  openSettingsWindow: vi.fn(),
}))
vi.mock("@/lib/api", () => api)

const snapshot = vi.hoisted(() => ({
  peek: vi.fn(),
  refresh: vi.fn(),
}))
vi.mock("@/hooks/use-enabled-skill-ids", () => ({
  peekEnabledSkillSnapshot: () => snapshot.peek(),
  refreshEnabledSkillSnapshot: () => snapshot.refresh(),
}))
vi.mock("@/hooks/use-agent-skills", () => ({
  invalidateAgentSkillsCache: vi.fn(),
}))

const pickup = vi.hoisted(() => ({ value: "new_session" }))
vi.mock("@/lib/skill-agents", async (original) => ({
  ...(await original<typeof import("@/lib/skill-agents")>()),
  skillPickupFor: () => pickup.value,
}))

function agent(over: Partial<AcpAgentInfo>): AcpAgentInfo {
  return {
    agent_type: "claude_code",
    enabled: true,
    available: true,
    installed_version: "1.0.0",
    skills_capable: true,
    env: {},
    ...over,
  } as AcpAgentInfo
}
import {
  SkillSessionProvider,
  useSkillQuickEnable,
  type SkillSessionControl,
} from "./use-skill-quick-enable"

const ok = (ops: LinkOp[]): LinkOpResult[] =>
  ops.map((op) => ({
    expertId: op.expertId,
    agentType: op.agentType,
    ok: true,
    status: null,
    error: null,
  }))

function linked(agentType: string): ExpertInstallStatus {
  return {
    expertId: "systematic-debugging",
    agentType,
    state: "linked_to_codeg",
    linkPath: "",
    targetPath: null,
    expectedTargetPath: "",
    copyMode: false,
  }
}

const skill = { id: "systematic-debugging", label: "系统化调试" }

function mount(session?: SkillSessionControl) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SkillSessionProvider value={session ?? null}>
      {children}
    </SkillSessionProvider>
  )
  return renderHook(() => useSkillQuickEnable("claude_code"), { wrapper })
}

beforeEach(() => {
  vi.clearAllMocks()
  pickup.value = "new_session"
  api.acpListAgents.mockResolvedValue([
    agent({ agent_type: "claude_code" }),
    agent({ agent_type: "codex" }),
    agent({ agent_type: "grok", installed_version: null }),
  ])
  api.acpListConnections.mockResolvedValue([])
  api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) => ok(ops))
  api.openSettingsWindow.mockResolvedValue(undefined)
  snapshot.peek.mockReturnValue([])
  snapshot.refresh.mockResolvedValue(undefined)
})

describe("带锁的技能点一下直接启用", () => {
  it("给所有在用的智能体启用，成功后放进输入框，不打开设置", async () => {
    const use = vi.fn()
    const { result } = mount()
    await act(() =>
      result.current.enableThenUse("experts", skill, use, vi.fn())
    )

    // 当前这个先开，成了才轮到别的
    expect(api.expertsApplyLinks.mock.calls.map(([ops]) => ops)).toEqual([
      [{ expertId: skill.id, agentType: "claude_code", enable: true }],
      [{ expertId: skill.id, agentType: "codex", enable: true }],
    ])
    expect(use).toHaveBeenCalledTimes(1)
    expect(snapshot.refresh).toHaveBeenCalled()
    expect(api.openSettingsWindow).not.toHaveBeenCalled()
    expect(toastSuccess.mock.calls[0][0]).toBe("done:系统化调试")
  })

  it("智能体列表问不到：只给当前这个开", async () => {
    api.acpListAgents.mockRejectedValue(new Error("offline"))
    const use = vi.fn()
    const { result } = mount()
    await act(() =>
      result.current.enableThenUse("experts", skill, use, vi.fn())
    )
    expect(api.expertsApplyLinks.mock.calls[0][0]).toEqual([
      { expertId: skill.id, agentType: "claude_code", enable: true },
    ])
    expect(use).toHaveBeenCalledTimes(1)
  })

  it("各套技能走各自的接口", async () => {
    api.officecliSkillApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
      ok(ops)
    )
    const { result } = mount()
    await act(() =>
      result.current.enableThenUse(
        "office",
        { id: "docx", label: "Word" },
        vi.fn(),
        vi.fn()
      )
    )
    expect(api.officecliSkillApplyLinks).toHaveBeenCalled()
    expect(api.expertsApplyLinks).not.toHaveBeenCalled()
  })

  it("当前智能体启用不了：不放技能，提示里有去设置的按钮", async () => {
    api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
      ok(ops).map((r) =>
        r.agentType === "claude_code"
          ? { ...r, ok: false, error: "blocked by a real directory" }
          : r
      )
    )
    const use = vi.fn()
    const { result } = mount()
    await act(() =>
      result.current.enableThenUse("experts", skill, use, vi.fn())
    )

    expect(use).not.toHaveBeenCalled()
    expect(toastSuccess).not.toHaveBeenCalled()
    // 别的智能体没去碰：用户看到的是没成，不能悄悄给别的开了
    expect(
      api.expertsApplyLinks.mock.calls.flatMap(([ops]) =>
        ops.map((op: LinkOp) => op.agentType)
      )
    ).toEqual(["claude_code"])
    const [title, options] = toastError.mock.calls[0]
    expect(title).toBe("failed:系统化调试")
    expect(options.description).toBe("blocked by a real directory")
    options.action.onClick()
    expect(api.openSettingsWindow).toHaveBeenCalledWith("experts", {
      skill: skill.id,
    })
  })

  it.each([
    [
      "a real directory already exists at '/home/u/.claude/skills/x' — delete or rename it first",
      "failures.folder",
    ],
    ["io error: Permission denied (os error 13)", "failures.permission"],
    ["io error: No space left on device (os error 28)", "failures.diskFull"],
  ])("常见的失败原因用界面上的话说：%s", async (error, key) => {
    api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
      ok(ops).map((r) => ({ ...r, ok: false, error }))
    )
    const { result } = mount()
    await act(() =>
      result.current.enableThenUse("experts", skill, vi.fn(), vi.fn())
    )
    expect(toastError.mock.calls[0][1].description).toBe(key)
  })

  it("别的智能体那一项失败，当前这个照样能用；说一声是哪个、为什么", async () => {
    api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
      ok(ops).map((r) =>
        r.agentType === "codex" ? { ...r, ok: false, error: "nope" } : r
      )
    )
    const use = vi.fn()
    const { result } = mount()
    await act(() =>
      result.current.enableThenUse("experts", skill, use, vi.fn())
    )
    expect(use).toHaveBeenCalledTimes(1)
    expect(toastSuccess.mock.calls[0][1].description).toBe(
      "othersFailed:Codex:nope"
    )
  })

  it.each([
    ["换了智能体", "codex"],
    ["消息发出去、卡片收起来了", null],
  ] as const)(
    "启用的这会儿%s：照样启用，不放进输入框，撤销也不去动它",
    async (_, next) => {
      let finish = () => {}
      api.expertsApplyLinks.mockImplementationOnce(
        (ops: LinkOp[]) =>
          new Promise((resolve) => (finish = () => resolve(ok(ops))))
      )
      const [use, takeBack] = [vi.fn(), vi.fn()]
      const { result, rerender, unmount } = renderHook(
        ({ agentType }: { agentType: AgentType }) =>
          useSkillQuickEnable(agentType),
        { initialProps: { agentType: "claude_code" as AgentType } }
      )
      let enabling = Promise.resolve()
      act(() => {
        enabling = result.current.enableThenUse("experts", skill, use, takeBack)
      })
      await waitFor(() => expect(api.expertsApplyLinks).toHaveBeenCalled())
      if (next) rerender({ agentType: next })
      else unmount()
      finish()
      await act(() => enabling)
      expect(use).not.toHaveBeenCalled()
      expect(toastSuccess.mock.calls[0][0]).toBe("done:系统化调试")
      toastSuccess.mock.calls[0][1].action.onClick()
      expect(takeBack).not.toHaveBeenCalled()
      expect(api.expertsApplyLinks.mock.lastCall![0][0].enable).toBe(false)
    }
  )

  it("连点两下只发一次", async () => {
    const use = vi.fn()
    const { result } = mount()
    await act(async () => {
      await Promise.all([
        result.current.enableThenUse("experts", skill, use, vi.fn()),
        result.current.enableThenUse("experts", skill, use, vi.fn()),
      ])
    })
    expect(use).toHaveBeenCalledTimes(1)
    expect(api.expertsApplyLinks).toHaveBeenCalledTimes(2)
  })

  it("接口整个失败：不放技能，给去处理", async () => {
    api.expertsApplyLinks.mockRejectedValue(new Error("offline"))
    const use = vi.fn()
    const { result } = mount()
    await act(() =>
      result.current.enableThenUse("experts", skill, use, vi.fn())
    )
    expect(use).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
  })
})

describe("启用以后的会话", () => {
  it("只认新会话的智能体：没发过消息的会话先重连，再放技能", async () => {
    const order: string[] = []
    const session: SkillSessionControl = {
      fresh: true,
      reconnect: vi.fn(async () => {
        await Promise.resolve()
        order.push("reconnect")
      }),
    }
    const { result } = mount(session)
    await act(() =>
      result.current.enableThenUse(
        "experts",
        skill,
        () => order.push("use"),
        vi.fn()
      )
    )
    expect(order).toEqual(["reconnect", "use"])
  })

  it("开着的会话也认的智能体：不重连", async () => {
    pickup.value = "live"
    const session: SkillSessionControl = { fresh: true, reconnect: vi.fn() }
    const use = vi.fn()
    const { result } = mount(session)
    await act(() =>
      result.current.enableThenUse("experts", skill, use, vi.fn())
    )
    expect(session.reconnect).not.toHaveBeenCalled()
    expect(use).toHaveBeenCalledTimes(1)
  })

  it("已经发过消息的会话：不重连、不放技能，只说新会话生效", async () => {
    const session: SkillSessionControl = { fresh: false, reconnect: vi.fn() }
    const use = vi.fn()
    const { result } = mount(session)
    await act(() =>
      result.current.enableThenUse("experts", skill, use, vi.fn())
    )
    expect(session.reconnect).not.toHaveBeenCalled()
    expect(use).not.toHaveBeenCalled()
    expect(toastSuccess.mock.calls[0][1].description).toBe("newSessionOnly")
  })

  it("重连失败也不拦着用（下次连接自然是新的）", async () => {
    const session: SkillSessionControl = {
      fresh: true,
      reconnect: vi.fn().mockRejectedValue(new Error("x")),
    }
    const use = vi.fn()
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { result } = mount(session)
    await act(() =>
      result.current.enableThenUse("experts", skill, use, vi.fn())
    )
    expect(use).toHaveBeenCalledTimes(1)
  })
})

describe("撤销", () => {
  it("只停用这次新开的，原来就开着的不动；输入框里的也拿掉，刷新锁", async () => {
    // Codex 是在别处刚开的：点之前重读一次才看得到
    snapshot.refresh.mockImplementationOnce(async () => {
      snapshot.peek.mockReturnValue([linked("codex")])
    })
    const takeBack = vi.fn()
    const { result } = mount()
    await act(() =>
      result.current.enableThenUse("experts", skill, vi.fn(), takeBack)
    )
    expect(api.expertsApplyLinks).toHaveBeenCalledTimes(1)
    expect(takeBack).not.toHaveBeenCalled()
    expect(api.expertsApplyLinks.mock.calls[0][0]).toEqual([
      { expertId: skill.id, agentType: "claude_code", enable: true },
    ])

    snapshot.refresh.mockClear()
    await act(async () => {
      toastSuccess.mock.calls[0][1].action.onClick()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(api.expertsApplyLinks.mock.calls[1][0]).toEqual([
      { expertId: skill.id, agentType: "claude_code", enable: false },
    ])
    expect(takeBack).toHaveBeenCalledTimes(1)
    expect(snapshot.refresh).toHaveBeenCalled()
  })

  it("撤销没成：说出来，带去处理", async () => {
    const { result } = mount()
    await act(() =>
      result.current.enableThenUse("experts", skill, vi.fn(), vi.fn())
    )
    api.expertsApplyLinks.mockImplementation(async (ops: LinkOp[]) =>
      ok(ops).map((r) => ({ ...r, ok: false, error: "remove link /x: denied" }))
    )
    await act(async () => {
      toastSuccess.mock.calls[0][1].action.onClick()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(toastError.mock.calls[0][0]).toBe("undoFailed:系统化调试")
    expect(toastError.mock.calls[0][1].description).toBe(
      "remove link /x: denied"
    )
  })
})
