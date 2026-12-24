import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { CreateProjectDialog } from "./create-project-dialog"

vi.mock("@/lib/api", () => ({
  createShadcnProject: vi.fn(),
  openFolderInWorkspace: vi.fn(),
  detectPackageManager: vi.fn().mockResolvedValue({ installed: true }),
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => false,
  openFileDialog: vi.fn(),
  leaveProjectBoot: vi.fn(),
}))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => null,
}))

describe("CreateProjectDialog", () => {
  // 项目名就是 npm 包名和目录名：macOS 不能替用户改大写、改拼写（#3259）
  it("turns off autocorrect and autocapitalize on the name and directory fields", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CreateProjectDialog open onOpenChange={() => {}} presetCode="abc" />
      </NextIntlClientProvider>
    )
    const name = screen.getByDisplayValue("my-app")
    expect(name).toHaveAttribute("autocapitalize", "off")
    expect(name).toHaveAttribute("autocorrect", "off")
    expect(name).toHaveAttribute("spellcheck", "false")
    expect(name).toHaveAttribute("autocomplete", "off")

    const dir = screen.getByPlaceholderText(
      enMessages.ProjectBoot.createDialog.saveDirectoryPlaceholder
    )
    expect(dir).toHaveAttribute("autocapitalize", "off")
    expect(dir).toHaveAttribute("autocorrect", "off")
    expect(dir).toHaveAttribute("spellcheck", "false")
  })
})
