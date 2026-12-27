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
  // 新员工从没登录过：失败时说的是还没配账户，不说「重新登录」
  it("says no account yet, not sign in again", () => {
    for (const locale of ["en", "zh-CN", "zh-TW"] as const) {
      const text = coworkText(locale, "turnFailedAuthRequiredPortal", {
        agent: "Claude Code",
      })
      expect(text).not.toMatch(/sign in again|重新登录|重新登入/i)
    }
    expect(
      coworkText("en", "turnFailedAuthRequiredPortal", { agent: "Claude Code" })
    ).toContain("no account it can use yet")
    expect(
      coworkText("zh-CN", "turnFailedAuthRequiredPortal", {
        agent: "Claude Code",
      })
    ).toContain("还没有可用的账户")
  })

  // 这类失败那一行只有「配置模型和账户」一个按钮、没有重试按钮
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

describe("模型和账户（设置收拢第 1 步）", () => {
  const ALL = [
    "en",
    "zh-CN",
    "zh-TW",
    "ja",
    "ko",
    "es",
    "de",
    "fr",
    "pt",
    "ar",
  ] as const
  // 这一步新加、改过的文字
  const TOUCHED = [
    "aiAccTitle",
    "manageModelsAccounts",
    "signInViaPortal",
    "gettingStartedAccount",
    "gettingStartedAccountHint",
    "agentAccountsManaged",
    "aiAccStaleSave",
    "maskedItemUnknown",
    "ownKeyAtProvider",
    "aiAccManagedEnv",
    "aiAccManagedEnvAndModel",
    "adminAiShow",
    "adminAiCopyConfirmTitle",
    "adminAiCopyConfirmBody",
    "turnFailedAuthRequiredPortal",
    "aiAccCcrAbout",
    "aiAccCcrUpdate",
    "aiAccCcrUpdateConfirm",
    "aiAccCcrUpdateStart",
    "aiAccCcrUpdating",
    "aiAccCcrUpdated",
    "aiAccCcrUpToDate",
    "aiAccCcrInstalledFresh",
    "aiAccCcrUpdateFailed",
    "aiAccCcrDismiss",
    "aiAccCcrLoginHelp",
    "aiAccCcrCopyCommand",
    "aiAccCcrCopied",
    // 第 2 步：新版本提示
    "aiAccCcrNewVersion",
    "aiAccCcrUpdateNow",
    "aiAccCcrLatestOk",
    "aiAccCcrLatestUnknown",
    "aiAccCcrLatestLast",
    "aiAccCcrCheckAgain",
    "aiAccCcrCheckedAt",
    "aiAccCcrInstalledNotLatest",
    "aiAccCcrModelsAdded",
    "ccrNewVersionBadge",
    "adminCcrNewVersion",
    // 第 4 步：页面内登录
    "ccrLoginAccount",
    "ccrLoginUnknown",
    "ccrLoginSignIn",
    "ccrLoginSwitch",
    "ccrLoginSignOut",
    "ccrLoginStep1",
    "ccrLoginOpen",
    "ccrLoginCopyLink",
    "ccrLoginStep2",
    "ccrLoginCode",
    "ccrLoginFinish",
    "ccrLoginCancel",
    "ccrLoginTimeLeft",
    "ccrLoginOther",
    "ccrLoginCancelOther",
    "ccrLoginBound",
    "ccrLoginSessionsBusy",
    "ccrLoginUntitled",
    "ccrLoginSessionsIdle",
    "ccrLoginDisconnectGo",
    "ccrLoginSignOutConfirm",
    "ccrLoginSignOutGo",
    "ccrLoginErrNotInstalled",
    "ccrLoginErrRelayUnknown",
    "ccrLoginErrNoLink",
    "ccrLoginErrBadHost",
    "ccrLoginErrExpired",
    "ccrLoginErrBadCode",
    "ccrLoginErrRejected",
    "ccrLoginErrUnreachable",
    "ccrLoginErrFailed",
    "ccrLoginErrDisabled",
    "ccrLoginErrSignOut",
    "ccrLoginCopyDiag",
    "ccrLoginTerminal",
    "ccrLoginSessionsAwaiting",
    "ccrLoginSessionsBackground",
    "ccrLoginSessionsOngoing",
    "ccrLoginSessionsBackground",
    "ccrLoginSessionsResuming",
    "ccrLoginOpenedAt",
    "ccrLoginFinishing",
    "ccrLoginNoAnswer",
    "ccrLoginErrRateLimited",
    "ccrLoginErrCancelled",
    "ccrLoginCancelTooLate",
  ] as const

  it("标题：简体叫「模型和账户」", () => {
    expect(coworkText("zh-CN", "aiAccTitle")).toBe("模型和账户")
    expect(coworkText("zh-TW", "aiAccTitle")).toBe("模型和帳戶")
    expect(coworkText("en", "aiAccTitle")).toBe("Models & accounts")
    expect(coworkText("zh-CN", "manageModelsAccounts")).toBe("管理模型和账户")
  })

  it("十种语言都有：除了英文，每种都不是照搬英文", () => {
    for (const key of TOUCHED) {
      const english = coworkText("en", key)
      expect(english, key).toBeTruthy()
      for (const locale of ALL) {
        if (locale === "en") continue
        const text = coworkText(locale, key)
        expect(text, `${locale} ${key}`).toBeTruthy()
        expect(text, `${locale} ${key}`).not.toBe(english)
      }
    }
  })

  it("「模型和账户」面板里的字十种语言都有：和英文一字不差的只有这几个", () => {
    // 本来就这么写的（外来词、产品名）
    const same = new Set([
      "zh-CN aiAccKey",
      "zh-TW aiAccKey",
      "de aiAccName",
      "de aiAccHistWebsite",
      "fr aiAccHistNotes",
    ])
    const family = coworkTextKeys().filter((key) =>
      /^(aiAcc|agentAccounts|adminAi)/.test(key)
    )
    expect(family.length).toBeGreaterThan(100)
    const missing: string[] = []
    for (const locale of ALL) {
      if (locale === "en") continue
      for (const key of family) {
        const text = coworkText(locale, key)
        const id = `${locale} ${key}`
        if (text === coworkText("en", key) && !same.has(id)) missing.push(id)
      }
    }
    expect(missing).toEqual([])
    const holes = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    for (const locale of ALL) {
      for (const key of family) {
        expect(holes(coworkText(locale, key)), `${locale} ${key}`).toEqual(
          holes(coworkText("en", key))
        )
      }
    }
  })

  it("十种语言里带的占位符和英文一样，不多不少", () => {
    const holes = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    for (const key of TOUCHED) {
      for (const locale of ALL) {
        expect(holes(coworkText(locale, key)), `${locale} ${key}`).toEqual(
          holes(coworkText("en", key))
        )
      }
    }
  })

  it("只有一个叫法：所有文字里都不再出现「AI 账户」", () => {
    for (const locale of ALL) {
      for (const key of coworkTextKeys()) {
        expect(coworkText(locale, key), `${locale} ${key}`).not.toMatch(
          /AI\s?账户|AI\s?帳戶|AI accounts?\b/i
        )
      }
    }
  })

  it("没实测过的话不写死：更新前那一句说旧会话继续用旧版，不说不受影响", () => {
    expect(coworkText("zh-CN", "aiAccCcrUpdateConfirm")).toContain(
      "已经开着的会话继续用旧版"
    )
    for (const locale of ALL) {
      expect(coworkText(locale, "aiAccCcrUpdateConfirm")).not.toMatch(
        /不受影响|not affected|unaffected/i
      )
    }
  })

  it("没登录的失败提示：不再叫人去门户的「我的账户」", () => {
    for (const locale of ALL) {
      expect(
        coworkText(locale, "turnFailedAuthRequiredPortal", { agent: "Codex" })
      ).not.toMatch(/门户|門戶|portal/i)
    }
    expect(
      coworkText("zh-CN", "turnFailedAuthRequiredPortal", { agent: "Codex" })
    ).toContain("配置模型和账户")
  })
})

