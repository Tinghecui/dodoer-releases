import {
  act,
  fireEvent,
  render,
  screen,
  cleanup,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import type { QueuedMessage } from "@/hooks/use-message-queue"
import {
  EDIT_REFRESH_UNSENT_MESSAGE,
  LEGACY_UNCERTAIN_SEND_MESSAGE,
  SERVER_ENQUEUED_FAILED_MESSAGE,
} from "@/lib/cowork/message-queue-storage"

import { MessageQueueDisplay } from "./message-queue-display"

// Catch the `onReorder` the display hands `Reorder.Group`, so a test can
// emit a drag result without driving pointer events.
const reorderGroup = vi.hoisted(() => {
  const state = {
    onReorder: null as null | ((items: QueuedMessage[]) => void),
    capture(fn: unknown) {
      state.onReorder = fn as (items: QueuedMessage[]) => void
    },
  }
  return state
})
vi.mock("motion/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("motion/react")>()
  const Group = (props: Parameters<typeof actual.Reorder.Group>[0]) => {
    reorderGroup.capture(props.onReorder)
    return <actual.Reorder.Group {...props} />
  }
  return { ...actual, Reorder: { ...actual.Reorder, Group } }
})

const TQ = enMessages.Folder.chat.messageQueue

function item(id: string, text: string): QueuedMessage {
  return {
    id,
    draft: { blocks: [{ type: "text", text }], displayText: text },
    modeId: null,
  }
}

/** A queued draft that carries an attachment — only the native wire takes it. */
function itemWithAttachment(id: string, text: string): QueuedMessage {
  return {
    id,
    draft: {
      blocks: [
        { type: "text", text },
        {
          type: "resource",
          uri: "clipboard://shot.png-1",
          mime_type: "image/png",
          text: null,
          blob: "QUJD",
        },
      ],
      displayText: text,
    },
    modeId: null,
  }
}

function renderDisplay(
  props: Partial<React.ComponentProps<typeof MessageQueueDisplay>> = {}
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MessageQueueDisplay
        queue={[item("q1", "use pnpm"), item("q2", "run the tests")]}
        onReorder={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        editingItemId={null}
        {...props}
      />
    </NextIntlClientProvider>
  )
}

afterEach(cleanup)

