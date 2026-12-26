import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({
  call: vi.fn(),
  notify: vi.fn(),
  desktop: false,
  remote: false,
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))
vi.mock("@/lib/notify", () => ({ notify: env.notify }))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => env.desktop,
  isRemoteDesktopWindow: () => env.remote,
}))

import { resetSystemResourcesForTests } from "@/lib/cowork/resources"
import { ResourceMeter } from "./resource-meter"

const GIB = 1024 ** 3

function raw(overrides: Record<string, unknown> = {}) {
  return {
    sampled_at: 1_700_000_000_000,
    cpu: { usage_percent: 12.4, cores: 8, load_average: [0.52, 1.04, 2.1] },
    memory: { total_bytes: 8 * GIB, available_bytes: 2 * GIB },
    swap: { total_bytes: 4 * GIB, used_bytes: GIB },
    disk: {
      path: "/home/ann",
      total_bytes: 100 * GIB,
      available_bytes: 40 * GIB,
    },
    workspace: null,
    memory_pressure: "normal",
    ...overrides,
  }
}

function renderMeter(locale: "en" | "zh-CN" = "en", narrow = false) {
  return render(
    <NextIntlClientProvider locale={locale} messages={{}}>
      <ResourceMeter narrow={narrow} />
    </NextIntlClientProvider>
  )
}

const q = (sel: string) => document.querySelector(sel)
/** One of the button's two forms; CSS shows one of them (`data-narrow`). */
const form = (name: "wide" | "narrow") => {
  const el = q(`[data-meter-form="${name}"]`)
  if (!el) throw new Error(`no ${name} form`)
  return el
}
const bars = (el: Element) => el.querySelectorAll("[data-meter-bar]").length
const COLOUR = /text-(amber|red|yellow)-/
const rows = () =>
  [...document.querySelectorAll("[data-resource-row]")].map(
    (row) => row.textContent
  )

beforeEach(() => {
  env.call.mockReset()
  env.notify.mockReset()
  env.desktop = false
  env.remote = false
  resetSystemResourcesForTests()
})

afterEach(() => {
  resetSystemResourcesForTests()
})

