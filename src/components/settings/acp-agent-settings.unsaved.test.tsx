/**
 * 设置 → 智能体：没保存的改动，离开这一页先问（设置菜单收尾第 4 项，2026-12-26）。
 *
 * 切标签不问也不丢（`agents-page.test.tsx`）。这里管离开这一页的那一下：左边的
 * 菜单、返回、后退都走 `leaveWithGuard`。算不算「没保存」看草稿和磁盘上的是不是
 * 一样：存好了的、改了又改回去的不问，只存了一半的还问。
 */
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

import { MobileBackButton } from "@/components/layout/mobile-back-button"
import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import {
  acpListAgents,
  acpUpdateAgentConfig,
  acpUpdateAgentEnv,
  listModelProviders,
} from "@/lib/api"
import { setInPageRouter } from "@/lib/in-page-navigation"
import { leaveWithGuard } from "@/lib/leave-guard"
import type { AcpAgentInfo, ModelProviderInfo } from "@/lib/types"
import { modelProvidersChanged } from "@/stores/model-provider-changes-store"

import { AcpAgentSettings } from "./acp-agent-settings"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  // 一个都不真发；用不到的（体检、目录）就一直不回
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? vi.fn(() => new Promise(() => {})) : value,
    ])
  )
})
const phone = vi.hoisted(() => ({ on: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => phone.on }))
vi.mock("next/navigation", () => {
  const params = new URLSearchParams()
  return { useSearchParams: () => params }
})

function agent(overrides: Partial<AcpAgentInfo> = {}): AcpAgentInfo {
  return {
    agent_type: "claude_code",
    skills_capable: true,
    registry_id: "claude-code",
    registry_version: "1.0.0",
    supports_custom_version: false,
    name: "Claude Code",
    description: "",
    available: true,
    distribution_type: "npx",
    is_acp_adapter: true,
    custom_source: null,
    enabled: true,
    sort_order: 0,
    installed_version: null,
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
const openClaw = (overrides: Partial<AcpAgentInfo> = {}) =>
  agent({
    agent_type: "open_claw",
    registry_id: "openclaw",
    name: "OpenClaw",
    sort_order: 1,
    ...overrides,
  })

function provider(id: number, letter: string): ModelProviderInfo {
  return {
    id,
    name: `Provider ${letter}`,
    api_url: `https://gateway-${letter.toLowerCase()}.test`,
    api_key: `key-${letter.toLowerCase()}`,
    api_key_masked: "",
    agent_type: "claude_code",
    model: JSON.stringify({ main: `model-${letter.toLowerCase()}` }),
    created_at: "",
    updated_at: "",
  }
}

function panel(locale: "en" | "zh-CN" = "en", active = true) {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? enMessages : zhMessages}
    >
      <AcpAgentSettings active={active} />
    </NextIntlClientProvider>
  )
}

async function open(agents: AcpAgentInfo[], locale: "en" | "zh-CN" = "en") {
  vi.mocked(acpListAgents).mockResolvedValue(agents)
  const view = render(panel(locale))
  await screen.findByRole("switch", { name: /enable switch|启用/ })
  return view
}

/** 写着这几个字的 `<label>` 下面的那个框 */
function under(label: string, role: "textbox" | "combobox"): HTMLElement {
  const labelEl = screen.getByText(label, { selector: "label" })
  return within(labelEl.parentElement as HTMLElement).getAllByRole(role)[0]
}
const envBox = () =>
  under("Environment Variables", "textbox") as HTMLTextAreaElement
const configBox = () =>
  under("Native JSON Config", "textbox") as HTMLTextAreaElement
const type = (element: Element, value: string) =>
  fireEvent.change(element, { target: { value } })
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }))

async function choose(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
  option: string
) {
  await user.click(under(label, "combobox"))
  const list = await screen.findByRole("listbox")
  await user.click(within(list).getByRole("option", { name: option }))
}

/** 等这个保存按钮又能点：存完了（或者没存上） */
async function saveSettled(name: string) {
  await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalled())
  await waitFor(() =>
    expect(screen.getByRole("button", { name })).toBeEnabled()
  )
}

