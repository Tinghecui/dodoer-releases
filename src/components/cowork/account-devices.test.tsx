// 「设置 → 账户 → 我的设备」。设备令牌是进工作环境的钥匙：这里管的是方案里 9 条规矩的
// 第 4、5 条和第 6、9 条在页面上的那一半（名字里写着第几条），别的在控制面的
// control/tests/web/workspace-devices.test.ts。全是假数据，令牌是现拼的。
import { inspect } from "node:util"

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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const transport = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getTransport: () => ({ call: transport.call }),
}))

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))
vi.mock("sonner", () => ({ toast }))

const telemetry = vi.hoisted(() => ({
  reportError: vi.fn(),
  isTelemetryOn: () => true,
}))
vi.mock("@/lib/telemetry", () => telemetry)

const shell = vi.hoisted(() => ({ ios: false }))
vi.mock("@/lib/transport/detect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport/detect")>()),
  isIosShell: () => shell.ios,
}))

const screenSize = vi.hoisted(() => ({ mobile: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => screenSize.mobile }))

import { resetCoworkTeamForTests } from "@/lib/cowork/team"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { AccountDevices } from "./account-devices"

const TOKEN = ["cwdev", "0123456789ab", "x".repeat(20) + "Y7z"].join("_")
const PASSWORD = "walk-the-dog-7"
const CODE = "314159"

type Args = Record<string, unknown> & { op: string }
const DEVICES = [
  {
    id: "aaaaaaaaaaaa",
    name: "办公室 Mac",
    kind: "desktop",
    createdAt: "2026-12-01T00:00:00Z",
    lastUsedAt: new Date().toISOString(),
    lastIp: "2001:db8::7",
    current: true,
  },
  {
    id: "bbbbbbbbbbbb",
    name: "我的 iPhone",
    kind: "app",
    createdAt: "2026-12-01T00:00:00Z",
    lastUsedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    lastIp: "2001:db8::8",
    current: false,
  },
  {
    id: "cccccccccccc",
    name: "旧平板",
    kind: "app",
    createdAt: "2026-12-01T00:00:00Z",
    lastUsedAt: null,
    lastIp: null,
    current: false,
  },
]

let devices: typeof DEVICES
let answers: Record<string, (args: Args) => unknown>
const onOpenPortal = vi.fn()

function signIn(capabilities: string[] = ["devices"]) {
  useCoworkTeamStore.getState().setStatus({
    applicable: true,
    enabled: true,
    me: { name: "alice", label: "爱丽丝" },
    leaderOf: [],
    portalUrl: "https://portal.example.test",
    admin: false,
    capabilities,
  })
}

const sent = (op: string) =>
  transport.call.mock.calls.map((c) => c[1] as Args).filter((a) => a.op === op)

function renderDevices() {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={{}}>
      <AccountDevices onOpenPortal={onOpenPortal} />
    </NextIntlClientProvider>
  )
}

const region = () => screen.findByRole("region", { name: "我的设备" })
const rows = async () => {
  await screen.findByText("办公室 Mac")
  return within(await region()).getAllByRole("listitem")
}

async function openDialog() {
  await rows()
  await userEvent.click(screen.getByRole("button", { name: "添加设备" }))
  return screen.findByRole("dialog", { name: "添加设备" })
}

async function addOne(name = "新手机") {
  const dialog = await openDialog()
  await userEvent.type(within(dialog).getByLabelText("名称"), name)
  await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
  await userEvent.click(within(dialog).getByRole("button", { name: "添加" }))
  return screen.findByRole("dialog", { name: `已添加「${name}」` })
}

/** 页面以外还能留下东西的地方：存储、地址栏、状态库、提示条、上报、控制台。 */
function traces(consoleSpies: { mock: { calls: unknown[][] } }[]): string {
  const dump = (s: Storage) =>
    Array.from({ length: s.length }, (_, i) => s.key(i)!)
      .map((k) => `${k}=${s.getItem(k)}`)
      .join("\n")
  return [
    dump(localStorage),
    dump(sessionStorage),
    document.cookie,
    window.location.href,
    JSON.stringify(window.history.state),
    JSON.stringify(useCoworkTeamStore.getState()),
    ...Object.values(toast).map((f) => JSON.stringify(f.mock.calls)),
    JSON.stringify(telemetry.reportError.mock.calls),
    // 展开了看：`String()` 会把打进去的对象写成 [object Object]，令牌藏在里面也看不出来
    ...consoleSpies.map((s) => inspect(s.mock.calls, { depth: 8 })),
  ].join("\n")
}

