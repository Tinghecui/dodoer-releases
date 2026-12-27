import { act, renderHook, waitFor } from "@testing-library/react"
import { Sparkles } from "lucide-react"
import { describe, expect, it, vi } from "vitest"

import { statusKey } from "@/lib/skill-links"
import type {
  ExpertInstallStatus,
  ExpertLinkState,
  LinkOp,
  LinkOpResult,
} from "@/lib/types"

vi.mock("@/hooks/use-agent-skills", () => ({
  invalidateAgentSkillsCache: vi.fn(),
}))

import { useSkillPack } from "./use-skill-pack"

const KEY = statusKey("one", "codex")
const op: LinkOp = { expertId: "one", agentType: "codex", enable: true }
const snapshot = (state: ExpertLinkState): ExpertInstallStatus[] => [
  {
    expertId: "one",
    agentType: "codex",
    state,
    linkPath: "",
    targetPath: null,
    expectedTargetPath: "",
    copyMode: false,
  },
]

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

async function mount(results: (ops: LinkOp[]) => LinkOpResult[]) {
  const api = {
    list: vi.fn(async () => [
      {
        id: "one",
        name: "one",
        description: "",
        icon: Sparkles,
        ready: true,
        order: 0,
      },
    ]),
    statuses: vi.fn(async () => snapshot("not_linked")),
    apply: vi.fn(async (ops: LinkOp[]) => results(ops)),
    content: vi.fn(),
  }
  const { result } = renderHook(() => useSkillPack(api))
  await waitFor(() => expect(result.current.loading).toBe(false))
  return { api, pack: () => result.current }
}

describe("晚到的状态", () => {
  it("刷新发出去以后又拨开了一个：刷新的回音晚到，不把它显示回关着", async () => {
    const { api, pack } = await mount((ops) =>
      ops.map((o) => ({ ...o, ok: true, status: null, error: null }))
    )
    const slow = deferred<ExpertInstallStatus[]>()
    api.statuses.mockImplementationOnce(() => slow.promise)
    let refreshed = Promise.resolve()
    act(() => void (refreshed = pack().reload()))
    api.statuses.mockResolvedValue(snapshot("linked_to_codeg"))
    await act(async () => void (await pack().run([op])))
    expect(pack().statuses.get(KEY)?.state).toBe("linked_to_codeg")

    slow.resolve(snapshot("not_linked"))
    await act(() => refreshed)
    expect(pack().statuses.get(KEY)?.state).toBe("linked_to_codeg")
    expect(pack().loading).toBe(false)
  })

  it("刷新的这会儿有一格没拨成：标记留着，下一次刷新才清掉", async () => {
    const { api, pack } = await mount((ops) =>
      ops.map((o) => ({ ...o, ok: false, status: null, error: "blocked" }))
    )
    const slow = deferred<ExpertInstallStatus[]>()
    api.statuses.mockImplementationOnce(() => slow.promise)
    let refreshed = Promise.resolve()
    act(() => void (refreshed = pack().reload()))
    await act(async () => void (await pack().run([op])))
    slow.resolve(snapshot("not_linked"))
    await act(() => refreshed)
    expect(pack().failures.get(KEY)).toBe("blocked")

    await act(() => pack().reload())
    expect(pack().failures.size).toBe(0)
  })
})
