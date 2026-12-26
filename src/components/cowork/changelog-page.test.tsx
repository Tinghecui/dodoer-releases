import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import zhMessages from "@/i18n/messages/zh-CN.json"

const m = vi.hoisted(() => ({
  call: vi.fn(),
  mobile: false,
  desktop: false,
  phoneLayout: false,
  navigate: vi.fn(),
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: m.call }),
  isDesktop: () => m.desktop,
}))
vi.mock("@/lib/platform", () => ({ isDesktop: () => m.desktop }))
vi.mock("@/lib/telemetry", () => ({ reportError: vi.fn() }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => m.mobile }))
vi.mock("@/lib/in-page-navigation", async (original) => ({
  ...(await original<object>()),
  isMobileLayout: () => m.phoneLayout,
  navigateInPage: m.navigate,
}))

import { SettingsNavContext } from "@/components/settings/settings-nav-context"
import { resetChangelogForTests } from "@/lib/cowork/changelog"
import { useChangelogStore } from "@/stores/cowork-changelog-store"
import { ChangelogPage } from "./changelog-page"

const year = new Date().getFullYear()
const live = (batch: number, title: string, more = {}) => ({
  kind: "changed",
  title,
  body: `${title}的正文`,
  page: { name: "侧栏", href: "/workspace" },
  stage: "live",
  batch,
  ...more,
})
const LOG = {
  generatedAt: `${year}-03-05T14:00:00+08:00`,
  channel: "测试版",
  batches: [
    { batch: 3, at: `${year}-03-05T12:01:00+08:00`, restarted: true },
    { batch: 2, at: `${year}-03-05`, restarted: false },
    { batch: 1, at: `${year}-03-01`, restarted: false },
  ],
  fresh: [3],
  entries: [
    {
      ...live(0, "在复核的"),
      stage: "review",
      batch: undefined,
      next: "通过就装",
    },
    live(3, "侧栏多一档", {
      prs: [11, 12],
      shots: [{ old: "a", new: "b" }],
    }),
    live(2, "能粘贴了", {
      kind: "fixed",
      page: { name: "设置 → 智能体", href: "/settings/agents" },
    }),
    live(1, "最早的", { kind: "new" }),
  ],
  images: { a: { width: 300, height: 200 }, b: { width: 300, height: 100 } },
}

let answers: Record<string, unknown>
let observers: { reveal: () => void }[]
const asked = (op: string) =>
  m.call.mock.calls.filter(([, body]) => body.op === op).map(([, body]) => body)
const go = vi.fn()

beforeEach(() => {
  m.mobile = m.desktop = m.phoneLayout = false
  m.navigate.mockReset()
  go.mockReset()
  answers = {
    changelog: LOG,
    changelog_seen: { batch: 3, unseen: 0 },
    changelog_shot: { width: 1, height: 1, data: "AAAA" },
  }
  m.call.mockReset()
  m.call.mockImplementation(async (_c: string, body: { op: string }) => {
    const raw = answers[body.op]
    if (raw instanceof Error) throw raw
    return raw
  })
  observers = []
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (e: { isIntersecting: boolean }[]) => void) {
        observers.push({ reveal: () => callback([{ isIntersecting: true }]) })
        this.callback = callback
      }
      callback: (e: { isIntersecting: boolean }[]) => void
      // 和真浏览器一样：一开始看就先报一次，不在眼前的报「看不到」
      observe() {
        this.callback([{ isIntersecting: false }])
      }
      disconnect() {}
    }
  )
  Element.prototype.scrollIntoView = vi.fn()
  resetChangelogForTests()
})

async function open() {
  render(
    <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
      <SettingsNavContext.Provider
        value={{
          hrefs: new Set(["/settings/agents", "/settings/changelog"]),
          go,
        }}
      >
        <ChangelogPage />
      </SettingsNavContext.Provider>
    </NextIntlClientProvider>
  )
  await screen.findByText("截至 3月5日 14:00 · 测试版")
}
const box = (name: string) =>
  screen.getByRole("heading", { name: new RegExp(`^${name}`) })
    .parentElement as HTMLElement