describe("MessageQueueDisplay click-to-insert", () => {
  // #3519：没有中途送达通道（实时反馈没开、智能体不支持、不在回合中）时，
  // 「引导」点不了，就不画出来，上方说明也不再提「引导」。
  it("hides the Steer button and its promise without a steering handler", () => {
    const { container } = renderDisplay()
    expect(screen.queryAllByRole("button", { name: "Steer" })).toHaveLength(0)
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint).toHaveTextContent(TQ.hintNoSteer)
    expect(hint).not.toHaveTextContent(TQ.steer)
  })

  it("says the same thing in the hint and the button title (native)", () => {
    const { container } = renderDisplay({
      onSteerItem: vi.fn(async () => {}),
      steerChannel: "native",
    })
    expect(container.querySelector("[data-queue-hint]")).toHaveTextContent(
      TQ.hint
    )
    const buttons = screen.getAllByRole("button", { name: "Steer" })
    buttons.forEach((button) => {
      expect(button).toBeEnabled()
      expect(button).toHaveAttribute("title", TQ.steerItemNow)
    })
  })

  it("says the same thing in the hint and the button title (pull)", () => {
    const { container } = renderDisplay({
      onSteerItem: vi.fn(async () => {}),
      steerChannel: "pull",
    })
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint).toHaveTextContent(TQ.hintPull)
    expect(hint).not.toHaveTextContent(TQ.hint)
    const buttons = screen.getAllByRole("button", { name: "Steer" })
    buttons.forEach((button) =>
      expect(button).toHaveAttribute("title", TQ.steerItemAsNote)
    )
  })

  it("keeps the Chinese hint free of the steer promise without a channel", () => {
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <MessageQueueDisplay
          queue={[item("q1", "use pnpm")]}
          onReorder={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          editingItemId={null}
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("button", { name: "引导" })).toBeNull()
    expect(container.querySelector("[data-queue-hint]")).not.toHaveTextContent(
      "引导"
    )
  })

  it("shows the rule above numbered rows and renumbers the remaining queue", () => {
    const onSteerItem = vi.fn()
    const { container, rerender } = renderDisplay({
      onSteerItem,
      steerChannel: "native",
    })
    expect(container.querySelector("[data-queue-hint]")).toHaveTextContent(
      TQ.hint
    )
    expect(
      Array.from(container.querySelectorAll("[data-queue-item]")).map((row) =>
        row.getAttribute("data-queue-item")
      )
    ).toEqual(["1", "2"])
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageQueueDisplay
          queue={[item("q2", "run the tests")]}
          onReorder={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          editingItemId={null}
          onSteerItem={onSteerItem}
        />
      </NextIntlClientProvider>
    )
    expect(container.querySelector('[data-queue-item="1"]')).toHaveTextContent(
      "run the tests"
    )
    expect(container.querySelector('[data-queue-item="2"]')).toBeNull()
  })

  it("renders the Chinese action text without hovering", () => {
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <MessageQueueDisplay
          queue={[item("q1", "use pnpm")]}
          onReorder={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          editingItemId={null}
          onSteerItem={vi.fn()}
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button", { name: "引导" })).toBeVisible()
  })

  it("hides the hint with an empty queue", () => {
    const { container } = renderDisplay({ queue: [] })
    expect(container.querySelector("[data-queue-hint]")).toBeNull()
  })

  it("inserts the row the button belongs to, with the native promise", async () => {
    const onSteerItem = vi.fn(async () => {})
    renderDisplay({ onSteerItem, steerChannel: "native" })

    const buttons = screen.getAllByTitle(TQ.steerItemNow)
    expect(buttons).toHaveLength(2)

    await userEvent.click(buttons[1])
    expect(onSteerItem).toHaveBeenCalledWith("q2")
  })

  it("keys the copy to the pull channel (waiting note, not an insert)", async () => {
    const onSteerItem = vi.fn(async () => {})
    renderDisplay({ onSteerItem, steerChannel: "pull" })

    // The insert label must not appear on a pull session — it would promise
    // an instant injection the channel can't deliver.
    expect(screen.queryByTitle(TQ.steerItemNow)).toBeNull()
    await userEvent.click(screen.getAllByTitle(TQ.steerItemAsNote)[0])
    expect(onSteerItem).toHaveBeenCalledWith("q1")
  })

  it("disables every row while an insert is in flight (single-flight)", async () => {
    let release: () => void = () => {}
    const onSteerItem = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    renderDisplay({ onSteerItem, steerChannel: "native" })

    const buttons = screen.getAllByTitle(TQ.steerItemNow) as HTMLButtonElement[]
    await userEvent.click(buttons[0])
    await waitFor(() => expect(onSteerItem).toHaveBeenCalledTimes(1))

    expect(buttons[1].disabled).toBe(true)
    // A second click while in flight must not race the same channel.
    await userEvent.click(buttons[1])
    expect(onSteerItem).toHaveBeenCalledTimes(1)

    release()
    await waitFor(() => expect(buttons[1].disabled).toBe(false))
  })

  it("admits only one insertion before React commits the disabled buttons", async () => {
    let release!: () => void
    const onSteerItem = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    renderDisplay({ onSteerItem, steerChannel: "native" })
    const buttons = screen.getAllByTitle(TQ.steerItemNow)
    act(() => {
      fireEvent.click(buttons[0])
      fireEvent.click(buttons[1])
    })
    expect(onSteerItem).toHaveBeenCalledTimes(1)
    await act(async () => {
      release()
    })
  })

  it("disables the note button on a pull row the channel cannot carry", () => {
    // The pull tool delivers text only, so the backend rejects a draft with
    // attachments there — the click could never insert anything. The row is
    // still sent whole (attachment included) by the queue's own flush.
    renderDisplay({
      queue: [item("q1", "use pnpm"), itemWithAttachment("q2", "look at this")],
      onSteerItem: vi.fn(async () => {}),
      steerChannel: "pull",
    })
    const buttons = screen.getAllByRole("button", { name: "Steer" })
    expect(buttons[0]).toBeEnabled()
    expect(buttons[1]).toBeDisabled()
    // #3519：点不了的那条写明为什么
    expect(buttons[1]).toHaveAttribute("title", TQ.steerItemBlocked)
  })

  it("keeps the attachment row insertable on the native wire", () => {
    renderDisplay({
      queue: [item("q1", "use pnpm"), itemWithAttachment("q2", "look at this")],
      onSteerItem: vi.fn(async () => {}),
      steerChannel: "native",
    })
    expect(screen.getAllByTitle(TQ.steerItemNow)).toHaveLength(2)
  })

  it("offers no insert for the row being edited (it is not shown)", () => {
    // While a row is under edit its real content lives in the composer, so
    // the row is hidden and with it the button that would send the stale
    // pre-edit draft.
    renderDisplay({
      onSteerItem: vi.fn(async () => {}),
      steerChannel: "native",
      editingItemId: "q1",
    })
    const buttons = screen.getAllByRole("button", { name: "Steer" })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toBeEnabled()
  })
})

