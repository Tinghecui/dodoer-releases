import { describe, expect, it } from "vitest"

import { formatNextFire } from "./schedule-watch"

describe("formatNextFire", () => {
  it("is the time alone today, and carries the date on another day", () => {
    const now = new Date(2026, 10, 26, 9, 0)
    expect(formatNextFire(new Date(2026, 10, 26, 14, 5), "en-GB", now)).toBe(
      "14:05"
    )
    const tomorrow = formatNextFire(new Date(2026, 10, 27, 8, 0), "en-GB", now)
    expect(tomorrow).toContain("08:00")
    expect(tomorrow).toContain("27")
  })
})
