/**
 * 设置 → 智能体的列表分两组（设置页体检第 7 条）：在用的放上面；没装的收进
 * 「可以添加的智能体」，默认收起，写「没装」，不用红色的「失败」。真出错的
 * 照旧是红的，和没装分得开。选中、排序、直达地址 ?agent=… 都照旧能用。
 */
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ElementType } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import {
  acpDetectAgentLocalVersion,
  acpGetAgentStatus,
  acpListAgents,
  acpListConnections,
  acpPreflight,
  acpReorderAgents,
  listModelProviders,
} from "@/lib/api"
import type { AcpAgentInfo, AgentType, ConnectionInfo } from "@/lib/types"

import { AcpAgentSettings } from "./acp-agent-settings"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? vi.fn(() => new Promise(() => {})) : value,
    ])
  )
})
const nav = vi.hoisted(() => ({ params: new URLSearchParams() }))
vi.mock("next/navigation", () => ({ useSearchParams: () => nav.params }))
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

// 同 agent-list-scroll 测试：jsdom 里拖不动，只把拖动时会触发的回调接出来
const drag = vi.hoisted(() => ({
  values: [] as unknown[],
  reorder: null as ((next: unknown[]) => void) | null,
  drop: new Map<string, () => void>(),
}))
vi.mock("motion/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("motion/react")>()
  const { createElement } = await import("react")
  function Group(props: Record<string, unknown>) {
    drag.values = props.values as unknown[]
    drag.reorder = props.onReorder as (next: unknown[]) => void
    return createElement(actual.Reorder.Group as ElementType, props)
  }
  function Item(props: Record<string, unknown>) {
    drag.drop.set(
      props["data-agent-type"] as string,
      props.onDragEnd as () => void
    )
    return createElement(actual.Reorder.Item as ElementType, props)
  }
  return { ...actual, Reorder: { Group, Item } }
})

function agent(overrides: Partial<AcpAgentInfo>): AcpAgentInfo {
  return {
    agent_type: "gemini",
    skills_capable: true,
    registry_id: "gemini",
    registry_version: "0.60.0",
    supports_custom_version: true,
    name: "Gemini CLI",
    description: "",
    available: true,
    distribution_type: "npx",
    is_acp_adapter: false,
    custom_source: null,
    enabled: true,
    sort_order: 0,
    installed_version: "0.60.0",
    host_tools_agent_mode: false,
    env: {},
    config_json: null,
    config_file_path: null,
    codex_auth_json: null,
    cline_secrets_json: null,
    codex_config_toml: null,
    codex_model_catalog: null,
    codex_sandbox_settings: null,
    grok_config_toml: null,
    grok_settings: null,
    hermes_config_yaml: null,
    cursor_cli_config_json: null,
    cursor_settings: null,
    model_provider_id: null,
    icon_url: null,
    ...overrides,
  }
}

// 顺序故意把没装的排在前面：分组以后它们要到下面去
const CLINE = agent({
  agent_type: "cline",
  registry_id: "cline",
  name: "Cline",
  sort_order: 0,
  installed_version: null,
})
const GEMINI = agent({ sort_order: 1 })
const KIRO = agent({
  agent_type: "kiro",
  registry_id: "kiro",
  name: "Kiro",
  sort_order: 2,
  installed_version: null,
  enabled: false,
})
const GROK = agent({
  agent_type: "grok",
  registry_id: "grok-build",
  registry_version: "1.0.41",
  name: "Grok",
  sort_order: 3,
  installed_version: "1.0.41",
})
// 装着、但这个大版本用不了：真出错
const OPENCODE = agent({
  agent_type: "open_code",
  registry_id: "opencode",
  registry_version: "1.18.33",
  name: "OpenCode",
  distribution_type: "binary",
  sort_order: 4,
  installed_version: "1.18.33",
})

function row(agentType: AgentType) {
  return document.querySelector<HTMLElement>(`[data-agent-type="${agentType}"]`)
}
function rowOrder() {
  return Array.from(document.querySelectorAll("[data-agent-type]"), (element) =>
    element.getAttribute("data-agent-type")
  )
}
const badge = (agentType: AgentType) =>
  row(agentType)?.querySelector<HTMLElement>("[data-agent-status]") ?? null

