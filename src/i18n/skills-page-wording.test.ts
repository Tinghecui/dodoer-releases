import { describe, expect, it } from "vitest"

import ar from "./messages/ar.json"
import de from "./messages/de.json"
import en from "./messages/en.json"
import es from "./messages/es.json"
import fr from "./messages/fr.json"
import ja from "./messages/ja.json"
import ko from "./messages/ko.json"
import pt from "./messages/pt.json"
import zhCN from "./messages/zh-CN.json"
import zhTW from "./messages/zh-TW.json"

const ALL = { ar, de, en, es, fr, ja, ko, pt, "zh-CN": zhCN, "zh-TW": zhTW }

describe("首页和设置里同一组叫同一个名字", () => {
  it.each(Object.entries(ALL))("%s", (_locale, m) => {
    const home = m.Folder.chat.welcomePanel.quickActions.tabs
    const groups = m.SkillsPage.groups
    expect(groups.office).toBe(home.office)
    expect(groups.coding).toBe(home.coding)
    expect(groups.science).toBe(home.research)
    // 首页小提示把四组都点到，名字也一样
    const tip = m.Folder.chat.welcomePanel.tips.skillPacks
    for (const name of Object.values(groups)) expect(tip).toContain(name)
  })

  it("中文写的是四类", () => {
    expect(zhCN.Folder.chat.welcomePanel.tips.skillPacks).toContain("四类")
    expect(zhCN.SkillsPage.groups.office).toBe("日常办公")
  })
})
