import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import {
  TOUCH_ENTER_KEY_STORAGE_KEY,
  readTouchEnterKey,
} from "@/lib/keyboard-shortcuts"

import { ShortcutSettings } from "./shortcut-settings"

function renderSettings(locale: "en" | "zh-CN" = "en") {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? enMessages : zhMessages}
    >
      <ShortcutSettings />
    </NextIntlClientProvider>
  )
}

// 设置 → 快捷键里的「手机上回车键」：发送 / 换行，默认发送，存在这台设备上。
describe("ShortcutSettings touch Enter key", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  const t = enMessages.ShortcutSettings.touchEnterKey

  it("offers send and newline, with send chosen by default", async () => {
    renderSettings()
    expect(screen.getByText(t.title)).toBeInTheDocument()
    const send = screen.getByRole("radio", { name: t.send })
    const newline = screen.getByRole("radio", { name: t.newline })
    await waitFor(() => expect(send).toHaveAttribute("aria-checked", "true"))
    expect(newline).toHaveAttribute("aria-checked", "false")
  })

  it("stores the choice on this device", async () => {
    renderSettings()
    fireEvent.click(screen.getByRole("radio", { name: t.newline }))
    await waitFor(() =>
      expect(localStorage.getItem(TOUCH_ENTER_KEY_STORAGE_KEY)).toBe("newline")
    )
    expect(readTouchEnterKey()).toBe("newline")
    expect(screen.getByRole("radio", { name: t.newline })).toHaveAttribute(
      "aria-checked",
      "true"
    )
    fireEvent.click(screen.getByRole("radio", { name: t.send }))
    await waitFor(() => expect(readTouchEnterKey()).toBe("send"))
  })

  it("shows what was stored before", async () => {
    localStorage.setItem(TOUCH_ENTER_KEY_STORAGE_KEY, "newline")
    renderSettings()
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: t.newline })).toHaveAttribute(
        "aria-checked",
        "true"
      )
    )
  })

  it("has Chinese copy", () => {
    const zh = zhMessages.ShortcutSettings.touchEnterKey
    renderSettings("zh-CN")
    expect(screen.getByText(zh.title)).toBeInTheDocument()
    expect(screen.getByRole("radio", { name: zh.send })).toBeInTheDocument()
    expect(screen.getByRole("radio", { name: zh.newline })).toBeInTheDocument()
  })
})