const card = (title: string) =>
  screen
    .getByRole("heading", { level: 3, name: title })
    .closest("article") as HTMLElement

describe("更新日志页", () => {
  it("标题和菜单同名；最近上线是还没看过的，正在做的带档位和下一步", async () => {
    await open()
    screen.getByRole("heading", { level: 1, name: "更新日志" })
    // 同一天装的第 2 批看过了，不算
    expect(box("最近上线")).toHaveTextContent(
      /^最近上线3月5日 · 1 处页面变了侧栏多一档$/
    )
    expect(box("正在做")).toHaveTextContent(
      "正在做1 件复核中在复核的下一步：通过就装"
    )
    expect(
      screen
        .getAllByRole("heading", { level: 2 })
        .slice(2)
        .map((h) => h.textContent)
    ).toEqual([
      "3月5日 · 第 3 批已上线",
      "3月5日 · 第 2 批已上线",
      "3月1日 · 第 1 批已上线",
    ])
  })

  it("漏看了几批的都在最近上线里，写从哪天到哪天；都看过了放最后一批，不写几处", async () => {
    answers.changelog = { ...LOG, fresh: [3, 2, 1] }
    await open()
    expect(box("最近上线")).toHaveTextContent(
      /^最近上线3月1日 – 3月5日 · 3 处页面变了侧栏多一档修好的能粘贴了新功能最早的$/
    )
    cleanup()
    // 老控制面没有 fresh 这一项，也当都看过了
    for (const fresh of [[], undefined]) {
      answers.changelog = { ...LOG, fresh }
      await open()
      expect(box("最近上线")).toHaveTextContent(
        /^最近上线3月5日页面变了侧栏多一档$/
      )
      cleanup()
    }
  })

  it("还没看过的那几张卡带一个点，带点的张数就是顶上说的几处；看过的不带", async () => {
    answers.changelog = { ...LOG, fresh: [3, 2] }
    await open()
    const dot = (title: string) =>
      within(card(title)).queryByRole("img", { name: "还没看过" })
    expect(dot("侧栏多一档")).not.toBeNull()
    expect(dot("能粘贴了")).not.toBeNull()
    expect(dot("最早的")).toBeNull()
    expect(box("最近上线")).toHaveTextContent("3月5日 · 2 处")
    expect(screen.getAllByRole("img", { name: "还没看过" })).toHaveLength(2)
    cleanup()
    // 都看过了（刷新、第二次来）：一个点都没有
    answers.changelog = { ...LOG, fresh: [] }
    await open()
    expect(screen.queryByRole("img", { name: "还没看过" })).toBeNull()
  })

  it("没读到之前写着正在加载", async () => {
    answers.changelog = new Promise(() => {})
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <ChangelogPage />
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("status")).toHaveTextContent("加载中")
  })

  it("读到内容才记看过，记的是最近一批", async () => {
    await open()
    await waitFor(() =>
      expect(asked("changelog_seen")).toEqual([
        { op: "changelog_seen", batch: 3 },
      ])
    )
  })

  it("没读到：说一声，能重试，不记看过", async () => {
    answers.changelog = new Error("offline")
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <ChangelogPage />
      </NextIntlClientProvider>
    )
    expect(await screen.findByRole("alert")).toHaveTextContent("更新日志没读到")
    expect(asked("changelog_seen")).toEqual([])
    answers.changelog = LOG
    fireEvent.click(screen.getByRole("button", { name: "重试" }))
    await screen.findByText("截至 3月5日 14:00 · 测试版")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("正被撤下来：入口跟着收起", async () => {
    answers.changelog = Object.assign(new Error(), {
      code: "not_found",
    })
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <ChangelogPage />
      </NextIntlClientProvider>
    )
    await waitFor(() => expect(useChangelogStore.getState().hint).toBeNull())
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("什么都还没有：两块都说还没有，不画筛选", async () => {
    answers.changelog = { ...LOG, batches: [], entries: [], images: {} }
    await open()
    expect(screen.getAllByText("还没有")).toHaveLength(2)
    expect(screen.queryByRole("button")).toBeNull()
    expect(asked("changelog_seen")).toEqual([])
  })

  it("按分类筛，数字是各有几条；点最近上线的一条，筛掉的先放出来再过去", async () => {
    await open()
    const chip = (name: string) => screen.getByRole("button", { name })
    expect(chip("全部 3")).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(chip("新功能 1"))
    expect(screen.getAllByRole("article")).toEqual([card("最早的")])
    fireEvent.click(
      within(box("最近上线")).getByRole("button", { name: /侧栏多一档/ })
    )
    expect(screen.getAllByRole("article")).toHaveLength(3)
    expect(card("侧栏多一档")).toHaveFocus()
    expect(chip("全部 3")).toHaveAttribute("aria-pressed", "true")
  })

  it("按页面筛，分类的数字跟着变；两样一起筛没有的说一声", async () => {
    await open()
    fireEvent.keyDown(screen.getByRole("combobox", { name: "全部页面" }), {
      key: "Enter",
    })
    fireEvent.click(await screen.findByRole("option", { name: "侧栏" }))
    expect(screen.getAllByRole("article")).toEqual([
      card("侧栏多一档"),
      card("最早的"),
    ])
    const chip = (name: string) => screen.getByRole("button", { name })
    expect(chip("全部 2")).toBeVisible()
    expect(chip("新功能 1")).toBeVisible()
    fireEvent.click(chip("修好的 0"))
    expect(screen.queryAllByRole("article")).toEqual([])
    expect(screen.getByText("没有这样的")).toBeVisible()
  })

  it("细节：编号、装上的时间、有没有重启；只记了日期的不编几点", async () => {
    await open()
    expect(card("侧栏多一档").querySelector("details")).toHaveTextContent(
      "细节PR #11 · PR #123月5日 12:01 装上重启了工作台"
    )
    expect(card("能粘贴了").querySelector("details")).toHaveTextContent(
      "细节3月5日 装上没有重启工作台"
    )
  })

  it("手机上点开才有下一步和正文；电脑上点开多一段正文", async () => {
    m.mobile = true
    await open()
    const row = within(box("正在做")).getByRole("button")
    expect(row).toHaveAttribute("aria-expanded", "false")
    expect(row).not.toHaveTextContent("下一步")
    fireEvent.click(row)
    expect(row).toHaveTextContent("在复核的的正文下一步：通过就装")
    expect(row).toHaveAttribute("aria-expanded", "true")
  })

  it("控制面给的字都标了中文，固定的词没标", async () => {
    await open()
    for (const text of ["侧栏多一档的正文", "侧栏"])
      expect(screen.getAllByText(text)[0]).toHaveAttribute("lang", "zh-CN")
    expect(screen.getByText("最近上线")).not.toHaveAttribute("lang")
  })
})

describe("去看看", () => {
  const link = (title: string) =>
    within(card(title)).queryByRole("button", { name: "去看看" })

  it("设置里的页在这个窗口换过去；菜单里没有的不给", async () => {
    await open()
    fireEvent.click(link("能粘贴了") as HTMLElement)
    expect(go).toHaveBeenCalledWith("/settings/agents")
  })

  it("菜单里没有那一页：只写页面名", async () => {
    answers.changelog = {
      ...LOG,
      entries: [
        live(3, "甲", {
          page: { name: "设置 → 团队管理", href: "/settings/team-admin" },
        }),
      ],
    }
    await open()
    expect(card("甲")).toHaveTextContent("设置 → 团队管理")
    expect(link("甲")).toBeNull()
  })

  it("说的就是这一页：不给", async () => {
    answers.changelog = {
      ...LOG,
      entries: [
        live(3, "甲", {
          page: { name: "设置 → 更新日志", href: "/settings/changelog" },
        }),
      ],
    }
    await open()
    expect(card("甲")).toHaveTextContent("设置 → 更新日志")
    expect(link("甲")).toBeNull()
  })

  it("工作区：宽屏另开，手机当前页去，桌面版只写页面名", async () => {
    const popup = vi.spyOn(window, "open").mockReturnValue(null)
    await open()
    fireEvent.click(link("侧栏多一档") as HTMLElement)
    expect(popup).toHaveBeenCalledWith("/workspace", "_blank")
    m.phoneLayout = true
    fireEvent.click(link("侧栏多一档") as HTMLElement)
    expect(m.navigate).toHaveBeenCalledWith("/workspace")
    expect(popup).toHaveBeenCalledTimes(1)
    m.desktop = true
    fireEvent.click(screen.getByRole("button", { name: "修好的 1" }))
    fireEvent.click(screen.getByRole("button", { name: "全部 3" }))
    expect(link("侧栏多一档")).toBeNull()
  })
})

describe("图", () => {
  it("滚到才取，先占好位置；点开看原大小，再点收起", async () => {
    await open()
    expect(asked("changelog_shot")).toEqual([])
    expect(observers).toHaveLength(2)
    await act(async () => observers[1].reveal())
    expect(asked("changelog_shot")).toEqual([
      { op: "changelog_shot", key: "b" },
    ])
    const image = await screen.findByRole("img", { name: "新：侧栏多一档" })
    expect(image).toHaveAttribute("src", "data:image/png;base64,AAAA")

    fireEvent.click(image)
    const dialog = screen.getByRole("dialog", { name: "新：侧栏多一档" })
    expect(dialog.querySelector("img")).toHaveAttribute("width", "300")
    // 点图本身不关：比屏幕大的要拖着看
    fireEvent.click(dialog.querySelector("img") as HTMLElement)
    expect(screen.queryByRole("dialog")).not.toBeNull()
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    fireEvent.click(image)
    fireEvent.click(screen.getByRole("dialog"))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("用键盘看完一张，焦点回到那张图", async () => {
    await open()
    await act(async () => observers[1].reveal())
    const button = (
      await screen.findByRole("img", { name: "新：侧栏多一档" })
    ).closest("button") as HTMLElement
    for (const close of ["Esc", "关闭"]) {
      button.focus()
      fireEvent.click(button)
      const dialog = screen.getByRole("dialog")
      expect(dialog).toContainElement(document.activeElement as HTMLElement)
      if (close === "Esc") fireEvent.keyDown(dialog, { key: "Escape" })
      else fireEvent.click(within(dialog).getByRole("button", { name: close }))
      expect(screen.queryByRole("dialog")).toBeNull()
      await waitFor(() => expect(button).toHaveFocus())
    }
  })

  it("没取到：给重试", async () => {
    answers.changelog_shot = new Error("offline")
    await open()
    await act(async () => observers[0].reveal())
    const retry = within(card("侧栏多一档")).getByRole("button", {
      name: "重试",
    })
    answers.changelog_shot = { data: "BBBB" }
    fireEvent.click(retry)
    expect(
      await screen.findByRole("img", { name: "旧：侧栏多一档" })
    ).toHaveAttribute("src", "data:image/png;base64,BBBB")
  })

  it("旧、新都有才有切换，先看新的", async () => {
    answers.changelog = {
      ...LOG,
      entries: [LOG.entries[1], live(3, "只有新图", { shots: [{ new: "a" }] })],
    }
    await open()
    expect(
      within(card("只有新图")).queryByRole("button", { name: "旧" })
    ).toBeNull()
    const both = within(card("侧栏多一档"))
    const [before, after] = ["旧", "新"].map((name) =>
      both.getByRole("button", { name })
    )
    expect(after).toHaveAttribute("aria-pressed", "true")
    const [oldFigure, newFigure] = both.getAllByRole("figure")
    expect(oldFigure.className).toContain("hidden")
    expect(newFigure.className).not.toContain("hidden")
    fireEvent.click(before)
    expect(oldFigure.className).not.toContain("hidden")
    expect(newFigure.className).toContain("hidden")
  })
})
