import { act, render } from "@testing-library/react"
import { Toaster, toast } from "sonner"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("@/contexts/alert-context", () => ({
  recordAlert: vi.fn(),
  resolveAlert: vi.fn(),
}))

import { notify, resolveNotification } from "./notify"

const wait = (ms: number) =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))

afterEach(async () => {
  vi.unstubAllGlobals()
  // 让被收掉的弹窗把 200ms 的退场定时器跑完，别拖到环境拆掉以后。
  toast.dismiss()
  await wait(300)
})

/**
 * #1933：一次发送连两次，第二次开头收掉第一条「连接失败」，紧接着又弹一条。
 * sonner 收弹窗走 requestAnimationFrame，加弹窗走 setTimeout，两者谁先谁后
 * 没有保证。这里让 rAF 抢在 setTimeout 前面（排成微任务），复现「收」比
 * 「弹」先到达弹窗列表的那种顺序。
 */
describe("收掉弹窗后马上同 key 再弹（真 sonner）", () => {
  it("收的动作抢在弹出前面时，屏幕上也只剩一条", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0))
      return 1
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})
    render(<Toaster />)

    const key = "acp-connect:race-tab"
    await act(async () => {
      notify({ level: "error", key, title: "Claude Code 连接失败" })
      // 第二次连接开头：收掉上一条……
      resolveNotification(key)
      // ……预检又失败，同一个 key 再弹一次。
      await Promise.resolve()
      notify({ level: "error", key, title: "Claude Code 连接失败" })
    })
    // 等退场动画（sonner 200ms）跑完。
    await wait(400)

    const shown = document.querySelectorAll("[data-sonner-toast]")
    expect(shown).toHaveLength(1)
  })
})
