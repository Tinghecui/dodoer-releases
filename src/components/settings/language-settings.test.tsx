import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import type { SystemLanguageSettings } from "@/lib/types"

const m = vi.hoisted(() => ({
  settings: { mode: "manual", language: "de" } as SystemLanguageSettings,
  save: vi.fn(async (next: unknown) => next),
  apply: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ updateSystemLanguageSettings: m.save }))
vi.mock("@/components/i18n-provider", () => ({
  useAppI18n: () => ({
    languageSettings: m.settings,
    languageSettingsLoaded: true,
    setLanguageSettings: m.apply,
  }),
}))
vi.mock("@/components/settings/scope-mark", () => ({ ScopeMark: () => null }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { LanguageSettingsSection } from "./language-settings"

async function pick(name: string) {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <LanguageSettingsSection />
    </NextIntlClientProvider>
  )
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" })
  fireEvent.click(await screen.findByRole("option", { name }))
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1))
}

beforeEach(() => {
  m.settings = { mode: "manual", language: "de" }
  m.save.mockClear()
  m.apply.mockClear()
})

describe("设置 → 外观 → 语言", () => {
  it("选「跟随系统」存成跟随系统，不是把现在的语言定死", async () => {
    await pick(en.Language.followSystem)
    const saved = { mode: "system", language: "de" }
    expect(m.save).toHaveBeenCalledWith(saved)
    await waitFor(() => expect(m.apply).toHaveBeenCalledWith(saved))
  })

  it("从「跟随系统」选一种语言，存成手动选的那一种", async () => {
    m.settings = { mode: "system", language: "en" }
    await pick(en.Language.japanese)
    const saved = { mode: "manual", language: "ja" }
    expect(m.save).toHaveBeenCalledWith(saved)
    await waitFor(() => expect(m.apply).toHaveBeenCalledWith(saved))
  })
})
