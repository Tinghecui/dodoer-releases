import { cleanup, render } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { PRODUCT_NAME } from "@/lib/cowork/brand"
import { AppBootLoading } from "./app-boot-loading"

afterEach(cleanup)

describe("AppBootLoading", () => {
  // AI QA #93: the splash said "codeg" in a Cowork deployment. It renders
  // before any messages are loaded, so the name is the brand constant.
  it("shows the product name, not the internal one", () => {
    const { container } = render(<AppBootLoading />)
    expect(container.textContent).toBe(PRODUCT_NAME)
    expect(container.textContent).not.toMatch(/codeg/i)
  })

  // #2235：和 iOS 壳的约定，壳靠这个属性认出页面还停在加载画面上
  it("marks the outermost element for the iOS shell", () => {
    const { container } = render(<AppBootLoading />)
    const root = container.firstElementChild
    expect(root).toHaveAttribute("data-codeg-boot", "loading")
    expect(container.querySelectorAll("[data-codeg-boot]")).toHaveLength(1)
  })
})
