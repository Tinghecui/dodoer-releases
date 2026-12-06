/**
 * JSON 写错时的报错（#2662）：报错留在表单里、不弹右下角的浮动提示（那个位置正好
 * 压住「取消」「创建」/「保存」按钮），文字整句是中文、不带浏览器的英文原话；
 * 推荐项说明里的加粗不能露出 Markdown 星号。
 */
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

import zhMessages from "@/i18n/messages/zh-CN.json"
import {
  mcpListMarketplaces,
  mcpScanLocal,
  mcpUpsertLocalServer,
} from "@/lib/api"
import type { LocalMcpServer } from "@/lib/types"

import { McpSettings } from "./mcp-settings"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? vi.fn(() => new Promise(() => {})) : value,
    ])
  )
})
vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}))

const m = zhMessages.McpSettings

const existing: LocalMcpServer = {
  id: "demo-mcp",
  spec: { type: "stdio", command: "echo" },
  apps: ["claude_code"],
}

function renderPanel(servers: LocalMcpServer[] = []) {
  vi.mocked(mcpScanLocal).mockResolvedValue({ servers, warnings: [] })
  vi.mocked(mcpListMarketplaces).mockResolvedValue([])
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
      <McpSettings />
    </NextIntlClientProvider>
  )
}

// 第 3 行末尾多了一个逗号
const TRAILING_COMMA = '{\n  "type": "stdio",\n  "command": "echo",\n}'

beforeEach(() => {
  vi.clearAllMocks()
})

describe("McpSettings 新建：JSON 写错", () => {
  it("报错显示在表单里、是中文、不弹 toast，「取消」还能点", async () => {
    const user = userEvent.setup()
    renderPanel()
    await user.click(
      await screen.findByRole("button", { name: m.actions.newMcp })
    )
    await user.type(
      screen.getByPlaceholderText(m.local.serverIdPlaceholder),
      "qa-mcp"
    )
    const textarea = screen.getByDisplayValue(/"type"/)
    await user.clear(textarea)
    // user.type 会把 { 当成按键语法，直接粘贴
    await user.click(textarea)
    await user.paste(TRAILING_COMMA)

    await user.click(screen.getByRole("button", { name: m.actions.create }))

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain(m.jsonNames.localConfig)
    expect(alert.textContent).not.toMatch(/position|Expected|JSON at/)
    expect(alert.textContent).toContain("第 4 行")
    expect(toast.error).not.toHaveBeenCalled()
    expect(mcpUpsertLocalServer).not.toHaveBeenCalled()

    // 改了 JSON 报错就清掉
    await user.type(textarea, " ")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: m.actions.cancel }))
    expect(
      screen.queryByRole("button", { name: m.actions.create })
    ).not.toBeInTheDocument()
  })

  it("推荐项说明里不露出 Markdown 星号，加粗用 strong", async () => {
    const user = userEvent.setup()
    renderPanel()
    await user.click(
      await screen.findByRole("button", { name: m.actions.newMcp })
    )
    const strong = await screen.findByText("另一个", { selector: "strong" })
    const note = strong.closest("p")
    expect(note).not.toBeNull()
    expect(note!.textContent).not.toContain("**")
  })
})

describe("McpSettings 编辑：JSON 写错", () => {
  it("报错显示在表单里、不弹 toast", async () => {
    const user = userEvent.setup()
    renderPanel([existing])
    const textarea = await screen.findByDisplayValue(/"command"/)
    await user.clear(textarea)
    await user.click(textarea)
    await user.paste(TRAILING_COMMA)
    await user.click(screen.getByRole("button", { name: m.actions.save }))

    const alert = await screen.findByRole("alert")
    expect(within(alert).getByText(/第 4 行/)).toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
    expect(mcpUpsertLocalServer).not.toHaveBeenCalled()
  })
})
