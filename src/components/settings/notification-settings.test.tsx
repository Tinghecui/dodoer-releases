// 「设置 → 通知」：一张表，列是桌面 / 声音 / 手机 / 机器人。最要紧的是旧数据
// 逐项一样、改一格别的字段不变。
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
import type { CoworkInfo } from "@/lib/cowork/info"
import type { CoworkNotifyStatus } from "@/lib/cowork/notify"
import type { ShellPushState } from "@/lib/cowork/shell-push"
import type { SettingsTargetKind } from "@/lib/settings-scope"

const m = vi.hoisted(() => ({
  permission: vi.fn(() => "granted"),
  request: vi.fn(),
  openSystem: vi.fn(),
  identity: vi.fn(),
  sendTest: vi.fn(),
  previewTone: vi.fn(),
  hasPush: vi.fn(() => false),
  pushStatus: vi.fn(),
  pushEnable: vi.fn(),
  notifyStatus: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  setHide: vi.fn(),
  getFilter: vi.fn(),
  setFilter: vi.fn(),
  getWebhooks: vi.fn(),
  getTopLevel: vi.fn(),
  setTopLevel: vi.fn(),
  listChannels: vi.fn(),
  router: { push: vi.fn(), replace: vi.fn() },
  toast: { error: vi.fn(), success: vi.fn() },
  info: { value: null as CoworkInfo | null },
  mobile: { value: false },
  target: { kind: "web" as SettingsTargetKind },
}))

vi.mock("@/lib/notification", () => ({
  getNotificationPermission: () => m.permission(),
  requestNotificationPermission: () => m.request(),
  openSystemNotificationSettings: () => m.openSystem(),
  getNotificationIdentity: () => m.identity(),
}))
vi.mock("@/lib/desktop-notification", () => ({
  sendTestNotification: (...a: unknown[]) => m.sendTest(...a),
}))
vi.mock("@/lib/notification-sound", () => ({
  previewTone: (...a: unknown[]) => m.previewTone(...a),
}))
vi.mock("@/lib/cowork/shell-push", () => ({
  hasShellPush: () => m.hasPush(),
  shellPushStatus: () => m.pushStatus(),
  shellPushEnable: () => m.pushEnable(),
}))
vi.mock("@/lib/cowork/notify", () => ({
  notifyStatus: (...a: unknown[]) => m.notifyStatus(...a),
  notifyRegister: (...a: unknown[]) => m.register(...a),
  notifyUnregister: (...a: unknown[]) => m.unregister(...a),
  notifySetHideContent: (...a: unknown[]) => m.setHide(...a),
}))
vi.mock("@/lib/cowork/info", () => ({ useCoworkInfo: () => m.info.value }))
vi.mock("@/lib/api", () => ({
  getChatEventFilter: () => m.getFilter(),
  setChatEventFilter: (...a: unknown[]) => m.setFilter(...a),
  getChatEventWebhooks: () => m.getWebhooks(),
  getChatEventTopLevelOnly: () => m.getTopLevel(),
  setChatEventTopLevelOnly: (...a: unknown[]) => m.setTopLevel(...a),
  listChatChannels: () => m.listChannels(),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => m.mobile.value }))
vi.mock("@/components/settings/settings-scope", () => ({
  useSettingsTarget: () => ({ kind: m.target.kind }),
}))
vi.mock("@/components/settings/window-attention-settings", () => ({
  WindowAttentionSettingsSection: () => <div data-testid="attention" />,
}))
vi.mock("@/components/settings/clear-unread-settings", () => ({
  ClearUnreadSettingsSection: () => <div data-testid="clear-unread" />,
}))
vi.mock("next/navigation", () => ({ useRouter: () => m.router }))
vi.mock("sonner", () => ({ toast: m.toast }))

import { resetDesktopNotificationPrefsCacheForTests } from "@/lib/desktop-notification-prefs"
import { resetNotificationSoundPrefsCacheForTests } from "@/lib/notification-sound-prefs"
import { NotificationSettings } from "./notification-settings"

const t = en.NotificationSettings
const DESKTOP_KEY = "settings:desktop-notification:v1"
const SOUND_KEY = "settings:notification-sound:v1"

