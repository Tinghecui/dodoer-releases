import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type {
  AiAccount,
  AiAccounts,
  AiHistoryEntry,
  SelfCcr,
} from "@/lib/cowork/ai-accounts"
import { CoworkTeamError } from "@/lib/cowork/team"

const env = vi.hoisted(() => ({
  portal: true,
  caps: ["ai_accounts"] as string[] | null,
  probes: 0,
  view: null as unknown,
  ccr: null as unknown,
  set: vi.fn(),
  test: vi.fn(),
  ccrCall: vi.fn(),
  unbind: vi.fn(),
  relayDevice: vi.fn(),
  opened: [] as string[],
  selfLoads: 0,
  adminLoad: vi.fn(),
  adminSet: vi.fn(),
  adminTest: vi.fn(),
}))

vi.mock("@/lib/cowork/info", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/info")>()),
  useCoworkInfo: () => ({ projectsRoot: null, portal: env.portal }),
}))
vi.mock("@/lib/cowork/sign-in", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/sign-in")>()),
  openCoworkAiAccounts: (agent: string) => env.opened.push(agent),
}))
vi.mock("@/lib/cowork/ai-accounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/ai-accounts")>()),
  coworkCapabilities: async () => {
    env.probes++
    return env.caps
  },
  aiAccounts: async () => {
    env.selfLoads++
    return env.view
  },
  aiAccountSet: (...args: unknown[]) => env.set(...args),
  aiAccountTest: (...args: unknown[]) => env.test(...args),
  selfCcr: (...args: unknown[]) => env.ccrCall(...args),
  selfCcrUnbind: (...args: unknown[]) => env.unbind(...args),
  selfCcrRelayDevice: () => env.relayDevice(),
  adminAiAccounts: (...args: unknown[]) => env.adminLoad(...args),
  adminAiAccountSet: (...args: unknown[]) => env.adminSet(...args),
  adminAiAccountTest: (...args: unknown[]) => env.adminTest(...args),
}))

import {
  AgentAccountsSection,
  AiAccountsPanel,
  openAiAccountsTool,
} from "./ai-accounts-panel"

const account = (over: Partial<AiAccount>): AiAccount => ({
  id: "a00000001",
  name: "网关 A",
  preset: null,
  auth: "api_key",
  baseUrl: "https://gw-a.test/v1",
  key: { set: true, hint: "sk-…1234" },
  keyField: null,
  model: "",
  models: [],
  env: [],
  current: false,
  ...over,
})

function view(): AiAccounts {
  return {
    name: "wang",
    clis: { claude: "2.1.0", codex: "0.1.0", grok: null },
    managedEnv: null,
    tools: [
      {
        kind: "claude",
        label: "Claude Code",
        current: null,
        oauth: { supported: true, loggedIn: false },
        accounts: [],
      },
      {
        kind: "codex",
        label: "Codex",
        current: "a00000001",
        oauth: { supported: true, loggedIn: true },
        accounts: [
          account({ current: true }),
          account({
            id: "a00000002",
            name: "网关 B",
            baseUrl: "https://gw-b.test/v1",
            env: [
              { name: "FOO", secret: false, value: "1" },
              { name: "EXTRA_TOKEN", secret: true, hint: "…9999" },
            ],
          }),
        ],
      },
      {
        kind: "grok",
        label: "Grok",
        current: null,
        oauth: { supported: false, loggedIn: false },
        accounts: [],
      },
    ],
  }
}

const ccr = (over: Partial<SelfCcr> = {}): SelfCcr => ({
  installed: true,
  version: "2.1.284",
  loggedIn: true,
  enabled: true,
  configured: true,
  binding: { by: "self", email: "w@x.test", admin: null },
  installing: false,
  installError: null,
  latestKnown: false,
  latest: null,
  latestCheckedAt: null,
  latestError: false,
  ...over,
})

function renderSection() {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={{}}>
      <AgentAccountsSection />
    </NextIntlClientProvider>
  )
}

function resetSelf() {
  env.portal = true
  env.caps = ["ai_accounts"]
  env.probes = 0
  env.view = view()
  env.opened = []
  env.set.mockReset().mockResolvedValue(view())
  env.test.mockReset()
  env.ccrCall.mockReset().mockResolvedValue(ccr())
  env.unbind.mockReset()
  env.relayDevice.mockReset().mockResolvedValue("active")
}

