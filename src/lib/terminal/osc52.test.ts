import { afterEach, describe, expect, it, vi } from "vitest"
import {
  OSC52_MAX_BASE64_LENGTH,
  decodeOsc52Write,
  writeClipboardForProgram,
} from "@/lib/terminal/osc52"

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64")
}

function stubClipboard(clipboard: unknown) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: clipboard,
  })
}

afterEach(() => {
  stubClipboard(undefined)
})

describe("decodeOsc52Write", () => {
  it("decodes a clipboard write", () => {
    expect(decodeOsc52Write(`c;${b64("https://example.test/login")}`)).toBe(
      "https://example.test/login"
    )
  })

  it("decodes the payload as UTF-8, not Latin-1", () => {
    expect(decodeOsc52Write(`c;${b64("你好，终端 ✓")}`)).toBe("你好，终端 ✓")
  })

  it("accepts an empty or multi-target selection parameter", () => {
    expect(decodeOsc52Write(`;${b64("a")}`)).toBe("a")
    expect(decodeOsc52Write(`pc;${b64("b")}`)).toBe("b")
  })

  it("accepts base64 without padding", () => {
    expect(decodeOsc52Write("c;aGk")).toBe("hi")
  })

  it("drops control characters, keeps tabs and line breaks", () => {
    // Pasted back, `ESC [ 201 ~` would end bracketed paste early and the rest
    // would run as typed input.
    expect(
      decodeOsc52Write(`c;${b64("a\x1b[201~\r\n\tb\x03\x7f\u009b")}`)
    ).toBe("a[201~\r\n\tb")
    expect(decodeOsc52Write(`c;${b64("\x1b\x00")}`)).toBeNull()
  })

  it("ignores a read request", () => {
    expect(decodeOsc52Write("c;?")).toBeNull()
  })

  it("ignores malformed base64", () => {
    expect(decodeOsc52Write("c;@@not base64@@")).toBeNull()
    expect(decodeOsc52Write("c;a")).toBeNull()
  })

  it("ignores a sequence with no payload", () => {
    expect(decodeOsc52Write("c")).toBeNull()
    expect(decodeOsc52Write("c;")).toBeNull()
    expect(decodeOsc52Write("")).toBeNull()
  })

  it("ignores a payload over the limit, accepts one at the limit", () => {
    const atLimit = "QUFB".repeat(OSC52_MAX_BASE64_LENGTH / 4)
    expect(decodeOsc52Write(`c;${atLimit}`)).toHaveLength(
      (OSC52_MAX_BASE64_LENGTH / 4) * 3
    )
    expect(decodeOsc52Write(`c;${atLimit}QUFB`)).toBeNull()
  })
})

describe("writeClipboardForProgram", () => {
  it("writes through the async clipboard API", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    stubClipboard({ writeText })
    await expect(writeClipboardForProgram("hi")).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith("hi")
  })

  it("resolves false, without throwing, when the browser refuses", async () => {
    stubClipboard({
      writeText: vi
        .fn()
        .mockRejectedValue(new DOMException("no gesture", "NotAllowedError")),
    })
    await expect(writeClipboardForProgram("hi")).resolves.toBe(false)
  })

  it("resolves false when there is no clipboard API (plain http)", async () => {
    stubClipboard(undefined)
    await expect(writeClipboardForProgram("hi")).resolves.toBe(false)
  })
})