describe("项目邀请：接受的后果", () => {
  const ALL = "en zh-CN zh-TW ja ko es de fr pt ar".split(" ")
  const KEYS = ["inboxProjectInvite", "inboxProjectInviteWithOwner"] as const

  it("十种语言都有，收件箱那两句里嵌的就是账户页那一句", () => {
    const en = coworkText("en", "projectInviteMeaning")
    for (const locale of ALL) {
      const meaning = coworkText(locale, "projectInviteMeaning")
      if (locale !== "en") expect(meaning, locale).not.toBe(en)
      for (const key of KEYS) {
        const values = { by: "Lee", project: "web-app", owner: "Kim", meaning }
        const text = coworkText(locale, key, values)
        expect(text, `${locale} ${key}`).toContain(meaning)
        expect(text, `${locale} ${key}`).not.toMatch(/[{}]/)
        if (locale !== "en")
          expect(text, `${locale} ${key}`).not.toContain("invited you")
      }
    }
  })

  it("收件箱里原来的话一个字没变", () => {
    const say = (locale: string, key: (typeof KEYS)[number]) =>
      coworkText(locale, key, {
        by: "Lee",
        project: "web-app",
        owner: "Kim",
        meaning: coworkText(locale, "projectInviteMeaning"),
      })
    expect(say("en", "inboxProjectInvite")).toBe(
      "Lee invited you to the project web-app. Once you accept, its members can see the sessions you start in it (not earlier ones)"
    )
    expect(say("zh-CN", "inboxProjectInvite")).toBe(
      "Lee邀请你加入项目 web-app。接受后，你在这个项目里开的会话项目成员都能看到（加入之前的不算）"
    )
    expect(say("zh-CN", "inboxProjectInviteWithOwner")).toBe(
      "Lee邀请你加入项目 web-app（负责人 Kim）。接受后，你在这个项目里开的会话项目成员都能看到（加入之前的不算）"
    )
    expect(say("zh-TW", "inboxProjectInvite")).toBe(
      "Lee邀請你加入專案 web-app。接受後，你在這個專案裡開的工作階段專案成員都能看到（加入之前的不算）"
    )
  })
})