describe("设置 → 智能体顶上的 AI 账户（抢先版 7a）", () => {
  beforeEach(resetSelf)

  it("控制面没有 ai_accounts：照旧是去门户的说明；不是门户部署什么都不画", async () => {
    env.caps = []
    const { unmount } = renderSection()
    expect(
      await screen.findByTestId("cowork-agent-accounts-notice")
    ).toBeTruthy()
    expect(screen.queryByTestId("cowork-ai-accounts")).toBeNull()
    unmount()

    env.portal = false
    const { container } = renderSection()
    await Promise.resolve()
    expect(container.innerHTML).toBe("")
  })

  it("没问到控制面有没有（断网、登录过期）：不说去门户配置，能重试；窗口回来自己再问，问到了就换成面板", async () => {
    env.caps = null
    renderSection()
    const retry = await screen.findByRole("button", { name: "重试" })
    expect(screen.queryByTestId("cowork-agent-accounts-notice")).toBeNull()
    expect(screen.queryByText(/门户/)).toBeNull()
    expect(env.opened).toEqual([])

    // 再问还是没问到：还停在这里
    fireEvent.click(retry)
    await waitFor(() => expect(env.probes).toBe(2))
    expect(await screen.findByRole("button", { name: "重试" })).toBeTruthy()

    env.caps = ["ai_accounts"]
    fireEvent.focus(window)
    expect(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    ).toBeTruthy()
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull()
    // 问到了就不再问
    fireEvent.focus(window)
    await act(async () => {})
    expect(env.probes).toBe(3)
    cleanup()

    // 问到了，控制面确实没有：这时才是去门户的说明
    env.caps = []
    renderSection()
    expect(
      await screen.findByTestId("cowork-agent-accounts-notice")
    ).toBeTruthy()
  })

  it("手机宽度：名字自己占一行、放不下就换行，四个按钮在下面；一行的时候截掉的能看全", async () => {
    renderSection()
    const top = await screen.findByRole("button", { name: "Codex · 网关 A" })
    // 顶上那个按钮：放不下就在按钮里换行，不伸出去被裁掉
    for (const c of ["h-auto", "max-w-full", "whitespace-normal"])
      expect(top.className.split(" ")).toContain(c)
    fireEvent.click(top)
    const box = await screen.findByTestId("cowork-ai-accounts-codex")
    expect(box.className).toContain("@container")
    const name = within(box).getByTitle("网关 A gw-a.test · sk-…1234")
    // 窄的时候换行，宽的时候才截
    expect(name.className).toContain("[overflow-wrap:anywhere]")
    expect(name.className).toContain("@lg:truncate")
    expect(name.className).not.toMatch(/(^|\s)truncate/)
    const row = name.parentElement!
    expect(row.className).not.toMatch(/(^|\s)grid-cols/)
    expect(row.className).toContain("@lg:grid-cols-[1fr_auto]")
  })

  it("测试结果里有很长的地址：能断行，不把面板撑宽", async () => {
    const message = `网关让跳转到 https://login.example.com/${"a".repeat(180)}…（302）`
    env.test.mockResolvedValue({ ok: false, message })
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    )
    fireEvent.click(screen.getAllByRole("button", { name: "测试" })[0])
    const said = await screen.findByText(`不可用：${message}`)
    expect(said.className).toContain("[overflow-wrap:anywhere]")
  })

  it("平时只一行：三家各一个按钮写着在用的是哪个；点开 Codex 切到另一个", async () => {
    renderSection()
    expect(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    ).toBeTruthy()
    expect(
      screen.getByRole("button", { name: "Claude Code · 未设置" })
    ).toBeTruthy()
    expect(screen.queryByTestId("cowork-ai-accounts-codex")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Codex · 网关 A" }))
    const box = await screen.findByTestId("cowork-ai-accounts-codex")
    expect(box.textContent).toContain("gw-a.test")
    expect(box.textContent).toContain("sk-…1234")
    fireEvent.click(screen.getByRole("button", { name: "用这个" }))
    await waitFor(() =>
      expect(env.set).toHaveBeenCalledWith({
        op: "switch",
        tool: "codex",
        id: "a00000002",
      })
    )
  })

  it("添加自定义网关：地址和 key 都要填；填好以后提交 add", async () => {
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Grok · 未设置" })
    )
    expect(
      screen.getByText("服务器上没装这个命令行，请管理员装。")
    ).toBeTruthy()
    expect(screen.queryByRole("button", { name: "添加官方登录" })).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "添加自定义网关" }))
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(await screen.findByText("请求地址和 API key 都要填。")).toBeTruthy()
    expect(env.set).not.toHaveBeenCalled()

    fireEvent.change(screen.getByPlaceholderText("https://"), {
      target: { value: "gw.test" },
    })
    const key = document.querySelector<HTMLInputElement>(
      'input[type="password"]'
    )!
    fireEvent.change(key, { target: { value: "sk-new-0001" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() =>
      expect(env.set).toHaveBeenCalledWith({
        op: "add",
        tool: "grok",
        account: {
          name: "",
          preset: "custom",
          auth: "api_key",
          baseUrl: "gw.test",
          key: "sk-new-0001",
          model: "",
          models: [],
          env: {},
        },
      })
    )
  })

  it("编辑：key 留空不改；改了附带变量但没重填带密钥的那个，不提交", async () => {
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    )
    fireEvent.click(screen.getAllByRole("button", { name: "编辑" })[1])
    const envBox = screen.getByPlaceholderText("每行 名字=值")
    fireEvent.change(envBox, { target: { value: "FOO=2" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(
      await screen.findByText(/带密钥的变量也要重新填.*EXTRA_TOKEN/)
    ).toBeTruthy()
    expect(env.set).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText("EXTRA_TOKEN"), {
      target: { value: "tok-2" },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() => expect(env.set).toHaveBeenCalledTimes(1))
    const change = env.set.mock.calls[0][0]
    expect(change.op).toBe("update")
    expect(change.id).toBe("a00000002")
    expect(change.account.key).toBeUndefined()
    expect(change.account.env).toEqual({ FOO: "2", EXTRA_TOKEN: "tok-2" })
  })

  it("删除要点两下；测试结果写在那一行下面", async () => {
    env.test.mockResolvedValue({ ok: false, message: "401 key 不对" })
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    )
    fireEvent.click(screen.getAllByRole("button", { name: "删除" })[0])
    expect(env.set).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }))
    await waitFor(() =>
      expect(env.set).toHaveBeenCalledWith({
        op: "remove",
        tool: "codex",
        id: "a00000001",
      })
    )

    fireEvent.click(screen.getAllByRole("button", { name: "测试" })[0])
    expect(await screen.findByText("不可用：401 key 不对")).toBeTruthy()
  })

  it("ccr 在 Claude 那一栏：解绑遇到别人在用先问，再一起收回；没绑定的去门户绑", async () => {
    env.unbind
      .mockRejectedValueOnce(
        new CoworkTeamError("ccr_in_use", "还有 li 在用你的 ccr")
      )
      .mockResolvedValueOnce(ccr({ binding: null }))
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Claude Code · 未设置" })
    )
    const box = await screen.findByTestId("cowork-ai-accounts-ccr")
    await waitFor(() => expect(box.textContent).toContain("绑定 w@x.test"))

    fireEvent.click(screen.getByRole("button", { name: "解绑" }))
    expect(await screen.findByText(/还有 li 在用你的 ccr/)).toBeTruthy()
    expect(env.unbind).toHaveBeenLastCalledWith(false)
    fireEvent.click(screen.getByRole("button", { name: "一起收回" }))
    await waitFor(() => expect(env.unbind).toHaveBeenLastCalledWith(true))

    fireEvent.click(await screen.findByRole("button", { name: "去门户绑定" }))
    expect(env.opened).toEqual(["claude_code"])
  })

  const openClaude = async () => {
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Claude Code · 未设置" })
    )
    const box = await screen.findByTestId("cowork-ai-accounts-ccr")
    await waitFor(() => expect(box.textContent).toContain("已装"))
    return box
  }

  it("管理员替他绑的：写着用的是谁的账户，能改成绑定自己的；自己绑的没有这个按钮", async () => {
    env.ccrCall.mockResolvedValue(
      ccr({
        binding: { by: "admin", email: "boss@x.test", admin: "老张" },
      })
    )
    const box = await openClaude()
    expect(box.textContent).toContain("用的是管理员 老张 的中继账户")
    expect(box.textContent).toContain("boss@x.test")
    fireEvent.click(
      within(box).getByRole("button", { name: "改成绑定我自己的" })
    )
    expect(env.opened).toEqual(["claude_code"])
    cleanup()

    env.ccrCall.mockResolvedValue(ccr())
    const own = await openClaude()
    expect(own.textContent).toContain("绑定 w@x.test")
    expect(
      screen.queryByRole("button", { name: "改成绑定我自己的" })
    ).toBeNull()
    cleanup()

    // 中继的令牌撤了：去了门户也绑不了
    env.ccrCall.mockResolvedValue(
      ccr({
        configured: false,
        binding: { by: "admin", email: "boss@x.test", admin: "老张" },
      })
    )
    await openClaude()
    expect(
      screen.queryByRole("button", { name: "改成绑定我自己的" })
    ).toBeNull()
  })

  it("ccr 没装上：失败原因下面摆安装记录的末尾", async () => {
    env.ccrCall.mockResolvedValue(
      ccr({
        installError: "下载不下来",
        installLog: ["下载 ccr", "curl: (6) 找不到主机"],
      })
    )
    const box = await openClaude()
    expect(box.textContent).toContain("没装上：下载不下来")
    const log = within(box).getByTestId("cowork-ccr-install-log")
    expect(log.textContent).toBe("下载 ccr\ncurl: (6) 找不到主机")
    expect(log.getAttribute("dir")).toBe("ltr")
    cleanup()

    env.ccrCall.mockResolvedValue(ccr({ installError: "下载不下来" }))
    await openClaude()
    expect(screen.queryByTestId("cowork-ccr-install-log")).toBeNull()
  })

  it("中继上这台设备被暂停：说去哪恢复，不给「重新写入登录」；恢复了回到窗口就消失", async () => {
    env.relayDevice.mockResolvedValue("paused")
    const box = await openClaude()
    const note = await within(box).findByTestId("cowork-ccr-relay-device")
    expect(note.textContent).toBe("中继上这台设备被暂停了：去中继面板上恢复。")
    expect(
      within(box).queryByRole("button", { name: "重新写入登录" })
    ).toBeNull()
    expect(env.relayDevice).toHaveBeenCalledTimes(1)

    env.relayDevice.mockResolvedValue("active")
    fireEvent.focus(window)
    await waitFor(() =>
      expect(within(box).queryByTestId("cowork-ccr-relay-device")).toBeNull()
    )
    expect(
      within(box).getByRole("button", { name: "重新写入登录" })
    ).toBeTruthy()
    // 好好的就不再每次回来都去问中继
    fireEvent.focus(window)
    await act(async () => {})
    expect(env.relayDevice).toHaveBeenCalledTimes(2)
  })

  it("管理员绑的被暂停：叫他找那位管理员", async () => {
    env.ccrCall.mockResolvedValue(
      ccr({
        binding: { by: "admin", email: "boss@x.test", admin: "老张" },
      })
    )
    env.relayDevice.mockResolvedValue("paused")
    const box = await openClaude()
    expect(
      (await within(box).findByTestId("cowork-ccr-relay-device")).textContent
    ).toBe("中继上这台设备被暂停了：找管理员 老张 在中继面板上恢复。")
  })

  it("被撤销：点「重新写入登录」，写好以后再问一次", async () => {
    env.relayDevice.mockResolvedValue("revoked")
    const box = await openClaude()
    expect(
      (await within(box).findByTestId("cowork-ccr-relay-device")).textContent
    ).toBe("中继上这台设备被撤销了：点「重新写入登录」重新签一台。")
    env.relayDevice.mockResolvedValue("active")
    fireEvent.click(within(box).getByRole("button", { name: "重新写入登录" }))
    await waitFor(() =>
      expect(within(box).queryByTestId("cowork-ccr-relay-device")).toBeNull()
    )
    expect(env.ccrCall).toHaveBeenCalledWith("ccr_relogin")
    expect(env.relayDevice).toHaveBeenCalledTimes(2)
  })

  it("重新写入登录以后，之前问的那次才回来：旧的那台怎样不算数", async () => {
    let late: (status: string) => void = () => {}
    env.relayDevice.mockReturnValueOnce(
      new Promise((resolve) => {
        late = resolve
      })
    )
    const box = await openClaude()
    fireEvent.click(within(box).getByRole("button", { name: "重新写入登录" }))
    await waitFor(() => expect(env.relayDevice).toHaveBeenCalledTimes(2))
    await act(async () => late("revoked"))
    expect(within(box).queryByTestId("cowork-ccr-relay-device")).toBeNull()
  })

  it("没绑定的不去问中继；中继没响应什么都不说", async () => {
    env.ccrCall.mockResolvedValue(ccr({ binding: null }))
    await openClaude()
    await act(async () => {})
    expect(env.relayDevice).not.toHaveBeenCalled()
    cleanup()

    env.ccrCall.mockResolvedValue(ccr())
    env.relayDevice.mockRejectedValue(new Error("超时"))
    const box = await openClaude()
    await act(async () => {})
    expect(env.relayDevice).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("cowork-ccr-relay-device")).toBeNull()
    expect(box.textContent).not.toContain("超时")
  })
})

