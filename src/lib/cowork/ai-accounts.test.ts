import { act, renderHook } from "@testing-library/react"
import { useSyncExternalStore } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({ call: vi.fn() }))
// 用真的，只是留个记录：退没退订从界面上看不出来，要拿到交给 React 的订阅函数
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>()
  return {
    ...actual,
    useSyncExternalStore: vi.fn(actual.useSyncExternalStore),
  }
})
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))
vi.mock("@/lib/telemetry", () => ({ reportError: vi.fn() }))

import { COWORK_ADMIN_COMMAND } from "./admin"
import {
  adminAiAccountCopy,
  adminAiAccountSet,
  adminAiAccountTest,
  adminAiAccounts,
  aiAccountSet,
  aiAccountTest,
  aiAccounts,
  aiHistoryOf,
  coworkCapabilities,
  managedEnvKeys,
  selfCcr,
  selfCcrRelayDevice,
  selfCcrUnbind,
  useManagedEnvKeys,
  useOwnAiAccounts,
  useSelfCcrEnabled,
  useSelfCcrState,
} from "./ai-accounts"
import { COWORK_TEAM_COMMAND, CoworkTeamError } from "./team"

const tool = (kind: string) => ({
  kind,
  label: kind,
  current: null,
  oauth: { supported: true, loggedIn: false },
  accounts: [],
})

