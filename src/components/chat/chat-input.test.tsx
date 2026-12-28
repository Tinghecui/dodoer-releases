import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ComponentProps } from "react"

// The composer body itself is irrelevant here — these tests are about which
// events the wrapper lets escape to the conversation panel around it, and which
// derived props the wrapper hands down.
const lastProps = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}))
// 编辑器建好没有：真组件里编辑器是异步挂上的（#2451 的测试要等它）。
const editorState = vi.hoisted(() => ({ ready: true }))
vi.mock("@/components/chat/message-input", () => ({
  MessageInput: (props: Record<string, unknown>) => {
    lastProps.current = props
    return (
      <div data-testid="composer-card">
        {/* 编辑区：真组件里是 contenteditable，tabIndex 让 jsdom 认它可聚焦 */}
        <div
          contentEditable={editorState.ready ? true : undefined}
          tabIndex={0}
          data-testid="editor"
        />
        <button type="button" data-testid="agent-icon">
          agent
        </button>
        {/* 卡片底行：分支按钮和用量圈之间是没有控件的空白（#1706） */}
        <div data-testid="bottom-row">
          <button type="button" data-testid="branch-picker">
            main
          </button>
        </div>
        {/* 卡片里的普通文字（比如排队区的提示），要能按住拖动选中 */}
        <p data-testid="card-text">排队中的消息会在这一轮结束后发出</p>
      </div>
    )
  },
}))