describe("编辑账户：门户上能做的这里都能做", () => {
  beforeEach(resetSelf)

  const editSecond = async () => {
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    )
    fireEvent.click(screen.getAllByRole("button", { name: "编辑" })[1])
  }
  const withSecond = (over: Partial<AiAccount>) => {
    const v = view()
    Object.assign(v.tools[1].accounts[1], over)
    env.view = v
  }

  it("只提交改了的字段；什么都没改就收起来，不提交", async () => {
    await editSecond()
    fireEvent.change(screen.getByDisplayValue("https://gw-b.test/v1"), {
      target: { value: "https://gw-c.test/v1" },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() =>
      expect(env.set).toHaveBeenCalledWith({
        op: "update",
        tool: "codex",
        id: "a00000002",
        account: { baseUrl: "https://gw-c.test/v1" },
      })
    )
    env.set.mockClear()
    cleanup()

    await editSecond()
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "保存" })).toBeNull()
    )
    expect(env.set).not.toHaveBeenCalled()
  })

  it("模型的显示名看得到、改得了，改别的字段不会丢", async () => {
    withSecond({
      env: [],
      models: [
        { id: "gpt-a", label: "大的" },
        { id: "gpt-b", label: "gpt-b" },
      ],
    })
    await editSecond()
    const models = screen.getByPlaceholderText(
      "每行一个：模型ID 或 模型ID = 显示名"
    )
    expect((models as HTMLTextAreaElement).value).toBe("gpt-a = 大的\ngpt-b")
    fireEvent.change(models, {
      target: { value: "gpt-a = 更大的\ngpt-b\ngpt-c=小的" },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() =>
      expect(env.set).toHaveBeenCalledWith({
        op: "update",
        tool: "codex",
        id: "a00000002",
        account: {
          models: [
            { id: "gpt-a", label: "更大的" },
            "gpt-b",
            { id: "gpt-c", label: "小的" },
          ],
        },
      })
    )
  })

  it("模型 ID 里带 =、# 开头的：只改名称不碰模型列表；改了别的行，它们原样留着", async () => {
    const models = [
      { id: "a=b", label: "a=b" },
      { id: "#x", label: "#x" },
      { id: "c=d", label: "丙" },
      { id: "gpt-a", label: "大的" },
    ]
    withSecond({ env: [], models })
    await editSecond()
    fireEvent.change(screen.getByDisplayValue("网关 B"), {
      target: { value: "网关 C" },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() =>
      expect(env.set).toHaveBeenCalledWith({
        op: "update",
        tool: "codex",
        id: "a00000002",
        account: { name: "网关 C" },
      })
    )
    env.set.mockClear()
    cleanup()

    await editSecond()
    const box = screen.getByPlaceholderText(
      "每行一个：模型ID 或 模型ID = 显示名"
    ) as HTMLTextAreaElement
    fireEvent.change(box, {
      target: { value: `${box.value}\n# 注释\ngpt-n = 新的` },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() => expect(env.set).toHaveBeenCalledTimes(1))
    expect(env.set.mock.calls[0][0].account).toEqual({
      models: [
        "a=b",
        "#x",
        { id: "c=d", label: "丙" },
        { id: "gpt-a", label: "大的" },
        { id: "gpt-n", label: "新的" },
      ],
    })
  })

  it("清掉正在用的那个的 key：先提醒，再点一下才提交；取消勾选就不提了；没在用的不拦", async () => {
    const warn = /正在用的就是它/
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    )
    fireEvent.click(screen.getAllByRole("button", { name: "编辑" })[0])
    fireEvent.click(screen.getByRole("checkbox", { name: "清除" }))
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(screen.getByText(warn).getAttribute("role")).toBe("alert")
    expect(env.set).not.toHaveBeenCalled()

    // 改主意了：提醒收起来，再勾上又要重新提醒
    fireEvent.click(screen.getByRole("checkbox", { name: "清除" }))
    expect(screen.queryByText(warn)).toBeNull()
    fireEvent.click(screen.getByRole("checkbox", { name: "清除" }))
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(env.set).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "仍然清除" }))
    await waitFor(() =>
      expect(env.set).toHaveBeenCalledWith({
        op: "update",
        tool: "codex",
        id: "a00000001",
        account: { key: null },
      })
    )
  })

  it("能清除 key；没有 key 的不给这个勾", async () => {
    await editSecond()
    const clear = screen.getByRole("checkbox", { name: "清除" })
    fireEvent.click(clear)
    expect(
      document.querySelector<HTMLInputElement>('input[type="password"]')
        ?.disabled
    ).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() =>
      expect(env.set).toHaveBeenCalledWith({
        op: "update",
        tool: "codex",
        id: "a00000002",
        account: { key: null },
      })
    )
    cleanup()

    withSecond({ key: { set: false, hint: "" } })
    await editSecond()
    expect(screen.queryByRole("checkbox", { name: "清除" })).toBeNull()
  })

  it("测试没通过：点开能看网关的完整回应；通过的不摆", async () => {
    env.test.mockResolvedValue({
      ok: false,
      message: "401 key 不对",
      detail: '{"error":"bad key"}',
    })
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    )
    fireEvent.click(screen.getAllByRole("button", { name: "测试" })[0])
    expect(await screen.findByText("网关的完整回应")).toBeTruthy()
    expect(screen.getByText('{"error":"bad key"}').getAttribute("dir")).toBe(
      "ltr"
    )

    env.test.mockResolvedValue({ ok: true, message: "好", detail: "原文" })
    fireEvent.click(screen.getAllByRole("button", { name: "测试" })[0])
    expect(await screen.findByText("可用：好")).toBeTruthy()
    expect(screen.queryByText("网关的完整回应")).toBeNull()
  })
})

