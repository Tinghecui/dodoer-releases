import { act, createEvent, fireEvent, render } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer"

/**
 * iOS 上抽屉里的按钮点了没反应：Base UI 的抽屉在不能滚动的地方，只要手指
 * 有一点移动就对 touchmove 调 preventDefault，iOS 见到就不再发 click。
 * 这里锁住：从可点的元素上按下去不参与滑动（touchmove 不被拦），从空白处
 * 按下去照样滑动（touchmove 被拦、抽屉跟手）。
 */

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

// jsdom 没有 elementFromPoint；Base UI 用它找触点下的元素，测试里让它直接
// 返回这次手势的起点元素。
let elementAtPoint: Element | null = null
const originalElementFromPoint = (
  document as Document & { elementFromPoint?: unknown }
).elementFromPoint

function stubElementFromPoint() {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => elementAtPoint,
  })
}

afterEach(() => {
  elementAtPoint = null
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: originalElementFromPoint,
  })
})

/** 在 target 上走一遍 touchstart → 向左 dx 的 touchmove → touchend，返回 touchmove 事件。 */
function swipe(target: Element, dx: number) {
  elementAtPoint = target
  const start = { clientX: 100, clientY: 100, target }
  const moved = { clientX: 100 - dx, clientY: 100, target }
  fireEvent.touchStart(target, {
    touches: [start],
    targetTouches: [start],
    changedTouches: [start],
  })
  const move = createEvent.touchMove(target, {
    cancelable: true,
    touches: [moved],
    targetTouches: [moved],
    changedTouches: [moved],
  })
  fireEvent(target, move)
  fireEvent.touchEnd(target, {
    touches: [],
    targetTouches: [],
    changedTouches: [moved],
  })
  return move
}

async function renderDrawer() {
  stubElementFromPoint()
  render(
    <Drawer open swipeDirection="left">
      <DrawerContent showCloseButton={false}>
        <DrawerTitle>Sidebar</DrawerTitle>
        <div data-testid="blank">空白处</div>
        <button type="button" data-testid="button">
          <svg data-testid="button-icon" />
        </button>
        <a href="#x" data-testid="link">
          <span data-testid="link-label">链接</span>
        </a>
        <div role="button" tabIndex={0} data-testid="role-button">
          调度员
        </div>
        <div role="menuitem" tabIndex={0} data-testid="role-menuitem">
          菜单项
        </div>
        <input data-testid="input" />
      </DrawerContent>
    </Drawer>
  )
  await settle()
}

function byTestId(id: string): Element {
  const el = document.querySelector(`[data-testid="${id}"]`)
  if (!el) throw new Error(`missing ${id}`)
  return el
}

describe("drawer touch swipe vs. taps on interactive elements", () => {
  it.each([
    ["button", "button-icon"],
    ["a", "link-label"],
    ["[role=button]", "role-button"],
    ["[role=menuitem]", "role-menuitem"],
  ])(
    "a sub-pixel move starting on %s does not preventDefault the touchmove",
    async (_kind, id) => {
      await renderDrawer()
      const move = swipe(byTestId(id), 0.5)
      expect(move.defaultPrevented).toBe(false)
    }
  )

  it("still claims the swipe when it starts on a blank area", async () => {
    await renderDrawer()
    const move = swipe(byTestId("blank"), 40)
    expect(move.defaultPrevented).toBe(true)
  })

  it("does not mark text inputs as swipe-ignored", async () => {
    await renderDrawer()
    swipe(byTestId("input"), 0.5)
    expect(byTestId("input").hasAttribute("data-base-ui-swipe-ignore")).toBe(
      false
    )
  })
})
