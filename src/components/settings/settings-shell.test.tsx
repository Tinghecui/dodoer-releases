import { describe, expect, it } from "vitest"

import { settingsTargetFor } from "@/lib/settings-scope"

import { settingsNavItemsFor, settingsNavSearch } from "./settings-shell"

describe("settingsNavItemsFor", () => {
  it("drops the Web service and Computer use pages in a browser session and nothing else", () => {
    const labels = settingsNavItemsFor("web").map((item) => item.labelKey)
    // There is no second server to configure from inside the one you are
    // already talking to.
    expect(labels).not.toContain("web_service")
    // 电脑操作只有桌面版能用，网页版不列（#1335 之外单独的一条）。
    expect(labels).not.toContain("computer_use")
    // The Browser page is mostly a desktop browser engine, but site rules,
    // what a server starting in a terminal does and the terminal's link menu
    // all still decide something here — and this page is the only place they
    // can be set, so the entry has to lead there.
    expect(labels).toContain("browser")
    expect(labels).toEqual(
      settingsNavItemsFor("tauri")
        .map((item) => item.labelKey)
        .filter((label) => label !== "web_service" && label !== "computer_use")
    )
  })

  // 分组、次序、每种身份看到什么：settings-shell.menu.test.tsx
  it("同一组的页挨在一起：菜单一组画一个标题", () => {
    const groups = settingsNavItemsFor(
      "tauri",
      undefined,
      false,
      true,
      true
    ).map((item) => item.group)
    const runs = groups.filter((group, at) => group !== groups[at - 1])
    expect(runs).toEqual([
      "mine",
      "interface",
      "ai",
      "environment",
      "team",
      "maintenance",
    ])
  })

  it("菜单里没有「技能包」了：它并进了「技能」", () => {
    for (const env of ["tauri", "web"] as const) {
      const hrefs = settingsNavItemsFor(
        env,
        settingsTargetFor(env, { mode: "child" }, null)
      ).map((item) => item.href)
      expect(hrefs).toContain("/settings/skills")
      expect(hrefs).not.toContain("/settings/skill-packs")
    }
  })

  it("shows only the app's pages in an app without a local daemon", () => {
    const labels = settingsNavItemsFor(
      "tauri",
      settingsTargetFor("tauri", { mode: "client" }, null)
    ).map((item) => item.labelKey)
    expect(labels).toEqual([
      "notifications",
      "appearance",
      "shortcuts",
      "terminal",
      "browser",
      "computer_use",
      "system",
      "data",
    ])
    // A window of that app bound to a server edits that server's pages.
    const remote = settingsNavItemsFor(
      "tauri",
      settingsTargetFor(
        "tauri",
        { mode: "client" },
        {
          name: "Cowork",
          base_url: "https://ws.example",
        }
      )
    )
    expect(remote.map((item) => item.labelKey)).toContain("agents")
    // That server is already on, and refuses to be stopped from here.
    expect(remote.map((item) => item.labelKey)).not.toContain("web_service")
  })

  it("「系统」是空的地方不列：更新由管理员管的网页版、手机", () => {
    const has = (mobile: boolean, updatesManaged: boolean) =>
      settingsNavItemsFor(
        "web",
        undefined,
        mobile,
        false,
        true,
        updatesManaged
      ).some((item) => item.labelKey === "system")
    expect(has(false, false)).toBe(true)
    expect(has(false, true)).toBe(false)
    expect(has(true, false)).toBe(false)
  })

  it("keeps every page on the desktop", () => {
    const labels = settingsNavItemsFor("tauri").map((item) => item.labelKey)
    expect(labels).toContain("web_service")
    expect(labels).toContain("browser")
    expect(labels).toContain("computer_use")
  })
})

describe("settingsNavSearch", () => {
  it("keeps the remote window's id but not the card to scroll to", () => {
    // 从 Chrome 面板进来带着 `?focus=chrome`，左侧导航换页时不能把它带走：
    // 换到别的页再点回浏览器页，应该停在最上面（#983）。
    expect(settingsNavSearch("?focus=chrome")).toBe("")
    expect(settingsNavSearch("?remoteConnectionId=3&focus=chrome")).toBe(
      "?remoteConnectionId=3"
    )
    expect(settingsNavSearch("?remoteConnectionId=3")).toBe(
      "?remoteConnectionId=3"
    )
    expect(settingsNavSearch("")).toBe("")
  })

  it("停在哪个标签也不带走：从「模型供应商」去技能再回来，是智能体", () => {
    expect(settingsNavSearch("?remoteConnectionId=3&tab=providers")).toBe(
      "?remoteConnectionId=3"
    )
  })
})
