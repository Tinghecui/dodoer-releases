import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"

const env = vi.hoisted(() => ({ call: vi.fn(), copy: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))
vi.mock("@/lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/utils")>()),
  copyTextToClipboard: env.copy,
}))

import {
  ADMIN_LONG_TIMEOUT_MS,
  COWORK_ADMIN_COMMAND,
  type AdminCcr,
} from "@/lib/cowork/admin"
import { coworkText } from "@/lib/cowork/i18n"
import { CCR_INSTALL_POLL_MS, TeamAdminMembers } from "./team-admin-members"

// 账户、组、门户地址、密码全是编的。
const T = en.CoworkTeam
const ct = (
  key: Parameters<typeof coworkText>[1],
  values?: Record<string, string>
) => coworkText("en", key, values)
const installingNow = (seconds: number) =>
  T.adminCcrInstallingNow.replace("{seconds}", String(seconds))
// ccr 那块的状态和按钮（团队管理 U3：按状态只画能点的）
const NOT_INSTALLED = ct("adminCcrStateNotInstalled")
const NOT_LOGGED_IN = ct("adminCcrStateNotLoggedIn")
const LOGGED_IN = ct("adminCcrStateLoggedIn")
const LOADING = ct("adminCcrStateLoading")
const INSTALL = ct("adminCcrInstallAction")
const UPDATE = ct("adminCcrUpdate")
const PORTAL = "https://portal.example.test/"
const USERS = [
  {
    name: "alice",
    label: "爱丽丝",
    disabled: false,
    admin: true,
    groups: [{ id: 1, name: "预发测试组", role: "leader" }],
  },
  { name: "bob", label: "鲍勃", disabled: false, admin: false, groups: [] },
  { name: "carol", label: "卡萝", disabled: true, admin: false, groups: [] },
]

type Handler = (args: Record<string, unknown>) => unknown

/** 按 op 回数据；`users` 默认回上面三个人。回 Error 时当成调用失败。 */
function route(handlers: Record<string, Handler> = {}) {
  env.call.mockImplementation(
    async (command: string, args: Record<string, unknown>) => {
      expect(command).toBe(COWORK_ADMIN_COMMAND)
      const op = String(args.op)
      const handler =
        handlers[op] ?? (op === "users" ? () => ({ users: USERS }) : null)
      if (!handler) throw new Error(`没料到的 op ${op}`)
      const out = handler(args)
      if (out instanceof Error) throw out
      return out
    }
  )
}

function failWith(code: string, message = "") {
  return Object.assign(new Error(message), { error: { code, message } })
}

function calls(op: string) {
  return env.call.mock.calls.filter(
    ([, args]) => (args as Record<string, unknown>).op === op
  )
}

function renderMembers(portalUrl: string | null = PORTAL) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TeamAdminMembers me="alice" portalUrl={portalUrl} />
    </NextIntlClientProvider>
  )
}

async function rowOf(name: string) {
  return (await screen.findByText(name)).closest(
    "[data-admin-user]"
  ) as HTMLElement
}

async function confirmDialog() {
  const dialog = await screen.findByRole("alertdialog")
  fireEvent.click(within(dialog).getByRole("button", { name: T.adminConfirm }))
}

function ccrBlock(row: HTMLElement) {
  return within(row).getByRole("group", { name: T.adminCcrShow })
}

/** ccr 那块现在画出来的按钮，按顺序。 */
function ccrButtons(row: HTMLElement) {
  return within(ccrBlock(row))
    .queryAllByRole("button")
    .map((button) => button.textContent)
}

// 服务端回的样子：平时不带 installing
const CCR: Pick<AdminCcr, "installed" | "version" | "loggedIn" | "enabled"> = {
  installed: true,
  version: "1.2.3",
  loggedIn: false,
  enabled: false,
}

beforeEach(() => {
  env.call.mockReset()
  env.copy.mockReset()
  env.copy.mockResolvedValue(true)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("成员列表（#1882 完成标准 4）", () => {
  it("列出登录名、显示名、状态、兼管理员和所在的组", async () => {
    route()
    renderMembers()
    const alice = await rowOf("alice")
    expect(within(alice).getByText("爱丽丝")).toBeInTheDocument()
    expect(within(alice).getByText(T.adminStatusActive)).toBeInTheDocument()
    expect(within(alice).getByText(T.adminIsAdmin)).toBeInTheDocument()
    expect(within(alice).getByText(/预发测试组/)).toBeInTheDocument()
    const carol = await rowOf("carol")
    expect(within(carol).getByText(T.adminStatusDisabled)).toBeInTheDocument()
    expect(within(carol).queryByText(T.adminIsAdmin)).not.toBeInTheDocument()
    // 默认超时：不带 timeoutMs
    expect(calls("users")[0][2]).toEqual({ timeoutMs: undefined })
  })

  it("自己那一行没有「停用」", async () => {
    route()
    renderMembers()
    const alice = await rowOf("alice")
    expect(
      within(alice).queryByRole("button", { name: T.adminDisable })
    ).not.toBeInTheDocument()
    const bob = await rowOf("bob")
    expect(
      within(bob).getByRole("button", { name: T.adminDisable })
    ).toBeInTheDocument()
  })
})

describe("开通员工", () => {
  it("提交期间按钮禁用，成功后只显示一次初始密码，带复制按钮和提示", async () => {
    let finish: (value: unknown) => void = () => {}
    route({
      user_add: () => new Promise((resolve) => (finish = resolve)),
    })
    renderMembers()
    await rowOf("alice")
    fireEvent.change(screen.getByLabelText(T.adminAddName), {
      target: { value: "dave" },
    })
    fireEvent.change(screen.getByLabelText(T.adminAddLabel), {
      target: { value: "大卫" },
    })
    fireEvent.click(screen.getByRole("button", { name: T.adminAddSubmit }))
    const pending = await screen.findByRole("button", {
      name: T.adminAddSubmitting,
    })
    expect(pending).toBeDisabled()
    const [, args, options] = calls("user_add")[0]
    expect(args).toEqual({ op: "user_add", name: "dave", label: "大卫" })
    expect(options).toEqual({ timeoutMs: ADMIN_LONG_TIMEOUT_MS })

    await act(async () => {
      finish({ name: "dave", label: "大卫", initialPassword: "假密码-甲乙丙" })
    })
    const secret = await screen.findByText("假密码-甲乙丙")
    expect(secret).toHaveAttribute("dir", "ltr")
    expect(screen.getByText(T.adminPasswordOnce)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: T.adminCopy }))
    await waitFor(() => expect(env.copy).toHaveBeenCalledWith("假密码-甲乙丙"))
    // 成功后重新拉一次列表
    await waitFor(() => expect(calls("users")).toHaveLength(2))

    fireEvent.click(screen.getByRole("button", { name: T.adminDismiss }))
    expect(screen.queryByText("假密码-甲乙丙")).not.toBeInTheDocument()
  })

  it("exists 显示自己的一句（跟界面语言），不照搬服务端那句（#1965）", async () => {
    route({
      user_add: () =>
        failWith(
          "exists",
          "bob 已经开通了；要修复用员工列表里的「检查修复」（命令行 cowork user add bob）"
        ),
    })
    renderMembers()
    await rowOf("alice")
    fireEvent.change(screen.getByLabelText(T.adminAddName), {
      target: { value: " bob " },
    })
    fireEvent.click(screen.getByRole("button", { name: T.adminAddSubmit }))
    expect(
      await screen.findByText(T.adminAddExists.replace("{name}", "bob"))
    ).toBeInTheDocument()
    expect(screen.queryByText(/检查修复/)).toBeNull()
    expect(
      screen.getByRole("button", { name: T.adminAddSubmit })
    ).not.toBeDisabled()
  })

  it("登录名带大写字母：就地提示只能用小写，不发 user_add（#1964）", async () => {
    route({ user_add: () => ({ name: "dave", initialPassword: "假密码" }) })
    renderMembers()
    await rowOf("alice")
    fireEvent.change(screen.getByLabelText(T.adminAddName), {
      target: { value: "Dave" },
    })
    fireEvent.click(screen.getByRole("button", { name: T.adminAddSubmit }))
    expect(await screen.findByText(T.adminAddNameLowercase)).toBeInTheDocument()
    expect(calls("user_add")).toHaveLength(0)
    expect(screen.queryByText("假密码")).not.toBeInTheDocument()
    // 输入框里保留原样，方便改
    expect(screen.getByLabelText(T.adminAddName)).toHaveValue("Dave")
  })
})