// 每个字段都和默认值不一样的旧数据
const OLD_DESKTOP = {
  enabled: true,
  when: "unfocused",
  hideBody: true,
  events: {
    turn_complete: false,
    permission_request: true,
    question_request: false,
    error: true,
    background_task: false,
    work_task: true,
  },
}
const OLD_SOUND = {
  enabled: true,
  volume: 0.35,
  onlyWhenUnfocused: true,
  tones: {
    turn_complete: "pop",
    permission_request: "blip",
    question_request: "none",
    error: "ding",
    user_prompt_sent: "chime",
  },
}
const PORTAL: CoworkInfo = {
  product: "CoTeam",
  projectsRoot: null,
  portal: true,
  updateDisabled: true,
}
const phoneOn: CoworkNotifyStatus = {
  available: true,
  enabled: true,
  tokenCurrent: false,
  hideContent: false,
}
const granted: ShellPushState = {
  permission: "granted",
  token: "tok-1",
  env: "production",
}
const win = window as unknown as Record<string, unknown>

const stored = (key: string) => JSON.parse(localStorage.getItem(key) ?? "null")

async function renderPage() {
  const view = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <NotificationSettings />
    </NextIntlClientProvider>
  )
  await act(async () => {})
  return view
}

/** 「行 · 列」那一格的控件，名字由行名和列名拼成 */
const cell = (role: string, row: string, column: string) =>
  screen.getByRole(role, { name: `${row} · ${column}` })
const headers = () =>
  screen
    .getAllByRole("columnheader")
    .map((h) => h.getAttribute("data-column"))
    .filter(Boolean)
const row = (name: string) =>
  screen.getByRole("rowheader", { name }).closest("tr") as HTMLElement

async function choose(trigger: HTMLElement, option: string) {
  fireEvent.keyDown(trigger, { key: "ArrowDown" })
  fireEvent.click(await screen.findByRole("option", { name: option }))
}

beforeEach(() => {
  localStorage.clear()
  resetDesktopNotificationPrefsCacheForTests()
  resetNotificationSoundPrefsCacheForTests()
  vi.clearAllMocks()
  m.permission.mockReturnValue("granted")
  m.request.mockResolvedValue("granted")
  m.openSystem.mockResolvedValue(undefined)
  m.identity.mockResolvedValue(null)
  m.sendTest.mockResolvedValue(undefined)
  m.hasPush.mockReturnValue(false)
  m.pushStatus.mockResolvedValue(granted)
  m.pushEnable.mockResolvedValue(granted)
  m.notifyStatus.mockResolvedValue(phoneOn)
  for (const fn of [m.register, m.unregister, m.setHide]) {
    fn.mockResolvedValue(undefined)
  }
  m.getFilter.mockResolvedValue(null)
  m.setFilter.mockResolvedValue(undefined)
  m.getWebhooks.mockResolvedValue([])
  m.getTopLevel.mockResolvedValue(false)
  m.setTopLevel.mockResolvedValue(undefined)
  m.listChannels.mockResolvedValue([{ id: 1 }])
  m.info.value = PORTAL
  m.mobile.value = false
  m.target.kind = "web"
})

afterEach(() => {
  delete win.__CODEG_SHELL__
})

