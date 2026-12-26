import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import ar from "@/i18n/messages/ar.json"
import de from "@/i18n/messages/de.json"
import en from "@/i18n/messages/en.json"
import es from "@/i18n/messages/es.json"
import fr from "@/i18n/messages/fr.json"
import ja from "@/i18n/messages/ja.json"
import ko from "@/i18n/messages/ko.json"
import pt from "@/i18n/messages/pt.json"
import zhCN from "@/i18n/messages/zh-CN.json"
import zhTW from "@/i18n/messages/zh-TW.json"
import { welcomeTipsFor } from "@/components/chat/welcome-hero"
import { settingsNavItemsFor } from "@/components/settings/settings-shell"
import { agentToolHintKey } from "@/lib/agent-tool-groups"
import { coworkText, coworkTextKeys } from "@/lib/cowork/i18n"
import { settingsTargetFor } from "@/lib/settings-scope"
import {
  SETTINGS_PAGE_SECTION,
  findSettingsPaths,
  listedSettingsPages,
  settingsPageLabels,
  settingsSectionFor,
  type SettingsPageKey,
} from "@/lib/settings-paths"

type Messages = typeof en
const LOCALES: Record<string, Messages> = {
  en,
  "zh-CN": zhCN as Messages,
  "zh-TW": zhTW as Messages,
  ja: ja as Messages,
  ko: ko as Messages,
  es: es as Messages,
  de: de as Messages,
  fr: fr as Messages,
  pt: pt as Messages,
  ar: ar as Messages,
}

// 菜单里真有的页：把按环境、按身份才有的都算上
const ALL_PAGES = settingsNavItemsFor(
  "tauri",
  settingsTargetFor("tauri", null, null),
  false,
  true,
  true,
  false,
  true
).map((item) => item.labelKey)

// 说的是别人家的设置（GitHub、Gitea、CNB、Nextcloud 的网页，iPhone 的系统
// 设置），不是这个应用的设置页
const NOT_OURS: ReadonlySet<string> = new Set([
  "GitCredentialDialog.githubTokenHint",
  "VersionControlSettings.tokenHint",
  "VersionControlSettings.giteaTokenHint",
  "VersionControlSettings.cnbTokenHint",
  "ConfigSyncSettings.presetHint.nextcloud",
  "MobileNotificationSettings.denied",
])

function strings(node: unknown, path: string, out: [string, string][]) {
  if (typeof node === "string") out.push([path, node])
  else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      strings(value, path ? `${path}.${key}` : key, out)
    }
  }
}

/** 一种语言里全部的界面文字：上游的 json 加 Cowork 自己的那一份 */
function allStrings(locale: string): [string, string][] {
  const out: [string, string][] = []
  strings(LOCALES[locale], "", out)
  for (const key of coworkTextKeys()) {
    out.push([`cowork.${key}`, coworkText(locale, key)])
  }
  return out
}

describe("findSettingsPaths", () => {
  const labels = settingsPageLabels(zhCN as Messages)

  it("认出「设置 → 某页」，页名取菜单里最长的那个", () => {
    // 两个页名一个是另一个的开头时取长的（菜单里现在没有这样的一对，
    // 借一页的位置造一个）
    const text = "可在「设置 → 技能市场」里找，也可以看 设置 > 技能。"
    const hits = findSettingsPaths(text, "设置", {
      ...labels,
      logs: "技能市场",
    })
    expect(hits.map((h) => [h.page, text.slice(h.start, h.end)])).toEqual([
      ["logs", "设置 → 技能市场"],
      ["skills", "设置 > 技能"],
    ])
  })

  it("页名后面还有一级（设置 → 智能体 → Pi）只认到页", () => {
    const text = "之后可在「设置 → 智能体 → Pi」中修改"
    const [hit] = findSettingsPaths(text, "设置", labels)
    expect(hit.page).toBe("agents")
    expect(text.slice(hit.start, hit.end)).toBe("设置 → 智能体")
  })

  it("菜单里没有的页名：page 是 null", () => {
    const [hit] = findSettingsPaths("见 设置 → 聊天频道", "设置", labels)
    expect(hit.page).toBeNull()
  })

  it("只说「设置」、没有箭头的不算", () => {
    expect(findSettingsPaths("到设置里看看", "设置", labels)).toEqual([])
  })
})

