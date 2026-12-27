// 设置 → 智能体：「智能体」和「模型供应商」两个标签（2026-12-25 模型供应商并进来）。
// 两边各自的内容由它们自己的测试管，这里只看摆在哪、地址和标签对不对得上。
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import ar from "@/i18n/messages/ar.json"
import de from "@/i18n/messages/de.json"
import en from "@/i18n/messages/en.json"
import es from "@/i18n/messages/es.json"
import fr from "@/i18n/messages/fr.json"
import ja from "@/i18n/messages/ja.json"
import ko from "@/i18n/messages/ko.json"
import pt from "@/i18n/messages/pt.json"
import zhCN from "@/i18n/messages/zh-CN.json"
import zhTW from "@/i18n/messages/zh-TW.json"

const ALL = { ar, de, en, es, fr, ja, ko, pt, "zh-CN": zhCN, "zh-TW": zhTW }

const m = vi.hoisted(() => ({
  search: "",
  replace: vi.fn(),
  push: vi.fn(),
  portal: true,
  capable: true as boolean | null,
  openUrl: vi.fn(),
  openWindow: vi.fn(),
  list: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: m.replace, push: m.push }),
  usePathname: () => "/settings/agents",
  useSearchParams: () => new URLSearchParams(m.search),
}))
// 两边各放一个能填字的框：切走再回来，填的字在不在，就看得出卸载过没有
vi.mock("@/components/cowork/ai-accounts-panel", () => ({
  AgentAccountsSection: () => (
    <div data-testid="accounts">
      <input aria-label="account-key" />
    </div>
  ),
}))
vi.mock("@/components/settings/acp-agent-settings", () => ({
  AcpAgentSettings: ({ active = true }: { active?: boolean }) => (
    <div data-testid="agent-list" data-active={String(active)}>
      <input aria-label="agent-env" />
    </div>
  ),
}))
vi.mock("@/lib/api", async (original) => {
  const actual = await original<Record<string, unknown>>()
  return {
    ...Object.fromEntries(
      Object.entries(actual).map(([name, value]) => [
        name,
        typeof value === "function"
          ? vi.fn(() => new Promise(() => {}))
          : value,
      ])
    ),
    listModelProviders: () => m.list(),
    openSettingsWindow: async (...args: unknown[]) => m.openWindow(...args),
  }
})
vi.mock("@/lib/cowork/info", async (original) => ({
  ...(await original<object>()),
  useCoworkInfo: () => ({ projectsRoot: null, portal: m.portal }),
}))
vi.mock("@/lib/cowork/ai-accounts", async (original) => ({
  ...(await original<object>()),
  aiAccountsCapable: () => m.capable,
}))
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<object>()),
  openUrl: async (...args: unknown[]) => m.openUrl(...args),
}))

import { COWORK_AI_ACCOUNTS_URL } from "@/lib/cowork/sign-in"
import { guardLeave } from "@/lib/leave-guard"
import { AgentsPage } from "./agents-page"

const page = () => (
  <NextIntlClientProvider locale="zh-CN" messages={zhCN}>
    <AgentsPage />
  </NextIntlClientProvider>
)
const selected = () =>
  screen.getAllByRole("tab", { selected: true }).map((tab) => tab.textContent)
/** 地址换成了什么：路径，和参数（先后不算） */
function went() {
  expect(m.push).not.toHaveBeenCalled()
  expect(m.replace).toHaveBeenCalledTimes(1)
  const url = new URL(m.replace.mock.calls[0][0], "http://x.test")
  return { path: url.pathname, params: Object.fromEntries(url.searchParams) }
}

beforeEach(() => {
  m.search = ""
  m.portal = true
  m.capable = true
  m.list.mockReset().mockResolvedValue([])
  for (const fn of [m.replace, m.push, m.openUrl, m.openWindow]) fn.mockReset()
})

