import { describe, expect, it } from "vitest"

import {
  agentInstallStatus,
  agentListGroup,
  hasInstallEvidence,
  isAgentNotInstalled,
  splitAgentList,
} from "./agent-install-state"

const a = (installed_version: string | null, enabled = true) => ({
  installed_version,
  enabled,
})

describe("isAgentNotInstalled", () => {
  it("读不到本机版本就是没装", () => {
    expect(isAgentNotInstalled(a(null))).toBe(true)
    expect(isAgentNotInstalled(a(""))).toBe(true)
    expect(isAgentNotInstalled(a("1.2.3"))).toBe(false)
  })
})

describe("hasInstallEvidence", () => {
  it("系统命令找得到、程序包在本机：算装着", () => {
    expect(
      hasInstallEvidence([{ check_id: "system_cli", status: "pass" }])
    ).toBe(true)
    expect(
      hasInstallEvidence([{ check_id: "binary_cached", status: "pass" }])
    ).toBe(true)
  })

  it("别的检查通过不算；没查过不算", () => {
    expect(
      hasInstallEvidence([
        { check_id: "node_available", status: "pass" },
        { check_id: "system_cli", status: "fail" },
        { check_id: "binary_cached", status: "warn" },
      ])
    ).toBe(false)
    expect(hasInstallEvidence(undefined)).toBe(false)
    expect(hasInstallEvidence([])).toBe(false)
  })
})

describe("agentListGroup", () => {
  it("装好的在上面，不管启没启用", () => {
    expect(agentListGroup(a("1.0.0", true))).toBe("in_use")
    expect(agentListGroup(a("1.0.0", false))).toBe("in_use")
  })

  it("没装的收进「可以添加的智能体」", () => {
    expect(agentListGroup(a(null, true))).toBe("addable")
    expect(agentListGroup(a(null, false))).toBe("addable")
  })

  it("读不出版本但启用着、有会话在用：还是在上面", () => {
    expect(agentListGroup(a(null, true), { hasSession: true })).toBe("in_use")
    // 停用的不算在用，哪怕还留着一条连接
    expect(agentListGroup(a(null, false), { hasSession: true })).toBe("addable")
  })

  it("读不出版本但预检说装着：在上面", () => {
    expect(agentListGroup(a(null, false), { evidence: true })).toBe("in_use")
  })
})

describe("splitAgentList", () => {
  it("两组各自保持原来的顺序", () => {
    const list = [
      { id: "a", ...a(null) },
      { id: "b", ...a("1") },
      { id: "c", ...a(null) },
      { id: "d", ...a("2") },
    ]
    const { inUse, addable } = splitAgentList(list, (x) => agentListGroup(x))
    expect(inUse.map((x) => x.id)).toEqual(["b", "d"])
    expect(addable.map((x) => x.id)).toEqual(["a", "c"])
  })
})

// 徽标、分组、首页橙点问的是同一个函数：同一个智能体在三处说法一样
describe("agentInstallStatus", () => {
  const b = (over: Record<string, unknown> = {}) => ({
    installed_version: null as string | null,
    enabled: true,
    available: true,
    distribution_type: "npx",
    ...over,
  })

  it("读得到版本、预检说装着：装着", () => {
    expect(agentInstallStatus(b({ installed_version: "1.0.0" }))).toBe(
      "installed"
    )
    expect(agentInstallStatus(b(), { evidence: true })).toBe("installed")
  })

  it("读不出版本、但启用着而且有会话连着：装着（不写「没装」）", () => {
    expect(agentInstallStatus(b(), { hasSession: true })).toBe("installed")
    expect(
      agentInstallStatus(b({ enabled: false }), { hasSession: true })
    ).toBe("not_installed")
  })

  it("这个平台没有它的程序包：用不了，不是没装", () => {
    const binary = b({ available: false, distribution_type: "binary" })
    expect(agentInstallStatus(binary)).toBe("unsupported")
    // uvx 哪儿都能跑：缺的是 uv，装得上
    expect(
      agentInstallStatus(b({ available: false, distribution_type: "uvx" }))
    ).toBe("not_installed")
    // 已经有东西在跑的不说用不了
    expect(agentInstallStatus(binary, { hasSession: true })).toBe("installed")
  })

  it("分组跟着它走：装着的在上面，别的都在「可以添加的智能体」", () => {
    for (const [agent, facts] of [
      [b({ installed_version: "1.0.0" }), {}],
      [b(), { hasSession: true }],
      [b(), {}],
      [b({ available: false, distribution_type: "binary" }), {}],
    ] as const) {
      expect(agentListGroup(agent, facts)).toBe(
        agentInstallStatus(agent, facts) === "installed" ? "in_use" : "addable"
      )
    }
  })
})
