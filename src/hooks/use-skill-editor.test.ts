import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  customReadSkill: vi.fn(),
  customSaveSkill: vi.fn(),
}))
vi.mock("@/lib/api", () => api)

import type { MySkill } from "@/lib/my-skills"
import {
  useSkillEditor,
  type SaveAgreed,
  type SkillEditor,
} from "./use-skill-editor"

const skill = {
  key: "library:x",
  id: "x",
  name: "x",
  kind: "library",
  layout: "skill_directory",
  places: [],
} as unknown as MySkill
const SURE: SaveAgreed = { over: "别处改的", empty: true }

const CHANGED = "this skill was changed since it was opened: x"
/** 正在问的这一句，答应了要带上的 */
function agreedOf({ current }: { current: SkillEditor }): SaveAgreed {
  const { asking } = current
  if (asking === null || asking.kind === "reset") throw new Error("没在问")
  return asking.agreed
}

beforeEach(() => {
  api.customReadSkill.mockReset()
  api.customSaveSkill.mockReset().mockResolvedValue({})
})

describe("内容还没读到：谁来叫都不存", () => {
  it("正在读", async () => {
    let arrive: (text: string) => void = () => {}
    api.customReadSkill.mockReturnValue(
      new Promise<string>((resolve) => (arrive = resolve))
    )
    const { result } = renderHook(() => useSkillEditor())
    expect(await result.current.save(skill, SURE)).toBe("failed")
    act(() => result.current.open(skill))
    expect(await result.current.save(skill, SURE)).toBe("failed")
    expect(result.current.ready).toBe(false)

    await act(async () => arrive("原文"))
    act(() => result.current.setContent("改了"))
    await act(async () => void (await result.current.save(skill)))
    expect(api.customSaveSkill.mock.calls).toEqual([
      [{ id: "x", content: "改了", opened: "原文" }],
    ])
  })

  it("没读出来；重置的时候又读不出来", async () => {
    api.customReadSkill.mockRejectedValueOnce(new Error("offline"))
    const { result } = renderHook(() => useSkillEditor())
    act(() => result.current.open(skill))
    await waitFor(() => expect(result.current.loadError).toBe("offline"))
    expect(await result.current.save(skill, SURE)).toBe("failed")

    api.customReadSkill.mockResolvedValueOnce("原文")
    act(() => result.current.reset(skill))
    await waitFor(() => expect(result.current.content).toBe("原文"))
    act(() => result.current.setContent("不要了的字"))
    api.customReadSkill.mockRejectedValueOnce(new Error("offline"))
    act(() => result.current.reset(skill))
    expect(await result.current.save(skill, SURE)).toBe("failed")
    await waitFor(() => expect(result.current.loadError).toBe("offline"))
    expect(await result.current.save(skill, SURE)).toBe("failed")
    expect(api.customSaveSkill).not.toHaveBeenCalled()
  })
})

it("正在问的：打开别的、关掉，都跟着没了", async () => {
  api.customReadSkill.mockResolvedValue("原文")
  const { result } = renderHook(() => useSkillEditor())
  const other = { ...skill, key: "library:y", id: "y", name: "y" }
  const askAbout = async (target: MySkill) => {
    act(() => result.current.open(target))
    await waitFor(() => expect(result.current.content).toBe("原文"))
    act(() => result.current.setContent(""))
    await act(async () => void (await result.current.save(target)))
    expect(result.current.asking?.kind).toBe("empty")
  }
  await askAbout(skill)
  act(() => result.current.open(other))
  expect(result.current.asking).toBeNull()
  await askAbout(skill)
  act(() => result.current.close())
  expect(result.current.asking).toBeNull()
  expect(api.customSaveSkill).not.toHaveBeenCalled()
})

it("关掉以后回音才到：什么都不留下", async () => {
  api.customReadSkill.mockResolvedValue("原文")
  const { result } = renderHook(() => useSkillEditor())
  for (const reason of [CHANGED, "?"]) {
    let refuse = () => {}
    api.customSaveSkill.mockReturnValueOnce(
      new Promise((_, reject) => (refuse = () => reject(new Error(reason))))
    )
    act(() => result.current.open(skill))
    await waitFor(() => expect(result.current.content).toBe("原文"))
    act(() => result.current.setContent("改了"))
    let saving: Promise<unknown> = Promise.resolve()
    act(() => void (saving = result.current.save(skill)))
    act(() => result.current.close())
    refuse()
    await act(async () => void (await saving))
    expect(result.current.asking).toBeNull()
    expect(result.current.saveError).toBeNull()
  }
  // 不问了，磁盘上现在是什么也不用读
  expect(api.customReadSkill).toHaveBeenCalledTimes(2)
})