// Cowork fork: a failed head holds everything behind it, so the generic
// "sent after this turn ends" would be untrue.
describe("MessageQueueDisplay with a failed head", () => {
  const failed = (id: string, text: string): QueuedMessage => ({
    ...item(id, text),
    failed: true,
  })

  it("says the first message failed and the rest wait for it", () => {
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm"), item("q2", "run the tests")],
      onRetry: vi.fn(),
    })
    const hints = container.querySelectorAll("[data-queue-hint]")
    expect(hints).toHaveLength(1)
    expect(hints[0]).toHaveTextContent(TQ.failedHeadHint)
    expect(hints[0]).not.toHaveTextContent(TQ.hintNoSteer)
    expect(hints[0]).toHaveAttribute("data-queue-blocked")
    // Nothing more to offer without a notice from the host.
    expect(container.querySelector("[data-queue-blocked-reason]")).toBeNull()
    expect(container.querySelector("[data-queue-blocked-action]")).toBeNull()
  })

  // #2823：读回来不确定送没送到的那条，原因按界面语言写，不混进中文
  it("explains an uncertain head in the UI language", () => {
    const { container } = renderDisplay({
      queue: [{ ...failed("q1", "use pnpm"), uncertain: true }],
      onRetry: vi.fn(),
    })
    const reason = container.querySelector("[data-queue-blocked-reason]")
    expect(reason).toHaveTextContent(TQ.uncertainSend)
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint?.textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/)
  })

  // #2823 \u8fd4\u5de5\uff1a\u4ea4\u7ed9\u670d\u52a1\u7aef\u7684\u4e0d\u786e\u5b9a\u6761\u76ee\uff0c\u670d\u52a1\u7aef\u5b58\u7684\u539f\u56e0\u662f\u90a3\u53e5\u4e2d\u6587\uff0c\u8bfb\u56de\u6765
  // \uff08onServer\uff09\u7167\u6837\u6309\u754c\u9762\u8bed\u8a00\u663e\u793a
  it("explains an uncertain item kept on the server in the UI language", () => {
    const { container } = renderDisplay({
      queue: [
        {
          ...failed("q1", "use pnpm"),
          onServer: true,
          failureMessage: LEGACY_UNCERTAIN_SEND_MESSAGE,
        },
      ],
      onRetry: vi.fn(),
    })
    const reason = container.querySelector("[data-queue-blocked-reason]")
    expect(reason).toHaveTextContent(TQ.uncertainSend)
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint?.textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/)
    expect(screen.getByText(TQ.sendFailed)).toHaveAttribute(
      "title",
      TQ.uncertainSend
    )
  })

  // #3493：编辑中刷新、放回排队区的那条明确是「没发出」，按界面语言显示，
  // 不说成「正在发送、不确定发出去没有」
  it("explains an edit-then-refresh unsent item in the UI language", () => {
    const { container } = renderDisplay({
      queue: [
        {
          ...failed("q1", "use pnpm"),
          onServer: true,
          failureMessage: EDIT_REFRESH_UNSENT_MESSAGE,
        },
      ],
      onRetry: vi.fn(),
    })
    const reason = container.querySelector("[data-queue-blocked-reason]")
    expect(reason).toHaveTextContent(TQ.editRefreshUnsent)
    expect(reason).not.toHaveTextContent(TQ.uncertainSend)
    expect(screen.getByText(TQ.sendFailed)).toHaveAttribute(
      "title",
      TQ.editRefreshUnsent
    )
  })

  // #2864：交给服务端时没带原因的，服务端补的是一句写死的中文；读回来也按
  // 界面语言显示，不在英文界面里夹中文
  it("explains a server-filled failure reason in the UI language", () => {
    const { container } = renderDisplay({
      queue: [
        {
          ...failed("q1", "use pnpm"),
          onServer: true,
          failureMessage: SERVER_ENQUEUED_FAILED_MESSAGE,
        },
      ],
      onRetry: vi.fn(),
    })
    const reason = container.querySelector("[data-queue-blocked-reason]")
    expect(reason).toHaveTextContent(TQ.uncertainSend)
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint?.textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/)
    expect(screen.getByText(TQ.sendFailed)).toHaveAttribute(
      "title",
      TQ.uncertainSend
    )
  })

  // #2897：没配 AI 账户（auth）失败的那条交给服务端时没带原因，服务端补了那句
  // 「没有发出去」；它不是不确定送没送到，读回来不能说成「不确定发出去没有」
  it("does not call a server-filled auth failure an uncertain send", () => {
    const { container } = renderDisplay({
      queue: [
        {
          ...failed("q1", "use pnpm"),
          failure: "auth",
          onServer: true,
          failureMessage: SERVER_ENQUEUED_FAILED_MESSAGE,
        },
      ],
      onRetry: vi.fn(),
    })
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint).not.toHaveTextContent(TQ.uncertainSend)
    expect(container.querySelector("[data-queue-blocked-reason]")).toBeNull()
    expect(screen.getByText(TQ.sendFailed)).not.toHaveAttribute("title")
  })

  it("does not call a server-filled turn failure an uncertain send", () => {
    const { container } = renderDisplay({
      queue: [
        {
          ...failed("q1", "use pnpm"),
          failure: "turn_failed",
          onServer: true,
          failureMessage: LEGACY_UNCERTAIN_SEND_MESSAGE,
        },
      ],
      onRetry: vi.fn(),
    })
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint).not.toHaveTextContent(TQ.uncertainSend)
  })

  // #2897：宿主给了队首的原因（没配 AI 账户），悬停说明也写这句，和红字一致
  it("uses the host's reason as the failed head row's hover text", () => {
    const { container } = renderDisplay({
      queue: [
        {
          ...failed("q1", "use pnpm"),
          failure: "auth",
          onServer: true,
          failureMessage: SERVER_ENQUEUED_FAILED_MESSAGE,
        },
        failed("q2", "run the tests"),
      ],
      onRetry: vi.fn(),
      failedHeadNotice: { reason: "No AI account yet." },
    })
    expect(
      container.querySelector("[data-queue-blocked-reason]")
    ).toHaveTextContent("No AI account yet.")
    const labels = screen.getAllByText(TQ.sendFailed)
    expect(labels[0]).toHaveAttribute("title", "No AI account yet.")
    // 后面那条不是队首，不借队首的原因
    expect(labels[1]).not.toHaveAttribute("title", "No AI account yet.")
  })

  it("does not speak of messages below when the failed one is alone", () => {
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm")],
      onRetry: vi.fn(),
    })
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint).toHaveTextContent(TQ.failedSingleHint)
    expect(hint).not.toHaveTextContent(TQ.failedHeadHint)
  })

  it("keeps the generic hint while only a later item is failed", () => {
    // Dragged behind another row: the head still sends, so nothing is held.
    const { container } = renderDisplay({
      queue: [item("q1", "use pnpm"), failed("q2", "run the tests")],
      onRetry: vi.fn(),
      failedHeadNotice: { reason: "should not show" },
    })
    const hint = container.querySelector("[data-queue-hint]")
    // 没有中途送达通道：通用说明是不提「引导」的那句（#3519）
    expect(hint).toHaveTextContent(TQ.hintNoSteer)
    expect(hint).not.toHaveAttribute("data-queue-blocked")
    expect(hint).not.toHaveTextContent("should not show")
  })

  it("goes back to the generic hint once the head is retried", () => {
    const { container, rerender } = renderDisplay({
      queue: [failed("q1", "use pnpm"), item("q2", "run the tests")],
    })
    expect(container.querySelector("[data-queue-hint]")).toHaveTextContent(
      TQ.failedHeadHint
    )
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageQueueDisplay
          queue={[item("q1", "use pnpm"), item("q2", "run the tests")]}
          onReorder={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          editingItemId={null}
        />
      </NextIntlClientProvider>
    )
    expect(container.querySelector("[data-queue-hint]")).toHaveTextContent(
      TQ.hintNoSteer
    )
  })

  it("shows the host's reason and its fix link, and the link works", async () => {
    const onClick = vi.fn()
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm")],
      onRetry: vi.fn(),
      failedHeadNotice: {
        reason: "Claude Code is not installed or enabled yet.",
        action: { label: "Open Agents settings", onClick },
      },
    })
    expect(
      container.querySelector("[data-queue-blocked-reason]")
    ).toHaveTextContent("Claude Code is not installed or enabled yet.")
    expect(container.querySelector("[data-queue-hint]")).toHaveTextContent(
      TQ.failedSingleHint
    )
    await userEvent.click(
      screen.getByRole("button", { name: "Open Agents settings" })
    )
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("offers a link alone, for a failure that needs no second explanation", async () => {
    // A turn refused for credentials: the transcript already says so.
    const onClick = vi.fn()
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm"), item("q2", "run the tests")],
      onRetry: vi.fn(),
      failedHeadNotice: { action: { label: "Sign in", onClick } },
    })
    expect(container.querySelector("[data-queue-blocked-reason]")).toBeNull()
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("does not call a message that was sent a failed send (#1551)", () => {
    // 这一轮中途失败：消息已经发出去了，提示不能再说「发送失败」。
    const reason =
      "This was sent; the turn failed partway. Retry sends it again."
    const { container, rerender } = renderDisplay({
      queue: [failed("q1", "use pnpm")],
      onRetry: vi.fn(),
      failedHeadNotice: { reason, sent: true },
    })
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint).toHaveTextContent(reason)
    expect(hint).toHaveTextContent(TQ.sentSingleHint)
    expect(hint).not.toHaveTextContent(TQ.failedSingleHint)
    expect(hint?.textContent ?? "").not.toMatch(/failed to send/)
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageQueueDisplay
          queue={[failed("q1", "use pnpm"), item("q2", "run the tests")]}
          onReorder={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onRetry={vi.fn()}
          editingItemId={null}
          failedHeadNotice={{ reason, sent: true }}
        />
      </NextIntlClientProvider>
    )
    const headHint = container.querySelector("[data-queue-hint]")
    expect(headHint).toHaveTextContent(TQ.sentHeadHint)
    expect(headHint?.textContent ?? "").not.toMatch(/failed to send/)
  })

  it("does not call a message that resends by itself a failed send (#2457)", async () => {
    // 断网时没发出去：联网后会自动发出，不能再写「发送失败」、标红。
    const reason = "It goes out by itself once the connection is back."
    const onRetry = vi.fn()
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm"), item("q2", "run the tests")],
      onRetry,
      failedHeadNotice: { reason, autoResend: "connection" },
    })
    const hint = container.querySelector("[data-queue-hint]")
    expect(hint).toHaveTextContent(reason)
    expect(hint).not.toHaveTextContent(TQ.failedHeadHint)
    expect(hint).not.toHaveTextContent(TQ.failedSingleHint)
    expect(hint).not.toHaveClass("text-destructive")
    expect(hint).toHaveClass("text-muted-foreground")
    const row = container.querySelector('[data-queue-item="1"]')
    expect(row).not.toHaveTextContent(TQ.sendFailed)
    expect(row).toHaveTextContent(TQ.waitingConnection)
    expect(row?.className ?? "").not.toMatch(/destructive/)
    // 不显眼的「现在重试」还在，删除也在
    expect(screen.queryByRole("button", { name: TQ.retry })).toBeNull()
    const retryNow = screen.getByRole("button", { name: TQ.retryNow })
    expect(retryNow.className).not.toMatch(/destructive/)
    await userEvent.click(retryNow)
    expect(onRetry).toHaveBeenCalledWith("q1")
  })

  it("marks a head waiting for the agent as waiting, not failed (#2457)", () => {
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm")],
      onRetry: vi.fn(),
      failedHeadNotice: { reason: "Reconnecting.", autoResend: "agent" },
    })
    const row = container.querySelector('[data-queue-item="1"]')
    expect(row).toHaveTextContent(TQ.waitingAgent)
    expect(row).not.toHaveTextContent(TQ.sendFailed)
    expect(container.querySelector("[data-queue-hint]")).not.toHaveTextContent(
      TQ.failedSingleHint
    )
  })

  it("keeps a later failed row red while the head resends by itself", () => {
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm"), failed("q2", "run the tests")],
      onRetry: vi.fn(),
      failedHeadNotice: { reason: "Back soon.", autoResend: "connection" },
    })
    const second = container.querySelector('[data-queue-item="2"]')
    expect(second).toHaveTextContent(TQ.sendFailed)
  })

  it("renders the Chinese waiting copy (#2457)", () => {
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <MessageQueueDisplay
          queue={[failed("q1", "use pnpm")]}
          onReorder={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onRetry={vi.fn()}
          editingItemId={null}
          failedHeadNotice={{
            reason: "联网后自动发出。",
            autoResend: "connection",
          }}
        />
      </NextIntlClientProvider>
    )
    expect(container.querySelector("[data-queue-hint]")).toHaveTextContent(
      "联网后自动发出。"
    )
    expect(container.querySelector("[data-queue-hint]")).not.toHaveTextContent(
      "发送失败"
    )
    expect(container.querySelector('[data-queue-item="1"]')).toHaveTextContent(
      "等待联网"
    )
    expect(container.querySelector('[data-queue-item="1"]')).toHaveTextContent(
      "现在重试"
    )
  })

  it("still offers retry and remove on the failed row", async () => {
    const onRetry = vi.fn()
    const onDelete = vi.fn()
    renderDisplay({
      queue: [failed("q1", "use pnpm"), item("q2", "run the tests")],
      onRetry,
      onDelete,
    })
    await userEvent.click(screen.getByRole("button", { name: TQ.retry }))
    expect(onRetry).toHaveBeenCalledWith("q1")
    await userEvent.click(screen.getAllByTitle(TQ.deleteItem)[0])
    expect(onDelete).toHaveBeenCalledWith("q1")
  })

  // #2764：智能体起不来的那条给两条出路：再连一次、在新会话里发出这条。
  it("offers a second way out next to the first one", async () => {
    const reconnect = vi.fn()
    const sendInNew = vi.fn()
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm")],
      onRetry: vi.fn(),
      failedHeadNotice: {
        reason: "It will not start.",
        action: { label: "Reconnect", onClick: reconnect },
        secondaryAction: { label: "Send it elsewhere", onClick: sendInNew },
      },
    })
    const actions = container.querySelectorAll("[data-queue-blocked-action]")
    expect(actions).toHaveLength(2)
    await userEvent.click(screen.getByRole("button", { name: "Reconnect" }))
    expect(reconnect).toHaveBeenCalledTimes(1)
    await userEvent.click(
      screen.getByRole("button", { name: "Send it elsewhere" })
    )
    expect(sendInNew).toHaveBeenCalledTimes(1)
  })

  it("renders the Chinese hint", () => {
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <MessageQueueDisplay
          queue={[failed("q1", "use pnpm"), item("q2", "run the tests")]}
          onReorder={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          editingItemId={null}
        />
      </NextIntlClientProvider>
    )
    expect(container.querySelector("[data-queue-hint]")).toHaveTextContent(
      "第 1 条消息发送失败，后面的消息在等它。重试或删除它，才会继续发送。"
    )
  })
})