describe("最近的修改", () => {
  beforeEach(resetSelf)

  const entry = (over: Partial<AiHistoryEntry>): AiHistoryEntry => ({
    at: "2026-12-23T06:05:00.000Z",
    actor: "wang",
    action: "change",
    from: null,
    change: null,
    legacy: [],
    ...over,
  })
  const change = (
    over: Partial<NonNullable<AiHistoryEntry["change"]>>
  ): Partial<AiHistoryEntry> => ({
    change: {
      op: "update",
      tool: "codex",
      name: "公司网关",
      fields: [],
      key: null,
      ...over,
    },
  })
  const openCodex = async (history: AiHistoryEntry[] | undefined) => {
    env.view = { ...view(), history }
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    )
  }

  it("在最底下，默认收着，写着最近一次是谁；点开列出时间、谁、做了什么", async () => {
    await openCodex([
      entry({ actor: "boss", ...change({ op: "switch" }) }),
      entry({
        ...change({
          fields: ["model", "env", "baseUrl", "notes"],
          key: "set sk-…1234",
        }),
      }),
      entry(change({ key: "cleared" })),
      entry(change({ op: "add" })),
      entry(change({ op: "remove" })),
      entry(change({ op: "switch", name: null })),
      entry({ actor: null, action: "copy", from: "li" }),
      entry({ action: "import" }),
      entry({ legacy: ["codex"] }),
      entry(change({ op: "enable" })),
      // 别家的不列
      entry(change({ tool: "claude", name: "别家" })),
    ])
    const box = screen.getByTestId("cowork-ai-accounts-history")
    expect((box as HTMLDetailsElement).open).toBe(false)
    expect(box.parentElement?.lastElementChild).toBe(box)
    const head = box.querySelector("summary")
    expect(head?.textContent).toMatch(/^最近的修改\s*管理员 .*12.*23/)

    const rows = within(box)
      .getAllByRole("listitem", { hidden: true })
      .map((li) => [...li.children].slice(1).map((c) => c.textContent))
    expect(rows).toEqual([
      ["管理员", "切换到「公司网关」"],
      [
        "你",
        "改了「公司网关」：默认模型、附带的环境变量、请求地址、备注、API key（sk-…1234）",
      ],
      ["你", "改了「公司网关」：API key（清除）"],
      ["你", "添加「公司网关」"],
      ["你", "删除「公司网关」"],
      ["你", "改成都不用"],
      ["—", "从 li 复制了整套账户"],
      ["你", "把原来的配置导成了账户"],
      ["你", "改了配置"],
      ["你", "改了配置"],
    ])
  })

  it("没有记录、老控制面都不画", async () => {
    await openCodex([])
    expect(screen.queryByTestId("cowork-ai-accounts-history")).toBeNull()
    cleanup()
    await openCodex(undefined)
    expect(screen.queryByTestId("cowork-ai-accounts-history")).toBeNull()
  })

  it("在这里改了以后，记录跟着应答更新", async () => {
    await openCodex([])
    env.set.mockResolvedValue({
      ...view(),
      history: [entry(change({ op: "switch", name: "网关 B" }))],
    })
    fireEvent.click(screen.getByRole("button", { name: "用这个" }))
    const box = await screen.findByTestId("cowork-ai-accounts-history")
    expect(box.textContent).toContain("切换到「网关 B」")
  })
})