describe("通知页：旧数据逐项一样", () => {
  it("桌面：每个格子、时机、隐藏内容照旧数据显示，打开页面不改存储", async () => {
    const raw = JSON.stringify(OLD_DESKTOP)
    localStorage.setItem(DESKTOP_KEY, raw)
    await renderPage()
    const want: [string, boolean][] = [
      [t.eventPermission, true],
      [t.eventQuestion, false],
      [t.eventDone, false],
      [t.eventError, true],
      [t.eventBackgroundTask, false],
      [t.eventWorkTask, true],
    ]
    for (const [name, on] of want) {
      expect(
        cell("checkbox", name, t.columnDesktop).getAttribute("aria-checked"),
        name
      ).toBe(String(on))
    }
    expect(cell("combobox", t.when, t.columnDesktop)).toHaveTextContent(
      en.DesktopNotificationSettings.whenUnfocused
    )
    expect(cell("switch", t.hideContent, t.columnDesktop)).toBeChecked()
    expect(localStorage.getItem(DESKTOP_KEY)).toBe(raw)
  })

  it("声音：每个事件的音色、时机、音量照旧数据显示，打开页面不改存储", async () => {
    const raw = JSON.stringify(OLD_SOUND)
    localStorage.setItem(SOUND_KEY, raw)
    await renderPage()
    const s = en.NotificationSoundSettings
    const want: [string, string][] = [
      [t.eventPermission, s.toneBlip],
      [t.eventQuestion, s.toneNone],
      [t.eventDone, s.tonePop],
      [t.eventError, s.toneDing],
      [t.eventUserMessage, s.toneChime],
    ]
    for (const [name, tone] of want) {
      expect(cell("combobox", name, t.columnSound)).toHaveTextContent(tone)
    }
    expect(cell("combobox", t.when, t.columnSound)).toHaveTextContent(
      en.DesktopNotificationSettings.whenUnfocused
    )
    expect(screen.getByText("35%")).toBeInTheDocument()
    expect(localStorage.getItem(SOUND_KEY)).toBe(raw)
    expect(m.previewTone).not.toHaveBeenCalled()
  })

  it("没存过：桌面全开、声音关，和原来的默认一样", async () => {
    await renderPage()
    expect(screen.getByRole("switch", { name: t.columnDesktop })).toBeChecked()
    expect(
      screen.getByRole("switch", { name: t.columnSound })
    ).not.toBeChecked()
    expect(localStorage.getItem(DESKTOP_KEY)).toBeNull()
    expect(localStorage.getItem(SOUND_KEY)).toBeNull()
  })

  it("别的窗口改了，这里跟着变", async () => {
    await renderPage()
    localStorage.setItem(DESKTOP_KEY, JSON.stringify(OLD_DESKTOP))
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: DESKTOP_KEY }))
    })
    expect(cell("checkbox", t.eventDone, t.columnDesktop)).not.toBeChecked()
  })
})

describe("通知页：改一格，别的字段不变", () => {
  beforeEach(() => {
    localStorage.setItem(DESKTOP_KEY, JSON.stringify(OLD_DESKTOP))
    localStorage.setItem(SOUND_KEY, JSON.stringify(OLD_SOUND))
  })

  it("桌面的一个勾", async () => {
    await renderPage()
    fireEvent.click(cell("checkbox", t.eventDone, t.columnDesktop))
    expect(stored(DESKTOP_KEY)).toEqual({
      ...OLD_DESKTOP,
      events: { ...OLD_DESKTOP.events, turn_complete: true },
    })
    expect(stored(SOUND_KEY)).toEqual(OLD_SOUND)
  })

  it("桌面的总开关、时机、隐藏内容", async () => {
    await renderPage()
    fireEvent.click(cell("switch", t.hideContent, t.columnDesktop))
    expect(stored(DESKTOP_KEY)).toEqual({ ...OLD_DESKTOP, hideBody: false })
    await choose(
      cell("combobox", t.when, t.columnDesktop),
      en.DesktopNotificationSettings.whenAlways
    )
    expect(stored(DESKTOP_KEY)).toEqual({
      ...OLD_DESKTOP,
      hideBody: false,
      when: "always",
    })
    fireEvent.click(screen.getByRole("switch", { name: t.columnDesktop }))
    expect(stored(DESKTOP_KEY)).toEqual({
      ...OLD_DESKTOP,
      hideBody: false,
      when: "always",
      enabled: false,
    })
  })

  it("声音的一格：换音色时放一遍，音量照用存着的", async () => {
    await renderPage()
    await choose(
      cell("combobox", t.eventError, t.columnSound),
      en.NotificationSoundSettings.toneAlert
    )
    expect(stored(SOUND_KEY)).toEqual({
      ...OLD_SOUND,
      tones: { ...OLD_SOUND.tones, error: "alert" },
    })
    expect(m.previewTone).toHaveBeenCalledExactlyOnceWith("alert", 0.35)
    expect(stored(DESKTOP_KEY)).toEqual(OLD_DESKTOP)
  })

  it("声音的时机、总开关、音量", async () => {
    await renderPage()
    await choose(cell("combobox", t.when, t.columnSound), t.anyTime)
    expect(stored(SOUND_KEY)).toEqual({
      ...OLD_SOUND,
      onlyWhenUnfocused: false,
    })
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" })
    expect(stored(SOUND_KEY)).toEqual({
      ...OLD_SOUND,
      onlyWhenUnfocused: false,
      volume: 0.4,
    })
    fireEvent.click(
      screen.getByRole("button", { name: en.NotificationSoundSettings.preview })
    )
    expect(m.previewTone).toHaveBeenLastCalledWith("chime", 0.4)
    fireEvent.click(screen.getByRole("switch", { name: t.columnSound }))
    expect(stored(SOUND_KEY)).toEqual({
      ...OLD_SOUND,
      onlyWhenUnfocused: false,
      volume: 0.4,
      enabled: false,
    })
  })

  it("总开关关着：格子照旧显示选过的，只是不能改", async () => {
    localStorage.setItem(
      DESKTOP_KEY,
      JSON.stringify({ ...OLD_DESKTOP, enabled: false })
    )
    resetDesktopNotificationPrefsCacheForTests()
    await renderPage()
    const box = cell("checkbox", t.eventError, t.columnDesktop)
    expect(box).toBeChecked()
    expect(box).toBeDisabled()
  })
})

