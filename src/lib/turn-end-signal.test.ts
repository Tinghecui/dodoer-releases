import { describe, expect, it } from "vitest"
import { turnEndedSince } from "@/lib/turn-end-signal"

describe("turnEndedSince", () => {
  it("settles on the prompting → idle edge", () => {
    expect(
      turnEndedSince(
        { status: "prompting", turnEndSeq: 0 },
        { status: "connected", turnEndSeq: 1 }
      )
    ).toBe(true)
  })

  it("settles a turn replayed whole: idle on both sides, count moved", () => {
    expect(
      turnEndedSince(
        { status: "connected", turnEndSeq: 2 },
        { status: "connected", turnEndSeq: 3 }
      )
    ).toBe(true)
  })

  it("does nothing while nothing ended", () => {
    expect(
      turnEndedSince(
        { status: "connected", turnEndSeq: 3 },
        { status: "connected", turnEndSeq: 3 }
      )
    ).toBe(false)
    expect(
      turnEndedSince(
        { status: "connected", turnEndSeq: 3 },
        { status: "prompting", turnEndSeq: 3 }
      )
    ).toBe(false)
  })

  it("waits for the new turn when the replay already started another", () => {
    expect(
      turnEndedSince(
        { status: "connected", turnEndSeq: 0 },
        { status: "prompting", turnEndSeq: 1 }
      )
    ).toBe(false)
  })

  it("does not read a fresh connection's reset count as a turn end", () => {
    expect(
      turnEndedSince(
        { status: "connected", turnEndSeq: 4 },
        { status: "connected", turnEndSeq: undefined }
      )
    ).toBe(false)
  })
})
