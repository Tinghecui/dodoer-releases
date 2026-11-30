import { describe, expect, it, vi } from "vitest"

import type { ConnectionStatus } from "@/lib/types"

import { forwardAsPrompt } from "./forward-connect"

function run(
  status: ConnectionStatus | null,
  opts: { isActive?: boolean; canConnect?: boolean } = {}
) {
  const calls: string[] = []
  const deps = {
    enqueue: vi.fn(() => calls.push("enqueue")),
    focus: vi.fn(() => calls.push("focus")),
    reconnectInBackground: vi.fn(() => calls.push("background")),
  }
  forwardAsPrompt({
    ...deps,
    status,
    isActive: opts.isActive ?? true,
    canConnect: opts.canConnect ?? true,
  })
  return calls
}

describe("forwardAsPrompt（#1819）", () => {
  it("连接断开时入队后把当前标签的连接拉起来", () => {
    expect(run("disconnected")).toEqual(["enqueue", "focus"])
    expect(run("error")).toEqual(["enqueue", "focus"])
    expect(run(null)).toEqual(["enqueue", "focus"])
  })

  it("后台标签断开时在后台重连", () => {
    expect(run("disconnected", { isActive: false })).toEqual([
      "enqueue",
      "background",
    ])
  })

  it("连着、正在连或正在跑一轮时只入队，不重复连接", () => {
    expect(run("connected")).toEqual(["enqueue"])
    expect(run("connecting")).toEqual(["enqueue"])
    expect(run("prompting")).toEqual(["enqueue"])
  })

  it("没有可用的智能体时只入队，不去连", () => {
    expect(run("disconnected", { canConnect: false })).toEqual(["enqueue"])
    expect(run("disconnected", { canConnect: false, isActive: false })).toEqual(
      ["enqueue"]
    )
  })
})