describe("设置 → 智能体", () => {
  it("页标题一个、标记一个；默认是「智能体」，「模型和账户」在它里面", () => {
    render(page())
    expect(
      screen.getAllByRole("heading").map((heading) => heading.textContent)
    ).toEqual(["智能体"])
    expect(
      document.querySelectorAll('[data-scope-mark="account"]')
    ).toHaveLength(1)
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "智能体",
      "模型供应商",
    ])
    expect(selected()).toEqual(["智能体"])
    const panel = within(screen.getByRole("tabpanel"))
    const accounts = panel.getByTestId("accounts")
    const list = panel.getByTestId("agent-list")
    expect(
      accounts.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(m.list).not.toHaveBeenCalled()
  })

  // 手机横着拿时宽度过了 768，走的还是手机布局：按宽度分就会漏掉它
  it("放不下时整个标签往下滚，列表和详情有保底高度；不分窗口多宽", () => {
    render(page())
    expect(screen.getByRole("tabpanel")).toHaveClass("overflow-y-auto")
    const list = screen.getByTestId("agent-list").parentElement
    expect(list).toHaveClass("min-h-[28rem]", "flex-1")
    // 留着它，两个最小高度谁生效要看样式表里的先后
    expect(list).not.toHaveClass("min-h-0")
  })

  it("?tab=providers 打开就是「模型供应商」；标题和标记还是整页那一个", async () => {
    m.search = "tab=providers"
    render(page())
    expect(selected()).toEqual(["模型供应商"])
    expect(
      await screen.findByText(zhCN.ModelProviderSettings.noProviders)
    ).toBeTruthy()
    expect(screen.queryByTestId("accounts")).toBeNull()
    expect(screen.queryByTestId("agent-list")).toBeNull()
    expect(
      screen.getAllByRole("heading").map((heading) => heading.textContent)
    ).toEqual(["智能体"])
    expect(document.querySelectorAll("[data-scope-mark]")).toHaveLength(1)
    expect(m.replace).not.toHaveBeenCalled()
  })

  it("不认识的 ?tab= 当作「智能体」", () => {
    m.search = "tab=builtin"
    render(page())
    expect(selected()).toEqual(["智能体"])
  })

  it("切标签：地址跟着换、不加历史，别的参数留着；切回来去掉 tab", async () => {
    m.search = "remoteConnectionId=3&agent=codex"
    const { rerender } = render(page())
    await userEvent.click(screen.getByRole("tab", { name: "模型供应商" }))
    expect(selected()).toEqual(["模型供应商"])
    expect(went()).toEqual({
      path: "/settings/agents",
      params: { remoteConnectionId: "3", agent: "codex", tab: "providers" },
    })

    m.search = "remoteConnectionId=3&agent=codex&tab=providers"
    rerender(page())
    m.replace.mockReset()
    await userEvent.click(screen.getByRole("tab", { name: "智能体" }))
    expect(selected()).toEqual(["智能体"])
    expect(went()).toEqual({
      path: "/settings/agents",
      params: { remoteConnectionId: "3", agent: "codex" },
    })
  })

  it("一个参数都没有时，切回来地址后面不留问号", async () => {
    m.search = "tab=providers"
    render(page())
    await userEvent.click(screen.getByRole("tab", { name: "智能体" }))
    expect(m.replace).toHaveBeenCalledWith("/settings/agents")
  })

  it("地址还没换过来时照样切得动（桌面窗口里换地址可能慢半拍）", async () => {
    const { rerender } = render(page())
    await userEvent.click(screen.getByRole("tab", { name: "模型供应商" }))
    rerender(page())
    expect(selected()).toEqual(["模型供应商"])
  })

  // 手机上「管理模型和账户」、状态栏的「登录」换的是当前页的地址
  it("地址被别处换成智能体页：跟着切回「智能体」", () => {
    m.search = "tab=providers"
    const { rerender } = render(page())
    m.search = "agent=codex"
    rerender(page())
    expect(selected()).toEqual(["智能体"])
    expect(screen.getByTestId("agent-list")).toBeTruthy()
  })

  // 切标签不丢也不问（2026-12-26 定的）：没保存的字留在原处，离开这一页才问
  it("有没保存的改动时切标签也不问，直接切", async () => {
    render(page())
    const ask = vi.fn()
    const release = guardLeave({ unsaved: () => true, ask })
    try {
      await userEvent.click(screen.getByRole("tab", { name: "模型供应商" }))
      expect(selected()).toEqual(["模型供应商"])
      expect(went().params).toEqual({ tab: "providers" })
      await userEvent.click(screen.getByRole("tab", { name: "智能体" }))
      expect(selected()).toEqual(["智能体"])
      expect(ask).not.toHaveBeenCalled()
    } finally {
      // 红的时候也要取下来，不然后面几条跟着红
      release()
    }
  })

  it("「智能体」那一边切走不卸载：填了一半的字，切回来还在", async () => {
    render(page())
    await userEvent.type(screen.getByLabelText("agent-env"), "FOO=1")
    await userEvent.type(screen.getByLabelText("account-key"), "sk-half")

    await userEvent.click(screen.getByRole("tab", { name: "模型供应商" }))
    // 藏着：看不见，读屏也读不到，页面上还是只有一个标签的内容
    expect(screen.getByTestId("agent-list")).not.toBeVisible()
    expect(screen.getByTestId("accounts")).not.toBeVisible()
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1)
    expect(
      within(screen.getByRole("tabpanel")).queryByTestId("agent-list")
    ).toBeNull()

    await userEvent.click(screen.getByRole("tab", { name: "智能体" }))
    expect(screen.getByLabelText("agent-env")).toHaveValue("FOO=1")
    expect(screen.getByLabelText("account-key")).toHaveValue("sk-half")
    expect(screen.getByTestId("agent-list")).toBeVisible()
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1)
  })

  // 地址被别处换掉（手机上「管理模型和账户」、状态栏的「登录」）也是切标签
  it("地址被别处换到「模型供应商」再换回来：填的字也还在", () => {
    const { rerender } = render(page())
    const typed = screen.getByLabelText("agent-env") as HTMLInputElement
    typed.value = "FOO=1"
    m.search = "tab=providers"
    rerender(page())
    expect(selected()).toEqual(["模型供应商"])
    m.search = "agent=codex"
    rerender(page())
    expect(selected()).toEqual(["智能体"])
    expect(screen.getByLabelText("agent-env")).toBe(typed)
    expect(typed).toHaveValue("FOO=1")
  })

  it("「智能体」那一边知道自己在不在前面，回来时好重读供应商", async () => {
    render(page())
    const active = () => screen.getByTestId("agent-list").dataset.active
    expect(active()).toBe("true")
    await userEvent.click(screen.getByRole("tab", { name: "模型供应商" }))
    expect(active()).toBe("false")
    await userEvent.click(screen.getByRole("tab", { name: "智能体" }))
    expect(active()).toBe("true")
  })

  it("直接开在「模型供应商」上：「智能体」那一边先不挂，点过去才挂", async () => {
    m.search = "tab=providers"
    render(page())
    expect(screen.queryByTestId("agent-list")).toBeNull()
    await userEvent.click(screen.getByRole("tab", { name: "智能体" }))
    expect(screen.getByTestId("agent-list")).toBeVisible()
    expect(screen.getByTestId("agent-list").dataset.active).toBe("true")
  })

  it("切标签时重新读供应商列表", async () => {
    render(page())
    await userEvent.click(screen.getByRole("tab", { name: "模型供应商" }))
    expect(m.list).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByRole("tab", { name: "智能体" }))
    await userEvent.click(screen.getByRole("tab", { name: "模型供应商" }))
    expect(m.list).toHaveBeenCalledTimes(2)
  })
})

