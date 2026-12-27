/**
 * 自己管字的那十来个面板，有没保存的改动时要报给页面（`panel-unsaved.ts`），页面离开前、
 * 换看另一个智能体前才问得出来（设置菜单收尾第 4 项，2026-12-26）。
 *
 * 每个面板里能填字的框一个个试：填一个字就算没保存，改回原样就不算。以后加了新框
 * 忘了报，这里会红。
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
import { useCallback, useState, type ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  acpCursorAuthStatus,
  acpListCustomAgents,
  acpPatchCustomAgent,
  acpUpdatePiConfig,
  loadDeepSeekRoutes,
  loadPiConfig,
  updateDeepSeekRoutes,
} from "@/lib/api"
import type { AcpAgentInfo } from "@/lib/types"

import { AntigravityConfigPanel } from "./antigravity-config-panel"
import { CodeBuddyConfigPanel } from "./codebuddy-config-panel"
import { CommandCodeConfigPanel } from "./command-code-config-panel"
import { CursorConfigPanel } from "./cursor-config-panel"
import { CustomAgentSkillsToggle } from "./custom-agent-skills-toggle"
import { DeepSeekConfigPanel } from "./deepseek-config-panel"
import { DeepSeekRoutesEditor } from "./deepseek-routes-editor"
import { KimiCodeConfigPanel } from "./kimi-code-config-panel"
import { KiroConfigPanel } from "./kiro-config-panel"
import { PanelUnsavedProvider } from "./panel-unsaved"
import { PiConfigPanel } from "./pi-config-panel"
import { QoderConfigPanel } from "./qoder-config-panel"
import { TraeConfigPanel } from "./trae-config-panel"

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

type SaveEnv = (
  env: Record<string, string>,
  enabled: boolean
) => Promise<unknown>
type Draw = (agent: AcpAgentInfo, saveEnv: SaveEnv) => ReactNode

let unsaved = new Set<string>()

/** 和页面一样：存下去以后，把存好的环境变量再传回面板 */
function Harness({ first, draw }: { first: AcpAgentInfo; draw: Draw }) {
  const [agent, setAgent] = useState(first)
  const report = useCallback((panel: string, dirty: boolean) => {
    if (dirty) unsaved.add(panel)
    else unsaved.delete(panel)
  }, [])
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <PanelUnsavedProvider value={report}>
        {draw(agent, async (env) => {
          setAgent((prev) => ({ ...prev, env }))
          return 0
        })}
      </PanelUnsavedProvider>
    </NextIntlClientProvider>
  )
}

async function open(draw: Draw, overrides: Partial<AcpAgentInfo> = {}) {
  const first = {
    enabled: true,
    env: {},
    config_json: null,
    config_file_path: null,
    cursor_settings: null,
    cursor_cli_config_json: null,
    ...overrides,
  } as unknown as AcpAgentInfo
  let view!: ReturnType<typeof render>
  await act(async () => {
    view = render(<Harness first={first} draw={draw} />)
  })
  return view
}

/** 现在看得到、能填的那些框 */
function boxes(root: ParentNode) {
  return Array.from(
    root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      "input:not([type=checkbox]):not([type=radio]), textarea"
    )
  ).filter((box) => !box.disabled && !box.readOnly && !box.ariaHidden)
}
const nameOf = (box: HTMLInputElement | HTMLTextAreaElement) =>
  box.getAttribute("aria-label") || box.id || box.placeholder || box.name
const type = (element: Element, value: string) =>
  fireEvent.change(element, { target: { value } })
const isUnsaved = () => unsaved.size > 0

/** 一个个框填一个字再改回去，返回「填了没报」和「改回去还报」的框 */
function tryEveryBox(root: ParentNode) {
  const silent: string[] = []
  const stuck: string[] = []
  const count = boxes(root).length
  for (let i = 0; i < count; i++) {
    const before = boxes(root)[i].value
    const name = `${i} ${nameOf(boxes(root)[i])}`
    type(boxes(root)[i], `${before}7`)
    if (!isUnsaved()) silent.push(name)
    type(boxes(root)[i], before)
    if (isUnsaved()) stuck.push(name)
  }
  return { count, silent, stuck }
}

const save = async (name: string | RegExp) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }))
  })
}

