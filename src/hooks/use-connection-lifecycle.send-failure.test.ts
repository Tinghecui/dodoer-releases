/**
 * A failed `sendPrompt` must be user-visible.
 *
 * The composer clears itself synchronously on send (fire-and-forget), so a
 * rejection with no toast — e.g. the plain-text 413 axum's `DefaultBodyLimit`
 * returns for an oversized `/acp_prompt` body, or a `prompt_hydration`
 * failure for a deleted upload — used to look like the message simply
 * vanished. These tests pin the two contractual behaviors of the catch
 * branch in `useConnectionLifecycle.handleSend`:
 *
 * 1. `TurnBusyError` is NOT an error: it routes to `onTurnInProgress` (the
 *    caller re-queues the draft) with no toast.
 * 2. Everything else surfaces as a `sendPromptFailed` error toast, preferring
 *    the structured backend message when one is present — except images too
 *    big for one message to the agent, which get their own localized toast.
 */

import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { TurnBusyError } from "@/lib/turn-busy"

const toastError = vi.fn()

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastError(...args),
    success: vi.fn(),
    warning: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  },
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

// 状态按钮的告警列表：按 key 记，和真的 AlertProvider 一样同 key 覆盖、收回删除。
const alerts = vi.hoisted(() => new Map<string, string>())
vi.mock("@/contexts/alert-context", () => ({
  recordAlert: (input: { key?: string; message: string }) => {
    if (input.key) alerts.set(input.key, input.message)
  },
  resolveAlert: (key: string) => {
    alerts.delete(key)
  },
}))

const sendPrompt = vi.fn()

vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => ({
    setActiveKey: vi.fn(),
    releaseActiveKey: vi.fn(),
    touchActivity: vi.fn(),
    detach: vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock("@/contexts/task-context", () => ({
  useTaskContext: () => ({
    addTask: vi.fn(),
    updateTask: vi.fn(),
    removeTask: vi.fn(),
  }),
}))

vi.mock("@/hooks/use-connection", () => ({
  useConnection: () => ({
    status: "connected",
    selectorsReady: true,
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    sendPrompt,
    setMode: vi.fn().mockResolvedValue(undefined),
    setConfigOption: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    respondPermission: vi.fn().mockResolvedValue(undefined),
    modes: null,
    configOptions: null,
    hasCachedSelectors: true,
    isViewer: false,
    backgroundOutstanding: 0,
    asyncTasks: [],
    remoteControl: null,
    delegatedChildren: [],
  }),
}))

import {
  queueAwaitsResend,
  resolveWillResendAlert,
  useConnectionLifecycle,
} from "@/hooks/use-connection-lifecycle"

function draft() {
  return {
    blocks: [{ type: "text" as const, text: "hello" }],
    displayText: "hello",
  }
}

function renderLifecycle() {
  return renderHook(() =>
    useConnectionLifecycle({
      contextKey: "ctx-1",
      agentType: "claude_code",
      isActive: true,
    })
  )
}

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
}

describe("useConnectionLifecycle send-failure surfacing", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 「会自动发出」的会话记在模块里，上一个用例留下的不带到下一个
    resolveWillResendAlert("ctx-1")
    alerts.clear()
  })

  // #3455：断网时发的进了排队区、告警写「连接恢复后会自动发出」；联网后排队区
  // 自动重发成功，这条告警要跟着收掉，不能一直挂在状态按钮上。
  it("takes the will-resend alert back once the resent message goes out", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    document.documentElement.lang = "zh-CN"
    sendPrompt.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    const onSendFailed = vi.fn(() => "auto_resend" as const)

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft(), null, { onSendFailed })
      await flush()
    })
    expect(alerts.get("send-failed:ctx-1")).toContain("连接恢复后会自动发出")

    sendPrompt.mockResolvedValueOnce(undefined)
    await act(async () => {
      result.current.handleSend(draft(), null, { onSendFailed })
      await flush()
    })
    expect(alerts.has("send-failed:ctx-1")).toBe(false)
    document.documentElement.lang = ""
    consoleError.mockRestore()
  })

  // #3455 返工：已保存的会话由服务端排队区重发，不再经过 handleSend；面板在
  // 排队区里没有等着发的消息了（或服务器回传收到了）时收掉这条告警。
  it("lets the panel take the will-resend alert back when the server queue sent it", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    sendPrompt.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    const onSendFailed = vi.fn(() => "auto_resend" as const)

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft(), null, { onSendFailed })
      await flush()
    })
    expect(alerts.has("send-failed:ctx-1")).toBe(true)

    resolveWillResendAlert("ctx-1")
    expect(alerts.has("send-failed:ctx-1")).toBe(false)
    consoleError.mockRestore()
  })

  it("leaves a plain send failure's alert when the panel clears will-resend ones", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    sendPrompt.mockRejectedValueOnce({
      code: "http_error",
      message: "HTTP 413",
    })

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft())
      await flush()
    })
    resolveWillResendAlert("ctx-1")
    expect(alerts.get("send-failed:ctx-1")).toContain("HTTP 413")
    consoleError.mockRestore()
  })

  it("counts queued and offline-failed messages as still waiting to go out", () => {
    expect(queueAwaitsResend([])).toBe(false)
    expect(queueAwaitsResend([{ failed: false }])).toBe(true)
    expect(queueAwaitsResend([{ failed: true, failure: "offline" }])).toBe(true)
    expect(queueAwaitsResend([{ failed: true, failure: "send_failed" }])).toBe(
      false
    )
  })

  // 没说会自动发出的失败（服务器拒收这类）不是这次发出去的那条，告警留着。
  it("keeps a plain send failure's alert after a later send succeeds", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    sendPrompt.mockRejectedValueOnce({
      code: "http_error",
      message: "HTTP 413",
    })

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft())
      await flush()
    })
    sendPrompt.mockResolvedValueOnce(undefined)
    await act(async () => {
      result.current.handleSend(draft())
      await flush()
    })
    expect(alerts.get("send-failed:ctx-1")).toContain("HTTP 413")
    consoleError.mockRestore()
  })

  it("toasts a structured backend error with its message", async () => {
    // Shape produced by the web transport for a JSON `AppCommandError`
    // response — e.g. a prompt_hydration failure for a deleted upload.
    sendPrompt.mockRejectedValue({
      code: "task_execution_failed",
      message: "image attachment unavailable: /uploads/x.png",
    })
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft())
      await flush()
    })

    expect(toastError).toHaveBeenCalledTimes(1)
    expect(String(toastError.mock.calls[0][0])).toContain(
      "image attachment unavailable: /uploads/x.png"
    )
    consoleError.mockRestore()
  })

  it("toasts the fallback shape the transport builds for a plain-text 413", async () => {
    // `web-transport` falls back to `{ message: "HTTP 413" }` when the
    // response body isn't JSON (axum's DefaultBodyLimit rejection).
    sendPrompt.mockRejectedValue({ code: "http_error", message: "HTTP 413" })
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft())
      await flush()
    })

    expect(toastError).toHaveBeenCalledTimes(1)
    expect(String(toastError.mock.calls[0][0])).toContain("HTTP 413")
    consoleError.mockRestore()
  })

  it("invokes onSendFailed (after the toast) so the caller can settle optimistic state", async () => {
    const error = { code: "http_error", message: "HTTP 413" }
    sendPrompt.mockRejectedValue(error)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const calls: string[] = []
    toastError.mockImplementation(() => calls.push("toast"))
    const onSendFailed = vi.fn(() => {
      calls.push("onSendFailed")
    })

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft(), null, { onSendFailed })
      await flush()
    })

    expect(onSendFailed).toHaveBeenCalledTimes(1)
    expect(onSendFailed).toHaveBeenCalledWith(error)
    // Toast first, then the state rollback — the rollback must not hide the
    // failure from the user.
    expect(calls).toEqual(["toast", "onSendFailed"])
    consoleError.mockRestore()
  })

  it("says in the user's language that the images are too big for the agent", async () => {
    // The Tauri shape: `AcpError::PromptImagesTooLarge`'s Display string.
    const error =
      "the images in this message are too big for the agent to accept " +
      "(32.0 MiB once encoded, the limit is 30 MiB). Send fewer or smaller images."
    sendPrompt.mockRejectedValue(error)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const onSendFailed = vi.fn()

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft(), null, { onSendFailed })
      await flush()
    })

    expect(toastError).toHaveBeenCalledTimes(1)
    expect(String(toastError.mock.calls[0][0])).toBe(
      'errors.promptImagesTooLarge:{"size":"32.0","limit":"30"}'
    )
    expect(onSendFailed).toHaveBeenCalledWith(error)
    consoleError.mockRestore()
  })

  it("routes TurnBusyError to onTurnInProgress with no toast and no onSendFailed", async () => {
    sendPrompt.mockRejectedValue(new TurnBusyError())
    const onTurnInProgress = vi.fn()
    const onSendFailed = vi.fn()

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft(), null, {
        onTurnInProgress,
        onSendFailed,
      })
      await flush()
    })

    expect(onTurnInProgress).toHaveBeenCalledTimes(1)
    expect(onSendFailed).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  // #984：远程窗口发消息的请求没等到回应（超时、断线），服务器其实可能已经收下了。
  it("tells the caller a send that got no answer may have been delivered", async () => {
    const error = {
      code: "network_error",
      message: "Remote HTTP request failed",
      detail: "operation timed out",
    }
    sendPrompt.mockRejectedValue(error)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const onSendFailed = vi.fn(() => undefined)

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft(), null, { onSendFailed })
      await flush()
    })

    expect(onSendFailed).toHaveBeenCalledWith(error, { uncertain: true })
    // 调用方没确认送达：照样提示失败，消息留在排队区。
    expect(toastError).toHaveBeenCalledTimes(1)
    consoleError.mockRestore()
  })

  // #1888：网页版断线时不再有弹框挡着，人能点发送。智能体那边的连接状态
  // 不跟着事件通道变，还是「已连上」，发送照常去请求，浏览器直接报网络错
  // （Chrome 是 Failed to fetch，iPhone 的 Safari 是 Load failed）。这条要算
  // 「没确认送达」交回调用方：会话面板把它放回排队区标成失败、带重试，
  // 同时弹失败提示，消息不会悄悄消失。
  it.each(["Failed to fetch", "Load failed"])(
    "hands a send made while the web link is down (%s) back as undelivered",
    async (message) => {
      const error = new TypeError(message)
      sendPrompt.mockRejectedValue(error)
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {})
      const onSendFailed = vi.fn(() => undefined)

      const { result } = renderLifecycle()
      await act(async () => {
        result.current.handleSend(draft(), null, { onSendFailed })
        await flush()
      })

      expect(onSendFailed).toHaveBeenCalledTimes(1)
      expect(onSendFailed).toHaveBeenCalledWith(error, { uncertain: true })
      expect(toastError).toHaveBeenCalledTimes(1)
      consoleError.mockRestore()
    }
  )

  // #1962：断网时发的，调用方把它放回排队区、连接恢复后自动重发：提示要照实说
  // 会自动发出，不说「发送失败」。
  it("says the message goes out once the link is back when the caller will resend it", async () => {
    const error = new TypeError("Failed to fetch")
    sendPrompt.mockRejectedValue(error)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    document.documentElement.lang = "zh-CN"
    const onSendFailed = vi.fn(() => "auto_resend" as const)

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft(), null, { onSendFailed })
      await flush()
    })

    expect(onSendFailed).toHaveBeenCalledTimes(1)
    expect(toastError).toHaveBeenCalledTimes(1)
    const title = String(toastError.mock.calls[0][0])
    expect(title).toContain("连接恢复后会自动发出")
    expect(title).not.toContain("sendPromptFailed")
    document.documentElement.lang = ""
    consoleError.mockRestore()
  })

  // #2899：服务停着，门户的反代回了没有 JSON 体的 502、503。请求没进服务器，
  // 调用方会放回排队区、联网后自动重发：提示要先问过调用方再说会自动发出，
  // 不弹「发送失败：HTTP 502」。
  it.each(["HTTP 502", "HTTP 503"])(
    "says a send refused by the proxy (%s) goes out once the link is back",
    async (message) => {
      const error = { code: "network_error", message }
      sendPrompt.mockRejectedValue(error)
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {})
      document.documentElement.lang = "zh-CN"
      const onSendFailed = vi.fn(() => "auto_resend" as const)

      const { result } = renderLifecycle()
      await act(async () => {
        result.current.handleSend(draft(), null, { onSendFailed })
        await flush()
      })

      expect(onSendFailed).toHaveBeenCalledTimes(1)
      expect(onSendFailed).toHaveBeenCalledWith(error)
      expect(toastError).toHaveBeenCalledTimes(1)
      const title = String(toastError.mock.calls[0][0])
      expect(title).toContain("连接恢复后会自动发出")
      expect(title).not.toContain(message)
      document.documentElement.lang = ""
      consoleError.mockRestore()
    }
  )

  it("does not toast a failure when the caller saw the server take the message", async () => {
    sendPrompt.mockRejectedValue({
      code: "network_error",
      message: "Remote HTTP request failed",
    })
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const onSendFailed = vi.fn(() => "delivered" as const)

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft(), null, { onSendFailed })
      await flush()
    })

    expect(onSendFailed).toHaveBeenCalledTimes(1)
    expect(toastError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it("keeps a server's refusal a plain failure", async () => {
    const error = {
      code: "network_error",
      message: "Remote returned HTTP 413 Payload Too Large",
    }
    sendPrompt.mockRejectedValue(error)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const onSendFailed = vi.fn(() => "delivered" as const)

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft(), null, { onSendFailed })
      await flush()
    })

    expect(onSendFailed).toHaveBeenCalledWith(error)
    expect(toastError).toHaveBeenCalledTimes(1)
    consoleError.mockRestore()
  })

  // #2493：分叉没存上的连接拒发（后端 `AcpError::ForkUnsaved`）。说清楚这条没发出、
  // 对话在重新连接，并把消息交回调用方放回排队区。
  it.each([
    [
      "Tauri string",
      "the fork was not saved, so this conversation is out of step with its agent; reopen it. Nothing was sent",
    ],
    [
      "web error body",
      {
        code: "invalid_input",
        message:
          "the fork was not saved, so this conversation is out of step with its agent; reopen it. Nothing was sent",
      },
    ],
  ])(
    "says a send refused after an unsaved fork was not sent (%s)",
    async (_name, error) => {
      sendPrompt.mockRejectedValue(error)
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {})
      document.documentElement.lang = "zh-CN"
      const onSendFailed = vi.fn()

      const { result } = renderLifecycle()
      await act(async () => {
        result.current.handleSend(draft(), null, { onSendFailed })
        await flush()
      })

      expect(toastError).toHaveBeenCalledTimes(1)
      const title = String(toastError.mock.calls[0][0])
      expect(title).toBe(
        "分叉没有保存，这条消息没有发出，对话正在重新连接。消息已放回排队区。"
      )
      expect(title).not.toContain("sendPromptFailed")
      expect(onSendFailed).toHaveBeenCalledTimes(1)
      expect(onSendFailed).toHaveBeenCalledWith(error)
      document.documentElement.lang = ""
      consoleError.mockRestore()
    }
  )

  it("does not toast on a successful send", async () => {
    sendPrompt.mockResolvedValue(undefined)

    const { result } = renderLifecycle()
    await act(async () => {
      result.current.handleSend(draft())
      await flush()
    })

    expect(sendPrompt).toHaveBeenCalledTimes(1)
    expect(toastError).not.toHaveBeenCalled()
  })
})
