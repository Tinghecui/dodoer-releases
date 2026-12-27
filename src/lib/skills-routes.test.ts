import { describe, expect, it } from "vitest"

import {
  legacySkillsRedirect,
  normalizeSkillGroup,
  normalizeSkillParam,
  normalizeSkillsTab,
} from "@/lib/skills-routes"

function parts(url: string) {
  const [path, query = ""] = url.split("?")
  return { path, params: Object.fromEntries(new URLSearchParams(query)) }
}

describe("旧地址跳到新「技能」页", () => {
  it("/settings/skill-packs → 内置技能", () => {
    expect(parts(legacySkillsRedirect("/settings/skill-packs", ""))).toEqual({
      path: "/settings/skills",
      params: { tab: "builtin" },
    })
  })

  it.each([
    ["experts", "coding"],
    ["science", "science"],
    ["office", "office"],
    ["ui", "ui"],
  ])("/settings/skill-packs?tab=%s → 那一组", (tab, group) => {
    expect(
      parts(legacySkillsRedirect("/settings/skill-packs", `?tab=${tab}`))
    ).toEqual({
      path: "/settings/skills",
      params: { tab: "builtin", group },
    })
  })

  it("/settings/skill-packs?tab=custom → 我自己的", () => {
    expect(
      parts(legacySkillsRedirect("/settings/skill-packs", "?tab=custom"))
    ).toEqual({ path: "/settings/skills", params: { tab: "mine" } })
  })

  it.each([
    ["/settings/experts", "coding"],
    ["/settings/science", "science"],
    ["/settings/office-tools", "office"],
    ["/settings/office-tools/", "office"],
    // 静态导出的页面真实文件名
    ["/settings/science.html", "science"],
  ])("%s 一次跳到位", (page, group) => {
    expect(parts(legacySkillsRedirect(page, ""))).toEqual({
      path: "/settings/skills",
      params: { tab: "builtin", group },
    })
  })

  it("其他参数原样带上（remoteConnectionId）", () => {
    for (const [page, search] of [
      ["/settings/skill-packs", "?remoteConnectionId=3"],
      ["/settings/skill-packs", "?tab=science&remoteConnectionId=3"],
      ["/settings/skill-packs", "?tab=custom&remoteConnectionId=3"],
      ["/settings/experts", "?remoteConnectionId=3"],
      ["/settings/science", "?remoteConnectionId=3&remoteWindowId=w1"],
      ["/settings/office-tools", "remoteConnectionId=3"],
    ]) {
      const { path, params } = parts(legacySkillsRedirect(page, search))
      expect(path).toBe("/settings/skills")
      expect(params.remoteConnectionId).toBe("3")
    }
    expect(
      parts(
        legacySkillsRedirect(
          "/settings/science",
          "?remoteConnectionId=3&remoteWindowId=w1"
        )
      ).params.remoteWindowId
    ).toBe("w1")
  })

  it("不认识的旧标签不报错，落到内置技能", () => {
    expect(
      parts(legacySkillsRedirect("/settings/skill-packs", "?tab=nope")).params
    ).toEqual({ tab: "builtin" })
  })
})

describe("新页面的参数", () => {
  it("tab、group 不认识的值按默认处理", () => {
    expect(normalizeSkillsTab("mine")).toBe("mine")
    expect(normalizeSkillsTab("custom")).toBe("builtin")
    expect(normalizeSkillsTab(null)).toBe("builtin")
    expect(normalizeSkillGroup("office")).toBe("office")
    expect(normalizeSkillGroup("experts")).toBeNull()
  })

  it("skill 只放行技能名用的字符", () => {
    expect(normalizeSkillParam("systematic-debugging")).toBe(
      "systematic-debugging"
    )
    expect(normalizeSkillParam("a&b=1")).toBeNull()
    expect(normalizeSkillParam("")).toBeNull()
  })
})