describe("停用 / 启用、重置密码", () => {
  it("停用先弹确认，确认后才调用，并用返回值刷新状态", async () => {
    route({ user_disable: () => ({ name: "bob", disabled: true }) })
    renderMembers()
    const bob = await rowOf("bob")
    fireEvent.click(within(bob).getByRole("button", { name: T.adminDisable }))
    expect(calls("user_disable")).toHaveLength(0)
    await confirmDialog()
    await waitFor(() => expect(calls("user_disable")).toHaveLength(1))
    expect(calls("user_disable")[0][1]).toEqual({
      op: "user_disable",
      name: "bob",
    })
    expect(
      await within(bob).findByText(T.adminStatusDisabled)
    ).toBeInTheDocument()
  })

  it("已停用的显示「启用」，取消确认不调用", async () => {
    route({ user_enable: () => ({ name: "carol", disabled: false }) })
    renderMembers()
    const carol = await rowOf("carol")
    fireEvent.click(within(carol).getByRole("button", { name: T.adminEnable }))
    const dialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(dialog).getByRole("button", { name: T.adminCancel }))
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    )
    expect(calls("user_enable")).toHaveLength(0)
    fireEvent.click(within(carol).getByRole("button", { name: T.adminEnable }))
    await confirmDialog()
    expect(
      await within(carol).findByText(T.adminStatusActive)
    ).toBeInTheDocument()
  })

  it("重置密码确认后只显示一次新密码", async () => {
    route({
      user_reset_password: () => ({
        name: "bob",
        initialPassword: "假的新密码-丁戊",
      }),
    })
    renderMembers()
    const bob = await rowOf("bob")
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminResetPassword })
    )
    expect(calls("user_reset_password")).toHaveLength(0)
    await confirmDialog()
    expect(await screen.findByText("假的新密码-丁戊")).toBeInTheDocument()
    expect(screen.getByText(T.adminPasswordOnce)).toBeInTheDocument()
    expect(calls("user_reset_password")[0][2]).toEqual({
      timeoutMs: undefined,
    })
  })

  it("停用失败（invalid）显示服务端的 message", async () => {
    route({ user_disable: () => failWith("invalid", "不能停用自己") })
    renderMembers()
    const bob = await rowOf("bob")
    fireEvent.click(within(bob).getByRole("button", { name: T.adminDisable }))
    await confirmDialog()
    expect(await within(bob).findByText("不能停用自己")).toBeInTheDocument()
  })
})

