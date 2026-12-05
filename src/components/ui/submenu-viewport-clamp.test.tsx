import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "./context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu"
import {
  SUBMENU_VIEWPORT_PADDING,
  submenuClampOffset,
} from "./submenu-viewport-clamp"

// 菜单夹回：窄窗口里 Radix 子菜单两边都放不下时只会翻边、挂在窗口外，
// 右键主菜单离窗口边太近时也会伸出去。越界时整块平移回窗口内，放得下时什么样式都不设。

describe("submenuClampOffset", () => {
  it("returns 0 when the menu fits", () => {
    expect(submenuClampOffset(100, 260, 520, 8)).toBe(0)
  })

  it("moves a menu past the left edge back to the padding", () => {
    expect(submenuClampOffset(-56, 104, 520, 8)).toBe(64)
  })

  it("moves a menu past the right edge back inside", () => {
    expect(submenuClampOffset(397, 557, 520, 8)).toBe(-45)
  })

  it("pins a menu wider than the window to the left padding", () => {
    expect(submenuClampOffset(30, 530, 510, 8)).toBe(-22)
    expect(submenuClampOffset(-40, 480, 520, 8)).toBe(48)
  })

  it("uses an 8px padding by default", () => {
    expect(SUBMENU_VIEWPORT_PADDING).toBe(8)
  })
})

const MENU_WIDTH = 160
let wrapperLeft = 0
let originalInnerWidth = 0

function rect(left: number, width: number): DOMRect {
  return {
    left,
    right: left + width,
    width,
    x: left,
    y: 0,
    top: 0,
    bottom: 100,
    height: 100,
    toJSON: () => ({}),
  } as DOMRect
}

function setViewport(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  })
}

beforeEach(() => {
  originalInnerWidth = window.innerWidth
  wrapperLeft = 0
  // 只有 Radix 的定位外层按测试摆的位置报尺寸，其余元素都是 0。
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-radix-popper-content-wrapper")) {
        return rect(wrapperLeft, MENU_WIDTH)
      }
      return rect(0, 0)
    }
  )
})

afterEach(() => {
  vi.restoreAllMocks()
  setViewport(originalInnerWidth)
})

function translateX(node: HTMLElement): number {
  const value = node.style.translate
  if (!value) return 0
  return Number.parseFloat(value)
}

function expectInside(node: HTMLElement, viewport: number) {
  const shift = translateX(node)
  expect(shift).not.toBe(0)
  expect(wrapperLeft + shift).toBeGreaterThanOrEqual(0)
  expect(wrapperLeft + MENU_WIDTH + shift).toBeLessThanOrEqual(viewport)
}

function renderContextMenu() {
  render(
    <ContextMenu>
      <ContextMenuTrigger>
        <div>target</div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem>First</ContextMenuItem>
        <ContextMenuSub open>
          <ContextMenuSubTrigger>More</ContextMenuSubTrigger>
          <ContextMenuSubContent>
            <ContextMenuItem>Nested</ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>
      </ContextMenuContent>
    </ContextMenu>
  )
  fireEvent.contextMenu(screen.getByText("target"))
}

function renderDropdownMenu() {
  render(
    <DropdownMenu open>
      <DropdownMenuTrigger>open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>First</DropdownMenuItem>
        <DropdownMenuSub open>
          <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem>Nested</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

async function subContent(slot: string): Promise<HTMLElement> {
  return waitFor(() => {
    const node = document.querySelector<HTMLElement>(`[data-slot="${slot}"]`)
    expect(node).toBeTruthy()
    return node as HTMLElement
  })
}

describe.each([
  ["context menu", renderContextMenu, "context-menu-sub-content"],
  ["dropdown menu", renderDropdownMenu, "dropdown-menu-sub-content"],
] as const)("%s submenu in a narrow window", (_name, renderMenu, slot) => {
  it.each([-56, 397])(
    "moves a submenu placed at %ipx back inside a 520px window",
    async (left) => {
      setViewport(520)
      wrapperLeft = left
      renderMenu()
      const node = await subContent(slot)
      await waitFor(() => expectInside(node, 520))
    }
  )

  it("sets no translate when the submenu fits a 1280px window", async () => {
    setViewport(1280)
    wrapperLeft = 300
    renderMenu()
    const node = await subContent(slot)
    // 量过一次以后才断言为空，免得断言跑在量之前。
    window.dispatchEvent(new Event("resize"))
    expect(node.style.translate).toBe("")
  })

  it("re-measures when the window is resized", async () => {
    setViewport(1280)
    wrapperLeft = 397
    renderMenu()
    const node = await subContent(slot)
    expect(node.style.translate).toBe("")
    setViewport(520)
    window.dispatchEvent(new Event("resize"))
    await waitFor(() => expectInside(node, 520))
  })
})

describe("context menu content in a narrow window", () => {
  it.each([-56, 397])(
    "moves the main menu placed at %ipx back inside a 520px window",
    async (left) => {
      setViewport(520)
      wrapperLeft = left
      render(
        <ContextMenu>
          <ContextMenuTrigger>
            <div>target</div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>First</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )
      fireEvent.contextMenu(screen.getByText("target"))
      const node = await subContent("context-menu-content")
      expect(node.className).toContain("max-w-[calc(100vw-1rem)]")
      await waitFor(() => expectInside(node, 520))
    }
  )
})
