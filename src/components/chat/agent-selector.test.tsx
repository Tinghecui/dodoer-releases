import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// MUST mock the hook BEFORE importing the component under test.
vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: vi.fn(),
}))
// 现在有哪些会话连着（首页的橙点要看）：平时一个都没有
const live = vi.hoisted(() => ({
  list: vi.fn(async (): Promise<unknown> => []),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  acpListConnections: live.list,
}))

import { AgentSelector } from "./agent-selector"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import enMessages from "@/i18n/messages/en.json"
import { getAgentLabel, setCustomAgentDisplay } from "@/lib/custom-agents"
import type { AcpAgentInfo, AgentType } from "@/lib/types"

const mockUseAcpAgents = vi.mocked(useAcpAgents)

function agent(
  agentType: AgentType,
  overrides: Partial<AcpAgentInfo> = {}
): AcpAgentInfo {
  return {
    agent_type: agentType,
    skills_capable: true,
    registry_id: `${agentType}-registry`,
    registry_version: null,
    supports_custom_version: false,
    name: agentType,
    description: "",
    available: true,
    distribution_type: "system",
    is_acp_adapter: false,
    custom_source: null,
    enabled: true,
    sort_order: 0,
    installed_version: null,
    host_tools_agent_mode: false,
    env: {},
    config_json: null,
    config_file_path: null,
    codex_auth_json: null,
    codex_config_toml: null,
    codex_model_catalog: null,
    codex_sandbox_settings: null,
    grok_config_toml: null,
    grok_settings: null,
    cline_secrets_json: null,
    hermes_config_yaml: null,
    cursor_cli_config_json: null,
    cursor_settings: null,
    model_provider_id: null,
    icon_url: null,
    ...overrides,
  }
}