describe("ResourceMeter", () => {
  it("renders nothing until there is a reading, or when there never is one", async () => {
    env.call.mockRejectedValue({ code: "not_implemented", message: "x" })
    renderMeter()
    expect(q("[data-resource-meter]")).toBeNull()
    await vi.waitFor(() => expect(env.call).toHaveBeenCalledTimes(1))
    expect(q("[data-resource-meter]")).toBeNull()
  })

  it("renders nothing when a reading has no CPU, memory or disk figure (Windows)", async () => {
    env.call.mockResolvedValue(
      raw({ cpu: null, memory: null, swap: null, disk: null })
    )
    renderMeter()
    await vi.waitFor(() => expect(env.call).toHaveBeenCalledTimes(1))
    // 等读数发布出去、组件按它重新渲染以后再看。
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(q("[data-resource-meter]")).toBeNull()
  })

  it("renders nothing when CPU has no usage and nothing else has a figure", async () => {
    env.call.mockResolvedValue(
      raw({
        cpu: { usage_percent: null, cores: 4, load_average: null },
        memory: null,
        swap: null,
        disk: null,
      })
    )
    renderMeter()
    await vi.waitFor(() => expect(env.call).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(q("[data-resource-meter]")).toBeNull()
  })

  it("still shows the meter when only one figure is there", async () => {
    env.call.mockResolvedValue(raw({ cpu: null, memory: null, swap: null }))
    renderMeter()
    const button = await screen.findByRole("button", {
      name: "System resources (Server) · CPU — · Memory —",
    })
    await userEvent.click(button)
    await screen.findByText("Normal")
    expect(rows()).toEqual(["Disk60.0 / 100 GB40.0 GB free · /home/ann"])
  })

  it("writes both figures out, each with its name", async () => {
    env.call.mockResolvedValue(raw())
    renderMeter()
    const button = await screen.findByRole("button", {
      name: "System resources (Server) · CPU 12% · Memory 75%",
    })
    expect(form("wide").textContent).toBe("CPU12%Memory75%")
    expect(bars(form("wide"))).toBe(0)
    expect(button).toHaveAttribute("data-pressure", "normal")
    expect(button.querySelector("svg")).toBeNull()
    expect(env.notify).not.toHaveBeenCalled()
  })

  it("has a narrow form: a bar for each figure, with its number", async () => {
    env.call.mockResolvedValue(raw())
    renderMeter("zh-CN")
    await screen.findByRole("button")
    expect(form("wide").textContent).toBe("CPU12%内存75%")
    expect(form("narrow").textContent).toBe("12%75%")
    expect(bars(form("narrow"))).toBe(2)
  })

  it("shows one form at a time, and never wraps", async () => {
    env.call.mockResolvedValue(raw())
    renderMeter()
    const button = await screen.findByRole("button")
    expect(button).toHaveClass("group/meter", "whitespace-nowrap", "shrink-0")
    expect(form("wide")).toHaveClass("flex", "group-data-narrow/meter:hidden")
    expect(form("narrow")).toHaveClass("hidden", "group-data-narrow/meter:flex")
  })

  it("keeps room for 100% beside every number, so it does not jump", async () => {
    env.call.mockResolvedValue(raw())
    renderMeter()
    const button = await screen.findByRole("button")
    expect(button).toHaveClass("tabular-nums")
    const figures = button.querySelectorAll("[data-meter-figure]")
    expect([...figures].map((el) => el.textContent)).toEqual([
      "12%",
      "75%",
      "12%",
      "75%",
    ])
    for (const el of figures) {
      expect(el).toHaveClass("before:content-['100%']", "before:invisible")
      // A button centres its text: the number would drift off its label.
      expect(el).toHaveClass("text-start")
    }
  })

  it("writes a dash for the one figure that is missing", async () => {
    env.call.mockResolvedValue(raw({ cpu: null }))
    const view = renderMeter()
    await screen.findByRole("button")
    expect(form("wide").textContent).toBe("CPU—Memory75%")
    expect(form("narrow").textContent).toBe("—75%")
    view.unmount()
    resetSystemResourcesForTests()
    env.call.mockResolvedValue(raw({ memory: null }))
    renderMeter()
    await screen.findByRole("button")
    expect(form("wide").textContent).toBe("CPU12%Memory—")
    expect(form("narrow").textContent).toBe("12%—")
  })

  it("does not colour a busy CPU", async () => {
    env.call.mockResolvedValue(
      raw({ cpu: { usage_percent: 100, cores: 8, load_average: null } })
    )
    renderMeter()
    const button = await screen.findByRole("button")
    expect(form("wide").textContent).toBe("CPU100%Memory75%")
    expect(button.innerHTML).not.toMatch(COLOUR)
    expect(button.querySelector("svg")).toBeNull()
  })

  it("puts the warning sign and colour on memory alone, in both forms", async () => {
    env.call.mockResolvedValue(
      raw({
        cpu: { usage_percent: 100, cores: 8, load_average: null },
        memory: { total_bytes: 8 * GIB, available_bytes: GIB / 4 },
        memory_pressure: "critical",
      })
    )
    renderMeter()
    await screen.findByRole("button")
    for (const name of ["wide", "narrow"] as const) {
      const [cpu, memory] = [...form(name).children]
      expect(cpu.textContent).toContain("100%")
      expect(cpu.outerHTML).not.toMatch(COLOUR)
      expect(cpu.querySelector("svg")).toBeNull()
      expect(memory.textContent).toContain("97%")
      expect(memory.querySelector("svg")).toHaveClass("text-red-500")
      expect(memory.querySelector("[data-meter-figure]")).toHaveClass(
        "text-red-500"
      )
    }
  })

  it("opens to CPU, memory, swap and disk", async () => {
    env.call.mockResolvedValue(raw())
    renderMeter()
    await userEvent.click(await screen.findByRole("button"))
    expect(await screen.findByText("Normal")).toBeInTheDocument()
    expect(rows()).toEqual([
      "CPU12%8 cores · load 0.52 / 1.04 / 2.10",
      "Memory6.0 / 8.0 GB2.0 GB available",
      "Swap1.0 / 4.0 GB",
      "Disk60.0 / 100 GB40.0 GB free · /home/ann",
    ])
  })

  it("speaks the workspace's language", async () => {
    env.call.mockResolvedValue(raw())
    renderMeter("zh-CN")
    expect(
      await screen.findByRole("button", {
        name: "资源占用 (服务器) · CPU 12% · 内存 75%",
      })
    ).toBeInTheDocument()
  })

  it("is this computer's in the local desktop workspace", async () => {
    env.desktop = true
    env.call.mockResolvedValue(raw())
    renderMeter()
    expect(
      await screen.findByRole("button", { name: /\(This computer\)/ })
    ).toBeInTheDocument()
  })

  it("warns with a sign as well as a colour when memory is tight", async () => {
    env.call.mockResolvedValue(
      raw({
        memory: { total_bytes: 8 * GIB, available_bytes: GIB },
        memory_pressure: "warning",
      })
    )
    renderMeter()
    const button = await screen.findByRole("button", {
      name: "System resources (Server) · CPU 12% · Memory 88% · Tight",
    })
    expect(button).toHaveAttribute("data-pressure", "warning")
    expect(button.querySelector("svg")).not.toBeNull()
    // Tight is not yet worth interrupting for.
    expect(env.notify).not.toHaveBeenCalled()
    await userEvent.click(button)
    expect(await screen.findByText(/getting tight/)).toBeInTheDocument()
    expect(q("[data-resource-pressure]")).toHaveTextContent("Tight")
  })

  it("raises one notification when memory is almost full", async () => {
    env.call.mockResolvedValue(
      raw({
        memory: { total_bytes: 8 * GIB, available_bytes: GIB / 4 },
        memory_pressure: "critical",
      })
    )
    const view = renderMeter()
    await screen.findByRole("button", { name: /Almost full/ })
    expect(env.notify).toHaveBeenCalledTimes(1)
    expect(env.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warning",
        key: "cowork-memory-pressure",
        title: "Memory is almost full",
        description: expect.stringContaining("Server: 256 MB left of 8.0 GB."),
      })
    )
    // Mounted again in the same episode (the sidebar collapsing moves the
    // meter into the capsule): no second toast.
    view.unmount()
    renderMeter()
    await screen.findByRole("button", { name: /Almost full/ })
    expect(env.notify).toHaveBeenCalledTimes(1)
  })

  it("shows the workspace's own memory and the limit it runs under", async () => {
    env.call.mockResolvedValue(
      raw({
        workspace: {
          used_bytes: 3 * GIB,
          limit: { limit_bytes: 4 * GIB, used_bytes: 3.8 * GIB },
        },
        memory_pressure: "critical",
      })
    )
    renderMeter()
    // The limit is closer to full than the machine: it is the headline.
    const button = await screen.findByRole("button", {
      name: /Memory 95% · Almost full/,
    })
    expect(env.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining("205 MB left of 4.0 GB"),
      })
    )
    await userEvent.click(button)
    await screen.findByText("This workspace")
    expect(rows()).toContain(
      "This workspace3.0 GBIts own processes: agents, terminals, builds"
    )
    expect(rows()).toContain("Memory limit3.8 / 4.0 GB")
  })
})

