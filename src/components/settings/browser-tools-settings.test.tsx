import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  getBrowserToolsSettings: vi.fn(),
  setBrowserToolsSettings: vi.fn(),
}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const handlers = new Map<string, (p: unknown) => void>()
const runtime = vi.hoisted(() => ({ desktop: false }))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => runtime.desktop,
  subscribe: vi.fn((event: string, handler: (p: unknown) => void) => {
    handlers.set(event, handler)
    return Promise.resolve(() => {})
  }),
}))
const remoteWrite = (enabled: boolean, evalOn: boolean) =>
  act(() =>
    handlers.get("browser-tools-settings://changed")?.({
      enabled,
      eval: evalOn,
    })
  )

import { BrowserToolsSettingsSection } from "./browser-tools-settings"
import enMessages from "@/i18n/messages/en.json"
import { getBrowserToolsSettings, setBrowserToolsSettings } from "@/lib/api"

const mockGet = vi.mocked(getBrowserToolsSettings)
const mockSet = vi.mocked(setBrowserToolsSettings)

const TOOLS = enMessages.AgentTools.browser.label
const EVAL = enMessages.AgentTools.browserEval.label
const tools = () => screen.getByLabelText(TOOLS)
const evalSwitch = () => screen.getByLabelText(EVAL)
const save = () => screen.getByRole("button", { name: "Save" })

async function renderSection() {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <BrowserToolsSettingsSection />
    </NextIntlClientProvider>
  )
  await act(async () => {})
}

function stored(enabled: boolean, evalOn: boolean) {
  mockGet.mockResolvedValue({ enabled, eval: evalOn })
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  runtime.desktop = false
  mockSet.mockImplementation(async (next) => next)
})

// 从「协作」页搬过来的两个开关：挪的只是位置，读写的还是同一份设置
describe("BrowserToolsSettingsSection", () => {
  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    "原来存的是 enabled=%s eval=%s，就照样显示，不写任何东西",
    async (enabled, evalOn) => {
      stored(enabled, evalOn)
      await renderSection()
      expect(tools()).toHaveAttribute("aria-checked", String(enabled))
      expect(evalSwitch()).toHaveAttribute("aria-checked", String(evalOn))
      expect(save()).toBeDisabled()
      expect(mockSet).not.toHaveBeenCalled()
    }
  )

  it("只改一个：另一个按存着的原样一起发", async () => {
    stored(true, false)
    await renderSection()
    fireEvent.click(evalSwitch())
    fireEvent.click(save())
    await waitFor(() =>
      expect(mockSet).toHaveBeenCalledWith({ enabled: true, eval: true })
    )
    expect(mockSet).toHaveBeenCalledTimes(1)
  })

  it("「运行代码」要先开上面那个；上面关了它跟着关", async () => {
    stored(false, false)
    await renderSection()
    expect(evalSwitch()).toBeDisabled()
    fireEvent.click(tools())
    expect(evalSwitch()).toBeEnabled()
    fireEvent.click(evalSwitch())
    expect(evalSwitch()).toBeChecked()
    fireEvent.click(tools())
    expect(evalSwitch()).not.toBeChecked()
  })

  it("关掉上面那个：保存时两个都是关", async () => {
    stored(true, true)
    await renderSection()
    fireEvent.click(tools())
    fireEvent.click(save())
    await waitFor(() =>
      expect(mockSet).toHaveBeenCalledWith({ enabled: false, eval: false })
    )
  })

  it("别处（状态栏）改了：没动过的跟着走，保存不会改回去", async () => {
    stored(true, false)
    await renderSection()
    remoteWrite(true, true)
    expect(evalSwitch()).toBeChecked()
    expect(save()).toBeDisabled()
  })

  it("别处改了：正在改、还没存的留着", async () => {
    stored(false, false)
    await renderSection()
    fireEvent.click(tools())
    remoteWrite(false, false)
    expect(tools()).toBeChecked()
    expect(save()).toBeEnabled()
  })

  it("读取还没回来时别处改了：以别处的为准", async () => {
    let release: (v: { enabled: boolean; eval: boolean }) => void = () => {}
    mockGet.mockReturnValue(new Promise((resolve) => (release = resolve)))
    await renderSection()
    remoteWrite(true, true)
    await act(async () => release({ enabled: false, eval: false }))
    expect(tools()).toBeChecked()
    expect(evalSwitch()).toBeChecked()
  })

  it("读不到：报出来，两个都锁住，默认值不会被存回去", async () => {
    mockGet.mockRejectedValue(new Error("database is locked"))
    await renderSection()
    expect(screen.getByRole("alert")).toHaveTextContent("database is locked")
    expect(tools()).toBeDisabled()
    expect(evalSwitch()).toBeDisabled()
    expect(save()).toBeDisabled()
    // 别处的广播说了现在是什么，就能改了
    remoteWrite(true, false)
    expect(tools()).toBeEnabled()
  })

  it("保存期间锁住；存不成留着改动，还能再存", async () => {
    stored(false, false)
    let fail: (e: Error) => void = () => {}
    mockSet.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
    await renderSection()
    fireEvent.click(tools())
    fireEvent.click(save())
    expect(tools()).toBeDisabled()
    await act(async () => fail(new Error("offline")))
    expect(tools()).toBeEnabled()
    expect(tools()).toBeChecked()
    expect(save()).toBeEnabled()
  })

  it("「每次都问」只在桌面版说：网页版这一页没有那个选项", async () => {
    stored(false, false)
    await renderSection()
    const web = enMessages.AgentTools.browserEval.hintWeb
    expect(screen.getByText(web)).toBeInTheDocument()
  })

  it("桌面版说到下面那一项的名字", async () => {
    runtime.desktop = true
    stored(false, false)
    await renderSection()
    expect(
      screen.getByText(enMessages.AgentTools.browserEval.hint)
    ).toHaveTextContent(enMessages.BrowserSettings.evalApprovalTitle)
  })
})
