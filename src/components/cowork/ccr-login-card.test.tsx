// 设置 → 智能体 → 模型和账户 → Claude：在页面里登录、换账户、退出 ccr（第 4 步）。
// 只在传输层造假应答；方案 7.6 那张表每一行在这里有一条。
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const LINK =
  "https://relay.example.test/cai/oauth/authorize?client_id=c1&state=S1"
const CODE = "PASTED-CODE-abcdef0123456789#STATE-ONE-1234567890"

const SIGNED_OUT = {
  supported: true,
  installed: true,
  loggedIn: false,
  accountKnown: true,
  email: null,
  orgName: null,
  subscriptionType: null,
  pendingSecs: null,
  finishing: false,
  recent: [] as unknown[],
}
const SIGNED_IN = {
  ...SIGNED_OUT,
  loggedIn: true,
  email: "tester@example.test",
  orgName: "Test Org",
  subscriptionType: "max",
}
/** 那一次完成登录有了结果：没有 `error` 是成了 */
const settled = (handle: string, error: string | null = null) => ({
  ...(error ? SIGNED_OUT : SIGNED_IN),
  recent: [{ handle, error }],
})

const srv = vi.hoisted(() => ({
  status: null as unknown,
  statusFails: false,
  start: [] as unknown[],
  finish: null as unknown,
  /** 有东西时先用它（一次一个）；条目是函数就等它 */
  finishQueue: [] as unknown[],
  cancel: { ok: true } as unknown,
  signOut: [] as unknown[],
  calls: [] as [string, Record<string, unknown>][],
  opts: [] as [string, Record<string, unknown> | undefined][],
  team: [] as [string, Record<string, unknown>][],
  copied: [] as string[],
  /** 控制面说现在是谁 */
  who: null as unknown,
  /** 在哪种壳里跑 */
  shell: "web" as "web" | "desktop" | "remote" | "ios",
  /** 新标签打开过的地址；桌面版叫主窗口打开过的会话；当前页跳过去的地址 */
  opened: [] as unknown[],
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({
    call: async (
      command: string,
      args: Record<string, unknown>,
      options?: Record<string, unknown>
    ) => {
      srv.calls.push([command, args])
      srv.opts.push([command, options])
      const take = async (value: unknown) =>
        typeof value === "function" ? await value() : value
      switch (command) {
        case "ccr_account_status":
          if (srv.statusFails) throw new Error("501")
          return take(srv.status)
        case "ccr_login_start":
          return take(srv.start.shift() ?? { ok: false, error: "failed" })
        case "ccr_login_finish":
          return take(
            srv.finishQueue.length ? srv.finishQueue.shift() : srv.finish
          )
        case "ccr_login_cancel":
          return srv.cancel
        case "cowork_team":
          // 探「现在是谁」：设置页是单独打开的，没有别处替它探
          if (args.op !== "status") throw new Error(`unexpected op ${args.op}`)
          return take(srv.who)
        case "ccr_sign_out":
          return srv.signOut.shift() ?? { ok: false, error: "failed" }
        default:
          throw new Error(`unexpected command ${command}`)
      }
    },
  }),
  getActiveRemoteConnectionId: () => null,
  isDesktop: () => srv.shell === "desktop" || srv.shell === "remote",
  isRemoteDesktopMode: () => srv.shell === "remote",
  isIosShell: () => srv.shell === "ios",
}))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  openUrl: async (url: string) => {
    srv.opened.push(url)
  },
}))
vi.mock("@/lib/pet/api", () => ({
  focusConversation: async (...args: unknown[]) => {
    srv.opened.push(args)
  },
}))
vi.mock("@/lib/in-page-navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/in-page-navigation")>()),
  navigateInPage: (path: string) => {
    srv.opened.push(["in-page", path])
  },
}))
vi.mock("@/lib/cowork/team", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/team")>()),
  callCoworkTeam: async (op: string, args: Record<string, unknown> = {}) => {
    srv.team.push([op, args])
    return {}
  },
}))
vi.mock("@/lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/utils")>()),
  copyTextToClipboard: async (text: string) => {
    srv.copied.push(text)
    return true
  },
}))

import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { CcrLoginCard } from "./ccr-login-card"

/** 工作台现在登录的是谁（补记审计按人分开记） */
const USER = "tester-one"
const keyOf = (user: string, handle: string) =>
  `cowork:ccr-login:finishing:${user}:${handle}`
const KEY = keyOf(USER, "h1")
const DAY_MS = 24 * 3600 * 1000
/** 本机存着的东西：键，值都是「什么时候存的」 */
const storedKeys = () => Object.keys({ ...window.localStorage }).sort()
const storeMark = (key: string, at = Date.now() - 60_000) =>
  window.localStorage.setItem(key, String(at))
function signInAs(name: string | null) {
  act(() => {
    useCoworkTeamStore.setState({
      identity: name ? { name, label: "", admin: false } : null,
      // 探过了，卡片不用再探
      probed: true,
    })
  })
}

const STARTED = { ok: true, handle: "h1", authUrl: LINK, expiresInSecs: 300 }

function renderCard(props: Partial<Parameters<typeof CcrLoginCard>[0]> = {}) {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={{}}>
      <CcrLoginCard bound={false} version="2.1.339" {...props} />
    </NextIntlClientProvider>
  )
}

const card = () => screen.findByTestId("cowork-ccr-login")
const button = (name: string) => screen.getByRole("button", { name })
const noButton = (name: string) => screen.queryByRole("button", { name })
/** 发出去的参数；开始登录带的随机编号另看（`attempts()`），这里去掉 */
const sent = (command: string) =>
  srv.calls
    .filter(([name]) => name === command)
    .map(([, args]) => {
      if (command !== "ccr_login_start") return args
      const rest = { ...args }
      delete rest.attempt
      return rest
    })
const attempts = () =>
  srv.calls
    .filter(([name]) => name === "ccr_login_start")
    .map(([, args]) => args.attempt)

async function startLogin(name = "登录") {
  const box = await card()
  fireEvent.click(await screen.findByRole("button", { name }))
  return box
}

beforeEach(() => {
  Object.assign(srv, {
    status: SIGNED_OUT,
    statusFails: false,
    start: [],
    finish: null,
    finishQueue: [],
    cancel: { ok: true },
    signOut: [],
    calls: [],
    opts: [],
    team: [],
    copied: [],
    who: null,
    shell: "web",
    opened: [],
  })
  window.localStorage.clear()
  signInAs(USER)
})

const optsOf = (command: string) =>
  srv.opts.filter(([name]) => name === command).map(([, options]) => options)

