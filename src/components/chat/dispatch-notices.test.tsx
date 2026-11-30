import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  listDispatchQueue: vi.fn(),
  cancelDispatchQueueItem: vi.fn(),
  listDispatchAnswers: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

const handlers = new Map<string, (p: unknown) => void>()
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn((event: string, handler: (p: unknown) => void) => {
    handlers.set(event, handler)
    return Promise.resolve(() => handlers.delete(event))
  }),
  onTransportReconnect: vi.fn(() => null),
}))

import { DispatchNotices } from "./dispatch-notices"
import zhCNMessages from "@/i18n/messages/zh-CN.json"
import {
  cancelDispatchQueueItem,
  listDispatchAnswers,
  listDispatchQueue,
} from "@/lib/api"
import { toast } from "sonner"
import type { DispatchAnswerRecord, DispatchQueuedMessage } from "@/lib/types"

const mockListQueue = vi.mocked(listDispatchQueue)
const mockCancel = vi.mocked(cancelDispatchQueueItem)
const mockListAnswers = vi.mocked(listDispatchAnswers)

function queued(
  id: string,
  text: string,
  sessionId = 42
): DispatchQueuedMessage {
  return {
    queue_id: id,
    session_id: sessionId,
    text,
    created_at: "2026-11-30T08:00:00Z",
    status: "waiting",
  }
}

function answered(
  overrides: Partial<DispatchAnswerRecord> = {}
): DispatchAnswerRecord {
  return {
    conversation_id: 42,
    shown_on: 42,
    dispatcher_conversation_id: 9,
    prompt_id: "question:q1",
    kind: "question",
    answer: "q1: 用方案 A",
    authorization: "你帮我回，选 A",
    answered_at: "2026-11-30T08:01:00Z",
    ...overrides,
  }
}

function renderZh(conversationId: number | null = 42) {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
      <DispatchNotices conversationId={conversationId} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  mockListQueue.mockResolvedValue([])
  mockListAnswers.mockResolvedValue([])
})

describe("DispatchNotices", () => {
  it("draws nothing when the dispatcher has nothing queued or answered", async () => {
    const { container } = renderZh()
    await waitFor(() => expect(mockListQueue).toHaveBeenCalledWith(42))
    expect(container).toBeEmptyDOMElement()
  })

  it("lists the dispatcher's queued messages above the composer, in order", async () => {
    mockListQueue.mockResolvedValue([
      queued("q42-1-1", "第一句"),
      queued("q42-1-2", "第二句"),
    ])
    const { container } = renderZh()

    expect(await screen.findByText("调度员排队的消息")).toBeInTheDocument()
    const items = container.querySelectorAll("[data-dispatch-queue-item]")
    expect([...items].map((el) => el.textContent)).toEqual(["第一句", "第二句"])
  })

  it("cancels one queued message from its own button", async () => {
    mockListQueue.mockResolvedValue([
      queued("q42-1-1", "第一句"),
      queued("q42-1-2", "第二句"),
    ])
    mockCancel.mockResolvedValue(true)
    renderZh()

    await screen.findByText("第一句")
    const buttons = screen.getAllByRole("button", { name: "取消这条排队消息" })
    fireEvent.click(buttons[0])

    await waitFor(() => expect(mockCancel).toHaveBeenCalledWith("q42-1-1"))
    await waitFor(() =>
      expect(screen.queryByText("第一句")).not.toBeInTheDocument()
    )
    expect(screen.getByText("第二句")).toBeInTheDocument()
  })

  it("says so when the message went out before the cancel", async () => {
    mockListQueue.mockResolvedValue([queued("q42-1-1", "第一句")])
    mockCancel.mockResolvedValue(false)
    renderZh()

    fireEvent.click(
      await screen.findByRole("button", { name: "取消这条排队消息" })
    )
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith("这条消息已经发出去了，取消不了")
    )
  })

  it("follows the backend's queue broadcast for this conversation only", async () => {
    renderZh()
    await waitFor(() =>
      expect(handlers.get("dispatch-queue://changed")).toBeDefined()
    )

    act(() =>
      handlers.get("dispatch-queue://changed")!({
        conversation_id: 7,
        items: [queued("q7-1-1", "别的会话的", 7)],
      })
    )
    expect(screen.queryByText("别的会话的")).not.toBeInTheDocument()

    act(() =>
      handlers.get("dispatch-queue://changed")!({
        conversation_id: 42,
        items: [queued("q42-1-3", "新排的")],
      })
    )
    expect(await screen.findByText("新排的")).toBeInTheDocument()

    // 发出去了：后端广播一个空列表，提示随之消失。
    act(() =>
      handlers.get("dispatch-queue://changed")!({
        conversation_id: 42,
        items: [],
      })
    )
    await waitFor(() =>
      expect(screen.queryByText("新排的")).not.toBeInTheDocument()
    )
  })

  it("marks a prompt the dispatcher answered, with the user's words", async () => {
    mockListAnswers.mockResolvedValue([answered()])
    renderZh()

    expect(await screen.findByText("由调度员代答")).toBeInTheDocument()
    expect(screen.getByText(/提问：q1: 用方案 A/)).toBeInTheDocument()
    expect(screen.getByText("授权原话：你帮我回，选 A")).toBeInTheDocument()
  })

  it("adds an answer recorded live, including one for a child shown here", async () => {
    renderZh()
    await waitFor(() =>
      expect(handlers.get("dispatch-answer://recorded")).toBeDefined()
    )

    act(() =>
      handlers.get("dispatch-answer://recorded")!(
        answered({
          conversation_id: 77,
          shown_on: 42,
          prompt_id: "permission:c1:r1",
          kind: "permission",
          answer: "Allow (allow)",
          authorization: "权限你直接批",
        })
      )
    )
    expect(
      await screen.findByText(/权限请求：Allow \(allow\)/)
    ).toBeInTheDocument()
    expect(screen.getByText("授权原话：权限你直接批")).toBeInTheDocument()

    // 别的会话的代答不画在这里。
    act(() =>
      handlers.get("dispatch-answer://recorded")!(
        answered({
          conversation_id: 5,
          shown_on: 5,
          prompt_id: "plan:p9",
          authorization: "别处的授权",
        })
      )
    )
    expect(screen.queryByText(/别处的授权/)).not.toBeInTheDocument()
  })

  it("lets the user put an answer record away", async () => {
    mockListAnswers.mockResolvedValue([
      answered({ prompt_id: "plan:p2", kind: "plan", answer: "approve" }),
    ])
    renderZh()

    fireEvent.click(await screen.findByRole("button", { name: "知道了" }))
    await waitFor(() =>
      expect(screen.queryByText("由调度员代答")).not.toBeInTheDocument()
    )
  })
})
