import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 假的网页连接：只要 subscribeConnection / getConnectionSnapshot 两样。
const fake = vi.hoisted(() => {
  type State =
    | "connected"
    | "reconnecting"
    | "unauthorized"
    | "proxyUnauthorized"
  let state: State = "connected"
  const listeners = new Set<() => void>()
  return {
    env: "web" as "web" | "tauri",
    transport: {
      subscribeConnection: (cb: () => void) => {
        listeners.add(cb)
        return () => {
          listeners.delete(cb)
        }
      },
      getConnectionSnapshot: () => state,
    },
    set(next: State) {
      state = next
      for (const l of listeners) l()
    },
    reset() {
      state = "connected"
      listeners.clear()
    },
  }
})

vi.mock("@/lib/transport/detect", () => ({
  detectEnvironment: () => fake.env,
}))
vi.mock("@/lib/transport/index", () => ({
  getShellTransport: () => fake.transport,
  isRemoteDesktopMode: () => false,
}))

import { useWebOffline } from "./use-web-offline"
import {
  getWebOfflineSnapshot,
  isWebOfflineState,
} from "@/lib/transport/web-connection-store"

beforeEach(() => {
  fake.reset()
  fake.env = "web"
})

describe("isWebOfflineState (#2161)", () => {
  it("counts only reconnecting as offline", () => {
    expect(isWebOfflineState("reconnecting")).toBe(true)
    expect(isWebOfflineState("connected")).toBe(false)
    // 会话过期是要重新登录，不是没网。
    expect(isWebOfflineState("unauthorized")).toBe(false)
    expect(isWebOfflineState("proxyUnauthorized")).toBe(false)
  })
})

describe("useWebOffline (#2161)", () => {
  it("follows the web link: offline while reconnecting, back once connected", () => {
    const { result } = renderHook(() => useWebOffline())
    expect(result.current).toBe(false)
    act(() => fake.set("reconnecting"))
    expect(result.current).toBe(true)
    act(() => fake.set("connected"))
    expect(result.current).toBe(false)
  })

  it("is not offline when the session expired", () => {
    const { result } = renderHook(() => useWebOffline())
    act(() => fake.set("unauthorized"))
    expect(result.current).toBe(false)
  })

  it("is never offline on desktop", () => {
    fake.env = "tauri"
    fake.set("reconnecting")
    expect(getWebOfflineSnapshot()).toBe(false)
    const { result } = renderHook(() => useWebOffline())
    expect(result.current).toBe(false)
  })
})
