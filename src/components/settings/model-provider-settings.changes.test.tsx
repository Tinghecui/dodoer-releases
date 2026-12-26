/**
 * 设置 → 模型供应商：加、改、删还没落地就切走、又赶在完成前切回来（设置菜单收尾第 5 项，
 * 2026-12-26）。原来新打开的列表早读完了，停在旧的，也没有提示；人看着没存上再加一遍，
 * 就有两个。
 */
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  createModelProvider,
  deleteModelProvider,
  listModelProviders,
  updateModelProvider,
} from "@/lib/api"
import type { ModelProviderInfo } from "@/lib/types"
import { useModelProviderChanges } from "@/stores/model-provider-changes-store"

import { ModelProviderSettings } from "./model-provider-settings"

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
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

const provider = (id: number, name: string) =>
  ({
    id,
    name,
    agent_type: "gemini",
    api_url: "https://gw.test",
    api_key: "",
    api_key_masked: "",
    model: null,
    created_at: "",
    updated_at: "",
  }) as ModelProviderInfo

function later<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const show = () =>
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ModelProviderSettings />
    </NextIntlClientProvider>
  )
/** 这一行（名字所在的那一格往上，到有两个按钮的那一层） */
function row(name: string) {
  let element: HTMLElement | null = screen.getByText(name)
  while (element && within(element).queryAllByRole("button").length < 2) {
    element = element.parentElement
  }
  const [edit, remove] = within(element as HTMLElement).getAllByRole("button")
  return { edit, remove }
}

beforeEach(() => {
  useModelProviderChanges.setState({ changes: 0, deleting: new Set() })
  vi.mocked(listModelProviders)
    .mockReset()
    .mockResolvedValue([provider(1, "Old")])
  for (const call of [
    createModelProvider,
    updateModelProvider,
    deleteModelProvider,
  ]) {
    vi.mocked(call as () => Promise<unknown>).mockReset()
  }
})

describe("模型供应商：切走再切回来", () => {
  it("添加还没落地就切走再回来：落地以后列表补上", async () => {
    const user = userEvent.setup()
    const saving = later<never>()
    vi.mocked(createModelProvider).mockReturnValue(saving.promise)
    const first = show()
    await user.click(await screen.findByRole("button", { name: /Add/ }))
    const dialog = await screen.findByRole("dialog")
    await user.click(within(dialog).getByRole("combobox"))
    await user.click(await screen.findByRole("option", { name: /Gemini/ }))
    const [name, url, key] = Array.from(dialog.querySelectorAll("input"))
    await user.type(name, "New")
    await user.type(url, "https://new.test")
    await user.type(key, "sk")
    await user.click(
      within(dialog).getAllByRole("button", { name: /Create|Add|Save/ })[0]
    )
    await waitFor(() => expect(createModelProvider).toHaveBeenCalledTimes(1))
    first.unmount()

    show()
    await screen.findByText("Old")
    expect(screen.queryByText("New")).toBeNull()
    vi.mocked(listModelProviders).mockResolvedValue([
      provider(1, "Old"),
      provider(2, "New"),
    ])
    await act(async () => saving.resolve(undefined as never))
    expect(await screen.findByText("New")).toBeInTheDocument()
  })

  it("改名还没落地就切走再回来：落地以后换成新名字", async () => {
    const user = userEvent.setup()
    const saving = later<never>()
    vi.mocked(updateModelProvider).mockReturnValue(saving.promise)
    const first = show()
    await screen.findByText("Old")
    await user.click(row("Old").edit)
    const dialog = await screen.findByRole("dialog")
    const name = within(dialog).getByDisplayValue("Old")
    await user.clear(name)
    await user.type(name, "Renamed")
    await user.click(within(dialog).getByRole("button", { name: "Save" }))
    await waitFor(() => expect(updateModelProvider).toHaveBeenCalledTimes(1))
    first.unmount()

    show()
    await screen.findByText("Old")
    vi.mocked(listModelProviders).mockResolvedValue([provider(1, "Renamed")])
    await act(async () =>
      saving.resolve({ affectedRunningSessions: 0 } as never)
    )
    expect(await screen.findByText("Renamed")).toBeInTheDocument()
    expect(screen.queryByText("Old")).toBeNull()
  })

  it("正在删就切走再回来：那一行点不动，删完就没了；只删了一次", async () => {
    const user = userEvent.setup()
    const removing = later<void>()
    vi.mocked(deleteModelProvider).mockReturnValue(removing.promise)
    const first = show()
    await screen.findByText("Old")
    await user.click(row("Old").remove)
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete",
      })
    )
    await waitFor(() => expect(deleteModelProvider).toHaveBeenCalledTimes(1))
    expect(row("Old").remove).toBeDisabled()
    first.unmount()

    show()
    await screen.findByText("Old")
    expect(row("Old").remove).toBeDisabled()
    expect(row("Old").edit).toBeDisabled()
    vi.mocked(listModelProviders).mockResolvedValue([])
    await act(async () => removing.resolve())
    await waitFor(() => expect(screen.queryByText("Old")).toBeNull())
    expect(deleteModelProvider).toHaveBeenCalledTimes(1)
  })

  it("没删成：那一行又能点", async () => {
    const user = userEvent.setup()
    const removing = later<void>()
    vi.mocked(deleteModelProvider).mockReturnValue(removing.promise)
    show()
    await screen.findByText("Old")
    await user.click(row("Old").remove)
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete",
      })
    )
    await waitFor(() => expect(row("Old").remove).toBeDisabled())
    await act(async () => removing.reject(new Error("PROVIDER_IN_USE:Gemini")))
    await waitFor(() => expect(row("Old").remove).toBeEnabled())
  })

  it("先读的后到：不盖掉新读到的", async () => {
    const slow = later<ModelProviderInfo[]>()
    vi.mocked(listModelProviders)
      .mockReset()
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue([provider(2, "New")])
    show()
    act(() => useModelProviderChanges.setState({ changes: 1 }))
    await screen.findByText("New")
    await act(async () => slow.resolve([provider(1, "Old")]))
    expect(screen.getByText("New")).toBeInTheDocument()
    expect(screen.queryByText("Old")).toBeNull()
  })
})