async function renderPanel(
  agents: AcpAgentInfo[],
  opts: { connections?: ConnectionInfo[]; zh?: boolean } = {}
) {
  vi.mocked(acpListAgents).mockResolvedValue(agents)
  vi.mocked(listModelProviders).mockResolvedValue([])
  vi.mocked(acpListConnections).mockResolvedValue(opts.connections ?? [])
  // 预检查完了：没有额外的检查项，版本读不出来的还是读不出来
  vi.mocked(acpPreflight).mockImplementation(async (agentType) => ({
    agent_type: agentType,
    agent_name: agentType,
    passed: true,
    checks: [],
    adapter: null,
  }))
  vi.mocked(acpDetectAgentLocalVersion).mockResolvedValue(null)
  vi.mocked(acpGetAgentStatus).mockImplementation(async (agentType) => ({
    agent_type: agentType,
    available:
      agents.find((item) => item.agent_type === agentType)?.available ?? true,
    enabled: true,
    installed_version: null,
    is_acp_adapter: false,
  }))
  const tree = () => (
    <NextIntlClientProvider
      locale={opts.zh ? "zh-CN" : "en"}
      messages={opts.zh ? (zhMessages as typeof enMessages) : enMessages}
    >
      <AcpAgentSettings />
    </NextIntlClientProvider>
  )
  const view = render(tree())
  await screen.findByText(opts.zh ? "智能体列表" : "Agent List")
  // 等预检都回来，徽标不再是「检测中」
  await waitFor(() =>
    expect(document.querySelector(".animate-spin")).toBeNull()
  )
  // 地址变了（直达链接点到已经开着的设置窗口）：照新的地址再画一次
  return { rerender: () => view.rerender(tree()) }
}

// 这个平台没有它的程序包
const ANTIGRAVITY = agent({
  agent_type: "antigravity",
  registry_id: "antigravity",
  name: "Antigravity",
  distribution_type: "binary",
  available: false,
  sort_order: 5,
  installed_version: null,
})
const scrolledTo = () =>
  (vi.mocked(Element.prototype.scrollIntoView).mock.contexts as Element[]).map(
    (element) => element.getAttribute("data-agent-type")
  )

const addable = () => screen.getByRole("button", { name: /Agents you can add/ })