describe("提示里写到的设置页，是菜单里真有的名字", () => {
  it("页面和能直达的分区对得上菜单（多了、少了都要改这张表）", () => {
    expect(Object.keys(SETTINGS_PAGE_SECTION).sort()).toEqual(
      [...ALL_PAGES].sort()
    )
  })

  for (const locale of Object.keys(LOCALES)) {
    it(`${locale}：凡是「设置 → 某页」，某页都是菜单里的名字`, () => {
      const messages = LOCALES[locale]
      const word = messages.SettingsShell.title
      const labels = settingsPageLabels(messages)
      const wrong: string[] = []
      for (const [key, text] of allStrings(locale)) {
        if (NOT_OURS.has(key)) continue
        for (const hit of findSettingsPaths(text, word, labels)) {
          if (hit.page === null) {
            wrong.push(`${key}: …${text.slice(hit.start, hit.start + 40)}`)
          }
        }
      }
      expect(wrong).toEqual([])
    })
  }

  // 同一种语言里「设置」只有一个叫法（界面上的标题那个），不然上面那条查不到
  const OTHER_WORDS: Record<string, string[]> = {
    es: ["Ajustes"],
    fr: ["Réglages"],
    pt: ["Definições"],
  }
  for (const [locale, words] of Object.entries(OTHER_WORDS)) {
    it(`${locale}：指路时「设置」只用标题上的那个词`, () => {
      const labels = settingsPageLabels(LOCALES[locale])
      const wrong: string[] = []
      for (const [key, text] of allStrings(locale)) {
        if (NOT_OURS.has(key)) continue
        for (const word of words) {
          if (findSettingsPaths(text, word, labels).length > 0) {
            wrong.push(`${key}: ${word}`)
          }
        }
      }
      expect(wrong).toEqual([])
    })
  }

  for (const locale of Object.keys(LOCALES)) {
    it(`${locale}：页面标题和菜单是同一个名字（内置浏览器、智能体、系统）`, () => {
      const m = LOCALES[locale]
      expect(m.BrowserSettings.title).toBe(m.SettingsShell.nav.browser)
      expect(m.AcpAgentSettings.title).toBe(m.SettingsShell.nav.agents)
      expect(m.SystemSettings.sectionTitle).toBe(m.SettingsShell.nav.system)
    })
  }

  it("简体、繁体里不再有「聊天频道」这个叫法", () => {
    for (const [key, text] of allStrings("zh-CN")) {
      expect(text, key).not.toContain("聊天频道")
    }
    for (const [key, text] of allStrings("zh-TW")) {
      expect(text, key).not.toContain("聊天頻道")
    }
  })
})

