import { beforeEach, describe, expect, it, vi } from "vitest"

const { info, error, openCoworkInDesktop } = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  openCoworkInDesktop: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: { info, error } }))
vi.mock("@/lib/cowork/account", () => ({ openCoworkInDesktop }))
vi.mock("@/lib/platform", () => ({ openUrl: vi.fn() }))

import { coworkText, type CoworkTextKey } from "@/lib/cowork/i18n"

import { startOpenInDesktop } from "./open-in-desktop"

describe("startOpenInDesktop", () => {
  beforeEach(() => {
    info.mockReset()
    error.mockReset()
    openCoworkInDesktop.mockReset()
  })

  it.each(["en", "zh-CN", "zh-TW"])(
    "交给桌面版后标题只放短句，旧版会说链接失效那半句放说明里（%s）",
    async (locale) => {
      openCoworkInDesktop.mockResolvedValue(undefined)
      const t = (key: CoworkTextKey, values?: Record<string, string>) =>
        coworkText(locale, key, values)
      startOpenInDesktop(t)
      await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1))
      const [title, options] = info.mock.calls[0] as [
        string,
        {
          description?: string
          action?: { label: string }
        },
      ]
      // 标题受全局 line-clamp-3 限制，只能是一句短话（#3465）
      expect(title.length).toBeLessThanOrEqual(45)
      expect(title).toContain("1.5.0")
      expect(options.description).toBe(t("openInDesktopVersionDetail"))
      expect(options.action?.label).toBe(t("downloadDesktop"))
    }
  )

  it("英文说明里能读到「link has expired」", async () => {
    openCoworkInDesktop.mockResolvedValue(undefined)
    startOpenInDesktop((key, values) => coworkText("en", key, values))
    await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1))
    const [title, options] = info.mock.calls[0] as [
      string,
      { description?: string; action?: { label: string } },
    ]
    expect(title).toBe("Needs desktop app 1.5.0 or later.")
    expect(options.description).toContain("link has expired")
    expect(options.action?.label).toBe("Download new version")
  })
})
