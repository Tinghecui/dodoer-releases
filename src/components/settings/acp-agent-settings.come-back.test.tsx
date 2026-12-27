/**
 * 设置 → 智能体：从别的标签回来以后，框里和存下去的都是磁盘上现在的（2026-12-26）。
 *
 * 改完供应商回来再点保存，旧地址又写了回去：草稿只要动过一次，存好了也不再跟着
 * 磁盘走。每个智能体、每个保存按钮都过一遍，地址、密钥、模型分开看。
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import * as api from "@/lib/api"
import type { AcpAgentInfo, ModelProviderInfo } from "@/lib/types"

import { AcpAgentSettings } from "./acp-agent-settings"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? vi.fn(() => new Promise(() => {})) : value,
    ])
  )
})
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }))
vi.mock("next/navigation", () => {
  const params = new URLSearchParams()
  return { useSearchParams: () => params }
})

type V = "v1" | "v2"
const url = (v: V) => `https://${v}.gateway.test`
const key = (v: V) => `key-of-${v}`
const model = (v: V) => `model-${v}`

function agent(overrides: Partial<AcpAgentInfo>): AcpAgentInfo {
  return {
    agent_type: "gemini",
    skills_capable: true,
    registry_id: String(overrides.agent_type),
    registry_version: "1.0.0",
    supports_custom_version: false,
    name: String(overrides.agent_type),
    description: "",
    available: true,
    distribution_type: "npx",
    is_acp_adapter: true,
    custom_source: null,
    enabled: true,
    sort_order: 0,
    installed_version: null,
    host_tools_agent_mode: false,
    env: {},
    config_json: null,
    config_file_path: null,
    codex_auth_json: null,
    cline_secrets_json: null,
    codex_config_toml: null,
    codex_model_catalog: null,
    codex_sandbox_settings: null,
    grok_config_toml: null,
    grok_settings: null,
    hermes_config_yaml: null,
    cursor_cli_config_json: null,
    cursor_settings: null,
    model_provider_id: null,
    icon_url: null,
    ...overrides,
  }
}

const row = (type: string, v: V, id = 7): ModelProviderInfo => ({
  id,
  name: "Provider",
  api_url: url(v),
  api_key: key(v),
  api_key_masked: "",
  agent_type: type as ModelProviderInfo["agent_type"],
  model: null,
  created_at: "",
  updated_at: "",
})

/** 三家能绑供应商的，磁盘上的地址、密钥、模型是 `v` 那一份 */
const codexFiles = (v: V) => ({
  codex_auth_json: JSON.stringify({ OPENAI_API_KEY: key(v) }),
  codex_config_toml: [
    `model = "${model(v)}"`,
    'model_provider = "codeg"',
    "[model_providers.codeg]",
    'name = "codeg"',
    `base_url = "${url(v)}"`,
  ].join("\n"),
  env: { OPENAI_BASE_URL: url(v), OPENAI_API_KEY: key(v) },
})
const geminiFiles = (v: V) => {
  const env = {
    GOOGLE_GEMINI_BASE_URL: url(v),
    GEMINI_API_KEY: key(v),
    GEMINI_MODEL: model(v),
  }
  return { env, config_json: JSON.stringify({ env }) }
}
const claudeFiles = (v: V) => {
  const env = {
    ANTHROPIC_BASE_URL: url(v),
    ANTHROPIC_AUTH_TOKEN: key(v),
    ANTHROPIC_MODEL: model(v),
  }
  return { env, config_json: JSON.stringify({ env }) }
}

type Words = Partial<Record<"地址" | "密钥" | "模型", (v: V) => string>>
interface Case {
  type: AcpAgentInfo["agent_type"]
  /** 磁盘上 `v` 那一份 */
  disk: (v: V) => Partial<AcpAgentInfo>
  /** 存下去的里面能认出来的字 */
  words: Words
}
const all: Words = { 地址: url, 密钥: key, 模型: model }