describe("通知页：机器人一列", () => {
  it("没存过：默认四个开、「你发出消息」关；打开页面不存", async () => {
    await renderPage()
    for (const name of [
      t.eventPermission,
      t.eventQuestion,
      t.eventDone,
      t.eventError,
    ]) {
      expect(cell("checkbox", name, t.columnBots)).toBeChecked()
    }
    expect(cell("checkbox", t.eventUserMessage, t.columnBots)).not.toBeChecked()
    expect(m.setFilter).not.toHaveBeenCalled()
  })

  it("第一次改存成明确的列表；改回默认那四个存 null", async () => {
    await renderPage()
    const box = cell("checkbox", t.eventUserMessage, t.columnBots)
    fireEvent.click(box)
    await waitFor(() => expect(box).toBeChecked())
    expect(m.setFilter).toHaveBeenLastCalledWith([
      "turn_complete",
      "error",
      "permission_request",
      "question_request",
      "user_prompt_sent",
    ])
    fireEvent.click(box)
    await waitFor(() => expect(box).not.toBeChecked())
    expect(m.setFilter).toHaveBeenLastCalledWith(null)
    expect(m.setTopLevel).not.toHaveBeenCalled()
  })

  it("「你发出消息」打开了才写明通知里有消息内容，关掉就没有；没配机器人时不写", async () => {
    const note = en.ChatChannelSettings.events.userPromptSentDesc
    expect(note).toBeTruthy()
    const view = await renderPage()
    expect(screen.queryByText(note)).toBeNull()
    const box = cell("checkbox", t.eventUserMessage, t.columnBots)
    fireEvent.click(box)
    await waitFor(() => expect(box).toBeChecked())
    expect(screen.getByText(note).closest("tr")).toBe(box.closest("tr"))
    fireEvent.click(box)
    await waitFor(() => expect(box).not.toBeChecked())
    expect(screen.queryByText(note)).toBeNull()
    view.unmount()

    m.getFilter.mockResolvedValue(["user_prompt_sent"])
    m.listChannels.mockResolvedValue([])
    await renderPage()
    expect(
      screen.getByRole("button", { name: `${t.setUp} · ${t.columnBots}` })
    ).toBeInTheDocument()
    expect(screen.queryByText(note)).toBeNull()
  })

  it("手机上「你发出消息」那句只在机器人那一列写", async () => {
    const note = en.ChatChannelSettings.events.userPromptSentDesc
    expect(note).toBeTruthy()
    m.mobile.value = true
    m.getFilter.mockResolvedValue(["user_prompt_sent"])
    await renderPage()
    const tab = (name: string) =>
      fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 })
    tab(t.columnSound)
    expect(screen.getByText(t.eventUserMessage)).toBeInTheDocument()
    expect(screen.queryByText(note)).toBeNull()
    tab(t.columnBots)
    expect(screen.getByText(note)).toBeInTheDocument()
  })

  it("存过的列表逐项一样，改一个别的不变", async () => {
    m.getFilter.mockResolvedValue(["error", "later_event"])
    await renderPage()
    expect(cell("checkbox", t.eventError, t.columnBots)).toBeChecked()
    expect(cell("checkbox", t.eventDone, t.columnBots)).not.toBeChecked()
    fireEvent.click(cell("checkbox", t.eventDone, t.columnBots))
    await waitFor(() =>
      expect(m.setFilter).toHaveBeenCalledWith([
        "error",
        "later_event",
        "turn_complete",
      ])
    )
  })

  it("只推顶层会话：照存的显示，只改它自己", async () => {
    m.getTopLevel.mockResolvedValue(true)
    await renderPage()
    const box = screen.getByRole("checkbox", {
      name: en.ChatChannelSettings.events.topLevelOnly,
    })
    expect(box).toBeChecked()
    fireEvent.click(box)
    await waitFor(() => expect(box).not.toBeChecked())
    expect(m.setTopLevel).toHaveBeenCalledWith(false)
    expect(m.setFilter).not.toHaveBeenCalled()
  })

  it("存失败：勾不变，报错", async () => {
    m.setFilter.mockRejectedValue(new Error("boom"))
    await renderPage()
    const box = cell("checkbox", t.eventDone, t.columnBots)
    fireEvent.click(box)
    await waitFor(() => expect(m.toast.error).toHaveBeenCalled())
    expect(box).toBeChecked()
  })

  it("读失败：没有勾可点，只有重试", async () => {
    m.getFilter.mockRejectedValueOnce(new Error("boom"))
    await renderPage()
    expect(
      screen.queryByRole("checkbox", {
        name: `${t.eventDone} · ${t.columnBots}`,
      })
    ).toBeNull()
    fireEvent.click(
      screen.getByRole("button", { name: en.ChatChannelSettings.events.retry })
    )
    expect(
      await screen.findByRole("checkbox", {
        name: `${t.eventDone} · ${t.columnBots}`,
      })
    ).toBeChecked()
  })

  it("一个渠道、一个 Webhook 都没有：整列一个「去设置」，点了到消息渠道", async () => {
    m.listChannels.mockResolvedValue([])
    await renderPage()
    const button = screen.getByRole("button", {
      name: `${t.setUp} · ${t.columnBots}`,
    })
    expect(
      screen.queryByRole("checkbox", {
        name: `${t.eventDone} · ${t.columnBots}`,
      })
    ).toBeNull()
    fireEvent.click(button)
    expect(m.router.push).toHaveBeenCalledWith("/settings/chat-channels")
  })

  it("只有 Webhook 也算配置过", async () => {
    m.listChannels.mockResolvedValue([])
    m.getWebhooks.mockResolvedValue([{ url: "https://a.test", enabled: true }])
    await renderPage()
    expect(cell("checkbox", t.eventDone, t.columnBots)).toBeChecked()
  })
})

