import { describe, expect, it } from "vitest"

import { sanitizeMermaidSvg } from "./mermaid-sanitize"

function parse(markup: string): HTMLElement {
  const host = document.createElement("div")
  host.innerHTML = markup
  return host
}

describe("sanitizeMermaidSvg", () => {
  it("keeps Mermaid's theme stylesheet and shapes", () => {
    const out = parse(
      sanitizeMermaidSvg(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">' +
          "<style>#m .node rect{fill:#eee}</style>" +
          '<g class="node"><rect width="5" height="5" style="fill:red"></rect>' +
          '<text x="0" y="5">A</text></g></svg>'
      )
    )
    expect(out.querySelector("svg style")?.textContent).toContain(".node rect")
    expect(out.querySelector("rect")?.getAttribute("style")).toBe("fill:red")
    expect(out.querySelector("text")?.textContent).toBe("A")
  })

  it("drops javascript: links", () => {
    const out = sanitizeMermaidSvg(
      '<svg xmlns="http://www.w3.org/2000/svg">' +
        '<a href="javascript:alert(1)"><text>x</text></a></svg>'
    )
    expect(out).not.toMatch(/javascript:/i)
  })

  it("leaves only text containers inside foreignObject", () => {
    const out = parse(
      sanitizeMermaidSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject>' +
          '<div xmlns="http://www.w3.org/1999/xhtml" class="label">' +
          "<span><strong>bold</strong> text</span>" +
          "<style>body{display:none}</style>" +
          '<a href="https://example.invalid/">link</a>' +
          '<iframe src="about:blank"></iframe>' +
          "</div></foreignObject></svg>"
      )
    )
    const label = out.querySelector("foreignObject div")
    expect(label?.querySelector("strong")?.textContent).toBe("bold")
    expect(label?.textContent).toContain("bold text")
    expect(label?.querySelector("style")).toBeNull()
    expect(label?.querySelector("a")).toBeNull()
    expect(label?.querySelector("iframe")).toBeNull()
  })
})
