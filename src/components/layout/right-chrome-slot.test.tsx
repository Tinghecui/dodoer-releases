import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import {
  RightChromePortal,
  RightChromeSlot,
} from "@/components/layout/right-chrome-slot"
import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"

function Harness({ hidden }: { hidden: boolean }) {
  return (
    <>
      <RightChromeSlot />
      <OverlayHostHiddenProvider hidden={hidden}>
        <div data-testid="host">
          <RightChromePortal
            enabled
            fallback={<button type="button">fallback-button</button>}
          >
            <button type="button">corner-button</button>
          </RightChromePortal>
        </div>
      </OverlayHostHiddenProvider>
    </>
  )
}

describe("RightChromePortal", () => {
  it("可见时把按钮挂到右上胶囊的槽位里", () => {
    const { container } = render(<Harness hidden={false} />)
    const slot = container.querySelector("[data-right-chrome-slot]")!
    expect(slot.textContent).toContain("corner-button")
    expect(screen.queryByText("fallback-button")).toBeNull()
  })

  // #2596：只读视图盖住自己的会话时，自己会话的留言、分享按钮不能还留在
  // 右上胶囊里（看得见、点得到，点了会把自己的新留言标成已读）。
  it("宿主被藏起来时不往槽位里挂，只在原处画 fallback", () => {
    const { container } = render(<Harness hidden />)
    const slot = container.querySelector("[data-right-chrome-slot]")!
    expect(slot.textContent).toBe("")
    expect(screen.queryByText("corner-button")).toBeNull()
    const host = screen.getByTestId("host")
    expect(host.textContent).toContain("fallback-button")
  })

  it("藏起来再恢复后回到槽位", () => {
    const { container, rerender } = render(<Harness hidden />)
    rerender(<Harness hidden={false} />)
    const slot = container.querySelector("[data-right-chrome-slot]")!
    expect(slot.textContent).toContain("corner-button")
  })
})