function renderWithIntl(ui: React.ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

beforeAll(() => {
  // jsdom doesn't implement ResizeObserver; the component constructs one in
  // a useEffect to drive the sliding-indicator animation. Stub before any
  // test renders so render() doesn't throw.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

/**
 * jsdom has no layout engine, so the overflow math would otherwise see zeros
 * everywhere. Feed it widths keyed off `data-slot`, which is exactly what the
 * component measures: the wrapper (how much room there is), an icon-only pill
 * (the unit every fit is counted in) and the "more" button.
 *
 * `offsetWidth`, not `getBoundingClientRect`: the component measures in LAYOUT
 * px so its arithmetic stays correct under a CSS transform (a canvas card at
 * 60% zoom). Stubbing the rect instead would make these tests pass against code
 * that is wrong everywhere a transform exists.
 */
function stubLayout({
  wrapper = 300,
  pill = 38,
  more = 32,
}: { wrapper?: number; pill?: number; more?: number } = {}) {
  return vi
    .spyOn(HTMLElement.prototype, "offsetWidth", "get")
    .mockImplementation(function (this: HTMLElement) {
      const slot = this.dataset.slot
      return slot === "agent-selector"
        ? wrapper
        : slot === "agent-pill"
          ? pill
          : slot === "agent-selector-more"
            ? more
            : 0
    })
}

const MANY_AGENTS: AgentType[] = [
  "claude_code",
  "codex",
  "open_code",
  "gemini",
  "open_claw",
  "cline",
  "hermes",
  "code_buddy",
  "kimi_code",
  "pi",
  "grok",
  "cursor",
  "deepseek",
]

function pills(container: HTMLElement) {
  return Array.from(container.querySelectorAll('[data-slot="agent-pill"]'))
}

beforeEach(() => {
  mockUseAcpAgents.mockReset()
  vi.restoreAllMocks()
})

describe("AgentSelector", () => {
  it("shows the empty state when no enabled agents are returned", () => {
    mockUseAcpAgents.mockReturnValue({
      agents: [],
      fresh: true,
      refresh: async () => {},
    })
    const onOpenSettings = vi.fn()
    renderWithIntl(
      <AgentSelector
        onSelect={() => {}}
        onOpenAgentsSettings={onOpenSettings}
      />
    )
    expect(screen.getByText("No enabled agents")).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole("button", { name: "Open Agents settings" })
    )
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it("clicking an available agent invokes onSelect with its agent_type", () => {
    mockUseAcpAgents.mockReturnValue({
      agents: [agent("claude_code"), agent("codex")],
      fresh: true,
      refresh: async () => {},
    })
    const onSelect = vi.fn()
    renderWithIntl(
      <AgentSelector
        defaultAgentType="claude_code"
        onSelect={onSelect}
        onFallback={vi.fn()}
      />
    )
    // The agent_type's display label comes from AGENT_LABELS; clicking the
    // codex button by role/title is the most stable selector.
    const buttons = screen.getAllByRole("button")
    // First button is the selected (claude_code), second is codex.
    fireEvent.click(buttons[1])
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith("codex")
  })

  it("fires onFallback (not onSelect) when the preferred agent is unavailable", async () => {
    // Regression guard: this is the fix path for stale-default resolution.
    // If onFallback is supplied it must receive the substitute; onSelect
    // must NOT fire, because the caller treats onSelect as a confirmed user
    // choice (which would mask a downstream correction effect).
    mockUseAcpAgents.mockReturnValue({
      agents: [
        agent("claude_code", { available: false }),
        agent("codex"),
        agent("gemini"),
      ],
      fresh: true,
      refresh: async () => {},
    })
    const onSelect = vi.fn()
    const onFallback = vi.fn()
    renderWithIntl(
      <AgentSelector
        defaultAgentType="claude_code"
        onSelect={onSelect}
        onFallback={onFallback}
      />
    )
    await waitFor(() => {
      expect(onFallback).toHaveBeenCalledTimes(1)
    })
    expect(onFallback).toHaveBeenCalledWith("codex")
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("falls back through onSelect when onFallback is not provided (legacy)", async () => {
    // Without onFallback, the auto-pick must still surface as onSelect for
    // backwards compatibility with older call sites.
    mockUseAcpAgents.mockReturnValue({
      agents: [agent("codex"), agent("gemini")],
      fresh: true,
      refresh: async () => {},
    })
    const onSelect = vi.fn()
    renderWithIntl(
      <AgentSelector defaultAgentType={undefined} onSelect={onSelect} />
    )
    await waitFor(() => {
      expect(onSelect).toHaveBeenCalled()
    })
    expect(onSelect).toHaveBeenCalledWith("codex")
  })

  it("isolates the pill row so its z-10 can't paint over the composer's slash menu", () => {
    // 按钮的 z-10 只用来压住滑动高亮块；外框不 isolate 的话它会漏到页面这一层，
    // 手机上 / 命令菜单往上长、盖到这一排时，图标会画在菜单上面（#1567）
    mockUseAcpAgents.mockReturnValue({
      agents: [agent("claude_code"), agent("codex")],
      fresh: true,
      refresh: async () => {},
    })
    const { container } = renderWithIntl(
      <AgentSelector defaultAgentType="claude_code" onSelect={() => {}} />
    )
    const pill = pills(container)[0] as HTMLElement
    expect(pill.className).toContain("z-10")
    const frame = pill.closest('[data-slot="agent-selector"]')
      ?.firstElementChild as HTMLElement
    expect(frame.contains(pill)).toBe(true)
    expect(frame.className.split(/\s+/)).toContain("isolate")
  })

  it("keeps the icon wrapper a flex box so the mark stays vertically centered", () => {
    // jsdom has no layout engine, so this guards the cause rather than the
    // symptom: as a bare inline box the wrapper lays the icon out on a text
    // baseline and grows by the strut's descender (20px around a 16px mark),
    // which pushes every icon ~2px above the pill's centerline while the
    // label sits dead center. Measured in a real engine; assert the class
    // here so a future markup cleanup can't silently drop it.
    mockUseAcpAgents.mockReturnValue({
      agents: [agent("codex")],
      fresh: true,
      refresh: async () => {},
    })
    renderWithIntl(
      <AgentSelector defaultAgentType="codex" onSelect={() => {}} />
    )
    const wrapper = screen.getByRole("button").firstElementChild
    expect(wrapper).toHaveClass("inline-flex")
  })

  it("keeps every agent in the row while nothing can be measured", () => {
    // No layout stub: every box reports 0, which is also what the very first
    // client render sees. Guessing a cut from that would hide agents that had
    // room all along, so the row must stay whole.
    mockUseAcpAgents.mockReturnValue({
      agents: MANY_AGENTS.map((type) => agent(type)),
      fresh: true,
      refresh: async () => {},
    })
    const { container } = renderWithIntl(
      <AgentSelector defaultAgentType="claude_code" onSelect={() => {}} />
    )
    expect(pills(container)).toHaveLength(MANY_AGENTS.length)
    expect(screen.queryByLabelText(/More agents/)).not.toBeInTheDocument()
  })

  it("collapses the agents that don't fit into the more popover", () => {
    // 300px of room, 38px per icon-only pill, 46px for the selected one
    // (38 + the 8px its wider padding adds; the label measures 0 in jsdom) and
    // 32px for the ⋯ button leaves room for 5 of the 12 unselected agents.
    stubLayout()
    mockUseAcpAgents.mockReturnValue({
      agents: MANY_AGENTS.map((type) => agent(type)),
      fresh: true,
      refresh: async () => {},
    })
    const { container } = renderWithIntl(
      <AgentSelector defaultAgentType="claude_code" onSelect={() => {}} />
    )
    expect(pills(container)).toHaveLength(6)
    expect(screen.getByLabelText("More agents (7)")).toBeInTheDocument()
  })

  it("measures in layout px, so a CSS transform can't skew the fit", () => {
    // The selector renders inside canvas cards, which the board scales. Screen
    // rects shrink with that scale; `scrollWidth` — the selected label's
    // natural width, a term in the very same sum — does not. Mixing the two
    // collapses the row at any zoom below 100% and puts the droplet somewhere
    // its pill isn't.
    //
    // The label width is what makes this test bite: with jsdom's default
    // `scrollWidth` of 0 the mismatched term vanishes and both unit systems
    // happen to cut at the same pill. Give the label a real width and the two
    // disagree loudly — 6 pills measured in layout px, 2 measured in a
    // 60%-scaled world.
    stubLayout()
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(90)
    const scale = 0.6
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const slot = this.dataset.slot
        const width =
          slot === "agent-selector"
            ? 300 * scale
            : slot === "agent-pill"
              ? 38 * scale
              : slot === "agent-selector-more"
                ? 32 * scale
                : 0
        return { width, height: 32 * scale, left: 0, top: 0 } as DOMRect
      }
    )
    mockUseAcpAgents.mockReturnValue({
      agents: MANY_AGENTS.map((type) => agent(type)),
      fresh: true,
      refresh: async () => {},
    })
    const { container } = renderWithIntl(
      <AgentSelector defaultAgentType="claude_code" onSelect={() => {}} />
    )
    // 300 - (38 + 8 + 90) - 32 = 132 → 3 more pills fit, plus the selected one.
    expect(pills(container)).toHaveLength(4)
  })

  it("keeps the selected agent in the row even when it sits past the cut", () => {
    // Regression guard for the whole point of the overflow design: an agent
    // picked out of the popover must not vanish into it. It lands at the end
    // of the row instead, still wearing the droplet.
    stubLayout()
    mockUseAcpAgents.mockReturnValue({
      agents: MANY_AGENTS.map((type) => agent(type)),
      fresh: true,
      refresh: async () => {},
    })
    const { container } = renderWithIntl(
      <AgentSelector defaultAgentType="cursor" onSelect={() => {}} />
    )
    const row = pills(container)
    expect(row).toHaveLength(6)
    const selected = row[row.length - 1]
    expect(selected).toHaveAttribute("aria-pressed", "true")
    expect(selected).toHaveTextContent(getAgentLabel("cursor"))
  })

  // Cowork: each AgentIcon carries an SVG <title> with the agent's name, so a
  // pill or option holding icon + label used to be named "Claude Code Claude
  // Code" — role+name lookups (assistive tech, the AI QA tester) missed it.
  it("names every agent once, not again through the icon's SVG title", async () => {
    stubLayout()
    mockUseAcpAgents.mockReturnValue({
      agents: MANY_AGENTS.map((type) => agent(type)),
      fresh: true,
      refresh: async () => {},
    })
    renderWithIntl(
      <AgentSelector defaultAgentType="claude_code" onSelect={() => {}} />
    )
    // The selected pill and an unselected one (its label is folded, not gone).
    expect(
      screen.getByRole("button", { name: getAgentLabel("claude_code") })
    ).toHaveAttribute("aria-pressed", "true")
    expect(
      screen.getByRole("button", { name: getAgentLabel("codex") })
    ).toHaveAttribute("aria-pressed", "false")

    fireEvent.click(screen.getByLabelText("More agents (7)"))
    expect(
      await screen.findByRole("button", { name: getAgentLabel("deepseek") })
    ).toHaveAttribute("data-slot", "agent-option")
  })

  it("selects a collapsed agent from the more popover", async () => {
    stubLayout()
    mockUseAcpAgents.mockReturnValue({
      agents: MANY_AGENTS.map((type) => agent(type)),
      fresh: true,
      refresh: async () => {},
    })
    const onSelect = vi.fn()
    const { container } = renderWithIntl(
      <AgentSelector defaultAgentType="claude_code" onSelect={onSelect} />
    )
    // `deepseek` is last in THIS fixture (which is deliberately a fixed list,
    // not `ALL_AGENT_TYPES` — the overflow count below is asserted exactly), so
    // it is certainly one of the collapsed ones and has no pill to click.
    const label = getAgentLabel("deepseek")
    expect(
      pills(container).some((pill) => pill.textContent?.includes(label))
    ).toBe(false)

    fireEvent.click(screen.getByLabelText("More agents (7)"))
    // Queried by slot; the accessible names are covered by "names every agent
    // once" below.
    await waitFor(() => {
      expect(
        document.querySelectorAll('[data-slot="agent-option"]').length
      ).toBe(7)
    })
    const option = Array.from(
      document.querySelectorAll('[data-slot="agent-option"]')
    ).find((el) => el.textContent?.includes(label))
    expect(option).toBeDefined()
    fireEvent.click(option as Element)
    expect(onSelect).toHaveBeenCalledWith("deepseek")
  })

  // 智能体一多，弹层比按钮上下的空间都高：要按可用高度封顶并能滚动，
  // 不然顶部被推出屏幕、前几项点不到（AI QA #1822）。
  it("caps the more popover to the available height and lets it scroll", async () => {
    stubLayout()
    mockUseAcpAgents.mockReturnValue({
      agents: MANY_AGENTS.map((type) => agent(type)),
      fresh: true,
      refresh: async () => {},
    })
    renderWithIntl(
      <AgentSelector defaultAgentType="claude_code" onSelect={vi.fn()} />
    )
    fireEvent.click(screen.getByLabelText("More agents (7)"))
    const popover = await waitFor(() => {
      const el = document.querySelector('[data-slot="popover-content"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    const classes = popover.className.split(/\s+/)
    expect(classes).toContain(
      "max-h-[min(var(--radix-popover-content-available-height),var(--app-vvh,100dvh))]"
    )
    expect(classes).toContain("overflow-y-auto")
  })

  // Cowork fork (AI QA #129): with no usable default, an installed agent wins
  // over one whose ACP adapter is missing, wherever it sits in the row; the
  // row keeps its order.
  it("falls back to the first installed agent, not the first available one", async () => {
    mockUseAcpAgents.mockReturnValue({
      agents: [
        agent("codex", { is_acp_adapter: true }),
        agent("gemini"),
        agent("claude_code", {
          installed_version: "0.106.0",
          is_acp_adapter: true,
        }),
      ],
      fresh: true,
      refresh: async () => {},
    })
    const onSelect = vi.fn()
    const onFallback = vi.fn()
    const { container } = renderWithIntl(
      <AgentSelector
        defaultAgentType={undefined}
        onSelect={onSelect}
        onFallback={onFallback}
      />
    )
    await waitFor(() => {
      expect(onFallback).toHaveBeenCalledWith("claude_code")
    })
    expect(onSelect).not.toHaveBeenCalled()
    const pressed = pills(container).map(
      (el) => el.getAttribute("aria-pressed") === "true"
    )
    expect(pressed).toEqual([false, false, true])
  })

  it("notifies onAgentsLoaded with the current agent list", async () => {
    const codex = agent("codex")
    mockUseAcpAgents.mockReturnValue({
      agents: [codex],
      fresh: true,
      refresh: async () => {},
    })
    const onAgentsLoaded = vi.fn()
    renderWithIntl(
      <AgentSelector
        defaultAgentType="codex"
        onSelect={() => {}}
        onAgentsLoaded={onAgentsLoaded}
      />
    )
    await waitFor(() => {
      expect(onAgentsLoaded).toHaveBeenCalled()
    })
    const calls = onAgentsLoaded.mock.calls
    const lastCall = calls[calls.length - 1]?.[0]
    expect(lastCall).toEqual([codex])
  })

  it("keeps custom accounts reachable by name in the overflow menu", async () => {
    stubLayout()
    const custom = [2, 3, 4, 5].map((slot) =>
      agent(`custom:claude-code-${slot}`, { name: `Review seat ${slot}` })
    )
    setCustomAgentDisplay(
      custom.map((a) => ({ agentType: a.agent_type, name: a.name }))
    )
    mockUseAcpAgents.mockReturnValue({
      agents: [...MANY_AGENTS.map((type) => agent(type)), ...custom],
      fresh: true,
      refresh: async () => {},
    })
    const onSelect = vi.fn()
    renderWithIntl(
      <AgentSelector defaultAgentType="claude_code" onSelect={onSelect} />
    )
    fireEvent.click(screen.getByLabelText("More agents (11)"))
    await waitFor(() =>
      expect(
        document.querySelectorAll('[data-slot="agent-option"]')
      ).toHaveLength(11)
    )
    for (const account of custom) {
      expect(
        Array.from(
          document.querySelectorAll('[data-slot="agent-option"]')
        ).some((el) => el.textContent?.includes(account.name))
      ).toBe(true)
    }
    const option = Array.from(
      document.querySelectorAll('[data-slot="agent-option"]')
    ).find((el) => el.textContent?.includes("Review seat 5"))!
    fireEvent.click(option)
    expect(onSelect).toHaveBeenCalledWith("custom:claude-code-5")
    setCustomAgentDisplay([])
  })
})

// Cowork fork (#336): 列表还没取回来（或者被限流、正在重试）时，空列表不等于
// 「没有启用的 Agent」，不能叫人去设置里开。
describe("AgentSelector before the agent list has loaded", () => {
  it("shows loading, not 'no enabled agents', while the list is not fresh", () => {
    mockUseAcpAgents.mockReturnValue({
      agents: [],
      fresh: false,
      refresh: async () => {},
    })
    renderWithIntl(
      <AgentSelector onSelect={() => {}} onOpenAgentsSettings={() => {}} />
    )
    expect(
      screen.queryByText(enMessages.Folder.chat.agentSelector.noEnabledAgents)
    ).toBeNull()
    expect(
      screen.queryByText(
        enMessages.Folder.chat.agentSelector.openAgentsSettings
      )
    ).toBeNull()
    expect(screen.getByText("Loading agents…")).toBeTruthy()
  })

  // Cowork fork (#539): 读列表失败（不是限流）时说清楚失败了、给重试，不能一直
  // 「正在加载」。
  it("shows a load-failed message with a retry button when loading failed", () => {
    const refresh = vi.fn(async () => {})
    mockUseAcpAgents.mockReturnValue({
      agents: [],
      fresh: false,
      error: "boom",
      refresh,
    })
    renderWithIntl(<AgentSelector onSelect={() => {}} />)
    expect(screen.queryByText("Loading agents…")).toBeNull()
    expect(screen.getByText("Couldn't load the agent list.")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("keeps showing loading while there is no error", () => {
    mockUseAcpAgents.mockReturnValue({
      agents: [],
      fresh: false,
      error: null,
      refresh: async () => {},
    })
    renderWithIntl(<AgentSelector onSelect={() => {}} />)
    expect(screen.getByText("Loading agents…")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
  })

  it("still says 'no enabled agents' once a loaded list has none", () => {
    mockUseAcpAgents.mockReturnValue({
      agents: [agent("codex", { enabled: false })],
      fresh: true,
      refresh: async () => {},
    })
    renderWithIntl(<AgentSelector onSelect={() => {}} />)
    expect(
      screen.getByText(enMessages.Folder.chat.agentSelector.noEnabledAgents)
    ).toBeTruthy()
  })

  // 设置页把「读不出版本、但启用着而且有会话连着」的算装着；首页的橙点要是
  // 不看会话，同一个智能体两处说法就不一样
  describe("没装的橙点和设置页一个说法", () => {
    // 那一排按列表的顺序画，一个智能体一个
    const ORDER: AgentType[] = ["claude_code", "cline", "gemini"]
    const dots = () =>
      Array.from(document.querySelectorAll('[data-slot="agent-pill"]')).flatMap(
        (pill, index) =>
          pill.querySelector(".bg-amber-500") ? [ORDER[index]] : []
      )
    const list = () => {
      mockUseAcpAgents.mockReturnValue({
        agents: ORDER.map((type, index) =>
          agent(type, {
            sort_order: index,
            installed_version: type === "claude_code" ? "2.1.0" : null,
          })
        ),
        fresh: true,
        error: null,
        refresh: async () => {},
      })
    }

    it("读不出版本、但有会话连着的：不画橙点；没有会话的照旧画", async () => {
      stubLayout({ wrapper: 600 })
      list()
      live.list.mockResolvedValue([
        { id: "c1", agent_type: "cline", status: "connected" },
      ])
      renderWithIntl(<AgentSelector onSelect={() => {}} />)
      await waitFor(() => expect(dots()).toEqual(["gemini"]))
    })

    it("问不到有哪些会话：当没有，没装的照旧画橙点", async () => {
      stubLayout({ wrapper: 600 })
      list()
      live.list.mockRejectedValue(new Error("offline"))
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      renderWithIntl(<AgentSelector onSelect={() => {}} />)
      await waitFor(() => expect(live.list).toHaveBeenCalled())
      await waitFor(() => expect(warn).toHaveBeenCalled())
      expect(dots()).toEqual(["cline", "gemini"])
      warn.mockRestore()
    })
  })
})