// Cowork fork: several failed rows (a reload marks the whole queue failed)
// can be released with one click.
describe("MessageQueueDisplay Retry all", () => {
  const failed = (id: string, text: string): QueuedMessage => ({
    ...item(id, text),
    failed: true,
  })
  const retryAllButton = (container: HTMLElement) =>
    container.querySelector("[data-queue-retry-all]")

  it("offers Retry all only when two or more rows failed", () => {
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm"), failed("q2", "run the tests")],
      onRetry: vi.fn(),
      onRetryAll: vi.fn(),
    })
    const button = retryAllButton(container)
    expect(button).not.toBeNull()
    expect(button).toHaveTextContent("Retry all (2)")
    expect(button).toHaveAttribute("title", TQ.retryAllHint)
    // It sits in the hint line.
    expect(
      container.querySelector("[data-queue-hint] [data-queue-retry-all]")
    ).toBe(button)
  })

  it("has no Retry all with one failed row and one waiting", () => {
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm"), item("q2", "run the tests")],
      onRetry: vi.fn(),
      onRetryAll: vi.fn(),
    })
    expect(retryAllButton(container)).toBeNull()
  })

  it("has no Retry all with nothing failed", () => {
    const { container } = renderDisplay({ onRetryAll: vi.fn() })
    expect(retryAllButton(container)).toBeNull()
  })

  it("does not count the row under edit", () => {
    const { container } = renderDisplay({
      queue: [
        failed("q1", "use pnpm"),
        failed("q2", "run the tests"),
        item("q3", "ship it"),
      ],
      onRetryAll: vi.fn(),
      editingItemId: "q1",
    })
    expect(retryAllButton(container)).toBeNull()
  })

  it("has no Retry all without a handler", () => {
    const { container } = renderDisplay({
      queue: [failed("q1", "use pnpm"), failed("q2", "run the tests")],
      onRetry: vi.fn(),
    })
    expect(retryAllButton(container)).toBeNull()
  })

  it("counts interleaved failed rows and calls the handler once per click", async () => {
    const onRetryAll = vi.fn()
    const { container } = renderDisplay({
      queue: [
        failed("q1", "a"),
        item("q2", "b"),
        failed("q3", "c"),
        item("q4", "d"),
        failed("q5", "e"),
      ],
      onRetry: vi.fn(),
      onRetryAll,
    })
    const button = retryAllButton(container) as HTMLElement
    expect(button).toHaveTextContent("Retry all (3)")
    await userEvent.click(button)
    expect(onRetryAll).toHaveBeenCalledTimes(1)
  })

  it("renders the Chinese label", () => {
    const { container } = render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <MessageQueueDisplay
          queue={[failed("q1", "use pnpm"), failed("q2", "run the tests")]}
          onReorder={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onRetryAll={vi.fn()}
          editingItemId={null}
        />
      </NextIntlClientProvider>
    )
    expect(retryAllButton(container)).toHaveTextContent("全部重试（2）")
  })
})