describe("团队管理里替员工配（target，抢先版 7b）", () => {
  beforeEach(() => {
    env.selfLoads = 0
    env.set.mockReset()
    env.test.mockReset()
    env.ccrCall.mockReset()
    env.adminLoad.mockReset().mockResolvedValue(view())
    env.adminSet.mockReset().mockResolvedValue(view())
    env.adminTest
      .mockReset()
      .mockResolvedValue({ ok: true, message: "回复了，1.2 秒" })
  })

  function renderTarget() {
    return render(
      <NextIntlClientProvider locale="zh-CN" messages={{}}>
        <AiAccountsPanel target="bob" />
      </NextIntlClientProvider>
    )
  }

  it("读、切换、测试都带员工的名字走管理接口，不碰本人的", async () => {
    renderTarget()
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    )
    expect(env.adminLoad).toHaveBeenCalledWith("bob")
    fireEvent.click(screen.getByRole("button", { name: "用这个" }))
    await waitFor(() =>
      expect(env.adminSet).toHaveBeenCalledWith("bob", {
        op: "switch",
        tool: "codex",
        id: "a00000002",
      })
    )
    fireEvent.click(screen.getAllByRole("button", { name: "测试" })[0])
    expect(await screen.findByText("可用：回复了，1.2 秒")).toBeTruthy()
    expect(env.adminTest).toHaveBeenCalledWith("bob", "codex", "a00000001")
    expect(env.selfLoads).toBe(0)
    expect(env.set).not.toHaveBeenCalled()
    expect(env.test).not.toHaveBeenCalled()
  })

  it("Claude 那一栏不带本人的 ccr；命令行没装时叫人去「智能体」标签装", async () => {
    renderTarget()
    fireEvent.click(
      await screen.findByRole("button", { name: "Claude Code · 未设置" })
    )
    await screen.findByTestId("cowork-ai-accounts-claude")
    expect(screen.queryByTestId("cowork-ai-accounts-ccr")).toBeNull()
    expect(env.ccrCall).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Grok · 未设置" }))
    expect(
      await screen.findByText(
        "服务器上还没装这个命令行，到「智能体」标签里装。"
      )
    ).toBeTruthy()
  })

  it("下面智能体设置的「去上方改」只打开本人的面板，团队管理里的不动", async () => {
    env.view = view()
    env.ccrCall.mockResolvedValue(ccr())
    render(
      <NextIntlClientProvider locale="zh-CN" messages={{}}>
        <div data-testid="own">
          <AiAccountsPanel />
        </div>
        <div data-testid="admin">
          <AiAccountsPanel target="bob" />
        </div>
      </NextIntlClientProvider>
    )
    const own = await screen.findByTestId("own")
    const admin = screen.getByTestId("admin")
    await within(own).findByRole("button", { name: "Codex · 网关 A" })
    await within(admin).findByRole("button", { name: "Codex · 网关 A" })

    act(() => openAiAccountsTool("codex"))
    expect(
      await within(own).findByTestId("cowork-ai-accounts-codex")
    ).toBeTruthy()
    expect(within(admin).queryByTestId("cowork-ai-accounts-codex")).toBeNull()

    // 已经开着的再要一次还是开着（不是来回切）
    act(() => openAiAccountsTool("codex"))
    expect(within(own).getByTestId("cowork-ai-accounts-codex")).toBeTruthy()
  })
})
