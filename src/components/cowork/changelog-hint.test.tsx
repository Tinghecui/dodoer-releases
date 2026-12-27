import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import zhMessages from "@/i18n/messages/zh-CN.json"

const m = vi.hoisted(() => ({ open: vi.fn(), call: vi.fn() }))
vi.mock("@/lib/api", () => ({ openSettingsWindow: m.open }))
vi.mock("@/lib/transport", () => ({ getTransport: () => ({ call: m.call }) }))
vi.mock("@/lib/telemetry", () => ({ reportError: vi.fn() }))

import { resetChangelogForTests } from "@/lib/cowork/changelog"
import { noteChangelogHint } from "@/stores/cowork-changelog-store"
import {
  ChangelogDot,
  ChangelogHint,
  useSettingsButtonHint,
} from "./changelog-hint"

const note = (batch: number, unseen: number) =>
  act(() => noteChangelogHint({ changelog: { batch, unseen } }))
const show = (ui = <ChangelogHint />) =>
  render(
    <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
      {ui}
    </NextIntlClientProvider>
  )

beforeEach(() => {
  m.open.mockReset().mockResolvedValue(undefined)
  m.call.mockReset().mockResolvedValue({ batch: 3, unseen: 0 })
  resetChangelogForTests()
})

describe("侧栏底部那一行", () => {
  it("还不知道、没有更新日志、都看过了：不画", () => {
    const { container } = show()
    expect(container).toBeEmptyDOMElement()
    act(() => noteChangelogHint({}))
    expect(container).toBeEmptyDOMElement()
    note(3, 0)
    expect(container).toBeEmptyDOMElement()
  })

  it("点文字：打开更新日志，这一行收起；看没看过由那一页记", async () => {
    show()
    note(3, 2)
    fireEvent.click(screen.getByRole("button", { name: "更新了 2 处" }))
    expect(m.open).toHaveBeenCalledWith("changelog")
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull())
    expect(m.call).not.toHaveBeenCalled()
  })

  it("没打开（窗口被浏览器拦了）：这一行还在", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    m.open.mockRejectedValue(new Error("Popup blocked"))
    show()
    note(3, 2)
    fireEvent.click(screen.getByRole("button", { name: "更新了 2 处" }))
    await waitFor(() => expect(log).toHaveBeenCalled())
    screen.getByRole("button", { name: "更新了 2 处" })
  })

  it("点 ×：收起、记到账户上；晚到的旧数字不再冒出来，又装了新的才再提示", async () => {
    show()
    note(3, 2)
    fireEvent.click(screen.getByRole("button", { name: "知道了" }))
    expect(screen.queryByRole("button")).toBeNull()
    await waitFor(() =>
      expect(m.call).toHaveBeenCalledWith("cowork_team", {
        op: "changelog_seen",
        batch: 3,
      })
    )
    expect(m.open).not.toHaveBeenCalled()
    note(3, 2)
    expect(screen.queryByRole("button")).toBeNull()
    note(4, 1)
    screen.getByRole("button", { name: "更新了 1 处" })
  })
})

describe("设置图标上的点", () => {
  function SettingsButton({ shown }: { shown: boolean }) {
    const { dot, label } = useSettingsButtonHint("设置", shown)
    return <button aria-label={label}>{dot && <ChangelogDot />}</button>
  }
  const dot = () => document.querySelector("[data-changelog-dot]")

  it("那一行看得到时不画，看不到、有没看过的才画，读屏也念", () => {
    const view = show(<SettingsButton shown />)
    note(3, 2)
    expect(dot()).toBeNull()
    screen.getByRole("button", { name: "设置" })
    view.unmount()
    show(<SettingsButton shown={false} />)
    expect(dot()).not.toBeNull()
    screen.getByRole("button", { name: "设置 · 更新了 2 处" })
    note(3, 0)
    expect(dot()).toBeNull()
  })
})