describe("更新日志的文字", () => {
  const keys = coworkTextKeys().filter((k) => k.startsWith("changelog"))
  const locales = ["zh-CN", "zh-TW", "ja", "ko", "es", "de", "fr", "pt", "ar"]

  it.each(locales)("%s 一条不缺，要填的地方和英文一样", (locale) => {
    expect(keys.length).toBeGreaterThan(20)
    const slots = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort()
    // 只有数字的两条、和英文同形的「Details」不算漏译
    const same = new Set([
      "changelogCount",
      "changelogDoingCount",
      "changelogDetails",
      "changelogShotAlt",
    ])
    for (const key of keys) {
      const text = coworkText(locale, key)
      expect(slots(text), key).toEqual(slots(coworkText("en", key)))
      if (!same.has(key)) expect(text, key).not.toBe(coworkText("en", key))
    }
  })
})

describe("which model answered (model-switch.ts)", () => {
  it("is said in each of the ten languages, with both models named", () => {
    const values = { model: "Fable 5.2", picked: "Opus 5.6" }
    const lines = new Set<string>()
    const hints = new Set<string>()
    const locales = "en zh-CN zh-TW ja ko es de fr pt ar".split(" ")
    for (const locale of locales) {
      const line = coworkText(locale, "modelAnsweredByOther", values)
      expect(line).toContain("Fable 5.2")
      expect(line).toContain("Opus 5.6")
      lines.add(line)
      const hint = coworkText(locale, "modelAnsweredByOtherHint", values)
      expect(hint).toContain("Fable 5.2")
      hints.add(hint)
    }
    expect(lines.size).toBe(locales.length)
    expect(hints.size).toBe(locales.length)
  })
})