const CASES: Case[] = [
  { type: "gemini", disk: geminiFiles, words: all },
  { type: "codex", disk: codexFiles, words: { 地址: url, 密钥: key } },
  { type: "claude_code", disk: claudeFiles, words: all },
  {
    type: "open_claw",
    disk: (v) => ({
      env: { OPENCLAW_GATEWAY_URL: url(v), OPENCLAW_GATEWAY_TOKEN: key(v) },
    }),
    words: { 地址: url, 密钥: key },
  },
  {
    type: "open_code",
    disk: (v) => ({
      config_json: JSON.stringify({
        model: `p/${model(v)}`,
        provider: { p: { options: { baseURL: url(v), apiKey: key(v) } } },
      }),
    }),
    words: all,
  },
  {
    type: "cline",
    disk: (v) => ({
      config_json: JSON.stringify({
        apiProvider: "openai-compatible",
        apiKey: key(v),
        model: model(v),
        apiBaseUrl: url(v),
      }),
    }),
    words: all,
  },
  {
    type: "hermes",
    disk: (v) => ({
      config_json: JSON.stringify({
        provider: "custom",
        apiKey: key(v),
        model: model(v),
        baseUrl: url(v),
      }),
      hermes_config_yaml: `model:\n  default: ${model(v)}\n  base_url: ${url(v)}\n`,
    }),
    words: { 地址: url, 模型: model },
  },
  {
    type: "grok",
    disk: (v) => ({
      env: { XAI_API_KEY: key(v), GROK_AUTH_MODE: "custom" },
      grok_config_toml: `# ${model(v)}\n`,
      grok_settings: {
        default_reasoning_effort: null,
        permission_mode: null,
        custom_model_id: model(v),
        custom_base_url: url(v),
        custom_api_key: key(v),
      } as AcpAgentInfo["grok_settings"],
    }),
    words: all,
  },
  {
    type: "code_buddy",
    disk: (v) => ({
      env: { CODEBUDDY_API_KEY: key(v), CODEBUDDY_BASE_URL: url(v) },
    }),
    words: { 地址: url, 密钥: key },
  },
  {
    type: "kiro",
    disk: (v) => ({ env: { KIRO_API_KEY: key(v) } }),
    words: { 密钥: key },
  },
  {
    type: "trae",
    disk: (v) => ({
      env: { TRAECLI_PERSONAL_ACCESS_TOKEN: key(v), TRAECLI_HOST: url(v) },
    }),
    words: { 地址: url, 密钥: key },
  },
  {
    type: "command_code",
    disk: (v) => ({ env: { COMMAND_CODE_API_KEY: key(v) } }),
    words: { 密钥: key },
  },
  {
    type: "cursor",
    disk: (v) => ({ env: { CURSOR_API_KEY: key(v), CURSOR_MODEL: model(v) } }),
    words: { 密钥: key, 模型: model },
  },
  {
    type: "deepseek",
    disk: (v) => ({
      env: { DEEPSEEK_API_KEY: key(v), DEEPSEEK_BASE_URL: url(v) },
    }),
    words: { 地址: url, 密钥: key },
  },
  {
    type: "qoder",
    disk: (v) => ({ env: { QODER_PERSONAL_ACCESS_TOKEN: key(v) } }),
    words: { 密钥: key },
  },
  {
    type: "antigravity",
    disk: (v) => ({ env: { GEMINI_API_KEY: key(v) } }),
    words: { 密钥: key },
  },
  // 没有自己的配置面板，只有「保存环境变量」
  {
    type: "zcode",
    disk: (v) => ({ env: { SOME_BASE_URL: url(v), SOME_API_KEY: key(v) } }),
    words: { 地址: url, 密钥: key },
  },
]

function panel(active: boolean) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AcpAgentSettings active={active} />
    </NextIntlClientProvider>
  )
}

function under(label: string, role: "textbox" | "combobox"): HTMLElement {
  const labelEl = screen.getByText(label, { selector: "label" })
  return within(labelEl.parentElement as HTMLElement).getAllByRole(role)[0]
}
const envBox = () =>
  under("Environment Variables", "textbox") as HTMLTextAreaElement
/** 打字，再点到别处去：环境变量框到焦点离开才换回草稿里的 */
const type = (element: Element, value: string) => {
  fireEvent.change(element, { target: { value } })
  fireEvent.blur(element)
}
const boxes = () =>
  [
    ...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      "input, textarea"
    ),
  ].map((box) => box.value)
const saves = () =>
  screen
    .getAllByRole("button", { name: /^(Save|Overwrite)/ })
    .filter((button) => !(button as HTMLButtonElement).disabled)

/** 发给服务端的保存，一共发了哪些字。`…_baseline` 是「这份草稿是从哪份原文改的」，
 *  服务端拿它和磁盘比，本来就该是旧的 */
