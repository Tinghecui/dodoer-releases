import type { ReactNode } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ read: vi.fn(), readWorkspace: vi.fn() }))

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readFileBase64: mocks.read,
  readWorkspaceFileBase64: mocks.readWorkspace,
}))

vi.mock("@/components/ai-elements/link-safety", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  FilePathLink: ({ children }: { children: ReactNode }) => (
    <span>{children}</span>
  ),
  useStreamdownLinkSafety: () => ({ enabled: false }),
}))

import enMessages from "@/i18n/messages/en.json"
import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"
import { MessageResponse } from "@/components/ai-elements/message"
import { MarkdownImageProvider } from "@/components/ai-elements/markdown-local-image"
import { ContentPartsRenderer } from "./content-parts-renderer"
import { UserImageAttachments } from "./user-image-attachments"

const IMAGE = {
  name: "portrait.png",
  mime_type: "image/png",
  data: "QQ==",
  uri: null,
}

function readPart(path: string, output?: string): AdaptedContentPart {
  return {
    type: "tool-call",
    toolCallId: "sizing-read",
    toolName: "read",
    input: JSON.stringify({ path }),
    state: "output-available",
    output,
  }
}

function renderContent(children: ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MarkdownImageProvider rootPath="/workspace">
        {children}
      </MarkdownImageProvider>
    </NextIntlClientProvider>
  )
}

function loadPortrait(image: HTMLImageElement) {
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: 900 },
    naturalHeight: { configurable: true, value: 1600 },
  })
  fireEvent.load(image)
}

beforeEach(() => {
  mocks.read.mockReset().mockResolvedValue(IMAGE.data)
  mocks.readWorkspace.mockReset().mockResolvedValue(IMAGE.data)
  vi.stubGlobal("innerHeight", 900)
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false)
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(0)
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(
    0
  )
  // Equal available space isolates entry-point wiring from browser layout.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 736, 900)
  )
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("chat image sizing across entry points", () => {
  // Cowork fork: remote Markdown images stay Streamdown's own and this fork
  // has no reply-image part, so only these three entry points share the rule.
  it.each(["local markdown", "read", "generated"])(
    "uses the same 441.6px portrait width for %s",
    async (entry) => {
      let content: ReactNode
      if (entry === "local markdown") {
        content = (
          <MessageResponse>{`![portrait.png](./portrait.png)`}</MessageResponse>
        )
      } else {
        const part: AdaptedContentPart =
          entry === "read"
            ? readPart("/workspace/portrait.png")
            : {
                type: "generated-image",
                image: IMAGE,
                revisedPrompt: "A portrait",
                status: "completed",
              }
        content = <ContentPartsRenderer parts={[part]} role="assistant" />
      }
      const { container } = renderContent(content)
      if (entry === "read") {
        expect(mocks.read).not.toHaveBeenCalled()
        fireEvent.click(screen.getAllByRole("button")[0])
      }
      const image = await screen.findByRole<HTMLImageElement>("img", {
        name: IMAGE.name,
      })
      expect(image.tagName).toBe("IMG")
      loadPortrait(image)

      expect(Number.parseFloat(image.style.width)).toBeCloseTo(441.6, 6)
      expect(image.style.aspectRatio).toBe("900 / 1600")
      expect(image.style.height).toBe("auto")
      expect(image.style.maxHeight).toBe("none")
      expect(image.style.maxWidth).toBe("100%")
      expect(image.parentElement).toHaveClass("w-full", "min-w-0")

      expect(image.closest("[data-image-actions]")).toHaveClass("w-full")
      if (entry === "local markdown") {
        expect(mocks.readWorkspace).toHaveBeenCalledWith(
          "/workspace",
          "portrait.png",
          expect.any(Number)
        )
        expect(mocks.read).not.toHaveBeenCalled()
      } else if (entry === "read") {
        expect(mocks.read).toHaveBeenCalledWith("/workspace/portrait.png")
        expect(container.querySelector(".max-h-72")).toBeNull()
        expect(image.closest(".max-h-72")).toBeNull()
      } else {
        expect(mocks.read).not.toHaveBeenCalled()
        expect(mocks.readWorkspace).not.toHaveBeenCalled()
      }
    }
  )

  it("retains the height cap on text read cards", () => {
    renderContent(
      <ContentPartsRenderer
        parts={[readPart("/workspace/notes.txt", "text read stays capped")]}
        role="assistant"
      />
    )
    fireEvent.click(screen.getAllByRole("button")[0])
    expect(
      screen.getByText("text read stays capped").closest(".max-h-72")
    ).not.toBeNull()
    expect(mocks.read).not.toHaveBeenCalled()
    expect(mocks.readWorkspace).not.toHaveBeenCalled()
  })

  it("keeps user attachments as h-14 thumbnails after image load", () => {
    renderContent(<UserImageAttachments images={[IMAGE]} />)
    const image = screen.getByRole<HTMLImageElement>("img", {
      name: IMAGE.name,
    })
    loadPortrait(image)
    expect(image).toHaveClass("h-14", "w-14", "object-cover")
    expect(image).toHaveAttribute("width", "56")
    expect(image).toHaveAttribute("height", "56")
    expect(image.style.width).not.toBe("441.6px")
    expect(mocks.read).not.toHaveBeenCalled()
    expect(mocks.readWorkspace).not.toHaveBeenCalled()
  })
})
