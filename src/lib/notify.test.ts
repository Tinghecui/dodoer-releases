import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  recordAlert: vi.fn(),
  resolveAlert: vi.fn(),
  dismiss: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: {
    error: h.error,
    warning: h.warning,
    info: h.info,
    dismiss: h.dismiss,
  },
}))
vi.mock("@/contexts/alert-context", () => ({
  recordAlert: h.recordAlert,
  resolveAlert: h.resolveAlert,
}))

import { dismissNotification, notify, resolveNotification } from "./notify"

beforeEach(() => {
  h.error.mockClear()
  h.warning.mockClear()
  h.info.mockClear()
  h.recordAlert.mockClear()
  h.resolveAlert.mockClear()
  h.dismiss.mockClear()
})

describe("notify", () => {
  it("raises the toast and records it in the alert list, under one key", () => {
    notify({
      level: "error",
      key: "acp-error:c1:process_exited",
      title: "Codex exited unexpectedly.",
      description: "exit status 1",
      evidence: "stderr (last 1 lines):\n  panic",
    })
    expect(h.error).toHaveBeenCalledWith(
      "Codex exited unexpectedly.",
      expect.objectContaining({
        id: "acp-error:c1:process_exited",
        description: "exit status 1",
      })
    )
    // Evidence is machine output: the list's disclosure, never the toast.
    expect(h.error.mock.calls[0][1]).not.toHaveProperty("evidence")
    expect(h.recordAlert).toHaveBeenCalledWith({
      key: "acp-error:c1:process_exited",
      level: "error",
      message: "Codex exited unexpectedly.",
      detail: "exit status 1",
      evidence: "stderr (last 1 lines):\n  panic",
    })
  })

  it("clamps the toast's title too, so a long one cannot outgrow the screen (#1393)", () => {
    notify({
      level: "error",
      key: "k",
      title: Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"),
    })
    const options = h.error.mock.calls[0][1] as {
      classNames?: { title?: string }
    }
    expect(options.classNames?.title).toMatch(/line-clamp-\d/)
    expect(options.classNames?.title).toContain("break-words")
  })

  it("keeps an info message out of the alert list", () => {
    notify({ level: "info", key: "k", title: "Model rerouted" })
    expect(h.info).toHaveBeenCalledTimes(1)
    expect(h.recordAlert).not.toHaveBeenCalled()
  })

  it("grades the toast by level", () => {
    notify({ level: "warning", key: "k", title: "Fast mode turned off" })
    expect(h.warning).toHaveBeenCalledTimes(1)
    expect(h.error).not.toHaveBeenCalled()
    expect(h.recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warning" })
    )
  })

  it("puts the first two actions on the toast and the lasting ones in the list", () => {
    const signIn = vi.fn()
    const retry = vi.fn()
    notify({
      level: "error",
      key: "k",
      title: "Authentication required.",
      actions: [
        { label: "Sign in", onClick: signIn },
        { label: "Retry", onClick: retry, toastOnly: true },
      ],
    })
    const options = h.error.mock.calls[0][1]
    expect(options.action).toEqual({ label: "Sign in", onClick: signIn })
    expect(options.cancel).toEqual({ label: "Retry", onClick: retry })
    // "Retry" acts on the moment — only the toast carries it.
    const { actions } = h.recordAlert.mock.calls[0][0]
    expect(actions).toEqual([{ label: "Sign in", run: signIn }])
  })

  it("replaces every field of a toast it updates", () => {
    // sonner merges an update into the toast already on screen: a button or a
    // line left out would survive from the previous message.
    const first = vi.fn()
    notify({
      level: "error",
      key: "k",
      title: "Codex connection failed",
      description: "not installed",
      actions: [
        { label: "Open Agents settings", onClick: first },
        { label: "Retry", onClick: first, toastOnly: true },
      ],
    })
    const retry = vi.fn()
    notify({
      level: "error",
      key: "k",
      title: "Codex connection failed",
      actions: [{ label: "Retry", onClick: retry, toastOnly: true }],
    })
    const update = h.error.mock.calls[1][1]
    expect(update).toMatchObject({
      id: "k",
      action: { label: "Retry", onClick: retry },
    })
    for (const field of ["description", "cancel"]) {
      expect(update).toHaveProperty(field)
      expect(update[field]).toBeUndefined()
    }
    // classNames 整个换掉（#1393 起总带标题的限行），上一条的 description 样式不留。
    expect(update.classNames).not.toHaveProperty("description")
  })

  it("gives the toast's two slots to toast-only actions when more are offered", () => {
    // A lasting action is kept in the list anyway; a toast-only one has
    // nowhere else to go.
    const signIn = vi.fn()
    const retry = vi.fn()
    const newSession = vi.fn()
    notify({
      level: "error",
      key: "k",
      title: "Session lost",
      actions: [
        { label: "Sign in", onClick: signIn },
        { label: "Retry", onClick: retry, toastOnly: true },
        { label: "New session", onClick: newSession, toastOnly: true },
      ],
    })
    const options = h.error.mock.calls[0][1]
    expect(options.action).toEqual({ label: "Retry", onClick: retry })
    expect(options.cancel).toEqual({
      label: "New session",
      onClick: newSession,
    })
    expect(h.recordAlert.mock.calls[0][0].actions).toEqual([
      { label: "Sign in", run: signIn },
    ])
  })

  it("only updates the list entry for a bell-only follow-up", () => {
    notify({
      level: "error",
      key: "k",
      title: "Authentication required.",
      evidence: "stderr",
      bellOnly: true,
    })
    expect(h.error).not.toHaveBeenCalled()
    expect(h.recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({ key: "k", evidence: "stderr" })
    )
  })

  it("drops blank supporting text instead of rendering an empty line", () => {
    notify({
      level: "warning",
      key: "k",
      title: "Heads up",
      description: "   ",
      evidence: "\n",
    })
    expect(h.warning.mock.calls[0][1].description).toBeUndefined()
    const alert = h.recordAlert.mock.calls[0][0]
    expect(alert).not.toHaveProperty("detail")
    expect(alert).not.toHaveProperty("evidence")
    expect(alert).not.toHaveProperty("actions")
  })
})