const SAVE_CALLS = [
  "acpUpdateAgentEnv",
  "acpUpdateAgentConfig",
  "acpUpdateHermesConfig",
  "acpUpdateKimiCodeConfig",
  "acpUpdatePiConfig",
  "updateDeepSeekRoutes",
] as const
const sent = () =>
  SAVE_CALLS.map((name) =>
    JSON.stringify(vi.mocked(api[name]).mock.calls, (field, value) =>
      field === "codex_config_toml_baseline" ? undefined : value
    )
  )
    .join("\n")
    .replace(/\\/g, "")
const clearSent = () =>
  SAVE_CALLS.forEach((name) => vi.mocked(api[name]).mockClear())

/** 每个字分开看：里面有旧的没有、有新的没有 */
const look = (words: Words, text: string) =>
  Object.fromEntries(
    Object.entries(words).map(([name, word]) => [
      name,
      { 旧的: text.includes(word("v1")), 新的: text.includes(word("v2")) },
    ])
  )
const onlyNew = (words: Words) =>
  Object.fromEntries(
    Object.keys(words).map((name) => [name, { 旧的: false, 新的: true }])
  )

const listed = (agents: AcpAgentInfo[]) =>
  vi.mocked(api.acpListAgents).mockResolvedValue(agents)

async function open(agents: AcpAgentInfo[]) {
  listed(agents)
  const view = render(panel(true))
  await screen.findByRole("switch", { name: /enable switch/ })
  await act(async () => {})
  return view
}

/** 切走再回来：`agents` 是回来时磁盘上的 */
async function comeBack(
  view: ReturnType<typeof render>,
  agents: AcpAgentInfo[]
) {
  view.rerender(panel(false))
  listed(agents)
  const before = vi.mocked(api.acpListAgents).mock.calls.length
  view.rerender(panel(true))
  await waitFor(() =>
    expect(vi.mocked(api.acpListAgents).mock.calls.length).toBeGreaterThan(
      before
    )
  )
  await act(async () => {})
}

/** 动一下环境变量存好：草稿从这一下起就不是「从没动过」了 */
async function touchAndSave() {
  type(envBox(), `${envBox().value}\nTOUCHED=1`)
  fireEvent.click(
    screen.getByRole("button", { name: "Save environment variables" })
  )
  await waitFor(() => expect(api.acpUpdateAgentEnv).toHaveBeenCalled())
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Save environment variables" })
    ).toBeEnabled()
  )
  clearSent()
}
const touched = (info: Partial<AcpAgentInfo>) => ({
  ...info,
  env: { ...info.env, TOUCHED: "1" },
})

beforeEach(() => {
  cleanup()
  vi.mocked(api.acpListAgents).mockReset()
  vi.mocked(api.listModelProviders).mockReset().mockResolvedValue([])
  for (const name of SAVE_CALLS) {
    vi.mocked(api[name])
      .mockReset()
      .mockResolvedValue(0 as never)
  }
})