/** 一个先不回的应答 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function pasteCode(value = CODE) {
  const input = (await screen.findByLabelText("授权码")) as HTMLInputElement
  fireEvent.change(input, { target: { value } })
  return input
}

describe("现在是哪个账户", () => {
  it("没登录：写「没登录」，只有一个「登录」", async () => {
    renderCard()
    const box = await card()
    expect(box.textContent).toContain("没登录")
    expect(button("登录")).toBeTruthy()
    expect(noButton("换账户")).toBeNull()
    expect(noButton("退出登录")).toBeNull()
  })

  it("登录了：邮箱、组织、套餐，旁边「换账户」「退出登录」", async () => {
    srv.status = SIGNED_IN
    renderCard()
    const box = await card()
    expect(box.textContent).toContain("tester@example.test")
    expect(box.textContent).toContain("Test Org")
    expect(box.textContent).toContain("max")
    expect(button("换账户")).toBeTruthy()
    expect(button("退出登录")).toBeTruthy()
    expect(noButton("登录")).toBeNull()
  })

  it("后端没有这个功能：整块不画（留着第 1 步的终端说明）", async () => {
    srv.statusFails = true
    const { container } = renderCard()
    await waitFor(() => expect(sent("ccr_account_status")).toHaveLength(1))
    expect(container.textContent).toBe("")
  })

  it("ccr 没装：只说先安装，不给登录按钮", async () => {
    srv.status = { ...SIGNED_OUT, installed: false }
    renderCard()
    const box = await card()
    expect(box.textContent).toContain("先安装 ccr")
    expect(noButton("登录")).toBeNull()
  })

  it("绑定写入的登录：不给「换账户」「退出登录」，说先解绑", async () => {
    srv.status = SIGNED_IN
    renderCard({ bound: true })
    const box = await card()
    expect(box.textContent).toContain("tester@example.test")
    expect(box.textContent).toContain("先解绑")
    expect(noButton("换账户")).toBeNull()
    expect(noButton("退出登录")).toBeNull()
  })
})

describe("登录", () => {
  it("点「登录」：给链接（新标签打开、能复制）和贴授权码的框", async () => {
    srv.start = [STARTED]
    renderCard()
    const box = await startLogin()
    const open = await within(box).findByRole("link", { name: "打开" })
    expect(open.getAttribute("href")).toBe(LINK)
    expect(open.getAttribute("target")).toBe("_blank")
    expect(open.getAttribute("rel")).toContain("noreferrer")
    expect(sent("ccr_login_start")).toEqual([{ disconnectIdle: false }])
    expect(box.textContent).toContain("5 分 0 秒")

    fireEvent.click(button("复制链接"))
    await waitFor(() => expect(srv.copied).toEqual([LINK]))
    expect(screen.getByLabelText("授权码")).toBeTruthy()
    expect(button("完成登录")).toBeTruthy()
    expect(button("取消")).toBeTruthy()
  })

  it("贴授权码、完成：授权码在请求体里；成功后显示账户，授权码不留在页面上，记一条审计", async () => {
    srv.start = [STARTED]
    srv.finish = { ok: true, account: SIGNED_IN }
    renderCard()
    const box = await startLogin()
    const input = (await screen.findByLabelText("授权码")) as HTMLInputElement
    fireEvent.change(input, { target: { value: `  ${CODE} ` } })
    fireEvent.click(button("完成登录"))

    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(sent("ccr_login_finish")).toEqual([
      { handle: "h1", code: CODE, disconnectIdle: false },
    ])
    expect(box.innerHTML).not.toContain("PASTED-CODE")
    expect(screen.queryByLabelText("授权码")).toBeNull()
    expect(button("换账户")).toBeTruthy()
    // 审计只有事件名
    expect(srv.team).toEqual([["ccr_login_note", { event: "login" }]])
  })

  it("授权码格式不对：不发请求，说不像授权码，这次登录还在", async () => {
    srv.start = [STARTED]
    renderCard()
    const box = await startLogin()
    fireEvent.change(await screen.findByLabelText("授权码"), {
      target: { value: "not a code" },
    })
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(box.textContent).toContain("这不像授权码"))
    expect(sent("ccr_login_finish")).toEqual([])
    expect(screen.getByLabelText("授权码")).toBeTruthy()
  })

  it("后端说授权码格式不对（bad_code）：同一句话，框还在，可以再贴", async () => {
    srv.start = [STARTED]
    srv.finish = { ok: false, error: "bad_code", handle: "h1" }
    renderCard()
    const box = await startLogin()
    fireEvent.change(await screen.findByLabelText("授权码"), {
      target: { value: CODE },
    })
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(box.textContent).toContain("这不像授权码"))
    expect(screen.getByLabelText("授权码")).toBeTruthy()
  })

  it("成功但账户信息取不到：写已登录，不当成失败", async () => {
    srv.start = [STARTED]
    srv.finish = {
      ok: true,
      account: { ...SIGNED_OUT, accountKnown: false },
    }
    renderCard()
    const box = await startLogin()
    fireEvent.change(await screen.findByLabelText("授权码"), {
      target: { value: CODE },
    })
    fireEvent.click(button("完成登录"))
    await waitFor(() =>
      expect(box.textContent).toContain("已登录（账户信息暂时取不到）")
    )
    expect(box.querySelector(".text-destructive")).toBeNull()
  })

  it("取消：告诉后端收掉那一次，回到原来的样子", async () => {
    srv.start = [STARTED]
    renderCard()
    await startLogin()
    fireEvent.click(await screen.findByRole("button", { name: "取消" }))
    await waitFor(() =>
      expect(sent("ccr_login_cancel")).toEqual([{ handle: "h1" }])
    )
    await waitFor(() => expect(screen.queryByLabelText("授权码")).toBeNull())
    expect(button("登录")).toBeTruthy()
  })

  it("关页面（组件卸掉）时有等着的登录：告诉后端收掉", async () => {
    srv.start = [STARTED]
    const view = renderCard()
    await startLogin()
    await screen.findByLabelText("授权码")
    view.unmount()
    await waitFor(() =>
      expect(sent("ccr_login_cancel")).toEqual([{ handle: "h1" }])
    )
  })

  it("到时间没贴：写过期了，框收掉", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      srv.start = [{ ...STARTED, expiresInSecs: 2 }]
      renderCard()
      const box = await startLogin()
      await screen.findByLabelText("授权码")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100)
      })
      expect(box.textContent).toContain("这次登录过期了")
      expect(screen.queryByLabelText("授权码")).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("每一步失败怎么说（方案 7.6）", () => {
  const rows: [string, Record<string, unknown>, string][] = [
    ["ccr 没装", { error: "not_installed" }, "先安装 ccr"],
    ["读不出中继地址", { error: "relay_unknown" }, "找不到中继地址"],
    ["链接的主机不是中继", { error: "bad_host" }, "登录地址不对，已取消"],
    ["这台服务器关掉了", { error: "disabled" }, "关掉了页面内登录"],
    ["分不出来的失败", { error: "failed" }, "登录没成功，重新开始"],
  ]
  it.each(rows)("开始时：%s", async (_name, reply, text) => {
    srv.start = [{ ok: false, ...reply }]
    renderCard()
    const box = await startLogin()
    await waitFor(() => expect(box.textContent).toContain(text))
    expect(screen.queryByLabelText("授权码")).toBeNull()
    expect(within(box).queryByRole("link", { name: "打开" })).toBeNull()
  })

  it("没给出链接：给终端命令和「复制诊断信息」（版本、退出码，没有输出原文）", async () => {
    srv.start = [{ ok: false, error: "no_link", exitCode: 7 }]
    renderCard()
    const box = await startLogin()
    await waitFor(() => expect(box.textContent).toContain("ccr 没给出登录链接"))
    expect(box.textContent).toContain("~/.claude-relay/bin/ccr")
    fireEvent.click(button("复制诊断信息"))
    await waitFor(() => expect(srv.copied).toHaveLength(1))
    expect(srv.copied[0]).toContain("2.1.339")
    expect(srv.copied[0]).toContain("7")
  })

  it("后端给的链接不是 https：不显示，当成地址不对", async () => {
    srv.start = [{ ...STARTED, authUrl: "http://relay.example.test/x" }]
    renderCard()
    const box = await startLogin()
    await waitFor(() =>
      expect(box.textContent).toContain("登录地址不对，已取消")
    )
    expect(within(box).queryByRole("link", { name: "打开" })).toBeNull()
    // 那一次已经起来了：收掉
    await waitFor(() =>
      expect(sent("ccr_login_cancel")).toEqual([{ handle: "h1" }])
    )
  })

  it("另一个窗口正在登录：写还剩多久，可以取消那一次", async () => {
    srv.start = [{ ok: false, error: "busy", expiresInSecs: 200 }]
    renderCard()
    const box = await startLogin()
    await waitFor(() =>
      expect(box.textContent).toContain("另一个窗口正在登录，还剩 3 分 20 秒")
    )
    fireEvent.click(button("取消那一次"))
    await waitFor(() =>
      expect(sent("ccr_login_cancel")).toEqual([{ current: true }])
    )
    await waitFor(() =>
      expect(box.textContent).not.toContain("另一个窗口正在登录")
    )
  })

  it("打开页面时就有别的窗口在登录：一样显示", async () => {
    srv.status = { ...SIGNED_OUT, pendingSecs: 95 }
    renderCard()
    const box = await card()
    expect(box.textContent).toContain("另一个窗口正在登录，还剩 1 分 35 秒")
    expect(button("取消那一次")).toBeTruthy()
  })

  const finishRows: [string, string, string][] = [
    ["过期", "expired", "这次登录过期了，重新开始"],
    ["中继拒绝", "rejected", "中继没有接受这个授权码"],
    ["太频繁（429）", "rate_limited", "太频繁了，稍后再试"],
    ["连不上中继", "unreachable", "连不上中继，稍后再试"],
    ["分不出来", "failed", "登录没成功，重新开始"],
    ["句柄对不上", "not_pending", "这次登录过期了，重新开始"],
  ]
  it.each(finishRows)("完成时：%s", async (_name, error, text) => {
    srv.start = [STARTED]
    srv.finish = { ok: false, error }
    renderCard()
    const box = await startLogin()
    fireEvent.change(await screen.findByLabelText("授权码"), {
      target: { value: CODE },
    })
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(box.textContent).toContain(text))
    // 这次登录已经用掉：框收掉，授权码不留
    expect(screen.queryByLabelText("授权码")).toBeNull()
    expect(box.innerHTML).not.toContain("PASTED-CODE")
    expect(srv.team).toEqual([])
  })
})

describe("换账户和开着的会话（方案 7.5）", () => {
  it("有正在回复的：不让换，列出是哪几个，没有「继续」", async () => {
    srv.status = SIGNED_IN
    srv.start = [
      {
        ok: false,
        error: "sessions_busy",
        sessions: [
          { conversationId: 3, title: "行止第二轮复核", state: "replying" },
          { conversationId: null, title: null, state: "replying" },
        ],
      },
    ]
    renderCard()
    const box = await startLogin("换账户")
    await waitFor(() =>
      expect(box.textContent).toContain("下面的会话正在回复，结束后再换")
    )
    expect(box.textContent).toContain("行止第二轮复核")
    expect(box.textContent).toContain("没有标题的会话")
    expect(noButton("断开并继续")).toBeNull()
    expect(sent("ccr_login_start")).toEqual([{ disconnectIdle: false }])
  })

  it("只有空闲的：先说清楚会断开几个，确认了才断", async () => {
    srv.status = SIGNED_IN
    srv.start = [
      {
        ok: false,
        error: "sessions_idle",
        sessions: [
          { conversationId: 1, title: "修登录页的样式", state: "idle" },
          { conversationId: 2, title: "管线发版", state: "idle" },
        ],
      },
      STARTED,
    ]
    renderCard()
    const box = await startLogin("换账户")
    await waitFor(() =>
      expect(box.textContent).toContain("会断开 2 个开着的 Claude 会话")
    )
    expect(box.textContent).toContain("修登录页的样式")
    expect(sent("ccr_login_start")).toEqual([{ disconnectIdle: false }])

    fireEvent.click(button("断开并继续"))
    await screen.findByLabelText("授权码")
    expect(sent("ccr_login_start")).toEqual([
      { disconnectIdle: false },
      { disconnectIdle: true },
    ])
  })

  it("不确认：什么都没断", async () => {
    srv.status = SIGNED_IN
    srv.start = [
      {
        ok: false,
        error: "sessions_idle",
        sessions: [{ conversationId: 1, title: "a", state: "idle" }],
      },
    ]
    renderCard()
    await startLogin("换账户")
    fireEvent.click(await screen.findByRole("button", { name: "取消" }))
    await waitFor(() => expect(noButton("断开并继续")).toBeNull())
    expect(sent("ccr_login_start")).toHaveLength(1)
  })
})

describe("退出登录", () => {
  it("先确认；确认后退出，显示没登录，记一条审计", async () => {
    srv.status = SIGNED_IN
    srv.signOut = [{ ok: true, account: SIGNED_OUT }]
    renderCard()
    const box = await card()
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }))
    expect(sent("ccr_sign_out")).toEqual([])
    expect(box.textContent).toContain("要重新登录才能用")

    fireEvent.click(button("确认退出"))
    await waitFor(() => expect(box.textContent).toContain("没登录"))
    expect(sent("ccr_sign_out")).toEqual([{ disconnectIdle: false }])
    expect(button("登录")).toBeTruthy()
    expect(srv.team).toEqual([["ccr_login_note", { event: "logout" }]])
  })

  it("有空闲的会话：再问一次断开，确认了才退出", async () => {
    srv.status = SIGNED_IN
    srv.signOut = [
      {
        ok: false,
        error: "sessions_idle",
        sessions: [{ conversationId: 1, title: "a", state: "idle" }],
      },
      { ok: true, account: SIGNED_OUT },
    ]
    renderCard()
    const box = await card()
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }))
    fireEvent.click(button("确认退出"))
    await waitFor(() =>
      expect(box.textContent).toContain("会断开 1 个开着的 Claude 会话")
    )
    fireEvent.click(button("断开并继续"))
    await waitFor(() => expect(box.textContent).toContain("没登录"))
    expect(sent("ccr_sign_out")).toEqual([
      { disconnectIdle: false },
      { disconnectIdle: true },
    ])
  })

  it("没退出成：说没退出成，账户还显示着", async () => {
    srv.status = SIGNED_IN
    srv.signOut = [{ ok: false, error: "failed" }]
    renderCard()
    const box = await card()
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }))
    fireEvent.click(button("确认退出"))
    await waitFor(() => expect(box.textContent).toContain("没退出成"))
    expect(box.textContent).toContain("tester@example.test")
    expect(srv.team).toEqual([])
  })
})

describe("复核后补的：会话分三档", () => {
  it("在等批准的、有后台任务的：不让换，各说各的原因，没有「继续」", async () => {
    srv.status = SIGNED_IN
    srv.start = [
      {
        ok: false,
        error: "sessions_busy",
        sessions: [
          { conversationId: 1, title: "在回复的", state: "replying" },
          { conversationId: 2, title: "等批准的", state: "awaiting" },
          { conversationId: 3, title: "跑后台的", state: "background" },
          { conversationId: 4, title: "不认识的状态", state: "???" },
          { conversationId: 5, title: "交给手机的", state: "ongoing" },
        ],
      },
    ]
    renderCard()
    const box = await startLogin("换账户")
    await waitFor(() => expect(box.textContent).toContain("跑后台的"))
    const groups = Array.from(box.querySelectorAll("[data-ccr-sessions]")).map(
      (group) => [group.getAttribute("data-ccr-sessions"), group.textContent]
    )
    expect(groups).toEqual([
      ["replying", expect.stringContaining("正在回复，结束后再换")],
      ["awaiting", expect.stringContaining("在等你批准或回答，处理完再换")],
      ["background", expect.stringContaining("有后台任务在跑，跑完再换")],
      // 远程控制、目标、定时任务不会自己跑完：说先停掉，不说跑完再换
      ["ongoing", expect.stringContaining("不会自己结束；先在会话里停掉再换")],
    ])
    expect(groups[3][1]).toContain("交给手机的")
    expect(groups[3][1]).not.toContain("跑完再换")
    expect(groups[0][1]).toContain("在回复的")
    // 不认识的状态当成正在回复：宁可不让换
    expect(groups[0][1]).toContain("不认识的状态")
    expect(groups[1][1]).toContain("等批准的")
    expect(groups[2][1]).toContain("跑后台的")
    expect(noButton("断开并继续")).toBeNull()
  })

  it("完成时被后台任务挡住：输入框和授权码留着，列出来；任务完了再点一次", async () => {
    srv.start = [STARTED]
    srv.finishQueue = [
      {
        ok: false,
        error: "sessions_busy",
        handle: "h1",
        sessions: [
          { conversationId: 7, title: "夜里的回归", state: "background" },
        ],
      },
      { ok: true, account: SIGNED_IN },
    ]
    renderCard()
    const box = await startLogin()
    const input = await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(box.textContent).toContain("夜里的回归"))
    expect(box.textContent).toContain("有后台任务在跑，跑完再换")
    expect(input.value).toBe(CODE)
    expect(screen.getByLabelText("授权码")).toBe(input)
    expect(sent("ccr_login_cancel")).toEqual([])
    expect(noButton("断开并继续")).toBeNull()

    fireEvent.click(button("完成登录"))
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(sent("ccr_login_finish")).toHaveLength(2)
  })

  it("完成时又有空闲的会话：先问，授权码留着；确认了带着同一个授权码再发", async () => {
    srv.start = [STARTED]
    srv.finishQueue = [
      {
        ok: false,
        error: "sessions_idle",
        handle: "h1",
        sessions: [{ conversationId: 8, title: "刚开的", state: "idle" }],
      },
      { ok: true, account: SIGNED_IN },
    ]
    renderCard()
    const box = await startLogin()
    const input = await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() =>
      expect(box.textContent).toContain("会断开 1 个开着的 Claude 会话")
    )
    expect(box.textContent).toContain("刚开的")
    expect(input.value).toBe(CODE)

    fireEvent.click(button("断开并继续"))
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(sent("ccr_login_finish")).toEqual([
      { handle: "h1", code: CODE, disconnectIdle: false },
      { handle: "h1", code: CODE, disconnectIdle: true },
    ])
  })
})

describe("复核后补的：页面上的几处状态", () => {
  it("关页面（pagehide）时有等着的登录：带 keepalive 告诉后端收掉", async () => {
    srv.start = [STARTED]
    renderCard()
    await startLogin()
    await screen.findByLabelText("授权码")
    window.dispatchEvent(new Event("pagehide"))
    await waitFor(() =>
      expect(sent("ccr_login_cancel")).toEqual([{ handle: "h1" }])
    )
    expect(optsOf("ccr_login_cancel")).toEqual([{ keepalive: true }])
  })

  it("开始的应答还没回来就离开：拿到句柄时页面已经不在，立刻取消", async () => {
    const reply = deferred<unknown>()
    srv.start = [() => reply.promise]
    const view = renderCard()
    await startLogin()
    await waitFor(() => expect(sent("ccr_login_start")).toHaveLength(1))
    view.unmount()
    expect(sent("ccr_login_cancel")).toEqual([])
    await act(async () => {
      reply.resolve(STARTED)
    })
    await waitFor(() =>
      expect(sent("ccr_login_cancel")).toEqual([{ handle: "h1" }])
    )
  })

  it("开始的应答还没回来就关页面：带自己这一次的编号取消，不会取消到别的窗口的", async () => {
    const reply = deferred<unknown>()
    srv.start = [() => reply.promise]
    renderCard()
    await startLogin()
    await waitFor(() => expect(sent("ccr_login_start")).toHaveLength(1))
    const [attempt] = attempts()
    expect(attempt).toMatch(/^[0-9a-f]{32}$/)
    window.dispatchEvent(new Event("pagehide"))
    await waitFor(() => expect(sent("ccr_login_cancel")).toEqual([{ attempt }]))
    expect(optsOf("ccr_login_cancel")).toEqual([{ keepalive: true }])
  })

  it("每次开始登录的编号都不一样", async () => {
    srv.start = [{ ok: false, error: "failed" }, STARTED]
    renderCard()
    await startLogin()
    await waitFor(() => expect(sent("ccr_login_start")).toHaveLength(1))
    fireEvent.click(await screen.findByRole("button", { name: "登录" }))
    await waitFor(() => expect(sent("ccr_login_start")).toHaveLength(2))
    const [first, second] = attempts()
    expect(first).not.toBe(second)
  })

  it("回车连按：完成登录只发一次", async () => {
    const reply = deferred<unknown>()
    srv.start = [STARTED]
    srv.finishQueue = [() => reply.promise]
    renderCard()
    const box = await startLogin()
    const input = await pasteCode()
    const form = input.closest("form") as HTMLFormElement
    fireEvent.submit(form)
    fireEvent.submit(form)
    fireEvent.submit(form)
    await waitFor(() => expect(sent("ccr_login_finish")).toHaveLength(1))
    await act(async () => {
      reply.resolve({ ok: true, account: SIGNED_IN })
    })
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(sent("ccr_login_finish")).toHaveLength(1)
    expect(srv.team).toEqual([["ccr_login_note", { event: "login" }]])
  })

  it("完成以后：告诉外面刷新一次；应答里没带账户就自己再查一次", async () => {
    srv.start = [STARTED]
    srv.finish = { ok: true }
    const onChanged = vi.fn()
    renderCard({ onChanged })
    const box = await startLogin()
    await pasteCode()
    srv.status = SIGNED_IN
    fireEvent.click(button("完成登录"))
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(sent("ccr_account_status")).toHaveLength(2)
  })

  it("授权码的输入框不让浏览器、密码管理器记住", async () => {
    srv.start = [STARTED]
    renderCard()
    await startLogin()
    const input = (await screen.findByLabelText("授权码")) as HTMLInputElement
    expect(input.getAttribute("autocomplete")).toBe("off")
    expect(input.getAttribute("autocapitalize")).toBe("off")
    expect(input.getAttribute("spellcheck")).toBe("false")
    expect(input.getAttribute("data-1p-ignore")).not.toBeNull()
    expect(input.getAttribute("data-lpignore")).toBe("true")
    expect(input.getAttribute("name")).toBeNull()
    expect(input.type).toBe("text")
  })

  it("完成登录、退出登录等的时间比后端最长的时间长", async () => {
    srv.status = SIGNED_IN
    srv.start = [STARTED]
    srv.finish = { ok: true, account: SIGNED_IN }
    srv.signOut = [{ ok: true, account: SIGNED_OUT }]
    renderCard()
    await startLogin("换账户")
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(sent("ccr_login_finish")).toHaveLength(1))
    // 后端：等子进程 60 秒 + 收尾 + 查账户 ≈ 90 秒
    expect(
      Number(optsOf("ccr_login_finish")[0]?.timeoutMs)
    ).toBeGreaterThanOrEqual(120_000)
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }))
    fireEvent.click(await screen.findByRole("button", { name: "确认退出" }))
    await waitFor(() => expect(sent("ccr_sign_out")).toHaveLength(1))
    expect(Number(optsOf("ccr_sign_out")[0]?.timeoutMs)).toBeGreaterThanOrEqual(
      90_000
    )
  })

  it("完成的请求没到（超时、掉线）但后端其实登录上了：查一次账户，按成功处理", async () => {
    srv.start = [STARTED]
    srv.finishQueue = [
      () => {
        srv.status = settled("h1")
        return Promise.reject(new Error("Request timed out"))
      },
    ]
    const onChanged = vi.fn()
    renderCard({ onChanged })
    const box = await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(box.textContent).not.toContain("登录没成功")
    expect(screen.queryByLabelText("授权码")).toBeNull()
    expect(srv.team).toEqual([["ccr_login_note", { event: "login" }]])
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it("完成的请求没到，后端也没登录上（成功的不是这一次）：说没成功，不记审计", async () => {
    srv.start = [STARTED]
    srv.finishQueue = [
      () => {
        srv.status = {
          ...SIGNED_OUT,
          recent: [{ handle: "an-older-one", error: null }],
        }
        return Promise.reject(new Error("Request timed out"))
      },
    ]
    renderCard()
    const box = await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(box.textContent).toContain("登录没成功"))
    expect(srv.team).toEqual([])
    expect(box.innerHTML).not.toContain("PASTED-CODE")
  })

  it("完成途中离开这一页：登录成功了照样记审计、告诉外面刷新", async () => {
    const reply = deferred<unknown>()
    srv.start = [STARTED]
    srv.finishQueue = [() => reply.promise]
    const onChanged = vi.fn()
    const view = renderCard({ onChanged })
    await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(sent("ccr_login_finish")).toHaveLength(1))
    view.unmount()
    // 授权码已经交出去了：这时候不取消
    expect(sent("ccr_login_cancel")).toEqual([])
    await act(async () => {
      reply.resolve({ ok: true, account: SIGNED_IN })
    })
    await waitFor(() =>
      expect(srv.team).toEqual([["ccr_login_note", { event: "login" }]])
    )
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it("完成途中关掉了页面：下次打开认出那一次成了，补记一条审计，只记一次", async () => {
    const never = deferred<unknown>()
    srv.start = [STARTED]
    srv.finishQueue = [() => never.promise]
    const first = renderCard()
    await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(sent("ccr_login_finish")).toHaveLength(1))
    // 页面没了：那个请求的应答永远回不来
    window.dispatchEvent(new Event("pagehide"))
    first.unmount()
    expect(srv.team).toEqual([])
    // 留在本机的只有句柄，没有授权码
    const stored = JSON.stringify({ ...window.localStorage })
    expect(stored).toContain("h1")
    expect(stored).not.toContain("PASTED-CODE")

    srv.status = settled("h1")
    const onChanged = vi.fn()
    const second = renderCard({ onChanged })
    await waitFor(() =>
      expect(srv.team).toEqual([["ccr_login_note", { event: "login" }]])
    )
    expect(onChanged).toHaveBeenCalledTimes(1)
    second.unmount()
    renderCard()
    await card()
    expect(srv.team).toHaveLength(1)
  })

  it("「取消那一次」后端说没取消掉（那一次正在完成）：不显示成已取消", async () => {
    srv.status = { ...SIGNED_OUT, pendingSecs: 40 }
    srv.cancel = { ok: false }
    renderCard()
    const box = await card()
    fireEvent.click(await screen.findByRole("button", { name: "取消那一次" }))
    await waitFor(() =>
      expect(sent("ccr_login_cancel")).toEqual([{ current: true }])
    )
    await waitFor(() => expect(box.textContent).toContain("取消不了"))
    expect(box.textContent).toContain("另一个窗口正在登录")
  })

  it("「取消那一次」没取消掉、其实那一次已经完了：收起来，账户照新的显示", async () => {
    srv.status = { ...SIGNED_OUT, pendingSecs: 40 }
    srv.cancel = { ok: false }
    renderCard()
    const box = await card()
    srv.status = SIGNED_IN
    fireEvent.click(await screen.findByRole("button", { name: "取消那一次" }))
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(box.textContent).not.toContain("另一个窗口正在登录")
  })

  it("还没给出链接就被别的窗口取消了：说被取消了", async () => {
    srv.start = [{ ok: false, error: "cancelled" }]
    renderCard()
    const box = await startLogin()
    await waitFor(() => expect(box.textContent).toContain("这次登录被取消了"))
    expect(screen.queryByLabelText("授权码")).toBeNull()
  })
})

describe("第二轮复核后补的", () => {
  it("完成的请求在路上：「取消」禁用，点了也不发取消、框还在", async () => {
    const reply = deferred<unknown>()
    srv.start = [STARTED]
    srv.finishQueue = [() => reply.promise]
    renderCard()
    const box = await startLogin()
    await pasteCode()
    expect((button("取消") as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(sent("ccr_login_finish")).toHaveLength(1))
    const cancel = button("取消") as HTMLButtonElement
    expect(cancel.disabled).toBe(true)
    fireEvent.click(cancel)
    expect(sent("ccr_login_cancel")).toEqual([])
    expect(screen.queryByLabelText("授权码")).not.toBeNull()
    await act(async () => {
      reply.resolve({ ok: true, account: SIGNED_IN })
    })
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(sent("ccr_login_cancel")).toEqual([])
  })

  it("补记审计按人分开：记在自己名下的键里，只有句柄", async () => {
    const never = deferred<unknown>()
    srv.start = [STARTED]
    srv.finishQueue = [() => never.promise]
    renderCard()
    await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(sent("ccr_login_finish")).toHaveLength(1))
    const stored = { ...window.localStorage }
    expect(Object.keys(stored)).toEqual([KEY])
    // 值只有时间
    expect(stored[KEY]).toMatch(/^\d+$/)
  })

  it("同一个浏览器换了一个人登录工作台：前一个人留下的不记到他名下，也不动它", async () => {
    storeMark(keyOf("someone-else", "h1"))
    window.localStorage.setItem("unrelated", "keep")
    srv.status = settled("h1")
    const onChanged = vi.fn()
    renderCard({ onChanged })
    const box = await card()
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(storedKeys()).toEqual([keyOf("someone-else", "h1"), "unrelated"])
    expect(srv.team).toEqual([])
    expect(onChanged).not.toHaveBeenCalled()
  })

  it("别的窗口已经把那一次认领了：应答回来不再记第二条", async () => {
    const reply = deferred<unknown>()
    srv.start = [STARTED]
    srv.finishQueue = [() => reply.promise]
    const onChanged = vi.fn()
    renderCard({ onChanged })
    const box = await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(storedKeys()).toEqual([KEY]))
    // 另一个窗口先看到「那一次成了」，记了审计，把键拿走
    window.localStorage.removeItem(KEY)
    await act(async () => {
      reply.resolve({ ok: true, account: SIGNED_IN })
    })
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(srv.team).toEqual([])
    // 账户照样刷新
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it("自己正在完成的那一次，状态轮询看到「成了」也不抢着记：等应答回来记一条", async () => {
    const reply = deferred<unknown>()
    srv.start = [STARTED]
    srv.finishQueue = [() => reply.promise]
    const view = renderCard()
    await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(sent("ccr_login_finish")).toHaveLength(1))
    // 同一个页面里又问了一次状态（页面从缓存恢复），后端说那一次成了
    srv.status = settled("h1")
    const before = sent("ccr_account_status").length
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true })
    )
    await waitFor(() =>
      expect(sent("ccr_account_status").length).toBeGreaterThan(before)
    )
    await act(async () => {})
    expect(srv.team).toEqual([])
    await act(async () => {
      reply.resolve({ ok: true, account: SIGNED_IN })
    })
    await waitFor(() =>
      expect(srv.team).toEqual([["ccr_login_note", { event: "login" }]])
    )
    view.unmount()
  })

  it("记着的那一次没成（后端没有登录在进行、成功的也不是它）：忘掉，不记审计", async () => {
    storeMark(keyOf(USER, "h-old"))
    srv.status = settled("h-newer")
    renderCard()
    await card()
    await waitFor(() => expect(storedKeys()).toEqual([]))
    expect(srv.team).toEqual([])
  })

  it("记着的那一次还在进行：先留着；它成了以后再打开，补记一条", async () => {
    storeMark(KEY)
    srv.status = { ...SIGNED_OUT, pendingSecs: 30 }
    const first = renderCard()
    const box = await card()
    await waitFor(() => expect(box.textContent).toContain("另一个窗口正在登录"))
    expect(storedKeys()).toEqual([KEY])
    expect(srv.team).toEqual([])
    first.unmount()
    srv.status = settled("h1")
    renderCard()
    await waitFor(() =>
      expect(srv.team).toEqual([["ccr_login_note", { event: "login" }]])
    )
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it("完成没成（中继拒绝）：不留着那一次的句柄", async () => {
    srv.start = [STARTED]
    srv.finish = { ok: false, error: "rejected" }
    renderCard()
    const box = await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(box.textContent).toContain("没有接受"))
    expect({ ...window.localStorage }).toEqual({})
    expect(srv.team).toEqual([])
  })

  it("完成没成时本机记着的是另一次：不动它", async () => {
    const reply = deferred<unknown>()
    srv.start = [STARTED]
    srv.finishQueue = [() => reply.promise]
    renderCard()
    const box = await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(storedKeys()).toEqual([KEY]))
    // 别的窗口这时候开始完成另一次
    storeMark(keyOf(USER, "h2"))
    await act(async () => {
      reply.resolve({ ok: false, error: "rejected" })
    })
    await waitFor(() => expect(box.textContent).toContain("没有接受"))
    expect(storedKeys()).toEqual([keyOf(USER, "h2")])
  })

  it("打开时还不知道工作台是谁：先不补；知道了以后补记一条", async () => {
    signInAs(null)
    storeMark(KEY)
    srv.status = settled("h1")
    const onChanged = vi.fn()
    renderCard({ onChanged })
    const box = await card()
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(srv.team).toEqual([])
    expect(storedKeys()).toEqual([KEY])
    signInAs(USER)
    await waitFor(() =>
      expect(srv.team).toEqual([["ccr_login_note", { event: "login" }]])
    )
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it("不知道工作台是谁：本机什么都不记，登录成功照样记审计", async () => {
    signInAs(null)
    srv.start = [STARTED]
    srv.finish = { ok: true, account: SIGNED_IN }
    renderCard()
    const box = await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect({ ...window.localStorage }).toEqual({})
    expect(srv.team).toEqual([["ccr_login_note", { event: "login" }]])
  })

  it("页面从缓存里恢复（手机上切走再切回来）：授权码框收掉，重新查一次状态", async () => {
    srv.start = [STARTED]
    renderCard()
    const box = await startLogin()
    await pasteCode()
    // 切走：pagehide 让后端取消了那一次
    window.dispatchEvent(new Event("pagehide"))
    await waitFor(() =>
      expect(sent("ccr_login_cancel")).toEqual([{ handle: "h1" }])
    )
    expect(screen.queryByLabelText("授权码")).not.toBeNull()
    // 不是从缓存恢复的 pageshow（普通加载）：不动
    const before = sent("ccr_account_status").length
    act(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: false })
      )
    })
    expect(screen.queryByLabelText("授权码")).not.toBeNull()
    expect(sent("ccr_account_status")).toHaveLength(before)
    // 切回来
    act(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true })
      )
    })
    await waitFor(() => expect(screen.queryByLabelText("授权码")).toBeNull())
    expect(box.textContent).toContain("这次登录被取消了")
    expect(box.innerHTML).not.toContain("PASTED-CODE")
    await waitFor(() =>
      expect(sent("ccr_account_status")).toHaveLength(before + 1)
    )
    expect(button("登录")).toBeTruthy()
    // 没有再发一次取消
    expect(sent("ccr_login_cancel")).toHaveLength(1)
  })

  it("从缓存恢复时后端还有一次登录在进行（取消没送到）：照「另一个窗口」显示", async () => {
    srv.start = [STARTED]
    renderCard()
    const box = await startLogin()
    await screen.findByLabelText("授权码")
    window.dispatchEvent(new Event("pagehide"))
    srv.status = { ...SIGNED_OUT, pendingSecs: 200 }
    act(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true })
      )
    })
    await waitFor(() => expect(box.textContent).toContain("另一个窗口正在登录"))
    expect(screen.queryByLabelText("授权码")).toBeNull()
    expect(button("取消那一次")).toBeTruthy()
  })
})

/** 走到「授权码已经交出去、应答还没回来」 */
async function finishInFlight(
  props: Partial<Parameters<typeof CcrLoginCard>[0]> = {}
) {
  const reply = deferred<unknown>()
  srv.start = [STARTED]
  srv.finishQueue = [() => reply.promise]
  const view = renderCard(props)
  const box = await startLogin()
  const input = await pasteCode()
  fireEvent.click(button("完成登录"))
  await waitFor(() => expect(sent("ccr_login_finish")).toHaveLength(1))
  return { reply, view, box, input }
}
const LOGIN_NOTE = ["ccr_login_note", { event: "login" }]
const fromCache = () =>
  act(async () => {
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true })
    )
  })