describe("上一次存一直没回音，又打开同一个", () => {
  let finish: () => void
  beforeEach(() => {
    vi.useFakeTimers()
    api.customReadSkill.mockResolvedValue("原文")
    api.customSaveSkill.mockReturnValue(
      new Promise<void>((resolve) => (finish = resolve))
    )
  })
  afterEach(async () => {
    await act(async () => finish())
    vi.useRealTimers()
  })
  const mount = () => renderHook(() => useSkillEditor())
  const pass = (ms: number) =>
    act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  /** 打开、改几个字、点保存，没等到就关掉 */
  async function leaveSaving(
    { result }: ReturnType<typeof mount>,
    agreed?: SaveAgreed
  ) {
    await act(async () => result.current.open(skill))
    act(() => result.current.setContent("改了"))
    act(() => void result.current.save(skill, agreed))
    act(() => result.current.close())
    expect(api.customReadSkill).toHaveBeenCalledTimes(1)
  }

  it.each<[string, SaveAgreed | undefined]>([
    ["没问过的", undefined],
    ["答应过清空的", { empty: true }],
  ])("%s，等几秒，到点直接读", async (_, agreed) => {
    const view = mount()
    await leaveSaving(view, agreed)
    await act(async () => view.result.current.open(skill))
    await pass(4_000)
    expect(view.result.current.ready).toBe(false)
    expect(api.customReadSkill).toHaveBeenCalledTimes(1)
    await pass(2_000)
    expect(view.result.current.ready).toBe(true)
    expect(view.result.current.content).toBe("原文")
  })

  it("前一次存回来了：后一次还在存的照样记着", async () => {
    const done: (() => void)[] = []
    api.customSaveSkill.mockImplementation(
      () => new Promise<void>((resolve) => done.push(resolve))
    )
    const { result } = mount()
    await act(async () => result.current.open(skill))
    act(() => result.current.setContent("第一次"))
    act(() => void result.current.save(skill))
    act(() => result.current.close())
    await act(async () => result.current.open(skill))
    await pass(5_000)
    act(() => result.current.setContent("第二次"))
    act(() => void result.current.save(skill))
    act(() => result.current.close())
    expect(done).toHaveLength(2)

    await act(async () => done[0]())
    await act(async () => result.current.open(skill))
    await pass(4_000)
    expect(result.current.ready).toBe(false)
    await act(async () => done[1]())
    expect(result.current.ready).toBe(true)
  })

  it.each(["关掉再打开", "切走标签再回来"])(
    "答应过「仍然保存」的（%s）：一样只等这几秒",
    async (how) => {
      api.customSaveSkill.mockRejectedValueOnce(new Error(CHANGED))
      let view = mount()
      await act(async () => view.result.current.open(skill))
      act(() => view.result.current.setContent("改了"))
      await act(async () => void (await view.result.current.save(skill)))
      act(() => void view.result.current.save(skill, agreedOf(view.result)))
      expect(api.customSaveSkill).toHaveBeenCalledTimes(2)
      act(() => view.result.current.close())
      if (how === "切走标签再回来") {
        view.unmount()
        view = mount()
      }
      await act(async () => view.result.current.open(skill))
      await pass(4_000)
      expect(view.result.current.ready).toBe(false)
      await pass(2_000)
      expect(view.result.current.ready).toBe(true)
    }
  )
})

