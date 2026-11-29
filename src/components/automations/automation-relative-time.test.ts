import { describe, expect, it } from "vitest"
import {
  formatRelative,
  formatRelativeFuture,
} from "./automation-relative-time"

const now = Date.parse("2026-11-29T12:00:00Z")
const minute = 60_000
const at = (offset: number) => new Date(now + offset).toISOString()

// The automation list used hard-coded English ("now", "5m", "1m后运行")
// whatever the interface language (upstream #1653).
describe("automation relative time", () => {
  it("follows the interface language, with this page's own rounding", () => {
    expect(formatRelative(at(-20_000), now, "zh-CN")).toBe("刚刚")
    expect(formatRelative(at(-5 * minute), now, "zh-CN")).toBe("5分钟")
    expect(formatRelative(at(-5 * minute), now, "en")).toBe("5m")
    expect(formatRelative(at(-22 * 24 * 60 * minute), now, "zh-CN")).toBe(
      "22天"
    )
    expect(formatRelative(at(-3 * 60 * minute), now, "zh-TW")).toBe("3小時")
    expect(formatRelativeFuture(at(10_000), now, "zh-CN")).toBe("1分钟")
    expect(formatRelativeFuture(at(3 * 60 * minute), now, "en")).toBe("3h")
    expect(formatRelative(null, now, "zh-CN")).toBe("—")
  })
})