beforeEach(() => {
  vi.resetAllMocks()
  nav.params = new URLSearchParams()
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("AcpAgentSettings：在用的和没装的分开", () => {
  it("装好的在上面；没装的收进「可以添加的智能体」，默认收起，写着有几个", async () => {
    await renderPanel([CLINE, GEMINI, KIRO, GROK])
    expect(rowOrder()).toEqual(["gemini", "grok"])
    const group = addable()
    expect(group.getAttribute("aria-expanded")).toBe("false")
    expect(group.textContent).toContain("2")
    // 默认选中的是上面第一个，不是排序号最小的那个没装的
    await waitFor(() =>
      expect(row("gemini")?.className).toContain("border-primary/60")
    )
  })

  it("点开以后列出没装的：写「Not installed」，不是红色的「Fail」", async () => {
    await renderPanel([CLINE, GEMINI, KIRO, GROK])
    await userEvent.setup().click(addable())
    expect(addable().getAttribute("aria-expanded")).toBe("true")
    expect(rowOrder()).toEqual(["gemini", "grok", "cline", "kiro"])
    for (const type of ["cline", "kiro"] as const) {
      expect(badge(type)?.textContent).toContain("Not installed")
      expect(badge(type)?.textContent).not.toContain("Fail")
      expect(badge(type)?.className).not.toContain("red")
    }
    // 没装的行带橙点（和首页智能体那一排的橙点同一个意思），没有拖动手柄
    expect(
      row("cline")?.querySelector("[data-agent-not-installed]")
    ).toBeTruthy()
    expect(
      row("gemini")?.querySelector("[data-agent-not-installed]")
    ).toBeNull()
    expect(
      row("cline")?.querySelector<HTMLElement>("button[aria-label^='Drag']")
        ?.hidden ?? true
    ).toBe(true)
    expect(
      row("gemini")?.querySelector<HTMLElement>("button[aria-label^='Drag']")
        ?.hidden
    ).toBe(false)
    // 再点收起
    await userEvent.setup().click(addable())
    expect(rowOrder()).toEqual(["gemini", "grok"])
  })

  it("简体中文写「没装」和「可以添加的智能体」", async () => {
    await renderPanel([CLINE, GEMINI], { zh: true })
    const group = screen.getByRole("button", { name: /可以添加的智能体/ })
    await userEvent.setup().click(group)
    expect(badge("cline")?.textContent).toContain("没装")
    expect(badge("cline")?.textContent).not.toContain("失败")
  })

  it("真出错的（装着但用不了）留在上面，照旧是红色的「Fail」", async () => {
    await renderPanel([CLINE, GEMINI, OPENCODE])
    expect(rowOrder()).toEqual(["gemini", "open_code"])
    expect(badge("open_code")?.textContent).toContain("Fail")
    expect(badge("open_code")?.className).toContain("red")
    expect(badge("gemini")?.className).not.toContain("red")
  })

  it("读不出版本、但启用着而且有会话在用的：算在用，放上面", async () => {
    await renderPanel([CLINE, GEMINI, KIRO], {
      connections: [{ id: "c1", agent_type: "cline", status: "connected" }],
    })
    await waitFor(() => expect(rowOrder()).toEqual(["cline", "gemini"]))
    expect(addable().textContent).toContain("1")
  })

  it("全都没装：没有上面那一组，下面那组自己展开，选中第一个", async () => {
    await renderPanel([CLINE, KIRO])
    await waitFor(() => expect(rowOrder()).toEqual(["cline", "kiro"]))
    expect(addable().getAttribute("aria-expanded")).toBe("true")
    expect(row("cline")?.className).toContain("border-primary/60")
  })

  it("没有没装的：不画「可以添加的智能体」", async () => {
    await renderPanel([GEMINI, GROK])
    expect(
      screen.queryByRole("button", { name: /Agents you can add/ })
    ).toBeNull()
  })

  it("直达地址 ?agent= 指到没装的：那一组展开，选中并滚到它", async () => {
    nav.params = new URLSearchParams("agent=kiro")
    await renderPanel([CLINE, GEMINI, KIRO, GROK])
    await waitFor(() =>
      expect(row("kiro")?.className).toContain("border-primary/60")
    )
    expect(addable().getAttribute("aria-expanded")).toBe("true")
    const scrolled = (
      vi.mocked(Element.prototype.scrollIntoView).mock.contexts as Element[]
    ).map((element) => element.getAttribute("data-agent-type"))
    expect(scrolled).toContain("kiro")
  })

  it("直达地址 ?agent= 指到在用的：照旧选中，下面那组不展开", async () => {
    nav.params = new URLSearchParams("agent=grok")
    await renderPanel([CLINE, GEMINI, KIRO, GROK])
    await waitFor(() =>
      expect(row("grok")?.className).toContain("border-primary/60")
    )
    expect(addable().getAttribute("aria-expanded")).toBe("false")
  })

  it("点没装的那一行能选中；选中的在收起的组里时不会被换掉", async () => {
    await renderPanel([CLINE, GEMINI, KIRO, GROK])
    const user = userEvent.setup()
    await user.click(addable())
    await user.click(row("kiro")!)
    expect(row("kiro")?.className).toContain("border-primary/60")
    await user.click(addable())
    await user.click(addable())
    expect(row("kiro")?.className).toContain("border-primary/60")
  })

  // 徽标和分组问的是同一个函数：进了「在用」那一组的，徽标不能写「没装」
  it("读不出版本、但启用着而且有会话连着的：徽标不写「没装」，也没有橙点", async () => {
    await renderPanel([CLINE, GEMINI, KIRO], {
      connections: [{ id: "c1", agent_type: "cline", status: "connected" }],
    })
    await waitFor(() => expect(rowOrder()).toEqual(["cline", "gemini"]))
    expect(badge("cline")?.getAttribute("data-agent-status")).not.toBe(
      "not_installed"
    )
    expect(badge("cline")?.textContent).not.toContain("Not installed")
    expect(row("cline")?.querySelector("[data-agent-not-installed]")).toBeNull()
    // 对照：没有会话连着的那个照旧是「没装」
    await userEvent.setup().click(addable())
    expect(badge("kiro")?.getAttribute("data-agent-status")).toBe(
      "not_installed"
    )
  })

  it("这个平台用不了的：写「这个平台用不了」，不写「没装」，没有橙点和安装按钮", async () => {
    await renderPanel([GEMINI, KIRO, ANTIGRAVITY])
    const user = userEvent.setup()
    await user.click(addable())
    expect(rowOrder()).toEqual(["gemini", "kiro", "antigravity"])
    const status = badge("antigravity")
    expect(status?.getAttribute("data-agent-status")).toBe("unsupported")
    expect(status?.textContent).toContain("Not available on this platform")
    expect(status?.textContent).not.toContain("Not installed")
    expect(status?.className).not.toContain("red")
    expect(
      row("antigravity")?.querySelector("[data-agent-not-installed]")
    ).toBeNull()
    // 选中它：右边没有「安装」
    await user.click(row("antigravity")!)
    expect(row("antigravity")?.className).toContain("border-primary/60")
    expect(screen.queryByRole("button", { name: /^Install/ })).toBeNull()
    // 对照：没装的那个有
    await user.click(row("kiro")!)
    await waitFor(() =>
      expect(
        screen.queryAllByRole("button", { name: /^Install/ }).length
      ).toBeGreaterThan(0)
    )
  })

  it("这个平台用不了的：排在「可以添加的智能体」最后面，没有绿点", async () => {
    // 它的排序号在没装的那个前面，启用着
    const early = agent({ ...ANTIGRAVITY, sort_order: 0, enabled: true })
    await renderPanel([early, GEMINI, KIRO, CLINE])
    await userEvent.setup().click(addable())
    expect(rowOrder()).toEqual(["gemini", "cline", "kiro", "antigravity"])
    expect(row("antigravity")?.querySelector(".bg-emerald-500")).toBeNull()
    // 对照：装着、启用着的有绿点
    expect(row("gemini")?.querySelector(".bg-emerald-500")).not.toBeNull()
  })

  it("简体中文写「这个平台用不了」", async () => {
    await renderPanel([GEMINI, ANTIGRAVITY], { zh: true })
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /可以添加的智能体/ }))
    expect(badge("antigravity")?.textContent).toContain("这个平台用不了")
  })

  // 展开、收起那一组只是看一眼下面有什么，列表不该跳回选中的那一行
  it("点「可以添加的智能体」展开、收起时不滚动列表", async () => {
    await renderPanel([CLINE, GEMINI, KIRO, GROK])
    await waitFor(() =>
      expect(row("gemini")?.className).toContain("border-primary/60")
    )
    const user = userEvent.setup()
    vi.mocked(Element.prototype.scrollIntoView).mockClear()
    await user.click(addable())
    expect(addable().getAttribute("aria-expanded")).toBe("true")
    await user.click(addable())
    await user.click(addable())
    expect(scrolledTo()).toEqual([])
    // 选中变了才滚
    await user.click(row("kiro")!)
    expect(scrolledTo()).toEqual(["kiro"])
    // 选中的就在那一组里，收起再展开也不滚
    vi.mocked(Element.prototype.scrollIntoView).mockClear()
    await user.click(addable())
    await user.click(addable())
    expect(scrolledTo()).toEqual([])
  })

  it("手动收起以后，直达地址 ?agent= 指到那一组里的：照样展开、选中、滚到它", async () => {
    const view = await renderPanel([CLINE, GEMINI, KIRO, GROK])
    const user = userEvent.setup()
    // 点开再收起：这一组现在是「我说收起」
    await user.click(addable())
    await user.click(addable())
    expect(addable().getAttribute("aria-expanded")).toBe("false")
    vi.mocked(Element.prototype.scrollIntoView).mockClear()

    nav.params = new URLSearchParams("agent=kiro")
    view.rerender()
    await waitFor(() =>
      expect(addable().getAttribute("aria-expanded")).toBe("true")
    )
    expect(row("kiro")?.className).toContain("border-primary/60")
    expect(scrolledTo()).toContain("kiro")
  })

  it("直达地址 ?agent= 指到本来就选中的那一行：也滚到它", async () => {
    const view = await renderPanel([CLINE, GEMINI, KIRO, GROK])
    await waitFor(() =>
      expect(row("gemini")?.className).toContain("border-primary/60")
    )
    vi.mocked(Element.prototype.scrollIntoView).mockClear()

    nav.params = new URLSearchParams("agent=gemini")
    view.rerender()
    await waitFor(() => expect(scrolledTo()).toEqual(["gemini"]))
    // 同一个地址再画一遍不重复滚
    view.rerender()
    expect(scrolledTo()).toEqual(["gemini"])
  })

  it("拖动只排上面那组；存的是整份顺序，没装的接在后面、不丢", async () => {
    vi.mocked(acpReorderAgents).mockResolvedValue(undefined)
    await renderPanel([CLINE, GEMINI, KIRO, GROK])
    expect(
      (drag.values as AcpAgentInfo[]).map((value) => value.agent_type)
    ).toEqual(["gemini", "grok"])
    const byType = new Map(
      (drag.values as AcpAgentInfo[]).map((value) => [value.agent_type, value])
    )
    act(() => drag.reorder?.([byType.get("grok"), byType.get("gemini")]))
    expect(rowOrder()).toEqual(["grok", "gemini"])
    await act(async () => {
      drag.drop.get("grok")?.()
    })
    expect(acpReorderAgents).toHaveBeenCalledWith([
      "grok",
      "gemini",
      "cline",
      "kiro",
    ])
    // 没装的还在
    await userEvent.setup().click(addable())
    expect(rowOrder()).toEqual(["grok", "gemini", "cline", "kiro"])
  })
})