vi.mock("@/components/chat/message-queue-display", () => ({
  MessageQueueDisplay: () => null,
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

import { ChatInput } from "./chat-input"
import { AnsweredByOtherContext } from "@/lib/cowork/model-switch"
import type { ModelSwitchInfo, SessionConfigOptionInfo } from "@/lib/types"
import {
  requestComposerFocus,
  resetComposerFocusRequestForTests,
} from "@/lib/composer-focus-request"

/**
 * jsdom's `fireEvent.pointerDown` drops `pointerType` (it builds a plain
 * MouseEvent), so the property is pinned by hand — the guard under test reads
 * exactly that field.
 */
function pointerDown(element: Element, pointerType: string) {
  const event = new MouseEvent("pointerdown", {
    bubbles: true,
    cancelable: true,
  })
  Object.defineProperty(event, "pointerType", { value: pointerType })
  fireEvent(element, event)
}

function renderComposer(onPointerDown: () => void, onContextMenu: () => void) {
  // Stands in for the conversation panel's context-menu trigger, which wraps
  // the transcript AND the composer (conversations/conversation-detail-panel).
  return render(
    <div onPointerDown={onPointerDown} onContextMenu={onContextMenu}>
      <ChatInput
        status="connected"
        promptCapabilities={{
          image: false,
          audio: false,
          embedded_context: false,
        }}
        onSend={() => {}}
        onCancel={() => {}}
      />
    </div>
  )
}

describe("ChatInput event containment", () => {
  it("keeps a touch press from arming the conversation panel's long-press menu", () => {
    const onPointerDown = vi.fn()
    const onContextMenu = vi.fn()
    renderComposer(onPointerDown, onContextMenu)

    // A tap on a composer control (e.g. the agent icon) that lingers would
    // otherwise open the conversation context menu on touch devices.
    pointerDown(screen.getByTestId("agent-icon"), "touch")
    expect(onPointerDown).not.toHaveBeenCalled()
  })

  it("lets a mouse press through (the panel's selection bookkeeping needs it)", () => {
    const onPointerDown = vi.fn()
    const onContextMenu = vi.fn()
    renderComposer(onPointerDown, onContextMenu)

    pointerDown(screen.getByTestId("agent-icon"), "mouse")
    expect(onPointerDown).toHaveBeenCalled()
  })

  it("keeps a right-click inside the composer out of the conversation menu", () => {
    const onPointerDown = vi.fn()
    const onContextMenu = vi.fn()
    renderComposer(onPointerDown, onContextMenu)

    fireEvent.contextMenu(screen.getByTestId("agent-icon"))
    expect(onContextMenu).not.toHaveBeenCalled()
  })
})

// The `/` panel's loading state has to span the WHOLE wait for the agent's
// command list. The backend emits `connected` early — before session
// resume/load/new — and only forwards the buffered commands once
// `selectors_ready` has fired, so `connecting` alone would blank the panel again
// for the entire session-init leg.
describe("ChatInput slash-command loading window", () => {
  afterEach(() => {
    cleanup()
    lastProps.current = null
  })

  function renderStatus(props: Partial<ComponentProps<typeof ChatInput>>) {
    render(
      <ChatInput
        status="connected"
        promptCapabilities={{
          image: false,
          audio: false,
          embedded_context: false,
        }}
        onSend={() => {}}
        onCancel={() => {}}
        {...props}
      />
    )
    return lastProps.current
  }

  it("loads while the connection is being established", () => {
    expect(renderStatus({ status: "connecting" })?.commandsLoading).toBe(true)
  })

  it("keeps loading through session init (connected, selectors not ready)", () => {
    expect(
      renderStatus({ status: "connected", selectorsLoading: true })
        ?.commandsLoading
    ).toBe(true)
  })

  it("stops once the session is initialized", () => {
    expect(
      renderStatus({ status: "connected", selectorsLoading: false })
        ?.commandsLoading
    ).toBe(false)
    // Bounded even for an agent that never advertises a single command:
    // `selectors_ready` fires on every establishment path, so this can't hang.
    expect(
      renderStatus({
        status: "connected",
        selectorsLoading: false,
        availableCommands: [],
      })?.commandsLoading
    ).toBe(false)
  })

  it("does not load on a dead connection", () => {
    expect(renderStatus({ status: "disconnected" })?.commandsLoading).toBe(
      false
    )
    expect(renderStatus({ status: "error" })?.commandsLoading).toBe(false)
  })

  // The user-visible half of issue #797: a torn-down connection is what greys
  // the composer out, so a turn-scoped failure must never take the connection
  // with it. `prompting` stays enabled on purpose (the draft enqueues), and
  // `error` / `disconnected` are exactly the states the backend used to enter
  // for a rejected `session/prompt` — the user could not send again until a
  // full agent respawn had finished.
  it("greys the composer out only when the connection itself is gone", () => {
    expect(renderStatus({ status: "connected" })?.disabled).toBe(false)
    expect(renderStatus({ status: "prompting" })?.disabled).toBe(false)
    expect(renderStatus({ status: "error" })?.disabled).toBe(true)
    expect(renderStatus({ status: "disconnected" })?.disabled).toBe(true)
  })
})

describe("ChatInput automatic collapse", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  /** The pointer leaves and stays away past the grace period. */
  function leave(container: Element) {
    fireEvent.mouseLeave(container)
    act(() => {
      vi.advanceTimersByTime(300)
    })
  }

  /**
   * 鼠标点开收起条（悬停不再展开，#1038），之后鼠标还停在输入框上。
   * 光标进了编辑区。
   */
  function open(container: Element) {
    const bar = container.querySelector<HTMLElement>(
      "[data-composer-collapsed-bar]"
    )!
    pointerDown(bar, "mouse")
    fireEvent.click(bar)
    act(() => {
      vi.advanceTimersByTime(50)
    })
    fireEvent.mouseMove(container)
  }

  /** 光标离开输入框（鼠标还停在上面）。 */
  function release() {
    act(() => (document.activeElement as HTMLElement | null)?.blur())
  }

  function setup(overrides: Partial<ComponentProps<typeof ChatInput>> = {}) {
    let props: ComponentProps<typeof ChatInput> = {
      status: "connected",
      hasMessages: true,
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      onSend: vi.fn(),
      onCancel: vi.fn(),
      ...overrides,
    }
    const view = render(<ChatInput {...props} />)
    const container = view.container.querySelector("[data-composer-state]")!
    return {
      container,
      update(next: Partial<ComponentProps<typeof ChatInput>>) {
        props = { ...props, ...next }
        view.rerender(<ChatInput {...props} />)
      },
    }
  }

  // Cowork fork: the picker is out of sight while the composer is folded.
  it("marks the model on the bar when another one gave the last reply", () => {
    const configOptions: SessionConfigOptionInfo[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        kind: {
          type: "select",
          current_value: "opus",
          options: [{ value: "opus", name: "Opus 5.5" }],
          groups: [],
        },
      },
    ]
    const reply: ModelSwitchInfo = {
      id: "a1",
      config_id: "model",
      phase: "answered_by_other",
      from_value: "opus",
      from_name: "Opus 5.5",
      to_value: "claude-fable-5-2",
      to_name: "Fable 5.2",
      at: "2026-11-15T06:30:00Z",
    }
    const dots = [reply, { ...reply, from_value: "haiku" }, null].map((by) => {
      const view = render(
        <AnsweredByOtherContext.Provider value={by}>
          <ChatInput
            status="connected"
            hasMessages
            promptCapabilities={{
              image: false,
              audio: false,
              embedded_context: false,
            }}
            configOptions={configOptions}
            onSend={vi.fn()}
            onCancel={vi.fn()}
          />
        </AnsweredByOtherContext.Provider>
      )
      const model = view.container.querySelector(
        "[data-composer-collapsed-model]"
      )
      expect(model).toHaveTextContent("Opus 5.5")
      const count = model?.querySelectorAll(
        '[data-slot="model-answered-by-other"]'
      ).length
      view.unmount()
      return count
    })
    expect(dots).toEqual([1, 0, 0])
  })

  it("opens idle history collapsed, retaining the mounted editor without its layout space", () => {
    const { container } = setup()
    expect(container).toHaveAttribute("data-composer-state", "collapsed")
    expect(screen.getByTestId("agent-icon")).not.toBeVisible()
    expect(lastProps.current?.suppressAutoFocus).toBe(true)
    open(container)
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    expect(screen.getByTestId("agent-icon")).toBeVisible()
    release()
    leave(container)
    expect(container).toHaveAttribute("data-composer-state", "collapsed")
  })

  // Cowork: the editor's name used to be the hint itself, so it turned into
  // "connecting" / "agentResponding" as the session moved and a lookup by name
  // lost the textbox mid-session. The hint still changes; the name does not.
  it("hands the editor one fixed name while the hint follows the session", () => {
    const { update } = setup({ status: "connecting" })
    expect(lastProps.current?.placeholder).toBe("connecting")
    expect(lastProps.current?.ariaLabel).toBe("sendMessage")
    update({ status: "prompting" })
    expect(lastProps.current?.placeholder).toBe("agentResponding")
    expect(lastProps.current?.ariaLabel).toBe("sendMessage")
    update({ status: "connected" })
    expect(lastProps.current?.placeholder).toBe("sendMessage")
    expect(lastProps.current?.ariaLabel).toBe("sendMessage")
  })

  it("collapses into an input-shaped bar rather than a bare icon", () => {
    const { container } = setup()
    const bar = container.querySelector("[data-composer-collapsed-bar]")!
    expect(bar).toBeVisible()
    expect(bar).toHaveTextContent("sendMessage")
    // Same width as the open composer: nothing narrows the collapsed box.
    expect(container.className).not.toMatch(/max-w-/)
    open(container)
    expect(bar).not.toBeVisible()
  })

  it("folds into the open card's look, not a white capsule", () => {
    const { container } = setup()
    const bar = container.querySelector("[data-composer-collapsed-bar]")!
    // The same grey pane card, frame and corners as the open composer.
    for (const cls of [
      "lg-pane",
      "lg-card",
      "lg-raised-firm",
      "rounded-[18px]",
    ])
      expect(bar.classList).toContain(cls)
    expect(bar.classList).not.toContain("rounded-full")
    // Folded at rest nothing clips the bar, so its shadow fades out uncut.
    const outline = container.querySelector<HTMLElement>(
      "[data-composer-outline]"
    )!
    expect(outline.style.clipPath).toBe("")
  })

  it("folds to the bar's real height, so a zoomed bar is not cut at the top", () => {
    // At 120% zoom `h-12` (3rem) is 57.6px, not 48.
    const height = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute("data-composer-collapsed-bar") ? 58 : 0
      })
    const { container } = setup()
    const outline = container.querySelector<HTMLElement>(
      "[data-composer-outline]"
    )!
    expect(outline.style.height).toBe("58px")
    expect(outline.style.minHeight).toBe("58px")
    height.mockRestore()
  })

  it("never forces visibility, so a hidden inactive tab hides its composer", () => {
    const { container } = setup()
    const bar = container.querySelector<HTMLElement>(
      "[data-composer-collapsed-bar]"
    )!
    expect(bar.style.visibility).toBe("")
    open(container)
    const body = bar.nextElementSibling as HTMLElement
    expect(body.style.visibility).toBe("")
  })

  it("keeps new sessions and running turns expanded", () => {
    const { container, update } = setup({ hasMessages: false })
    leave(container)
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    update({ hasMessages: true, status: "prompting" })
    leave(container)
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    update({ status: "connected" })
    expect(container).toHaveAttribute("data-composer-state", "collapsed")
  })

  it("collapses at turn end despite the focus left behind after sending", () => {
    const { container, update } = setup({ status: "prompting" })
    act(() => screen.getByTestId("agent-icon").focus())
    fireEvent.mouseEnter(container)
    update({ status: "connected" })
    expect(container).toHaveAttribute("data-composer-state", "collapsed")
    expect(screen.getByTestId("agent-icon")).not.toHaveFocus()
  })

  it("keeps an unsent draft open at turn end and after an outside click", () => {
    const { container, update } = setup({ status: "prompting" })
    const setDraft = (value: boolean) =>
      act(() => {
        ;(lastProps.current?.onDraftChange as (value: boolean) => void)(value)
      })
    setDraft(true)
    pointerDown(document.body, "mouse")
    update({ status: "connected" })
    leave(container)
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    pointerDown(document.body, "mouse")
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    setDraft(false)
    expect(container).toHaveAttribute("data-composer-state", "collapsed")
  })

  it("stays expanded while focused or hovered and collapses only after both leave", () => {
    const { container } = setup()
    open(container)
    const editor = screen.getByTestId("agent-icon")
    act(() => editor.focus())
    leave(container)
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    fireEvent.mouseEnter(container)
    act(() => editor.blur())
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    leave(container)
    expect(container).toHaveAttribute("data-composer-state", "collapsed")
  })

  it("allows keyboard activation and expands for queue edits and injected content", () => {
    const { container, update } = setup()
    fireEvent.focus(screen.getByRole("button", { name: "sendMessage" }))
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    pointerDown(document.body, "mouse")
    update({ isEditingQueueItem: true })
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    update({ isEditingQueueItem: false, injectContent: { text: "quote" } })
    expect(container).toHaveAttribute("data-composer-state", "expanded")
  })

  it("expands on a touch press without needing hover", () => {
    const { container } = setup()
    pointerDown(screen.getByRole("button", { name: "sendMessage" }), "touch")
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    leave(container)
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    pointerDown(document.body, "touch")
    expect(container).toHaveAttribute("data-composer-state", "collapsed")
  })

  // #1038（定了：不再悬停展开）：以前鼠标一移上去就展开，收起条被盖住，栏窄时
  // 按下去点中的是底行的按钮，光标没进编辑区，接着打的字全丢了。现在悬停不展开，
  // 按下去一定按在收起条上，光标直接进编辑区。
  it("does not open on hover, so the press lands on the folded bar and takes the caret", () => {
    const { container } = setup()
    fireEvent.mouseEnter(container)
    fireEvent.mouseMove(container)
    expect(container).toHaveAttribute("data-composer-state", "collapsed")
    const bar = container.querySelector<HTMLElement>(
      "[data-composer-collapsed-bar]"
    )!
    expect(bar).toBeVisible()
    expect(screen.getByTestId("agent-icon")).not.toBeVisible()
    pointerDown(bar, "mouse")
    fireEvent.click(bar)
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    expect(document.activeElement).toBe(screen.getByTestId("editor"))
  })

  // #1038：已经展开、光标却不在编辑区时（比如光标被拿走了，鼠标还停着让它开着），
  // 按卡片空白处也要把光标放回编辑区，不然接着打的字全丢了。
  it("puts the caret in the editor when the open card is pressed without it", () => {
    const { container } = setup()
    open(container)
    release()
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    expect(document.activeElement).toBe(document.body)
    const card = screen.getByTestId("composer-card")
    pointerDown(card, "mouse")
    fireEvent.click(card)
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(document.activeElement).toBe(screen.getByTestId("editor"))
  })

  it("puts the caret in the editor when the folded bar itself is pressed", () => {
    const { container } = setup()
    const bar = container.querySelector<HTMLElement>(
      "[data-composer-collapsed-bar]"
    )!
    pointerDown(bar, "mouse")
    fireEvent.click(bar)
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(document.activeElement).toBe(screen.getByTestId("editor"))
  })

  // #1652：鼠标移上去马上按下，编辑区还在展开的过渡里、暂时聚焦不了，
  // 第一次 focus() 落空；以前只试一次，光标留在 BODY，接着打的字全丢了。
  it("keeps trying to focus the editor until it can take the caret", () => {
    const { container } = setup()
    fireEvent.mouseEnter(container)
    const editor = screen.getByTestId("editor")
    const realFocus = editor.focus.bind(editor)
    let attempts = 0
    // 前两次 focus() 不生效，模拟编辑区还没显示出来
    editor.focus = () => {
      attempts += 1
      if (attempts > 2) realFocus()
    }
    const bar = container.querySelector<HTMLElement>(
      "[data-composer-collapsed-bar]"
    )!
    pointerDown(bar, "mouse")
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(document.activeElement).toBe(editor)
  })

  // #1670：手指点收起条，浏览器在 touchend 之后还会补发一次 mousedown，
  // 落在展开后编辑区旁边不能聚焦的地方，默认动作把光标从编辑区拿走，落到 BODY。
  it("keeps the caret in the editor through the compat mousedown after a tap", () => {
    const { container } = setup()
    const bar = container.querySelector<HTMLElement>(
      "[data-composer-collapsed-bar]"
    )!
    pointerDown(bar, "touch")
    act(() => {
      vi.advanceTimersByTime(50)
    })
    const editor = screen.getByTestId("editor")
    expect(document.activeElement).toBe(editor)
    // 补发的 mousedown 落在展开体里不能聚焦的空白处
    const blank = screen.getByTestId("composer-card")
    const mousedown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    })
    fireEvent(blank, mousedown)
    expect(mousedown.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(editor)
  })

  it("puts the caret back in the editor when the finger lifts", () => {
    const { container } = setup()
    const bar = container.querySelector<HTMLElement>(
      "[data-composer-collapsed-bar]"
    )!
    const editor = screen.getByTestId("editor")
    const realFocus = editor.focus.bind(editor)
    // 手指还按着时编辑区一直聚焦不了（还在展开的过渡里）
    let focusable = false
    editor.focus = () => {
      if (focusable) realFocus()
    }
    pointerDown(bar, "touch")
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(document.activeElement).toBe(document.body)
    focusable = true
    const up = new MouseEvent("pointerup", { bubbles: true, cancelable: true })
    Object.defineProperty(up, "pointerType", { value: "touch" })
    fireEvent(screen.getByTestId("composer-card"), up)
    expect(document.activeElement).toBe(editor)
  })

  // 手机上点过、滑过消息列表，焦点留在列表上（它可以聚焦）。以前展开时看到焦点
  // 在输入框外就不抢，点收起条只展开、不出键盘，得再点一次（iOS 应用里真机复现）。
  it("takes the caret from the message list the press started on", () => {
    const { container } = setup()
    const list = document.createElement("div")
    list.tabIndex = -1
    document.body.append(list)
    act(() => list.focus())
    const bar = container.querySelector<HTMLElement>(
      "[data-composer-collapsed-bar]"
    )!
    pointerDown(bar, "touch")
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(document.activeElement).toBe(screen.getByTestId("editor"))
    list.remove()
  })

  it("leaves the caret where the user moved it while the composer opens", () => {
    const { container } = setup()
    const editor = screen.getByTestId("editor")
    // 编辑区还在展开的过渡里，暂时聚焦不了
    editor.focus = () => {}
    const bar = container.querySelector<HTMLElement>(
      "[data-composer-collapsed-bar]"
    )!
    pointerDown(bar, "mouse")
    const other = document.createElement("input")
    document.body.append(other)
    act(() => other.focus())
    let stolen = false
    editor.focus = () => {
      stolen = true
    }
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(stolen).toBe(false)
    expect(document.activeElement).toBe(other)
    other.remove()
  })

  it("does not block a mouse press after the caret is placed", () => {
    const { container } = setup()
    open(container)
    release()
    const card = screen.getByTestId("composer-card")
    pointerDown(card, "mouse")
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(document.activeElement).toBe(screen.getByTestId("editor"))
    const mousedown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    })
    fireEvent(card, mousedown)
    expect(mousedown.defaultPrevented).toBe(false)
  })

  // #1706：光标已经在编辑区，按卡片底行的空白，浏览器默认的 mousedown
  // 会把焦点移到 BODY，接着打的字就丢了。
  it("keeps the caret in the editor when a mouse presses the blank bottom row", () => {
    const { container } = setup()
    open(container)
    const editor = screen.getByTestId("editor")
    act(() => editor.focus())
    const down = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(down, "pointerType", { value: "mouse" })
    fireEvent(screen.getByTestId("bottom-row"), down)
    expect(down.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(editor)
  })

  it("keeps the caret in the editor through a tap on the blank bottom row", () => {
    const { container } = setup()
    open(container)
    const editor = screen.getByTestId("editor")
    act(() => editor.focus())
    const row = screen.getByTestId("bottom-row")
    pointerDown(row, "touch")
    const mousedown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    })
    fireEvent(row, mousedown)
    expect(mousedown.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(editor)
  })

  it("leaves a press on the bottom row's branch button to that button", () => {
    const { container } = setup()
    open(container)
    act(() => screen.getByTestId("editor").focus())
    const branch = screen.getByTestId("branch-picker")
    const down = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(down, "pointerType", { value: "mouse" })
    fireEvent(branch, down)
    expect(down.defaultPrevented).toBe(false)
    pointerDown(branch, "touch")
    const mousedown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    })
    fireEvent(branch, mousedown)
    expect(mousedown.defaultPrevented).toBe(false)
  })

  it("lets a press on plain card text start a text selection", () => {
    const { container } = setup()
    open(container)
    act(() => screen.getByTestId("editor").focus())
    const text = screen.getByTestId("card-text")
    const down = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(down, "pointerType", { value: "mouse" })
    fireEvent(text, down)
    expect(down.defaultPrevented).toBe(false)
    pointerDown(text, "touch")
    const mousedown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    })
    fireEvent(text, mousedown)
    expect(mousedown.defaultPrevented).toBe(false)
  })

  // #1652：展开时编辑区不能等 visibility 的过渡延迟才变得可聚焦。
  it("makes the opened body focusable at once, without a delayed visibility", () => {
    const { container } = setup()
    open(container)
    const body = container.querySelector<HTMLElement>("[data-composer-body]")!
    expect(body.className).not.toMatch(/visibility/)
    release()
    leave(container)
    expect(body.className).toMatch(/visibility/)
  })

  it("leaves a press on a composer control to that control", () => {
    const { container } = setup()
    open(container)
    const control = screen.getByTestId("agent-icon")
    pointerDown(control, "mouse")
    act(() => control.focus())
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(document.activeElement).toBe(control)
  })

  it("waits a moment before folding, and a return in time keeps it open", () => {
    const { container } = setup()
    open(container)
    release()
    fireEvent.mouseLeave(container)
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    fireEvent.mouseEnter(container)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(container).toHaveAttribute("data-composer-state", "expanded")
    leave(container)
    expect(container).toHaveAttribute("data-composer-state", "collapsed")
  })

  it("morphs one outline: pinned and clipped while moving, free once open", () => {
    const { container } = setup()
    const outline = container.querySelector<HTMLElement>(
      "[data-composer-outline]"
    )!
    const body = container.querySelector<HTMLElement>("[data-composer-body]")!
    // Folded: the outline is the bar's height; the body is hidden, so at
    // rest nothing is clipped.
    expect(outline.style.height).toBe("48px")
    expect(outline.style.clipPath).toBe("")
    expect(body.className).toContain("absolute")
    open(container)
    // Opening: still clipped while the height eases.
    expect(outline.style.clipPath).not.toBe("")
    act(() => {
      vi.advanceTimersByTime(400)
    })
    // Settled: nothing pinned or clipped, the body back in the flow.
    expect(outline.style.height).toBe("")
    expect(outline.style.clipPath).toBe("")
    expect(body.className).toContain("relative")
    // Folding again pins and clips at once, and lets go once it is down.
    release()
    leave(container)
    expect(outline.style.height).toBe("48px")
    expect(outline.style.clipPath).not.toBe("")
    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(outline.style.clipPath).toBe("")
  })
})

