import { describe, expect, it } from "vitest"

import { tipIndexFor, welcomeTipsFor } from "./welcome-hero"

describe("welcomeTipsFor", () => {
  it("门户模式下不提模型供应商、网页服务", () => {
    const keys = welcomeTipsFor(true).map((tip) => tip.key)
    expect(keys).not.toContain("modelProviders")
    expect(keys).not.toContain("webService")
    expect(keys.length).toBeGreaterThan(0)
  })

  it("非门户照旧有这两条", () => {
    const keys = welcomeTipsFor(false).map((tip) => tip.key)
    expect(keys).toContain("modelProviders")
    expect(keys).toContain("webService")
  })

  it("模型供应商那条跟着「智能体」页走：没有这一页的窗口里不出", () => {
    const keys = (pages: string[]) =>
      welcomeTipsFor(false, new Set(pages)).map((tip) => tip.key)
    expect(keys(["agents"])).toContain("modelProviders")
    expect(keys(["appearance"])).not.toContain("modelProviders")
  })

  it("门户模式只少这两条，其余顺序不变", () => {
    const all = welcomeTipsFor(false).map((tip) => tip.key)
    const portal = welcomeTipsFor(true).map((tip) => tip.key)
    expect(portal).toEqual(
      all.filter((key) => key !== "modelProviders" && key !== "webService")
    )
  })
})

describe("tipIndexFor", () => {
  it("列表变短时不越界", () => {
    const full = welcomeTipsFor(false).length
    const short = welcomeTipsFor(true).length
    for (const roll of [0, 0.5, 0.999999]) {
      expect(tipIndexFor(roll, full)).toBeLessThan(full)
      expect(tipIndexFor(roll, short)).toBeLessThan(short)
      expect(tipIndexFor(roll, short)).toBeGreaterThanOrEqual(0)
    }
    // 原来排在最后一条的随机数，门户下落在新列表的最后一条
    expect(tipIndexFor(0.999999, short)).toBe(short - 1)
  })
})