describe("通知页：桌面一列没有权限", () => {
  const setUp = () =>
    screen.getByRole("button", { name: `${t.setUp} · ${t.columnDesktop}` })

  it("还没问过：整列一个「去设置」，点了申请权限，允许后出现格子", async () => {
    m.permission.mockReturnValue("default")
    await renderPage()
    expect(
      screen.queryByRole("checkbox", {
        name: `${t.eventDone} · ${t.columnDesktop}`,
      })
    ).toBeNull()
    fireEvent.click(setUp())
    await waitFor(() =>
      expect(cell("checkbox", t.eventDone, t.columnDesktop)).toBeChecked()
    )
    expect(m.request).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["denied", en.DesktopNotificationSettings.permissionDeniedHint],
    ["unsupported", en.DesktopNotificationSettings.permissionUnsupportedHint],
  ])("%s：点「去设置」说怎么改，不再申请", async (state, hint) => {
    m.permission.mockReturnValue(state)
    await renderPage()
    expect(screen.queryByText(hint)).toBeNull()
    fireEvent.click(setUp())
    expect(await screen.findByText(hint)).toBeInTheDocument()
    expect(m.request).not.toHaveBeenCalled()
  })

  it("发一条试试：成功、失败都有提示", async () => {
    await renderPage()
    const button = screen.getByRole("button", { name: t.sendTest })
    fireEvent.click(button)
    await waitFor(() => expect(m.toast.success).toHaveBeenCalled())
    m.sendTest.mockRejectedValue(new Error("nope"))
    fireEvent.click(button)
    await waitFor(() => expect(m.toast.error).toHaveBeenCalled())
  })

  it("桌面版：有「打开系统设置」；投递身份退回别的 app 时写明", async () => {
    m.permission.mockReturnValue("managed_by_os")
    m.identity.mockResolvedValue({
      bundleId: "com.apple.Terminal",
      requestedBundleId: "app.codeg",
      degraded: true,
    })
    await renderPage()
    fireEvent.click(
      screen.getByRole("button", {
        name: en.DesktopNotificationSettings.openSystemSettings,
      })
    )
    expect(m.openSystem).toHaveBeenCalledTimes(1)
    expect(await screen.findByText(/com\.apple\.Terminal/)).toBeInTheDocument()
  })
})