// Cowork fork: the row under edit lives in the composer; showing it in the
// queue too would show the message twice.
describe("MessageQueueDisplay while a row is edited", () => {
  const three = [item("q1", "one"), item("q2", "two"), item("q3", "three")]
  const rowNumbers = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("[data-queue-item]")).map((row) =>
      row.getAttribute("data-queue-item")
    )

  it("hides the edited row and keeps the others' real numbers", () => {
    const { container } = renderDisplay({
      queue: [item("q1", "use pnpm"), item("q2", "run the tests")],
      editingItemId: "q1",
    })
    expect(rowNumbers(container)).toEqual(["2"])
    expect(container).not.toHaveTextContent("use pnpm")
    expect(container.querySelector('[data-queue-item="2"]')).toHaveTextContent(
      "#2"
    )
  })

  it("renders nothing when the edited row is the only one", () => {
    const { container } = renderDisplay({
      queue: [item("q1", "use pnpm")],
      editingItemId: "q1",
    })
    expect(container).toBeEmptyDOMElement()
  })

  it("puts the hidden row back at its index when another row is dragged", () => {
    const onReorder = vi.fn()
    renderDisplay({ queue: three, editingItemId: "q2", onReorder })
    act(() => reorderGroup.onReorder?.([three[2], three[0]]))
    expect(onReorder).toHaveBeenCalledTimes(1)
    expect(
      onReorder.mock.calls[0][0].map((row: QueuedMessage) => row.id)
    ).toEqual(["q3", "q2", "q1"])
  })

  it("brings the row back in place, with its new text, once the edit ends", () => {
    const { container, rerender } = renderDisplay({
      queue: three,
      editingItemId: "q2",
    })
    expect(rowNumbers(container)).toEqual(["1", "3"])
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageQueueDisplay
          queue={[three[0], item("q2", "two, edited"), three[2]]}
          onReorder={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          editingItemId={null}
        />
      </NextIntlClientProvider>
    )
    expect(rowNumbers(container)).toEqual(["1", "2", "3"])
    expect(container.querySelector('[data-queue-item="2"]')).toHaveTextContent(
      "two, edited"
    )
  })
})

