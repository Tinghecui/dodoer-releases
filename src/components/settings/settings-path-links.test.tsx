import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import zhCN from "@/i18n/messages/zh-CN.json"

const h = vi.hoisted(() => ({
  desktop: false,
  env: "web" as "web" | "tauri",
  mobile: false,
  openSettingsWindow: vi.fn(async () => {}),
  /** undefined：服务器还没说它是谁 */
  info: null as { updateDisabled: boolean } | null | undefined,
}))
vi.mock("@/lib/cowork/info", () => ({
  useCachedCoworkInfo: () => h.info ?? null,
  useCoworkInfoLoaded: () => h.info !== undefined,
}))
vi.mock("@/lib/api", () => ({ openSettingsWindow: h.openSettingsWindow }))
vi.mock("@/lib/platform", () => ({ isDesktop: () => h.desktop }))
vi.mock("@/lib/transport/detect", () => ({ detectEnvironment: () => h.env }))
vi.mock("@/lib/transport/local-daemon", () => ({ localDaemonInfo: () => null }))
vi.mock("@/hooks/use-hide-desktop-only", () => ({
  useHideDesktopOnly: () => h.mobile,
}))

import type { AgentType } from "@/lib/types"
import { useSettingsPathLinks } from "./settings-path-links"

function Hint({ text, agent }: { text: string; agent?: AgentType }) {
  const link = useSettingsPathLinks()
  return <p data-testid="hint">{link(text, agent)}</p>
}

function show(text: string, messages: typeof en = en, agent?: AgentType) {
  return render(
    <NextIntlClientProvider
      locale={messages === en ? "en" : "zh-CN"}
      messages={messages}
    >
      <Hint text={text} agent={agent} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  h.desktop = false
  h.env = "web"
  h.mobile = false
  h.info = null
  h.openSettingsWindow.mockClear()
})
afterEach(cleanup)

describe("提示里的「设置 → 某页」做成链接", () => {
  it("去得了的页：那几个字是按钮，点了打开那一页；别的字不动", () => {
    show("所有快捷键都可在「设置 → 快捷键」中自定义", zhCN as typeof en)
    const link = screen.getByRole("button", { name: "设置 → 快捷键" })
    expect(screen.getByTestId("hint").textContent).toBe(
      "所有快捷键都可在「设置 → 快捷键」中自定义"
    )
    fireEvent.click(link)
    expect(h.openSettingsWindow).toHaveBeenCalledWith("shortcuts", undefined)
  })

  it("后端不认的页（消息渠道）：照旧是字，不做链接", () => {
    show(en.Folder.chat.welcomePanel.tips.chatChannels)
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.getByTestId("hint").textContent).toBe(
      en.Folder.chat.welcomePanel.tips.chatChannels
    )
  })

  it("这个环境的菜单里没有的页：不做链接（网页版的 Web 服务、手机上的快捷键）", () => {
    show(en.Forge.autoWebhookUrlUnavailable)
    expect(screen.queryByRole("button")).toBeNull()
    cleanup()
    h.mobile = true
    show(en.Folder.chat.welcomePanel.tips.customShortcuts)
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("指到「系统」：更新归管理员管的网页版没有这一页，不做链接", () => {
    const text = "See Settings → System."
    const linked = () => {
      show(text)
      const link = screen.queryByRole("button", { name: "Settings → System" })
      cleanup()
      return link !== null
    }
    h.info = { updateDisabled: true }
    expect(linked()).toBe(false)
    // 还不知道归谁管时也不做，和菜单一样
    h.info = undefined
    expect(linked()).toBe(false)
    // 自己装的服务器有这一页
    h.info = null
    expect(linked()).toBe(true)
    // 桌面窗口更新的是它自己，连着公司服务器也有
    h.desktop = true
    h.env = "tauri"
    h.info = { updateDisabled: true }
    expect(linked()).toBe(true)
  })

  it("桌面版：Web 服务那句能点", () => {
    h.desktop = true
    h.env = "tauri"
    show(en.Forge.autoWebhookUrlUnavailable)
    fireEvent.click(
      screen.getByRole("button", { name: "Settings → Web Service" })
    )
    expect(h.openSettingsWindow).toHaveBeenCalledWith("web-service", undefined)
  })

  it("内置技能那条提示指到「技能」页；智能体页顺带选中说的那个智能体", () => {
    show(en.Folder.chat.welcomePanel.tips.skillPacks)
    fireEvent.click(screen.getByRole("button", { name: "Settings → Skills" }))
    expect(h.openSettingsWindow).toHaveBeenLastCalledWith("skills", undefined)
    cleanup()
    show(en.Folder.chat.piProjectTrust.scopeNote, en, "pi")
    fireEvent.click(screen.getByRole("button", { name: "Settings → Agents" }))
    expect(h.openSettingsWindow).toHaveBeenLastCalledWith("agents", {
      agentType: "pi",
    })
  })

  it("t.rich 的结果（数组）：只动里面的字符串", () => {
    function Rich() {
      const link = useSettingsPathLinks()
      return (
        <p data-testid="rich">
          {link([
            "Press ",
            <kbd key="k">K</kbd>,
            " or see Settings → Appearance.",
          ])}
        </p>
      )
    }
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <Rich />
      </NextIntlClientProvider>
    )
    expect(
      screen.getByRole("button", { name: "Settings → Appearance" })
    ).toBeTruthy()
    expect(screen.getByTestId("rich").textContent).toBe(
      "Press K or see Settings → Appearance."
    )
  })
})
