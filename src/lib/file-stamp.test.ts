import { describe, expect, it } from "vitest"
import { localFileStamp } from "./file-stamp"

describe("localFileStamp", () => {
  it("writes the local wall-clock time, not UTC", () => {
    // Built from local fields, so the expectation holds in any time zone.
    expect(localFileStamp(new Date(2026, 10, 29, 1, 2, 3))).toBe(
      "2026-11-29-01-02-03"
    )
  })
})