describe("存的时候发现别处改过", () => {
  beforeEach(() => {
    api.customReadSkill.mockResolvedValueOnce("原文")
    api.customSaveSkill.mockRejectedValueOnce(new Error(CHANGED))
  })
  async function openAndEdit() {
    const { result } = renderHook(() => useSkillEditor())
    await act(async () => result.current.open(skill))
    act(() => result.current.setContent("我写的"))
    return result
  }
  const save = (
    result: Awaited<ReturnType<typeof openAndEdit>>,
    agreed?: SaveAgreed
  ) => act(() => result.current.save(skill, agreed))

  it("先读一次磁盘上现在的内容再问；答应了就带着这一份存，又变了还会再问", async () => {
    const result = await openAndEdit()
    api.customReadSkill.mockResolvedValueOnce("别处改的")
    expect(await save(result)).toBe("asking")
    expect(result.current.asking?.kind).toBe("changed")
    expect(result.current.saveError).toBeNull()

    api.customSaveSkill.mockRejectedValueOnce(new Error(CHANGED))
    api.customReadSkill.mockResolvedValueOnce("别处又改的")
    expect(await save(result, agreedOf(result))).toBe("asking")
    expect(result.current.asking?.kind).toBe("changed")

    expect(await save(result, agreedOf(result))).toBe("saved")
    // 一次都不说「不管现在是什么都盖掉」
    expect(api.customSaveSkill.mock.calls).toEqual(
      ["原文", "别处改的", "别处又改的"].map((opened) => [
        { id: "x", content: "我写的", opened },
      ])
    )
    expect(result.current.dirty).toBe(false)
  })

  it.each([
    ["offline", "failed"],
    ["this skill is no longer there: x", "gone"],
  ] as const)("读不出来（%s）：不问，算没存上", async (reason, outcome) => {
    const result = await openAndEdit()
    api.customReadSkill.mockRejectedValueOnce(new Error(reason))
    expect(await save(result)).toBe(outcome)
    expect(result.current.asking).toBeNull()
    expect(result.current.saveError).toBe(reason)
    expect(result.current.saving).toBe(false)
    expect(result.current.content).toBe("我写的")
  })

  // 中央目录的、智能体目录的，后台的说法不一样
  const NOT_UTF8 = [
    "io error: stream did not contain valid UTF-8",
    "ACP protocol error: failed to read skill content: stream did not contain valid UTF-8",
  ]

  it.each(NOT_UTF8)(
    "现在那份不是 UTF-8（%s）：照样问，答应了就盖过去",
    async (reason) => {
      const result = await openAndEdit()
      api.customReadSkill.mockRejectedValueOnce(new Error(reason))
      expect(await save(result)).toBe("asking")
      expect(result.current.asking).toEqual({
        kind: "changed",
        agreed: { over: null },
      })
      expect(result.current.saveError).toBeNull()
      expect(result.current.content).toBe("我写的")

      expect(await save(result, agreedOf(result))).toBe("saved")
      // 说明问的是读不出来的那一份：现在又读得出来了，后台就不盖
      expect(api.customSaveSkill.mock.lastCall).toEqual([
        {
          id: "x",
          content: "我写的",
          opened: "原文",
          anyway: { changed: true, unreadable: true },
        },
      ])
      expect(result.current.dirty).toBe(false)
    }
  )

  it("问着的时候那份又换回了 UTF-8：不盖掉，照读到的再问一次", async () => {
    const result = await openAndEdit()
    api.customReadSkill.mockRejectedValueOnce(new Error(NOT_UTF8[0]))
    expect(await save(result)).toBe("asking")

    api.customSaveSkill.mockRejectedValueOnce(new Error(CHANGED))
    api.customReadSkill.mockResolvedValueOnce("别处改回来的")
    expect(await save(result, agreedOf(result))).toBe("asking")
    expect(result.current.asking).toEqual({
      kind: "changed",
      agreed: { over: "别处改回来的" },
    })
    expect(await save(result, agreedOf(result))).toBe("saved")
    expect(api.customSaveSkill.mock.lastCall).toEqual([
      { id: "x", content: "我写的", opened: "别处改回来的" },
    ])
  })

  it("读的这会儿关掉了：不问", async () => {
    const result = await openAndEdit()
    let arrive: (text: string) => void = () => {}
    api.customReadSkill.mockReturnValueOnce(
      new Promise<string>((resolve) => (arrive = resolve))
    )
    let saving: Promise<unknown> = Promise.resolve()
    await act(async () => void (saving = result.current.save(skill)))
    expect(api.customReadSkill).toHaveBeenCalledTimes(2)
    expect(result.current.saving).toBe(true)
    act(() => result.current.close())
    arrive("别处改的")
    await act(async () => void (await saving))
    expect(result.current.asking).toBeNull()
    expect(result.current.saveError).toBeNull()
  })
})

it("正问着要不要离开，它被删掉了：不用再问", async () => {
  api.customReadSkill.mockResolvedValue("原文")
  const { result } = renderHook(() => useSkillEditor())
  act(() => result.current.open(skill))
  await waitFor(() => expect(result.current.content).toBe("原文"))
  act(() => result.current.setContent("改了"))
  const go = vi.fn()
  act(() => result.current.leave(go))
  expect(result.current.leaving).toBe(true)
  act(() => result.current.closeDeleted(new Set([skill.key])))
  expect(result.current.leaving).toBe(false)
  expect(go).not.toHaveBeenCalled()
})

it("正问着要不要离开，又打开了别的：不拿旧的那句问新的", async () => {
  api.customReadSkill.mockResolvedValue("原文")
  const { result } = renderHook(() => useSkillEditor())
  act(() => result.current.open(skill))
  await waitFor(() => expect(result.current.content).toBe("原文"))
  act(() => result.current.setContent("改了"))
  act(() => result.current.leave(() => {}))
  expect(result.current.leaving).toBe(true)
  act(() => result.current.open({ ...skill, key: "library:y", id: "y" }))
  await waitFor(() => expect(result.current.ready).toBe(true))
  expect(result.current.leaving).toBe(false)
})

it("正问着重置又要离开：答完重置再问，不换掉正看着的那句", async () => {
  api.customReadSkill.mockResolvedValue("原文")
  const { result } = renderHook(() => useSkillEditor())
  act(() => result.current.open(skill))
  await waitFor(() => expect(result.current.content).toBe("原文"))
  act(() => result.current.setContent("改了"))
  act(() => result.current.askReset())
  act(() => result.current.leave(() => {}))
  expect(result.current.asking).toEqual({ kind: "reset" })
  expect(result.current.leaving).toBe(false)
  act(() => result.current.cancelAsk())
  expect(result.current.asking).toBeNull()
  expect(result.current.leaving).toBe(true)
  act(() => result.current.cancelAsk())
  expect(result.current.leaving).toBe(false)
})
