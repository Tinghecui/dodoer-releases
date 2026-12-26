import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import zhMessages from "@/i18n/messages/zh-CN.json"
import { resetAiAccountsCapabilityForTests } from "@/lib/cowork/ai-accounts"
import { resetCoworkInfoForTests } from "@/lib/cowork/info"
import { takeModelsAccountsRequest } from "@/lib/cowork/models-accounts-link"
import type { AgentType } from "@/lib/types"
import { TurnErrorAgentProvider, TurnErrorPart } from "./turn-error-part"

const h = vi.hoisted(() => ({
  openUrl: vi.fn(async () => {}),
  openSettingsWindow: vi.fn(async () => {}),
}))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isRemoteDesktopWindow: () => false,
  openUrl: h.openUrl,
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  openSettingsWindow: h.openSettingsWindow,
}))

const RAW = "Not logged in · Please run /login"

function renderLine(message: string, agentType: AgentType | null) {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
      <TurnErrorAgentProvider value={agentType}>
        <TurnErrorPart message={message} />
      </TurnErrorAgentProvider>
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  h.openUrl.mockClear()
  h.openSettingsWindow.mockClear()
  resetCoworkInfoForTests()
  resetAiAccountsCapabilityForTests()
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  resetCoworkInfoForTests()
})

// AI QA #159: reopened, a failed turn reads the agent's own record of it —
// for a signed-out Claude Code the CLI's English, where the live turn had
// said it in the user's language.
describe("TurnErrorPart sign-in failures", () => {
  it("says a signed-out agent's record the way the live turn did, with a sign-in link", () => {
    renderLine(RAW, "claude_code")
    const line = screen.getByTestId("turn-error")
    expect(line.textContent).toContain(
      "本轮失败：Claude Code 需要你重新登录后才能执行本轮回复。请在设置中登录，然后重新发送这条消息。"
    )
    expect(line.textContent).not.toContain("Not logged in")
    // The agent's words are still there, on hover.
    expect(line.querySelector("p")?.getAttribute("title")).toBe(RAW)
    fireEvent.click(screen.getByText("去登录"))
    expect(h.openSettingsWindow).toHaveBeenCalledWith("agents", {
      agentType: "claude_code",
    })
  })

  const PORTAL = {
    product: "Cowork",
    projectsRoot: null,
    portal: true,
    updateDisabled: false,
  }

  it("behind the portal, points at models & accounts in Settings, on the agent's section (#158)", () => {
    resetCoworkInfoForTests(PORTAL)
    resetAiAccountsCapabilityForTests(true)
    renderLine(RAW, "claude_code")
    expect(screen.getByTestId("turn-error").textContent).toContain(
      "Claude Code 还没有可用的账户（或登录已失效）。点「配置模型和账户」配好，再回来重新发送这条消息。"
    )
    fireEvent.click(screen.getByText("配置模型和账户"))
    expect(h.openSettingsWindow).toHaveBeenCalledWith("agents", {
      agentType: "claude_code",
    })
    expect(takeModelsAccountsRequest()).toBe("claude")
    expect(h.openUrl).not.toHaveBeenCalled()
  })

  it("behind a portal whose control plane has no ai_accounts, the same button still opens the portal's page", () => {
    resetCoworkInfoForTests(PORTAL)
    resetAiAccountsCapabilityForTests(false)
    renderLine(RAW, "claude_code")
    fireEvent.click(screen.getByText("配置模型和账户"))
    expect(h.openUrl).toHaveBeenCalledWith(
      "/_cowork/account#ai-accounts-claude"
    )
    expect(h.openSettingsWindow).not.toHaveBeenCalled()
  })

  it("shows any other failure as it is, without a link", () => {
    renderLine("API Error: 503 overloaded", "claude_code")
    expect(screen.getByTestId("turn-error").textContent).toBe(
      "本轮失败：API Error: 503 overloaded"
    )
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("leaves the record alone where the agent is unknown", () => {
    renderLine(RAW, null)
    expect(screen.getByTestId("turn-error").textContent).toBe(
      `本轮失败：${RAW}`
    )
    expect(screen.queryByRole("button")).toBeNull()
  })
})