const noop = () => {}
const later = async () => {}
const kiro: Draw = (agent, onSave) => (
  <KiroConfigPanel agent={agent} saving={false} onSave={onSave} />
)
const trae: Draw = (agent, onSave) => (
  <TraeConfigPanel agent={agent} saving={false} onSave={onSave} />
)
const commandCode: Draw = (agent, onSave) => (
  <CommandCodeConfigPanel agent={agent} saving={false} onSave={onSave} />
)
const codeBuddy: Draw = (agent, onSave) => (
  <CodeBuddyConfigPanel agent={agent} saving={false} onSave={onSave} />
)
const deepSeek: Draw = (agent, onSave) => (
  <DeepSeekConfigPanel agent={agent} saving={false} onSaveEnv={onSave} />
)
const qoder: Draw = (agent, onSave) => (
  <QoderConfigPanel
    agent={agent}
    saving={false}
    onSaveEnv={onSave}
    onSaved={noop}
    onAffectedSessions={noop}
  />
)
const kimi: Draw = (agent) => (
  <KimiCodeConfigPanel agent={agent} onSaved={later} />
)
const antigravity: Draw = (agent, onSave) => (
  <AntigravityConfigPanel
    agent={agent}
    saving={false}
    onSaveEnv={onSave}
    onSaved={noop}
  />
)
const cursor: Draw = (agent, onSave) => (
  <CursorConfigPanel
    agent={agent}
    saving={false}
    onSaveEnv={onSave}
    onSaved={noop}
    onAffectedSessions={noop}
  />
)
const pi: Draw = (agent, onSave) => (
  <PiConfigPanel
    agent={agent}
    saving={false}
    onSaveEnv={onSave}
    onSaved={later}
  />
)
const cursorSettings = {
  sandbox_mode: null,
  permissions_allow: ["Shell(ls)"],
  permissions_deny: ["Read(.env)"],
}

/** 名字、画法、这个智能体存着的东西、至少该有几个框、保存按钮（存环境变量的才写） */
const PANELS: {
  name: string
  draw: Draw
  agent: Partial<AcpAgentInfo>
  atLeast: number
  save?: string | RegExp
}[] = [
  {
    name: "Kiro",
    draw: kiro,
    agent: { env: { KIRO_API_KEY: "k", KEEP: "1" } },
    atLeast: 1,
    save: /^save/i,
  },
  { name: "TRAE", draw: trae, agent: {}, atLeast: 2, save: /^save/i },
  {
    name: "Command Code",
    draw: commandCode,
    agent: {},
    atLeast: 1,
    save: /^save/i,
  },
  {
    name: "CodeBuddy 自建",
    draw: codeBuddy,
    agent: {
      env: {
        CODEBUDDY_INTERNET_ENVIRONMENT: "selfhosted",
        CODEBUDDY_API_KEY: "k",
        CODEBUDDY_BASE_URL: "https://buddy.test",
      },
    },
    atLeast: 1,
    save: "Save CodeBuddy Config",
  },
  {
    name: "DeepSeek",
    draw: deepSeek,
    agent: { env: { DEEPSEEK_API_KEY: "k" } },
    atLeast: 2,
    save: "Save DeepSeek Config",
  },
  { name: "Qoder", draw: qoder, agent: {}, atLeast: 1, save: /^save/i },
  {
    name: "Kimi",
    draw: kimi,
    agent: { agent_type: "kimi_code", config_json: "{}" },
    atLeast: 3,
  },
  {
    name: "Antigravity（Gemini 密钥）",
    draw: antigravity,
    agent: {
      env: { AGY_AUTH_METHOD: "gemini-api-key", GEMINI_API_KEY: "k" },
    },
    atLeast: 1,
    save: /^save/i,
  },
  {
    name: "Cursor（密钥、两份名单）",
    draw: cursor,
    agent: {
      env: { CURSOR_AUTH_MODE: "custom", CURSOR_API_KEY: "k" },
      cursor_settings: cursorSettings,
    },
    atLeast: 3,
  },
  {
    name: "Pi（自己的运行程序）",
    draw: pi,
    agent: { env: { PI_ACP_PI_COMMAND: "/opt/pi" } },
    atLeast: 5,
  },
]

beforeEach(() => {
  unsaved = new Set()
  vi.mocked(loadPiConfig)
    .mockReset()
    .mockResolvedValue({
      defaultProvider: "openai",
      defaultModel: "gpt-4",
      defaultThinkingLevel: "high",
      authProviders: ["openai"],
      customProviders: [],
    })
  vi.mocked(acpUpdatePiConfig).mockReset().mockResolvedValue(undefined)
  vi.mocked(acpCursorAuthStatus)
    .mockReset()
    .mockReturnValue(new Promise(() => {}))
})

