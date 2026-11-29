import { render } from "@testing-library/react"
// The library's dev-only constraint check (the one that logs "invalid
// configuration") is stripped from the build tests resolve to by default, so
// the render test loads its development build by path.
// @ts-expect-error -- the development build ships no declarations of its own
import * as panelsDevBuild from "../../../node_modules/react-resizable-panels/dist/react-resizable-panels.browser.development.esm.js"
import { afterEach, describe, expect, it, vi } from "vitest"

import { resolvePanelSizeProps, resolvePanelSizeRange } from "./panel-size"

const { Panel, PanelGroup } =
  panelsDevBuild as typeof import("react-resizable-panels")

// The workspace's terminal, sidebar and aux panels: the default size each one
// seeds the library with, and a px range on a typical window.
const PANELS = [
  {
    name: "terminal",
    defaultSize: 28,
    range: resolvePanelSizeRange(120, 600, 900),
  },
  {
    name: "sidebar",
    defaultSize: 18,
    range: resolvePanelSizeRange(200, 480, 1440),
  },
  {
    name: "aux",
    defaultSize: 18,
    range: resolvePanelSizeRange(280, 720, 1440),
  },
]

describe("resolvePanelSizeProps", () => {
  it.each(PANELS)("keeps the closed $name default within a 0 range", (p) => {
    expect(resolvePanelSizeProps(false, p.defaultSize, p.range)).toEqual({
      defaultSize: 0,
      minSize: 0,
      maxSize: 0,
    })
  })

  it.each(PANELS)("passes the open $name range through", (p) => {
    const props = resolvePanelSizeProps(true, p.defaultSize, p.range)
    expect(props.minSize).toBe(p.range.minSize)
    expect(props.maxSize).toBe(p.range.maxSize)
    expect(props.defaultSize).toBeGreaterThanOrEqual(props.minSize)
    expect(props.defaultSize).toBeLessThanOrEqual(props.maxSize)
  })

  it("keeps an in-range default as it is", () => {
    expect(
      resolvePanelSizeProps(true, 28, { minSize: 10, maxSize: 60 }).defaultSize
    ).toBe(28)
  })

  it("clamps a default outside a narrow open range", () => {
    expect(
      resolvePanelSizeProps(true, 28, { minSize: 30, maxSize: 50 }).defaultSize
    ).toBe(30)
    expect(
      resolvePanelSizeProps(true, 28, { minSize: 5, maxSize: 20 }).defaultSize
    ).toBe(20)
  })
})

describe("panel configuration warnings", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function renderGroup(open: boolean) {
    const range = resolvePanelSizeRange(120, 600, 900)
    return (
      <PanelGroup direction="vertical">
        <Panel id="workspace" order={1} defaultSize={72} minSize={15} />
        <Panel
          id="terminal"
          order={2}
          {...resolvePanelSizeProps(open, 28, range)}
        />
      </PanelGroup>
    )
  }

  it("would catch a closed panel whose default exceeds its max", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    render(
      <PanelGroup direction="vertical">
        <Panel id="workspace" order={1} defaultSize={72} />
        <Panel id="terminal" order={2} defaultSize={28} maxSize={0} />
      </PanelGroup>
    )
    const messages = warn.mock.calls.map((args) => String(args[0]))
    expect(messages.join("\n")).toContain("invalid configuration")
  })

  it("logs no invalid configuration while closed, opened and closed again", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { rerender } = render(renderGroup(false))
    rerender(renderGroup(true))
    rerender(renderGroup(false))
    const messages = warn.mock.calls.map((args) => String(args[0]))
    expect(messages.filter((m) => m.includes("invalid configuration"))).toEqual(
      []
    )
  })
})
