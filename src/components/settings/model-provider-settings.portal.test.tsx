// 门户下 Claude Code、Codex 的账户归「模型和账户」管（设置收尾第 3 步）：这一页
// 不再列它们，写一句去哪配；以前加过的照样看得到、能改能删。别的部署不变。
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import zhMessages from "@/i18n/messages/zh-CN.json"
import { ModelProviderSettings } from "./model-provider-settings"

const env = vi.hoisted(() => ({
  portal: true,
  list: vi.fn(),
  opened: vi.fn(),
}))

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...Object.fromEntries(
      Object.entries(actual).map(([name, value]) => [
        name,
        typeof value === "function"
          ? vi.fn(() => new Promise(() => {}))
          : value,
      ])
    ),
    listModelProviders: () => env.list(),
  }
})
vi.mock("@/lib/cowork/info", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/info")>()),
  useCoworkInfo: () => ({ projectsRoot: null, portal: env.portal }),
}))
vi.mock("@/lib/cowork/sign-in", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/sign-in")>()),
  openModelsAndAccounts: (...args: unknown[]) => env.opened(...args),
}))

const provider = (id: number, name: string, agent_type: string) => ({
  id,
  name,
  agent_type,
  api_url: "https://gw.test",
  api_key: "",
  api_key_masked: "",
  model: null,
  created_at: "",
  updated_at: "",
})

function open() {
  render(
    <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
      <ModelProviderSettings />
    </NextIntlClientProvider>
  )
  return userEvent.setup()
}

/** 点开一个下拉，读出能选的，再关上 */
async function optionsOf(
  user: ReturnType<typeof userEvent.setup>,
  box: HTMLElement
): Promise<(string | null)[]> {
  box.focus()
  await user.keyboard("{Enter}")
  const list = await screen.findByRole("listbox")
  const names = within(list)
    .getAllByRole("option")
    .map((o) => o.textContent)
  await user.keyboard("{Escape}")
  return names
}

describe("设置 → 模型供应商", () => {
  beforeEach(() => {
    env.portal = true
    env.list.mockReset().mockResolvedValue([])
    env.opened.mockReset()
  })

  it("门户下：写明 Claude Code、Codex 在哪配，点了过去；筛选和添加里没有这两家", async () => {
    const user = open()
    const note = await screen.findByTestId("model-providers-elsewhere")
    expect(note.textContent).toContain("Claude Code、Codex")
    await user.click(
      within(note).getByRole("button", { name: "管理模型和账户" })
    )
    expect(env.opened).toHaveBeenCalledTimes(1)

    expect(await optionsOf(user, screen.getByRole("combobox"))).toEqual([
      zhMessages.ModelProviderSettings.filterAll,
      "Gemini CLI",
    ])
    await user.click(
      screen.getByRole("button", {
        name: zhMessages.ModelProviderSettings.addProvider,
      })
    )
    const dialog = await screen.findByRole("dialog")
    const picker = within(dialog).getByRole("combobox")
    expect(picker.textContent).toBe("Gemini CLI")
    expect(await optionsOf(user, picker)).toEqual(["Gemini CLI"])
  })

  it("以前加过的照样列出来，能按它筛，能改能删", async () => {
    env.list.mockResolvedValue([
      provider(1, "老网关", "claude_code"),
      provider(2, "双子", "gemini"),
    ])
    const user = open()
    expect(await screen.findByText("老网关")).toBeTruthy()
    expect(await optionsOf(user, screen.getByRole("combobox"))).toEqual([
      zhMessages.ModelProviderSettings.filterAll,
      "Claude Code",
      "Gemini CLI",
    ])
    const row = screen.getByText("老网关").closest(".rounded-md") as HTMLElement
    expect(within(row).getAllByRole("button")).toHaveLength(2)
  })

  it("不是门户：没有那一句，三家都能选", async () => {
    env.portal = false
    const user = open()
    expect(
      await screen.findByText(zhMessages.ModelProviderSettings.noProviders)
    ).toBeTruthy()
    expect(screen.queryByTestId("model-providers-elsewhere")).toBeNull()
    expect(await optionsOf(user, screen.getByRole("combobox"))).toEqual([
      zhMessages.ModelProviderSettings.filterAll,
      "Claude Code",
      "Codex",
      "Gemini CLI",
    ])
  })
})
