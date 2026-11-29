import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ChatImage } from "./chat-image"

const observers: TestResizeObserver[] = []

class TestResizeObserver implements ResizeObserver {
  observe = vi.fn()
  unobserve = vi.fn()
  disconnect = vi.fn()

  constructor(private callback: ResizeObserverCallback) {
    observers.push(this)
  }

  resize() {
    this.callback([], this)
  }
}

function image(alt = "shot") {
  return screen.getByRole<HTMLImageElement>("img", { name: alt })
}

function load(element: HTMLImageElement, width: number, height: number) {
  Object.defineProperties(element, {
    naturalWidth: { configurable: true, value: width },
    naturalHeight: { configurable: true, value: height },
  })
  fireEvent.load(element)
}

function expectWidth(element: HTMLImageElement, expected: number) {
  expect(element.style.width).toMatch(/px$/)
  expect(Number.parseFloat(element.style.width)).toBeCloseTo(expected, 6)
  expect(element.style.maxWidth).toBe("100%")
  expect(element.style.height).toBe("auto")
}

beforeEach(() => {
  observers.length = 0
  vi.stubGlobal("ResizeObserver", TestResizeObserver)
  vi.stubGlobal("innerHeight", 900)
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false)
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(0)
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(
    0
  )
  // jsdom has no layout. Each fixture supplies its own available wrapper width.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const fixture = this.closest<HTMLElement>("[data-width]")
      return new DOMRect(0, 0, Number(fixture?.dataset.width ?? 736), 0)
    }
  )
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("ChatImage", () => {
  it("uses the message column for portraits and still fits inset tool cards", () => {
    render(
      <div data-chat-image-column="" data-width="736">
        <div data-width="664">
          <ChatImage src="/portrait.png" alt="shot" />
        </div>
      </div>
    )
    load(image(), 900, 1600)
    expectWidth(image(), 441.6)
    expect(observers[0].observe).toHaveBeenCalledTimes(2)

    load(image(), 1170, 5000)
    expectWidth(image(), 664)
  })

  it("subtracts column padding and updates when only the column changes", () => {
    const view = render(
      <div
        data-chat-image-column=""
        data-width="768"
        style={{ padding: "0 16px" }}
      >
        <div data-width="664">
          <ChatImage src="/portrait.png" alt="shot" />
        </div>
      </div>
    )
    load(image(), 900, 1600)
    expectWidth(image(), 441.6)
    view.container.firstElementChild!.setAttribute("data-width", "668")
    act(() => observers[0].resize())
    expectWidth(image(), 381.6)
  })

  it("reserves a full-width square before natural dimensions are available", () => {
    render(<ChatImage src="/pending.png" alt="shot" />)
    expect(image().style.width).toBe("100%")
    expect(image().style.maxWidth).toBe("100%")
    expect(image().style.height).toBe("auto")
    expect(image().style.aspectRatio).toBe("1 / 1")
    expect(observers).toHaveLength(1)
    expect(observers[0].observe).toHaveBeenCalledWith(image().parentElement)
  })

  it("reserves the width/height prop ratio, then uses natural load dimensions", () => {
    render(<ChatImage src="/pending.png" alt="shot" width={200} height={100} />)
    expectWidth(image(), 400)
    expect(image().style.aspectRatio).toBe("200 / 100")

    load(image(), 900, 1600)
    expectWidth(image(), 441.6)
    expect(image().style.aspectRatio).toBe("900 / 1600")
    expect(image().style.maxHeight).toBe("none")
  })

  it("sizes a loaded landscape image and preserves the caller's load callback", () => {
    const onLoad = vi.fn((event) => {
      expect(event.currentTarget).toBe(image())
      expect(event.currentTarget.naturalWidth).toBe(2400)
    })
    render(<ChatImage src="/landscape.png" alt="shot" onLoad={onLoad} />)
    load(image(), 2400, 1350)

    expectWidth(image(), 736)
    expect(image().style.aspectRatio).toBe("2400 / 1350")
    expect(onLoad).toHaveBeenCalledTimes(1)
  })

  it("does not reuse old natural dimensions when the source changes", () => {
    const { rerender } = render(<ChatImage src="/first.png" alt="shot" />)
    load(image(), 160, 160)
    expectWidth(image(), 320)

    rerender(<ChatImage src="/second.png" alt="shot" />)
    expect(image().getAttribute("src")).toBe("/second.png")
    expect(image().style.width).toBe("100%")
    expect(image().style.aspectRatio).toBe("1 / 1")

    load(image(), 1170, 5000)
    expectWidth(image(), 736)
    expect(image().style.aspectRatio).toBe("1170 / 5000")
  })

  it("uses new source dimension props while that source is still loading", () => {
    const { rerender } = render(<ChatImage src="/first.png" alt="shot" />)
    load(image(), 900, 1600)
    rerender(<ChatImage src="/second.png" alt="shot" width={100} height={50} />)
    expectWidth(image(), 200)
    expect(image().style.aspectRatio).toBe("100 / 50")
  })

  it("recalculates from ResizeObserver when its container narrows and widens", () => {
    const { getByTestId } = render(
      <div data-testid="wrapper" data-width="736">
        <ChatImage src="/landscape.png" alt="shot" />
      </div>
    )
    load(image(), 2400, 1350)
    expectWidth(image(), 736)

    getByTestId("wrapper").dataset.width = "200"
    act(() => observers[0].resize())
    expectWidth(image(), 200)

    getByTestId("wrapper").dataset.width = "736"
    act(() => observers[0].resize())
    expectWidth(image(), 736)
    expect(observers).toHaveLength(1)
  })

  it("updates the normal height cap on a window resize", () => {
    render(<ChatImage src="/normal.png" alt="shot" />)
    load(image(), 800, 700)
    expectWidth(image(), 720)

    vi.stubGlobal("innerHeight", 600)
    fireEvent(window, new Event("resize"))
    expectWidth(image(), 480)

    vi.stubGlobal("innerHeight", 1400)
    fireEvent(window, new Event("resize"))
    expectWidth(image(), 736)
  })

  it.each([
    { naturalWidth: 2400, naturalHeight: 1350 },
    { naturalWidth: 900, naturalHeight: 1600 },
    { naturalWidth: 1170, naturalHeight: 5000 },
    { naturalWidth: 160, naturalHeight: 160 },
  ])(
    "bounds $naturalWidth x $naturalHeight independently in different wrappers",
    ({ naturalWidth, naturalHeight }) => {
      const widths = [80, 360, 736]
      render(
        <>
          {widths.map((width) => (
            <div data-width={width} key={width}>
              <ChatImage src="/shared.png" alt={`shot-${width}`} />
            </div>
          ))}
        </>
      )
      for (const width of widths) {
        const element = image(`shot-${width}`)
        load(element, naturalWidth, naturalHeight)
        const actual = Number.parseFloat(element.style.width)
        expect(element.style.width).toMatch(/px$/)
        expect(actual).toBeGreaterThan(0)
        expect(actual).toBeLessThanOrEqual(width)
        expect(actual).toBeLessThanOrEqual(2 * naturalWidth)
        expect(element.style.aspectRatio).toBe(
          `${naturalWidth} / ${naturalHeight}`
        )
      }
      expectWidth(image("shot-80"), 80)
      expect(observers).toHaveLength(3)
    }
  )

  it("disconnects its observer and removes the same resize listener on unmount", () => {
    const add = vi.spyOn(window, "addEventListener")
    const remove = vi.spyOn(window, "removeEventListener")
    const { unmount } = render(<ChatImage src="/image.png" alt="shot" />)
    const listener = add.mock.calls.find(([type]) => type === "resize")?.[1]
    expect(listener).toBeTypeOf("function")

    unmount()
    expect(observers[0].disconnect).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith("resize", listener)
  })

  it("sizes an already complete cached image without waiting for a load event", () => {
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(
      true
    )
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(
      800
    )
    vi.spyOn(
      HTMLImageElement.prototype,
      "naturalHeight",
      "get"
    ).mockReturnValue(700)
    const onLoad = vi.fn()
    render(<ChatImage src="/cached.png" alt="shot" onLoad={onLoad} />)

    expectWidth(image(), 720)
    expect(image().style.aspectRatio).toBe("800 / 700")
    expect(onLoad).not.toHaveBeenCalled()
  })
})
