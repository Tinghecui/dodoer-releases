import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { ExpertListItem } from "@/lib/types"

vi.mock("next-intl", () => ({
  useLocale: () => "zh-CN",
  useTranslations: () => (key: string) => key,
}))
vi.mock("@/lib/api", () => ({ quickMessagesList: vi.fn() }))

const item = {
  metadata: {
    id: "systematic-debugging",
    display_name: { "zh-CN": "系统化调试" },
    description: {},
    icon: "bug",
    sort_order: 1,
  },
} as unknown as ExpertListItem
vi.mock("@/hooks/use-built-in-experts", () => ({
  useBuiltInExperts: () => [item],
}))
vi.mock("@/hooks/use-built-in-science", () => ({
  useBuiltInScience: () => [],
}))

const enabled = vi.hoisted(() => ({ ids: new Set<string>() }))
vi.mock("@/hooks/use-enabled-skill-ids", () => ({
  useEnabledSkillIds: () => ({
    enabledIds: enabled.ids,
    ready: true,
    supported: true,
  }),
}))

const enableThenUse = vi.hoisted(() => vi.fn())
vi.mock("@/hooks/use-skill-quick-enable", () => ({
  useSkillQuickEnable: () => ({ pendingId: null, enableThenUse }),
}))

const applyExpertReference = vi.hoisted(() => vi.fn())
const removeExpertReference = vi.hoisted(() => vi.fn())
vi.mock("@/components/chat/composer/composer-commands", () => ({
  applyExpertReference,
  removeExpertReference,
  isComposerEmpty: () => true,
}))

import { useComposerShortcuts } from "./use-composer-shortcuts"

function mount() {
  const editor = {}
  const handle = {
    getEditor: () => editor,
    setText: vi.fn(),
    focus: vi.fn(),
  }
  const editorRef = { current: handle } as unknown as Parameters<
    typeof useComposerShortcuts
  >[0]["editorRef"]
  return renderHook(() =>
    useComposerShortcuts({ editorRef, agentType: "claude_code" })
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  enabled.ids = new Set()
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0)
    return 0
  })
})

describe("「+」菜单里带锁的技能", () => {
  it("点了先启用；启用成功才放进输入框", () => {
    const { result } = mount()
    result.current.insertExpert(item)

    expect(enableThenUse).toHaveBeenCalledTimes(1)
    const [pack, skill, use, takeBack] = enableThenUse.mock.calls[0]
    expect(pack).toBe("experts")
    expect(skill).toEqual({ id: "systematic-debugging", label: "系统化调试" })
    expect(applyExpertReference).not.toHaveBeenCalled()

    use()
    expect(applyExpertReference).toHaveBeenCalledTimes(1)
    expect(applyExpertReference.mock.calls[0][1].id).toBe(
      "systematic-debugging"
    )
    // 点「撤销」：输入框里的也拿掉
    takeBack()
    expect(removeExpertReference).toHaveBeenCalledWith(
      applyExpertReference.mock.calls[0][0],
      "systematic-debugging"
    )
  })

  it("已经启用的直接放进去，不再调启用", () => {
    enabled.ids = new Set(["systematic-debugging"])
    const { result } = mount()
    result.current.insertExpert(item)
    expect(enableThenUse).not.toHaveBeenCalled()
    expect(applyExpertReference).toHaveBeenCalledTimes(1)
  })
})
