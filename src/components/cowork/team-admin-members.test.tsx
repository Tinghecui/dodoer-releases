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
import { CCR_INSTALL_POLL_MS, TeamAdminMembers } from "./team-admin-members"

// 账户、组、门户地址、密码全是编的。
const T = en.CoworkTeam
const installingNow = (seconds: number) =>
  T.adminCcrInstallingNow.replace("{seconds}", String(seconds))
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

// 服务端回的样子：平时不带 installing
const CCR: Omit<AdminCcr, "installing" | "binding" | "bindable"> = {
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

  describe("重置前要再输一次自己的登录密码（#3421）", () => {
    const usersWith = (twoFactor: boolean) => () => ({
      users: USERS,
      confirm: { twoFactor },
    })

    async function openReset() {
      const bob = await rowOf("bob")
      fireEvent.click(
        within(bob).getByRole("button", { name: T.adminResetPassword })
      )
      return screen.findByRole("alertdialog")
    }

    it("确认框里有密码框，空着不能确认；输入后带上密码重置，显示新密码", async () => {
      route({
        users: usersWith(false),
        user_reset_password: () => ({
          name: "bob",
          initialPassword: "假的新密码-己庚",
        }),
      })
      renderMembers()
      const dialog = await openReset()
      const password = within(dialog).getByLabelText(T.adminResetSelfPassword)
      expect(password).toHaveAttribute("type", "password")
      expect(within(dialog).queryByLabelText(T.adminResetSelfCode)).toBeNull()
      const ok = within(dialog).getByRole("button", { name: T.adminConfirm })
      expect(ok).toBeDisabled()
      fireEvent.change(password, { target: { value: "假的自己密码" } })
      fireEvent.click(ok)
      expect(await screen.findByText("假的新密码-己庚")).toBeInTheDocument()
      expect(screen.getByText(T.adminPasswordOnce)).toBeInTheDocument()
      expect(calls("user_reset_password")[0][1]).toEqual({
        op: "user_reset_password",
        name: "bob",
        password: "假的自己密码",
      })
      expect(screen.queryByRole("alertdialog")).toBeNull()
    })

    it("开着两步验证的一起输验证码", async () => {
      route({
        users: usersWith(true),
        user_reset_password: () => ({ name: "bob", initialPassword: "新-1" }),
      })
      renderMembers()
      const dialog = await openReset()
      fireEvent.change(
        within(dialog).getByLabelText(T.adminResetSelfPassword),
        { target: { value: "假的自己密码" } }
      )
      const ok = within(dialog).getByRole("button", { name: T.adminConfirm })
      expect(ok).toBeDisabled()
      fireEvent.change(within(dialog).getByLabelText(T.adminResetSelfCode), {
        target: { value: "654321" },
      })
      fireEvent.click(ok)
      expect(await screen.findByText("新-1")).toBeInTheDocument()
      expect(calls("user_reset_password")[0][1]).toEqual({
        op: "user_reset_password",
        name: "bob",
        password: "假的自己密码",
        code: "654321",
      })
    })

    it("服务端要验证码时补出验证码框，密码留着，带上验证码再重置", async () => {
      let n = 0
      route({
        users: usersWith(false),
        user_reset_password: () =>
          ++n === 1
            ? failWith("second_factor_required", "还要输入验证码")
            : { name: "bob", initialPassword: "新-2" },
      })
      renderMembers()
      const dialog = await openReset()
      fireEvent.change(
        within(dialog).getByLabelText(T.adminResetSelfPassword),
        { target: { value: "假的自己密码" } }
      )
      fireEvent.click(
        within(dialog).getByRole("button", { name: T.adminConfirm })
      )
      const code = await within(dialog).findByLabelText(T.adminResetSelfCode)
      expect(within(dialog).getByText(T.adminResetNeedCode)).toBeInTheDocument()
      expect(
        within(dialog).getByLabelText(T.adminResetSelfPassword)
      ).toHaveValue("假的自己密码")
      fireEvent.change(code, { target: { value: "112233" } })
      fireEvent.click(
        within(dialog).getByRole("button", { name: T.adminConfirm })
      )
      expect(await screen.findByText("新-2")).toBeInTheDocument()
      expect(calls("user_reset_password")[1][1]).toEqual({
        op: "user_reset_password",
        name: "bob",
        password: "假的自己密码",
        code: "112233",
      })
    })

    it("密码不对在框里用界面语言提示，没有重置", async () => {
      route({
        users: usersWith(false),
        user_reset_password: () => failWith("bad_password", "登录密码不对"),
      })
      renderMembers()
      const dialog = await openReset()
      const password = within(dialog).getByLabelText(T.adminResetSelfPassword)
      fireEvent.change(password, { target: { value: "错的" } })
      fireEvent.click(
        within(dialog).getByRole("button", { name: T.adminConfirm })
      )
      expect(
        await within(dialog).findByText(T.adminResetBadPassword)
      ).toBeInTheDocument()
      expect(within(dialog).queryByText("登录密码不对")).toBeNull()
      expect(password).toHaveValue("")
      expect(screen.queryByText(T.adminPasswordOnce)).toBeNull()
    })

    it("锁住时照服务端原话", async () => {
      route({
        users: usersWith(false),
        user_reset_password: () =>
          failWith("locked", "错太多次，15 分钟后再试"),
      })
      renderMembers()
      const dialog = await openReset()
      fireEvent.change(
        within(dialog).getByLabelText(T.adminResetSelfPassword),
        { target: { value: "假的自己密码" } }
      )
      fireEvent.click(
        within(dialog).getByRole("button", { name: T.adminConfirm })
      )
      expect(
        await within(dialog).findByText("错太多次，15 分钟后再试")
      ).toBeInTheDocument()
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
    expect(
      await within(bob).findByText(T.adminCcrNotLoggedIn)
    ).toBeInTheDocument()
    expect(calls("ccr")[0][1]).toEqual({ op: "ccr", name: "bob" })
    expect(within(bob).getByText(/1\.2\.3/)).toBeInTheDocument()
    expect(within(bob).getByText(T.adminCcrOff)).toBeInTheDocument()
    expect(within(bob).getByText(T.adminCcrLoginHint)).toBeInTheDocument()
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
    expect(
      await within(bob).findByText(T.adminCcrNotInstalled)
    ).toBeInTheDocument()
    expect(within(bob).queryByText(T.adminCcrLoginHint)).toBeNull()
    // 没装时「启用」点不了，旁边写先安装（#1965）
    expect(
      within(bob).getByRole("button", { name: T.adminCcrEnable })
    ).toBeDisabled()
    expect(within(bob).getByText(T.adminCcrInstallFirst)).toBeInTheDocument()
    expect(
      within(bob).getByRole("button", { name: T.adminCcrInstall })
    ).not.toBeDisabled()
    const carol = await expand("carol")
    expect(await within(carol).findByText(T.adminCcrLoggedIn)).toBeVisible()
    expect(within(carol).getByText(T.adminCcrOn)).toBeInTheDocument()
    expect(within(carol).queryByText(T.adminCcrLoginHint)).toBeNull()
    // 已经启用：「启用」点不了（#1966），也不写先安装
    expect(
      within(carol).getByRole("button", { name: T.adminCcrEnable })
    ).toBeDisabled()
    expect(within(carol).queryByText(T.adminCcrInstallFirst)).toBeNull()
  })

  it("安装带长超时，调用期间按钮禁用，完成后用返回值刷新", async () => {
    let finish: (value: unknown) => void = () => {}
    route({
      ccr: () => ({ installed: false, loggedIn: false, enabled: false }),
      ccr_install: () => new Promise((resolve) => (finish = resolve)),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(T.adminCcrNotInstalled)
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrInstall })
    )
    await waitFor(() =>
      expect(
        within(bob).getByRole("button", { name: T.adminCcrInstall })
      ).toBeDisabled()
    )
    expect(
      within(bob).getByRole("button", { name: T.adminCcrEnable })
    ).toBeDisabled()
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
    expect(
      await within(bob).findByText(T.adminCcrNotLoggedIn)
    ).toBeInTheDocument()
    expect(within(bob).getByText(T.adminCcrOn)).toBeInTheDocument()
    expect(
      within(bob).getByRole("button", { name: T.adminCcrInstall })
    ).not.toBeDisabled()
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
    await within(bob).findByText(T.adminCcrNotLoggedIn)
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrInstall })
    )
    expect(
      await within(bob).findByText(T.adminCcrInstalling)
    ).toBeInTheDocument()
    expect(
      within(bob).getByRole("button", { name: T.adminCcrEnable })
    ).toBeDisabled()
    const before = calls("ccr").length
    installing = false
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CCR_INSTALL_POLL_MS + 10)
    })
    await waitFor(() => expect(calls("ccr").length).toBeGreaterThan(before))
    expect(
      await within(bob).findByText(T.adminCcrNotLoggedIn)
    ).toBeInTheDocument()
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
    await within(bob).findByText(T.adminCcrNotInstalled)
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrInstall })
    )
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
    await within(bob).findByText(T.adminCcrNotInstalled)
    // 展开、读完状态以后再换假时钟，后面每一秒都由测试推进
    vi.useFakeTimers()
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrInstall })
    )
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
    await within(bob).findByText(T.adminCcrNotInstalled)
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrInstall })
    )
    expect(
      await within(bob).findByText(T.adminCcrInstalledNotEnabled)
    ).toBeInTheDocument()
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
    await within(bob).findByText(T.adminCcrNotLoggedIn)
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrInstall })
    )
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

  it("启用、停用跟着当前状态，只能点有意义的那个（#1966）", async () => {
    route({
      ccr: () => CCR,
      ccr_enable: () => ({ ...CCR, enabled: true }),
    })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(T.adminCcrOff)
    expect(
      within(bob).getByRole("button", { name: T.adminCcrEnable })
    ).not.toBeDisabled()
    expect(
      within(bob).getByRole("button", { name: T.adminCcrDisable })
    ).toBeDisabled()
    fireEvent.click(within(bob).getByRole("button", { name: T.adminCcrEnable }))
    await within(bob).findByText(T.adminCcrOn)
    expect(
      within(bob).getByRole("button", { name: T.adminCcrEnable })
    ).toBeDisabled()
    expect(
      within(bob).getByRole("button", { name: T.adminCcrDisable })
    ).not.toBeDisabled()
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
    await within(bob).findByText(T.adminCcrNotLoggedIn)
    expect(newButtons(bob)).toEqual([null, null, null])
    expect(within(bob).queryByText(/boss@example\.test/)).toBeNull()
    expect(within(bob).getByText(T.adminCcrLoginHint)).toBeInTheDocument()
  })

  it("能绑、还没绑：只有「用我的 ccr」", async () => {
    route({ ccr: () => ({ ...CCR, binding: null, bindable: true }) })
    renderMembers()
    const bob = await expand("bob")
    await within(bob).findByText(T.adminCcrNotLoggedIn)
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
    await within(bob).findByText(T.adminCcrNotLoggedIn)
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
    await within(bob).findByText(T.adminCcrNotLoggedIn)
    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminCcrBindMine })
    )
    const progress = await within(bob).findByRole("status")
    expect(progress).toHaveTextContent(T.adminCcrBindWorking)
    expect(progress.querySelector(".animate-spin")).not.toBeNull()
    for (const name of [
      T.adminCcrBindMine,
      T.adminCcrInstall,
      T.adminCcrEnable,
    ]) {
      expect(within(bob).getByRole("button", { name })).toBeDisabled()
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
    await within(bob).findByText(T.adminCcrLoggedIn)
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
    await within(bob).findByText(T.adminCcrNotLoggedIn)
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
