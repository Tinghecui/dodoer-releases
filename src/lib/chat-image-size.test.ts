import { describe, expect, it } from "vitest"
import { calculateChatImageSize } from "./chat-image-size"

type SizeInput = Parameters<typeof calculateChatImageSize>[0]

const defaults: SizeInput = {
  naturalWidth: 2400,
  naturalHeight: 1350,
  containerWidth: 736,
  viewportHeight: 900,
}

function expectSize(input: SizeInput, width: number, height: number) {
  const result = calculateChatImageSize(input)
  expect(result).not.toBeNull()
  expect(result?.width).toBeCloseTo(width, 6)
  expect(result?.height).toBeCloseTo(height, 6)
}

describe("calculateChatImageSize", () => {
  it.each([
    { naturalWidth: 2400, naturalHeight: 1350, width: 736, height: 414 },
    { naturalWidth: 160, naturalHeight: 160, width: 320, height: 320 },
    { naturalWidth: 800, naturalHeight: 700, width: 720, height: 630 },
    {
      naturalWidth: 900,
      naturalHeight: 1600,
      width: 441.6,
      height: 785.0666666666667,
    },
    {
      naturalWidth: 1170,
      naturalHeight: 5000,
      width: 736,
      height: 3145.2991452991455,
    },
  ])(
    "matches issue #1152 for $naturalWidth x $naturalHeight",
    ({ naturalWidth, naturalHeight, width, height }) => {
      expectSize({ ...defaults, naturalWidth, naturalHeight }, width, height)
    }
  )

  it.each([2999.999, 3000])(
    "keeps height %s on the normal-image path at or below 3x width",
    (naturalHeight) => {
      expectSize(
        { ...defaults, naturalWidth: 1000, naturalHeight },
        441.6,
        (441.6 * naturalHeight) / 1000
      )
    }
  )

  it("uses the uncapped long-image path immediately above 3x width", () => {
    expectSize(
      { ...defaults, naturalWidth: 1000, naturalHeight: 3000.001 },
      736,
      (736 * 3000.001) / 1000
    )
  })

  it("does not enlarge a long image even when the container has room", () => {
    expectSize(
      { ...defaults, naturalWidth: 160, naturalHeight: 1000 },
      160,
      1000
    )
  })

  it("lets the natural-width floor override the normal height cap", () => {
    expectSize(
      {
        ...defaults,
        naturalWidth: 160,
        naturalHeight: 160,
        viewportHeight: 100,
      },
      160,
      160
    )
  })

  it("fits a normal image inside a container narrower than its natural width", () => {
    expectSize(
      {
        ...defaults,
        naturalWidth: 900,
        naturalHeight: 1600,
        containerWidth: 200,
      },
      200,
      355.55555555555554
    )
  })

  it("preserves fractional sizes for tiny positive natural dimensions", () => {
    expectSize(
      { ...defaults, naturalWidth: 0.25, naturalHeight: 0.125 },
      0.5,
      0.25
    )
  })

  it("recalculates when the container shrinks and grows again", () => {
    expectSize(defaults, 736, 414)
    expectSize({ ...defaults, containerWidth: 360 }, 360, 202.5)
    expectSize(defaults, 736, 414)
  })

  it("recalculates the height cap when the viewport changes", () => {
    const input = { ...defaults, naturalWidth: 800, naturalHeight: 700 }
    expectSize(input, 720, 630)
    expectSize({ ...input, viewportHeight: 600 }, 480, 420)
    expectSize({ ...input, viewportHeight: 1400 }, 736, 644)
    expectSize(input, 720, 630)
  })

  it("keeps a long image independent of viewport height but follows container width", () => {
    const input = { ...defaults, naturalWidth: 200, naturalHeight: 1000 }
    expectSize(input, 200, 1000)
    expectSize({ ...input, viewportHeight: 10 }, 200, 1000)
    expectSize({ ...input, containerWidth: 100 }, 100, 500)
  })

  describe.each<keyof SizeInput>([
    "naturalWidth",
    "naturalHeight",
    "containerWidth",
    "viewportHeight",
  ])("invalid %s", (field) => {
    it.each([0, -0, -1, -0.01, NaN, Infinity, -Infinity])(
      "returns null for %s",
      (value) => {
        expect(
          calculateChatImageSize({ ...defaults, [field]: value })
        ).toBeNull()
      }
    )

    it.each(
      [undefined, null, "736", "", true, {}, []].map((value) => ({ value }))
    )(
      "rejects invalid runtime value $value without numeric coercion",
      ({ value }) => {
        expect(
          calculateChatImageSize({ ...defaults, [field]: value } as SizeInput)
        ).toBeNull()
      }
    )
  })

  it("preserves aspect ratio and sizing bounds across a dimension grid", () => {
    const naturalWidths = [0.25, 1, 160, 800, 2400]
    const aspectRatios = [0.1, 0.5625, 1, 1.7777777778, 3, 3.0001, 10]
    const containerWidths = [0.125, 100, 360, 736, 1600]
    const viewportHeights = [1, 100, 600, 900, 1800]

    for (const naturalWidth of naturalWidths) {
      for (const ratio of aspectRatios) {
        for (const containerWidth of containerWidths) {
          for (const viewportHeight of viewportHeights) {
            const naturalHeight = naturalWidth * ratio
            const input = {
              naturalWidth,
              naturalHeight,
              containerWidth,
              viewportHeight,
            }
            const result = calculateChatImageSize(input)
            expect(result, JSON.stringify(input)).not.toBeNull()
            if (!result) continue

            const { width, height } = result
            const tolerance = 1e-8
            expect(Number.isFinite(width)).toBe(true)
            expect(Number.isFinite(height)).toBe(true)
            expect(width).toBeGreaterThan(0)
            expect(height).toBeGreaterThan(0)
            expect(width).toBeLessThanOrEqual(containerWidth + tolerance)
            expect(width).toBeLessThanOrEqual(2 * naturalWidth + tolerance)
            expect(height / width).toBeCloseTo(ratio, 8)

            if (naturalHeight > 3 * naturalWidth) {
              expect(width).toBeCloseTo(
                Math.min(containerWidth, naturalWidth),
                8
              )
            } else {
              const floor = Math.min(0.6 * containerWidth, naturalWidth)
              const cap = 0.7 * viewportHeight
              expect(width).toBeGreaterThanOrEqual(floor - tolerance)
              expect(height).toBeLessThanOrEqual(
                Math.max(cap, floor * ratio) + tolerance
              )
              if (height > cap + tolerance) {
                expect(width).toBeCloseTo(floor, 8)
              }
            }
          }
        }
      }
    }
  })
})