describe("按环境隐藏的页，不出现在那个环境的提示里", () => {
  const ENVS = [
    { name: "网页版", env: "web" as const, mobile: false },
    { name: "网页版（手机）", env: "web" as const, mobile: true },
    { name: "桌面版", env: "tauri" as const, mobile: false },
  ]

  for (const { name, env, mobile } of ENVS) {
    for (const portal of [false, true]) {
      it(`首页小提示：${name}${portal ? "、门户模式" : ""}`, () => {
        const visible = new Set<string>(
          settingsNavItemsFor(
            env,
            settingsTargetFor(env, null, null),
            mobile,
            true,
            true
          ).map((item) => item.labelKey)
        )
        const tips = welcomeTipsFor(portal, visible)
        expect(tips.length).toBeGreaterThan(5)
        for (const locale of Object.keys(LOCALES)) {
          const m = LOCALES[locale]
          const labels = settingsPageLabels(m)
          const texts = m.Folder.chat.welcomePanel.tips as Record<
            string,
            string
          >
          for (const tip of tips) {
            for (const hit of findSettingsPaths(
              texts[tip.key],
              m.SettingsShell.title,
              labels
            )) {
              expect(visible.has(hit.page ?? ""), `${locale} ${tip.key}`).toBe(
                true
              )
            }
          }
        }
      })
    }
  }

  it("网页版没有「Web 服务」那条；桌面版照旧有", () => {
    const pages = (env: "web" | "tauri") =>
      new Set<string>(
        settingsNavItemsFor(env).map((item) => item.labelKey as string)
      )
    expect(
      welcomeTipsFor(false, pages("web")).map((tip) => tip.key)
    ).not.toContain("webService")
    expect(
      welcomeTipsFor(false, pages("tauri")).map((tip) => tip.key)
    ).toContain("webService")
  })

  it("每条提示登记的页，就是它的文字里写的那一页（10 种语言）", () => {
    for (const locale of Object.keys(LOCALES)) {
      const m = LOCALES[locale]
      const labels = settingsPageLabels(m)
      const texts = m.Folder.chat.welcomePanel.tips as Record<string, string>
      for (const tip of welcomeTipsFor(false)) {
        const pages = findSettingsPaths(
          texts[tip.key],
          m.SettingsShell.title,
          labels
        ).map((hit) => hit.page)
        expect(pages, `${locale} ${tip.key}`).toEqual(
          tip.page ? [tip.page] : []
        )
      }
    }
  })

  it("「在页面里运行代码」那段说明：桌面版指到同一页的那一项，网页版不提", () => {
    expect(agentToolHintKey("browser_eval", true)).toBe("browserEval.hint")
    expect(agentToolHintKey("browser_eval", false)).toBe("browserEval.hintWeb")
    expect(agentToolHintKey("browser", false)).toBe("browser.hint")
    for (const locale of Object.keys(LOCALES)) {
      const m = LOCALES[locale]
      const labels = settingsPageLabels(m)
      const word = m.SettingsShell.title
      const tools = m.AgentTools.browserEval as Record<string, string>
      const row = m.BrowserSettings.evalApprovalTitle
      // 开关和那一项现在在同一页，不再写「设置 → 内置浏览器」
      for (const text of [tools.hint, tools.hintWeb]) {
        expect(text, locale).toBeTruthy()
        expect(findSettingsPaths(text, word, labels), locale).toEqual([])
      }
      expect(tools.hint, locale).toContain(row)
      expect(tools.hintWeb, locale).not.toContain(row)
      // 除了那半句，说的是同一件事
      expect(tools.hint.startsWith(tools.hintWeb.slice(0, 40)), locale).toBe(
        true
      )
    }
  })

  it("服务器的浏览器工具没开成：指到开关现在的地方", () => {
    for (const locale of Object.keys(LOCALES)) {
      const m = LOCALES[locale]
      expect(
        findSettingsPaths(
          m.ChromeSettings.agentsServerToolsFailed,
          m.SettingsShell.title,
          settingsPageLabels(m)
        ).map((hit) => hit.page),
        locale
      ).toEqual(["browser"])
    }
  })
})

describe("智能体在页面上运行代码被拒时，Rust 里那句指到开关现在的地方", () => {
  it("页名、开关名和菜单、页面上写的一样", () => {
    const src = readFileSync(
      join(__dirname, "../../src-tauri/src/commands/browser.rs"),
      "utf8"
    )
    const literal =
      /"(Running your own code on a page is switched off\.(?:[^"\\]|\\[\s\S])*)"/.exec(
        src
      )?.[1]
    // Rust 的续行：反斜杠后面的换行和缩进都不算
    const text = literal?.replace(/\\\n\s*/g, "").replace(/\\"/g, '"') ?? ""
    expect(
      findSettingsPaths(
        text,
        en.SettingsShell.title,
        settingsPageLabels(en)
      ).map((hit) => hit.page)
    ).toEqual(["browser"])
    expect(text).toContain(`"${en.AgentTools.browserEval.label}"`)
  })
})

