import { describe, expect, it } from "vitest"

import { coworkText, coworkTextKeys } from "./i18n"

describe("coworkText", () => {
  it("translates en / zh-CN / zh-TW and falls back to English", () => {
    expect(coworkText("en", "signOut")).toBe("Sign out / switch account")
    expect(coworkText("zh-CN", "signOut")).toBe("退出 / 切换账户")
    expect(coworkText("zh-TW", "myAccount")).toBe("我的帳戶")
    expect(coworkText("ja", "myAccount")).toBe("My account")
  })

  it("interpolates values", () => {
    expect(coworkText("en", "newProjectHint", { root: "/w" })).toBe(
      "Creates a folder under /w"
    )
  })

  it("names the project and the way to the existing one when a name is taken", () => {
    expect(
      coworkText("zh-CN", "projectExists", { name: "demo", next: "下一步" })
    ).toBe(
      "已经有一个叫 demo 的项目了，换个名称；要打开已有的项目，在下面的列表里选中它，再点「下一步」。"
    )
    expect(
      coworkText("zh-TW", "projectExists", { name: "demo", next: "下一步" })
    ).toBe(
      "已經有一個叫 demo 的專案了，換個名稱；要開啟現有的專案，在下面的清單裡選取它，再按「下一步」。"
    )
    // Other locales fall back to English, with the dialog's own button label.
    expect(
      coworkText("ja", "projectExists", { name: "demo", next: "次へ" })
    ).toBe(
      'There is already a project named demo. Pick another name; to open the existing one, select it in the list below and click "次へ".'
    )
  })
})

describe("turnFailedAuthRequiredPortal (#2862)", () => {
  // 新员工从没登录过：失败时说的是还没配 AI 账户，不说「重新登录」
  it("says no AI account yet, not sign in again", () => {
    for (const locale of ["en", "zh-CN", "zh-TW"] as const) {
      const text = coworkText(locale, "turnFailedAuthRequiredPortal", {
        agent: "Claude Code",
      })
      expect(text).not.toMatch(/sign in again|重新登录|重新登入/i)
    }
    expect(
      coworkText("en", "turnFailedAuthRequiredPortal", { agent: "Claude Code" })
    ).toContain("no AI account")
    expect(
      coworkText("zh-CN", "turnFailedAuthRequiredPortal", {
        agent: "Claude Code",
      })
    ).toContain("还没有可用的 AI 账户")
  })

  // 这类失败那一行只有「去门户配置 AI 账户」一个按钮、没有重试按钮
  // （turn-error-part.tsx 只在 connection_lost 时给「重试」）：提示不能叫人点重试
  it("does not tell the user to press a Retry button the line does not have", () => {
    for (const locale of ["en", "zh-CN", "zh-TW"] as const) {
      const text = coworkText(locale, "turnFailedAuthRequiredPortal", {
        agent: "Claude Code",
      })
      expect(text).not.toMatch(/retry|重试|重試/i)
    }
    expect(
      coworkText("en", "turnFailedAuthRequiredPortal", { agent: "Claude Code" })
    ).toContain("send this message again")
    expect(
      coworkText("zh-CN", "turnFailedAuthRequiredPortal", {
        agent: "Claude Code",
      })
    ).toContain("重新发送这条消息")
  })
})

describe("product name in the Cowork-only strings", () => {
  const locales = ["en", "zh-CN", "zh-TW"] as const

  it("says CoTeam, never dodoer or Cowork", () => {
    const leftovers: string[] = []
    const systemNamed = new Set<string>()
    for (const locale of locales) {
      for (const key of coworkTextKeys()) {
        const text = coworkText(locale, key)
        // 指着系统里那个名字的说法（程序坞、访达、系统设置里还叫 dodoer）
        const stripped = text.replace(
          /[(（][^()（）]*dodoer[^()（）]*[)）]/g,
          () => {
            systemNamed.add(key)
            return ""
          }
        )
        if (/\b(dodoer|Dodoer|Cowork)\b/.test(stripped))
          leftovers.push(`${locale}.${key}: ${text}`)
      }
    }
    expect(leftovers).toEqual([])
    // 只有教用户去系统设置、应用程序里找它的三句带系统里的名字
    expect([...systemNamed].sort()).toEqual([
      "hostSshPermAsked",
      "hostSshPermHint",
      "hostSshPermNotSelf",
    ])
    expect(coworkText("en", "portalSignIn")).toContain("CoTeam")
    expect(coworkText("zh-CN", "serverTooOldHint")).toContain("CoTeam")
  })
})

// #2466：被限速、被暂时封禁的人要看得懂发生了什么、找谁。
describe("blocked / unreachable hints", () => {
  it("mentions a possible temporary block and the team admin when the server can't be reached", () => {
    expect(coworkText("en", "networkUnreachable")).toMatch(
      /temporarily blocked/
    )
    expect(coworkText("en", "networkUnreachable")).toMatch(/team admin/)
    expect(coworkText("zh-CN", "networkUnreachable")).toContain("暂时封禁")
    expect(coworkText("zh-CN", "networkUnreachable")).toContain("团队管理员")
    expect(coworkText("zh-TW", "networkUnreachable")).toContain("暫時封鎖")
    expect(coworkText("zh-TW", "networkUnreachable")).toContain("團隊管理員")
  })

  it("has a 403 fallback that says 'may be' blocked and whom to ask, in all three", () => {
    expect(coworkText("en", "accessForbidden")).toMatch(/may/)
    expect(coworkText("en", "accessForbidden")).toMatch(/team admin/)
    expect(coworkText("zh-CN", "accessForbidden")).toContain("可能")
    expect(coworkText("zh-CN", "accessForbidden")).toContain("团队管理员")
    expect(coworkText("zh-TW", "accessForbidden")).toContain("可能")
    expect(coworkText("zh-TW", "accessForbidden")).toContain("團隊管理員")
  })
})
