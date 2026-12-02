import type { Root } from "mdast"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { describe, expect, it } from "vitest"

import { remarkSessionLinks } from "./remark-session-links"

type Node = {
  type: string
  url?: string
  value?: string
  children?: Node[]
}

function parse(markdown: string): Node {
  const processor = unified().use(remarkParse).use(remarkGfm)
  const tree = processor.parse(markdown) as Root
  remarkSessionLinks()(tree)
  return tree as unknown as Node
}

function links(tree: Node): Array<{ url?: string; text: string }> {
  const found: Array<{ url?: string; text: string }> = []
  const text = (n: Node): string =>
    n.value ?? (n.children ?? []).map(text).join("")
  const walk = (n: Node) => {
    if (n.type === "link") found.push({ url: n.url, text: text(n) })
    n.children?.forEach(walk)
  }
  walk(tree)
  return found
}

function plain(tree: Node): string {
  const text = (n: Node): string =>
    n.type === "inlineCode" || n.type === "code" || n.type === "text"
      ? (n.value ?? "")
      : (n.children ?? []).map(text).join("")
  return text(tree)
}

describe("remarkSessionLinks", () => {
  it("turns a bare session link into a link node, keeping the text around it", () => {
    const tree = parse("派给了 codeg://session/10 去跑 ls")
    expect(links(tree)).toEqual([
      { url: "codeg://session/10", text: "codeg://session/10" },
    ])
    expect(plain(tree)).toBe("派给了 codeg://session/10 去跑 ls")
  })

  it.each([
    ["codeg://session/224", "codeg://session/224"],
    ["见会话codeg://session/224。", "codeg://session/224"],
    ["（codeg://session/224）", "codeg://session/224"],
    ["(codeg://session/224)", "codeg://session/224"],
    ["会话 224「出 CSV」 codeg://session/224，完成", "codeg://session/224"],
  ])("finds the link in %s and stops at the number", (md, url) => {
    expect(links(parse(md)).map((l) => l.url)).toEqual([url])
  })

  it("finds several links in one paragraph", () => {
    expect(
      links(parse("codeg://session/1 和 codeg://session/2")).map((l) => l.url)
    ).toEqual(["codeg://session/1", "codeg://session/2"])
  })

  it("turns an inline code span that is exactly a session link into a link", () => {
    expect(links(parse("看 `codeg://session/224` 吧"))).toEqual([
      { url: "codeg://session/224", text: "codeg://session/224" },
    ])
  })

  it("leaves inline code with more than the link, and fenced code, alone", () => {
    expect(links(parse("`open codeg://session/224`"))).toEqual([])
    expect(links(parse("```\ncodeg://session/224\n```"))).toEqual([])
  })

  it("keeps an existing markdown session link as it is", () => {
    expect(links(parse("[出 CSV](codeg://session/224)"))).toEqual([
      { url: "codeg://session/224", text: "出 CSV" },
    ])
  })

  it("leaves the legacy non-numeric format and other codeg kinds alone", () => {
    expect(links(parse("codeg://session/claude_code_abc"))).toEqual([])
    expect(links(parse("codeg://session/12abc"))).toEqual([])
    expect(links(parse("codeg://commit/%2Frepo@a1b2c3d"))).toEqual([])
    expect(links(parse("xcodeg://session/12"))).toEqual([])
  })
})