describe("ChatInput slow agent start (#1006)", () => {
  afterEach(() => cleanup())

  const base = {
    status: "connecting" as const,
    promptCapabilities: {
      image: false,
      audio: false,
      embedded_context: false,
    },
    onSend: () => {},
    onCancel: () => {},
    queue: [
      { id: "q1", text: "hello", modeId: null },
    ] as unknown as NonNullable<ComponentProps<typeof ChatInput>["queue"]>,
  }

  it("keeps the plain waiting hint before the wait turns slow", () => {
    const { container } = render(<ChatInput {...base} />)
    const hint = container.querySelector("[data-jenny-queue-waiting]")
    expect(hint?.textContent).toContain("waitingToSend")
    expect(screen.queryByRole("button", { name: "slowStartReconnect" })).toBe(
      null
    )
  })

  it("says nothing about the agent when the head waits for its own edit", () => {
    const queue = [{ ...base.queue[0], heldEdit: {} }]
    const { container } = render(<ChatInput {...base} queue={queue} />)
    expect(container.querySelector("[data-jenny-queue-waiting]")).toBeNull()
  })

  it("says the start is slow, how long it waited, and offers a reconnect", () => {
    const onReconnect = vi.fn()
    const { container } = render(
      <ChatInput
        {...base}
        queueSlowWaitSeconds={20}
        onQueueReconnect={onReconnect}
      />
    )
    const hint = container.querySelector("[data-jenny-queue-waiting]")
    expect(hint?.textContent).toContain("slowToStart")
    expect(hint?.textContent).not.toContain("waitingToSend")
    fireEvent.click(screen.getByRole("button", { name: "slowStartReconnect" }))
    expect(onReconnect).toHaveBeenCalledTimes(1)
  })
})

