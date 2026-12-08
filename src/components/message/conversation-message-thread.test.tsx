import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MessageThreadContent } from "@/components/ai-elements/message-thread"
import { useStickToBottomContext } from "use-stick-to-bottom"
import { ConversationMessageThread } from "./conversation-message-thread"

// Keep the real stick-to-bottom engine: asserting animation props alone misses
// spring writes queued by content resizes during hydration.
let height: number
let writes: { top: number; bottom: number }[]
let observers: Set<TestResizeObserver>
let positions: WeakMap<HTMLElement, number>
class TestResizeObserver {
  targets = new Set<Element>()
  constructor(readonly callback: ResizeObserverCallback) {
    observers.add(this)
  }
  observe(target: Element) {
    this.targets.add(target)
  }
  unobserve(target: Element) {
    this.targets.delete(target)
  }
  disconnect() {
    this.targets.clear()
    observers.delete(this)
  }
}

function deliverResize() {
  act(() => {
    for (const observer of observers) {
      observer.callback(
        [...observer.targets].map(
          (target) =>
            ({
              target,
              contentRect: {
                height: target.hasAttribute("data-content") ? height : 400,
              },
            }) as ResizeObserverEntry
        ),
        observer as unknown as ResizeObserver
      )
    }
  })
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function viewportOf(view: ReturnType<typeof render>) {
  return view.container.querySelector("[data-content]")!
    .parentElement as HTMLElement
}

/** Moves the viewport without a write the test counts — a scroll the thread
 *  did not ask for (a virtual-list correction, a clamp) — and, unless told
 *  otherwise, delivers the scroll event the browser would fire for it. */
function drift(viewport: HTMLElement, top: number, event = true) {
  act(() => {
    positions.set(viewport, top)
    if (event) viewport.dispatchEvent(new Event("scroll"))
  })
}

function gap(viewport: HTMLElement) {
  return height - 400 - viewport.scrollTop
}

function ScrollOnSend() {
  const { scrollToBottom } = useStickToBottomContext()
  return <button onClick={() => scrollToBottom()}>send</button>
}

function thread(id = "a", active = true, loading = false) {
  return (
    <ConversationMessageThread key={`${id}:${active}`} loading={loading}>
      <MessageThreadContent data-content="true">messages</MessageThreadContent>
      <ScrollOnSend />
    </ConversationMessageThread>
  )
}

function expectBottomWrites() {
  expect(writes.length).toBeGreaterThan(0)
  for (const { top, bottom } of writes) {
    expect(Math.abs(top - bottom)).toBeLessThanOrEqual(2)
  }
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "Date",
      "performance",
    ],
  })
  height = 2400
  writes = []
  observers = new Set()
  vi.stubGlobal("ResizeObserver", TestResizeObserver)
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    () => height
  )
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400)
  positions = new WeakMap<HTMLElement, number>()
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(
    function (this: HTMLElement) {
      return positions.get(this) ?? 0
    }
  )
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(
    function (this: HTMLElement, top: number) {
      positions.set(this, Math.max(0, Math.min(top, height - 400)))
      writes.push({ top, bottom: Math.max(0, height - 400) })
    }
  )
})

