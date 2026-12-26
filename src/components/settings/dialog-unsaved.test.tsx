/**
 * 设置里填字的对话框：填过字的，点外面、按 Esc、点叉、点「取消」都先问一句；没填的直接关；
 * 正在保存时关不掉（设置菜单收尾第 4、5 项，2026-12-26）。
 *
 * 原来点到外面就关、字清空。正在保存时按 Esc 也会关，人看不出存没存上，再加一遍就有两个。
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { useState, type ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { acpListCustomAgents } from "@/lib/api"
import { leaveWithGuard } from "@/lib/leave-guard"
import type { ModelProviderInfo, OpenCodeIntegration } from "@/lib/types"

import { AddCustomAgentDialog } from "./add-custom-agent-dialog"
import { AddModelProviderDialog } from "./add-model-provider-dialog"
import { EditModelProviderDialog } from "./edit-model-provider-dialog"
import {
  OpenCodeConnectDialog,
  OpenCodeCustomProviderDialog,
} from "./opencode-connect-dialog"

// 保存、读列表都不回：正好停在「正在保存」
const never = () => new Promise<never>(() => {})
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

type Draw = (open: boolean, setOpen: (open: boolean) => void) => ReactNode
type User = ReturnType<typeof userEvent.setup>

const provider = (model: string | null, agentType = "gemini") =>
  ({
    id: 7,
    name: "Gateway",
    agent_type: agentType,
    api_url: "https://gw.test",
    api_key: "",
    api_key_masked: "sk-…",
    model,
    created_at: "",
    updated_at: "",
  }) as ModelProviderInfo
const integrations: OpenCodeIntegration[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    methods: [{ type: "key", id: "key", label: "API key" }],
    connections: [
      { type: "credential", id: "cred_1", method: "key", active: true },
    ],
  },
]
const definition = {
  registryId: "mine",
  agentType: "custom:mine",
  name: "Mine",
  description: "",
  version: "1.0.0",
  distributionKind: "npx",
  spec: { npx: { package: "mine@1.0.0" } },
  iconUrl: null,
  skillsSharedStore: true,
  skillsDir: "/srv/skills",
  source: "manual",
  versionProbe: null,
  supportsMcp: false,
}

const DIALOGS: {
  name: string
  draw: Draw
  /** 打开以后先做什么 */
  ready?: (user: User) => Promise<void>
  /** 往哪一格填，填什么 */
  box: () => HTMLElement
  text: string
  /** 再填齐别的必填的，点保存 */
  save?: (user: User) => Promise<void>
}[] = [
  {
    name: "添加供应商",
    draw: (open, setOpen) => (
      <AddModelProviderDialog
        open={open}
        agentTypes={["gemini"]}
        onOpenChange={setOpen}
        onProviderAdded={() => {}}
      />
    ),
    box: () => fields()[0],
    text: "My gateway",
    save: async (user) => {
      type(fields()[1], "https://gw.test")
      type(fields()[2], "sk-1")
      await user.click(lastButton())
    },
  },
  {
    name: "编辑供应商",
    draw: (open, setOpen) => (
      <EditModelProviderDialog
        provider={open ? SAVED : null}
        onOpenChange={setOpen}
        onProviderUpdated={() => {}}
      />
    ),
    box: () => fields()[0],
    text: "Renamed",
    save: (user) => user.click(lastButton()),
  },
  {
    name: "OpenCode：连接供应商",
    draw: (open, setOpen) => (
      <OpenCodeConnectDialog
        open={open}
        onOpenChange={setOpen}
        integrations={integrations}
        integrationsLoading={false}
        integrationsError={null}
        catalog={[]}
        editProviderId="deepseek"
        editBaseUrl="https://old.test/v1"
        baseUrlEditable={() => true}
        onConnect={never}
      />
    ),
    box: () => screen.getByDisplayValue(/^https:..(old|new).test/),
    text: "https://new.test/v1",
    save: (user) => user.click(lastButton()),
  },
  {
    name: "OpenCode：自定义供应商",
    draw: (open, setOpen) => (
      <OpenCodeCustomProviderDialog
        open={open}
        onOpenChange={setOpen}
        existingProviderIds={[]}
        catalogIds={[]}
        onSubmit={never}
      />
    ),
    box: () => fields()[0],
    text: "my-gw",
  },
  {
    name: "添加自定义智能体（手填）",
    draw: (open, setOpen) => (
      <AddCustomAgentDialog
        open={open}
        onOpenChange={setOpen}
        onAdded={() => {}}
      />
    ),
    ready: async (user) => {
      await user.click(await screen.findByRole("tab", { name: "Manual" }))
    },
    box: () => fields()[0],
    text: "mine",
  },
  {
    name: "编辑自定义智能体",
    draw: (open, setOpen) => (
      <AddCustomAgentDialog
        open={open}
        onOpenChange={setOpen}
        onAdded={() => {}}
        editRegistryId="mine"
      />
    ),
    ready: async () => {
      await screen.findByDisplayValue("Mine")
    },
    box: () => screen.getByDisplayValue(/Mine|Renamed/),
    text: "Renamed",
    save: (user) => user.click(lastButton()),
  },
]
const SAVED = provider("gemini-pro")