describe("第三轮复核后补的：审计不少记", () => {
  it("设置页单独打开、还没人探过现在是谁：自己探一次，标记存在他名下", async () => {
    act(() => useCoworkTeamStore.setState({ identity: null, probed: false }))
    srv.who = {
      applicable: true,
      enabled: true,
      me: { name: USER, label: "" },
    }
    await finishInFlight()
    expect(sent("cowork_team")).toHaveLength(1)
    expect(storedKeys()).toEqual([KEY])
  })

  it("探到是谁以后：没有要补的就不再多问一次状态", async () => {
    signInAs(null)
    renderCard()
    await card()
    signInAs(USER)
    await act(async () => {})
    expect(sent("ccr_account_status")).toHaveLength(1)
  })

  it("本机存不了（空间满了）：自己刚完成的这一次照样记", async () => {
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("full", "QuotaExceededError")
      })
    try {
      const { reply, box } = await finishInFlight()
      expect(setItem).toHaveBeenCalled()
      await act(async () => {
        reply.resolve({ ok: true, account: SIGNED_IN })
      })
      await waitFor(() =>
        expect(box.textContent).toContain("tester@example.test")
      )
      expect(srv.team).toEqual([LOGIN_NOTE])
    } finally {
      setItem.mockRestore()
    }
  })

  it("等应答的那几秒里才知道工作台是谁：照样记，只记一条", async () => {
    signInAs(null)
    const { reply, box } = await finishInFlight()
    expect(storedKeys()).toEqual([])
    signInAs(USER)
    await act(async () => {
      reply.resolve({ ok: true, account: SIGNED_IN })
    })
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(srv.team).toEqual([LOGIN_NOTE])
  })

  it("别人的页面打开过：不删这个人的键，这个人那一次成功了照样记", async () => {
    const { reply, view } = await finishInFlight()
    expect(storedKeys()).toEqual([KEY])
    // 另一个标签页换了一个人登录，打开同一页
    signInAs("tester-two")
    const other = renderCard()
    await waitFor(() => expect(other.container.textContent).toContain("没登录"))
    expect(storedKeys()).toEqual([KEY])
    other.unmount()
    signInAs(USER)
    await act(async () => {
      reply.resolve({ ok: true, account: SIGNED_IN })
    })
    await waitFor(() => expect(srv.team).toEqual([LOGIN_NOTE]))
    expect(storedKeys()).toEqual([])
    view.unmount()
  })

  it("应答回来时工作台换了人：不记到后一个人名下，键留给前一个人", async () => {
    const { reply, box } = await finishInFlight()
    signInAs("tester-two")
    await act(async () => {
      reply.resolve({ ok: true, account: SIGNED_IN })
    })
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(srv.team).toEqual([])
    expect(storedKeys()).toEqual([KEY])
  })

  it("过期的、认不出的键谁都可以清；没过期的别人的键留着", async () => {
    storeMark(keyOf("someone-else", "h8"), Date.now() - 8 * DAY_MS)
    storeMark(keyOf("someone-else", "h9"), Date.now() - 6 * DAY_MS)
    window.localStorage.setItem("cowork:ccr-login:finishing:old-shape", "h1")
    window.localStorage.setItem("cowork:ccr-login:finishing", "h1")
    storeMark(keyOf(USER, "h7"), Date.now() - 8 * DAY_MS)
    srv.status = settled("h7")
    renderCard()
    await card()
    expect(storedKeys()).toEqual([keyOf("someone-else", "h9")])
    // 自己的过期了也不再补记
    expect(srv.team).toEqual([])
  })

  it("问状态的时候那一次还没交出去：回来的旧状态不拿来说它没成", async () => {
    const slow = deferred<unknown>()
    srv.status = () => slow.promise
    renderCard()
    await waitFor(() => expect(sent("ccr_account_status")).toHaveLength(1))
    // 另一个窗口这时候才把授权码交出去
    storeMark(KEY, Date.now() + 1000)
    await act(async () => {
      slow.resolve(SIGNED_OUT)
    })
    await card()
    expect(storedKeys()).toEqual([KEY])
  })

  it("两个窗口各完成一次：两条都补记", async () => {
    storeMark(KEY)
    storeMark(keyOf(USER, "h2"))
    srv.status = {
      ...SIGNED_IN,
      recent: [
        { handle: "h1", error: null },
        { handle: "h2", error: null },
      ],
    }
    renderCard()
    await card()
    await waitFor(() => expect(srv.team).toEqual([LOGIN_NOTE, LOGIN_NOTE]))
    expect(storedKeys()).toEqual([])
  })

  it("请求没到，问了 90 秒还没结果：不当成没成，接着问，问到成了补记一条", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const onChanged = vi.fn()
      const { reply, box } = await finishInFlight({ onChanged })
      srv.status = { ...SIGNED_OUT, pendingSecs: 0, finishing: true }
      await act(async () => {
        reply.reject(new Error("Request timed out"))
        await vi.advanceTimersByTimeAsync(100_000)
      })
      expect(box.textContent).toContain("正在完成登录")
      expect(box.textContent).not.toContain("登录没成功")
      expect(box.innerHTML).not.toContain("PASTED-CODE")
      expect(srv.team).toEqual([])
      expect(storedKeys()).toEqual([KEY])
      srv.status = settled("h1")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000)
      })
      expect(box.textContent).toContain("tester@example.test")
      expect(box.textContent).not.toContain("正在完成登录")
      expect(srv.team).toEqual([LOGIN_NOTE])
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(storedKeys()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it("一样是 90 秒没结果，本机又存不了：这个页面自己记着，问到成了照样补记", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    signInAs(null)
    try {
      const { reply } = await finishInFlight()
      srv.statusFails = true
      await act(async () => {
        reply.reject(new Error("Request timed out"))
        await vi.advanceTimersByTimeAsync(100_000)
      })
      expect(srv.team).toEqual([])
      srv.statusFails = false
      srv.status = settled("h1")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000)
      })
      expect(srv.team).toEqual([LOGIN_NOTE])
    } finally {
      vi.useRealTimers()
    }
  })

  it("90 秒没结果，最后没成：说没成的原因，不记审计", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { reply, box } = await finishInFlight()
      srv.status = { ...SIGNED_OUT, pendingSecs: 0, finishing: true }
      await act(async () => {
        reply.reject(new Error("Request timed out"))
        await vi.advanceTimersByTimeAsync(100_000)
      })
      srv.status = settled("h1", "rejected")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000)
      })
      expect(box.textContent).toContain("中继没有接受这个授权码")
      expect(srv.team).toEqual([])
      expect(storedKeys()).toEqual([])
      expect(button("登录")).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("第三轮复核后补的：完成到一半离开、回来", () => {
  it("重新打开时那一次还在完成：写正在完成，没有「取消那一次」；完了自己换成账户", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      storeMark(KEY)
      srv.status = { ...SIGNED_OUT, pendingSecs: 20, finishing: true }
      renderCard()
      const box = await card()
      expect(box.textContent).toContain("正在完成登录")
      expect(box.textContent).not.toContain("另一个窗口")
      expect(noButton("取消那一次")).toBeNull()
      expect(noButton("登录")).toBeNull()
      srv.status = settled("h1")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000)
      })
      expect(box.textContent).toContain("tester@example.test")
      expect(box.textContent).not.toContain("正在完成登录")
      expect(srv.team).toEqual([LOGIN_NOTE])
    } finally {
      vi.useRealTimers()
    }
  })

  it("重新打开时那一次已经没成：说为什么没成，只说一次", async () => {
    storeMark(KEY)
    srv.status = settled("h1", "rate_limited")
    const first = renderCard()
    const box = await card()
    await waitFor(() => expect(box.textContent).toContain("太频繁了"))
    expect(srv.team).toEqual([])
    expect(storedKeys()).toEqual([])
    first.unmount()
    renderCard()
    expect((await card()).textContent).not.toContain("太频繁了")
  })

  it("别人的那一次没成：不在这里说", async () => {
    storeMark(keyOf("someone-else", "h1"))
    srv.status = settled("h1", "rejected")
    renderCard()
    expect((await card()).textContent).not.toContain("没有接受")
  })

  it("请求没到、后端说没成：说后端给的原因", async () => {
    const { reply, box } = await finishInFlight()
    srv.status = settled("h1", "unreachable")
    await act(async () => {
      reply.reject(new Error("Failed to fetch"))
    })
    await waitFor(() => expect(box.textContent).toContain("连不上中继"))
    expect(srv.team).toEqual([])
  })

  it("再点一次才知道前一次其实到了、已经成了：按成功处理", async () => {
    const { reply, box } = await finishInFlight()
    srv.status = settled("h1")
    await act(async () => {
      reply.resolve({ ok: false, error: "not_pending" })
    })
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(box.textContent).not.toContain("过期")
    expect(srv.team).toEqual([LOGIN_NOTE])
  })

  it("请求根本没送到（后端还在等授权码）：框和授权码留着，说再点一次；再点就成了", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { reply, box, input } = await finishInFlight()
      srv.finishQueue = [{ ok: true, account: SIGNED_IN }]
      srv.status = { ...SIGNED_OUT, pendingSecs: 200 }
      await act(async () => {
        reply.reject(new Error("Failed to fetch"))
        await vi.advanceTimersByTimeAsync(12_000)
      })
      expect(box.textContent).toContain("再点一次「完成登录」")
      expect(box.textContent).not.toContain("另一个窗口")
      expect(screen.getByLabelText("授权码")).toBe(input)
      expect(input.value).toBe(CODE)
      fireEvent.click(button("完成登录"))
      await waitFor(() =>
        expect(box.textContent).toContain("tester@example.test")
      )
      expect(box.textContent).not.toContain("再点一次")
      expect(srv.team).toEqual([LOGIN_NOTE])
      expect(storedKeys()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it("完成在路上时从缓存恢复：框和授权码不动，不说「另一个窗口」；被会话拦住的应答看得到", async () => {
    const { reply, box, input } = await finishInFlight()
    window.dispatchEvent(new Event("pagehide"))
    srv.status = { ...SIGNED_OUT, pendingSecs: 60, finishing: true }
    const before = sent("ccr_account_status").length
    await fromCache()
    await waitFor(() =>
      expect(sent("ccr_account_status").length).toBeGreaterThan(before)
    )
    expect(box.textContent).not.toContain("另一个窗口")
    expect(box.textContent).not.toContain("被取消")
    expect(screen.getByLabelText("授权码")).toBe(input)
    expect(input.value).toBe(CODE)
    expect(sent("ccr_login_cancel")).toEqual([])
    await act(async () => {
      reply.resolve({
        ok: false,
        error: "sessions_idle",
        handle: "h1",
        sessions: [{ conversationId: 8, title: "刚开的", state: "idle" }],
      })
    })
    await waitFor(() => expect(box.textContent).toContain("刚开的"))
    expect(button("断开并继续")).toBeTruthy()
    expect(input.value).toBe(CODE)
  })

  it("取消那一次时它正在完成：写正在完成，说取消不了", async () => {
    srv.status = { ...SIGNED_OUT, pendingSecs: 40 }
    srv.cancel = { ok: false }
    renderCard()
    const box = await card()
    srv.status = { ...SIGNED_OUT, pendingSecs: 38, finishing: true }
    fireEvent.click(await screen.findByRole("button", { name: "取消那一次" }))
    await waitFor(() => expect(box.textContent).toContain("取消不了"))
    expect(noButton("取消那一次")).toBeNull()
  })
})

