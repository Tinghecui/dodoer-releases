// 三种「影响到谁」的标记：认得出、读得到、点得开，各处长得一样
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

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
import type { SettingsTarget } from "@/lib/settings-scope"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

const m = vi.hoisted(() => ({
  target: "web" as string,
  phone: false,
}))
vi.mock("./settings-scope", () => ({
  useSettingsTarget: () => ({ kind: m.target }) as SettingsTarget,
}))
vi.mock("@/hooks/use-hide-desktop-only", () => ({
  useHideDesktopOnly: () => m.phone,
}))

import { ScopeMark, ScopeMarkInMenu, type ScopeMarkKind } from "./scope-mark"

const LOCALES = {
  en,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  ja,
  ko,
  es,
  de,
  fr,
  pt,
  ar,
}
const KINDS: ScopeMarkKind[] = ["device", "account", "others"]
const say = zhCN.SettingsShell.scopeMark

const wrap = (
  node: React.ReactNode,
  locale: keyof typeof LOCALES = "zh-CN"
) => (
  <NextIntlClientProvider locale={locale} messages={LOCALES[locale]}>
    {node}
  </NextIntlClientProvider>
)
const mark = (name: string) => screen.getByRole("button", { name })
/** 看得见的那一句（提示里还有一份只给读屏的） */
const shown = () =>
  document.querySelector("[data-slot=tooltip-content]")?.firstChild
    ?.textContent ?? null

/** jsdom 的指针事件不带 `pointerType`，自己写上 */
function pointer(
  target: Element,
  type: "pointerdown" | "pointerup" | "pointermove",
  pointerType: "mouse" | "touch"
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, "pointerType", { value: pointerType })
  fireEvent(target, event)
}

/** 手指点一下：按下、抬起、点击 */
function tap(target: Element) {
  pointer(target, "pointerdown", "touch")
  pointer(target, "pointerup", "touch")
  fireEvent.click(target)
}

beforeEach(() => {
  m.target = "web"
  m.phone = false
  act(() => useCoworkTeamStore.setState({ identity: null }))
})

describe("标记读得到", () => {
  it.each(Object.keys(LOCALES) as (keyof typeof LOCALES)[])(
    "%s：三种各有一句自己的话",
    (locale) => {
      render(
        wrap(
          KINDS.map((kind) => <ScopeMark key={kind} kind={kind} />),
          locale
        )
      )
      const names = screen
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label"))
      expect(names).toEqual(
        KINDS.map((kind) => LOCALES[locale].SettingsShell.scopeMark[kind])
      )
      expect(new Set(names).size).toBe(3)
      if (locale !== "en")
        for (const kind of KINDS)
          expect(LOCALES[locale].SettingsShell.scopeMark[kind]).not.toBe(
            en.SettingsShell.scopeMark[kind]
          )
    }
  )

  it("中文就是定下来的那三句", () => {
    expect(say).toEqual({
      device: "只在这台设备",
      account: "跟着你的账户",
      others: "会影响别人",
    })
  })

  it("鼠标停上去出来那句话，按一下不消失", async () => {
    render(wrap(<ScopeMark kind="device" />))
    const button = mark(say.device)
    expect(shown()).toBeNull()
    pointer(button, "pointermove", "mouse")
    await vi.waitFor(() => expect(shown()).toBe(say.device))
    pointer(button, "pointerdown", "mouse")
    // 按着的时候也不闪一下
    expect(shown()).toBe(say.device)
    fireEvent.click(button)
    expect(shown()).toBe(say.device)
  })

  it("键盘走到也出来", () => {
    render(wrap(<ScopeMark kind="others" />))
    act(() => mark(say.others).focus())
    expect(shown()).toBe(say.others)
  })

  it("手指点一下出来，再点一下收起", () => {
    render(wrap(<ScopeMark kind="account" />))
    const button = mark(say.account)
    tap(button)
    expect(shown()).toBe(say.account)
    tap(button)
    expect(shown()).toBeNull()
    tap(button)
    expect(shown()).toBe(say.account)
  })

  it("手机上点的时候先拿到焦点，也只算一下", () => {
    render(wrap(<ScopeMark kind="account" />))
    const button = mark(say.account)
    pointer(button, "pointerdown", "touch")
    pointer(button, "pointerup", "touch")
    act(() => button.focus())
    fireEvent.click(button)
    expect(shown()).toBe(say.account)
  })

  it("读屏只念一遍：说明不再重复名字", () => {
    render(wrap(<ScopeMark kind="device" />))
    const button = mark(say.device)
    tap(button)
    expect(button).not.toHaveAttribute("aria-describedby")
  })
})