describe("智能体：存好以后切走再回来，磁盘上被改过", () => {
  it.each(CASES)("$type：框里是新的，存下去的也是新的", async (one) => {
    const view = await open([
      agent({ agent_type: one.type, ...one.disk("v1") }),
    ])
    await touchAndSave()
    const now = [agent({ agent_type: one.type, ...touched(one.disk("v2")) })]
    await comeBack(view, now)

    // 框里：一个旧字都没有
    expect(
      Object.fromEntries(
        Object.entries(one.words).map(([name, word]) => [
          name,
          boxes().some((value) => value.includes(word("v1"))),
        ])
      )
    ).toEqual(
      Object.fromEntries(Object.keys(one.words).map((name) => [name, false]))
    )

    // 每个保存按钮都点一遍
    const count = saves().length
    expect(count).toBeGreaterThan(0)
    for (let i = 0; i < count; i += 1) {
      const button = saves()[i]
      if (!button) break
      await act(async () => {
        fireEvent.click(button)
      })
      await act(async () => {})
    }
    expect(look(one.words, sent())).toEqual(onlyNew(one.words))
  })

  // 这两家的环境变量，页面打开时会补一行（Grok 的登录方式）、去掉一行（Codex 用订
  // 阅登录时的密钥）。整框换掉存下去，和补过的对不上，也还是存好了的
  it.each([
    {
      type: "grok" as const,
      info: { env: {} },
      text: (v: V) => `FOO=${v}`,
    },
    {
      type: "codex" as const,
      info: { codex_auth_json: JSON.stringify({ auth_mode: "chatgpt" }) },
      text: (v: V) => `OPENAI_API_KEY=${key(v)}\nFOO=${v}`,
    },
  ])("$type：整框换掉环境变量存好，回来也是新的", async (one) => {
    const on = (v: V) =>
      agent({
        agent_type: one.type,
        ...one.info,
        env: Object.fromEntries(
          one
            .text(v)
            .split("\n")
            .map((line) => line.split("="))
        ),
      })
    const view = await open([agent({ agent_type: one.type, ...one.info })])
    type(envBox(), one.text("v1"))
    fireEvent.click(
      screen.getByRole("button", { name: "Save environment variables" })
    )
    await waitFor(() => expect(api.acpUpdateAgentEnv).toHaveBeenCalled())
    await act(async () => {})
    await comeBack(view, [on("v2")])
    expect(envBox().value).toContain("FOO=v2")
    expect(envBox().value).not.toContain("v1")
  })

  it("原来磁盘上的写坏了、现在好了：不再报格式不对", async () => {
    const info = (config_json: string) =>
      agent({ agent_type: "cline", config_json })
    const view = await open([info("{")])
    expect(screen.getByText(/config format error/)).toBeInTheDocument()
    await touchAndSave()
    await comeBack(view, [{ ...info("{}"), env: { TOUCHED: "1" } }])
    expect(screen.queryByText(/config format error/)).toBeNull()
  })

  it("只多了注释、磁盘没变：注释留着", async () => {
    const info = agent({ agent_type: "zcode", env: { FOO: "1" } })
    const view = await open([info])
    type(envBox(), "# 备注\nFOO=1")
    await comeBack(view, [{ ...info }])
    expect(envBox().value).toBe("# 备注\nFOO=1")
  })
})

describe("智能体：绑着供应商，手上有没保存的字，供应商改了", () => {
  // 没保存的那一项留着；供应商的地址、密钥跟着供应商走
  it.each([
    { type: "gemini" as const, files: geminiFiles, save: "Save Gemini Config" },
    { type: "codex" as const, files: codexFiles, save: "Save Codex Config" },
  ])("$type", async ({ type: agentType, files, save }) => {
    vi.mocked(api.listModelProviders).mockResolvedValue([row(agentType, "v1")])
    const bound = (v: V) =>
      agent({ agent_type: agentType, model_provider_id: 7, ...files(v) })
    const view = await open([bound("v1")])
    type(envBox(), `${envBox().value}\nMINE=typed`)
    vi.mocked(api.listModelProviders).mockResolvedValue([row(agentType, "v2")])
    await comeBack(view, [bound("v2")])
    expect(envBox().value).toContain("MINE=typed")

    clearSent()
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: save }))
    })
    await waitFor(() => expect(api.acpUpdateAgentConfig).toHaveBeenCalled())
    expect(sent()).toContain('"MINE":"typed"')
    expect(look({ 地址: url, 密钥: key }, sent())).toEqual(
      onlyNew({ 地址: url, 密钥: key })
    )
  })
})

describe("智能体：绑着供应商，在这里改了模型还没存", () => {
  const modelBox = () =>
    screen.getByPlaceholderText("gemini-3-pro-preview") as HTMLInputElement
  const bound = (v: V) =>
    agent({ agent_type: "gemini", model_provider_id: 7, ...geminiFiles(v) })
  const rows = (v: V, of: string | null) =>
    vi
      .mocked(api.listModelProviders)
      .mockResolvedValue([{ ...row("gemini", v), model: of }])

  it("供应商只改了地址和密钥：打的模型留着", async () => {
    rows("v1", "model-v1")
    const view = await open([bound("v1")])
    type(modelBox(), "model-mine")
    rows("v2", "model-v1")
    await comeBack(view, [bound("v2")])
    expect(modelBox().value).toBe("model-mine")
    expect(envBox().value).toContain("GEMINI_MODEL=model-mine")
    expect(envBox().value).toContain(`GEMINI_API_KEY=${key("v2")}`)
    expect(envBox().value).toContain(url("v2"))
    expect(envBox().value).not.toContain("v1")
  })

  it("供应商的模型也改了：跟着供应商走", async () => {
    rows("v1", "model-v1")
    const view = await open([bound("v1")])
    type(modelBox(), "model-mine")
    rows("v2", "model-v2")
    await comeBack(view, [bound("v2")])
    expect(modelBox().value).toBe("model-v2")
    expect(envBox().value).toContain("GEMINI_MODEL=model-v2")
  })

  it("供应商没变：什么都不动", async () => {
    rows("v1", "model-v1")
    const view = await open([bound("v1")])
    type(modelBox(), "model-mine")
    const was = envBox().value
    rows("v1", "model-v1")
    await comeBack(view, [bound("v1")])
    expect(modelBox().value).toBe("model-mine")
    expect(envBox().value).toBe(was)
  })
})

