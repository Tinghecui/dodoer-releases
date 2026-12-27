import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  remote: false,
  openUrl: vi.fn(async () => {}),
  openSettingsWindow: vi.fn(async () => {}),
  call: vi.fn(async (): Promise<unknown> => undefined),
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => h.remote,
  isRemoteDesktopWindow: () => h.remote,
  openUrl: h.openUrl,
}))
vi.mock("@/lib/transport", () => ({
  getServerBaseUrl: () => "https://james.example.com",
  getTransport: () => ({ call: h.call }),
  getActiveRemoteConnectionId: () => null,
}))
vi.mock("@/lib/transport/web-connection-store", () => ({
  getWebConnectionSnapshot: () => "connected",
  subscribeWebConnection: () => () => {},
}))
vi.mock("@/lib/api", () => ({ openSettingsWindow: h.openSettingsWindow }))

import {
  aiAccountsCapable,
  coworkCapabilities,
  resetAiAccountsCapabilityForTests,
} from "./ai-accounts"
import { resetCoworkInfoForTests, type CoworkInfo } from "./info"
import { takeModelsAccountsRequest } from "./models-accounts-link"
import {
  COWORK_AI_ACCOUNTS_URL,
  isSignInFailureText,
  openAgentSignIn,
  openCoworkAiAccounts,
  openModelsAccountsSettings,
  openModelsAndAccounts,
  signInViaPortal,
} from "./sign-in"

/** 这台控制面有没有 ai_accounts，先问到（界面上是出错提示一画出来就去问） */
async function controlPlane(capabilities: string[]) {
  h.call.mockResolvedValueOnce({ capabilities })
  await coworkCapabilities()
  h.call.mockClear()
}

const PORTAL: CoworkInfo = {
  product: "Cowork",
  projectsRoot: null,
  portal: true,
  updateDisabled: false,
}

beforeEach(() => {
  h.remote = false
  h.openUrl.mockClear()
  h.openSettingsWindow.mockClear()
  h.call.mockReset().mockResolvedValue(undefined)
  resetCoworkInfoForTests()
  resetAiAccountsCapabilityForTests()
  localStorage.clear()
})

afterEach(() => {
  resetCoworkInfoForTests()
})

describe("signInViaPortal", () => {
  it("is the portal's job only behind it, and only for the agents it manages", () => {
    for (const agent of ["claude_code", "codex", "grok"] as const) {
      expect(signInViaPortal(agent, PORTAL)).toBe(true)
    }
    expect(signInViaPortal("gemini", PORTAL)).toBe(false)
    expect(signInViaPortal("claude_code", { ...PORTAL, portal: false })).toBe(
      false
    )
    expect(signInViaPortal("claude_code", null)).toBe(false)
    expect(signInViaPortal(null, PORTAL)).toBe(false)
  })

  it("reads the cached Cowork info by default (unknown = not portal)", () => {
    expect(signInViaPortal("claude_code")).toBe(false)
    resetCoworkInfoForTests(PORTAL)
    expect(signInViaPortal("claude_code")).toBe(true)
  })
})

describe("openAgentSignIn", () => {
  it("opens the portal's AI accounts in a new tab behind a portal whose control plane has no ai_accounts", async () => {
    resetCoworkInfoForTests(PORTAL)
    await controlPlane([])
    openAgentSignIn("claude_code")
    expect(COWORK_AI_ACCOUNTS_URL).toBe("/_cowork/account#ai-accounts")
    expect(h.openUrl).toHaveBeenCalledWith(
      "/_cowork/account#ai-accounts-claude"
    )
    expect(h.openSettingsWindow).not.toHaveBeenCalled()
  })

  it("lands on the agent's own section of the portal's AI accounts (#2993)", async () => {
    resetCoworkInfoForTests(PORTAL)
    await controlPlane([])
    openAgentSignIn("claude_code")
    expect(h.openUrl).toHaveBeenLastCalledWith(
      "/_cowork/account#ai-accounts-claude"
    )
    openAgentSignIn("codex")
    expect(h.openUrl).toHaveBeenLastCalledWith(
      "/_cowork/account#ai-accounts-codex"
    )
    openAgentSignIn("grok")
    expect(h.openUrl).toHaveBeenLastCalledWith(
      "/_cowork/account#ai-accounts-grok"
    )
  })

  it("opens it on the workspace's domain from a remote desktop window", async () => {
    resetCoworkInfoForTests(PORTAL)
    await controlPlane([])
    h.remote = true
    openAgentSignIn("codex")
    expect(h.openUrl).toHaveBeenCalledWith(
      "https://james.example.com/_cowork/account#ai-accounts-codex"
    )
  })

  it("keeps the agent's settings page without the portal, or for other agents", () => {
    openAgentSignIn("claude_code")
    expect(h.openSettingsWindow).toHaveBeenLastCalledWith("agents", {
      agentType: "claude_code",
    })
    resetCoworkInfoForTests(PORTAL)
    openAgentSignIn("gemini")
    expect(h.openSettingsWindow).toHaveBeenLastCalledWith("agents", {
      agentType: "gemini",
    })
    expect(h.openUrl).not.toHaveBeenCalled()
  })
})