// #2451：从侧栏点开一个有消息的会话，光标要进它的输入框，切过去就能直接打字。
describe("ChatInput focus request from the sidebar", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetComposerFocusRequestForTests()
    editorState.ready = true
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    resetComposerFocusRequestForTests()
    editorState.ready = true
  })

  function renderTab(tabId: string, isActive: boolean) {
    let props: ComponentProps<typeof ChatInput> = {
      status: "connected",
      hasMessages: true,
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      onSend: vi.fn(),
      onCancel: vi.fn(),
      attachmentTabId: tabId,
      isActive,
    }
    const sidebarRow = document.createElement("button")
    sidebarRow.textContent = "demo 的另一个会话"
    document.body.appendChild(sidebarRow)
    const view = render(<ChatInput {...props} />)
    const container = view.container.querySelector("[data-composer-state]")!
    return {
      container,
      sidebarRow,
      activate() {
        props = { ...props, isActive: true }
        view.rerender(<ChatInput {...props} />)
      },
      update(next: Partial<ComponentProps<typeof ChatInput>>) {
        props = { ...props, ...next }
        view.rerender(<ChatInput {...props} />)
      },
      cleanup() {
        sidebarRow.remove()
      },
    }
  }

  it("expands and focuses the composer of the tab opened from the sidebar", () => {
    const tab = renderTab("tab-demo-2", false)
    expect(tab.container).toHaveAttribute("data-composer-state", "collapsed")
    // 用户点了侧栏的会话：焦点在侧栏按钮上，点的同时发出请求。
    tab.sidebarRow.focus()
    requestComposerFocus("tab-demo-2")
    tab.activate()
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(tab.container).toHaveAttribute("data-composer-state", "expanded")
    expect(document.activeElement).toBe(screen.getByTestId("editor"))
    tab.cleanup()
  })

  it("leaves another tab's composer collapsed", () => {
    const tab = renderTab("tab-other", false)
    tab.sidebarRow.focus()
    requestComposerFocus("tab-demo-2")
    tab.activate()
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(tab.container).toHaveAttribute("data-composer-state", "collapsed")
    expect(document.activeElement).toBe(tab.sidebarRow)
    tab.cleanup()
  })

  it("does not grab the caret when the tab is reached without a request", () => {
    const tab = renderTab("tab-demo-2", false)
    tab.sidebarRow.focus()
    tab.activate()
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(tab.container).toHaveAttribute("data-composer-state", "collapsed")
    tab.cleanup()
  })

  // 编辑器还没建好时用户就切走了：等编辑器的重试要停掉，过后不能把光标抢回来。
  it("stops waiting for the editor once the tab is switched away", () => {
    editorState.ready = false
    const tab = renderTab("tab-demo-2", false)
    tab.sidebarRow.focus()
    requestComposerFocus("tab-demo-2")
    tab.activate()
    act(() => {
      vi.advanceTimersByTime(50)
    })
    tab.update({ isActive: false })
    editorState.ready = true
    // 换一个回调让 memo 过的组件重画，编辑器这才挂上。
    tab.update({ onSend: vi.fn() })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(document.activeElement).toBe(tab.sidebarRow)
    tab.cleanup()
  })

  it("stops waiting for the editor once the user presses elsewhere", () => {
    editorState.ready = false
    const tab = renderTab("tab-demo-2", false)
    tab.sidebarRow.focus()
    requestComposerFocus("tab-demo-2")
    tab.activate()
    act(() => {
      vi.advanceTimersByTime(50)
    })
    // 点了空白处：输入框收起，这次聚焦作废。
    fireEvent.pointerDown(document.body)
    expect(tab.container).toHaveAttribute("data-composer-state", "collapsed")
    // 过后输入框因为别的原因又展开、编辑器也建好了，光标不能被抢过去。
    editorState.ready = true
    tab.update({ status: "connecting" })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(tab.container).toHaveAttribute("data-composer-state", "expanded")
    expect(document.activeElement).toBe(tab.sidebarRow)
    tab.cleanup()
  })
})