describe("智能体：回来的那一下正好在存", () => {
  it("列表是存之前读的：不拿它盖掉刚存的，再读一次", async () => {
    const info = (value: string) =>
      agent({ agent_type: "zcode", env: { FOO: value } })
    const view = await open([info("1")])
    // 点了保存，还没存完就切走又切回来
    let saved: (affected: number) => void = () => {}
    vi.mocked(api.acpUpdateAgentEnv).mockImplementationOnce(
      () => new Promise((resolve) => (saved = resolve))
    )
    type(envBox(), "FOO=2")
    fireEvent.click(
      screen.getByRole("button", { name: "Save environment variables" })
    )
    view.rerender(panel(false))
    let land: (agents: AcpAgentInfo[]) => void = () => {}
    vi.mocked(api.acpListAgents).mockImplementationOnce(
      () => new Promise((resolve) => (land = resolve))
    )
    view.rerender(panel(true))
    await act(async () => {})
    // 列表还在路上，存好了
    await act(async () => saved(0))
    listed([info("2")])
    await act(async () => land([info("1")]))
    await act(async () => {})
    expect(envBox().value).toBe("FOO=2")
  })
})

describe("智能体：回来以后还没读到磁盘上的", () => {
  const info = (v: V) => agent({ agent_type: "zcode", env: { FOO: v } })
  const save = () =>
    fireEvent.click(
      screen.getByRole("button", { name: "Save environment variables" })
    )
  const toggle = () =>
    fireEvent.click(screen.getByRole("switch", { name: /enable switch/ }))
  const told = vi.spyOn(toast, "info")
  beforeEach(() => told.mockClear())

  it("读得慢：这时点保存、拨开关都不发，说一声；读到以后才存得了", async () => {
    const view = await open([info("v1")])
    await touchAndSave()
    view.rerender(panel(false))
    let land: (agents: AcpAgentInfo[]) => void = () => {}
    vi.mocked(api.acpListAgents).mockImplementationOnce(
      () => new Promise((resolve) => (land = resolve))
    )
    view.rerender(panel(true))
    await act(async () => {})
    save()
    toggle()
    await act(async () => {})
    expect(api.acpUpdateAgentEnv).not.toHaveBeenCalled()
    expect(told).toHaveBeenCalledWith(
      "Still reading the latest settings. Try again once they’ve loaded.",
      expect.anything()
    )

    await act(async () => land([info("v2")]))
    expect(envBox().value).toBe("FOO=v2")
    save()
    await waitFor(() => expect(api.acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.acpUpdateAgentEnv).mock.calls[0][1].env).toEqual({
      FOO: "v2",
    })
  })

  it("那一次读失败了：写明原因，接着读；读到以前存不下去，读到以后是新的", async () => {
    const view = await open([info("v1")])
    await touchAndSave()
    view.rerender(panel(false))
    listed([agent({ ...info("v1"), env: { FOO: "v1", TOUCHED: "1" } })])
    vi.mocked(api.acpListAgents).mockRejectedValueOnce(new Error("offline"))
    view.rerender(panel(true))
    await screen.findByText("offline")
    // 打的字照样打得进去，读到以后也还在
    type(envBox(), "FOO=v1\nMINE=1")
    save()
    await act(async () => {})
    expect(api.acpUpdateAgentEnv).not.toHaveBeenCalled()
    expect(told).toHaveBeenCalled()

    await waitFor(() => expect(screen.queryByText("offline")).toBeNull(), {
      timeout: 4000,
    })
    expect(envBox().value).toBe("FOO=v1\nMINE=1")
    save()
    await waitFor(() => expect(api.acpUpdateAgentEnv).toHaveBeenCalledTimes(1))
  })

  it("那一次读失败了，手上没有没保存的：读到以后框里是新的", async () => {
    const view = await open([info("v1")])
    await touchAndSave()
    view.rerender(panel(false))
    listed([info("v2")])
    vi.mocked(api.acpListAgents).mockRejectedValueOnce(new Error("offline"))
    view.rerender(panel(true))
    await waitFor(() => expect(envBox().value).toBe("FOO=v2"), {
      timeout: 4000,
    })
  })

  it("供应商那一次读失败了：接着读，新加的选得到", async () => {
    const claude = agent({ agent_type: "claude_code" })
    const view = await open([claude])
    view.rerender(panel(false))
    vi.mocked(api.listModelProviders)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue([row("claude_code", "v2")])
    const before = vi.mocked(api.listModelProviders).mock.calls.length
    view.rerender(panel(true))
    await waitFor(
      () =>
        expect(
          vi.mocked(api.listModelProviders).mock.calls.length
        ).toBeGreaterThan(before + 1),
      { timeout: 4000 }
    )
  })

  it("读失败以后又切走、关掉页面：不再读了", async () => {
    const view = await open([info("v1")])
    view.rerender(panel(false))
    vi.mocked(api.acpListAgents).mockRejectedValue(new Error("offline"))
    view.rerender(panel(true))
    await screen.findByText("offline")
    view.unmount()
    const calls = vi.mocked(api.acpListAgents).mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 2500))
    expect(vi.mocked(api.acpListAgents).mock.calls.length).toBe(calls)
  })

  it("旁边的「正在装」那一块不拦：停得掉", async () => {
    vi.mocked(api.acpRunningInstalls).mockResolvedValue([
      {
        target: { kind: "agent", agent_type: "zcode" },
        action: "install",
        task_id: "t-1",
        stopping: false,
      },
    ])
    vi.mocked(api.acpStopInstall).mockResolvedValue("stopping")
    const view = await open([info("v1")])
    view.rerender(panel(false))
    vi.mocked(api.acpListAgents).mockImplementation(() => new Promise(() => {}))
    view.rerender(panel(true))
    fireEvent.click(await screen.findByRole("button", { name: "Stop install" }))
    await waitFor(() => expect(api.acpStopInstall).toHaveBeenCalledWith("t-1"))
  })
})