afterEach(() => {
  cleanup()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("conversation entry scrolling", () => {
  it("pins cached history before paint and through initial measurements", async () => {
    const view = render(thread())
    expect(
      view.container.querySelector("[data-content]")?.parentElement?.scrollTop
    ).toBe(2000)
    deliverResize()
    await advance(100)
    height = 3100
    deliverResize()
    await advance(100)
    height = 2200
    deliverResize()
    await advance(1300)
    expectBottomWrites()
  })

  it("keeps explicit send scrolling instant during entry too", async () => {
    const view = render(thread())
    deliverResize()
    await advance(100)
    height += 800
    act(() => view.getByRole("button", { name: "send" }).click())
    await advance(1400)
    expectBottomWrites()
    expect(writes[writes.length - 1].top).toBeGreaterThanOrEqual(height - 402)
  })

  it("pins history even when loading takes longer than the entry interval", async () => {
    height = 400
    const view = render(thread("a", true, true))
    deliverResize()
    await advance(2000)
    height = 4000
    view.rerender(thread("a", true, false))
    deliverResize()
    await advance(1500)
    expectBottomWrites()
    expect(writes[writes.length - 1]?.top).toBeGreaterThanOrEqual(3598)
  })

  it("restarts entry for another conversation and for a cached tab reactivation", async () => {
    const view = render(thread())
    deliverResize()
    await advance(1600)
    for (const [id, active] of [
      ["b", true],
      ["b", false],
      ["b", true],
    ] as const) {
      writes = []
      height += 500
      view.rerender(thread(id, active))
      deliverResize()
      await advance(1500)
      expectBottomWrites()
    }
  })

  it("enters a streaming reply instantly, then restores animated following", async () => {
    render(thread())
    deliverResize()
    for (let elapsed = 0; elapsed < 1500; elapsed += 100) {
      height += 120
      deliverResize()
      await advance(100)
    }
    expectBottomWrites()

    writes = []
    height += 600
    deliverResize()
    await advance(1500)
    expect(writes.some(({ top, bottom }) => bottom - top > 2)).toBe(true)
    expect(
      Math.abs(writes[writes.length - 1].top - (height - 400))
    ).toBeLessThanOrEqual(2)
  })

  it("stays transparent while rows measure, then fades in at the bottom", async () => {
    const view = render(thread())
    const revealed = () =>
      view.container.querySelector("[data-thread-revealed]") !== null
    expect(revealed()).toBe(false)
    await advance(60)
    deliverResize()
    await advance(60)
    expect(revealed()).toBe(false)
    await advance(40)
    expect(revealed()).toBe(true)
  })

  it("reveals by the cap even while rows keep resizing", async () => {
    const view = render(thread())
    for (let i = 0; i < 8; i++) {
      deliverResize()
      await advance(60)
    }
    expect(view.container.querySelector("[data-thread-revealed]")).not.toBe(
      null
    )
  })

  it("disconnects entry observers on unmount", () => {
    const view = render(thread())
    view.unmount()
    expect(observers.size).toBe(0)
  })
})

describe("staying at the bottom", () => {
  it("re-engages the entry pin after a scroll nobody asked for", async () => {
    const view = render(thread())
    const viewport = viewportOf(view)
    deliverResize()
    await advance(100)
    // 先有一次在底部的滚动事件，库才知道「上一次」在哪里
    drift(viewport, height - 400)
    await advance(20)
    // 虚拟列表的修正把视图往上挪了：库把它当成用户往上翻，松开了锁
    drift(viewport, 900)
    await advance(20)
    height += 700
    deliverResize()
    await advance(1500)
    expect(gap(viewport)).toBeLessThanOrEqual(2)
  })

  it("returns to the bottom when that scroll is the last thing to happen on entry", async () => {
    const view = render(thread())
    const viewport = viewportOf(view)
    deliverResize()
    await advance(100)
    drift(viewport, height - 400)
    await advance(20)
    // 最后一次量行高之后，虚拟列表的修正才把视图往上挪，库松开了锁；
    // 之后再没有大小变化
    drift(viewport, 900)
    await advance(1500)
    expect(gap(viewport)).toBeLessThanOrEqual(2)
  })

  it("leaves a reader who scrolls up after an entry correction where they are", async () => {
    const view = render(thread())
    const viewport = viewportOf(view)
    deliverResize()
    await advance(100)
    drift(viewport, height - 400)
    await advance(20)
    // 进场时的修正先让库松开了锁，接着用户自己往上翻（库已经松开，
    // 不会再经过 stopScroll）
    drift(viewport, 900)
    await advance(5)
    act(() => {
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }))
    })
    drift(viewport, 600)
    await advance(20)
    height += 900
    deliverResize()
    await advance(1500)
    expect(viewport.scrollTop).toBe(600)
  })

  it("returns to the bottom when the view drifts up under the lock", async () => {
    height = 3000
    const view = render(thread())
    const viewport = viewportOf(view)
    deliverResize()
    await advance(1600)
    // 内容变矮（量出来比估的小），同一帧里视图被挪到了中间：
    // 库在 resize 期间不认这次滚动，锁还挂着，却停在了中间
    height = 2700
    deliverResize()
    drift(viewport, 1200)
    await advance(100)
    expect(gap(viewport)).toBeLessThanOrEqual(2)
  })

  it("comes back to the bottom when the window is shown again", async () => {
    const view = render(thread())
    const viewport = viewportOf(view)
    deliverResize()
    await advance(1600)
    // 窗口在后台时没有一帧画面：内容长了，视图没跟上，也没有滚动事件
    drift(viewport, 800, false)
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    await advance(100)
    expect(gap(viewport)).toBeLessThanOrEqual(2)
  })

  it("leaves a reader who scrolled up where they are as content arrives", async () => {
    const view = render(thread())
    const viewport = viewportOf(view)
    deliverResize()
    await advance(1600)
    drift(viewport, height - 400)
    await advance(20)
    act(() => {
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }))
    })
    drift(viewport, 700)
    await advance(20)
    for (let i = 0; i < 5; i++) {
      height += 400
      deliverResize()
      await advance(200)
    }
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    await advance(500)
    expect(viewport.scrollTop).toBe(700)
  })

  it("does not pull a reader back during entry either", async () => {
    const view = render(thread())
    const viewport = viewportOf(view)
    deliverResize()
    await advance(100)
    drift(viewport, height - 400)
    await advance(20)
    act(() => {
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }))
    })
    drift(viewport, 600)
    await advance(20)
    height += 900
    deliverResize()
    await advance(1500)
    expect(viewport.scrollTop).toBe(600)
  })
})