// 触屏：重试、引导、编辑、删除四个按钮在粗指针设备上至少 32×32 可点。
// 重试、引导带文字、本身比 32px 宽，用看不见的 ::after 补足高度；
// 编辑、删除两个图标按钮挨在一起，居中的 ::after 会互相盖住（点编辑的右半边
// 会落到后画的删除上），所以触屏上让按钮本身变成 32×32，不用 ::after。
describe("MessageQueueDisplay touch targets", () => {
  function rowButtons() {
    const { container } = renderDisplay({
      queue: [{ ...item("q1", "use pnpm"), failed: true }],
      onRetry: vi.fn(),
      onSteerItem: vi.fn(),
    })
    const row = container.querySelector<HTMLElement>('[data-queue-item="1"]')
    if (!row) throw new Error("expected the queued row")
    const scoped = within(row)
    return {
      retry: scoped.getByRole("button", { name: "Retry" }),
      steer: scoped.getByRole("button", { name: "Steer" }),
      edit: scoped.getByTitle("Edit"),
      remove: scoped.getByTitle("Remove"),
    }
  }

  it("gives the text buttons a 32px coarse-pointer hit area", () => {
    const { retry, steer } = rowButtons()
    for (const button of [retry, steer]) {
      expect(button).toHaveClass(
        "relative",
        "pointer-coarse:after:absolute",
        "pointer-coarse:after:top-[max(min(0px,calc(50%-16px)),calc(var(--touch-hit-room-top,20px)*-1))]",
        "pointer-coarse:after:bottom-[max(min(0px,calc(50%-16px)),calc(var(--touch-hit-room-bottom,20px)*-1))]",
        // 前后挨着文字、按钮的那一侧最多伸进半个间距
        "pointer-coarse:[&:not(:first-child)]:after:start-[max(min(0px,calc(50%-16px)),calc(var(--touch-hit-gap,0px)/-2))]",
        "pointer-coarse:[&:not(:last-child)]:after:end-[max(min(0px,calc(50%-16px)),calc(var(--touch-hit-gap,0px)/-2))]"
      )
      // 这一行把 4px 的间距告诉它
      expect(button.parentElement).toHaveClass(
        "gap-1",
        "[&>*]:[--touch-gap:4px]"
      )
      // 图标尺寸不变
      expect(button.querySelector("svg")).toHaveClass("h-2.5", "w-2.5")
    }
  })

  it("makes edit and remove themselves 32px so their hit areas never overlap", () => {
    const { edit, remove } = rowButtons()
    for (const button of [edit, remove]) {
      expect(button).toHaveClass(
        "pointer-coarse:min-h-8",
        "pointer-coarse:min-w-8",
        "pointer-coarse:inline-flex",
        "pointer-coarse:items-center",
        "pointer-coarse:justify-center"
      )
      // 不再有伸到隔壁按钮上的 ::after
      expect(button.className).not.toContain("pointer-coarse:after:")
      // 图标尺寸不变
      expect(button.querySelector("svg")).toHaveClass("h-2.5", "w-2.5")
    }
  })
})