describe("标记认得出", () => {
  const icon = () => mark(say.device).querySelector("svg")

  it("这台设备：电脑上画电脑，手机上画手机", () => {
    const { unmount } = render(wrap(<ScopeMark kind="device" />))
    expect(icon()).toHaveClass("lucide-laptop")
    unmount()
    m.phone = true
    render(wrap(<ScopeMark kind="device" />))
    expect(icon()).toHaveClass("lucide-smartphone")
  })

  it("我的账户：显示名的首字；不知道是谁时画小人", () => {
    const { unmount } = render(wrap(<ScopeMark kind="account" />))
    expect(mark(say.account)).toHaveTextContent(/^$/)
    expect(mark(say.account).querySelector("svg")).toHaveClass(
      "lucide-user-round"
    )
    unmount()
    act(() =>
      useCoworkTeamStore.setState({
        identity: { name: "lin", label: " 林小满", admin: false },
      })
    )
    render(wrap(<ScopeMark kind="account" />))
    expect(mark(say.account)).toHaveTextContent(/^林$/)
    expect(mark(say.account).querySelector("svg")).toBeNull()
  })

  const circles = (name: string) =>
    [...mark(name).querySelectorAll(".rounded-full")].map(
      (circle) => circle.textContent
    )

  it.each([
    ["还不知道是谁", [], ["", ""]],
    ["一个同事", ["周远"], ["周", ""]],
    ["两个", ["周远", "chen"], ["周", "C"]],
    ["三个", ["周远", "陈默", "何田"], ["周", "陈", "+1"]],
    [
      "很多",
      Array.from({ length: 27 }, (_, i) => `同事${i}`),
      ["同", "同", "+25"],
    ],
  ])("影响别人：%s，总有不止一个圆", (_, people, want) => {
    render(wrap(<ScopeMark kind="others" people={people} />))
    expect(circles(say.others)).toEqual(want)
  })

  it("从右往左的语言里人数也写成「+3」", () => {
    render(
      <div dir="rtl">
        {wrap(<ScopeMark kind="others" people={["a", "b", "c", "d", "e"]} />)}
      </div>
    )
    const count = screen.getByText("+3")
    expect(count).toHaveAttribute("dir", "ltr")
    // 方向只写在字上：写在圆上，它和前一个就不叠了
    expect(count).not.toHaveClass("rounded-full")
    expect(count.closest(".rounded-full")).not.toHaveAttribute("dir")
  })

  it("自己那种颜色，同事里没有", () => {
    act(() =>
      useCoworkTeamStore.setState({
        identity: { name: "lin", label: "林小满", admin: false },
      })
    )
    render(
      wrap(
        <>
          <ScopeMark kind="account" />
          <ScopeMark kind="others" people={["周远", "陈默"]} />
        </>
      )
    )
    const color = (name: string) =>
      [...mark(name).querySelectorAll(".rounded-full")].map(
        (circle) => /bg-\[#\w+\]/.exec(circle.className)?.[0]
      )
    const [mine] = color(say.account)
    const theirs = color(say.others)
    expect(mine).toBeTruthy()
    expect(new Set(theirs).size).toBe(2)
    expect(theirs).not.toContain(mine)
  })

  // 描一圈页面底色当缝的话，深色卡片上、选中的菜单行上会露出一圈别的颜色
  it("圆外面不描边，叠着的地方让前一个圆缺一块", () => {
    render(
      wrap(
        <>
          <ScopeMark kind="account" />
          <ScopeMark kind="others" people={["周远", "陈默", "何田"]} />
          <ScopeMarkInMenu />
        </>
      )
    )
    const cut = (root: Element) =>
      [...root.querySelectorAll(".rounded-full")].map((circle) => {
        expect(circle.className).not.toMatch(/(^|[\s:])ring-/)
        return (
          circle.className.includes("not-last:[mask-image:") &&
          circle.matches(":not(:last-child)")
        )
      })
    expect(cut(mark(say.account))).toEqual([false])
    expect(cut(mark(say.others))).toEqual([true, true, false])
    expect(cut(screen.getByRole("img", { name: say.others }))).toEqual([
      true,
      false,
    ])
  })

  it("三种一样高", () => {
    render(wrap(KINDS.map((kind) => <ScopeMark key={kind} kind={kind} />)))
    for (const button of screen.getAllByRole("button"))
      expect(button).toHaveClass("h-5", "shrink-0")
  })
})

describe("画不画", () => {
  it.each([
    ["web", true],
    ["remote", true],
    ["embedded", false],
    ["child", false],
    ["client", false],
  ])("%s 的窗口：%s", (kind, drawn) => {
    m.target = kind
    render(
      wrap(
        <>
          {KINDS.map((k) => (
            <ScopeMark key={k} kind={k} />
          ))}
          <ScopeMarkInMenu />
        </>
      )
    )
    expect(document.querySelectorAll("[data-scope-mark]")).toHaveLength(
      drawn ? 4 : 0
    )
  })

  it("菜单里那个不是按钮，读屏念得到", () => {
    render(wrap(<ScopeMarkInMenu />))
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.getByRole("img", { name: say.others })).toHaveTextContent(
      /^$/
    )
  })
})