describe("智能体：自己读文件的面板，回来以后也重读", () => {
  it("DeepSeek 的额外模型路由", async () => {
    const routes = (v: V) =>
      ({ yaml: `routes: ${v}\n`, path: "/x", error: null }) as Awaited<
        ReturnType<typeof api.loadDeepSeekRoutes>
      >
    vi.mocked(api.loadDeepSeekRoutes).mockResolvedValue(routes("v1"))
    const info = agent({ agent_type: "deepseek" })
    const view = await open([info])
    await waitFor(() => expect(boxes()).toContain("routes: v1\n"))
    vi.mocked(api.loadDeepSeekRoutes).mockResolvedValue(routes("v2"))
    await comeBack(view, [{ ...info }])
    await waitFor(() => expect(boxes()).toContain("routes: v2\n"))

    // 改了没存的留着
    const box = document.getElementById(
      "deepseek-routes-yaml"
    ) as HTMLTextAreaElement
    type(box, "routes: mine\n")
    vi.mocked(api.loadDeepSeekRoutes).mockResolvedValue(routes("v1"))
    await comeBack(view, [{ ...info }])
    expect(boxes()).toContain("routes: mine\n")
  })

  it("Pi 的提供方和模型", async () => {
    const config = (v: V) =>
      ({
        defaultProvider: "anthropic",
        defaultModel: model(v),
        defaultThinkingLevel: null,
        authProviders: [],
        customProviders: [],
      }) as unknown as Awaited<ReturnType<typeof api.loadPiConfig>>
    vi.mocked(api.loadPiConfig).mockResolvedValue(config("v1"))
    const info = agent({ agent_type: "pi" })
    const view = await open([info])
    await waitFor(() => expect(boxes()).toContain(model("v1")))
    vi.mocked(api.loadPiConfig).mockResolvedValue(config("v2"))
    await comeBack(view, [{ ...info }])
    await waitFor(() => expect(boxes()).toContain(model("v2")))
  })
})
