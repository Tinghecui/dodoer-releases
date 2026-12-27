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
  parseModelLines,
} from "./ai-accounts-panel"

// 读模型列表的规矩：[原来的模型, 文本框里的字, 读出来的, 分不清的行]。
// 门户那份（control/tests/web/portal-ui.test.ts 的 MODEL_LINE_CASES）是同一批例子，改一处要改两处
type ModelRow = { id: string; label: string }
const m = (id: string, label = id): ModelRow => ({ id, label })
const ODD = [m("a=b"), m("#x"), m("c=d", "丙"), m("k==", "尾=号"), m("a")]
const MODEL_LINE_CASES: [ModelRow[], string, ModelRow[], string[]?][] = [
  // 没动过的行原样用回
  [ODD, "a=b\n#x\nc=d = 丙\nk== = 尾=号\na", ODD],
  // 只改显示名：ID 还是原来的
  [ODD, "a=b = 甲乙", [m("a=b", "甲乙")]],
  [ODD, "a=b=甲乙", [m("a=b", "甲乙")]],
  [ODD, "c=d = 丁", [m("c=d", "丁")]],
  [ODD, "k== = 新=名", [m("k==", "新=名")]],
  [ODD, "#x = 井", [m("#x", "井")]],
  // 去掉显示名
  [ODD, "c=d", [m("c=d")]],
  [ODD, "c=d =", [m("c=d")]],
  // `a` 和 `a=b` 都有：长的优先，短的照旧
  [ODD, "a=b = 长的\na = 短的", [m("a=b", "长的"), m("a", "短的")]],
  [ODD, "a=c", [m("a", "c")]],
  // ID 长的优先：`a` 排在前面，改的是 `a=b` 的显示名，挨着写也不能算到 `a` 头上
  [[m("a"), m("a=b")], "a=b=New", [m("a=b", "New")]],
  [[m("a"), m("a=b")], "a=b=新名", [m("a=b", "新名")]],
  [[m("a"), m("a=b")], "a\na=b = 新名", [m("a"), m("a=b", "新名")]],
  // 原来没有的行：两边有空格的「=」后面是显示名，前面整个是 ID，ID 里可以带「=」
  [
    ODD,
    "new-1 = 新加的\nr=s = 新模型\nz== = 尾=号\nplain",
    [m("new-1", "新加的"), m("r=s", "新模型"), m("z==", "尾=号"), m("plain")],
  ],
  // 只有一边有空格的也算
  [[], "r=s= 甲\nt=u =乙\nv=w =", [m("r=s", "甲"), m("t=u", "乙"), m("v=w")]],
  // 挨着写的「=」：后面有 ID 里不会有的字（中文、空格）是显示名
  [
    [],
    "new-2=新加的\nnew-3=Big One\nr=s=新名",
    [m("new-2", "新加的"), m("new-3", "Big One"), m("r=s", "新名")],
  ],
  // 没有就分不清是「ID=显示名」还是整行都是 ID，不猜
  [
    [],
    "gpt-4o=GPT4o\nplain\np=q\nx=y=z\nz==",
    [m("plain")],
    ["gpt-4o=GPT4o", "p=q", "x=y=z", "z=="],
  ],
  // 等号打头的前面没有 ID，只能整行都是
  [[], "=x", [m("=x")]],
  // 报错里给的两种写法都读得回来
  [
    [],
    "gpt-4o = GPT4o\np=q = p=q\nx = y=z\nz== = z==",
    [m("gpt-4o", "GPT4o"), m("p=q"), m("x", "y=z"), m("z==")],
  ],
  // 新 ID 的开头正好是还在表里的模型
  [[m("a")], "a\na=x", [m("a")], ["a=x"]],
  [[m("a")], "a\na=x = a=x", [m("a"), m("a=x")]],
  [[m("a")], "a=x = 新\na = 甲", [m("a=x", "新"), m("a", "甲")]],
  [[m("a")], "a=x = 新", [m("a=x", "新")]],
  [
    [m("gpt-a", "大的")],
    "gpt-ab = 乙\ngpt-a=小的",
    [m("gpt-ab", "乙"), m("gpt-a", "小的")],
  ],
  [[], "a=b = 甲乙", [m("a=b", "甲乙")]],
]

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

  it("正改着一个账户时点另一个的「编辑」：表单换成那一个的内容，不会把前一个的存到它头上；再点自己的不丢正在填的", async () => {
    renderSection()
    fireEvent.click(
      await screen.findByRole("button", { name: "Codex · 网关 A" })
    )
    const edit = (nth: number) =>
      fireEvent.click(screen.getAllByRole("button", { name: "编辑" })[nth])
    const shown = (value: string) => screen.queryByDisplayValue(value) !== null

    // 开着网关 B 的表单，点网关 A 的「编辑」，什么都没填就保存：A 没有改动，不提交
    edit(1)
    expect(shown("https://gw-b.test/v1")).toBe(true)
    edit(0)
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "保存" })).toBeNull()
    )
    expect(env.set.mock.calls).toEqual([])

    // 表单里是点的那一个的内容
    edit(0)
    expect(shown("https://gw-a.test/v1")).toBe(true)
    expect(shown("https://gw-b.test/v1")).toBe(false)
    fireEvent.change(screen.getByDisplayValue("https://gw-a.test/v1"), {
      target: { value: "https://typed.test/v1" },
    })
    // 再点自己的「编辑」：正在填的还在
    edit(0)
    expect(shown("https://typed.test/v1")).toBe(true)
    // 点另一个的：换成它的，刚才给 A 填的不带过去
    edit(1)
    expect(shown("https://gw-b.test/v1")).toBe(true)
    expect(shown("https://typed.test/v1")).toBe(false)
    fireEvent.change(screen.getByDisplayValue("https://gw-b.test/v1"), {
      target: { value: "https://gw-c.test/v1" },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() => expect(env.set).toHaveBeenCalled())
    expect(env.set.mock.calls).toEqual([
      [
        {
          op: "update",
          tool: "codex",
          id: "a00000002",
          account: { baseUrl: "https://gw-c.test/v1" },
        },
      ],
    ])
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
      "每行一个：模型ID 或 模型ID = 显示名（等号两边留空格）；ID 里带「=」的写成 p=q = p=q"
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
      "每行一个：模型ID 或 模型ID = 显示名（等号两边留空格）；ID 里带「=」的写成 p=q = p=q"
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

  it("模型 ID 里带 =、# 开头的：改它的显示名，ID 不变", async () => {
    withSecond({
      env: [],
      models: [
        { id: "a=b", label: "a=b" },
        { id: "#x", label: "#x" },
        { id: "c=d", label: "丙" },
        { id: "k==", label: "尾=号" },
        { id: "a", label: "a" },
        { id: "gpt-a", label: "大的" },
      ],
    })
    await editSecond()
    const box = screen.getByPlaceholderText(
      "每行一个：模型ID 或 模型ID = 显示名（等号两边留空格）；ID 里带「=」的写成 p=q = p=q"
    ) as HTMLTextAreaElement
    expect(box.value).toBe("a=b\n#x\nc=d = 丙\nk== = 尾=号\na\ngpt-a = 大的")
    fireEvent.change(box, {
      target: {
        value:
          "a=b = 甲乙\n#x=井\nc=d\nk== = 新=名\na = 单个\ngpt-a = 大的\n# 注释",
      },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() => expect(env.set).toHaveBeenCalledTimes(1))
    expect(env.set.mock.calls[0][0].account).toEqual({
      models: [
        { id: "a=b", label: "甲乙" },
        { id: "#x", label: "井" },
        "c=d",
        { id: "k==", label: "新=名" },
        { id: "a", label: "单个" },
        { id: "gpt-a", label: "大的" },
      ],
    })
  })

  it("读模型列表的规矩（门户的表单是同一套，例子也是同一批）", () => {
    for (const [before, text, want, unclear = []] of MODEL_LINE_CASES) {
      expect(parseModelLines(text, before), text).toEqual({
        models: want,
        unclear,
      })
    }
    // 这边「#」开头的是注释，里面有「=」也不问
    expect(parseModelLines("# a=b\n#c=d\nx", [])).toEqual({
      models: [m("x")],
      unclear: [],
    })
  })

  it("新加的行分不清哪段是 ID：不存，说出是哪一行、两种写法；填的都在，照着改好就存进去", async () => {
    withSecond({ env: [], models: [{ id: "a=b", label: "a=b" }] })
    await editSecond()
    const box = screen.getByDisplayValue("a=b") as HTMLTextAreaElement
    const name = screen.getByDisplayValue("网关 B") as HTMLInputElement
    fireEvent.change(name, { target: { value: "网关 C" } })
    fireEvent.change(box, {
      target: { value: "a=b\ngpt-4o=GPT4o\np=q\nr=s\nt=u" },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(
      screen.getByText(
        "没有保存：模型列表里的「gpt-4o=GPT4o, p=q, r=s, …」分不清有没有带显示名。带显示名写「gpt-4o = GPT4o」，整行是 ID 写「gpt-4o=GPT4o = gpt-4o=GPT4o」。"
      )
    ).toBeInTheDocument()
    expect(env.set).not.toHaveBeenCalled()
    expect(box).toBeInTheDocument()
    expect(box.value).toBe("a=b\ngpt-4o=GPT4o\np=q\nr=s\nt=u")
    expect(name.value).toBe("网关 C")

    fireEvent.change(box, {
      target: { value: "a=b\ngpt-4o = GPT4o\np=q = p=q" },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() =>
      expect(env.set).toHaveBeenCalledWith({
        op: "update",
        tool: "codex",
        id: "a00000002",
        account: {
          name: "网关 C",
          models: ["a=b", { id: "gpt-4o", label: "GPT4o" }, "p=q"],
        },
      })
    )
    expect(env.set).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/^没有保存/)).not.toBeInTheDocument()
  })

  it("报错在滚动的框底下：冒出来就滚到看得见，没改好再点一次也滚；控制面不收的也一样", async () => {
    const scrolled: string[] = []
    const own = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollIntoView"
    )
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.textContent ?? "")
    }
    try {
      withSecond({ env: [], models: [{ id: "a=b", label: "a=b" }] })
      await editSecond()
      scrolled.length = 0
      const box = screen.getByDisplayValue("a=b")
      const save = screen.getByRole("button", { name: "保存" })
      fireEvent.change(box, { target: { value: "p=q" } })
      fireEvent.click(save)
      const text = screen.getByText(/^没有保存/).textContent
      expect(scrolled).toEqual([text])
      fireEvent.click(save)
      expect(scrolled).toEqual([text, text])

      env.set.mockRejectedValueOnce(new Error("控制面不收"))
      fireEvent.change(box, { target: { value: "p=q = p=q" } })
      fireEvent.click(save)
      const refused = await screen.findByText(/控制面不收/)
      expect(scrolled).toEqual([text, text, refused.textContent])
    } finally {
      if (own) Object.defineProperty(Element.prototype, "scrollIntoView", own)
      else Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    }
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