describe("openCoworkAiAccounts (#2993)", () => {
  it("opens the agent's section, or the AI accounts top when unknown", () => {
    openCoworkAiAccounts("claude_code")
    expect(h.openUrl).toHaveBeenLastCalledWith(
      "/_cowork/account#ai-accounts-claude"
    )
    openCoworkAiAccounts("codex")
    expect(h.openUrl).toHaveBeenLastCalledWith(
      "/_cowork/account#ai-accounts-codex"
    )
    openCoworkAiAccounts("grok")
    expect(h.openUrl).toHaveBeenLastCalledWith(
      "/_cowork/account#ai-accounts-grok"
    )
    openCoworkAiAccounts("gemini")
    expect(h.openUrl).toHaveBeenLastCalledWith("/_cowork/account#ai-accounts")
    openCoworkAiAccounts(null)
    expect(h.openUrl).toHaveBeenLastCalledWith("/_cowork/account#ai-accounts")
    openCoworkAiAccounts()
    expect(h.openUrl).toHaveBeenLastCalledWith("/_cowork/account#ai-accounts")
  })

  it("prefixes the workspace's domain from a remote desktop window", () => {
    h.remote = true
    openCoworkAiAccounts("grok")
    expect(h.openUrl).toHaveBeenLastCalledWith(
      "https://james.example.com/_cowork/account#ai-accounts-grok"
    )
    openCoworkAiAccounts()
    expect(h.openUrl).toHaveBeenLastCalledWith(
      "https://james.example.com/_cowork/account#ai-accounts"
    )
  })
})

describe("isSignInFailureText", () => {
  it("recognizes the CLI's not-signed-in records", () => {
    expect(isSignInFailureText("Not logged in · Please run /login")).toBe(true)
    expect(isSignInFailureText("Invalid API key · Please run /login")).toBe(
      true
    )
    expect(
      isSignInFailureText(
        "Login expired · Run /login to sign in again, or re-authenticate your Anthropic profile"
      )
    ).toBe(true)
  })

  it("leaves other failures, and usage-limit banners, alone", () => {
    expect(isSignInFailureText("API Error: 503 overloaded")).toBe(false)
    expect(isSignInFailureText("stream disconnected before completion")).toBe(
      false
    )
    expect(
      isSignInFailureText(
        "You've hit your limit · resets 3pm · /upgrade or run /login to switch accounts"
      )
    ).toBe(false)
    expect(isSignInFailureText("")).toBe(false)
  })
})

describe("模型和账户在设置里（控制面有 ai_accounts）", () => {
  it("「没登录 / 认证失败」的按钮进设置 → 智能体，并让顶上展开这一栏；不去门户", async () => {
    resetCoworkInfoForTests(PORTAL)
    await controlPlane(["ai_accounts"])
    openAgentSignIn("claude_code")
    expect(h.openSettingsWindow).toHaveBeenLastCalledWith("agents", {
      agentType: "claude_code",
    })
    expect(h.openUrl).not.toHaveBeenCalled()
    expect(takeModelsAccountsRequest()).toBe("claude")
  })

  it("还不知道有没有（刚打开、还没问到）：也进设置，那里要么是面板、要么是去门户的说明", () => {
    resetCoworkInfoForTests(PORTAL)
    openAgentSignIn("codex")
    expect(h.openSettingsWindow).toHaveBeenLastCalledWith("agents", {
      agentType: "codex",
    })
    expect(h.openUrl).not.toHaveBeenCalled()
  })

  it("画出错提示时（signInViaPortal 为真）顺手去问一次，只问一次", async () => {
    resetCoworkInfoForTests(PORTAL)
    h.call.mockResolvedValue({ capabilities: [] })
    expect(signInViaPortal("grok")).toBe(true)
    expect(signInViaPortal("grok")).toBe(true)
    await vi.waitFor(() => expect(h.call).toHaveBeenCalledTimes(1))
    expect(h.call).toHaveBeenCalledWith("cowork_team", { op: "status" })
    await vi.waitFor(() => expect(aiAccountsCapable()).toBe(false))
    // 问到是老控制面：照旧去门户
    openAgentSignIn("grok")
    expect(h.openUrl).toHaveBeenLastCalledWith(
      "/_cowork/account#ai-accounts-grok"
    )
    // 不归门户管的、不在门户后面的：不问
    h.call.mockClear()
    resetAiAccountsCapabilityForTests()
    expect(signInViaPortal("gemini")).toBe(false)
    expect(signInViaPortal("claude_code", { ...PORTAL, portal: false })).toBe(
      false
    )
    expect(h.call).not.toHaveBeenCalled()
  })

  it("openModelsAndAccounts 不带智能体（新手卡片）：进设置 → 智能体，不展开哪一栏", async () => {
    resetCoworkInfoForTests(PORTAL)
    await controlPlane(["ai_accounts"])
    openModelsAndAccounts()
    expect(h.openSettingsWindow).toHaveBeenLastCalledWith("agents", {
      agentType: null,
    })
    expect(takeModelsAccountsRequest()).toBeNull()
  })

  it("模型菜单底下的「管理模型和账户」：哪种环境都进设置，不看控制面", async () => {
    await controlPlane([])
    openModelsAccountsSettings("gemini")
    expect(h.openSettingsWindow).toHaveBeenLastCalledWith("agents", {
      agentType: "gemini",
    })
    expect(takeModelsAccountsRequest()).toBeNull()
    openModelsAccountsSettings("grok")
    expect(takeModelsAccountsRequest()).toBe("grok")
    expect(h.openUrl).not.toHaveBeenCalled()
  })
})
