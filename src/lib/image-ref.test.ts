import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"

import {
  formatImageSize,
  hasImageRefs,
  imageIdOf,
  imageIdentity,
  INLINE_IMAGE_MAX_B64_LEN,
  sha256Hex,
} from "@/lib/image-ref"
import type { MessageTurn } from "@/lib/types"

function b64(len: number, seed: number): string {
  const bytes = Buffer.alloc(len)
  for (let i = 0; i < len; i++) bytes[i] = (i * 31 + seed) & 0xff
  return bytes.toString("base64")
}

describe("image-ref", () => {
  it("sha256 和 node 的结果一致（服务器的 image_id 也是这样算的）", () => {
    for (const text of [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      b64(3000, 7),
    ]) {
      expect(sha256Hex(text)).toBe(
        createHash("sha256").update(text, "utf8").digest("hex")
      )
    }
    const big = b64(500_000, 3)
    expect(imageIdOf(big)).toBe(
      createHash("sha256").update(big).digest("hex").slice(0, 16)
    )
  })

  it("带数据的大图和只带编号的同一张图是同一张；小图按数据比", () => {
    const big = b64(500_000, 1)
    expect(big.length).toBeGreaterThan(INLINE_IMAGE_MAX_B64_LEN)
    expect(imageIdentity({ data: big })).toBe(
      imageIdentity({ data: "", image_id: imageIdOf(big) })
    )
    expect(imageIdentity({ data: big })).not.toBe(
      imageIdentity({ data: b64(500_000, 2) })
    )
    expect(imageIdentity({ data: "QQ==" })).toBe("d:QQ==")
  })

  it("hasImageRefs 只认没数据、有编号的图", () => {
    const turns = [
      {
        id: "u",
        role: "user",
        timestamp: "",
        blocks: [{ type: "image", data: "QQ==", mime_type: "image/png" }],
      },
    ] as MessageTurn[]
    expect(hasImageRefs(turns)).toBe(false)
    turns[0].blocks.push({
      type: "image",
      data: "",
      mime_type: "image/png",
      image_id: "0123456789abcdef",
    })
    expect(hasImageRefs(turns)).toBe(true)
  })

  it("大小写成 KB / MB", () => {
    expect(formatImageSize(500)).toBe("500 B")
    expect(formatImageSize(500_000)).toBe("488 KB")
    expect(formatImageSize(1_500_000)).toBe("1.4 MB")
  })
})