describe("MessageQueueDisplay — 服务端排队区（#2745）", () => {
  afterEach(cleanup)

  it("队首是服务端标的失败、宿主没给原因时，显示服务端记下的原文", () => {
    const failed: QueuedMessage = {
      ...item("a", "first"),
      onServer: true,
      failed: true,
      failure: "send_failed",
      failureMessage: "接不上会话：the session's folder is gone",
    }
    const { container } = renderDisplay({ queue: [failed, item("b", "B")] })
    const reason = container.querySelector("[data-queue-blocked-reason]")
    expect(reason).toHaveTextContent("接不上会话：the session's folder is gone")
  })

  it("宿主给了原因时用宿主的", () => {
    const failed: QueuedMessage = {
      ...item("a", "first"),
      onServer: true,
      failed: true,
      failure: "auth",
      failureMessage: "Authentication required",
    }
    const { container } = renderDisplay({
      queue: [failed],
      failedHeadNotice: { reason: "Sign in first" },
    })
    expect(
      container.querySelector("[data-queue-blocked-reason]")
    ).toHaveTextContent("Sign in first")
  })

  it("服务端正在发的那条标「正在发送」", () => {
    const sending: QueuedMessage = {
      ...item("a", "first"),
      onServer: true,
      serverStatus: "sending",
    }
    const { container } = renderDisplay({ queue: [sending, item("b", "B")] })
    const rows = container.querySelectorAll("[data-queue-item]")
    expect(within(rows[0] as HTMLElement).getByText(TQ.sending)).toBeTruthy()
    expect(rows[1].querySelector("[data-queue-sending]")).toBeNull()
  })
})