/** 要离开这一页（点左边的菜单、返回）。回来的是「真的走了没有」 */
function leave() {
  const go = vi.fn()
  act(() => leaveWithGuard(go))
  return go
}
const question = () => screen.queryByRole("alertdialog")
/** 刚问出来的那一下不认点击（`ask-dialog.tsx`） */
async function answer(name: string) {
  const asked = await screen.findByRole("alertdialog")
  await act(() => new Promise((resolve) => setTimeout(resolve, 320)))
  fireEvent.click(within(asked).getByRole("button", { name }))
}

beforeEach(() => {
  vi.mocked(acpListAgents).mockReset()
  vi.mocked(listModelProviders).mockReset().mockResolvedValue([])
  vi.mocked(acpUpdateAgentEnv).mockReset().mockResolvedValue(0)
  vi.mocked(acpUpdateAgentConfig).mockReset().mockResolvedValue(0)
})

describe("智能体：没保存的改动，离开这一页先问", () => {
  it("什么都没动：直接走", async () => {
    await open([agent({ env: { FOO: "1" } })])
    const go = leave()
    expect(go).toHaveBeenCalledTimes(1)
    expect(question()).toBeNull()
  })

  it("改了环境变量没保存：先问，写明是哪个智能体；答「继续编辑」留下，字还在", async () => {
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=1\nBAR=2")
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    expect((await screen.findByRole("alertdialog")).textContent).toContain(
      "“Claude Code” has unsaved changes"
    )
    await answer("Keep editing")
    await waitFor(() => expect(question()).toBeNull())
    expect(go).not.toHaveBeenCalled()
    expect(envBox().value).toBe("FOO=1\nBAR=2")
  })

  it("答「不保存，离开」：走；草稿回到磁盘上的样子，再离开不问", async () => {
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=1\nBAR=2")
    // 框里留着打的字，到焦点离开才换回草稿里的（`agent-env-textarea.tsx`）
    fireEvent.blur(envBox())
    const go = leave()
    await answer("Leave without saving")
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1))
    expect(acpUpdateAgentEnv).not.toHaveBeenCalled()
    await waitFor(() => expect(envBox().value).toBe("FOO=1"))
    expect(leave()).toHaveBeenCalledTimes(1)
    expect(question()).toBeNull()
  })

  // 手机上标题栏的「返回」。没有上一页时它直接换到工作区，没有后退可拦
  it("按手机上的「返回」：先问；「继续编辑」留下，「不保存，离开」才走", async () => {
    phone.on = true
    const router = { push: vi.fn(), back: vi.fn() }
    const unregister = setInPageRouter(router)
    try {
      vi.mocked(acpListAgents).mockResolvedValue([agent({ env: { FOO: "1" } })])
      render(
        <>
          <NextIntlClientProvider locale="en" messages={enMessages}>
            <MobileBackButton />
          </NextIntlClientProvider>
          {panel()}
        </>
      )
      await screen.findByRole("switch", { name: /enable switch/ })
      type(envBox(), "FOO=1\nBAR=2")
      press("Back")
      expect(router.push).not.toHaveBeenCalled()
      await answer("Keep editing")
      await waitFor(() => expect(question()).toBeNull())
      expect(envBox().value).toBe("FOO=1\nBAR=2")
      expect(router.push).not.toHaveBeenCalled()

      press("Back")
      await answer("Leave without saving")
      await waitFor(() =>
        expect(router.push).toHaveBeenCalledWith("/workspace")
      )
      expect(router.push).toHaveBeenCalledTimes(1)
      expect(question()).toBeNull()
    } finally {
      phone.on = false
      unregister()
    }
  })

  it("改了又改回去：不问", async () => {
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=2")
    type(envBox(), "FOO=1")
    expect(leave()).toHaveBeenCalledTimes(1)
    expect(question()).toBeNull()
  })

  it("只多了注释和空行（存不下去的）：不问；没打完的一行：问", async () => {
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "# 备注\n\nFOO=1\n")
    expect(leave()).toHaveBeenCalledTimes(1)

    type(envBox(), "FOO=1\nHTTPS_PROXY")
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    await answer("Keep editing")
  })

  it("存好了：不问", async () => {
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=1\nBAR=2")
    press("Save environment variables")
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
    expect(vi.mocked(acpUpdateAgentEnv).mock.calls[0][1].env).toEqual({
      FOO: "1",
      BAR: "2",
    })
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save environment variables" })
      ).toBeEnabled()
    )
    expect(leave()).toHaveBeenCalledTimes(1)
    expect(question()).toBeNull()
  })

  // 页面打开时给 Grok 的环境变量补了一行登录方式，存着的里面没有
  it("Grok 整框换掉环境变量，存好了：不问；再改：问", async () => {
    await open([agent({ agent_type: "grok", name: "Grok", env: {} })])
    type(envBox(), "FOO=1")
    press("Save environment variables")
    await saveSettled("Save environment variables")
    expect(leave()).toHaveBeenCalledTimes(1)
    expect(question()).toBeNull()

    type(envBox(), "FOO=2")
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    await answer("Keep editing")
  })

  // 和「动它之前的样子」又一样了，但磁盘上已经是新存的那份
  it("存好以后又改回原来的：磁盘上不是这个样子了，要问", async () => {
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=2")
    press("Save environment variables")
    await saveSettled("Save environment variables")
    type(envBox(), "FOO=1")
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    await answer("Keep editing")
    // 改成存下去的那份：又不问了
    await waitFor(() => expect(question()).toBeNull())
    type(envBox(), "FOO=2")
    expect(leave()).toHaveBeenCalledTimes(1)
  })

  it("只存了环境变量，又把两处都改回原来的：环境变量那一处还要问", async () => {
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=2")
    type(configBox(), '{"language":"zh"}')
    press("Save environment variables")
    await saveSettled("Save environment variables")
    type(envBox(), "FOO=1")
    type(configBox(), "")
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    await answer("Keep editing")
  })

  it("正在保存时离开：等它存完，存上了直接走，不问", async () => {
    let done: (n: number) => void = () => {}
    vi.mocked(acpUpdateAgentEnv).mockImplementation(
      () => new Promise((resolve) => (done = resolve))
    )
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=2")
    press("Save environment variables")
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    expect(question()).toBeNull()
    await act(async () => done(0))
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1))
    expect(question()).toBeNull()
  })

  it("正在保存时离开，结果没存上：这时才问", async () => {
    let fail: (err: Error) => void = () => {}
    vi.mocked(acpUpdateAgentEnv).mockImplementation(
      () => new Promise((_, reject) => (fail = reject))
    )
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=2")
    press("Save environment variables")
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
    const go = leave()
    await act(async () => fail(new Error("disk full")))
    await answer("Keep editing")
    expect(go).not.toHaveBeenCalled()
    expect(envBox().value).toBe("FOO=2")
  })

  it("没存上（服务器报错）：还问", async () => {
    vi.mocked(acpUpdateAgentEnv).mockRejectedValue(new Error("disk full"))
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=1\nBAR=2")
    press("Save environment variables")
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save environment variables" })
      ).toBeEnabled()
    )
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    await answer("Keep editing")
  })

  it("只存了一半（环境变量存了，配置没存）：还问", async () => {
    await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=1\nBAR=2")
    type(configBox(), '{"language":"zh"}')
    press("Save environment variables")
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save environment variables" })
      ).toBeEnabled()
    )
    expect(acpUpdateAgentConfig).not.toHaveBeenCalled()
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    await answer("Keep editing")
    expect(configBox().value).toBe('{"language":"zh"}')
  })

  // 整页的「保存」发出去的是按各个框拼出来的，不是框里的原文
  it("选了供应商、点整页的保存：存好以后不问", async () => {
    vi.mocked(listModelProviders).mockResolvedValue([
      provider(1, "A"),
      provider(2, "B"),
    ])
    const user = userEvent.setup()
    await open([agent()])
    await choose(user, "Auth Mode", "Model Provider")
    await choose(user, "Select Model Provider", "Provider B")

    // 选了没存：这就是「去另一个标签加完供应商回来，认证方式退回去了」的那一项
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    await answer("Keep editing")
    await waitFor(() => expect(question()).toBeNull())

    await user.click(
      screen.getByRole("button", { name: "Save Config Management" })
    )
    await waitFor(() => expect(acpUpdateAgentConfig).toHaveBeenCalledTimes(1))
    expect(acpUpdateAgentEnv).toHaveBeenCalledWith(
      "claude_code",
      expect.objectContaining({ modelProviderId: 2 })
    )
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save Config Management" })
      ).toBeEnabled()
    )
    expect(leave()).toHaveBeenCalledTimes(1)
    expect(question()).toBeNull()
  })

  it("拨启用开关（拨了马上存）：存完不问", async () => {
    await open([openClaw({ env: { FOO: "1" } })])
    fireEvent.click(
      screen.getByRole("switch", { name: "OpenClaw enable switch" })
    )
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
    expect(vi.mocked(acpUpdateAgentEnv).mock.calls[0][1].enabled).toBe(false)
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "OpenClaw enable switch" })
      ).toBeEnabled()
    )
    expect(leave()).toHaveBeenCalledTimes(1)
    expect(question()).toBeNull()
  })

  it("两个智能体都有没保存的：一句里把两个都写上；换去看另一个，前一个的还算", async () => {
    await open([agent({ env: { FOO: "1" } }), openClaw()], "zh-CN")
    type(under("环境变量", "textbox"), "FOO=2")
    fireEvent.click(
      document.querySelector('[data-agent-type="open_claw"]') as HTMLElement
    )
    await screen.findByRole("switch", { name: /OpenClaw/ })
    type(under("环境变量", "textbox"), "TOKEN=x")

    const go = leave()
    expect(go).not.toHaveBeenCalled()
    expect((await screen.findByRole("alertdialog")).textContent).toContain(
      "「Claude Code、OpenClaw」有没保存的改动"
    )
    await answer("不保存，离开")
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1))
  })
})