describe("第三轮复核后补的：挡着的会话", () => {
  const RESUMING = {
    conversationId: 5,
    title: "等着续跑的",
    state: "resuming",
  }
  const IDLE = { conversationId: 6, title: "闲着的", state: "idle" }

  it("在等自动续跑的单独列，不叫空闲；确认时单独带上", async () => {
    srv.status = SIGNED_IN
    srv.start = [
      { ok: false, error: "sessions_idle", sessions: [IDLE, RESUMING] },
      STARTED,
    ]
    renderCard()
    const box = await startLogin("换账户")
    await waitFor(() => expect(box.textContent).toContain("等着续跑的"))
    const groups = Array.from(box.querySelectorAll("[data-ccr-sessions]")).map(
      (group) => [group.getAttribute("data-ccr-sessions"), group.textContent]
    )
    expect(groups).toEqual([
      ["idle", expect.stringContaining("会断开 1 个开着的 Claude 会话")],
      ["resuming", expect.stringContaining("在等自动续跑，断开后不会自己继续")],
    ])
    expect(groups[0][1]).not.toContain("等着续跑的")
    expect(groups[1][1]).toContain("等着续跑的")
    fireEvent.click(button("断开并继续"))
    await screen.findByLabelText("授权码")
    expect(sent("ccr_login_start")).toEqual([
      { disconnectIdle: false },
      { disconnectIdle: true, disconnectResuming: true },
    ])
  })

  it("名单里只有空闲的：确认不算同意断开等续跑的", async () => {
    srv.status = SIGNED_IN
    srv.signOut = [
      { ok: false, error: "sessions_idle", sessions: [IDLE] },
      { ok: false, error: "sessions_idle", sessions: [IDLE, RESUMING] },
      { ok: true, account: SIGNED_OUT },
    ]
    renderCard()
    const box = await card()
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }))
    fireEvent.click(button("确认退出"))
    fireEvent.click(await screen.findByRole("button", { name: "断开并继续" }))
    await waitFor(() => expect(box.textContent).toContain("等着续跑的"))
    fireEvent.click(button("断开并继续"))
    await waitFor(() => expect(box.textContent).toContain("没登录"))
    expect(sent("ccr_sign_out")).toEqual([
      { disconnectIdle: false },
      { disconnectIdle: true },
      { disconnectIdle: true, disconnectResuming: true },
    ])
  })

  it("完成时只有等续跑的：确认了只带那一样", async () => {
    srv.start = [STARTED]
    srv.finishQueue = [
      { ok: false, error: "sessions_idle", handle: "h1", sessions: [RESUMING] },
      { ok: true, account: SIGNED_IN },
    ]
    renderCard()
    const box = await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await waitFor(() => expect(box.textContent).toContain("断开后不会自己继续"))
    expect(box.textContent).not.toContain("个开着的 Claude 会话")
    fireEvent.click(button("断开并继续"))
    await waitFor(() =>
      expect(box.textContent).toContain("tester@example.test")
    )
    expect(sent("ccr_login_finish")[1]).toEqual({
      handle: "h1",
      code: CODE,
      disconnectIdle: false,
      disconnectResuming: true,
    })
  })

  const LINKED = {
    conversationId: 7,
    title: "夜里的回归",
    state: "background",
    folder: "demo-app",
    openedAt: new Date(2026, 11, 24, 9, 5).getTime(),
    link: { folderId: 3, conversationId: 7, agentType: "claude_code" },
  }
  const HREF = "/workspace?folderId=3&conversationId=7&agent=claude_code"
  async function blockedBy(...sessions: unknown[]) {
    srv.status = SIGNED_IN
    srv.start = [{ ok: false, error: "sessions_busy", sessions }]
    renderCard()
    const box = await startLogin("换账户")
    await waitFor(() =>
      expect(box.querySelector("[data-ccr-sessions]")).not.toBeNull()
    )
    return box
  }

  it("每个会话能点过去：新标签打开，不离开这一页；后台任务那档说怎么停", async () => {
    const box = await blockedBy(LINKED)
    const open = within(box).getByRole("link", { name: "夜里的回归" })
    expect(open.getAttribute("href")).toBe(HREF)
    fireEvent.click(open)
    await waitFor(() => expect(srv.opened).toEqual([HREF]))
    expect(box.textContent).toContain("在「后台任务」里点「停止」")
    // 跑满一小时的在「后台任务」里已经看不到：还有一条路
    expect(box.textContent).toContain("或者关掉那个会话、过几分钟再换")
  })

  it("桌面版叫主窗口打开那个会话；iOS 壳里在当前页打开；远程桌面窗口里只写名字", async () => {
    srv.shell = "desktop"
    let box = await blockedBy(LINKED)
    fireEvent.click(within(box).getByRole("link", { name: "夜里的回归" }))
    await waitFor(() => expect(srv.opened).toEqual([[3, 7, "claude_code"]]))
    cleanup()

    Object.assign(srv, { shell: "ios", opened: [] })
    box = await blockedBy(LINKED)
    fireEvent.click(within(box).getByRole("link", { name: "夜里的回归" }))
    await waitFor(() => expect(srv.opened).toEqual([["in-page", HREF]]))
    cleanup()

    Object.assign(srv, { shell: "remote", opened: [] })
    box = await blockedBy(LINKED)
    expect(within(box).queryByRole("link")).toBeNull()
    expect(box.textContent).toContain("夜里的回归")
  })

  it("没有标题的：写是哪个文件夹、什么时候开的；没有链接的只写不能点", async () => {
    const box = await blockedBy(
      { ...LINKED, title: null },
      { ...LINKED, title: null, link: null, folder: null },
      { ...LINKED, title: null, link: null, openedAt: null },
      { state: "background" }
    )
    const rows = within(box)
      .getAllByRole("listitem")
      .map((row) => row.textContent)
    expect(rows[0]).toMatch(/^demo-app（.*9:05.* 开的）$/)
    expect(rows[1]).toMatch(/^没有标题的会话（.*9:05.* 开的）$/)
    expect(rows[2]).toBe("demo-app")
    expect(rows[3]).toBe("没有标题的会话")
    expect(within(box).getAllByRole("link")).toHaveLength(1)
  })
})