const spyConsole = () =>
  (
    ["log", "info", "warn", "error", "debug", "trace", "dir", "table"] as const
  ).map((k) => vi.spyOn(console, k).mockImplementation(() => {}))

beforeEach(() => {
  resetCoworkTeamForTests()
  vi.clearAllMocks()
  localStorage.clear()
  sessionStorage.clear()
  shell.ios = false
  screenSize.mobile = false
  devices = [...DEVICES]
  answers = {
    devices: () => ({ devices, max: 20, add: { twoFactor: false } }),
    device_add: (a) => {
      devices = [
        ...devices,
        { ...DEVICES[2], id: "dddddddddddd", name: String(a.name) },
      ]
      return {
        id: "dddddddddddd",
        name: a.name,
        url: "https://alice.example.test",
        token: TOKEN,
      }
    },
    device_revoke: (a) => {
      devices = devices.filter((d) => d.id !== a.id)
      return { ok: true, disconnected: 1 }
    },
  }
  transport.call.mockReset()
  transport.call.mockImplementation(async (_cmd: string, args: Args) => {
    const answer = answers[args.op]
    if (!answer) throw new Error(`没想到会调 ${args.op}`)
    return answer(args)
  })
  signIn()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, "clipboard")
})

describe("AccountDevices — 列表", () => {
  it("一台一行：名称、「这台」、类型 · 最后使用 · IP；最后一行是台数和添加", async () => {
    renderDevices()
    const items = await rows()
    expect(items).toHaveLength(3)
    expect(within(items[0]).getByText("这台")).toBeInTheDocument()
    // 「这台」不写自己的 IP
    expect(items[0]).toHaveTextContent(/桌面版 · 现在/)
    expect(items[0]).not.toHaveTextContent("2001:db8::7")
    expect(items[1]).toHaveTextContent("App · 3天前 · 2001:db8::8")
    expect(within(items[1]).queryByText("这台")).toBeNull()
    expect(items[2]).toHaveTextContent("App · 还没用过")
    expect(await region()).toHaveTextContent("3 / 20")
    // 地址单独成一段：从右往左的语言里 IPv6 不会被拆开
    expect(within(items[1]).getByText("2001:db8::8").tagName).toBe("BDI")
  })

  it("手机宽度不写 IP", async () => {
    screenSize.mobile = true
    renderDevices()
    const items = await rows()
    expect(items[1]).toHaveTextContent("App · 3天前")
    expect(items[1]).not.toHaveTextContent("2001:db8::8")
  })

  it("没拉到：写出原因，点重试再拉", async () => {
    const good = answers.devices
    answers.devices = () => {
      throw { code: "external", message: "服务器忙" }
    }
    renderDevices()
    const section = await region()
    expect(await within(section).findByRole("alert")).toHaveTextContent(
      "服务器忙"
    )
    answers.devices = good
    await userEvent.click(within(section).getByRole("button", { name: "重试" }))
    expect(await rows()).toHaveLength(3)
    expect(within(section).queryByRole("alert")).toBeNull()
  })

  it("切回这个窗口时重新拉一次（去门户添加完回来就能看到）", async () => {
    renderDevices()
    await rows()
    devices = [
      ...devices,
      { ...DEVICES[2], id: "ffffffffffff", name: "门户加的" },
    ]
    act(() => void window.dispatchEvent(new Event("focus")))
    expect(await screen.findByText("门户加的")).toBeInTheDocument()
  })

  it("满 20 台时不能再添加", async () => {
    devices = Array.from({ length: 20 }, (_, i) => ({
      ...DEVICES[2],
      id: `id${i}`,
      name: i ? `旧的 ${i}` : "办公室 Mac",
    }))
    renderDevices()
    await rows()
    expect(screen.getByRole("button", { name: "添加设备" })).toBeDisabled()
  })
})

