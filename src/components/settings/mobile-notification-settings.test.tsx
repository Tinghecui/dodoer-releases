// 「设置 → 通用 → 手机通知」（#2244）：壳的推送接口和控制面的 cowork_notify
// 都用 mock 代替。
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { ShellPushState } from "@/lib/cowork/shell-push"
import type { CoworkNotifyStatus } from "@/lib/cowork/notify"

const m = vi.hoisted(() => ({
  hasShellPush: vi.fn(() => true),
  pushStatus: vi.fn(),
  pushEnable: vi.fn(),
  status: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  setHide: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn() },
}))

vi.mock("@/lib/cowork/shell-push", () => ({
  hasShellPush: () => m.hasShellPush(),
  shellPushStatus: () => m.pushStatus(),
  shellPushEnable: () => m.pushEnable(),
}))
vi.mock("@/lib/cowork/notify", () => ({
  notifyStatus: (...a: unknown[]) => m.status(...a),
  notifyRegister: (...a: unknown[]) => m.register(...a),
  notifyUnregister: (...a: unknown[]) => m.unregister(...a),
  notifySetHideContent: (...a: unknown[]) => m.setHide(...a),
}))
vi.mock("sonner", () => ({ toast: m.toast }))

import { MobileNotificationSettingsSection } from "./mobile-notification-settings"

const text = enMessages.MobileNotificationSettings

const granted: ShellPushState = {
  permission: "granted",
  token: "tok-1",
  env: "production",
}
const undetermined: ShellPushState = {
  permission: "undetermined",
  token: null,
  env: "production",
}
const off: CoworkNotifyStatus = {
  available: true,
  enabled: false,
  tokenCurrent: false,
  hideContent: false,
}

function renderSection() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MobileNotificationSettingsSection />
    </NextIntlClientProvider>
  )
}

function master() {
  return screen.getByRole("switch", { name: text.title })
}
function hide() {
  return screen.getByRole("switch", { name: text.hideContent })
}

beforeEach(() => {
  vi.clearAllMocks()
  m.hasShellPush.mockReturnValue(true)
  m.pushStatus.mockResolvedValue(undetermined)
  m.status.mockResolvedValue(off)
  m.register.mockResolvedValue(undefined)
  m.unregister.mockResolvedValue(undefined)
  m.setHide.mockResolvedValue(undefined)
})

describe("MobileNotificationSettingsSection", () => {
  it("壳没有推送标记时整节不渲染，也不发请求", () => {
    m.hasShellPush.mockReturnValue(false)
    const { container } = renderSection()
    expect(container).toBeEmptyDOMElement()
    expect(m.pushStatus).not.toHaveBeenCalled()
    expect(m.status).not.toHaveBeenCalled()
  })

  it("说明写明哪些时候会收到通知、每台服务器要各开一次", async () => {
    renderSection()
    expect(await screen.findByText(text.description)).toBeInTheDocument()
    expect(text.description).toMatch(/finish/i)
    expect(text.description).toMatch(/each server/i)
    await waitFor(() => expect(master()).toBeEnabled())
  })

  it.each([
    [
      "status 失败（404、网络错）",
      () => m.status.mockRejectedValue({ status: 404 }),
    ],
    [
      "available 为 false",
      () => m.status.mockResolvedValue({ ...off, available: false }),
    ],
  ])("%s：总开关禁用、写明服务器没配置，不弹错误", async (_n, arrange) => {
    arrange()
    renderSection()
    expect(await screen.findByText(text.unavailable)).toBeInTheDocument()
    expect(master()).toBeDisabled()
    expect(m.toast.error).not.toHaveBeenCalled()
  })

  it("服务器开着但手机没授权时显示为关", async () => {
    m.pushStatus.mockResolvedValue({ ...granted, permission: "denied" })
    m.status.mockResolvedValue({ ...off, enabled: true })
    renderSection()
    await waitFor(() => expect(master()).toBeEnabled())
    expect(master()).not.toBeChecked()
  })

  it("服务器开着且已授权时显示为开", async () => {
    m.pushStatus.mockResolvedValue(granted)
    m.status.mockResolvedValue({ ...off, enabled: true })
    renderSection()
    await waitFor(() => expect(master()).toBeChecked())
  })

  it("打开：授权拿到令牌后 register，成功后为开；进行中开关禁用", async () => {
    let resolveEnable: (v: ShellPushState) => void = () => {}
    m.pushEnable.mockReturnValue(
      new Promise<ShellPushState>((r) => (resolveEnable = r))
    )
    renderSection()
    await waitFor(() => expect(master()).toBeEnabled())
    fireEvent.click(master())
    await waitFor(() => expect(master()).toBeDisabled())
    await act(async () => resolveEnable({ ...granted, env: "sandbox" }))
    await waitFor(() => expect(master()).toBeChecked())
    expect(m.register).toHaveBeenCalledWith("tok-1", "sandbox")
    expect(master()).toBeEnabled()
  })

  it("打开：用户拒绝授权时保持关，提示去系统设置里允许", async () => {
    m.pushEnable.mockResolvedValue({ ...undetermined, permission: "denied" })
    renderSection()
    await waitFor(() => expect(master()).toBeEnabled())
    fireEvent.click(master())
    expect(await screen.findByText(text.denied)).toBeInTheDocument()
    expect(master()).not.toBeChecked()
    expect(m.register).not.toHaveBeenCalled()
  })

  it("打开：register 失败时保持关，显示原因", async () => {
    m.pushEnable.mockResolvedValue(granted)
    m.register.mockRejectedValue(new Error("server said no"))
    renderSection()
    await waitFor(() => expect(master()).toBeEnabled())
    fireEvent.click(master())
    expect(await screen.findByText(/server said no/)).toBeInTheDocument()
    expect(master()).not.toBeChecked()
    expect(master()).toBeEnabled()
  })

  it("关掉：带当前令牌 unregister，成功后为关", async () => {
    m.pushStatus.mockResolvedValue(granted)
    m.status.mockResolvedValue({ ...off, enabled: true })
    renderSection()
    await waitFor(() => expect(master()).toBeChecked())
    fireEvent.click(master())
    await waitFor(() => expect(master()).not.toBeChecked())
    expect(m.unregister).toHaveBeenCalledWith("tok-1")
  })

  it("隐藏内容：显示服务器的值，切换时调 set；总开关关着时禁用", async () => {
    m.pushStatus.mockResolvedValue(granted)
    m.status.mockResolvedValue({ ...off, enabled: true, hideContent: true })
    renderSection()
    await waitFor(() => expect(hide()).toBeChecked())
    expect(screen.getByText(text.hideContentHint)).toBeInTheDocument()
    fireEvent.click(hide())
    await waitFor(() => expect(hide()).not.toBeChecked())
    expect(m.setHide).toHaveBeenCalledWith(false)
  })

  it("隐藏内容：总开关关着时禁用", async () => {
    renderSection()
    await waitFor(() => expect(master()).toBeEnabled())
    expect(hide()).toBeDisabled()
  })
})