/** A row like the sidebar foot: a neighbour that gives way, then the meter's
 *  own group. jsdom lays nothing out, so the widths are worked out here. */
describe("ResourceMeter picks the form that fits its row", () => {
  const WIDE = 130
  const NARROW = 80
  let row = 0
  let neighbour = 0
  let observers: { fire: () => void; targets: Element[] }[] = []
  const RealResizeObserver = globalThis.ResizeObserver
  const scrollWidth = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollWidth"
  )

  const meterWidth = () =>
    q("[data-resource-meter]")?.hasAttribute("data-narrow") ? NARROW : WIDE

  beforeEach(() => {
    observers = []
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const width =
          this.getAttribute("data-testid") === "neighbour"
            ? Math.max(Math.min(neighbour, row - meterWidth()), 0)
            : 0
        return { width } as DOMRect
      }
    )
    Object.defineProperty(Element.prototype, "scrollWidth", {
      configurable: true,
      get: () => Math.max(row, meterWidth()),
    })
    globalThis.ResizeObserver = class {
      private readonly entry: (typeof observers)[number]
      constructor(callback: ResizeObserverCallback) {
        const self = this as unknown as ResizeObserver
        this.entry = { fire: () => callback([], self), targets: [] }
        observers.push(this.entry)
      }
      // A browser reports a node as it starts observing it.
      observe(target: Element) {
        this.entry.targets.push(target)
        this.entry.fire()
      }
      unobserve() {}
      disconnect() {
        this.entry.targets = []
      }
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    globalThis.ResizeObserver = RealResizeObserver
    if (scrollWidth) {
      Object.defineProperty(Element.prototype, "scrollWidth", scrollWidth)
    }
  })

  function Row({ narrow, extra }: { narrow?: boolean; extra?: string }) {
    return (
      <NextIntlClientProvider locale="en" messages={{}}>
        <div data-resource-meter-row="">
          <span data-testid="neighbour" />
          <div>
            {extra && <span>{extra}</span>}
            <ResourceMeter narrow={narrow} />
          </div>
        </div>
      </NextIntlClientProvider>
    )
  }
  const resized = () =>
    observers.filter((o) => o.targets.length > 0).forEach((o) => o.fire())
  const isNarrow = () => q("[data-resource-meter]")?.hasAttribute("data-narrow")

  it("is wide when the row has room for everything", async () => {
    env.call.mockResolvedValue(raw())
    row = 300
    neighbour = 100
    render(<Row />)
    await screen.findByRole("button")
    expect(isNarrow()).toBe(false)
  })

  it("is narrow when wide would squeeze its neighbour, and follows the row", async () => {
    env.call.mockResolvedValue(raw())
    row = 220
    neighbour = 100
    render(<Row />)
    await screen.findByRole("button")
    expect(isNarrow()).toBe(true)
    row = 230
    resized()
    expect(isNarrow()).toBe(false)
    row = 229
    resized()
    expect(isNarrow()).toBe(true)
  })

  it("does not take even part of a pixel: that already cuts the text", async () => {
    env.call.mockResolvedValue(raw())
    row = 229.7
    neighbour = 100
    render(<Row />)
    await screen.findByRole("button")
    expect(isNarrow()).toBe(true)
  })

  it("is narrow when wide would spill out of the row", async () => {
    env.call.mockResolvedValue(raw())
    row = 100
    neighbour = 0
    render(<Row />)
    await screen.findByRole("button")
    expect(isNarrow()).toBe(true)
  })

  it("looks again when something in the row appears or changes", async () => {
    env.call.mockResolvedValue(raw())
    row = 240
    neighbour = 100
    const view = render(<Row />)
    await screen.findByRole("button")
    expect(isNarrow()).toBe(false)
    // The row keeps its width; what stands in it does not.
    neighbour = 120
    view.rerender(<Row extra="new" />)
    await vi.waitFor(() => expect(isNarrow()).toBe(true))
  })

  it("stays narrow where it is told to, whatever the room", async () => {
    env.call.mockResolvedValue(raw())
    row = 900
    neighbour = 100
    const view = render(<Row narrow />)
    await screen.findByRole("button")
    expect(isNarrow()).toBe(true)
    expect(observers).toHaveLength(0)
    view.rerender(<Row />)
    expect(isNarrow()).toBe(false)
  })

  it("stops watching once it is gone", async () => {
    env.call.mockResolvedValue(raw())
    row = 300
    neighbour = 100
    const view = render(<Row />)
    await screen.findByRole("button")
    expect(observers.some((o) => o.targets.length > 0)).toBe(true)
    view.unmount()
    expect(observers.every((o) => o.targets.length === 0)).toBe(true)
  })
})