// 问话盖在上面时，下面的对话框对读屏是藏着的
const dialog = () => screen.queryByRole("dialog", { hidden: true })
const question = () => screen.queryByRole("alertdialog")
const type = (element: Element, value: string) =>
  fireEvent.change(element, { target: { value } })
/** 对话框里能填的框，从上到下 */
function fields(): HTMLElement[] {
  return Array.from(
    (dialog() as HTMLElement).querySelectorAll<HTMLInputElement>(
      "input:not([type=file]):not([type=checkbox]), textarea"
    )
  ).filter((box) => !box.disabled && box.ariaHidden !== "true")
}
/** 脚上最右边那个：保存 */
function lastButton(): HTMLElement {
  const footer = (dialog() as HTMLElement).querySelector(
    "[data-slot=dialog-footer]"
  ) as HTMLElement
  return within(footer).getAllByRole("button").slice(-1)[0]
}

function Harness({ draw }: { draw: Draw }) {
  const [open, setOpen] = useState(true)
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {draw(open, setOpen)}
    </NextIntlClientProvider>
  )
}
async function show(draw: Draw, ready?: (user: User) => Promise<void>) {
  const user = userEvent.setup()
  render(<Harness draw={draw} />)
  await screen.findByRole("dialog")
  await ready?.(user)
  return user
}
/** 刚问出来的那一下不认点击（`ask-dialog.tsx`） */
async function answer(name: string) {
  const asked = await screen.findByRole("alertdialog")
  await act(() => new Promise((resolve) => setTimeout(resolve, 320)))
  fireEvent.click(within(asked).getByRole("button", { name }))
}

beforeEach(() => {
  vi.mocked(acpListCustomAgents)
    .mockReset()
    .mockResolvedValue([definition] as unknown as Awaited<
      ReturnType<typeof acpListCustomAgents>
    >)
})

describe.each(DIALOGS)("对话框：$name", ({ draw, ready, box, text, save }) => {
  it("没填字：按 Esc 直接关，离开这一页也不问", async () => {
    const user = await show(draw, ready)
    const go = vi.fn()
    act(() => leaveWithGuard(go))
    expect(go).toHaveBeenCalledTimes(1)
    await user.keyboard("{Escape}")
    await waitFor(() => expect(dialog()).toBeNull())
    expect(question()).toBeNull()
  })

  it("填过字按 Esc：先问；「继续编辑」留下，字还在；「不保存，离开」才关", async () => {
    const user = await show(draw, ready)
    type(box(), text)
    await user.keyboard("{Escape}")
    await answer("Keep editing")
    await waitFor(() => expect(question()).toBeNull())
    expect(dialog()).not.toBeNull()
    expect(screen.getByDisplayValue(text)).toBe(box())

    await user.keyboard("{Escape}")
    await answer("Leave without saving")
    await waitFor(() => expect(dialog()).toBeNull())
  })

  it("填过字点「取消」：一样先问", async () => {
    const user = await show(draw, ready)
    type(box(), text)
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", { name: "Cancel" })
    )
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument()
    expect(dialog()).not.toBeNull()
  })

  it("填过字，浏览器后退、点左边的菜单：也先问", async () => {
    await show(draw, ready)
    type(box(), text)
    const go = vi.fn()
    act(() => leaveWithGuard(go))
    expect(go).not.toHaveBeenCalled()
    await answer("Leave without saving")
    expect(go).toHaveBeenCalledTimes(1)
  })

  it.runIf(save)("正在保存：按 Esc 关不掉，也不问", async () => {
    const user = await show(draw, ready)
    type(box(), text)
    await save?.(user)
    await waitFor(() => expect(lastButton()).toBeDisabled())
    await user.keyboard("{Escape}")
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(dialog()).not.toBeNull()
    expect(question()).toBeNull()
  })
})

describe("编辑供应商：打开时读进来的不算填过", () => {
  it.each([
    ["Claude Code，存着四个模型", "claude_code", '{"main":"m","haiku":"h"}'],
    ["Claude Code，什么都没存", "claude_code", null],
    ["Codex，存着目录", "codex", '{"customs":[],"catalog":{}}'],
    ["Codex，什么都没存", "codex", null],
    ["Codex，老写法（只有一个名字）", "codex", "gpt-5"],
    ["Gemini", "gemini", "gemini-pro"],
  ])("%s", async (_name, agentType, model) => {
    const saved = provider(model, agentType)
    const user = await show((open, setOpen) => (
      <EditModelProviderDialog
        provider={open ? saved : null}
        onOpenChange={setOpen}
        onProviderUpdated={() => {}}
      />
    ))
    await user.keyboard("{Escape}")
    await waitFor(() => expect(dialog()).toBeNull())
    expect(question()).toBeNull()
  })
})