describe("taking a notification back", () => {
  it("dismissing only takes the toast off the screen", () => {
    dismissNotification("k")
    expect(h.dismiss).toHaveBeenCalledWith("k")
    expect(h.resolveAlert).not.toHaveBeenCalled()
  })

  it("resolving takes the toast and the alert list entry away (#141)", () => {
    resolveNotification("acp-connect:tab")
    expect(h.dismiss).toHaveBeenCalledWith("acp-connect:tab")
    expect(h.resolveAlert).toHaveBeenCalledWith("acp-connect:tab")
  })
})

describe("raising a notification again right after taking it back (#1604)", () => {
  const errorId = (call: number) =>
    (h.error.mock.calls[call][1] as { id: string }).id

  it("gives the new toast its own id, so the old one's exit cannot take it along", () => {
    const key = "acp-connect:retry-tab"
    notify({ level: "error", key, title: "Claude Code 连接失败" })
    expect(errorId(0)).toBe(key)

    // 点「重试」：新的一次连接开始，先把旧弹窗收掉……
    resolveNotification(key)
    expect(h.dismiss).toHaveBeenLastCalledWith(key)
    // ……紧接着又失败，同一个 key 再弹一次。
    notify({ level: "error", key, title: "Claude Code 连接失败" })
    const second = errorId(1)
    expect(second).not.toBe(key)
    // 告警列表还是按 key 记，不会多出一条。
    expect(h.recordAlert).toHaveBeenLastCalledWith(
      expect.objectContaining({ key })
    )

    // 再收一次，收的是屏幕上现在那条。
    resolveNotification(key)
    expect(h.dismiss).toHaveBeenLastCalledWith(second)
    expect(h.resolveAlert).toHaveBeenLastCalledWith(key)

    // 连点第三次也一样：每次都是一条新的、没被收过的弹窗。
    notify({ level: "error", key, title: "Claude Code 连接失败" })
    const third = errorId(2)
    expect(third).not.toBe(key)
    expect(third).not.toBe(second)
  })

  it("keeps updating the same toast while it has not been taken back", () => {
    const key = "acp-connect:update-tab"
    notify({ level: "error", key, title: "a" })
    notify({ level: "error", key, title: "b" })
    expect(errorId(0)).toBe(errorId(1))
    dismissNotification(key)
    notify({ level: "warning", key, title: "c" })
    const after = (h.warning.mock.calls[0][1] as { id: string }).id
    expect(after).not.toBe(key)
    notify({ level: "warning", key, title: "d" })
    expect((h.warning.mock.calls[1][1] as { id: string }).id).toBe(after)
  })
})