describe("通知页：手机一列", () => {
  it("浏览器里：四个固定的点、写明已在手机上开启、能改隐藏内容，不碰壳", async () => {
    await renderPage()
    for (const name of [
      t.eventPermission,
      t.eventQuestion,
      t.eventDone,
      t.eventError,
    ]) {
      expect(within(row(name)).getByText(t.phoneNotifies)).toBeInTheDocument()
    }
    expect(
      within(row(t.eventUserMessage)).queryByText(t.phoneNotifies)
    ).toBeNull()
    expect(screen.getByText(t.onPhone)).toBeInTheDocument()
    expect(screen.queryByRole("switch", { name: t.thisPhone })).toBeNull()
    const hide = cell("switch", t.hideContent, t.columnPhone)
    fireEvent.click(hide)
    await waitFor(() => expect(hide).toBeChecked())
    expect(m.setHide).toHaveBeenCalledWith(true)
    expect(m.pushStatus).not.toHaveBeenCalled()
  })

  it("一部手机都没登记：「去设置」到账户页", async () => {
    m.notifyStatus.mockResolvedValue({ ...phoneOn, enabled: false })
    await renderPage()
    fireEvent.click(
      screen.getByRole("button", { name: `${t.setUp} · ${t.columnPhone}` })
    )
    expect(m.router.push).toHaveBeenCalledWith("/settings/account")
  })

  it.each([
    [
      "服务器没开手机通知",
      () => m.notifyStatus.mockResolvedValue({ ...phoneOn, available: false }),
    ],
    ["连不上", () => m.notifyStatus.mockRejectedValue({ status: 404 })],
  ])("%s：没有这一列，不报错", async (_name, arrange) => {
    arrange()
    await renderPage()
    expect(headers()).toEqual(["desktop", "sound", "bots"])
    expect(m.toast.error).not.toHaveBeenCalled()
  })

  it("没有门户：没有这一列，一个请求都不发", async () => {
    m.info.value = null
    await renderPage()
    expect(headers()).toEqual(["desktop", "sound", "bots"])
    expect(m.notifyStatus).not.toHaveBeenCalled()
  })
})

describe("通知页：iPhone 应用", () => {
  beforeEach(() => {
    win.__CODEG_SHELL__ = "ios"
    m.hasPush.mockReturnValue(true)
    m.mobile.value = true
  })
  const phoneSwitch = () => screen.getByRole("switch", { name: t.thisPhone })

  it("没有桌面列，默认停在「手机」，一次看一列", async () => {
    await renderPage()
    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent)
    expect(tabs).toEqual([t.columnSound, t.columnPhone, t.columnBots])
    expect(screen.getByRole("tab", { name: t.columnPhone })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(phoneSwitch()).toBeChecked()
    expect(screen.queryByText(t.eventUserMessage)).toBeNull()
  })

  it("打开：授权拿到令牌后登记", async () => {
    m.notifyStatus.mockResolvedValue({ ...phoneOn, enabled: false })
    await renderPage()
    expect(phoneSwitch()).not.toBeChecked()
    expect(cell("switch", t.hideContent, t.columnPhone)).toBeDisabled()
    fireEvent.click(phoneSwitch())
    await waitFor(() => expect(phoneSwitch()).toBeChecked())
    expect(m.register).toHaveBeenCalledWith("tok-1", "production")
  })

  it("打开：用户拒绝授权，保持关，提示去系统设置里允许", async () => {
    m.notifyStatus.mockResolvedValue({ ...phoneOn, enabled: false })
    m.pushEnable.mockResolvedValue({
      permission: "denied",
      token: null,
      env: "production",
    })
    await renderPage()
    fireEvent.click(phoneSwitch())
    expect(
      await screen.findByText(en.MobileNotificationSettings.denied)
    ).toBeInTheDocument()
    expect(phoneSwitch()).not.toBeChecked()
    expect(m.register).not.toHaveBeenCalled()
  })

  it("打开失败：保持关，显示原因", async () => {
    m.notifyStatus.mockResolvedValue({ ...phoneOn, enabled: false })
    m.register.mockRejectedValue(new Error("relay down"))
    await renderPage()
    fireEvent.click(phoneSwitch())
    expect(await screen.findByText(/relay down/)).toBeInTheDocument()
    expect(phoneSwitch()).not.toBeChecked()
  })

  it("服务器开着、手机却没授权：显示为关，并提示", async () => {
    m.pushStatus.mockResolvedValue({ ...granted, permission: "denied" })
    await renderPage()
    expect(phoneSwitch()).not.toBeChecked()
    expect(
      screen.getByText(en.MobileNotificationSettings.denied)
    ).toBeInTheDocument()
  })

  it("关掉：带当前令牌取消登记", async () => {
    await renderPage()
    fireEvent.click(phoneSwitch())
    await waitFor(() => expect(phoneSwitch()).not.toBeChecked())
    expect(m.unregister).toHaveBeenCalledWith("tok-1")
  })

  it("服务器没开手机通知：停在第一列", async () => {
    m.notifyStatus.mockRejectedValue({ status: 404 })
    await renderPage()
    expect(screen.getByRole("tab", { name: t.columnSound })).toHaveAttribute(
      "aria-selected",
      "true"
    )
  })
})