describe("AccountDevices — 添加", () => {
  it.each([
    ["凭设备令牌连的窗口（控制面说这里不能添加）", false, null],
    ["iPhone 应用", true, { twoFactor: false }],
  ])("%s：「添加设备」去门户，不开对话框", async (_name, ios, add) => {
    shell.ios = ios
    answers.devices = () => ({ devices, max: 20, add })
    renderDevices()
    await rows()
    await userEvent.click(screen.getByRole("button", { name: "添加设备" }))
    expect(onOpenPortal).toHaveBeenCalledWith("/me")
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("没开两步验证：只有名称、登录密码；填齐了才能点添加", async () => {
    renderDevices()
    const dialog = await openDialog()
    expect(within(dialog).queryByLabelText("验证码")).toBeNull()
    const submit = within(dialog).getByRole("button", { name: "添加" })
    expect(submit).toBeDisabled()
    await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
    expect(submit).toBeDisabled()
    const password = within(dialog).getByLabelText("登录密码")
    expect(password).toHaveAttribute("type", "password")
    await userEvent.type(password, PASSWORD)
    await userEvent.click(submit)
    expect(sent("device_add")).toEqual([
      { op: "device_add", name: "新手机", password: PASSWORD },
    ])
    await screen.findByRole("dialog", { name: "已添加「新手机」" })
    // 列表跟着多一台
    expect(sent("devices").length).toBeGreaterThan(1)
  })

  it("开了两步验证：多一行验证码，一起发过去", async () => {
    answers.devices = () => ({ devices, max: 20, add: { twoFactor: true } })
    renderDevices()
    const dialog = await openDialog()
    await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
    await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
    const submit = within(dialog).getByRole("button", { name: "添加" })
    expect(submit).toBeDisabled()
    await userEvent.type(within(dialog).getByLabelText("验证码"), CODE)
    await userEvent.click(submit)
    expect(sent("device_add")[0]).toMatchObject({ code: CODE })
  })

  it("密码不对：写出原因，密码清空，名称留着；没有添加", async () => {
    answers.device_add = () => {
      throw { code: "bad_password", message: "登录密码不对，没有添加" }
    }
    renderDevices()
    const dialog = await openDialog()
    await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
    await userEvent.type(within(dialog).getByLabelText("登录密码"), "wrong-one")
    await userEvent.click(within(dialog).getByRole("button", { name: "添加" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "登录密码不对"
    )
    expect(within(dialog).getByLabelText("登录密码")).toHaveValue("")
    expect(within(dialog).getByLabelText("名称")).toHaveValue("新手机")
  })

  it("验证码不对：写出原因，只清空验证码，密码和名称留着", async () => {
    answers.devices = () => ({ devices, max: 20, add: { twoFactor: true } })
    answers.device_add = () => {
      throw { code: "bad_code", message: "验证码不对" }
    }
    renderDevices()
    const dialog = await openDialog()
    await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
    await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
    await userEvent.type(within(dialog).getByLabelText("验证码"), CODE)
    await userEvent.click(within(dialog).getByRole("button", { name: "添加" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "验证码不对"
    )
    expect(within(dialog).getByLabelText("验证码")).toHaveValue("")
    expect(within(dialog).getByLabelText("登录密码")).toHaveValue(PASSWORD)
    expect(within(dialog).getByLabelText("名称")).toHaveValue("新手机")
    // 服务器说清楚了没添加，列表不用重拉
    expect(sent("devices")).toHaveLength(1)
  })

  it.each([
    "bad_password",
    "second_factor_required",
    "locked",
    "rate_limited",
    "invalid",
    "portal_session_required",
    "must_change_password",
    "two_factor_setup",
    "notice_required",
    "bad_origin",
    "forbidden",
  ])("控制面明确说没添加（%s）：写它给的原因，列表不重拉", async (code) => {
    answers.device_add = () => {
      throw { error: { code, message: "控制面写的原因" } }
    }
    renderDevices()
    const dialog = await openDialog()
    await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
    await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
    await userEvent.click(within(dialog).getByRole("button", { name: "添加" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "控制面写的原因"
    )
    await act(async () => {})
    expect(sent("devices")).toHaveLength(1)
  })

  it.each([
    ["网关 502", { code: "network_error", message: "HTTP 502" }],
    ["网关 504", { code: "network_error", message: "HTTP 504" }],
    ["服务器 500", { error: { code: "internal", message: "服务器出错了" } }],
    ["没见过的错误码", { error: { code: "brand_new", message: "新的错" } }],
    ["超时", new Error("Request timed out")],
  ])(
    "没说清添加没添加（%s）：说没有拿到令牌，列表重拉，看得到多出来的那台",
    async (_name, failure) => {
      const add = answers.device_add
      answers.device_add = (a) => {
        add(a) // 服务器那边其实加上了
        throw failure
      }
      renderDevices()
      const dialog = await openDialog()
      await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
      await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
      await userEvent.click(
        within(dialog).getByRole("button", { name: "添加" })
      )
      const alert = await within(dialog).findByRole("alert")
      expect(alert).toHaveTextContent(
        /^没有拿到令牌。列表里要是多了一台，吊销它再添加一次。$/
      )
      expect(await screen.findByText("新手机")).toBeInTheDocument()
      expect(sent("devices")).toHaveLength(2)
    }
  )

  it("拉列表以后才开的两步验证：控制面说还要验证码，就多出那一行", async () => {
    answers.device_add = () => {
      throw { code: "second_factor_required", message: "还要输入验证码" }
    }
    renderDevices()
    const dialog = await openDialog()
    await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
    await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
    await userEvent.click(within(dialog).getByRole("button", { name: "添加" }))
    expect(await within(dialog).findByLabelText("验证码")).toBeInTheDocument()
    expect(within(dialog).getByLabelText("登录密码")).toHaveValue(PASSWORD)
  })
})

describe("第 4 条：令牌只在对话框自己的内存里", () => {
  it("第 4 条：默认遮住，点「显示」才画出来；复制不用先显示", async () => {
    const write = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: write },
    })
    renderDevices()
    const dialog = await addOne()
    expect(dialog).toHaveTextContent("https://alice.example.test")
    expect(dialog).toHaveTextContent("令牌只显示这一次。")
    // 不只是看着遮住：页面结构里也没有
    expect(document.documentElement.outerHTML).not.toContain(TOKEN)
    await userEvent.click(
      within(dialog).getByRole("button", { name: "令牌 复制" })
    )
    expect(write).toHaveBeenCalledWith(TOKEN)
    expect(document.documentElement.outerHTML).not.toContain(TOKEN)
    await userEvent.click(within(dialog).getByRole("button", { name: "显示" }))
    expect(dialog).toHaveTextContent(TOKEN)
    await userEvent.click(within(dialog).getByRole("button", { name: "隐藏" }))
    expect(document.documentElement.outerHTML).not.toContain(TOKEN)
  })

  it("第 4 条：提示条、状态库、本地存储、地址栏、控制台、错误上报里都没有令牌和密码", async () => {
    const spies = spyConsole()
    answers.devices = () => ({ devices, max: 20, add: { twoFactor: true } })
    renderDevices()
    const dialog = await openDialog()
    await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
    await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
    await userEvent.type(within(dialog).getByLabelText("验证码"), CODE)
    await userEvent.click(within(dialog).getByRole("button", { name: "添加" }))
    const added = await screen.findByRole("dialog", {
      name: "已添加「新手机」",
    })
    // 密码、验证码用完就没了
    expect(document.documentElement.outerHTML).not.toContain(PASSWORD)
    await userEvent.click(within(added).getByRole("button", { name: "显示" }))
    await userEvent.click(
      within(added).getByRole("button", { name: "我已保存" })
    )
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    const left = traces(spies) + document.documentElement.outerHTML
    for (const secret of [TOKEN, TOKEN.split("_")[2], PASSWORD, CODE])
      expect(left).not.toContain(secret)
  })

  it("第 4 条：响应残缺、认不出的错误不把原文写到页面上", async () => {
    const spies = spyConsole()
    answers.device_add = () => {
      devices = [
        ...devices,
        { ...DEVICES[2], id: "dddddddddddd", name: "新手机" },
      ]
      throw new SyntaxError(`Invalid JSON near: {"token":"${TOKEN}`)
    }
    renderDevices()
    const dialog = await openDialog()
    await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
    await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
    await userEvent.click(within(dialog).getByRole("button", { name: "添加" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "没有拿到令牌"
    )
    // 服务器上其实已经多了一台：列表里看得到，能吊销
    expect(await screen.findByText("新手机")).toBeInTheDocument()
    expect(traces(spies) + document.documentElement.outerHTML).not.toContain(
      TOKEN
    )
  })

  it("第 4 条：响应里没有令牌：不画空的令牌框，说没有拿到，列表里看得到多出来的那台", async () => {
    const add = answers.device_add
    answers.device_add = (a) => ({ ...(add(a) as object), token: undefined })
    renderDevices()
    const dialog = await openDialog()
    await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
    await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
    await userEvent.click(within(dialog).getByRole("button", { name: "添加" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "没有拿到令牌"
    )
    expect(screen.queryByRole("dialog", { name: /已添加/ })).toBeNull()
    expect(await screen.findByText("新手机")).toBeInTheDocument()
  })

  it("第 4 条：剪贴板用不了：把令牌画出来自己选", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    })
    renderDevices()
    const added = await addOne()
    expect(added).not.toHaveTextContent(TOKEN)
    await userEvent.click(
      within(added).getByRole("button", { name: "令牌 复制" })
    )
    await waitFor(() => expect(added).toHaveTextContent(TOKEN))
    expect(within(added).getByRole("button", { name: "隐藏" })).toBeVisible()
    expect(within(added).queryByText("已复制")).toBeNull()
  })

  it("第 4 条：令牌显示着的时候点外面、按 Esc 都关不掉，右上角也没有叉", async () => {
    renderDevices()
    const added = await addOne()
    await userEvent.click(within(added).getByRole("button", { name: "显示" }))
    const names = within(added)
      .getAllByRole("button")
      .map((b) => b.textContent)
    expect(names).toEqual(["复制", "复制", "隐藏", "我已保存"])
    const overlay = document.querySelector('[data-slot="dialog-overlay"]')!
    fireEvent.pointerDown(overlay)
    fireEvent.mouseDown(overlay)
    fireEvent.pointerUp(overlay)
    fireEvent.click(overlay)
    await userEvent.keyboard("{Escape}")
    await act(async () => {})
    expect(added).toBeInTheDocument()
    expect(added).toHaveTextContent(TOKEN)
  })

  it.each([
    ["添加成了", () => ({})],
    [
      "响应残缺",
      () => {
        throw new SyntaxError(`Invalid JSON near: {"token":"${TOKEN}`)
      },
    ],
  ])(
    "第 4 条：请求还在路上就离开对话框（%s）：列表重新拉一次，令牌哪都不留",
    async (_name, answer) => {
      const spies = spyConsole()
      const add = answers.device_add
      let finish = () => {}
      answers.device_add = async (a) => {
        await new Promise<void>((resolve) => (finish = resolve))
        const device = add(a) as object
        return { ...device, ...answer() }
      }
      renderDevices()
      const dialog = await openDialog()
      await userEvent.type(within(dialog).getByLabelText("名称"), "新手机")
      await userEvent.type(within(dialog).getByLabelText("登录密码"), PASSWORD)
      await userEvent.click(
        within(dialog).getByRole("button", { name: "添加" })
      )
      act(() => void window.dispatchEvent(new Event("pagehide")))
      expect(screen.queryByRole("dialog")).toBeNull()
      const before = sent("devices").length
      await act(async () => finish())
      expect(await screen.findByText("新手机")).toBeInTheDocument()
      expect(sent("devices")).toHaveLength(before + 1)
      expect(sent("devices").pop()).toEqual({ op: "devices" })
      expect(screen.queryByRole("dialog")).toBeNull()
      const left = traces(spies) + document.documentElement.outerHTML
      for (const secret of [TOKEN, PASSWORD]) expect(left).not.toContain(secret)
    }
  )

  it("第 4 条：关掉再打开是空的，没有「再看一次」", async () => {
    renderDevices()
    const added = await addOne()
    // 点外面、按 Esc 关不掉：只显示这一次，不能手一滑就没了
    await userEvent.keyboard("{Escape}")
    expect(added).toBeInTheDocument()
    await userEvent.click(
      within(added).getByRole("button", { name: "我已保存" })
    )
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    const again = await openDialog()
    expect(within(again).getByLabelText("名称")).toHaveValue("")
    expect(within(again).getByLabelText("登录密码")).toHaveValue("")
    expect(document.documentElement.outerHTML).not.toContain(TOKEN)
  })

  it.each([
    ["离开页面", () => window.dispatchEvent(new Event("pagehide"))],
    [
      "切到后台满 5 分钟",
      () => {
        vi.useFakeTimers()
        const hidden = vi.spyOn(document, "visibilityState", "get")
        hidden.mockReturnValue("hidden")
        document.dispatchEvent(new Event("visibilitychange"))
        vi.advanceTimersByTime(5 * 60_000 - 1)
        expect(document.documentElement.outerHTML).toContain(TOKEN)
        vi.advanceTimersByTime(1)
        vi.useRealTimers()
      },
    ],
    [
      "后台的定时器被浏览器停了：切回来时已经过了 5 分钟",
      () => {
        const now = Date.now()
        const visibility = vi.spyOn(document, "visibilityState", "get")
        visibility.mockReturnValue("hidden")
        document.dispatchEvent(new Event("visibilitychange"))
        vi.spyOn(Date, "now").mockReturnValue(now + 5 * 60_000 + 1)
        visibility.mockReturnValue("visible")
        document.dispatchEvent(new Event("visibilitychange"))
      },
    ],
  ])("第 4 条：%s就清掉", async (_name, leave) => {
    renderDevices()
    const added = await addOne()
    await userEvent.click(within(added).getByRole("button", { name: "显示" }))
    expect(document.documentElement.outerHTML).toContain(TOKEN)
    act(() => void leave())
    await waitFor(() =>
      expect(document.documentElement.outerHTML).not.toContain(TOKEN)
    )
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("第 4 条：切到后台没满 5 分钟就回来，还在", async () => {
    renderDevices()
    const added = await addOne()
    const visibility = vi.spyOn(document, "visibilityState", "get")
    act(() => {
      visibility.mockReturnValue("hidden")
      document.dispatchEvent(new Event("visibilitychange"))
      visibility.mockReturnValue("visible")
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(added).toBeInTheDocument()
  })
})

describe("第 5 条：吊销先确认", () => {
  const revokeButton = (name: string) =>
    screen.getByRole("button", { name: `${name} 吊销` })

  it("第 5 条：确认框写设备名和「不能撤销」，确认以后才发请求；取消什么都不发", async () => {
    renderDevices()
    await rows()
    await userEvent.click(revokeButton("我的 iPhone"))
    const dialog = await screen.findByRole("alertdialog", {
      name: "吊销「我的 iPhone」？",
    })
    expect(dialog).toHaveTextContent("这台设备马上连不上，不能撤销。")
    expect(dialog).not.toHaveTextContent("这个窗口会立刻退出")
    expect(sent("device_revoke")).toHaveLength(0)
    await userEvent.click(within(dialog).getByRole("button", { name: "取消" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(sent("device_revoke")).toHaveLength(0)

    await userEvent.click(revokeButton("我的 iPhone"))
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "吊销",
      })
    )
    await waitFor(() => expect(screen.queryByText("我的 iPhone")).toBeNull())
    expect(sent("device_revoke")).toEqual([
      { op: "device_revoke", id: "bbbbbbbbbbbb" },
    ])
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it("第 5 条：吊销「这台」时多一句「这个窗口会立刻退出」", async () => {
    renderDevices()
    await rows()
    await userEvent.click(revokeButton("办公室 Mac"))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "这台设备马上连不上，不能撤销。这个窗口会立刻退出。"
    )
  })

  it("第 5 条：没吊销成：列表不变，那一行写出原因，可以再点", async () => {
    answers.device_revoke = () => {
      throw { code: "external", message: "服务器忙" }
    }
    renderDevices()
    await rows()
    await userEvent.click(revokeButton("我的 iPhone"))
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "吊销",
      })
    )
    const row = (await rows())[1]
    expect(await within(row).findByRole("alert")).toHaveTextContent(
      "没有吊销：服务器忙"
    )
    expect(await rows()).toHaveLength(3)
    expect(revokeButton("我的 iPhone")).toBeEnabled()
  })

  it("第 5 条：没吊销成也重新拉一次：别处已经吊销了的那一行就没了", async () => {
    answers.device_revoke = (a) => {
      devices = devices.filter((d) => d.id !== a.id)
      throw { code: "not_found", message: "没有这台设备" }
    }
    renderDevices()
    await rows()
    await userEvent.click(revokeButton("我的 iPhone"))
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "吊销",
      })
    )
    await waitFor(() => expect(screen.queryByText("我的 iPhone")).toBeNull())
    expect(await rows()).toHaveLength(2)
  })
})

it("第 6 条（页面）：吊销了、开着的连接没断成，照实说", async () => {
  answers.device_revoke = (a) => {
    devices = devices.filter((d) => d.id !== a.id)
    return { ok: true, disconnected: null }
  }
  renderDevices()
  await rows()
  await userEvent.click(screen.getByRole("button", { name: "旧平板 吊销" }))
  await userEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "吊销",
    })
  )
  await waitFor(() => expect(screen.queryByText("旧平板")).toBeNull())
  expect(toast.warning).toHaveBeenCalledWith(
    "已吊销「旧平板」，它已经开着的连接没能断开。"
  )
})

it("第 9 条（页面）：老控制面没有 devices 能力时只有一行「在门户里管理」，不发请求", async () => {
  signIn(["project_invites"])
  renderDevices()
  const section = await region()
  const buttons = within(section).getAllByRole("button")
  expect(buttons.map((b) => b.textContent)).toEqual(["在门户里管理"])
  await userEvent.click(buttons[0])
  expect(onOpenPortal).toHaveBeenCalledWith("/me")
  expect(transport.call).not.toHaveBeenCalled()
})
