import { describe, expect, it } from "vitest"

import { ccrVersionNewer, isCcrVersion } from "./ccr-version"

describe("isCcrVersion：控制面给的版本号再认一遍，只认点分数字", () => {
  it("认得的", () => {
    expect(isCcrVersion("2.1.354")).toBe(true)
    expect(isCcrVersion("10.0")).toBe(true)
  })

  it("别的都不认：带命令的、带标签的、带前后缀的、太长的、不是字符串的", () => {
    for (const bad of [
      "2.1.354; rm -rf ~",
      "<b>2.1.354</b>",
      "v2.1.354",
      "2.1.354-beta",
      "2",
      "",
      " 2.1.354",
      "2.1.354.1.1",
      "123456.1.1",
      null,
      undefined,
      2.1,
      ["2.1.354"],
    ]) {
      expect(isCcrVersion(bad), JSON.stringify(bad)).toBe(false)
    }
  })
})

describe("ccrVersionNewer：本机小于最新才算有新版", () => {
  it("按点分的数字逐段比，不按字串比", () => {
    expect(ccrVersionNewer("2.1.339", "2.1.354")).toBe(true)
    expect(ccrVersionNewer("2.1.99", "2.1.100")).toBe(true)
    expect(ccrVersionNewer("2.1", "2.1.1")).toBe(true)
  })

  it("一样的、本机更新的（中继回退了）、哪边看不懂的：都不算", () => {
    expect(ccrVersionNewer("2.1.354", "2.1.354")).toBe(false)
    expect(ccrVersionNewer("2.1.360", "2.1.354")).toBe(false)
    expect(ccrVersionNewer(null, "2.1.354")).toBe(false)
    expect(ccrVersionNewer("2.1.339", null)).toBe(false)
    expect(ccrVersionNewer("乱写的", "2.1.354")).toBe(false)
  })
})
