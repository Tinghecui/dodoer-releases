import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import zhCN from "@/i18n/messages/zh-CN.json"

const replace = vi.fn()
let currentSearch = ""
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, push: vi.fn() }),
  usePathname: () => "/settings/skills",
  useSearchParams: () => new URLSearchParams(currentSearch),
}))

const mobile = vi.hoisted(() => ({ value: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobile.value }))

const builtinProps = vi.hoisted(() => ({ last: null as unknown }))
vi.mock("@/components/settings/builtin-skills", () => ({
  BuiltinSkills: (props: unknown) => {
    builtinProps.last = props
    return <div data-testid="builtin-body" />
  },
}))
const mineProps = vi.hoisted(() => ({
  last: null as { search: string; openSkill: unknown } | null,
}))
const mineActions = vi.hoisted(() => ({
  refresh: vi.fn(),
  create: vi.fn(),
  importFromDisk: vi.fn(),
  importFromAgent: vi.fn(),
  select: vi.fn(),
}))
vi.mock("@/components/settings/my-skills", async () => {
  const { useEffect } = await import("react")
  return {
    MySkills: (props: {
      search: string
      openSkill: unknown
      onRegisterActions: (actions: unknown) => void
    }) => {
      mineProps.last = props
      const { onRegisterActions } = props
      useEffect(() => onRegisterActions(mineActions), [onRegisterActions])
      return <div data-testid="mine-body" />
    },
  }
})
vi.mock("@/lib/api", () => ({
  expertsOpenCentralDir: vi.fn(),
  openFolder: vi.fn(),
}))
vi.mock("@/lib/platform", () => ({ revealItemInDir: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => null,
  isDesktop: () => false,
}))

import { guardLeave } from "@/lib/leave-guard"
import { SkillsPage } from "./skills-page"

function mount() {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={zhCN}>
      <SkillsPage />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  replace.mockClear()
  currentSearch = ""
  builtinProps.last = null
  mineProps.last = null
  for (const fn of Object.values(mineActions)) fn.mockClear()
  mobile.value = false
})