describe("供应商标签里的「管理模型和账户」", () => {
  const press = () =>
    userEvent.click(screen.getByRole("button", { name: "管理模型和账户" }))

  it("就在本页切到「智能体」，不另开窗口", async () => {
    m.search = "tab=providers"
    render(page())
    await press()
    expect(selected()).toEqual(["智能体"])
    expect(screen.getByTestId("accounts")).toBeTruthy()
    expect(m.openWindow).not.toHaveBeenCalled()
    expect(m.openUrl).not.toHaveBeenCalled()
  })

  it("控制面太老、这里没有账户面板：照旧去门户", async () => {
    m.capable = false
    m.search = "tab=providers"
    render(page())
    await press()
    expect(m.openUrl).toHaveBeenCalledWith(COWORK_AI_ACCOUNTS_URL)
    expect(m.openWindow).not.toHaveBeenCalled()
    expect(selected()).toEqual(["模型供应商"])
  })
})

describe("文案，10 种语言", () => {
  it.each(Object.entries(ALL))("%s：指路的话写的是标签的名字", (_l, all) => {
    const tab = all.ModelProviderSettings.sectionTitle
    expect(all.AcpAgentSettings.noModelProviderAvailable).toContain(tab)
    // 首页小提示：设置 → 智能体 → 模型供应商
    const tip = all.Folder.chat.welcomePanel.tips.modelProviders
    expect(tip).toContain(tab)
    const agents = tip.indexOf(all.SettingsShell.nav.agents)
    expect(agents).toBeGreaterThan(-1)
    expect(agents).toBeLessThan(tip.indexOf(tab))
    expect(tab).not.toBe(all.SettingsShell.nav.agents)
  })
})