describe("从对话里创建关着时，后端回给智能体的话指到「分工和工具」", () => {
  it("两句都写着菜单上的页名和那个开关的名字", () => {
    const src = readFileSync(
      join(__dirname, "../../src-tauri/src/commands/chat_authoring.rs"),
      "utf8"
    )
    const { title, nav } = en.SettingsShell
    const texts = [
      ...src.matchAll(/"(Creating [^"]* from chat is turned off [^"]*)"/g),
    ].map(([, text]) => text.replace(/\\\n\s*/g, ""))
    const { automations, taskboard } = en.AgentTools
    expect(texts.map((text) => /\((.*)\)/.exec(text)?.[1])).toEqual([
      `${title} → ${nav.collaboration} → ${automations.label}`,
      `${title} → ${nav.collaboration} → ${taskboard.label}`,
    ])
  })
})

describe("推送哪些事件：Webhook 的说明指到「通知」页", () => {
  it("10 种语言都写的是菜单里的名字，能直达", () => {
    for (const locale of Object.keys(LOCALES)) {
      const m = LOCALES[locale]
      const events = m.ChatChannelSettings.events
      for (const text of [events.webhooksDescription, events.docsNote]) {
        expect(
          findSettingsPaths(
            text,
            m.SettingsShell.title,
            settingsPageLabels(m)
          ).map((hit) => hit.page),
          locale
        ).toEqual(["notifications"])
      }
    }
    expect(SETTINGS_PAGE_SECTION.notifications).toBe("notifications")
  })
})

describe("settingsSectionFor：提示里的页名能不能做成链接", () => {
  const web = new Set<SettingsPageKey>(
    settingsNavItemsFor("web").map((item) => item.labelKey)
  )
  const desktop = new Set<SettingsPageKey>(
    settingsNavItemsFor("tauri").map((item) => item.labelKey)
  )

  it("能直达的给出分区", () => {
    expect(settingsSectionFor("shortcuts", web, false)).toBe("shortcuts")
    expect(settingsSectionFor("browser", web, false)).toBe("browser")
    expect(settingsSectionFor("version_control", web, false)).toBe(
      "version-control"
    )
    expect(settingsSectionFor("web_service", desktop, true)).toBe("web-service")
  })

  it("这个环境里没有的页、后端不认的页：不做链接", () => {
    expect(settingsSectionFor("web_service", web, false)).toBeNull()
    expect(settingsSectionFor("chat_channels", web, false)).toBeNull()
    expect(settingsSectionFor("quick_messages", desktop, true)).toBeNull()
    // 「终端和网络」借的是原来「常规」的分区名，只有桌面版的后端认，网页版会
    // 落到「外观」
    expect(settingsSectionFor("terminal", web, false)).toBeNull()
    expect(settingsSectionFor("terminal", desktop, true)).toBe("general")
    expect(settingsSectionFor("data", desktop, true)).toBeNull()
    expect(settingsSectionFor(null, web, false)).toBeNull()
  })
})

describe("更新归管理员管的网页版没有「系统」", () => {
  it("列出来的页和菜单一样", () => {
    const web = settingsTargetFor("web", null, null)
    for (const managed of [false, true]) {
      const listed = listedSettingsPages("web", web, false, true, true, managed)
      expect(listed.has("system")).toBe(!managed)
      expect([...listed].sort()).toEqual(
        settingsNavItemsFor("web", web, false, true, true, managed)
          .map((item) => item.labelKey)
          .sort()
      )
    }
  })
})

describe("服务器没有更新日志：菜单里没有这一页", () => {
  it("有内容才列，和菜单一样；只用 app 自己的窗口不列", () => {
    const web = settingsTargetFor("web", null, null)
    for (const changelog of [false, true]) {
      const args = [false, true, true, true, changelog] as const
      const listed = listedSettingsPages("web", web, ...args)
      expect(listed.has("changelog")).toBe(changelog)
      expect([...listed].sort()).toEqual(
        settingsNavItemsFor("web", web, ...args)
          .map((item) => item.labelKey)
          .sort()
      )
    }
    const client = settingsTargetFor("tauri", { mode: "client" }, null)
    expect(
      listedSettingsPages("tauri", client, false, true, true, false, true).has(
        "changelog"
      )
    ).toBe(false)
  })
})