const kiro = (overrides: Partial<AcpAgentInfo> = {}) =>
  agent({
    agent_type: "kiro",
    registry_id: "kiro",
    name: "Kiro",
    sort_order: 1,
    ...overrides,
  })
const row = (agentType: string) =>
  document.querySelector(`[data-agent-type="${agentType}"]`) as HTMLElement
const kiroKey = () =>
  document.querySelector("input[type=password]") as HTMLInputElement

describe("智能体：面板自己管的字（`panel-unsaved.ts`）", () => {
  async function openKiro() {
    const view = await open([agent({ env: { FOO: "1" } }), kiro()])
    fireEvent.click(row("kiro"))
    await screen.findByRole("switch", { name: /Kiro/ })
    return view
  }

  it("没填字：换看别的智能体不问", async () => {
    await openKiro()
    fireEvent.click(row("claude_code"))
    await waitFor(() => expect(envBox().value).toBe("FOO=1"))
    expect(question()).toBeNull()
  })

  it("填了字换看别的智能体：先问，写明是哪个；「继续编辑」留下，字还在", async () => {
    await openKiro()
    type(kiroKey(), "sk-1")
    fireEvent.click(row("claude_code"))
    expect((await screen.findByRole("alertdialog")).textContent).toContain(
      "“Kiro” has unsaved changes"
    )
    await answer("Keep editing")
    await waitFor(() => expect(question()).toBeNull())
    expect(screen.getByRole("switch", { name: /Kiro/ })).toBeInTheDocument()
    expect(kiroKey().value).toBe("sk-1")
  })

  it("答「不保存，离开」：换过去，之后离开这一页不再问", async () => {
    await openKiro()
    type(kiroKey(), "sk-1")
    fireEvent.click(row("claude_code"))
    await answer("Leave without saving")
    await waitFor(() => expect(envBox().value).toBe("FOO=1"))
    await waitFor(() => expect(leave()).toHaveBeenCalledTimes(1))
    fireEvent.click(row("kiro"))
    await screen.findByRole("switch", { name: /Kiro/ })
    expect(kiroKey().value).toBe("")
  })

  it("点的就是看着的这一个：不问", async () => {
    await openKiro()
    type(kiroKey(), "sk-1")
    fireEvent.click(row("kiro"))
    expect(question()).toBeNull()
    expect(kiroKey().value).toBe("sk-1")
  })

  it("离开这一页：先问；答应了字清掉，再离开不问", async () => {
    await openKiro()
    type(kiroKey(), "sk-1")
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    await answer("Leave without saving")
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1))
    expect(kiroKey().value).toBe("")
    expect(leave()).toHaveBeenCalledTimes(1)
  })

  it("面板和环境变量都没保存：名字只写一遍", async () => {
    await openKiro()
    type(kiroKey(), "sk-1")
    type(envBox(), "BAR=2")
    leave()
    expect((await screen.findByRole("alertdialog")).textContent).toContain(
      "“Kiro” has unsaved changes"
    )
  })

  it("存好了：换看别的、离开都不问", async () => {
    await openKiro()
    type(kiroKey(), "sk-1")
    await act(async () => {
      fireEvent.click(
        screen
          .getAllByRole("button", { name: /^Save/ })
          .find((button) => button.textContent?.includes("Kiro")) as HTMLElement
      )
    })
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(leave()).toHaveBeenCalledTimes(1))
    fireEvent.click(row("claude_code"))
    await waitFor(() => expect(envBox().value).toBe("FOO=1"))
  })
})

