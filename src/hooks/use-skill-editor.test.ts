import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  customReadSkill: vi.fn(),
  customSaveSkill: vi.fn(),
}))
vi.mock("@/lib/api", () => api)

import type { MySkill } from "@/lib/my-skills"
import type { SaveAnyway } from "@/lib/types"
import { useSkillEditor } from "./use-skill-editor"

const skill = {
  key: "library:x",
  id: "x",
  name: "x",
  kind: "library",
  layout: "skill_directory",
  places: [],
} as unknown as MySkill
const SURE = { changed: true, empty: true }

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
  for (const reason of ["this skill was changed since it was opened: x", "?"]) {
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
    anyway?: SaveAnyway
  ) {
    await act(async () => result.current.open(skill))
    act(() => result.current.setContent("改了"))
    act(() => void result.current.save(skill, anyway))
    act(() => result.current.close())
    expect(api.customReadSkill).toHaveBeenCalledTimes(1)
  }

  it.each([
    ["没问过的", undefined],
    ["只答应过清空的：别处改过照样会被拦", { empty: true }],
  ])("%s，等几秒，到点直接读", async (_, anyway) => {
    const view = mount()
    await leaveSaving(view, anyway)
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
    act(() => void result.current.save(skill, { changed: true }))
    act(() => result.current.close())
    expect(done).toHaveLength(2)

    await act(async () => done[0]())
    await act(async () => result.current.open(skill))
    await pass(60_000)
    expect(result.current.ready).toBe(false)
    await act(async () => done[1]())
    expect(result.current.ready).toBe(true)
  })

  it.each(["关掉再打开", "切走标签再回来"])(
    "答应过「仍然保存」的（%s）：它多晚到都照写，等到有结果才读",
    async (how) => {
      let view = mount()
      await leaveSaving(view, { changed: true })
      if (how === "切走标签再回来") {
        view.unmount()
        view = mount()
      }
      await act(async () => view.result.current.open(skill))
      await pass(60_000)
      expect(view.result.current.ready).toBe(false)
      expect(api.customReadSkill).toHaveBeenCalledTimes(1)
      api.customReadSkill.mockResolvedValue("改了")
      await act(async () => finish())
      expect(view.result.current.ready).toBe(true)
      expect(view.result.current.content).toBe("改了")
    }
  )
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
