import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { HyperframesLauncher } from "./hyperframes-launcher"

vi.mock("@/lib/api", () => ({
  createHyperframesProject: vi.fn(),
  openFolderInWorkspace: vi.fn(),
  detectPackageManager: vi.fn().mockResolvedValue({ installed: true }),
  detectHyperframesSkills: vi.fn().mockResolvedValue([]),
  installHyperframesSkills: vi.fn(),
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => false,
  openFileDialog: vi.fn(),
  leaveProjectBoot: vi.fn(),
}))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => null,
}))

describe("HyperframesLauncher", () => {
  // 项目名就是 npm 包名和目录名：macOS 不能替用户改大写、改拼写（#3259）
  it("turns off autocorrect and autocapitalize on the project name field", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <HyperframesLauncher />
      </NextIntlClientProvider>
    )
    const name = await screen.findByDisplayValue("my-video")
    expect(name).toHaveAttribute("autocapitalize", "off")
    expect(name).toHaveAttribute("autocorrect", "off")
    expect(name).toHaveAttribute("spellcheck", "false")
    expect(name).toHaveAttribute("autocomplete", "off")
  })
})
