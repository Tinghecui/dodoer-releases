// 「管理模型和账户」「配置模型和账户」跳到设置 → 智能体时，让顶上的面板展开对应
// 那一栏。设置开在另一个窗口（网页是新窗口、桌面是另一个 webview），地址由后端
// 拼、只认 agent 和 focus，所以要展开哪一栏放在 localStorage 里带过去。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const host = vi.hoisted(() => ({ remote: null as number | null }))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => host.remote,
}))

import {
  MODELS_ACCOUNTS_REQUEST_KEY,
  aiKindOfAgent,
  onModelsAccountsRequest,
  requestModelsAccounts,
  takeModelsAccountsRequest,
} from "./models-accounts-link"

beforeEach(() => {
  host.remote = null
  localStorage.clear()
})
afterEach(() => {
  vi.useRealTimers()
})

describe("要展开哪一栏", () => {
  it("只有归 CoTeam 管的三家有自己的一栏", () => {
    expect(aiKindOfAgent("claude_code")).toBe("claude")
    expect(aiKindOfAgent("codex")).toBe("codex")
    expect(aiKindOfAgent("grok")).toBe("grok")
    expect(aiKindOfAgent("gemini")).toBeNull()
    expect(aiKindOfAgent(null)).toBeNull()
  })

  it("记下以后取一次就没了", () => {
    requestModelsAccounts("claude_code")
    expect(takeModelsAccountsRequest()).toBe("claude")
    expect(takeModelsAccountsRequest()).toBeNull()
    expect(localStorage.getItem(MODELS_ACCOUNTS_REQUEST_KEY)).toBeNull()
  })

  it("别的智能体不留请求，也把上一次没取走的清掉", () => {
    requestModelsAccounts("codex")
    requestModelsAccounts("gemini")
    expect(takeModelsAccountsRequest()).toBeNull()
  })

  it("放久了的不算：一分钟前点的，现在打开设置不该突然展开", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-24T08:00:00Z"))
    requestModelsAccounts("grok")
    vi.setSystemTime(new Date("2026-12-24T08:01:01Z"))
    expect(takeModelsAccountsRequest()).toBeNull()
    expect(localStorage.getItem(MODELS_ACCOUNTS_REQUEST_KEY)).toBeNull()
  })

  it("存的不是自己写的格式：当没有，不抛错", () => {
    localStorage.setItem(MODELS_ACCOUNTS_REQUEST_KEY, "{oops")
    expect(takeModelsAccountsRequest()).toBeNull()
    localStorage.setItem(
      MODELS_ACCOUNTS_REQUEST_KEY,
      JSON.stringify({ kind: "evil", at: Date.now() })
    )
    expect(takeModelsAccountsRequest()).toBeNull()
  })

  it("设置窗口已经开着：别的窗口写入时收到通知，退订以后不再收", () => {
    const heard: string[] = []
    const off = onModelsAccountsRequest((kind) => heard.push(kind))
    const fire = () =>
      window.dispatchEvent(
        new StorageEvent("storage", { key: MODELS_ACCOUNTS_REQUEST_KEY })
      )
    requestModelsAccounts("codex")
    fire()
    expect(heard).toEqual(["codex"])
    // 别的键不理
    requestModelsAccounts("grok")
    window.dispatchEvent(new StorageEvent("storage", { key: "other" }))
    expect(heard).toEqual(["codex"])
    off()
    fire()
    expect(heard).toEqual(["codex"])
  })
})

describe("按主机分开", () => {
  it("连着远程主机时键带主机：别的主机的设置窗口取不走", () => {
    host.remote = 7
    requestModelsAccounts("claude_code")
    expect(
      localStorage.getItem(`${MODELS_ACCOUNTS_REQUEST_KEY}:remote-7`)
    ).not.toBeNull()
    expect(localStorage.getItem(MODELS_ACCOUNTS_REQUEST_KEY)).toBeNull()
    host.remote = 8
    expect(takeModelsAccountsRequest()).toBeNull()
    host.remote = null
    expect(takeModelsAccountsRequest()).toBeNull()
    host.remote = 7
    expect(takeModelsAccountsRequest()).toBe("claude")
  })

  it("别的主机的窗口写入时不通知这一台的面板", () => {
    host.remote = 7
    const heard: string[] = []
    const off = onModelsAccountsRequest((kind) => heard.push(kind))
    host.remote = 8
    requestModelsAccounts("codex")
    host.remote = 7
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: `${MODELS_ACCOUNTS_REQUEST_KEY}:remote-8`,
      })
    )
    expect(heard).toEqual([])
    requestModelsAccounts("grok")
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: `${MODELS_ACCOUNTS_REQUEST_KEY}:remote-7`,
      })
    )
    expect(heard).toEqual(["grok"])
    off()
  })
})