describe("设置 → 技能", () => {
  it("两个标签，默认是内置技能；没有副标题", () => {
    mount()
    expect(screen.getByRole("heading", { name: "技能" })).toBeTruthy()
    expect(screen.getByRole("tab", { name: "内置技能" })).toBeTruthy()
    expect(screen.getByRole("tab", { name: "我自己的" })).toBeTruthy()
    expect(screen.getByTestId("builtin-body")).toBeTruthy()
  })

  it("?tab=mine 落到「我自己的」：一个列表，没有小标签", () => {
    currentSearch = "tab=mine"
    mount()
    expect(screen.queryByTestId("builtin-body")).toBeNull()
    expect(screen.getByTestId("mine-body")).toBeTruthy()
    expect(screen.getAllByRole("tab")).toHaveLength(2)
    expect(mineProps.last?.openSkill).toBeNull()
  })

  it("?tab=mine&skill= 直接打开那一个", () => {
    currentSearch = "tab=mine&skill=release-check"
    mount()
    expect(mineProps.last?.openSkill).toEqual({
      id: "release-check",
      mode: "view",
    })
  })

  it("内置那边点过来的：切标签、打开那一份，搜的字不带过去；切走再回来不重复打开", async () => {
    mount()
    await userEvent.type(
      screen.getByRole("searchbox", { name: "搜索" }),
      "驱动"
    )
    const { onOpenMine } = builtinProps.last as {
      onOpenMine: (id: string, mode?: string) => void
    }
    act(() => onOpenMine("tdd-copy", "edit"))
    expect(screen.getByTestId("mine-body")).toBeTruthy()
    expect(mineProps.last).toMatchObject({
      search: "",
      openSkill: { id: "tdd-copy", mode: "edit" },
    })
    await userEvent.click(screen.getByRole("tab", { name: "内置技能" }))
    await userEvent.click(screen.getByRole("tab", { name: "我自己的" }))
    expect(mineProps.last?.openSkill).toBeNull()
  })

  it("「新建」下拉三项、「⋯」里的多选、刷新，都交给列表", async () => {
    currentSearch = "tab=mine"
    mount()
    const pick = async (button: string, name: string) => {
      await userEvent.click(screen.getByRole("button", { name: button }))
      await userEvent.click(await screen.findByRole("menuitem", { name }))
    }
    await pick("新建", "新建技能")
    expect(mineActions.create).toHaveBeenCalledTimes(1)
    await pick("新建", "从磁盘导入")
    expect(mineActions.importFromDisk).toHaveBeenCalledTimes(1)
    await pick("新建", "从智能体导入")
    expect(mineActions.importFromAgent).toHaveBeenCalledTimes(1)
    await pick("更多", "多选")
    expect(mineActions.select).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByRole("button", { name: "刷新" }))
    expect(mineActions.refresh).toHaveBeenCalledTimes(1)
  })

  it("有没保存的改动时，切标签先问；答应了才切", async () => {
    currentSearch = "tab=mine"
    mount()
    let proceed: (() => void) | null = null
    const release = guardLeave({
      unsaved: () => true,
      ask: (go) => {
        proceed = go
      },
    })
    await userEvent.click(screen.getByRole("tab", { name: "内置技能" }))
    expect(screen.getByTestId("mine-body")).toBeTruthy()
    act(() => proceed?.())
    expect(screen.getByTestId("builtin-body")).toBeTruthy()
    release()
  })

  it("?group= 和 ?skill= 交给内置技能列表；不合规的丢掉", () => {
    currentSearch = "tab=builtin&group=office&skill=docx"
    mount()
    expect(builtinProps.last).toMatchObject({
      focusGroup: "office",
      focusSkill: "docx",
    })
  })

  it("带旧参数不报错", () => {
    currentSearch = "tab=experts&group=nope&skill=a%26b"
    mount()
    expect(screen.getByTestId("builtin-body")).toBeTruthy()
    expect(builtinProps.last).toMatchObject({
      focusGroup: null,
      focusSkill: null,
    })
  })

  it("切标签把选择记进地址，其他参数留着", async () => {
    currentSearch = "remoteConnectionId=3&group=office"
    mount()
    await userEvent.click(screen.getByRole("tab", { name: "我自己的" }))
    const url = replace.mock.calls[0][0] as string
    expect(url).toContain("tab=mine")
    expect(url).toContain("remoteConnectionId=3")
    expect(url).not.toContain("group=")
  })

  it("搜索框两个标签都有，输入的字交给当前的列表", async () => {
    mount()
    await userEvent.type(
      screen.getByRole("searchbox", { name: "搜索" }),
      "调试"
    )
    expect(builtinProps.last).toMatchObject({ search: "调试" })
    await userEvent.click(screen.getByRole("tab", { name: "我自己的" }))
    expect(screen.getByRole("searchbox")).toHaveValue("调试")
    expect(mineProps.last?.search).toBe("调试")
  })
})

describe("手机上", () => {
  beforeEach(() => {
    mobile.value = true
  })

  it("搜索是一个图标，点开占满一行；收起时把搜索清掉", async () => {
    mount()
    expect(screen.queryByRole("searchbox")).toBeNull()
    await userEvent.click(screen.getByRole("button", { name: "搜索" }))
    const box = screen.getByRole("searchbox", { name: "搜索" })
    expect(box).toHaveFocus()
    // 占满一行：标签和「⋯」让开
    expect(screen.queryByRole("tab")).toBeNull()
    expect(screen.queryByRole("button", { name: "更多" })).toBeNull()
    await userEvent.type(box, "调试")
    expect(builtinProps.last).toMatchObject({ search: "调试" })
    expect(screen.getByTestId("builtin-body")).toBeTruthy()

    await userEvent.click(screen.getByRole("button", { name: "收起搜索" }))
    expect(screen.queryByRole("searchbox")).toBeNull()
    expect(screen.getAllByRole("tab")).toHaveLength(2)
    expect(builtinProps.last).toMatchObject({ search: "" })
    // 焦点回到图标上，键盘接着用
    expect(screen.getByRole("button", { name: "搜索" })).toHaveFocus()
  })

  it("Esc 也能收起", async () => {
    mount()
    await userEvent.click(screen.getByRole("button", { name: "搜索" }))
    await userEvent.keyboard("{Escape}")
    expect(screen.queryByRole("searchbox")).toBeNull()
  })

  it("刷新收进「⋯」", async () => {
    mount()
    const refresh = vi.fn()
    ;(
      builtinProps.last as { onRegisterRefresh: (fn: () => void) => void }
    ).onRegisterRefresh(refresh)
    expect(screen.queryByRole("button", { name: "刷新" })).toBeNull()
    await userEvent.click(screen.getByRole("button", { name: "更多" }))
    await userEvent.click(await screen.findByRole("menuitem", { name: "刷新" }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
