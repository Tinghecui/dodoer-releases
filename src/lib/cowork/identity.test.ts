// 「我是谁、连的是哪台」（#2461）：主机名、显示名的取法，和挂载时只探一次。
import { renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({
  call: vi.fn(),
  base: "https://ws-alice.example.test:8443",
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
  getServerBaseUrl: () => env.base,
}))
vi.mock("@/lib/telemetry", () => ({ reportError: vi.fn() }))

import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { resetCoworkTeamForTests } from "./team"
import {
  coworkIdentityView,
  coworkServerHost,
  useCoworkIdentity,
} from "./identity"

const STATUS = {
  applicable: false,
  enabled: true,
  me: { name: "alice", label: "Alice Chen" },
  admin: true,
}

beforeEach(() => {
  env.call.mockReset()
  env.base = "https://ws-alice.example.test:8443"
  resetCoworkTeamForTests()
})

describe("coworkServerHost", () => {
  it("只要主机名（带端口），不带协议", () => {
    expect(coworkServerHost()).toBe("ws-alice.example.test:8443")
    env.base = "http://ws-bob.example.test"
    expect(coworkServerHost()).toBe("ws-bob.example.test")
  })

  it("地址解析不了时是空字符串", () => {
    env.base = ""
    expect(coworkServerHost()).toBe("")
  })
})

describe("coworkIdentityView", () => {
  it("有显示名：显示名在前，用户名作次要文字", () => {
    expect(
      coworkIdentityView({ name: "alice", label: "Alice Chen", admin: false })
    ).toEqual({ displayName: "Alice Chen", username: "alice", admin: false })
  })

  it("没有显示名用用户名，不重复显示", () => {
    expect(
      coworkIdentityView({ name: "alice", label: "", admin: true })
    ).toEqual({ displayName: "alice", username: "", admin: true })
    expect(
      coworkIdentityView({ name: "alice", label: "alice", admin: false })
    ).toEqual({ displayName: "alice", username: "", admin: false })
  })

  it("不知道是谁时是 null", () => {
    expect(coworkIdentityView(null)).toBeNull()
  })
})

describe("useCoworkIdentity", () => {
  it("还没探过时挂载探一次（个人模式也拿得到身份），重渲染不再探", async () => {
    env.call.mockResolvedValue(STATUS)
    const { result, rerender } = renderHook(() => useCoworkIdentity(true))
    await waitFor(() =>
      expect(result.current.identity).toEqual({
        displayName: "Alice Chen",
        username: "alice",
        admin: true,
      })
    )
    rerender()
    expect(env.call).toHaveBeenCalledTimes(1)
    expect(result.current.host).toBe("ws-alice.example.test:8443")
  })

  it("已经探过（轮询器在跑）就不再发请求", () => {
    useCoworkTeamStore.getState().markUnavailable({ reason: "disabled" })
    renderHook(() => useCoworkIdentity(true))
    expect(env.call).not.toHaveBeenCalled()
  })

  it("probe 为假时什么都不发，只给主机名", () => {
    const { result } = renderHook(() => useCoworkIdentity(false))
    expect(env.call).not.toHaveBeenCalled()
    expect(result.current).toEqual({
      identity: null,
      host: "ws-alice.example.test:8443",
    })
  })
})