describe("ccr（#1882 完成标准 5）", () => {
  async function expand(name: string) {
    const row = await rowOf(name)
    fireEvent.click(within(row).getByRole("button", { name: T.adminCcrShow }))
    return row
  }

  it("展开时调 ccr，装了没登录时显示版本、没启用和登录说明", async () => {
    route({ ccr: () => CCR })
    renderMembers()
    const bob = await expand("bob")
    expect(await within(bob).findByText(NOT_LOGGED_IN)).toBeInTheDocument()
    expect(calls("ccr")[0][1]).toEqual({ op: "ccr", name: "bob" })
    expect(within(bob).getByText(/1\.2\.3/)).toBeInTheDocument()
    expect(within(bob).getByText(T.adminCcrOff)).toBeInTheDocument()
    expect(within(bob).getByText(T.adminCcrLoginHint)).toBeInTheDocument()
  })

  it("版本比中继的最新版旧：ccr 那一行写「有新版本」；不旧、老控制面不回 latest 的不写", async () => {
    route({
      ccr: (args) =>
        args.name === "bob"
          ? { ...CCR, version: "2.1.339", latest: "2.1.354" }
          : args.name === "carol"
            ? { ...CCR, version: "2.1.354", latest: "2.1.354" }
            : { ...CCR, version: "2.1.339" },
    })
    renderMembers()
    const bob = await expand("bob")
    expect(
      await within(bob).findByText(
        ct("adminCcrNewVersion", { latest: "2.1.354" })
      )
    ).toBeInTheDocument()
    expect(within(bob).getByText(/2\.1\.339/)).toBeInTheDocument()
    const carol = await expand("carol")
    await within(carol).findByText(/2\.1\.354/)
    expect(within(carol).queryByText(/New version/)).toBeNull()
  })

  // 中继回退了、或者这位员工装的比中继给的还新：不是「有新版本」
  it("本机比中继的最新版还新：不写「有新版本」", async () => {
    route({
      ccr: () => ({ ...CCR, version: "2.1.360", latest: "2.1.354" }),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(/2\.1\.360/)
    expect(within(bob).queryByTestId("cowork-admin-ccr-new-version")).toBeNull()
    expect(within(bob).queryByText(/2\.1\.354/)).toBeNull()
  })

  // 控制面刚重启：第一次看装着 ccr 的人时它还没问过中继，latest 是空的
  describe("最新版本第一次是空的：自己过几秒再取", () => {
    const tick = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })

    it("取到为止：不用再展开一次，「有新版本」自己出来；取到以后不再取", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      let latest: string | null = null
      route({
        ccr: () => ({
          ...CCR,
          version: "2.1.339",
          latest,
          latestError: false,
        }),
      })
      renderMembers()
      const bob = await expand("bob")
      await within(bob).findByText(/2\.1\.339/)
      expect(calls("ccr")).toHaveLength(1)
      latest = "2.1.354"
      await tick(5_000)
      expect(calls("ccr")).toHaveLength(2)
      expect(
        await within(bob).findByTestId("cowork-admin-ccr-new-version")
      ).toBeInTheDocument()
      for (let round = 0; round < 4; round++) await tick(5_000)
      expect(calls("ccr")).toHaveLength(2)
    })

    it("一直是空的：最多再取三次", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      route({
        ccr: () => ({ ...CCR, latest: null, latestError: false }),
      })
      renderMembers()
      const bob = await expand("bob")
      await within(bob).findByText(/1\.2\.3/)
      for (let round = 0; round < 8; round++) await tick(5_000)
      expect(calls("ccr")).toHaveLength(4)
    })

    it.each([
      ["查失败的", { ...CCR, latest: null, latestError: true }],
      ["老控制面（不回 latest）", { ...CCR }],
      [
        "没装 ccr 的",
        { ...CCR, installed: false, version: null, latest: null },
      ],
    ])("%s：不自动再取", async (_what, view) => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      route({ ccr: () => view })
      renderMembers()
      await expand("bob")
      await waitFor(() => expect(calls("ccr")).toHaveLength(1))
      for (let round = 0; round < 4; round++) await tick(5_000)
      expect(calls("ccr")).toHaveLength(1)
    })
  })

  it("没装、装了已登录各显示各的", async () => {
    route({
      ccr: (args) =>
        args.name === "bob"
          ? { installed: false, loggedIn: false, enabled: false }
          : { ...CCR, loggedIn: true, enabled: true },
    })
    renderMembers()
    const bob = await expand("bob")
    expect(await within(bob).findByText(NOT_INSTALLED)).toBeInTheDocument()
    expect(within(bob).queryByText(T.adminCcrLoginHint)).toBeNull()
    // 没装：只有「安装」。#1965 不让没装就点「启用」，现在干脆不画「启用」，
    // 那句「先点安装，装好再启用」也就不要了
    expect(ccrButtons(bob)).toEqual([INSTALL])
    expect(within(bob).getByRole("button", { name: INSTALL })).toBeEnabled()
    expect(within(bob).queryByText(T.adminCcrInstallFirst)).toBeNull()
    const carol = await expand("carol")
    expect(await within(carol).findByText(LOGGED_IN)).toBeVisible()
    expect(within(carol).getByText(T.adminCcrOn)).toBeInTheDocument()
    expect(within(carol).queryByText(T.adminCcrLoginHint)).toBeNull()
    // 已经启用：只有「停用」和「更新」（#1966 只能点和当前状态相反的那个）
    expect(ccrButtons(carol)).toEqual([T.adminCcrDisable, UPDATE])
    expect(within(carol).queryByText(T.adminCcrInstallFirst)).toBeNull()
  })

  it("各状态只画现在能点的按钮", async () => {
    const states: Record<string, Partial<AdminCcr>> = {
      // 没装
      bob: { installed: false, loggedIn: false, enabled: false },
      // 装了、没启用
      carol: { ...CCR, enabled: false },
      // 装了、启用了
      alice: { ...CCR, loggedIn: true, enabled: true },
    }
    route({ ccr: (args) => states[String(args.name)] })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_INSTALLED)
    expect(ccrButtons(bob)).toEqual([INSTALL])
    const carol = await expand("carol")
    await within(carol).findByText(NOT_LOGGED_IN)
    expect(ccrButtons(carol)).toEqual([T.adminCcrEnable, UPDATE])
    const alice = await expand("alice")
    await within(alice).findByText(LOGGED_IN)
    expect(ccrButtons(alice)).toEqual([T.adminCcrDisable, UPDATE])
    // 画出来的都点得了：没有灰着的按钮
    for (const row of [bob, carol, alice]) {
      for (const button of within(ccrBlock(row)).getAllByRole("button")) {
        expect(button).toBeEnabled()
      }
    }
  })

  it("还在读 ccr 时一个按钮都不画；读不出来显示原因，只剩「安装」", async () => {
    let finish: (value: unknown) => void = () => {}
    let fail: (reason: unknown) => void = () => {}
    route({
      ccr: (args) =>
        new Promise((resolve, reject) => {
          if (args.name === "bob") finish = resolve
          else fail = reject
        }),
    })
    renderMembers()
    const bob = await expand("bob")
    expect(await within(bob).findByText(LOADING)).toBeInTheDocument()
    expect(ccrButtons(bob)).toEqual([])
    // 标题已经是「ccr」，读状态那句不再带 ccr（不念成「ccr 正在查看 ccr…」）
    expect(ccrBlock(bob).textContent).toBe(`${T.adminCcrShow}${LOADING}`)
    await act(async () => {
      finish(CCR)
    })
    expect(await within(bob).findByText(NOT_LOGGED_IN)).toBeInTheDocument()
    expect(within(bob).queryByText(LOADING)).toBeNull()

    const carol = await expand("carol")
    await within(carol).findByText(LOADING)
    await act(async () => {
      fail(failWith("busy", "ccr 状态暂时读不了"))
    })
    expect(
      await within(carol).findByText("ccr 状态暂时读不了")
    ).toBeInTheDocument()
    // 原来读不出来时「安装（或更新）」照样能点，「启用」「停用」灰着
    expect(ccrButtons(carol)).toEqual([INSTALL])
    expect(within(carol).getByRole("button", { name: INSTALL })).toBeEnabled()
  })

  it("安装带长超时，调用期间按钮禁用，完成后用返回值刷新", async () => {
    let finish: (value: unknown) => void = () => {}
    route({
      ccr: () => ({ installed: false, loggedIn: false, enabled: false }),
      ccr_install: () => new Promise((resolve) => (finish = resolve)),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_INSTALLED)
    fireEvent.click(within(bob).getByRole("button", { name: INSTALL }))
    await waitFor(() =>
      expect(within(bob).getByRole("button", { name: INSTALL })).toBeDisabled()
    )
    expect(ccrButtons(bob)).toEqual([INSTALL])
    expect(calls("ccr_install")[0][1]).toEqual({
      op: "ccr_install",
      name: "bob",
    })
    expect(calls("ccr_install")[0][2]).toEqual({
      timeoutMs: ADMIN_LONG_TIMEOUT_MS,
    })
    await act(async () => {
      finish({ ...CCR, enabled: true })
    })
    expect(await within(bob).findByText(NOT_LOGGED_IN)).toBeInTheDocument()
    expect(within(bob).getByText(T.adminCcrOn)).toBeInTheDocument()
    // 装好以后「安装」换成「更新」，旁边是「停用」
    expect(ccrButtons(bob)).toEqual([T.adminCcrDisable, UPDATE])
    expect(within(bob).getByRole("button", { name: UPDATE })).toBeEnabled()
  })

  it("「更新」和「安装」一样调 ccr_install", async () => {
    route({
      ccr: () => CCR,
      ccr_install: () => ({ ...CCR, version: "1.3.0" }),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_LOGGED_IN)
    fireEvent.click(within(bob).getByRole("button", { name: UPDATE }))
    expect(await within(bob).findByText(/1\.3\.0/)).toBeInTheDocument()
    expect(calls("ccr_install")[0][1]).toEqual({
      op: "ccr_install",
      name: "bob",
    })
    expect(calls("ccr_install")[0][2]).toEqual({
      timeoutMs: ADMIN_LONG_TIMEOUT_MS,
    })
  })

  it("启用、停用分别调 ccr_enable、ccr_disable，用默认超时", async () => {
    route({
      ccr: () => CCR,
      ccr_enable: () => ({ ...CCR, enabled: true }),
      ccr_disable: () => ({ ...CCR, enabled: false }),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(T.adminCcrOff)
    fireEvent.click(within(bob).getByRole("button", { name: T.adminCcrEnable }))
    expect(await within(bob).findByText(T.adminCcrOn)).toBeInTheDocument()
    expect(calls("ccr_enable")[0][1]).toEqual({ op: "ccr_enable", name: "bob" })
    expect(calls("ccr_enable")[0][2]).toEqual({ timeoutMs: undefined })
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrDisable })
    )
    expect(await within(bob).findByText(T.adminCcrOff)).toBeInTheDocument()
    expect(calls("ccr_disable")[0][1]).toEqual({
      op: "ccr_disable",
      name: "bob",
    })
  })

  it("安装回 installing：显示还在安装，隔一阵子调 ccr 直到装完", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let installing = false
    route({
      ccr: () =>
        installing
          ? { ...CCR, installed: false, installing: true }
          : { ...CCR, enabled: true },
      ccr_install: () => {
        installing = true
        return { ...CCR, installed: false, installing: true }
      },
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_LOGGED_IN)
    fireEvent.click(within(bob).getByRole("button", { name: UPDATE }))
    expect(
      await within(bob).findByText(T.adminCcrInstalling)
    ).toBeInTheDocument()
    // 还在安装：画着的按钮都锁住
    expect(ccrButtons(bob).length).toBeGreaterThan(0)
    for (const button of within(ccrBlock(bob)).getAllByRole("button")) {
      expect(button).toBeDisabled()
    }
    const before = calls("ccr").length
    installing = false
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CCR_INSTALL_POLL_MS + 10)
    })
    await waitFor(() => expect(calls("ccr").length).toBeGreaterThan(before))
    expect(await within(bob).findByText(NOT_LOGGED_IN)).toBeInTheDocument()
    expect(within(bob).queryByText(T.adminCcrInstalling)).toBeNull()
  })

  it("点安装后马上显示正在安装和转圈，装完说清楚已经帮他启用（#1966）", async () => {
    let finish: (value: unknown) => void = () => {}
    route({
      ccr: () => ({ installed: false, loggedIn: false, enabled: false }),
      ccr_install: () => new Promise((resolve) => (finish = resolve)),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_INSTALLED)
    fireEvent.click(within(bob).getByRole("button", { name: INSTALL }))
    const progress = await within(bob).findByRole("status")
    expect(progress).toHaveTextContent(installingNow(0))
    expect(progress.querySelector(".animate-spin")).not.toBeNull()
    await act(async () => {
      finish({ ...CCR, enabled: true })
    })
    expect(
      await within(bob).findByText(T.adminCcrInstalledEnabled)
    ).toBeInTheDocument()
    expect(within(bob).queryByText(installingNow(0))).toBeNull()
  })

  it("正在安装时每秒更新已用秒数，装完提示消失、不再计时（#2048）", async () => {
    let finish: (value: unknown) => void = () => {}
    route({
      ccr: () => ({ installed: false, loggedIn: false, enabled: false }),
      ccr_install: () => new Promise((resolve) => (finish = resolve)),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_INSTALLED)
    // 展开、读完状态以后再换假时钟，后面每一秒都由测试推进
    vi.useFakeTimers()
    fireEvent.click(within(bob).getByRole("button", { name: INSTALL }))
    expect(within(bob).getByRole("status")).toHaveTextContent(installingNow(0))
    expect(within(bob).getByRole("status")).toHaveTextContent(/\b0s so far/)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(within(bob).getByRole("status")).toHaveTextContent(installingNow(5))
    expect(within(bob).getByRole("status")).toHaveTextContent(/\b5s so far/)
    await act(async () => {
      finish({ ...CCR, enabled: true })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(
      within(bob).getByText(T.adminCcrInstalledEnabled)
    ).toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(within(bob).queryByText(/so far/)).toBeNull()
  })

  it("装完没启用时说明还没启用（#1966）", async () => {
    route({
      ccr: () => ({ installed: false, loggedIn: false, enabled: false }),
      ccr_install: () => CCR,
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_INSTALLED)
    fireEvent.click(within(bob).getByRole("button", { name: INSTALL }))
    expect(
      await within(bob).findByText(T.adminCcrInstalledNotEnabled)
    ).toBeInTheDocument()
    // 那句里叫人点的「启用 ccr」现在就在旁边
    expect(ccrButtons(bob)).toEqual([T.adminCcrEnable, UPDATE])
    expect(within(bob).queryByText(T.adminCcrInstalledEnabled)).toBeNull()
  })

  it("轮询装没装完时出错，不说「装好了」（#1966）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let polling = false
    route({
      ccr: () => {
        if (polling) return failWith("busy", "看不了状态")
        return CCR
      },
      ccr_install: () => {
        polling = true
        return { ...CCR, installing: true }
      },
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_LOGGED_IN)
    fireEvent.click(within(bob).getByRole("button", { name: UPDATE }))
    expect(
      await within(bob).findByText(T.adminCcrInstalling)
    ).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CCR_INSTALL_POLL_MS + 10)
    })
    expect(await within(bob).findByText("看不了状态")).toBeInTheDocument()
    expect(within(bob).queryByText(T.adminCcrInstalling)).toBeNull()
    expect(within(bob).queryByText(T.adminCcrInstalledEnabled)).toBeNull()
    expect(within(bob).queryByText(T.adminCcrInstalledNotEnabled)).toBeNull()
  })

  it("启用、停用跟着当前状态，只画有意义的那个（#1966）", async () => {
    route({
      ccr: () => CCR,
      ccr_enable: () => ({ ...CCR, enabled: true }),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(T.adminCcrOff)
    expect(
      within(bob).getByRole("button", { name: T.adminCcrEnable })
    ).toBeEnabled()
    expect(
      within(bob).queryByRole("button", { name: T.adminCcrDisable })
    ).toBeNull()
    fireEvent.click(within(bob).getByRole("button", { name: T.adminCcrEnable }))
    await within(bob).findByText(T.adminCcrOn)
    expect(
      within(bob).queryByRole("button", { name: T.adminCcrEnable })
    ).toBeNull()
    expect(
      within(bob).getByRole("button", { name: T.adminCcrDisable })
    ).toBeEnabled()
  })

  it("busy 显示服务端的 message", async () => {
    route({
      ccr: () => CCR,
      ccr_enable: () => failWith("busy", "正在安装，稍后再试"),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(T.adminCcrOff)
    fireEvent.click(within(bob).getByRole("button", { name: T.adminCcrEnable }))
    expect(
      await within(bob).findByText("正在安装，稍后再试")
    ).toBeInTheDocument()
  })
})

describe("用管理员的 ccr 给员工登录（#2071）", () => {
  async function expand(name: string) {
    const row = await rowOf(name)
    fireEvent.click(within(row).getByRole("button", { name: T.adminCcrShow }))
    return row
  }

  const BY_ADMIN = { by: "admin", email: "boss@example.test", admin: "alice" }

  function newButtons(row: HTMLElement) {
    return [T.adminCcrBindMine, T.adminCcrUnbind, T.adminCcrRelogin].map(
      (name) => within(row).queryByRole("button", { name })
    )
  }

  it("服务器不回新字段：没有绑定行、没有新按钮，照旧提示进终端登录", async () => {
    route({ ccr: () => CCR })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_LOGGED_IN)
    expect(newButtons(bob)).toEqual([null, null, null])
    expect(within(bob).queryByText(/boss@example\.test/)).toBeNull()
    expect(within(bob).getByText(T.adminCcrLoginHint)).toBeInTheDocument()
  })

  it("能绑、还没绑：只有「用我的 ccr」", async () => {
    route({ ccr: () => ({ ...CCR, binding: null, bindable: true }) })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_LOGGED_IN)
    const [bind, unbind, relogin] = newButtons(bob)
    expect(bind).not.toBeNull()
    expect(bind).not.toBeDisabled()
    expect(unbind).toBeNull()
    expect(relogin).toBeNull()
  })

  it("员工自己绑的：显示邮箱（自己的账户），有收回和重新写入，没有登录提示", async () => {
    route({
      ccr: () => ({
        ...CCR,
        loggedIn: true,
        binding: { by: "self", email: "bob@example.test", admin: null },
        bindable: true,
      }),
    })
    renderMembers()
    const bob = await expand("bob")
    expect(
      await within(bob).findByText(
        en.CoworkTeam.adminCcrBindingSelf.replace("{email}", "bob@example.test")
      )
    ).toBeInTheDocument()
    const [bind, unbind, relogin] = newButtons(bob)
    expect(bind).toBeNull()
    expect(unbind).not.toBeNull()
    expect(relogin).not.toBeNull()
    expect(within(bob).queryByText(T.adminCcrLoginHint)).toBeNull()
  })

  it("已绑定但没登录上：也不再提示进终端登录", async () => {
    route({ ccr: () => ({ ...CCR, binding: BY_ADMIN, bindable: false }) })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_LOGGED_IN)
    expect(
      within(bob).getByText(
        en.CoworkTeam.adminCcrBindingAdmin.replace("{admin}", "alice")
      )
    ).toBeInTheDocument()
    expect(within(bob).queryByText(T.adminCcrLoginHint)).toBeNull()
    // 不能绑也照样能收回、重新写入
    const [bind, unbind, relogin] = newButtons(bob)
    expect(bind).toBeNull()
    expect(unbind).not.toBeNull()
    expect(relogin).not.toBeNull()
  })

  it("点「用我的 ccr」：长超时，等待时转圈、所有按钮锁住，回来显示管理员的账户", async () => {
    let finish: (value: unknown) => void = () => {}
    route({
      ccr: () => ({ ...CCR, binding: null, bindable: true }),
      ccr_bind_mine: () => new Promise((resolve) => (finish = resolve)),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_LOGGED_IN)
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrBindMine })
    )
    const progress = await within(bob).findByRole("status")
    expect(progress).toHaveTextContent(T.adminCcrBindWorking)
    expect(progress.querySelector(".animate-spin")).not.toBeNull()
    expect(ccrButtons(bob)).toEqual([
      T.adminCcrEnable,
      UPDATE,
      T.adminCcrBindMine,
    ])
    for (const button of within(ccrBlock(bob)).getAllByRole("button")) {
      expect(button).toBeDisabled()
    }
    expect(calls("ccr_bind_mine")[0][1]).toEqual({
      op: "ccr_bind_mine",
      name: "bob",
    })
    expect(calls("ccr_bind_mine")[0][2]).toEqual({
      timeoutMs: ADMIN_LONG_TIMEOUT_MS,
    })
    await act(async () => {
      finish({
        ...CCR,
        loggedIn: true,
        enabled: true,
        binding: BY_ADMIN,
        bindable: true,
      })
    })
    expect(
      await within(bob).findByText(
        en.CoworkTeam.adminCcrBindingAdmin.replace("{admin}", "alice")
      )
    ).toBeInTheDocument()
    expect(within(bob).queryByText(T.adminCcrBindWorking)).toBeNull()
    expect(
      within(bob).getByRole("button", { name: T.adminCcrUnbind })
    ).not.toBeDisabled()
  })

  it("「收回」先确认：取消不调，确认后调 ccr_unbind", async () => {
    route({
      ccr: () => ({
        ...CCR,
        loggedIn: true,
        binding: BY_ADMIN,
        bindable: true,
      }),
      ccr_unbind: () => ({ ...CCR, binding: null, bindable: true }),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(LOGGED_IN)
    fireEvent.click(within(bob).getByRole("button", { name: T.adminCcrUnbind }))
    let dialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(dialog).getByRole("button", { name: T.adminCancel }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(calls("ccr_unbind")).toHaveLength(0)

    fireEvent.click(within(bob).getByRole("button", { name: T.adminCcrUnbind }))
    dialog = await screen.findByRole("alertdialog")
    fireEvent.click(
      within(dialog).getByRole("button", { name: T.adminConfirm })
    )
    expect(
      await within(bob).findByRole("button", { name: T.adminCcrBindMine })
    ).toBeInTheDocument()
    expect(calls("ccr_unbind")[0][1]).toEqual({ op: "ccr_unbind", name: "bob" })
    expect(calls("ccr_unbind")[0][2]).toEqual({
      timeoutMs: ADMIN_LONG_TIMEOUT_MS,
    })
    expect(
      within(bob).queryByRole("button", { name: T.adminCcrUnbind })
    ).toBeNull()
  })

  it("「重新写入登录」调 ccr_relogin，出错显示服务端的 message", async () => {
    route({
      ccr: () => ({ ...CCR, binding: BY_ADMIN, bindable: true }),
      ccr_relogin: () => failWith("relay", "中继暂时连不上"),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(NOT_LOGGED_IN)
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrRelogin })
    )
    expect(await within(bob).findByText("中继暂时连不上")).toBeInTheDocument()
    expect(calls("ccr_relogin")[0][1]).toEqual({
      op: "ccr_relogin",
      name: "bob",
    })
    expect(calls("ccr_relogin")[0][2]).toEqual({
      timeoutMs: ADMIN_LONG_TIMEOUT_MS,
    })
    expect(
      within(bob).getByRole("button", { name: T.adminCcrRelogin })
    ).not.toBeDisabled()
  })
})

describe("登录过期、没权限、服务器太老（#1882 完成标准 8）", () => {
  it("signedOut：显示重新登录的提示和门户链接，不白屏", async () => {
    route({ users: () => ({ signedOut: true }) })
    renderMembers()
    expect(await screen.findByText(T.adminSignedOut)).toBeInTheDocument()
    expect(
      screen.getByRole("link", { name: T.adminOpenPortal })
    ).toHaveAttribute("href", PORTAL)
  })

  it("signedOut 没有门户地址时只显示提示", async () => {
    route({ users: () => ({ signedOut: true }) })
    renderMembers(null)
    expect(await screen.findByText(T.adminSignedOut)).toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("操作时登录过期也提示", async () => {
    route({ user_disable: () => ({ signedOut: true }) })
    renderMembers()
    const bob = await rowOf("bob")
    fireEvent.click(within(bob).getByRole("button", { name: T.adminDisable }))
    await confirmDialog()
    expect(await screen.findByText(T.adminSignedOut)).toBeInTheDocument()
  })

  it("forbidden：显示「你没有这个权限」", async () => {
    route({ users: () => failWith("forbidden", "服务端的原文") })
    renderMembers()
    expect(await screen.findByText(T.adminForbidden)).toBeInTheDocument()
  })

  it("not_implemented：显示服务器还不支持", async () => {
    route({ users: () => failWith("not_implemented") })
    renderMembers()
    expect(await screen.findByText(T.adminNotImplemented)).toBeInTheDocument()
  })
})

describe("替员工配 AI 账户、从同事复制（抢先版 7b）", () => {
  const tool = (kind: string, label: string) => ({
    kind,
    label,
    current: null,
    oauth: { supported: kind !== "grok", loggedIn: false },
    accounts: [],
  })
  const view = (name: string) => ({
    name,
    tools: [
      tool("claude", "Claude Code"),
      tool("codex", "Codex"),
      tool("grok", "Grok"),
    ],
    clis: { claude: "2.1.0", codex: "0.1.0", grok: "1.0.0" },
    managedEnv: null,
  })

  function renderWithAi() {
    return render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TeamAdminMembers me="alice" portalUrl={PORTAL} aiAccounts />
      </NextIntlClientProvider>
    )
  }

  async function expandAi(name: string) {
    const row = await rowOf(name)
    fireEvent.click(
      within(row).getByRole("button", { name: ct("adminAiShow") })
    )
    return row
  }

  it("展开一行：他的 AI 账户（带名字走 cowork_admin）在 ccr 上面", async () => {
    route({
      ai_accounts: (args) => view(String(args.name)),
      ccr: () => CCR,
    })
    renderWithAi()
    const bob = await expandAi("bob")
    expect(
      await within(bob).findByRole("button", {
        name: `Claude Code · ${ct("aiAccNone")}`,
      })
    ).toBeInTheDocument()
    expect(calls("ai_accounts")[0][1]).toEqual({
      op: "ai_accounts",
      name: "bob",
    })
    expect(await within(bob).findByText(NOT_LOGGED_IN)).toBeInTheDocument()
  })

  it("员工走 ccr：按钮写「Claude Code · ccr」，点开没有「命令行还没登录」；别家照旧", async () => {
    route({
      ai_accounts: (args) => view(String(args.name)),
      ccr: () => ({ ...CCR, loggedIn: true, enabled: true }),
    })
    renderWithAi()
    const bob = await expandAi("bob")
    const claude = await within(bob).findByRole("button", {
      name: "Claude Code · ccr",
    })
    expect(
      within(bob).getByRole("button", {
        name: `Codex · ${ct("aiAccNone")}`,
      })
    ).toBeInTheDocument()

    fireEvent.click(claude)
    await within(bob).findByTestId("cowork-ai-accounts-claude")
    expect(within(bob).queryByText(ct("aiAccOauthOut"))).toBeNull()

    fireEvent.click(
      within(bob).getByRole("button", { name: `Codex · ${ct("aiAccNone")}` })
    )
    await within(bob).findByTestId("cowork-ai-accounts-codex")
    expect(within(bob).getByText(ct("aiAccOauthOut"))).toBeInTheDocument()
  })

  it.each([
    ["没启用 ccr", CCR],
    ["启用了但没登录", { ...CCR, enabled: true }],
    [
      "启用了但没装",
      { ...CCR, installed: false, enabled: true, loggedIn: true },
    ],
  ])("员工%s：照旧写「未设置」，点开照旧说官方命令行没登录", async (_, ccr) => {
    route({
      ai_accounts: (args) => view(String(args.name)),
      ccr: () => ccr,
    })
    renderWithAi()
    const bob = await expandAi("bob")
    await waitFor(() => expect(calls("ccr")).toHaveLength(1))
    fireEvent.click(
      await within(bob).findByRole("button", {
        name: `Claude Code · ${ct("aiAccNone")}`,
      })
    )
    await within(bob).findByTestId("cowork-ai-accounts-claude")
    expect(within(bob).getByText(ct("aiAccOauthOut"))).toBeInTheDocument()
    expect(within(bob).queryByRole("button", { name: /· ccr$/ })).toBeNull()
  })

  it("展开后理成两块：上面「AI 账户」带「从同事复制…」，下面「ccr」，字号 13 像素", async () => {
    route({
      ai_accounts: (args) => view(String(args.name)),
      ccr: () => ({ installed: false, loggedIn: false, enabled: false }),
    })
    renderWithAi()
    const bob = await expandAi("bob")
    const ai = within(bob).getByRole("group", { name: ct("aiAccTitle") })
    const ccr = ccrBlock(bob)
    expect(
      ai.compareDocumentPosition(ccr) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    const panel = within(ai).getByTestId("cowork-ai-accounts")
    expect(
      within(ai).getByRole("button", { name: ct("adminAiCopyFromOpen") })
    ).toBeInTheDocument()
    expect(await within(ccr).findByText(NOT_INSTALLED)).toBeInTheDocument()
    expect(ccrButtons(bob)).toEqual([INSTALL])
    expect(within(ai).queryByRole("button", { name: INSTALL })).toBeNull()
    // 两块放在同一个 13 像素的容器里；自己画的字（AI 账户条是别的组件，不算）
    // 不再单独写成 12 像素
    expect(ai.parentElement).toBe(ccr.parentElement)
    expect(ccr.parentElement).toHaveClass("text-[13px]")
    const small = [ai, ccr].flatMap((block) =>
      Array.from(block.querySelectorAll(".text-xs")).filter(
        (el) => !panel.contains(el)
      )
    )
    expect(small).toEqual([])
  })

  it("从同事复制：点「从同事复制…」才出下拉，只列在用的其他人；选了人才有「复制」；先确认，确认后长超时复制，面板重新读", async () => {
    route({
      ai_accounts: (args) => view(String(args.name)),
      ai_account_copy: (args) => view(String(args.name)),
      ccr: () => CCR,
    })
    renderWithAi()
    const bob = await expandAi("bob")
    const ai = within(bob).getByRole("group", { name: ct("aiAccTitle") })
    const open = within(ai).getByRole("button", {
      name: ct("adminAiCopyFromOpen"),
    })
    expect(within(ai).queryByLabelText(ct("adminAiCopyFrom"))).toBeNull()
    expect(
      within(ai).queryByRole("button", { name: ct("adminAiCopy") })
    ).toBeNull()
    fireEvent.click(open)
    expect(open).toHaveAttribute("aria-expanded", "true")
    const select = within(ai).getByLabelText(ct("adminAiCopyFrom"))
    // 自己（bob）和停用的 carol 不在里面
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => (o as HTMLOptionElement).value)
    ).toEqual(["", "alice"])
    // 还没选人：没有灰着的「复制」
    expect(
      within(ai).queryByRole("button", { name: ct("adminAiCopy") })
    ).toBeNull()
    fireEvent.change(select, { target: { value: "alice" } })
    const copyButton = within(ai).getByRole("button", {
      name: ct("adminAiCopy"),
    })
    expect(copyButton).toBeEnabled()
    fireEvent.click(copyButton)
    const dialog = await screen.findByRole("alertdialog")
    expect(
      within(dialog).getByText(
        ct("adminAiCopyConfirmTitle", { name: "bob", from: "alice" })
      )
    ).toBeInTheDocument()
    expect(calls("ai_account_copy")).toHaveLength(0)
    await confirmDialog()
    expect(
      await within(ai).findByText(ct("adminAiCopied", { from: "alice" }))
    ).toBeInTheDocument()
    expect(calls("ai_account_copy")[0][1]).toEqual({
      op: "ai_account_copy",
      name: "bob",
      from: "alice",
    })
    expect(calls("ai_account_copy")[0][2]).toEqual({
      timeoutMs: ADMIN_LONG_TIMEOUT_MS,
    })
    await waitFor(() => expect(calls("ai_accounts")).toHaveLength(2))
    // 复制完收起下拉
    expect(within(ai).queryByLabelText(ct("adminAiCopyFrom"))).toBeNull()
    expect(open).toHaveAttribute("aria-expanded", "false")
  })

  it("从同事复制成功后焦点回到「从同事复制…」，不掉到页面顶上", async () => {
    let finish: (value: unknown) => void = () => {}
    route({
      ai_accounts: (args) => view(String(args.name)),
      ai_account_copy: () => new Promise((resolve) => (finish = resolve)),
      ccr: () => CCR,
    })
    renderWithAi()
    const bob = await expandAi("bob")
    const ai = within(bob).getByRole("group", { name: ct("aiAccTitle") })
    const open = within(ai).getByRole("button", {
      name: ct("adminAiCopyFromOpen"),
    })
    fireEvent.click(open)
    fireEvent.change(within(ai).getByLabelText(ct("adminAiCopyFrom")), {
      target: { value: "alice" },
    })
    // 键盘用户：焦点在「复制」上按下去
    const copyButton = within(ai).getByRole("button", {
      name: ct("adminAiCopy"),
    })
    copyButton.focus()
    fireEvent.click(copyButton)
    await confirmDialog()
    await waitFor(() => expect(calls("ai_account_copy")).toHaveLength(1))
    await act(async () => {
      finish(view("bob"))
    })
    expect(
      await within(ai).findByText(ct("adminAiCopied", { from: "alice" }))
    ).toBeInTheDocument()
    // 「复制」随下拉一起收掉了，焦点交给还在的那个按钮
    expect(copyButton).not.toBeInTheDocument()
    await waitFor(() => expect(open).toHaveFocus())
  })

  it("收起下拉时清掉上次复制的报错", async () => {
    route({
      ai_accounts: (args) => view(String(args.name)),
      ai_account_copy: () => failWith("not_found", "员工 alice 不存在"),
      ccr: () => CCR,
    })
    renderWithAi()
    const bob = await expandAi("bob")
    const ai = within(bob).getByRole("group", { name: ct("aiAccTitle") })
    const open = within(ai).getByRole("button", {
      name: ct("adminAiCopyFromOpen"),
    })
    fireEvent.click(open)
    fireEvent.change(within(ai).getByLabelText(ct("adminAiCopyFrom")), {
      target: { value: "alice" },
    })
    fireEvent.click(within(ai).getByRole("button", { name: ct("adminAiCopy") }))
    await confirmDialog()
    expect(await within(ai).findByText("员工 alice 不存在")).toBeInTheDocument()
    fireEvent.click(open)
    expect(within(ai).queryByText("员工 alice 不存在")).toBeNull()
    expect(within(ai).queryByRole("alert")).toBeNull()
    // 再打开也不带着旧报错
    fireEvent.click(open)
    expect(within(ai).queryByText("员工 alice 不存在")).toBeNull()
  })

  it("从同事复制：取消确认不调；再点一次「从同事复制…」收起，不调", async () => {
    route({
      ai_accounts: (args) => view(String(args.name)),
      ccr: () => CCR,
    })
    renderWithAi()
    const bob = await expandAi("bob")
    const ai = within(bob).getByRole("group", { name: ct("aiAccTitle") })
    const open = within(ai).getByRole("button", {
      name: ct("adminAiCopyFromOpen"),
    })
    fireEvent.click(open)
    fireEvent.change(within(ai).getByLabelText(ct("adminAiCopyFrom")), {
      target: { value: "alice" },
    })
    fireEvent.click(within(ai).getByRole("button", { name: ct("adminAiCopy") }))
    const dialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(dialog).getByRole("button", { name: T.adminCancel }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    fireEvent.click(open)
    expect(within(ai).queryByLabelText(ct("adminAiCopyFrom"))).toBeNull()
    expect(
      within(ai).queryByRole("button", { name: ct("adminAiCopy") })
    ).toBeNull()
    // 再打开从「—」开始
    fireEvent.click(open)
    expect(within(ai).getByLabelText(ct("adminAiCopyFrom"))).toHaveValue("")
    expect(calls("ai_account_copy")).toHaveLength(0)
  })

  it("复制失败显示服务端的话（含收口后的固定句），下拉留着好重试", async () => {
    const fixed = "AI 账户操作出错了，详细原因请门户管理员看服务器日志"
    let failure = failWith("not_found", "员工 alice 不存在")
    route({
      ai_accounts: (args) => view(String(args.name)),
      ai_account_copy: () => failure,
      ccr: () => CCR,
    })
    renderWithAi()
    const bob = await expandAi("bob")
    const ai = within(bob).getByRole("group", { name: ct("aiAccTitle") })
    fireEvent.click(
      within(ai).getByRole("button", { name: ct("adminAiCopyFromOpen") })
    )
    fireEvent.change(within(ai).getByLabelText(ct("adminAiCopyFrom")), {
      target: { value: "alice" },
    })
    fireEvent.click(within(ai).getByRole("button", { name: ct("adminAiCopy") }))
    await confirmDialog()
    expect(await within(ai).findByText("员工 alice 不存在")).toBeInTheDocument()
    expect(within(ai).getByLabelText(ct("adminAiCopyFrom"))).toHaveValue(
      "alice"
    )
    failure = failWith("external", fixed)
    fireEvent.click(within(ai).getByRole("button", { name: ct("adminAiCopy") }))
    await confirmDialog()
    expect(await within(ai).findByText(fixed)).toBeInTheDocument()
    expect(calls("ai_account_copy")).toHaveLength(2)
  })

  it("控制面没有这个能力：照旧只有 ccr，不调 ai_accounts", async () => {
    route({ ccr: () => CCR })
    renderMembers()
    const bob = await rowOf("bob")
    expect(
      within(bob).queryByRole("button", { name: ct("adminAiShow") })
    ).toBeNull()
    fireEvent.click(within(bob).getByRole("button", { name: T.adminCcrShow }))
    await within(bob).findByText(NOT_LOGGED_IN)
    expect(calls("ai_accounts")).toHaveLength(0)
    expect(
      within(bob).queryByRole("group", { name: ct("aiAccTitle") })
    ).toBeNull()
    expect(ccrButtons(bob)).toEqual([T.adminCcrEnable, UPDATE])
  })
})
