import { fireEvent, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { AgentAccountsPortalNotice } from "./agent-accounts-portal-notice"

const env = vi.hoisted(() => ({
  cowork: true,
  portal: true as boolean | null,
  opened: [] as string[],
}))

vi.mock("@/lib/cowork/brand", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cowork/brand")>()
  return {
    ...actual,
    get COWORK_BUILD() {
      return env.cowork
    },
  }
})
vi.mock("@/lib/cowork/info", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/info")>()),
  useCoworkInfo: () =>
    env.portal === null ? null : { projectsRoot: null, portal: env.portal },
}))
// 不替换 openCoworkAiAccounts，只截住打开的地址
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isRemoteDesktopWindow: () => false,
  openUrl: async (url: string) => {
    env.opened.push(url)
  },
}))

function renderNotice(locale: "en" | "zh-CN" = "zh-CN") {
  return render(
    <NextIntlClientProvider locale={locale} messages={{}}>
      <AgentAccountsPortalNotice />
    </NextIntlClientProvider>
  )
}

describe("AgentAccountsPortalNotice (#2993)", () => {
  beforeEach(() => {
    env.cowork = true
    env.portal = true
    env.opened = []
  })

  it("says the portal manages the AI accounts, with a button per agent", () => {
    const view = renderNotice()
    const notice = view.getByTestId("cowork-agent-accounts-notice")
    expect(notice.textContent).toContain(
      "Claude Code、Codex、Grok 的 AI 账户由 CoTeam 管理"
    )
    for (const name of ["Claude Code", "Codex", "Grok"]) {
      expect(view.getByRole("button", { name })).toBeTruthy()
    }
  })

  it("opens the portal on that agent's own section", () => {
    const view = renderNotice()
    fireEvent.click(view.getByRole("button", { name: "Codex" }))
    expect(env.opened[env.opened.length - 1]).toMatch(/#ai-accounts-codex$/)
    fireEvent.click(view.getByRole("button", { name: "Claude Code" }))
    expect(env.opened[env.opened.length - 1]).toMatch(/#ai-accounts-claude$/)
    fireEvent.click(view.getByRole("button", { name: "Grok" }))
    expect(env.opened[env.opened.length - 1]).toMatch(/#ai-accounts-grok$/)
  })

  it("follows the app language", () => {
    const view = renderNotice("en")
    expect(
      view.getByTestId("cowork-agent-accounts-notice").textContent
    ).toContain("AI accounts of Claude Code, Codex and Grok are managed")
  })

  it("is not shown without the portal", () => {
    env.portal = false
    expect(
      renderNotice().queryByTestId("cowork-agent-accounts-notice")
    ).toBeNull()
    env.portal = null
    expect(
      renderNotice().queryByTestId("cowork-agent-accounts-notice")
    ).toBeNull()
  })

  it("is shown in a desktop build talking to a portal server", () => {
    // 桌面包不是 Cowork 构建，连远程门户服务器时服务器信息里 portal 为 true
    env.cowork = false
    env.portal = true
    expect(
      renderNotice().getByTestId("cowork-agent-accounts-notice")
    ).toBeTruthy()
  })
})