describe("自己的 AI 账户（cowork_team 的 ai_* / ccr*）", () => {
  beforeEach(() => {
    env.call.mockReset()
  })

  it("capabilities：从 status 里取；老控制面是没有；登录过期、调不通是没问到（null）", async () => {
    env.call.mockResolvedValueOnce({
      applicable: true,
      capabilities: ["ai_accounts", 3],
    })
    expect(await coworkCapabilities()).toEqual(["ai_accounts"])
    expect(env.call).toHaveBeenLastCalledWith(COWORK_TEAM_COMMAND, {
      op: "status",
    })

    env.call.mockResolvedValueOnce({ applicable: true })
    expect(await coworkCapabilities()).toEqual([])
    // 服务器没有这条命令：问到了，就是没有
    env.call.mockRejectedValueOnce({
      code: "not_implemented",
      message: "没有这条命令",
    })
    expect(await coworkCapabilities()).toEqual([])
    env.call.mockResolvedValueOnce({ signedOut: true })
    expect(await coworkCapabilities()).toBeNull()
    env.call.mockRejectedValueOnce(new Error("Failed to fetch"))
    expect(await coworkCapabilities()).toBeNull()
  })

  it("ai_accounts：只认三家；改动包在 change 里发", async () => {
    const view = {
      name: "wang",
      tools: [tool("claude"), tool("gemini"), tool("codex"), tool("grok")],
      clis: { claude: "2.1.0", codex: null, grok: null },
      managedEnv: { claude_code: ["ANTHROPIC_BASE_URL"] },
    }
    env.call.mockResolvedValueOnce(view)
    const got = await aiAccounts()
    expect(got.tools.map((t) => t.kind)).toEqual(["claude", "codex", "grok"])
    expect(got.managedEnv).toEqual({ claude_code: ["ANTHROPIC_BASE_URL"] })

    env.call.mockResolvedValueOnce({ ...view, managedEnv: null })
    const change = { op: "switch" as const, tool: "codex" as const, id: null }
    expect((await aiAccountSet(change)).managedEnv).toBeNull()
    expect(env.call).toHaveBeenLastCalledWith(COWORK_TEAM_COMMAND, {
      op: "ai_account_set",
      change,
    })
  })

  it("受管变量名：按 agent_type 取；没有名单、不认识的类型、坏数据都是空的", () => {
    const managed = {
      claude_code: ["ANTHROPIC_BASE_URL", 7, "ANTHROPIC_AUTH_TOKEN"],
      grok: "XAI_API_KEY",
    } as unknown as Record<string, string[]>
    expect(managedEnvKeys(managed, "claude_code")).toEqual([
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
    ])
    expect(managedEnvKeys(managed, "grok")).toEqual([])
    expect(managedEnvKeys(managed, "codex")).toEqual([])
    expect(managedEnvKeys(managed, "constructor")).toEqual([])
    expect(managedEnvKeys(managed, undefined)).toEqual([])
    expect(managedEnvKeys(null, "claude_code")).toEqual([])
  })

  it("设置页拿到的名单跟着最近一次 ai_accounts / ai_account_set 走", async () => {
    const view = {
      name: "wang",
      tools: [tool("claude")],
      clis: {},
      managedEnv: { claude_code: ["ANTHROPIC_BASE_URL"] },
    }
    const { result, rerender } = renderHook(
      ({ type }: { type: string | undefined }) => useManagedEnvKeys(type),
      { initialProps: { type: "claude_code" as string | undefined } }
    )

    env.call.mockResolvedValueOnce(view)
    await act(() => aiAccounts())
    expect(result.current).toEqual(["ANTHROPIC_BASE_URL"])

    rerender({ type: "codex" })
    expect(result.current).toEqual([])

    env.call.mockResolvedValueOnce({
      ...view,
      managedEnv: { codex: ["OPENAI_API_KEY"] },
    })
    await act(() =>
      aiAccountSet({ op: "switch", tool: "codex", id: "a12345678" })
    )
    expect(result.current).toEqual(["OPENAI_API_KEY"])

    // 不是 codeg（managedEnv: null）就什么都不锁
    env.call.mockResolvedValueOnce({ ...view, managedEnv: null })
    await act(() => aiAccounts())
    expect(result.current).toEqual([])
  })

  it("测试账户等得久：带上超时；结果只取 ok、message", async () => {
    env.call.mockResolvedValueOnce({ ok: false, message: "401", reply: "x" })
    expect(await aiAccountTest("claude", "a12345678")).toEqual({
      ok: false,
      message: "401",
    })
    expect(env.call).toHaveBeenLastCalledWith(
      COWORK_TEAM_COMMAND,
      { op: "ai_account_test", tool: "claude", id: "a12345678" },
      { timeoutMs: 30_000 }
    )
  })

  it("测试没通过：网关的完整回应也带回来", async () => {
    env.call.mockResolvedValueOnce({
      ok: false,
      message: "401",
      detail: '{"error":"bad key"}',
    })
    expect(await aiAccountTest("claude", "a12345678")).toEqual({
      ok: false,
      message: "401",
      detail: '{"error":"bad key"}',
    })
  })

  it("修改记录：形状不对的扔掉；每一家只看自己的，整套复制、首次导入三家都算", async () => {
    const row = (over: object) => ({
      at: "2026-12-23T06:05:00.000Z",
      actor: "wang",
      action: "user.agents",
      from: null,
      change: null,
      accounts: null,
      legacy: null,
      ...over,
    })
    const change = (tool: string, over: object = {}) => ({
      op: "update",
      tool,
      name: "网关 A",
      fields: ["model", 7],
      key: "set sk-…1234",
      enabled: null,
      ...over,
    })
    env.call.mockResolvedValueOnce({
      name: "wang",
      tools: [tool("claude")],
      clis: {},
      managedEnv: null,
      history: [
        row({ change: change("claude") }),
        row({ change: change("codex", { name: null, key: null }) }),
        row({ action: "user.agents.copy", from: "li", actor: "boss" }),
        row({ action: "user.agents.import", accounts: ["网关 A", 3] }),
        row({ legacy: ["claude", "grok"] }),
        row({ at: "什么时候" }),
        "坏的",
        null,
      ],
    })
    const got = await aiAccounts()
    expect(got.history).toHaveLength(5)
    expect(got.history?.[0]).toEqual({
      at: "2026-12-23T06:05:00.000Z",
      actor: "wang",
      action: "change",
      from: null,
      change: {
        op: "update",
        tool: "claude",
        name: "网关 A",
        fields: ["model"],
        key: "set sk-…1234",
      },
      legacy: [],
    })
    const kinds = (kind: "claude" | "codex" | "grok") =>
      aiHistoryOf(got, kind).map((e) =>
        e.change ? e.change.tool : e.legacy.length ? "legacy" : e.action
      )
    expect(kinds("claude")).toEqual(["claude", "copy", "import", "legacy"])
    expect(kinds("codex")).toEqual(["codex", "copy", "import"])
    expect(kinds("grok")).toEqual(["copy", "import", "legacy"])

    // 老控制面、团队管理里看别人的：没有这个字段
    env.call.mockResolvedValueOnce({ name: "wang", tools: [], clis: {} })
    const old = await aiAccounts()
    expect(old.history).toBeUndefined()
    expect(aiHistoryOf(old, "claude")).toEqual([])
  })

  it("ccr 没装上：安装记录的末尾带回来，不是字的扔掉", async () => {
    env.call.mockResolvedValueOnce({
      installed: false,
      installError: "下载不下来",
      installLog: ["下载 ccr", 3, "curl: (6) 找不到主机"],
    })
    expect((await selfCcr()).installLog).toEqual([
      "下载 ccr",
      "curl: (6) 找不到主机",
    ])
    env.call.mockResolvedValueOnce({ installed: true })
    expect((await selfCcr()).installLog).toBeUndefined()
  })

  it("中继上这台设备的状态：单独问，不顶掉记着的 ccr 状态", async () => {
    env.call.mockResolvedValueOnce({ installed: true, enabled: true })
    await selfCcr()
    const { result } = renderHook(() => useSelfCcrEnabled())
    expect(result.current).toBe(true)

    env.call.mockResolvedValueOnce({
      installed: true,
      enabled: false,
      relayDevice: { status: "paused" },
    })
    await act(async () => {
      expect(await selfCcrRelayDevice()).toBe("paused")
    })
    expect(env.call).toHaveBeenLastCalledWith(
      COWORK_TEAM_COMMAND,
      { op: "ccr", check: true },
      { timeoutMs: 30_000 }
    )
    expect(result.current).toBe(true)

    // 中继没响应、老控制面、看不懂的
    for (const relayDevice of [null, undefined, { status: "gone" }]) {
      env.call.mockResolvedValueOnce({ installed: true, relayDevice })
      expect(await selfCcrRelayDevice()).toBeNull()
    }
  })

  it("ccr：字段按契约取；解绑带 cascade；服务端报错原样成 CoworkTeamError", async () => {
    env.call.mockResolvedValueOnce({
      installed: true,
      version: "2.1.284",
      loggedIn: true,
      enabled: false,
      configured: true,
      binding: { by: "self", email: "w@x.test", admin: null },
      installing: false,
      installError: null,
      bin: "/home/cw-wang/.claude-relay/bin/ccr",
    })
    const ccr = await selfCcr()
    expect(ccr).toEqual({
      installed: true,
      version: "2.1.284",
      loggedIn: true,
      enabled: false,
      configured: true,
      binding: { by: "self", email: "w@x.test", admin: null },
      installing: false,
      installError: null,
      // 这份应答没有 latest 这几个字段（老控制面）
      latestKnown: false,
      latest: null,
      latestCheckedAt: null,
      latestError: false,
    })

    env.call.mockRejectedValueOnce({
      code: "ccr_in_use",
      message: "还有 li 在用你的 ccr",
    })
    const err = await selfCcrUnbind().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CoworkTeamError)
    expect((err as CoworkTeamError).code).toBe("ccr_in_use")
    expect(env.call).toHaveBeenLastCalledWith(COWORK_TEAM_COMMAND, {
      op: "ccr_unbind",
      cascade: false,
    })
  })
})

