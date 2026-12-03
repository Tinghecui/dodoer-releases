import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"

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

// 「手机上回车键」已经删掉：触屏上回车一律发送，快捷键页不再有这一项。
describe("ShortcutSettings without a touch Enter key choice", () => {
  it.each(["en", "zh-CN"] as const)(
    "shows no phone Enter key section (%s)",
    (locale) => {
      renderSettings(locale)
      expect(
        screen.getByText(
          (locale === "en" ? enMessages : zhMessages).ShortcutSettings
            .sectionTitle
        )
      ).toBeInTheDocument()
      expect(screen.queryByText(/Enter key on phones/i)).toBeNull()
      expect(screen.queryByText(/手机上回车键/)).toBeNull()
      expect(screen.queryAllByRole("radio")).toHaveLength(0)
    }
  )
})