describe("智能体：从「模型供应商」标签回到前面", () => {
  it("重读供应商和智能体，不闪「正在加载」；没动过的跟着磁盘走", async () => {
    const view = await open([agent({ env: { FOO: "1" } })])
    expect(listModelProviders).toHaveBeenCalledTimes(1)
    expect(acpListAgents).toHaveBeenCalledTimes(1)
    const box = envBox()

    view.rerender(panel("en", false))
    expect(listModelProviders).toHaveBeenCalledTimes(1)

    // 那边改了供应商，绑着它的智能体的文件跟着被改写了
    vi.mocked(acpListAgents).mockResolvedValue([agent({ env: { FOO: "9" } })])
    view.rerender(panel("en", true))
    expect(screen.queryByText("Loading agent list...")).toBeNull()
    await waitFor(() => expect(listModelProviders).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(envBox().value).toBe("FOO=9"))
    // 还是原来那个框：下面的面板没有卸载过
    expect(envBox()).toBe(box)
    expect(leave()).toHaveBeenCalledTimes(1)
  })

  it("有没保存改动的草稿留着，回来以后离开照样问", async () => {
    const view = await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=1\nBAR=2")
    view.rerender(panel("en", false))
    vi.mocked(acpListAgents).mockResolvedValue([agent({ env: { FOO: "9" } })])
    view.rerender(panel("en", true))
    await waitFor(() => expect(acpListAgents).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(envBox().value).toBe("FOO=1\nBAR=2")
    const go = leave()
    expect(go).not.toHaveBeenCalled()
    await answer("Keep editing")
  })

  it("刚加的供应商回来就能选", async () => {
    const user = userEvent.setup()
    const view = await open([agent()])
    await choose(user, "Auth Mode", "Model Provider")
    view.rerender(panel("en", false))
    vi.mocked(listModelProviders).mockResolvedValue([provider(7, "N")])
    view.rerender(panel("en", true))
    await waitFor(() =>
      expect(under("Select Model Provider", "combobox")).toHaveTextContent(
        "Provider N"
      )
    )
    // 认证方式是去加之前选的，没存：还在
    expect(under("Auth Mode", "combobox")).toHaveTextContent("Model Provider")
  })

  // 设置菜单收尾第 5 项：供应商还在存就切回来了
  it("回来得比那边存完还早：存完了再读一次", async () => {
    const user = userEvent.setup()
    const view = await open([agent()])
    await choose(user, "Auth Mode", "Model Provider")
    view.rerender(panel("en", false))
    view.rerender(panel("en", true))
    await waitFor(() => expect(listModelProviders).toHaveBeenCalledTimes(2))

    vi.mocked(listModelProviders).mockResolvedValue([provider(7, "N")])
    act(() => modelProvidersChanged())
    await waitFor(() =>
      expect(under("Select Model Provider", "combobox")).toHaveTextContent(
        "Provider N"
      )
    )
  })

  it("藏着的时候供应商改了：先不读，回到前面读一次", async () => {
    const view = await open([agent()])
    view.rerender(panel("en", false))
    act(() => modelProvidersChanged())
    act(() => modelProvidersChanged())
    expect(listModelProviders).toHaveBeenCalledTimes(1)
    view.rerender(panel("en", true))
    await waitFor(() => expect(listModelProviders).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(listModelProviders).toHaveBeenCalledTimes(2)
  })

  // 存完以后别处把磁盘上的改了（上面的面板换了账户），不是这里没保存
  it("存好以后磁盘上被别处改了：不问", async () => {
    const view = await open([agent({ env: { FOO: "1" } })])
    type(envBox(), "FOO=1\nBAR=2")
    press("Save environment variables")
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save environment variables" })
      ).toBeEnabled()
    )
    expect(leave()).toHaveBeenCalledTimes(1)

    view.rerender(panel("en", false))
    vi.mocked(acpListAgents).mockResolvedValue([
      agent({ env: { FOO: "1", BAR: "2", ANTHROPIC_API_KEY: "sk-new" } }),
    ])
    view.rerender(panel("en", true))
    await waitFor(() => expect(acpListAgents).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(leave()).toHaveBeenCalledTimes(1)
    expect(question()).toBeNull()
  })
})