describe("第四轮复核后补的", () => {
  /** 完成的请求没送到（后端还在等授权码）：页面说再点一次，那一次记着 */
  async function untaken(
    props: Partial<Parameters<typeof CcrLoginCard>[0]> = {}
  ) {
    const view = await finishInFlight(props)
    srv.status = { ...SIGNED_OUT, pendingSecs: 200 }
    await act(async () => {
      view.reply.reject(new Error("Failed to fetch"))
      await vi.advanceTimersByTimeAsync(12_000)
    })
    expect(view.box.textContent).toContain("再点一次「完成登录」")
    return view
  }

  describe("自己收掉框的那一次", () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it("点了「取消」：之后再问状态，不冒「登录没成功」", async () => {
      const { box } = await untaken()
      fireEvent.click(button("取消"))
      srv.status = SIGNED_OUT
      await fromCache()
      expect(sent("ccr_login_cancel")).toEqual([{ handle: "h1" }])
      expect(box.textContent).toContain("没登录")
      expect(box.textContent).not.toContain("没成功")
      expect(storedKeys()).toEqual([])
    })

    it("取消以后重新登录成功了：账户旁边不挂前一次的话", async () => {
      const { box } = await untaken()
      fireEvent.click(button("取消"))
      srv.status = SIGNED_OUT
      srv.start = [{ ...STARTED, handle: "h2" }]
      srv.finishQueue = [{ ok: true, account: SIGNED_IN }]
      fireEvent.click(button("登录"))
      await pasteCode()
      fireEvent.click(button("完成登录"))
      await waitFor(() =>
        expect(box.textContent).toContain("tester@example.test")
      )
      srv.status = settled("h2")
      await fromCache()
      expect(box.textContent).not.toContain("没成功")
      expect(srv.team).toEqual([LOGIN_NOTE])
    })

    it("没点取消、到时间收掉的：留着「过期了」，不换成「没成功」", async () => {
      const { box } = await untaken()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300_000)
      })
      expect(box.textContent).toContain("过期了")
      srv.status = SIGNED_OUT
      await fromCache()
      expect(box.textContent).toContain("过期了")
      expect(box.textContent).not.toContain("没成功")
    })

    it("切走再切回来收掉的：说被取消了，不换成「没成功」", async () => {
      const { box } = await untaken()
      window.dispatchEvent(new Event("pagehide"))
      srv.status = SIGNED_OUT
      await fromCache()
      expect(box.textContent).toContain("这次登录被取消了")
      expect(box.textContent).not.toContain("没成功")
    })

    it("取消没赶上、后来没成：不说", async () => {
      const { box } = await untaken()
      fireEvent.click(button("取消"))
      srv.status = settled("h1", "rejected")
      await fromCache()
      expect(box.textContent).not.toContain("没有接受这个授权码")
      expect(storedKeys()).toEqual([])
      expect(srv.team).toEqual([])
    })

    it("取消没赶上、后来成了：换成新账户，照样补记一条审计", async () => {
      const onChanged = vi.fn()
      const { box } = await untaken({ onChanged })
      fireEvent.click(button("取消"))
      srv.status = settled("h1")
      await fromCache()
      expect(box.textContent).toContain("tester@example.test")
      expect(srv.team).toEqual([LOGIN_NOTE])
      expect(onChanged).toHaveBeenCalledTimes(1)
    })

    it("没收掉框的那一次没成：照旧说没成功", async () => {
      const { reply, box } = await finishInFlight()
      srv.status = { ...SIGNED_OUT, pendingSecs: 0, finishing: true }
      await act(async () => {
        reply.reject(new Error("Request timed out"))
        await vi.advanceTimersByTimeAsync(100_000)
      })
      srv.status = SIGNED_OUT
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000)
      })
      expect(box.textContent).toContain("登录没成功")
    })

    it("本机存不了：问到成了只补记一条，再问多少次都不多记（F06）", async () => {
      signInAs(null)
      const { reply } = await finishInFlight()
      srv.status = { ...SIGNED_OUT, pendingSecs: 0, finishing: true }
      await act(async () => {
        reply.reject(new Error("Request timed out"))
        await vi.advanceTimersByTimeAsync(100_000)
      })
      expect(storedKeys()).toEqual([])
      srv.status = settled("h1")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000)
      })
      expect(srv.team).toEqual([LOGIN_NOTE])
      await fromCache()
      await fromCache()
      expect(srv.team).toEqual([LOGIN_NOTE])
    })
  })

  it("iOS 壳里等着授权码的时候：会话只写名字，不能点走（点走这次登录就作废了）", async () => {
    srv.shell = "ios"
    const linked = (id: number, title: string, state: string) => ({
      conversationId: id,
      title,
      state,
      link: { folderId: 3, conversationId: id, agentType: "claude_code" },
    })
    srv.start = [STARTED]
    srv.finishQueue = [
      {
        ok: false,
        error: "sessions_busy",
        handle: "h1",
        sessions: [linked(7, "夜里的回归", "background")],
      },
      {
        ok: false,
        error: "sessions_idle",
        handle: "h1",
        sessions: [linked(8, "闲着的", "idle")],
      },
    ]
    renderCard()
    const box = await startLogin()
    await pasteCode()
    for (const name of ["夜里的回归", "闲着的"]) {
      fireEvent.click(button("完成登录"))
      await waitFor(() => expect(box.textContent).toContain(name))
      expect(within(box).queryByRole("link", { name })).toBeNull()
      expect(screen.getByLabelText("授权码")).toBeTruthy()
    }
    cleanup()

    // 网页版会开新标签，不离开这一页：照旧能点
    Object.assign(srv, { shell: "web", start: [STARTED] })
    srv.finish = {
      ok: false,
      error: "sessions_busy",
      handle: "h1",
      sessions: [linked(7, "夜里的回归", "background")],
    }
    renderCard()
    const web = await startLogin()
    await pasteCode()
    fireEvent.click(button("完成登录"))
    await within(web).findByRole("link", { name: "夜里的回归" })
  })

  it("退出登录的应答回来时这一块已经卸掉：照样记一条审计（F08）", async () => {
    const reply = deferred<unknown>()
    srv.status = SIGNED_IN
    srv.signOut = [reply.promise]
    const onChanged = vi.fn()
    const view = renderCard({ onChanged })
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }))
    fireEvent.click(button("确认退出"))
    await waitFor(() => expect(sent("ccr_sign_out")).toHaveLength(1))
    view.unmount()
    await act(async () => {
      reply.resolve({ ok: true, account: SIGNED_OUT })
    })
    expect(srv.team).toEqual([["ccr_login_note", { event: "logout" }]])
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it("存进去以后本机存储坏了：成了照样记一条（F02）", async () => {
    const { reply, box } = await finishInFlight()
    expect(storedKeys()).toEqual([KEY])
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new DOMException("denied", "SecurityError")
      })
    try {
      await act(async () => {
        reply.resolve({ ok: true, account: SIGNED_IN })
      })
      await waitFor(() =>
        expect(box.textContent).toContain("tester@example.test")
      )
      expect(getItem).toHaveBeenCalled()
      expect(srv.team).toEqual([LOGIN_NOTE])
    } finally {
      getItem.mockRestore()
    }
  })

  it("后端答「没有这一次」，等着的是别的窗口的：说过期了，不叫再点一次（F10）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { reply, box } = await finishInFlight()
      srv.status = { ...SIGNED_OUT, pendingSecs: 200 }
      await act(async () => {
        reply.resolve({ ok: false, error: "not_pending" })
        await vi.advanceTimersByTimeAsync(12_000)
      })
      expect(box.textContent).toContain("过期了")
      expect(box.textContent).not.toContain("再点一次")
      expect(screen.queryByLabelText("授权码")).toBeNull()
      expect(storedKeys()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})