describe("面板里没保存的字要报给页面", () => {
  it.each(PANELS)(
    "$name：什么都没动不报；每个框填了字就报，改回去就不报",
    async ({ draw, agent, atLeast }) => {
      const { container } = await open(draw, agent)
      expect(isUnsaved()).toBe(false)
      const { count, silent, stuck } = tryEveryBox(container)
      expect(count).toBeGreaterThanOrEqual(atLeast)
      expect({ silent, stuck }).toEqual({ silent: [], stuck: [] })
    }
  )

  it.each(PANELS.filter((panel) => panel.save))(
    "$name：存好了就不报",
    async ({ draw, agent, save: button }) => {
      const { container } = await open(draw, agent)
      type(container.querySelector("input[type=password]") as Element, "sk-2 ")
      expect(isUnsaved()).toBe(true)
      await save(button as string | RegExp)
      await waitFor(() => expect(isUnsaved()).toBe(false))
    }
  )

  it("换看别的智能体、面板卸掉以后不再报", async () => {
    const view = await open(kiro)
    type(boxes(view.container)[0], "k")
    expect(isUnsaved()).toBe(true)
    view.unmount()
    expect(isUnsaved()).toBe(false)
  })

  it("Kiro 的权限是下拉：换了就报，换回来就不报", async () => {
    const user = userEvent.setup()
    await open(kiro)
    const pick = async (index: number) => {
      await user.click(screen.getByRole("combobox"))
      const list = await screen.findByRole("listbox")
      await user.click(within(list).getAllByRole("option")[index])
    }
    await pick(1)
    expect(isUnsaved()).toBe(true)
    await pick(0)
    expect(isUnsaved()).toBe(false)
  })

  it("Cursor、Qoder 收起来的原文框：展开改了也报", async () => {
    const user = userEvent.setup()
    for (const [draw, agent] of [
      [qoder, { config_json: "{}" }],
      [
        cursor,
        { cursor_settings: cursorSettings, cursor_cli_config_json: "{}" },
      ],
    ] as const) {
      const view = await open(draw, agent)
      await user.click(screen.getByRole("button", { name: /advanced|raw/i }))
      const raw = view.container.querySelector("textarea")
      expect(raw?.value).toBe("{}")
      type(raw as Element, '{"a":1}')
      expect(isUnsaved()).toBe(true)
      type(raw as Element, "{}")
      expect(isUnsaved()).toBe(false)
      view.unmount()
    }
  })

  it("Pi 的凭证和模型：读进来的不报；改了报；存好了不报", async () => {
    await open(pi)
    const model = await screen.findByDisplayValue("gpt-4")
    expect(isUnsaved()).toBe(false)
    type(model, "gpt-5")
    expect(isUnsaved()).toBe(true)
    await save("Save Pi Config")
    await waitFor(() => expect(acpUpdatePiConfig).toHaveBeenCalled())
    await waitFor(() => expect(isUnsaved()).toBe(false))
    type(screen.getByDisplayValue("gpt-5"), "gpt-4")
    expect(isUnsaved()).toBe(true)
  })

  it("Pi 用自己接的供应商：读进来的不报", async () => {
    vi.mocked(loadPiConfig).mockResolvedValue({
      defaultProvider: "mine",
      defaultModel: "m1",
      defaultThinkingLevel: null,
      authProviders: ["mine"],
      customProviders: [
        {
          id: "mine",
          baseUrl: "https://gw.test/v1",
          api: "openai-completions",
          hasApiKey: true,
          models: [{ id: "m1", reasoning: true }, { id: "m2" }],
        },
      ],
    } as unknown as Awaited<ReturnType<typeof loadPiConfig>>)
    const { container } = await open(pi)
    await screen.findByDisplayValue("https://gw.test/v1")
    expect(isUnsaved()).toBe(false)
    const { silent, stuck } = tryEveryBox(container)
    expect({ silent, stuck }).toEqual({ silent: [], stuck: [] })
  })

  it("DeepSeek 的路由：读进来的不报，改了报，存好了不报；读不出来不报", async () => {
    const routes = {
      path: "/r.yaml",
      exists: true,
      yaml: "a: 1\n",
      importedFrom: null,
      error: null,
    }
    vi.mocked(loadDeepSeekRoutes).mockResolvedValue(routes)
    vi.mocked(updateDeepSeekRoutes).mockResolvedValue(undefined as never)
    const view = await open(() => <DeepSeekRoutesEditor />)
    const box = await screen.findByRole("textbox")
    expect(isUnsaved()).toBe(false)
    type(box, "a: 2\n")
    expect(isUnsaved()).toBe(true)
    vi.mocked(loadDeepSeekRoutes).mockResolvedValue({
      ...routes,
      yaml: "a: 2\n",
    })
    await save(/^save/i)
    await waitFor(() => expect(isUnsaved()).toBe(false))
    view.unmount()

    vi.mocked(loadDeepSeekRoutes).mockResolvedValue({
      ...routes,
      yaml: "",
      error: "bad yaml",
    })
    await open(() => <DeepSeekRoutesEditor />)
    await screen.findByText("bad yaml")
    expect(isUnsaved()).toBe(false)
  })

  it("自定义智能体的技能目录：改了报，存好了不报", async () => {
    const info = (skillsDir: string | null) =>
      [
        { registryId: "mine", skillsSharedStore: false, skillsDir },
      ] as unknown as Awaited<ReturnType<typeof acpListCustomAgents>>
    vi.mocked(acpListCustomAgents).mockResolvedValue(info(null))
    vi.mocked(acpPatchCustomAgent).mockResolvedValue(undefined as never)
    await open(() => <CustomAgentSkillsToggle registryId="mine" />)
    const box = await screen.findByRole("textbox")
    expect(isUnsaved()).toBe(false)
    type(box, "/srv/skills")
    expect(isUnsaved()).toBe(true)
    vi.mocked(acpListCustomAgents).mockResolvedValue(info("/srv/skills"))
    await save(/^save/i)
    await waitFor(() => expect(isUnsaved()).toBe(false))
  })
})
