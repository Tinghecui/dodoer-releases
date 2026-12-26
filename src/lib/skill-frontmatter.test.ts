import { describe, expect, it } from "vitest"

import {
  defaultCustomSkillTemplate,
  parseYamlFrontMatter,
  setFrontMatterName,
} from "./skill-frontmatter"

describe("parseYamlFrontMatter", () => {
  it("splits a frontmatter block into fields and body", () => {
    const parsed = parseYamlFrontMatter(
      '---\nname: my-skill\ndescription: "Does a thing"\n---\n\n# Body\n\ntext'
    )
    expect(parsed.fields).toEqual([
      { key: "name", value: "my-skill" },
      { key: "description", value: "Does a thing" }, // surrounding quotes stripped
    ])
    expect(parsed.body).toBe("# Body\n\ntext")
    expect(parsed.frontMatterRaw).toContain("name: my-skill")
  })

  it("returns the whole content as body when there is no frontmatter", () => {
    const parsed = parseYamlFrontMatter("# Just markdown\n\nno frontmatter")
    expect(parsed.frontMatterRaw).toBeNull()
    expect(parsed.fields).toEqual([])
    expect(parsed.body).toBe("# Just markdown\n\nno frontmatter")
  })

  it("ignores comment and non key:value lines", () => {
    const parsed = parseYamlFrontMatter(
      "---\n# a comment\nname: skill\nnot a pair\n---\nbody"
    )
    expect(parsed.fields).toEqual([{ key: "name", value: "skill" }])
  })
})

describe("defaultCustomSkillTemplate", () => {
  it("produces a valid, parseable SKILL.md scaffold", () => {
    const template = defaultCustomSkillTemplate()
    const parsed = parseYamlFrontMatter(template)
    expect(parsed.frontMatterRaw).not.toBeNull()
    const keys = parsed.fields.map((f) => f.key)
    expect(keys).toContain("name")
    expect(keys).toContain("description")
    expect(parsed.body.trim().length).toBeGreaterThan(0)
  })
})

describe("setFrontMatterName", () => {
  it("只换开头那段里的 name，正文里的不动", () => {
    expect(
      setFrontMatterName(
        "---\r\nname: a\r\ndescription: x\r\n---\r\nname: 正文\r\n",
        "b"
      )
    ).toBe("---\r\nname: b\r\ndescription: x\r\n---\r\nname: 正文\r\n")
  })

  it("没有开头那段、或者那段里没有 name 的，原样不动", () => {
    expect(setFrontMatterName("name: a\n", "b")).toBe("name: a\n")
    const nameless = "---\ndescription: x\n---\nbody"
    expect(setFrontMatterName(nameless, "b")).toBe(nameless)
  })

  it("名字里的特殊字符照字面写进去", () => {
    expect(setFrontMatterName("---\nname: a\n---\n", "$&")).toBe(
      "---\nname: $&\n---\n"
    )
  })
})