describe("记着本人 ccr 的状态，给顶上的面板和下面的智能体设置听", () => {
  beforeEach(() => {
    env.call.mockReset().mockResolvedValue({ installed: true, enabled: true })
  })

  it.each([
    ["useSelfCcrState", useSelfCcrState],
    ["useSelfCcrEnabled", useSelfCcrEnabled],
  ] as const)("%s：退订以后就不再通知", async (_name, useHook) => {
    renderHook(() => useHook()).unmount()
    const [subscribe] = vi.mocked(useSyncExternalStore).mock.lastCall!
    const heard = vi.fn()
    const unsubscribe = subscribe(heard)
    await selfCcr()
    await selfCcrUnbind()
    expect(heard).toHaveBeenCalledTimes(2)

    unsubscribe()
    await selfCcr()
    expect(heard).toHaveBeenCalledTimes(2)
  })
})

describe("兼管理员替员工配（cowork_admin 的 ai_*，抢先版 7b）", () => {
  beforeEach(() => {
    env.call.mockReset()
  })

  // 账户都是编的：兼管理员替 bob 配，从 carol 复制
  const view = {
    name: "bob",
    tools: [tool("claude"), tool("gemini")],
    clis: { claude: "2.1.0" },
    managedEnv: { claude_code: ["ANTHROPIC_BASE_URL"] },
    storeFile: "/home/cw-bob/.cowork/ai-accounts.json",
  }

  it("读、改、测、复制都走 cowork_admin，带员工的名字；测试、复制给够超时", async () => {
    env.call.mockResolvedValue(view)
    const read = await adminAiAccounts("bob")
    expect(read.name).toBe("bob")
    expect(read.tools.map((t) => t.kind)).toEqual(["claude"])
    expect(env.call).toHaveBeenLastCalledWith(
      COWORK_ADMIN_COMMAND,
      { op: "ai_accounts", name: "bob" },
      { timeoutMs: undefined }
    )

    const change = { op: "switch", tool: "codex", id: "a12345678" } as const
    await adminAiAccountSet("bob", change)
    expect(env.call).toHaveBeenLastCalledWith(
      COWORK_ADMIN_COMMAND,
      { op: "ai_account_set", name: "bob", change },
      { timeoutMs: undefined }
    )

    await adminAiAccountCopy("bob", "carol")
    expect(env.call).toHaveBeenLastCalledWith(
      COWORK_ADMIN_COMMAND,
      { op: "ai_account_copy", name: "bob", from: "carol" },
      { timeoutMs: 180_000 }
    )

    env.call.mockResolvedValueOnce({ ok: true, message: "回复了", key: "x" })
    expect(await adminAiAccountTest("bob", "claude", "a12345678")).toEqual({
      ok: true,
      message: "回复了",
    })
    expect(env.call).toHaveBeenLastCalledWith(
      COWORK_ADMIN_COMMAND,
      { op: "ai_account_test", name: "bob", tool: "claude", id: "a12345678" },
      { timeoutMs: 30_000 }
    )
  })

  it("看别人的账户不动本人智能体设置用的受管变量名单", async () => {
    const { result } = renderHook(() => useManagedEnvKeys("claude_code"))
    env.call.mockResolvedValueOnce({
      ...view,
      name: "alice",
      managedEnv: { claude_code: ["ANTHROPIC_AUTH_TOKEN"] },
    })
    await act(() => aiAccounts())
    expect(result.current).toEqual(["ANTHROPIC_AUTH_TOKEN"])

    env.call.mockResolvedValue(view)
    await act(() => adminAiAccounts("bob"))
    await act(() =>
      adminAiAccountSet("bob", { op: "switch", tool: "claude", id: null })
    )
    await act(() => adminAiAccountCopy("bob", "carol"))
    expect(result.current).toEqual(["ANTHROPIC_AUTH_TOKEN"])
  })

  it("智能体设置里的卡片用的本人账户：跟着本人的读、改走，看别人的不动", async () => {
    const { result } = renderHook(() => useOwnAiAccounts())
    env.call.mockResolvedValueOnce({ ...view, name: "alice" })
    await act(() => aiAccounts())
    expect(result.current?.name).toBe("alice")

    env.call.mockResolvedValueOnce({ ...view, name: "alice", tools: [] })
    await act(() => aiAccountSet({ op: "switch", tool: "claude", id: null }))
    expect(result.current?.name).toBe("alice")
    expect(result.current?.tools).toEqual([])

    env.call.mockResolvedValue(view)
    await act(() => adminAiAccounts("bob"))
    await act(() =>
      adminAiAccountSet("bob", { op: "switch", tool: "claude", id: null })
    )
    await act(() => adminAiAccountCopy("bob", "carol"))
    expect(result.current?.name).toBe("alice")
  })

  it("服务端的错误原样成 CoworkTeamError", async () => {
    env.call.mockRejectedValueOnce({
      code: "not_found",
      message: "员工 boss 不存在",
    })
    const err = await adminAiAccounts("boss").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CoworkTeamError)
    expect((err as CoworkTeamError).code).toBe("not_found")
    expect((err as CoworkTeamError).message).toBe("员工 boss 不存在")
  })
})