describe("通知页：各种环境有哪些列", () => {
  it("网页版、有门户：四列；任务栏提醒在表下面", async () => {
    await renderPage()
    expect(headers()).toEqual(["desktop", "sound", "phone", "bots"])
    expect(screen.getByTestId("attention")).toBeInTheDocument()
    expect(screen.getByTestId("clear-unread")).toBeInTheDocument()
  })

  it("桌面版不带本机服务：没有机器人列，不发请求", async () => {
    m.target.kind = "client"
    m.info.value = null
    await renderPage()
    expect(headers()).toEqual(["desktop", "sound"])
    expect(m.getFilter).not.toHaveBeenCalled()
  })

  it("手机浏览器：一次看一列，先看桌面，能切", async () => {
    m.mobile.value = true
    await renderPage()
    expect(cell("checkbox", t.eventDone, t.columnDesktop)).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByRole("tab", { name: t.columnBots }), {
      button: 0,
    })
    expect(cell("checkbox", t.eventDone, t.columnBots)).toBeInTheDocument()
    expect(
      screen.queryByRole("checkbox", {
        name: `${t.eventDone} · ${t.columnDesktop}`,
      })
    ).toBeNull()
  })
})

describe("每一列影响到谁（列名下面是标记，不是字）", () => {
  const say = en.SettingsShell.scopeMark
  /** 「列：标记那句话」，没有标记的列只写列名 */
  const columnMarks = () =>
    screen
      .getAllByRole("columnheader")
      .filter((header) => header.hasAttribute("data-column"))
      .map((header) => {
        const mark = header.querySelector("button[data-scope-mark]")
        return [
          header.getAttribute("data-column"),
          mark?.getAttribute("aria-label") ?? null,
        ]
      })

  it("网页版：桌面、声音是这台设备，手机、机器人跟着账户", async () => {
    await renderPage()
    expect(columnMarks()).toEqual([
      ["desktop", say.device],
      ["sound", say.device],
      ["phone", say.account],
      ["bots", say.account],
    ])
  })

  it("表头上的那句话往下弹，不盖住列名", async () => {
    await renderPage()
    act(() => screen.getAllByRole("button", { name: say.account })[0].focus())
    expect(
      document.querySelector("[data-slot=tooltip-content]")
    ).toHaveAttribute("data-side", "bottom")
  })

  it("只用本机的桌面 app：不画", async () => {
    m.target.kind = "child"
    await renderPage()
    expect(columnMarks().map(([, mark]) => mark)).not.toContain(say.device)
    expect(document.querySelector("[data-scope-mark]")).toBeNull()
  })

  it("手机布局：标记在选中那一列第一行的最右边，换一列跟着换", async () => {
    m.mobile.value = true
    await renderPage()
    const marks = () =>
      [...document.querySelectorAll("button[data-scope-mark]")].map((mark) =>
        mark.getAttribute("aria-label")
      )
    expect(marks()).toEqual([say.device])
    fireEvent.mouseDown(screen.getByRole("tab", { name: t.columnBots }), {
      button: 0,
    })
    expect(marks()).toEqual([say.account])
  })

  it("iPhone 应用里的「手机」：总开关只管这台，隐藏内容跟着账户", async () => {
    m.mobile.value = true
    m.hasPush.mockReturnValue(true)
    win.__CODEG_SHELL__ = "ios"
    await renderPage()
    const line = (name: string) =>
      screen
        .getByRole("switch", { name })
        .closest("div.flex")
        ?.querySelector("button[data-scope-mark]")
        ?.getAttribute("aria-label")
    expect(line(t.thisPhone)).toBe(say.device)
    expect(line(`${t.hideContent} · ${t.columnPhone}`)).toBe(say.account)
  })
})
